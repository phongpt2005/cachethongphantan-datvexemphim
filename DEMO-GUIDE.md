# Hướng dẫn demo — PTIT Cinema trên 1 laptop

Mọi tính chất phân tán được cho xem **trên chính website**: một người đặt vé như khách thật, một người tắt dịch vụ trong **Docker Desktop**, cả phòng nhìn website, hộp thư và trang quản trị phản ứng thế nào. Lời giải thích do người trình bày tự nói.

---

## 1. Kiến trúc khi chạy trên 1 máy

Cả 3 nút chạy trên 1 laptop dưới dạng **3 nhóm container**. Các nhóm chỉ nói chuyện với nhau qua địa chỉ IP và cổng, giống 3 máy thật. Bấm Stop cả một nhóm tương đương tắt một máy.

| Nhóm (Docker Desktop) | Vai trò | Container hay dùng khi demo |
| :--- | :--- | :--- |
| `node1` — **Máy 1** | Web + dịch vụ, CSDL **chính**, Redis Master, RabbitMQ #1 | `gateway-node1`, `pg-inv-node1`, `pg-book-node1`, `notification-node1`, `rabbitmq-node1` |
| `node2` — **Máy 2** | Web + dịch vụ, CSDL **dự phòng**, Redis Replica, RabbitMQ #2 | `notification-node2`, `rabbitmq-node2` |
| `node3` — **Node 3** | Trọng tài bỏ phiếu ×2, RabbitMQ #3, **cổng web chung** `:8090`, **hộp thư** `:8025` | `rabbitmq-node3` |

Khi được hỏi "1 máy thì sao gọi là phân tán", trả lời: *các nhóm không dùng chung bộ nhớ hay ổ đĩa, chỉ giao tiếp qua mạng. Đem nhóm `node2` sang laptop khác chỉ cần đổi IP (`cluster.mjs init <IP1> <IP2> <IP3>`), không đổi dòng code nào.* Hai điều 1 laptop **không** cho thấy được: độ lệch đồng hồ giữa các máy (các container dùng chung đồng hồ) và việc rút dây mạng thật (xem phần 7).

---

## 2. Chuẩn bị

### Một lần
1. **Đồng hồ Windows phải đúng giờ**: Settings → Time & language → Date & time → bật *Set time automatically* → **Sync now**. Đồng hồ sai thì lệnh build báo lỗi `Release file … is not valid yet` và lịch chiếu bị lệch.
2. Docker Desktop đang chạy (cấp ≥ 6 GB RAM), Node.js ≥ 18.
3. Dựng cụm:
   ```bash
   node deploy/cluster.mjs init --rehearsal
   node deploy/cluster.mjs up all
   node demo/00-preflight.mjs
   ```
   Preflight phải ra **✅ CỤM SẴN SÀNG**. Lần đầu tải image và build mất 5–10 phút.

   Ở chế độ 1 laptop, các nút gọi nhau qua `host.docker.internal` (địa chỉ cố định của Docker Desktop), **không phụ thuộc Wi-Fi**: đổi mạng hay mất mạng ở phòng bảo vệ cũng không ảnh hưởng. Nếu `cluster.env` cũ còn ghi IP Wi-Fi, chạy lại `init --rehearsal` rồi `up all --no-build`.

### Trước giờ demo 15 phút
1. Muốn dữ liệu sạch (không còn vé thử): `node deploy/cluster.mjs down all --wipe`, rồi `node deploy/cluster.mjs up all --no-build`, chờ khoảng 1 phút.
2. `node demo/00-preflight.mjs` → ✅. Nếu báo CSDL chính đang ở máy 2: `node deploy/cluster.mjs failback`, chờ ~30 giây rồi chạy lại preflight.
3. Hộp thư `http://localhost:8025` → **Delete all** để xoá email thử.
4. Tắt thông báo Windows, Zalo, Messenger. Cắm sạc.

Slide: `slides/Phan2_Demo_HeThongDatVe.pptx`. Mỗi phần demo có một slide kèm ảnh chụp thật, dùng làm phương án dự phòng nếu demo trực tiếp gặp sự cố. Lời gợi ý nằm trong Notes.

### Bố trí màn hình

| Cửa sổ | Địa chỉ | Vai |
| :--- | :--- | :--- |
| **A** — trình duyệt thường | `http://localhost:3000/?demo=1` | Khách A, vào thẳng **Máy 1** |
| **B** — cửa sổ ẩn danh | `http://localhost:3100/?demo=1` | Khách B, vào thẳng **Máy 2** |
| **C** — tab | `http://localhost:8090/?demo=1` | Cổng web chung (khách thật dùng địa chỉ này) |
| **D** — tab | `http://localhost:8090/admin` | Trang quản trị rạp. Mã đăng nhập là `ADMIN_TOKEN` trong `deploy/cluster.env` |
| **E** — tab | `http://localhost:8025` | Hộp thư của khách |
| **Docker Desktop** | tab *Containers* | Mở sẵn 3 nhóm `node1`, `node2`, `node3` |

`?demo=1` bật góc **"Phục vụ bởi Máy 1/2"** và dòng dữ kiện trên vé ("Máy nhận đơn · ghi vào CSDL chính ở … · … ms"). Khách thường không thấy các thông tin này; `?demo=0` để tắt.

Xếp A và B cạnh nhau; D để ở màn hình thứ hai, hoặc chuyển tab khi cần.

### Phân vai
- **Người 1 (web)**: thao tác cửa sổ A, B, C, E.
- **Người 2 (Docker)**: bấm Stop/Start trong Docker Desktop và gõ 2 lệnh `failback`, `isolate` (Enter để nối lại).
- **Người 3 (nói)**: dẫn dắt, chỉ vào trang quản trị D, trả lời câu hỏi.

---

## 3. Kịch bản (~18 phút)

Mỗi phần theo cùng một nhịp: **làm → chỉ cho mọi người thấy → nói 1–2 câu**. Phần "Nói" chỉ là gợi ý ý chính, đừng đọc thuộc lòng.

### Phần 1 — Một địa chỉ, hai máy phía sau (2 phút)
**Làm:** ở C, bấm qua lại "Phim đang chiếu" và "Vé của tôi" vài lần.
**Chỉ:** góc phải trên đổi luân phiên **Máy 1 ↔ Máy 2**.
**Làm tiếp:** Docker Desktop → **Stop `gateway-node1`**. Ở C tiếp tục bấm, xem phim, chọn ghế.
**Chỉ:** web vẫn chạy, góc phải chỉ còn **Máy 2**. Trang quản trị D: thẻ Máy 1 có *Web: Không phản hồi*.
**Nói:** khách chỉ biết một địa chỉ. Bộ cân bằng tải trên Node 3 chia yêu cầu cho 2 máy, máy nào chết thì bỏ qua máy đó.
**Trả lại:** Start `gateway-node1`.

### Phần 2 — Đặt vé thật, email đến sau (2 phút)
**Làm:** ở C, chọn suất, chọn 2 ghế, nhập tên và email (ví dụ `an@example.com`) → *Tiếp tục thanh toán* → *Thanh toán*.
**Chỉ:**
- Vé có mã QR và dòng dữ kiện: máy nhận đơn, CSDL chính ở máy nào, bao nhiêu ms.
- Hộp thư E: email có cả 2 vé và QR. Cuối email: *"đơn xử lý bởi Máy X · email gửi bởi dịch vụ thông báo Máy Y"*.
- Trang quản trị D: dòng mới ở "Bán vé", cột *Máy xử lý*.

**Nói:** trang web trả vé ngay, còn email do một dịch vụ khác gửi qua hàng đợi. Đơn có thể do máy này xử lý mà email lại do máy kia gửi.

### Phần 3 — Hai khách, hai máy, cùng một ghế, cùng một lúc (3 phút)
**Làm:** A (Máy 1) và B (Máy 2) mở **cùng một suất**, chọn **cùng một ghế**, điền tên và email. Cả hai bấm **⏱ Đặt cùng lúc với người khác** (nút chỉ có ở `?demo=1`; bấm cách nhau vài giây cũng được). Nút hiện *"Sẽ gửi lúc 22:49:00 · còn 6 s"*: trình duyệt đo giờ máy chủ (thuật toán Cristian) và gửi yêu cầu giữ ghế đúng mốc giây chẵn chục.
**Chỉ:**
- Hai bên đều có dòng *"Gửi lúc 22:49:00.014 … qua Máy 2"* và *"Gửi lúc 22:49:00.015 … qua Máy 1"*: hai yêu cầu cách nhau **~1 ms**.
- Một bên vào trang thanh toán (HTTP 201, đồng hồ giữ ghế 05:00). Bên kia nhận *"Ghế … vừa có người đặt hoặc đang được giữ"* (HTTP 409).

**Làm tiếp:** người thắng bấm **Huỷ giữ ghế** → ghế trống lại ở cả hai cửa sổ ngay. Rồi A đặt và thanh toán một ghế khác → ghế đó thành ✕ ở cửa sổ B gần như tức thì.
**Nói:** bấm tay thì luôn lệch vài trăm ms, nên nhóm hẹn giờ để hai yêu cầu thật sự tới cùng lúc. Hai máy chạy hai bản dịch vụ riêng, nhưng mọi lệnh ghi đều về **một** CSDL chính và ghế bị khoá ở đó; ai được là do CSDL quyết định, không do đồng hồ máy nào. Cửa sổ B đang đọc từ bản sao ở Máy 2, và bản sao nhận thay đổi trong vài ms.

> Không có tài khoản đăng nhập: khách đặt vé bằng tên + email (như mua vé không cần đăng ký). "Hai người" là hai cửa sổ trình duyệt riêng (A thường, B ẩn danh) hoặc hai điện thoại.

### Phần 4 — Dịch vụ email chết, vẫn bán vé, không mất email (3 phút)
**Làm:** Docker Desktop → **Stop `notification-node1`**. Ở C đặt 1 vé.
**Chỉ:** email vẫn tới; cuối email ghi *"gửi bởi dịch vụ thông báo Máy 2"*.
**Làm tiếp:** **Stop `notification-node2`** (giờ không còn dịch vụ email nào). Đặt thêm 2 đơn.
**Chỉ:**
- Vé vẫn ra ngay.
- Hộp thư không có email mới.
- Trang quản trị, mục *Hàng đợi email*: **email chờ gửi = 2**, **dịch vụ email đang nghe = 0**. Số của RabbitMQ cập nhật chậm khoảng 5 giây.

**Làm tiếp:** Start `notification-node1` và `notification-node2`.
**Chỉ:** vài giây sau hộp thư nhận đủ 2 email, hàng đợi về 0. Cuối email thấy *đặt lúc* và *gửi lúc* chênh nhau đúng khoảng thời gian dịch vụ tắt.
**Nói:** đặt vé chỉ ghi sự kiện "đã đặt" vào hàng đợi rồi trả lời khách. Bên gửi email chết cũng không làm hỏng việc bán vé; sự kiện nằm chờ cho tới khi có người nhận.

### Phần 5 — Một nút hàng đợi chết (1 phút)
**Làm:** trang quản trị: xem hàng đợi có **3/3 bản sao** và leader đang ở máy nào. Docker Desktop → **Stop `rabbitmq-node3`**.
**Chỉ:** thẻ Node 3 có *RabbitMQ: Dừng*. Nếu Node 3 đang là leader thì leader chuyển sang máy khác sau vài giây. Đặt 1 vé ở C → email vẫn tới.
**Nói:** mỗi thông điệp được ghi lên đa số trong 3 nút trước khi xác nhận. Còn 2/3 nút là hàng đợi vẫn chạy.
**Trả lại:** Start `rabbitmq-node3`.

> Dừng `rabbitmq-node3` chứ không dừng `rabbitmq-node1`: dịch vụ của mỗi máy nối vào nút RabbitMQ ngay trên máy đó. Nếu tắt nút của Máy 1 thì email của các đơn do Máy 1 xử lý sẽ chờ (vẫn không mất) tới khi bật lại.

### Phần 6 — CSDL chính sập, Máy 2 tự lên thay (4 phút)
**Chuẩn bị:** trang quản trị phải ghi Máy 1 **Chính**, Máy 2 **Dự phòng**. B (Máy 2) đang mở một suất chiếu.
**Làm:** Docker Desktop → chọn **`pg-inv-node1` và `pg-book-node1`** → **Stop**. Ngay sau đó, ở C thử đặt vé.
**Chỉ:**
- Trang quản trị: Máy 1 CSDL thành *Không phản hồi*; sau **~17 giây** Máy 2 thành **Chính**.
- Trong lúc đó, B vẫn xem được sơ đồ ghế (đọc từ bản sao Máy 2). Đặt vé ở C báo hệ thống đang chuyển đổi; khoảng 20–25 giây sau bấm lại thì được.
- Dòng dữ kiện của vé mới ghi *"ghi vào CSDL chính ở **Máy 2**"*.

**Làm tiếp:** Start lại `pg-inv-node1` và `pg-book-node1`.
**Chỉ:** sau **~40 giây** trang quản trị ghi Máy 1 **Dự phòng**, không phải "Chính". Không lúc nào có 2 CSDL chính.
**Nói:** Máy 2 không tự quyết. Nó hỏi Node 3, và chỉ lên thay khi đa số (2/3) cùng thấy máy 1 đã mất. Máy 1 quay lại thì thấy đã có chủ mới nên tự lùi về làm bản sao.
**Trả lại (Người 2 gõ):** `node deploy/cluster.mjs failback` (~20 giây) để đưa CSDL chính về Máy 1 trước phần 7.

### Phần 7 — Máy 1 bị cắt mạng nhưng vẫn sống (3 phút)
Tình huống nguy hiểm nhất: máy 1 không chết, chỉ mất liên lạc, nên nó vẫn tưởng mình là chủ.

**Điều kiện:** trang quản trị ghi Máy 1 **Chính**. Nếu vừa làm phần 6 thì phải `failback` và chờ ~30 giây trước. Lệnh `isolate` tự kiểm tra và từ chối chạy nếu CSDL chính không ở máy 1.
**Làm (Người 2 gõ, để cửa sổ terminal mở):** `node deploy/cluster.mjs isolate`. Lệnh chặn đường mạng CSDL giữa nhóm Máy 1 và phần còn lại (thay cho rút dây mạng), **giữ chặn liên tục** (container nào khởi động lại thì gắn lại ngay), và in trạng thái mỗi 1–2 giây.
**Chỉ (trang quản trị):**
- Máy 1: *Quyền ghi CSDL: **Chặn ghi · thấy 1/3***, CSDL: ***Bị cô lập · tự coi là chính*** (ngay sau vài giây).
- Sau ~17 giây Máy 2 thành **Chính**, *thấy 2/3*.
- Đặt vé ở C vẫn được sau ~25 giây; vé mới ghi *Máy xử lý: Máy 2*.

**Làm tiếp:** bấm **Enter** trong cửa sổ terminal đó → mạng nối lại.
**Chỉ:** sau ~40 giây Máy 1 thành **Dự phòng**.
**Nói:** máy chỉ thấy 1 trên 3 nút thì không dám nhận ghi, vì có thể phía bên kia đã bầu chủ mới. Thà dừng bán ở máy đó còn hơn bán trùng.
**Trả lại:** `node deploy/cluster.mjs failback`.

### Kết thúc (1 phút)
Mở trang quản trị: tổng vé, vé do mỗi máy xử lý, hộp thư đầy đủ email. Tóm tắt bằng lời: mọi sự cố vừa rồi, khách chỉ thấy vài chục giây chờ và không mất vé hay email nào.

---

## 4. Số liệu đo trên laptop tập dượt

| Tình huống | Đo được |
| :--- | :--- |
| Stop CSDL chính máy 1 → Máy 2 thành Chính | ~17 s |
| Đặt vé bị gián đoạn khi failover / khi cô lập máy 1 | ~20–25 s |
| Bật lại máy 1 / nối mạng → Máy 1 thành Dự phòng | ~38–42 s |
| Bật lại dịch vụ email → hộp thư nhận email chờ | < 5 s |
| `failback` | ~20 s |
| Đặt vé bình thường (giữ ghế + thanh toán) | 60–120 ms mỗi bước |

---

## 5. Khi có sự cố

| Triệu chứng | Xử lý |
| :--- | :--- |
| Trang quản trị: *Chưa đọc được danh sách vé* | Bình thường trong ~20 s lúc đang chuyển CSDL chính |
| Trang quản trị ghi Máy 2 là Chính khi chưa tới phần 6 | `node deploy/cluster.mjs failback` |
| Preflight báo *repmgr chưa đủ primary+standby+witness* ngay sau `failback` | Bình thường: máy 2 cần ~30 giây để đăng ký lại làm dự phòng, chờ rồi chạy lại |
| Lỡ tắt cửa sổ `isolate` (chưa bấm Enter) | `node deploy/cluster.mjs heal`, chờ máy 1 về Dự phòng rồi `failback` |
| `isolate` báo *CSDL chính hiện KHÔNG ở máy 1* | `failback`, chờ ~30 s, chạy lại `isolate` |
| Trang quản trị đòi mã | Mở `deploy/cluster.env`, chép giá trị `ADMIN_TOKEN` |
| Email không tới | Trang quản trị: *dịch vụ email đang nghe* phải ≥ 1 và *Hộp thư: Hoạt động*. Start lại `notification-node*` / `mailpit` |
| Build báo `Release file … is not valid yet` | Đồng hồ Windows sai → Sync now (mục 2), hoặc dùng `up all --no-build` nếu image đã có |
| Mọi thứ rối | `down all --wipe` → `up all --no-build` → preflight (khoảng 2 phút) |

---

## 6. Câu hỏi hay gặp

1. **Chạy 1 máy thì có phải phân tán không?** Các nhóm container không dùng chung bộ nhớ hay ổ đĩa, chỉ gọi nhau qua IP:cổng. Đem sang 3 máy chỉ cần đổi IP trong `cluster.env`.
2. **Vì sao cần Node 3?** Với 2 máy, máy dự phòng không phân biệt được "máy chính chết" với "đứt mạng". Máy thứ 3 giúp có đa số 2/3.
3. **Node 3 chết thì sao?** Máy 1 + Máy 2 vẫn là 2/3, mọi thứ chạy bình thường. Chết thêm một máy nữa thì hệ thống dừng nhận ghi để giữ dữ liệu đúng.
4. **Có mất vé khi failover không?** Giao dịch đã xác nhận đã được gửi sang bản sao. Nếu máy chính chết đúng trong vài ms trước khi kịp gửi thì giao dịch cuối có thể mất; muốn tuyệt đối thì dùng nhân bản đồng bộ (ghi chậm hơn).
5. **Bộ cân bằng tải gửi lại yêu cầu đặt vé sang máy kia có gây đặt trùng không?** Không. Mỗi yêu cầu mang một mã riêng (idempotency key), gửi lại thì nhận đúng kết quả cũ. Tệ nhất là nhận "ghế đã có người giữ".
6. **Email có thể bị gửi 2 lần không?** Hàng đợi bảo đảm "ít nhất một lần". Dịch vụ email nhớ các đơn đã gửi để bỏ qua bản trùng (lưu trong bộ nhớ của từng máy, nên hiếm khi vẫn có thể trùng; bản thật sẽ lưu vào CSDL).
7. **Failover ~20 giây có lâu không?** Phần lớn là thời gian chờ để chắc chắn máy chính chết thật (ping 3 lần × 2 s, rồi bỏ phiếu). Rút ngắn thì dễ chuyển nhầm khi mạng chập chờn.
8. **Thanh toán có thật không?** Mô phỏng. Chỗ gắn cổng thanh toán thật nằm ở bước "chốt vé" (`confirmHold` trong booking-service).

---

## Phụ lục — chạy trên 3 laptop thật

Mỗi máy chạy `deploy\windows\setup.cmd -Node <1|2|3> -Ip1 … -Ip2 … -Ip3 …` (hoặc `cluster.mjs init <IP1> <IP2> <IP3>` rồi `up 1`, `up 3`, `up 2`). Kịch bản giữ nguyên; địa chỉ đổi thành `http://<IP Node 3>:8090`, `http://<IP máy 1>:3000`, `http://<IP máy 2>:3100`, hộp thư `http://<IP Node 3>:8025`. Phần 7 thay `isolate`/`heal` bằng tắt/bật Wi-Fi máy 1.
