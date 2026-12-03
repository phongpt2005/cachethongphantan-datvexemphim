import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as os from 'os';
import * as path from 'path';
import { GatewayModule } from './gateway.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(GatewayModule);

  // Website đặt vé (/) và trang quản trị (/admin) phục vụ từ thư mục public
  app.useStaticAssets(path.join(__dirname, '..', 'public'), { extensions: ['html'] });

  // Enable class-validator global pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // CORS chỉ mở cho các origin được khai báo (CORS_ORIGINS=https://a.com,https://b.com).
  // Website và trang quản trị được phục vụ cùng origin qua Frontend LB nên không cần CORS.
  const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  if (corsOrigins.length) app.enableCors({ origin: corsOrigins });

  const port = process.env.PORT || 3000;
  await app.listen(port);

  const hostname = os.hostname();
  console.log(`========================================================================`);
  console.log(`🚀 [API-GATEWAY] [HOST: ${hostname}] started successfully on port ${port}`);
  console.log(`   • Health Check   : GET  http://localhost:${port}/health`);
  console.log(`   • View Movies    : GET  http://localhost:${port}/movies/1`);
  console.log(`   • Book Ticket    : POST http://localhost:${port}/booking`);
  console.log(`   • Reset Demo     : POST http://localhost:${port}/dev/reset`);
  console.log(`   • Website        : GET  http://localhost:${port}/   ·  Quản trị: /admin`);
  console.log(`   • Lab runtime    : GET  http://localhost:${port}/lab/runtime`);
  console.log(`========================================================================`);
}
bootstrap();
