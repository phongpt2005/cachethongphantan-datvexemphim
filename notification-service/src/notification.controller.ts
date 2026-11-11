import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload, Ctx, RmqContext } from '@nestjs/microservices';
import * as nodemailer from 'nodemailer';
import * as QRCode from 'qrcode';

// Outbox gửi "ít nhất một lần" -> có thể nhận trùng một sự kiện; nhớ các đơn gần nhất để không gửi email 2 lần
const SEEN_LIMIT = 10_000;
// Gửi email lỗi (máy chủ thư chưa sẵn sàng) -> trả thông điệp về hàng đợi sau một lúc để thử lại
const RETRY_DELAY_MS = 3000;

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
export class NotificationController {
  private readonly logger = new Logger(`Notification ${NODE_ID}`);
  private readonly seen = new Set<string>();
  private readonly mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'mailpit',
    port: Number(process.env.SMTP_PORT || 1025),
    secure: false,
    connectionTimeout: 3000,
    greetingTimeout: 3000,
    socketTimeout: 5000,
  });
  private readonly from = process.env.MAIL_FROM || 'PTIT Cinema <ve@ptit-cinema.local>';

  @EventPattern('booking.confirmed')
  async handleBookingConfirmed(@Payload() data: any, @Ctx() context: RmqContext) {
    const channel = context.getChannelRef();
    const msg = context.getMessage();
    const key = data?.requestId || data?.bookingId;

    if (key && this.seen.has(key)) {
      this.logger.log(`Bỏ qua sự kiện trùng của đơn ${key}`);
      return channel.ack(msg);
    }
    // Sự kiện kiểu cũ (một vé) vẫn xử lý được
    const tickets: Ticket[] = (data?.tickets?.length ? [...data.tickets] : [{ bookingId: data?.bookingId, seatCode: data?.seatCode, price: data?.price }])
      .sort((a, b) => String(a.seatCode).localeCompare(String(b.seatCode), 'en', { numeric: true }));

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
      this.logger.warn(`Chưa gửi được email đơn ${key}: ${err?.message} — thử lại sau ${RETRY_DELAY_MS / 1000} s`);
      setTimeout(() => {
        try { channel.nack(msg, false, true); } catch {}
      }, RETRY_DELAY_MS);
    }
  }

  private remember(key?: string) {
    if (!key) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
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
