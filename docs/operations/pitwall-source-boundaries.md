# Pitwall — broncontract voor de lokale regressieproef

Basis fd89ab187eeb851fdcbc17fda1befe7895f863ed. Dit is een nulmeting, geen wijziging aan live advies. Bestanden met P/ liggen in src/features/endurance/pitwall/.

## Scheiding van ingangen

- /pitwall → PersonalPitwallPage → loadOwnerDeviceDetail → pitwall_owner_device_detail_v2(uuid). Eigenaar via auth.uid(), geselecteerd vers device, één seconde detailpoll. De aanroep van usePitwallStrategy geeft learnedFuelUpper: null; geen personeelstoegang toevoegen. Premiumweergave en persoonlijk pitduurpaneel zijn contextgebonden. Controleer expliciet logout/login bij gelijk device: detail-querykey bevat alleen device als variabele.
- /admin/pitwall-test → PitwallDeviceTestPage → get_simhub_device_details(uuid). De SQL-poort is can_manage_simhub(). Een seconde plus Realtime; newestDeviceTelemetry vergelijkt de binnenkomende snapshot met de cache. Niet hergebruiken voor leden. Normale en premiumvariant afzonderlijk beoordelen.
- RaceWorkspace → PitwallTab (ook focus) → usePitwallData → get_pitwall_data(uuid,uuid) met accountcontrole. Querykey event/team/actor; orderedRpc gebruikt alleen event/team. Een seconde poll, lokale klok om de drie seconden; afgeleide leerquery apart. Controleer actorwissel zonder unmount. Geen tweede poller.
- Beide devicepagina’s testen received_at via devicePitwallAdapters (≤ 10 s); team gebruikt < 10 s. Beide laten een negatieve leeftijd door. strategy/snapshot.ts gebruikt capturedAt of updated_at, dus de leeftijden kunnen afwijken. Vergelijk serverontvangst, meettijd en voortgang van bronframes afzonderlijk; opnieuw ontvangen is niet opnieuw gemeten. Bij fout geen actueel advies. P/pitwallHelpers.ts:433 behandelt nul resterende seconden als afwezig; nul en onbekend apart testen.

## Toegelaten gebruik en harde grenzen

- V3: fuel.fuelLitres in L, fuel.fuelPerLapLitres in L/ronde, session.sessionTimeRemainingSeconds in s, timing.completedLaps in rondes. Geen duur afleiden uit aantal requests. Niet-cijfer, negatief of verkeerde sessie afwijzen; echte nul behouden. transportSessionId en sequence zijn ordeningssignalen, geen volledige fysieke identiteit. Geen wissel afleiden uit een device-naam.
- EnduranceConnectorPlugin.cs ResolveFuelCapacity leest DriverCarFuelMaxLtr of generieke capaciteit. Geen afzonderlijk toegestane sessielimiet aangetroffen in de onderzochte keten. Fysieke ruimte ≠ geautoriseerde tankopdracht. Ook de afstand tot de box moet bewezen zijn. Blokkeer exacte toevoeging zonder beide. Stopberekening en fysieke ruimte blijven afzonderlijk testbaar.
- De live SQL-definitie selecteert de laatste 20 valid_fuel_sample-rijen per event, team en race_run, met lap, used, lap_time en captured_at. De tabel kent fuel_stint_id, source_device_id en source_session_id; die ontbreken in de reeks. De reeks kan meerdere stints bevatten. Niet als huidige bestuurder invoeren zonder bewezen grenzen. Laatste vijf is een vergelijking, geen persoonlijk advies. Geen nieuwe leesrechten, geen stille verbreding van de leerpool.
- Geplande bestuurder is niet gereed gemeld. Pit-in/uit bewijst niet welke service plaatsvond. Zonder normale referentiesector geen netto pitverlies; zonder volledige tegenstandercontext geen terugkeerpositie. Een herhaald bandenframe is geen onafhankelijke verversing. Onbewezen voorspellingen blijven buiten de band.

## Reproductie

`npm test -- pitwallReplay pitwallContextChain pitwallFuelLearningChain` test onder meer de echte hook met gecontroleerde QueryClient-input, normale en omgekeerde levering, uitval, herstel, teamwissel en late levering. Het archieffragment bevat alleen relatieve tijden van acht opeenvolgende lap_completed-events uit één transportcontext. Liters, identiteit en omgekeerde levering zijn synthetisch. Intervallen tussen lap-events zijn geen telemetrie-uitvalmetingen. Geen volledige racerun, geen RPC-autorisatieproef of modelvalidatie.
