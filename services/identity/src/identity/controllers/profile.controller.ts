import { Body, Controller, HttpCode, Patch, Put } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { ErrorResponseDto } from '../../common/errors/error-response.dto';
import { ApiEnvelope } from '../../common/response/api-envelope.decorator';
import { AuthTokensDto } from '../dto/auth-tokens.dto';
import { ChangePasswordDto } from '../dto/change-password.dto';
import { UpdateProfileDto } from '../dto/update-profile.dto';
import { UserDto } from '../dto/user.dto';
import { AuthService } from '../services/auth.service';
import { ProfileService } from '../services/profile.service';

/**
 * Hồ sơ của chính người đăng nhập: /api/v1/users/me (route 15, 20). Không @Public(): JwtAuthGuard toàn cục yêu
 * cầu access token. Người gọi luôn là `sub` trong JWT.
 */
@ApiTags('users')
@ApiBearerAuth()
@Controller('users/me')
export class ProfileController {
  constructor(
    private readonly profile: ProfileService,
    private readonly auth: AuthService,
  ) {}

  @Patch()
  @ApiOperation({ summary: 'Sửa họ tên, số điện thoại của tôi (phone: null để xóa số)' })
  @ApiEnvelope(UserDto)
  @ApiUnauthorizedResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'IDENTITY_PHONE_TAKEN' })
  update(@CurrentUser('sub') userId: string, @Body() dto: UpdateProfileDto): Promise<UserDto> {
    return this.profile.update(userId, dto);
  }

  @Put('password')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Đổi mật khẩu của tôi (route 20): kiểm mật khẩu hiện tại, thu hồi mọi phiên cũ, trả cặp token mới cho thiết bị này',
  })
  @ApiEnvelope(AuthTokensDto)
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'IDENTITY_CURRENT_PASSWORD_INCORRECT hoặc VALIDATION_FAILED',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'Không có token, token sai, hoặc tài khoản đã bị xóa',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description: 'IDENTITY_ACCOUNT_LOCKED, IDENTITY_EMAIL_NOT_VERIFIED',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'IDENTITY_PASSWORD_NOT_SET (tài khoản chỉ Google: đặt mật khẩu qua quên mật khẩu) hoặc CONFLICT (vừa đổi ở nơi khác)',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'DEPENDENCY_UNAVAILABLE: client không biết mật khẩu đã đổi chưa, hãy đăng nhập lại (RE.IDENTITY §1.16)',
  })
  changePassword(
    @CurrentUser('sub') userId: string,
    @Body() dto: ChangePasswordDto,
  ): Promise<AuthTokensDto> {
    return this.auth.changePassword(userId, dto);
  }
}
