import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEmail,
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
  @IsNotEmpty({ message: 'Thiếu suất chiếu (showtimeId)' })
  @IsString({ message: 'showtimeId phải là chuỗi' })
  @MaxLength(50)
  showtimeId: string;

  // Đặt 1 ghế (tương thích kịch bản demo cũ) — bắt buộc khi không gửi seatIds
  @ValidateIf((o) => !o.seatIds)
  @IsNotEmpty({ message: 'Chưa chọn ghế (seatId hoặc seatIds)' })
  @IsString({ message: 'seatId phải là chuỗi' })
  @MaxLength(50)
  seatId?: string;

  // Đặt nhiều ghế trong một giao dịch: được tất cả hoặc không ghế nào
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty({ message: 'Chưa chọn ghế nào' })
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING, { message: `Mỗi lần đặt tối đa ${MAX_SEATS_PER_BOOKING} ghế` })
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  seatIds?: string[];

  @IsNotEmpty({ message: 'Vui lòng nhập họ tên người nhận vé' })
  @IsString({ message: 'Họ tên phải là chuỗi' })
  @MaxLength(100, { message: 'Họ tên tối đa 100 ký tự' })
  userName: string;

  // Email nhận vé: tuỳ chọn với client demo, trang web bắt buộc nhập
  @IsOptional()
  @IsEmail({}, { message: 'Email không hợp lệ' })
  @MaxLength(254)
  email?: string;

  // Khoá idempotency do client sinh (UUID). Có thể gửi qua header Idempotency-Key thay vì body
  @IsOptional()
  @IsString()
  @Matches(REQUEST_ID_RE, { message: 'requestId phải gồm 8–64 ký tự chữ, số hoặc dấu -' })
  requestId?: string;
}
