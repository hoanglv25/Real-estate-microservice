import { randomUUID } from 'node:crypto';
import { startIdentityInfra } from './helpers/identity-infra';
import type { IdentityInfra } from './helpers/identity-infra';
import { resetTokenOf, waitForMails } from './helpers/mail-capture';
import { GOOGLE_ID_TOKEN_VERIFIER } from '../src/identity/services/google-id-token.verifier';
import type { GoogleIdentity } from '../src/identity/services/google-id-token.verifier';
import { googleTokenInvalid } from '../src/identity/errors/identity.errors';

/**
 * Đổi mật khẩu (route 20, RE.IDENTITY v2.10, C53): test 45, 46, 47 của `Component_Class_Design §5`, với
 * Postgres + Redis THẬT. Google giả như google.infra-spec.ts (token dạng `ok:<sub>:<email>`); thư bắt bằng
 * transport giả (C27).
 */
const fakeVerifier = {
  async verify(idToken: string): Promise<GoogleIdentity> {
    const [kind, sub, email] = idToken.split(':');
    if (kind !== 'ok') throw googleTokenInvalid();
    return { sub, email, emailVerified: true, name: 'Nguyễn Văn An' };
  },
};

describe('Đổi mật khẩu với hạ tầng thật', () => {
  let x: IdentityInfra;
  const PASSWORD = 'Mat-khau-du-dai-1';
  const NEW_PASSWORD = 'Mat-khau-moi-9999';
  const email = () => `cp-${randomUUID().slice(0, 8)}@example.com`;
  const http = () => x.t.http();
  const login = (e: string, password: string) =>
    http().post('/api/v1/auth/login').send({ email: e, password });
  const refresh = (refreshToken: string) =>
    http().post('/api/v1/auth/refresh').send({ refreshToken });
  const me = (accessToken: string) =>
    http().get('/api/v1/auth/me').set('Authorization', `Bearer ${accessToken}`);
  const changePassword = (accessToken: string, currentPassword: string, newPassword: string) =>
    http()
      .put('/api/v1/users/me/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword, newPassword });

  /** Tài khoản ACTIVE có mật khẩu, đã đăng nhập (luồng OTP đã test ở otp.infra-spec.ts). */
  async function loggedInUser() {
    const e = email();
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email: e, password: PASSWORD, fullName: 'Nguyễn Văn An', role: 'TENANT' });
    await x.pg.query(
      `UPDATE users SET status = 'ACTIVE', email_verified_at = now() WHERE id = $1`,
      [res.body.data.id],
    );
    const session = (await login(e, PASSWORD)).body.data;
    return {
      email: e,
      id: res.body.data.id as string,
      accessToken: session.accessToken as string,
      refreshToken: session.refreshToken as string,
    };
  }

  beforeAll(async () => {
    x = await startIdentityInfra({
      env: { GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com' },
      overrides: [{ token: GOOGLE_ID_TOKEN_VERIFIER, value: fakeVerifier }],
    });
  });
  afterAll(async () => {
    await x?.close();
  });

  describe('test 45: luồng đổi mật khẩu qua HTTP', () => {
    it('200 cặp token mới, 2 truy vấn DB; phiên cũ bị thu hồi; mật khẩu cũ hết dùng, mật khẩu mới dùng được', async () => {
      const u = await loggedInUser();
      const other = (await login(u.email, PASSWORD)).body.data; // phiên trên thiết bị khác

      x.queries.length = 0;
      const res = await changePassword(u.accessToken, PASSWORD, NEW_PASSWORD);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ tokenType: 'Bearer', expiresIn: 900 });
      expect(res.body.data.refreshToken).not.toBe(u.refreshToken);
      expect(x.queries).toHaveLength(2);
      expect(x.queries[0]).toMatch(/SELECT/);
      expect(x.queries[1]).toMatch(/UPDATE "users"/);

      // Mọi phiên cũ (cả thiết bị này lẫn thiết bị khác) bị thu hồi
      expect((await refresh(u.refreshToken)).status).toBe(401);
      expect((await refresh(other.refreshToken)).status).toBe(401);
      // Phiên mới dùng tiếp được
      expect((await refresh(res.body.data.refreshToken)).status).toBe(200);

      expect((await login(u.email, PASSWORD)).status).toBe(401);
      expect((await login(u.email, NEW_PASSWORD)).status).toBe(200);
    });

    it('gọi lại cùng body (access token cũ còn hạn) -> 400 IDENTITY_CURRENT_PASSWORD_INCORRECT', async () => {
      const u = await loggedInUser();
      expect((await changePassword(u.accessToken, PASSWORD, NEW_PASSWORD)).status).toBe(200);

      const again = await changePassword(u.accessToken, PASSWORD, NEW_PASSWORD);
      expect(again.status).toBe(400);
      expect(again.body.error.code).toBe('IDENTITY_CURRENT_PASSWORD_INCORRECT');
    });

    it('sai mật khẩu hiện tại -> 400, không thu hồi phiên, mật khẩu giữ nguyên', async () => {
      const u = await loggedInUser();
      const res = await changePassword(u.accessToken, 'Sai-mat-khau-123', NEW_PASSWORD);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('IDENTITY_CURRENT_PASSWORD_INCORRECT');
      expect((await refresh(u.refreshToken)).status).toBe(200);
      expect((await login(u.email, PASSWORD)).status).toBe(200);
    });

    it('không token -> 401; mật khẩu mới 7 ký tự -> 400 VALIDATION_FAILED', async () => {
      const u = await loggedInUser();
      const noToken = await http()
        .put('/api/v1/users/me/password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(noToken.status).toBe(401);

      const short = await changePassword(u.accessToken, PASSWORD, '1234567');
      expect(short.status).toBe(400);
      expect(short.body.error.code).toBe('VALIDATION_FAILED');
      expect((await login(u.email, PASSWORD)).status).toBe(200);
    });

    it('tài khoản bị khóa sau khi có access token -> 403 IDENTITY_ACCOUNT_LOCKED, không đổi gì', async () => {
      const u = await loggedInUser();
      await x.pg.query(`UPDATE users SET status = 'LOCKED' WHERE id = $1`, [u.id]);

      const res = await changePassword(u.accessToken, PASSWORD, NEW_PASSWORD);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('IDENTITY_ACCOUNT_LOCKED');

      await x.pg.query(`UPDATE users SET status = 'ACTIVE' WHERE id = $1`, [u.id]);
      expect((await login(u.email, PASSWORD)).status).toBe(200);
    });
  });

  it('test 46: tài khoản chỉ Google -> 409 IDENTITY_PASSWORD_NOT_SET; đặt mật khẩu qua quên mật khẩu thì hasPassword true và route 20 dùng được', async () => {
    const e = email();
    const session = (
      await http()
        .post('/api/v1/auth/google')
        .send({ idToken: `ok:sub-${randomUUID()}:${e}`, role: 'TENANT' })
    ).body.data;
    expect((await me(session.accessToken)).body.data.hasPassword).toBe(false);

    const res = await changePassword(session.accessToken, 'bat-ky-gi', NEW_PASSWORD);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDENTITY_PASSWORD_NOT_SET');

    // Route 12–13: đặt mật khẩu qua email
    expect((await http().post('/api/v1/auth/forgot-password').send({ email: e })).status).toBe(202);
    const [mail] = await waitForMails(e, 1);
    const reset = await http()
      .post('/api/v1/auth/reset-password')
      .send({ token: resetTokenOf(mail), newPassword: PASSWORD });
    expect(reset.status).toBe(204);

    const fresh = (await login(e, PASSWORD)).body.data;
    expect((await me(fresh.accessToken)).body.data.hasPassword).toBe(true);
    expect((await changePassword(fresh.accessToken, PASSWORD, NEW_PASSWORD)).status).toBe(200);
    expect((await login(e, NEW_PASSWORD)).status).toBe(200);
  });

  it('test 47: hai lời đổi đồng thời, cùng mật khẩu cũ, khác mật khẩu mới -> đúng một 200; mật khẩu của lời 200 có hiệu lực', async () => {
    const u = await loggedInUser();
    const candidates = ['Mat-khau-moi-AAAA', 'Mat-khau-moi-BBBB'];

    const results = await Promise.all(
      candidates.map((p) => changePassword(u.accessToken, PASSWORD, p)),
    );

    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    const loser = results.find((r) => r.status !== 200)!;
    expect([
      [409, 'CONFLICT'],
      [400, 'IDENTITY_CURRENT_PASSWORD_INCORRECT'],
    ]).toContainEqual([loser.status, loser.body.error.code]);

    const winner = candidates[results.indexOf(ok[0])];
    const lost = candidates[results.indexOf(loser)];
    expect((await login(u.email, winner)).status).toBe(200);
    expect((await login(u.email, lost)).status).toBe(401);
    expect((await login(u.email, PASSWORD)).status).toBe(401);
  });
});
