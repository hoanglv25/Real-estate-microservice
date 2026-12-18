// E3 — tắt RabbitMQ rồi bật lại (RE_Failure_Experiment_Guide.md §5). Chạy qua `pnpm exp:run e3` (run.mjs).
//
// Không dùng k6: cần đọc `payos_order_code` trong payment_db để gửi webhook có chữ ký, và đo outbox theo thời gian.
// Trình tự (mỗi người thuê một tin riêng):
//   1. Đăng nhập VUS người thuê tải, chọn VUS tin RENT còn AVAILABLE.
//   2. `docker stop re-rabbitmq`.
//   3. Mỗi người thuê `POST /deposits` (kỳ vọng 201: rental ghi đơn + outbox, không cần RabbitMQ).
//   4. Gửi webhook payOS hợp lệ (ký bằng khóa của payOS giả) cho từng đơn (kỳ vọng 200: payment commit, outbox tăng).
//   5. Chờ tới giây `upAt` tính từ lúc tắt, đọc outbox tồn, `docker start re-rabbitmq`.
//   6. Đo mỗi 500 ms: outbox tồn ở 4 DB, số đơn `PAID`; dừng khi outbox rỗng và đủ đơn `PAID` (tối đa `--settle`… 180 s).
//   7. Đối chiếu `processed_events` của rental, notification với các `payment.deposited` đã phát (không thiếu, không trùng).
// Đơn đo xong ở trạng thái PAID (tiền giả vào ví trung gian), tin chuyển DEPOSITED: mỗi lần đo dùng hết VUS tin.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';
import { dbContext, query } from './snapshot.mjs';

const require = createRequire(new URL('../../services/payment/package.json', import.meta.url));
const { NodeCryptoProvider } = require('@payos/node/lib/crypto/node-crypto');

const CONTAINER = 're-rabbitmq';
const DOWN_AT = 3; // giây sau khi đăng nhập xong thì tắt RabbitMQ
const UP_AT = 30; // giây tính từ lúc tắt thì bật lại
const CONVERGE_TIMEOUT_S = 180;
const uuidOnly = (id) => {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Không phải UUID: ${id}`);
  return id;
};

function docker(action, events) {
  let ok = true;
  try {
    execFileSync('docker', [action, CONTAINER], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    ok = false;
  }
  events.push({ action, container: CONTAINER, at: new Date().toISOString(), ok });
  console.log(`[e3] docker ${action} ${CONTAINER}: ${ok ? 'OK' : 'LỖI'}`);
  return ok;
}

function rows(r) {
  if (r.error) throw new Error(r.error);
  return r.rows;
}

/** Outbox tồn ở 4 DB phát sự kiện. */
function outboxPending(ctx, db) {
  return Object.fromEntries(
    ['identity', 'listing', 'rental', 'payment'].map((s) => [
      s,
      rows(
        query(
          ctx,
          db[s],
          `SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NULL`,
        ),
      )[0].n,
    ]),
  );
}

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

async function api(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const t0 = performance.now();
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ms = +(performance.now() - t0).toFixed(2);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // body không phải JSON
  }
  return { status: res.status, json, ms };
}

/** Giờ Việt Nam dạng payOS `YYYY-MM-DD HH:mm:ss`. */
const vnNow = () =>
  new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

async function signedWebhook(orderCode, amount, key) {
  const data = {
    orderCode,
    amount,
    description: `DC${orderCode}`,
    accountNumber: '0000000000',
    reference: `E3${orderCode}`,
    transactionDateTime: vnNow(),
    currency: 'VND',
    paymentLinkId: `link-${orderCode}`,
    code: '00',
    desc: 'success',
    counterAccountBankId: '',
    counterAccountBankName: '',
    counterAccountName: 'E3 WEBHOOK GIA',
    counterAccountNumber: '',
    virtualAccountName: '',
    virtualAccountNumber: '',
  };
  const signature = await new NodeCryptoProvider().createSignatureFromObj(data, key);
  return { code: '00', desc: 'success', success: true, data, signature };
}

/**
 * Chạy E3, trả `{ result, log, faults, listingIds }`. `opts`: `vus`, `base` (gateway trên máy), `password`,
 * `checksumKey` (khóa của payOS giả mà container payment đang dùng).
 */
export async function runE3({ vus, base, password, checksumKey }) {
  const { ctx, db } = dbContext();
  const lines = [];
  const log = (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    lines.push(line);
    console.log(`[e3] ${msg}`);
  };
  const faults = [];

  // 1. Đăng nhập và chọn tin (người thuê k6-tenant-021… để không trùng E1/E2)
  const emails = Array.from(
    { length: vus },
    (_, i) => `k6-tenant-${String(21 + i).padStart(3, '0')}@seed.realestate.local`,
  );
  const tokens = [];
  for (const email of emails) {
    const r = await api(base, '/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    if (r.status !== 200)
      throw new Error(`Đăng nhập ${email} thất bại: ${r.status} ${r.json?.error?.code ?? ''}`);
    tokens.push(r.json.data.accessToken);
  }
  const found = await api(base, '/api/v1/listings?listingType=RENT&available=true&pageSize=50');
  const listingIds = (found.json?.data ?? []).slice(0, vus).map((l) => l.id);
  if (listingIds.length < vus)
    throw new Error(`Cần ${vus} tin AVAILABLE, chỉ có ${listingIds.length}`);
  log(`E3: ${vus} người thuê, tắt RabbitMQ ở giây ${DOWN_AT}, bật lại sau ${UP_AT} s`);
  const outboxStart = outboxPending(ctx, db);

  // 2. Tắt RabbitMQ
  await sleep(DOWN_AT * 1000);
  if (!docker('stop', faults)) throw new Error('Không dừng được re-rabbitmq');
  const downAt = Date.now();

  // 3. Đặt cọc khi RabbitMQ tắt
  const deposits = [];
  for (let i = 0; i < vus; i++) {
    const r = await api(base, '/api/v1/deposits', {
      method: 'POST',
      token: tokens[i],
      body: { listingId: listingIds[i] },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    deposits.push({
      listingId: listingIds[i],
      depositStatus: r.status,
      depositCode: r.json?.error?.code ?? null,
      depositMs: r.ms,
      depositId: r.json?.data?.depositId ?? null,
    });
    log(`POST /deposits ${i + 1}: ${r.status} ${r.json?.error?.code ?? ''} ${r.ms} ms`);
  }
  const outboxAfterDeposits = outboxPending(ctx, db);

  // 4. Webhook hợp lệ cho từng đơn đã tạo
  for (const d of deposits.filter((x) => x.depositId)) {
    const order = rows(
      query(
        ctx,
        db.payment,
        `SELECT payos_order_code::text AS code, amount_vnd::text AS amount FROM payment_orders WHERE deposit_id = '${uuidOnly(d.depositId)}'`,
      ),
    )[0];
    if (!order) {
      d.webhookStatus = null;
      log(`Không thấy payment order của đơn ${d.depositId}`);
      continue;
    }
    const body = await signedWebhook(Number(order.code), Number(order.amount), checksumKey);
    const r = await api(base, '/api/v1/payments/payos/webhook', { method: 'POST', body });
    d.webhookStatus = r.status;
    d.webhookMs = r.ms;
    log(`Webhook đơn ${d.depositId}: ${r.status} ${r.ms} ms`);
  }
  const ids = deposits.filter((x) => x.depositId).map((x) => `'${uuidOnly(x.depositId)}'`);
  const orderStatus = () =>
    ids.length === 0
      ? []
      : rows(
          query(
            ctx,
            db.payment,
            `SELECT status, count(*)::int AS n FROM payment_orders WHERE deposit_id IN (${ids.join(',')}) GROUP BY 1`,
          ),
        );
  const depositStatus = () =>
    ids.length === 0
      ? []
      : rows(
          query(
            ctx,
            db.rental,
            `SELECT status, count(*)::int AS n FROM deposits WHERE id IN (${ids.join(',')}) GROUP BY 1`,
          ),
        );
  const ordersWhileDown = orderStatus();
  const depositsWhileDown = depositStatus();

  // 5. Chờ tới mốc bật lại
  const wait = downAt + UP_AT * 1000 - Date.now();
  if (wait > 0) await sleep(wait);
  const outboxBeforeStart = outboxPending(ctx, db);
  log(`Outbox tồn trước khi bật lại: ${JSON.stringify(outboxBeforeStart)}`);
  docker('start', faults);
  const upAt = Date.now();

  // 6. Đo hội tụ
  const timeline = [];
  let outboxEmptyAt = null;
  let allPaidAt = null;
  while (Date.now() - upAt < CONVERGE_TIMEOUT_S * 1000) {
    const ob = outboxPending(ctx, db);
    const paid = depositStatus().find((r) => r.status === 'PAID')?.n ?? 0;
    const t = +((Date.now() - upAt) / 1000).toFixed(1);
    timeline.push({ t, outbox: ob, paid });
    if (outboxEmptyAt === null && sum(ob) === 0) outboxEmptyAt = t;
    if (allPaidAt === null && paid === ids.length) allPaidAt = t;
    if (outboxEmptyAt !== null && allPaidAt !== null) break;
    await sleep(500);
  }
  log(`Outbox rỗng sau ${outboxEmptyAt} s, đủ đơn PAID sau ${allPaidAt} s`);

  // 7. Sự kiện payment.deposited của các đơn này đã được rental, notification xử lý đúng một lần
  const events =
    ids.length === 0
      ? []
      : rows(
          query(
            ctx,
            db.payment,
            `SELECT envelope->>'eventId' AS id FROM outbox_events WHERE event_type = 'payment.deposited' AND envelope->'payload'->>'depositId' IN (${ids.join(',')})`,
          ),
        ).map((r) => r.id);
  const processed = {};
  for (const svc of ['rental', 'notification']) {
    const got =
      events.length === 0
        ? []
        : rows(
            query(
              ctx,
              db[svc],
              `SELECT event_id::text AS id FROM processed_events WHERE event_id IN (${events.map((e) => `'${uuidOnly(e)}'`).join(',')})`,
            ),
          ).map((r) => r.id);
    processed[svc] = {
      published: events.length,
      processed: got.length,
      distinct: new Set(got).size,
      missing: events.filter((e) => !got.includes(e)).length,
    };
  }

  const result = {
    experiment: 'e3',
    vus,
    downAtSecond: DOWN_AT,
    upAfterSeconds: UP_AT,
    deposits,
    depositsWhileRabbitDown: {
      byStatus: deposits.reduce((acc, d) => {
        const k = `${d.depositStatus} ${d.depositCode ?? 'OK'}`;
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {}),
      webhookByStatus: deposits.reduce((acc, d) => {
        if (d.webhookStatus != null) acc[d.webhookStatus] = (acc[d.webhookStatus] || 0) + 1;
        return acc;
      }, {}),
      paymentOrders: ordersWhileDown,
      rentalDeposits: depositsWhileDown,
    },
    outbox: {
      atStart: outboxStart,
      afterDeposits: outboxAfterDeposits,
      beforeRabbitStart: outboxBeforeStart,
    },
    convergence: {
      outboxEmptySeconds: outboxEmptyAt,
      allPaidSeconds: allPaidAt,
      finalDeposits: depositStatus(),
      timeline,
    },
    processedEvents: processed,
  };
  return { result, log: lines.join('\n') + '\n', faults, listingIds };
}
