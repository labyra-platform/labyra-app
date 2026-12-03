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

## Tự cập nhật (bench-2, ADR-051)

Bản cài trên máy người dùng tự hỏi `https://labyra-bench.web.app/update/` lúc mở và mỗi 12 giờ, tải các tệp đã đổi, rồi đề nghị «Khởi động lại để cập nhật». Danh sách tệp được ký bằng khoá cập nhật; launcher chỉ nhận chữ ký khớp với khoá công khai gắn sẵn.

Một lần:

| # | Việc | Lệnh |
|---|---|---|
| 1 | Tạo khoá cập nhật trong thư mục bạn giữ (không phải repo) | `cd /mnt/d/labyra-bench/secrets && node ~/labyra/labyra-app/bench/tools/make-update-key.mjs` |
| 2 | Sao lưu `bench-update-key.pem` (trình quản lý mật khẩu, USB). Mất khoá thì các bản đã cài không tự cập nhật được nữa | |
| 3 | Gửi dòng "Public key for the launcher" để gắn vào launcher (`main.updPub`) | |

Mỗi bản mới:

| # | Việc | Lệnh |
|---|---|---|
| 1 | Tạo danh sách tệp có chữ ký, chép bộ cài | `node bench/tools/publish-update.mjs --key /mnt/d/labyra-bench/secrets/bench-update-key.pem --zip Labyra_Bench_Windows_v2.88.61_khong_nguon.zip --platform windows-amd64 --installer Labyra_Bench_Windows_v2.88.61.exe` |
| 2 | Đưa lên | `firebase deploy --only hosting:bench` |

`bench/web/update/` và `bench/web/download/` do công cụ sinh ra, không đưa vào git. Bộ cài nằm ở `https://labyra-bench.web.app/download/Labyra_Bench_Windows.exe` (tên cố định).

## Cấp gói bằng tay (bench-3): sinh viên, người cộng tác

Tài khoản Google có tên trong `bench_grants` được gói đó mà không cần trả tiền. Thêm, sửa, xoá ngay trong Firebase console, không cần deploy.

| Trường | Kiểu | Giá trị |
|---|---|---|
| Document ID | | Email Google, viết thường (ví dụ `ten.sinhvien@hcmut.edu.vn`) |
| `plan` | string | `nc` (Nghiên cứu, mặc định nếu bỏ trống) hoặc `sv` (Sinh viên) |
| `until` | string | `YYYY-MM-DD`: hết ngày đó (giờ Việt Nam). Bỏ trống: không hết hạn. Gõ sai định dạng thì không được gì |
| `note` | string | Ghi chú tuỳ ý (lớp, khoá) |

Có hiệu lực ở lần cấp giấy phép kế tiếp: đăng nhập lại, hoặc tự gia hạn (mỗi 12 giờ khi có mạng). Xoá document thì gói hết ở lần gia hạn kế tiếp; máy không có mạng giữ giấy phép cũ tối đa 7 ngày. Gói tự trả tiền vẫn được tính nếu cao hơn. Mỗi tài khoản vẫn tối đa 2 máy.

Từ dòng lệnh (WSL), nhanh hơn khi thêm nhiều người:

| # | Việc | Lệnh |
|---|---|---|
| 1 | Cấp quyền cho máy (một lần) | `gcloud auth application-default login` (chọn tài khoản chủ dự án), rồi `gcloud auth application-default set-quota-project labyra-app-dev` |
| 2 | Thêm vài người | `node bench/tools/grant.mjs add a@hcmut.edu.vn b@gmail.com --note "K25"` |
| 3 | Thêm cả danh sách | `node bench/tools/grant.mjs add --file sinhvien.txt --until 2027-06-30` (mỗi dòng một email) |
| 4 | Xem | `node bench/tools/grant.mjs list` |
| 5 | Xoá | `node bench/tools/grant.mjs remove a@hcmut.edu.vn` |

Thêm `--plan sv` để chỉ cấp gói Sinh viên, `--dry` để xem trước mà không ghi. Cần `bench/functions/node_modules` (có sau lần deploy đầu, hoặc `cd bench/functions && npm install`).
