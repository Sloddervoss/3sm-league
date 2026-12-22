# GO-check — SimHub 0.7.6.13 / eigen Sports Car-rating

Geen productie-GO. Per stap geldt: ontbrekend bewijs = niet vrijgeven.

1. Test migratie, negatieve profiel-/apparaatgevallen en rollback op een wegwerpdatabase. Controleer dat een uitslagenimport zonder plugin blijft werken.
2. Test dat alleen een geaccepteerd live V3-frame met toestemming een eigen rating kan aanleveren. Vergelijk met een oud frame zonder uitbreiding. Controleer dat de extra velden niet terugkomen in teamdata of logs.
3. Bouw en controleer de volledige Windows-plugin met updater en drie panelen. Leg commit, SDK-versie en SHA-256 vast. Geen installatie zonder toestemming.
4. Test in een afgeschermde omgeving met twee gekoppelde accounts met verschillende iRatings. Zet synchronisatie eerst uit, daarna voor A aan. Vergelijk het profiel vóór en na met de Sports Car-rating van A bij sessiestart, niet met het eindresultaat. Herhaal met omgekeerde volgorde van de rijders, B achter het stuur van dezelfde auto, observer, replay en opnieuw koppelen aan B. Bij mismatch mag geen van beide profielen wijzigen. Controleer intrekken van toestemming en een nieuwere uitslagenimport.
5. Leg de voorgestelde profieltekst eerst ter goedkeuring voor. Na expliciete GO: database vóór Edge, daarna profiel en gecontroleerde canary. Stop bij verkeerde toewijzing: deactiveer het nieuwe Edge-pad, draai de profielwijziging terug en controleer getroffen waarden tegen de bron vóór herstel. Geen blinde overschrijving van latere imports.

De apparaatkoppeling identificeert de 3SM-eigenaar. De lokale SDK levert de sessiemeting; dit is geen door iRacing ondertekende verificatie van accountbezit of definitieve uitslag.
