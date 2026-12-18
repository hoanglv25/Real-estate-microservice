# OpenAPI công khai của từng service

Sinh từ code bằng `pnpm --filter @realestate/<service> openapi:export` (Swagger của NestJS), rồi chép vào đây để nộp
cùng mã nguồn (file `services/<service>/openapi.json` bị `.gitignore`). Đường dẫn là đường dẫn đi qua API Gateway
(`/api/v1/...`). API nội bộ viết tay nằm ở `../*-internal.v1.yaml`.

| File                        | Số endpoint   | Có lỗi `4xx` nghiệp vụ mô tả trong response |
| --------------------------- | ------------- | ------------------------------------------- |
| `identity.openapi.json`     | 22            | 13                                          |
| `listing.openapi.json`      | 21            | 13                                          |
| `rental.openapi.json`       | 26            | 16                                          |
| `payment.openapi.json`      | 20            | 7                                           |
| `notification.openapi.json` | 9             | 4                                           |
| `api-gateway.openapi.json`  | 2 (`/health`) | 0                                           |

Xuất lại sau khi đổi controller/DTO (18/12/2026 xuất từ `develop@a736cbf`):

```powershell
foreach ($s in 'identity','listing','rental','payment','notification','api-gateway') {
  pnpm --filter "@realestate/$s" openapi:export
  Copy-Item "services/$s/openapi.json" "contracts/openapi/public/$s.openapi.json"
}
```
