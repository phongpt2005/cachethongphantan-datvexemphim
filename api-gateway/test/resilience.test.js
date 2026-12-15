// Kiểm thử đơn vị: circuit breaker (HALF_OPEN 1 yêu cầu thử, tự thử để đóng), bulkhead tự thích nghi (AIMD),
// ngân sách thử lại. Chạy trên bản build: npm test  (= tsc rồi node test/resilience.test.js). Mã thoát 1 nếu có FAIL.
const path = require('path');
const dist = path.join(__dirname, '..', 'dist');
const { CircuitBreaker, CircuitState } = require(path.join(dist, 'common/circuit-breaker.js'));
const { Bulkhead } = require(path.join(dist, 'common/bulkhead.js'));
const { retryWithBackoff, isRetryable } = require(path.join(dist, 'common/retry.js'));
const { HttpException } = require('@nestjs/common');

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); if (!cond) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const infra = () => Promise.reject(Object.assign(new Error('UNAVAILABLE'), { code: 14 }));
const http = (s) => Promise.reject(new HttpException({ statusCode: s }, s));
console.log = ((orig) => (...a) => { if (!/^\[CB:|^\[Retry\]/.test(String(a[0]))) orig(...a); })(console.log);
console.warn = () => {}; console.error = ((orig) => (...a) => { if (!/^\[CB:/.test(String(a[0]))) orig(...a); })(console.error);

(async () => {
  // 1. Mở mạch sau 3 lỗi hạ tầng liên tiếp; 4xx không tính
  const cb = new CircuitBreaker('t', 3, 300, 2);
  for (let i = 0; i < 2; i++) await cb.execute(infra).catch(() => {});
  await cb.execute(() => http(409)).catch(() => {});
  ok(cb.getState() === CircuitState.CLOSED, '409 giữa chừng reset bộ đếm, mạch vẫn CLOSED');
  for (let i = 0; i < 3; i++) await cb.execute(infra).catch(() => {});
  ok(cb.getState() === CircuitState.OPEN, '3 lỗi hạ tầng liên tiếp -> OPEN');
  let fb = await cb.execute(() => Promise.resolve('x'), () => 'fallback');
  ok(fb === 'fallback', 'OPEN -> trả fallback, không gọi dịch vụ');

  // 2. HALF_OPEN: chỉ 1 yêu cầu thử đi qua cùng lúc
  await sleep(320);
  let calls = 0;
  const slow = () => { calls++; return sleep(100).then(() => 'ok'); };
  const res = await Promise.all(Array.from({ length: 10 }, () => cb.execute(slow, () => 'rejected')));
  ok(calls === 1, `HALF_OPEN: 10 yêu cầu đồng thời -> chỉ ${calls} tới dịch vụ (mong đợi 1)`);
  ok(res.filter((r) => r === 'rejected').length === 9, '9 yêu cầu còn lại bị từ chối nhanh');
  ok(cb.getState() === CircuitState.HALF_OPEN, 'sau 1 lần thử thành công vẫn HALF_OPEN (cần 2)');
  await cb.execute(slow);
  ok(cb.getState() === CircuitState.CLOSED, 'thử thành công lần 2 -> CLOSED');

  // 3. HALF_OPEN thử lỗi -> OPEN lại
  for (let i = 0; i < 3; i++) await cb.execute(infra).catch(() => {});
  await sleep(320);
  await cb.execute(infra).catch(() => {});
  ok(cb.getState() === CircuitState.OPEN, 'HALF_OPEN thử lỗi -> OPEN lại');
  ok(cb.retryAfterSeconds() >= 1, `Retry-After khi OPEN = ${cb.retryAfterSeconds()} s`);

  // 4. Probe tự đóng mạch khi không có yêu cầu nào
  let probeCalls = 0;
  const cbp = new CircuitBreaker('p', 2, 500, 2, () => { probeCalls++; return http(404); });
  for (let i = 0; i < 2; i++) await cbp.execute(infra).catch(() => {});
  ok(cbp.getState() === CircuitState.OPEN, 'mạch có probe: OPEN');
  await sleep(3800);
  ok(cbp.getState() === CircuitState.CLOSED && probeCalls >= 2, `probe (404 = dịch vụ trả lời) tự đóng mạch sau ${probeCalls} lần thử, không cần khách gửi yêu cầu`);

  // 5. Bulkhead: vượt giới hạn -> 503 overload ngay, breaker không đếm
  const bh = new Bulkhead('w', 5);
  const cb2 = new CircuitBreaker('b', 3, 1000, 2);
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => bh.run(() => cb2.execute(() => sleep(50).then(() => 'ok')))));
  const rejected = results.filter((r) => r.status === 'rejected');
  ok(results.filter((r) => r.status === 'fulfilled').length === 5 && rejected.length === 15, `bulkhead 5: 20 yêu cầu -> 5 chạy, ${rejected.length} bị cắt tải`);
  ok(rejected.every((r) => r.reason.getStatus() === 503 && r.reason.getResponse().retryAfter === 1 && r.reason.overload), 'cắt tải trả 503 + retryAfter 1 + đánh dấu overload');
  ok(cb2.getState() === CircuitState.CLOSED, 'cắt tải không làm breaker mở');
  ok(!CircuitBreaker.isInfrastructureError(rejected[0].reason), 'isInfrastructureError(overload) = false');

  // 6. Retry: chỉ thử lại 503/UNAVAILABLE, không thử lại 504/4xx
  let n = 0;
  await retryWithBackoff(() => { n++; return http(504); }, { maxRetries: 3, baseDelay: 5 }).catch(() => {});
  ok(n === 1, `504 không thử lại (gọi ${n} lần)`);
  n = 0;
  await retryWithBackoff(() => { n++; return http(404); }, { maxRetries: 3, baseDelay: 5 }).catch(() => {});
  ok(n === 1, `404 không thử lại (gọi ${n} lần)`);
  n = 0;
  await retryWithBackoff(() => { n++; return n < 3 ? http(503) : Promise.resolve('ok'); }, { maxRetries: 3, baseDelay: 5 });
  ok(n === 3, `503 được thử lại tới khi thành công (gọi ${n} lần)`);
  ok(isRetryable(Object.assign(new Error('x'), { code: 14 })), 'lỗi gRPC UNAVAILABLE (14) được thử lại');

  // 7. Ngân sách thử lại: lỗi 503 kéo dài -> số lần thử lại <= ~10% + 20 token ban đầu
  let total = 0;
  for (let i = 0; i < 300; i++) await retryWithBackoff(() => { total++; return http(503); }, { maxRetries: 3, baseDelay: 0 }).catch(() => {});
  const retries = total - 300;
  ok(retries <= 20 + 30 + 2, `300 yêu cầu lỗi 503 liên tục -> ${retries} lần thử lại (không có ngân sách sẽ là 600)`);

  // Giới hạn tự thích nghi: dịch vụ chậm (300 ms > mục tiêu 100 ms) -> siết; nhanh lại (5 ms) -> nới dần
  {
    const ab = new Bulkhead('a', 40, 1, { targetMs: 100, minLimit: 4 });
    const start = ab.getMetrics().limit;
    const slow = () => new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 6; i++) await Promise.allSettled(Array.from({ length: 50 }, () => ab.run(slow)));
    const afterSlow = ab.getMetrics();
    ok(afterSlow.limit < start && afterSlow.limit >= 4, `dịch vụ chậm: giới hạn ${start} -> ${afterSlow.limit} (sàn 4), đã siết ${afterSlow.decreases} lần`);
    const fast = () => new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 60; i++) await Promise.allSettled(Array.from({ length: 50 }, () => ab.run(fast)));
    const afterFast = ab.getMetrics();
    ok(afterFast.limit > afterSlow.limit && afterFast.limit <= 40, `dịch vụ nhanh lại: giới hạn ${afterSlow.limit} -> ${afterFast.limit} (trần 40)`);
    const { HttpException: HE } = require('@nestjs/common');
    const ab2 = new Bulkhead('b', 40, 1, { targetMs: 1000, minLimit: 4 });
    const l0 = ab2.getMetrics().limit;
    await ab2.run(() => Promise.reject(new HE('timeout', 504))).catch(() => {});
    ok(ab2.getMetrics().limit < l0, `504 (quá hạn) dù trả nhanh vẫn siết giới hạn: ${l0} -> ${ab2.getMetrics().limit}`);
    const l1 = ab2.getMetrics().limit;
    await new Promise((r) => setTimeout(r, 1100));
    await ab2.run(() => Promise.reject(new HE('conflict', 409))).catch(() => {});
    ok(ab2.getMetrics().limit >= l1, `409 (lỗi nghiệp vụ) không siết giới hạn: ${l1} -> ${ab2.getMetrics().limit}`);
    // Vắng khách (mỗi lúc 1 yêu cầu, rất nhanh) không được làm giới hạn leo lên trần: đợt đông khách đầu tiên
    // phải gặp giới hạn đã đo được, không phải con số phình ra lúc rảnh
    const ab3 = new Bulkhead('c', 48, 1, { targetMs: 750, minLimit: 4 });
    const q0 = ab3.getMetrics().limit;
    for (let i = 0; i < 500; i++) await ab3.run(() => Promise.resolve('ok'));
    ok(ab3.getMetrics().limit === q0, `500 yêu cầu lẻ tẻ lúc vắng khách: giới hạn giữ nguyên ${q0} -> ${ab3.getMetrics().limit} (không phình lên trần 48)`);
  }

  console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ PASS');
  process.exit(fails ? 1 : 0);
})();
