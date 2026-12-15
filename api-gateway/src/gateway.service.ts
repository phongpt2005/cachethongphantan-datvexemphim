import { Injectable, OnModuleInit, Inject, HttpException, HttpStatus } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { Metadata } from '@grpc/grpc-js';
import { firstValueFrom, Observable, timeout } from 'rxjs';
import * as os from 'os';
import * as crypto from 'crypto';
import { CircuitBreaker } from './common/circuit-breaker';
import { Bulkhead } from './common/bulkhead';
import { retryWithBackoff } from './common/retry';

// Mỗi phương thức gRPC nhận thêm metadata và tuỳ chọn (deadline) — Nest chuyển nguyên cho @grpc/grpc-js
type Rpc<Req> = (data: Req, metadata?: Metadata, options?: { deadline?: Date }) => Observable<any>;

interface InventoryGrpcService {
  getShowtime: Rpc<{ showtimeId: string }>;
  listSeats: Rpc<{ showtimeId: string }>;
  listShowtimes: Rpc<{}>;
  resetData: Rpc<any>;
}

interface BookingGrpcService {
  createBooking: Rpc<{ showtimeId: string; seatIds: string[]; userName: string; requestId?: string; email?: string }>;
  getBooking: Rpc<{ bookingId: string }>;
  createHold: Rpc<{ showtimeId: string; seatIds: string[]; userName: string; email: string; requestId?: string }>;
  confirmHold: Rpc<{ holdId: string; paymentMethod: string }>;
  releaseHold: Rpc<{ holdId: string }>;
  lookupTickets: Rpc<{ email: string; code: string }>;
  listRecent: Rpc<{ limit: number }>;
  resetData: Rpc<any>;
  queueControl: Rpc<{ op: string; showtimeId?: string; n?: number; active?: boolean }>;
}

export interface QueueView { showtimeId: string; active: boolean; epoch: number; seq: number; nextSeq: number; admittedUpto: number; activeShowtimes?: string[] }

// Phòng chờ ảo: vé xếp hàng = "suất.epoch.số.hạn.chữ ký" ký HMAC bằng khoá chung của 2 gateway (QUEUE_SECRET, mặc định
// ADMIN_TOKEN) -> kiểm vé không cần tra CSDL, khách không tự sửa số thứ tự được.
const QUEUE_SECRET = process.env.QUEUE_SECRET || process.env.ADMIN_TOKEN || 'dev-queue-secret';
const QUEUE_TICKET_TTL_S = 2 * 3600;
// Trần số người cho vào mỗi giây ở MỖI gateway (để demo thấy hàng chạy từ từ); thực tế còn bị chặn bởi chỗ trống
const QUEUE_ADMIT_MAX_PER_S = Number(process.env.QUEUE_ADMIT_MAX_PER_S || 10);
const sign = (payload: string) => crypto.createHmac('sha256', QUEUE_SECRET).update(payload).digest('base64url').slice(0, 22);

// Hạn chót cho mỗi lời gọi gRPC: dịch vụ chết thì lỗi sau vài giây chứ không treo request mãi mãi.
// Đây là deadline gRPC THẬT (header grpc-timeout): dịch vụ phía sau biết còn bao nhiêu thời gian và tự bỏ việc
// khi gateway đã bỏ cuộc, thay vì tiếp tục giữ ghế cho một khách đã nhận 504.
const GRPC_DEADLINE_MS = Number(process.env.GRPC_DEADLINE_MS || 3000);
const dl = () => ({ deadline: new Date(Date.now() + GRPC_DEADLINE_MS) });
const meta = () => new Metadata();
const call = <T>(obs: Observable<T>): Promise<T> => firstValueFrom(obs.pipe(timeout(GRPC_DEADLINE_MS + 200)));
// Số yêu cầu GHI (giữ chỗ / thanh toán / huỷ / đặt vé) được chạy đồng thời qua một gateway; vượt -> 503 + Retry-After
const MAX_INFLIGHT_WRITES = Number(process.env.MAX_INFLIGHT_WRITES || 48);
const PROBE = '__probe__';

@Injectable()
export class GatewayService implements OnModuleInit {
  private inventoryGrpc: InventoryGrpcService;
  private bookingGrpc: BookingGrpcService;
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';

  private readonly circuitThreshold = Number(process.env.CIRCUIT_FAILURE_THRESHOLD || 5);
  private readonly circuitResetMs = Number(process.env.CIRCUIT_RESET_MS || 30000);
  // Mỗi breaker có yêu cầu thử nhẹ (tra một id không tồn tại -> NOT_FOUND = dịch vụ + CSDL trả lời được)
  private readonly probeInventory = () => call(this.inventoryGrpc.getShowtime({ showtimeId: PROBE }, meta(), dl())).catch((e) => { throw this.mapGrpcError(e); });
  private readonly probeBooking = () => call(this.bookingGrpc.getBooking({ bookingId: PROBE }, meta(), dl())).catch((e) => { throw this.mapGrpcError(e); });
  private inventoryCircuit = new CircuitBreaker('inventory-grpc', this.circuitThreshold, this.circuitResetMs, 2, this.probeInventory);
  // Tách breaker theo loại thao tác: tra vé / trang quản trị chậm không được làm khách mua vé bị từ chối
  private bookingCircuit = new CircuitBreaker('booking-grpc', this.circuitThreshold, this.circuitResetMs, 2, this.probeBooking);
  private bookingReadCircuit = new CircuitBreaker('booking-read-grpc', this.circuitThreshold, this.circuitResetMs, 2, this.probeBooking);
  // Thanh toán có cầu dao RIÊNG (cùng lý do với ngăn bulkhead riêng): bão giữ ghế làm vài yêu cầu giữ ghế quá hạn chót
  // -> mạch giữ ghế mở, nhưng người đã giữ được ghế vẫn phải trả tiền được.
  private bookingPayCircuit = new CircuitBreaker('booking-pay-grpc', this.circuitThreshold, this.circuitResetMs, 2, this.probeBooking);
  // Phòng chờ có cầu dao riêng: hàng chờ trục trặc không kéo theo tra vé / trang quản trị (và ngược lại)
  private queueCircuit = new CircuitBreaker('queue-grpc', this.circuitThreshold, this.circuitResetMs, 2, this.probeBooking);
  // Giới hạn tự thích nghi trong [4, MAX_INFLIGHT_WRITES]: giữ độ trễ dưới 1/2 hạn chót trên máy nhanh lẫn máy chậm.
  // ADAPTIVE_LIMIT=false -> giới hạn cố định MAX_INFLIGHT_WRITES.
  private writeBulkhead = new Bulkhead('booking-writes', MAX_INFLIGHT_WRITES, 1,
    process.env.ADAPTIVE_LIMIT === 'false' ? undefined : { targetMs: GRPC_DEADLINE_MS / 2, minLimit: 4 });
  // Ngăn RIÊNG cho thanh toán / huỷ đơn: lúc mở bán phim hot, cơn bão giữ ghế chỉ làm đầy ngăn giữ ghế; người đã giữ
  // được ghế vẫn trả tiền được (trước đây dùng chung một ngăn -> chính họ bị 503 khi bấm thanh toán).
  private payBulkhead = new Bulkhead('booking-payments', MAX_INFLIGHT_WRITES, 1,
    process.env.ADAPTIVE_LIMIT === 'false' ? undefined : { targetMs: GRPC_DEADLINE_MS / 2, minLimit: 4 });

  constructor(
    @Inject('INVENTORY_PACKAGE') private readonly inventoryClient: ClientGrpc,
    @Inject('BOOKING_PACKAGE') private readonly bookingClient: ClientGrpc,
  ) {}

  onModuleInit() {
    this.inventoryGrpc = this.inventoryClient.getService<InventoryGrpcService>('InventoryService');
    this.bookingGrpc = this.bookingClient.getService<BookingGrpcService>('BookingService');
    setInterval(() => this.admitTick().catch(() => {}), 1000).unref();
    console.log(`[API-GATEWAY] [${this.nodeId}] [${this.hostname}] Connected to gRPC services with Circuit Breakers enabled.`);
  }

  private mapGrpcError(err: any): HttpException {
    const timestamp = new Date().toISOString();
    const code = err.code;
    // Bỏ tiền tố "6 ALREADY_EXISTS: " mà gRPC gắn vào thông điệp khi lỗi đi qua nhiều service
    const message = String(err.details || err.message || 'Internal RPC Error').replace(/^(\d+ [A-Z_]+: )+/, '');

    if (code === 6 || code === 10) {
      return new HttpException({ statusCode: HttpStatus.CONFLICT, error: 'Conflict', message, timestamp }, HttpStatus.CONFLICT);
    }
    // FAILED_PRECONDITION: hết thời gian giữ ghế / đơn đã huỷ -> 410 Gone
    if (code === 9) {
      return new HttpException({ statusCode: HttpStatus.GONE, error: 'Gone', message, timestamp }, HttpStatus.GONE);
    }
    if (code === 5) {
      return new HttpException({ statusCode: HttpStatus.NOT_FOUND, error: 'Not Found', message, timestamp }, HttpStatus.NOT_FOUND);
    }
    if (code === 3) {
      return new HttpException({ statusCode: HttpStatus.BAD_REQUEST, error: 'Bad Request', message, timestamp }, HttpStatus.BAD_REQUEST);
    }
    if (err?.name === 'TimeoutError' || code === 4) {
      return new HttpException({ statusCode: HttpStatus.GATEWAY_TIMEOUT, error: 'Gateway Timeout', message: `Dịch vụ không phản hồi trong ${GRPC_DEADLINE_MS} ms`, timestamp }, HttpStatus.GATEWAY_TIMEOUT);
    }
    if (code === 14) {
      return new HttpException({ statusCode: HttpStatus.SERVICE_UNAVAILABLE, error: 'Service Unavailable', message, retryAfter: 1, timestamp }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return new HttpException({ statusCode: HttpStatus.INTERNAL_SERVER_ERROR, error: 'Internal Server Error', message, timestamp }, HttpStatus.INTERNAL_SERVER_ERROR);
  }

  async getMovieDetails(showtimeId: string) {
    return this.inventoryCircuit.execute(
      () => retryWithBackoff(async () => {
        try {
          const [showtime, seatsRes] = await Promise.all([
            call(this.inventoryGrpc.getShowtime({ showtimeId }, meta(), dl())),
            call(this.inventoryGrpc.listSeats({ showtimeId }, meta(), dl())),
          ]);
          return {
            success: true,
            showtime,
            seats: seatsRes.seats,
            gatewayHost: this.hostname,
            nodeId: this.nodeId,
            timestamp: new Date().toISOString(),
          };
        } catch (err) {
          throw this.mapGrpcError(err);
        }
      }, { maxRetries: 2, baseDelay: 300 }),
      () => ({
        success: false,
        error: 'Circuit Breaker Open',
        message: `Dịch vụ rạp phim đang quá tải hoặc gặp sự cố, vui lòng thử lại sau ${Math.round(this.circuitResetMs / 1000)} giây.`,
        gatewayHost: this.hostname,
        nodeId: this.nodeId,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  async listShowtimes() {
    return this.inventoryCircuit.execute(
      () => retryWithBackoff(async () => {
        try {
          const res = await call(this.inventoryGrpc.listShowtimes({}, meta(), dl()));
          return { success: true, showtimes: res.showtimes || [], gatewayHost: this.hostname, nodeId: this.nodeId, timestamp: new Date().toISOString() };
        } catch (err) {
          throw this.mapGrpcError(err);
        }
      }, { maxRetries: 2, baseDelay: 300 }),
      () => ({
        success: false,
        error: 'Circuit Breaker Open',
        message: `Dịch vụ rạp phim đang gặp sự cố, vui lòng thử lại sau ${Math.round(this.circuitResetMs / 1000)} giây.`,
        showtimes: [],
        gatewayHost: this.hostname,
        nodeId: this.nodeId,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  async bookTicket(showtimeId: string, seatIds: string[], userName: string, requestId?: string, email?: string) {
    console.log(`[API-GATEWAY] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] Forwarding booking user=${userName} seats=${seatIds.join(',')} requestId=${requestId || '-'} -> booking-lb (gRPC)`);
    return this.bookingCall(() => call(
      this.bookingGrpc.createBooking({ showtimeId, seatIds, userName, requestId: requestId || '', email: email || '' }, meta(), dl()),
    ));
  }

  /**
   * Mọi lời gọi booking-service đi qua: bulkhead (chỉ với thao tác ghi) -> circuit breaker theo loại thao tác.
   * Bulkhead đứng NGOÀI breaker: từ chối do đông khách không bao giờ làm mạch mở.
   */
  private bookingCall(fn: () => Promise<any>, kind: 'write' | 'pay' | 'read' | 'queue' = 'write') {
    const circuit = kind === 'read' ? this.bookingReadCircuit : kind === 'pay' ? this.bookingPayCircuit : kind === 'queue' ? this.queueCircuit : this.bookingCircuit;
    const guarded = () => circuit.execute(async () => {
      try {
        return { ...(await fn()), gatewayHost: this.hostname, nodeId: this.nodeId };
      } catch (err) {
        throw err instanceof HttpException ? err : this.mapGrpcError(err);
      }
    }, () => {
      // Mạch đang mở: từ chối ngay (fail-fast), báo client chờ đúng thời gian còn lại của mạch
      const retryAfter = circuit.retryAfterSeconds();
      throw new HttpException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        error: 'Circuit Breaker Open',
        message: `Hệ thống đặt vé đang gặp sự cố, vui lòng thử lại sau ${retryAfter} giây.`,
        retryAfter,
        timestamp: new Date().toISOString(),
      }, HttpStatus.SERVICE_UNAVAILABLE);
    });
    return kind === 'write' ? this.writeBulkhead.run(guarded) : kind === 'pay' ? this.payBulkhead.run(guarded) : guarded();
  }

  createHold(showtimeId: string, seatIds: string[], userName: string, email: string, requestId?: string) {
    return this.bookingCall(() => call(this.bookingGrpc.createHold({ showtimeId, seatIds, userName, email, requestId: requestId || '' }, meta(), dl())));
  }

  confirmHold(holdId: string, paymentMethod: string) {
    return this.bookingCall(async () => {
      const t0 = Date.now();
      const res = await call(this.bookingGrpc.confirmHold({ holdId, paymentMethod }, meta(), dl()));
      // Dữ kiện cho chế độ demo của trang web: vé được ghi vào CSDL chính ở máy nào, mất bao lâu
      return { ...res, writtenTo: await this.currentPrimary(), tookMs: Date.now() - t0 };
    }, 'pay');
  }

  releaseHold(holdId: string) {
    return this.bookingCall(() => call(this.bookingGrpc.releaseHold({ holdId }, meta(), dl())), 'pay');
  }

  lookupTickets(email: string, code: string) {
    return this.bookingCall(async () => {
      const res = await call(this.bookingGrpc.lookupTickets({ email, code }, meta(), dl()));
      return { tickets: res?.tickets || [] };
    }, 'read');
  }

  listRecent(limit: number) {
    return this.bookingCall(async () => {
      const res = await call(this.bookingGrpc.listRecent({ limit }, meta(), dl()));
      return {
        tickets: res?.tickets || [],
        ticketsTotal: res?.ticketsTotal || 0,
        ticketsToday: res?.ticketsToday || 0,
        revenueToday: res?.revenueToday || 0,
        byNode: { node1: res?.byNode1 || 0, node2: res?.byNode2 || 0 },
      };
    }, 'read');
  }

  // CSDL chính hiện tại (node1 | node2) theo pg-router của máy này, nhớ 1 giây
  private primaryCache = { at: 0, value: '' };
  async currentPrimary(): Promise<string> {
    if (Date.now() - this.primaryCache.at < 1000) return this.primaryCache.value;
    let value = '';
    try {
      const res = await fetch(`${process.env.PG_ROUTER_URL || 'http://pg-router:8008'}/status`, { signal: AbortSignal.timeout(800) });
      const route = (await res.json()).routes?.find((r: any) => r.name === 'booking');
      const idx = route?.backends?.findIndex((b: any) => b.addr === route.primary) ?? -1;
      value = idx >= 0 ? `node${idx + 1}` : '';
    } catch {}
    this.primaryCache = { at: Date.now(), value };
    return value;
  }

  async getBooking(bookingId: string) {
    try {
      const result = await call(this.bookingGrpc.getBooking({ bookingId }, meta(), dl()));
      return { ...result, gatewayHost: this.hostname, nodeId: this.nodeId };
    } catch (err) {
      throw this.mapGrpcError(err);
    }
  }

  async resetAllDemoData() {
    try {
      const [invReset, bookReset] = await Promise.all([
        call(this.inventoryGrpc.resetData({}, meta(), dl())),
        call(this.bookingGrpc.resetData({}, meta(), dl())),
      ]);
      return {
        success: true,
        message: 'All services reset to initial demo state (A20 is available, all bookings cleared)',
        inventory: invReset,
        booking: bookReset,
        gatewayHost: this.hostname,
        nodeId: this.nodeId,
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      throw this.mapGrpcError(err);
    }
  }

  // ------------------------------------------------------------------ phòng chờ ảo
  private queueCache = new Map<string, { at: number; v: QueueView }>();
  private activeQueues = { at: 0, list: [] as string[] };
  readonly queueStats = { admitted: 0, ticks: 0, lastAdmitPerS: 0 };

  private async queueRpc(op: string, showtimeId = '', n = 0, active = false): Promise<QueueView> {
    // Cầu dao riêng, không qua ngăn giữ ghế: chính lúc ngăn giữ ghế đầy là lúc khách cần vào hàng / hỏi vị trí
    return this.bookingCall(() => call(this.bookingGrpc.queueControl({ op, showtimeId, n, active }, meta(), dl())), 'queue') as any;
  }

  // Single-flight: 400 yêu cầu cùng lúc hỏi trạng thái một suất -> chỉ MỘT lời gọi tới booking-service
  private queueInflight = new Map<string, Promise<QueueView>>();
  async queueStatus(showtimeId: string, maxAgeMs = 1000): Promise<QueueView> {
    const c = this.queueCache.get(showtimeId);
    if (c && Date.now() - c.at < maxAgeMs) return c.v;
    let p = this.queueInflight.get(showtimeId);
    if (!p) {
      p = this.queueRpc('status', showtimeId)
        .then((v) => { this.queueCache.set(showtimeId, { at: Date.now(), v }); return v; })
        .finally(() => this.queueInflight.delete(showtimeId));
      this.queueInflight.set(showtimeId, p);
    }
    return p;
  }

  // Gom lô vào hàng: các lệnh join tới trong 50 ms được cấp chung một dải số bằng MỘT lời gọi (UPDATE next_seq + k).
  // Thứ tự trong lô = thứ tự tới gateway này; giữa 2 gateway thì theo thứ tự lô (sai lệch tối đa ~50 ms — chấp nhận được).
  private joinBatches = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }[]>();
  queueJoin(showtimeId: string): Promise<any> {
    return new Promise((resolve, reject) => {
      let batch = this.joinBatches.get(showtimeId);
      if (!batch) {
        this.joinBatches.set(showtimeId, (batch = []));
        setTimeout(() => this.flushJoins(showtimeId), 50);
      }
      batch.push({ resolve, reject });
    });
  }

  private async flushJoins(showtimeId: string) {
    const batch = this.joinBatches.get(showtimeId) || [];
    this.joinBatches.delete(showtimeId);
    if (!batch.length) return;
    try {
      const v = await this.queueRpc('join', showtimeId, batch.length);
      if (!v.active) return batch.forEach((w) => w.resolve({ active: false, showtimeId }));
      const exp = Math.floor(Date.now() / 1000) + QUEUE_TICKET_TTL_S;
      const first = v.seq - batch.length + 1;
      batch.forEach((w, i) => {
        const seq = first + i;
        const payload = `${showtimeId}.${v.epoch}.${seq}.${exp}`;
        w.resolve({ active: true, showtimeId, ticket: `${payload}.${sign(payload)}`, seq, ...this.position(v, seq) });
      });
    } catch (e) {
      batch.forEach((w) => w.reject(e));
    }
  }

  private position(v: QueueView, seq: number) {
    const ahead = Math.max(0, seq - v.admittedUpto);
    const rate = Math.max(1, this.queueStats.lastAdmitPerS * 2); // 2 gateway cùng cho vào
    return { admitted: ahead === 0, ahead, admittedUpto: v.admittedUpto, waiting: Math.max(0, v.nextSeq - v.admittedUpto), etaSeconds: Math.ceil(ahead / rate) };
  }

  parseTicket(ticket?: string): { showtimeId: string; epoch: number; seq: number } | null {
    const parts = String(ticket || '').split('.');
    if (parts.length !== 5) return null;
    const [sid, epoch, seq, exp, sig] = parts;
    const payload = `${sid}.${epoch}.${seq}.${exp}`;
    const want = sign(payload);
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    if (Number(exp) < Date.now() / 1000) return null;
    return { showtimeId: sid, epoch: Number(epoch), seq: Number(seq) };
  }

  async queuePosition(showtimeId: string, ticket?: string) {
    const v = await this.queueStatus(showtimeId);
    if (!v.active) return { active: false, showtimeId, admitted: true };
    const t = this.parseTicket(ticket);
    if (!t || t.showtimeId !== showtimeId || t.epoch !== v.epoch) return { active: true, showtimeId, admitted: false, needJoin: true, waiting: Math.max(0, v.nextSeq - v.admittedUpto) };
    return { active: true, showtimeId, seq: t.seq, ...this.position(v, t.seq) };
  }

  /** Cổng vào trước khi giữ ghế: suất đang bật phòng chờ thì phải có vé xếp hàng hợp lệ đã tới lượt. */
  async queueGate(showtimeId: string, ticket?: string): Promise<{ ok: true } | { ok: false; reason: string; ahead?: number }> {
    // Đường nóng: suất không bật phòng chờ (gần như mọi lúc) -> không gọi RPC nào. Danh sách suất đang bật được làm mới
    // mỗi 2 s, nên bật phòng chờ ở gateway này có hiệu lực ngay, ở gateway kia chậm tối đa ~2 s.
    // Lần đầu (chưa đọc được danh sách) thì hỏi thẳng như cũ.
    if (this.activeQueues.at && !this.activeQueues.list.includes(showtimeId)) return { ok: true };
    let v: QueueView;
    try {
      v = await this.queueStatus(showtimeId);
    } catch {
      return { ok: true }; // không hỏi được trạng thái hàng: để luồng giữ ghế tự quyết (CSDL hỏng thì nó cũng báo lỗi)
    }
    if (!v.active) return { ok: true };
    const t = this.parseTicket(ticket);
    if (!t || t.showtimeId !== showtimeId || t.epoch !== v.epoch) return { ok: false, reason: 'Suất này đang mở bán theo hàng chờ, vui lòng vào hàng.' };
    if (t.seq > v.admittedUpto) {
      // Có thể mốc vừa tăng: hỏi lại không dùng bộ nhớ đệm trước khi từ chối
      v = await this.queueStatus(showtimeId, 0).catch(() => v);
      if (t.seq > v.admittedUpto) return { ok: false, reason: 'Chưa tới lượt bạn.', ahead: t.seq - v.admittedUpto };
    }
    return { ok: true };
  }

  /**
   * Mỗi giây: cho vào đúng số chỗ đang trống của ngăn giữ ghế (giới hạn tự thích nghi - số yêu cầu đang chạy).
   * Vòng kín: hệ thống chậm -> giới hạn co lại, ngăn đầy -> cho vào chậm lại; hệ thống nhanh -> cho vào nhanh.
   */
  private async admitTick() {
    if (Date.now() - this.activeQueues.at > 2000) {
      const v = await this.queueRpc('list'); // lỗi -> giữ danh sách cũ, thử lại giây sau
      this.activeQueues = { at: Date.now(), list: v.activeShowtimes || [] };
    }
    const list = this.activeQueues.list;
    if (!list.length) { this.queueStats.lastAdmitPerS = 0; return; }
    const m = this.writeBulkhead.getMetrics();
    const free = Math.max(0, m.limit - m.inFlight);
    const per = Math.min(QUEUE_ADMIT_MAX_PER_S, Math.floor(free / list.length));
    this.queueStats.ticks++;
    this.queueStats.lastAdmitPerS = per;
    if (per <= 0) return;
    for (const sid of list) {
      const before = this.queueCache.get(sid)?.v.admittedUpto ?? 0;
      const v = await this.queueRpc('admit', sid, per);
      this.queueCache.set(sid, { at: Date.now(), v });
      this.queueStats.admitted += Math.max(0, v.admittedUpto - before);
    }
  }

  async queueSet(showtimeId: string, active: boolean) {
    const v = await this.queueRpc('set', showtimeId, 0, active);
    this.queueCache.delete(showtimeId);
    const list = this.activeQueues.list.filter((x) => x !== showtimeId);
    this.activeQueues = { at: Date.now(), list: active ? [...list, showtimeId] : list };
    return v;
  }

  async queueList() {
    const v = await this.queueRpc('list');
    const states = await Promise.all((v.activeShowtimes || []).map((sid) => this.queueStatus(sid, 0)));
    return { queues: states.map((q) => ({ showtimeId: q.showtimeId, epoch: q.epoch, joined: q.nextSeq, admittedUpto: q.admittedUpto, waiting: Math.max(0, q.nextSeq - q.admittedUpto) })), admitPerSecondHere: this.queueStats.lastAdmitPerS, nodeId: this.nodeId };
  }

  getCircuitStatus() {
    return {
      gatewayHost: this.hostname,
      nodeId: this.nodeId,
      circuits: {
        inventory: this.inventoryCircuit.getMetrics(),
        booking: this.bookingCircuit.getMetrics(),
        bookingRead: this.bookingReadCircuit.getMetrics(),
        bookingPay: this.bookingPayCircuit.getMetrics(),
        queue: this.queueCircuit.getMetrics(),
      },
      bulkhead: this.writeBulkhead.getMetrics(),
      payBulkhead: this.payBulkhead.getMetrics(),
      queue: this.queueStats,
      timestamp: new Date().toISOString(),
    };
  }
}
