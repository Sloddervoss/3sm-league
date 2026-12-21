# SimHub V3 — versiebeleid en bestaande installatiepauze

Geen uitrolopdracht. De oude Edge is leidend tot de volledige overname is bewezen.
De lege Git-lijst is **geen** terugvalkopie. Nooit de live map vervangen vóór stap 4.

`get_simhub_update_fleet()` is een aparte leesroute voor Connectoroverzicht, apparaatdetail en Pitwall Test. Vereist een ingelogde gebruiker en expliciet `can_manage_simhub() = true`. Zelfde zes velden en effectieve grens als de eigen status, zonder eigenaarsgegevens. Geen beheerwijziging via deze route. Controleer twee apparaten met dezelfde versie: alleen het geselecteerde apparaat toont de verplichte update; na een nieuwere geaccepteerde versie verdwijnt de blokkade. HTTP 403 op zichzelf is geen versiebewijs.

## Overname na aparte toestemming

1. Bevries beheer. Maak een afgeschermde, geverifieerde back-up van de huidige Edge-map inclusief de hostvariant van `updateHold.ts`, buiten checkout en releasepad, en een herstelbare DB-back-up. Vergelijk met `7a7c423eb9389b0ccdcf2035af7773d6e9013597`: alléén de selectie mag verschillen. Stop bij afwijkende versiegrens of aantal. Geen namen, UUID's, hashes of tokens in rapport, argumenten, geschiedenis of logs.
2. Controleer doel, eigenaar, grants, bestaande kolommen, één health/latest-rij per apparaat en beschikbaarheid van `can_manage_simhub()`, `has_role`, `app_role`, `pitwall_learning_worker`. Controleer dat `simhub_updates` en nieuwe publieke objecten nog niet bestaan. Pas uitsluitend `supabase/migrations/20261219030000_simhub_update_policy.sql` toe. Beide globale waarden beginnen NULL. Houd de oude Edge actief.
3. Eenmalige import als migratie-eigenaar, met gebonden parameters, lokale afgeschermde bestanden en zonder parameterlogging. Voorbeeld met een reeds geverifieerde psycopg-verbinding `conn` in autocommit, `live` de beschermde Path naar de hostkopie en `repo` de Path naar deze release:

```python
import re
source = live.read_text()
values = re.findall(r'(?m)^export const heldDevices: readonly string\[\] = \[(.*?)\];', source)
if len(values) != 1:
    raise RuntimeError('stop: selectie wijkt af')
m = re.fullmatch(r"""\s*['"]([a-f0-9]{64})['"]\s*,?\s*""", values[0])
if not m:
    raise RuntimeError('stop: niet exact één digest')
with conn.transaction():
    conn.execute("select set_config('simhub.legacy_digest',%s,true) is not null", (m[1],))
    conn.execute((repo / 'supabase/ops/simhub_import_hold.sql').read_text())
```

   De import vereist exact één actieve match via SHA-256 van de canonieke apparaat-UUID, een lege holdset en geen globaal beleid. Anders rollback en **stop**. Niet selecteren op versie, eigenaar of apparaatnaam. Nooit nogmaals importeren bij een gewone release.
4. Bewijs na commit opnieuw met gebonden digest dat exact één rij van `public.simhub_ingest_devices` een minimum heeft, dat dit dezelfde hash is en dat minimum `0.4.2.2` is. Controleer beide globale NULLs, effectieve ACL's en schema-cache. Test de view als service_role via de interne API met dezelfde velden als `context.ts`; geen leesrecht als anon/authenticated. Bij ontbrekend bewijs blijft de oude Edge staan. Pas daarna de hele V3-map atomair vervangen, dan UI. Geen wijzigingen aan koppelingen, diagnose, manifest of updater.
5. Controleer op de geïsoleerde kopie en na omschakeling met toegestane observaties: geselecteerd oud of onbekend → 403 `connector_update_required`, geen opslag; ander apparaat met dezelfde versie → normale verwerking; geselecteerd vanaf `0.4.2.2` → direct vrij. Health blijft werken. Geen testframes in productie. Bij 503 `version_check_unavailable` controleer view, ACL en schema-cache; niet terugvallen op onbeperkte inname.

## Beheer en interpretatie

`get_simhub_update_admin()` en `set_simhub_update_admin(p_minimum text,p_recommended text)` lezen/vervangen het globale paar. **Geen globaal minimum activeren bij deze overname.** `set_simhub_update_hold(p_device_id uuid,p_minimum text)` vereist afzonderlijke toestemming; NULL verwijdert alleen die apparaatregel. Alle beheer-RPC's vereisen super_admin én SimHub-beheer. Vier numerieke delen van elk 1–5 cijfers, geen suffix. Kies alleen aantoonbaar beschikbare updates. Een aanbeveling blokkeert nooit. De hoogste actieve ondergrens geldt; een downgrade activeert dezelfde grens opnieuw.

`get_simhub_update_status()` toont uitsluitend eigen niet-ingetrokken, niet-verlopen apparaten. `installed` is de recentste gemelde versie uit health of opgeslagen telemetrie; geweigerde frames worden niet opgeslagen. `required` gaat voor `available` (lager dan de aanbeveling). Inname gebruikt de huidige frameversie, anders health van hetzelfde apparaat. Dit is geen attestatie van DLL-bytes. Alleen de bestaande V3-route wordt beperkt, geen V1/V2, heartbeat of download. Oude clients kunnen blijven proberen.

## Terugval

Controleer vóór rollback dat de beschermde oude selectie nog overeenkomt met de huidige regels en beide globale waarden uit staan. Bij beleidsdrift stoppen en expliciet herstelplan vragen. Eerst UI en volledige oude Edge mét hostselectie terugzetten en werking bewijzen. Daarna pas `supabase/rollbacks/20261219030000_simhub_update_policy.sql`: verwijdert publieke interfaces, behoudt private opslag en koppelingen. Heractivering na deze rollback: verifieer private schema, ACL en selectie opnieuw; voer binnen een nieuwe `BEGIN;` alleen het migratiedeel vanaf `CREATE VIEW public.simhub_ingest_devices` tot en met `COMMIT;` uit. Niet opnieuw seeden. Herhaal stap 4–5.
