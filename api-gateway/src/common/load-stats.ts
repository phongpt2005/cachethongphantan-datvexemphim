/**
 * Đếm tải THẬT đi qua gateway này, theo từng giây (giữ 30 giây). Trang quản trị đọc qua /admin/load để
 * hiện: đang xử lý bao nhiêu yêu cầu/giây, bao nhiêu được trả 200, bao nhiêu bị cắt tải (429/503), bao nhiêu lỗi (504/5xx).
 * Không đếm: /admin, /health, /cluster, /metrics, /lab, /dev, và luồng SSE (/events) vì chúng sống lâu, không phải khách đặt vé.
 */
type Bucket = { total: number; s200: number; s429: number; s503: number; s504: number; s5: number };
const buckets = new Map<number, Bucket>();
let inFlight = 0;

function record(code: number) {
  const t = Math.floor(Date.now() / 1000);
  let b = buckets.get(t);
  if (!b) {
    b = { total: 0, s200: 0, s429: 0, s503: 0, s504: 0, s5: 0 };
    buckets.set(t, b);
  }
  b.total++;
  if (code >= 200 && code < 300) b.s200++;
  else if (code === 429) b.s429++;
  else if (code === 503) b.s503++;
  else if (code === 504) b.s504++;
  else if (code >= 500) b.s5++;
  for (const k of buckets.keys()) if (k < t - 30) buckets.delete(k);
}

export function trackLoad(req: any, res: any, next: () => void) {
  const p: string = req.path || '';
  if (p.startsWith('/admin') || p.startsWith('/health') || p.startsWith('/cluster') || p.startsWith('/lab') || p.startsWith('/dev') || p === '/metrics' || /\/events$/.test(p)) {
    return next();
  }
  inFlight++;
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    inFlight--;
    record(res.statusCode);
  };
  res.on('finish', end);
  res.on('close', end);
  next();
}

// Số liệu của N giây đã xong gần nhất (không tính giây đang đếm dở)
export function loadSnapshot(windowS = 10) {
  const now = Math.floor(Date.now() / 1000);
  const acc: Bucket = { total: 0, s200: 0, s429: 0, s503: 0, s504: 0, s5: 0 };
  for (let k = now - windowS; k < now; k++) {
    const b = buckets.get(k);
    if (!b) continue;
    for (const f of Object.keys(acc) as (keyof Bucket)[]) acc[f] += b[f];
  }
  return { windowS, rps: Math.round(acc.total / windowS), ...acc, inFlight, at: Date.now() };
}
