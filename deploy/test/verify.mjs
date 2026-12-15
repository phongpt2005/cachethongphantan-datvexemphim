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
// roles    dịch vụ kết nối CSDL bằng người dùng riêng (không phải postgres), notify_app không đọc được bảng đơn, có lịch sử migration
// dedupe   phát lại một sự kiện đã gửi -> không có email thứ hai (chống trùng nằm trong booking_db, không còn ở Redis)
// sse      đặt ghế qua máy 1 -> trình duyệt đang mở suất đó ở máy 2 nhận sự kiện "seats" (qua RabbitMQ)
// queue    phòng chờ ảo: không vé -> 428, vé giả -> 428, vào hàng -> được cho vào -> giữ ghế 201
// metrics  /metrics của 2 gateway và 2 pg-router đúng định dạng Prometheus
// opening  phòng chờ có giờ mở bán: trước giờ -> 428 "chưa tới giờ", vị trí đẩy qua SSE mỗi giây, qua giờ -> giữ ghế 201
// soldout  suất hết ghế trống đang bật phòng chờ -> người trong hàng nhận soldOut + suất khác còn ghế (bỏ qua nếu không có suất hết ghế)
// fence    đặt thẳng với requestId đã bị bù trừ huỷ (hàng rào "aborted") -> 503, không ra vé, ghế vẫn trống
// obs      (nếu đang bật obs) 13 đích Prometheus UP, luật cảnh báo hợp lệ, Alertmanager sống
// proto    buf breaking: shared/protos tương thích với commit HEAD
// Mã thoát 1 nếu có bài FAIL.
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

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
// Thử lại khi đọc hụt (gateway vừa khởi động lại / cầu dao đang thử): danh sách rỗng làm bài sau đó lỗi oan
const freeSeats = async (sid, base = G1) => {
  for (let i = 0; ; i++) {
    const seats = ((await http('GET', `${base}/movies/${sid}`)).data?.seats || []).filter((s) => s.status === 'available');
    if (seats.length || i >= 4) return seats;
    await new Promise((r) => setTimeout(r, 1000));
  }
};
let ST = null;
const st = async (i) => {
  ST ||= ((await http('GET', `${G1}/showtimes`)).data?.showtimes || []).sort((a, b) => b.availableSeats - a.availableSeats).map((x) => x.id);
  return ST[i % ST.length];
};

const ADMIN = (() => { try { return fs.readFileSync(new URL('../cluster.env', import.meta.url), 'utf8').match(/^ADMIN_TOKEN=(.*)$/m)?.[1].trim(); } catch { return ''; } })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    const byS = {}; for (const r of stormRes) { const k = r.status + (r.status >= 500 ? ':' + (r.data?.error || '') : ''); byS[k] = (byS[k] || 0) + 1; }
    console.log('  bão:', JSON.stringify(byS));
    pays.filter((p) => p.status !== 201).forEach((p) => console.log('  thanh toán lỗi:', p.status, JSON.stringify(p.data).slice(0, 200)));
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

Object.assign(tests, {
  async roles() {
    for (const [kind, db, users] of [['inv', 'inventory_db', ['inventory_app']], ['book', 'booking_db', ['booking_app', 'notify_app']]]) {
      const p = primaryOf(kind, db);
      const seen = psql(p, db, "select string_agg(distinct usename, ',' order by usename) from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()");
      ok(users.every((u) => seen.split(',').includes(u)) && !seen.split(',').includes('postgres'), `${db}: dịch vụ kết nối bằng ${seen}`);
      const mig = psql(p, db, 'select count(*) from migrations');
      ok(Number(mig) >= 1, `${db}: ${mig} migration đã chạy (bảng migrations)`);
    }
    const p = primaryOf('book', 'booking_db');
    let denied = false;
    try { execFileSync('docker', ['exec', p, 'psql', '-U', 'notify_app', '-d', 'booking_db', '-tAc', 'select count(*) from bookings'], { stdio: 'pipe' }); } catch (e) { denied = /permission denied/.test(String(e.stderr)); }
    ok(denied, 'notify_app đọc bảng bookings -> permission denied');
  },

  async dedupe() {
    const p = primaryOf('book', 'booking_db');
    const before = (await http('GET', 'http://127.0.0.1:8025/api/v1/messages?limit=1')).data?.total;
    const id = psql(p, 'booking_db', "select id from outbox_events where sent_at is not null order by created_at desc limit 1");
    psql(p, 'booking_db', `update outbox_events set sent_at = null, locked_until = null where id = '${id}'`);
    let resent = false;
    for (let i = 0; i < 20 && !resent; i++) { await sleep(500); resent = psql(p, 'booking_db', `select sent_at is not null from outbox_events where id = '${id}'`) === 't'; }
    await sleep(4000);
    const after = (await http('GET', 'http://127.0.0.1:8025/api/v1/messages?limit=1')).data?.total;
    ok(resent && after === before, `phát lại sự kiện ${id}: outbox gửi lại ${resent ? 'có' : 'KHÔNG'}, email ${before} -> ${after}`);
  },

  async sse() {
    const sid = await st(5);
    const ac = new AbortController();
    let readyAt = 0;
    const evt = new Promise((resolve) => {
      fetch(`${G2}/showtimes/${sid}/events`, { signal: ac.signal }).then(async (res) => {
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          buf += dec.decode(chunk);
          if (!readyAt && /event: ready/.test(buf)) {
            readyAt = Date.now();
            // Ngay sau bài pay, gateway có thể còn cắt tải: thử lại tới khi đặt được (chỉ đặt thành công mới phát sự kiện)
            for (let i = 0; i < 10; i++) {
              const seat = (await freeSeats(sid))[0];
              const r = await http('POST', `${G1}/booking`, { showtimeId: sid, seatId: seat.id, userName: 'SSE', requestId: rid() });
              if (r.status === 201) break;
              await sleep(1000);
            }
          }
          if (readyAt && /event: seats/.test(buf)) return resolve(Date.now() - readyAt);
        }
      }).catch(() => resolve(-1));
    });
    const ms = await Promise.race([evt, sleep(20000).then(() => -1)]);
    ac.abort();
    ok(readyAt && ms > 0, `SSE ở máy 2 sẵn sàng; đặt ghế qua máy 1 -> nhận "seats" sau ${ms} ms (gồm cả lời gọi đặt ghế)`);
  },

  async queue() {
    const sid = await st(6);
    try { await this['_queue'](sid); } finally { await http('POST', `${G1}/admin/queue/${sid}`, { active: false }, { 'x-admin-token': ADMIN }); }
  },

  async _queue(sid) {
    const adm = { 'x-admin-token': ADMIN };
    const on = await http('POST', `${G1}/admin/queue/${sid}`, { active: true }, adm);
    ok(on.status === 201 && on.data?.active, `bật phòng chờ suất ${sid}`, `${on.status}`);
    const seat = (await freeSeats(sid))[0];
    const body = { showtimeId: sid, seatIds: [seat.id], userName: 'Hang cho', email: 'q@example.com', requestId: rid() };
    // Gateway kia biết suất vừa bật hàng sau ~2 s (danh sách làm mới mỗi 2 s, chậm hơn khi CSDL bận). Thăm dò bằng
    // requestId riêng mỗi lần: một lần lọt qua (201) thì nhả ngay để không giữ ghế của bài sau.
    let noTicket, t0g = Date.now();
    for (let i = 0; i < 16; i++) {
      noTicket = await http('POST', `${G2}/holds`, { ...body, requestId: rid() });
      if (noTicket.status === 428) break;
      if (noTicket.data?.holdId) await http('DELETE', `${G2}/holds/${noTicket.data.holdId}`);
      await sleep(500);
    }
    ok(noTicket.status === 428, `giữ ghế không có vé xếp hàng -> 428 (máy 2 biết suất bật hàng sau ${Date.now() - t0g} ms)`, `${noTicket.status}`);
    const forged = await http('POST', `${G2}/holds`, body, { 'X-Queue-Ticket': `${sid}.${on.data?.epoch}.1.9999999999.AAAAAAAAAAAAAAAAAAAAAA` });
    ok(forged.status === 428, 'vé xếp hàng tự chế (sai chữ ký) -> 428', `${forged.status}`);
    const j = await http('POST', `${G1}/queue/${sid}/join`);
    ok(j.status === 200 && j.data?.ticket, `vào hàng qua máy 1: số ${j.data?.seq}, trước còn ${j.data?.ahead}`);
    let st2 = null;
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      st2 = await http('GET', `${G2}/queue/${sid}/status`, null, { 'X-Queue-Ticket': j.data?.ticket });
      if (st2.data?.admitted) break;
      await sleep(500);
    }
    ok(st2?.data?.admitted, `vé ký ở máy 1 được máy 2 công nhận, tới lượt sau ${Date.now() - t0} ms`);
    const h = await http('POST', `${G2}/holds`, body, { 'X-Queue-Ticket': j.data?.ticket });
    ok(h.status === 201, 'tới lượt -> giữ ghế 201', `${h.status}`);
    if (h.data?.holdId) await http('DELETE', `${G2}/holds/${h.data.holdId}`);
    const off = await http('POST', `${G1}/admin/queue/${sid}`, { active: false }, adm);
    ok(off.status === 201 && !off.data?.active, 'tắt phòng chờ');
  },

  async opening() {
    const sid = await st(7);
    try { await this['_opening'](sid); } finally { await http('POST', `${G1}/admin/queue/${sid}`, { active: false }, { 'x-admin-token': ADMIN }); }
  },

  async _opening(sid) {
    const adm = { 'x-admin-token': ADMIN };
    const on = await http('POST', `${G1}/admin/queue/${sid}`, { active: true, opensInSeconds: 6 }, adm);
    ok(on.status === 201 && on.data?.opensAt, `bật phòng chờ suất ${sid}, mở bán lúc ${on.data?.opensAt}`);
    const j = await http('POST', `${G2}/queue/${sid}/join`);
    ok(j.data?.ticket && j.data.opensInSeconds > 0 && !j.data.admitted, `vào hàng trước giờ mở bán: số ${j.data?.seq}, còn ${j.data?.opensInSeconds} s`);
    const seat = (await freeSeats(sid))[0];
    const body = { showtimeId: sid, seatIds: [seat.id], userName: 'Mo ban', email: 'open@example.com', requestId: rid() };
    const early = await http('POST', `${G1}/holds`, body, { 'X-Queue-Ticket': j.data?.ticket });
    ok(early.status === 428 && /giờ mở bán/.test(early.data?.message || ''), 'giữ ghế trước giờ mở bán -> 428 "chưa tới giờ"', `${early.status} ${early.data?.message}`);
    // Vị trí đẩy qua SSE (cùng đường với trang web), đọc tới khi tới lượt
    const ac = new AbortController();
    const events = [];
    const res = await fetch(`${G1}/queue/${sid}/events?ticket=${encodeURIComponent(j.data?.ticket)}`, { signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      const { value, done } = await Promise.race([reader.read(), sleep(2000).then(() => ({ value: null, done: false }))]);
      if (done) break;
      if (value) buf += dec.decode(value, { stream: true });
      for (const m of buf.matchAll(/event: position\ndata: (.*)\n\n/g)) events.push(JSON.parse(m[1]));
      buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      if (events.at(-1)?.admitted) break;
    }
    ac.abort();
    const last = events.at(-1);
    ok(events.length >= 3 && last?.admitted, `SSE đẩy ${events.length} sự kiện vị trí (đếm ngược ${events[0]?.opensInSeconds} s -> 0), tới lượt sau ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const h = await http('POST', `${G1}/holds`, body, { 'X-Queue-Ticket': j.data?.ticket });
    ok(h.status === 201, 'qua giờ mở bán -> giữ ghế 201', `${h.status}`);
    if (h.data?.holdId) await http('DELETE', `${G1}/holds/${h.data.holdId}`);
    await http('POST', `${G1}/admin/queue/${sid}`, { active: false }, adm);
  },

  async soldout() {
    const all = (await http('GET', `${G1}/showtimes`)).data?.showtimes || [];
    const full = all.find((x) => x.availableSeats === 0);
    if (!full) { console.log('SKIP không có suất nào hết ghế trống (cụm mới dựng) — chạy lại sau vài lần chaos'); return; }
    const adm = { 'x-admin-token': ADMIN };
    await http('POST', `${G1}/admin/queue/${full.id}`, { active: true }, adm);
    const j = await http('POST', `${G1}/queue/${full.id}/join`);
    let q = null;
    for (let i = 0; i < 10; i++) { // gateway đọc số ghế trống 3 s/lần cho các suất đang bật hàng
      q = (await http('GET', `${G1}/queue/${full.id}/status`, null, { 'X-Queue-Ticket': j.data?.ticket })).data;
      if (q?.soldOut) break;
      await sleep(700);
    }
    const alt = q?.alternatives || [];
    ok(q?.soldOut && alt.every((a) => a.availableSeats > 0 && a.id !== full.id), `suất ${full.id} (${full.movieName}) hết ghế -> người trong hàng được báo, kèm ${alt.length} suất khác còn ghế`, alt.map((a) => `${a.id}:${a.availableSeats}`).join(' '));
    await http('POST', `${G1}/admin/queue/${full.id}`, { active: false }, adm);
  },

  async fence() {
    // Mô phỏng đúng tình huống chaos đã lộ: lần bù trừ (nhả ghế) của một requestId đã thắng hàng rào "aborted";
    // lần gửi lại cùng requestId sau đó KHÔNG được ghi vé (ghế có thể đã về tay người khác).
    const sid = await st(8);
    const seat = (await freeSeats(sid))[0];
    const R = rid();
    const db = primaryOf('book', 'booking_db');
    psql(db, 'booking_db', `INSERT INTO request_fences (request_id, state) VALUES ('${R}', 'aborted')`);
    const b = await http('POST', `${LB}/booking`, { showtimeId: sid, seatIds: [seat.id], userName: 'Fence', requestId: R });
    const tickets = Number(psql(db, 'booking_db', `SELECT count(*) FROM bookings WHERE request_id = '${R}'`));
    await sleep(500);
    const still = (await freeSeats(sid)).some((x) => x.id === seat.id);
    ok(b.status === 503 && tickets === 0 && still, `requestId đã bị huỷ -> ${b.status}, ${tickets} vé, ghế ${seat.seatCode} ${still ? 'vẫn trống' : 'KHÔNG còn trống'}`, String(b.data?.message || ''));
    const R2 = rid();
    const ok2 = await http('POST', `${LB}/booking`, { showtimeId: sid, seatIds: [seat.id], userName: 'Fence', requestId: R2 });
    const st2 = psql(db, 'booking_db', `SELECT state FROM request_fences WHERE request_id = '${R2}'`);
    ok(ok2.status === 201 && st2 === 'committed', `requestId mới -> 201, hàng rào ghi "${st2}" cùng giao dịch với vé`);
  },

  async obs() {
    const am = await http('GET', 'http://127.0.0.1:9093/-/healthy', null, {}, 2000);
    if (am.status !== 200) { console.log('SKIP obs chưa bật (node deploy/cluster.mjs obs on)'); return; }
    const t = (await http('GET', 'http://127.0.0.1:9090/api/v1/targets')).data?.data?.activeTargets || [];
    const down = t.filter((x) => x.health !== 'up').map((x) => x.labels.instance);
    ok(t.length >= 13 && !down.length, `Prometheus: ${t.length - down.length}/${t.length} đích UP`, down.join(', '));
    const rules = ((await http('GET', 'http://127.0.0.1:9090/api/v1/rules')).data?.data?.groups || []).flatMap((g) => g.rules);
    const bad = rules.filter((r) => r.health !== 'ok').map((r) => r.name);
    ok(rules.length >= 8 && !bad.length, `${rules.length} luật cảnh báo hợp lệ, đang bật: ${rules.filter((r) => r.state === 'firing').map((r) => r.name).join(', ') || 'không'}`, bad.join(', '));
  },

  async proto() {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./proto-check.mjs', import.meta.url))], { encoding: 'utf8' });
    ok(r.status === 0, 'buf breaking: proto tương thích với HEAD', (r.stdout + r.stderr).trim().split('\n').slice(0, 2).join(' | '));
  },

  async metrics() {
    for (const [n, url, must] of [
      ['gateway máy 1', `${G1}/metrics`, ['http_requests_total{', 'gateway_bulkhead_limit{', 'http_request_duration_seconds_bucket{']],
      ['gateway máy 2', `${G2}/metrics`, ['http_requests_total{', 'gateway_circuit_state{']],
      ['pg-router máy 1', 'http://127.0.0.1:8008/metrics', ['pgrouter_has_primary{', 'pgrouter_quorum_ok{']],
      ['pg-router máy 2', 'http://127.0.0.1:8018/metrics', ['pgrouter_has_primary{', 'pgrouter_primary_node{']],
    ]) {
      const r = await http('GET', url);
      const text = String(r.data);
      const bad = text.split('\n').filter((l) => l && !l.startsWith('#') && !/^[a-zA-Z_:][\w:]*(\{.*\})? -?[\d.e+-]+$/.test(l));
      ok(r.status === 200 && must.every((m) => text.includes(m)) && !bad.length, `${n}: /metrics ${text.split('\n').length} dòng`, bad.slice(0, 2).join(' | '));
    }
  },
});

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(tests).filter((n) => !n.startsWith('_'));
for (const name of names) {
  console.log(`== ${name}`);
  if (!tests[name]) { ok(false, `không có bài "${name}"`); continue; }
  try { await tests[name](); } catch (e) { ok(false, `${name} lỗi`, e.stack?.split('\n').slice(0, 2).join(' ')); }
}
console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ PASS');
process.exit(fails ? 1 : 0);
