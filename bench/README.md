# Labyra Bench: tài khoản, giấy phép, thanh toán (bench-1)

Một tài khoản Google = một người trả tiền. Thiết kế: `docs/adr/ADR-050-bench-licensing.md`.

| Thư mục | Nội dung |
|---|---|
| `functions/` | Hàm `bench` (Cloud Functions, asia-southeast1): `/license`, `/checkout`, `/order`, `/logout`, `/sepay` (VND), `/paddle` (USD) |
| `web/` | Firebase Hosting, target `bench`: `login.html` (đăng nhập Google, Việt/Anh), `pay.html` (trang thanh toán thẻ của Paddle), `pay-config.js`; chép thêm `index.html` và `en.html` (landing) vào đây trước khi deploy |
| `tools/make-keys.mjs` | Tạo cặp khoá Ed25519 của giấy phép |

## Thử trên máy

```bash
cd bench/functions && npm install && npm test   # 10 phép thử: đăng nhập, gia hạn, 2 máy, VND + SePay, USD + Paddle, webhook lặp, chữ ký sai, giá, giấy phép chủ sở hữu
```

## Deploy lần đầu (theo thứ tự)

| # | Việc | Lệnh hoặc nơi làm |
|---|---|---|
| 1 | Tạo khoá giấy phép | `node bench/tools/make-keys.mjs` (ra `bench-license-key.pem` và khoá công khai) |
| 2 | Đưa khoá riêng lên Secret Manager | `firebase functions:secrets:set BENCH_LICENSE_KEY < bench-license-key.pem`, rồi xoá tệp `.pem` |
| 3 | Tạo webhook SePay | my.sepay.vn › Webhooks: URL `https://asia-southeast1-labyra-app-dev.cloudfunctions.net/bench/sepay`, xác thực HMAC-SHA256, chỉ tiền vào |
| 4 | Đưa Secret Key của webhook lên | `firebase functions:secrets:set SEPAY_SECRET` |
| 5 | Khai tài khoản nhận tiền | chép `bench/functions/.env.example` thành `bench/functions/.env.labyra-app-dev`, điền số tài khoản, ngân hàng, tên chủ tài khoản |
| 6 | Deploy hàm | `firebase deploy --only functions:bench` |
| 7 | Tạo site Hosting | `firebase hosting:sites:create labyra-bench` rồi `firebase target:apply hosting bench labyra-bench` |
| 8 | Deploy trang đăng nhập | `firebase deploy --only hosting:bench` |
| 9 | Cho phép tên miền đăng nhập | Firebase Console › Authentication › Settings › Authorized domains: thêm `labyra-bench.web.app` |
| 10 | Dựng bản cài | `-ldflags "-X main.licPub=<khoá công khai bước 1>"` (địa chỉ hàm và trang đăng nhập đã là mặc định trong `lic.go`) |

Webhook SePay phải trả `{"success": true}` mã 200; hàm đã làm vậy cho mọi giao dịch hợp lệ chữ ký, kể cả giao dịch không khớp đơn
(ghi vào `bench_tx` với `result` = `no-code`, `no-order`, `underpaid`, để xử lý tay).

## Việc tay của quản trị

- Bật giảm 50 % cho người dùng sáng lập: sửa `bench_accounts/{uid}.founder = true` trong Firestore Console.
- Chuyển khoản thiếu hoặc sai nội dung: xem `bench_tx`, rồi sửa `plan` và `until` (ms) của tài khoản.

## Thanh toán USD (người dùng nước ngoài, qua Paddle)

Paddle là merchant of record: Paddle bán cho khách, tự tính và nộp thuế bán hàng các nước, rồi trả tiền về cho bạn.
Phí Paddle: 5 % + 0,50 USD mỗi giao dịch. Trước khi bán thật, Paddle duyệt tài khoản và trang web (cần landing, giá, điều khoản, chính sách hoàn tiền).

| # | Việc | Nơi làm |
|---|---|---|
| 1 | Tạo tài khoản Paddle (sandbox trước, production sau khi được duyệt) | paddle.com |
| 2 | Tạo sản phẩm "Labyra Bench" (tax category: software), ghi lại mã `pro_...` | Catalog › Products |
| 3 | Đặt Default payment link là `https://labyrabench.com/pay.html` và thêm tên miền này vào danh sách duyệt | Checkout › Checkout settings |
| 4 | Tạo API key và client-side token | Developer tools › Authentication |
| 5 | Tạo notification destination: URL `https://asia-southeast1-labyra-app-dev.cloudfunctions.net/bench/paddle`, sự kiện `transaction.completed`, `transaction.paid`; ghi lại endpoint secret `pdl_ntfset_...` | Developer tools › Notifications |
| 6 | Đưa khoá lên | `firebase functions:secrets:set PADDLE_API_KEY`, `firebase functions:secrets:set PADDLE_WEBHOOK_SECRET` |
| 7 | Điền `PADDLE_ENV` và `PADDLE_PRODUCT_ID` trong `.env.labyra-app-dev`; điền client-side token vào `web/pay-config.js` | |
| 8 | Deploy lại hàm và Hosting | `firebase deploy --only functions:bench,hosting:bench` |

Chưa dùng Paddle: đặt `PADDLE_API_KEY` = `none` (vẫn phải tạo hai secret để deploy). Lúc đó nút trả bằng USD báo "Card payment is not open yet."
