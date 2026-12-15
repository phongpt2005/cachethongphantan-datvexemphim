import type { Request, Response, NextFunction } from 'express';

/**
 * Số liệu dạng Prometheus (text exposition 0.0.4), tự viết vì chỉ cần counter + histogram:
 *   http_requests_total{route,method,status}  ·  http_request_duration_seconds{route} (histogram)
 * route = mẫu đường dẫn của Nest (/holds/:holdId/confirm), không phải đường dẫn thật -> số nhãn không phình theo mã đơn.
 */
const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 1.5, 2.5, 5];
const counts = new Map<string, number>();
const hist = new Map<string, { b: number[]; sum: number; n: number }>();

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/metrics') return next();
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const s = Number(process.hrtime.bigint() - t0) / 1e9;
    // Static / không khớp route nào -> gộp chung, tránh nhãn vô hạn
    const route = (req as any).route?.path ? `${req.baseUrl || ''}${(req as any).route.path}` : 'other';
    const key = `route="${esc(route)}",method="${req.method}",status="${res.statusCode}"`;
    counts.set(key, (counts.get(key) || 0) + 1);
    let h = hist.get(route);
    if (!h) hist.set(route, (h = { b: BUCKETS.map(() => 0), sum: 0, n: 0 }));
    BUCKETS.forEach((le, i) => { if (s <= le) h!.b[i]++; });
    h.sum += s;
    h.n++;
  });
  next();
}

export function renderHttpMetrics(labels: string): string {
  const lines = ['# HELP http_requests_total Số yêu cầu HTTP theo route và mã trả về', '# TYPE http_requests_total counter'];
  for (const [k, v] of counts) lines.push(`http_requests_total{${labels},${k}} ${v}`);
  lines.push('# HELP http_request_duration_seconds Thời gian xử lý yêu cầu HTTP', '# TYPE http_request_duration_seconds histogram');
  for (const [route, h] of hist) {
    const r = `${labels},route="${esc(route)}"`;
    BUCKETS.forEach((le, i) => lines.push(`http_request_duration_seconds_bucket{${r},le="${le}"} ${h.b[i]}`));
    lines.push(`http_request_duration_seconds_bucket{${r},le="+Inf"} ${h.n}`);
    lines.push(`http_request_duration_seconds_sum{${r}} ${h.sum.toFixed(6)}`);
    lines.push(`http_request_duration_seconds_count{${r}} ${h.n}`);
  }
  return lines.join('\n');
}

export const gauge = (name: string, help: string, rows: [string, number][]) =>
  [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...rows.map(([l, v]) => `${name}{${l}} ${v}`)].join('\n');
export const counter = (name: string, help: string, rows: [string, number][]) =>
  [`# HELP ${name} ${help}`, `# TYPE ${name} counter`, ...rows.map(([l, v]) => `${name}{${l}} ${v}`)].join('\n');
