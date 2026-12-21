#!/bin/bash
# A quiet window's cost at the lab API: device requests (dev/meter.mjs), database transactions, row writes, WAL and
# statements (Postgres's own counters and its statement log), and the CPU workerd used. `dev/meter-window.sh <seconds>`.
set -u
cd "$(dirname "$0")/.."
seconds=${1:-120}
pg() { docker exec ctv-halab-postgres-1 psql -U studio -d studio -Atc "$1"; }
stats() { pg "select xact_commit, xact_rollback, tup_inserted, tup_updated, tup_deleted, tup_fetched, (select wal_bytes from pg_stat_wal), (select wal_records from pg_stat_wal) from pg_stat_database where datname = 'studio'"; }
cpu() { ps -o time= -p "$(pgrep -f "525e199c.*workerd-darwin" | head -1)" | awk -F: "{ print \$1 * 60 + \$2 }"; }
pg "alter system set log_statement = 'all'" >/dev/null; pg "select pg_reload_conf()" >/dev/null
sleep 2
from=$(($(date +%s) * 1000)); since=$(date -u +%Y-%m-%dT%H:%M:%SZ); before=$(stats); cpu0=$(cpu)
sleep "$seconds"
to=$(($(date +%s) * 1000)); after=$(stats); cpu1=$(cpu)
pg "alter system reset log_statement" >/dev/null; pg "select pg_reload_conf()" >/dev/null
log=$(docker logs --since "$since" ctv-halab-postgres-1 2>&1)
echo "window ${seconds}s  from=$from to=$to"
paste -d' ' <(echo "$before" | tr '|' '\n') <(echo "$after" | tr '|' '\n') <(printf 'commits\nrollbacks\ninserted\nupdated\ndeleted\nfetched\nwal_bytes\nwal_records\n') | awk '{ printf "  %-12s %d\n", $3, $2 - $1 }'
echo "  statements   $(echo "$log" | grep -cE 'LOG:  (statement|execute)')"
echo "  workerd cpu  $(echo "$cpu1 - $cpu0" | bc) s"
echo "  top statements:"
echo "$log" | grep -E 'LOG:  (statement|execute)' | sed -E 's/^.*LOG:  (statement|execute [^:]*): //' | cut -c1-110 | sort | uniq -c | sort -rn | head -25
node dev/meter-report.mjs "$from" "$to"
