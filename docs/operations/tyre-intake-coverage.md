# Passieve bandenontvangst — alleen voor de bevoegde operator

Eenmalig na een gewone rit, alleen met toestemming voor de bron. Geen extra stop, melding of crewklik nodig. Gebruik de standaardprojectie van `source.sql`, **zonder** `tyre_worker`. Geen cron, UI, databasebestand, training of advies. Niet uitvoeren tegen productie zonder aparte toestemming.

```bash
set -o pipefail
ssh 3sm-docker 'docker exec -i supabase-db psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1' <scripts/tyre-intelligence/source.sql | node scripts/tyre-intelligence/intake-coverage.mjs
```

Gebruik het resultaat alleen als de **hele pipeline** slaagt. Deze projectie heeft geen eindzegel: vroegtijdige EOF tussen blokken is niet detecteerbaar. Nooit tee, opslaan, loggen of snapshots samenvoegen. Eén JSON-regel met uitsluitend aantallen en vaste categorieën; ook die privé houden. Leeg betekent nul geprojecteerde blokken, niet noodzakelijk nul ritten. De bron selecteert zelf op o.a. toestemming, retentie en ronde-identiteit. Groep en sessienummer zijn snapshotlokaal. Identieke blokken tellen één keer (`duplicates` apart); overlappende framevolgnummers in dezelfde scope en epoch of een extra declaratieveld op het blok breken de controle af.

## Zo lees je de tellingen

`byKind` scheidt race, practice en offline testing. `wheels` volgt FL, FR, RL, RR. Tel uitsplitsingen niet bij hun totalen op.

- `frames` telt geprojecteerde frames. `wheelFrames` verdeelt vier wielposities per frame over één status elk. `fresh` telt drie tegelijk materieel gewijzigde geldige zones met een verse, overeenkomende meetklok, ook bij een stijging. `freshAllWheels` telt frames waarop dit voor alle vier geldt. Een eerste waarde of herstart is `baseline`, een kopie `unchanged`. Ontbrekende klokinformatie (`missing_clocks`), ongeldige waarden of een niet-synchrone overgang leveren geen verse meting. Een tellerstap is geen wisselbewijs.
- `gaps` telt overgangen binnen een blok, niet het aantal verloren pakketten. Eerste toepasselijke oorzaak: ontvangstvolgorde, epoch, teruglopende meet-/rondeklok of niet-oplopende frametijd, daarna niet-aansluitende sequentie. Uitgedunde verzending kan ook gaten geven. `betweenVisits` telt per opeenvolgend paar uitritten één eerste onderbreking of `continuous` (transport en zoneklokken, geen bewijs van dezelfde band). Geen koppeling over blokken.
- `visits` telt pitreeksen: met beide flanken `closed`, zonder uitrit `open`, anders `missingEntry`. Dit zijn waarnemingen, geen bewezen service. `visitWheels` geeft één primaire reden per wiel van elk gesloten bezoek: eerste meetfout of gat rond het bezoek, anders onderbroken extractie, ontbrekende verversing, cyclusreden of `proven`. `proof` verdeelt dezelfde posities naar de eerste ontbrekende bewijsstap: inkomend profiel niet bewezen, daarna uitgaande handeling niet bewezen, anders compleet. Deze twee verdelingen **niet optellen**.
- `endLabels` zijn bestaande reguliere eindlabels. `measuredIntervals` en `firstEndpoints` komen uitsluitend uit de aparte cyclusdiagnose na snapshotcontrole: twee gemeten profielen op dezelfde band respectievelijk het eerste bewezen inkomende profiel na een bewezen nieuwe montage. `endpointRejections` telt expliciete veto's. Geen veronderstelde start op 100%. De huidige projectie levert geen onafhankelijk uitgevoerde handeling per wiel met meetzijde en tijd; verwacht dus nul cyclusparen en eerste eindprofielen, ook bij globale bevestiging. Zelfrapportage wordt niet ingelezen.
- `trainingIntervals` telt alleen reguliere historische intervallen na de bestaande estimatorselectie. `trainOnly` is een deel daarvan, geen extra paar. `trainingExclusions` telt uitgesloten duplicaten, conflicten en overlap bij die selectie. `rejectedWheelEvents` komt uit de reguliere replay: gebeurtenissen, niet unieke bezoeken. Geen van deze aantallen bewijst een uitgegeven voorspelling, een score of modelkwaliteit.

Offline controle: `node --test scripts/tyre-intelligence/*.test.mjs`. De SQL-test projecteert synthetische rijen via de echte operatorselectie naar de CLI; positieve cyclustests gebruiken uitsluitend een onafhankelijke synthetische verklaring in geheugen.
