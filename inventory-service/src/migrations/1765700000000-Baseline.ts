import { MigrationInterface, QueryRunner } from 'typeorm';

// Thay cho "synchronize: true" (lý do: xem booking-service/src/migrations/1765700000000-Baseline.ts).
// Idempotent + khoá advisory: áp được lên CSDL đã có bảng, và 2 máy khởi động cùng lúc không giành nhau.
export class Baseline1765700000000 implements MigrationInterface {
  name = 'Baseline1765700000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query('SELECT pg_advisory_xact_lock(7301)');
    await q.query(`CREATE TABLE IF NOT EXISTS showtimes (
      id varchar(50) NOT NULL CONSTRAINT "PK_2d979092e692ec1a7b505893ee2" PRIMARY KEY,
      movie_name varchar(255) NOT NULL,
      room varchar(100) NOT NULL,
      show_time varchar(100) NOT NULL,
      starts_at timestamptz,
      price_normal integer NOT NULL DEFAULT 85000,
      price_vip integer NOT NULL DEFAULT 110000,
      vip_rows varchar(20) NOT NULL DEFAULT 'EF'
    )`);
    await q.query(`CREATE TABLE IF NOT EXISTS seats (
      id varchar(50) NOT NULL CONSTRAINT "PK_3fbc74bb4638600c506dcb777a7" PRIMARY KEY,
      showtime_id varchar(50) NOT NULL,
      seat_code varchar(20) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'available',
      booking_ref varchar(64),
      held_until timestamptz,
      version integer NOT NULL DEFAULT 1
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_b5a36721244c9ce128aa0f94cc" ON seats (showtime_id)`);
  }

  async down(): Promise<void> {}
}
