#!/bin/sh
# (Tên file phải chứa "pgbackrest": lệnh backup của pgBackRest kiểm archive_command có gọi tới nó không.)
# archive_command của PostgreSQL: pgbackrest-archive.sh <stanza> <%p>
# Chưa từng sao lưu (chưa có stanza trong kho) -> bỏ qua đoạn WAL này (báo thành công): bản sao lưu đầu tiên chỉ cần WAL
# kể từ lúc nó bắt đầu, còn PostgreSQL không bị dồn WAL chờ một kho chưa tồn tại.
# Đã có stanza -> đẩy qua pgBackRest ở chế độ bất đồng bộ (archive-async): lệnh trả về ngay, tiến trình nền gom và nén.
# Kho trục trặc lâu: hàng đợi vượt archive-push-queue-max thì pgBackRest bỏ bớt WAL (cảnh báo trong log) để ổ đĩa của CSDL
# chính không đầy -> mất khả năng khôi phục về thời điểm trong khoảng đó, nhưng KHÔNG làm dừng việc bán vé.
stanza="$1"; wal="$2"
[ -n "$stanza" ] || exit 0
[ -d "/backup/archive/$stanza" ] || exit 0
exec pgbackrest --stanza="$stanza" archive-push "$wal"
