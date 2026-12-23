import type Redis from 'ioredis';
import { assertRedisReady } from './redis-ready';

/** Test 48 (`RE.IDENTITY/Component_Class_Design.md §5`, v2.11): kiểm Redis sẵn sàng trước khi ghi. */
describe('assertRedisReady', () => {
  const client = (status: string, ping: () => Promise<string>) =>
    ({ status, ping: jest.fn(ping) }) as unknown as Redis & { ping: jest.Mock };

  it('client ready và PING trả PONG -> qua', async () => {
    const redis = client('ready', async () => 'PONG');
    await expect(assertRedisReady(redis)).resolves.toBeUndefined();
    expect(redis.ping).toHaveBeenCalledTimes(1);
  });

  it.each(['connecting', 'reconnecting', 'end'])(
    'client %s -> 503 DEPENDENCY_UNAVAILABLE, KHÔNG gửi PING (lệnh sẽ nằm chờ trong hàng đợi)',
    async (status) => {
      const redis = client(status, async () => 'PONG');
      await expect(assertRedisReady(redis)).rejects.toMatchObject({
        code: 'DEPENDENCY_UNAVAILABLE',
        status: 503,
      });
      expect(redis.ping).not.toHaveBeenCalled();
    },
  );

  it('PING ném lỗi -> 503 DEPENDENCY_UNAVAILABLE', async () => {
    const redis = client('ready', async () => {
      throw new Error('Connection is closed.');
    });
    await expect(assertRedisReady(redis)).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      status: 503,
    });
  });

  it('PING trả khác PONG -> 503 DEPENDENCY_UNAVAILABLE', async () => {
    const redis = client('ready', async () => 'LOADING');
    await expect(assertRedisReady(redis)).rejects.toMatchObject({ status: 503 });
  });
});
