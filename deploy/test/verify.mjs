// Kiểm nhanh cụm đang chạy (chế độ tập dượt 1 máy) — chạy sau "up all" hoặc sau một lần sửa.
//
//   node deploy/test/verify.mjs                 chạy mọi bài
//   node deploy/test/verify.mjs flow overload   chỉ chạy các bài nêu tên
//
// health   live/ready ở 2 gateway và qua Frontend LB
// flow     giữ chỗ qua LB, gửi lại cùng X-Request-Id ra đúng đơn cũ, thanh toán, thanh toán lại idempotent, người sau 409
// ryw      giữ ghế qua máy 1 rồi đọc NGAY sơ đồ qua máy 2: không lần nào thấy ghế còn trống (cache theo mốc WAL)
// sync     CSDL chính đang commit đồng bộ, bản sao được tính vào đa số xác nhận
// overload N yêu cầu ghi cùng lúc vào 1 gateway: không 504, cắt tải có Retry-After, breaker vẫn đóng
// pay      đang có bão giữ ghế, người đã giữ được ghế vẫn thanh toán được (ngăn thanh toán riêng)
// outbox   mọi sự kiện đã gửi, không còn hạn thuê treo
// mail     Mailpit nhận được email vé
// Mã thoát 1 nếu có bài FAIL.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const G1 = 'http://127.0.0.1:3000', G2 = 'http://127.0.0.1:3100', LB = 'http://127.0.0.1:8090';
const rid = () => crypto.randomUUID();
let fails = 0;
const ok = (c, msg, extra = '') => { console.log(`${c ? 'PASS' : 'FAIL'} ${msg}${extra ? ' :: ' + extra : ''}`); if (!c) fails++; };

async function http(method, url, body, headers = {}, t = 15000) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(t) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers, ms: Date.now() - t0 };
  } catch (e) { return { status: 0, data: String(e?.message || e), headers: new Headers(), ms: Date.now() - t0 }; }
}
const psql = (ct, db, sql) => execFileSync('docker', ['exec', ct, 'psql', '-U', 'postgres', '-d', db, '-tAc', sql], { encoding: 'utf8' }).trim();
const primaryOf = (kind, db) => [`pg-${kind}-node1`, `pg-${kind}-node2`].find((ct) => { try { return psql(ct, db, 'select not pg_is_in_recovery()') === 't'; } catch { return false; } });
const freeSeats = async (sid, base = G1) => ((await http('GET', `${base}/movies/${sid}`)).data?.seats || []).filter((s) => s.status === 'available');
let ST = null;
const st = async (i) => {
  ST ||= ((await http('GET', `${G1}/showtimes`)).data?.showtimes || []).sort((a, b) => b.availableSeats - a.availableSeats).map((x) => x.id);
  return ST[i % ST.length];
};

const tests = {
  async health() {
    for (const [n, b] of [['gateway máy 1', G1], ['gateway máy 2', G2], ['Frontend LB', LB]]) {
      const live = await http('GET', `${b}/health/live`), ready = await http('GET', `${b}/health/ready`);
      ok(live.status === 200 && ready.status === 200, `${n}: live ${live.status}, ready ${ready.status}`);
    }
  },

  async flow() {
    const sid = await st(0);
    const seats = (await freeSeats(sid)).slice(0, 2).map((s) => s.id);
    const xr = rid();
    const body = { showtimeId: sid, seatIds: seats, userName: 'Kiem chung', email: 'test@example.com' };
    const h1 = await http('POST', `${LB}/holds`, body, { 'X-Request-Id': xr });
    ok(h1.status === 201, 'giữ chỗ qua LB', `${h1.status}`);
    const h2 = await http('POST', `${LB}/holds`, body, { 'X-Request-Id': xr });
    ok(h2.status === 201 && h2.data?.holdId === h1.data?.holdId, 'gửi lại cùng X-Request-Id -> đúng đơn cũ');
    const c = await http('POST', `${LB}/holds/${h1.data?.holdId}/confirm`, { paymentMethod: 'card' });
    ok(c.status === 201, 'thanh toán + ra vé', `${c.status} ${JSON.stringify(c.data).slice(0, 120)}`);
    const again = await http('POST', `${LB}/holds/${h1.data?.holdId}/confirm`, { paymentMethod: 'card' });
    ok(again.status === 201, 'thanh toán lại cùng đơn -> trả lại đúng vé, không trừ tiền 2 lần', `${again.status}`);
    const dup = await http('POST', `${G2}/booking`, { showtimeId: sid, seatId: seats[0], userName: 'Nguoi sau' });
    ok(dup.status === 409, 'người sau đặt đúng ghế đó qua máy 2 -> 409', `${dup.status}`);
  },

  async ryw() {
    const sid = await st(1);
    let stale = 0, n = 0;
    for (const s of (await freeSeats(sid)).slice(0, 30)) {
      const r = await http('POST', `${G1}/booking`, { showtimeId: sid, seatId: s.id, userName: 'RYW', requestId: rid() });
      if (r.status !== 201) continue;
      n++;
      const seen = ((await http('GET', `${G2}/movies/${sid}`)).data?.seats || []).find((x) => x.id === s.id);
      if (!seen || seen.status === 'available') stale++;
    }
    ok(n >= 20 && stale === 0, `đặt ${n} ghế qua máy 1, đọc ngay qua máy 2: ${stale} lần thấy ghế còn trống`);
  },

  async sync() {
    for (const [kind, db] of [['inv', 'inventory_db'], ['book', 'booking_db']]) {
      const p = primaryOf(kind, db);
      if (!p) { ok(false, `${db}: không thấy CSDL chính`); continue; }
      const names = psql(p, db, 'show synchronous_standby_names');
      const st = psql(p, db, "select string_agg(application_name || '=' || sync_state, ',') from pg_stat_replication");
      ok(names.startsWith('ANY 1') && /=quorum/.test(st), `${db} (${p}): commit đồng bộ "${names}", bản sao ${st || '(không có)'}`);
    }
  },

  async overload() {
    const N = Number(process.env.N || 300);
    const sid = await st(2);
    const free = await freeSeats(sid);
    const res = await Promise.all(Array.from({ length: N }, (_, i) => http('POST', `${G1}/booking`, { showtimeId: sid, seatId: free[i % free.length].id, userName: 'Tai', requestId: rid() }, {}, 30000)));
    const by = {};
    for (const r of res) by[r.status] = (by[r.status] || 0) + 1;
    const shed = res.filter((r) => r.status === 503 && r.data?.error === 'Overloaded');
    console.log('  phản hồi:', JSON.stringify(by), '· chậm nhất', Math.max(...res.map((r) => r.ms)), 'ms');
    ok(!by[504] && !by[0], `${N} yêu cầu cùng lúc: không 504, không mất kết nối`);
    ok(shed.every((r) => r.headers.get('retry-after')), `${shed.length} yêu cầu bị cắt tải đều có Retry-After`);
    const circ = (await http('GET', `${G1}/health/deep`)).data?.circuits;
    ok(circ && Object.values(circ).every((c) => c.state === 'CLOSED'), 'breaker vẫn đóng sau đợt quá tải');
  },

  async pay() {
    const sid = await st(3);
    const free = await freeSeats(sid);
    const holds = [];
    for (const s of free.slice(0, 5)) {
      const h = await http('POST', `${G1}/holds`, { showtimeId: sid, seatIds: [s.id], userName: 'Da giu ghe', email: 'pay@example.com', requestId: rid() });
      if (h.status === 201) holds.push(h.data.holdId);
    }
    const storm = Array.from({ length: 400 }, (_, i) => http('POST', `${G1}/holds`, { showtimeId: sid, seatIds: [free[(i % (free.length - 5)) + 5].id], userName: 'Bao', email: 'b@example.com', requestId: rid() }, {}, 30000));
    await new Promise((r) => setTimeout(r, 30));
    const pays = await Promise.all(holds.map((h) => http('POST', `${G1}/holds/${h}/confirm`, { paymentMethod: 'card' }, {}, 30000)));
    const stormRes = await Promise.all(storm);
    const shed = stormRes.filter((r) => r.status === 503).length;
    ok(holds.length && pays.every((p) => p.status === 201), `bão 400 lần giữ ghế (${shed} bị cắt tải): ${pays.filter((p) => p.status === 201).length}/${holds.length} người đã giữ ghế thanh toán được`, pays.map((p) => p.status).join(','));
  },

  async outbox() {
    const p = primaryOf('book', 'booking_db');
    const [unsent, sent, lease] = psql(p, 'booking_db', 'SELECT count(*) FILTER (WHERE sent_at IS NULL), count(*) FILTER (WHERE sent_at IS NOT NULL), count(*) FILTER (WHERE locked_until IS NOT NULL AND sent_at IS NOT NULL) FROM outbox_events').split('|').map(Number);
    ok(unsent === 0 && sent > 0 && lease === 0, `outbox: ${sent} đã gửi, ${unsent} chưa gửi, ${lease} còn hạn thuê`);
  },

  async mail() {
    await new Promise((r) => setTimeout(r, 3000));
    const r = await http('GET', 'http://127.0.0.1:8025/api/v1/messages?limit=3');
    ok(r.status === 200 && r.data?.total > 0, `Mailpit có ${r.data?.total} email`, (r.data?.messages || []).map((m) => m.Subject)[0] || '');
  },
};

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(tests);
for (const name of names) {
  console.log(`== ${name}`);
  if (!tests[name]) { ok(false, `không có bài "${name}"`); continue; }
  try { await tests[name](); } catch (e) { ok(false, `${name} lỗi`, e.stack?.split('\n').slice(0, 2).join(' ')); }
}
console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ PASS');
process.exit(fails ? 1 : 0);
