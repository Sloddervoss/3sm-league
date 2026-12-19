#!/usr/bin/env bash
# Disposable PostgreSQL with the fuel-source-guard fixture and lineV1 validator.
# From repo root; PGHOST must be a private Unix socket. FULL=1 exercises fitting.
set -euo pipefail
[[ ${PGHOST:?} = /* && ${PGDATABASE:?} = lineshadow* && -x ${PSQL_BIN:?} ]]
q() { "$PSQL_BIN" -X -qAt -v ON_ERROR_STOP=1 "$@"; }
[[ $(q -c "select current_database() like 'lineshadow%' and inet_server_addr() is null and not exists(select from auth.users where id=md5('line-owner1')::uuid)") = t ]]
once() {
  local result
  result=$(PGUSER=pitwall_learning_worker deno run --cached-only --no-lock --unstable-sloppy-imports --deny-net \
    --allow-env=PGUSER,PGHOST,PGDATABASE,PSQL_BIN --allow-run="$PSQL_BIN" workers/pitwall-learning/main.ts --once)
  printf '%s\n' "$result"
  [[ $result = *'"observations":0,"examples":0,"candidates":0,"retries":0'* ]]
}
q -f supabase/migrations/20261219190500_line_shadow.sql -f supabase/tests/pitwall-learning-line-shadow.sql
last=1
if [[ ${FULL:-0} = 1 ]]; then last=23; fi
for ((race=1;race<=last;race++)); do
  drivers=1
  if ((race==1)); then drivers=3; fi
  start=$(q -c "select date_trunc('milliseconds',clock_timestamp())")
  for n in {1..9}; do
    goal="'$start'::timestamptz+interval '$((n*2)) seconds'"
    q -c "select pg_sleep(greatest(0,extract(epoch from ($goal-clock_timestamp()))))"
    q -c "select public.fixture_line(i,$race,$n,$goal) from generate_series(1,$drivers) i"
    once
    once
  done
  q -c "select session_key,count(*),count(confirmed_at),count(frozen->'features'),count(pace->'seconds'),count(attempt) from pitwall_learning.line_shadow where observed='sim-uid$race-s1' group by 1"
  q -c "update public.simhub_telemetry_latest set received_at=clock_timestamp(),captured_at=clock_timestamp(),v3_normalized=jsonb_set(v3_normalized,'{session,sessionState}','\"cool_down\"') where connector_id='line1'"
  once
  [[ $(q -c "select count(*) from pitwall_learning.line_shadow where closed_at is not null and observed='sim-uid$race-s1' and frozen ? 'features' and confirmed_at is not null") = 7 ]]
done
q -c "select frozen->>'status',frozen->>'reason',attempt->>'status',count(*) from pitwall_learning.line_shadow group by 1,2,3 order by 1,2,3"
if ((last>1)); then
  q -c "select report->>'paired',report->>'scoredRaces',report#>>'{equalRace,mae}' from pitwall_learning.line_shadow where report is not null and fact ? 'startMl'"
  [[ $(q -c "select count(*) from pitwall_learning.line_shadow where attempt->>'status'='paired' and (report->>'paired')::integer>=5") = 1 ]]
fi
[[ $(q -c "select count(*) from pitwall_learning.line_shadow where not fact ? 'startMl' and frozen is null and pace->>'seconds'='2' and fact->>'coastMs'='100'") = 14 ]]
q -f supabase/tests/pitwall-learning-line-shadow-guards.sql
q -c "update pitwall_learning.account_policy set personal_fit_enabled=false where owner_user_id=md5('line-owner1')::uuid; update public.simhub_devices set revoked_at=now(),device_status='revoked' where connector_id='line2'"
once
[[ $(q -c "select count(*) from pitwall_learning.line_shadow where fact->>'sessionType'='Race'") = 0 ]]
[[ $(q -c "select count(*) from pitwall_learning.line_shadow where fact->>'sessionType'='Practice'") = 9 ]]
q -f supabase/rollbacks/20261219190500_line_shadow.sql
[[ $(q -c "select to_regclass('pitwall_learning.line_shadow') is null and to_regprocedure('pitwall_learning.line_source(uuid,uuid)') is null and to_regclass('pitwall_learning.source_revisions') is not null") = t ]]
printf 'PASS line shadow rollback\n'
