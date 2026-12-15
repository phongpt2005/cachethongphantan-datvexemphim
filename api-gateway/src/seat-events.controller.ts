import { Controller, Get, OnModuleDestroy, OnModuleInit, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import * as amqp from 'amqp-connection-manager';
import type { Channel, ConsumeMessage } from 'amqplib';

/**
 * Đẩy "sơ đồ ghế vừa đổi" tới trình duyệt bằng Server-Sent Events thay vì để mọi tab hỏi lại mỗi 3 giây.
 *   inventory-service --publish--> exchange fanout "seats.changed" (cụm RabbitMQ 3 nút)
 *   --> hàng đợi tạm riêng của mỗi gateway --> các trình duyệt đang mở suất đó (EventSource)
 * Trước đây đi qua Redis pub/sub: Redis Master chết là sơ đồ ghế realtime dừng ở CẢ 2 máy (Redis không có failover).
 * Nay dùng cụm RabbitMQ sẵn có: chết 1 nút, client tự nối sang nút khác trong RABBITMQ_URL.
 * Trình duyệt nhận sự kiện thì tự tải lại sơ đồ ghế; mất kết nối thì quay về hỏi định kỳ.
 */
export const SEATS_EXCHANGE = 'seats.changed';
const HEARTBEAT_MS = 15_000;
const MAX_CLIENTS = Number(process.env.SSE_MAX_CLIENTS || 5000);

@Controller('showtimes')
export class SeatEventsController implements OnModuleInit, OnModuleDestroy {
  private conn: amqp.AmqpConnectionManager | null = null;
  private channel: amqp.ChannelWrapper | null = null;
  private ready = false;
  private readonly clients = new Map<string, Set<Response>>();
  private total = 0;
  private heartbeat: NodeJS.Timeout | null = null;

  onModuleInit() {
    const urls = process.env.RABBITMQ_URL;
    if (!urls) return; // không cấu hình RabbitMQ -> client tự dùng chế độ hỏi định kỳ
    this.conn = amqp.connect(urls.split(','), { heartbeatIntervalInSeconds: 5, reconnectTimeInSeconds: 2 });
    this.conn.on('connect', () => { this.ready = true; });
    this.conn.on('disconnect', () => { this.ready = false; });
    this.channel = this.conn.createChannel({
      json: false,
      setup: async (ch: Channel) => {
        await ch.assertExchange(SEATS_EXCHANGE, 'fanout', { durable: true });
        // Hàng đợi tạm riêng của gateway này: tự xoá khi gateway ngắt; sự kiện chỉ là "hãy tải lại", mất cũng không sai
        const q = await ch.assertQueue('', { exclusive: true, autoDelete: true, arguments: { 'x-message-ttl': 10_000 } });
        await ch.bindQueue(q.queue, SEATS_EXCHANGE, '');
        await ch.consume(q.queue, (m: ConsumeMessage | null) => { if (m) this.broadcast(m.content.toString()); }, { noAck: true });
      },
    });
    this.heartbeat = setInterval(() => {
      for (const set of this.clients.values()) for (const res of set) res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.channel?.close().catch(() => {});
    this.conn?.close().catch(() => {});
  }

  @Get(':showtimeId/events')
  stream(@Param('showtimeId') showtimeId: string, @Req() req: Request, @Res() res: Response) {
    if (!this.conn || !this.ready || this.total >= MAX_CLIENTS || !/^[\w-]{1,50}$/.test(showtimeId)) {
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
