import { Controller, Get, OnModuleDestroy, OnModuleInit, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import Redis from 'ioredis';

/**
 * Đẩy "sơ đồ ghế vừa đổi" tới trình duyệt bằng Server-Sent Events thay vì để mọi tab hỏi lại mỗi 3 giây.
 *   inventory-service --PUBLISH seats-changed <showtimeId>--> Redis Master --(nhân bản)--> Redis tại chỗ
 *   --> gateway (SUBSCRIBE) --> các trình duyệt đang mở suất đó (EventSource)
 * Trình duyệt nhận sự kiện thì tự tải lại sơ đồ ghế; mất kết nối thì quay về hỏi định kỳ.
 */
const HEARTBEAT_MS = 15_000;
const MAX_CLIENTS = Number(process.env.SSE_MAX_CLIENTS || 5000);

@Controller('showtimes')
export class SeatEventsController implements OnModuleInit, OnModuleDestroy {
  private sub: Redis | null = null;
  private ready = false;
  private readonly clients = new Map<string, Set<Response>>();
  private total = 0;
  private heartbeat: NodeJS.Timeout | null = null;

  onModuleInit() {
    const host = process.env.REDIS_HOST;
    if (!host) return; // không cấu hình Redis -> client tự dùng chế độ hỏi định kỳ
    this.sub = new Redis({ host, port: Number(process.env.REDIS_PORT || 6379), password: process.env.REDIS_PASSWORD || undefined, lazyConnect: true, retryStrategy: (n) => Math.min(n * 200, 3000) });
    this.sub.on('error', () => {});
    this.sub.on('ready', () => { this.ready = true; });
    this.sub.on('end', () => { this.ready = false; });
    this.sub.on('close', () => { this.ready = false; });
    this.sub.on('message', (_channel, showtimeId) => this.broadcast(String(showtimeId)));
    this.sub.connect().then(() => this.sub!.subscribe('seats-changed')).catch(() => {});
    this.heartbeat = setInterval(() => {
      for (const set of this.clients.values()) for (const res of set) res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.sub?.disconnect();
  }

  @Get(':showtimeId/events')
  stream(@Param('showtimeId') showtimeId: string, @Req() req: Request, @Res() res: Response) {
    if (!this.sub || !this.ready || this.total >= MAX_CLIENTS || !/^[\w-]{1,50}$/.test(showtimeId)) {
      res.status(503).json({ statusCode: 503, message: 'Cập nhật trực tiếp tạm thời không khả dụng, hãy dùng chế độ hỏi định kỳ' });
      return;
    }
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx không gom đệm luồng này
    });
    res.flushHeaders();
    res.write(`retry: 3000\nevent: ready\ndata: ${JSON.stringify({ showtimeId, nodeId: process.env.NODE_ID || 'node1' })}\n\n`);
    let set = this.clients.get(showtimeId);
    if (!set) this.clients.set(showtimeId, (set = new Set()));
    set.add(res);
    this.total++;
    req.on('close', () => {
      set!.delete(res);
      this.total--;
      if (!set!.size) this.clients.delete(showtimeId);
    });
  }

  private broadcast(showtimeId: string) {
    const set = this.clients.get(showtimeId);
    if (!set) return;
    const msg = `event: seats\ndata: ${JSON.stringify({ showtimeId, at: Date.now() })}\n\n`;
    for (const res of set) res.write(msg);
  }
}
