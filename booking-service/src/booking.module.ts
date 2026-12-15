import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClientsModule, Transport } from '@nestjs/microservices';
import * as path from 'path';
import * as fs from 'fs';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { Booking } from './entities/booking.entity';
import { OutboxEvent } from './entities/outbox-event.entity';
import { Hold } from './entities/hold.entity';
import { ReconcileRun } from './entities/reconcile-run.entity';
import { ReconcileService } from './reconcile.service';
import { Baseline1765700000000 } from './migrations/1765700000000-Baseline';
import { EmailDeliveries1765700000001 } from './migrations/1765700000001-EmailDeliveries';
import { WaitingRoom1765700000002 } from './migrations/1765700000002-WaitingRoom';
import { QueueOpensAt1765700000003 } from './migrations/1765700000003-QueueOpensAt';
import { RequestFences1765700000004 } from './migrations/1765700000004-RequestFences';
import { QueueService } from './queue.service';

// Resolve proto path
let protoPath = process.env.INVENTORY_PROTO_PATH;
if (!protoPath) {
  const candidatePaths = [
    path.resolve(__dirname, '../../shared/protos/inventory.proto'),
    path.resolve(__dirname, '../shared/protos/inventory.proto'),
    path.resolve(process.cwd(), 'shared/protos/inventory.proto'),
    path.resolve(process.cwd(), '../shared/protos/inventory.proto'),
  ];
  protoPath = candidatePaths.find((p) => fs.existsSync(p)) || candidatePaths[0];
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_MASTER_HOST || process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_MASTER_PORT || process.env.DB_PORT || '5432', 10),
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      database: process.env.DB_NAME || 'booking_db',
      entities: [Booking, OutboxEvent, Hold, ReconcileRun],
      // Schema do migration quản lý (src/migrations), không tự sửa bảng lúc khởi động
      synchronize: false,
      migrations: [Baseline1765700000000, EmailDeliveries1765700000001, WaitingRoom1765700000002, QueueOpensAt1765700000003, RequestFences1765700000004],
      migrationsRun: true,
      migrationsTransactionMode: 'each',
    }),
    TypeOrmModule.forFeature([Booking, OutboxEvent, Hold, ReconcileRun]),
    ClientsModule.register([
      {
        name: 'INVENTORY_PACKAGE',
        transport: Transport.GRPC,
        options: {
          package: 'inventory',
          protoPath,
          url: process.env.INVENTORY_GRPC_URL || 'inventory-service:50052',
        },
      },
      {
        name: 'RABBITMQ_CLIENT',
        transport: Transport.RMQ,
        options: {
          // Danh sách nút RabbitMQ (cách nhau dấu phẩy): nút tại chỗ trước, nút máy khác để dự phòng
          urls: (process.env.RABBITMQ_URL || 'amqp://guest:guest@rabbitmq:5672').split(','),
          queue: 'booking.confirmed',
          queueOptions: {
            durable: true,
            // Quorum queue: nhân bản bằng Raft trên 3 nút RabbitMQ, chết 1 nút vẫn nhận/giao tin
            arguments: { 'x-queue-type': 'quorum' },
          },
        },
      },
    ]),
  ],
  controllers: [BookingController],
  providers: [BookingService, ReconcileService, QueueService],
})
export class BookingModule {}
