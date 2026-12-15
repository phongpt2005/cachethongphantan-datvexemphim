import { MigrationInterface, QueryRunner } from 'typeorm';

// Bảng danh mục phim cho trang web (trước đây thông tin phim nằm cứng trong trang). Suất chiếu nối với phim qua tên
// (showtimes.movie_name = films.title) nên KHÔNG đổi bảng showtimes: bản inventory cũ vẫn chạy song song được khi nâng cấp
// từng máy. Nội dung phim nạp lúc khởi động từ src/catalog/films.data.ts (upsert), không nằm trong migration.
export class Films1765700000001 implements MigrationInterface {
  name = 'Films1765700000001';

  async up(q: QueryRunner): Promise<void> {
    await q.query('SELECT pg_advisory_xact_lock(7301)');
    await q.query(`CREATE TABLE IF NOT EXISTS films (
      id varchar(60) PRIMARY KEY,
      title varchar(255) NOT NULL UNIQUE,
      genres varchar(255) NOT NULL,
      duration_min integer NOT NULL,
      age_rating varchar(8) NOT NULL DEFAULT 'P',
      director varchar(255) NOT NULL DEFAULT '',
      cast_list text NOT NULL DEFAULT '',
      tagline varchar(255) NOT NULL DEFAULT '',
      synopsis text NOT NULL DEFAULT '',
      release_date date NOT NULL,
      rating numeric(3,1) NOT NULL DEFAULT 0,
      palette varchar(40) NOT NULL DEFAULT '#222222,#e5484d',
      language varchar(80) NOT NULL DEFAULT 'Tiếng Việt · phụ đề tiếng Anh',
      popularity integer NOT NULL DEFAULT 50
    )`);
  }

  async down(): Promise<void> {}
}
