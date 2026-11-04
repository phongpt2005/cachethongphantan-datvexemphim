import { Controller, Get, Post, Body, Param, Headers, HttpStatus, HttpCode, UseGuards } from '@nestjs/common';
import * as os from 'os';
import { GatewayService } from './gateway.service';
import { CreateBookingDto, REQUEST_ID_RE } from './dtos/create-booking.dto';
import { AdminGuard } from './common/admin.guard';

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
