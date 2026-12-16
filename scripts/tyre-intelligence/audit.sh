#!/bin/sh
# Emit only the read-only operator query. Pipe to psql -XqAt -v ON_ERROR_STOP=1.
set -eu
cd "$(dirname "$0")"
awk '/^\\if / {found=1; exit} {prefix=prefix $0 ORS} END {if(!found || prefix !~ /BEGIN READ ONLY;/ || prefix ~ /json_build_object\(/) exit 1; printf "%s",prefix}' source.sql
cat audit.sql
