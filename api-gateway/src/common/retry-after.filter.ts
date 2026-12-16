import { ArgumentsHost, Catch, HttpException, HttpStatus } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

/**
 * Lỗi 503 do quá tải / mạch mở mang retryAfter trong thân -> đặt thêm header chuẩn Retry-After (giây)
 * để trình duyệt, k6 hay client bất kỳ biết chờ bao lâu thay vì thử lại dồn dập.
 *
 * Cắt tải (bulkhead) đi qua Frontend LB được trả bằng 429 thay vì 503: nginx coi 503 là "gateway hỏng" và loại cả
 * gateway khỏi danh sách trong 10 s, nên đúng lúc đông khách một lần cắt tải có chủ đích trở thành 502 hàng loạt.
 * 429 thì nginx không bao giờ tính là lỗi của máy chủ. Gọi thẳng gateway (không có header X-Via-LB do nginx gắn)
 * vẫn là 503 như cũ.
 */
@Catch(HttpException)
export class RetryAfterFilter extends BaseExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    let ex = exception;
    const body: any = ex.getResponse();
    if (host.getType() === 'http' && ex.getStatus() === HttpStatus.SERVICE_UNAVAILABLE && body?.error === 'Overloaded'
      && host.switchToHttp().getRequest()?.headers?.['x-via-lb']) {
      ex = new HttpException({ ...body, statusCode: HttpStatus.TOO_MANY_REQUESTS }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const retryAfter = body && typeof body === 'object' ? Number(body.retryAfter) : NaN;
    if (retryAfter > 0 && host.getType() === 'http') {
      host.switchToHttp().getResponse().setHeader('Retry-After', String(Math.ceil(retryAfter)));
    }
    super.catch(ex, host);
  }
}
