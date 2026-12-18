// Ảnh chụp dữ liệu cho thí nghiệm lỗi (T6.1, RE_Failure_Experiment_Guide.md §2).
//
//   node infra/k6/snapshot.mjs [--listing <id>] [--out <file.json>]     (hoặc: pnpm exp:snapshot …)
//
// Đọc thẳng các DB qua `docker exec <container postgres> psql` bằng superuser trong container (xác thực qua
// socket nội bộ, script không cần mật khẩu). Chỉ ĐỌC. Mỗi truy vấn lỗi (bảng chưa có, DB chưa tạo) ghi `error`
// vào chỉ số đó thay vì dừng cả ảnh chụp.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Đọc KEY=VALUE của .env gốc (chỉ tên DB, tên superuser, cổng; không đọc mật khẩu). */
export function readRootEnv() {
  const file = join(repo, '.env');
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

const ACTIVE = `('PENDING_PAYMENT','PAID','REFUND_REQUESTED')`; // ux_deposits_active_listing (RE.DEPOSIT_SAGA)

/** Chạy một câu SELECT, trả mảng dòng (psql gói kết quả thành JSON để không phải tách cột). */
export function query(ctx, db, sql) {
  const wrapped = `SELECT coalesce(json_agg(x), '[]'::json) FROM (${sql}) x`;
  try {
    const out = execFileSync(
      'docker',
      [
        'exec',
        ctx.container,
        'psql',
        '-U',
        ctx.superuser,
        '-d',
        db,
        '-At',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        wrapped,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { rows: JSON.parse(out.trim() || '[]') };
  } catch (err) {
    const msg = (err.stderr || err.message || String(err)).toString().trim().split('\n')[0];
    return { error: msg };
  }
}

const one = (r, key) => (r.error ? { error: r.error } : (r.rows[0]?.[key] ?? null));

/** Lấy ảnh chụp: 6 chỉ số của §2 (+ trạng thái tin đang đo nếu có `listingId`). */
/** Container Postgres, superuser và tên 5 DB (từ .env gốc, có mặc định). Dùng chung cho snapshot và E3. */
export function dbContext() {
  const env = readRootEnv();
  return {
    ctx: {
      container: process.env.PG_CONTAINER || 're-postgres',
      superuser: env.POSTGRES_SUPERUSER || 'postgres',
    },
    db: {
      identity: env.IDENTITY_DB_NAME || 'identity_db',
      listing: env.LISTING_DB_NAME || 'listing_db',
      rental: env.RENTAL_DB_NAME || 'rental_db',
      payment: env.PAYMENT_DB_NAME || 'payment_db',
      notification: env.NOTIFICATION_DB_NAME || 'notification_db',
    },
  };
}

export function takeSnapshot({ listingId } = {}) {
  const { ctx, db } = dbContext();

  const conflicts = query(
    ctx,
    db.rental,
    `SELECT listing_id, count(*)::int AS active FROM deposits WHERE status IN ${ACTIVE} GROUP BY 1 HAVING count(*) > 1`,
  );
  const balance = query(
    ctx,
    db.payment,
    `SELECT balance_vnd::text AS balance FROM admin_wallet WHERE id = 1`,
  );
  const byType = query(
    ctx,
    db.payment,
    `SELECT type, count(*)::int AS n, sum(amount_vnd)::text AS total FROM wallet_transactions GROUP BY 1 ORDER BY 1`,
  );
  const snapshot = {
    takenAt: new Date().toISOString(),
    // 1. Đơn hoạt động mỗi BĐS: danh sách tin có > 1 đơn hoạt động (đúng phải rỗng)
    activeDepositConflicts: conflicts.error ? { error: conflicts.error } : conflicts.rows,
    // 2. Trạng thái đơn
    depositsByStatus: rowsOf(
      query(
        ctx,
        db.rental,
        `SELECT status, count(*)::int AS n FROM deposits GROUP BY 1 ORDER BY 1`,
      ),
    ),
    // 3. Trạng thái BĐS (tin chưa xóa)
    listingsByStatus: rowsOf(
      query(
        ctx,
        db.listing,
        `SELECT status, count(*)::int AS n FROM listings WHERE deleted_at IS NULL GROUP BY 1 ORDER BY 1`,
      ),
    ),
    // 4. Outbox tồn (chưa publish) ở mỗi DB phát sự kiện
    outboxPending: Object.fromEntries(
      ['identity', 'listing', 'rental', 'payment'].map((s) => [
        s,
        one(
          query(
            ctx,
            db[s],
            `SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NULL`,
          ),
          'n',
        ),
      ]),
    ),
    // 5. Số dư ví so với giao dịch (E10: số dư = Σ vào − Σ ra)
    wallet: walletCheck(balance, byType),
    // 6. Sự kiện đã xử lý (inbox) ở các service consume
    processedEvents: Object.fromEntries(
      ['listing', 'rental', 'payment', 'notification'].map((s) => [
        s,
        one(query(ctx, db[s], `SELECT count(*)::int AS n FROM processed_events`), 'n'),
      ]),
    ),
    notifications: one(
      query(ctx, db.notification, `SELECT count(*)::int AS n FROM notifications`),
      'n',
    ),
  };
  if (listingId) {
    snapshot.listing = {
      id: listingId,
      status: one(
        query(ctx, db.listing, `SELECT status FROM listings WHERE id = '${uuidOnly(listingId)}'`),
        'status',
      ),
      activeDeposits: one(
        query(
          ctx,
          db.rental,
          `SELECT count(*)::int AS n FROM deposits WHERE listing_id = '${uuidOnly(listingId)}' AND status IN ${ACTIVE}`,
        ),
        'n',
      ),
    };
  }
  return snapshot;
}

function rowsOf(r) {
  return r.error ? { error: r.error } : r.rows;
}

/** Chỉ nhận UUID (id ghép thẳng vào SQL vì psql -c không có tham số): chặn chuỗi lạ. */
function uuidOnly(id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`listingId không phải UUID: ${id}`);
  return id;
}

function walletCheck(balance, byType) {
  if (balance.error || byType.error) return { error: balance.error || byType.error };
  const totals = Object.fromEntries(byType.rows.map((r) => [r.type, { n: r.n, total: r.total }]));
  const sum = (types) => types.reduce((s, t) => s + BigInt(totals[t]?.total ?? 0), 0n);
  const expected = sum(['DEPOSIT_IN', 'LATE_PAYMENT_IN']) - sum(['WITHDRAW_OUT', 'REFUND_OUT']);
  const actual = BigInt(balance.rows[0]?.balance ?? 0);
  return {
    balanceVnd: actual.toString(),
    byType: totals,
    expectedVnd: expected.toString(),
    consistent: actual === expected,
  };
}

// Chạy trực tiếp: in hoặc ghi file
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const snap = takeSnapshot({ listingId: opt('--listing') });
  const json = JSON.stringify(snap, null, 2);
  const out = opt('--out');
  if (out) {
    writeFileSync(out, json + '\n');
    console.log(`Đã ghi ${out}`);
  } else {
    console.log(json);
  }
}
