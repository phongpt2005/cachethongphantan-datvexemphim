import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import Redis from 'ioredis';
import * as os from 'os';
import { Showtime, seatPrice } from './entities/showtime.entity';
import { Seat } from './entities/seat.entity';

const MAX_SEATS_PER_BOOKING = Number(process.env.MAX_SEATS_PER_BOOKING || 6);

@Injectable()
export class InventoryService implements OnModuleInit {
  private readonly logger = new Logger('InventoryService');
  private readonly hostname = os.hostname();
  private readonly nodeId = process.env.NODE_ID || 'node1';

  private redisWrite: Redis | null = null;
  private redisRead: Redis | null = null;

  // Bộ đếm phục vụ demo: cache-aside hit/miss, số lần đọc ở Standby, số lần ghi ở Primary
  private readonly stats = { cacheHits: 0, cacheMisses: 0, replicaReads: 0, primaryWrites: 0 };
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
    await this.seedCatalog();
  }

  // Suất chiếu cho trang web đặt vé (suất '1' ở trên dành riêng cho kịch bản demo).
  // Mỗi suất 6 hàng × 10 ghế, id ghế dạng "<suất>-<mã ghế>"; khoảng 1/4 ghế đã bán sẵn tại quầy.
  private async seedCatalog() {
    const catalog = [
      { id: '101', movieName: 'Mắt Bão', room: 'Phòng 1', showTime: '18:00' },
      { id: '102', movieName: 'Mắt Bão', room: 'Phòng 1', showTime: '21:15' },
      { id: '103', movieName: 'Chuyến Tàu Cuối', room: 'Phòng 2', showTime: '17:30' },
      { id: '104', movieName: 'Chuyến Tàu Cuối', room: 'Phòng 2', showTime: '20:00' },
      { id: '105', movieName: 'Thành Phố Không Ngủ', room: 'Phòng 3', showTime: '19:00' },
      { id: '106', movieName: 'Thành Phố Không Ngủ', room: 'Phòng 3', showTime: '22:00' },
      { id: '107', movieName: 'Mùa Hè Ở Hội An', room: 'Phòng 4', showTime: '16:45' },
      { id: '108', movieName: 'Mùa Hè Ở Hội An', room: 'Phòng 4', showTime: '19:30' },
    ];
    for (const st of catalog) {
      try {
        if (await this.showtimeRepo.findOne({ where: { id: st.id } })) continue;
        await this.showtimeRepo.save(this.showtimeRepo.create(st));
        const seats: Seat[] = [];
        for (const row of 'ABCDEF') {
          for (let n = 1; n <= 10; n++) {
            const sold = (Number(st.id) * 7 + row.charCodeAt(0) * 3 + n * 5) % 4 === 0;
            seats.push(this.seatRepo.create({ id: `${st.id}-${row}${n}`, showtimeId: st.id, seatCode: `${row}${n}`, status: sold ? 'booked' : 'available', version: 1 }));
          }
        }
        await this.seatRepo.save(seats);
        console.log(`[INVENTORY] Seed suất ${st.id}: ${st.movieName} ${st.showTime} (${seats.length} ghế)`);
      } catch (err) {
        // Gateway máy kia có thể seed cùng lúc -> trùng khoá chính, bỏ qua
        console.error(`Seed catalog ${st.id}: ${err.message}`);
      }
    }
  }

  async listShowtimes() {
    const rows = await this.replicaDataSource.query(`
      SELECT s.id, s.movie_name AS "movieName", s.room, s.show_time AS "showTime",
             s.price_normal AS "priceNormal", s.price_vip AS "priceVip", s.vip_rows AS "vipRows",
             count(se.id)::int AS "totalSeats",
             count(se.id) FILTER (WHERE se.status = 'available')::int AS "availableSeats"
      FROM showtimes s LEFT JOIN seats se ON se.showtime_id = s.id
      WHERE s.id <> '1'
      GROUP BY s.id, s.price_normal, s.price_vip, s.vip_rows ORDER BY s.movie_name, s.show_time`);
    this.stats.replicaReads++;
    return { showtimes: rows };
  }

  async resetData() {
    for (let i = 1; i <= 20; i++) {
      await this.seatRepo.update(
        { id: `${i}` },
        { status: i === 20 ? 'available' : 'booked', version: 1, bookingRef: null },
      );
    }
    if (this.redisWrite) {
      try {
        await this.redisWrite.del('seats:1');
      } catch (e) {}
    }
    return { success: true, message: 'Reset data completed.' };
  }

  async getShowtime(showtimeId: string) {
    const showtime = await this.showtimeReadRepo.findOne({ where: { id: showtimeId } });
    if (!showtime) {
      throw new RpcException({ code: status.NOT_FOUND, message: `Showtime ${showtimeId} not found` });
    }
    return showtime;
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
    this.stats.replicaReads++;
    const seats = await this.seatReadRepo.find({ where: { showtimeId }, order: { id: 'ASC' } });
    if (this.redisWrite) {
      try {
        await this.redisWrite.setex(cacheKey, 15, JSON.stringify(seats));
      } catch (e) {}
    }
    return { seats };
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
   */
  async reserveSeats(showtimeId: string, seatIds: string[], userName: string, bookingRef?: string) {
    const ids = [...new Set((seatIds || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Chưa chọn ghế nào' });
    }
    if (ids.length > MAX_SEATS_PER_BOOKING) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: `Mỗi lần đặt tối đa ${MAX_SEATS_PER_BOOKING} ghế` });
    }
    const ref = bookingRef ? String(bookingRef).slice(0, 64) : null;
    const strategy = this.getLockStrategy();
    console.log(`[INVENTORY-SERVICE] [HOST: ${this.hostname}] [TIME: ${new Date().toISOString()}] Reserve request user=${userName} showtime=${showtimeId} seats=${ids.join(',')} ref=${ref || '-'} lock=${strategy}`);
    const showtime = await this.showtimeRepo.findOne({ where: { id: showtimeId } });
    if (!showtime) {
      throw new RpcException({ code: status.NOT_FOUND, message: `Showtime ${showtimeId} not found` });
    }

    const seats = strategy === 'pessimistic'
      ? await this.reserveSeatsPessimistic(showtime, ids, ref)
      : await this.reserveSeatsOptimistic(showtime, ids, ref);

    if (!seats.replayed) {
      this.stats.primaryWrites++;
      // Xoá cache trên Redis Master -> tự đồng bộ sang Redis Replica của cả 2 node
      await this.invalidateSeats(showtime.id);
    }
    return {
      success: true,
      message: seats.replayed
        ? `Yêu cầu ${ref} đã được xử lý trước đó — trả lại kết quả cũ`
        : `Reserved ${seats.list.length} seat(s) via ${strategy === 'pessimistic' ? 'Pessimistic' : 'Optimistic'} Lock`,
      showtimeId: showtime.id,
      movieName: showtime.movieName,
      seats: seats.list.map((s) => ({ seatId: s.id, seatCode: s.seatCode, price: seatPrice(showtime, s.seatCode) })),
      replayed: seats.replayed,
      processedByHost: this.hostname,
      timestamp: new Date().toISOString(),
    };
  }

  // Kiểm tra chung cho cả 2 chiến lược. Trả true nếu đây là yêu cầu lặp lại của cùng bookingRef.
  private checkSeats(showtime: Showtime, ids: string[], seats: Seat[], ref: string | null): boolean {
    if (seats.length !== ids.length) {
      const found = new Set(seats.map((s) => s.id));
      const missing = ids.filter((id) => !found.has(id));
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Ghế ${missing.join(', ')} không thuộc suất chiếu ${showtime.id}`,
      });
    }
    if (ref && seats.every((s) => s.status !== 'available' && s.bookingRef === ref)) return true;
    const taken = seats.filter((s) => s.status !== 'available');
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
  private async reserveSeatsPessimistic(showtime: Showtime, ids: string[], ref: string | null) {
    const queryRunner = this.masterDataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const seats = await queryRunner.manager.find(Seat, {
        where: { id: In(ids), showtimeId: showtime.id },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (this.checkSeats(showtime, ids, seats, ref)) {
        await queryRunner.commitTransaction();
        return { list: seats, replayed: true };
      }

      for (const seat of seats) {
        seat.status = 'booked';
        seat.bookingRef = ref;
      }
      await queryRunner.manager.save(seats);
      await queryRunner.commitTransaction();
      return { list: seats, replayed: false };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ✅ THUẬT TOÁN OPTIMISTIC LOCKING (VERSION COLUMN ATOMIC CHECK), mở rộng cho nhiều ghế:
  // đọc không khoá, rồi cập nhật có điều kiện version trong MỘT giao dịch; một ghế xung đột -> huỷ cả đơn
  private async reserveSeatsOptimistic(showtime: Showtime, ids: string[], ref: string | null) {
    const seats = await this.seatRepo.find({ where: { id: In(ids), showtimeId: showtime.id }, order: { id: 'ASC' } });
    if (this.checkSeats(showtime, ids, seats, ref)) return { list: seats, replayed: true };

    await this.masterDataSource.transaction(async (manager) => {
      for (const seat of seats) {
        const updateResult = await manager
          .createQueryBuilder()
          .update(Seat)
          .set({ status: 'booked', bookingRef: ref, version: () => 'version + 1' })
          .where('id = :id AND showtime_id = :showtimeId AND version = :version AND status = :status', {
            id: seat.id,
            showtimeId: showtime.id,
            version: seat.version,
            status: 'available',
          })
          .execute();

        if (updateResult.affected === 0) {
          throw new RpcException({
            code: status.ABORTED,
            message: `Optimistic Lock Conflict: Seat ${seat.seatCode} was updated by a concurrent transaction (version conflict)`,
          });
        }
      }
    });
    return { list: seats, replayed: false };
  }

  // Bước bù trừ (Saga): chỉ nhả những ghế đang được giữ bởi đúng bookingRef này
  async releaseSeats(showtimeId: string, seatIds: string[], bookingRef: string) {
    const ids = [...new Set((seatIds || []).filter(Boolean))];
    if (!bookingRef || !ids.length) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'releaseSeats cần bookingRef và seatIds' });
    }
    const result = await this.masterDataSource
      .createQueryBuilder()
      .update(Seat)
      .set({ status: 'available', bookingRef: null, version: () => 'version + 1' })
      .where('showtime_id = :showtimeId AND id IN (:...ids) AND booking_ref = :ref AND status = :status', {
        showtimeId,
        ids,
        ref: bookingRef,
        status: 'booked',
      })
      .execute();
    const released = result.affected || 0;
    if (released) await this.invalidateSeats(showtimeId);
    console.log(`[INVENTORY-SERVICE] [HOST: ${this.hostname}] [SAGA] Release ref=${bookingRef} showtime=${showtimeId} seats=${ids.join(',')} -> released=${released}`);
    return { success: true, released };
  }

  private async invalidateSeats(showtimeId: string) {
    if (this.redisWrite) {
      try {
        await this.redisWrite.del(`seats:${showtimeId}`);
      } catch (e) {}
    }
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
