#!/usr/bin/env bash
# Throwaway local Postgres 16 for development, tests, drills and the load test.
#   eval "$(bash scripts/pg-local.sh start)"   -> exports DATABASE_URL and friends
#   bash scripts/pg-local.sh stop               -> stops it
#   bash scripts/pg-local.sh destroy           -> stops it and deletes the data and socket dirs
# Data and socket live in fresh mktemp dirs under /tmp (unix socket paths must stay under ~100 bytes).
# Their locations are remembered in .pgdata/where (gitignored). Unix socket only, no TCP listener.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PGPORT_LOCAL:-55601}"
BIN="${PG_BIN:-/opt/homebrew/bin}"
mkdir -p .pgdata
case "${1:-}" in
  start)
    if [ -f .pgdata/where ]; then read -r DATA SOCK < .pgdata/where; else
      DATA="$(mktemp -d /tmp/rail-data.XXXX)/data"; SOCK="$(mktemp -d /tmp/rail-s.XXXX)"
      "$BIN/initdb" -D "$DATA" -U postgres -A trust --no-locale -E UTF8 >/dev/null
      echo "$DATA $SOCK" > .pgdata/where
    fi
    OPTS="-p $PORT -k $SOCK -c listen_addresses='' -c max_connections=300"
    "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1 || "$BIN/pg_ctl" -D "$DATA" -l "$DATA/../server.log" -o "$OPTS" -w start >/dev/null
    for db in rail rail_test rail_receiver rail_drill rail_drill_receiver rail_load; do
      "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 || "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d postgres -qc "CREATE DATABASE $db"
    done
    for v in DATABASE_URL:rail TEST_DATABASE_URL:rail_test RECEIVER_DATABASE_URL:rail_receiver DRILL_DATABASE_URL:rail_drill DRILL_RECEIVER_DATABASE_URL:rail_drill_receiver LOAD_DATABASE_URL:rail_load; do
      echo "export ${v%%:*}='postgres://postgres@/${v##*:}?host=$SOCK&port=$PORT'"
    done
    ;;
  stop)
    read -r DATA SOCK < .pgdata/where
    "$BIN/pg_ctl" -D "$DATA" -m fast stop
    ;;
  destroy)
    read -r DATA SOCK < .pgdata/where
    "$BIN/pg_ctl" -D "$DATA" -m fast stop || true
    rm -rf "$(dirname "$DATA")" "$SOCK" .pgdata
    ;;
  *) echo "usage: $0 start|stop|destroy"; exit 1 ;;
esac
