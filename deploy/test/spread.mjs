// Đo khả năng PHÂN TÁN TẢI của cổng vào: bắn nhiều "khách ảo" cùng lúc vào bộ cân bằng tải (:8090) rồi cho biết
// mỗi gateway nhận bao nhiêu yêu cầu, tốc độ, độ trễ và lỗi.
//
//   node deploy/test/spread.mjs                              300 khách, 20 giây
//   node deploy/test/spread.mjs --users=2000 --seconds=30    nhiều khách hơn
//   node deploy/test/spread.mjs --holds=10                   10% lượt là giữ ghế thật (ghi vào CSDL chính; ghế tự nhả sau hạn giữ)
//   node deploy/test/spread.mjs --url=http://127.0.0.1:8091  đo qua bộ cân bằng tải dự phòng
//
// Mỗi khách lặp: xem phim (70%) · xem lịch chiếu (20%) · xem sơ đồ ghế (10%) · giữ ghế (--holds, mặc định 5%), nghỉ ngẫu nhiên giữa 2 lượt.
// Trước khi đo từ 1 laptop: node deploy/cluster.mjs lb-rate 100000 (bộ cân bằng tải giới hạn mỗi IP 200 yêu cầu/giây,
// mà mọi khách ảo ở đây cùng một IP). Đo xong: node deploy/cluster.mjs lb-rate 200.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const URL_ = arg('url', 'http://127.0.0.1:8090');
const USERS = Math.max(1, Number(arg('users', 300)));
const SECONDS = Math.max(3, Number(arg('seconds', 20)));
const HOLDS = Math.min(100, Math.max(0, Number(arg('holds', 5))));
const THINK = Math.max(0, Number(arg('think', 150)));

const lat = [];
const byStatus = {};
const byUpstream = {};
let total = 0, windowCount = 0, windowStart = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (a) => a[Math.floor(Math.random() * a.length)];

async function call(method, p, body) {
  const t0 = performance.now();
  let status = 0, up = '(không phản hồi)', json = null;
  try {
    const res = await fetch(URL_ + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    status = res.status;
    // Yêu cầu do bản sao của nginx trả lời (HIT / STALE / UPDATING) không tới gateway nào: tính riêng
    const cache = res.headers.get('x-cache') || '';
    up = /^(HIT|STALE|UPDATING)$/.test(cache) ? '(nginx cache)' : (res.headers.get('x-upstream') || '').split(',').pop().trim() || '(không rõ)';
    json = await res.json().catch(() => null);
  } catch { status = 0; }
  lat.push(performance.now() - t0);
  byStatus[status] = (byStatus[status] || 0) + 1;
  byUpstream[up] = (byUpstream[up] || 0) + 1;
  total++; windowCount++;
  return { status, json };
}

let showtimes = [];
const seatCache = new Map();
async function seatsOf(id) {
  const c = seatCache.get(id);
  if (c && Date.now() - c.at < 4000) return c.seats;
  const r = await call('GET', `/movies/${id}`);
  const seats = (r.json?.seats || []).filter((s) => s.status === 'available');
  seatCache.set(id, { at: Date.now(), seats });
  return seats;
}

async function user(stopAt) {
  while (Date.now() < stopAt) {
    const x = Math.random() * 100;
    if (x < HOLDS && showtimes.length) {
      const sid = pick(showtimes).id;
      const seats = await seatsOf(sid);
      if (seats.length) {
        await call('POST', '/holds', { showtimeId: sid, seatIds: [pick(seats).id], userName: 'Khách thử tải', email: 'tai@example.com', requestId: crypto.randomUUID() });
      }
    } else if (x < 70) await call('GET', '/films');
    else if (x < 90) await call('GET', '/showtimes');
    else if (showtimes.length) await seatsOf(pick(showtimes).id);
    else await call('GET', '/showtimes');
    if (THINK) await sleep(Math.random() * THINK);
  }
}

const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);

console.log(`Đo phân tán tải: ${USERS} khách ảo × ${SECONDS} giây vào ${URL_} (giữ ghế thật: ${HOLDS}%)`);
const probe = await call('GET', '/showtimes');
if (probe.status !== 200) { console.error(`✘ ${URL_} không trả lời đúng (HTTP ${probe.status}). Cụm đang chạy chưa?`); process.exit(1); }
showtimes = (probe.json?.showtimes || []).filter((s) => s.availableSeats > 0).slice(0, 12);
for (const k of Object.keys(byStatus)) delete byStatus[k];
for (const k of Object.keys(byUpstream)) delete byUpstream[k];
lat.length = 0; total = 0; windowCount = 0;

const t0 = Date.now();
const stopAt = t0 + SECONDS * 1000;
const ticker = setInterval(() => {
  const now = Date.now();
  const rps = Math.round(windowCount / ((now - windowStart) / 1000));
  const bad = Object.entries(byStatus).filter(([s]) => s === '0' || Number(s) >= 429).reduce((n, [, c]) => n + c, 0);
  process.stdout.write(`\r  ${String(Math.round((now - t0) / 1000)).padStart(3)} s · ${String(rps).padStart(6)} yêu cầu/giây · tổng ${total} · lỗi/cắt tải ${bad}   `);
  windowCount = 0; windowStart = now;
}, 1000);
await Promise.all(Array.from({ length: USERS }, () => user(stopAt)));
clearInterval(ticker);
const secs = (Date.now() - t0) / 1000;
lat.sort((a, b) => a - b);

console.log(`\n\n=== Kết quả (${secs.toFixed(1)} giây) ===`);
console.log(`Tổng ${total} yêu cầu · trung bình ${(total / secs).toFixed(0)} yêu cầu/giây`);
console.log(`Độ trễ: p50 ${pct(lat, 50).toFixed(0)} ms · p95 ${pct(lat, 95).toFixed(0)} ms · p99 ${pct(lat, 99).toFixed(0)} ms`);
const name = { 200: 'thành công', 201: 'thành công (giữ ghế)', 409: 'ghế đã có người (đúng nghiệp vụ)', 428: 'xếp hàng chờ', 429: 'cắt tải có trật tự (gateway quá bận, kèm Retry-After) hoặc vượt giới hạn mỗi IP', 503: 'cắt tải có trật tự (kèm Retry-After)', 504: 'QUÁ HẠN', 0: 'KHÔNG KẾT NỐI / TIMEOUT' };
console.log('\nMã trả về:');
for (const [s, c] of Object.entries(byStatus).sort((a, b) => Number(a[0]) - Number(b[0]))) console.log(`  ${String(s).padEnd(4)} ${String(c).padStart(8)}  ${((c / total) * 100).toFixed(1).padStart(5)}%  ${name[s] || ''}`);

console.log('\nPhân tán theo gateway (cổng 30xx = máy 1, 31xx = máy 2):');
const ups = Object.entries(byUpstream).sort((a, b) => a[0].localeCompare(b[0]));
const max = Math.max(...ups.map(([, c]) => c));
for (const [u, c] of ups) console.log(`  ${u.padEnd(28)} ${String(c).padStart(8)}  ${((c / total) * 100).toFixed(1).padStart(5)}%  ${'█'.repeat(Math.round((c / max) * 30))}`);
const cached = byUpstream['(nginx cache)'] || 0;
if (cached) console.log(`  → ${((cached / total) * 100).toFixed(0)}% yêu cầu (danh mục phim, lịch chiếu) được nginx trả từ bản sao, không tốn gateway / CSDL`);
const real = ups.filter(([u]) => /:\d+$/.test(u)).map(([, c]) => c);
if (real.length > 1) console.log(`  → ${real.length} gateway nhận tải; gateway nhận ít nhất bằng ${((Math.min(...real) / Math.max(...real)) * 100).toFixed(0)}% gateway nhận nhiều nhất`);
if (byStatus[429]) console.log('\n⚠ Có 429: bộ cân bằng tải đang chặn theo IP (mọi khách ảo cùng 1 IP). Nâng giới hạn khi đo: node deploy/cluster.mjs lb-rate 100000');
if (byStatus[504] || byStatus[0]) console.log('\n⚠ Có 504 / không kết nối: hệ thống quá tải thật. Xem Grafana (:3300) và Bản đồ cụm.');

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `spread-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify({ url: URL_, users: USERS, seconds: secs, holds: HOLDS, total, rps: total / secs, p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), byStatus, byUpstream }, null, 2));
console.log(`\nĐã lưu: ${file}`);
