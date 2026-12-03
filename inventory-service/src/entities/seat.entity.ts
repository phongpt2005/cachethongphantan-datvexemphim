import { Entity, PrimaryColumn, Column, VersionColumn, Index } from 'typeorm';

export type SeatStatus = 'available' | 'held' | 'booked';

@Entity('seats')
export class Seat {
  @PrimaryColumn({ type: 'varchar', length: 50 })
  id: string;

  @Index()
  @Column({ name: 'showtime_id', type: 'varchar', length: 50 })
  showtimeId: string;

  @Column({ name: 'seat_code', type: 'varchar', length: 20 })
  seatCode: string;

  @Column({ type: 'varchar', length: 20, default: 'available' })
  status: SeatStatus;

  // Mã đơn (requestId) đang giữ ghế: dùng cho idempotency và cho bước bù trừ nhả đúng ghế của đơn đó
  @Column({ name: 'booking_ref', type: 'varchar', length: 64, nullable: true })
  bookingRef: string | null;

  // Hạn giữ chỗ (status = 'held'): quá hạn thì ghế coi như trống và được tiến trình dọn trả về 'available'
  @Column({ name: 'held_until', type: 'timestamptz', nullable: true })
  heldUntil: Date | null;

  @VersionColumn({ default: 1 })
  version: number;
}
