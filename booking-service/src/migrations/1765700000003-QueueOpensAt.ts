import { MigrationInterface, QueryRunner } from 'typeorm';
import { MIGRATION_LOCK } from './1765700000000-Baseline';

// Giờ mở bán của phòng chờ: trước giờ này khách vẫn vào hàng (nhận số thứ tự) nhưng chưa ai được cho vào chọn ghế.
// Thêm cột có thể NULL = thay đổi kiểu "mở rộng": bản booking-service cũ (không biết cột này) vẫn chạy được song song.
export class QueueOpensAt1765700000003 implements MigrationInterface {
  name = 'QueueOpensAt1765700000003';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await q.query(`ALTER TABLE queue_state ADD COLUMN IF NOT EXISTS opens_at timestamptz`);
  }

  async down(): Promise<void> {}
}
