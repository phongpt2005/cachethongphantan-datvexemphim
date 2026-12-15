#!/usr/bin/env node
// clusterctl — xem và kiểm tra cụm 3 nút từ dòng lệnh, không cần trang quản trị.
//
// Hỏi THẲNG từng thành phần qua mạng (pg-router, gateway, Redis, RabbitMQ, Frontend LB, Mailpit),
// cộng thêm "docker ps" nếu container chạy trên máy này. Chạy được từ bất kỳ máy nào trong LAN,
// kể cả khi máy 1 hoặc máy 2 đã chết — đúng lúc cần biết "ai đang làm gì" nhất.
//
//   node deploy/clusterctl.mjs [status]        từng nút: sống/chết, vai trò, cổng; ai đang giữ vai trò gì; cảnh báo
//   node deploy/clusterctl.mjs roles           chỉ bảng "ai đang làm gì"
//   node deploy/clusterctl.mjs watch           theo dõi liên tục: in sự kiện đổi trạng thái và đo thời gian gián đoạn ghi
//   node deploy/clusterctl.mjs events          lịch sử đổi CSDL chính (pg-router của 2 máy ghi lại)
//   node deploy/clusterctl.mjs doctor          kiểm tra máy trước khi dựng cụm: Docker, RAM, cổng, IP, đồng hồ, luật cô lập còn sót
//   node deploy/clusterctl.mjs dlq             hàng đợi thư hỏng (email vé không gửi được): số lượng, lý do, đơn nào
//   node deploy/clusterctl.mjs dlq --replay    đưa các thư hỏng về lại hàng đợi chính để gửi lại (sau khi đã sửa nguyên nhân)
//   node deploy/clusterctl.mjs audit [--now]   đối soát vé ↔ ghế: bất biến "không bán trùng", ghế mồ côi đã nhả, đơn trả tiền được ghi nốt
//
// Tuỳ chọn: --json (in JSON để script khác đọc) · --every=<giây> (watch) · --log (watch: chỉ in sự kiện, hợp để ghi file)
//           --for=<giây> (watch: tự dừng sau chừng ấy giây rồi in số đo; mã thoát 1 nếu còn đang gián đoạn)
//           --wait=<giây> (status: chờ tới khi cụm khoẻ) · --env=<file> (mặc định deploy/cluster.env)
// Mã thoát: 0 khoẻ · 1 suy giảm (vẫn bán vé được) · 2 nguy hiểm (không ghi được / có thể mất dữ liệu) · 3 thiếu cấu hình
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ARGV = process.argv.slice(2);
const FLAGS = Object.fromEntries(ARGV.filter((a) => a.startsWith('--')).map((a) => {
  const i = a.indexOf('=');
  return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)];
}));
const CMD = ARGV.find((a) => !a.startsWith('--')) || 'status';

// ---------------------------------------------------------------- hiển thị
const COLOR = !FLAGS.json && !process.env.NO_COLOR && (process.stdout.isTTY || (!!process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0'));
const paint = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { red: paint('31'), green: paint('32'), yellow: paint('33'), cyan: paint('36'), gray: paint('90'), bold: paint('1') };
const visible = (s) => [...String(s).replace(/\x1b\[[0-9;]*m/g, '')].length;
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - visible(s)));
const DOT = { ok: c.green('●'), warn: c.yellow('●'), down: c.red('●'), unknown: c.gray('○') };
const ICON = { crit: c.red('✘'), warn: c.yellow('⚠'), info: c.cyan('ℹ'), ok: c.green('✔') };
const tone = { ok: (s) => s, warn: c.yellow, down: c.red, unknown: c.gray };
const clock = (t = Date.now()) => new Date(t).toLocaleTimeString('vi-VN', { hour12: false });
const secs = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- cấu hình cụm
function readEnv() {
  const file = FLAGS.env ? path.resolve(String(FLAGS.env)) : path.join(DIR, 'cluster.env');
  if (!fs.existsSync(file)) return null;
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }));
}

const ENV = readEnv();
const REHEARSAL = !!ENV && ENV.NODE1_IP === ENV.NODE2_IP && ENV.NODE2_IP === ENV.NODE3_IP;
// Tập dượt 1 máy: container gọi nhau qua host.docker.internal, còn công cụ này chạy trên chính máy đó
const H = (ip) => (ip === 'host.docker.internal' ? '127.0.0.1' : ip);
const ADMIN_TOKEN = ENV && (ENV.ADMIN_TOKEN || crypto.createHash('sha256').update(`ptit-cinema|${ENV.NODE1_IP}|${ENV.NODE2_IP}|${ENV.NODE3_IP}`).digest('hex').slice(0, 32));
const RABBIT_AUTH = ENV && { Authorization: 'Basic ' + Buffer.from(`${ENV.RABBITMQ_MGMT_USER || 'guest'}:${ENV.RABBITMQ_MGMT_PASSWORD || 'guest'}`).toString('base64') };

// Sơ đồ cụm: cổng nào thuộc máy nào (cổng khác nhau để 3 "máy" chạy chung 1 laptop được)
const M = ENV && {
  node1: { id: 'node1', label: 'Máy 1', host: H(ENV.NODE1_IP), design: 'CSDL chính ban đầu · Redis Master · RabbitMQ #1', gw: 3000, router: 8008, pg: { inventory: 5501, booking: 5502 }, redis: 6379, rabbit: 15674, broker: 'rabbit-node1' },
  node2: { id: 'node2', label: 'Máy 2', host: H(ENV.NODE2_IP), design: 'dự phòng · Redis Replica · RabbitMQ #2', gw: 3100, router: 8018, pg: { inventory: 5511, booking: 5512 }, rabbit: 15684, broker: 'rabbit-node2' },
  node3: { id: 'node3', label: 'Node 3', host: H(ENV.NODE3_IP), design: 'trọng tài · cổng vào của khách · hộp thư', lb: 8090, witness: { inventory: 5503, booking: 5504 }, rabbit: 15694, broker: 'rabbit-node3', mail: 8025, smtp: 1025 },
};
const PORT_OWNER = { 5501: 'node1', 5502: 'node1', 5511: 'node2', 5512: 'node2', 5503: 'node3', 5504: 'node3' };
const DB_LABEL = { inventory: 'inventory_db', booking: 'booking_db' };
const portOf = (addr) => Number(String(addr || '').split(':').pop());
const where = (addr) => (addr ? `${M[PORT_OWNER[portOf(addr)]]?.label || addr} :${portOf(addr)}` : '(không có)');

// ---------------------------------------------------------------- thăm dò qua mạng
async function getJson(url, ms = 2000, headers = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* không phải JSON */ }
    return { ok: res.ok, status: res.status, data, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, status: 0, error: e.name === 'TimeoutError' ? 'hết thời gian chờ' : e.cause?.code || e.message, ms: Date.now() - t0 };
  }
}

const tcp = (host, port, ms = 1200) => new Promise((done) => {
  const s = net.connect({ host, port });
  let settled = false;
  const end = (ok, error) => { if (settled) return; settled = true; s.destroy(); done({ ok, error }); };
  s.setTimeout(ms, () => end(false, 'timeout'));
  s.once('connect', () => end(true));
  s.once('error', (e) => end(false, e.code));
  s.once('close', () => end(false, 'closed'));
});

// Redis nói giao thức RESP dạng chữ: gửi "INFO replication" rồi đọc khối trả về, không cần thư viện
function redisInfo(host, port, password, ms = 1500) {
  return new Promise((done) => {
    const s = net.connect({ host, port });
    let buf = '';
    // Mọi đường kết thúc đều phải trả kết quả: Redis đang khởi động có thể đóng kết nối mà không báo lỗi -> trước đây
    // lời hứa treo, vòng sự kiện rỗng, Node thoát mã 13 giữa "status --wait" (gặp thật ở "up all").
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; s.destroy(); done(r); };
    s.setTimeout(ms, () => finish({ ok: false, error: 'timeout' }));
    s.once('close', () => finish({ ok: false, error: 'closed' }));
    s.once('error', (e) => finish({ ok: false, error: e.code }));
    s.once('connect', () => s.write((password ? `AUTH ${password}\r\n` : '') + 'INFO replication\r\n'));
    s.on('data', (d) => {
      buf += d.toString('latin1');
      let rest = buf;
      if (password) {
        if (!rest.includes('\r\n')) return;
        const first = rest.slice(0, rest.indexOf('\r\n'));
        if (first.startsWith('-')) return finish({ ok: false, error: first.slice(1) });
        rest = rest.slice(first.length + 2);
      }
      if (rest.startsWith('-')) return rest.includes('\r\n') && finish({ ok: false, error: rest.slice(1, rest.indexOf('\r\n')) });
      const m = /^\$(\d+)\r\n/.exec(rest);
      if (!m || rest.length < m[0].length + Number(m[1])) return;
      const kv = Object.fromEntries(rest.slice(m[0].length, m[0].length + Number(m[1])).split('\r\n')
        .filter((l) => l.includes(':')).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]));
      finish({ ok: true, role: kv.role, replicas: Number(kv.connected_slaves || 0), link: kv.master_link_status || null });
    });
  });
}

function run(cmd, args, ms = 5000) {
  return new Promise((done) => execFile(cmd, args, { timeout: ms, windowsHide: true, encoding: 'utf8' },
    (err, stdout, stderr) => done({ ok: !err, out: stdout || '', err: stderr || err?.message || '' })));
}

// Container của cụm trên CHÍNH máy này (compose project node1/node2/node3). null = không có Docker.
async function dockerPs() {
  const r = await run('docker', ['ps', '-a', '--format', '{{json .}}'], 6000);
  if (!r.ok) return null;
  return r.out.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).map((x) => {
    const labels = Object.fromEntries(String(x.Labels || '').split(',').map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
    return { name: x.Names, state: x.State, status: x.Status, ports: x.Ports || '', project: labels['com.docker.compose.project'], service: labels['com.docker.compose.service'] };
  }).filter((x) => ['node1', 'node2', 'node3'].includes(x.project));
}

async function gather(tasks) {
  const keys = Object.keys(tasks);
  const values = await Promise.all(keys.map((k) => tasks[k]()));
  return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

async function probeAll({ fast = false } = {}) {
  const labMs = fast ? 2500 : 4500;
  const t = {
    docker: dockerPs,
    lb: () => getJson(`http://${M.node3.host}:${M.node3.lb}/lb-health`, 1500),
    mail: () => getJson(`http://${M.node3.host}:${M.node3.mail}/api/v1/messages?limit=1`, 1500),
    redis_node1: () => redisInfo(M.node1.host, M.node1.redis, ENV.REDIS_PASSWORD),
  };
  for (const m of [M.node1, M.node2]) {
    t[`gw_${m.id}`] = () => getJson(`http://${m.host}:${m.gw}/health`, 1500);
    t[`deep_${m.id}`] = () => getJson(`http://${m.host}:${m.gw}/health/deep`, 1500);
    t[`lab_${m.id}`] = () => getJson(`http://${m.host}:${m.gw}/lab/cluster`, labMs, { 'X-Admin-Token': ADMIN_TOKEN });
    t[`router_${m.id}`] = () => getJson(`http://${m.host}:${m.router}/status`, 1500);
    t[`audit_${m.id}`] = () => getJson(`http://${m.host}:${m.gw}/admin/audit`, 2500, { 'X-Admin-Token': ADMIN_TOKEN });
  }
  for (const [port, id] of Object.entries(PORT_OWNER)) t[`tcp_${port}`] = () => tcp(M[id].host, Number(port));
  for (const m of [M.node1, M.node2, M.node3]) {
    t[`rmq_${m.id}`] = () => getJson(`http://${m.host}:${m.rabbit}/api/nodes`, 2000, RABBIT_AUTH);
    t[`queue_${m.id}`] = () => getJson(`http://${m.host}:${m.rabbit}/api/queues/%2F/booking.confirmed`, 2000, RABBIT_AUTH);
    t[`dlq_${m.id}`] = () => getJson(`http://${m.host}:${m.rabbit}/api/queues/%2F/booking.confirmed.dlq`, 2000, RABBIT_AUTH);
  }
  const t0 = Date.now();
  const raw = await gather(t);
  raw.tookMs = Date.now() - t0;
  raw.at = Date.now();
  return raw;
}

// ---------------------------------------------------------------- dựng mô hình cụm từ dữ liệu thô
function dbViews(raw) {
  return ['inventory', 'booking'].map((name) => {
    const views = ['node1', 'node2'].map((id) => ({ id, route: raw[`router_${id}`].data?.routes?.find((r) => r.name === name) })).filter((v) => v.route);
    const withQuorum = views.filter((v) => v.route.quorum?.ok);
    // Tin góc nhìn của pg-router còn đủ đa số; máy bị cô lập chỉ thấy chính nó nên không được tin
    const trusted = withQuorum[0] || views[0] || null;
    const primaries = [...new Set(withQuorum.map((v) => v.route.primary).filter(Boolean))];
    const multi = views.map((v) => v.route.backends.filter((b) => b.state === 'primary')).find((list) => list.length > 1) || null;
    return {
      name, label: DB_LABEL[name], views, trusted,
      primary: withQuorum.length ? primaries[0] || null : null,
      disagree: primaries.length > 1 ? primaries : null,
      multi,
      backends: Object.fromEntries((trusted?.route.backends || []).map((b) => [portOf(b.addr), b])),
      witnesses: Object.fromEntries((trusted?.route.witnesses || []).map((w) => [portOf(w.addr), w])),
    };
  });
}

function containerInfo(docker, project, service) {
  if (!docker) return null;
  const list = docker.filter((x) => x.project === project && x.service === service);
  if (!list.length) return { state: 'absent', text: 'chưa tạo container', list };
  const bad = list.find((x) => x.state !== 'running' || /unhealthy/.test(x.status));
  const starting = list.find((x) => /health: starting/.test(x.status));
  const pick = bad || starting || list[0];
  return { state: bad ? (bad.state === 'running' ? 'unhealthy' : bad.state) : starting ? 'starting' : 'running', text: pick.status, list };
}

function buildModel(raw) {
  const alerts = [];
  const alert = (level, text, hint) => alerts.push({ level, text, hint });
  const dbs = dbViews(raw);
  const queue = [M.node3, M.node1, M.node2].map((m) => raw[`queue_${m.id}`]).find((q) => q.ok && q.data)?.data || null;
  const dlq = [M.node3, M.node1, M.node2].map((m) => raw[`dlq_${m.id}`]).find((q) => q.ok && q.data)?.data || null;
  const rnodes = [M.node1, M.node2, M.node3].map((m) => raw[`rmq_${m.id}`]).find((r) => r.ok && Array.isArray(r.data))?.data || null;
  const consumersOn = (broker) => (queue?.consumer_details || []).filter((cd) => cd.channel_details?.node === `rabbit@${broker}`).length;

  // Mỗi thành phần: status (ok/warn/down/unknown), text hiển thị, sig = trạng thái rút gọn để watch phát hiện thay đổi
  const comp = (key, name, port, status, text, sig, ct) => {
    let shown = text;
    if (ct && (status === 'down' || status === 'unknown') && ct.state !== 'running') shown += c.gray(` · container: ${ct.text}`);
    else if (ct && status === 'down' && ct.state === 'running') shown += c.gray(' · container vẫn chạy → mạng/firewall?');
    return { key, name, port, status, text: shown, sig: sig ?? `${status} ${text}` };
  };
  const fromDocker = (key, name, ct, okText) => {
    if (!ct || ct.state === 'absent') return null;
    if (ct.state === 'running') return comp(key, name, null, 'ok', okText, 'chạy');
    if (ct.state === 'starting') return comp(key, name, null, 'warn', `đang khởi động (${ct.text})`, 'khởi động');
    return comp(key, name, null, 'down', `container ${ct.state}: ${ct.text}`, ct.state);
  };

  const machines = [];
  for (const m of [M.node1, M.node2]) {
    const list = [];
    const dk = (svc) => containerInfo(raw.docker, m.id, svc);
    const gw = raw[`gw_${m.id}`];
    const lab = raw[`lab_${m.id}`];
    const circuits = lab.data?.gateway?.circuits || raw[`deep_${m.id}`].data?.circuits;
    if (gw.ok) {
      const open = circuits ? Object.entries(circuits).filter(([, v]) => v.state !== 'CLOSED') : [];
      const bh = raw[`deep_${m.id}`].data?.bulkhead;
      const cb = circuits ? `breaker đặt vé ${circuits.booking.state}, rạp ${circuits.inventory.state}${bh ? ` · đang ghi ${bh.inFlight}/${bh.limit}${bh.rejected ? `, đã cắt tải ${bh.rejected}` : ''}` : ''}` : 'breaker: không đọc được';
      list.push(comp('gateway', 'Gateway', m.gw, open.length ? 'warn' : 'ok', `sống · ${cb}`, `sống · ${cb}`));
      const NAMES = { booking: 'đặt vé', bookingRead: 'tra vé / quản trị', inventory: 'rạp' };
      for (const [k, v] of open) alert('warn', `Gateway ${m.label}: breaker ${NAMES[k] || k} đang ${v.state} → từ chối nhanh mọi yêu cầu loại này`, v.state === 'HALF_OPEN' ? 'đang cho 1 yêu cầu thử đi qua; thử thành công 2 lần là đóng lại' : 'thường do CSDL chậm hoặc dịch vụ phía sau vừa chết; breaker tự thử lại sau khoảng 15 s');
    } else {
      list.push(comp('gateway', 'Gateway', m.gw, 'down', `không trả lời (${gw.error || 'HTTP ' + gw.status})`, 'chết', dk('api-gateway')));
    }

    const r = raw[`router_${m.id}`];
    if (r.data?.routes) {
      const q = r.data.routes.map((x) => x.quorum);
      const fenced = q.some((x) => !x.ok);
      const vis = Math.min(...q.map((x) => x.visible));
      const targets = r.data.routes.map((x) => `${x.name} → ${where(x.primary)}`).join(', ');
      const text = fenced ? `thấy ${vis}/${q[0].total} nút → TỰ CHẶN GHI trên máy này` : `thấy ${vis}/${q[0].total} nút · ghi ${targets}`;
      list.push(comp('router', 'pg-router', m.router, fenced ? 'warn' : 'ok', text, fenced ? `chặn ghi (thấy ${vis}/${q[0].total})` : `cho ghi: ${targets}`));
      if (fenced) alert('warn', `pg-router ${m.label} chỉ thấy ${vis}/${q[0].total} nút → tự chặn ghi trên máy này`, 'đúng thiết kế khi máy bị cô lập: thà từ chối còn hơn ghi vào CSDL cũ (chống split-brain)');
    } else {
      list.push(comp('router', 'pg-router', m.router, 'down', `không trả lời (${r.error || 'HTTP ' + r.status})`, 'chết', dk('pg-router')));
      if (gw.ok) alert('warn', `pg-router ${m.label} không trả lời → dịch vụ trên máy này không ghi được CSDL`, `docker logs pg-router-${m.id}`);
    }

    for (const name of ['inventory', 'booking']) {
      const port = m.pg[name];
      const db = dbs.find((d) => d.name === name);
      const b = db.backends[port];
      const own = db.views.find((v) => v.id === m.id)?.route.backends.find((x) => portOf(x.addr) === port);
      const selfNote = own && b && own.state !== b.state ? c.gray(` · máy này tự thấy: ${own.state}`) : '';
      const t = raw[`tcp_${port}`];
      if (b && ['primary', 'standby'].includes(b.state)) {
        const isPrimary = b.state === 'primary';
        const detail = isPrimary ? `timeline ${b.timeline} · ${b.streaming} bản sao đang nhận WAL` : `timeline ${b.timeline} · ${b.streaming ? 'đang nhận WAL' : 'KHÔNG nhận WAL'}`;
        const st = !isPrimary && !b.streaming ? 'warn' : 'ok';
        list.push(comp(`pg-${name}`, `PG ${DB_LABEL[name]}`, port, st, `${isPrimary ? c.bold('PRIMARY') : 'STANDBY'} · ${detail}${selfNote}`, `${b.state} tl${b.timeline}${!isPrimary && !b.streaming ? ' không nhận WAL' : ''}`));
      } else if (t.ok) {
        list.push(comp(`pg-${name}`, `PG ${DB_LABEL[name]}`, port, 'warn', `cổng mở nhưng ${db.trusted ? 'pg-router phía đa số không tới được' : 'không đọc được pg-router nào'}${selfNote}`, 'mở cổng, vai trò ?', dk(`pg-${name === 'inventory' ? 'inv' : 'book'}-${m.id}`)));
      } else {
        list.push(comp(`pg-${name}`, `PG ${DB_LABEL[name]}`, port, 'down', `không trả lời${selfNote}`, 'chết', dk(`pg-${name === 'inventory' ? 'inv' : 'book'}-${m.id}`)));
      }
    }

    if (m.id === 'node1') {
      const rd = raw.redis_node1;
      if (rd.ok) list.push(comp('redis', 'Redis', m.redis, rd.role === 'master' ? 'ok' : 'warn', `${rd.role === 'master' ? 'MASTER' : rd.role.toUpperCase()} · ${rd.replicas} replica`, `${rd.role}`));
      else list.push(comp('redis', 'Redis', m.redis, 'down', `không trả lời (${rd.error})`, 'chết', dk('redis')));
    } else {
      const rd = lab.data?.inventory?.redis?.read;
      if (rd?.ok) list.push(comp('redis', 'Redis', null, rd.link === 'up' || rd.role === 'MASTER' ? 'ok' : 'warn', `${rd.role}${rd.link ? ` · liên kết tới Master: ${rd.link}` : ''}`, `${rd.role} ${rd.link || ''}`));
      else if (rd) list.push(comp('redis', 'Redis', null, 'down', `không trả lời (${rd.error})`, 'chết', dk('redis')));
      else list.push(fromDocker('redis', 'Redis', dk('redis'), 'container chạy (không mở cổng ra ngoài)') || comp('redis', 'Redis', null, 'unknown', 'không đọc được (cần gateway máy này)', '?'));
      if (rd?.ok && rd.role === 'REPLICA' && rd.link !== 'up' && raw.redis_node1.ok) alert('warn', `Redis Replica ${m.label} mất liên kết tới Master → cache máy này có thể cũ`, 'Master vẫn sống nhưng bản sao không nối tới: kiểm tra mạng giữa 2 máy, docker logs redis-node2');
    }

    const rn = rnodes?.find((x) => x.name === `rabbit@${m.broker}`);
    list.push(rabbitComp(m, rn, rnodes, queue, raw, dk('rabbitmq'), comp));

    const inv = lab.data?.inventory;
    if (inv?.ok) list.push(comp('inventory', 'inventory', null, inv.cacheTrusted === false ? 'warn' : 'ok', `sống · khoá ${inv.lockStrategy} · cache ${inv.cacheTrusted === false ? 'KHÔNG tin được (mất Redis Master)' : 'tin được'}`, `sống ${inv.lockStrategy} ${inv.cacheTrusted}`));
    else if (inv) list.push(comp('inventory', 'inventory', null, 'down', `không trả lời (${String(inv.error || '').slice(0, 60)})`, 'chết', dk('inventory-service')));
    else list.push(fromDocker('inventory', 'inventory', dk('inventory-service'), 'container chạy') || comp('inventory', 'inventory', null, 'unknown', lab.status === 401 || lab.status === 403 ? 'cần ADMIN_TOKEN đúng để xem' : 'không đọc được (gateway máy này không trả lời)', '?'));

    const bk = lab.data?.booking;
    if (Array.isArray(bk)) {
      const alive = bk.filter((x) => x.ok).length;
      list.push(comp('booking', `booking ×${bk.length}`, null, alive === 0 ? 'down' : alive < bk.length ? 'warn' : 'ok', `${alive}/${bk.length} bản sống · sau booking-lb`, `${alive}/${bk.length}`));
      if (alive === 0 && gw.ok) alert('warn', `${m.label}: không còn bản booking-service nào sống → máy này không giữ ghế/thanh toán được`, 'node deploy/cluster.mjs scale 2');
    } else {
      const ct = dk('booking-service');
      if (ct && ct.list.length) {
        const alive = ct.list.filter((x) => x.state === 'running').length;
        list.push(comp('booking', `booking ×${ct.list.length}`, null, alive ? 'ok' : 'down', `${alive}/${ct.list.length} container chạy`, `${alive}/${ct.list.length}`));
      } else list.push(comp('booking', 'booking', null, 'unknown', 'không đọc được', '?'));
    }

    const cons = consumersOn(m.broker);
    const nct = dk('notification-service');
    if (queue && cons) list.push(comp('notification', 'notification', null, 'ok', `nhận tin qua ${m.broker} (${cons} consumer)`, 'nhận tin'));
    else if (nct && nct.state === 'running') list.push(comp('notification', 'notification', null, 'warn', `container chạy nhưng không nhận tin${rn && !rn.running ? ` (${m.broker} đã chết)` : ''}`, 'không nhận tin'));
    else if (nct) list.push(fromDocker('notification', 'notification', nct, 'chạy'));
    else list.push(comp('notification', 'notification', null, queue ? 'down' : 'unknown', queue ? 'không có consumer nào từ máy này' : 'không đọc được hàng đợi', queue ? 'không nhận tin' : '?'));

    const lbc = dk('booking-lb');
    if (lbc) list.push(fromDocker('booking-lb', 'booking-lb', lbc, 'chia gRPC cho các bản booking') || comp('booking-lb', 'booking-lb', null, 'unknown', 'chưa tạo', '?'));
    machines.push({ ...m, components: list.filter(Boolean) });
  }

  // Node 3
  {
    const m = M.node3;
    const list = [];
    const dk = (svc) => containerInfo(raw.docker, m.id, svc);
    if (raw.lb.ok) list.push(comp('lb', 'Frontend LB', m.lb, 'ok', 'sống · chia khách cho gateway 2 máy', 'sống'));
    else list.push(comp('lb', 'Frontend LB', m.lb, 'down', `không trả lời (${raw.lb.error || 'HTTP ' + raw.lb.status})`, 'chết', dk('frontend-lb')));
    for (const name of ['inventory', 'booking']) {
      const port = m.witness[name];
      const w = dbs.find((d) => d.name === name).witnesses[port];
      const t = raw[`tcp_${port}`];
      const svc = `pg-${name === 'inventory' ? 'inv' : 'book'}-witness`;
      if (w?.state === 'witness') list.push(comp(`witness-${name}`, `Witness ${name}`, port, 'ok', 'đang bỏ phiếu (không giữ dữ liệu)', 'bỏ phiếu'));
      else if (!w && t.ok) list.push(comp(`witness-${name}`, `Witness ${name}`, port, 'unknown', 'cổng mở · không đọc được pg-router', 'mở cổng'));
      else list.push(comp(`witness-${name}`, `Witness ${name}`, port, 'down', 'không trả lời', 'chết', dk(svc)));
    }
    list.push(rabbitComp(m, rnodes?.find((x) => x.name === `rabbit@${m.broker}`), rnodes, queue, raw, dk('rabbitmq'), comp));
    if (raw.mail.ok) list.push(comp('mail', 'Mailpit', m.mail, 'ok', `sống · ${raw.mail.data?.total ?? raw.mail.data?.messages_count ?? 0} thư trong hộp`, 'sống'));
    else list.push(comp('mail', 'Mailpit', m.mail, 'down', `không trả lời (${raw.mail.error || 'HTTP ' + raw.mail.status})`, 'chết', dk('mailpit')));
    machines.push({ ...m, components: list });
  }

  for (const m of machines) {
    const mine = raw.docker?.filter((x) => x.project === m.id);
    if (mine?.length) {
      m.docker = { running: mine.filter((x) => x.state === 'running').length, total: mine.length };
      const bad = mine.filter((x) => x.state !== 'running' || /unhealthy/.test(x.status));
      if (bad.length) alert('warn', `${m.label}: ${bad.length} container không chạy bình thường: ${bad.map((x) => `${x.name} (${x.status})`).join(', ')}`, `docker logs ${bad[0].name}`);
    }
  }

  // ------------------------------------------------ đánh giá theo tính chất của hệ phân tán
  const gwUp = ['node1', 'node2'].filter((id) => raw[`gw_${id}`].ok);
  for (const db of dbs) {
    const viewTxt = db.views.map((v) => `pg-router ${M[v.id].label}: thấy ${v.route.quorum.visible}/${v.route.quorum.total}`).join(' · ') || 'không đọc được pg-router nào';
    if (!db.primary) alert('crit', `${db.label}: không có CSDL chính được đa số công nhận → giữ ghế và thanh toán đang lỗi`, `${viewTxt}. Nếu vừa có máy chết: repmgr đang bầu Primary mới (thường 15–30 s), theo dõi bằng "watch"; quá 60 s: xem "events" và docker logs pg-${db.name === 'inventory' ? 'inv' : 'book'}-node2`);
    if (db.disagree) alert('crit', `${db.label}: hai pg-router cùng đủ đa số nhưng chỉ về hai Primary khác nhau (${db.disagree.map(where).join(' và ')})`, 'nguy cơ split-brain: kiểm tra mạng giữa Máy 1 và Máy 2 ngay');
    if (db.multi) alert('warn', `${db.label}: ${db.multi.length} nút cùng xưng PRIMARY (${db.multi.map((b) => `${where(b.addr)} tl${b.timeline}`).join(', ')})`, 'đã được rào: pg-router chỉ ghi vào timeline cao nhất; nút timeline thấp tự hạ cấp sau vài giây (fencing watchdog)');
    const standbys = Object.entries(db.backends).filter(([, b]) => b.state === 'standby');
    if (db.primary && standbys.length && !standbys.some(([, b]) => b.streaming)) alert('crit', `${db.label}: bản sao ${standbys.map(([p]) => M[PORT_OWNER[p]].label).join(', ')} KHÔNG nhận WAL → nếu CSDL chính chết lúc này sẽ mất các vé bán từ lúc đứt`, `docker logs pg-${db.name === 'inventory' ? 'inv' : 'book'}-node2 (thường do đổi IP: chạy lại "up 2")`);
    if (db.primary && !standbys.length) alert('warn', `${db.label}: không còn bản sao nào sống → chỉ còn 1 bản dữ liệu, máy chính chết là ngừng ghi`, 'khởi động lại máy dự phòng: node deploy/cluster.mjs up 2');
    const wit = Object.values(db.witnesses);
    if (db.trusted && wit.length && wit.every((w) => w.state === 'down')) alert('warn', `Witness ${db.name} (Node 3) chết → còn 2/3 phiếu, thêm một máy chết là cả cụm tự chặn ghi`, 'node deploy/cluster.mjs up 3');
  }
  if (!gwUp.length) alert('crit', 'Cả 2 gateway không trả lời → web ngừng phục vụ', 'docker ps; node deploy/cluster.mjs up all');
  else if (gwUp.length === 1) alert('warn', `Gateway ${M[gwUp[0] === 'node1' ? 'node2' : 'node1'].label} chết → Frontend LB dồn hết khách sang ${M[gwUp[0]].label}`, 'khách không thấy lỗi nếu LB còn sống; năng lực phục vụ giảm một nửa');
  if (!raw.lb.ok) alert('crit', 'Frontend LB (Node 3 :8090) chết → khách mất địa chỉ vào chính (điểm chết đơn)', `tạm thời vào thẳng http://${M.node1.host}:3000 hoặc :3100; nâng cấp: LB trên cả 3 máy`);
  if (!raw.mail.ok) alert('warn', 'Mailpit (Node 3) chết → email vé chưa gửi được', 'thư không mất: notification chuyển thư sang hàng chờ thử lại (5 s → 30 s → 5 phút, khoảng 33 phút) rồi tự gửi khi Mailpit sống lại; quá hạn thì vào DLQ: clusterctl dlq');
  if (!raw.redis_node1.ok) alert('warn', 'Redis Master (Máy 1) chết → mất cache sơ đồ ghế, trang chậm hơn một chút', 'không ảnh hưởng tính đúng: inventory tự đọc thẳng CSDL; realtime đi qua RabbitMQ, chống trùng email nằm trong booking_db');
  if (rnodes) {
    const running = rnodes.filter((x) => x.running);
    const parts = rnodes.flatMap((x) => x.partitions || []);
    const alarms = rnodes.filter((x) => x.mem_alarm || x.disk_free_alarm);
    if (running.length < 2) alert('crit', `RabbitMQ chỉ còn ${running.length}/3 nút → hàng đợi quorum mất đa số, email vé dừng (vé vẫn bán, thư chờ trong outbox)`, 'node deploy/cluster.mjs up <nút>');
    else if (running.length < rnodes.length) alert('warn', `RabbitMQ ${rnodes.filter((x) => !x.running).map((x) => x.name.replace('rabbit@', '')).join(', ')} chết → còn ${running.length}/3 (vẫn đủ đa số); dịch vụ trên máy đó tự nối sang broker máy khác`, 'thêm một broker chết nữa là hàng đợi vé mất đa số: node deploy/cluster.mjs up <nút>');
    if (parts.length) alert('crit', `RabbitMQ bị phân vùng mạng: ${[...new Set(parts)].join(', ')}`, 'pause_minority sẽ tạm dừng phía thiểu số; kiểm tra mạng');
    if (alarms.length) alert('crit', `RabbitMQ báo động ${alarms.map((x) => `${x.name.replace('rabbit@', '')}: ${x.mem_alarm ? 'RAM' : 'đĩa'}`).join(', ')} → chặn mọi người gửi, outbox dừng`, 'giải phóng RAM/đĩa cho Docker');
  } else {
    alert('crit', 'Không đọc được RabbitMQ nào (cổng quản trị 15674/15684/15694)', 'cụm RabbitMQ chết hoặc sai mật khẩu quản trị');
  }
  if (queue) {
    if (!queue.consumers) alert('warn', 'Hàng đợi booking.confirmed không có consumer → email vé đang dồn lại', 'notification-service ở cả 2 máy đều không nhận tin');
    if ((queue.messages_ready || 0) > 100) alert('warn', `${queue.messages_ready} email đang chờ gửi`, 'notification chậm hoặc Mailpit chết');
    if (queue.policy !== 'booking-confirmed') alert('warn', 'Hàng đợi vé chưa có policy giới hạn giao lại → một thư độc làm notification chết sẽ quay vòng mãi', 'trên máy 1: node deploy/cluster.mjs policy');
  }
  const audit = ['node1', 'node2'].map((id) => raw[`audit_${id}`]).find((a) => a.ok && a.data && !a.data.never)?.data;
  if (audit?.conflicts?.length) {
    const ds = audit.conflicts.filter((x) => x.kind === 'double-sell').length;
    alert('crit', `Đối soát lúc ${clock(new Date(audit.at).getTime())} phát hiện ${audit.conflicts.length} vé vi phạm bất biến${ds ? ` (${ds} BÁN TRÙNG GHẾ)` : ''}`, 'xem chi tiết: deploy/clusterctl audit — cần người xử lý (hoàn tiền / đổi ghế)');
  } else if (audit?.at && Date.now() - new Date(audit.at).getTime() > 5 * 60_000) {
    alert('info', `Lượt đối soát gần nhất cách đây ${Math.round((Date.now() - new Date(audit.at).getTime()) / 60_000)} phút`, 'booking-service hoặc inventory có thể đang lỗi: deploy/clusterctl audit --now');
  }
  if (dlq?.messages) alert('warn', `${dlq.messages} email vé nằm trong hàng đợi thư hỏng (booking.confirmed.dlq) → khách chưa nhận được vé qua email`, 'xem lý do: deploy/clusterctl dlq · sửa xong thì gửi lại: deploy/clusterctl dlq --replay');
  const labDenied = ['node1', 'node2'].filter((id) => [401, 403].includes(raw[`lab_${id}`].status));
  if (labDenied.length) alert('info', `Gateway ${labDenied.map((id) => M[id].label).join(', ')} từ chối /lab/cluster (sai ADMIN_TOKEN?) → thiếu thông tin inventory/booking`, 'kiểm tra ADMIN_TOKEN trong deploy/cluster.env giống nhau trên 3 máy');
  if (dbs.every((d) => d.primary && PORT_OWNER[portOf(d.primary)] === 'node2')) alert('info', 'CSDL chính đang ở Máy 2 (cụm đang chạy sau failover)', 'đưa về Máy 1 khi rảnh: node deploy/cluster.mjs failback');

  // ------------------------------------------------ ai đang làm gì
  const roles = [];
  for (const db of dbs) {
    const agree = db.views.filter((v) => v.route.quorum?.ok && v.route.primary === db.primary).length;
    roles.push([`Ghi ${db.label}`, db.primary ? `${where(db.primary)} · timeline ${db.backends[portOf(db.primary)]?.timeline ?? '?'} · ${agree}/2 pg-router xác nhận` : c.red('KHÔNG CÓ → không ghi được')]);
  }
  const replicas = [...new Set(dbs.flatMap((d) => Object.entries(d.backends).filter(([, b]) => b.state === 'standby').map(([p, b]) => `${M[PORT_OWNER[p]].label}${b.streaming ? '' : ' (không nhận WAL)'}`)))];
  roles.push(['Bản sao CSDL', replicas.length ? replicas.join(', ') : c.yellow('không có')]);
  const wits = dbs.map((d) => Object.entries(d.witnesses).filter(([, w]) => w.state === 'witness').map(([p]) => `:${p}`)).flat();
  roles.push(['Trọng tài bỏ phiếu', wits.length ? `Node 3 ${wits.join(', ')}` : c.yellow('không có')]);
  const r2 = raw.lab_node2.data?.inventory?.redis?.read;
  roles.push(['Redis Master', raw.redis_node1.ok && raw.redis_node1.role === 'master' ? `Máy 1 :6379 · ${raw.redis_node1.replicas} replica` : r2?.role === 'MASTER' ? 'Máy 2' : c.yellow('không có')]);
  roles.push(['Leader hàng đợi vé', queue ? `${String(queue.leader || '?').replace('rabbit@', '')} · ${(queue.online || []).length || '?'}/${(queue.members || []).length || 3} bản Raft online · ${queue.messages_ready ?? 0} chờ, ${queue.messages_unacknowledged ?? 0} đang gửi` : c.yellow('không đọc được')]);
  roles.push(['Cổng vào của khách', raw.lb.ok ? `Node 3 :${M.node3.lb}` : c.red(`KHÔNG CÓ (vào thẳng :3000 / :3100)`)]);
  roles.push(['Hộp thư', raw.mail.ok ? `Node 3 :${M.node3.mail}` : c.yellow('chết')]);

  const order = { crit: 0, warn: 1, info: 2 };
  alerts.sort((a, b) => order[a.level] - order[b.level]);
  const crit = alerts.filter((a) => a.level === 'crit').length;
  const warn = alerts.filter((a) => a.level === 'warn').length;
  const reachable = machines.some((m) => m.components.some((x) => x.status === 'ok'));
  return {
    at: raw.at, tookMs: raw.tookMs, mode: REHEARSAL ? 'rehearsal' : 'lan', reachable,
    health: !reachable ? 'down' : crit ? 'critical' : warn ? 'degraded' : 'healthy',
    machines, roles, alerts, dbs: dbs.map((d) => ({ name: d.name, primary: d.primary })),
  };
}

function rabbitComp(m, rn, rnodes, queue, raw, ct, comp) {
  const name = `RabbitMQ #${m.id.slice(-1)}`;
  const leader = queue?.leader === `rabbit@${m.broker}`;
  if (rn?.running) {
    const alarm = rn.mem_alarm || rn.disk_free_alarm;
    const mem = rn.mem_used ? ` · RAM ${Math.round(rn.mem_used / 1048576)} MB` : '';
    return comp('rabbitmq', name, m.rabbit, alarm ? 'down' : 'ok', `đang chạy${leader ? ' · ' + c.bold('leader hàng đợi vé') : ''}${alarm ? ' · BÁO ĐỘNG ' + (rn.mem_alarm ? 'RAM' : 'ĐĨA') : ''}${mem}`, `chạy${leader ? ' leader' : ''}${alarm ? ' báo động' : ''}`);
  }
  if (rn) return comp('rabbitmq', name, m.rabbit, 'down', 'cụm báo nút này đã dừng', 'chết', ct);
  if (raw[`rmq_${m.id}`].ok) return comp('rabbitmq', name, m.rabbit, 'warn', 'cổng quản trị trả lời nhưng không có trong cụm', '?');
  // bị từ chối kết nối = chắc chắn không chạy; hết thời gian chờ mà không đọc được nút nào khác = chưa rõ
  return comp('rabbitmq', name, m.rabbit, rnodes || /ECONNREFUSED/.test(raw[`rmq_${m.id}`].error || '') ? 'down' : 'unknown', `không trả lời (${raw[`rmq_${m.id}`].error || 'HTTP ' + raw[`rmq_${m.id}`].status})`, 'chết', ct);
}

// ---------------------------------------------------------------- in ra
function renderHeader(model) {
  const mode = model.mode === 'rehearsal' ? 'tập dượt 3 nút trên 1 máy' : '3 máy trong LAN';
  const verdict = {
    healthy: c.green(c.bold('● KHOẺ')) + ' — mọi thành phần đúng vai trò, không có cảnh báo',
    degraded: c.yellow(c.bold('● SUY GIẢM')) + ' — vẫn bán vé được nhưng đã mất một lớp dự phòng',
    critical: c.red(c.bold('● NGUY HIỂM')) + ' — có chức năng đang lỗi hoặc có nguy cơ mất dữ liệu',
    down: c.red(c.bold('● KHÔNG THẤY CỤM')) + ' — không thành phần nào trả lời (cụm chưa chạy?)',
  }[model.health];
  return [c.bold('CỤM ĐẶT VÉ XEM PHIM') + c.gray(` · ${mode} · ${clock(model.at)} · hỏi ${model.tookMs} ms`), verdict];
}

function renderMachines(model) {
  const out = [];
  for (const m of model.machines) {
    out.push('');
    out.push(c.bold(m.label.toUpperCase()) + c.gray(`  ${m.host}  ·  ${m.design}${m.docker ? `  ·  ${m.docker.running}/${m.docker.total} container chạy` : ''}`));
    for (const x of m.components) out.push(`  ${DOT[x.status]} ${pad(x.name, 19)}${pad(x.port ? ':' + x.port : '', 7)} ${tone[x.status](x.text)}`);
  }
  return out;
}

function renderRoles(model) {
  return ['', c.bold('AI ĐANG LÀM GÌ'), ...model.roles.map(([k, v]) => `  ${pad(k, 21)}${v}`)];
}

function renderAlerts(model) {
  if (!model.alerts.length) return [];
  const out = ['', c.bold('CẢNH BÁO')];
  for (const a of model.alerts) {
    out.push(`  ${ICON[a.level]} ${a.level === 'crit' ? c.red(a.text) : a.text}`);
    if (a.hint) out.push(c.gray(`      → ${a.hint}`));
  }
  return out;
}

const exitCode = (model) => ({ healthy: 0, degraded: 1, critical: 2, down: 2 })[model.health];

// Cảnh báo do Prometheus đánh giá (deploy/obs, nếu đang bật): góc nhìn theo THỜI GIAN (vd. "mất CSDL chính > 4 s",
// "cắt tải liên tục 20 s") bổ sung cho ảnh chụp tức thời ở trên. Không bật obs thì bỏ qua, không báo lỗi.
async function promAlerts() {
  const host = REHEARSAL ? '127.0.0.1' : H(ENV.NODE2_IP);
  const r = await getJson(`http://${host}:9093/api/v2/alerts?active=true&silenced=false&inhibited=false`, 1500);
  if (!r.ok || !Array.isArray(r.data)) return null;
  return r.data.map((a) => ({ name: a.labels?.alertname, severity: a.labels?.severity, summary: a.annotations?.summary || '', since: a.startsAt }));
}

function renderPromAlerts(list) {
  if (!list) return [];
  if (!list.length) return ['', c.bold('ALERTMANAGER') + c.gray('  không có cảnh báo nào đang bật')];
  return ['', c.bold('ALERTMANAGER') + c.gray(`  ${list.length} cảnh báo đang bật (email đã gửi tới Mailpit)`),
    ...list.map((a) => `  ${a.severity === 'critical' ? c.red('✘') : c.yellow('!')} ${pad(a.name, 18)} ${a.summary}` + c.gray(`  · từ ${clock(new Date(a.since))}`))];
}

// ---------------------------------------------------------------- lệnh: status / roles
async function status() {
  let model = buildModel(await probeAll());
  const wait = Number(FLAGS.wait || 0);
  if (wait > 0 && model.health !== 'healthy') {
    // Giữ vòng sự kiện sống suốt lúc chờ: timer của AbortSignal.timeout và socket keep-alive của fetch đều "unref",
    // nên khi mọi lần dò cùng đang chờ mạng, Node thấy không còn việc gì và thoát mã 13 giữa "up all" (gặp thật 2 lần).
    setInterval(() => {}, 1000);
    const t0 = Date.now();
    while (model.health !== 'healthy' && Date.now() - t0 < wait * 1000) {
      const crit = model.alerts.filter((a) => a.level === 'crit').length;
      const warn = model.alerts.filter((a) => a.level === 'warn').length;
      if (!FLAGS.json) process.stdout.write(`\r  chờ cụm khoẻ… ${Math.round((Date.now() - t0) / 1000)} s · ${crit} lỗi, ${warn} cảnh báo   `);
      await sleep(3000);
      model = buildModel(await probeAll());
    }
    if (!FLAGS.json) process.stdout.write('\n');
  }
  if (FLAGS.json) console.log(JSON.stringify(strip(model), null, 2));
  else if (model.health === 'down') {
    console.log([...renderHeader(model), ...renderMachines(model), '',
      '  Không thành phần nào trả lời. Docker Desktop đã chạy chưa? Dựng cụm: node deploy/cluster.mjs up all',
      c.gray('  Kiểm tra máy: node deploy/clusterctl.mjs doctor')].join('\n'));
  } else {
    console.log([...renderHeader(model), ...renderMachines(model), ...renderRoles(model), ...renderAlerts(model), ...renderPromAlerts(await promAlerts()), '',
      c.gray('  Theo dõi liên tục: node deploy/clusterctl.mjs watch · lịch sử failover: events · kiểm tra máy: doctor')].join('\n'));
  }
  process.exit(exitCode(model));
}

async function roles() {
  const model = buildModel(await probeAll());
  if (FLAGS.json) console.log(JSON.stringify(strip({ at: model.at, health: model.health, roles: model.roles }), null, 2));
  else console.log([...renderHeader(model), ...renderRoles(model)].join('\n'));
  process.exit(exitCode(model));
}

const strip = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === 'string' ? v.replace(/\x1b\[[0-9;]*m/g, '') : v)));

// ---------------------------------------------------------------- lệnh: watch
// So sánh trạng thái rút gọn (sig) giữa hai lần hỏi: khác nhau = một sự kiện. Đồng thời bấm giờ những
// khoảng "không ghi được", "web chết", "mất cổng vào" để có số đo thật thay vì ước lượng.
async function watch() {
  const every = Math.max(0.5, Number(FLAGS.every || 2)) * 1000;
  const logMode = !!FLAGS.log || !process.stdout.isTTY;
  const events = [];
  const outages = {};
  const measured = [];
  let prev = null;
  let stop = false;
  const OUTAGE = {
    'write:inventory': 'Ghi inventory_db (giữ ghế)',
    'write:booking': 'Ghi booking_db (đơn, vé)',
    'web': 'Web (cả 2 gateway)',
    'entry': 'Cổng vào Node 3',
  };
  const emit = (level, text, at) => {
    const line = `${c.gray(clock(at))}  ${level === 'bad' ? c.red(text) : level === 'good' ? c.green(text) : text}`;
    events.push(line);
    if (logMode) console.log(line);
  };
  const flat = (model) => {
    const f = {};
    for (const m of model.machines) for (const x of m.components) f[`${m.label} · ${x.name}`] = { sig: x.sig, status: x.status };
    for (const [k, v] of model.roles) f[`Vai trò · ${k}`] = { sig: String(v).replace(/\x1b\[[0-9;]*m/g, '').replace(/ · \d+ chờ, \d+ đang gửi| · \d+ replica| · \d\/2 pg-router xác nhận/g, ''), status: 'role' };
    return f;
  };
  const outageState = (model, raw) => ({
    'write:inventory': !model.dbs.find((d) => d.name === 'inventory').primary,
    'write:booking': !model.dbs.find((d) => d.name === 'booking').primary,
    'web': !raw.gw_node1.ok && !raw.gw_node2.ok,
    'entry': !raw.lb.ok,
  });
  const finish = () => {
    if (stop) return;
    stop = true;
    if (!logMode) process.stdout.write('\x1b[?1049l\x1b[?25h');
    console.log(c.bold('\nKẾT QUẢ ĐO TRONG LÚC THEO DÕI'));
    if (!measured.length && !Object.keys(outages).length) console.log('  Không có gián đoạn nào.');
    for (const x of measured) console.log(`  ${pad(OUTAGE[x.key], 30)} gián đoạn ${c.bold(secs(x.ms))}  (${clock(x.from)} → ${clock(x.to)})`);
    for (const [k, t] of Object.entries(outages)) console.log(`  ${pad(OUTAGE[k], 30)} ${c.red('vẫn đang gián đoạn')} từ ${clock(t)} (${secs(Date.now() - t)})`);
    console.log(c.gray(`  Độ phân giải ±${secs(every)} (hỏi mỗi ${secs(every)})${every > 500 ? "; đo mịn hơn bằng --every=0.5" : ""}`));
    process.exit(Object.keys(outages).length ? 1 : 0);
  };
  process.on('SIGINT', finish);
  const until = FLAGS.for ? Date.now() + Number(FLAGS.for) * 1000 : Infinity;
  if (!logMode) process.stdout.write('\x1b[?1049h\x1b[?25l');
  else console.log(c.gray(`${clock()}  bắt đầu theo dõi cụm, hỏi mỗi ${secs(every)} (Ctrl+C để dừng và xem số đo)`));

  while (!stop) {
    const t0 = Date.now();
    const raw = await probeAll({ fast: true });
    const model = buildModel(raw);
    const now = flat(model);
    if (prev) {
      for (const [k, v] of Object.entries(now)) {
        const before = prev[k];
        if (before && before.sig !== v.sig) emit(v.status === 'down' ? 'bad' : v.status === 'ok' && before.status !== 'ok' ? 'good' : 'plain', `${k}: ${before.sig} → ${v.sig}`, raw.at);
      }
    } else if (!logMode) emit('plain', 'bắt đầu theo dõi', raw.at);
    const os2 = outageState(model, raw);
    for (const [k, down] of Object.entries(os2)) {
      if (down && !outages[k]) {
        outages[k] = raw.at;
        emit('bad', `▼ ${OUTAGE[k]}: BẮT ĐẦU gián đoạn`, raw.at);
      } else if (!down && outages[k]) {
        const ms = raw.at - outages[k];
        measured.push({ key: k, from: outages[k], to: raw.at, ms });
        delete outages[k];
        const extra = k.startsWith('write:') ? ` · Primary: ${where(model.dbs.find((d) => d.name === k.slice(6)).primary)}` : '';
        emit('good', `▲ ${OUTAGE[k]}: hoạt động lại sau ${secs(ms)}${extra}`, raw.at);
      }
    }
    prev = now;
    if (!logMode && !stop) {
      const frame = [...renderHeader(model), ...renderMachines(model), ...renderRoles(model), ...renderAlerts(model).slice(0, 14),
        '', c.bold('SỰ KIỆN') + c.gray(`  (hỏi mỗi ${secs(every)} · Ctrl+C: dừng và in số đo)`), ...events.slice(-10).map((e) => '  ' + e)];
      process.stdout.write('\x1b[H\x1b[2J' + frame.join('\n') + '\n');
    }
    if (Date.now() >= until) return finish();
    await sleep(Math.max(0, every - (Date.now() - t0)));
  }
}

// ---------------------------------------------------------------- lệnh: events
async function events() {
  const raw = await gather({ router_node1: () => getJson(`http://${M.node1.host}:${M.node1.router}/status`, 2000), router_node2: () => getJson(`http://${M.node2.host}:${M.node2.router}/status`, 2000) });
  const rows = [];
  for (const id of ['node1', 'node2']) {
    for (const route of raw[`router_${id}`].data?.routes || []) {
      const hist = route.history || [];
      hist.forEach((h, i) => {
        const prevNone = i > 0 && !hist[i - 1].to ? Date.parse(h.at) - Date.parse(hist[i - 1].at) : null;
        rows.push({ at: Date.parse(h.at), db: route.name, from: h.from, to: h.to, quorum: h.quorum, by: id, first: i === 0, gapMs: h.to ? prevNone : null });
      });
    }
  }
  rows.sort((a, b) => a.at - b.at);
  const merged = [];
  for (const r of rows) {
    const same = merged.find((x) => x.db === r.db && x.from === r.from && x.to === r.to && Math.abs(x.at - r.at) < 4000);
    if (same) { same.by.push(r.by); same.gapMs = Math.max(same.gapMs || 0, r.gapMs || 0) || null; } else merged.push({ ...r, by: [r.by] });
  }
  if (FLAGS.json) { console.log(JSON.stringify(merged.map((x) => ({ ...x, at: new Date(x.at).toISOString() })), null, 2)); return; }
  const unread = ['node1', 'node2'].filter((id) => !raw[`router_${id}`].data);
  console.log(c.bold('LỊCH SỬ ĐỔI CSDL CHÍNH') + c.gray(` · theo pg-router (mỗi router nhớ 20 lần gần nhất)${unread.length ? ` · không đọc được: ${unread.map((id) => M[id].label).join(', ')}` : ''}`));
  if (!merged.length) { console.log('  (chưa có)'); return; }
  const today = new Date().toDateString();
  for (const r of merged) {
    const t = new Date(r.at);
    const when = t.toDateString() === today ? clock(r.at) : `${t.toLocaleDateString('vi-VN')} ${clock(r.at)}`;
    const what = r.from ? `${where(r.from)} → ${r.to ? where(r.to) : c.red('(không có)')}` : r.first ? `khởi động → ${where(r.to)}` : `bầu mới → ${c.green(where(r.to))}`;
    const why = !r.to ? (r.quorum === false ? c.yellow('mất đa số → tự chặn ghi') : c.red('Primary không trả lời')) : r.gapMs ? c.bold(`ghi gián đoạn ${secs(r.gapMs)}`) : '';
    console.log(`  ${pad(when, 20)} ${pad(r.db, 10)} ${pad(what, 34)} ${pad(c.gray('router ' + r.by.map((id) => M[id].label).join(' + ')), 24)} ${why}`);
  }
}

// ---------------------------------------------------------------- lệnh: doctor
const ALL_PORTS = { node1: [3000, 8008, 5501, 5502, 6379, 15674, 5672], node2: [3100, 8018, 5511, 5512, 15684, 5682], node3: [8090, 5503, 5504, 15694, 8025, 1025, 5692] };

function localNode() {
  const ips = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4').map((a) => a.address);
  return ['node1', 'node2', 'node3'].filter((id) => ips.includes(ENV[`${id.toUpperCase()}_IP`]));
}

// Thử mở cổng trên cả 0.0.0.0 và 127.0.0.1: Windows cho mở 0.0.0.0 dù chương trình khác đã giữ 127.0.0.1 cùng cổng
const listenOnce = (port, host) => new Promise((done) => {
  const srv = net.createServer();
  srv.once('error', (e) => done(e.code));
  srv.listen({ port, host, exclusive: true }, () => srv.close(() => done('free')));
});
const tryListen = async (port) => {
  const a = await listenOnce(port, '127.0.0.1');
  return a === 'free' ? listenOnce(port, '0.0.0.0') : a;
};

async function excludedRanges() {
  if (process.platform !== 'win32') return [];
  const r = await run('netsh', ['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp']);
  return [...r.out.matchAll(/^\s*(\d+)\s+(\d+)/gm)].map((m) => [Number(m[1]), Number(m[2])]);
}

async function doctor() {
  const quick = !!FLAGS.quick;
  const res = [];
  const add = (level, text, hint) => res.push({ level, text, hint });
  const mode = REHEARSAL ? 'tập dượt 3 nút trên 1 máy' : '3 máy trong LAN';

  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 18 ? 'ok' : 'crit', `Node.js ${process.version}`, major >= 18 ? null : 'cần Node.js 18 trở lên');

  if (!ENV) {
    add('crit', 'Chưa có deploy/cluster.env', 'node deploy/cluster.mjs init --rehearsal   (hoặc init <IP1> <IP2> <IP3>)');
    return printDoctor(res, mode);
  }
  const mine = REHEARSAL ? ['node1', 'node2', 'node3'] : localNode();
  add('ok', `cluster.env: ${mode}${REHEARSAL ? '' : ` · máy này là ${mine.map((id) => M[id].label).join(', ') || '?'}`}`);
  if (!REHEARSAL && !mine.length) {
    add('crit', `IP của máy này không có trong cluster.env (${ENV.NODE1_IP}, ${ENV.NODE2_IP}, ${ENV.NODE3_IP})`, 'Wi-Fi vừa cấp IP mới? Xem IP: node deploy/cluster.mjs ip → chạy lại "init" với cùng 3 IP trên CẢ 3 máy');
  }
  if (!REHEARSAL && !ENV.ADMIN_TOKEN) add('warn', 'ADMIN_TOKEN đang suy ra từ IP (ai biết IP là đoán được)', 'init <IP1> <IP2> <IP3> --admin-token=<chuỗi bí mật>');

  const info = await run('docker', ['info', '--format', '{{json .}}'], 8000);
  let dinfo = null;
  try { dinfo = JSON.parse(info.out); } catch { /* daemon chưa chạy */ }
  if (!dinfo || dinfo.ServerErrors?.length || !dinfo.ServerVersion) {
    add('crit', 'Docker chưa chạy', 'mở Docker Desktop, chờ biểu tượng cá voi đứng yên rồi chạy lại');
    return printDoctor(res, mode);
  }
  add('ok', `Docker ${dinfo.ServerVersion} · ${dinfo.OperatingSystem}`);
  const compose = await run('docker', ['compose', 'version', '--short']);
  add(compose.ok ? 'ok' : 'crit', compose.ok ? `Docker Compose ${compose.out.trim()}` : 'Thiếu Docker Compose v2', compose.ok ? null : 'cài Docker Desktop bản mới');

  const gib = dinfo.MemTotal / 1073741824;
  const need = REHEARSAL ? [4, 6] : mine.includes('node3') && mine.length === 1 ? [1, 1.5] : [2, 3];
  const memLevel = gib < need[0] ? 'crit' : gib < need[1] ? 'warn' : 'ok';
  add(memLevel, `Docker được cấp ${gib.toFixed(1).replace('.', ',')} GiB RAM, ${dinfo.NCPU} CPU (nên có ≥ ${need[1]} GiB cho ${REHEARSAL ? 'cả 3 nút' : 'nút này'})`,
    memLevel === 'ok' ? null : 'thiếu RAM là Postgres bị kill giữa demo → failover giả. Tăng trong %USERPROFILE%\\.wslconfig: [wsl2] memory=8GB, rồi "wsl --shutdown"');
  if (REHEARSAL && dinfo.NCPU < 4) add('warn', `Chỉ ${dinfo.NCPU} CPU cho Docker`, 'CPU nghẽn làm lần dò sức khoẻ CSDL quá hạn 1,5 s → pg-router/repmgr tưởng nút chết');

  const docker = await dockerPs();
  const ports = mine.flatMap((id) => ALL_PORTS[id]);
  const ranges = await excludedRanges();
  const reserved = ports.filter((p) => ranges.some(([a, b]) => p >= a && p <= b));
  // Ngay sau "down", Docker Desktop có thể chưa nhả cổng: com.docker.backend còn giữ kết nối nửa đóng (FIN_WAIT_2)
  // tới cổng đã publish, Windows chỉ dọn sau tối đa 120 s. Đo thật: "up all" chạy liền sau "down --wipe" bị báo
  // 5503/5504 "bị chiếm" dù không chương trình nào đang nghe. -> Cổng bận mà netstat không thấy ai LISTEN thì
  // coi là Docker đang nhả: chờ tới 150 s; có chương trình nghe thật thì báo lỗi ngay sau 20 s như cũ.
  // Container của cụm đang khởi động lại (Restarting) không hiện cổng trong "docker ps" nhưng Docker vẫn giữ cổng đó
  // -> "up 2" để sửa đúng container ấy bị chặn vì "cổng bị chiếm" (gặp thật). Lấy cổng khai báo của mọi container cụm.
  const declared = new Set();
  const idle = (docker || []).filter((x) => x.state !== 'running').map((x) => x.name);
  if (idle.length) {
    const r = await run('docker', ['inspect', '-f', '{{json .HostConfig.PortBindings}}', ...idle], 6000);
    for (const m of (r.out || '').matchAll(/"HostPort":"(\d+)"/g)) declared.add(Number(m[1]));
  }
  const check = async (list) => {
    const out = [];
    for (const p of list) {
      if (reserved.includes(p)) continue;
      if (declared.has(p) || docker?.some((x) => new RegExp(`:${p}->`).test(x.ports))) continue;
      const r = await tryListen(p);
      if (r !== 'free') out.push([p, r]);
    }
    return out;
  };
  const someoneListens = async (list) => {
    if (process.platform !== 'win32') return true;
    const r = await run('netstat', ['-ano', '-p', 'tcp'], 8000);
    if (!r.ok) return true;
    return list.some(([p]) => new RegExp(`^\\s*TCP\\s+\\S+:${p}\\s+\\S+\\s+LISTENING`, 'm').test(r.out));
  };
  let busyPorts = await check(ports);
  for (let i = 0, waited = 0; busyPorts.length; i++) {
    const lingering = i >= 10 && !(await someoneListens(busyPorts));
    if (i >= 10 && (!lingering || waited >= 150)) break;
    if (lingering && waited % 30 === 0) console.log(c.gray(`  … Docker Desktop chưa nhả cổng ${busyPorts.map(([p]) => p).join(', ')} của lần chạy trước, chờ (${waited}/150 s)`));
    await new Promise((r) => setTimeout(r, 2000));
    if (i >= 10) waited += 2;
    busyPorts = await check(busyPorts.map(([p]) => p));
  }
  const busy = busyPorts.map(([p, r]) => `${p} (${r === 'EADDRINUSE' ? 'đã có chương trình khác dùng' : r})`);
  if (reserved.length) add('crit', `Cổng ${reserved.join(', ')} nằm trong dải Windows giữ riêng cho Hyper-V/WinNAT`, 'mở PowerShell quyền Admin: net stop winnat; net start winnat (giải phóng dải ngẫu nhiên), rồi chạy lại');
  if (busy.length) add('crit', `Cổng bị chiếm: ${busy.join(', ')}`, 'tắt chương trình đang dùng (netstat -ano | findstr :<cổng>) rồi chạy lại');
  if (!reserved.length && !busy.length) add('ok', `${ports.length} cổng cần dùng đều trống hoặc đang thuộc cụm`);

  const ours = docker || [];
  add('ok', ours.length ? `Đang có ${ours.filter((x) => x.state === 'running').length}/${ours.length} container của cụm trên máy này` : 'Chưa có container nào của cụm trên máy này');

  if (!quick && ours.some((x) => x.state === 'running')) {
    const probe = ours.find((x) => x.state === 'running' && /^pg-/.test(x.name)) || ours.find((x) => x.state === 'running');
    const t0 = Date.now();
    const d = await run('docker', ['exec', probe.name, 'date', '+%s'], 8000);
    const hostSec = (t0 + Date.now()) / 2000;
    if (d.ok && /^\d+/.test(d.out.trim())) {
      const skew = Number(d.out.trim()) - hostSec;
      add(Math.abs(skew) >= 3 ? 'warn' : 'ok', `Đồng hồ trong Docker lệch ${skew.toFixed(0)} s so với máy`, Math.abs(skew) >= 3 ? 'thường sau khi máy ngủ: wsl --shutdown rồi mở lại Docker Desktop (giờ trên vé và email sẽ sai)' : null);
    }
    if (REHEARSAL) {
      const cts = ['pg-inv-node1', 'pg-book-node1', 'pg-router-node1', 'pg-inv-node2', 'pg-book-node2', 'pg-router-node2', 'pg-inv-witness', 'pg-book-witness']
        .filter((n) => ours.some((x) => x.name === n && x.state === 'running'));
      const left = (await Promise.all(cts.map(async (n) => ({ n, r: await run('docker', ['exec', n, 'sh', '-c', 'iptables -S OUTPUT 2>/dev/null | grep -c DROP || true'], 8000) }))))
        .filter((x) => Number(x.r.out.trim()) > 0).map((x) => x.n);
      add(left.length ? 'warn' : 'ok', left.length ? `Còn luật cô lập mạng sót lại trong ${left.join(', ')}` : 'Không còn luật cô lập mạng nào sót lại', left.length ? 'lệnh isolate bị tắt ngang → chạy: node deploy/cluster.mjs heal' : null);
    }
  }

  if (!REHEARSAL && !quick) {
    const others = ['node1', 'node2', 'node3'].filter((id) => !mine.includes(id));
    const keys = { node1: [3000, 5501], node2: [3100, 5511], node3: [8090, 5503] };
    for (const id of others) {
      const r = await Promise.all(keys[id].map((p) => tcp(M[id].host, p, 1500)));
      const bad = keys[id].filter((p, i) => !r[i].ok);
      add(bad.length ? 'warn' : 'ok', bad.length ? `Không tới được ${M[id].label} (${M[id].host}) cổng ${bad.join(', ')}` : `Tới được ${M[id].label} (${M[id].host})`, bad.length ? 'máy đó chưa "up", khác mạng, hoặc firewall: chạy deploy\\windows\\open-firewall.ps1 trên máy đó' : null);
    }
  }
  return printDoctor(res, mode);
}

function printDoctor(res, mode) {
  const crit = res.filter((r) => r.level === 'crit').length;
  const warn = res.filter((r) => r.level === 'warn').length;
  if (FLAGS.json) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(c.bold('KIỂM TRA MÁY TRƯỚC KHI DỰNG CỤM') + c.gray(` · ${mode}`));
    for (const r of res) {
      console.log(`  ${ICON[r.level]} ${r.text}`);
      if (r.hint) console.log(c.gray(`      → ${r.hint}`));
    }
    console.log(crit ? c.red(c.bold(`  KẾT QUẢ: ${crit} lỗi, ${warn} cảnh báo`)) : warn ? c.yellow(c.bold(`  KẾT QUẢ: ${warn} cảnh báo`)) : c.green(c.bold('  KẾT QUẢ: sẵn sàng')));
  }
  process.exit(crit ? 2 : warn ? 1 : 0);
}

// ---------------------------------------------------------------- hàng đợi thư hỏng (DLQ)
// Đọc / chuyển thư qua API quản trị của RabbitMQ (HTTP), không cần thư viện AMQP.
async function postJson(url, body, ms = 4000) {
  try {
    const res = await fetch(url, { method: 'POST', headers: { ...RABBIT_AUTH, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, data, error: res.ok ? null : text.slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, error: e.cause?.code || e.message };
  }
}

async function dlq() {
  const DLQ = 'booking.confirmed.dlq';
  // Broker đầu tiên còn trả lời
  let base = null;
  for (const m of [M.node1, M.node2, M.node3]) {
    const r = await getJson(`http://${m.host}:${m.rabbit}/api/queues/%2F/${DLQ}`, 2000, RABBIT_AUTH);
    if (r.ok) { base = `http://${m.host}:${m.rabbit}/api`; break; }
    if (r.status === 404) { console.log(c.green('Chưa có hàng đợi thư hỏng (notification-service chưa từng chạy bản mới) — không có thư nào hỏng.')); process.exit(0); }
  }
  if (!base) { console.error(c.red('Không đọc được RabbitMQ nào (cổng quản trị 15674/15684/15694).')); process.exit(2); }
  const show = (msg) => {
    const h = msg.properties?.headers || {};
    let d = {};
    try { d = JSON.parse(msg.payload_encoding === 'base64' ? Buffer.from(msg.payload, 'base64').toString() : msg.payload); } catch {}
    const data = d.data || d; // Nest gói sự kiện dạng { pattern, data }
    return `${c.bold(data.requestId || data.bookingId || '?')} · ${data.email || '(không email)'} · ${(data.tickets || []).map((t) => t.seatCode).join(',')} — ${c.yellow(h['x-dead-reason'] || 'giao lại quá số lần (delivery-limit)')}${h['x-dead-at'] ? c.gray(` · ${new Date(h['x-dead-at']).toLocaleString('vi-VN')}`) : ''}`;
  };

  if (!FLAGS.replay) {
    // Xem mà không lấy ra: ack_requeue_true trả thư về đúng chỗ
    const peek = await postJson(`${base}/queues/%2F/${DLQ}/get`, { count: Number(FLAGS.limit || 20), ackmode: 'ack_requeue_true', encoding: 'auto', truncate: 20000 });
    if (!peek.ok) { console.error(c.red(`Không đọc được DLQ: ${peek.error}`)); process.exit(2); }
    if (FLAGS.json) { console.log(JSON.stringify(peek.data, null, 2)); process.exit(peek.data.length ? 1 : 0); }
    if (!peek.data.length) { console.log(c.green('Hàng đợi thư hỏng trống — mọi email vé đã gửi được.')); process.exit(0); }
    console.log(c.bold(`HÀNG ĐỢI THƯ HỎNG (${DLQ}): ${peek.data[0].message_count + 1} thư`));
    for (const msg of peek.data) console.log('  • ' + show(msg));
    console.log(c.gray('\n  Sửa nguyên nhân (máy chủ thư, địa chỉ email...) rồi chạy: deploy/clusterctl dlq --replay'));
    process.exit(1);
  }

  // Gửi lại: lấy TỪNG thư ra rồi đẩy về hàng đợi chính; đẩy lỗi thì trả lại DLQ (không làm mất thư).
  // Chỉ gửi lại đúng số thư có lúc bắt đầu: thư vẫn hỏng sẽ quay lại DLQ ngay, lặp "tới khi rỗng" là vòng vô tận.
  const startInfo = await getJson(`${base}/queues/%2F/${DLQ}`, 2000, RABBIT_AUTH);
  const total = Number(startInfo.data?.messages ?? 0);
  // Ctrl+C giữa chừng: làm xong thư đang dở (đã lấy ra khỏi DLQ) rồi mới thoát, không để rơi thư
  let stop = false;
  process.once('SIGINT', () => { stop = true; console.log(c.yellow('\n  Dừng sau thư đang gửi…')); });
  let moved = 0;
  for (let i = 0; i < total && !stop; i++) {
    const got = await postJson(`${base}/queues/%2F/${DLQ}/get`, { count: 1, ackmode: 'ack_requeue_false', encoding: 'base64' });
    if (!got.ok) { console.error(c.red(`Dừng: ${got.error}`)); break; }
    const msg = got.data?.[0];
    if (!msg) break;
    const headers = { ...(msg.properties?.headers || {}) };
    for (const k of ['x-attempt', 'x-last-error', 'x-dead-reason', 'x-dead-at', 'x-dead-by', 'x-death', 'x-first-death-exchange', 'x-first-death-queue', 'x-first-death-reason', 'x-delivery-count']) delete headers[k];
    headers['x-replayed-at'] = new Date().toISOString();
    const props = { ...msg.properties, headers, delivery_mode: 2 };
    const pub = await postJson(`${base}/exchanges/%2F/amq.default/publish`, { properties: props, routing_key: 'booking.confirmed', payload: msg.payload, payload_encoding: 'base64' });
    if (!pub.ok || !pub.data?.routed) {
      await postJson(`${base}/exchanges/%2F/amq.default/publish`, { properties: msg.properties, routing_key: DLQ, payload: msg.payload, payload_encoding: 'base64' });
      console.error(c.red(`Không đẩy được về hàng đợi chính (${pub.error || 'không định tuyến được'}) — đã trả thư về DLQ`));
      break;
    }
    moved++;
    console.log(`  ↻ ${show({ ...msg, payload_encoding: 'base64' })}`);
  }
  if (!moved) { console.log('Không có thư nào để gửi lại.'); process.exit(0); }
  console.log(c.green(`Đã đưa ${moved} thư về hàng đợi chính — notification-service sẽ gửi lại (email trùng tự bị chặn).`));
  // Chờ notification xử lý rồi xem có thư nào quay lại DLQ không (nguyên nhân chưa được sửa)
  await new Promise((r) => setTimeout(r, 5000));
  const back = await postJson(`${base}/queues/%2F/${DLQ}/get`, { count: 20, ackmode: 'ack_requeue_true', encoding: 'auto', truncate: 20000 });
  const replayed = (back.data || []).filter((m) => m.properties?.headers?.['x-replayed-at']);
  if (replayed.length) {
    console.log(c.yellow(`  ${replayed.length} thư quay lại DLQ ngay — nguyên nhân chưa được sửa:`));
    for (const m of replayed.slice(0, 10)) console.log('  • ' + show(m));
    process.exit(1);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- đối soát
async function audit() {
  const gws = [M.node1, M.node2];
  let r = null;
  for (const m of gws) {
    const url = `http://${m.host}:${m.gw}/admin/audit${FLAGS.now ? '/run' : ''}`;
    try {
      const res = await fetch(url, { method: FLAGS.now ? 'POST' : 'GET', headers: { 'X-Admin-Token': ADMIN_TOKEN }, signal: AbortSignal.timeout(FLAGS.now ? 25000 : 4000) });
      if (res.ok) { r = await res.json(); break; }
      if ([401, 403].includes(res.status)) { console.error(c.red('Gateway từ chối (sai ADMIN_TOKEN trong deploy/cluster.env?)')); process.exit(3); }
    } catch {}
  }
  if (!r) { console.error(c.red('Không gateway nào trả lời /admin/audit')); process.exit(2); }
  if (FLAGS.json) { console.log(JSON.stringify(r, null, 2)); process.exit(r.conflicts?.length ? 2 : 0); }
  if (r.skipped) { console.log(c.yellow(`Chưa chạy: ${r.skipped}. Xem lượt gần nhất: deploy/clusterctl audit`)); process.exit(1); }
  if (r.error) { console.log(c.red(`Đối soát lỗi: ${r.error}`)); process.exit(2); }
  if (r.never) { console.log(c.yellow('Chưa có lượt đối soát nào (booking-service chạy lượt đầu sau 30 s). Chạy ngay: deploy/clusterctl audit --now')); process.exit(1); }
  const at = r.at ? new Date(r.at).getTime() : Date.now();
  console.log(c.bold('ĐỐI SOÁT VÉ ↔ GHẾ') + c.gray(` · lượt ${r.trigger === 'manual' ? 'chạy tay' : 'định kỳ'} lúc ${clock(at)} · ${r.tookMs} ms`));
  const line = (okv, text) => console.log(`  ${okv ? ICON.ok : ICON.crit} ${text}`);
  line(!r.conflicts?.length, `Bất biến "mỗi vé giữ đúng một ghế, không bán trùng": ${r.ticketsChecked} vé kiểm tra, ${r.conflicts?.length || 0} vi phạm`);
  for (const x of (r.conflicts || []).slice(0, 15)) {
    console.log(c.red(`      ${x.kind === 'double-sell' ? 'BÁN TRÙNG' : 'VÉ MẤT GHẾ'} · vé ${x.bookingId} · ghế ${x.seat} suất ${x.showtimeId} · ghế đang ${x.seatStatus}${x.seatRef ? ` (mã ${x.seatRef})` : ''}`));
  }
  console.log(`  ${ICON.info} Ghế đang gắn mã đơn: ${r.seatsWithRef}`);
  console.log(`  ${r.holdsCompleted?.length ? ICON.warn : ICON.ok} Đơn đã trả tiền nhưng thiếu vé → đã ghi nốt: ${r.holdsCompleted?.length || 0}${r.holdsCompleted?.length ? c.gray(` (${r.holdsCompleted.map((h) => h.holdId).join(', ')})`) : ''}`);
  console.log(`  ${ICON.ok} Đơn giữ chỗ quá hạn → đánh dấu hết hạn: ${r.holdsExpired || 0}`);
  console.log(`  ${r.orphansReleased?.length ? ICON.warn : ICON.ok} Ghế mồ côi (có mã đơn, không có vé) → đã nhả: ${r.orphansReleased?.length || 0}${r.orphansWaiting ? c.gray(` · ${r.orphansWaiting} đang chờ hết thời gian an toàn`) : ''}`);
  for (const o of (r.orphansReleased || []).slice(0, 10)) console.log(c.gray(`      ${o.ref}: ${o.seats.join(', ')} (nhả ${o.released})`));
  if (r.refundsNeeded?.length) console.log(`  ${ICON.warn} Đơn đã trả tiền nhưng hết hạn, không ra vé → hoàn tiền: ${r.refundsNeeded.length} (${r.refundsNeeded.slice(0, 5).map((x) => x.paymentRef).join(', ')})`);
  if (r.orphansKept) console.log(`  ${ICON.warn} Ghế gắn mã đơn lạ nhưng đang thuộc vé của khách → KHÔNG nhả (đã báo vi phạm ở trên): ${r.orphansKept}`);
  process.exit(r.conflicts?.length ? 2 : r.holdsCompleted?.length || r.orphansReleased?.length ? 1 : 0);
}

// ---------------------------------------------------------------- điều phối
const COMMANDS = { status, roles, watch, events, doctor, dlq, audit };
if (['help', '-h', '--help'].includes(CMD) || FLAGS.help) {
  const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split(/\r?\n/).slice(1);
  console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}
if (!COMMANDS[CMD]) {
  console.error(`Không có lệnh "${CMD}". Các lệnh: ${Object.keys(COMMANDS).join(', ')} (xem: node deploy/clusterctl.mjs help)`);
  process.exit(3);
}
if (!ENV && CMD !== 'doctor') {
  console.error('Chưa có deploy/cluster.env → chạy: node deploy/cluster.mjs init --rehearsal   (hoặc init <IP1> <IP2> <IP3>)');
  process.exit(3);
}
// Giữ vòng sự kiện sống suốt lệnh: hạn chót của fetch (AbortSignal.timeout) là bộ đếm KHÔNG giữ tiến trình. Một kết nối
// đứng chờ ở cổng mà Docker Desktop đã nhận nhưng phía sau chưa có dịch vụ (máy đang dựng / đã chết) thì Node thấy không
// còn việc gì, thoát mã 13 và không in gì — đúng lúc cần xem trạng thái nhất (gặp thật khi máy 2, 3 chưa lên).
const keepAlive = setInterval(() => {}, 1000);
await COMMANDS[CMD]();
clearInterval(keepAlive);
