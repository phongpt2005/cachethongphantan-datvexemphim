import { Controller, Get, UseGuards } from '@nestjs/common';
import * as net from 'net';
import { promises as dns } from 'dns';
import { AdminGuard } from './common/admin.guard';
import { loadSnapshot } from './common/load-stats';

/**
 * Bản đồ cụm cho trang quản trị: MỌI thành phần của 3 máy, sống hay chết, cổng nào.
 *   GET /admin/cluster-map        toàn cụm (gọi qua gateway nào cũng được)
 *   GET /admin/cluster-map/local  phần chỉ máy này tự thấy: dịch vụ nội bộ không mở cổng ra ngoài
 *
 * Hai cách dò:
 *  - Cổng mở ra ngoài (CSDL, pg-router, RabbitMQ, gateway, Node 3...): gateway nào cũng dò thẳng qua IP máy đó.
 *  - Dịch vụ nội bộ (inventory, booking, booking-lb, notification, redis máy 2): chỉ gateway CÙNG máy với tới được
 *    trong mạng Docker của máy đó, nên hỏi gateway máy đó. Gateway máy đó chết thì các dòng này là "không rõ".
 * Cổng giống nhau ở chế độ 1 máy (rehearsal) và 3 máy thật (deploy/nodeN/docker-compose.yml).
 */
type NodeId = 'node1' | 'node2' | 'node3';
type Kind = 'tcp' | 'http' | 'dns';
interface Item {
  name: string;
  role: string;
  container: string;
  port: string | null; // cổng nhìn từ ngoài máy; null = chỉ trong mạng Docker của máy
  kind: Kind;
  ok: boolean | null; // null = không dò được (gateway máy đó chết)
  ms: number | null;
  note?: string;
}
interface PublicDef {
  name: string;
  role: string;
  container: string;
  p: number;
  kind?: Kind;
  path?: string;
}

const IP: Record<NodeId, string> = {
  node1: process.env.NODE1_IP || '',
  node2: process.env.NODE2_IP || '',
  node3: process.env.NODE3_IP || '',
};
const SELF = (process.env.NODE_ID || 'node1') as NodeId;
const GW_PORT: Record<string, number> = { node1: 3000, node2: 3100 };

// Số gateway mỗi máy (cluster.mjs scale-gateway): máy 1 cổng 3000.., máy 2 cổng 3100..
const GW_K = Math.min(5, Math.max(1, Number(process.env.GW_PER_NODE) || 1));
const gateways = (node: 'node1' | 'node2'): PublicDef[] =>
  Array.from({ length: GW_K }, (_, i): PublicDef => ({
    name: i === 0 ? 'API Gateway' : `API Gateway #${i + 1}`,
    role: 'web + REST cho khách',
    container: i === 0 ? `gateway-${node}` : `gateway-${node}-${i + 1}`,
    p: (node === 'node1' ? 3000 : 3100) + i,
    kind: 'http',
    path: '/health',
  }));

// Thành phần mở cổng ra ngoài, dò thẳng qua IP máy
const PUBLIC: Record<NodeId, PublicDef[]> = {
  node1: [
    ...gateways('node1'),
    { name: 'pg-router', role: 'chỉ đường ghi tới CSDL chính', container: 'pg-router-node1', p: 8008, kind: 'http', path: '/status' },
    { name: 'PostgreSQL inventory', role: 'ghế, suất chiếu', container: 'pg-inv-node1', p: 5501 },
    { name: 'PostgreSQL booking', role: 'đơn, vé', container: 'pg-book-node1', p: 5502 },
    { name: 'Redis', role: 'cache, phòng chờ (master)', container: 'redis-node1', p: 6379 },
    { name: 'RabbitMQ', role: 'hàng đợi email (AMQP)', container: 'rabbitmq-node1', p: 5672 },
    { name: 'RabbitMQ quản trị', role: 'giao diện quản trị', container: 'rabbitmq-node1', p: 15674 },
  ],
  node2: [
    ...gateways('node2'),
    { name: 'pg-router', role: 'chỉ đường ghi tới CSDL chính', container: 'pg-router-node2', p: 8018, kind: 'http', path: '/status' },
    { name: 'PostgreSQL inventory', role: 'ghế, suất chiếu', container: 'pg-inv-node2', p: 5511 },
    { name: 'PostgreSQL booking', role: 'đơn, vé', container: 'pg-book-node2', p: 5512 },
    { name: 'RabbitMQ', role: 'hàng đợi email (AMQP)', container: 'rabbitmq-node2', p: 5682 },
    { name: 'RabbitMQ quản trị', role: 'giao diện quản trị', container: 'rabbitmq-node2', p: 15684 },
  ],
  node3: [
    { name: 'Frontend LB', role: 'cổng vào của khách, chia cho mọi gateway', container: 'frontend-lb', p: 8090, kind: 'http', path: '/lb-health' },
    { name: 'Frontend LB dự phòng', role: 'cổng vào thứ hai (cùng cấu hình)', container: 'frontend-lb-b', p: 8091, kind: 'http', path: '/lb-health' },
    { name: 'Trọng tài inventory', role: 'bỏ phiếu chọn CSDL chính', container: 'pg-inv-witness', p: 5503 },
    { name: 'Trọng tài booking', role: 'bỏ phiếu chọn CSDL chính', container: 'pg-book-witness', p: 5504 },
    { name: 'RabbitMQ', role: 'hàng đợi email (AMQP)', container: 'rabbitmq-node3', p: 5692 },
    { name: 'RabbitMQ quản trị', role: 'giao diện quản trị', container: 'rabbitmq-node3', p: 15694 },
    { name: 'Mailpit SMTP', role: 'nhận email vé', container: 'mailpit', p: 1025 },
    { name: 'Mailpit web', role: 'hộp thư xem email', container: 'mailpit', p: 8025 },
  ],
};

function tcp(host: string, port: number, timeoutMs = 1200): Promise<{ ok: boolean; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    if (!host) return resolve({ ok: false, ms: 0 });
    const s = net.connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve({ ok, ms: Date.now() - t0 });
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function http(url: string, timeoutMs = 1500, headers?: Record<string, string>): Promise<{ ok: boolean; ms: number; body: any }> {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, ms: Date.now() - t0, body };
  } catch {
    return { ok: false, ms: Date.now() - t0, body: null };
  }
}

async function resolves(name: string): Promise<boolean> {
  try {
    await dns.lookup(name);
    return true;
  } catch {
    return false;
  }
}

// Dịch vụ nội bộ của CHÍNH máy này (tên dịch vụ trong mạng Docker của máy)
async function localItems(): Promise<Item[]> {
  const n = SELF;
  const role = { inv: 'gRPC: ghế, giữ ghế, phim', book: 'gRPC: đơn, thanh toán, saga' };

  // booking có thể chạy nhiều bản (cluster.mjs scale N): dò từng bản qua DNS
  let replicas: string[] = [];
  try {
    replicas = (await dns.lookup('booking-service', { all: true })).map((a) => a.address);
  } catch {
    replicas = [];
  }
  const t0 = Date.now();
  const [inv, lb, notif, redis, ...books] = await Promise.all([
    http('http://inventory-service:3002/health'),
    tcp('booking-lb', 80),
    resolves('notification-service'),
    n === 'node2' ? tcp('redis', 6379) : Promise.resolve(null),
    ...replicas.map((ip) => http(`http://${ip}:3001/health`)),
  ]);
  const notifMs = Date.now() - t0;

  const out: Item[] = [{ name: 'Inventory service', role: role.inv, container: `inventory-${n}`, port: null, kind: 'http', ok: inv.ok, ms: inv.ms }];
  if (!replicas.length) {
    out.push({ name: 'Booking service', role: role.book, container: `${n}-booking-service-1`, port: null, kind: 'http', ok: false, ms: null, note: 'không có bản nào chạy' });
  }
  books.forEach((r: any, i: number) => {
    out.push({
      name: replicas.length > 1 ? `Booking service #${i + 1}` : 'Booking service',
      role: role.book,
      container: `${n}-booking-service-${i + 1}`,
      port: null,
      kind: 'http',
      ok: r.ok,
      ms: r.ms,
    });
  });
  out.push({ name: 'Booking LB', role: 'chia tải gRPC cho các bản booking', container: `booking-lb-${n}`, port: null, kind: 'tcp', ...lb });
  // notification không mở cổng nào: container còn chạy thì Docker còn giữ tên của nó trong DNS
  out.push({
    name: 'Notification service',
    role: 'gửi email vé từ RabbitMQ',
    container: `notification-${n}`,
    port: null,
    kind: 'dns',
    ok: notif,
    ms: notifMs,
    note: 'không mở cổng: chỉ biết container còn chạy',
  });
  if (redis) out.push({ name: 'Redis', role: 'bản sao của Redis máy 1', container: 'redis-node2', port: null, kind: 'tcp', ...redis });
  return out;
}

function unknownLocal(id: NodeId): Item[] {
  const u = (name: string, role: string, container: string, kind: Kind): Item => ({
    name, role, container, port: null, kind, ok: null, ms: null, note: 'không rõ: gateway máy này không trả lời',
  });
  const items = [
    u('Inventory service', 'gRPC: ghế, giữ ghế, phim', `inventory-${id}`, 'http'),
    u('Booking service', 'gRPC: đơn, thanh toán, saga', `${id}-booking-service-1`, 'http'),
    u('Booking LB', 'chia tải gRPC cho các bản booking', `booking-lb-${id}`, 'tcp'),
    u('Notification service', 'gửi email vé từ RabbitMQ', `notification-${id}`, 'dns'),
  ];
  if (id === 'node2') items.push(u('Redis', 'bản sao của Redis máy 1', 'redis-node2', 'tcp'));
  return items;
}

async function nodeMap(id: NodeId) {
  const token = process.env.ADMIN_TOKEN || '';
  const pub = await Promise.all(
    PUBLIC[id].map(async (c) => {
      const kind = c.kind || 'tcp';
      const r: any = kind === 'http' ? await http(`http://${IP[id]}:${c.p}${c.path}`) : await tcp(IP[id], c.p);
      const item: Item = { name: c.name, role: c.role, container: c.container, port: String(c.p), kind, ok: r.ok, ms: r.ms };
      return { item, body: r.body };
    }),
  );
  const items = pub.map((x) => x.item);

  // Vai trò CSDL theo góc nhìn pg-router của chính máy đó
  // (so theo số cổng của từng backend nên không phụ thuộc thứ tự)
  const router = pub.find((x) => x.item.name === 'pg-router')?.body;
  for (const route of router?.routes || []) {
    for (const be of route.backends || []) {
      const port = String(be.addr || '').split(':').pop();
      const it = items.find((x) => x.port === port && x.name.startsWith('PostgreSQL'));
      if (it && it.ok && be.state) it.note = be.state === 'primary' ? 'CSDL chính: nhận ghi' : be.state === 'standby' ? 'bản sao' : be.state;
    }
  }

  if (id !== 'node3') {
    const gatewayOk = !!items[0].ok;
    let local: Item[] | null = null;
    if (id === SELF) local = await localItems();
    else if (gatewayOk) {
      const r = await http(`http://${IP[id]}:${GW_PORT[id]}/admin/cluster-map/local`, 4000, { 'X-Admin-Token': token });
      local = Array.isArray(r.body?.items) ? r.body.items : null;
    }
    items.push(...(local || unknownLocal(id)));
  }

  const up = items.filter((x) => x.ok === true).length;
  const down = items.filter((x) => x.ok === false).length;
  return {
    id,
    name: id === 'node1' ? 'Máy 1' : id === 'node2' ? 'Máy 2' : 'Node 3',
    duty: id === 'node1' ? 'Primary: CSDL chính, Redis master, gateway 1' : id === 'node2' ? 'Secondary: bản sao CSDL, gateway 2' : 'Trọng tài, cổng vào của khách, hộp thư',
    ip: IP[id],
    up,
    down,
    unknown: items.length - up - down,
    items,
  };
}

@Controller('admin/cluster-map')
@UseGuards(AdminGuard)
export class ClusterMapController {
  @Get('local')
  async local() {
    return { node: SELF, items: await localItems() };
  }

  @Get()
  async map() {
    const nodes = await Promise.all((['node1', 'node2', 'node3'] as NodeId[]).map(nodeMap));
    return {
      servedBy: SELF,
      at: new Date().toISOString(),
      up: nodes.reduce((s, n) => s + n.up, 0),
      down: nodes.reduce((s, n) => s + n.down, 0),
      unknown: nodes.reduce((s, n) => s + n.unknown, 0),
      nodes,
    };
  }
}

// Trạng thái ghi của CSDL, công khai (không cần mã quản trị) để giao diện khách hiện tiến trình khi đang chuyển máy.
//   GET /cluster/status -> { writable: bool, db: { inventory: {writable, primary: 'node1'|'node2'|null, votes}, booking: {...} } }
const PORT_NODE: Record<'inventory' | 'booking', Record<string, string>> = {
  inventory: { '5501': 'node1', '5511': 'node2' },
  booking: { '5502': 'node1', '5512': 'node2' },
};

@Controller('cluster')
export class ClusterStatusController {
  private cache: { at: number; body: any } | null = null;

  @Get('status')
  async status() {
    if (this.cache && Date.now() - this.cache.at < 800) return this.cache.body;
    const r: any = await http(`http://pg-router:8008/status`, 1500);
    const db: Record<string, { writable: boolean; primary: string | null; votes: string }> = {};
    for (const route of r.body?.routes || []) {
      const key: 'inventory' | 'booking' = String(route.name).includes('inv') ? 'inventory' : 'booking';
      const prim = (route.backends || []).find((b: any) => b.addr === route.primary);
      const port = String(prim?.addr || '').split(':').pop() || '';
      db[key] = {
        writable: !!(route.quorum?.ok && prim?.state === 'primary'),
        primary: PORT_NODE[key][port] || null,
        votes: `${route.quorum?.visible ?? 0}/${route.quorum?.total ?? 3}`,
      };
    }
    const writable = !!db.inventory?.writable && !!db.booking?.writable;
    const body = { writable, db, at: Date.now() };
    this.cache = { at: Date.now(), body };
    return body;
  }
}

// Tải đang xử lý: /admin/load-local (mỗi gateway tự báo) và /admin/load (gom tất cả gateway của cụm).
// Trạng thái: SẬP nếu không gateway nào trả lời; QUÁ TẢI nếu lỗi 504/5xx > 2%; ĐÔNG nếu cắt tải (429/503) > 2%; còn lại ỔN ĐỊNH.
@Controller('admin')
@UseGuards(AdminGuard)
export class LoadController {
  @Get('load-local')
  loadLocal() {
    return { node: SELF, port: Number(process.env.PORT || 3000), ...loadSnapshot() };
  }

  @Get('load')
  async load() {
    const machines: Array<{ node: NodeId; base: number; name: string }> = [
      { node: 'node1', base: 3000, name: 'Máy 1' },
      { node: 'node2', base: 3100, name: 'Máy 2' },
    ];
    const targets = machines.flatMap((m) =>
      Array.from({ length: GW_K }, (_, i) => ({ node: m.node, port: m.base + i, label: `${m.name} · gateway ${i + 1}`, machine: m.name })),
    );
    const token = process.env.ADMIN_TOKEN || '';
    const rows = await Promise.all(
      targets.map(async (t) => {
        const r = await http(`http://${IP[t.node]}:${t.port}/admin/load-local`, 2000, { 'X-Admin-Token': token });
        return { ...(r.body || {}), ...t, up: !!r.body };
      }),
    );
    const live = rows.filter((r) => r.up);
    const sum = (k: string) => live.reduce((n, r: any) => n + (r[k] || 0), 0);
    const total = sum('total');
    const rps = sum('rps');
    const err = sum('s504') + sum('s5');
    const shed = sum('s429') + sum('s503');
    const pct = (n: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);
    const level = live.length === 0 ? 'down' : total === 0 ? 'idle' : pct(err) > 2 ? 'over' : pct(shed) > 2 ? 'busy' : 'ok';
    return {
      at: new Date().toISOString(),
      level,
      rps,
      total,
      errPct: pct(err),
      shedPct: pct(shed),
      gatewaysUp: live.length,
      gatewaysTotal: rows.length,
      gateways: rows.map((r: any) => ({
        label: r.label,
        machine: r.machine,
        port: r.port,
        up: r.up,
        rps: r.rps ?? 0,
        share: total && r.up ? Math.round(((r.total || 0) / total) * 1000) / 10 : 0,
        s200: r.s200 ?? 0,
        s429: r.s429 ?? 0,
        s503: r.s503 ?? 0,
        s504: r.s504 ?? 0,
        s5: r.s5 ?? 0,
        inFlight: r.inFlight ?? 0,
      })),
    };
  }
}
