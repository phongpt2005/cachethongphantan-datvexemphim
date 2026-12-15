import { MigrationInterface, QueryRunner } from 'typeorm';
import { MIGRATION_LOCK } from './1765700000000-Baseline';

// Chống gửi email vé 2 lần, thay cho khoá "mail:<mã đơn>" trên Redis Master (Redis Master chết -> mỗi máy lùi về bộ
// nhớ riêng -> có thể gửi trùng). Bảng này nằm trong booking_db: đã nhân bản đồng bộ, đã có failover, nên quyền
// gửi email bền như chính vé. notification-service nối bằng tài khoản riêng notify_app, chỉ được đụng bảng này.
export class EmailDeliveries1765700000001 implements MigrationInterface {
  name = 'EmailDeliveries1765700000001';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await q.query(`CREATE TABLE IF NOT EXISTS email_deliveries (
      delivery_key varchar(128) PRIMARY KEY,
      status varchar(10) NOT NULL,            -- sending | sent
      node varchar(20),
      claimed_at timestamptz NOT NULL DEFAULT now(),
      sent_at timestamptz
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_email_deliveries_sent ON email_deliveries (sent_at)`);
    // Quyền tối thiểu cho notification-service (vai trò do entrypoint CSDL tạo; chạy docker-compose gốc thì chưa có)
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notify_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON email_deliveries TO notify_app;
      END IF;
    END $$`);
  }

  async down(): Promise<void> {}
}
