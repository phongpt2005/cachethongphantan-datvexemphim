import { Controller, Get } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { asUnavailable } from './common/db-unavailable';
import * as os from 'os';
import { BookingService } from './booking.service';
import { getRuntimeInfo } from './common/runtime-info';

@Controller()
export class BookingController {
  constructor(private readonly bookingService: BookingService) {}

  @Get('health')
  getHealth() {
    return {
      status: 'ok',
      service: 'booking-service',
      hostname: os.hostname(),
      timestamp: new Date().toISOString(),
    };
  }

  // Demo Chương 3: luồng nhân, namespace, cgroups của container này
  @Get('lab/runtime')
  getRuntime() {
    return getRuntimeInfo('booking-service');
  }

  @GrpcMethod('BookingService', 'CreateBooking')
  async createBooking(data: { showtimeId: string; seatId?: string; seatIds?: string[]; userName: string; requestId?: string; email?: string }) {
    const seatIds = data.seatIds?.length ? data.seatIds : [data.seatId];
    return this.bookingService.createBooking(data.showtimeId, seatIds, data.userName, data.requestId || undefined, data.email || undefined).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'CreateHold')
  async createHold(data: { showtimeId: string; seatIds?: string[]; userName: string; requestId?: string; email?: string }) {
    return this.bookingService.createHold(data.showtimeId, data.seatIds || [], data.userName, data.requestId || undefined, data.email || undefined).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'ConfirmHold')
  async confirmHold(data: { holdId: string; paymentMethod: string }) {
    return this.bookingService.confirmHold(data.holdId, data.paymentMethod).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'ReleaseHold')
  async releaseHold(data: { holdId: string }) {
    return this.bookingService.releaseHold(data.holdId).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'LookupTickets')
  async lookupTickets(data: { email: string; code: string }) {
    return this.bookingService.lookupTickets(data.email, data.code);
  }

  @GrpcMethod('BookingService', 'ListRecent')
  async listRecent(data: { limit?: number }) {
    return this.bookingService.listRecent(data.limit).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'GetBooking')
  async getBooking(data: { bookingId: string }) {
    return this.bookingService.getBooking(data.bookingId);
  }

  @GrpcMethod('BookingService', 'ResetData')
  async resetData() {
    return this.bookingService.resetData().catch((e) => { throw asUnavailable(e); });
  }
}
