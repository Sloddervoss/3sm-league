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
if [[ ${1:-} == --automatic ]]; then
  psql -X -q -v ON_ERROR_STOP=1 -d rating_disposable -f 20261222185521_automatic_linked_rating.sql
elif [[ ${1:-} == --categories ]]; then
  psql -X -q -v ON_ERROR_STOP=1 -d rating_disposable -f 20261222192127_driver_category_ratings.sql
elif [[ ${1:-} == --wire ]]; then
  export SELF_RATING_WIRE_TEST="$work"
  SELF_RATING_FIXTURES="$work" dotnet run --no-build --project ../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests -- --only-driver-ratings
  deno test --no-config --node-modules-dir=none --no-lock --cached-only --allow-env --allow-read --allow-write="$work" --deny-net ../functions/simhub-ingest-v3/selfRating_test.ts
  psql -X -q -v ON_ERROR_STOP=1 -d rating_disposable -v probe="$(<"$work/probe.rpc")" -v sample="$(<"$work/sample.rpc")" -f self-rating-wire.sql
fi
