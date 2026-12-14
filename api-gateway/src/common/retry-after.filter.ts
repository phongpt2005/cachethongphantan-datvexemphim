import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

/**
 * Lỗi 503 do quá tải / mạch mở mang retryAfter trong thân -> đặt thêm header chuẩn Retry-After (giây)
 * để trình duyệt, k6 hay client bất kỳ biết chờ bao lâu thay vì thử lại dồn dập.
 */
@Catch(HttpException)
export class RetryAfterFilter extends BaseExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const body: any = exception.getResponse();
    const retryAfter = body && typeof body === 'object' ? Number(body.retryAfter) : NaN;
    if (retryAfter > 0 && host.getType() === 'http') {
      host.switchToHttp().getResponse().setHeader('Retry-After', String(Math.ceil(retryAfter)));
    }
    super.catch(exception, host);
  }
}
