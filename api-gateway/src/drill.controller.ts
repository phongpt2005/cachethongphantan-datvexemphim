import { Controller, HttpCode, HttpStatus, Post, Query, UseGuards, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AdminGuard } from './common/admin.guard';
import { GatewayService } from './gateway.service';

/**
 * Kiểm định độ tin cậy (tab "Kiểm định độ tin cậy" trên trang quản trị):
 *   POST /admin/drill/sell?showtimeId=&customers=&seats=
 *     N khách cùng lúc giữ K ghế (khách i nhắm ghế i mod K) qua gateway này.
 *     Kiểm tra: mỗi ghế có tối đa một lượt giữ thành công (không bán trùng). Sau khi đo, nhả toàn bộ ghế đã giữ.
 */
@Controller('admin/drill')
@UseGuards(AdminGuard)
export class DrillController {
  constructor(private readonly gatewayService: GatewayService) {}

  @Post('sell')
  @HttpCode(HttpStatus.OK)
  async sell(@Query('showtimeId') showtimeId: string, @Query('customers') customers?: string, @Query('seats') seats?: string) {
    if (!/^[\w-]{1,50}$/.test(showtimeId || '')) throw new BadRequestException('Mã suất không hợp lệ');
    const n = Math.min(1000, Math.max(1, parseInt(customers || '200', 10) || 200));
    const k = Math.min(200, Math.max(1, parseInt(seats || '20', 10) || 20));

    const detail: any = await this.gatewayService.getMovieDetails(showtimeId);
    const free: { id: string; seatCode: string }[] = (detail.seats || []).filter((s: any) => s.status === 'available').slice(0, k);
    if (free.length === 0) throw new BadRequestException('Suất này không còn ghế trống để kiểm định');

    const t0 = Date.now();
    const outcomes = await Promise.all(Array.from({ length: n }, async (_, i) => {
      const seat = free[i % free.length];
      try {
        const r: any = await this.gatewayService.createHold(showtimeId, [seat.id], `Khách ảo ${i + 1}`, 'drill@example.com', randomUUID());
        return { kind: 'ok' as const, seat: seat.seatCode, holdId: r.holdId as string };
      } catch (e: any) {
        const code = typeof e?.getStatus === 'function' ? e.getStatus() : 0;
        const kind = code === 409 ? 'taken' : code === 428 ? 'queue' : code === 503 ? 'shed' : code === 504 ? 'timeout' : code === 400 ? 'invalid' : 'error';
        return { kind, seat: seat.seatCode, holdId: null as string | null };
      }
    }));
    const wallMs = Date.now() - t0;

    // Nhả mọi ghế đã giữ trong đợt đo (không để lại ghế bị giữ)
    const held = outcomes.filter((o) => o.holdId);
    await Promise.all(held.map((o) => this.gatewayService.releaseHold(o.holdId as string).catch(() => undefined)));

    const count = (kind: string) => outcomes.filter((o) => o.kind === kind).length;
    const perSeat: Record<string, number> = {};
    for (const o of held) perSeat[o.seat] = (perSeat[o.seat] || 0) + 1;
    const doubles = Object.entries(perSeat).filter(([, c]) => c > 1).map(([seat, c]) => ({ seat, count: c }));

    return {
      at: new Date().toISOString(),
      showtimeId,
      customers: n,
      seats: free.map((s) => s.seatCode),
      wallMs,
      rps: Math.round((n / Math.max(wallMs, 1)) * 1000),
      granted: count('ok'),
      taken: count('taken'),
      queued: count('queue'),
      shed: count('shed'),
      timeout: count('timeout'),
      errors: count('error') + count('invalid'),
      seatsSold: Object.keys(perSeat).length,
      doubleBooked: doubles,
      noDoubleBooking: doubles.length === 0,
      released: held.length,
      gatewayNode: process.env.NODE_ID || 'node1',
    };
  }
}
