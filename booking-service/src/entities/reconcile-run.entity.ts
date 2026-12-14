import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from 'typeorm';

// Kết quả mỗi lượt đối soát (giữ 100 lượt gần nhất): bản sao booking-service nào cũng đọc được lượt mới nhất
@Entity('reconcile_runs')
export class ReconcileRun {
  @PrimaryGeneratedColumn()
  id: number;

  @CreateDateColumn({ name: 'at' })
  at: Date;

  @Column({ type: 'jsonb' })
  report: Record<string, any>;
}
