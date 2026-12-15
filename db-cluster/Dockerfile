# PostgreSQL 15 + repmgr 5 (giám sát cụm, tự động failover) + iptables (mô phỏng đứt mạng khi demo)
# + pgBackRest (sao lưu đầy đủ + lưu WAL liên tục -> khôi phục về một thời điểm)
FROM postgres:15-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-15-repmgr iptables pgbackrest \
 && rm -rf /var/lib/apt/lists/*

COPY pg_hba.conf /etc/postgresql/pg_hba.conf
COPY cluster-entrypoint.sh pgbackrest-archive.sh restore-drill.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/cluster-entrypoint.sh /usr/local/bin/pgbackrest-archive.sh /usr/local/bin/restore-drill.sh /etc/postgresql/pg_hba.conf \
 && chmod +x /usr/local/bin/cluster-entrypoint.sh /usr/local/bin/pgbackrest-archive.sh /usr/local/bin/restore-drill.sh

ENTRYPOINT ["/usr/local/bin/cluster-entrypoint.sh"]
