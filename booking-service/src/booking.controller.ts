import { Controller, Get, Post } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { Metadata, ServerUnaryCall } from '@grpc/grpc-js';
import { asUnavailable } from './common/db-unavailable';
import * as os from 'os';
import { BookingService } from './booking.service';
import { ReconcileService } from './reconcile.service';
import { QueueService } from './queue.service';
import { getRuntimeInfo } from './common/runtime-info';

// Thời gian còn lại (ms) theo deadline gRPC mà gateway gửi kèm (header grpc-timeout); không có -> vô hạn
function budgetOf(call?: ServerUnaryCall<any, any>): number {
  const d: any = call?.getDeadline?.();
  const at = d instanceof Date ? d.getTime() : typeof d === 'number' ? d : Infinity;
  return Number.isFinite(at) ? at - Date.now() : Infinity;
}

@Controller()
export class BookingController {
  constructor(private readonly bookingService: BookingService, private readonly reconcile: ReconcileService, private readonly queue: QueueService) {}

  // Đối soát vé <-> ghế (gateway /admin/audit gọi qua mạng nội bộ của máy; cổng 3001 không mở ra ngoài)
  @Get('audit')
  getAudit() {
    return this.reconcile.latest();
  }

  @Post('audit/run')
  runAudit() {
    return this.reconcile.run('manual');
  }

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
  async createBooking(data: { showtimeId: string; seatId?: string; seatIds?: string[]; userName: string; requestId?: string; email?: string }, _m?: Metadata, call?: ServerUnaryCall<any, any>) {
    const seatIds = data.seatIds?.length ? data.seatIds : [data.seatId];
    return this.bookingService.createBooking(data.showtimeId, seatIds, data.userName, data.requestId || undefined, data.email || undefined, budgetOf(call)).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'CreateHold')
  async createHold(data: { showtimeId: string; seatIds?: string[]; userName: string; requestId?: string; email?: string }, _m?: Metadata, call?: ServerUnaryCall<any, any>) {
    return this.bookingService.createHold(data.showtimeId, data.seatIds || [], data.userName, data.requestId || undefined, data.email || undefined, budgetOf(call)).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'ConfirmHold')
  async confirmHold(data: { holdId: string; paymentMethod: string }, _m?: Metadata, call?: ServerUnaryCall<any, any>) {
    return this.bookingService.confirmHold(data.holdId, data.paymentMethod, budgetOf(call)).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'ReleaseHold')
  async releaseHold(data: { holdId: string }, _m?: Metadata, call?: ServerUnaryCall<any, any>) {
    return this.bookingService.releaseHold(data.holdId, budgetOf(call)).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'LookupTickets')
  async lookupTickets(data: { email: string; code: string }) {
    return this.bookingService.lookupTickets(data.email, data.code);
  }

  @GrpcMethod('BookingService', 'ListRecent')
  async listRecent(data: { limit?: number }) {
    return this.bookingService.listRecent(data.limit).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('BookingService', 'QueueControl')
  async queueControl(data: { op: string; showtimeId?: string; n?: number; active?: boolean; opensAt?: string }) {
    return this.queue.control(data.op, data.showtimeId || '', data.n || 0, !!data.active, data.opensAt || '').catch((e) => { throw e?.code === 3 ? e : asUnavailable(e); });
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
