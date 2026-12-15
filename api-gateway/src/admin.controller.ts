import { Body, Controller, Get, Param, Post, Query, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import { AdminGuard } from './common/admin.guard';
import { GatewayService } from './gateway.service';

/**
 * Trang quản trị rạp (/admin): số liệu vận hành, không có lời giải thích.
 *   GET /admin/status    tình trạng 3 máy: web, CSDL chính/dự phòng, quyền ghi, RabbitMQ, hộp thư
 *   GET /admin/bookings  vé bán gần nhất + doanh thu hôm nay
 *   GET /admin/audit     lượt đối soát gần nhất: bất biến "không bán trùng ghế", ghế mồ côi đã nhả, đơn đã trả tiền được ghi nốt
 *   POST /admin/audit/run  đối soát ngay
 * Gateway tự hỏi pg-router, RabbitMQ, Mailpit của CẢ 3 máy nên mở trang qua máy nào cũng thấy toàn cụm.
 */
const IP = { node1: process.env.NODE1_IP || '', node2: process.env.NODE2_IP || '', node3: process.env.NODE3_IP || '' };
const GATEWAY = { node1: `http://${IP.node1}:3000`, node2: `http://${IP.node2}:3100` };
const ROUTER = { node1: `http://${IP.node1}:8008`, node2: `http://${IP.node2}:8018` };
const RABBIT = { node1: `http://${IP.node1}:15674`, node2: `http://${IP.node2}:15684`, node3: `http://${IP.node3}:15694` };
const RABBIT_AUTH = { Authorization: 'Basic ' + Buffer.from('guest:guest').toString('base64') };
const NODES = ['node1', 'node2'] as const;

async function getJson(url: string, timeoutMs = 2500, headers?: Record<string, string>): Promise<any> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(private readonly gatewayService: GatewayService) {}

  @Get('bookings')
  bookings(@Query('limit') limit?: string) {
    return this.gatewayService.listRecent(Number(limit) || 30);
  }

  private readonly bookingHttp = `http://${process.env.BOOKING_HTTP_HOST || 'booking-service'}:${process.env.BOOKING_HTTP_PORT || '3001'}`;

  // Phòng chờ ảo: bật cho suất sắp mở bán (người đã giữ ghế vẫn thanh toán bình thường), tắt khi hết đông
  @Get('queue')
  queues() {
    return this.gatewayService.queueList();
  }

  @Post('queue/:showtimeId')
  queueSet(@Param('showtimeId') showtimeId: string, @Body() body: { active?: boolean; opensAt?: string; opensInSeconds?: number }) {
    // Giờ mở bán: opensAt (ISO 8601) hoặc opensInSeconds (tính từ bây giờ); bỏ trống = mở bán ngay
    const opensAt = body?.opensAt || (Number(body?.opensInSeconds) > 0 ? new Date(Date.now() + Number(body.opensInSeconds) * 1000).toISOString() : '');
    return this.gatewayService.queueSet(showtimeId, body?.active !== false, opensAt);
  }

  @Get('audit')
  async audit() {
    const r = await getJson(`${this.bookingHttp}/audit`, 3000);
    if (!r) throw new ServiceUnavailableException('booking-service không trả lời');
    return r;
  }

  @Post('audit/run')
  async auditRun() {
    try {
      const res = await fetch(`${this.bookingHttp}/audit/run`, { method: 'POST', signal: AbortSignal.timeout(20000) });
      return await res.json();
    } catch (e) {
      throw new ServiceUnavailableException(`booking-service không trả lời (${e?.message})`);
    }
  }

  @Get('status')
  async status() {
    const [gw1, gw2, r1, r2, lb, mail, ...rabbits] = await Promise.all([
      getJson(`${GATEWAY.node1}/health`),
      getJson(`${GATEWAY.node2}/health`),
      getJson(`${ROUTER.node1}/status`),
      getJson(`${ROUTER.node2}/status`),
      getJson(`http://${IP.node3}:8090/lb-health`),
      getJson(`http://${IP.node3}:8025/api/v1/messages?limit=1`),
      ...(['node1', 'node2', 'node3'] as const).map((n) => getJson(`${RABBIT[n]}/api/nodes`, 2500, RABBIT_AUTH)),
    ]);
    const routers = { node1: r1, node2: r2 };

    // Vai trò CSDL: lấy theo góc nhìn của router còn đủ quorum (phía đa số); không có thì lấy router nào đọc được
    const trusted = [r1, r2].find((r) => r?.routes?.every((x: any) => x.quorum?.ok)) || r1 || r2;
    const clusters: Record<string, any> = {};
    for (const route of trusted?.routes || []) {
      const idx = route.backends.findIndex((b: any) => b.addr === route.primary);
      clusters[route.name] = {
        primary: idx >= 0 ? NODES[idx] : null,
        nodes: Object.fromEntries(route.backends.map((b: any, i: number) => [NODES[i], { state: b.state, timeline: b.timeline, streaming: b.streaming }])),
        witness: route.witnesses?.[0]?.state || 'unknown',
      };
    }

    // RabbitMQ: danh sách nút đang chạy + hàng đợi, hỏi nút nào còn trả lời
    const cluster = rabbits.find((x) => Array.isArray(x));
    const running = new Set((cluster || []).filter((x: any) => x.running).map((x: any) => String(x.name).replace('rabbit@rabbit-', '')));
    let queue: any = null;
    for (const n of ['node1', 'node2', 'node3'] as const) {
      queue = await getJson(`${RABBIT[n]}/api/queues/%2F/booking.confirmed`, 2500, RABBIT_AUTH);
      if (queue) break;
    }

    const write = (n: 'node1' | 'node2') => {
      const r = routers[n];
      if (!r?.routes) return null;
      const q = r.routes[0]?.quorum;
      return { visible: q?.visible ?? 0, total: q?.total ?? 3, ok: r.routes.every((x: any) => x.quorum?.ok) };
    };
    // Máy tự thấy CSDL của chính nó ở vai trò gì (máy bị cô lập vẫn tự coi mình là chính)
    const selfView = (n: 'node1' | 'node2') => {
      const idx = NODES.indexOf(n);
      return Object.fromEntries((routers[n]?.routes || []).map((x: any) => [x.name, x.backends[idx]?.state || 'unknown']));
    };

    return {
      servedBy: process.env.NODE_ID || 'node1',
      at: new Date().toISOString(),
      machines: {
        node1: { gateway: !!gw1, write: write('node1'), self: selfView('node1'), rabbit: running.has('node1') },
        node2: { gateway: !!gw2, write: write('node2'), self: selfView('node2'), rabbit: running.has('node2') },
        node3: { lb: !!lb, rabbit: running.has('node3'), mail: !!mail },
      },
      db: clusters,
      queue: queue
        ? {
            ready: queue.messages_ready ?? 0,
            unacked: queue.messages_unacknowledged ?? 0,
            consumers: queue.consumers ?? 0,
            leader: String(queue.leader || '').replace('rabbit@rabbit-', ''),
            members: (queue.members || []).map((m: string) => m.replace('rabbit@rabbit-', '')),
          }
        : null,
      mail: mail ? { total: mail.total ?? mail.messages_count ?? 0 } : null,
      links: { mail: `http://${IP.node3}:8025`, rabbit: RABBIT.node3 },
    };
  }
}
