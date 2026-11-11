import { Entity, PrimaryColumn, Column, CreateDateColumn, Index } from 'typeorm';

@Entity('bookings')
export class Booking {
  @PrimaryColumn({ type: 'varchar', length: 50 })
  id: string;

  @Column({ name: 'seat_id', type: 'varchar', length: 50 })
  seatId: string;

  @Column({ name: 'showtime_id', type: 'varchar', length: 50 })
  showtimeId: string;

  // Khoá idempotency của đơn (một đơn nhiều ghế -> nhiều dòng chung requestId)
  @Index()
  @Column({ name: 'request_id', type: 'varchar', length: 64, nullable: true })
  requestId: string | null;

  @Column({ name: 'seat_code', type: 'varchar', length: 20, nullable: true })
  seatCode: string | null;

  @Column({ name: 'movie_name', type: 'varchar', length: 255, nullable: true })
  movieName: string | null;

  @Column({ type: 'varchar', length: 254, nullable: true })
  email: string | null;

  // Giá do inventory tính theo cấu hình suất chiếu (không tin giá client gửi lên)
  @Column({ type: 'int', nullable: true })
  price: number | null;

  // Thanh toán (mô phỏng): phương thức + mã giao dịch
  @Column({ name: 'payment_method', type: 'varchar', length: 30, nullable: true })
  paymentMethod: string | null;

  @Column({ name: 'payment_ref', type: 'varchar', length: 64, nullable: true })
  paymentRef: string | null;

  // Thông tin suất chiếu chép sang vé (vé tự đủ thông tin để hiển thị / gửi email, không phải hỏi lại inventory)
  @Column({ type: 'varchar', length: 100, nullable: true })
  room: string | null;

  @Column({ name: 'show_time', type: 'varchar', length: 20, nullable: true })
  showTime: string | null;

  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  @Column({ name: 'user_name', type: 'varchar', length: 100 })
  userName: string;

  @Column({ type: 'varchar', length: 20, default: 'CONFIRMED' })
  status: string;

  // Máy đã xử lý đơn (node1 | node2) — trang quản trị dùng để xem tải chia thế nào, ai ghi lúc failover
  @Column({ type: 'varchar', length: 20, nullable: true })
  node: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
