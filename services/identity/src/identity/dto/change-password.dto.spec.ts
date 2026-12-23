import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChangePasswordDto } from './change-password.dto';

/** Test 39 (`RE.IDENTITY/Component_Class_Design.md §5`): body route 20 `PUT /users/me/password`. */
async function fieldsOf(plain: Record<string, unknown>): Promise<string[]> {
  const dto = plainToInstance(ChangePasswordDto, plain);
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((e) => e.property).sort();
}

const valid = { currentPassword: 'x', newPassword: 'Mat-khau-moi' };

describe('ChangePasswordDto', () => {
  it('hợp lệ: currentPassword 1 ký tự (không kiểm độ dài tối thiểu), newPassword 8 và 128 ký tự', async () => {
    expect(await fieldsOf(valid)).toEqual([]);
    expect(await fieldsOf({ ...valid, newPassword: 'a'.repeat(8) })).toEqual([]);
    expect(await fieldsOf({ ...valid, newPassword: 'a'.repeat(128) })).toEqual([]);
    expect(await fieldsOf({ ...valid, currentPassword: 'a'.repeat(128) })).toEqual([]);
  });

  it.each([
    ['currentPassword rỗng', { currentPassword: '' }, ['currentPassword']],
    ['currentPassword 129 ký tự', { currentPassword: 'a'.repeat(129) }, ['currentPassword']],
    ['currentPassword không phải chuỗi', { currentPassword: 12345678 }, ['currentPassword']],
    ['newPassword 7 ký tự', { newPassword: 'a'.repeat(7) }, ['newPassword']],
    ['newPassword 129 ký tự', { newPassword: 'a'.repeat(129) }, ['newPassword']],
  ])('%s -> lỗi đúng trường', async (_name, patch, fields) => {
    expect(await fieldsOf({ ...valid, ...patch })).toEqual(fields);
  });

  it('thiếu cả hai trường -> lỗi cả hai', async () => {
    expect(await fieldsOf({})).toEqual(['currentPassword', 'newPassword']);
  });

  it('trường lạ (userId) -> lỗi, không tin userId trong body', async () => {
    expect(await fieldsOf({ ...valid, userId: '11111111-1111-4111-8111-111111111111' })).toEqual([
      'userId',
    ]);
  });
});
