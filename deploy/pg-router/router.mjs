// pg-router — định tuyến kết nối GHI tới PostgreSQL Primary hiện tại của từng cụm.
//
// Ứng dụng chỉ biết một địa chỉ cố định (pg-router:5432 / :5433). Mỗi giây router hỏi mọi nút
// "pg_is_in_recovery()?"; nút trả lời false là Primary. Khi repmgr thăng cấp Standby, router
// thấy Primary đổi chỗ -> cắt các kết nối cũ -> kết nối mới tự đi sang Primary mới.
// Nếu cùng lúc có 2 nút xưng Primary, chọn nút có timeline cao hơn (vừa được thăng cấp) và
// cảnh báo — nút timeline cũ coi như đã bị "rào" (fencing).
// Self-fencing: chỉ cho ghi khi router còn thấy ĐA SỐ nút của cụm (dữ liệu + witness). Máy bị
// cô lập khỏi mạng chỉ thấy chính nó -> mất quorum -> chặn mọi kết nối ghi.
//
//   ROUTES="5432=IP1:5501,IP2:5511|IP3:5503;5433=IP1:5502,IP2:5512|IP3:5504"   (sau | là witness)
//   STATUS_PORT=8008   ->  GET /status  (JSON cho kịch bản demo)
//   ROUTE_DIAL="IP1:5501=pg-inv-node1:5432,..."  (tuỳ chọn) đường DỮ LIỆU đi thẳng tới địa chỉ khác địa chỉ logic.
//     Dò sức khoẻ, bỏ phiếu, báo cáo vẫn dùng địa chỉ logic (cùng đường với repmgr và lệnh isolate);
//     chỉ kết nối của ứng dụng tới Primary đi đường ngắn. Chạy 3 nút trên 1 laptop: tránh vòng qua
//     host.docker.internal (đo: p95 "select 1" 20+ ms) để đi thẳng mạng Docker chung (0,7 ms).
import net from 'node:net';
import http from 'node:http';
import dns from 'node:dns';
import os from 'node:os';
import pg from 'pg';

const PASSWORD = process.env.PGPASSWORD || 'postgres';
const INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 1000);
// Một lần hỏi chậm (máy đang bận) không có nghĩa là nút đã chết: chỉ đánh dấu "down" sau FAILS lần lỗi liên tiếp.
// Không có ngưỡng này router sẽ cắt kết nối ghi mỗi khi một lần hỏi bị trễ.
const FAILS = Number(process.env.PROBE_FAILS || 2);
const TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 1500);
const NAMES = Object.fromEntries((process.env.ROUTE_NAMES || '5432=inventory,5433=booking').split(',').map((x) => x.split('=')));

const node = (hp) => ({ addr: hp, host: hp.split(':')[0], port: Number(hp.split(':')[1]), state: 'unknown', timeline: null });

const routes = (process.env.ROUTES || '').split(';').filter(Boolean).map((spec) => {
  const [listen, rest] = spec.split('=');
  const [list, witnessList = ''] = rest.split('|');
  return {
    listen: Number(listen),
    name: NAMES[listen] || `route-${listen}`,
    backends: list.split(',').map(node),
    witnesses: witnessList.split(',').filter(Boolean).map(node),
    quorum: { visible: 0, total: 0, ok: false },
    primary: null,
    repmgr: [],
    sockets: new Set(),
    history: [],
    changes: 0,          // số lần đổi đích ghi (Prometheus: pgrouter_primary_changes_total)
    noPrimarySince: 0,   // đang không có đích ghi từ lúc nào (0 = đang có)
    lastGapS: 0,         // khoảng không ghi được gần nhất (giây)
    connectionsTotal: 0,
  };
});

const log = (...a) => console.log(`[pg-router] [${new Date().toISOString()}]`, ...a);
const DIAL = Object.fromEntries((process.env.ROUTE_DIAL || '').split(',').filter((x) => x.includes('=')).map((x) => x.split('=').map((s) => s.trim())));

// Tra DNS một lần rồi nhớ 30 s: mỗi kết nối ghi mới không phải chờ resolver (host.docker.internal / tên máy LAN).
// Lỗi tra cứu -> dùng lại kết quả cũ nếu có; vòng kiểm tra 1 s vẫn tự phát hiện nút đổi địa chỉ.
const dnsCache = new Map();
function cachedLookup(host, opts, cb) {
  const hit = dnsCache.get(host);
  if (hit && Date.now() - hit.at < 30_000) return opts?.all ? cb(null, [{ address: hit.address, family: hit.family }]) : cb(null, hit.address, hit.family);
  dns.lookup(host, { family: 4 }, (err, address, family) => {
    if (err) return hit ? (opts?.all ? cb(null, [{ address: hit.address, family: hit.family }]) : cb(null, hit.address, hit.family)) : cb(err);
    dnsCache.set(host, { address, family, at: Date.now() });
    opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family);
  });
}

const client = (n, database = 'postgres') =>
  new pg.Client({ host: n.host, port: n.port, user: 'postgres', password: PASSWORD, database, connectionTimeoutMillis: TIMEOUT_MS, query_timeout: TIMEOUT_MS });

async function probe(b) {
  const c = client(b);
  try {
    await c.connect();
    // Primary: timeline từ tên file WAL đang ghi (đổi ngay khi thăng cấp); Standby: từ checkpoint
    // streaming: Primary = số Standby đang nhận WAL; Standby = có đang nhận WAL từ Primary không
    const { rows } = await c.query(`SELECT pg_is_in_recovery() AS standby,
      CASE WHEN pg_is_in_recovery() THEN (SELECT timeline_id FROM pg_control_checkpoint())
           ELSE ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int END AS timeline,
      CASE WHEN pg_is_in_recovery() THEN (SELECT count(*) FROM pg_stat_wal_receiver WHERE status = 'streaming')
           ELSE (SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming') END::int AS streaming`);
    b.state = rows[0].standby ? 'standby' : 'primary';
    b.timeline = rows[0].timeline;
    b.streaming = rows[0].streaming;
    b.fails = 0;
  } catch {
    b.fails = (b.fails || 0) + 1;
    if (b.fails >= FAILS || b.state === 'unknown') {
      b.state = 'down';
      b.timeline = null;
      b.streaming = null;
    }
  } finally {
    c.end().catch(() => {});
  }
}

async function probeWitness(w) {
  const c = client(w);
  try {
    await c.connect();
    await c.query('SELECT 1');
    w.state = 'witness';
    w.fails = 0;
  } catch {
    w.fails = (w.fails || 0) + 1;
    if (w.fails >= FAILS || w.state === 'unknown') w.state = 'down';
  } finally {
    c.end().catch(() => {});
  }
}

// Góc nhìn của chính repmgr (bảng repmgr.nodes trên Primary): ai là primary/standby/witness
async function readRepmgr(route) {
  if (!route.primary) return;
  const c = client(route.primary, 'repmgr');
  try {
    await c.connect();
    const { rows } = await c.query('SELECT node_id, node_name, type, active, location, priority FROM repmgr.nodes ORDER BY node_id');
    route.repmgr = rows;
  } catch {
    /* giữ kết quả cũ */
  } finally {
    c.end().catch(() => {});
  }
}

async function check(route) {
  await Promise.all([...route.backends.map(probe), ...route.witnesses.map(probeWitness)]);
  const total = route.backends.length + route.witnesses.length;
  const visible = [...route.backends, ...route.witnesses].filter((n) => n.state !== 'down').length;
  const ok = visible >= Math.floor(total / 2) + 1;
  if (route.quorum.total && ok !== route.quorum.ok) {
    log(ok ? `${route.name}: CÓ LẠI QUORUM (${visible}/${total}) -> cho phép ghi` : `⛔ ${route.name}: MẤT QUORUM (${visible}/${total}) -> chặn ghi (self-fencing)`);
  }
  route.quorum = { visible, total, ok };

  const primaries = route.backends.filter((b) => b.state === 'primary').sort((a, b) => b.timeline - a.timeline);
  if (primaries.length > 1) log(`⚠ ${route.name}: ${primaries.length} nút cùng xưng PRIMARY -> chọn timeline cao nhất ${primaries[0].addr}`);
  const next = ok ? primaries[0] || null : null;
  if (next?.addr !== route.primary?.addr) {
    log(`${route.name}: PRIMARY ${route.primary?.addr || '(không có)'} -> ${next?.addr || '(không có)'} · cắt ${route.sockets.size} kết nối cũ`);
    route.history.push({ at: new Date().toISOString(), from: route.primary?.addr || null, to: next?.addr || null, quorum: ok });
    route.history = route.history.slice(-20);
    route.changes++;
    if (!next) route.noPrimarySince ||= Date.now();
    else if (route.noPrimarySince) { route.lastGapS = (Date.now() - route.noPrimarySince) / 1000; route.noPrimarySince = 0; }
    route.primary = next ? { ...next } : null;
    for (const s of route.sockets) s.destroy();
  }
  await readRepmgr(route);
}

for (const route of routes) {
  net.createServer((conn) => {
    if (!route.primary) return conn.destroy();
    // noDelay: giao thức Postgres gồm nhiều gói nhỏ hỏi-đáp; để Nagle bật thì proxy giữ gói chờ ACK -> mỗi lượt
    // khứ hồi có thể thêm vài chục ms (đo trên 1 laptop: p95 "select 1" 27 ms qua router, 0,9 ms đi thẳng).
    conn.setNoDelay(true);
    conn.setKeepAlive(true, 10_000);
    conn.pause();
    const logical = route.primary;
    const dial = (addr) => {
      const [host, port] = [addr.slice(0, addr.lastIndexOf(':')), Number(addr.slice(addr.lastIndexOf(':') + 1))];
      return net.connect({ port, host, lookup: cachedLookup, noDelay: true, keepAlive: true, keepAliveInitialDelay: 10_000 });
    };
    const pair = { up: null, destroy: () => { conn.destroy(); pair.up?.destroy(); } };
    route.sockets.add(pair);
    const done = () => { route.sockets.delete(pair); pair.destroy(); };
    conn.on('error', done).on('close', done);
    const attach = (upstream, fallback) => {
      pair.up = upstream;
      let connected = false;
      upstream.once('connect', () => {
        connected = true;
        upstream.on('close', done);
        conn.pipe(upstream).pipe(conn);
        conn.resume();
      });
      upstream.on('error', () => {
        // Đường ngắn hỏng trước khi kết nối được (mạng Docker chung trục trặc) -> quay về địa chỉ logic
        if (!connected && fallback && route.primary === logical) return attach(dial(logical.addr), null);
        done();
      });
    };
    attach(dial(DIAL[logical.addr] || logical.addr), DIAL[logical.addr] ? logical.addr : null);
  }).listen(route.listen, () => log(`${route.name}: lắng nghe :${route.listen} -> [${route.backends.map((b) => b.addr).join(', ')}] witness [${route.witnesses.map((w) => w.addr).join(', ')}]`));

  const loop = async () => {
    await check(route).catch((e) => log(route.name, 'lỗi kiểm tra:', e.message));
    setTimeout(loop, INTERVAL_MS);
  };
  loop();
}

// Số liệu dạng Prometheus: có đích ghi không, thấy bao nhiêu nút, đổi đích bao nhiêu lần, khoảng không ghi được gần nhất
function metrics() {
  const id = process.env.NODE_ID || os.hostname();
  const L = (r, extra = '') => `{router="${id}",route="${r.name}"${extra}}`;
  const out = [
    '# HELP pgrouter_has_primary 1 nếu router đang có đích ghi (CSDL chính) cho route',
    '# TYPE pgrouter_has_primary gauge',
    ...routes.map((r) => `pgrouter_has_primary${L(r)} ${r.primary ? 1 : 0}`),
    '# HELP pgrouter_quorum_ok 1 nếu router thấy đa số nút (không tự chặn ghi)',
    '# TYPE pgrouter_quorum_ok gauge',
    ...routes.map((r) => `pgrouter_quorum_ok${L(r)} ${r.quorum.ok ? 1 : 0}`),
    '# TYPE pgrouter_nodes_visible gauge',
    ...routes.map((r) => `pgrouter_nodes_visible${L(r)} ${r.quorum.visible}`),
    '# HELP pgrouter_primary_node chỉ số nút đang là CSDL chính (1 = máy 1, 2 = máy 2, 0 = không có)',
    '# TYPE pgrouter_primary_node gauge',
    ...routes.map((r) => `pgrouter_primary_node${L(r)} ${r.primary ? r.backends.findIndex((b) => b.addr === r.primary.addr) + 1 : 0}`),
    '# TYPE pgrouter_primary_changes_total counter',
    ...routes.map((r) => `pgrouter_primary_changes_total${L(r)} ${r.changes}`),
    '# HELP pgrouter_write_gap_seconds khoảng không ghi được gần nhất (đang diễn ra thì tính tới hiện tại)',
    '# TYPE pgrouter_write_gap_seconds gauge',
    ...routes.map((r) => `pgrouter_write_gap_seconds${L(r)} ${r.noPrimarySince ? (Date.now() - r.noPrimarySince) / 1000 : r.lastGapS}`),
    '# TYPE pgrouter_connections gauge',
    ...routes.map((r) => `pgrouter_connections${L(r)} ${r.sockets.size}`),
  ];
  return out.join('\n') + '\n';
}

http.createServer((req, res) => {
  if (req.url === '/metrics') {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return res.end(metrics());
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({
    router: os.hostname(),
    nodeId: process.env.NODE_ID || null,
    routes: routes.map((r) => ({
      name: r.name,
      listen: r.listen,
      primary: r.primary?.addr || null,
      quorum: r.quorum,
      connections: r.sockets.size,
      backends: r.backends.map(({ addr, state, timeline, streaming }) => ({ addr, state, timeline, streaming })),
      witnesses: r.witnesses.map(({ addr, state }) => ({ addr, state })),
      repmgr: r.repmgr,
      history: r.history,
    })),
    timestamp: new Date().toISOString(),
  }, null, 2));
}).listen(Number(process.env.STATUS_PORT || 8008));
