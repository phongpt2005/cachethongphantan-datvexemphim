import { Entity, PrimaryColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * Transactional Outbox: sự kiện được ghi CÙNG giao dịch với vé, rồi tiến trình relay mới đẩy sang RabbitMQ.
 * -> Vé đã lưu thì chắc chắn có sự kiện (không mất email khi RabbitMQ chập chờn hay service chết ngay sau commit).
 */
@Entity('outbox_events')
@Index('idx_outbox_pending', ['sentAt', 'createdAt'])
export class OutboxEvent {
  @PrimaryColumn({ type: 'varchar', length: 50 })
  id: string;

  @Column({ type: 'varchar', length: 100 })
  pattern: string;

  @Column({ type: 'jsonb' })
  payload: Record<string, any>;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  // Hợp đồng thuê: bản sao relay nào nhận sự kiện thì giữ tới mốc này; chết giữa chừng -> hết hạn, bản khác nhận lại
  @Column({ name: 'locked_until', type: 'timestamptz', nullable: true })
  lockedUntil: Date | null;
}
