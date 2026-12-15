import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import Redis from 'ioredis';
import * as amqp from 'amqp-connection-manager';
import type { Channel } from 'amqplib';
import * as os from 'os';
import { Showtime, seatPrice } from './entities/showtime.entity';
import { Seat } from './entities/seat.entity';
import { FILMS } from './catalog/films.data';

const MAX_SEATS_PER_BOOKING = Number(process.env.MAX_SEATS_PER_BOOKING || 6);
// Giữ chỗ tối đa 15 phút; tiến trình dọn ghế hết hạn chạy mỗi 5 giây
const MAX_HOLD_SECONDS = 900;
const HOLD_SWEEP_MS = Number(process.env.HOLD_SWEEP_MS || 5000);
// Số ngày mở bán trước (hôm nay + các ngày kế tiếp)
const CATALOG_DAYS = Number(process.env.CATALOG_DAYS || 3);
const SEATS_CACHE_TTL_S = 15;

/*
 * Cache sơ đồ ghế có SỐ THẾ HỆ + MỐC WAL (chống ghi lại dữ liệu cũ vào cache):
 *   seats:<suất>     JSON sơ đồ ghế (15 s)
 *   seatsgen:<suất>  số thế hệ, tăng mỗi lần ghế của suất đổi
 *   seatslsn:<suất>  vị trí WAL (byte) của CSDL chính ngay sau lần ghi gần nhất
 * Lượt đọc nhớ số thế hệ TRƯỚC khi đọc CSDL và chỉ ghi cache nếu số thế hệ chưa đổi (cách "lease" của memcache ở Facebook);
 * bản sao chưa phát lại tới mốc WAL thì đọc thẳng CSDL chính (đọc được chính lần ghi vừa xong — read-your-writes).
 */
const INVALIDATE_LUA = `
redis.call('INCR', KEYS[1]); redis.call('EXPIRE', KEYS[1], 86400)
local cur = tonumber(redis.call('GET', KEYS[2]) or '0') or 0
if tonumber(ARGV[1]) > cur then redis.call('SET', KEYS[2], ARGV[1], 'EX', 86400) end
redis.call('DEL', KEYS[3])
return 1`;
const SET_IF_GEN_LUA = `
local g = redis.call('GET', KEYS[1]) or ''
if g == ARGV[1] then redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[2])) return 1 end
return 0`;

// Ngày (yyyy-mm-dd) theo giờ Việt Nam (UTC+7, không có giờ mùa hè), cách hôm nay offsetDays ngày
function vnDate(offsetDays: number): string {
  return new Date(Date.now() + 7 * 3600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

// Suất chiếu gửi qua gRPC: thời điểm bắt đầu dạng ISO ('' với suất demo không có ngày)
function showtimeDto(st: Showtime) {
  return { ...st, startsAt: st.startsAt ? new Date(st.startsAt).toISOString() : '' };
}

@Injectable()
export class InventoryService implements OnModuleInit {
  private readonly logger = new Logger('InventoryService');
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';

  private redisWrite: Redis | null = null;
  private redisRead: Redis | null = null;

  // Bộ đếm phục vụ demo: cache-aside hit/miss, số lần đọc ở Standby, số lần ghi ở Primary
  private readonly stats = { cacheHits: 0, cacheMisses: 0, replicaReads: 0, primaryWrites: 0, staleReplicaFallbacks: 0, cacheSetsSkipped: 0 };
  // Ping Redis Master mỗi giây: máy chứa Master tắt nguồn thì TCP không báo đứt ngay
  private redisMasterAlive = false;

  constructor(
    @InjectRepository(Showtime)
    private readonly showtimeRepo: Repository<Showtime>,
    @InjectRepository(Seat)
    private readonly seatRepo: Repository<Seat>,
    @InjectDataSource()
    private readonly masterDataSource: DataSource,

    @InjectRepository(Showtime, 'replica')
    private readonly showtimeReadRepo: Repository<Showtime>,
    @InjectRepository(Seat, 'replica')
    private readonly seatReadRepo: Repository<Seat>,
    @InjectDataSource('replica')
    private readonly replicaDataSource: DataSource,
  ) {}

  // Khởi tạo từ biến môi trường, có thể đổi lúc chạy qua POST /lab/lock-strategy (phục vụ demo)
  private lockStrategy: 'pessimistic' | 'optimistic' =
    (process.env.LOCK_STRATEGY || 'pessimistic').toLowerCase() === 'optimistic' ? 'optimistic' : 'pessimistic';

  getLockStrategy(): 'pessimistic' | 'optimistic' {
    return this.lockStrategy;
  }

  setLockStrategy(mode: string) {
    this.lockStrategy = mode === 'optimistic' ? 'optimistic' : 'pessimistic';
    console.log(`[INVENTORY] [${this.nodeId}] LOCK_STRATEGY -> ${this.lockStrategy.toUpperCase()}`);
    return { nodeId: this.nodeId, lockStrategy: this.lockStrategy };
  }

  async onModuleInit() {
    const masterRedisHost = process.env.REDIS_MASTER_HOST || 'redis';
    const masterRedisPort = Number(process.env.REDIS_MASTER_PORT || 6379);
    const localRedisHost = process.env.REDIS_LOCAL_HOST || masterRedisHost;
    const localRedisPort = Number(process.env.REDIS_LOCAL_PORT || masterRedisPort);

    try {
      this.redisWrite = new Redis({
        host: masterRedisHost,
        port: masterRedisPort,
        password: process.env.REDIS_PASSWORD || undefined,
        lazyConnect: true,
        commandTimeout: 800, // Redis Master ở máy khác chết -> bỏ qua cache thay vì treo
        maxRetriesPerRequest: 1,
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
      this.redisWrite.on('error', (err) => {
        // Log quietly so optional Redis does not crash service
      });
      await this.redisWrite.connect().catch(() => {});
    } catch (e) {}

    try {
      this.redisRead = new Redis({
        host: localRedisHost,
        port: localRedisPort,
        password: process.env.REDIS_PASSWORD || undefined,
        lazyConnect: true,
        commandTimeout: 800,
        maxRetriesPerRequest: 1,
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
      this.redisRead.on('error', (err) => {
        // Log quietly
      });
      await this.redisRead.connect().catch(() => {});
    } catch (e) {}

    setInterval(() => {
      const wasAlive = this.redisMasterAlive;
      (this.redisWrite ? this.redisWrite.ping() : Promise.reject())
        .then(() => { this.redisMasterAlive = true; })
        .catch(() => { this.redisMasterAlive = false; })
        .finally(() => {
          if (wasAlive !== this.redisMasterAlive) {
            console.log(`[INVENTORY] [${this.nodeId}] Redis Master ${this.redisMasterAlive ? 'OK -> dùng lại cache' : 'MẤT LIÊN LẠC -> bỏ qua cache, đọc thẳng CSDL'}`);
          }
        });
    }, 1000).unref();

    setInterval(() => this.sweepExpiredHolds(), HOLD_SWEEP_MS).unref();
    // Mở bán lịch chiếu cho ngày mới (qua nửa đêm) mà không cần khởi động lại
    setInterval(() => this.seedCatalog(), 3600_000).unref();

    console.log(`[INVENTORY] [${this.nodeId}] Current LOCK_STRATEGY = ${this.getLockStrategy().toUpperCase()}`);
    console.log(`[INVENTORY] [${this.nodeId}] Redis connected: Write->${masterRedisHost}:${masterRedisPort}, Read->${localRedisHost}:${localRedisPort}`);
    await this.seedData();
  }

  async seedData() {
    try {
      let showtime = await this.showtimeRepo.findOne({ where: { id: '1' } });
      if (!showtime) {
        showtime = this.showtimeRepo.create({
          id: '1',
          movieName: 'Avengers: Secret Wars',
          room: 'Cinema Hall 1',
          showTime: '2026-10-01T19:30:00Z',
        });
        await this.showtimeRepo.save(showtime);
        console.log('[INVENTORY] Seed showtime created.');
      }

      const count = await this.seatRepo.count({ where: { showtimeId: '1' } });
      if (count === 0) {
        const seats: Seat[] = [];
        for (let i = 1; i <= 20; i++) {
          seats.push(
            this.seatRepo.create({
              id: `${i}`,
              showtimeId: '1',
              seatCode: `A${i}`,
              status: i === 20 ? 'available' : 'booked',
              version: 1,
            }),
          );
        }
        await this.seatRepo.save(seats);
        console.log('[INVENTORY] 20 seed seats created (A20 available).');
      }
    } catch (err) {
      console.error(`Seed error: ${err.message}`);
    }
    await this.seedFilms();
    await this.seedCatalog();
  }

  // Lịch chiếu cho trang web đặt vé (suất '1' ở trên dành riêng cho kịch bản demo).
  // Mỗi mẫu suất chiếu được mở bán cho CATALOG_DAYS ngày tới (theo giờ Việt Nam); id suất dạng "<mẫu>-<yyyymmdd>".
  // Mỗi suất 6 hàng × 10 ghế, id ghế dạng "<suất>-<mã ghế>"; khoảng 1/4 ghế đã bán sẵn tại quầy.
  // Chạy lúc khởi động và mỗi giờ để luôn có lịch cho các ngày kế tiếp. Hai máy cùng chạy cũng không sao (ON CONFLICT DO NOTHING).
  private async seedCatalog() {
    const templates = [
      { id: '101', movieName: 'Mắt Bão', room: 'Phòng 1', showTime: '18:00' },
      { id: '102', movieName: 'Mắt Bão', room: 'Phòng 1', showTime: '21:15' },
      { id: '103', movieName: 'Chuyến Tàu Cuối', room: 'Phòng 2', showTime: '17:30' },
      { id: '104', movieName: 'Chuyến Tàu Cuối', room: 'Phòng 2', showTime: '20:00' },
      { id: '105', movieName: 'Thành Phố Không Ngủ', room: 'Phòng 3', showTime: '19:00' },
      { id: '106', movieName: 'Thành Phố Không Ngủ', room: 'Phòng 3', showTime: '22:00' },
      { id: '107', movieName: 'Mùa Hè Ở Hội An', room: 'Phòng 4', showTime: '16:45' },
      { id: '108', movieName: 'Mùa Hè Ở Hội An', room: 'Phòng 4', showTime: '19:30' },
      // Mở rộng danh mục (id mẫu mới, không đụng các suất cũ)
      { id: '109', movieName: 'Kẻ Trộm Ký Ức', room: 'Phòng 5', showTime: '18:30' },
      { id: '110', movieName: 'Kẻ Trộm Ký Ức', room: 'Phòng 5', showTime: '21:30' },
      { id: '111', movieName: 'Bóng Ma Nhà Hát Lớn', room: 'Phòng 6', showTime: '22:15' },
      { id: '112', movieName: 'Cánh Đồng Gió', room: 'Phòng 6', showTime: '17:00' },
      { id: '113', movieName: 'Đường Đua Sương Mù', room: 'Phòng 7', showTime: '19:45' },
      { id: '114', movieName: 'Biệt Đội Mèo Hẻm', room: 'Phòng 7', showTime: '15:30' },
      { id: '115', movieName: 'Lời Hứa Trên Núi Tà Xùa', room: 'Phòng 8', showTime: '20:30' },
      { id: '116', movieName: 'Phi Vụ Chợ Lớn', room: 'Phòng 8', showTime: '18:00' },
      { id: '117', movieName: 'Học Viện Cờ Tướng', room: 'Phòng 4', showTime: '14:30' },
    ];
    let created = 0;
    for (let day = 0; day < CATALOG_DAYS; day++) {
      const date = vnDate(day); // yyyy-mm-dd theo giờ Việt Nam
      for (const t of templates) {
        const id = `${t.id}-${date.replace(/-/g, '')}`;
        try {
          if (await this.showtimeRepo.findOne({ where: { id } })) continue;
          const startsAt = new Date(`${date}T${t.showTime}:00+07:00`);
          await this.showtimeRepo.createQueryBuilder().insert().into(Showtime)
            .values({ id, movieName: t.movieName, room: t.room, showTime: t.showTime, startsAt })
            .orIgnore().execute();
          const seats: Partial<Seat>[] = [];
          const salt = [...id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 9973, 7);
          for (const row of 'ABCDEF') {
            for (let n = 1; n <= 10; n++) {
              const sold = (salt + row.charCodeAt(0) * 3 + n * 5) % 4 === 0;
              seats.push({ id: `${id}-${row}${n}`, showtimeId: id, seatCode: `${row}${n}`, status: sold ? 'booked' : 'available', version: 1 });
            }
          }
          await this.seatRepo.createQueryBuilder().insert().into(Seat).values(seats).orIgnore().execute();
          created++;
        } catch (err) {
          // Máy kia có thể seed cùng lúc, hoặc máy này đang là Standby (không ghi được) -> bỏ qua, lần sau thử lại
          console.error(`Seed catalog ${id}: ${err.message}`);
        }
      }
    }
    if (created) console.log(`[INVENTORY] Mở bán ${created} suất chiếu mới cho ${CATALOG_DAYS} ngày tới`);
  }

  async listShowtimes() {
    // Chỉ các suất CHƯA bắt đầu (bỏ suất đã chiếu và các suất mẫu cũ không có ngày)
    const rows = await this.replicaDataSource.query(`
      SELECT s.id, s.movie_name AS "movieName", s.room, s.show_time AS "showTime", s.starts_at AS "startsAt",
             s.price_normal AS "priceNormal", s.price_vip AS "priceVip", s.vip_rows AS "vipRows",
             count(se.id)::int AS "totalSeats",
             count(se.id) FILTER (WHERE se.status = 'available' OR (se.status = 'held' AND se.held_until < now()))::int AS "availableSeats"
      FROM showtimes s LEFT JOIN seats se ON se.showtime_id = s.id
      WHERE s.id <> '1' AND s.starts_at > now()
      GROUP BY s.id, s.price_normal, s.price_vip, s.vip_rows, s.starts_at ORDER BY s.starts_at, s.movie_name`);
    this.stats.replicaReads++;
    return { showtimes: rows.map((r: any) => ({ ...r, startsAt: new Date(r.startsAt).toISOString() })) };
  }

  // ---- Danh mục phim -----------------------------------------------------------------------------------------
  // Nạp/cập nhật danh mục từ src/catalog/films.data.ts (upsert: sửa nội dung phim không cần migration). Máy Standby ghi
  // không được -> bỏ qua, máy Primary làm. Đọc danh mục ở bản sao như lịch chiếu; bản sao chưa có bảng thì đọc CSDL chính.
  private async seedFilms() {
    try {
      for (const f of FILMS) {
        await this.masterDataSource.query(
          `INSERT INTO films (id, title, genres, duration_min, age_rating, director, cast_list, tagline, synopsis, release_date, rating, palette, popularity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, genres=EXCLUDED.genres, duration_min=EXCLUDED.duration_min,
             age_rating=EXCLUDED.age_rating, director=EXCLUDED.director, cast_list=EXCLUDED.cast_list, tagline=EXCLUDED.tagline,
             synopsis=EXCLUDED.synopsis, release_date=EXCLUDED.release_date, rating=EXCLUDED.rating, palette=EXCLUDED.palette,
             popularity=EXCLUDED.popularity
           WHERE (films.title, films.genres, films.synopsis, films.rating, films.popularity, films.palette, films.release_date)
             IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.genres, EXCLUDED.synopsis, EXCLUDED.rating, EXCLUDED.popularity, EXCLUDED.palette, EXCLUDED.release_date)`,
          [f.id, f.title, f.genres, f.minutes, f.age, f.director, f.cast, f.tagline, f.synopsis, f.release, f.rating, f.palette, f.popularity],
        );
      }
    } catch (err) {
      console.error(`Seed films: ${err.message}`);
    }
  }

  private async filmRows(): Promise<any[]> {
    const sql = `SELECT id, title, genres, duration_min AS "durationMin", age_rating AS "ageRating", director,
                        cast_list AS "cast", tagline, synopsis, to_char(release_date, 'YYYY-MM-DD') AS "releaseDate",
                        rating::float AS rating, palette, language, popularity
                 FROM films`;
    try {
      return await this.replicaDataSource.query(sql);
    } catch (e: any) {
      if (e?.code !== '42P01') throw e; // 42P01: bản sao chưa phát lại tới migration tạo bảng
      return this.masterDataSource.query(sql);
    }
  }

  // Toàn bộ danh mục kèm số liệu bán vé thật của các suất chưa chiếu + độ hot + hạng.
  // Độ hot = 60% mức quan tâm ban đầu + 40% tỉ lệ ghế đã bán (phim chưa có suất: chỉ phần quan tâm) -> phim bán chạy tự leo hạng.
  private async catalog() {
    const [films, { showtimes }] = await Promise.all([this.filmRows(), this.listShowtimes()]);
    const byTitle = new Map<string, any[]>();
    for (const s of showtimes) {
      if (!byTitle.has(s.movieName)) byTitle.set(s.movieName, []);
      byTitle.get(s.movieName)!.push(s);
    }
    const list = films.map((f) => {
      const shows = byTitle.get(f.title) || [];
      const total = shows.reduce((t, s) => t + s.totalSeats, 0);
      const free = shows.reduce((t, s) => t + s.availableSeats, 0);
      const soldPct = total ? ((total - free) / total) * 100 : 0;
      return {
        ...f,
        nowShowing: shows.length > 0,
        showtimeCount: shows.length,
        nextShowAt: shows[0]?.startsAt || '',
        minPrice: shows.length ? Math.min(...shows.map((s) => s.priceNormal)) : 0,
        availableSeats: free,
        soldSeats: total - free,
        hotScore: Math.round((0.6 * f.popularity + 0.4 * soldPct) * 10) / 10,
        hotRank: 0,
        _shows: shows,
      };
    });
    list.sort((a, b) => b.hotScore - a.hotScore || b.popularity - a.popularity || a.title.localeCompare(b.title, 'vi'));
    list.forEach((f, i) => (f.hotRank = i + 1));
    return list;
  }

  private static fold(s: string) {
    return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
  }
  private static genresOf(f: any): string[] {
    return String(f.genres || '').split(',').map((g) => g.trim()).filter(Boolean);
  }
  private static dto({ _shows, ...f }: any) {
    return f;
  }

  async listFilms(req: { page?: number; pageSize?: number; query?: string; genre?: string; status?: string; sort?: string } = {}) {
    const all = await this.catalog();
    const genres = [...new Set(all.flatMap((f) => InventoryService.genresOf(f)))].sort((a, b) => a.localeCompare(b, 'vi'));
    let list = all;
    const q = InventoryService.fold(String(req.query || '').trim().slice(0, 80));
    if (q) list = list.filter((f) => InventoryService.fold(`${f.title} ${f.director} ${f.cast} ${f.genres}`).includes(q));
    if (req.genre) list = list.filter((f) => InventoryService.genresOf(f).includes(req.genre));
    if (req.status === 'now') list = list.filter((f) => f.nowShowing);
    if (req.status === 'soon') list = list.filter((f) => !f.nowShowing);
    const sort = req.sort || 'hot';
    if (sort === 'rating') list = [...list].sort((a, b) => b.rating - a.rating || a.hotRank - b.hotRank);
    else if (sort === 'release') list = [...list].sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || a.hotRank - b.hotRank);
    else if (sort === 'title') list = [...list].sort((a, b) => a.title.localeCompare(b.title, 'vi'));
    const total = list.length;
    const pageSize = Math.max(0, Math.min(60, Number(req.pageSize) || 0));
    const page = Math.max(1, Number(req.page) || 1);
    if (pageSize) list = list.slice((page - 1) * pageSize, page * pageSize);
    return { films: list.map(InventoryService.dto), total, page, pageSize, genres };
  }

  async getFilm(filmId: string) {
    const all = await this.catalog();
    const film = all.find((f) => f.id === filmId);
    if (!film) throw new RpcException({ code: status.NOT_FOUND, message: `Không có phim ${filmId}` });
    // Phim liên quan: mỗi thể loại chung +3, cùng đạo diễn +4, mỗi diễn viên chung +2; hoà điểm thì phim hot hơn đứng trước
    const g = new Set(InventoryService.genresOf(film));
    const cast = new Set(String(film.cast).replace(/^Lồng tiếng:\s*/, '').split(',').map((c) => c.trim()).filter(Boolean));
    const related = all
      .filter((f) => f.id !== film.id)
      .map((f) => {
        let score = InventoryService.genresOf(f).filter((x) => g.has(x)).length * 3;
        if (f.director === film.director) score += 4;
        score += String(f.cast).replace(/^Lồng tiếng:\s*/, '').split(',').filter((c) => cast.has(c.trim())).length * 2;
        return { f, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.f.hotRank - b.f.hotRank)
      .slice(0, 12)
      .map((x) => InventoryService.dto(x.f));
    return { film: InventoryService.dto(film), showtimes: film._shows, related };
  }

  async resetData() {
    for (let i = 1; i <= 20; i++) {
      await this.seatRepo.update(
        { id: `${i}` },
        { status: i === 20 ? 'available' : 'booked', version: 1, bookingRef: null, heldUntil: null },
      );
    }
    if (this.redisWrite) {
      try {
        await this.invalidateSeats('1');
      } catch (e) {}
    }
    return { success: true, message: 'Reset data completed.' };
  }

  async getShowtime(showtimeId: string) {
    const showtime = await this.showtimeReadRepo.findOne({ where: { id: showtimeId } });
    if (!showtime) {
      throw new RpcException({ code: status.NOT_FOUND, message: `Showtime ${showtimeId} not found` });
    }
    return showtimeDto(showtime);
  }

  async listSeats(showtimeId: string) {
    const cacheKey = `seats:${showtimeId}`;
    // Mất liên lạc với Redis Master thì lệnh xoá cache (DEL) không còn tới được bản sao:
    // không tin cache nữa, đọc thẳng CSDL để tránh "vé ma" trong lúc failover
    const masterReachable = this.redisMasterAlive;
    if (this.redisRead && masterReachable) {
      try {
        const cached = await this.redisRead.get(cacheKey);
        if (cached) {
          this.stats.cacheHits++;
          return { seats: JSON.parse(cached) };
        }
      } catch (e) {}
    }

    this.stats.cacheMisses++;
    // Nhớ số thế hệ + mốc WAL TRƯỚC khi đọc CSDL (đọc trên Redis Master, nơi lệnh xoá cache ghi vào)
    let gen: string | null = null;
    let needPos = '0';
    let canCache = false;
    if (this.redisWrite && masterReachable) {
      try {
        const [g, pos] = await this.redisWrite.mget(`seatsgen:${showtimeId}`, `seatslsn:${showtimeId}`);
        gen = g ?? '';
        needPos = pos || '0';
        canCache = true;
      } catch (e) {}
    }

    let seats: Seat[];
    if (await this.replicaCaughtUp(needPos)) {
      this.stats.replicaReads++;
      seats = await this.seatReadRepo.find({ where: { showtimeId }, order: { id: 'ASC' } });
    } else {
      // Bản sao còn trễ sau lần ghi gần nhất của suất này -> đọc CSDL chính để không thấy ghế vừa bán là trống
      this.stats.staleReplicaFallbacks++;
      seats = await this.seatRepo.find({ where: { showtimeId }, order: { id: 'ASC' } });
    }
    if (canCache && this.redisWrite) {
      try {
        const ok = await this.redisWrite.eval(SET_IF_GEN_LUA, 2, `seatsgen:${showtimeId}`, cacheKey, gen ?? '', SEATS_CACHE_TTL_S, JSON.stringify(seats));
        if (!ok) this.stats.cacheSetsSkipped++; // ghế vừa đổi trong lúc đọc: không ghi bản có thể đã cũ vào cache
      } catch (e) {}
    }
    return { seats };
  }

  // Bản sao đọc đã phát lại WAL tới vị trí needPos chưa (needPos = '0' -> chưa có lần ghi nào cần chờ)
  private async replicaCaughtUp(needPos: string): Promise<boolean> {
    if (!needPos || needPos === '0') return true;
    try {
      const [r] = await this.replicaDataSource.query(
        `SELECT CASE WHEN pg_is_in_recovery() THEN pg_wal_lsn_diff(pg_last_wal_replay_lsn(), '0/0')::bigint::text END AS pos`,
      );
      if (r?.pos == null) return true; // kết nối "đọc" đang trỏ vào chính CSDL chính
      return BigInt(r.pos) >= BigInt(needPos);
    } catch (e) {
      return false;
    }
  }

  // Tương thích ngược (kịch bản demo đặt 1 ghế): bọc quanh reserveSeats với đúng 1 ghế
  async reserveSeat(seatId: string, showtimeId: string, userName: string, bookingRef?: string) {
    const res = await this.reserveSeats(showtimeId, [seatId], userName, bookingRef);
    const seat = res.seats[0];
    return {
      success: true,
      message: `Seat ${seat.seatCode} reserved successfully via ${this.getLockStrategy() === 'pessimistic' ? 'Pessimistic' : 'Optimistic'} Lock`,
      seatId: seat.seatId,
      seatCode: seat.seatCode,
      movieName: res.movieName,
      showtimeId: res.showtimeId,
      processedByHost: this.hostname,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Giữ một hoặc nhiều ghế của CÙNG một suất chiếu trong MỘT giao dịch: được tất cả hoặc không ghế nào.
   *  - Ghế phải thuộc đúng showtimeId (chặn đặt ghế của suất khác).
   *  - bookingRef là khoá idempotency: các ghế đã được giữ bởi chính bookingRef này -> trả lại kết quả cũ.
   *  - holdSeconds > 0: chỉ GIỮ CHỖ (status 'held') tới held_until để khách thanh toán; hết hạn thì ghế tự trống lại.
   *    Mốc thời gian lấy theo đồng hồ của CSDL Primary (không tin đồng hồ từng máy — xem kịch bản 07).
   */
  async reserveSeats(showtimeId: string, seatIds: string[], userName: string, bookingRef?: string, holdSeconds = 0) {
    const ids = [...new Set((seatIds || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Chưa chọn ghế nào' });
    }
    if (ids.length > MAX_SEATS_PER_BOOKING) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: `Mỗi lần đặt tối đa ${MAX_SEATS_PER_BOOKING} ghế` });
    }
    const hold = Math.max(0, Math.min(Number(holdSeconds) || 0, MAX_HOLD_SECONDS));
    const ref = bookingRef ? String(bookingRef).slice(0, 64) : null;
    if (hold && !ref) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Giữ chỗ cần bookingRef' });
    }
    const strategy = this.getLockStrategy();
    console.log(`[INVENTORY-SERVICE] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] ${hold ? `Hold ${hold}s` : 'Reserve'} request user=${userName} showtime=${showtimeId} seats=${ids.join(',')} ref=${ref || '-'} lock=${strategy}`);
    const showtime = await this.showtimeRepo.findOne({ where: { id: showtimeId } });
    if (!showtime) {
      throw new RpcException({ code: status.NOT_FOUND, message: `Showtime ${showtimeId} not found` });
    }

    // Không bán vé cho suất đã bắt đầu (so theo đồng hồ CSDL)
    if (showtime.startsAt) {
      const [{ started }] = await this.masterDataSource.query('SELECT $1::timestamptz <= now() AS started', [showtime.startsAt]);
      if (started) {
        throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Suất chiếu đã bắt đầu, không thể đặt vé' });
      }
    }

    const seats = strategy === 'pessimistic'
      ? await this.reserveSeatsPessimistic(showtime, ids, ref, hold)
      : await this.reserveSeatsOptimistic(showtime, ids, ref, hold);

    if (!seats.replayed) {
      this.stats.primaryWrites++;
      // Xoá cache trên Redis Master -> tự đồng bộ sang Redis Replica của cả 2 node
      await this.invalidateSeats(showtime.id);
    }
    const heldUntil = seats.list[0]?.heldUntil ? new Date(seats.list[0].heldUntil) : null;
    return {
      success: true,
      message: seats.replayed
        ? `Yêu cầu ${ref} đã được xử lý trước đó — trả lại kết quả cũ`
        : `${hold ? 'Held' : 'Reserved'} ${seats.list.length} seat(s) via ${strategy === 'pessimistic' ? 'Pessimistic' : 'Optimistic'} Lock`,
      showtimeId: showtime.id,
      movieName: showtime.movieName,
      room: showtime.room,
      showTime: showtime.showTime,
      startsAt: showtimeDto(showtime).startsAt,
      seats: seats.list.map((s) => ({ seatId: s.id, seatCode: s.seatCode, price: seatPrice(showtime, s.seatCode) })),
      replayed: seats.replayed,
      processedByHost: this.hostname,
      timestamp: new Date().toISOString(),
      heldUntil: heldUntil ? heldUntil.toISOString() : '',
      // Số giây còn lại tính theo đồng hồ CSDL: client đếm ngược từ lúc nhận, không phụ thuộc giờ máy khách
      holdRemainingSeconds: heldUntil && seats.dbNow ? Math.max(0, Math.round((heldUntil.getTime() - seats.dbNow.getTime()) / 1000)) : 0,
    };
  }

  // Ghế còn trống: 'available', hoặc đang giữ nhưng đã quá hạn (tiến trình dọn chưa kịp trả về)
  private isFree(s: Seat, now: Date): boolean {
    return s.status === 'available' || (s.status === 'held' && !!s.heldUntil && new Date(s.heldUntil) <= now);
  }

  // Kiểm tra chung cho cả 2 chiến lược. Trả true nếu đây là yêu cầu lặp lại của cùng bookingRef.
  private checkSeats(showtime: Showtime, ids: string[], seats: Seat[], ref: string | null, now: Date, hold: number): boolean {
    if (seats.length !== ids.length) {
      const found = new Set(seats.map((s) => s.id));
      const missing = ids.filter((id) => !found.has(id));
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Ghế ${missing.join(', ')} không thuộc suất chiếu ${showtime.id}`,
      });
    }
    const wanted = hold ? 'held' : 'booked';
    if (ref && seats.every((s) => s.bookingRef === ref && s.status === wanted && (wanted === 'booked' || !this.isFree(s, now)))) return true;
    const taken = seats.filter((s) => !this.isFree(s, now));
    if (taken.length) {
      throw new RpcException({
        code: status.ALREADY_EXISTS,
        message: `Seat ${taken.map((s) => s.seatCode).join(', ')} is already booked`,
      });
    }
    return false;
  }

  // ✅ THUẬT TOÁN PESSIMISTIC LOCKING (SELECT ... FOR UPDATE), mở rộng cho nhiều ghế:
  // khoá các ghế theo thứ tự id cố định để hai đơn giành chéo ghế không bị deadlock
  private async reserveSeatsPessimistic(showtime: Showtime, ids: string[], ref: string | null, hold: number) {
    const queryRunner = this.masterDataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const [{ now }] = await queryRunner.query('SELECT now() AS now');
      // NOWAIT: ghế đang bị giao dịch khác khoá -> từ chối NGAY thay vì xếp hàng chờ khoá.
      // Không có NOWAIT, N khách tranh 1 ghế phải lần lượt lấy khoá chỉ để bị từ chối (đo được ~100 ms/khách,
      // 30 khách là vượt hạn chót 1,5 s và làm circuit breaker mở). Thứ tự id cố định vẫn giữ để tránh deadlock.
      let seats: Seat[];
      try {
        seats = await queryRunner.manager.find(Seat, {
          where: { id: In(ids), showtimeId: showtime.id },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write', onLocked: 'nowait' },
        });
      } catch (err) {
        if (err?.code !== '55P03') throw err; // 55P03 = lock_not_available
        throw new RpcException({ code: status.ALREADY_EXISTS, message: 'Ghế đang được người khác giữ, vui lòng chọn ghế khác hoặc thử lại sau giây lát' });
      }

      if (this.checkSeats(showtime, ids, seats, ref, new Date(now), hold)) {
        await queryRunner.commitTransaction();
        return { list: seats, replayed: true, dbNow: new Date(now) };
      }

      const heldUntil = hold ? new Date(new Date(now).getTime() + hold * 1000) : null;
      for (const seat of seats) {
        seat.status = hold ? 'held' : 'booked';
        seat.bookingRef = ref;
        seat.heldUntil = heldUntil;
      }
      await queryRunner.manager.save(seats);
      await queryRunner.commitTransaction();
      return { list: seats, replayed: false, dbNow: new Date(now) };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ✅ THUẬT TOÁN OPTIMISTIC LOCKING (VERSION COLUMN ATOMIC CHECK), mở rộng cho nhiều ghế:
  // đọc không khoá, rồi cập nhật có điều kiện version trong MỘT giao dịch; một ghế xung đột -> huỷ cả đơn
  private async reserveSeatsOptimistic(showtime: Showtime, ids: string[], ref: string | null, hold: number) {
    const [{ now }] = await this.masterDataSource.query('SELECT now() AS now');
    const seats = await this.seatRepo.find({ where: { id: In(ids), showtimeId: showtime.id }, order: { id: 'ASC' } });
    if (this.checkSeats(showtime, ids, seats, ref, new Date(now), hold)) return { list: seats, replayed: true, dbNow: new Date(now) };

    const heldUntil = hold ? new Date(new Date(now).getTime() + hold * 1000) : null;
    await this.masterDataSource.transaction(async (manager) => {
      for (const seat of seats) {
        const updateResult = await manager
          .createQueryBuilder()
          .update(Seat)
          .set({ status: hold ? 'held' : 'booked', bookingRef: ref, heldUntil, version: () => 'version + 1' })
          // version khớp = không ai sửa ghế kể từ lúc đọc (kể cả ghế 'held' đã quá hạn)
          .where('id = :id AND showtime_id = :showtimeId AND version = :version', {
            id: seat.id,
            showtimeId: showtime.id,
            version: seat.version,
          })
          .execute();

        if (updateResult.affected === 0) {
          throw new RpcException({
            code: status.ABORTED,
            message: `Optimistic Lock Conflict: Seat ${seat.seatCode} was updated by a concurrent transaction (version conflict)`,
          });
        }
        seat.status = hold ? 'held' : 'booked';
        seat.heldUntil = heldUntil;
      }
    });
    return { list: seats, replayed: false, dbNow: new Date(now) };
  }

  /**
   * Chốt đơn giữ chỗ sau khi thanh toán: held -> booked, chỉ khi ghế còn được giữ bởi đúng bookingRef và CHƯA hết hạn.
   * Gọi lại nhiều lần vẫn an toàn (ghế đã booked bởi bookingRef này -> coi như thành công).
   */
  async confirmSeats(showtimeId: string, seatIds: string[], bookingRef: string) {
    const ids = [...new Set((seatIds || []).filter(Boolean))];
    if (!bookingRef || !ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'confirmSeats cần bookingRef và seatIds' });
    }
    const showtime = await this.showtimeRepo.findOne({ where: { id: showtimeId } });
    if (!showtime) {
      throw new RpcException({ code: status.NOT_FOUND, message: `Showtime ${showtimeId} not found` });
    }
    const seats = await this.masterDataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .update(Seat)
        .set({ status: 'booked', heldUntil: null, version: () => 'version + 1' })
        .where(`showtime_id = :showtimeId AND id IN (:...ids) AND booking_ref = :ref AND status = 'held' AND held_until > now()`, { showtimeId, ids, ref: bookingRef })
        .execute();
      const list = await manager.find(Seat, { where: { id: In(ids), showtimeId }, order: { id: 'ASC' } });
      if (list.length !== ids.length || !list.every((s) => s.status === 'booked' && s.bookingRef === bookingRef)) {
        throw new RpcException({ code: status.FAILED_PRECONDITION, message: 'Hết thời gian giữ ghế — ghế đã được trả lại cho người khác' });
      }
      return list;
    });
    this.stats.primaryWrites++;
    await this.invalidateSeats(showtimeId);
    console.log(`[INVENTORY-SERVICE] [HOST: ${this.hostname}] Confirm ref=${bookingRef} showtime=${showtimeId} seats=${ids.join(',')}`);
    return {
      success: true,
      message: `Confirmed ${seats.length} seat(s)`,
      showtimeId,
      movieName: showtime.movieName,
      room: showtime.room,
      showTime: showtime.showTime,
      startsAt: showtimeDto(showtime).startsAt,
      seats: seats.map((s) => ({ seatId: s.id, seatCode: s.seatCode, price: seatPrice(showtime, s.seatCode) })),
      replayed: false,
      processedByHost: this.hostname,
      timestamp: new Date().toISOString(),
      heldUntil: '',
      holdRemainingSeconds: 0,
    };
  }

  // Bước bù trừ (Saga) / huỷ giữ chỗ: chỉ nhả những ghế đang được giữ bởi đúng bookingRef này
  async releaseSeats(showtimeId: string, seatIds: string[], bookingRef: string, onlyHeld = false) {
    const ids = [...new Set((seatIds || []).filter(Boolean))];
    if (!bookingRef || !ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'releaseSeats cần bookingRef và seatIds' });
    }
    const result = await this.masterDataSource
      .createQueryBuilder()
      .update(Seat)
      .set({ status: 'available', bookingRef: null, heldUntil: null, version: () => 'version + 1' })
      .where(`showtime_id = :showtimeId AND id IN (:...ids) AND booking_ref = :ref AND status IN (${onlyHeld ? "'held'" : "'booked', 'held'"})`, {
        showtimeId,
        ids,
        ref: bookingRef,
      })
      .execute();
    const released = result.affected || 0;
    if (released) await this.invalidateSeats(showtimeId);
    console.log(`[INVENTORY-SERVICE] [HOST: ${this.hostname}] [SAGA] Release ref=${bookingRef} showtime=${showtimeId} seats=${ids.join(',')} -> released=${released}`);
    return { success: true, released };
  }

  // Đối soát: mọi ghế đang gắn mã đơn (held / booked), đọc trên CSDL CHÍNH (nguồn sự thật, không đọc bản sao trễ)
  async listRefSeats(limit: number) {
    const rows = await this.masterDataSource.query(
      `SELECT id AS "seatId", showtime_id AS "showtimeId", seat_code AS "seatCode", booking_ref AS "bookingRef", status
       FROM seats WHERE booking_ref IS NOT NULL ORDER BY showtime_id, id LIMIT $1`,
      [Math.max(1, Math.min(Number(limit) || 20000, 50000))],
    );
    return { seats: rows };
  }

  // Trả các ghế giữ chỗ đã quá hạn về trạng thái trống (chạy trên mọi máy; câu lệnh idempotent,
  // máy đang là Standby / mất quorum thì lệnh ghi bị chặn và được bỏ qua)
  private async sweepExpiredHolds() {
    try {
      const rows: { showtime_id: string }[] = await this.masterDataSource.query(
        `UPDATE seats SET status = 'available', booking_ref = NULL, held_until = NULL, version = version + 1
         WHERE status = 'held' AND held_until < now() RETURNING showtime_id`,
      );
      const list = Array.isArray(rows?.[0]) ? (rows[0] as any) : rows;
      const showtimes = [...new Set((list || []).map((r: any) => r.showtime_id))] as string[];
      if (showtimes.length) {
        console.log(`[INVENTORY] [${this.nodeId}] Hết hạn giữ chỗ: trả ${list.length} ghế (suất ${showtimes.join(', ')})`);
        await Promise.all(showtimes.map((id) => this.invalidateSeats(id)));
      }
    } catch (e) {}
  }

  // "Ghế đã đổi" -> exchange fanout trên cụm RabbitMQ 3 nút; gateway cả 2 máy đẩy tiếp tới trình duyệt bằng SSE.
  // Không cần xác nhận: sự kiện chỉ là gợi ý "hãy tải lại", trình duyệt vẫn hỏi định kỳ khi mất kết nối.
  // Mất liên lạc với RabbitMQ thì bỏ qua (không xếp hàng trong RAM chờ gửi).
  private readonly amqpConn = process.env.RABBITMQ_URL ? amqp.connect(process.env.RABBITMQ_URL.split(','), { heartbeatIntervalInSeconds: 5, reconnectTimeInSeconds: 2 }) : null;
  private readonly seatEvents = this.amqpConn?.createChannel({
    json: false,
    setup: (ch: Channel) => ch.assertExchange('seats.changed', 'fanout', { durable: true }),
  });
  private notifySeatsChanged(showtimeId: string) {
    if (!this.amqpConn?.isConnected() || !this.seatEvents) return;
    this.seatEvents.publish('seats.changed', '', Buffer.from(showtimeId), { persistent: false }).catch(() => {});
  }

  // Xoá cache sơ đồ ghế (Redis chỉ còn là cache: Redis Master chết thì inventory bỏ qua cache, đọc thẳng CSDL)
  // rồi báo "ghế đã đổi" qua RabbitMQ.
  private async invalidateSeats(showtimeId: string) {
    try {
      await this.invalidateCache(showtimeId);
    } finally {
      this.notifySeatsChanged(showtimeId); // SAU khi xoá cache: trình duyệt tải lại không gặp bản cũ
    }
  }

  private async invalidateCache(showtimeId: string) {
    if (!this.redisWrite) return;
    let pos = '0';
    try {
      const [r] = await this.masterDataSource.query(`SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint::text AS pos`);
      pos = r?.pos || '0';
    } catch (e) {}
    try {
      // Một lệnh nguyên tử: tăng thế hệ, nâng mốc WAL (chỉ tăng), xoá cache, báo "ghế đã đổi"
      await this.redisWrite.eval(INVALIDATE_LUA, 3, `seatsgen:${showtimeId}`, `seatslsn:${showtimeId}`, `seats:${showtimeId}`, pos, showtimeId);
    } catch (e) {}
  }

  // Demo: vai trò thật của từng kết nối CSDL / Redis (Primary hay Standby, Master hay Replica)
  async getClusterInfo() {
    const pgInfo = async (ds: DataSource) => {
      try {
        const [r] = await ds.query(
          `SELECT inet_server_addr()::text AS ip, pg_is_in_recovery() AS standby,
                  (SELECT count(*)::int FROM pg_stat_replication) AS replicas,
                  (SELECT status FROM seats WHERE id = '20') AS a20`,
        );
        return { ok: true, ip: r.ip.replace(/\/32$/, ''), role: r.standby ? 'STANDBY' : 'PRIMARY', streamingReplicas: r.replicas, seatA20: r.a20 };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };
    const redisInfo = async (client: Redis | null) => {
      if (!client) return { ok: false, error: 'not configured' };
      try {
        const text = await client.info('replication');
        const role = /role:(\w+)/.exec(text)?.[1] || 'unknown';
        const replicas = Number(/connected_slaves:(\d+)/.exec(text)?.[1] || 0);
        const link = /master_link_status:(\w+)/.exec(text)?.[1];
        return { ok: true, host: client.options.host, role: role === 'slave' ? 'REPLICA' : role.toUpperCase(), replicas, link: link || null, cachedSeats: await client.exists('seats:1') === 1 };
      } catch (err) {
        return { ok: false, host: client.options.host, error: err.message };
      }
    };
    const [write, read, redisWrite, redisRead] = await Promise.all([
      pgInfo(this.masterDataSource),
      pgInfo(this.replicaDataSource),
      redisInfo(this.redisWrite),
      redisInfo(this.redisRead),
    ]);
    return {
      service: 'inventory-service',
      nodeId: this.nodeId,
      hostname: this.hostname,
      lockStrategy: this.getLockStrategy(),
      db: { write, read },
      redis: { write: redisWrite, read: redisRead },
      stats: this.stats,
      cacheTrusted: this.redisMasterAlive,
      timestamp: new Date().toISOString(),
    };
  }
}
