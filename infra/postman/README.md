# infra/postman — Postman collection và Newman

| File                                 | Nội dung                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `RealEstate.postman_collection.json` | 47 request qua API Gateway, 7 thư mục theo luồng demo. Mỗi request có test (status + `error.code`)         |
| `local.postman_environment.json`     | `base_url` và email tài khoản seed. **Mật khẩu để trống**: điền trong Postman hoặc truyền bằng `--env-var` |

## Chuẩn bị

Hệ thống chạy bằng Docker Compose (xem `project-knowledge/guides/RE_Docker_Local_Guide.md`), đã seed:

```powershell
$env:SEED_ADMIN_EMAIL='admin@seed.realestate.local'; $env:SEED_ADMIN_PASSWORD='<mật khẩu admin>'
pnpm --filter @realestate/identity seed:admin
$env:SEED_USER_PASSWORD='<mật khẩu seed>'
pnpm --filter @realestate/identity seed:users
pnpm --filter @realestate/listing seed:listings
```

Nếu admin của máy bạn dùng email khác, sửa `admin_email` trong environment.

## Chạy

```powershell
npx newman run infra/postman/RealEstate.postman_collection.json `
  -e infra/postman/local.postman_environment.json `
  --env-var admin_password='<mật khẩu admin>' `
  --env-var landlord_password='<mật khẩu seed>' --env-var tenant_password='<mật khẩu seed>' `
  --delay-request 50
```

Chạy lại nhiều lần trên cùng database vẫn xanh: mỗi lần tạo một tin mới (`run_suffix`), cuối cùng hủy đơn cọc để nhả giữ chỗ.
Không commit file kết quả `--reporter-json-export` vì trong đó có mật khẩu và token.

## Nội dung

| Thư mục                                             | Thành công                                                                                                  | Lỗi nghiệp vụ / bảo mật được kiểm                                                                                                                                                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 00 Chuẩn bị                                         | `/health`, đăng nhập admin, 2 chủ trọ, 2 người thuê                                                         |                                                                                                                                                                                                                            |
| 01 Tài khoản (identity)                             | `/auth/me`, xoay vòng refresh token                                                                         | `409 IDENTITY_EMAIL_TAKEN` (email viết hoa), `401 IDENTITY_INVALID_CREDENTIALS`, `401 IDENTITY_INVALID_REFRESH_TOKEN` (dùng lại token cũ), `401` JWT sai chữ ký, `404` gọi `/internal/*` qua gateway, `403 FORBIDDEN_ROLE` |
| 02 Tin đăng (listing)                               | Danh mục tỉnh/quận, tạo tin, admin duyệt, tìm theo bán kính 2 km                                            | `403 FORBIDDEN_ROLE` (người thuê đăng tin), `409 LISTING_ALREADY_REVIEWED`, `403 LISTING_NOT_OWNER`, `404 LISTING_NOT_FOUND`                                                                                               |
| 03 Lịch xem và đặt cọc (rental → listing → payment) | Đặt lịch xem, đặt cọc (saga, cọc = 10% giá thuê, tin → `HELD`), gửi lại cùng `Idempotency-Key` trả cùng đơn | `409 RENTAL_VIEWING_DUPLICATE`, `409 LISTING_NOT_AVAILABLE`, `409 LISTING_HAS_ACTIVE_DEPOSIT`, `409 RENTAL_INVALID_TRANSITION`, người khác xem đơn → `403/404`                                                             |
| 04 Thanh toán (payment)                             | Admin xem ví                                                                                                | Webhook sai chữ ký trả `200` nhưng đơn vẫn `PENDING_PAYMENT`; `409 PAYMENT_WITHDRAWAL_NOT_ELIGIBLE`/`PAYMENT_BANK_ACCOUNT_MISSING`; `403 FORBIDDEN_ROLE`                                                                   |
| 05 Thông báo và chat (notification)                 | Danh sách thông báo, mở hội thoại, gửi tin                                                                  | `404 NOTIFICATION_NOT_FOUND`, `400 NOTIFICATION_SELF_CONVERSATION`, `403` người ngoài đọc hội thoại                                                                                                                        |
| 06 Dọn dẹp (bù trừ saga)                            | Hủy đơn → `CANCELLED`, tin về `AVAILABLE`, hủy lại vẫn `200` (idempotent)                                   | `409 RENTAL_INVALID_TRANSITION` (yêu cầu hoàn đơn đã hủy)                                                                                                                                                                  |

Đơn cọc cần payOS tạo link. Luồng **đã thanh toán** (webhook hợp lệ → `PAID` → bàn giao → rút tiền) không nằm trong collection vì
`orderCode` không lộ ra API công khai; dùng script `services/payment/src/scripts/send-fake-webhook.ts` khi demo.

## Kết quả chạy thử

18/12/2026, máy thử Linux, mã nguồn `develop@a736cbf`, payOS thay bằng máy chủ giả (`PAYOS_BASE_URL`), không có R2:
47/47 request, 47/47 assertion đạt, chạy hai lần liên tiếp trên cùng database đều xanh; thời gian phản hồi trung bình 15 ms.
