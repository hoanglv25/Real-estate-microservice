# infra/k6 — công cụ đo thí nghiệm lỗi

Dùng cho các thí nghiệm lỗi E1–E10. Đo trên hệ thống chạy bằng Docker Compose.

## 1. Chuẩn bị (một lần)

```powershell
# Hạ tầng + 6 service
docker compose --env-file .env -f infra/compose/docker-compose.yml --profile dev --profile apps up -d --build
# Người thuê cho k6: 50 tài khoản k6-tenant-001…050@seed.realestate.local, cùng mật khẩu seed
$env:SEED_USER_PASSWORD='<mật khẩu seed, ≥ 12 ký tự>'
$env:SEED_LOAD_TENANTS='50'
pnpm --filter @realestate/identity seed:users
pnpm --filter @realestate/listing seed:listings     # 30 tin, nếu chưa có
```

Không cần cài k6: `run.mjs` chạy image `grafana/k6:1.8.2` (đổi bằng biến `K6_IMAGE`) trên network
`realestate-net`, gọi service bằng tên container (`http://api-gateway:8080`, `http://rental:3003`).

## 2. Chạy

```powershell
$env:SEED_USER_PASSWORD='<mật khẩu seed>'           # k6 đăng nhập bằng mật khẩu này; không ghi vào file nào
pnpm exp:run e1 --trial                             # chạy thử → results/_trial/e1-<giờ>-gateway/
pnpm exp:run e1 --label lan1                        # lần đo thật → results/e1/<giờ>-gateway-lan1/
pnpm exp:run e1 --target rental --label lan1        # gọi thẳng rental (bỏ qua gateway) để so độ trễ
pnpm exp:snapshot                                   # chỉ chụp dữ liệu, in ra màn hình
```

| Tham số     | Mặc định  | Ý nghĩa                                                  |
| ----------- | --------- | -------------------------------------------------------- |
| `--target`  | `gateway` | `gateway` hoặc `rental`                                  |
| `--vus`     | `50`      | Số người thuê cùng gửi (≤ `SEED_LOAD_TENANTS` đã seed)   |
| `--listing` | tự chọn   | Id tin; không có thì lấy tin `RENT` `AVAILABLE` đầu tiên |
| `--settle`  | `5`       | Giây chờ trước ảnh chụp sau (cho outbox kịp gửi)         |
| `--label`   | —         | Nhãn thư mục (`a-z0-9-`)                                 |
| `--trial`   | —         | Lưu ở `results/_trial/`                                  |

**Lưu ý:** chạy `--trial` một lần làm nóng trước các lần đo thật (lần đầu sau lúc nghỉ chậm hơn nhiều: p50 442 ms so với 72 ms). Đăng nhập là route công khai, gateway giới hạn theo IP 100 lần/60 giây → chờ ≥ 60 giây giữa hai
lần chạy 50 người. Tin của lần trước đã `HELD`, lần sau tự chọn tin khác; hết tin thì reset
dữ liệu (mục "Reset toàn bộ dữ liệu dev" trong README gốc).

## 3. Kết quả (commit vào repo)

| File                                          | Nội dung                                                                                                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `raw.json`                                    | File thô: mọi điểm đo của k6 (NDJSON, `--out json`)                                                                                                                                |
| `summary.json`                                | Tóm tắt của k6 (`--summary-export`)                                                                                                                                                |
| `k6.log`                                      | Đầu ra của k6                                                                                                                                                                      |
| `snapshot-before.json`, `snapshot-after.json` | Ảnh chụp dữ liệu trước/sau (`snapshot.mjs`)                                                                                                                                        |
| `result.json`                                 | Đếm lại từ `raw.json`: số response theo status và `error.code`, độ trễ min/p50/p90/p95/max (ms) của request đo                                                                     |
| `meta.json`                                   | Commit, nhánh, có sửa chưa commit không, máy, phiên bản Docker/k6, số VU, tin, biến timeout/retry/TTL/rate limit **đang chạy** trong từng container (lọc bỏ mọi biến giống bí mật) |

## 4. E2 — tắt listing giữa lúc có tải

```powershell
$env:SEED_USER_PASSWORD='<mật khẩu seed>'
$env:SEED_LOAD_TENANTS='10'; pnpm --filter @realestate/identity seed:users   # cần ≥ 10 người thuê tải
pnpm exp:run e2 --trial              # làm nóng
pnpm exp:run e2 --label lan1         # rồi lan2, lan3
```

`e2-listing-down.js`: 10 người thuê, mỗi người một tin riêng, lặp 70 giây: đặt cọc → hủy ngay (nhả giữ chỗ) →
`GET /deposits/mine` → `GET /notifications`. `run.mjs` thấy dòng `E2:` (setup xong) thì `docker stop re-listing` ở giây 15
và `docker start re-listing` ở giây 40, ghi mốc thật vào `meta.json` (`fault.events`). Mỗi request có tag
`phase` = `before`/`during`/`after` theo lúc gửi; `result.json` có thêm `byPhase` (status, mã lỗi, p50/p95, các lệnh đọc)
và `recoverySeconds` (từ lúc bật lại tới request đặt cọc `201` đầu tiên).

**Kết quả thử 18/12/2026** (máy Linux 4 vCPU, không Docker: 6 service chạy `node dist/main.js`, dừng listing bằng `kill -9`,
payOS là máy chủ giả, mã nguồn `develop@a736cbf`, `HTTP_TIMEOUT_MS=3000`, `HTTP_MAX_RETRIES=2`, `LISTING_CALL_TIMEOUT_MS=2000`).
1 lần làm nóng + 3 lần đo; số trong ô là lần 1 / lần 2 / lần 3:

| Chỉ số                                        | Trước (0–15 s)                | Trong (listing tắt, 15–40 s)                | Sau (40–70 s)                                                 |
| --------------------------------------------- | ----------------------------- | ------------------------------------------- | ------------------------------------------------------------- |
| `POST /deposits`: số request                  | 140 / 141 / 140               | 190 / 190 / 191                             | 272 / 280 / 280                                               |
| `201`                                         | 100%                          | 0 / 1 / 1 (gửi trong vài ms trước lệnh tắt) | 272 / 272 / 279                                               |
| `503 UPSTREAM_UNAVAILABLE`                    | 0                             | 190 / 189 / 190                             | 0 / 6 / 1 (listing đang khởi động)                            |
| Khác                                          | 0                             | 0                                           | `409 LISTING_NOT_AVAILABLE` 0 / 2 / 0                         |
| p50 / p95 `POST /deposits` (ms)               | 34 / 155 · 28 / 102 · 40 / 83 | 316 / 329 · 313 / 321 · 310 / 314           | 29 / 69 · 26 / 46 · 24 / 43                                   |
| `GET /deposits/mine`, `GET /notifications`    | 100% `200`                    | 100% `200`                                  | 100% `200`                                                    |
| Hồi phục (giây từ lúc bật tới `201` đầu tiên) |                               |                                             | 1,11 / 0,96 / 0,80                                            |
| Dữ liệu sau cả 4 lần                          |                               |                                             | 0 tin `HELD`, 0 đơn `PENDING_PAYMENT`, outbox tồn 0 ở cả 4 DB |

Đọc kết quả: khi listing tắt, rental trả `503` có mã rõ sau ~0,3 giây (ECONNREFUSED được thử lại 2 lần, chờ 100 ms rồi 200 ms, không chờ tới timeout
3 giây của gateway), không tạo đơn và không để lại giữ chỗ mồ côi; các chức năng không cần listing vẫn chạy. Bật lại
khoảng 1 giây là đặt cọc thành công trở lại. Trên Docker cần đo lại bằng `pnpm exp:run e2` để có `meta.json` của máy nhóm.

## 5. Thêm thí nghiệm

Viết kịch bản `eN-<tên>.js` (dùng `lib/common.js`), thêm một dòng vào `EXPERIMENTS` trong `run.mjs`
(`script`, tên request đo, tên metric đếm status).
