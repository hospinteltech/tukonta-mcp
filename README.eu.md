[English](README.md) · [Español](README.es.md) · Euskara · [Русский](README.ru.md)

# Tukontarako MCP konektore ez-ofiziala

Konektoreak Tukonta zure ordenagailuko txat-aplikazioarekin lotzen du. Fakturak (factura), gastuak (gasto) eta diru-sarrerak (ingreso) kontsulta ditzakezu, gastuak kalkulu-orri batekin alderatu eta fakturen zirriborroak (borrador) prestatu. Faktura bat jaulkitzeko (emitir) edo posta elektronikoz bidaltzeko, ekintza berretsi behar duzu.

> **Proiektu ez-ofizial eta independentea da. Hospitality Intelligence Technologies, S.L. enpresak garatzen eta mantentzen du konektorea, eta laguntza teknikoa ere ematen du.**
>
> Proiektu honek ez du loturarik Gesfiser Ibr, S.L. (Tukonta) enpresarekin, ezta haren babesik ere. Gesfiser Ibr, S.L. enpresak ez du software hau berrikusi, ez du software honetarako laguntza teknikorik ematen eta ez du haren funtzionamenduaren gaineko erantzukizunik hartzen.
>
> «Tukonta» jabearen marka erregistratua da eta bateragarritasuna adierazteko soilik erabiltzen da.
>
> Software honek ez du zerga-, lege- edo kontabilitate-aholkularitzarik eskaintzen.

## Pribatutasuna

Konektorea zure ordenagailuan exekutatzen da. Zure datuak ez dira Hospitality Intelligence Technologies, S.L. enpresaren zerbitzarietatik igarotzen. Konektorea erabiltzen duzunean, Tukontari egindako eskaeren emaitzak zure adimen artifizialeko laguntzaileari bidaltzen zaizkio, fakturen, bezeroen, hornitzaileen, diru-sarreren eta gastuen datuak barne. Laguntzaile horren hornitzaileak bere pribatutasun-politikaren arabera tratatu eta gorde ditzake datu horiek, baita Europar Batasunetik kanpo ere. Konektatu aurretik, ziurtatu laguntzailearen hornitzaileak datuak tratatzeko ezarritako baldintzek zure eskakizunak betetzen dituztela. [Pribatutasun-politika](https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md)

## Zer behar duzu?

- APIrako sarbidea duen Tukontako ordainpeko plana. Eskatu enpresaren titularrari API gako bat sortzeko Tukontaren web-aplikazioan, **Configuración → Claves de API** atalean. [Tukontaren API gakoen gida](https://developers.tukonta.com/empezar/autenticacion/)
- Claude Desktop, Codex App, Codex CLI edo Claude Code. Konektorea zure ordenagailuan dabil. Zerbitzariaren interfazea ingelesez, gaztelaniaz, euskaraz eta errusieraz dago erabilgarri. Hautatu hizkuntza enpresaren konexio-orrian edo ezarri `TUKONTA_MCP_LANG` aldagaiaren bidez. Lehenespenez, sistemaren hizkuntza erabiltzen da.

## Instalazioa

### Claude Desktop

Deskargatu zure ordenagailurako `.mcpb` fitxategia [GitHub Releases](https://github.com/hospinteltech/tukonta-mcp/releases) orritik. Egin klik bikoitza fitxategian eta jarraitu argibideei. Beste aukera bat da Claude Desktop aplikazioan **Settings → Extensions → Advanced settings → Install Extension…** irekitzea eta fitxategia hautatzea. [Claude Desktop instalatzeko gida](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

`.mcpb` paketeak sinatu gabe daude. Alderatu deskargatutako fitxategiaren SHA-256 hasha bertsio bereko `SHA256SUMS.txt` fitxategian dagokion balioarekin.

### Codex App, Codex CLI eta Claude Code

Instalatu Node.js 22 LTS (22.13 edo berriagoa) edo onartutako bertsio berriago bat, npm barne.

Ireki terminala txat-aplikazioa erabiltzen duzun ingurune berean eta exekutatu instalazio-komandoa.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup
```

Aukeratu konektatu nahi dituzun aplikazioak eta berrabiarazi. Codexen Tukontako gakoak badituzu, instalatzaileak biltegi babestu batera eraman nahi dituzun galdetuko dizu. [Garatzaileentzako eskuzko konfigurazioa](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#install-from-source)

`TUKONTA_API_KEY` ingurune-aldagaiaren bidez edo `config.json` fitxategiko `keyEnv` eremuaren bidez eskuz konfiguratutako profilek ez dute konexio-orria erabiltzen. [Pribatutasun-ohar](#pribatutasuna) bera aplikatzen zaie.

## Lehen urratsak

Hasi Sandboxekin, Tukontaren proba-ingurunearekin. Erabili lehen konexioa egiteko, eskaerak probatzeko eta aurrebista-txartelek eta berrespenek nola funtzionatzen duten ikasteko. Hasieran, zure enpresaren, bezeroen, hornitzaileen eta produktuen datuak kopiatzen dira Sandboxera. Ez da fakturarik, gasturik edo diru-sarrerarik kopiatzen. Sandboxen sortutako fakturak proba-dokumentu gisa markatzen dira. Ez da ezer bidaltzen Ogasunera. Fakturak dituzten mezuak Tukontako zure kontuaren helbide elektronikora soilik bidaltzen dira. Sandboxen gehienez 100 faktura sor ditzakezu hilean eta fakturak dituzten 20 mezu elektroniko bidali egunean. Sandboxeko gako bat lortzeko, enpresaren titularrak **Configuración → Claves de API** irekitzen du Tukontan eta **Crear entorno de pruebas** aukeratzen du. Sandboxeko gakoak `tuk_test_` aurrizkiarekin hasten dira. Eroso sentitzen zarenean, gehitu Produkzioko konexio bat zure benetako erregistroetarako. Bi konexioak mantendu ditzakezu eta enpresa txatean aukeratu. [Tukontaren Sandbox](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

1. Ireki txat berri bat eta idatzi **«Gehitu enpresa bat»**.
2. Egin klik estekan zure ordenagailuko konfigurazio-orria irekitzeko. Sartu han Tukontaren API gakoa eta hautatu **Egiaztatu**.
3. Egiaztatu enpresaren izena, identifikazio fiskaleko zenbakia (NIF) eta ingurunea. Hautatu **Gorde** eta itzuli txatera.

Probatu eskaera hauetakoren bat txatean.

- «Erakutsi konektatuta dauzkadan enpresak».
- «Erakutsi kobratu gabe dauden azaroko fakturak».
- «Alderatu azaroko gastuak kalkulu-orri honekin».
- «Prestatu faktura-zirriborro bat Rivera bezeroarentzat, bi aholkularitza-ordurengatik, orduko 50 € gehi BEZa».
- «Jaulki faktura bat zirriborro honetatik abiatuta, SERIE1 seriean (serie)».
- «Bidali F2026-3 faktura bezeroari posta elektronikoz».

Konexio bat aldatzeko, enpresa lehenetsi bat ezartzeko edo konexio bat kentzeko ere eska dezakezu. Konexio bat kentzean, konexio hori eta hari dagokion gakoa ezabatzen dira ordenagailutik. Erregistroak Tukontan geratzen dira.

## Segurtasuna

- Konexio berriekin datuak irakur daitezke. Aldaketak egiteko, enpresaren titularrak idazteko baimena gaitu behar du konexioan, baita baimen hori duen gakoa eman ere.
- Tukontan ezer aldatu aurretik, txatak aurrebista erakusten du eta zure berrespenaren zain geratzen da. Produkzioan, eragiketa hauetarako nahitaezkoa da berrespen-leihoa duen aplikazio bat erabiltzea (adibidez, Codex). [Berrespen-arauak](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/write-design.md#production)
  - Faktura bat jaulkitzea, jaulkipena desegitea, jaulkitako faktura bat editatzea edo faktura bat posta elektronikoz bidaltzea.
  - Bezero, hornitzaile edo dokumentu bat ezabatzea.
  - Berretsitako gastu bat editatzea (oharra eta ordainketa-egutegia barne), gastua zirriborro-egoerara itzultzea, gastuari PDF bat eranstea edo erantsitako PDFa ordeztea.
  - Faktura, gastu edo diru-sarrera batean kobrantza edo ordainketa bat markatzea edo marka kentzea.
  - Diru-sarrera baten kobrantza-egutegia aldatzea, gutxienez kuota bat kobratutzat markatuta badago.
  - Faktura-zirriborro baten kobrantza-egutegian, kobratutzat markatutako kuota baten marka, zenbatekoa edo data aldatzea, edo kobratutzat markatutako kuota bat gehitzea edo kentzea.
  - Faktura, gastu edo diru-sarrera bat sortzea, ordainketaren bat dagoeneko ordaindutzat edo kobratutzat markatuta badago.
- Eragiketa txatean berresten bada, zerbitzariak ezin du egiaztatu nork eman duen baimena. Laguntzaileak berak ere eman dezake baimena. Produkzioko enpresetarako, hautatu **Berretsi idazketa bakoitza elkarrizketa-koadro batean** aukera enpresaren konexio-orrian.
- Sandbox proba-ingurunea da. Produkzioak enpresaren benetako datuak erabiltzen ditu eta erantzunek `PRODUCTION —` marka dute. Berretsi aurretik, egiaztatu enpresa eta ingurunea aurrebistan.
- Sartu API gakoa tokiko konfigurazio-orrian soilik. Konektoreak sistemako biltegi seguruan gordetzen du. Biltegia erabilgarri ez badago, zure erabiltzaile-kontuak soilik atzi dezakeen fitxategi batean gordetzen du.

## Tresnak

Eskatu behar duzuna zeure hitzekin. Txat-aplikazioak tresna aukeratzen du.

| Tresna | Zer egiten du |
|---|---|
| `list_companies` | Enpresen konexioak, inguruneak eta baimenak zerrendatzen ditu. |
| `add_company` | Enpresa bat konektatzeko orria irekitzen du. |
| `update_company` | Lehendik dagoen konexio baten ezarpenak irekitzen ditu. |
| `remove_company` | Berretsi ondoren, konexioa eta gordetako gakoa kentzen ditu. |
| `set_default_company` | Enpresa lehenetsia ezartzen du. |
| `get_company` | Enpresaren datuak, faktura-serieak eta jarduerak erakusten ditu. |
| `find_party` | Bezeroak edo hornitzaileak bilatzen ditu. |
| `get_party` | Bezero edo hornitzaile baten fitxa irekitzen du. |
| `list_documents` | Fakturak, gastuak edo diru-sarrerak zerrendatzen ditu iragazkiekin. |
| `get_document` | Faktura, gastu edo diru-sarrera jakin baten fitxa irekitzen du. |
| `get_invoice_pdf` | Faktura baten PDFa zure ordenagailuan gordetzen du. |
| `prepare_party` | Bezero edo hornitzaile bat sortzeko, editatzeko edo ezabatzeko ekintza prestatzen du. |
| `prepare_invoice` | Faktura-zirriborro bat sortzeko edo editatzeko ekintza prestatzen du. |
| `prepare_issue_invoice` | Hautatutako seriean faktura jaulkitzeko aurrebista erakusten du. |
| `prepare_invoice_correction` | Faktura zuzentzaile baten zirriborroa sortu, jaulkitako faktura bat editatu edo hura zirriborro-egoerara itzuli aurretik, aurrebista erakusten du. |
| `prepare_email_invoice` | Faktura edo zirriborroa eta hartzailea erakusten ditu. |
| `prepare_expense` | Gastu bat sortzeko, editatzeko edo haren egoera aldatzeko ekintza prestatzen du. |
| `prepare_attach_expense_pdf` | Lehendik dagoen gastu bati PDFa eransteko edo gastu horren PDFa ordezteko ekintza prestatzen du. |
| `prepare_income` | Kanpoko dokumentu bateko diru-sarrera erregistratu edo editatzeko ekintza prestatzen du. |
| `prepare_delete_document` | Faktura-zirriborroa, gastua edo diru-sarrera ezaba badaiteke, haren aurrebista erakusten du ezabatu aurretik. |
| `prepare_payment` | Kobrantza edo ordainketa bat markatu edo hari marka kendu aurretik, aurrebista erakusten du. |
| `confirm_operation` | Ekintza bat haren aurrebistatik berresten du. |

[APIaren estaldura eta iragazkiak](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/api-coverage.md) · [Gastuak zerrenda batekin nola alderatu](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#expense-reconciliation-and-result-completeness)

## Eguneratu, egiaztatu eta desinstalatu

Claude Desktop luzapena eguneratzeko, deskargatu `.mcpb` fitxategi berria eta ireki. Kentzeko, erabili Claude Desktop aplikazioko luzapenen ezarpenak.

Terminaletik egindako instalazioa eguneratzeko edo aurreko bertsio batera itzultzeko, exekutatu berriro konfigurazio-komandoa nahi duzun [npm paketearen bertsioarekin](https://www.npmjs.com/package/@hospinteltech/tukonta-mcp?activeTab=versions).

Exekutatu egiaztapen-komandoa instalatutako bertsioa ikusteko eta konexioa egiaztatzeko.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup --check
```

Konektorea kentzeko, exekutatu komando hau.

```sh
npx -y @hospinteltech/tukonta-mcp@latest uninstall
```

Desinstalatzaileak bereiz galdetzen du enpresen konexioak eta gordetako gakoak ezabatu nahi dituzun.

## Arazoak konpontzea

- **Tukontak edo konfigurazioak huts egiten du futbol-partidetan (Espainian).** Epailearen aginduz, Movistarrek, O2k, Vodafonek, MásOrangek, Digik eta haien azpimarkek IP helbideak blokeatzen dituzte LaLigak eskatuta, partidak jokatzen ari direnean, gehienetan asteburuetan. Blokeoek Cloudflareko IP helbide partekatuei ere eragiten diete. Tukontaren APIak, npm-k eta nodejs.org-ek Cloudflare erabiltzen dute. Horregatik, txateko eskaerek, instalazio-komandoak edo eguneratze batek huts egin dezakete, nahiz eta beste webgune batzuk ondo ibili. Txatean «Ezin izan da api.tukonta.com ostalariarekin konektatu…» bezalako errore bat agertzen da. Itxaron partida amaitu arte eta saiatu berriro, edo erabili beste konexio bat, adibidez, beste operadore baten datu mugikorrak edo VPN bat. VPN helbide batzuk ere blokeatuta daude. [Egiaztatu blokeorik dagoen une honetan](https://hayahora.futbol/) · [Blokeoei buruz (bandaancha.eu)](https://bandaancha.eu/bloqueos-futbol)
- **Konexio- edo Cloudflare-errorea.** Egiaztatu Interneteko konexioa eta saiatu Tukonta nabigatzailean irekitzen. Cloudflarek sarbidea blokeatzen badu, jarri harremanetan sareko administratzailearekin.
- **Terminaleko komandoa gelditu egiten da edo errorea ematen du.** Eguneratu Node.js eta npm, eta exekutatu berriro komandoa.
- **Codex Windowsen.** Codex WSL ingurunean erabiltzen baduzu, exekutatu konfigurazio-komandoa ingurune horretan. Codex zuzenean Windowsen erabiltzen baduzu, exekutatu komandoa PowerShellen. Konektorea instalatu ondoren, berrabiarazi Codex.
- **Konektorearen tresnak ez dira agertzen edo enpresa baten konexioak huts egiten du.** Berrabiarazi aplikazioa eta erabili goiko egiaztapen-komandoa. Gehitu `--verbose` xehetasun gehiago ikusteko. [Arazoak konpontzeko urrats gehiago](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#troubleshooting)

## Laguntza

Hospitality Intelligence Technologies, S.L. enpresak garatzen du konektorea eta laguntza teknikoa ematen du. Galderak egiteko eta akatsak jakinarazteko, erabili [GitHub Issues](https://github.com/hospinteltech/tukonta-mcp/issues). Segurtasun-arazoak jakinarazteko, erabili [ahultasunak modu pribatuan jakinarazteko kanala](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md).

Tukontaren laguntza-zerbitzuak ez ditu konektore honi buruzko kontsultak artatzen. Jarri harremanetan Tukontarekin zure Tukonta kontuari buruzko gaietarako soilik.

## Lizentzia

MIT © HospIntelTech. [Lizentziaren testua](LICENSE)

## Ekarpenak eta segurtasuna

[Nola egin ekarpenak](https://github.com/hospinteltech/tukonta-mcp/blob/main/CONTRIBUTING.md) · [Nola jakinarazi segurtasun-arazo bat](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md)
