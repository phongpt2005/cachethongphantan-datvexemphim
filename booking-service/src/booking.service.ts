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

const toDate = (iso?: string | null) => (iso ? new Date(iso) : null);
const isoOrEmpty = (d?: Date | null) => (d ? new Date(d).toISOString() : '');

interface InventoryGrpcService {
  reserveSeats(data: { showtimeId: string; seatIds: string[]; userName: string; bookingRef: string; holdSeconds?: number }): Observable<ReservedSeats>;
  confirmSeats(data: { showtimeId: string; seatIds: string[]; bookingRef: string }): Observable<ReservedSeats>;
  releaseSeats(data: { showtimeId: string; seatIds: string[]; bookingRef: string; onlyHeld?: boolean }): Observable<{ success: boolean; released: number }>;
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

@Injectable()
export class BookingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('BookingService');
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';
  private inventoryGrpc: InventoryGrpcService;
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
  async createBooking(showtimeId: string, seatIds: string[], userName: string, rawRequestId?: string, email?: string) {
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
    const reserved = await this.reserveOrCompensate(showtimeId, ids, userName, requestId);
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
      inserted = await this.dataSource.transaction((manager) => this.insertBookingsWithOutbox(manager, rows));
    } catch (err) {
      // Lệnh COMMIT có thể đã thành công dù kết nối đứt -> kiểm tra trước khi nhả ghế
      const committed = await this.bookingRepo.find({ where: { requestId } }).catch(() => [] as Booking[]);
      if (committed.length !== rows.length) {
        await this.compensate(showtimeId, ids, requestId, `save failed: ${err?.message}`);
        throw new RpcException({
          code: status.UNAVAILABLE,
          message: 'Không lưu được vé (CSDL đang chuyển đổi). Ghế đã được nhả, vui lòng thử lại.',
        });
      }
    }

    const saved = await this.bookingRepo.find({ where: { requestId } });
    if (inserted) setImmediate(() => this.relayOutbox()); // gửi ngay, không đợi chu kỳ quét
    return this.toResponse(saved, requestId, inserted === 0);
  }

  /**
   * Outbox relay: lấy sự kiện chưa gửi (FOR UPDATE SKIP LOCKED -> nhiều bản sao booking-service
   * không gửi trùng nhau), publish và chờ RabbitMQ xác nhận, rồi mới đánh dấu sent_at.
   * Đảm bảo "ít nhất một lần" (at-least-once); notification-service tự bỏ qua bản trùng.
   */
  private async relayOutbox() {
    if (this.relayBusy) return;
    this.relayBusy = true;
    try {
      const sent = await this.dataSource.transaction(async (manager) => {
        const pending: OutboxEvent[] = await manager
          .getRepository(OutboxEvent)
          .createQueryBuilder('e')
          .where('e.sent_at IS NULL')
          .orderBy('e.created_at', 'ASC')
          .limit(OUTBOX_BATCH)
          .setLock('pessimistic_write')
          .setOnLocked('skip_locked')
          .getMany();
        let count = 0;
        let publishError: any = null;
        for (const ev of pending) {
          try {
            await lastValueFrom(
              this.rabbitClient.emit(ev.pattern, { ...ev.payload, timestamp: new Date().toISOString() }).pipe(timeout(PUBLISH_TIMEOUT_MS)),
              { defaultValue: undefined },
            );
          } catch (err) {
            // Dừng lượt này nhưng vẫn COMMIT các sự kiện đã gửi xong, để không gửi lại chúng
            await manager.increment(OutboxEvent, { id: ev.id }, 'attempts', 1);
            publishError = err;
            break;
          }
          await manager.update(OutboxEvent, { id: ev.id }, { sentAt: new Date() });
          count++;
          console.log(`[BOOKING-SERVICE] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] Published event ${ev.pattern} user=${ev.payload.userName} booking=${ev.payload.bookingId}`);
        }
        return { count, publishError };
      });
      if (sent.publishError) throw sent.publishError;
      if (this.relayFailing) this.logger.log('[OUTBOX] RabbitMQ/CSDL đã trở lại — tiếp tục gửi sự kiện');
      this.relayFailing = false;
      if (Date.now() - this.lastCleanup > 10 * 60_000) {
        this.lastCleanup = Date.now();
        await this.dataSource.query(`DELETE FROM outbox_events WHERE sent_at < now() - interval '1 day'`);
      }
      return sent.count;
    } catch (err) {
      if (!this.relayFailing) this.logger.warn(`[OUTBOX] Chưa gửi được sự kiện (${err?.message}) — sẽ thử lại`);
      this.relayFailing = true;
      return 0;
    } finally {
      this.relayBusy = false;
    }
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
          node: this.nodeId,
          processedByHost: this.hostname,
        },
      } as any);
    }
    return fresh.length;
  }

  // Gọi inventory giữ/đặt ghế; hết hạn chót hoặc mất kết nối thì nhả theo ref (inventory CÓ THỂ đã giữ ghế)
  private async reserveOrCompensate(showtimeId: string, ids: string[], userName: string, ref: string, holdSeconds = 0): Promise<ReservedSeats> {
    try {
      return await firstValueFrom(
        this.inventoryGrpc.reserveSeats({ showtimeId, seatIds: ids, userName, bookingRef: ref, holdSeconds }).pipe(timeout(INVENTORY_DEADLINE_MS)),
      );
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      if (timedOut || err?.code === status.UNAVAILABLE || err?.code === status.DEADLINE_EXCEEDED) {
        await this.compensate(showtimeId, ids, ref, timedOut ? 'reserve timeout' : 'inventory unavailable');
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

  async createHold(showtimeId: string, seatIds: string[], userName: string, rawRequestId?: string, email?: string) {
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
    const reserved = await this.reserveOrCompensate(showtimeId, ids, userName, holdId, HOLD_SECONDS);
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
      await this.compensate(showtimeId, ids, holdId, `save hold failed: ${err?.message}`);
      throw new RpcException({ code: status.UNAVAILABLE, message: 'Chưa giữ được ghế (CSDL đang chuyển đổi), vui lòng thử lại.' });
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
  async confirmHold(holdId: string, paymentMethod: string) {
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

    // 2. Chốt ghế
    try {
      await firstValueFrom(this.inventoryGrpc.confirmSeats({ showtimeId: hold.showtimeId, seatIds, bookingRef: holdId }).pipe(timeout(INVENTORY_DEADLINE_MS)));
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
    const rows = hold.seats.map((s) =>
      this.bookingRepo.create({
        id: uuidv5(`${holdId}:${s.seatId}`, BOOKING_NS),
        requestId: holdId,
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
    let inserted = 0;
    try {
      inserted = await this.dataSource.transaction(async (manager) => {
        const n = await this.insertBookingsWithOutbox(manager, rows);
        await manager.update(Hold, { id: holdId }, { status: 'CONFIRMED', paymentMethod, paymentRef });
        return n;
      });
    } catch (err) {
      const committed = await this.bookingRepo.find({ where: { requestId: holdId } }).catch(() => [] as Booking[]);
      if (committed.length !== rows.length) {
        await this.compensate(hold.showtimeId, seatIds, holdId, `confirm save failed: ${err?.message}`);
        await this.holdRepo.update({ id: holdId }, { status: 'FAILED' }).catch(() => {});
        this.logger.warn(`[PAYMENT] (mô phỏng) Hoàn ${total}đ cho ${paymentRef}: không lưu được vé`);
        throw new RpcException({ code: status.UNAVAILABLE, message: 'Không lưu được vé (CSDL đang chuyển đổi). Đã hoàn tiền và trả ghế, vui lòng đặt lại.' });
      }
    }
    const saved = await this.bookingRepo.find({ where: { requestId: holdId } });
    if (inserted) setImmediate(() => this.relayOutbox());
    return this.toResponse(saved, holdId, inserted === 0);
  }

  async releaseHold(holdId: string) {
    const hold = await this.holdRepo.findOne({ where: { id: holdId } });
    if (!hold) throw new RpcException({ code: status.NOT_FOUND, message: 'Không tìm thấy đơn giữ chỗ' });
    if (hold.status === 'CONFIRMED') {
      throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Đơn đã thanh toán, không thể huỷ giữ chỗ' });
    }
    if (hold.status === 'HELD') {
      // onlyHeld: không bao giờ nhả ghế đã chốt (nếu bước thanh toán đang chạy song song)
      await firstValueFrom(
        this.inventoryGrpc.releaseSeats({ showtimeId: hold.showtimeId, seatIds: hold.seats.map((s) => s.seatId), bookingRef: holdId, onlyHeld: true }).pipe(timeout(INVENTORY_DEADLINE_MS)),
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
  private async compensate(showtimeId: string, seatIds: string[], requestId: string, reason: string) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await firstValueFrom(
          this.inventoryGrpc.releaseSeats({ showtimeId, seatIds, bookingRef: requestId }).pipe(timeout(INVENTORY_DEADLINE_MS)),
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
