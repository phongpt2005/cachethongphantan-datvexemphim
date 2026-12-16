import './tracing'; // phải đứng đầu: gắn trace vào http/gRPC/pg trước khi các module đó được nạp
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as os from 'os';
import * as path from 'path';
import { GatewayModule } from './gateway.module';
import { RetryAfterFilter } from './common/retry-after.filter';
import { trackLoad } from './common/load-stats';
import { metricsMiddleware } from './common/metrics';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(GatewayModule);
  app.use(trackLoad);
  // Đếm + đo thời gian mọi yêu cầu cho Prometheus (GET /metrics)
  app.use(metricsMiddleware);

  // Website đặt vé (/) và trang quản trị (/admin) phục vụ từ thư mục public
  // HTML luôn hỏi lại máy chủ (no-cache + ETag): giao diện mới có hiệu lực ngay sau khi deploy,
  // không kẹt bản cũ trong bộ nhớ đệm trình duyệt; poster, ảnh nền SVG vẫn được cache 1 giờ
  app.useStaticAssets(path.join(__dirname, '..', 'public'), {
    extensions: ['html'],
    setHeaders: (res: any, file: string) => res.setHeader('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600'),
  });

  // Enable class-validator global pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // 503 do quá tải / mạch mở -> thêm header Retry-After
  app.useGlobalFilters(new RetryAfterFilter(app.get(HttpAdapterHost).httpAdapter));

  // Tắt tiến trình êm: Docker gửi SIGTERM -> ngừng nhận kết nối mới, chờ các yêu cầu đang chạy xong rồi mới thoát
  app.enableShutdownHooks();

  // CORS chỉ mở cho các origin được khai báo (CORS_ORIGINS=https://a.com,https://b.com).
  // Website và trang quản trị được phục vụ cùng origin qua Frontend LB nên không cần CORS.
  const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  if (corsOrigins.length) app.enableCors({ origin: corsOrigins });

  const port = process.env.PORT || 3000;
  const server = await app.listen(port);
  // Nginx giữ kết nối tới gateway để dùng lại: gateway không được đóng kết nối nhàn rỗi sớm hơn nginx (mặc định Node: 5 s),
  // nếu không nginx gửi yêu cầu vào kết nối vừa bị đóng -> lỗi 502 ngẫu nhiên
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const hostname = os.hostname();
  console.log(`========================================================================`);
  console.log(`🚀 [API-GATEWAY] [HOST: ${hostname}] started successfully on port ${port}`);
  console.log(`   • Health Check   : GET  http://localhost:${port}/health  (/health/live, /health/ready)`);
  console.log(`   • View Movies    : GET  http://localhost:${port}/movies/1`);
  console.log(`   • Book Ticket    : POST http://localhost:${port}/booking`);
  console.log(`   • Reset Demo     : POST http://localhost:${port}/dev/reset`);
  console.log(`   • Website        : GET  http://localhost:${port}/   ·  Quản trị: /admin`);
  console.log(`   • Lab runtime    : GET  http://localhost:${port}/lab/runtime`);
  console.log(`========================================================================`);
}
bootstrap();
