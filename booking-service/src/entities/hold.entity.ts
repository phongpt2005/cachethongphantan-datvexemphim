import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

export type HoldStatus = 'HELD' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED' | 'FAILED';

/**
 * Đơn giữ chỗ chờ thanh toán. id = requestId của client (khoá idempotency) = bookingRef bên inventory.
 * Nguồn sự thật về hạn giữ ghế là inventory (held_until theo đồng hồ CSDL); bảng này lưu thông tin đơn
 * để bước thanh toán / huỷ biết ghế nào, giá bao nhiêu, của ai.
 */
@Entity('holds')
export class Hold {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ name: 'showtime_id', type: 'varchar', length: 50 })
  showtimeId: string;

  @Column({ name: 'movie_name', type: 'varchar', length: 255, nullable: true })
  movieName: string | null;

  // [{ seatId, seatCode, price }]
  @Column({ type: 'jsonb' })
  seats: { seatId: string; seatCode: string; price: number }[];

  // Thông tin suất chiếu chép sang vé (vé tự đủ thông tin để hiển thị / gửi email, không phải hỏi lại inventory)
  @Column({ type: 'varchar', length: 100, nullable: true })
  room: string | null;

  @Column({ name: 'show_time', type: 'varchar', length: 20, nullable: true })
  showTime: string | null;

  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  @Column({ name: 'user_name', type: 'varchar', length: 100 })
  userName: string;

  @Column({ type: 'varchar', length: 254, nullable: true })
  email: string | null;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  @Column({ type: 'varchar', length: 20, default: 'HELD' })
  status: HoldStatus;

  @Column({ name: 'payment_method', type: 'varchar', length: 30, nullable: true })
  paymentMethod: string | null;

  @Column({ name: 'payment_ref', type: 'varchar', length: 64, nullable: true })
  paymentRef: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
