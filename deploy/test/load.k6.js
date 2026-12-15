// Đo sức chịu tải bằng k6 (chạy trong Docker: node deploy/cluster.mjs load).
// Mục đích: biết hệ thống giữ ghế được bao nhiêu lượt/giây trước khi bắt đầu cắt tải, để đối chiếu với tốc độ phòng
// chờ cho vào (tự thích nghi theo chỗ trống của ngăn giữ ghế, trần 10 người/giây/gateway).
//
// Các bậc tải nối tiếp nhau, mỗi bậc 20 s với số lượt giữ ghế/giây cố định (constant-arrival-rate: khách mới tới đều
// đặn bất kể hệ thống trả lời nhanh hay chậm — giống người thật, không như vòng lặp "chờ xong mới gửi tiếp").
// Mỗi lượt: chọn ngẫu nhiên một ghế trống -> POST /holds -> có 201 thì DELETE /holds/:id (trả ghế ngay).
// Gọi thẳng 2 gateway (luân phiên), bỏ qua Frontend LB vì LB giới hạn 200 yêu cầu/giây theo IP mà k6 chỉ có 1 IP.
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

const TARGETS = (__ENV.TARGETS || 'http://host.docker.internal:3000,http://host.docker.internal:3100').split(',');
const RATES = (__ENV.RATES || '10,20,40,60,80').split(',').map(Number);
const STEP_S = Number(__ENV.STEP_S || 20);

const holdMs = new Trend('hold_ms', true);
const outcome = new Counter('hold_outcome');

export const options = {
  discardResponseBodies: false,
  scenarios: Object.fromEntries(RATES.map((rate, i) => [`r${rate}`, {
    executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${STEP_S}s`, startTime: `${i * (STEP_S + 5)}s`,
    preAllocatedVUs: Math.max(20, rate * 2), maxVUs: rate * 6, tags: { rate: String(rate) }, gracefulStop: '5s',
  }])),
  // Ngưỡng "luôn đạt" chỉ để k6 tách số liệu theo từng bậc trong bản tổng kết
  thresholds: Object.fromEntries(RATES.flatMap((r) => [
    [`hold_ms{rate:${r}}`, ['p(95)>=0']],
    ...['201', '409', '503', '5xx', 'net'].map((k) => [`hold_outcome{rate:${r},k:${k}}`, ['count>=0']]),
  ])),
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

let seats = [];
let seatsAt = 0;
function freeSeat() {
  if (!seats.length || Date.now() - seatsAt > 5000) {
    const list = http.get(`${TARGETS[0]}/showtimes`, { tags: { name: 'showtimes' } }).json('showtimes') || [];
    const st = list.filter((s) => s.availableSeats > 5).sort((a, b) => b.availableSeats - a.availableSeats).slice(0, 4);
    seats = [];
    for (const s of st) {
      const r = http.get(`${TARGETS[0]}/movies/${s.id}`, { tags: { name: 'movie' } });
      for (const x of r.json('seats') || []) if (x.status === 'available') seats.push([s.id, x.id]);
    }
    seatsAt = Date.now();
  }
  return seats[Math.floor(Math.random() * seats.length)];
}

export default function () {
  const pick = freeSeat();
  if (!pick) return;
  const base = TARGETS[__ITER % TARGETS.length];
  const res = http.post(`${base}/holds`, JSON.stringify({ showtimeId: pick[0], seatIds: [pick[1]], userName: 'k6', email: 'k6@example.com' }),
    { headers: { 'content-type': 'application/json' }, tags: { name: 'hold' }, timeout: '10s' });
  const k = res.status === 0 ? 'net' : res.status === 201 || res.status === 409 || res.status === 503 ? String(res.status) : res.status >= 500 ? '5xx' : String(res.status);
  outcome.add(1, { k });
  holdMs.add(res.timings.duration);
  if (res.status === 201) http.del(`${base}/holds/${res.json('holdId')}`, null, { tags: { name: 'release' } });
}

export function handleSummary(data) {
  const m = data.metrics;
  const n = (r, k) => m[`hold_outcome{rate:${r},k:${k}}`]?.values.count || 0;
  const lines = ['', 'Lượt giữ ghế/giây | gửi  | 201 giữ được | 409 trùng ghế | 503 cắt tải | 5xx khác | lỗi mạng | p50 ms | p95 ms | p99 ms', ''];
  const rows = [];
  for (const r of RATES) {
    const t = m[`hold_ms{rate:${r}}`]?.values || {};
    const total = ['201', '409', '503', '5xx', 'net'].reduce((a, k) => a + n(r, k), 0);
    const pct = (k) => (total ? ((100 * n(r, k)) / total).toFixed(1) + '%' : '-');
    rows.push({ rate: r, total, ok: n(r, '201'), shed: n(r, '503'), err: n(r, '5xx') + n(r, 'net'), p95: t['p(95)'] || 0 });
    lines.push(`${String(r).padStart(17)} | ${String(total).padStart(4)} | ${pct('201').padStart(12)} | ${pct('409').padStart(13)} | ${pct('503').padStart(11)} | ${pct('5xx').padStart(8)} | ${pct('net').padStart(8)} | ${String(Math.round(t['p(50)'] || 0)).padStart(6)} | ${String(Math.round(t['p(95)'] || 0)).padStart(6)} | ${String(Math.round(t['p(99)'] || 0)).padStart(6)}`);
  }
  // Sức chịu: bậc cao nhất mà cắt tải < 5%, lỗi khác < 1% và p95 < 1,5 s (nửa hạn chót gRPC 3 s)
  const ok = rows.filter((x) => x.total && x.shed / x.total < 0.05 && x.err / x.total < 0.01 && x.p95 < 1500);
  const cap = ok.length ? Math.max(...ok.map((x) => x.rate)) : 0;
  const top = Math.max(...RATES);
  lines.push('', !cap
    ? '=> Không bậc nào đạt (p95 < 1,5 s, cắt tải < 5%): máy đang quá tải từ bậc thấp nhất.'
    : cap === top
      ? `=> Mọi bậc đều đạt: sức chịu ÍT NHẤT ${cap} lượt giữ ghế/giây (chưa chạm trần — thử --rates cao hơn).`
      : `=> Sức chịu đo được: khoảng ${cap} lượt giữ ghế/giây (cả 2 gateway) với p95 < 1,5 s, cắt tải < 5%; bậc ${RATES[RATES.indexOf(cap) + 1]}/s đã vượt.`,
    `   Phòng chờ cho vào tối đa 20 người/giây (10/gateway)${cap >= 20 ? ' — thấp hơn sức chịu: người được cho vào không bị cắt tải.' : cap ? ' — cao hơn sức chịu đo được: tốc độ cho vào tự hạ theo chỗ trống của ngăn giữ ghế.' : ''}`, '');
  return { stdout: lines.join('\n') + '\n', '/out/load-summary.json': JSON.stringify({ rows, capacity: cap, at: new Date().toISOString() }, null, 1) };
}
