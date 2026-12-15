import { HttpException, HttpStatus } from '@nestjs/common';

export interface AdaptiveOptions {
  /** Độ trễ mục tiêu: yêu cầu xong nhanh hơn -> nới giới hạn; chậm hơn -> siết. Nên khoảng 1/2 hạn chót. */
  targetMs: number;
  /** Giới hạn sàn: luôn cho ít nhất chừng này yêu cầu chạy (để còn đo được dịch vụ đã khoẻ lại chưa). */
  minLimit?: number;
  /** Hệ số siết khi chậm / quá hạn (AIMD: giảm theo cấp số nhân). */
  backoff?: number;
}

/**
 * Bulkhead (vách ngăn) + cắt tải: giới hạn số yêu cầu GHI đang chạy cùng lúc qua một gateway.
 * Vượt ngưỡng -> trả 503 NGAY kèm Retry-After, thay vì để yêu cầu xếp hàng tới hạn chót rồi 504.
 *  - Khách nhận câu trả lời trong vài ms và tự thử lại sau 1–2 s (trang web có giãn cách ngẫu nhiên).
 *  - Dịch vụ phía sau chỉ nhận lượng việc nó làm kịp -> độ trễ của yêu cầu được nhận vẫn thấp.
 *  - Lỗi này đánh dấu overload: circuit breaker KHÔNG coi là dịch vụ hỏng (không mở mạch oan).
 *
 * Giới hạn TỰ THÍCH NGHI (AIMD, cùng ý tưởng với TCP và thư viện concurrency-limits của Netflix):
 * con số cố định đúng cho máy này lại sai cho máy khác (đo thật: laptop đi vòng host.docker.internal chỉ
 * kịp ~25 vé/s, đi thẳng mạng Docker ~55 vé/s). Mỗi yêu cầu xong:
 *   nhanh hơn targetMs  -> limit += 1/limit   (tăng ~1 sau mỗi "vòng" limit yêu cầu)
 *                          CHỈ KHI vách ngăn đang dùng tới >= 1/2 giới hạn ("app-limited", như RFC 7661 của TCP):
 *                          lúc vắng khách, yêu cầu nào cũng nhanh -> trước đây giới hạn leo lên trần dù chưa từng
 *                          có ngần ấy yêu cầu chạy cùng lúc, rồi đợt mở bán đầu tiên xếp 40+ yêu cầu vào một suất
 *                          (khoá theo suất -> chạy nối tiếp) -> yêu cầu cuối quá hạn chót -> 504 và mở cầu dao oan.
 *   chậm hơn / quá hạn  -> limit *= backoff   (giảm ngay, tối đa một lần mỗi targetMs)
 * Giới hạn luôn nằm trong [minLimit, maxLimit]. Không truyền AdaptiveOptions = giới hạn cố định.
 */
export class Bulkhead {
  private inFlight = 0;
  private rejected = 0;
  private peak = 0;
  private limit: number;
  private lastDecrease = 0;
  private decreases = 0;

  constructor(
    private readonly name: string,
    private readonly maxLimit: number,
    private readonly retryAfterS = 1,
    private readonly adaptive?: AdaptiveOptions,
  ) {
    this.limit = adaptive ? Math.max(adaptive.minLimit ?? 4, Math.min(maxLimit, Math.ceil(maxLimit / 2))) : maxLimit;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inFlight >= Math.floor(this.limit)) {
      this.rejected++;
      const err: any = new HttpException(
        {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          error: 'Overloaded',
          message: 'Đang rất đông khách, hệ thống tự thử lại sau giây lát…',
          retryAfter: this.retryAfterS,
          timestamp: new Date().toISOString(),
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
      err.overload = true;
      throw err;
    }
    this.inFlight++;
    const busy = this.inFlight;
    if (this.inFlight > this.peak) this.peak = this.inFlight;
    const t0 = Date.now();
    let slow = false;
    try {
      return await fn();
    } catch (err) {
      // Quá hạn chót / dịch vụ không trả lời = dấu hiệu quá tải; lỗi nghiệp vụ (409, 400…) thì không
      slow = Bulkhead.isTimeout(err);
      throw err;
    } finally {
      this.inFlight--;
      if (this.adaptive) this.adapt(Date.now() - t0, slow, busy);
    }
  }

  private adapt(ms: number, timedOut: boolean, busy = Infinity) {
    const { targetMs, minLimit = 4, backoff = 0.8 } = this.adaptive!;
    if (timedOut || ms > targetMs) {
      // Một đợt chậm làm nhiều yêu cầu cùng báo chậm: chỉ siết một lần mỗi targetMs
      if (Date.now() - this.lastDecrease >= targetMs) {
        this.limit = Math.max(minLimit, this.limit * backoff);
        this.lastDecrease = Date.now();
        this.decreases++;
      }
    } else if (busy >= this.limit / 2) {
      this.limit = Math.min(this.maxLimit, this.limit + 1 / this.limit);
    }
  }

  static isTimeout(err: any): boolean {
    const status = err?.getStatus?.() ?? err?.status;
    return status === HttpStatus.GATEWAY_TIMEOUT || err?.code === 4 || err?.name === 'TimeoutError';
  }

  getMetrics() {
    return {
      name: this.name,
      limit: Math.floor(this.limit),
      maxLimit: this.maxLimit,
      adaptive: !!this.adaptive,
      inFlight: this.inFlight,
      peak: this.peak,
      rejected: this.rejected,
      decreases: this.decreases,
    };
  }
}
