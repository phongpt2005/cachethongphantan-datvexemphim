import { Injectable, OnModuleInit, OnModuleDestroy, Inject, Logger } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ClientGrpc, ClientProxy, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { firstValueFrom, lastValueFrom, Observable, timeout } from 'rxjs';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import * as os from 'os';
import { Booking } from './entities/booking.entity';
import { OutboxEvent } from './entities/outbox-event.entity';

interface ReservedSeats {
  showtimeId: string;
  movieName: string;
  seats?: { seatId: string; seatCode: string; price?: number }[];
  replayed?: boolean;
}

interface InventoryGrpcService {
  reserveSeats(data: { showtimeId: string; seatIds: string[]; userName: string; bookingRef: string }): Observable<ReservedSeats>;
  releaseSeats(data: { showtimeId: string; seatIds: string[]; bookingRef: string }): Observable<{ success: boolean; released: number }>;
  resetData(data: any): Observable<any>;
}

// requestId do client gửi (UUID, hoặc $request_id 32 ký tự hex của nginx)
const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
// Namespace cố định để sinh mã vé TẤT ĐỊNH từ (requestId, seatId): gửi lại bao nhiêu lần cũng ra cùng một mã vé
const BOOKING_NS = '6f1c2a5e-8b7d-4e3f-9a10-2c4b5d6e7f80';
const INVENTORY_DEADLINE_MS = Number(process.env.INVENTORY_DEADLINE_MS || 2500);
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
    let reserved: ReservedSeats;
    try {
      reserved = await firstValueFrom(
        this.inventoryGrpc.reserveSeats({ showtimeId, seatIds: ids, userName, bookingRef: requestId }).pipe(timeout(INVENTORY_DEADLINE_MS)),
      );
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      // Hết hạn chót / mất kết nối: inventory CÓ THỂ đã giữ ghế -> nhả theo requestId (an toàn: chỉ đụng ghế của đơn này)
      if (timedOut || err?.code === status.UNAVAILABLE || err?.code === status.DEADLINE_EXCEEDED) {
        await this.compensate(showtimeId, ids, requestId, timedOut ? 'reserve timeout' : 'inventory unavailable');
      }
      throw new RpcException({
        // Hết hạn chót -> DEADLINE_EXCEEDED (4) để gateway trả 504 và circuit breaker ghi nhận lỗi
        code: timedOut ? status.DEADLINE_EXCEEDED : err?.code || status.UNKNOWN,
        message: err?.details || err?.message || 'Failed to reserve seat in inventory',
      });
    }
    const seats = reserved.seats || [];

    // 3. Lưu vé + outbox trong một giao dịch
    const rows = seats.map((s) =>
      this.bookingRepo.create({
        id: uuidv5(`${requestId}:${s.seatId}`, BOOKING_NS),
        requestId,
        seatId: s.seatId,
        seatCode: s.seatCode,
        movieName: reserved.movieName,
        price: s.price ?? null,
        showtimeId,
        userName,
        email: email || null,
        status: 'CONFIRMED',
      }),
    );
    let inserted = 0;
    try {
      inserted = await this.dataSource.transaction(async (manager) => {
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
          await manager.insert(
            OutboxEvent,
            fresh.map((r): Partial<OutboxEvent> => {
              const b = rows.find((x) => x.id === r.id)!;
              return {
                id: uuidv4(),
                pattern: 'booking.confirmed',
                payload: {
                  bookingId: b.id,
                  requestId,
                  seatId: b.seatId,
                  seatCode: b.seatCode,
                  movieName: b.movieName,
                  price: b.price,
                  showtimeId,
                  userName,
                  email: b.email,
                  status: 'CONFIRMED',
                  createdAt: new Date(r.created_at).toISOString(),
                  processedByHost: this.hostname,
                },
              };
            }) as any[],
          );
        }
        return fresh.length;
      });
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
      seatId: first.seatId,
      seatCode: first.seatCode,
      movieName: first.movieName,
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
      showtimeId: booking.showtimeId,
      userName: booking.userName,
      status: booking.status,
      createdAt: booking.createdAt.toISOString(),
      processedByHost: this.hostname,
    };
  }

  async resetData() {
    // Chỉ xoá vé của suất demo '1'; vé khách đặt qua trang web (suất 101+) được giữ lại
    await this.bookingRepo.delete({ showtimeId: '1' });
    return { success: true, message: 'Booking data reset successfully' };
  }
}
