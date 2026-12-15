// Kiểm thử hỗn loạn + kiểm lịch sử kiểu Jepsen (chế độ tập dượt 1 máy).
//
//   node deploy/test/chaos.mjs <lỗi> [--for=90] [--at=15] [--workers=8] [--seed=42] [--settle=60]
//
//   <lỗi>   none              chỉ chạy tải
//           stop:<container>  docker stop (tắt êm: Postgres kịp gửi nốt WAL cho bản sao)
//           kill:<container>  docker kill (mất điện: không kịp gửi gì)
//           isolate           cắt mạng máy 1 khỏi máy 2 + Node 3 trong 40 s (cluster.mjs isolate), rồi nối lại
//           netem:<container>:<trễ ms>[:<mất gói %>]   lỗi "xám": container vẫn sống nhưng chậm / rơi gói (tc netem)
//                             trong --hold giây. Vd. netem:inventory-node1:2000 (inventory chậm 2 s),
//                             netem:node1-booking-service-1:300:10 (booking máy 1 chập chờn)
//           vacuum            dọn bảng ghế liên tục trên CSDL chính trong khi một truy vấn dài 20 s chạy trên bản sao:
//                             đo số truy vấn bản sao bị huỷ vì xung đột phát lại WAL
//           startfail:<container>  làm bản sao khởi động lỗi (cấu hình hỏng) -> đường "lỗi 2 lần -> sao chép lại
//                             toàn bộ từ Primary"; đo thời gian tới khi bản sao nhận WAL lại và so số dòng
//   --hold=N  giữ lỗi N giây (netem, vacuum; stop/kill: N > 0 thì docker start lại sau N giây). Mặc định 40.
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
const DUR = opt('for', 90), AT = opt('at', 15), WORKERS = opt('workers', 8), SETTLE = opt('settle', 60), HOLD = opt('hold', 40);
const EMAIL = 'chaos@example.com';
const MAILPIT = process.env.MAILPIT || 'http://127.0.0.1:8025';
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

// ---- đo trước khi gây lỗi: xung đột bản sao, hộp thư
const dexec = (ct, args, opts = {}) => spawnSync('docker', ['exec', ct, ...args], { encoding: 'utf8', ...opts });
const psqlIn = (ct, db, sql) => (dexec(ct, ['psql', '-U', 'postgres', '-d', db, '-tAc', sql]).stdout || '').trim();
const DBS = [['inventory_db', ['pg-inv-node1', 'pg-inv-node2']], ['booking_db', ['pg-book-node1', 'pg-book-node2']]];
const roleOf = (ct) => psqlIn(ct, 'postgres', 'select pg_is_in_recovery()'); // t = bản sao, f = chính, '' = không chạy
const CONFL = `select coalesce(sum(confl_tablespace + confl_lock + confl_snapshot + confl_bufferpin + confl_deadlock), 0) || ',' ||
  coalesce(sum(confl_snapshot), 0) || ',' || coalesce(sum(confl_lock), 0) from pg_stat_database_conflicts`;
const conflicts = () => Object.fromEntries(DBS.flatMap(([db, cts]) => cts.filter((ct) => roleOf(ct) === 't').map((ct) => [ct, psqlIn(ct, db, CONFL).split(',').map(Number)])));
const conflictsBefore = conflicts();
await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${EMAIL}`)}`, { method: 'DELETE' }).catch(() => {});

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
      h = await http('POST', `${LB}/holds`, { showtimeId: st, seatIds: [seat], userName: `Chaos ${i}`, email: EMAIL, requestId });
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

const tNow = () => `t=${((Date.now() - start) / 1000).toFixed(1)}s`;
const extra = []; // dòng kết quả riêng của từng loại lỗi, in cùng bản kiểm cuối

// tc netem trong không gian mạng của container đích (mọi card mạng trừ lo)
function netem(ct, spec) {
  if (spawnSync('docker', ['image', 'inspect', 'movie-booking/nettools:1'], { stdio: 'ignore' }).status !== 0) {
    spawnSync('docker', ['build', '-q', '-t', 'movie-booking/nettools:1', path.join(HERE, 'nettools')], { stdio: 'inherit' });
  }
  const cmd = spec
    ? `for i in $(ls /sys/class/net | grep -v '^lo$'); do tc qdisc replace dev $i root netem ${spec}; done`
    : `for i in $(ls /sys/class/net | grep -v '^lo$'); do tc qdisc del dev $i root 2>/dev/null; done; true`;
  const r = spawnSync('docker', ['run', '--rm', '--net', `container:${ct}`, '--cap-add', 'NET_ADMIN', 'movie-booking/nettools:1', 'sh', '-c', cmd], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`netem trên ${ct} lỗi: ${r.stderr}`);
}

const nemesis = (async () => {
  if (fault === 'none') return;
  await sleep(AT * 1000);
  const [kind, ct, a1, a2] = fault.split(':');
  console.log(`[${tNow()}] gây lỗi: ${fault}`);
  if (kind === 'stop' || kind === 'kill') {
    spawnSync('docker', kind === 'stop' ? ['stop', '-t', '10', ct] : ['kill', ct], { stdio: 'ignore' });
    if (args.some((a) => a.startsWith('--hold='))) {
      await sleep(HOLD * 1000);
      spawnSync('docker', ['start', ct], { stdio: 'ignore' });
      console.log(`[${tNow()}] đã bật lại ${ct}`);
    }
  } else if (kind === 'netem') {
    const spec = `delay ${Number(a1 || 1000)}ms${a2 ? ` loss ${Number(a2)}%` : ''}`;
    netem(ct, spec);
    console.log(`[${tNow()}] ${ct}: ${spec} trong ${HOLD} s`);
    await sleep(HOLD * 1000);
    netem(ct, '');
    console.log(`[${tNow()}] ${ct}: gỡ netem`);
  } else if (kind === 'vacuum') {
    // Một truy vấn đọc dài trên bản sao (giữ snapshot 20 s) trong khi CSDL chính liên tục cập nhật + VACUUM bảng ghế.
    // Không có hot_standby_feedback, bản sao phải chọn: huỷ truy vấn (sau max_standby_streaming_delay) hoặc trễ WAL.
    const primary = DBS[0][1].find((c) => roleOf(c) === 'f');
    const standby = DBS[0][1].find((c) => roleOf(c) === 't');
    if (!primary || !standby) throw new Error('Cần đủ CSDL chính + bản sao inventory_db');
    const longQ = new Promise((done) => {
      const p = spawn('docker', ['exec', standby, 'psql', '-U', 'postgres', '-d', 'inventory_db', '-v', 'ON_ERROR_STOP=1', '-tAc',
        "BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM seats; SELECT pg_sleep(20); SELECT count(*) FROM seats; COMMIT;"]);
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('exit', (code) => done({ code, err: err.trim() }));
    });
    const t1 = Date.now();
    let rounds = 0;
    while (Date.now() - t1 < HOLD * 1000) {
      psqlIn(primary, 'inventory_db', "UPDATE seats SET held_until = held_until WHERE id IN (SELECT id FROM seats ORDER BY random() LIMIT 300)");
      psqlIn(primary, 'inventory_db', 'VACUUM seats');
      rounds++;
      await sleep(1500);
    }
    const lq = await longQ;
    const lag = psqlIn(standby, 'inventory_db', "select coalesce(extract(epoch from now() - pg_last_xact_replay_timestamp())::int, 0)");
    extra.push(`  ${lq.code === 0 ? '✔' : '✘'} truy vấn dài 20 s trên bản sao ${standby}: ${lq.code === 0 ? 'chạy hết, không bị huỷ' : 'BỊ HUỶ — ' + lq.err.split('\n').pop()}`);
    extra.push(`  ℹ ${rounds} lượt UPDATE 300 ghế + VACUUM trên ${primary}; bản sao trễ phát lại lúc kiểm: ${lag} s`);
  } else if (kind === 'startfail') {
    if (roleOf(ct) !== 't') throw new Error(`${ct} không phải bản sao đang chạy — chỉ thử trên bản sao`);
    const db = ct.startsWith('pg-inv') ? 'inventory_db' : 'booking_db';
    dexec(ct, ['sh', '-c', 'echo "chaos_bogus_setting = 1" >> "$PGDATA/postgresql.auto.conf"']);
    spawnSync('docker', ['restart', '-t', '5', ct], { stdio: 'ignore' });
    const t1 = Date.now();
    let streaming = 0;
    while (Date.now() - t1 < 300_000) {
      await sleep(2000);
      if (psqlIn(ct, db, "select count(*) from pg_stat_wal_receiver where status = 'streaming'") === '1') { streaming = Date.now(); break; }
    }
    const logs = spawnSync('docker', ['logs', '--since', `${Math.ceil((Date.now() - t1) / 1000) + 10}s`, ct], { encoding: 'utf8' });
    const steps = (logs.stdout + logs.stderr).split('\n').filter((l) => /khởi động lỗi|CLONE|sao chép lại|STANDBY|unrecognized|chaos_bogus/.test(l)).slice(0, 6);
    extra.push(`  ${streaming ? '✔' : '✘'} ${ct} ${streaming ? `nhận WAL lại sau ${((streaming - t1) / 1000).toFixed(0)} s (lỗi 2 lần -> sao chép lại toàn bộ)` : 'KHÔNG tự hồi phục sau 300 s'}`);
    for (const l of steps) extra.push(`      ${l.replace(/^.*?\] ?/, '').slice(0, 150)}`);
    extra.push(`STARTFAIL:${ct}:${db}`);
  } else if (kind === 'isolate') {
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
// Bán trùng: tính trên các ghế lần chạy này đụng tới (quyết định đạt / không), kèm số liệu cả bảng để biết
const runSeats = [...new Set(outcomes.map((o) => `'${o.seat}'`))].join(',') || `''`;
const dup = Number(q(primary, `select count(*) from (select seat_id from bookings where seat_id in (${runSeats}) group by seat_id having count(*) > 1) x`));
const dupAll = Number(q(primary, 'select count(*) from (select seat_id from bookings group by seat_id having count(*) > 1) x'));

// Email đúng một lần: mỗi đơn có vé -> đúng một email trong Mailpit, và đã đánh dấu "sent" ở email_deliveries
const sentRows = Number(q(primary, `select count(*) from email_deliveries where status = 'sent' and delivery_key in (${[...have].map((x) => `'${x}'`).join(',') || `''`})`));
const mails = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${EMAIL}`)}&limit=1`).then((r) => r.json()).then((d) => d.messages_count).catch(() => null);

// Bản sao bị huỷ truy vấn (xung đột phát lại WAL) trong lúc chạy
const conflictsAfter = conflicts();
const conflLines = Object.entries(conflictsAfter).map(([ct, [all, snap, lock]]) => {
  const b = conflictsBefore[ct] || [0, 0, 0];
  return `${ct}: ${all - b[0]} (snapshot ${snap - b[1]}, khoá ${lock - b[2]})`;
});

// startfail: dữ liệu bản sao vừa sao chép lại có khớp CSDL chính không
const sf = extra.find((l) => l.startsWith('STARTFAIL:'));
if (sf) {
  extra.splice(extra.indexOf(sf), 1);
  const [, ct, db] = sf.split(':');
  const pr = DBS.find(([d]) => d === db)[1].find((c) => roleOf(c) === 'f');
  const table = db === 'booking_db' ? 'bookings' : 'seats';
  await sleep(3000);
  const a = psqlIn(pr, db, `select count(*) from ${table}`), b = psqlIn(ct, db, `select count(*) from ${table}`);
  extra.push(`  ${a === b ? '✔' : '✘'} số dòng ${table}: CSDL chính ${pr} = ${a}, bản sao ${ct} = ${b}`);
}

console.log(`\nKIỂM LỊCH SỬ · lỗi "${fault}" · ${WORKERS} khách · ${DUR} s · CSDL chính lúc kiểm: ${primary}`);
console.log(`  thanh toán đã báo khách 201 : ${ok.length}`);
console.log(`  ${lost.length ? '✘' : '✔'} trong đó MẤT VÉ           : ${lost.length}${lost.length ? '  ← vé khách đã thấy trên màn hình nhưng không còn trong CSDL' : ''}`);
for (const o of lost.slice(0, 10)) console.log(`      ${o.holdId} · ghế ${o.seat} · trả 201 lúc t=${(o.at / 1000).toFixed(1)}s`);
console.log(`  ${dup ? '✘' : '✔'} ghế có hơn 1 vé            : ${dup}${dupAll !== dup ? `  (cả bảng: ${dupAll}, gồm các lần chạy trước)` : ''}`);
console.log(`  ℹ chưa rõ kết quả (5xx/timeout sau mọi lần thử): ${unknown.length}, trong đó có vé: ${unknown.filter((o) => have.has(o.holdId)).length}`);
const mailOk = mails === null || (mails === have.size && sentRows === have.size);
console.log(`  ${mails === null ? 'ℹ' : mailOk ? '✔' : '✘'} email vé: ${have.size} đơn có vé · ${mails ?? '?'} email trong Mailpit · ${sentRows} đánh dấu đã gửi${mails !== null && mails > have.size ? `  ← ${mails - have.size} EMAIL TRÙNG` : mails !== null && mails < have.size ? `  ← thiếu ${have.size - mails} email (còn trong hàng thử lại?)` : ''}`);
console.log(`  ℹ truy vấn bản sao bị huỷ (pg_stat_database_conflicts): ${conflLines.join(' · ') || 'không có bản sao nào đang chạy'}`);
for (const l of extra) console.log(l);
fs.writeFileSync(path.join(process.cwd(), 'chaos-history.json'), JSON.stringify({ fault, seed: SEED, counts, outcomes, lost, primary, mails, sentRows, conflicts: conflLines, extra }, null, 1));
process.exit(lost.length || dup || !mailOk || extra.some((l) => l.trim().startsWith('✘')) ? 1 : 0);
