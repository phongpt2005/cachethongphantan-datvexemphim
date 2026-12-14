import { Controller, Get, Post, Delete, Body, Param, Headers, HttpStatus, HttpCode, UseGuards, ServiceUnavailableException } from '@nestjs/common';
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
  ) {
    const seatIds = body.seatIds?.length ? body.seatIds : [body.seatId];
    // Khoá idempotency: client tự sinh (body/header) > X-Request-Id do Frontend LB gắn (giữ nguyên khi LB thử lại máy khác)
    const requestId = [body.requestId, idempotencyKey, lbRequestId].find((k) => typeof k === 'string' && REQUEST_ID_RE.test(k));
    return this.gatewayService.bookTicket(body.showtimeId, seatIds, body.userName, requestId, body.email);
  }

  // ---- Luồng có thanh toán (trang web): giữ chỗ -> thanh toán -> vé ----
  @Post('holds')
  @HttpCode(HttpStatus.CREATED)
  async createHold(@Body() body: CreateHoldDto, @Headers('idempotency-key') idempotencyKey?: string, @Headers('x-request-id') lbRequestId?: string) {
    const requestId = [body.requestId, idempotencyKey, lbRequestId].find((k) => typeof k === 'string' && REQUEST_ID_RE.test(k));
    return this.gatewayService.createHold(body.showtimeId, body.seatIds, body.userName, body.email, requestId);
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
