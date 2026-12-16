# Hệ Thống Đặt Vé Xem Phim Phân Tán (Distributed Movie Booking System)

> **Báo cáo Thực hành & Đồ án Môn học:** Các Hệ Thống Phân Tán (Distributed Systems)  
> **Kiến trúc:** Microservices, Event-Driven Architecture, Database-per-service  
> **Công nghệ cốt lõi:** NestJS, TypeScript, gRPC, RabbitMQ, PostgreSQL, Nginx, Docker & Docker Compose.

---

## 1. Kiến Trúc Tổng Thể Hệ Thống

Sơ đồ dưới đây là bản chạy 1 máy (`docker-compose.yml` gốc); bản 3 nút xem mục 3.

### Sơ Đồ Kiến Trúc (Mermaid Diagram)

```mermaid
graph TD
    Client["Client / Demo Scripts"] -->|HTTP REST :3000| Gateway["api-gateway\n(NestJS REST)"]
    
    subgraph Synchronous gRPC Layer
        Gateway -->|gRPC :50051| NginxLB["booking-lb\n(Nginx gRPC Load Balancer)"]
        Gateway -->|gRPC :50052| Inventory["inventory-service\n(NestJS gRPC)"]
        NginxLB -->|Round-Robin gRPC| BookingCluster["booking-service Instances\n(Scale 1..N containers)"]
        BookingCluster -->|gRPC :50052 ReserveSeat| Inventory
    end

    subgraph Database-per-Service Pattern
        Inventory -->|TypeORM| DB_Inv[("inventory_db\nPostgreSQL :5432")]
        BookingCluster -->|TypeORM| DB_Book[("booking_db\nPostgreSQL :5433")]
    end

    subgraph Asynchronous Event-Driven Layer
        BookingCluster -->|AMQP Event 'booking.confirmed'| RabbitMQ[("RabbitMQ Broker\n:5672 | Management :15672")]
        RabbitMQ -->|Durable Queue Consumer| Notification["notification-service\n(Async Worker)"]
    end
```

### Sơ Đồ ASCII Art

```text
[ Client / Demo Scripts ]
           │
           ▼ HTTP REST (Port 3000)
┌─────────────────────────────────────────────────────────────────┐
│                          api-gateway                            │
│           (Cổng vào duy nhất - Transparency Layer)              │
└────────────────┬───────────────────────────────┬────────────────┘
                 │ gRPC (:50051)                 │ gRPC (:50052)
                 ▼                               ▼
┌─────────────────────────────────┐ ┌─────────────────────────────┐
│           booking-lb            │ │      inventory-service      │
│   (Nginx gRPC Load Balancer)    │ │ (Pessimistic / Optimistic)  │
└────────────────┬────────────────┘ └──────────────┬──────────────┘
                 │ Round-Robin gRPC                │
                 ▼                                 ▼
┌─────────────────────────────────┐ ┌─────────────────────────────┐
│     booking-service (1..N)      │ │   DB: inventory_db (5432)   │
│   (Scale-out 1..3 instances)    │ └─────────────────────────────┘
└────────┬─────────────────┬──────┘
         │                 │ gRPC Call (ReserveSeat)
         │                 └───────────────────────────────┐
         │                                                 ▼
         ▼ AMQP Event (booking.confirmed)    (Xác nhận giữ chỗ ghế)
┌─────────────────────────────────┐
│            RabbitMQ             │
│    (Durable Message Broker)     │
└────────────────┬────────────────┘
                 │ Consume Event
                 ▼
┌─────────────────────────────────┐
│      notification-service       │
│    (Async Worker - Decoupled)   │
└─────────────────────────────────┘
```

---

## 2. Ánh Xạ 7 Đặc Trưng Của Hệ Thống Phân Tán Vào Dự Án

| STT | Đặc Trưng Phân Tán | Thành Phần Triển Khai Thực Tế | Giá Trị Minh Chứng |
| :--- | :--- | :--- | :--- |
| **1** | **Transparency** *(Tính trong suốt)* | `api-gateway` làm facade duy nhất | Client chỉ gọi `POST /booking`, che giấu 4 microservices, 2 DB, gRPC và RabbitMQ phía sau. |
| **2** | **Openness** *(Tính mở)* | `shared/protos/*.proto` | Chuẩn IDL Protobuf v3 cho phép bất kỳ ngôn ngữ nào (Go, Java, Rust) kết nối mà không đổi kiến trúc. |
| **3** | **Concurrency Control** *(Chống trùng vé)* | `inventory-service` (Pessimistic `FOR UPDATE NOWAIT` & Optimistic `version`) | Nhiều người cùng đặt một ghế thì chỉ một người được. Đo trên trang quản trị với 10–200 khách cùng lúc qua 2 máy: luôn đúng 1 người thắng, kể cả khi quá tải (xem `DEMO-GUIDE.md` mục 4). |
| **4** | **Scalability** *(Khả năng mở rộng)* | `docker compose up --scale booking-service=3` & Nginx | Mở rộng ngang các instance xử lý đơn hàng, Nginx round-robin gRPC tự động phát hiện container mới. |
| **5** | **Fault Tolerance & Partial Failure** | `RabbitMQ` durable queue & `notification-service` | Tắt notification-service giữa chừng, luồng đặt vé vẫn hoàn tất; khi bật lại, worker tự xử lý bù. Sự kiện trùng (at-least-once) bị loại nhờ bảng `email_deliveries` trong `booking_db` (nhận việc nguyên tử bằng `INSERT … ON CONFLICT`, nhân bản đồng bộ 2 máy) — Redis chết không làm gửi trùng email. |
| **6** | **Asynchronous Decoupling** | Message Pattern `booking.confirmed` qua AMQP | Tách rời thời gian xử lý: Đặt vé phản hồi tức thì, gửi email hoá đơn được đẩy về hậu trường. |
| **7** | **No Global Clock** | Microsecond Timestamp logging ở từng container | Minh chứng độ trễ mạng và sai lệch thời gian vật lý giữa các process/container độc lập. |

---

## 3. Triển Khai (2 máy + Node 3 trọng tài)

**Chạy trên 1 laptop** (3 nút là 3 nhóm container, dùng khi demo):

```bash
node deploy/cluster.mjs init --rehearsal
node deploy/cluster.mjs up all          # tự kiểm máy trước (RAM, cổng), dựng lần lượt, chờ tới khi cụm khoẻ
node demo/00-preflight.mjs
```

**Chạy trên 3 laptop thật cùng Wi-Fi** (Docker Desktop + Node.js ≥ 18 trên cả 3 máy; firewall: `deploy/windows/setup.cmd`). Sơ đồ: [`diagrams/01_tong_the_he_thong_phan_tan.png`](diagrams/01_tong_the_he_thong_phan_tan.png).

```bash
node deploy/cluster.mjs ip                                     # xem IP Wi-Fi của máy này
node deploy/cluster.mjs init <IP_MAY_1> <IP_MAY_2> <IP_NODE_3>  # chạy trên CẢ 3 máy, cùng giá trị
node deploy/cluster.mjs up 1                                   # MÁY 1: Primary + Redis Master + RabbitMQ #1
node deploy/cluster.mjs up 3                                   # NODE 3: Witness ×2 + RabbitMQ #3 + Frontend LB
node deploy/cluster.mjs up 2                                   # MÁY 2: Standby + Redis Replica + RabbitMQ #2
node deploy/clusterctl.mjs status                              # nút nào sống/chết, ai đang giữ vai trò gì
node deploy/cluster.mjs failback                               # (máy 1) đưa Primary về máy 1 sau demo failover
node demo/00-preflight.mjs                                     # kiểm tra toàn cụm
```

| Thư mục | Nội dung |
| :--- | :--- |
| `deploy/node1`, `node2`, `node3` | Docker Compose cho từng máy (+ `lan.yml` khi chạy thật, `rehearsal.yml` khi tập dượt 1 máy) |
| `db-cluster/` | Image PostgreSQL 15 + repmgr: tự clone Standby, bỏ phiếu đồng thuận, tự failover, Primary cũ tự hạ cấp + `pg_rewind` |
| `deploy/pg-router/` | Định tuyến ghi tới Primary hiện tại; mất quorum (< 2/3) thì tự chặn ghi. `GET :8008/status` |
| `deploy/rabbitmq/` | Cấu hình cụm RabbitMQ 3 nút, quorum queue luôn đủ 3 bản sao |
| `deploy/windows/open-firewall.ps1` | Mở cổng LAN trên Windows Firewall cho từng máy |

| Địa chỉ | Máy 1 | Máy 2 | Node 3 |
| :--- | :--- | :--- | :--- |
| Website đặt vé (Frontend LB) · Quản trị `/admin` · Hộp thư `:8025` | — | — | `:8090` |
| API Gateway | `:3000` | `:3100` | — |
| Gateway thêm (`scale-gateway`, tối đa 5 bản mỗi máy) | `:3001`–`:3004` | `:3101`–`:3104` | — |
| Frontend LB dự phòng (cùng cấu hình) | — | — | `:8091` |
| PostgreSQL inventory / booking | `:5501` / `:5502` | `:5511` / `:5512` | witness `:5503` / `:5504` |
| pg-router status | `:8008/status` | `:8018/status` | — |
| RabbitMQ UI (guest/guest) | `:15674` | `:15684` | `:15694` |

Chạy nhanh trên 1 máy (phát triển, không có replication): `docker compose up -d --build` → `http://localhost:3000`.

---

## 4. Demo

Demo thực hiện ngay trên website: đặt vé như khách thật, tắt dịch vụ trong Docker Desktop, xem website, hộp thư và trang quản trị phản ứng. Kịch bản từng bước (bấm gì, xem gì, nói gì, số liệu đo): 👉 [`DEMO-GUIDE.md`](DEMO-GUIDE.md)

| Địa chỉ (chạy trên 1 laptop) | Nội dung |
| :--- | :--- |
| `http://localhost:8090/` | Website đặt vé qua cổng chung (Frontend LB trên Node 3). Thêm `?demo=1` để hiện máy phục vụ và nơi ghi vé |
| `http://localhost:3000/` · `http://localhost:3100/` | Cùng website nhưng vào thẳng Máy 1 / Máy 2 |
| `http://localhost:8090/admin` | Trang quản trị rạp: vai trò CSDL của từng máy, quyền ghi, RabbitMQ, hàng đợi email, vé bán gần đây (đăng nhập bằng `ADMIN_TOKEN`) |
| `http://localhost:8025/` | Hộp thư (Mailpit): email vé có mã QR do notification-service gửi |

**Giao diện website** (một file `api-gateway/public/index.html`, không framework): bố cục kiểu web xem phim hiện đại. Thanh trên có menu Thể loại / Tình trạng / Năm, ô tìm kiếm gợi ý tức thì và nút Vé của tôi. Thanh bên có 7 mục; trên điện thoại nó thành thanh tab dưới đáy. Các trang:

| Đường dẫn | Nội dung |
| :--- | :--- |
| `#/` | Banner 6 phim hot nhất (tự chuyển), Top 10, phim đang chiếu, băng chuyền phim chiếu rạp, sắp chiếu, hàng theo thể loại, chủ đề |
| `#/phim/<id>` | Chi tiết phim: ảnh nền, poster, nội dung, đạo diễn, diễn viên, thể loại, độ hot. Các tab: Lịch chiếu theo ngày/phòng, Phim liên quan, Diễn viên, Đánh giá |
| `#/kham-pha?…` | Toàn bộ 36 phim, 14 phim/trang (3 trang), phim hot ở trang đầu; lọc theo tình trạng / thể loại / năm, sắp xếp, tìm kiếm |
| `#/chu-de` · `#/lich-chieu` · `#/xem-sau` · `#/ve` | Thể loại · lịch chiếu theo ngày · phim đã lưu · vé của tôi và tra cứu vé |
| `#/suat/<id>` | Chọn ghế (cập nhật trực tiếp qua SSE), hàng chờ ảo, giữ ghế 5 phút, thanh toán mô phỏng, vé QR. Toàn bộ luồng đặt vé cũ được giữ nguyên |

**Đăng nhập** (nút góc phải trên), hai loại tài khoản:
- **Khách hàng**: đăng nhập bằng họ tên và email. Tên, email được điền sẵn khi đặt vé; vé đã đặt tra lại bằng email đó.
- **Quản trị viên**: đăng nhập bằng mã `ADMIN_TOKEN` (máy chủ kiểm tra thật qua `/admin/status`). Vào được trang quản trị `/admin` để xem vai trò từng máy, CSDL chính/dự phòng, RabbitMQ và chạy thí nghiệm; thanh bên có thêm mục "Quản trị".

Nút **ĐẶT VÉ** ở trang phim (và "Đặt vé ngay" ở banner) mở hộp chọn ngày và giờ chiếu, bấm giờ là vào thẳng sơ đồ ghế.

Poster và ảnh nền là tranh vector tự vẽ cho các phim hư cấu. Sinh lại sau khi sửa danh mục bằng `node api-gateway/scripts/make-posters.mjs`; danh mục nằm ở `inventory-service/src/catalog/films.data.ts` và được nạp vào CSDL bằng upsert lúc khởi động.

**Xem cụm từ dòng lệnh** (không cần trang quản trị; chạy được trên bất kỳ máy nào trong 3 máy):

```bash
node deploy/clusterctl.mjs status       # từng máy, từng thành phần: sống/chết, Primary/Standby, timeline, cảnh báo kèm cách xử lý
node deploy/clusterctl.mjs roles        # chỉ bảng "ai đang làm gì": ai nhận ghi, bản sao, trọng tài, Redis Master, leader hàng đợi
node deploy/clusterctl.mjs watch        # theo dõi liên tục, đo thời gian gián đoạn thật khi failover (--every=0.5, --log, --for=60)
node deploy/clusterctl.mjs events       # lịch sử đổi CSDL chính từ cả 2 pg-router
node deploy/clusterctl.mjs doctor       # kiểm máy: RAM cho Docker, cổng bị chiếm, đồng hồ lệch, luật cô lập sót lại
node deploy/clusterctl.mjs audit        # đối soát vé ↔ ghế: bất biến "không bán trùng", ghế mồ côi đã nhả, đơn trả tiền được ghi nốt (--now: chạy ngay)
node deploy/clusterctl.mjs dlq          # email vé không gửi được (hàng đợi thư hỏng) và lý do; --replay để gửi lại sau khi sửa nguyên nhân
```

**Vận hành bổ sung** (chạy trên máy tương ứng; khi tập dượt 1 máy thì chạy ở đâu cũng được):

```bash
node deploy/cluster.mjs queue on <mã suất>      # bật phòng chờ ảo cho suất sắp mở bán; queue off <mã suất> để tắt; queue để xem hàng
node deploy/cluster.mjs queue on <mã suất> --in=120    # ... và đặt giờ mở bán sau 120 s (hoặc --at=20:00): khách vào hàng trước, đúng giờ mới được chọn ghế
node deploy/cluster.mjs obs on                  # Prometheus (:9090) + Grafana (:3300) + Alertmanager (:9093) + exporter Postgres/Redis/RabbitMQ trên máy 2; obs off để tắt
node deploy/cluster.mjs trace on                # trace phân tán: Jaeger (:16686) + bật OpenTelemetry ở 4 dịch vụ (khởi động lại lần lượt từng máy); trace off để tắt
node deploy/cluster.mjs load                    # đo sức chịu giữ ghế bằng k6 (trong Docker): 10 → 80 lượt/giây, mỗi bậc 20 s
node deploy/cluster.mjs scale-gateway 3         # 3 gateway MỖI MÁY (cổng 3000-3002 / 3100-3102), bộ cân bằng tải nạp lại và chia theo "ít kết nối dở nhất"; tối đa 5; scale-gateway 1 để về như cũ
node deploy/cluster.mjs lb-rate 100000          # nâng giới hạn yêu cầu/giây của MỖI IP ở bộ cân bằng tải (mặc định 200) để đo tải từ 1 laptop; lb-rate 200 để trả lại
node deploy/test/spread.mjs --users=400         # bắn N khách ảo vào :8090, báo mỗi gateway nhận bao nhiêu, tốc độ, p50/p95/p99, mã lỗi (--holds=10: thêm lượt giữ ghế thật)
node deploy/test/proto-check.mjs                # buf breaking: đổi proto có phá tương thích với bản đang chạy không (--demo để xem nó bắt lỗi)
node deploy/cluster.mjs backup                  # sao lưu đầy đủ 2 CSDL từ máy đang giữ CSDL chính (--type=diff|incr; backup info để liệt kê)
node deploy/cluster.mjs restore-drill booking   # khôi phục thử vào container tạm, đo thời gian, so số vé với cụm thật (--to="2026-12-15 10:30:00+07")
```

Kho sao lưu là volume `moviebook-backup`. Tập dượt 1 máy thì 2 "máy" dùng chung volume này; **3 máy thật phải gắn nó vào ổ mạng chung** (NFS/SMB), nếu không mỗi máy chỉ giữ WAL của khoảng thời gian nó làm CSDL chính. `down all --wipe` xoá luôn kho sao lưu vì CSDL mới không còn khớp bản sao lưu cũ.

Thêm `--json` để script khác đọc. Mã thoát: 0 khoẻ · 1 suy giảm · 2 nguy hiểm · 3 thiếu `cluster.env`. Trên Windows gõ gọn được: `deploy\clusterctl status`.

**Cơ chế chịu lỗi mới** (chi tiết và lý do trong tài liệu đánh giá kiến trúc, mục "Rà soát lần 2"):

| Cơ chế | Ở đâu | Làm gì |
|---|---|---|
| Kết quả ghi "không rõ" | booking-service | Failover rơi giữa saga: chỉ nhả ghế khi đọc được CSDL 2 lần và chắc chắn chưa có vé; không rõ thì giữ ghế, client gửi lại cùng mã |
| Đối soát định kỳ (60 s) | booking-service | Ghi nốt vé cho đơn đã trả tiền, nhả ghế mồ côi sau 2 phút, kiểm bất biến "mỗi vé đúng một ghế" |
| Deadline lan truyền | gateway → booking → inventory | Deadline gRPC thật; booking không bắt đầu việc khi gateway sắp bỏ cuộc |
| Bulkhead tự thích nghi + Retry-After | gateway | Giới hạn yêu cầu ghi đồng thời tự điều chỉnh (AIMD theo độ trễ) trong [4, `MAX_INFLIGHT_WRITES`=48]; vượt thì 503 ngay kèm `Retry-After`, breaker không đếm. Đo trên laptop: 600 yêu cầu cùng lúc vào 1 suất → 0 lỗi 504, breaker vẫn đóng |
| Breaker HALF_OPEN 1 yêu cầu + tự thử | gateway | Tách breaker ghi / đọc; mạch tự đóng nhờ yêu cầu thử nhẹ, không cần khách |
| Ngân sách thử lại | gateway | Chỉ thử lại 503/mất kết nối, tối đa ~10% số yêu cầu |
| Cắt tải qua LB trả 429, không phải 503 | gateway + Frontend LB | nginx coi 503 là "gateway hỏng" và loại gateway 10 s: đúng lúc đông, một lần cắt tải có chủ đích thành 502 hàng loạt. Qua LB (header `X-Via-LB`) cắt tải trả 429 + `Retry-After`; gọi thẳng gateway vẫn 503. `max_fails=3`, `least_conn`, `keepalive 64` |
| Bản sao nginx cho phim và lịch chiếu | Frontend LB | `GET /films`, `/films/:id`, `/showtimes` lưu 3 s (`proxy_cache_lock`: một nút hỏi gateway dù có hàng nghìn người xem), gateway lỗi thì phát bản cũ (`use_stale`); header `X-Cache`. Sơ đồ ghế, giữ ghế, thanh toán, vé KHÔNG bao giờ qua cache |
| LB không khuếch đại | Frontend LB | Chỉ chuyển máy khi chưa gửi được / 502 / 503; giữ `X-Request-Id` của client; 429 kèm `Retry-After` |
| Cache có thế hệ + mốc WAL | inventory | Không ghi sơ đồ ghế cũ vào cache; bản sao chưa bắt kịp thì đọc CSDL chính |
| Outbox theo hợp đồng thuê | booking-service | Không giữ giao dịch / khoá dòng trong lúc chờ RabbitMQ |
| Thử lại có bậc + DLQ | notification-service | 5 s → 30 s → 5 phút (≈33 phút), lỗi vĩnh viễn vào `booking.confirmed.dlq`; prefetch 10 |
| Policy hàng đợi | `cluster.mjs up` / `policy` | `delivery-limit` 20 chặn thư độc quay vòng |
| Bản sao tự sao chép lại | entrypoint Postgres | Standby thiếu WAL quá xa tự clone lại; `hot_standby_feedback`, trễ phát lại tối đa 5 s |
| 3 broker cho mỗi dịch vụ | compose | `RABBITMQ_URL` liệt kê đủ 3 nút (AMQP 5672/5682/5692) |
| Redis có mật khẩu, cổng dữ liệu chỉ trên 127.0.0.1 khi chạy 1 máy | `cluster.env` | `REDIS_PASSWORD`, `BIND_IP`, `RABBITMQ_ERLANG_COOKIE` (ngẫu nhiên, không còn trong git) do `init` ghi |
| Redis ra khỏi đường đúng/sai | inventory, notification, gateway | Redis giờ **chỉ là cache** sơ đồ ghế (mất Redis Master → đọc thẳng CSDL, có thế hệ + mốc WAL). Chống trùng email chuyển vào `booking_db`; sự kiện ghế đổi cho SSE chuyển sang RabbitMQ (phát **sau** khi xoá cache) |
| Migration thay `synchronize` | booking, inventory | Lược đồ do migration TypeORM có số thứ tự quản lý (`src/migrations`, bảng `migrations`), chạy lúc khởi động dưới khoá tư vấn → 2 bản sao khởi động cùng lúc không đua nhau sửa bảng |
| Người dùng CSDL riêng từng dịch vụ | entrypoint Postgres (`APP_ROLES`) | `inventory_app`, `booking_app` (chủ CSDL của mình), `notify_app` (chỉ bảng `email_deliveries`); không dịch vụ nào dùng `postgres`. Mật khẩu ngẫu nhiên do `init` ghi vào `cluster.env` |
| Phòng chờ ảo nối với giới hạn tự thích nghi | gateway + `booking_db` | Bật cho suất hot: khách vào hàng theo thứ tự đến; mỗi giây mỗi gateway cho vào đúng **số chỗ trống của ngăn giữ ghế** (giới hạn AIMD − đang chạy). Số thứ tự và mốc "đã cho vào" là 2 bộ đếm trong CSDL (bền qua failover); vé xếp hàng ký HMAC nên kiểm không cần tra CSDL và không giả được. Vào hàng **gom lô** 50 ms (một lệnh `UPDATE next_seq + k` cho cả lô) và có cầu dao riêng: đo 200 khách vào hàng cùng lúc → 200/200 vào được, 0 lỗi ở cửa hàng chờ (trước khi gom lô: 263 × 503, 16 × 504 vì 200 giao dịch tranh khoá cùng một dòng). Bật ở gateway này có hiệu lực ngay, gateway kia biết sau tối đa ~2 s |
| Quan sát: Prometheus + Grafana | `deploy/obs`, `/metrics` | `cluster.mjs obs on` dựng trên máy 2: thu 13 đích mỗi 2–5 s (2 gateway, 2 pg-router, 4 CSDL qua **một** postgres-exporter nhiều đích với tài khoản `monitor` chỉ có quyền `pg_monitor`, Redis, 3 RabbitMQ qua plugin có sẵn); bảng 14 ô dựng sẵn (đích ghi mỗi router, quorum, khoảng không ghi được, req/s theo mã, p50/p95/p99, bulkhead, cắt tải, phòng chờ, breaker, cảnh báo đang bật, kết nối CSDL, bản sao tụt, RabbitMQ, Redis) |
| Cảnh báo: Alertmanager | `deploy/obs/rules.yml` | 8 luật: không còn CSDL chính, máy bị cô lập (mất quorum), cầu dao mở, cắt tải kéo dài, CSDL chính mất bản sao, bản sao tụt > 16 MB WAL, thành phần không trả lời, lỗi 5xx thật (không tính 503 có chủ đích). Gửi **email tới Mailpit** (cùng hộp thư với email vé) và hiện trong `clusterctl status` |
| Trace phân tán | OpenTelemetry → Jaeger | Chỉ bật lúc demo (`trace on`). Một lần thanh toán = một trace: gateway → booking → inventory → Postgres → outbox → RabbitMQ → **gửi email** (ngữ cảnh `traceparent` đi kèm sự kiện outbox, nên trace không đứt ở outbox dù relay gửi ở lượt khác). Không ghi tham số câu lệnh SQL (email, tên khách) vào trace |
| Phòng chờ: giờ mở bán, vị trí qua SSE, báo hết ghế | gateway, `queue_state.opens_at` | Đặt giờ mở bán: khách vào hàng trước, mốc "cho vào" chỉ tăng khi **đồng hồ CSDL chính** qua giờ (2 gateway mở cùng lúc dù đồng hồ máy lệch). Vị trí đẩy qua SSE mỗi giây (một lời gọi trạng thái cho mỗi suất, không phải mỗi khách). Suất hết ghế trống: người trong hàng được báo ngay kèm tối đa 3 suất khác của cùng phim còn ghế |
| Kiểm tương thích proto | `shared/protos/buf.yaml`, `proto-check.mjs` | `buf breaking` mức WIRE_JSON (cấm đổi số, kiểu **và tên** trường vì proto-loader đọc theo tên): lúc nâng cấp từng máy, bản cũ và mới gọi nhau được. Migration chỉ thêm (cột NULL, bảng mới) để bản cũ chạy song song |
| Chốt chặn thăng cấp | entrypoint Postgres (`promote_guard`) | Commit đồng bộ được phép hạ về bất đồng bộ khi bản sao chết thật. Vì vậy một bản sao đã **ngừng nhận WAL trong lúc máy chính vẫn sống** ≥ `SYNC_DEGRADE_S` giây không được tự lên thay: máy chính có thể đã ghi những gì nó không có. Lộ ra khi đo: failback để lại bản sao lệch nhánh, sau đó cô lập máy 1 thì bản sao hỏng được bầu, 132 ghế đã bán trở lại trống. Nay cụm thà tạm chưa ghi được còn hơn bán lại ghế. Ghi đè có chủ đích: `touch /tmp/allow_unsafe_promote` trong container |
| Bản sao lệch nhánh tự sửa, `pg_rewind` có CHECKPOINT | entrypoint Postgres | `CHECKPOINT` máy chính mới trước `pg_rewind` (thiếu nó pg_rewind báo "no rewind required" và để lại bản sao không bao giờ nhận được WAL); bản sao ở timeline cũ hơn máy chính và không nhận WAL 60 s thì tự sao chép lại |
| Failback không mất lần ghi | `cluster.mjs failback` | Máy chính cũ chuyển **chỉ đọc** và cắt phiên ghi → chờ máy 1 phát lại tới đúng LSN cuối → mới thăng cấp; không bắt kịp trong 30 s thì huỷ chuyển giao |
| Dấu "đã gửi" email ghi bù | notification-service | Gửi email lúc CSDL chống trùng đang chuyển đổi: dấu "đã gửi" được giữ lại và ghi bù mỗi 3 s, để máy kia không gửi trùng nếu outbox giao lại |
| Hàng rào chống "bù trừ ma" | booking (`request_fences`, trạng thái đơn) | Lệnh nhả ghế của lần thử đầu (quá hạn chót) tới inventory **muộn**, sau khi lần gửi lại cùng mã đã bán xong ghế, từng nhả mất ghế đã bán → bán trùng thật (lộ ra ở bài chaos "inventory chậm 2 s"). Nay: bù trừ của bước giữ chỗ chỉ nhả ghế `held`; ghi vé chỉ thành công khi đơn còn `HELD`, bù trừ phải đổi được đơn `HELD → FAILED` trước; đường đặt thẳng có dòng quyết định `committed`/`aborted` — ai ghi trước thắng |
| Sao lưu + khôi phục về thời điểm | pgBackRest trong image CSDL | Nút chính lưu WAL liên tục (bất đồng bộ, trần hàng đợi 512 MiB để kho hỏng không làm đầy ổ CSDL); `cluster.mjs backup` sao lưu đầy đủ, `restore-drill` khôi phục thử vào container tạm và so số liệu với cụm thật |
| Đường dữ liệu đi thẳng khi chạy 1 máy | `rehearsal.yml`, pg-router `ROUTE_DIAL` | Kết nối ghi đi mạng Docker chung thay vì vòng `host.docker.internal` (p95 truy vấn 27 ms → 2 ms, đặt 1 vé 300–760 ms → 50–80 ms); dò sức khoẻ/bỏ phiếu vẫn đi đường cũ ; `isolate` chặn cả đường đi thẳng này (theo IP container) |
| Commit đồng bộ có bảo vệ | entrypoint Postgres (`sync_guard`) | Bản sao sống thì `synchronous_standby_names = ANY 1 (…)`: vé chỉ báo thành công khi đã có ở 2 máy. Bản sao mất ≥ `SYNC_DEGRADE_S` (6 s) **và** máy chính vẫn thấy trọng tài thì hạ về bất đồng bộ để bán tiếp; không thấy trọng tài (có thể chính mình bị cô lập) thì giữ đồng bộ. Tắt/bật lúc chạy: `cluster.mjs sync off/on`; mặc định theo `SYNC_COMMIT` (on) |
| Ngăn thanh toán riêng | gateway | Thanh toán/huỷ giữ chỗ có bulkhead **và cầu dao** riêng: bão giữ ghế (kể cả khi vài yêu cầu giữ ghế quá hạn làm mạch giữ ghế mở) không chặn người đã giữ được ghế trả tiền |
| Lỗi CSDL đang tắt → 503, không phải 500 | inventory, booking (`asUnavailable`) | "database system is shutting down / starting up" (57P0x) giờ thành UNAVAILABLE → 503 → Frontend LB chuyển máy. Trước đây đường đọc sơ đồ ghế trả 500 lúc failback (đo được trên Prometheus) và LB không chuyển máy với 500 |
| Healthcheck RabbitMQ nhẹ | compose 3 máy | Kiểm cổng phân tán Erlang 25672 thay cho `rabbitmq-diagnostics ping` (lệnh đó dựng cả một máy ảo Erlang mỗi 5 s: 100–240% CPU mỗi broker, lấy CPU của Postgres → vài yêu cầu quá hạn lúc mở bán). Sau khi đổi: broker nhàn rỗi 0,5–5% CPU, 10 cơn bão liên tiếp 0 × 504, chậm nhất 0,8–1,1 s |
| Báo cần hoàn tiền | job đối soát | Đơn đã trả tiền mà hết hạn trước khi ra vé được đánh EXPIRED và ghi vào danh sách cần hoàn tiền (`clusterctl audit`) |

Lệnh hỗ trợ: `node demo/00-preflight.mjs` (kiểm tra cụm) · `node deploy/cluster.mjs failback` (đưa CSDL chính về Máy 1) · `node deploy/cluster.mjs isolate` (cắt mạng Máy 1, Enter để nối lại; `heal` nếu lỡ tắt).

**Kiểm chứng tự động:**

```bash
cd api-gateway && npm test                      # 24 bài đơn vị: breaker, bulkhead tự thích nghi, ngân sách thử lại, Retry-After
node deploy/test/verify.mjs                     # cụm đang chạy (19 bài): health, đặt vé đầu-cuối, đọc thấy lần ghi của mình, commit đồng bộ, quá tải, ngăn thanh toán, outbox, email,
                                                #   người dùng CSDL + migration, chống trùng email, SSE qua RabbitMQ, phòng chờ ảo, giờ mở bán + SSE vị trí, báo hết ghế,
                                                #   hàng rào bù trừ, Prometheus/Alertmanager, buf breaking, /metrics
node deploy/test/chaos.mjs isolate --seed=7     # khách đặt vé liên tục + cắt mạng máy 1, rồi đếm vé đã báo 201 mà bị mất và ghế bị bán 2 lần
node deploy/test/chaos.mjs kill:pg-book-node1   # như trên nhưng giết hẳn CSDL chính (mất điện); stop:<container> = tắt êm
node deploy/test/chaos.mjs netem:inventory-node1:2000 --hold=30      # inventory máy 1 chậm 2 s trong 30 s (tc netem)
node deploy/test/chaos.mjs netem:node1-booking-service-1:300:10      # lỗi xám: chậm 300 ms + mất 10% gói
node deploy/test/chaos.mjs stop:rabbitmq-node1 --hold=30             # tắt 1 broker trong lúc gửi email -> kiểm email đúng một lần
node deploy/test/chaos.mjs vacuum                # truy vấn 20 s trên bản sao trong lúc CSDL chính UPDATE + VACUUM dồn dập
node deploy/test/chaos.mjs startfail:pg-book-node2                   # bản sao khởi động lỗi 2 lần -> tự sao chép lại
```

`chaos.mjs` ghi mỗi yêu cầu thành 1 trong 3 kết cục (thành công / bị từ chối / chưa rõ) vào `chaos-history.json`, kiểm thêm email đúng một lần (Mailpit = số đơn = số dấu đã gửi) và truy vấn bản sao bị huỷ, rồi thoát mã 1 nếu có vi phạm. Số đo khi cắt mạng máy 1 dưới tải: nhân bản bất đồng bộ mất **14/145** vé đã báo thành công; commit đồng bộ có bảo vệ: xem tài liệu đánh giá kiến trúc, mục "Rà soát lần 3".

Demo bổ trợ lý thuyết Chương 3 (luồng, container): `demo/extra-chuong3/`, chạy với `docker-compose.yml` gốc.

---

## 5. Danh Mục REST API Gateway

| Method | Endpoint | Mô tả | Trạng thái phản hồi |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Kiểm tra trạng thái gateway (kèm `nodeId`) | 200 OK |
| `GET` | `/movies/:showtimeId` | Xem thông tin suất chiếu và danh sách 20 ghế | 200 OK |
| `POST` | `/booking` | Đặt vé thẳng, không qua thanh toán — dùng cho kịch bản demo (Body: `{ showtimeId, seatId \| seatIds[≤6], userName, requestId? }`). Nhiều ghế = một giao dịch (được hết hoặc không ghế nào); gửi lại cùng `requestId` (hoặc header `Idempotency-Key`) nhận lại đúng vé cũ | 201 Created / 409 Conflict |
| `POST` | `/holds` | **Website:** giữ chỗ 1..6 ghế trong 5 phút để thanh toán (Body: `{ showtimeId, seatIds, userName, email, requestId? }`). Trả `holdId`, giá từng ghế, `holdRemainingSeconds`. Suất đang bật phòng chờ thì cần header `X-Queue-Ticket` đã tới lượt | 201 Created / 409 Conflict / 428 phải xếp hàng |
| `POST` | `/holds/:holdId/confirm` | Thanh toán **mô phỏng** (`{ paymentMethod: ewallet \| card \| bank }`) rồi chốt vé. Gọi lại an toàn, không tạo vé hai lần | 201 Created / 410 Gone (hết hạn giữ chỗ) |
| `DELETE` | `/holds/:holdId` | Huỷ giữ chỗ, trả ghế ngay (ghế cũng tự trả khi hết hạn) | 200 OK / 410 Gone (đã thanh toán) |
| `GET` | `/showtimes` | Lịch chiếu các suất chưa bắt đầu (kèm `startsAt`, giá, số ghế trống) | 200 OK |
| `GET` | `/films?page=&pageSize=&q=&genre=&status=now\|soon&sort=hot\|rating\|release\|title` | Danh mục phim (36 phim hư cấu), mặc định **phim hot trước**: độ hot = 60 % mức quan tâm + 40 % tỉ lệ ghế đã bán thật ở các suất sắp chiếu; kèm `hotRank`, `total`, danh sách thể loại. Tìm kiếm không phân biệt dấu | 200 OK |
| `GET` | `/films/:id` | Một phim + mọi suất chưa chiếu + **phim liên quan** (chung thể loại +3, cùng đạo diễn +4, chung diễn viên +2 mỗi người) | 200 / 404 |
| `GET` | `/showtimes/:id/events` | Server-Sent Events: báo `seats` mỗi khi sơ đồ ghế của suất đổi (exchange fanout `seats.changed` trên RabbitMQ 3 nút) | 200 (stream) / 503 khi không nối được RabbitMQ |
| `POST` | `/queue/:showtimeId/join` | Phòng chờ ảo: vào hàng, nhận vé xếp hàng ký HMAC (`suất.epoch.số.hạn.chữ-ký`) | 200 OK |
| `GET` | `/queue/:showtimeId/status` | Vị trí trong hàng (header `X-Queue-Ticket`): còn bao nhiêu người phía trước, đã tới lượt chưa, còn bao giây tới giờ mở bán, suất đã hết ghế chưa (+ suất khác còn ghế) | 200 OK |
| `GET` | `/queue/:showtimeId/events?ticket=` | Server-Sent Events: vị trí trong hàng đẩy mỗi khi hàng dịch chuyển (ít nhất 10 s/lần) | 200 (stream) |
| `GET` | `/metrics` | Số liệu Prometheus của gateway: yêu cầu theo route/mã, histogram độ trễ, bulkhead, breaker, phòng chờ | 200 OK |
| `POST` | `/tickets/lookup` | "Vé của tôi" trên mọi thiết bị: `{ email, code }` (một mã vé của email đó) → mọi vé của email | 200 OK / 404 |
| `GET` | `/booking/:id` | Tra cứu chi tiết vé theo ID | 200 OK / 404 Not Found |
| `POST` | `/dev/reset` | Đưa trạng thái ghế A20 về trống để demo lại | 200 OK |
| `GET` | `/health/deep` | Trạng thái circuit breaker của gateway | 200 OK |
| `GET` | `/admin/status` | Trang quản trị: vai trò CSDL, quyền ghi, RabbitMQ, hàng đợi, hộp thư của cả 3 máy | 200 OK |
| `GET` · `POST` | `/admin/queue` · `/admin/queue/:showtimeId` (`{ active, opensAt?, opensInSeconds? }`) | Xem các hàng chờ đang mở · bật/tắt phòng chờ cho một suất (bật lại = lần mở bán mới, vé xếp hàng cũ hết giá trị) | 200 / 201 |
| `GET` | `/admin/bookings` | Trang quản trị: vé bán gần nhất, doanh thu hôm nay, số vé mỗi máy xử lý | 200 OK |
| `POST` | `/admin/lab/race?n=50&strategy=pessimistic\|optimistic\|both` | Thí nghiệm: N khách cùng giữ 1 ghế, chia đều qua 2 gateway. Trả số người thắng, số bị từ chối, độ trễ p50/p95/max, trạng thái circuit breaker. Ghế được trả lại sau khi đo | 200 OK |
| `POST` | `/admin/lab/eventloop?mode=block\|offload&ms=2000` | Thí nghiệm Chương 3: tính nặng trên event loop hoặc worker thread của một máy, đo độ trễ trả lời của cả 2 máy | 200 OK |
| `GET` | `/admin/lab/runtime` | PID, số luồng nhân, độ trễ event loop, giới hạn cgroups, nhân HĐH của mọi container ở 2 máy | 200 OK |
| `GET` | `/lab/cluster` | Ảnh chụp máy này: Primary/Standby, repmgr, Redis, hàng đợi, circuit, bản sao booking | 200 OK |
| `POST` | `/lab/lock-strategy?mode=optimistic` | Đổi chiến lược khoá của inventory-service lúc đang chạy | 200 OK |
| `GET` | `/lab/runtime`, `/lab/block`, `/lab/offload`, `/lab/slow` | Phục vụ demo bổ trợ Chương 3 (luồng, container) | 200 OK |

> `/admin/*`, `/dev/*` và `/lab/*` cần header `X-Admin-Token` = `ADMIN_TOKEN` (ghi trong `deploy/cluster.env`; chạy `docker-compose.yml` gốc là `dev-admin`). Không đặt `ADMIN_TOKEN` thì các endpoint này bị tắt. Chạy thật: `node deploy/cluster.mjs init <IP1> <IP2> <IP3> --admin-token=<chuỗi bí mật>`. Trang quản trị: mở `/admin` rồi nhập khoá.
