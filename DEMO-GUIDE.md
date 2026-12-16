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
2. Docker Desktop đang chạy (cấp ≥ 6 GB RAM), Node.js ≥ 18. Kiểm nhanh: `node deploy/clusterctl.mjs doctor`.
3. Dựng cụm:
   ```bash
   node deploy/cluster.mjs init --rehearsal
   node deploy/cluster.mjs up all
   node demo/00-preflight.mjs
   ```
   `up all` tự kiểm máy trước, dựng lần lượt Máy 1 → Node 3 → Máy 2, rồi chờ tới khi cụm khoẻ. Preflight phải ra **✅ CỤM SẴN SÀNG**. Lần đầu tải image và build mất 5–10 phút.

   Ở chế độ 1 laptop, các nút gọi nhau qua `host.docker.internal` (địa chỉ cố định của Docker Desktop), **không phụ thuộc Wi-Fi**: đổi mạng hay mất mạng ở phòng bảo vệ cũng không ảnh hưởng. Nếu `cluster.env` cũ còn ghi IP Wi-Fi, chạy lại `init --rehearsal` rồi `up all --no-build`.

### Trước giờ demo 15 phút
1. Muốn dữ liệu sạch (không còn vé thử): `node deploy/cluster.mjs down all --wipe`, rồi `node deploy/cluster.mjs up all --no-build`, chờ khoảng 1 phút.
2. `node demo/00-preflight.mjs` → ✅. Nếu báo CSDL chính đang ở máy 2: `node deploy/cluster.mjs failback`, chờ ~30 giây rồi chạy lại preflight.
3. Hộp thư `http://localhost:8025` → **Delete all** để xoá email thử.
4. Tắt thông báo Windows, Zalo, Messenger. Cắm sạc.
5. Mở thêm một cửa sổ terminal chạy `node deploy/clusterctl.mjs watch` đặt cạnh trình duyệt: ở phần 6 và 7 hội đồng thấy vai trò chuyển máy và thời gian gián đoạn đo thật, không cần mở trang quản trị.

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

## 3. Kịch bản (~22 phút, thêm ~10 phút nếu chạy phần 9–11)

Mỗi phần theo cùng một nhịp: **làm → chỉ cho mọi người thấy → nói 1–2 câu**. Phần "Nói" chỉ là gợi ý ý chính, đừng đọc thuộc lòng.

### Phần 1 — Một địa chỉ, hai máy phía sau (2 phút)
**Làm:** ở C, bấm qua lại các mục ở thanh bên trái ("Trang chủ", "Khám phá", "Vé của tôi") hoặc mở vài trang phim.
**Chỉ:** góc phải trên đổi luân phiên **Máy 1 ↔ Máy 2**.
**Làm tiếp:** Docker Desktop → **Stop `gateway-node1`**. Ở C tiếp tục bấm, xem phim, chọn ghế.
**Chỉ:** web vẫn chạy, góc phải chỉ còn **Máy 2**. Trang quản trị D: thẻ Máy 1 có *Web: Không phản hồi*.
**Nói:** khách chỉ biết một địa chỉ. Bộ cân bằng tải trên Node 3 chia yêu cầu cho 2 máy, máy nào chết thì bỏ qua máy đó.
**Trả lại:** Start `gateway-node1`.

### Phần 2 — Đặt vé thật, email đến sau (2 phút)
**Làm:** ở C, mở một phim (ví dụ banner *Mắt Bão* → *Đặt vé ngay*), chọn suất ở tab *Lịch chiếu*, chọn 2 ghế, nhập tên và email (ví dụ `an@example.com`) → *Tiếp tục thanh toán* → *Thanh toán*.
**Chỉ:**
- Vé có mã QR và dòng dữ kiện: máy nhận đơn, CSDL chính ở máy nào, bao nhiêu ms.
- Hộp thư E: email có cả 2 vé và QR. Cuối email: *"đơn xử lý bởi Máy X · email gửi bởi dịch vụ thông báo Máy Y"*.
- Trang quản trị D: dòng mới ở "Bán vé", cột *Máy xử lý*.

**Nói:** trang web trả vé ngay, còn email do một dịch vụ khác gửi qua hàng đợi. Đơn có thể do máy này xử lý mà email lại do máy kia gửi.

### Phần 3 — Hai khách, hai máy, cùng một ghế (3 phút)
**Làm:** A (Máy 1) và B (Máy 2) mở **cùng một suất**. Cả hai chọn **cùng một ghế**, điền tên và email.
- Đếm "1-2-3" rồi cùng bấm *Tiếp tục thanh toán*: một người vào trang thanh toán với đồng hồ **05:00**. Người kia nhận *"Ghế … vừa có người đặt hoặc đang được giữ"*.
- Nếu A bấm trước hẳn: ngay khi A bấm, sơ đồ của B đổi ghế đó thành ⏳ và B nhận thông báo *"Ghế … vừa được người khác đặt — đã bỏ khỏi lựa chọn"*. B không cần tải lại trang.

**Làm tiếp:** người thắng bấm **Huỷ giữ ghế** → ghế trống lại ở cả hai cửa sổ. Rồi A đặt và thanh toán một ghế khác → ghế đó thành ✕ ở cửa sổ B gần như tức thì.
**Chỉ:** vé mua ở cửa sổ B (Máy 2) vẫn ghi *"ghi vào CSDL chính ở Máy 1"*: máy nào nhận đơn thì lệnh ghi cũng về một chỗ.
**Nói:** hai máy chạy hai bản dịch vụ riêng, nhưng mọi lệnh ghi đều về **một** CSDL chính. Ghế bị khoá ở đó nên không thể bán trùng. Cửa sổ B đang đọc từ bản sao ở Máy 2, và bản sao nhận thay đổi trong vài ms.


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

**7b (tuỳ chọn, 4 phút) — có mất vé đã báo thành công không?** Chạy trước buổi demo rồi chiếu kết quả, hoặc chạy trực tiếp nếu có thời gian:
```
node deploy/cluster.mjs sync off
node deploy/test/chaos.mjs isolate --seed=7 --for=80 --at=15 --settle=90
node deploy/cluster.mjs failback
node deploy/cluster.mjs sync on
node deploy/test/chaos.mjs isolate --seed=7 --for=80 --at=15 --settle=90
```
**Chỉ:** lần 1 (bất đồng bộ) báo *mất N vé đã trả 201*, đều là vé xác nhận trong vài giây đầu sau khi cắt mạng. Lần 2 (đồng bộ) báo **0**.
**Nói:** máy 1 bị cô lập vẫn nhận ghi vài giây trước khi tự chặn; với bất đồng bộ, vé đó chỉ nằm ở máy 1 và bị xoá khi máy 1 quay lại làm bản sao. Với commit đồng bộ, máy 1 không thể báo "xong" vì không còn bản sao nào xác nhận. Đây là đánh đổi CAP: chọn nhất quán, chấp nhận vài giây không ghi được.

### Phần 8 — Thí nghiệm có số đo (4 phút)
Ba thẻ cuối trang quản trị D, mục **Thí nghiệm**. Mỗi nút chạy trên cụm thật rồi in bảng số liệu. Chạy **sau** phần 7 và `failback`.

**8a. Nhiều khách tranh một ghế** (đồng thời, chịu tải)
**Làm:** chọn **50** → **So sánh cả hai**. Chờ khoảng 5 giây.
**Chỉ:** cả hai dòng đều *Giữ được* **1**, *Bị từ chối* 49, *Bán trùng*: **Không**. Người thắng có thể ở Máy 1 hoặc Máy 2. Cột p95 cho biết khách chậm nhất phải chờ bao lâu.
**Làm tiếp (nếu còn thời gian):** chọn **100** → **Khoá bi quan**.
**Chỉ:** vẫn đúng 1 người thắng, nhưng có vài *Lỗi* 504 và cột *Circuit sau đợt* ghi **mở**: laptop quá tải, yêu cầu vượt hạn chót 1,5 s, gateway chủ động từ chối nhanh thay vì để khách chờ mãi. Thí nghiệm tự chờ mạch đóng lại rồi mới báo kết quả, nên website bán vé tiếp được ngay.
**Nói:** dù quá tải, bất biến "một ghế một người" không bao giờ bị vi phạm. Khoá bi quan dùng `FOR UPDATE NOWAIT`: ghế đang bị khoá thì báo bận ngay, không xếp hàng chờ.

**8b. Luồng: event loop và worker thread** (Chương 3, mục 3.1)
**Làm:** bấm **Tính trên luồng event loop**, rồi **Tính trên worker thread**.
**Chỉ:**
- Event loop: máy tính toán trả lời chậm nhất **~2 000 ms** (đứng hình đúng bằng thời gian tính), máy kia vẫn **~30–60 ms**.
- Worker thread: máy tính toán vẫn trả lời **~30–60 ms**.

**Nói:** mỗi dịch vụ Node.js là một *máy trạng thái hữu hạn* chạy trên một luồng (Hình 3.7 trong giáo trình). Việc nặng CPU chặn luồng đó thì cả tiến trình đứng; đẩy việc sang luồng worker (mô hình dispatcher/worker) thì tiến trình vẫn phục vụ được. Máy kia không bị ảnh hưởng: đó là lợi ích của việc phân tán.

**8c. Tiến trình, luồng và container** (Chương 3, mục 3.2)
**Làm:** bấm **Xem**.
**Chỉ:** mọi dịch vụ đều có **PID 1** (PID namespace riêng), mỗi container một hostname và IP riêng, ~11 luồng nhân (1 luồng JS + thread pool của libuv + luồng của V8), giới hạn **1 CPU · 256 MiB** (cgroups), và **cùng một nhân** `…-WSL2`.
**Nói:** container ảo hoá môi trường của hệ điều hành chứ không ảo hoá phần cứng. Mọi container dùng chung một nhân, nên khởi động nhanh và nhẹ hơn máy ảo.

### Phần 9 — Mở bán phim hot: phòng chờ ảo (3 phút, bổ sung)
**Chuẩn bị:** `node deploy/cluster.mjs obs on` từ trước giờ demo, mở Grafana `http://localhost:3300` (bảng *MovieBook* mở sẵn).
**Làm:** `node deploy/cluster.mjs queue on <mã suất>` (mã suất lấy ở thanh địa chỉ khi mở suất trên website). Mở suất đó ở 2 tab ẩn danh.
**Chỉ:** website hiện *Đang xếp hàng mua vé — trước bạn còn N người*, vài giây sau tự đóng và mời chọn ghế. Chạy `node deploy/cluster.mjs queue`: số người vào hàng, mốc đã cho vào, tốc độ cho vào mỗi giây.
**Làm tiếp:** `node deploy/test/verify.mjs queue`: không vé → 428, vé tự chế → 428, vé ký ở máy 1 được máy 2 công nhận, tới lượt thì giữ ghế 201.
**Biến thể có giờ mở bán:** `node deploy/cluster.mjs queue on <mã suất> --in=60` (hoặc `--at=20:00`). Website hiện *Chờ giờ mở bán* với đồng hồ đếm ngược; vị trí trong hàng được **đẩy** qua SSE mỗi giây, không cần tải lại trang. Bấm giữ ghế trước giờ → *Chưa tới giờ mở bán (còn N giây)*. Đúng giờ cả hai gateway cùng mở, vì giờ được so bằng đồng hồ CSDL chính chứ không phải đồng hồ từng máy. `node deploy/test/verify.mjs opening` chạy tự động cả đoạn này.
**Suất hết ghế:** bật hàng cho một suất đã hết ghế trống (`queue` liệt kê suất nào *HẾT GHẾ TRỐNG*) → người trong hàng thấy ngay khung vàng *Suất này đã hết ghế trống* kèm tối đa 3 suất khác của cùng phim còn ghế, bấm là sang. Họ không phải chờ hết hàng rồi mới biết.
**Nói:** thay vì để 10 000 người cùng bấm rồi phần lớn nhận 503 ngẫu nhiên, khách vào hàng theo thứ tự đến. Mỗi giây gateway cho vào đúng **số chỗ trống của ngăn giữ ghế** mà bộ giới hạn tự thích nghi đang đo được: hệ thống chậm thì cho vào chậm, nhanh thì cho vào nhanh. Số thứ tự nằm trong CSDL (nhân bản đồng bộ) nên failover không làm mất chỗ trong hàng. Tắt: `queue off <mã suất>`.

### Phần 10 — Quan sát và khôi phục từ sao lưu (3 phút, bổ sung)
**Làm:** trên Grafana, để ý ô *Đích ghi theo từng pg-router* rồi chạy lại phần 6 hoặc 7.
**Chỉ:** ô đổi từ *máy 1* sang *KHÔNG CÓ (chặn ghi)* ở router bị cô lập và *máy 2* ở router còn lại; ô *Khoảng không ghi được gần nhất* cho biết RTO đo thật; biểu đồ req/s theo mã cho thấy 503/428 thay cho 504.
**Làm tiếp:**
```
node deploy/cluster.mjs backup
node deploy/cluster.mjs restore-drill booking
```
**Chỉ:** bản khôi phục có **cùng số vé** với cụm đang chạy, kèm thời gian khôi phục đo được.
**Nói:** nhân bản đồng bộ chống mất máy, không chống *lỗi người* (lỡ xoá bảng): lỗi đó nhân bản sang máy 2 ngay lập tức. Sao lưu + WAL liên tục cho phép quay về *trước* lúc lỡ tay (`--to="<thời điểm>"`). Bản sao lưu chưa từng khôi phục thử thì coi như chưa có, nên diễn tập là một lệnh.

### Phần 11 — Cảnh báo, trace và đo sức chịu (4 phút, bổ sung)
**Chuẩn bị:** `obs on` (đã có từ phần 9) và `node deploy/cluster.mjs trace on` trước giờ demo (khởi động lại lần lượt từng máy, ~25 s, không mất yêu cầu nào). Mở sẵn Mailpit `http://localhost:8025`, Alertmanager `http://localhost:9093`, Jaeger `http://localhost:16686`.
**Cảnh báo:** chạy lại phần 6 hoặc 7. Sau vài giây Mailpit nhận email *[FIRING] KhongCoCSDLChinh* hoặc *MayBiCoLap*; khi cụm hồi phục có thêm email *[RESOLVED]*. `node deploy/clusterctl.mjs status` cũng có mục ALERTMANAGER. **Nói:** cảnh báo đi theo triệu chứng khách thấy (không còn nơi ghi, mất quorum, 5xx thật) chứ không theo CPU. Cầu dao mở *do* mất CSDL chính bị nén lại để không nhận 2 email cho một sự cố.
**Trace:** mua 1 vé trên website, trên Jaeger chọn service *api-gateway* → *Find Traces* → mở trace `POST /holds/:id/confirm`. **Chỉ:** một trace đi qua gateway → booking → inventory → câu lệnh Postgres → RabbitMQ → **notification gửi email**, ở 2 máy (thẻ `service.instance.id`). **Nói:** email được gửi bất đồng bộ qua outbox (ở lượt relay khác, có khi ở máy khác) mà vẫn nằm chung trace, vì ngữ cảnh trace được ghi vào sự kiện outbox. Xong thì `trace off`.
**Đo sức chịu:** `node deploy/cluster.mjs load` (~2,5 phút). **Chỉ:** bảng mỗi bậc tải: tỉ lệ 201/409/503, p50/p95, và dòng kết luận *sức chịu ≈ X lượt/giây*. Trên Grafana thấy giới hạn tự thích nghi của bulkhead đi xuống khi độ trễ tăng, và 503 (cắt tải có chủ đích) xuất hiện **thay cho** 504.
**Đổi proto an toàn:** `node deploy/test/proto-check.mjs --demo`. buf bắt được 3 thay đổi phá tương thích (đổi số trường, đổi kiểu). **Nói:** nâng cấp từng máy một thì luôn có lúc bản cũ gọi bản mới; lệnh này chặn những thay đổi làm việc đó vỡ.

### Phần 12 — Đông khách: nhiều gateway, bản sao ở cổng vào (4 phút, bổ sung)
**Nói:** khách chỉ biết một địa chỉ `:8090`. Phía sau, bộ cân bằng tải chia khách cho các gateway theo "ai đang ít việc nhất". Khi đông, ta thêm gateway bằng một lệnh; danh mục phim, lịch chiếu do nginx giữ bản sao 3 giây nên hàng chục nghìn người xem phim chỉ tốn vài lượt hỏi gateway.
**Chuẩn bị:** trang quản trị, mục **Bản đồ cụm** mở sẵn. `node deploy/cluster.mjs lb-rate 100000` (mọi khách ảo ở đây cùng một IP nên phải nâng giới hạn mỗi IP).
**Làm:** `node deploy/cluster.mjs scale-gateway 3` (khoảng 1 phút). **Chỉ:** Bản đồ cụm thêm *API Gateway #2, #3* ở cả hai máy, đèn xanh.
**Làm tiếp:** `node deploy/test/spread.mjs --users=400 --seconds=20`. **Chỉ:** bảng *Phân tán theo gateway*: 6 gateway đều nhận yêu cầu; dòng *(nginx cache)* chiếm phần lớn vì phim và lịch chiếu được trả từ bản sao.
**Bộ cân bằng tải chết thì sao:** `docker stop frontend-lb`, rồi mở `http://localhost:8091` (bộ cân bằng tải dự phòng, cùng cấu hình). Chạy thật: đặt 2 bản trên 2 máy và trỏ DNS/IP ảo tới cả hai.
**Trả lại như cũ:** `node deploy/cluster.mjs scale-gateway 1` và `node deploy/cluster.mjs lb-rate 200`.
**Nói thật về số đo:** cả cụm chạy chung 1 laptop, các gateway tranh cùng CPU nên thêm gateway **không** tăng tốc độ tổng (đo: 2 gateway ≈ 1 000 yêu cầu/giây, 6 gateway ≈ 580, cùng 400 khách ảo). Phân tán chỉ có ích khi mỗi gateway nằm trên máy riêng. Thứ tăng tốc rõ rệt trên 1 laptop là bản sao nginx: đọc phim và lịch chiếu từ ≈ 125 lên ≈ 1 000 yêu cầu/giây, độ trễ giữa từ 2,5 s xuống 0,14 s. Phần ghi (giữ ghế) vẫn đi về MỘT CSDL chính: đó là giới hạn thật, phòng chờ ảo (phần 9) sinh ra để xếp hàng trước nó.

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
| Cắt mạng máy 1 dưới tải: khách không ghi được (Prometheus, router tốt nhất) | 13 s · 135 vé đã báo thành công, mất 0 |
| Sao lưu đầy đủ (`backup`) | ~10 s mỗi CSDL · 37 MB nén còn 7,3 MB |
| Khôi phục thử (`restore-drill`) | 11–14 s · khớp 207/207 vé, 585/585 ghế, WAL đi qua 3 timeline (failover + failback) |
| Khôi phục về thời điểm (`--to`) | 18 s · đúng 70 vé tạo trước mốc đó |
| Chaos: inventory máy 1 chậm 2 s (netem, 30 s) | **trước khi sửa: 1 ghế bị bán 2 lần** (lệnh nhả ghế bù trừ tới muộn); sau khi sửa: 129 vé, 0 mất, 0 trùng, email 129/129 |
| Chaos: tắt RabbitMQ nút 1 trong 30 s | 123 vé, 0 mất, 0 trùng, email 123/123 (đúng một lần) |
| Chaos: booking máy 1 chậm 300 ms + mất 10% gói (lỗi xám) | 100 vé, 0 mất, 0 trùng, 22 lần 504 (hết hạn chót — LB cố ý không chuyển máy) |
| Chaos: truy vấn 20 s trên bản sao + UPDATE/VACUUM dồn dập ở CSDL chính | truy vấn không bị huỷ (0 xung đột), bản sao trễ 2 s, 0 mất, 0 trùng |
| Chaos: bản sao booking khởi động lỗi 2 lần liên tiếp | tự sao chép lại toàn bộ, nhận WAL lại sau 16 s, 1082 = 1082 dòng; vẫn bán 28 vé trong lúc đó, 0 mất |
| Cắt mạng máy 1 dưới tải (lần đo 15/12, sau mọi bản sửa) | 135 vé báo 201, mất 0, trùng 0, email 135/135/135; Mailpit nhận *[FIRING] MayBiCoLap* + *KhongCoCSDLChinh* sau ~9 s và *[RESOLVED]* sau 31 s |
| Chốt chặn thăng cấp (bản sao hỏng 20 s, rồi giết CSDL chính) | bản sao **từ chối** lên thay (lệch 23 s); bật lại CSDL chính: đủ 1565/1565 vé |
| Sức chịu giữ ghế (k6, 2 gateway, 20 s mỗi bậc) | 10/s: 100% giữ được, p95 117 ms · 20/s: 97,5%, p95 0,9 s, 1,5% 5xx · từ 40/s cắt tải 10–81% (503 có `Retry-After`), p95 vẫn ≤ 1,4 s |
| Sao lưu đầy đủ / khôi phục thử | 9 s + 37 s · khôi phục 47 s, khớp 1083/1083 vé |
| Phòng chờ: 200 khách vào hàng cùng lúc | 200/200 vào hàng, ~11 s cho tất cả vào, 199 giữ ghế 201 (lần đầu sau khi nghỉ có thể vài 504 — xem mục 5) |

**Thí nghiệm trên trang quản trị** (đo 25/11/2026, laptop tập dượt, mỗi dịch vụ giới hạn 1 CPU và 256 MiB, 3 nút chạy chung 1 laptop):

| Khách cùng giữ 1 ghế | Cách khoá | Giữ được | Lỗi | p50 | p95 | Bán trùng |
| :--- | :--- | :---: | :---: | ---: | ---: | :---: |
| 10 | bi quan / lạc quan | 1 / 1 | 0 | 440–940 ms / 340–730 ms | 0,6–1,4 s / 0,4–0,8 s | Không |
| 30 | bi quan / lạc quan | 1 / 1 | 0 | 0,6–1,6 s / 0,8–1,3 s | 1,1–1,8 s / 1,3–1,5 s | Không |
| 50 | bi quan / lạc quan | 1 / 1 | 0 | 1,2–1,3 s / 0,7 s | 1,5–2,3 s / 0,9–1,1 s | Không |
| 100 | bi quan / lạc quan | 1 / 1 | 4 / 56 (504 → circuit mở) | 2,4 s / 2,0 s | 3,1 s / 2,5 s | Không |
| 200 | bi quan | 1 | 96 (504 → circuit mở) | 2,8 s | 4,0 s | Không |

Trước khi dùng `NOWAIT`, khoá bi quan với 100 khách cho **0** người giữ được ghế: 61 yêu cầu lỗi và circuit breaker mở. Lý do là các khách thua lần lượt phải lấy khoá dòng chỉ để bị từ chối (~100 ms mỗi khách), nên tổng thời gian vượt hạn chót 1,5 s.

Độ trễ tăng theo số khách vì mỗi lượt hỏi CSDL đi qua mạng ảo của Docker Desktop và một chặng pg-router. Không dịch vụ nào chạm giới hạn CPU (đo bằng `docker stats` trong lúc chạy). Trên 3 máy thật, độ trễ mạng sẽ khác.

| Luồng (2 000 ms tính toán) | Máy tính toán trả lời chậm nhất | Máy kia |
| :--- | ---: | ---: |
| Trên luồng event loop | 1 953–2 061 ms | 34–63 ms |
| Trên worker thread | 36–59 ms | 29–74 ms |

---

## 5. Khi có sự cố

| Triệu chứng | Xử lý |
| :--- | :--- |
| Trang quản trị: *Chưa đọc được danh sách vé* | Bình thường trong ~20 s lúc đang chuyển CSDL chính |
| Trang quản trị ghi Máy 2 là Chính khi chưa tới phần 6 | `node deploy/cluster.mjs failback` |
| Preflight báo *repmgr chưa đủ primary+standby+witness* ngay sau `failback` | Bình thường: máy 2 cần ~30 giây để đăng ký lại làm dự phòng, chờ rồi chạy lại |
| Lỡ tắt cửa sổ `isolate` (chưa bấm Enter) | `node deploy/cluster.mjs heal`, chờ máy 1 về Dự phòng rồi `failback` |
| `isolate` báo *CSDL chính hiện KHÔNG ở máy 1* | `failback`, chờ ~30 s, chạy lại `isolate` |
| Sau `failback`, một CSDL máy 2 cứ *Restarting* | Entrypoint tự sao chép lại sau 2 lần khởi động lỗi; nếu vẫn kẹt: `node deploy/cluster.mjs up 2` (dựng lại máy 2, giữ dữ liệu) |
| `clusterctl status` báo *không còn bản sao nào sống* | Ghi vẫn chạy (đã tự hạ về bất đồng bộ) nhưng chỉ còn 1 bản dữ liệu: bật lại container bản sao, sau vài giây tự về đồng bộ (`verify.mjs sync`) |
| Trang quản trị đòi mã | Mở `deploy/cluster.env`, chép giá trị `ADMIN_TOKEN` |
| Email không tới | Trang quản trị: *dịch vụ email đang nghe* phải ≥ 1 và *Hộp thư: Hoạt động*. Start lại `notification-node*` / `mailpit` |
| Build báo `Release file … is not valid yet` | Đồng hồ Windows sai → Sync now (mục 2), hoặc dùng `up all --no-build` nếu image đã có |
| Không biết thành phần nào đang hỏng | `node deploy/clusterctl.mjs status`: mỗi cảnh báo kèm lệnh xử lý |
| `status` báo *Hàng đợi vé chưa có policy* | `node deploy/cluster.mjs policy` (thường do RabbitMQ máy 1 lên chậm lúc `up`) |
| `status` báo có thư trong hàng đợi thư hỏng | `node deploy/clusterctl.mjs dlq` xem lý do; sửa xong thì `dlq --replay` |
| Khách thấy *Đang rất đông khách, thử lại sau vài giây* | Cắt tải bình thường khi quá tải; trang tự gửi lại theo `Retry-After`. `clusterctl status` hiện giới hạn hiện tại ("đang ghi x/y") |
| `status` báo *vi phạm bất biến* | `node deploy/clusterctl.mjs audit`: liệt kê vé nào, ghế nào; cần người xử lý |
| Website hiện *Đang xếp hàng* mà không định demo phòng chờ | `node deploy/cluster.mjs queue` xem suất nào đang bật, `queue off <mã suất>` |
| `backup` báo *CSDL chính không chạy trên máy này* | Chạy lệnh trên máy đang giữ CSDL chính (`clusterctl roles`) |
| `backup` báo lỗi system-id / stanza không khớp | Kho sao lưu thuộc cụm cũ: `docker volume rm moviebook-backup` (khi đã `down`) rồi `up` lại |
| Grafana trống | `obs on` lại; `http://localhost:9090/targets` phải có 4 đích UP |
| Phòng chờ / bão giữ ghế: lần đầu sau khi nghỉ có vài 504 rồi *Circuit Breaker Open* | Laptop thỉnh thoảng đứng 1–3 s (đã loại trừ: checkpoint, vòng cấp quyền CSDL). Cầu dao mở đúng thiết kế và tự đóng sau 15 s; thanh toán có cầu dao riêng nên không bị chặn. 3 máy thật không có nguồn nhiễu này |
| Sửa code một dịch vụ rồi muốn dựng lại riêng nó | `docker compose … up -d --build --no-deps <dịch vụ>`. **Thiếu `--no-deps`** thì compose dựng lại cả CSDL / router phụ thuộc → failover ngoài ý muốn (đã gặp: timeline nhảy 3 → 5, cụm tự hồi phục, 0 vé mất) |
| Mọi thứ rối | `down all --wipe` → `up all --no-build` → preflight (khoảng 2 phút) |

---

## 6. Câu hỏi hay gặp

1. **Chạy 1 máy thì có phải phân tán không?** Các nhóm container không dùng chung bộ nhớ hay ổ đĩa, chỉ gọi nhau qua IP:cổng. Đem sang 3 máy chỉ cần đổi IP trong `cluster.env`.
2. **Vì sao cần Node 3?** Với 2 máy, máy dự phòng không phân biệt được "máy chính chết" với "đứt mạng". Máy thứ 3 giúp có đa số 2/3.
3. **Node 3 chết thì sao?** Máy 1 + Máy 2 vẫn là 2/3, mọi thứ chạy bình thường. Chết thêm một máy nữa thì hệ thống dừng nhận ghi để giữ dữ liệu đúng.
4. **Có mất vé khi failover không?** Không, với vé đã báo thành công. CSDL chính chỉ trả lời "xong" khi bản sao đã nhận WAL (commit đồng bộ `ANY 1`). Đã đo: cắt mạng máy 1 khi 8 khách đặt liên tục; nếu tắt commit đồng bộ (`cluster.mjs sync off`) thì mất 14/145 vé đã báo 201, còn bật thì mất 0. Bản sao chết thật (máy chính vẫn thấy trọng tài) thì sau 6 s hệ thống tự chuyển về bất đồng bộ để bán tiếp; trong khoảng đó lệnh ghi chờ chứ không lỗi.
5. **Bộ cân bằng tải gửi lại yêu cầu đặt vé sang máy kia có gây đặt trùng không?** Không. Mỗi yêu cầu mang một mã riêng (idempotency key), gửi lại thì nhận đúng kết quả cũ. Tệ nhất là nhận "ghế đã có người giữ".
6. **Email có thể bị gửi 2 lần không?** Hàng đợi bảo đảm "ít nhất một lần", nên có thể nhận trùng sự kiện. Trước khi gửi, dịch vụ email "nhận phần" đơn bằng một dòng trong bảng `email_deliveries` của `booking_db` (`INSERT … ON CONFLICT`, nguyên tử), dùng chung cho cả 2 máy và được nhân bản đồng bộ. Bản trùng đến máy nào cũng thấy *đã gửi* và bỏ qua (`verify.mjs dedupe` phát lại một sự kiện đã gửi: hộp thư không thêm email nào). Máy đang gửi chết giữa chừng thì quyền gửi hết hạn sau 60 s để máy kia gửi thay. Trước đây việc này nằm trên Redis; giờ Redis chết hay mất dữ liệu khi đổi Master cũng không gây gửi trùng. Redis chỉ còn là cache sơ đồ ghế, và mất Redis thì đọc thẳng CSDL.
13. **Có giám sát và sao lưu không?** Có, bản gọn: Prometheus + Grafana (phần 10) thu số liệu của 2 gateway và 2 pg-router; pgBackRest sao lưu đầy đủ + lưu WAL liên tục, `restore-drill` khôi phục thử và so số liệu. Chưa có cảnh báo tự gửi (Alertmanager) và kho sao lưu ngoài cụm: trên 3 máy thật cần ổ mạng chung cho volume `moviebook-backup`.
14. **Vì sao mỗi dịch vụ có người dùng CSDL riêng?** Giới hạn thiệt hại: dịch vụ email bị chiếm quyền chỉ đụng được bảng `email_deliveries`, không đọc được đơn hay email khách. Lược đồ đổi bằng migration có đánh số (bảng `migrations`), không còn để ORM tự sửa bảng lúc khởi động.
7. **Failover mất bao lâu?** Đo dưới tải: tắt CSDL chính → ghi gián đoạn 5–6 s; cắt mạng máy 1 → khoảng 12 s (phải chờ chắc chắn máy 1 mất liên lạc thật). Rút ngắn nữa thì dễ chuyển nhầm khi mạng chập chờn.
8. **Thanh toán có thật không?** Mô phỏng. Chỗ gắn cổng thanh toán thật nằm ở bước "chốt vé" (`confirmHold` trong booking-service).
9. **CSDL chết đúng lúc đang ghi vé thì sao?** Booking phân biệt ba kết quả: đã ghi, chắc chắn chưa ghi, và không rõ. Chỉ khi đọc lại được CSDL và chắc chắn chưa có vé thì mới nhả ghế. Không rõ thì giữ ghế và báo khách gửi lại (cùng mã yêu cầu nên không đặt trùng). Mỗi phút một job đối soát so vé với ghế giữa 2 CSDL: đơn đã trả tiền mà thiếu vé thì ghi nốt, ghế gắn mã đơn mà không có vé quá 2 phút thì nhả, và kiểm "mỗi vé đúng một ghế". Chứng minh: `node deploy/clusterctl.mjs audit` sau phần 6 phải ra 0 vi phạm.
10. **Mở bán phim hot, khách có bị 504 không?** Mỗi gateway tự đo độ trễ và tự điều chỉnh số yêu cầu ghi được chạy cùng lúc (tối đa 48, siết lại khi chậm); vượt thì trả 503 ngay kèm `Retry-After`, trang tự gửi lại sau vài giây có ngẫu nhiên để khách không dồn cùng một nhịp. Đo thật: 600 yêu cầu cùng lúc vào một suất 60 ghế → bán đúng số ghế còn trống, 0 lỗi 504, circuit breaker không mở. Hạn chót được truyền xuống từng tầng, nên tầng dưới không làm việc thừa cho yêu cầu khách đã bỏ.
11. **Vì sao không bao giờ bán trùng kể cả khi quá tải?** Mọi lệnh giữ ghế đều về một CSDL chính và đổi trạng thái ghế trong một giao dịch có khoá: khoá bi quan dùng `FOR UPDATE NOWAIT`, khoá lạc quan dùng cột `version`. Quá tải chỉ làm một số yêu cầu bị từ chối (504/503), không làm hai giao dịch cùng thắng. Phần 8a đo được điều này với 10–200 khách.
12. **Node.js đơn luồng thì sao gọi là đa luồng?** Mã JavaScript chạy trên 1 luồng (event loop), nhưng tiến trình có ~11 luồng nhân: thread pool của libuv lo I/O đĩa và DNS, cộng các luồng của V8. Việc nặng CPU thì phải tự đẩy sang `worker_threads`. Phần 8b cho thấy khác biệt.

---

## Phụ lục — chạy trên 3 laptop thật

Mỗi máy chạy `deploy\windows\setup.cmd -Node <1|2|3> -Ip1 … -Ip2 … -Ip3 …` (hoặc `cluster.mjs init <IP1> <IP2> <IP3>` rồi `up 1`, `up 3`, `up 2`). Kịch bản giữ nguyên; địa chỉ đổi thành `http://<IP Node 3>:8090`, `http://<IP máy 1>:3000`, `http://<IP máy 2>:3100`, hộp thư `http://<IP Node 3>:8025`. Phần 7 thay `isolate`/`heal` bằng tắt/bật Wi-Fi máy 1.
