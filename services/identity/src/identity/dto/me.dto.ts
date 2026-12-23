import { ApiProperty } from '@nestjs/swagger';
import type { User } from '../entities/user.entity';
import { UserDto } from './user.dto';

/**
 * Response `GET /auth/me` (route 5, RE.IDENTITY v2.10 §1.12): `UserDto` cộng `hasPassword`. Chỉ route 5 có
 * trường này; danh sách quản trị và các route khác giữ `UserDto` để không phải đọc `password_hash`.
 */
export class MeDto extends UserDto {
  @ApiProperty({
    example: true,
    description:
      'false với tài khoản chỉ đăng nhập Google: giao diện hiện "Đặt mật khẩu" (quên mật khẩu) thay cho "Đổi mật khẩu"',
  })
  hasPassword!: boolean;

  /** Chỉ suy ra boolean từ `passwordHash`, không bao giờ chép hash ra ngoài. */
  static fromUser(user: Parameters<typeof UserDto.from>[0] & Pick<User, 'passwordHash'>): MeDto {
    // Boolean(...): cả null (tài khoản Google) lẫn undefined (cột không được select) đều là false
    return { ...UserDto.from(user), hasPassword: Boolean(user.passwordHash) };
  }
}
