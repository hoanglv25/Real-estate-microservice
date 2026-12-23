import type Redis from 'ioredis';
import { RedisRefreshTokenStore } from './redis-refresh-token.store';

/**
 * Test 48 (RE.IDENTITY v2.11): `assertReady` của store refresh token. Các nhánh chi tiết của phép kiểm nằm ở
 * `redis-ready.spec.ts`; ở đây chỉ chốt store dùng đúng client của mình. Phần Lua chạy với Redis thật ở
 * `test/refresh-token.store.infra-spec.ts`.
 */
describe('RedisRefreshTokenStore.assertReady (test 48)', () => {
  const storeWith = (status: string, ping: () => Promise<string>) =>
    // defineCommand: constructor đăng ký các script Lua, không liên quan tới phép kiểm
    new RedisRefreshTokenStore(
      { status, ping: jest.fn(ping), defineCommand: jest.fn() } as unknown as Redis,
      60,
      'p:',
    );

  it('client ready + PONG -> qua', async () => {
    await expect(storeWith('ready', async () => 'PONG').assertReady()).resolves.toBeUndefined();
  });

  it.each(['connecting', 'reconnecting', 'end'])(
    'status %s -> 503 DEPENDENCY_UNAVAILABLE',
    async (status) => {
      await expect(storeWith(status, async () => 'PONG').assertReady()).rejects.toMatchObject({
        code: 'DEPENDENCY_UNAVAILABLE',
        status: 503,
      });
    },
  );

  it('PING ném lỗi -> 503 DEPENDENCY_UNAVAILABLE', async () => {
    const store = storeWith('ready', async () => {
      throw new Error('Connection is closed.');
    });
    await expect(store.assertReady()).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      status: 503,
    });
  });
});
