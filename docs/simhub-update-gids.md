# 3SM SimHub Endurance Connector — Updategids & schaagnotities

## Voor deelnemers: hoe verloopt een update?

De plugin koppelt **eenmalig**. Updates bewaren de versleutelde device-token en de
bestaande 3SM-koppeling; opnieuw koppelen is normaal niet nodig.

Vanaf de updater-bootstrap (`0.3.0.0`) verloopt een update zo:

1. Open de 3SM-plugin in SimHub en klik eventueel **Nu op updates controleren**.
2. Bij een nieuwere versie wordt **Update installeren en SimHub herstarten** actief.
3. Bevestig de update en daarna de Windows UAC-melding.
4. De plugin controleert releasemetadata, download, grootte, SHA-256 en DLL-versie.
5. Een extern helperproces wacht tot SimHub volledig is afgesloten, bewaart de vorige DLL,
   plaatst de nieuwe DLL atomair en start SimHub via de normale Explorer-shell opnieuw.
6. Bij een installatiefout wordt de geverifieerde vorige DLL teruggezet.

## Automatisch bijwerken (standaard aan)

Sinds deze versie kan de plugin dit ook zelf doen, zonder dat je op de knop hoeft te
drukken. In het tabblad **Updates** staat de schakelaar **Automatisch bijwerken**.

1. De plugin merkt op de achtergrond dat er een nieuwere versie is en **downloadt** die
   stil (dezelfde RSA-, grootte-, SHA-256- en versiecontrole als bij de knop).
2. **Installeren gebeurt alleen op een veilig moment**: nooit terwijl er een game draait of
   op de achtergrond openstaat. In de praktijk dus kort na het starten van SimHub, of pas
   nadat er 30 minuten geen game meer is geweest.
3. Er wordt **maximaal één automatische herstart per 24 uur** gedaan.
4. De Windows UAC-melding blijft nodig; de helper mag zichzelf niet stil verhogen. Klik je
   die weg, dan probeert de plugin het 30 minuten later opnieuw of kun je zelf op
   **Update installeren en SimHub herstarten** klikken.
5. SimHub sluit, de helper vervangt de DLL en start SimHub opnieuw met de nieuwe versie.

Wil je dit niet, dan zet je de schakelaar uit: je krijgt dan alleen de melding "nieuwe
versie beschikbaar" en installeert zelf met de knop. De plugin controleert tijdens een
lange sessie elke 6 uur op een nieuwe versie (met auto-update uit: elke 24 uur).

## Handmatige installatie via de publieke ZIP

Voor een handmatige installatie download je `3SM.EnduranceConnector-0.7.6.10.zip` via de
3SM-site. De alias `3SM.EnduranceConnector-latest.zip` blijft voor oude links bestaan, maar
kan kort na een release nog de vorige bytes serveren; gebruik daarom het versiegebonden
bestand. Sluit SimHub
volledig af, hef zo nodig vóór het uitpakken de Windows-blokkering op
de ZIP op, pak de ZIP uit en volg `INSTALLEREN.txt`. Plaats alleen de canoniek benoemde
`3SM.EnduranceConnector.dll` in de map met `SimHubWPF.exe`; laat geen tweede versioned kopie
in die map staan. Start SimHub daarna opnieuw en controleer de connectorversie.

De overgang `0.3.8.0 → 0.3.9.0` moet door het bekende 0.3.8.0 self-update-defect éénmalig
handmatig worden uitgevoerd. Vanaf 0.3.9.0 werken toekomstige ondersteunde updates weer via
de normale automatische updater.

**Huidige versie: `0.7.6.10`.** Zowel de automatische updater als de ZIP op de site leveren
die versie, en de koppelpagina linkt het versiegebonden ZIP
`3SM.EnduranceConnector-0.7.6.10.zip` (de alias `3SM.EnduranceConnector-latest.zip` blijft
bestaan voor handmatige installaties en oude links). `0.7.6.9` onderscheidt de sessiefasen en ondersteunt uitgebreidere startvelden. `0.7.6.8` meldt per pitbezoek de pitstraattijd, het stilstaan en de stretch, en stuurt de sessiesoort mee; `0.7.6.5` houdt een bewezen sectortijd
vast wanneer een tussenframe die sector even niet meestuurt, en toont de laatst gemeten
pitduur van pit-in tot pit-out als bruto benchmark. `0.7.6.2` voegt de optionele automodelnaam
per tegenstander toe, uit dezelfde sessiegegevens. Onbekend blijft leeg; een vol
frame laat eerst de modelnamen weg, nooit de tegenstanders of meetrijen. De
ondertekende automatische updater is behouden en gecontroleerd met de oudere DLLs.
`0.7.6.1` leest per coureur iRating,
safety rating en licentieklasse uit `SessionData.DriverInfo` en stuurt ze als optionele velden
mee; ontbreken ze, dan blijven ze leeg en toont de pitwall een streepje. Het protocol blijft
versie 3 en het updatepad is ongewijzigd. `0.7.6.0` stuurt de rondetijden mee die de connector zelf heeft zien afsluiten:
de pace-opname liet een rondetijd leeg wanneer de rechtstreekse iRacing-waarde ontbrak,
terwijl SimHub voor dezelfde auto wel een tijd had; de plugin kiest nu per auto de bron die
aantoonbaar bij die ronde hoort en laat de tijd anders leeg. Het protocol en het updatepad
zijn gelijk gebleven. Nieuw sinds `0.7.1.2`: de meetlaag is
aangesloten en het frame draagt zijn eigen meetserie, interne ballast is verwijderd en een
ontbrekende meting gaat als leeg over de lijn in plaats van als nul. Het protocol blijft
versie 3; het updatepad is ongewijzigd, dus één update vanaf `0.7.1.2` is genoeg, ook
wanneer een oude installatie in `STAGED` of `WAITING_FOR_RESTART` staat. Wie een oudere
plugin heeft, krijgt de update vanzelf aangeboden; een handmatige installatie is alleen
nodig als UAC of lokale beveiligingssoftware de helper blokkeert.

De eerste installatie van een versie van vóór `0.3.0.0` naar de updater-bootstrap blijft
eenmalig handmatig: sluit SimHub, hernoem een versioned download zoals
`3SM.EnduranceConnector-0.3.0.0.dll` eerst naar exact `3SM.EnduranceConnector.dll`, en plaats
alleen dat canoniek benoemde bestand in de map met `SimHubWPF.exe`. Laat geen tweede versioned
kopie in de SimHub-map staan. Start SimHub daarna opnieuw. Dezelfde handmatige route blijft
beschikbaar als fallback wanneer UAC of lokale beveiligingssoftware de helper blokkeert.

## Veiligheidsmodel

De geladen plugin-DLL overschrijft zichzelf nooit. Download en vervanging zijn gescheiden:
de plugin valideert en staged, waarna een extern verhoogd helperproces pas na SimHub-exit
back-upt en vervangt. Dat geldt voor de handmatige knop én voor automatisch bijwerken: de
automatische route start dezelfde gecontroleerde helper, alleen op een veilig moment en
maximaal één herstart per 24 uur. Er wordt nooit gedownload of geïnstalleerd zonder de
RSA-handtekening, bytegrootte, SHA-256 en DLL-versie te controleren, en nooit terwijl er
een game draait. Een geladen `0.3.0.1` of nieuwere plugin verifieert bovendien een
immutable RSA-ondertekend manifest met vaste HTTPS-host, versiegebonden bestandsnaam,
bytegrootte, SHA-256 en versie. De eenmalige overgang `0.3.0.0 → 0.3.0.1` wordt nog door
de oudere bootstrap uitgevoerd en gebruikt vaste TLS-host, versiepad en SHA-256, maar nog
niet de nieuwe RSA-handtekening of ready-handshake. De publieke verificatiesleutel staat in
de repository; de privésleutel wordt niet meegeleverd of gecommit.

De helper heeft nog geen Authenticode-certificaat. Windows kan de UAC-uitgever daarom als
onbekend tonen. Accepteer die melding alleen wanneer de update vanuit de 3SM-plugin is
gestart en de getoonde versie overeenkomt met de aangekondigde 3SM-release.

## Schaalbaarheid (~30 man)

De limieten zijn in de code geverifieerd en ruim toereikend voor tientallen deelnemers:

| Laag | Limiet | Gevolg bij 30 man |
|---|---|---|
| Plugin-interval | 1000 ms → 1 verzoek/s per device | ieder op eigen thuis-IP: 1/s ✓ |
| Edge ingest per IP | 600/min = 10/s per address | gedistribueerd thuisnetwerk ✓ |
| DB ingest per device | 400 ms gate + latest-only | 30 rijen, triviaal |
| Cloudflare per IP | 300/10 s = 30/s | gedistribueerd ✓ |
| Realtime (Race Control) | channel per device | tientallen subs, self-hosted ✓ |

**Belangrijkste schaalfactor:** iRacing onthoudt live telemetry aan niet-rijdende teamleden
(anti-cheat). Per team is dus maar **één device tegelijk "live"** → bij 30 man ~het aantal
teams, niet 30 streams. De `isInCar`-heartbeat van niet-actieve devices houdt dit licht.

**Uitzondering voor iedereen achter één NAT/office-IP:** dan lopen jullie gezamenlijk tegen
de 10/s-ingest-grens aan. Op thuisverbindingen (de realiteit) is dit geen probleem.
