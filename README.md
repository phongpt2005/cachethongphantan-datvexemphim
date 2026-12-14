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
| **5** | **Fault Tolerance & Partial Failure** | `RabbitMQ` durable queue & `notification-service` | Tắt notification-service giữa chừng, luồng đặt vé vẫn hoàn tất; khi bật lại, worker tự xử lý bù. Sự kiện trùng (at-least-once) bị loại nhờ đánh dấu `SET NX` trên Redis dùng chung 2 máy. |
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

**Xem cụm từ dòng lệnh** (không cần trang quản trị; chạy được trên bất kỳ máy nào trong 3 máy):

```bash
node deploy/clusterctl.mjs status       # từng máy, từng thành phần: sống/chết, Primary/Standby, timeline, cảnh báo kèm cách xử lý
node deploy/clusterctl.mjs roles        # chỉ bảng "ai đang làm gì": ai nhận ghi, bản sao, trọng tài, Redis Master, leader hàng đợi
node deploy/clusterctl.mjs watch        # theo dõi liên tục, đo thời gian gián đoạn thật khi failover (--every=0.5, --log, --for=60)
node deploy/clusterctl.mjs events       # lịch sử đổi CSDL chính từ cả 2 pg-router
node deploy/clusterctl.mjs doctor       # kiểm máy: RAM cho Docker, cổng bị chiếm, đồng hồ lệch, luật cô lập sót lại
```

Thêm `--json` để script khác đọc. Mã thoát: 0 khoẻ · 1 suy giảm · 2 nguy hiểm · 3 thiếu `cluster.env`. Trên Windows gõ gọn được: `deploy\clusterctl status`.

Lệnh hỗ trợ: `node demo/00-preflight.mjs` (kiểm tra cụm) · `node deploy/cluster.mjs failback` (đưa CSDL chính về Máy 1) · `node deploy/cluster.mjs isolate` (cắt mạng Máy 1, Enter để nối lại; `heal` nếu lỡ tắt).

Demo bổ trợ lý thuyết Chương 3 (luồng, container): `demo/extra-chuong3/`, chạy với `docker-compose.yml` gốc.

---

## 5. Danh Mục REST API Gateway

| Method | Endpoint | Mô tả | Trạng thái phản hồi |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Kiểm tra trạng thái gateway (kèm `nodeId`) | 200 OK |
| `GET` | `/movies/:showtimeId` | Xem thông tin suất chiếu và danh sách 20 ghế | 200 OK |
| `POST` | `/booking` | Đặt vé thẳng, không qua thanh toán — dùng cho kịch bản demo (Body: `{ showtimeId, seatId \| seatIds[≤6], userName, requestId? }`). Nhiều ghế = một giao dịch (được hết hoặc không ghế nào); gửi lại cùng `requestId` (hoặc header `Idempotency-Key`) nhận lại đúng vé cũ | 201 Created / 409 Conflict |
| `POST` | `/holds` | **Website:** giữ chỗ 1..6 ghế trong 5 phút để thanh toán (Body: `{ showtimeId, seatIds, userName, email, requestId? }`). Trả `holdId`, giá từng ghế, `holdRemainingSeconds` | 201 Created / 409 Conflict |
| `POST` | `/holds/:holdId/confirm` | Thanh toán **mô phỏng** (`{ paymentMethod: ewallet \| card \| bank }`) rồi chốt vé. Gọi lại an toàn, không tạo vé hai lần | 201 Created / 410 Gone (hết hạn giữ chỗ) |
| `DELETE` | `/holds/:holdId` | Huỷ giữ chỗ, trả ghế ngay (ghế cũng tự trả khi hết hạn) | 200 OK / 410 Gone (đã thanh toán) |
| `GET` | `/showtimes` | Lịch chiếu các suất chưa bắt đầu (kèm `startsAt`, giá, số ghế trống) | 200 OK |
| `GET` | `/showtimes/:id/events` | Server-Sent Events: báo `seats` mỗi khi sơ đồ ghế của suất đổi (Redis pub/sub) | 200 (stream) / 503 khi không có Redis |
| `POST` | `/tickets/lookup` | "Vé của tôi" trên mọi thiết bị: `{ email, code }` (một mã vé của email đó) → mọi vé của email | 200 OK / 404 |
| `GET` | `/booking/:id` | Tra cứu chi tiết vé theo ID | 200 OK / 404 Not Found |
| `POST` | `/dev/reset` | Đưa trạng thái ghế A20 về trống để demo lại | 200 OK |
| `GET` | `/health/deep` | Trạng thái circuit breaker của gateway | 200 OK |
| `GET` | `/admin/status` | Trang quản trị: vai trò CSDL, quyền ghi, RabbitMQ, hàng đợi, hộp thư của cả 3 máy | 200 OK |
| `GET` | `/admin/bookings` | Trang quản trị: vé bán gần nhất, doanh thu hôm nay, số vé mỗi máy xử lý | 200 OK |
| `POST` | `/admin/lab/race?n=50&strategy=pessimistic\|optimistic\|both` | Thí nghiệm: N khách cùng giữ 1 ghế, chia đều qua 2 gateway. Trả số người thắng, số bị từ chối, độ trễ p50/p95/max, trạng thái circuit breaker. Ghế được trả lại sau khi đo | 200 OK |
| `POST` | `/admin/lab/eventloop?mode=block\|offload&ms=2000` | Thí nghiệm Chương 3: tính nặng trên event loop hoặc worker thread của một máy, đo độ trễ trả lời của cả 2 máy | 200 OK |
| `GET` | `/admin/lab/runtime` | PID, số luồng nhân, độ trễ event loop, giới hạn cgroups, nhân HĐH của mọi container ở 2 máy | 200 OK |
| `GET` | `/lab/cluster` | Ảnh chụp máy này: Primary/Standby, repmgr, Redis, hàng đợi, circuit, bản sao booking | 200 OK |
| `POST` | `/lab/lock-strategy?mode=optimistic` | Đổi chiến lược khoá của inventory-service lúc đang chạy | 200 OK |
| `GET` | `/lab/runtime`, `/lab/block`, `/lab/offload`, `/lab/slow` | Phục vụ demo bổ trợ Chương 3 (luồng, container) | 200 OK |

> `/admin/*`, `/dev/*` và `/lab/*` cần header `X-Admin-Token` = `ADMIN_TOKEN` (ghi trong `deploy/cluster.env`; chạy `docker-compose.yml` gốc là `dev-admin`). Không đặt `ADMIN_TOKEN` thì các endpoint này bị tắt. Chạy thật: `node deploy/cluster.mjs init <IP1> <IP2> <IP3> --admin-token=<chuỗi bí mật>`. Trang quản trị: mở `/admin` rồi nhập khoá.
