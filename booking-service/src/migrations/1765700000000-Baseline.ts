import { MigrationInterface, QueryRunner } from 'typeorm';

// Thay cho "synchronize: true". synchronize tự sửa schema mỗi lần khởi động: hai phiên bản code chạy song song khi
// cập nhật cuốn chiếu sẽ giành nhau sửa bảng, có thể xoá cột bản cũ còn dùng. Migration thì chạy đúng một lần, có
// thứ tự, nằm trong git, và chỉ được MỞ RỘNG (thêm cột/bảng) — thu hẹp để sang bản phát hành sau.
//
// Bản nền viết dạng idempotent (IF NOT EXISTS) và khoá advisory trong giao dịch, vì:
//  - CSDL đang chạy đã có bảng do synchronize tạo -> áp lên vẫn đúng, không phải dựng lại dữ liệu;
//  - nhiều bản booking-service khởi động cùng lúc đều chạy migration -> bản sau chờ khoá rồi thấy bảng đã có.
export const MIGRATION_LOCK = 7300;

export class Baseline1765700000000 implements MigrationInterface {
  name = 'Baseline1765700000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await q.query(`CREATE TABLE IF NOT EXISTS bookings (
      id varchar(50) NOT NULL CONSTRAINT "PK_bee6805982cc1e248e94ce94957" PRIMARY KEY,
      seat_id varchar(50) NOT NULL,
      showtime_id varchar(50) NOT NULL,
      request_id varchar(64),
      seat_code varchar(20),
      movie_name varchar(255),
      email varchar(254),
      price integer,
      payment_method varchar(30),
      payment_ref varchar(64),
      room varchar(100),
      show_time varchar(20),
      starts_at timestamptz,
      user_name varchar(100) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'CONFIRMED',
      node varchar(20),
      created_at timestamp NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_1059fbd660c42c0bb119c177ac" ON bookings (request_id)`);
    await q.query(`CREATE TABLE IF NOT EXISTS holds (
      id varchar(64) NOT NULL CONSTRAINT "PK_a8a21700a256e0267fb43f4f7ae" PRIMARY KEY,
      showtime_id varchar(50) NOT NULL,
      movie_name varchar(255),
      seats jsonb NOT NULL,
      room varchar(100),
      show_time varchar(20),
      starts_at timestamptz,
      user_name varchar(100) NOT NULL,
      email varchar(254),
      expires_at timestamptz,
      status varchar(20) NOT NULL DEFAULT 'HELD',
      payment_method varchar(30),
      payment_ref varchar(64),
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE TABLE IF NOT EXISTS outbox_events (
      id varchar(50) NOT NULL CONSTRAINT "PK_6689a16c00d09b8089f6237f1d2" PRIMARY KEY,
      pattern varchar(100) NOT NULL,
      payload jsonb NOT NULL,
      created_at timestamp NOT NULL DEFAULT now(),
      sent_at timestamptz,
      attempts integer NOT NULL DEFAULT 0,
      locked_until timestamptz
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (sent_at, created_at)`);
    await q.query(`CREATE TABLE IF NOT EXISTS reconcile_runs (
      id serial NOT NULL CONSTRAINT "PK_e502702f94ebb668ee784676169" PRIMARY KEY,
      at timestamp NOT NULL DEFAULT now(),
      report jsonb NOT NULL
    )`);
  }

  async down(): Promise<void> {
    // Không xoá bảng nghiệp vụ bằng migration: quay lui = triển khai lại bản code cũ (schema chỉ mở rộng).
  }
}
