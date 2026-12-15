import { Injectable, OnModuleInit, OnModuleDestroy, Inject, Logger } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { ClientGrpc, ClientProxy, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { firstValueFrom, lastValueFrom, Observable, timeout } from 'rxjs';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import * as os from 'os';
import { Booking } from './entities/booking.entity';
import { OutboxEvent } from './entities/outbox-event.entity';
import { context as otelContext, propagation } from '@opentelemetry/api';

// Ngữ cảnh trace hiện tại dạng header W3C (traceparent), ghi kèm sự kiện outbox: relay gửi sự kiện ở một lượt khác
// (trace khác) nên nếu không mang theo, trace "đặt vé" đứt ở outbox và email không gắn được vào yêu cầu đã sinh ra nó.
// Tắt trace -> propagator rỗng -> không ghi gì.
const currentTraceparent = (): string | undefined => {
  const carrier: Record<string, string> = {};
  propagation.inject(otelContext.active(), carrier);
  return carrier.traceparent;
};
import { Hold } from './entities/hold.entity';

interface ReservedSeats {
  showtimeId: string;
  movieName: string;
  seats?: { seatId: string; seatCode: string; price?: number }[];
  replayed?: boolean;
  heldUntil?: string;
  holdRemainingSeconds?: number;
  room?: string;
  showTime?: string;
  startsAt?: string;
}

export interface RefSeat { seatId: string; showtimeId: string; seatCode: string; bookingRef: string; status: string }

const toDate = (iso?: string | null) => (iso ? new Date(iso) : null);
const isoOrEmpty = (d?: Date | null) => (d ? new Date(d).toISOString() : '');

interface InventoryGrpcService {
  reserveSeats(data: { showtimeId: string; seatIds: string[]; userName: string; bookingRef: string; holdSeconds?: number }): Observable<ReservedSeats>;
  confirmSeats(data: { showtimeId: string; seatIds: string[]; bookingRef: string }): Observable<ReservedSeats>;
  releaseSeats(data: { showtimeId: string; seatIds: string[]; bookingRef: string; onlyHeld?: boolean }): Observable<{ success: boolean; released: number }>;
  listRefSeats(data: { limit: number }): Observable<{ seats?: RefSeat[] }>;
  resetData(data: any): Observable<any>;
}

// requestId do client gửi (UUID, hoặc $request_id 32 ký tự hex của nginx)
const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
// Namespace cố định để sinh mã vé TẤT ĐỊNH từ (requestId, seatId): gửi lại bao nhiêu lần cũng ra cùng một mã vé
const BOOKING_NS = '6f1c2a5e-8b7d-4e3f-9a10-2c4b5d6e7f80';
const INVENTORY_DEADLINE_MS = Number(process.env.INVENTORY_DEADLINE_MS || 2500);
// Thời gian giữ ghế chờ thanh toán (giây)
const HOLD_SECONDS = Number(process.env.HOLD_SECONDS || 300);
// Outbox relay: chu kỳ quét, số sự kiện mỗi lượt, hạn chót chờ RabbitMQ xác nhận (publisher confirm)
const OUTBOX_INTERVAL_MS = Number(process.env.OUTBOX_INTERVAL_MS || 500);
const OUTBOX_BATCH = 50;
const PUBLISH_TIMEOUT_MS = 3000;
// Hợp đồng thuê một lô sự kiện outbox; relay tự dừng ở nửa thời hạn để không gửi khi đã hết quyền
const OUTBOX_LEASE_MS = Number(process.env.OUTBOX_LEASE_MS || 30000);
// Dự phòng khi gọi inventory: phần thời gian để lại cho gateway nhận kết quả và ghi vé
const DEADLINE_MARGIN_MS = 150;

type CommitOutcome = 'committed' | 'absent' | 'unknown';
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
// TypeORM + pg trả [rows, affected] cho UPDATE ... RETURNING, và rows cho SELECT
const rowsOf = (r: any): any[] => (Array.isArray(r?.[0]) ? r[0] : Array.isArray(r) ? r : []);
class FencedOut extends Error {
  constructor(readonly requestId: string) { super(`request ${requestId} đã bị huỷ (hàng rào aborted)`); }
}

@Injectable()
export class BookingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('BookingService');
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';
  inventoryGrpc: InventoryGrpcService;
  private relayTimer: NodeJS.Timeout | null = null;
  private relayBusy = false;
  private relayFailing = false;
  private lastCleanup = 0;

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(Hold)
    private readonly holdRepo: Repository<Hold>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @Inject('INVENTORY_PACKAGE')
    private readonly clientGrpc: ClientGrpc,
    @Inject('RABBITMQ_CLIENT')
    private readonly rabbitClient: ClientProxy,
  ) {}

  onModuleInit() {
    this.inventoryGrpc = this.clientGrpc.getService<InventoryGrpcService>('InventoryService');
    this.relayTimer = setInterval(() => this.relayOutbox(), OUTBOX_INTERVAL_MS);
    this.relayTimer.unref();
    console.log(`[BOOKING-SERVICE] [${this.nodeId}] Initialized on ${this.hostname}. Connected to Inventory gRPC & RabbitMQ (outbox relay mỗi ${OUTBOX_INTERVAL_MS} ms).`);
  }

  onModuleDestroy() {
    if (this.relayTimer) clearInterval(this.relayTimer);
  }

  /**
   * Saga đặt vé (1..N ghế, nguyên tử):
   *   1. requestId đã có vé -> trả lại đúng kết quả cũ (idempotent: client/LB gửi lại không bị báo "ghế đã bán")
   *   2. inventory.ReserveSeats  — giữ TẤT CẢ ghế trong một giao dịch, gắn bookingRef = requestId
   *   3. Lưu vé + sự kiện outbox trong CÙNG một giao dịch (mã vé tất định, ON CONFLICT DO NOTHING)
   *      -> lỗi: bước bù trừ inventory.ReleaseSeats nhả đúng các ghế của requestId này
   *   4. Outbox relay (chạy nền) đẩy sự kiện booking.confirmed sang RabbitMQ, chờ xác nhận rồi mới đánh dấu đã gửi
   */
  async createBooking(showtimeId: string, seatIds: string[], userName: string, rawRequestId?: string, email?: string, budgetMs = Infinity) {
    const ids = [...new Set((seatIds || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Chưa chọn ghế nào' });
    }
    const requestId = rawRequestId && REQUEST_ID_RE.test(rawRequestId) ? rawRequestId : uuidv4();
    console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] Received booking request user=${userName} showtime=${showtimeId} seats=${ids.join(',')} requestId=${requestId}`);

    // 1. Yêu cầu lặp lại -> trả kết quả cũ
    const previous = await this.bookingRepo.find({ where: { requestId } });
    if (previous.length) {
      this.assertSameRequest(previous, showtimeId, ids);
      console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] Replay requestId=${requestId} -> ${previous.length} vé đã có`);
      return this.toResponse(previous, requestId, true);
    }

    // 2. Giữ ghế (nguyên tử) bên inventory
    const reserved = await this.reserveOrCompensate(showtimeId, ids, userName, requestId, 0, budgetMs);
    const seats = reserved.seats || [];

    // 3. Lưu vé + outbox trong một giao dịch
    const rows = seats.map((s) =>
      this.bookingRepo.create({
        id: uuidv5(`${requestId}:${s.seatId}`, BOOKING_NS),
        requestId,
        seatId: s.seatId,
        seatCode: s.seatCode,
        movieName: reserved.movieName,
        room: reserved.room || null,
        showTime: reserved.showTime || null,
        startsAt: toDate(reserved.startsAt),
        price: s.price ?? null,
        showtimeId,
        userName,
        email: email || null,
        status: 'CONFIRMED',
        node: this.nodeId,
      }),
    );
    let inserted = 0;
    try {
      inserted = await this.dataSource.transaction(async (manager) => {
        // Hàng rào: yêu cầu này đã bị một lần bù trừ trước đó huỷ (ghế có thể đã bị nhả) -> không được ghi vé nữa
        if ((await this.fence(manager, requestId, 'committed')) !== 'committed') throw new FencedOut(requestId);
        return this.insertBookingsWithOutbox(manager, rows);
      });
    } catch (err) {
      if (err instanceof FencedOut) {
        // Ghế vừa giữ lại dưới mã này phải trả: hàng rào đã "aborted" nên chắc chắn không bao giờ có vé cho mã này
        await this.compensateFenced(showtimeId, ids, requestId, 'request đã bị huỷ trước đó');
        throw new RpcException({ code: status.UNAVAILABLE, message: 'Yêu cầu đặt vé này đã bị huỷ do lỗi trước đó (ghế đã được nhả), vui lòng đặt lại.' });
      }
      // Lệnh COMMIT có thể đã thành công dù kết nối đứt -> chỉ nhả ghế khi CHẮC CHẮN vé chưa được ghi
      const outcome = await this.commitOutcome(requestId, rows.length);
      if (outcome === 'absent') {
        await this.compensateFenced(showtimeId, ids, requestId, `save failed: ${err?.message}`);
        throw new RpcException({
          code: status.UNAVAILABLE,
          message: 'Không lưu được vé (CSDL đang chuyển đổi). Ghế đã được nhả, vui lòng thử lại.',
        });
      }
      if (outcome === 'unknown') throw this.outcomeUnknown(requestId, err);
    }

    const saved = await this.bookingRepo.find({ where: { requestId } });
    if (inserted) setImmediate(() => this.relayOutbox()); // gửi ngay, không đợi chu kỳ quét
    return this.toResponse(saved, requestId, inserted === 0);
  }

  /**
   * Outbox relay "ít nhất một lần" (at-least-once), nhiều bản sao booking-service chạy song song:
   *   1. NHẬN một lô sự kiện bằng hợp đồng thuê ngắn: một lệnh UPDATE ... RETURNING trong giao dịch vài ms
   *      (FOR UPDATE SKIP LOCKED -> hai bản sao không nhận trùng lô).
   *   2. Gửi từng sự kiện sang RabbitMQ NGOÀI giao dịch, chờ publisher confirm.
   *   3. Đánh dấu sent_at từng sự kiện đã được xác nhận.
   * Bản cũ giữ giao dịch + khoá dòng suốt lúc chờ mạng (tới 50 × 3 s): RabbitMQ chậm là giao dịch kéo dài,
   * giữ khoá và cản VACUUM. Bản sao chết giữa chừng -> hợp đồng hết hạn, bản khác nhận lại (notification tự bỏ bản trùng).
   */
  private async relayOutbox() {
    if (this.relayBusy) return;
    this.relayBusy = true;
    const t0 = Date.now();
    let claimed: { id: string; pattern: string; payload: any; created_at: Date }[] = [];
    try {
      claimed = rowsOf(await this.dataSource.query(
        `UPDATE outbox_events SET locked_until = now() + make_interval(secs => $2::float8 / 1000), attempts = attempts + 1
         WHERE id IN (SELECT id FROM outbox_events
                      WHERE sent_at IS NULL AND (locked_until IS NULL OR locked_until < now())
                      ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, pattern, payload, created_at`,
        [OUTBOX_BATCH, OUTBOX_LEASE_MS],
      )).sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

      let done = 0;
      for (const ev of claimed) {
        // Gần hết hạn thuê thì dừng: phần còn lại để lượt sau (tránh gửi khi bản sao khác đã có quyền nhận lại)
        if (Date.now() - t0 > OUTBOX_LEASE_MS / 2) break;
        await lastValueFrom(
          this.rabbitClient.emit(ev.pattern, { ...ev.payload, timestamp: new Date().toISOString() }).pipe(timeout(PUBLISH_TIMEOUT_MS)),
          { defaultValue: undefined },
        );
        // Đã được RabbitMQ xác nhận; ghi sent_at lỗi thì sự kiện được gửi lại sau khi hết hạn thuê (vẫn đúng: ít nhất một lần)
        await this.dataSource.query(`UPDATE outbox_events SET sent_at = now(), locked_until = NULL WHERE id = $1`, [ev.id]);
        done++;
        console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] Published event ${ev.pattern} user=${ev.payload?.userName} booking=${ev.payload?.bookingId}`);
      }
      await this.releaseLease(claimed.slice(done).map((e) => e.id), 0);
      if (this.relayFailing) this.logger.log('[OUTBOX] RabbitMQ/CSDL đã trở lại — tiếp tục gửi sự kiện');
      this.relayFailing = false;
      if (Date.now() - this.lastCleanup > 10 * 60_000) {
        this.lastCleanup = Date.now();
        await this.dataSource.query(`DELETE FROM outbox_events WHERE sent_at < now() - interval '1 day'`);
        await this.dataSource.query(`DELETE FROM request_fences WHERE decided_at < now() - interval '7 days'`);
      }
      return done;
    } catch (err) {
      // Gửi lỗi: trả các sự kiện chưa gửi về hàng chờ sau 2 s (không đợi hết 30 s hạn thuê)
      await this.releaseLease(claimed.map((e) => e.id), 2000);
      if (!this.relayFailing) this.logger.warn(`[OUTBOX] Chưa gửi được sự kiện (${err?.message}) — sẽ thử lại`);
      this.relayFailing = true;
      return 0;
    } finally {
      this.relayBusy = false;
    }
  }

  // Trả hợp đồng thuê của các sự kiện CHƯA gửi (sự kiện đã có sent_at không bị đụng tới)
  private async releaseLease(ids: string[], delayMs: number) {
    if (!ids.length) return;
    await this.dataSource
      .query(
        `UPDATE outbox_events SET locked_until = CASE WHEN $2::int > 0 THEN now() + make_interval(secs => $2::float8 / 1000) END
         WHERE id = ANY($1) AND sent_at IS NULL`,
        [ids, delayMs],
      )
      .catch(() => {}); // CSDL không trả lời -> hợp đồng tự hết hạn
  }

  // Ghi vé + sự kiện outbox (dùng chung cho đặt thẳng và chốt đơn giữ chỗ). Trả số vé mới ghi.
  private async insertBookingsWithOutbox(manager: EntityManager, rows: Booking[]): Promise<number> {
    const result = await manager
      .createQueryBuilder()
      .insert()
      .into(Booking)
      .values(rows)
      .orIgnore() // một bản sao khác đang xử lý cùng requestId đã ghi trước -> không tạo trùng
      .returning(['id', 'created_at'])
      .execute();
    const fresh: { id: string; created_at: Date }[] = result.raw || [];
    if (fresh.length) {
      // Một sự kiện cho cả đơn -> khách nhận MỘT email chứa mọi vé của đơn
      const list = fresh.map((r) => ({ b: rows.find((x) => x.id === r.id)!, createdAt: new Date(r.created_at).toISOString() }));
      const first = list[0].b;
      await manager.insert(OutboxEvent, {
        id: uuidv4(),
        pattern: 'booking.confirmed',
        payload: {
          requestId: first.requestId,
          bookingId: first.id,
          tickets: list.map(({ b }) => ({ bookingId: b.id, seatCode: b.seatCode, price: b.price ?? 0 })),
          totalPrice: list.reduce((t, { b }) => t + (b.price ?? 0), 0),
          movieName: first.movieName,
          showtimeId: first.showtimeId,
          room: first.room,
          showTime: first.showTime,
          startsAt: isoOrEmpty(first.startsAt),
          userName: first.userName,
          email: first.email,
          paymentMethod: first.paymentMethod,
          paymentRef: first.paymentRef,
          createdAt: list[0].createdAt,
          traceparent: currentTraceparent(),
          node: this.nodeId,
          processedByHost: this.hostname,
        },
      } as any);
    }
    return fresh.length;
  }

  /**
   * Ba kết quả của một lệnh ghi phân tán: ĐÃ ghi, CHƯA ghi, hoặc KHÔNG RÕ (CSDL không trả lời).
   * Chỉ kết luận "chưa ghi" khi đọc được CSDL HAI lần cách nhau 1 s mà không thấy vé: một COMMIT đang dở
   * trên kết nối vừa đứt có thể hiện ra muộn, và nhả ghế của một vé đã ghi là bán trùng ghế.
   */
  private async commitOutcome(requestId: string, expected: number): Promise<CommitOutcome> {
    let absentSeen = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const n = await this.bookingRepo.count({ where: { requestId } });
        if (n === expected) return 'committed';
        if (n !== 0) return 'unknown';
        if (++absentSeen >= 2) return 'absent';
      } catch {
        // CSDL chưa trả lời (đang failover) -> thử lại
      }
      await sleep(attempt === 0 ? 1000 : 500);
    }
    return 'unknown';
  }

  private async holdOutcome(holdId: string): Promise<CommitOutcome> {
    let absentSeen = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        if (await this.holdRepo.count({ where: { id: holdId } })) return 'committed';
        if (++absentSeen >= 2) return 'absent';
      } catch {}
      await sleep(attempt === 0 ? 1000 : 500);
    }
    return 'unknown';
  }

  // Không rõ đã ghi hay chưa: GIỮ NGUYÊN ghế (vẫn gắn mã đơn), báo client gửi lại cùng mã -> đường idempotent trả đúng kết quả.
  // Client không quay lại thì job đối soát xử lý (ghế có mã đơn mà không có vé, quá hạn -> nhả).
  private outcomeUnknown(ref: string, err: any) {
    this.logger.warn(`[SAGA] Kết quả ghi vé requestId=${ref} CHƯA RÕ (${err?.message}) — giữ nguyên ghế, chờ client gửi lại hoặc đối soát`);
    return new RpcException({
      code: status.UNAVAILABLE,
      message: 'Hệ thống đang chuyển đổi CSDL nên chưa xác nhận được vé. Vui lòng bấm lại — sẽ không bị đặt hay trừ tiền hai lần.',
    });
  }

  // Hạn chót cho lời gọi inventory: không vượt phần thời gian gateway còn chờ (deadline lan truyền)
  private inventoryDeadline(budgetMs: number): number {
    const ms = Math.min(INVENTORY_DEADLINE_MS, budgetMs - DEADLINE_MARGIN_MS);
    if (ms < 100) {
      // Gateway sắp bỏ cuộc: không bắt đầu việc mới mà chắc chắn sẽ bị bỏ dở
      throw new RpcException({ code: status.DEADLINE_EXCEEDED, message: 'Hết thời gian chờ trước khi kịp xử lý, vui lòng thử lại' });
    }
    return ms;
  }

  // Gọi inventory giữ/đặt ghế; hết hạn chót hoặc mất kết nối thì nhả theo ref (inventory CÓ THỂ đã giữ ghế)
  private async reserveOrCompensate(showtimeId: string, ids: string[], userName: string, ref: string, holdSeconds = 0, budgetMs = Infinity): Promise<ReservedSeats> {
    const deadlineMs = this.inventoryDeadline(budgetMs);
    try {
      return await firstValueFrom(
        this.inventoryGrpc.reserveSeats({ showtimeId, seatIds: ids, userName, bookingRef: ref, holdSeconds }).pipe(timeout(deadlineMs)),
      );
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      if (timedOut || err?.code === status.UNAVAILABLE || err?.code === status.DEADLINE_EXCEEDED) {
        // Kết quả KHÔNG RÕ (inventory có thể đã giữ ghế). Lệnh nhả này có thể tới inventory MUỘN, sau khi lần gửi lại
        // cùng mã đã bán xong ghế -> không bao giờ được nhả ghế đã chốt:
        //   giữ chỗ (holdSeconds > 0): chỉ nhả ghế đang 'held'; ghế 'booked' chỉ có sau khi thanh toán chốt đơn
        //   đặt thẳng: ghế giữ ở dạng 'booked' -> phải thắng hàng rào "aborted" trước rồi mới nhả
        const why = timedOut ? 'reserve timeout' : 'inventory unavailable';
        if (holdSeconds > 0) await this.compensate(showtimeId, ids, ref, why, true);
        else await this.compensateFenced(showtimeId, ids, ref, why);
      }
      throw new RpcException({
        // Hết hạn chót -> DEADLINE_EXCEEDED (4) để gateway trả 504 và circuit breaker ghi nhận lỗi
        code: timedOut ? status.DEADLINE_EXCEEDED : err?.code || status.UNKNOWN,
        message: err?.details || err?.message || 'Failed to reserve seat in inventory',
      });
    }
  }

  // ------------------------------------------------------------------------------------------
  // Luồng có thanh toán (trang web): GIỮ CHỖ (có hạn) -> THANH TOÁN -> CHỐT VÉ, hoặc HUỶ / HẾT HẠN
  // ------------------------------------------------------------------------------------------

  async createHold(showtimeId: string, seatIds: string[], userName: string, rawRequestId?: string, email?: string, budgetMs = Infinity) {
    const ids = [...new Set((seatIds || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Chưa chọn ghế nào' });
    }
    const holdId = rawRequestId && REQUEST_ID_RE.test(rawRequestId) ? rawRequestId : uuidv4();
    const existing = await this.holdRepo.findOne({ where: { id: holdId } });
    if (existing) {
      if (existing.showtimeId !== showtimeId || existing.seats.map((s) => s.seatId).sort().join(',') !== [...ids].sort().join(',')) {
        throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'requestId này đã được dùng cho một yêu cầu đặt vé khác' });
      }
      if (existing.status !== 'HELD') return this.holdResponse(existing, 0, true);
    }

    // Giữ ghế bên inventory (đơn HELD gửi lại -> inventory trả thời gian còn lại, hoặc giữ lại nếu vừa hết hạn mà ghế còn trống)
    const reserved = await this.reserveOrCompensate(showtimeId, ids, userName, holdId, HOLD_SECONDS, budgetMs);
    const expiresAt = reserved.heldUntil ? new Date(reserved.heldUntil) : null;
    if (existing) {
      if (!reserved.replayed) await this.holdRepo.update({ id: holdId }, { expiresAt }).catch(() => {});
      return this.holdResponse({ ...existing, expiresAt: expiresAt || existing.expiresAt }, reserved.holdRemainingSeconds || 0, true);
    }

    const hold = this.holdRepo.create({
      id: holdId,
      showtimeId,
      movieName: reserved.movieName,
      room: reserved.room || null,
      showTime: reserved.showTime || null,
      startsAt: toDate(reserved.startsAt),
      seats: (reserved.seats || []).map((s) => ({ seatId: s.seatId, seatCode: s.seatCode, price: s.price ?? 0 })),
      userName,
      email: email || null,
      expiresAt,
      status: 'HELD',
    });
    try {
      await this.holdRepo.createQueryBuilder().insert().into(Hold).values(hold).orIgnore().execute();
    } catch (err) {
      // Như ghi vé: chỉ nhả ghế khi chắc đơn giữ chỗ chưa được ghi; không rõ thì để ghế tự hết hạn giữ chỗ
      const outcome = await this.holdOutcome(holdId);
      if (outcome === 'absent') {
        await this.compensate(showtimeId, ids, holdId, `save hold failed: ${err?.message}`, true);
        throw new RpcException({ code: status.UNAVAILABLE, message: 'Chưa giữ được ghế (CSDL đang chuyển đổi), vui lòng thử lại.' });
      }
      if (outcome === 'unknown') throw this.outcomeUnknown(holdId, err);
    }
    console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] Hold ${holdId} user=${userName} seats=${hold.seats.map((s) => s.seatCode).join(',')} còn ${reserved.holdRemainingSeconds}s`);
    return this.holdResponse(hold, reserved.holdRemainingSeconds || 0, !!reserved.replayed);
  }

  /**
   * Thanh toán + chốt vé (saga):
   *   1. Thanh toán (MÔ PHỎNG — chỗ gắn cổng thanh toán thật như VNPay/MoMo), mã giao dịch tất định theo holdId
   *   2. inventory.ConfirmSeats: held -> booked, chỉ khi CHƯA hết hạn giữ chỗ
   *   3. Ghi vé + outbox + đánh dấu đơn CONFIRMED trong một giao dịch
   *   Lỗi ở 2 -> hoàn tiền (mô phỏng); lỗi ở 3 -> trả ghế + hoàn tiền. Gọi lại cùng holdId luôn an toàn.
   */
  async confirmHold(holdId: string, paymentMethod: string, budgetMs = Infinity) {
    const hold = await this.holdRepo.findOne({ where: { id: holdId } });
    if (!hold) throw new RpcException({ code: status.NOT_FOUND, message: 'Không tìm thấy đơn giữ chỗ' });
    if (hold.status === 'CONFIRMED') {
      const list = await this.bookingRepo.find({ where: { requestId: holdId } });
      if (list.length) return this.toResponse(list, holdId, true);
    }
    if (hold.status === 'RELEASED') throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Đơn giữ chỗ đã được huỷ' });
    if (hold.status === 'EXPIRED') throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Hết thời gian giữ ghế — ghế đã được trả lại cho người khác' });
    if (hold.status === 'FAILED') throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Đơn này đã thất bại và được hoàn tiền, vui lòng đặt lại' });

    const seatIds = hold.seats.map((s) => s.seatId);
    const total = hold.seats.reduce((t, s) => t + (s.price || 0), 0);
    // 1. Thanh toán mô phỏng
    const paymentRef = `PAY-${uuidv5(`pay:${holdId}`, BOOKING_NS).slice(0, 8).toUpperCase()}`;
    console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] [PAYMENT] (mô phỏng) ${paymentMethod} ${total}đ hold=${holdId} -> ${paymentRef}`);

    // Ghi nhận thanh toán vào đơn trước khi chốt ghế: nếu các bước sau "không rõ kết quả", job đối soát
    // biết đơn này ĐÃ trả tiền và hoàn tất tiếp (ghi vé) thay vì trả ghế. CSDL không ghi được -> dừng ở đây, chưa đụng ghế.
    await this.holdRepo.update({ id: holdId, status: 'HELD' }, { paymentMethod, paymentRef });

    // 2. Chốt ghế
    try {
      await firstValueFrom(this.inventoryGrpc.confirmSeats({ showtimeId: hold.showtimeId, seatIds, bookingRef: holdId }).pipe(timeout(this.inventoryDeadline(budgetMs))));
    } catch (err) {
      if (err?.code === status.FAILED_PRECONDITION) {
        await this.holdRepo.update({ id: holdId }, { status: 'EXPIRED' }).catch(() => {});
        this.logger.warn(`[PAYMENT] (mô phỏng) Hoàn ${total}đ cho ${paymentRef}: hết thời gian giữ ghế`);
        throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Hết thời gian giữ ghế — ghế đã được trả lại. Bạn chưa bị trừ tiền, vui lòng chọn lại ghế.' });
      }
      // Hết hạn chót / mất kết nối: không biết đã chốt chưa -> client gửi lại cùng holdId (ConfirmSeats idempotent)
      throw new RpcException({ code: status.UNAVAILABLE, message: 'Hệ thống đang bận, vui lòng bấm thanh toán lại (sẽ không bị trừ tiền hai lần)' });
    }

    // 3. Ghi vé
    const rows = this.holdTickets(hold, paymentMethod, paymentRef);
    let inserted = 0;
    try {
      inserted = await this.writeConfirmedHold(hold, rows, paymentMethod, paymentRef);
    } catch (err) {
      if (err instanceof RpcException && (err.getError() as any)?.code === status.FAILED_PRECONDITION) throw err; // đơn đã bị huỷ / hết hạn
      // Ghế lúc này đã 'booked' bên inventory: nhả nhầm khi vé thật ra đã ghi = bán trùng ghế -> chỉ nhả khi chắc chắn
      const outcome = await this.commitOutcome(holdId, rows.length);
      if (outcome === 'absent') {
        // Hàng rào trên dòng đơn: chuyển HELD -> FAILED TRƯỚC khi nhả ghế. Một lần bấm thanh toán lại song song (máy khác)
        // hoặc đã ghi vé xong (đơn CONFIRMED -> không đổi được, không nhả), hoặc sẽ bị từ chối vì đơn không còn HELD.
        const fenced = await this.holdRepo.update({ id: holdId, status: 'HELD' }, { status: 'FAILED' }).then((r) => !!r.affected).catch(() => false);
        if (!fenced) throw this.outcomeUnknown(holdId, err);
        await this.compensate(hold.showtimeId, seatIds, holdId, `confirm save failed: ${err?.message}`);
        this.logger.warn(`[PAYMENT] (mô phỏng) Hoàn ${total}đ cho ${paymentRef}: không lưu được vé`);
        throw new RpcException({ code: status.UNAVAILABLE, message: 'Không lưu được vé (CSDL đang chuyển đổi). Đã hoàn tiền và trả ghế, vui lòng đặt lại.' });
      }
      // Không rõ: đơn vẫn HELD, ghế vẫn 'booked' theo mã đơn; bấm thanh toán lại cùng holdId sẽ ghi nốt vé (idempotent)
      if (outcome === 'unknown') throw this.outcomeUnknown(holdId, err);
    }
    const saved = await this.bookingRepo.find({ where: { requestId: holdId } });
    if (inserted) setImmediate(() => this.relayOutbox());
    return this.toResponse(saved, holdId, inserted === 0);
  }

  private holdTickets(hold: Hold, paymentMethod: string, paymentRef: string): Booking[] {
    return hold.seats.map((s) =>
      this.bookingRepo.create({
        id: uuidv5(`${hold.id}:${s.seatId}`, BOOKING_NS),
        requestId: hold.id,
        seatId: s.seatId,
        seatCode: s.seatCode,
        movieName: hold.movieName,
        room: hold.room,
        showTime: hold.showTime,
        startsAt: hold.startsAt,
        price: s.price ?? null,
        showtimeId: hold.showtimeId,
        userName: hold.userName,
        email: hold.email,
        paymentMethod,
        paymentRef,
        status: 'CONFIRMED',
        node: this.nodeId,
      }),
    );
  }

  // Vé + outbox + đơn CONFIRMED trong MỘT giao dịch (mã vé tất định -> ghi lại bao nhiêu lần cũng không trùng)
  private writeConfirmedHold(hold: Hold, rows: Booking[], paymentMethod: string, paymentRef: string): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      const n = await this.insertBookingsWithOutbox(manager, rows);
      // Chỉ ghi vé khi đơn còn HELD (hoặc đã CONFIRMED bởi lần ghi trước — ghi lại không tạo trùng). Đơn đã FAILED /
      // EXPIRED / RELEASED nghĩa là ghế có thể đã bị nhả cho người khác -> huỷ cả giao dịch, không để vé trỏ vào ghế đó.
      const r = await manager.createQueryBuilder().update(Hold).set({ status: 'CONFIRMED', paymentMethod, paymentRef })
        .where('id = :id AND status IN (:...ok)', { id: hold.id, ok: ['HELD', 'CONFIRMED'] }).execute();
      if (!r.affected) throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Đơn giữ chỗ đã bị huỷ hoặc hết hạn — không ghi vé. Bạn chưa bị trừ tiền.' });
      return n;
    });
  }

  // Đối soát: đơn đã trả tiền, ghế đã chốt bên inventory nhưng vé chưa ghi (kết quả "không rõ" lúc failover) -> ghi nốt
  async completePaidHold(hold: Hold): Promise<number> {
    const paymentRef = hold.paymentRef || `PAY-${uuidv5(`pay:${hold.id}`, BOOKING_NS).slice(0, 8).toUpperCase()}`;
    const paymentMethod = hold.paymentMethod || 'ewallet';
    const n = await this.writeConfirmedHold(hold, this.holdTickets(hold, paymentMethod, paymentRef), paymentMethod, paymentRef);
    if (n) setImmediate(() => this.relayOutbox());
    return n;
  }

  async releaseHold(holdId: string, budgetMs = Infinity) {
    const hold = await this.holdRepo.findOne({ where: { id: holdId } });
    if (!hold) throw new RpcException({ code: status.NOT_FOUND, message: 'Không tìm thấy đơn giữ chỗ' });
    if (hold.status === 'CONFIRMED') {
      throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Đơn đã thanh toán, không thể huỷ giữ chỗ' });
    }
    if (hold.status === 'HELD') {
      // onlyHeld: không bao giờ nhả ghế đã chốt (nếu bước thanh toán đang chạy song song)
      await firstValueFrom(
        this.inventoryGrpc.releaseSeats({ showtimeId: hold.showtimeId, seatIds: hold.seats.map((s) => s.seatId), bookingRef: holdId, onlyHeld: true }).pipe(timeout(this.inventoryDeadline(budgetMs))),
      );
      await this.holdRepo.update({ id: holdId }, { status: 'RELEASED' });
      hold.status = 'RELEASED';
      console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] Hold ${holdId} đã huỷ, trả ${hold.seats.length} ghế`);
    }
    return this.holdResponse(hold, 0, false);
  }

  private holdResponse(h: Hold, remaining: number, replayed: boolean) {
    const seats = [...h.seats].sort((a, b) => a.seatCode.localeCompare(b.seatCode, 'en', { numeric: true }));
    return {
      holdId: h.id,
      showtimeId: h.showtimeId,
      movieName: h.movieName || '',
      room: h.room || '',
      showTime: h.showTime || '',
      startsAt: isoOrEmpty(h.startsAt),
      userName: h.userName,
      seats,
      totalPrice: seats.reduce((t, s) => t + (s.price || 0), 0),
      expiresAt: h.expiresAt ? new Date(h.expiresAt).toISOString() : '',
      holdRemainingSeconds: h.status === 'HELD' ? remaining : 0,
      status: h.status,
      replayed,
      processedByHost: this.hostname,
    };
  }

  // Cùng requestId nhưng khác suất/ghế -> client dùng lại khoá sai cách
  private assertSameRequest(previous: Booking[], showtimeId: string, ids: string[]) {
    const prevSeats = previous.map((b) => b.seatId).sort().join(',');
    if (previous[0].showtimeId !== showtimeId || prevSeats !== [...ids].sort().join(',')) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'requestId này đã được dùng cho một yêu cầu đặt vé khác' });
    }
  }

  // Bước bù trừ của Saga, thử lại vài lần; vẫn lỗi thì ghi log để đối soát
  // Dòng quyết định của một requestId (đường đặt thẳng): ghi "want" nếu chưa ai quyết, trả quyết định cuối cùng.
  // ON CONFLICT DO UPDATE khoá dòng -> lần ghi vé và lần bù trừ chạy song song xếp hàng trên đúng dòng này.
  async fence(manager: { query: (sql: string, p: any[]) => Promise<any> }, requestId: string, want: 'committed' | 'aborted'): Promise<string> {
    const rows = rowsOf(await manager.query(
      `INSERT INTO request_fences (request_id, state) VALUES ($1, $2)
       ON CONFLICT (request_id) DO UPDATE SET state = request_fences.state RETURNING state`,
      [requestId, want],
    ));
    return rows[0]?.state || '';
  }

  // Bù trừ đường đặt thẳng: chỉ nhả ghế (kể cả 'booked') khi đã thắng hàng rào "aborted"; vé đã ghi -> không nhả.
  // Không ghi được hàng rào (CSDL đang chuyển đổi) -> KHÔNG nhả: để đối soát xử lý sau, thà giữ ghế còn hơn bán trùng.
  private async compensateFenced(showtimeId: string, seatIds: string[], requestId: string, reason: string) {
    const state = await this.fence(this.dataSource, requestId, 'aborted').catch(() => '');
    if (state !== 'aborted') {
      this.logger.warn(`[SAGA] Không nhả ghế requestId=${requestId} (${reason}): ${state === 'committed' ? 'vé đã được ghi bởi lần gửi lại' : 'chưa ghi được hàng rào — để đối soát'}`);
      return;
    }
    await this.compensate(showtimeId, seatIds, requestId, reason);
  }

  async abortRequest(requestId: string) {
    return this.fence(this.dataSource, requestId, 'aborted');
  }

  private async compensate(showtimeId: string, seatIds: string[], requestId: string, reason: string, onlyHeld = false) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await firstValueFrom(
          this.inventoryGrpc.releaseSeats({ showtimeId, seatIds, bookingRef: requestId, onlyHeld }).pipe(timeout(INVENTORY_DEADLINE_MS)),
        );
        this.logger.warn(`[SAGA] Bù trừ requestId=${requestId} (${reason}): nhả ${r?.released ?? 0} ghế`);
        return;
      } catch (err) {
        await new Promise((ok) => setTimeout(ok, 300 * attempt));
      }
    }
    this.logger.error(`[SAGA] KHÔNG nhả được ghế requestId=${requestId} showtime=${showtimeId} seats=${seatIds.join(',')} (${reason}) — cần đối soát`);
  }

  private toResponse(list: Booking[], requestId: string, replayed: boolean) {
    const sorted = [...list].sort((a, b) => String(a.seatCode).localeCompare(String(b.seatCode), 'en', { numeric: true }));
    const first = sorted[0];
    const iso = (d?: Date) => (d ? d.toISOString() : new Date().toISOString());
    return {
      success: true,
      requestId,
      replayed,
      // Các trường của vé đầu tiên: giữ tương thích với client cũ (đặt 1 ghế)
      bookingId: first.id,
      paymentMethod: first.paymentMethod || '',
      paymentRef: first.paymentRef || '',
      seatId: first.seatId,
      seatCode: first.seatCode,
      movieName: first.movieName,
      room: first.room || '',
      showTime: first.showTime || '',
      startsAt: isoOrEmpty(first.startsAt),
      showtimeId: first.showtimeId,
      userName: first.userName,
      status: first.status,
      createdAt: iso(first.createdAt),
      tickets: sorted.map((b) => ({ bookingId: b.id, seatId: b.seatId, seatCode: b.seatCode, createdAt: iso(b.createdAt), price: b.price ?? 0 })),
      totalPrice: sorted.reduce((t, b) => t + (b.price ?? 0), 0),
      processedByHost: this.hostname,
      timestamp: new Date().toISOString(),
    };
  }

  async getBooking(bookingId: string) {
    const booking = await this.bookingRepo.findOne({ where: { id: bookingId } });
    if (!booking) {
      throw new RpcException({ code: 5, message: `Booking ${bookingId} not found` });
    }
    return {
      id: booking.id,
      seatId: booking.seatId,
      seatCode: booking.seatCode || '',
      movieName: booking.movieName || '',
      requestId: booking.requestId || '',
      price: booking.price ?? 0,
      room: booking.room || '',
      showTime: booking.showTime || '',
      startsAt: isoOrEmpty(booking.startsAt),
      showtimeId: booking.showtimeId,
      userName: booking.userName,
      status: booking.status,
      createdAt: booking.createdAt.toISOString(),
      processedByHost: this.hostname,
    };
  }

  /**
   * "Vé của tôi" không phụ thuộc trình duyệt: nhập email + MỘT mã vé (có trong email xác nhận) -> mọi vé của email đó.
   * Cần cả hai để người khác không liệt kê được vé chỉ bằng email.
   */
  async lookupTickets(email: string, code: string) {
    const mail = String(email || '').trim().toLowerCase();
    const anchor = code ? await this.bookingRepo.findOne({ where: { id: String(code).trim() } }) : null;
    if (!mail || !anchor || (anchor.email || '').toLowerCase() !== mail) {
      throw new RpcException({ code: status.NOT_FOUND, message: 'Không tìm thấy vé khớp với email và mã vé này' });
    }
    const list = await this.bookingRepo
      .createQueryBuilder('b')
      .where('lower(b.email) = :mail', { mail })
      .orderBy('b.created_at', 'DESC')
      .limit(100)
      .getMany();
    return {
      tickets: list.map((b) => ({
        bookingId: b.id,
        seatId: b.seatId,
        seatCode: b.seatCode || '',
        movieName: b.movieName || '',
        showtimeId: b.showtimeId,
        room: b.room || '',
        showTime: b.showTime || '',
        startsAt: isoOrEmpty(b.startsAt),
        price: b.price ?? 0,
        status: b.status,
        userName: b.userName,
        paymentRef: b.paymentRef || '',
        createdAt: isoOrEmpty(b.createdAt),
      })),
    };
  }

  // Trang quản trị: các vé bán gần nhất + doanh thu hôm nay (giờ Việt Nam). Đọc từ CSDL chính.
  async listRecent(limit = 30) {
    const n = Math.max(1, Math.min(Number(limit) || 30, 100));
    const [list, [stats]] = await Promise.all([
      this.bookingRepo.createQueryBuilder('b').where("b.showtime_id <> '1'").orderBy('b.created_at', 'DESC').limit(n).getMany(),
      this.dataSource.query(`
        SELECT count(*)::int AS "ticketsTotal",
               count(*) FILTER (WHERE ((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS "ticketsToday",
               coalesce(sum(price) FILTER (WHERE ((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date), 0)::int AS "revenueToday",
               count(*) FILTER (WHERE node = 'node1')::int AS "byNode1",
               count(*) FILTER (WHERE node = 'node2')::int AS "byNode2"
        FROM bookings WHERE showtime_id <> '1'`),
    ]);
    return {
      tickets: list.map((b) => ({
        bookingId: b.id,
        seatId: b.seatId,
        seatCode: b.seatCode || '',
        movieName: b.movieName || '',
        showtimeId: b.showtimeId,
        room: b.room || '',
        showTime: b.showTime || '',
        startsAt: isoOrEmpty(b.startsAt),
        price: b.price ?? 0,
        status: b.status,
        userName: b.userName,
        paymentRef: b.paymentRef || '',
        createdAt: isoOrEmpty(b.createdAt),
        node: b.node || '',
        requestId: b.requestId || '',
        email: b.email || '',
      })),
      ...stats,
    };
  }

  async resetData() {
    // Chỉ xoá vé của suất demo '1'; vé khách đặt qua trang web (suất 101+) được giữ lại
    await this.bookingRepo.delete({ showtimeId: '1' });
    return { success: true, message: 'Booking data reset successfully' };
  }
}
