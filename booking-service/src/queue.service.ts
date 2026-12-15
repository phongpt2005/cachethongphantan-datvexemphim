import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

export interface QueueState {
  showtimeId: string;
  active: boolean;
  epoch: number;
  seq: number;
  nextSeq: number;
  admittedUpto: number;
  activeShowtimes: string[];
  opensAt: string;
}

/**
 * Bộ đếm của phòng chờ ảo. Mỗi thao tác là MỘT câu lệnh nguyên tử trên CSDL chính, nên hai gateway ở hai máy cùng
 * cấp số / cùng cho vào mà không cần khoá phân tán; failover CSDL không làm mất chỗ trong hàng (đã nhân bản đồng bộ).
 */
@Injectable()
export class QueueService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  // TypeORM + Postgres: UPDATE/DELETE trả [rows, rowCount], SELECT/INSERT trả rows -> lấy dòng đầu cho cả hai dạng
  private async one(sql: string, params: any[]): Promise<any> {
    const res = await this.ds.query(sql, params);
    return Array.isArray(res?.[0]) ? res[0][0] : res?.[0];
  }

  private state(row: any, showtimeId: string, seq = 0): QueueState {
    return {
      showtimeId,
      active: !!row?.active,
      epoch: Number(row?.epoch || 0),
      seq,
      nextSeq: Number(row?.next_seq || 0),
      admittedUpto: Number(row?.admitted_upto || 0),
      activeShowtimes: [],
      opensAt: row?.opens_at ? new Date(row.opens_at).toISOString() : '',
    };
  }

  private parseTime(v: string): Date {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw Object.assign(new Error(`giờ mở bán không hợp lệ: ${v}`), { code: 3 });
    return d;
  }

  async control(op: string, showtimeId: string, n = 0, active = false, opensAt = ''): Promise<QueueState> {
    switch (op) {
      case 'status': {
        const r = await this.one('SELECT * FROM queue_state WHERE showtime_id = $1', [showtimeId]);
        return this.state(r, showtimeId);
      }
      case 'join': {
        // Gateway gom các lệnh vào hàng trong ~50 ms rồi xin một DẢI n số bằng một câu lệnh (group commit): 200 khách
        // vào hàng cùng lúc = vài lệnh ghi thay vì 200 giao dịch tranh khoá cùng một dòng. seq = số CUỐI của dải.
        const k = Math.max(1, Math.min(1000, Math.floor(n) || 1));
        const r = await this.one(
          'UPDATE queue_state SET next_seq = next_seq + $2, updated_at = now() WHERE showtime_id = $1 AND active RETURNING *',
          [showtimeId, k],
        );
        return r ? this.state(r, showtimeId, Number(r.next_seq)) : this.state(null, showtimeId);
      }
      case 'admit': {
        // Không cho vào quá số người đang chờ: mốc không chạy trước hàng (người đến sau không được vào ngay).
        // Chưa tới giờ mở bán: giữ nguyên mốc (vẫn trả dòng để gateway biết giờ mở bán). Giờ so theo đồng hồ CSDL chính
        // -> 2 gateway ở 2 máy cùng mở bán đúng một thời điểm dù đồng hồ máy lệch nhau.
        const r = await this.one(
          `UPDATE queue_state SET admitted_upto = CASE WHEN opens_at IS NULL OR opens_at <= now()
                                                     THEN LEAST(next_seq, admitted_upto + $2) ELSE admitted_upto END,
                                  updated_at = now()
           WHERE showtime_id = $1 AND active RETURNING *`,
          [showtimeId, Math.max(0, Math.floor(n))],
        );
        return this.state(r, showtimeId);
      }
      case 'set': {
        // Bật lại: epoch mới, đếm lại từ 0 -> vé xếp hàng của lần trước hết giá trị
        const r = await this.one(
          `INSERT INTO queue_state (showtime_id, active, epoch, opens_at) VALUES ($1, $2, 1, $3)
           ON CONFLICT (showtime_id) DO UPDATE SET
             active = EXCLUDED.active,
             opens_at = EXCLUDED.opens_at,
             epoch = CASE WHEN EXCLUDED.active AND NOT queue_state.active THEN queue_state.epoch + 1 ELSE queue_state.epoch END,
             next_seq = CASE WHEN EXCLUDED.active AND NOT queue_state.active THEN 0 ELSE queue_state.next_seq END,
             admitted_upto = CASE WHEN EXCLUDED.active AND NOT queue_state.active THEN 0 ELSE queue_state.admitted_upto END,
             updated_at = now()
           RETURNING *`,
          [showtimeId, active, active && opensAt ? this.parseTime(opensAt) : null],
        );
        return this.state(r, showtimeId);
      }
      case 'list': {
        const rows = await this.ds.query('SELECT showtime_id FROM queue_state WHERE active ORDER BY showtime_id');
        return { ...this.state(null, ''), activeShowtimes: rows.map((x: any) => x.showtime_id) };
      }
      default:
        throw Object.assign(new Error(`op không hợp lệ: ${op}`), { code: 3 });
    }
  }
}
