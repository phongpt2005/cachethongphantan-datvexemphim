import { Controller, Get, Post, Delete, Body, Param, Query, Headers, HttpStatus, HttpCode, HttpException, Res, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import { renderHttpMetrics, gauge, counter } from './common/metrics';
import * as os from 'os';
import { GatewayService } from './gateway.service';
import { CreateBookingDto, REQUEST_ID_RE } from './dtos/create-booking.dto';
import { AdminGuard } from './common/admin.guard';
import { CreateHoldDto, ConfirmHoldDto, LookupTicketsDto } from './dtos/hold.dto';

@Controller()
export class GatewayController {
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';

  constructor(private readonly gatewayService: GatewayService) {}

  @Get('health')
  getHealth() {
    return {
      status: 'ok',
      service: 'api-gateway',
      nodeId: this.nodeId,
      hostname: this.hostname,
      timestamp: new Date().toISOString(),
      architecture: 'Microservices: REST Gateway + gRPC + RabbitMQ + Redis cache-aside + PostgreSQL (database-per-service)',
    };
  }

  // Liveness: tiến trình còn chạy và vòng lặp sự kiện còn trả lời (Docker/LB không cần biết gì thêm)
  // Prometheus: số liệu của gateway này (yêu cầu HTTP, bulkhead, breaker, phòng chờ). Chỉ số tổng hợp, không có dữ liệu khách.
  @Get('metrics')
  metrics(@Res() res: Response) {
    const node = process.env.NODE_ID || 'node1';
    const L = `node="${node}"`;
    const s = this.gatewayService.getCircuitStatus();
    const stateNum = (st: string) => (st === 'CLOSED' ? 0 : st === 'HALF_OPEN' ? 1 : 2);
    const bh = [s.bulkhead, s.payBulkhead];
    const body = [
      renderHttpMetrics(L),
      gauge('gateway_bulkhead_limit', 'Giới hạn đồng thời hiện tại (tự thích nghi)', bh.map((b) => [`${L},bulkhead="${b.name}"`, b.limit])),
      gauge('gateway_bulkhead_inflight', 'Số yêu cầu đang chạy trong ngăn', bh.map((b) => [`${L},bulkhead="${b.name}"`, b.inFlight])),
      counter('gateway_bulkhead_rejected_total', 'Số yêu cầu bị cắt tải (503 + Retry-After)', bh.map((b) => [`${L},bulkhead="${b.name}"`, b.rejected])),
      gauge('gateway_circuit_state', '0 = CLOSED, 1 = HALF_OPEN, 2 = OPEN', Object.values(s.circuits).map((c: any) => [`${L},circuit="${c.name}"`, stateNum(c.state)])),
      counter('gateway_queue_admitted_total', 'Số người được phòng chờ cho vào chọn ghế (qua gateway này)', [[L, s.queue.admitted]]),
      gauge('gateway_queue_admit_per_second', 'Tốc độ cho vào hiện tại (theo chỗ trống của ngăn giữ ghế)', [[L, s.queue.lastAdmitPerS]]),
      gauge('gateway_queue_listeners', 'Số khách đang chờ nhận vị trí qua SSE ở gateway này', [[L, this.gatewayService.queueListenerCount]]),
    ].join('\n') + '\n';
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(body);
  }

  @Get('health/live')
  getLive() {
    return { status: 'ok', nodeId: this.nodeId };
  }

  // Readiness: có nên gửi khách tới gateway này không — 503 khi mạch tới booking hoặc inventory đang mở
  @Get('health/ready')
  getReady() {
    const s = this.gatewayService.getCircuitStatus();
    const blocked = Object.entries({ booking: s.circuits.booking.state, inventory: s.circuits.inventory.state })
      .filter(([, st]) => st === 'OPEN')
      .map(([k]) => k);
    if (blocked.length) {
      throw new ServiceUnavailableException({ status: 'not-ready', nodeId: this.nodeId, blocked, retryAfter: 2 });
    }
    return { status: 'ready', nodeId: this.nodeId };
  }

  @Get('health/deep')
  getDeepHealth() {
    return {
      status: 'ok',
      ...this.gatewayService.getCircuitStatus(),
    };
  }

  // Danh mục phim: ?page=&pageSize=&q=&genre=&status=now|soon&sort=hot|rating|release|title (mặc định: phim hot trước)
  @Get('films')
  async listFilms(
    @Query('page') page?: string, @Query('pageSize') pageSize?: string, @Query('q') q?: string,
    @Query('genre') genre?: string, @Query('status') status?: string, @Query('sort') sort?: string,
  ) {
    const clip = (v?: string, n = 80) => String(v || '').slice(0, n);
    return this.gatewayService.listFilms({
      page: Math.max(1, parseInt(page || '1', 10) || 1),
      pageSize: Math.max(0, Math.min(60, parseInt(pageSize || '0', 10) || 0)),
      query: clip(q), genre: clip(genre, 60),
      status: ['now', 'soon'].includes(status || '') ? status : '',
      sort: ['hot', 'rating', 'release', 'title'].includes(sort || '') ? sort : 'hot',
    });
  }

  @Get('films/:filmId')
  async getFilm(@Param('filmId') filmId: string) {
    if (!/^[a-z0-9-]{1,60}$/.test(filmId)) throw new HttpException({ statusCode: 404, message: 'Không có phim này' }, 404);
    return this.gatewayService.getFilm(filmId);
  }

  @Get('showtimes')
  async listShowtimes() {
    return this.gatewayService.listShowtimes();
  }

  @Get('movies/:showtimeId')
  async getMovieDetails(@Param('showtimeId') showtimeId: string) {
    return this.gatewayService.getMovieDetails(showtimeId);
  }

  @Post('booking')
  @HttpCode(HttpStatus.CREATED)
  async createBooking(
    @Body() body: CreateBookingDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-request-id') lbRequestId?: string,
    @Headers('x-queue-ticket') queueTicket?: string,
  ) {
    const seatIds = body.seatIds?.length ? body.seatIds : [body.seatId];
    await this.gate(body.showtimeId, queueTicket);
    // Khoá idempotency: client tự sinh (body/header) > X-Request-Id do Frontend LB gắn (giữ nguyên khi LB thử lại máy khác)
    const requestId = [body.requestId, idempotencyKey, lbRequestId].find((k) => typeof k === 'string' && REQUEST_ID_RE.test(k));
    return this.gatewayService.bookTicket(body.showtimeId, seatIds, body.userName, requestId, body.email);
  }

  // ---- Luồng có thanh toán (trang web): giữ chỗ -> thanh toán -> vé ----
  @Post('holds')
  @HttpCode(HttpStatus.CREATED)
  async createHold(@Body() body: CreateHoldDto, @Headers('idempotency-key') idempotencyKey?: string, @Headers('x-request-id') lbRequestId?: string, @Headers('x-queue-ticket') queueTicket?: string) {
    await this.gate(body.showtimeId, queueTicket);
    const requestId = [body.requestId, idempotencyKey, lbRequestId].find((k) => typeof k === 'string' && REQUEST_ID_RE.test(k));
    return this.gatewayService.createHold(body.showtimeId, body.seatIds, body.userName, body.email, requestId);
  }

  // ---- Phòng chờ ảo lúc mở bán: vào hàng, hỏi vị trí; giữ ghế cần vé xếp hàng đã tới lượt ----
  private async gate(showtimeId: string, ticket?: string) {
    const g = await this.gatewayService.queueGate(showtimeId, ticket);
    if (g.ok === false) {
      // 428 Precondition Required: không phải lỗi hệ thống -> LB không chuyển máy, trang web chuyển sang màn hình xếp hàng
      throw new HttpException({ statusCode: 428, error: 'QueueRequired', message: g.reason, ahead: g.ahead ?? null }, 428);
    }
  }

  @Post('queue/:showtimeId/join')
  @HttpCode(HttpStatus.OK)
  async queueJoin(@Param('showtimeId') showtimeId: string) {
    return this.gatewayService.queueJoin(showtimeId);
  }

  // Vị trí trong hàng đẩy qua Server-Sent Events. Vé xếp hàng đi trong query vì EventSource không gửi header tuỳ ý;
  // vé chỉ là số thứ tự có chữ ký, không chứa thông tin khách.
  @Get('queue/:showtimeId/events')
  queueEvents(@Param('showtimeId') showtimeId: string, @Query('ticket') ticket: string, @Res() res: Response) {
    if (!/^[\w-]{1,50}$/.test(showtimeId)) {
      res.status(400).json({ statusCode: 400, message: 'Mã suất không hợp lệ' });
      return;
    }
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    if (!this.gatewayService.queueSubscribe(showtimeId, String(ticket || ''), res)) {
      res.write('event: busy\ndata: {}\n\n'); // quá nhiều kết nối: trang tự quay về hỏi định kỳ
      res.end();
    }
  }

  @Get('queue/:showtimeId/status')
  async queueStatus(@Param('showtimeId') showtimeId: string, @Headers('x-queue-ticket') ticket?: string) {
    return { ...(await this.gatewayService.queuePosition(showtimeId, ticket)), nodeId: process.env.NODE_ID || 'node1' };
  }

  @Post('holds/:holdId/confirm')
  @HttpCode(HttpStatus.CREATED)
  async confirmHold(@Param('holdId') holdId: string, @Body() body: ConfirmHoldDto) {
    return this.gatewayService.confirmHold(holdId, body.paymentMethod);
  }

  @Delete('holds/:holdId')
  async releaseHold(@Param('holdId') holdId: string) {
    return this.gatewayService.releaseHold(holdId);
  }

  // "Vé của tôi" không phụ thuộc trình duyệt: email + một mã vé -> mọi vé của email đó
  @Post('tickets/lookup')
  @HttpCode(HttpStatus.OK)
  async lookupTickets(@Body() body: LookupTicketsDto) {
    return this.gatewayService.lookupTickets(body.email, body.code);
  }

  @Get('booking/:bookingId')
  async getBooking(@Param('bookingId') bookingId: string) {
    return this.gatewayService.getBooking(bookingId);
  }

  @Post('dev/reset')
  @UseGuards(AdminGuard)
  @HttpCode(HttpStatus.OK)
  async resetDemo() {
    return this.gatewayService.resetAllDemoData();
  }
}
