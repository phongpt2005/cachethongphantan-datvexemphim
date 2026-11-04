import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export const MAX_SEATS_PER_BOOKING = Number(process.env.MAX_SEATS_PER_BOOKING || 6);
export const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export class CreateBookingDto {
  @IsNotEmpty({ message: 'showtimeId is required' })
  @IsString({ message: 'showtimeId must be a string' })
  @MaxLength(50)
  showtimeId: string;

  // Đặt 1 ghế (tương thích kịch bản demo cũ) — bắt buộc khi không gửi seatIds
  @ValidateIf((o) => !o.seatIds)
  @IsNotEmpty({ message: 'seatId or seatIds is required' })
  @IsString({ message: 'seatId must be a string' })
  @MaxLength(50)
  seatId?: string;

  // Đặt nhiều ghế trong một giao dịch: được tất cả hoặc không ghế nào
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty({ message: 'seatIds must not be empty' })
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING, { message: `Mỗi lần đặt tối đa ${MAX_SEATS_PER_BOOKING} ghế` })
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  seatIds?: string[];

  @IsNotEmpty({ message: 'userName is required' })
  @IsString({ message: 'userName must be a string' })
  @MaxLength(100)
  userName: string;

  // Khoá idempotency do client sinh (UUID). Có thể gửi qua header Idempotency-Key thay vì body
  @IsOptional()
  @IsString()
  @Matches(REQUEST_ID_RE, { message: 'requestId phải gồm 8–64 ký tự chữ, số hoặc dấu -' })
  requestId?: string;
}
