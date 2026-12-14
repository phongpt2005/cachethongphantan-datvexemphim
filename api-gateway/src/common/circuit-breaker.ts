export enum CircuitState {
  CLOSED = 'CLOSED',
  OPEN = 'OPEN',
  HALF_OPEN = 'HALF_OPEN',
}

/**
 * Circuit breaker 3 trạng thái.
 *  - CLOSED: cho qua; N lỗi hạ tầng LIÊN TIẾP -> OPEN. Lỗi nghiệp vụ (4xx) không tính là dịch vụ hỏng.
 *  - OPEN: từ chối ngay (fail-fast) trong recoveryTimeout.
 *  - HALF_OPEN: mỗi lúc chỉ cho ĐÚNG MỘT yêu cầu thử đi qua, các yêu cầu khác vẫn bị từ chối nhanh.
 *    Thử thành công đủ successThreshold lần -> CLOSED; thử lỗi -> OPEN lại.
 *    (Bản cũ cho mọi yêu cầu cùng lao vào dịch vụ vừa hồi phục — đúng cơn bão vừa làm nó sập.)
 *  - probe (tuỳ chọn): breaker tự gửi yêu cầu thử nhẹ khi hết thời gian chờ, nên mạch tự đóng lại
 *    kể cả khi không có khách nào gửi yêu cầu (không cần "chọc" từ bên ngoài).
 */
export class CircuitBreaker {
  private state: CircuitState = CircuitState.CLOSED;
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private totalRejected = 0;
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly recoveryTimeout: number;
  private readonly successThreshold: number;
  private probeTimer: NodeJS.Timeout | null = null;

  constructor(
    name: string,
    failureThreshold = 5,
    recoveryTimeout = 30000,
    successThreshold = 2,
    private readonly probe?: () => Promise<unknown>,
  ) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.recoveryTimeout = recoveryTimeout;
    this.successThreshold = successThreshold;
    if (probe) {
      this.probeTimer = setInterval(() => this.tick(), 1000);
      this.probeTimer.unref();
    }
  }

  // Hết thời gian chờ thì sang HALF_OPEN; có probe thì tự thử khi chưa có yêu cầu thử nào đang chạy
  private tick() {
    this.maybeHalfOpen();
    if (this.state !== CircuitState.HALF_OPEN || this.trialInFlight || !this.probe) return;
    this.trialInFlight = true;
    this.probe()
      .then(() => this.onSuccess(true), (err) => (CircuitBreaker.isInfrastructureError(err) ? this.onFailure(true) : this.onSuccess(true)))
      .finally(() => { this.trialInFlight = false; });
  }

  private maybeHalfOpen() {
    if (this.state === CircuitState.OPEN && Date.now() - this.openedAt >= this.recoveryTimeout) {
      this.state = CircuitState.HALF_OPEN;
      this.successCount = 0;
      console.log(`[CB:${this.name}] OPEN -> HALF_OPEN (cho đúng 1 yêu cầu thử đi qua)`);
    }
  }

  async execute<T, F = T>(fn: () => Promise<T>, fallback?: () => F | Promise<F>): Promise<T | F> {
    this.maybeHalfOpen();
    let trial = false;
    if (this.state === CircuitState.OPEN || (this.state === CircuitState.HALF_OPEN && this.trialInFlight)) {
      this.totalRejected++;
      if (fallback) return fallback();
      throw new Error(`Circuit breaker [${this.name}] đang ở trạng thái ${this.state}`);
    }
    if (this.state === CircuitState.HALF_OPEN) {
      trial = true;
      this.trialInFlight = true;
    }

    try {
      const result = await fn();
      this.onSuccess(trial);
      return result;
    } catch (error) {
      // Lỗi nghiệp vụ (4xx: ghế đã bán, dữ liệu sai...) và từ chối do quá tải có chủ đích
      // không phải dấu hiệu dịch vụ hỏng -> không đếm
      if (!CircuitBreaker.isInfrastructureError(error)) {
        this.onSuccess(trial);
        throw error;
      }
      this.onFailure(trial);
      if (fallback && this.getState() === CircuitState.OPEN) return fallback();
      throw error;
    } finally {
      if (trial) this.trialInFlight = false;
    }
  }

  private onSuccess(trial: boolean) {
    this.failureCount = 0;
    if (this.state === CircuitState.HALF_OPEN && trial) {
      this.successCount++;
      if (this.successCount >= this.successThreshold) {
        this.state = CircuitState.CLOSED;
        console.log(`[CB:${this.name}] HALF_OPEN -> CLOSED (dịch vụ đã phục hồi)`);
      }
    }
  }

  static isInfrastructureError(error: any): boolean {
    if (error?.overload) return false; // bulkhead từ chối: gateway tự bảo vệ, không phải dịch vụ phía sau hỏng
    const httpStatus = typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
    return httpStatus === undefined || httpStatus >= 500;
  }

  private onFailure(trial: boolean) {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if ((this.state === CircuitState.HALF_OPEN && trial) || (this.state === CircuitState.CLOSED && this.failureCount >= this.failureThreshold)) {
      const from = this.state;
      this.state = CircuitState.OPEN;
      this.openedAt = Date.now();
      console.error(`[CB:${this.name}] ${from} -> OPEN (${from === CircuitState.HALF_OPEN ? 'yêu cầu thử thất bại' : `${this.failureCount} lỗi liên tiếp`})`);
    }
  }

  getState(): CircuitState {
    this.maybeHalfOpen();
    return this.state;
  }

  // Số giây client nên chờ trước khi thử lại (header Retry-After)
  retryAfterSeconds(): number {
    if (this.state !== CircuitState.OPEN) return 1;
    return Math.max(1, Math.ceil((this.recoveryTimeout - (Date.now() - this.openedAt)) / 1000));
  }

  getMetrics() {
    return {
      name: this.name,
      state: this.getState(),
      failureCount: this.failureCount,
      successCount: this.successCount,
      rejected: this.totalRejected,
      lastFailureTime: this.lastFailureTime ? new Date(this.lastFailureTime).toISOString() : null,
    };
  }
}
