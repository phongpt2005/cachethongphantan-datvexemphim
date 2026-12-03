import { BadRequestException, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AdminGuard } from './common/admin.guard';
import { GatewayService } from './gateway.service';

/**
 * Thí nghiệm có số đo, bấm từ trang quản trị (/admin), chạy trên cụm thật:
 *   POST /admin/lab/race       N khách giữ CÙNG một ghế cùng lúc, chia đều qua gateway Máy 1 và Máy 2
 *                              -> đúng 1 người thắng; so sánh khoá bi quan / lạc quan; độ trễ p50/p95/max
 *   POST /admin/lab/eventloop  Chương 3: tính nặng trên luồng event loop (block) hoặc worker thread (offload)
 *                              của một máy, trong lúc đo độ trễ trả lời của cả hai máy
 *   GET  /admin/lab/runtime    Chương 3: luồng nhân, PID, cgroups, kernel của mọi container ở cả hai máy
 */
const IP = { node1: process.env.NODE1_IP || '', node2: process.env.NODE2_IP || '' };
const GATEWAY: Record<'node1' | 'node2', string> = { node1: `http://${IP.node1}:3000`, node2: `http://${IP.node2}:3100` };
const NODES = ['node1', 'node2'] as const;
type NodeId = (typeof NODES)[number];
type Strategy = 'pessimistic' | 'optimistic';

const adminHeaders = () => ({ 'X-Admin-Token': process.env.ADMIN_TOKEN || '' });

function stats(xs: number[]) {
  if (!xs.length) return { count: 0, avg: 0, p50: 0, p95: 0, max: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  return { count: s.length, avg: Math.round(s.reduce((a, b) => a + b, 0) / s.length), p50: pct(50), p95: pct(95), max: s[s.length - 1] };
}

async function timed(url: string, init: RequestInit = {}, timeoutMs = 10_000) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null);
    return { status: res.status, body, ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { status: 0, body: { message: err?.cause?.code || err?.message }, ms: Math.round(performance.now() - t0) };
  }
}

@Controller('admin/lab')
@UseGuards(AdminGuard)
export class AdminLabController {
  private readonly nodeId = (process.env.NODE_ID || 'node1') as NodeId;
  private busy = false;

  constructor(private readonly gatewayService: GatewayService) {}

  // Một thí nghiệm một lúc: hai người bấm cùng lúc sẽ làm sai số đo của nhau
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new BadRequestException('Đang có một thí nghiệm khác chạy, chờ vài giây rồi thử lại');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  private async lockStrategy(): Promise<Strategy> {
    const r = await timed(`${GATEWAY[this.nodeId]}/lab/cluster`, { headers: adminHeaders() }, 4000);
    return r.body?.inventory?.lockStrategy === 'optimistic' ? 'optimistic' : 'pessimistic';
  }

  // Khoá ghế được chọn ở inventory-service của TỪNG máy -> đặt cho cả hai máy
  private async setLockStrategy(mode: Strategy) {
    await Promise.all(NODES.map((n) => timed(`${GATEWAY[n]}/lab/lock-strategy?mode=${mode}`, { method: 'POST', headers: adminHeaders() }, 4000)));
  }

  // Chọn ghế trống CUỐI của suất sớm nhất còn chỗ: ít đụng tới ghế người trình bày đang dùng
  private async pickSeat() {
    const list: any = await this.gatewayService.listShowtimes();
    const st = (list?.showtimes || []).find((s: any) => s.availableSeats > 0);
    if (!st) throw new BadRequestException('Không còn suất chiếu nào có ghế trống');
    const details: any = await this.gatewayService.getMovieDetails(st.id);
    const free = (details?.seats || []).filter((s: any) => s.status === 'available');
    const seat = free[free.length - 1];
    if (!seat) throw new BadRequestException('Suất chiếu không còn ghế trống');
    return { showtime: st, seat };
  }

  private async raceOnce(n: number, strategy: Strategy) {
    const { showtime, seat } = await this.pickSeat();
    const run = randomUUID().slice(0, 8);
    const t0 = performance.now();
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) => {
        const node: NodeId = NODES[i % 2];
        return timed(`${GATEWAY[node]}/holds`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            showtimeId: showtime.id,
            seatIds: [seat.id],
            userName: `Khách thử ${i + 1}`,
            email: `khach${i + 1}@thu-tai.local`,
            requestId: `race-${run}-${i}`,
          }),
        }).then((r) => ({ ...r, node, i }));
      }),
    );
    const wallMs = Math.round(performance.now() - t0);

    const ok = results.filter((r) => r.status === 201);
    const conflict = results.filter((r) => r.status === 409);
    const errors = results.filter((r) => r.status !== 201 && r.status !== 409);
    // Circuit breaker của 2 gateway ngay sau đợt tải: quá tải -> mạch mở, gateway từ chối nhanh trong ~15 s
    const circuits = await this.bookingCircuits();
    // Trả ghế ngay để dùng lại được và không làm phiền người đang demo
    const released = await Promise.all(ok.map((r) => this.release(r.body?.holdId)));

    const errorKinds: Record<string, number> = {};
    for (const e of errors) {
      const k = `${e.status || 'mạng'}: ${String(e.body?.message || '').slice(0, 80)}`;
      errorKinds[k] = (errorKinds[k] || 0) + 1;
    }
    return {
      strategy,
      n,
      seat: seat.seatCode,
      showtime: `${showtime.movieName} · ${showtime.showTime}`,
      success: ok.length,
      conflict: conflict.length,
      errors: errors.length,
      errorKinds,
      winner: ok[0] ? { customer: ok[0].i + 1, node: ok[0].node, ms: ok[0].ms } : null,
      perNode: Object.fromEntries(NODES.map((nd) => [nd, results.filter((r) => r.node === nd).length])),
      latency: stats(results.map((r) => r.ms)),
      wallMs,
      throughput: Math.round((n / Math.max(wallMs, 1)) * 1000),
      // Bất biến của bài toán: không bao giờ có hơn 1 người giữ được cùng 1 ghế
      noDoubleBooking: ok.length <= 1,
      circuits,
      seatReleased: released.every(Boolean),
    };
  }

  private async bookingCircuits(): Promise<Record<NodeId, string>> {
    const res = await Promise.all(NODES.map((n) => timed(`${GATEWAY[n]}/health/deep`, {}, 2000)));
    return Object.fromEntries(NODES.map((n, i) => [n, res[i].body?.circuits?.booking?.state || 'UNKNOWN'])) as Record<NodeId, string>;
  }

  // Mạch chỉ rời OPEN khi có yêu cầu tới sau thời gian chờ -> gửi yêu cầu đọc nhẹ để mạch thử lại và đóng
  private async waitCircuitsClosed() {
    for (let i = 0; i < 30; i++) {
      const st = await this.bookingCircuits();
      const notClosed = NODES.filter((n) => st[n] !== 'CLOSED');
      if (!notClosed.length) return;
      await Promise.all(notClosed.map((n) => timed(`${GATEWAY[n]}/admin/bookings?limit=1`, { headers: adminHeaders() }, 3000)));
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // Trả ghế qua gateway nào còn nhận (mạch của gateway này có thể đang mở); hết cách thì ghế tự trả khi hết 5 phút giữ
  private async release(holdId?: string): Promise<boolean> {
    if (!holdId) return true;
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const n of NODES) {
        const r = await timed(`${GATEWAY[n]}/holds/${encodeURIComponent(holdId)}`, { method: 'DELETE' }, 3000);
        if (r.status === 200 || r.status === 410) return true;
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    return false;
  }

  @Post('race')
  @HttpCode(HttpStatus.OK)
  race(@Query('n') nRaw?: string, @Query('strategy') strategyRaw?: string) {
    const n = Math.min(Math.max(Number(nRaw) || 100, 2), 400);
    const wanted: Strategy[] = strategyRaw === 'both' ? ['pessimistic', 'optimistic'] : [strategyRaw === 'optimistic' ? 'optimistic' : 'pessimistic'];
    return this.exclusive(async () => {
      const original = await this.lockStrategy();
      const runs = [];
      try {
        for (const s of wanted) {
          // Đợt trước làm mạch mở -> chờ mạch đóng lại, nếu không đợt sau toàn bị từ chối sẵn
          await this.waitCircuitsClosed();
          await this.setLockStrategy(s);
          runs.push(await this.raceOnce(n, s));
        }
      } finally {
        await this.setLockStrategy(original);
        // Trả website về trạng thái bán vé bình thường trước khi báo kết quả
        await this.waitCircuitsClosed();
      }
      return { at: new Date().toISOString(), coordinator: this.nodeId, runs };
    });
  }

  /**
   * Máy bị thử là máy KIA (không phải máy đang điều phối): nếu tự chặn event loop của chính mình
   * thì bộ đếm giờ dùng để đo cũng bị chặn theo, số đo sai.
   */
  @Post('eventloop')
  @HttpCode(HttpStatus.OK)
  eventloop(@Query('mode') modeRaw?: string, @Query('ms') msRaw?: string) {
    const mode = modeRaw === 'offload' ? 'offload' : 'block';
    const ms = Math.min(Math.max(Number(msRaw) || 2000, 500), 5000);
    const target: NodeId = this.nodeId === 'node1' ? 'node2' : 'node1';
    const self: NodeId = this.nodeId;
    return this.exclusive(async () => {
      const probes: Record<NodeId, number[]> = { node1: [], node2: [] };
      const pending: Promise<void>[] = [];
      const probe = (n: NodeId) => pending.push(timed(`${GATEWAY[n]}/health`, {}, ms + 5000).then((r) => void (r.status === 200 && probes[n].push(r.ms))));

      let done = false;
      const job = timed(`${GATEWAY[target]}/lab/${mode}?ms=${ms}`, { headers: adminHeaders() }, ms + 10_000).finally(() => (done = true));
      // Hỏi /health của cả hai máy mỗi 100 ms trong suốt thời gian tính toán
      while (!done) {
        probe(target);
        probe(self);
        await new Promise((r) => setTimeout(r, 100));
      }
      const jobRes = await job;
      await Promise.all(pending);
      return {
        at: new Date().toISOString(),
        mode,
        ms,
        target,
        other: self,
        job: { status: jobRes.status, tookMs: jobRes.ms, thread: jobRes.body?.thread || null },
        latency: { [target]: stats(probes[target]), [self]: stats(probes[self]) },
      };
    });
  }

  // ---------------------------------------------------------------- Mở rộng ngang
  private async replicas(): Promise<Record<NodeId, number | null>> {
    const res = await Promise.all(NODES.map((n) => timed(`${GATEWAY[n]}/lab/cluster`, { headers: adminHeaders() }, 4000)));
    return Object.fromEntries(NODES.map((n, i) => [n, Array.isArray(res[i].body?.booking) ? res[i].body.booking.length : null])) as Record<NodeId, number | null>;
  }

  // Các ghế trống (mỗi khách 1 ghế KHÁC nhau): lấy từ cuối danh sách suất chiếu cho đỡ đụng ghế người đang demo
  private async freeSeats(limit: number) {
    const list: any = await this.gatewayService.listShowtimes();
    const out: { showtimeId: string; seatId: string }[] = [];
    for (const st of [...(list?.showtimes || [])].reverse()) {
      if (out.length >= limit) break;
      if (!(st.availableSeats > 0)) continue;
      const d: any = await this.gatewayService.getMovieDetails(st.id);
      for (const s of d?.seats || []) {
        if (s.status === 'available') out.push({ showtimeId: st.id, seatId: s.id });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /**
   * N khách đặt N ghế KHÁC nhau cùng lúc (không tranh chấp) -> đo thông lượng của luồng giữ chỗ,
   * và mỗi bản booking-service đã xử lý bao nhiêu yêu cầu (Nginx booking-lb chia vòng tròn).
   * Chạy với 1 bản, rồi `node deploy/cluster.mjs scale 2`, chạy lại để so sánh.
   */
  @Post('load')
  @HttpCode(HttpStatus.OK)
  load(@Query('n') nRaw?: string) {
    const want = Math.min(Math.max(Number(nRaw) || 60, 4), 200);
    return this.exclusive(async () => {
      await this.waitCircuitsClosed();
      const [replicas, seats] = await Promise.all([this.replicas(), this.freeSeats(want)]);
      if (seats.length < 4) throw new BadRequestException('Không đủ ghế trống để đo');
      const run = randomUUID().slice(0, 8);
      const t0 = performance.now();
      const results = await Promise.all(
        seats.map((seat, i) => {
          const node: NodeId = NODES[i % 2];
          return timed(`${GATEWAY[node]}/holds`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ showtimeId: seat.showtimeId, seatIds: [seat.seatId], userName: `Khách tải ${i + 1}`, email: `tai${i + 1}@thu-tai.local`, requestId: `load-${run}-${i}` }),
          }).then((r) => ({ ...r, node }));
        }),
      );
      const wallMs = Math.round(performance.now() - t0);
      const ok = results.filter((r) => r.status === 201);
      const errors = results.filter((r) => r.status !== 201);
      const circuits = await this.bookingCircuits();
      const released = await Promise.all(ok.map((r) => this.release(r.body?.holdId)));

      const byHost: Record<string, { node: NodeId; count: number }> = {};
      for (const r of ok) {
        const h = String(r.body?.processedByHost || '?');
        (byHost[h] ||= { node: r.node, count: 0 }).count++;
      }
      const errorKinds: Record<string, number> = {};
      for (const e of errors) {
        const k = `${e.status || 'mạng'}: ${String(e.body?.message || '').slice(0, 80)}`;
        errorKinds[k] = (errorKinds[k] || 0) + 1;
      }
      await this.waitCircuitsClosed();
      return {
        at: new Date().toISOString(),
        n: seats.length,
        replicas,
        success: ok.length,
        errors: errors.length,
        errorKinds,
        latency: stats(results.map((r) => r.ms)),
        wallMs,
        throughput: Math.round((ok.length / Math.max(wallMs, 1)) * 1000),
        byHost: Object.entries(byHost).map(([host, v]) => ({ host, ...v })).sort((a, b) => a.node.localeCompare(b.node) || b.count - a.count),
        circuits,
        seatsReleased: released.every(Boolean),
      };
    });
  }

  // ---------------------------------------------------------------- Không có đồng hồ chung
  /**
   * Thuật toán Cristian: hỏi giờ máy kia nhiều lần, lấy lần có thời gian khứ hồi (RTT) nhỏ nhất.
   *   lệch ≈ T_máy_kia − (t0 + t1) / 2      sai số ± RTT / 2
   * So với đồng hồ của máy đang điều phối (máy nhận yêu cầu từ trang quản trị).
   */
  @Get('clock')
  async clock(@Query('samples') samplesRaw?: string) {
    const samples = Math.min(Math.max(Number(samplesRaw) || 8, 3), 20);
    const nodes = await Promise.all(
      NODES.map(async (n) => {
        const list: { rtt: number; offset: number }[] = [];
        for (let i = 0; i < samples; i++) {
          const t0 = Date.now();
          const r = await timed(`${GATEWAY[n]}/health`, {}, 2000);
          const t1 = Date.now();
          const T = Date.parse(r.body?.timestamp || '');
          if (r.status === 200 && Number.isFinite(T)) list.push({ rtt: t1 - t0, offset: T - (t0 + t1) / 2 });
        }
        if (!list.length) return [n, null];
        const best = list.reduce((a, b) => (b.rtt < a.rtt ? b : a));
        return [n, { samples: list.length, rttMs: best.rtt, offsetMs: Math.round(best.offset), errorMs: Math.ceil(best.rtt / 2), rttMaxMs: Math.max(...list.map((x) => x.rtt)) }];
      }),
    );
    return { at: new Date().toISOString(), coordinator: this.nodeId, nodes: Object.fromEntries(nodes) };
  }

  @Get('runtime')
  async runtime() {
    const res = await Promise.all(NODES.map((n) => timed(`${GATEWAY[n]}/lab/runtime`, { headers: adminHeaders() }, 4000)));
    return {
      at: new Date().toISOString(),
      nodes: Object.fromEntries(
        NODES.map((n, i) => [
          n,
          res[i].status === 200
            ? (res[i].body?.services || []).filter((s: any) => s && !s.error).map((s: any) => ({
                service: s.service,
                hostname: s.hostname,
                ip: s.ip,
                pid: s.pid,
                pid1: s.pid1Command,
                threads: s.threads?.count ?? null,
                threadNames: s.threads?.names || [],
                loopP99Ms: s.eventLoop?.p99Ms ?? null,
                rssMiB: s.memory?.rssMiB ?? null,
                cpuLimit: s.cgroup?.cpuLimit,
                memoryLimit: s.cgroup?.memoryLimit,
                kernel: s.kernel,
              }))
            : null,
        ]),
      ),
    };
  }
}
