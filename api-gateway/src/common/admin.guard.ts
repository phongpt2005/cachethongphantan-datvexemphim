import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

/**
 * Bảo vệ các endpoint quản trị / demo (/dev/*, /lab/*): reset dữ liệu, đổi chiến lược khoá, đốt CPU...
 *  - Không đặt ADMIN_TOKEN  -> các endpoint này bị TẮT (an toàn mặc định khi chạy thật).
 *  - Có ADMIN_TOKEN         -> phải gửi header X-Admin-Token đúng giá trị.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.ADMIN_TOKEN || '';
    if (!expected) {
      throw new ForbiddenException('Admin endpoints are disabled (ADMIN_TOKEN is not set)');
    }
    const req = context.switchToHttp().getRequest();
    const got = req.headers['x-admin-token'];
    if (typeof got !== 'string' || !safeEqual(got, expected)) {
      throw new UnauthorizedException('Thiếu hoặc sai X-Admin-Token');
    }
    return true;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
