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

  @Column({ name: 'user_name', type: 'varchar', length: 100 })
  userName: string;

  @Column({ type: 'varchar', length: 20, default: 'CONFIRMED' })
  status: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
