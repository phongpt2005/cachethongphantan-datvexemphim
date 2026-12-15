#!/bin/bash
# ==============================================================================
# Entrypoint cho một nút trong cụm PostgreSQL + repmgr.
#
#   NODE_ROLE=data     nút dữ liệu. Lần đầu: INITIAL_ROLE=primary -> initdb;
#                      INITIAL_ROLE=standby -> clone từ Primary hiện tại.
#                      Khởi động lại sau failover: thấy đã có Primary khác
#                      -> tự pg_rewind và quay lại làm Standby (chống 2 Primary).
#                      Đang chạy làm Primary mà thấy nút khác là Primary với timeline
#                      cao hơn (mình từng bị cô lập) -> tự dừng để khởi động lại làm Standby.
#   NODE_ROLE=witness  trọng tài bỏ phiếu (Node 3): không chứa dữ liệu nghiệp vụ,
#                      giúp Standby phân biệt "Primary chết" với "đứt mạng".
#
# Quy tắc thăng cấp (repmgrd): Standby chỉ lên Primary khi thấy ĐA SỐ nút (2/3) và
# không nút nào còn thấy Primary cũ (primary_visibility_consensus).
#
# Biến môi trường: NODE_ID, NODE_NAME, LOCATION, PRIORITY,
#   ADVERTISE_HOST/ADVERTISE_PORT (địa chỉ các máy khác dùng để gọi nút này),
#   PEERS="host:port,host:port" (các nút dữ liệu khác), POSTGRES_PASSWORD, REPMGR_PASSWORD
# ==============================================================================
set -euo pipefail

: "${NODE_ROLE:=data}" "${INITIAL_ROLE:=standby}" "${PRIORITY:=100}" "${LOCATION:=lan}"
: "${REPMGR_PASSWORD:=repmgr_pass_2026}" "${PEERS:=}"
export PGDATA="${PGDATA:-/var/lib/postgresql/data}"
CONF=/etc/repmgr.conf
BIN=/usr/lib/postgresql/15/bin
# hot_standby_feedback: Primary giữ lại phiên bản dòng mà truy vấn đọc trên Standby còn dùng -> giờ mở bán
#   (ghế cập nhật dồn dập + VACUUM) Standby không huỷ truy vấn đọc ("conflict with recovery").
# max_standby_streaming_delay=5s: xung đột còn lại thì Standby chỉ hoãn phát lại WAL tối đa 5 s (mặc định 30 s
#   -> sơ đồ ghế đọc ở máy 2 có thể cũ tới 30 s).
# wal_keep_size: Primary giữ tối thiểu chừng này WAL cho Standby vắng mặt (laptop máy 2 ngủ) bắt kịp khi quay lại;
#   vắng lâu hơn nữa thì standby_gap_watch bên dưới tự sao chép lại.
PG_OPTS=(-c shared_preload_libraries=repmgr -c wal_level=replica -c wal_log_hints=on
         -c max_wal_senders=10 -c max_replication_slots=10 -c hot_standby=on
         -c hot_standby_feedback=on -c max_standby_streaming_delay=5s
         -c wal_keep_size=${WAL_KEEP_SIZE:-1GB} -c listen_addresses=* -c hba_file=/etc/postgresql/pg_hba.conf
         -c wal_receiver_status_interval=1s)
# wal_receiver_status_interval=1s: bản sao báo vị trí đã nhận mỗi giây -> sync_guard biết bản sao còn sống hay không
#   trong ~5 s (mặc định 10 s; còn trạng thái "streaming" thì treo tới wal_sender_timeout 60 s khi bị cắt mạng).

# Sao lưu (pgBackRest): nút dữ liệu có BACKUP_STANZA thì lưu WAL liên tục vào kho /backup (volume moviebook-backup).
# Chỉ CSDL chính thực sự lưu (archive_mode=on bỏ qua trên bản sao); sau failover nút mới lên tự lưu tiếp vào cùng stanza
# vì hai nút có cùng system identifier (bản sao được clone từ nút chính). archive_timeout=60s: ít giao dịch thì vẫn chốt
# WAL mỗi phút -> khôi phục từ sao lưu mất tối đa ~1 phút dữ liệu (RPO của sao lưu; nhân bản đồng bộ thì RPO = 0).
if [ -n "${BACKUP_STANZA:-}" ] && [ -d /backup ]; then
  mkdir -p /etc/pgbackrest /var/spool/pgbackrest /var/log/pgbackrest
  chown postgres:postgres /backup /var/spool/pgbackrest /var/log/pgbackrest 2>/dev/null || true
  cat > /etc/pgbackrest/pgbackrest.conf <<CONF
[global]
repo1-path=/backup
repo1-retention-full=2
start-fast=y
compress-type=lz4
archive-async=y
spool-path=/var/spool/pgbackrest
archive-push-queue-max=512MiB
log-level-console=info
log-level-file=warn
[${BACKUP_STANZA}]
pg1-path=${PGDATA}
pg1-port=5432
pg1-socket-path=/var/run/postgresql
CONF
  PG_OPTS+=(-c archive_mode=on -c archive_timeout=60s -c "archive_command=/usr/local/bin/pgbackrest-archive.sh ${BACKUP_STANZA} %p")
fi

log() { echo "[cluster:${NODE_NAME}] $*" >&2; }
as_pg() { gosu postgres "$@"; }
peer_conninfo() { echo "host=${1%%:*} port=${1##*:} user=repmgr dbname=repmgr password=${REPMGR_PASSWORD} connect_timeout=2"; }

# Trả về host:port của nút đang là PRIMARY trong PEERS (rỗng nếu không thấy)
find_peer_primary() {
  local p
  IFS=',' read -ra list <<< "$PEERS"
  for p in "${list[@]}"; do
    [ -z "$p" ] && continue
    if [ "$(psql "$(peer_conninfo "$p")" -tAc 'select not pg_is_in_recovery()' 2>/dev/null)" = "t" ]; then
      echo "$p"; return 0
    fi
  done
  return 1
}

wait_peer_primary() {
  local p
  until p=$(find_peer_primary); do log "chờ Primary trong [$PEERS]..."; sleep 2; done
  echo "$p"
}

write_repmgr_conf() {
  cat > "$CONF" <<EOF
node_id=${NODE_ID}
node_name='${NODE_NAME}'
conninfo='host=${ADVERTISE_HOST} port=${ADVERTISE_PORT} user=repmgr dbname=repmgr password=${REPMGR_PASSWORD} connect_timeout=2 application_name=${NODE_NAME}'
data_directory='${PGDATA}'
pg_bindir='${BIN}'
location='${LOCATION}'
priority=${PRIORITY}
failover='automatic'
primary_visibility_consensus=true
promote_command='/tmp/promote_guard.sh && /usr/bin/repmgr standby promote -f ${CONF} --log-to-file'
follow_command='/usr/bin/repmgr standby follow -f ${CONF} --log-to-file --upstream-node-id=%n'
monitor_interval_secs=2
reconnect_attempts=3
reconnect_interval=2
connection_check_type='ping'
# Sau một lần bầu chọn bị huỷ, repmgrd đứng ở "degraded monitoring" và không bầu lại nữa.
# Cho nó thoát sau 20 s để vòng giám sát bên dưới khởi động lại -> đánh giá lại từ đầu.
degraded_monitoring_timeout=20
log_level='INFO'
EOF
  chown postgres:postgres "$CONF"
}

# CHỐT CHẶN THĂNG CẤP (repmgrd gọi trước "standby promote"). Commit đồng bộ có bảo vệ hạ về BẤT ĐỒNG BỘ khi bản sao
# vắng mặt >= SYNC_DEGRADE_S giây mà Primary vẫn thấy trọng tài. Từ lúc đó Primary ghi những thứ bản sao KHÔNG có ->
# nếu sau đó Primary mất và bản sao này lên thay, mọi lần ghi kể từ lúc hạ cấp biến mất (gặp thật: bản sao hỏng sau
# failback không nhận WAL suốt 2 phút, rồi cô lập máy 1 -> bản sao hỏng được bầu -> 132 ghế đã bán trở lại "trống").
# Quy tắc: bản sao chỉ được tự thăng cấp nếu nó còn nhận WAL tới lúc mất liên lạc với Primary (lệch < SYNC_DEGRADE_S
# giây) -> Primary không thể đã hạ về bất đồng bộ mà thiếu nó. Ngược lại: thà cụm tạm chưa ghi được (chờ máy kia quay
# lại / người vận hành quyết) còn hơn bán lại ghế đã bán. Ghi đè có chủ đích: touch /tmp/allow_unsafe_promote.
write_promote_guard() {
  cat > /tmp/promote_guard.sh <<GUARD_EOF
#!/bin/bash
[ -f /tmp/allow_unsafe_promote ] && { echo "cho phép thăng cấp (ghi đè thủ công)" > /tmp/promote_note; exit 0; }
ls=\$(cat /tmp/last_streaming 2>/dev/null || echo 0)
ps=\$(cat /tmp/last_primary_seen 2>/dev/null || echo 0)
if [ "\$ls" = 0 ] || [ \$((ps - ls)) -ge ${SYNC_DEGRADE_S:-6} ]; then
  echo "TỪ CHỐI tự thăng cấp: lần cuối nhận WAL \$([ "\$ls" = 0 ] && echo 'chưa từng (từ lúc khởi động)' || date -d @\$ls +%T), Primary còn sống tới \$([ "\$ps" = 0 ] && echo '?' || date -d @\$ps +%T) -> Primary có thể đã ghi bất đồng bộ những gì bản sao này không có" > /tmp/promote_note
  exit 1
fi
echo "cho phép thăng cấp: nhận WAL tới \$(date -d @\$ls +%T), mất Primary lúc \$(date -d @\$ps +%T)" > /tmp/promote_note
exit 0
GUARD_EOF
  chmod 755 /tmp/promote_guard.sh
  rm -f /tmp/last_streaming /tmp/last_primary_seen /tmp/promote_note
}

# Bản sao ghi lại mỗi giây: lần cuối còn nhận WAL (báo về trong 5 s, cùng ngưỡng với sync_guard) và lần cuối còn
# liên lạc được Primary. Hai mốc này là căn cứ của chốt chặn thăng cấp ở trên.
standby_sync_track() {
  local n=0
  while sleep 1; do
    [ -f /tmp/promote_note ] && { log "chốt chặn thăng cấp: $(cat /tmp/promote_note)"; rm -f /tmp/promote_note; }
    [ "$(psql -h 127.0.0.1 -U postgres -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = "t" ] || continue
    if [ "$(psql -h 127.0.0.1 -U postgres -tAc "select count(*) from pg_stat_wal_receiver where status = 'streaming' and now() - last_msg_receipt_time < interval '5 seconds'" 2>/dev/null)" = "1" ]; then
      date +%s > /tmp/last_streaming; date +%s > /tmp/last_primary_seen
    elif [ $((n++ % 2)) = 0 ] && find_peer_primary > /dev/null; then
      date +%s > /tmp/last_primary_seen
    fi
  done
}

# Script initdb: tạo user/db cho repmgr (chỉ chạy khi thư mục dữ liệu còn trống)
write_initdb_script() {
  mkdir -p /docker-entrypoint-initdb.d
  cat > /docker-entrypoint-initdb.d/10-repmgr.sh <<EOF
#!/bin/bash
set -e
psql -v ON_ERROR_STOP=1 -U postgres <<SQL
CREATE ROLE repmgr WITH SUPERUSER REPLICATION LOGIN PASSWORD '${REPMGR_PASSWORD}';
CREATE DATABASE repmgr OWNER repmgr;
SQL
EOF
}

PG_PID=""
start_postgres() {
  if [ -s "$PGDATA/PG_VERSION" ]; then
    # Gọi gosu trực tiếp (không qua hàm) để $! là PID của chính postgres -> tín hiệu dừng tới đúng nơi
    gosu postgres postgres "${PG_OPTS[@]}" &
  else
    write_initdb_script
    docker-entrypoint.sh postgres "${PG_OPTS[@]}" &
  fi
  PG_PID=$!
  until pg_isready -h 127.0.0.1 -q; do
    if ! kill -0 "$PG_PID" 2>/dev/null; then
      log "PostgreSQL thoát khi khởi động"
      # Bản sao không khởi động được 2 lần liên tiếp = dữ liệu tại chỗ hỏng hẳn, thử lại y hệt chỉ lặp vô hạn.
      # Gặp thật sau failback: pg_rewind báo thành công nhưng PostgreSQL dừng với "requested timeline 3 does not
      # contain minimum recovery point … on timeline 1". Đánh dấu .reclone để lần sau sao chép lại từ Primary.
      if [ -f "$PGDATA/standby.signal" ]; then
        local n=$(( $(cat "$PGDATA/.startfail" 2>/dev/null || echo 0) + 1 ))
        echo "$n" > "$PGDATA/.startfail"
        [ "$n" -ge 2 ] && { touch "$PGDATA/.reclone"; log "bản sao khởi động lỗi $n lần liên tiếp -> lần sau sao chép lại toàn bộ"; }
      fi
      exit 1
    fi
    sleep 1
  done
  rm -f "$PGDATA/.startfail"
}

clone_from() {
  local src=$1
  log "CLONE dữ liệu từ Primary $src (repmgr standby clone)"
  # Xoá sạch CẢ file ẩn (vd. dấu .reclone): "rm -rf $PGDATA/*" bỏ sót chúng -> repmgr từ chối vì thư mục
  # "không rỗng" và container khởi động lại mãi (gặp thật khi thử bản sao tụt quá xa)
  mkdir -p "$PGDATA" && find "${PGDATA:?}" -mindepth 1 -delete && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
  PGPASSWORD="$REPMGR_PASSWORD" as_pg repmgr -h "${src%%:*}" -p "${src##*:}" -U repmgr -d repmgr -f "$CONF" \
    standby clone --fast-checkpoint
}

# Nguồn WAL của bản sao, LUÔN kèm application_name = tên nút: commit đồng bộ "ANY 1 (tên…)" chỉ nhận xác nhận
# từ bản sao đúng tên. "pg_rewind -R" và repmgr tự ghi primary_conninfo KHÔNG có tên (bản sao hiện là
# "walreceiver") -> gặp thật sau failback: bản sao không được tính, commit đồng bộ phải hạ về bất đồng bộ.
set_primary_conninfo() {
  local src=$1
  sed -i '/^primary_conninfo/d' "$PGDATA/postgresql.auto.conf"
  echo "primary_conninfo = 'host=${src%%:*} port=${src##*:} user=repmgr application_name=''${NODE_NAME}'' password=${REPMGR_PASSWORD} connect_timeout=2'" >> "$PGDATA/postgresql.auto.conf"
}

# Nút từng là Primary nhưng cụm đã có Primary mới -> tua lại WAL rồi theo Primary mới
rejoin_as_standby() {
  local src=$1
  log "ĐÃ CÓ PRIMARY MỚI tại $src -> không được làm Primary nữa (fencing). Tua lại bằng pg_rewind..."
  # Đảm bảo thư mục dữ liệu ở trạng thái tắt sạch (cần cho pg_rewind nếu container bị kill)
  as_pg "$BIN/postgres" --single -D "$PGDATA" -c shared_preload_libraries= -c wal_log_hints=on -c wal_keep_size=256MB postgres < /dev/null > /dev/null 2>&1 || true
  # Primary vừa thăng cấp chỉ ghi timeline mới vào pg_control ở checkpoint kế tiếp. pg_rewind đọc pg_control của
  # nguồn -> thiếu CHECKPOINT nó báo "same timeline, no rewind required" và để lại bản sao lệch nhánh, không bao giờ
  # nhận được WAL (gặp thật sau failback: "requested starting point … is not in this server's history").
  psql "$(peer_conninfo "$src")" -qc 'CHECKPOINT' >/dev/null 2>&1 || true
  if ! as_pg "$BIN/pg_rewind" -D "$PGDATA" -R --source-server="$(peer_conninfo "$src")"; then
    log "pg_rewind thất bại -> sao chép lại toàn bộ"
    clone_from "$src"
  fi
  set_primary_conninfo "$src"
}

# Timeline hiện hành: Primary đọc từ tên file WAL đang ghi (đổi NGAY khi thăng cấp, còn
# pg_control_checkpoint() chỉ cập nhật sau checkpoint kế tiếp); Standby đọc từ checkpoint.
TL_SQL="select case when pg_is_in_recovery() then (select timeline_id from pg_control_checkpoint()) else ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int end"
my_timeline() { psql -h 127.0.0.1 -U postgres -tAc "$TL_SQL" 2>/dev/null; }

# Fencing: nếu mình là Primary nhưng có Primary khác timeline cao hơn (được bầu khi mình bị
# cô lập) thì dừng PostgreSQL -> container khởi động lại -> rejoin_as_standby (pg_rewind).
fencing_watchdog() {
  local p mine theirs
  while sleep 3; do
    [ "$(psql -h 127.0.0.1 -U postgres -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = "f" ] || continue
    mine=$(my_timeline)
    IFS=',' read -ra list <<< "$PEERS"
    for p in "${list[@]}"; do
      [ -z "$p" ] && continue
      theirs=$(psql "$(peer_conninfo "$p")" -tAc "select tl from ($TL_SQL) t(tl) where not pg_is_in_recovery()" 2>/dev/null || true)
      if [ -n "$theirs" ] && [ -n "$mine" ] && [ "$theirs" -gt "$mine" ]; then
        log "PHÁT HIỆN PRIMARY MỚI $p (timeline $theirs > $mine) -> tự hạ cấp, khởi động lại làm STANDBY"
        kill -INT "$PG_PID" 2>/dev/null || true
        return
      fi
    done
  done
}

# Bản sao tụt quá xa: đoạn WAL nó cần đã bị Primary xoá -> nó thử lại mãi mà không bao giờ bắt kịp, cụm âm thầm
# chạy với đúng MỘT bản dữ liệu. Phát hiện: không streaming liên tục 60 s, Primary vẫn liên lạc được, và vị trí WAL
# bản sao cần nằm TRƯỚC đoạn WAL cũ nhất Primary còn giữ -> đánh dấu .reclone, dừng PostgreSQL; container khởi
# động lại và sao chép lại toàn bộ từ Primary.
wal_gap() {  # $1 = host:port của Primary; trả 0 nếu Primary không còn đoạn WAL bản sao cần
  local lsn need oldest
  lsn=$(psql -h 127.0.0.1 -U postgres -tAc "select pg_last_wal_replay_lsn()" 2>/dev/null) || return 1
  [ -n "$lsn" ] || return 1
  # LSN X/Y -> phần sau timeline của tên đoạn WAL: %08X (X) %08X (Y / 16 MB)
  need=$(printf '%08X%08X' "0x${lsn%%/*}" "$(( 0x${lsn##*/} / 0x1000000 ))")
  oldest=$(psql "$(peer_conninfo "$1")" -tAc "select min(substr(name, 9, 16)) from pg_ls_waldir() where name ~ '^[0-9A-F]{24}\$'" 2>/dev/null) || return 1
  [ -n "$oldest" ] && [[ "$need" < "$oldest" ]]
}

standby_gap_watch() {
  local idle=0 primary
  while sleep 15; do
    [ "$(psql -h 127.0.0.1 -U postgres -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = "t" ] || { idle=0; continue; }
    if [ "$(psql -h 127.0.0.1 -U postgres -tAc "select count(*) from pg_stat_wal_receiver where status = 'streaming'" 2>/dev/null)" = "1" ]; then
      idle=0; continue
    fi
    idle=$((idle + 1))
    [ "$idle" -ge 4 ] || continue
    primary=$(find_peer_primary) || continue
    local why="" mine theirs
    if wal_gap "$primary"; then why="Primary $primary đã xoá đoạn WAL cần thiết"
    else
      # Lệch nhánh: bản sao còn ở timeline cũ trong khi Primary đã sang timeline mới và không gửi WAL được cho nó
      mine=$(my_timeline); theirs=$(psql "$(peer_conninfo "$primary")" -tAc "select tl from ($TL_SQL) t(tl)" 2>/dev/null || true)
      [ -n "$mine" ] && [ -n "$theirs" ] && [ "$theirs" -gt "$mine" ] && why="lệch nhánh (mình timeline $mine, Primary $primary timeline $theirs)"
    fi
    if [ -n "$why" ]; then
      log "STANDBY không nhận được WAL $((idle * 15)) s và $why -> sao chép lại toàn bộ"
      touch "$PGDATA/.reclone"
      kill -INT "$PG_PID" 2>/dev/null || true
      return
    fi
  done
}

# ------------------------------------------------------------------------------------------------------------
# COMMIT ĐỒNG BỘ CÓ BẢO VỆ (giống synchronous_mode của Patroni, bản không "strict"):
#   - Bản sao còn sống và đã bắt kịp (state = streaming, báo về trong 5 s)  -> synchronous_standby_names = ANY 1 (...)
#     Primary chỉ báo COMMIT xong khi bản sao đã ghi WAL xuống đĩa. Primary bị CÔ LẬP không còn ai xác nhận nên
#     không báo thành công được lệnh ghi nào -> không còn "vé đã trả 201 rồi biến mất sau pg_rewind" (RPO = 0).
#   - Bản sao mất quá SYNC_DEGRADE_S giây VÀ mình vẫn thấy trọng tài (tức bản sao chết thật, không phải mình bị cô lập)
#     -> chuyển về bất đồng bộ để vẫn bán vé được với một bản dữ liệu. Không thấy trọng tài -> giữ nguyên đồng bộ:
#     thà ngừng ghi còn hơn ghi vào dữ liệu sắp bị tua lại.
#   - Bản sao quay lại và bắt kịp -> bật đồng bộ lại.
# Bật/tắt khi demo (so sánh mất vé): ghi on|off vào /tmp/sync_mode trong container (cluster.mjs sync on|off).
# Giá phải trả: mỗi COMMIT thêm một vòng mạng tới bản sao; bản sao chết thì lệnh ghi khựng tối đa SYNC_DEGRADE_S giây.
# Lưu ý: KHÔNG dùng statement_timeout để "chữa" lệnh treo: huỷ (cancel) một COMMIT đang chờ bản sao làm PostgreSQL
#   trả THÀNH CÔNG cho client kèm cảnh báo "committed locally" -> mất đúng tính chất cần giữ.
# ------------------------------------------------------------------------------------------------------------
SYNC_DEGRADE_S=${SYNC_DEGRADE_S:-6}
witness_ok() { [ -z "${WITNESS:-}" ] && return 0; psql "$(peer_conninfo "$WITNESS")" -tAc 'select 1' >/dev/null 2>&1; }
# Tài khoản CSDL riêng cho từng dịch vụ (thay cho siêu người dùng postgres/postgres). APP_ROLES = "chủ:mật_khẩu khác:mật_khẩu";
# vai trò đầu làm chủ CSDL ${POSTGRES_DB} và mọi bảng; vai trò sau chỉ được CONNECT, quyền trên bảng do migration cấp.
# Chạy trên Primary (vai trò nhân bản sang Standby theo WAL), idempotent: cụm cũ (bảng do postgres sở hữu) cũng chuyển được.
ensure_app_roles() {
  [ -n "${APP_ROLES:-}" ] || return 0
  local owner="" spec name pw sql=""
  for spec in $APP_ROLES; do
    name=${spec%%:*}; pw=${spec#*:}
    [ -z "$owner" ] && owner=$name
    sql+="DO \$\$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$name') THEN CREATE ROLE $name LOGIN PASSWORD '$pw';
      ELSE ALTER ROLE $name LOGIN PASSWORD '$pw'; END IF; END \$\$;
    GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO $name;
    GRANT pg_monitor TO $name;
    "
  done
  sql+="REVOKE CONNECT ON DATABASE ${POSTGRES_DB} FROM PUBLIC;
    ALTER DATABASE ${POSTGRES_DB} OWNER TO $owner;"
  psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -qc "$sql" >/dev/null 2>&1 || return 1
  psql -h 127.0.0.1 -U postgres -d "${POSTGRES_DB}" -v ON_ERROR_STOP=1 -q >/dev/null 2>&1 <<SQL || return 1
ALTER SCHEMA public OWNER TO $owner;
DO \$\$ DECLARE r record; BEGIN
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) <> '$owner' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO $owner', r.relname);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notify_app') AND to_regclass('public.email_deliveries') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA public TO notify_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.email_deliveries TO notify_app;
  END IF;
END \$\$;
GRANT USAGE ON SCHEMA public TO PUBLIC;
SQL
  [ -f /tmp/app_roles_logged ] || { log "tài khoản dịch vụ sẵn sàng: $(for spec in $APP_ROLES; do printf '%s ' "${spec%%:*}"; done)(chủ CSDL ${POSTGRES_DB}: $owner)"; touch /tmp/app_roles_logged; }
}

sync_guard() {
  local lost=0 mode alive cur want names roles_done=0
  while sleep 1; do
    [ "$(psql -h 127.0.0.1 -U postgres -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = "f" ] || { lost=0; continue; }
    # Lần đầu làm Primary (khởi động hoặc vừa được bầu) -> bảo đảm tài khoản dịch vụ; lặp lại mỗi 30 s để cấp quyền
    # trên bảng do migration tạo sau (email_deliveries) cho notify_app.
    if [ "$roles_done" -le 0 ]; then ensure_app_roles && roles_done=30; else roles_done=$((roles_done - 1)); fi
    mode=$(cat /tmp/sync_mode 2>/dev/null || echo "${SYNC_COMMIT:-on}")
    cur=$(psql -h 127.0.0.1 -U postgres -tAc 'show synchronous_standby_names' 2>/dev/null) || continue
    if [ "$mode" != "on" ]; then
      want=""
    else
      # Chỉ đếm bản sao mang ĐÚNG tên nằm trong danh sách đồng bộ. Gặp thật: sau failback, repmgr nối lại bản sao
      # với application_name=walreceiver; nếu đếm mọi bản sao đang streaming thì vòng này tưởng "có bản sao" nên giữ
      # đồng bộ, trong khi không bản sao nào khớp tên -> mọi COMMIT treo ở SyncRep mãi.
      names=$(psql -h 127.0.0.1 -U postgres -d repmgr -tAc "select string_agg(quote_ident(node_name), ',' order by node_id) from repmgr.nodes where type <> 'witness' and node_name <> '${NODE_NAME}'" 2>/dev/null) || continue   # tên mình không bao giờ xác nhận được
      alive=$(psql -h 127.0.0.1 -U postgres -d repmgr -tAc "select count(*) from pg_stat_replication r where r.state = 'streaming' and now() - coalesce(r.reply_time, '-infinity') < interval '5 seconds' and r.application_name in (select node_name from repmgr.nodes where type <> 'witness' and node_name <> '${NODE_NAME}')" 2>/dev/null) || continue
      if [ "${alive:-0}" -ge 1 ] && [ -n "$names" ]; then
        lost=0
        want="ANY 1 ($names)"
      else
        lost=$((lost + 1))
        [ -n "$cur" ] || continue                    # đang bất đồng bộ sẵn
        [ "$lost" -ge "$SYNC_DEGRADE_S" ] || continue
        if ! witness_ok; then
          [ "$lost" = "$SYNC_DEGRADE_S" ] && log "mất bản sao VÀ mất trọng tài -> có thể chính mình bị cô lập: GIỮ commit đồng bộ (lệnh ghi chờ, không báo thành công)"
          continue
        fi
        want=""
      fi
    fi
    if [ "$cur" != "$want" ]; then
      psql -h 127.0.0.1 -U postgres -qc "ALTER SYSTEM SET synchronous_standby_names = '$want'" -c 'select pg_reload_conf()' >/dev/null 2>&1 &&
        log "commit đồng bộ: '${cur}' -> '${want}'$([ -z "$want" ] && [ "$mode" = on ] && echo " (bản sao mất ${lost} s, vẫn thấy trọng tài: bán tiếp với 1 bản dữ liệu)")"
    fi
  done
}

shutdown() {
  log "nhận tín hiệu dừng"
  [ -n "${REPMGRD_PID:-}" ] && kill "$REPMGRD_PID" 2>/dev/null || true
  [ -n "$PG_PID" ] && kill -INT "$PG_PID" 2>/dev/null || true
  wait "$PG_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
write_repmgr_conf
write_promote_guard

if [ "$NODE_ROLE" = "witness" ]; then
  start_postgres
  primary=$(wait_peer_primary)
  log "đăng ký WITNESS với Primary $primary"
  until PGPASSWORD="$REPMGR_PASSWORD" as_pg repmgr -f "$CONF" witness register           -h "${primary%%:*}" -p "${primary##*:}" -U repmgr -d repmgr --force; do
    sleep 2; primary=$(wait_peer_primary)
  done
else
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    if [ "$INITIAL_ROLE" = "primary" ] && ! find_peer_primary > /dev/null; then
      log "khởi tạo PRIMARY mới"
    else
      clone_from "$(wait_peer_primary)"
    fi
  elif [ -f "$PGDATA/.reclone" ] && primary=$(find_peer_primary); then
    log "lần chạy trước phát hiện thiếu WAL -> sao chép lại từ Primary $primary"
    clone_from "$primary"
    rm -f "$PGDATA/.reclone"
  elif [ ! -f "$PGDATA/standby.signal" ]; then
    if primary=$(find_peer_primary); then rejoin_as_standby "$primary"; fi
  elif primary=$(find_peer_primary); then
    # IP các máy có thể đã đổi (Wi-Fi cấp IP mới) -> luôn trỏ lại nguồn WAL về Primary hiện tại
    set_primary_conninfo "$primary"
    log "STANDBY nhận WAL từ Primary $primary"
  fi

  # Luôn khởi động ở chế độ bất đồng bộ: postgresql.auto.conf được chép theo khi clone / pg_rewind, mà một Primary
  # vừa thăng cấp còn để "ANY 1" trong khi chưa có bản sao nào sẽ treo mọi lệnh ghi. sync_guard bật lại khi đủ điều kiện.
  sed -i '/^synchronous_standby_names/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
  # failback đặt Primary cũ ở chế độ chỉ đọc trong lúc chuyển giao; khởi động lại thì bỏ (vai trò do cụm quyết định)
  sed -i '/^default_transaction_read_only/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
  start_postgres
  if [ "$(psql -h 127.0.0.1 -U postgres -tAc 'select pg_is_in_recovery()')" = "t" ]; then
    log "đang chạy vai trò STANDBY (chỉ đọc, nhận WAL streaming)"
    # Primary có thể đang không liên lạc được (đứt mạng): thử vài lần rồi vẫn chạy tiếp
    for _ in 1 2 3 4 5; do as_pg repmgr -f "$CONF" standby register --force && break; sleep 2; done
  else
    log "đang chạy vai trò PRIMARY (nhận mọi lệnh ghi)"
    until as_pg repmgr -f "$CONF" primary register --force; do sleep 2; done
  fi
fi

as_pg repmgr -f "$CONF" cluster show || true
log "khởi động repmgrd (giám sát + tự động failover)"
( while true; do
    # File PID cũ (container khởi động lại, repmgrd bị giết) có thể trỏ tới một PID đã bị tiến trình KHÁC dùng lại
    # (đã gặp: walreceiver) -> repmgrd tưởng mình đang chạy, từ chối khởi động, lặp mãi và nút mất tự động failover.
    # Chỉ giữ file khi PID trong đó đúng là một repmgrd còn sống.
    pidf=/tmp/repmgrd.pid
    if [ -f "$pidf" ] && ! cat "/proc/$(cat "$pidf" 2>/dev/null)/cmdline" 2>/dev/null | tr '\0' ' ' | grep -q repmgrd; then
      log "xoá file PID repmgrd cũ ($(cat "$pidf" 2>/dev/null) không còn là repmgrd)"
      rm -f "$pidf"
    fi
    as_pg repmgrd -f "$CONF" --daemonize=false || true
    log "repmgrd dừng -> khởi động lại sau 2 s (đánh giá lại trạng thái cụm)"
    sleep 2
  done ) &
REPMGRD_PID=$!
[ "$NODE_ROLE" = "data" ] && fencing_watchdog &
[ "$NODE_ROLE" = "data" ] && standby_gap_watch &
[ "$NODE_ROLE" = "data" ] && sync_guard &
[ "$NODE_ROLE" = "data" ] && standby_sync_track &

wait -n "$PG_PID" "$REPMGRD_PID"
code=$?
log "tiến trình con dừng (mã $code) -> dừng container"
kill "$REPMGRD_PID" "$PG_PID" 2>/dev/null || true
exit "$code"
