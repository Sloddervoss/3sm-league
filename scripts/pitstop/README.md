# 3SM Pitstop

Cloudflare Worker `three-sm-pitstop`, route `3stripemotorsport.cc/*`. www redirects to the apex; the API host is not routed through this script. The page is self-contained and does not rely on the origin for any artwork. No changes to DNS, tunnel credentials, application or database privileges. Keep the public Worker subdomain and previews disabled.

Build using `node scripts/pitstop/bundle.mjs` (stdout); `node --test scripts/pitstop/test.mjs`. Upload as an ES module with compatibility date 2025-09-01. Bind DB to the dedicated D1 database `three-sm-pitstop` and ANON to the site's anonymous public API key, never a service credential. Schedule `* * * * *` in UTC. Initial schema, only for a new database:

```sql
CREATE TABLE pit(id INTEGER PRIMARY KEY CHECK(id=1), t INTEGER, healthy INTEGER, down INTEGER, since INTEGER, done INTEGER, checks TEXT);
INSERT INTO pit VALUES (1,0,0,0,0,0,'');
```

At 05:00 UTC on 18 Dec 2026 (06:00 CET) the page starts regardless of origin status. The three checks are the site HTML, API version manifest and an anonymous database query. Check `SELECT *,datetime(t/1000,'unixepoch') FROM pit` twice: verify advancing time and `111` when healthy. Two consecutive `000` readings after start latch the outage. All three checks must then succeed over at least five minutes, with no gaps above 90 seconds. A failed check restarts the healthy interval. If the planned shutdown is cancelled or too short to detect, normal recovery is permitted from local midnight. After completion, failed upstream fetches and listed gateway errors still trigger the generic outage page. No telemetry or writes are replayed.

Rollback: remove only the above Worker route, verify public HTML and asset hashes, then remove its trigger if retiring the Worker. Never remove the reliability monitor. To end only the planned hold early after verifying all services, set `done=1` in the single row and verify readback. For another event use new timestamps, reviewed copy and a fresh event state; do not reset the existing row alone.
