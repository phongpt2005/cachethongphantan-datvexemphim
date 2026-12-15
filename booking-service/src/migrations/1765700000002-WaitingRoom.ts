import { MigrationInterface, QueryRunner } from 'typeorm';
import { MIGRATION_LOCK } from './1765700000000-Baseline';

// Phòng chờ ảo: mỗi suất một dòng. Chỉ hai bộ đếm, không lưu từng người: vé xếp hàng là chuỗi ký HMAC do gateway
// cấp (suất, epoch, số thứ tự, hạn) nên không cần tra CSDL để kiểm vé, và không giả được.
export class WaitingRoom1765700000002 implements MigrationInterface {
  name = 'WaitingRoom1765700000002';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await q.query(`CREATE TABLE IF NOT EXISTS queue_state (
      showtime_id varchar(50) PRIMARY KEY,
      active boolean NOT NULL DEFAULT false,
      epoch integer NOT NULL DEFAULT 0,
      next_seq integer NOT NULL DEFAULT 0,
      admitted_upto integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down(): Promise<void> {}
}
