import type Redis from 'ioredis';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

/**
 * Ném `503 DEPENDENCY_UNAVAILABLE` nếu Redis chưa dùng được, để thao tác ghi dừng TRƯỚC khi đổi dữ liệu.
 *
 * Client chưa `ready` (đang kết nối lại) thì KHÔNG gửi PING: lệnh sẽ nằm trong hàng đợi chờ rất lâu, nên
 * báo 503 ngay. Dùng chung cho các store của identity (OTP, refresh token; RE.IDENTITY v2.11).
 */
export async function assertRedisReady(redis: Pick<Redis, 'status' | 'ping'>): Promise<void> {
  let ok = redis.status === 'ready';
  if (ok) {
    try {
      ok = (await redis.ping()) === 'PONG';
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    throw new AppException(
      ErrorCode.DEPENDENCY_UNAVAILABLE,
      'Hệ thống phụ thuộc tạm thời không khả dụng, vui lòng thử lại sau',
      503,
    );
  }
}
