#!/bin/bash
# Diễn tập khôi phục (chạy trong một container TẠM, không đụng cụm đang chạy):
#   restore-drill.sh <stanza> [thời điểm]   ví dụ: restore-drill.sh booking "2026-12-15 10:30:00+07"
# Khôi phục bản sao lưu mới nhất (+ WAL tới thời điểm chỉ định, hoặc tới hết WAL đã lưu) vào thư mục trống, khởi động
# PostgreSQL độc lập, đếm số dòng các bảng chính rồi in một dòng JSON kết quả. Container bị xoá sau khi chạy.
set -euo pipefail
stanza="$1"; target="${2:-}"
db=$([ "$stanza" = booking ] && echo booking_db || echo inventory_db)
export PGDATA=/tmp/restore
log() { echo "[restore-drill] $*" >&2; }
mkdir -p /etc/pgbackrest "$PGDATA" /var/spool/pgbackrest /var/log/pgbackrest
chown -R postgres:postgres "$PGDATA" /var/spool/pgbackrest /var/log/pgbackrest
chmod 700 "$PGDATA"
cat > /etc/pgbackrest/pgbackrest.conf <<CONF
[global]
repo1-path=/backup
log-level-console=warn
log-level-file=off
[$stanza]
pg1-path=$PGDATA
CONF

t0=$(date +%s.%N)
args=(--stanza="$stanza" restore --delta)
if [ -n "$target" ]; then args+=(--type=time "--target=$target" --target-action=promote); else args+=(--type=default); fi
log "khôi phục stanza=$stanza ${target:+tới $target}"
gosu postgres pgbackrest "${args[@]}"
t1=$(date +%s.%N)

# Chạy độc lập: không repmgr, không nhân bản đồng bộ (cấu hình ALTER SYSTEM khôi phục kèm theo sẽ bị ghi đè), không lưu WAL
gosu postgres /usr/lib/postgresql/15/bin/postgres -D "$PGDATA" -c listen_addresses= -c shared_preload_libraries= \
  -c synchronous_standby_names= -c archive_mode=off -c hba_file="$PGDATA/pg_hba.conf" -c port=5432 >/tmp/pg.log 2>&1 &
for i in $(seq 1 120); do
  if gosu postgres psql -qAt -d postgres -c 'select not pg_is_in_recovery()' 2>/dev/null | grep -q t; then break; fi
  sleep 1
done
if ! gosu postgres psql -qAt -d postgres -c 'select not pg_is_in_recovery()' 2>/dev/null | grep -q t; then
  log "PostgreSQL khôi phục không lên được:"; tail -20 /tmp/pg.log >&2; exit 1
fi
t2=$(date +%s.%N)

q() { gosu postgres psql -qAt -d "$db" -c "$1"; }
if [ "$stanza" = booking ]; then
  counts=$(q "select json_build_object('bookings_confirmed',(select count(*) from bookings where status='CONFIRMED'),'bookings',(select count(*) from bookings),'outbox',(select count(*) from outbox_events),'last_booking_at',(select max(created_at) from bookings))")
else
  counts=$(q "select json_build_object('seats_booked',(select count(*) from seats where status='booked'),'seats',(select count(*) from seats),'showtimes',(select count(*) from showtimes))")
fi
recovered_to=$(grep -oE 'last completed transaction was at log time [^"]+' /tmp/pg.log | tail -1 | sed 's/.*log time //' || true)
printf '{"stanza":"%s","target":"%s","restoreSeconds":%.1f,"startSeconds":%.1f,"recoveredTo":"%s","counts":%s}\n' \
  "$stanza" "$target" "$(awk "BEGIN{print $t1-$t0}")" "$(awk "BEGIN{print $t2-$t1}")" "$recovered_to" "$counts"
gosu postgres /usr/lib/postgresql/15/bin/pg_ctl -D "$PGDATA" -m fast stop >/dev/null 2>&1 || true
