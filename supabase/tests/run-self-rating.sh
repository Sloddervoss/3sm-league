#!/usr/bin/env bash
# Requires PostgreSQL server + client binaries on PATH. No external DB.
set -euo pipefail
cd "$(dirname "$0")"
unset PGSERVICE PGHOSTADDR PGOPTIONS
work=$(mktemp -d "${TMPDIR:-/tmp}/rating.XXXXXXXX")
export PGHOST="$work" PGPORT=55447 PGUSER=postgres
trap 'pg_ctl -D "$work/db" -m immediate stop >/dev/null 2>&1 || :; rm -rf -- "$work"' EXIT
initdb -U postgres -A trust --no-sync --no-locale -E UTF8 -D "$work/db" >/dev/null
pg_ctl -D "$work/db" -l "$work/log" -o "-F -h '' -k '$work' -p $PGPORT" start
createdb rating_disposable
psql -X -q -v ON_ERROR_STOP=1 -d rating_disposable -f 20261222090812_simhub_self_rating.sql
