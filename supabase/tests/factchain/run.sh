#!/usr/bin/env bash
# Offline from repo root: bash supabase/tests/factchain/run.sh
# Requires .NET 8, Deno with cached Edge SDK and installed repo dependencies.
set -euo pipefail
ulimit -c 0
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
plugin=tools/simhub-plugin
project=3SM.EnduranceConnector.DiagnosticsTests
dotnet build "$plugin/$project" --artifacts-path "$out" \
  -p:RestoreSources="$out" -p:NuGetAudit=false -p:UseSharedCompilation=false \
  -p:CustomAfterMicrosoftCommonTargets="$PWD/$plugin/tests/factchain/Bridge.targets"
timeout 60 deno run --cached-only --no-lock --deny-net --allow-env --allow-read \
  --allow-sys --allow-write="$out" --allow-run=dotnet supabase/tests/factchain/chain.mjs \
  "$out/bin/$project/debug/$project.dll" "$out/journal"
