# Lokale controle van één opgenomen ronde

Losse laboratoriumproef voor synthetische of toegestane openbare testopnamen. Niet opgenomen in de connector, updater of leerketen. Geen automatische opname of bestandszoeker. Geen advies, rijderidentificatie of nieuwe slijtagelabels.

Vanaf de repo-root met Python 3.11+ (geen installaties):

```sh
python3 -B -m unittest discover -s tools/ibt-local
python3 -IB tools/ibt-local/run.py --consent-local --closed --replay < invoer.bin
```

De test `test_closed_lap_only` maakt de invoer in geheugen en draait de echte CLI. De drie opties gelden alleen voor deze aanroep. De aanbieder moet de toestemming, herkomst en definitieve sluiting vooraf vaststellen. Het programma controleert de structuur, niet het eigenaarschap of de toestand van een oorspronkelijk bestand. Gebruik geen privéritten. Geef alleen een eindige stroom door: bij een open pipe wacht de lezer op EOF. De tool accepteert geen paden.

Invoer: één ASCII JSON-regel (maximaal 2048 bytes inclusief LF) met drie arrays van telkens `[SessionUniqueID, SessionNum, SessionTick, SessionTime, LapCompleted, LapDistPct, PlayerCarIdx]`, daarna direct de complete binaire v2-opname (60 Hz, één buffer, maximaal 32 MiB en 60.000 records). Gebruik de eerste tick na een finishpassage, een tick op 40–60% en de eerste tick na de volgende finishpassage. Tijd in seconden (tolerantie 1 ms), afstand als fractie (tolerantie 0,000001), overige velden exact. De bufferteller is geen SessionTick.

Bij succes: exit 0 en één JSON-object met `samples`, `durationSeconds` en `wheels`. Elke volledige hoek bevat tijdgewogen druk in kPa (linkerwaarde per tijdstap) en piekoppervlaktetemperaturen in °C (L/M/R), zonder de eerste sample van de volgende ronde. Onvolledige hoeken vervallen. Bij afwijzing: exit 2, geen meetuitvoer. Geen sessietekst gedecodeerd, geen netwerk of blijvende opslag door de tool.

De proef weigert een sprong groter dan twee procentpunten per tick, ook over de finish (met afrondingsruimte voor float32). Dit is een bovengrens voor de proef, geen fysieke snelheidscontrole. Een zelfreplay controleert de berekening, niet synchronisatie met een onafhankelijke bron. Een auto-index bewijst geen rijderidentiteit. Voor enige integratie blijven gekoppelde gelijktijdige ankers, rit- en rijderbinding, afzonderlijke toestemming en intrekking, belasting tijdens normaal gebruik en meerwaarde op andere stints vereist.
