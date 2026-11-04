import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { MAX_SEATS_PER_BOOKING, REQUEST_ID_RE } from './create-booking.dto';

export const PAYMENT_METHODS = ['card', 'ewallet', 'bank'] as const;

// Bước 1 của luồng có thanh toán: giữ ghế trong vài phút
export class CreateHoldDto {
  @IsNotEmpty({ message: 'Thiếu suất chiếu (showtimeId)' })
  @IsString()
  @MaxLength(50)
  showtimeId: string;

  @IsArray()
  @ArrayNotEmpty({ message: 'Chưa chọn ghế nào' })
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING, { message: `Mỗi lần đặt tối đa ${MAX_SEATS_PER_BOOKING} ghế` })
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  seatIds: string[];

  @IsNotEmpty({ message: 'Vui lòng nhập họ tên người nhận vé' })
  @IsString()
  @MaxLength(100, { message: 'Họ tên tối đa 100 ký tự' })
  userName: string;

  @IsNotEmpty({ message: 'Vui lòng nhập email nhận vé' })
  @IsEmail({}, { message: 'Email không hợp lệ' })
  @MaxLength(254)
  email: string;

  @IsOptional()
  @IsString()
  @Matches(REQUEST_ID_RE, { message: 'requestId phải gồm 8–64 ký tự chữ, số hoặc dấu -' })
  requestId?: string;
}

// "Vé của tôi" trên mọi thiết bị: email + một mã vé
export class LookupTicketsDto {
  @IsNotEmpty({ message: 'Vui lòng nhập email' })
  @IsEmail({}, { message: 'Email không hợp lệ' })
  @MaxLength(254)
  email: string;

  @IsNotEmpty({ message: 'Vui lòng nhập mã vé' })
  @IsString()
  @MaxLength(64)
  code: string;
}

// Bước 2: thanh toán (mô phỏng) và chốt vé
export class ConfirmHoldDto {
  @IsIn(PAYMENT_METHODS as unknown as string[], { message: 'Phương thức thanh toán không hợp lệ' })
  paymentMethod: string;
}
