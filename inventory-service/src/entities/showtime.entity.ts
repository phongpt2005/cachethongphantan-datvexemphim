import { Entity, PrimaryColumn, Column } from 'typeorm';

@Entity('showtimes')
export class Showtime {
  @PrimaryColumn({ type: 'varchar', length: 50 })
  id: string;

  @Column({ name: 'movie_name', type: 'varchar', length: 255 })
  movieName: string;

  @Column({ type: 'varchar', length: 100 })
  room: string;

  @Column({ name: 'show_time', type: 'varchar', length: 100 })
  showTime: string;

  // Thời điểm bắt đầu thật (null với suất demo '1' và các suất mẫu cũ)
  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  // Giá vé do server quyết định (client chỉ hiển thị): ghế thường / ghế VIP, đơn vị đồng
  @Column({ name: 'price_normal', type: 'int', default: 85000 })
  priceNormal: number;

  @Column({ name: 'price_vip', type: 'int', default: 110000 })
  priceVip: number;

  // Các hàng ghế VIP, ví dụ "EF"
  @Column({ name: 'vip_rows', type: 'varchar', length: 20, default: 'EF' })
  vipRows: string;
}

// Giá của một ghế theo cấu hình suất chiếu
export function seatPrice(showtime: Showtime, seatCode: string): number {
  const vip = !!seatCode && (showtime.vipRows || '').includes(seatCode[0]);
  return vip ? showtime.priceVip : showtime.priceNormal;
}
