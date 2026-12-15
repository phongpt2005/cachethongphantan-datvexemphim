import { Controller, Get, Post, Query } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { asUnavailable } from './common/db-unavailable';
import { InventoryService } from './inventory.service';
import { getRuntimeInfo } from './common/runtime-info';

@Controller()
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Get('health')
  getHealth() {
    return {
      status: 'ok',
      service: 'inventory-service',
      nodeId: process.env.NODE_ID || 'node1',
      lockStrategy: this.inventoryService.getLockStrategy(),
      timestamp: new Date().toISOString(),
    };
  }

  // Demo Chương 3: luồng nhân, namespace, cgroups của container này
  @Get('lab/runtime')
  getRuntime() {
    return getRuntimeInfo('inventory-service');
  }

  // Demo hệ phân tán: vai trò Primary/Standby, Redis Master/Replica, thống kê cache
  @Get('lab/cluster')
  async getCluster() {
    return this.inventoryService.getClusterInfo();
  }

  @Post('lab/lock-strategy')
  setLockStrategy(@Query('mode') mode: string) {
    return this.inventoryService.setLockStrategy(mode);
  }

  @GrpcMethod('InventoryService', 'GetShowtime')
  async getShowtime(data: { showtimeId: string }) {
    return this.inventoryService.getShowtime(data.showtimeId).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ListFilms')
  async listFilms(data: { page?: number; pageSize?: number; query?: string; genre?: string; status?: string; sort?: string }) {
    return this.inventoryService.listFilms(data || {}).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'GetFilm')
  async getFilm(data: { filmId: string }) {
    return this.inventoryService.getFilm(data.filmId).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ListShowtimes')
  async listShowtimes() {
    return this.inventoryService.listShowtimes().catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ListSeats')
  async listSeats(data: { showtimeId: string }) {
    return this.inventoryService.listSeats(data.showtimeId).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ReserveSeat')
  async reserveSeat(data: { seatId: string; showtimeId: string; userName: string; bookingRef?: string }) {
    return this.inventoryService.reserveSeat(data.seatId, data.showtimeId, data.userName, data.bookingRef || undefined).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ReserveSeats')
  async reserveSeats(data: { showtimeId: string; seatIds?: string[]; userName: string; bookingRef?: string; holdSeconds?: number }) {
    return this.inventoryService.reserveSeats(data.showtimeId, data.seatIds || [], data.userName, data.bookingRef || undefined, data.holdSeconds || 0).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ConfirmSeats')
  async confirmSeats(data: { showtimeId: string; seatIds?: string[]; bookingRef: string }) {
    return this.inventoryService.confirmSeats(data.showtimeId, data.seatIds || [], data.bookingRef).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ReleaseSeats')
  async releaseSeats(data: { showtimeId: string; seatIds?: string[]; bookingRef: string; onlyHeld?: boolean }) {
    return this.inventoryService.releaseSeats(data.showtimeId, data.seatIds || [], data.bookingRef, !!data.onlyHeld).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ListRefSeats')
  async listRefSeats(data: { limit?: number }) {
    return this.inventoryService.listRefSeats(data.limit || 20000).catch((e) => { throw asUnavailable(e); });
  }

  @GrpcMethod('InventoryService', 'ResetData')
  async resetData() {
    return this.inventoryService.resetData().catch((e) => { throw asUnavailable(e); });
  }
}
