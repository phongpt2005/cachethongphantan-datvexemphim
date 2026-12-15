import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { firstValueFrom, timeout } from 'rxjs';
import { BookingService, RefSeat } from './booking.service';
import { Booking } from './entities/booking.entity';
import { Hold } from './entities/hold.entity';
import { ReconcileRun } from './entities/reconcile-run.entity';

const INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS || 60_000);
// Ghế gắn mã đơn mà không có vé: chờ chừng này trước khi nhả (một đơn có thể đang ghi vé đúng lúc đối soát đọc)
const ORPHAN_GRACE_MS = Number(process.env.RECONCILE_ORPHAN_GRACE_MS || 120_000);
const LOCK_KEY = 727274; // khoá advisory: mỗi lượt chỉ MỘT bản sao booking-service đối soát
const CHUNK = 5000;

type Conflict = { kind: 'double-sell' | 'seat-released'; bookingId: string; seat: string; showtimeId: string; ticketRef: string; seatRef: string | null; seatStatus: string };

/**
 * Đối soát + kiểm tra bất biến giữa booking_db (vé, đơn giữ chỗ) và inventory_db (ghế) — hai CSDL khác nhau,
 * không có giao dịch chung, nên saga có thể để lại trạng thái lệch khi failover rơi đúng giữa hai bước.
 *   1. Đơn giữ chỗ quá hạn vẫn HELD:
 *        ghế đã chốt theo mã đơn (đã trả tiền)  -> GHI NỐT VÉ (sửa tiến, khách không mất vé đã trả tiền)
 *        ghế không chốt                          -> đánh dấu EXPIRED (ghế đã/ sẽ được inventory trả)
 *   2. Ghế 'booked' gắn mã đơn mà không có vé và không có đơn đang chờ (kết quả "không rõ" rồi client bỏ đi,
 *      hoặc bước bù trừ thất bại): quá ORPHAN_GRACE_MS -> NHẢ ghế (chỉ ghế còn gắn đúng mã đơn đó).
 *   3. BẤT BIẾN: mỗi vé trỏ tới đúng một ghế đang 'booked' bởi CHÍNH mã đơn của vé.
 *        ghế gắn mã đơn khác -> BÁN TRÙNG;  ghế trống / không mã -> VÉ MẤT GHẾ.  Không tự sửa: cần người quyết (hoàn tiền).
 * Nguồn sự thật cho "ghế đã bán" là bảng vé. Mọi bước sửa đều có điều kiện (theo mã đơn), chạy lại bao nhiêu lần cũng được.
 */
@Injectable()
export class ReconcileService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Reconcile');
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly firstSeen = new Map<string, number>();

  constructor(
    private readonly booking: BookingService,
    @InjectRepository(Booking) private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(Hold) private readonly holdRepo: Repository<Hold>,
    @InjectRepository(ReconcileRun) private readonly runRepo: Repository<ReconcileRun>,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  onModuleInit() {
    if (INTERVAL_MS <= 0) return;
    // Lượt đầu sau 30 s (để cụm ổn định sau khi khởi động), rồi đều đặn
    setTimeout(() => this.run('timer').catch(() => {}), 30_000).unref();
    this.timer = setInterval(() => this.run('timer').catch(() => {}), INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async latest() {
    const last = await this.runRepo.find({ order: { id: 'DESC' }, take: 1 });
    return last[0] ? { id: last[0].id, at: last[0].at, ...last[0].report } : { never: true };
  }

  async run(trigger: 'timer' | 'manual') {
    if (this.running) return { skipped: 'đang đối soát' };
    this.running = true;
    const qr = this.dataSource.createQueryRunner();
    try {
      await qr.connect();
      const [{ locked }] = await qr.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
      if (!locked) return { skipped: 'bản sao booking-service khác đang đối soát' };
      try {
        const report = await this.reconcileOnce(trigger);
        await this.dataSource.query('INSERT INTO reconcile_runs (report) VALUES ($1::jsonb)', [JSON.stringify(report)]);
        await this.dataSource.query('DELETE FROM reconcile_runs WHERE id < (SELECT max(id) - 100 FROM reconcile_runs)');
        return report;
      } finally {
        await qr.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
      }
    } catch (err) {
      this.logger.warn(`Chưa đối soát được (${err?.message}) — thử lại lượt sau`);
      return { error: err?.message };
    } finally {
      this.running = false;
      await qr.release().catch(() => {});
    }
  }

  private async reconcileOnce(trigger: string) {
    const t0 = Date.now();
    const res = await firstValueFrom(this.booking.inventoryGrpc.listRefSeats({ limit: 50000 }).pipe(timeout(5000)));
    const seats: RefSeat[] = res?.seats || [];
    const byRef = new Map<string, RefSeat[]>();
    const bySeat = new Map<string, RefSeat>();
    for (const s of seats) {
      if (!byRef.has(s.bookingRef)) byRef.set(s.bookingRef, []);
      byRef.get(s.bookingRef)!.push(s);
      bySeat.set(s.seatId, s);
    }
    const report = {
      trigger,
      seatsWithRef: seats.length,
      holdsCompleted: [] as { holdId: string; tickets: number }[],
      holdsExpired: 0,
      refundsNeeded: [] as { holdId: string; paymentRef: string }[], // đã trừ tiền nhưng không ra vé -> hoàn tiền
      orphansReleased: [] as { ref: string; seats: string[]; released: number }[],
      orphansWaiting: 0,
      orphansKept: 0, // ghế gắn mã đơn lạ nhưng có vé của mã khác trỏ tới: giữ nguyên, đã báo vi phạm
      ticketsChecked: 0,
      conflicts: [] as Conflict[],
      ok: true,
      tookMs: 0,
    };

    // 1. Đơn giữ chỗ quá hạn (cộng 30 s an toàn) mà vẫn HELD
    const stale = await this.holdRepo
      .createQueryBuilder('h')
      .where(`h.status = 'HELD' AND h.expires_at < now() - interval '30 seconds'`)
      .orderBy('h.expires_at', 'ASC')
      .limit(200)
      .getMany();
    for (const h of stale) {
      const mine = byRef.get(h.id) || [];
      const allBooked = h.seats.length > 0 && h.seats.every((s) => mine.some((x) => x.seatId === s.seatId && x.status === 'booked'));
      if (allBooked) {
        const n = await this.booking.completePaidHold(h);
        report.holdsCompleted.push({ holdId: h.id, tickets: n });
        this.logger.warn(`[ĐỐI SOÁT] Đơn ${h.id} đã trả tiền, ghế đã chốt nhưng chưa có vé -> ghi nốt ${n} vé`);
      } else {
        const r = await this.holdRepo.update({ id: h.id, status: 'HELD' }, { status: 'EXPIRED' });
        report.holdsExpired++;
        // Khách đã bấm thanh toán (đã ghi paymentRef) nhưng chốt ghế "không rõ" rồi bỏ đi, ghế đã hết hạn:
        // không có vé mà tiền đã trừ -> phải hoàn. Trước đây đơn chỉ bị đánh dấu EXPIRED, tiền mất âm thầm.
        if (r.affected && h.paymentRef) {
          report.refundsNeeded.push({ holdId: h.id, paymentRef: h.paymentRef });
          this.logger.warn(`[PAYMENT] (mô phỏng) Hoàn tiền ${h.paymentRef} cho đơn ${h.id}: đã thanh toán nhưng hết hạn giữ ghế, không ra vé`);
        }
      }
    }

    // 2. Ghế 'booked' gắn mã đơn mà không có vé
    const refs = [...byRef.keys()];
    const withTickets = new Set<string>();
    const holds = new Map<string, Hold>();
    for (let i = 0; i < refs.length; i += CHUNK) {
      const chunk = refs.slice(i, i + CHUNK);
      const rows = await this.bookingRepo.createQueryBuilder('b').select('DISTINCT b.request_id', 'r').where('b.request_id IN (:...chunk)', { chunk }).getRawMany();
      rows.forEach((r) => withTickets.add(r.r));
      (await this.holdRepo.findBy({ id: In(chunk) })).forEach((h) => holds.set(h.id, h));
    }
    const now = Date.now();
    for (const [ref, list] of byRef) {
      if (withTickets.has(ref)) { this.firstSeen.delete(ref); continue; }
      const booked = list.filter((s) => s.status === 'booked');
      if (!booked.length) continue; // chỉ ghế 'held': hết hạn thì inventory tự trả
      if (holds.get(ref)?.status === 'HELD') continue; // đơn còn trong hạn thanh toán; quá hạn thì bước 1 lo
      const first = this.firstSeen.get(ref) ?? now;
      this.firstSeen.set(ref, first);
      if (now - first < ORPHAN_GRACE_MS) { report.orphansWaiting++; continue; }
      // Kiểm tra lần cuối ngay trước khi nhả: vé có thể vừa được ghi
      if (await this.bookingRepo.count({ where: { requestId: ref } })) { this.firstSeen.delete(ref); continue; }
      // KHÔNG nhả ghế mà bảng vé (nguồn sự thật) đang trỏ tới dưới mã đơn khác: nhả là trả ghế của khách đã có vé
      // về trống -> người sau mua được = bán trùng thật. Ghế đó đã được bước 3 báo vi phạm để người xử lý.
      const owned = new Set(
        (await this.bookingRepo.createQueryBuilder('b').select('b.seat_id', 's').where('b.seat_id IN (:...ids)', { ids: booked.map((s) => s.seatId) }).getRawMany()).map((x) => x.s),
      );
      const releasable = booked.filter((s) => !owned.has(s.seatId));
      if (owned.size) report.orphansKept += owned.size;
      if (!releasable.length) continue;
      // Đường đặt thẳng (không có đơn giữ chỗ): phải thắng hàng rào "aborted" trước khi nhả, để một lần gửi lại cùng mã
      // đang ghi vé đúng lúc này không thể ghi vé vào ghế vừa bị nhả. Đường giữ chỗ được rào bằng trạng thái đơn.
      if (!holds.has(ref) && (await this.booking.abortRequest(ref).catch(() => '')) !== 'aborted') continue;
      const r = await firstValueFrom(
        this.booking.inventoryGrpc.releaseSeats({ showtimeId: releasable[0].showtimeId, seatIds: releasable.map((s) => s.seatId), bookingRef: ref }).pipe(timeout(3000)),
      );
      report.orphansReleased.push({ ref, seats: releasable.map((s) => s.seatCode), released: r?.released || 0 });
      this.firstSeen.delete(ref);
      this.logger.warn(`[ĐỐI SOÁT] Ghế ${booked.map((s) => s.seatCode).join(',')} gắn mã ${ref} không có vé quá ${ORPHAN_GRACE_MS / 1000} s -> đã nhả ${r?.released || 0}`);
    }
    for (const ref of this.firstSeen.keys()) if (!byRef.has(ref)) this.firstSeen.delete(ref);

    // 3. Bất biến vé <-> ghế (bỏ qua vé vừa ghi < 30 s: inventory có thể chưa kịp trả lời lượt này)
    const tickets = await this.bookingRepo
      .createQueryBuilder('b')
      .where(`b.created_at < now() - interval '30 seconds' AND b.created_at > now() - interval '7 days'`)
      .limit(50000)
      .getMany();
    for (const t of tickets) {
      report.ticketsChecked++;
      const s = bySeat.get(t.seatId);
      if (s && s.bookingRef === t.requestId && s.status === 'booked') continue;
      report.conflicts.push({
        kind: s && s.bookingRef !== t.requestId ? 'double-sell' : 'seat-released',
        bookingId: t.id,
        seat: t.seatCode,
        showtimeId: t.showtimeId,
        ticketRef: t.requestId,
        seatRef: s?.bookingRef || null,
        seatStatus: s?.status || 'trống / không mã đơn',
      });
    }
    report.ok = report.conflicts.length === 0;
    if (!report.ok) {
      for (const c of report.conflicts.slice(0, 20)) {
        this.logger.error(`[BẤT BIẾN] ${c.kind === 'double-sell' ? 'BÁN TRÙNG' : 'VÉ MẤT GHẾ'} vé ${c.bookingId} ghế ${c.seat} suất ${c.showtimeId}: ghế đang ${c.seatStatus}${c.seatRef ? ` theo mã ${c.seatRef}` : ''}`);
      }
    }
    report.tookMs = Date.now() - t0;
    return report;
  }
}
