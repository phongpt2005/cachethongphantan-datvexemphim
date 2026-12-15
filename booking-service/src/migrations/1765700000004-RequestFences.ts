import { MigrationInterface, QueryRunner } from 'typeorm';
import { MIGRATION_LOCK } from './1765700000000-Baseline';

// Hàng rào cho đường đặt vé thẳng (không có đơn giữ chỗ): một dòng quyết định cho mỗi requestId, "committed" hoặc
// "aborted", ai ghi trước thắng. Giao dịch ghi vé ghi "committed"; bước bù trừ (nhả ghế) phải ghi được "aborted" trước.
// Thiếu nó, lệnh nhả ghế của lần thử ĐẦU (bị quá hạn chót) tới muộn có thể nhả ghế mà lần thử LẠI cùng requestId đã
// bán xong -> người sau mua được ghế đó (bán trùng thật, lộ ra ở bài chaos "inventory chậm 2 s").
export class RequestFences1765700000004 implements MigrationInterface {
  name = 'RequestFences1765700000004';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await q.query(`CREATE TABLE IF NOT EXISTS request_fences (
      request_id varchar(64) PRIMARY KEY,
      state varchar(10) NOT NULL,             -- committed | aborted
      decided_at timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down(): Promise<void> {}
}
