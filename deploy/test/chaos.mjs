// Kiểm thử hỗn loạn + kiểm lịch sử kiểu Jepsen (chế độ tập dượt 1 máy).
//
//   node deploy/test/chaos.mjs <lỗi> [--for=90] [--at=15] [--workers=8] [--seed=42] [--settle=60]
//
//   <lỗi>   none              chỉ chạy tải
//           stop:<container>  docker stop (tắt êm: Postgres kịp gửi nốt WAL cho bản sao)
//           kill:<container>  docker kill (mất điện: không kịp gửi gì)
//           isolate           cắt mạng máy 1 khỏi máy 2 + Node 3 trong 40 s (cluster.mjs isolate), rồi nối lại
//
// Tải: WORKERS khách ảo giữ 1 ghế -> thanh toán qua Frontend LB, gửi lại theo Retry-After, cùng requestId.
// Mỗi lần thanh toán được ghi một trong ba kết cục: 201 (đã báo khách có vé), lỗi rõ (4xx), CHƯA RÕ (5xx / mất kết nối
// sau mọi lần thử). Sau khi cụm lặng (--settle giây), đọc ở CSDL chính và kiểm bất biến:
//   1. mọi đơn đã trả 201 đều còn vé           (vi phạm = MẤT VÉ ĐÃ XÁC NHẬN, tức RPO > 0)
//   2. không ghế nào có 2 vé                    (vi phạm = BÁN TRÙNG)
//   3. đơn CHƯA RÕ được phép có hoặc không có vé (chỉ đếm)
// Mã thoát: 0 đạt, 1 có vi phạm. Cùng --seed -> cùng chuỗi chọn suất/ghế (dễ chạy lại một lần hỏng).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const fault = args.find((a) => !a.startsWith('--')) || 'none';
const opt = (k, d) => Number(args.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d);
const DUR = opt('for', 90), AT = opt('at', 15), WORKERS = opt('workers', 8), SETTLE = opt('settle', 60);
let seed = opt('seed', Date.now() % 1e6);
const SEED = seed;
const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const LB = process.env.LB || 'http://127.0.0.1:8090';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, url, body, t = 15000) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(t) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, ra: res.headers.get('retry-after'), t0 };
  } catch (e) { return { status: 0, data: String(e?.message || e), t0 }; }
}

const shows = (await http('GET', `${LB}/showtimes`)).data?.showtimes || [];
const SHOWTIMES = shows.sort((a, b) => b.availableSeats - a.availableSeats).slice(0, 3).map((s) => s.id);
if (!SHOWTIMES.length) { console.error('Không đọc được danh sách suất chiếu qua', LB); process.exit(2); }

const start = Date.now();
const end = start + DUR * 1000;
const counts = {};
const outcomes = []; // { holdId, seat, result: 'ok' | 'rejected' | 'unknown', at }
const bump = (k) => (counts[k] = (counts[k] || 0) + 1);

async function worker(i) {
  while (Date.now() < end) {
    const st = SHOWTIMES[Math.floor(rand() * SHOWTIMES.length)];
    const r = await http('GET', `${LB}/movies/${st}`, null, 5000);
    const free = (r.data?.seats || []).filter((s) => s.status === 'available');
    if (!free.length) { await sleep(500); continue; }
    const seat = free[Math.floor(rand() * free.length)].id;
    const requestId = crypto.randomUUID();
    let h;
    for (let a = 0; a < 8; a++) {
      h = await http('POST', `${LB}/holds`, { showtimeId: st, seatIds: [seat], userName: `Chaos ${i}`, email: 'chaos@example.com', requestId });
      bump(`hold:${h.status}`);
      if (h.status === 201 || (h.status >= 400 && h.status < 500)) break;
      await sleep(h.ra ? Number(h.ra) * 1000 : 500 + Math.random() * 1500);
    }
    if (h.status !== 201) continue;
    let c;
    for (let a = 0; a < 12; a++) {
      c = await http('POST', `${LB}/holds/${h.data.holdId}/confirm`, { paymentMethod: 'card' });
      bump(`confirm:${c.status}`);
      if (c.status === 201 || (c.status >= 400 && c.status < 500)) break;
      await sleep(c.ra ? Number(c.ra) * 1000 : 500 + Math.random() * 2000);
    }
    outcomes.push({ holdId: h.data.holdId, seat, at: c.t0 - start, result: c.status === 201 ? 'ok' : c.status >= 400 && c.status < 500 ? 'rejected' : 'unknown' });
  }
}

const nemesis = (async () => {
  if (fault === 'none') return;
  await sleep(AT * 1000);
  const t = ((Date.now() - start) / 1000).toFixed(1);
  const [kind, ct] = fault.split(':');
  console.log(`[t=${t}s] gây lỗi: ${fault}`);
  if (kind === 'stop') spawnSync('docker', ['stop', '-t', '10', ct], { stdio: 'ignore' });
  else if (kind === 'kill') spawnSync('docker', ['kill', ct], { stdio: 'ignore' });
  else if (kind === 'isolate') {
    await new Promise((done) => spawn(process.execPath, [path.join(ROOT, 'deploy', 'cluster.mjs'), 'isolate', '--seconds=40'], { stdio: 'ignore' }).on('exit', done));
    console.log(`[t=${((Date.now() - start) / 1000).toFixed(1)}s] đã nối lại mạng máy 1`);
  } else throw new Error(`Không hiểu lỗi "${fault}"`);
})();

await Promise.all([...Array.from({ length: WORKERS }, (_, i) => worker(i)), nemesis]);
console.log(`Tải xong (seed ${SEED}). Phản hồi: ${JSON.stringify(counts)}`);
console.log(`Chờ cụm lặng ${SETTLE} s rồi kiểm ở CSDL chính…`);
await sleep(SETTLE * 1000);

// Đọc ở CSDL chính hiện tại (container nào trả lời "không ở chế độ bản sao")
const q = (ct, sql) => execFileSync('docker', ['exec', ct, 'psql', '-U', 'postgres', '-d', 'booking_db', '-tAc', sql], { encoding: 'utf8' }).trim();
const primary = ['pg-book-node1', 'pg-book-node2'].find((ct) => { try { return q(ct, 'select not pg_is_in_recovery()') === 't'; } catch { return false; } });
if (!primary) { console.error('Không tìm thấy CSDL chính booking_db'); process.exit(2); }
const ok = outcomes.filter((o) => o.result === 'ok');
const unknown = outcomes.filter((o) => o.result === 'unknown');
const ids = (list) => list.map((o) => `'${o.holdId}'`).join(',') || `''`;
const have = new Set(q(primary, `select distinct request_id from bookings where request_id in (${ids([...ok, ...unknown])})`).split('\n').filter(Boolean));
const lost = ok.filter((o) => !have.has(o.holdId));
const dup = Number(q(primary, 'select count(*) from (select seat_id from bookings group by seat_id having count(*) > 1) x'));

console.log(`\nKIỂM LỊCH SỬ · lỗi "${fault}" · ${WORKERS} khách · ${DUR} s · CSDL chính lúc kiểm: ${primary}`);
console.log(`  thanh toán đã báo khách 201 : ${ok.length}`);
console.log(`  ${lost.length ? '✘' : '✔'} trong đó MẤT VÉ           : ${lost.length}${lost.length ? '  ← vé khách đã thấy trên màn hình nhưng không còn trong CSDL' : ''}`);
for (const o of lost.slice(0, 10)) console.log(`      ${o.holdId} · ghế ${o.seat} · trả 201 lúc t=${(o.at / 1000).toFixed(1)}s`);
console.log(`  ${dup ? '✘' : '✔'} ghế có hơn 1 vé            : ${dup}`);
console.log(`  ℹ chưa rõ kết quả (5xx/timeout sau mọi lần thử): ${unknown.length}, trong đó có vé: ${unknown.filter((o) => have.has(o.holdId)).length}`);
fs.writeFileSync(path.join(process.cwd(), 'chaos-history.json'), JSON.stringify({ fault, seed: SEED, counts, outcomes, lost, primary }, null, 1));
process.exit(lost.length || dup ? 1 : 0);
