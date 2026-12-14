export interface RetryOptions {
  maxRetries?: number;
  baseDelay?: number;
  maxDelay?: number;
}

/**
 * Ngân sách thử lại (retry budget, cách của Google SRE): số lần thử lại không được vượt quá ~10% số
 * yêu cầu gốc. Khi dịch vụ phía sau đang quá tải, thử lại vô điều kiện nhân tải lên gấp 2–3 lần
 * đúng lúc nó yếu nhất; ngân sách cắt vòng khuếch đại đó.
 */
class RetryBudget {
  private tokens: number;
  constructor(private readonly ratio = 0.1, private readonly max = 20) {
    this.tokens = max;
  }
  onRequest() {
    this.tokens = Math.min(this.max, this.tokens + this.ratio);
  }
  tryTake(): boolean {
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
const budget = new RetryBudget();

// Chỉ thử lại lỗi "chưa tới được dịch vụ" (503 / mất kết nối). 4xx là lỗi nghiệp vụ, thử lại vô ích;
// 504 là dịch vụ đang chậm, thử lại chỉ làm nó chậm thêm.
export function isRetryable(error: any): boolean {
  if (error?.overload) return false;
  const status = typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
  if (status === undefined) return error?.code === 14 || /ECONNREFUSED|ECONNRESET|UNAVAILABLE/.test(String(error?.message || ''));
  return status === 503;
}

export async function retryWithBackoff<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { maxRetries = 3, baseDelay = 300, maxDelay = 3000 } = options;
  budget.onRequest();
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || !isRetryable(error) || !budget.tryTake()) throw error;
      // Full jitter: chờ ngẫu nhiên trong [0, base·2^n] -> các client không thử lại cùng một nhịp
      const delay = Math.random() * Math.min(baseDelay * 2 ** (attempt - 1), maxDelay);
      console.warn(`[Retry] Lần thử ${attempt}/${maxRetries} thất bại: ${error?.message}. Thử lại sau ${Math.round(delay)} ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
