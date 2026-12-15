import { Controller, Logger, OnModuleDestroy } from '@nestjs/common';
import { EventPattern, Payload, Ctx, RmqContext } from '@nestjs/microservices';
import * as nodemailer from 'nodemailer';
import * as QRCode from 'qrcode';
import { Pool } from 'pg';
import * as amqp from 'amqp-connection-manager';
import type { ConfirmChannel } from 'amqplib';
import { trace, propagation, context as otelContext, ROOT_CONTEXT, SpanKind, SpanStatusCode } from '@opentelemetry/api';

// Span "gửi email" gắn vào ĐÚNG trace của yêu cầu đặt vé (traceparent đi kèm sự kiện outbox), không phải trace của
// lượt relay — xem cả đường từ khách bấm thanh toán tới lúc email rời máy trong một trace Jaeger.
const tracer = trace.getTracer('notification-service');

// Outbox gửi "ít nhất một lần" -> có thể nhận trùng một sự kiện.
// Chống gửi email 2 lần: quyền gửi ghi trong bảng email_deliveries của booking_db (dùng chung 2 máy, nhân bản đồng
// bộ, có failover như chính vé) + bộ nhớ tại chỗ. Trước đây dùng khoá trên Redis Master: Redis Master chết là mỗi
// máy lùi về bộ nhớ riêng -> có thể gửi trùng, và Redis không có failover.
const SEEN_LIMIT = 10_000;
const CLAIM_TTL_S = 60; // máy đang gửi chết giữa chừng -> sau 60 s máy khác được gửi lại
/*
 * Thử lại có giãn cách + hàng đợi thư hỏng (DLQ), không chặn hàng đợi chính:
 *   lỗi tạm thời (máy chủ thư chết, 4xx SMTP) -> chuyển thông điệp sang hàng chờ có TTL theo bậc
 *     (5 s ×3, 30 s ×3, 5 phút ×6 ≈ 33 phút), hết TTL RabbitMQ tự trả về booking.confirmed;
 *   lỗi vĩnh viễn (5xx SMTP: địa chỉ sai, hộp thư không tồn tại; dữ liệu hỏng) hoặc hết số lần -> booking.confirmed.dlq.
 * Chuyển hàng bằng kênh có xác nhận (publisher confirm): chỉ ack bản gốc SAU KHI bản mới đã được broker nhận.
 * Bản cũ nack-requeue sau 3 s mãi mãi: thư hỏng vĩnh viễn quay vòng vô tận, giữ chỗ trong prefetch.
 */
const MAIN_QUEUE = 'booking.confirmed';
const DLQ = 'booking.confirmed.dlq';
const RETRY_TIERS = [
  { queue: 'booking.confirmed.retry.5s', ttl: 5_000, upTo: 3 },
  { queue: 'booking.confirmed.retry.30s', ttl: 30_000, upTo: 6 },
  { queue: 'booking.confirmed.retry.5m', ttl: 300_000, upTo: 12 },
];
const MAX_ATTEMPTS = RETRY_TIERS[RETRY_TIERS.length - 1].upTo;
const tierFor = (attempt: number) => RETRY_TIERS.find((t) => attempt <= t.upTo) || RETRY_TIERS[RETRY_TIERS.length - 1];
// Lỗi vĩnh viễn: máy chủ thư trả mã 5xx, hoặc địa chỉ người nhận không hợp lệ
const isPermanent = (err: any) => Number(err?.responseCode) >= 500 || err?.code === 'EENVELOPE';

const NODE_ID = process.env.NODE_ID || 'node1';
const NODE_LABEL: Record<string, string> = { node1: 'Máy 1', node2: 'Máy 2' };
const label = (n?: string) => NODE_LABEL[n || ''] || n || '?';
const money = (n: number) => `${Number(n || 0).toLocaleString('vi-VN')} đ`;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const vnTime = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
const vnDate = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' }) : '');

interface Ticket { bookingId: string; seatCode: string; price: number }

@Controller()
export class NotificationController implements OnModuleDestroy {
  private readonly logger = new Logger(`Notification ${NODE_ID}`);
  // Kết nối riêng có publisher confirm, chỉ dùng để chuyển thông điệp sang hàng chờ thử lại / DLQ
  private readonly amqpConn = amqp.connect((process.env.RABBITMQ_URL || 'amqp://guest:guest@rabbitmq:5672').split(','));
  private readonly retryChannel = this.amqpConn.createChannel({
    json: false,
    confirm: true,
    setup: async (ch: ConfirmChannel) => {
      await ch.assertQueue(DLQ, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
      for (const t of RETRY_TIERS) {
        await ch.assertQueue(t.queue, {
          durable: true,
          arguments: { 'x-queue-type': 'quorum', 'x-message-ttl': t.ttl, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': MAIN_QUEUE },
        });
      }
    },
  });
  private readonly seen = new Set<string>();
  // Tài khoản notify_app: chỉ có quyền trên bảng email_deliveries (do migration của booking-service tạo và cấp quyền)
  private readonly db: Pool | null = process.env.DELIVERY_DB_HOST
    ? new Pool({
        host: process.env.DELIVERY_DB_HOST,
        port: Number(process.env.DELIVERY_DB_PORT || 5432),
        user: process.env.DELIVERY_DB_USER || 'notify_app',
        password: process.env.DELIVERY_DB_PASSWORD || '',
        database: process.env.DELIVERY_DB_NAME || 'booking_db',
        max: 3,
        connectionTimeoutMillis: 2000,
        query_timeout: 3000, // CSDL đang failover -> lỗi nhanh, không treo việc gửi email
      })
    : null;
  private dbDown = false;
  private readonly mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'mailpit',
    port: Number(process.env.SMTP_PORT || 1025),
    secure: false,
    connectionTimeout: 3000,
    greetingTimeout: 3000,
    socketTimeout: 5000,
  });
  private readonly from = process.env.MAIL_FROM || 'PTIT Cinema <ve@ptit-cinema.local>';

  constructor() {
    this.db?.on('error', () => {}); // kết nối rảnh bị cắt khi failover: pool tự mở kết nối mới ở lần sau
  }

  // Chỉ ghi log khi trạng thái đổi
  private dbState(ok: boolean, err?: any) {
    if (!ok && !this.dbDown) this.logger.warn(`CSDL chống trùng email không trả lời (${err?.message}) — tạm dùng bộ nhớ tại chỗ`);
    if (ok && this.dbDown) this.logger.log('CSDL chống trùng email đã trả lời lại');
    this.dbDown = !ok;
  }

  // Dấu "đã gửi" chưa ghi được vào CSDL (CSDL đang chuyển đổi lúc gửi xong). Chỉ nhớ trong bộ nhớ thì máy KIA không
  // biết -> nếu outbox giao lại sự kiện (gặp thật ở bài cô lập máy 1: 9 email đã gửi nhưng không có dòng nào), máy kia
  // gửi trùng. Giữ lại và ghi bù mỗi 3 s tới khi được.
  private pendingMarks = new Set<string>();
  private markTimer = setInterval(() => this.flushMarks(), 3000).unref();
  private async flushMarks() {
    if (!this.db || !this.pendingMarks.size) return;
    for (const key of [...this.pendingMarks]) {
      try {
        await this.writeMark(key);
        this.pendingMarks.delete(key);
      } catch {
        return; // CSDL vẫn chưa trả lời: lượt sau thử tiếp
      }
    }
    this.logger.log('Đã ghi bù dấu "đã gửi" cho các email gửi lúc CSDL chuyển đổi');
  }
  private writeMark(key: string) {
    return this.db!.query(
      `INSERT INTO email_deliveries (delivery_key, status, node, sent_at) VALUES ($1, 'sent', $2, now())
       ON CONFLICT (delivery_key) DO UPDATE SET status = 'sent', node = EXCLUDED.node, sent_at = now()`,
      [key, NODE_ID],
    );
  }

  @EventPattern('booking.confirmed')
  async handleBookingConfirmed(@Payload() data: any, @Ctx() context: RmqContext) {
    const parent = data?.traceparent ? propagation.extract(ROOT_CONTEXT, { traceparent: data.traceparent }) : otelContext.active();
    return tracer.startActiveSpan('email vé (booking.confirmed)', { kind: SpanKind.CONSUMER, attributes: { 'booking.request_id': String(data?.requestId || '') } }, parent, async (span) => {
      try {
        return await this.handleConfirmed(data, context);
      } catch (e) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(e?.message || e) });
        throw e;
      } finally {
        span.end();
      }
    });
  }

  private async handleConfirmed(data: any, context: RmqContext) {
    const channel = context.getChannelRef();
    const msg = context.getMessage();
    const key = data?.requestId || data?.bookingId;

    const claim = await this.claim(key);
    if (claim === 'sent') {
      this.logger.log(`Bỏ qua sự kiện trùng của đơn ${key} (đã gửi email trước đó)`);
      return channel.ack(msg);
    }
    if (claim === 'busy') {
      // Dịch vụ email ở máy kia đang gửi đúng đơn này: đợi một lúc, lát nữa sẽ thấy 'sent' và bỏ qua (không tính là lần lỗi)
      this.logger.log(`Đơn ${key} đang được dịch vụ email khác gửi — đợi rồi kiểm tra lại`);
      return this.retryLater(channel, msg, 'đang được máy khác gửi', false);
    }
    // Sự kiện kiểu cũ (một vé) vẫn xử lý được
    const tickets: Ticket[] = (data?.tickets?.length ? [...data.tickets] : [{ bookingId: data?.bookingId, seatCode: data?.seatCode, price: data?.price }])
      .sort((a, b) => String(a.seatCode).localeCompare(String(b.seatCode), 'en', { numeric: true }));

    if (!key || !tickets[0]?.bookingId) {
      return this.deadLetter(channel, msg, 'sự kiện thiếu mã đơn / mã vé');
    }

    if (!data?.email) {
      this.logger.log(`Đơn ${key} (${tickets.map((t) => t.seatCode).join(', ')}) không có email — bỏ qua`);
      this.remember(key);
      return channel.ack(msg);
    }

    try {
      await this.send(data, tickets);
      this.logger.log(`Đã gửi email đơn ${key} tới ${data.email} (${tickets.length} vé)`);
      this.remember(key);
      channel.ack(msg);
    } catch (err) {
      await this.unclaim(key);
      if (isPermanent(err)) return this.deadLetter(channel, msg, `lỗi vĩnh viễn: ${err?.message}`);
      return this.retryLater(channel, msg, err?.message || 'lỗi gửi email', true);
    }
  }

  // Chuyển sang hàng chờ thử lại theo bậc; quá số lần -> DLQ. Không chuyển được (RabbitMQ chập chờn) -> nack để broker giao lại.
  private async retryLater(channel: any, msg: any, reason: string, countsAsFailure: boolean) {
    const headers = { ...(msg.properties?.headers || {}) };
    const attempt = Number(headers['x-attempt'] || 0) + (countsAsFailure ? 1 : 0);
    if (attempt > MAX_ATTEMPTS) return this.deadLetter(channel, msg, `hết ${MAX_ATTEMPTS} lần thử: ${reason}`);
    const tier = countsAsFailure ? tierFor(attempt) : RETRY_TIERS[0];
    try {
      await this.republish(tier.queue, msg, { ...headers, 'x-attempt': attempt, 'x-last-error': String(reason).slice(0, 200) });
      if (countsAsFailure) this.logger.warn(`Chưa gửi được email (${reason}) — lần ${attempt}/${MAX_ATTEMPTS}, thử lại sau ${tier.ttl / 1000} s`);
      channel.ack(msg);
    } catch (e) {
      this.logger.warn(`Không chuyển được sang hàng chờ thử lại (${e?.message}) — trả lại hàng đợi chính`);
      setTimeout(() => { try { channel.nack(msg, false, true); } catch {} }, 3000);
    }
  }

  private async deadLetter(channel: any, msg: any, reason: string) {
    try {
      await this.republish(DLQ, msg, { ...(msg.properties?.headers || {}), 'x-dead-reason': String(reason).slice(0, 300), 'x-dead-at': new Date().toISOString(), 'x-dead-by': NODE_ID });
      this.logger.error(`Chuyển thông điệp vào ${DLQ}: ${reason} (xem/gửi lại: deploy/clusterctl dlq)`);
      channel.ack(msg);
    } catch (e) {
      setTimeout(() => { try { channel.nack(msg, false, true); } catch {} }, 3000);
    }
  }

  // Gửi qua kênh có xác nhận: resolve khi broker đã ghi nhận (với quorum queue: đã nhân bản đa số)
  private republish(queue: string, msg: any, headers: Record<string, any>) {
    return this.retryChannel.sendToQueue(queue, msg.content, {
      persistent: true,
      contentType: msg.properties?.contentType,
      headers,
      timeout: 5000,
    } as any);
  }

  async onModuleDestroy() {
    await this.retryChannel.close().catch(() => {});
    await this.amqpConn.close().catch(() => {});
    await this.db?.end().catch(() => {});
  }

  /**
   * Nhận quyền gửi email cho một đơn (một câu lệnh nguyên tử trên CSDL chính, dùng chung cho cả 2 máy):
   *  - 'mine' : chưa ai gửi, hoặc máy đang gửi đã im quá 60 s (chết giữa chừng), hoặc chính máy này nhận lại -> gửi
   *  - 'sent' : đã gửi rồi (sự kiện trùng do outbox gửi "ít nhất một lần") -> bỏ qua
   *  - 'busy' : máy kia đang gửi dở -> đợi
   * CSDL không trả lời -> dùng bộ nhớ của máy này (vẫn gửi được email, chỉ hiếm khi có thể trùng).
   */
  private async claim(key?: string): Promise<'mine' | 'sent' | 'busy'> {
    if (!key) return 'mine';
    if (this.seen.has(key)) return 'sent';
    if (!this.db) return 'mine';
    try {
      const won = await this.db.query(
        `INSERT INTO email_deliveries (delivery_key, status, node, claimed_at) VALUES ($1, 'sending', $2, now())
         ON CONFLICT (delivery_key) DO UPDATE SET node = EXCLUDED.node, claimed_at = now()
           WHERE email_deliveries.status = 'sending'
             AND (email_deliveries.node = EXCLUDED.node OR email_deliveries.claimed_at < now() - make_interval(secs => $3))
         RETURNING status`,
        [key, NODE_ID, CLAIM_TTL_S],
      );
      this.dbState(true);
      if (won.rowCount) return 'mine';
      const cur = await this.db.query('SELECT status FROM email_deliveries WHERE delivery_key = $1', [key]);
      return cur.rows[0]?.status === 'sent' ? 'sent' : cur.rows.length ? 'busy' : 'mine';
    } catch (e) {
      this.dbState(false, e);
      return 'mine';
    }
  }

  private async unclaim(key?: string) {
    if (!key || !this.db) return;
    await this.db.query(`DELETE FROM email_deliveries WHERE delivery_key = $1 AND status = 'sending' AND node = $2`, [key, NODE_ID]).catch(() => {});
  }

  private remember(key?: string) {
    if (!key) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
    if (!this.db) return;
    this.writeMark(key).catch((e) => {
      this.dbState(false, e);
      this.pendingMarks.add(key);
    });
  }

  private async send(d: any, tickets: Ticket[]) {
    const sentAt = new Date().toISOString();
    const qrs = await Promise.all(tickets.map((t) => QRCode.toBuffer(String(t.bookingId), { margin: 1, width: 160 })));
    const seats = tickets.map((t) => t.seatCode).join(', ');
    const total = d.totalPrice ?? tickets.reduce((s, t) => s + (t.price || 0), 0);

    const rows = tickets.map((t, i) => `
      <tr>
        <td style="padding:12px;border-top:1px solid #e5e5e5;vertical-align:top">
          <div style="font-size:12px;color:#777">GHẾ</div>
          <div style="font-size:26px;font-weight:700;color:#c62828">${esc(t.seatCode)}</div>
          <div style="font-size:13px">${money(t.price)}</div>
          <div style="font-family:monospace;font-size:11px;color:#555;margin-top:6px">Mã vé: ${esc(t.bookingId)}</div>
        </td>
        <td style="padding:12px;border-top:1px solid #e5e5e5;text-align:right"><img src="cid:qr${i}" width="120" height="120" alt="QR vé ${esc(t.seatCode)}"></td>
      </tr>`).join('');

    const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#222">
  <div style="background:#c62828;color:#fff;padding:16px 20px;font-size:20px;font-weight:700">PTIT Cinema</div>
  <div style="padding:20px">
    <p>Chào ${esc(d.userName)},</p>
    <p>Bạn đã đặt thành công <b>${tickets.length} vé</b> xem phim. Đưa mã QR cho nhân viên soát vé khi vào phòng.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0">
      <tr><td style="color:#777;padding:4px 0">Phim</td><td style="text-align:right"><b>${esc(d.movieName)}</b></td></tr>
      <tr><td style="color:#777;padding:4px 0">Suất chiếu</td><td style="text-align:right">${esc(d.showTime)} · ${esc(vnDate(d.startsAt))}</td></tr>
      <tr><td style="color:#777;padding:4px 0">Phòng</td><td style="text-align:right">${esc(d.room)}</td></tr>
      <tr><td style="color:#777;padding:4px 0">Tổng tiền</td><td style="text-align:right"><b>${money(total)}</b>${d.paymentRef ? ` · ${esc(d.paymentRef)}` : ''}</td></tr>
    </table>
    <table style="width:100%;border-collapse:collapse">${rows}</table>
    <p style="font-size:13px;color:#555">Xem lại vé bất cứ lúc nào ở mục “Vé của tôi” trên website (nhập email này và một mã vé).</p>
  </div>
  <div style="border-top:1px solid #e5e5e5;padding:12px 20px;font-size:12px;color:#888;line-height:1.7">
    Đặt vé lúc ${esc(vnTime(d.createdAt))} · đơn xử lý bởi ${esc(label(d.node))}<br>
    Email gửi lúc ${esc(vnTime(sentAt))} · bởi dịch vụ thông báo ${esc(label(NODE_ID))}
  </div>
</div>`;

    await this.mailer.sendMail({
      from: this.from,
      to: `${d.userName} <${d.email}>`,
      subject: `Vé xem phim ${d.movieName} · ${d.showTime} · Ghế ${seats}`,
      html,
      text: `Bạn đã đặt ${tickets.length} vé phim ${d.movieName}, suất ${d.showTime} ${vnDate(d.startsAt)}, ${d.room}. Ghế: ${seats}. Mã vé: ${tickets.map((t) => t.bookingId).join(', ')}`,
      headers: { 'X-Processed-By': d.node || '', 'X-Sent-By': NODE_ID },
      attachments: qrs.map((buf, i) => ({ filename: `ve-${tickets[i].seatCode}.png`, content: buf, cid: `qr${i}` })),
    });
  }
}
