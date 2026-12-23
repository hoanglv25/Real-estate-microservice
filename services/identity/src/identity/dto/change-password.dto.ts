import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './register.dto';

/**
 * Body `PUT /users/me/password` (route 20, RE.IDENTITY v2.10, C53). Người đổi là `sub` trong JWT,
 * không nhận `userId` trong body.
 */
export class ChangePasswordDto {
  /** Chỉ cần khớp mật khẩu đang lưu, nên không kiểm độ dài tối thiểu; trần 128 để không băm chuỗi khổng lồ. */
  @ApiProperty({ example: 'Mat-khau-cu-1', maxLength: PASSWORD_MAX_LENGTH, format: 'password' })
  @IsString()
  @MinLength(1)
  @MaxLength(PASSWORD_MAX_LENGTH)
  currentPassword!: string;

  /** Cùng luật với đăng ký và đặt lại mật khẩu (route 13), áp cho mọi vai trò kể cả ADMIN (§11.3). */
  @ApiProperty({
    example: 'Mat-khau-moi-1',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
    format: 'password',
  })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  newPassword!: string;
}
