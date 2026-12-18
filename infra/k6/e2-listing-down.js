// E2 — Tắt listing khi đang có người đặt cọc (RE_Failure_Experiment_Guide.md §4).
//
// VUS người thuê, mỗi người một tin riêng, lặp trong DURATION giây: đặt cọc → (201 thì) hủy ngay để nhả giữ chỗ →
// xem đơn của mình → xem thông báo. run.mjs dừng container listing ở giây DOWN_AT và bật lại ở giây UP_AT; mỗi
// request được gắn tag `phase` = before | during | after theo thời điểm gửi, nên số đo tách được trước/trong/sau.
//
// Kỳ vọng: trong lúc listing tắt, POST /deposits trả 503 UPSTREAM_UNAVAILABLE nhanh (không treo tới timeout của
// gateway), không tạo đơn; GET /deposits/mine và thông báo vẫn 200 (không phụ thuộc listing). Sau khi bật lại,
// đặt cọc thành công trở lại.
//
// Biến: VUS (mặc định 10, ≤ số người thuê tải đã seed và ≤ số tin AVAILABLE), DURATION (70), DOWN_AT (15),
// UP_AT (40), TARGET=gateway|rental, SEED_USER_PASSWORD (bắt buộc). Chạy qua `pnpm exp:run e2` (infra/k6/run.mjs).
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import {
  BASE_URL,
  RENTAL_URL,
  loginMany,
  requireEnv,
  safeJson,
  tenantEmails,
  uuid,
} from './lib/common.js';

const VUS = Number(__ENV.VUS || 10);
const DURATION = Number(__ENV.DURATION || 70);
const DOWN_AT = Number(__ENV.DOWN_AT || 15);
const UP_AT = Number(__ENV.UP_AT || 40);
const TARGET = __ENV.TARGET || 'gateway';

export const options = {
  scenarios: {
    load: { executor: 'constant-vus', vus: VUS, duration: `${DURATION}s`, gracefulStop: '10s' },
  },
  setupTimeout: '120s',
  summaryTrendStats: ['min', 'med', 'p(90)', 'p(95)', 'max', 'avg', 'count'],
  thresholds: {
    'http_req_duration{name:deposit}': ['max>=0'],
    'http_req_duration{name:deposits-mine}': ['max>=0'],
    'http_req_duration{name:notifications}': ['max>=0'],
  },
};

/** Số response theo status, mã lỗi và giai đoạn; run.mjs đếm lại từ file thô. */
const depositStatus = new Counter('deposit_status');
const readStatus = new Counter('read_status');

/** VUS tin RENT còn AVAILABLE khác nhau, mỗi người thuê một tin (tránh 409 do tranh nhau, chỉ đo ảnh hưởng của sự cố). */
function pickListings(n) {
  const res = http.get(`${BASE_URL}/api/v1/listings?listingType=RENT&available=true&pageSize=50`, {
    tags: { name: 'setup-listings' },
  });
  const items = res.status === 200 ? res.json('data') || [] : [];
  if (items.length < n) throw new Error(`Cần ${n} tin AVAILABLE, chỉ có ${items.length}`);
  return items.slice(0, n).map((l) => l.id);
}

export function setup() {
  const tokens = loginMany(tenantEmails(VUS), requireEnv('SEED_USER_PASSWORD'));
  const listingIds = pickListings(VUS);
  console.log(
    `E2: ${VUS} người thuê, ${DURATION}s, listing tắt ở giây ${DOWN_AT}, bật ở giây ${UP_AT}`,
  );
  return { tokens, listingIds, t0: Date.now() };
}

function phaseOf(t0) {
  const s = (Date.now() - t0) / 1000;
  if (s < DOWN_AT) return 'before';
  return s < UP_AT ? 'during' : 'after';
}

export default function (data) {
  const base = TARGET === 'rental' ? RENTAL_URL : BASE_URL;
  const auth = { Authorization: `Bearer ${data.tokens[__VU - 1]}` };
  let phase = phaseOf(data.t0);

  const res = http.post(
    `${base}/api/v1/deposits`,
    JSON.stringify({ listingId: data.listingIds[__VU - 1] }),
    {
      headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': uuid() },
      tags: { name: 'deposit', phase },
    },
  );
  const code = res.status >= 400 ? safeJson(res, 'error.code') || 'NO_CODE' : 'OK';
  depositStatus.add(1, { status: String(res.status), code, phase });
  check(res, { 'có phản hồi': (r) => r.status !== 0 });

  if (res.status === 201) {
    // Nhả giữ chỗ để vòng sau đặt lại được; lỗi ở đây cũng được ghi (status của bước bù trừ)
    const id = safeJson(res, 'data.depositId');
    const c = http.post(`${base}/api/v1/deposits/${id}/cancel`, null, {
      headers: auth,
      tags: { name: 'cancel', phase },
    });
    readStatus.add(1, { req: 'cancel', status: String(c.status), phase });
  }

  phase = phaseOf(data.t0);
  const mine = http.get(`${base}/api/v1/deposits/mine`, {
    headers: auth,
    tags: { name: 'deposits-mine', phase },
  });
  readStatus.add(1, { req: 'deposits-mine', status: String(mine.status), phase });

  if (TARGET === 'gateway') {
    const n = http.get(`${BASE_URL}/api/v1/notifications`, {
      headers: auth,
      tags: { name: 'notifications', phase },
    });
    readStatus.add(1, { req: 'notifications', status: String(n.status), phase });
  }
  sleep(1);
}
