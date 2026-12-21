# Werkbomen: retentiecontrole zonder opruimactie

Bij afsluiting van iedere werkboom, vóór een release en wekelijks: meet `df -B1 /` en `df -i /` op de juiste host. Escaleer bij 85% gebruik of onvoldoende ruimte voor een volledige install, build én rollback. Maak ruimte nooit automatisch vrij. Bespreek capaciteit ook als alle mappen beschermd zijn.

## Alleen inventariseren

Draai vanuit een vertrouwde checkout met Git, Python 3.10+, GNU find/grep en Linux `/proc`. Geen fetch, geen npm, geen installatie of cronjob. De webvariant leest Python via stdin. Controleer **eerst** in het uitrolverslag welk opgeslagen systemd-bestand direct vóór de huidige release actief was. Geef dat absolute pad mee, niet de nieuwste map op mtime. Bij twijfel: stop. Gebruik voor SSH alleen gecontroleerde paden zonder shelltekens.

```bash
python3 -B scripts/operations/test_worktree_retention.py
python3 -B scripts/operations/worktree_retention.py --local-root "$HOME/wt" --keep "$PWD"
ssh 3sm-web 'df -B1 /; df -i /; systemctl show 3sm-seo-refresh.service -p WorkingDirectory'
# Alleen na verificatie van de rollbackbron, hier als voorbeeld:
ssh 3sm-web 'python3 -B - --web-rollback-config /var/backups/3sm/pre-sector-4b9c3684/active-release.conf' < scripts/operations/worktree_retention.py
```

`--keep` mag meermaals voor absolute geregistreerde paden, ook voor slapende workers. De JSON bevat interne paden, refs en SHA's: privé houden. Alleen dry-run; geen apply-optie. Exit 0 = scan voltooid, **geen** toestemming. Exit 2, `errors`, ontbrekende uitvoer of drift = stop, geen kandidaten. Bij beperkte procesrechten of een kapotte rootdependency geeft `incomplete-scan` alleen een voorinventaris met directe node_modules-ketens; geen volledige status- of recursieve controle. Laat bij onvoldoende zicht een bevoegde beheerder controleren, verlaag geen beveiliging.

- `trees[].hold`: behoudsredenen. `review` bevat alleen paden voor handmatige beoordeling. De hoofdcheckout, huidige werkboom, afwijkende webnamen/HEADs, branchreleases, actieve en vorige release, ontbrekende webdependencies, locks, niet-gemergde commits en recente werkbomen blijven staan. Leeftijd is slechts een ondergrens (web 7, lokaal 14 dagen op map, gitmarker en commit), geen bewijs van inactiviteit. Lokaal alleen benoemde featurebranches direct onder de opgegeven werkmap; andere registraties blijven beschermd.
- `chains` toont geregistreerde werkbomen onderweg, inclusief de bron. `dependency_targets` telt unieke bestaande root-node_modules-doelen, niet alle geneste pakketten. De volledige scan doorzoekt **alle symlinks**, inclusief genegeerde en geneste mappen, in de gekozen hoofdmap en overige geregistreerde werkbomen; web: `/opt`, webroot en `/var/backups/3sm`. Iedere tussenschakel én eindprovider blijft staan. Defecte links blokkeren de beoordeling. Vergelijk vóór dependencyhergebruik lockfile én dependencysecties van de manifests met de uiteindelijke provider.
- Script controleert zichtbare processen (lokaal eigen uid, web alle; cwd, exe, fd en cmdline), web ook letterlijke releasepaden in systemd onder `/etc`, nginx, cron, `/usr/local/bin`, hoofdscripts en `scripts/` van de hoofdcheckout. Verifieer afzonderlijk externe links, mounts, andere gebruikers, geladen units/drop-ins, timers, dynamische paden, geplande taken en afwezige workers. Geen atomaire snapshot. Controleer live én rollback, de root- en admin-entry en het bijbehorende dist; een oude rollbackconfig kan geldig maar achterhaald zijn.
- Ook `!!` is data. Configuratie, gebruikersdata (ook bot), dist, eigen dependencies, logs, bewijsmateriaal, backups, quarantaine, overlays, downloads, webroot en oude assets niet opruimen. Een identieke `.env` bewijst niet dat dist reproduceerbaar is. Git kan genegeerde bestanden ook zonder force meenemen.

## Handmatige beslisgrens

Geen actieve workers of wijzigingen tijdens beoordeling. Controleer of `origin/main` overeenkomt met de vertrouwde remote, leg per pad branch en volledige SHA vast en verifieer onafhankelijk herstelbare refs en artefacten. Controleer `git --no-optional-locks -C "$d" status --porcelain --ignored --untracked-files=normal`, genegeerde mappen afzonderlijk, lokale commits, reflog, submodules en privébestanden. Herhaal de scan direct vóór iedere ingreep. Onzekerheid, afwijking of ontbrekende toestemming per host en pad = behouden. Geen bulkactie, force, prune, clean of deploy.

Alleen in een afzonderlijk expliciet goedgekeurd onderhoudsvenster kan de beheerder voor één bewezen ongebruikt pad `git -C "$repo" worktree remove "$d"` overwegen. Vergelijk vóór/na `git show-ref --heads` en de exacte padset (`git worktree list --porcelain -z`; web Git 2.34: gebruik de strikte regelparser in het rapport). Alleen het goedgekeurde pad mag ontbreken. Controleer `git fsck --connectivity-only --no-dangling`, alle overgebleven links, lokaal de Vitest-startproef per afhankelijke werkboom, web HTTP 200, identieke root/admin-entry, SEO en bot. Bij afwijking stop en herstel via de gecontroleerde ref/SHA en geverifieerde backups inclusief configuratie en links. Meet netto ruimte met `df -B1 /`; tel du-schattingen nooit als gerealiseerde winst.
