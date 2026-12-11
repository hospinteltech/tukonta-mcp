[English](README.md) · [Español](README.es.md) · Euskara · [Русский](README.ru.md)

# Tukonta MCP (ez-ofiziala)

Tukonta MCPk Tukonta zure ordenagailuko txat-aplikazioarekin lotzen du. Fakturak (factura), gastuak (gasto) eta diru-sarrerak (ingreso) kontsulta ditzakezu, gastuak kalkulu-orri batekin alderatu eta fakturen zirriborroak (borrador) prestatu. Faktura bat jaulkitzeko (emitir) edo posta elektronikoz bidaltzeko, ekintza berretsi behar duzu.

> Komunitatearen proiektu ez-ofiziala. Proiektuak ez du loturarik Gesfiser Ibr, S.L. (Tukonta) enpresarekin, eta ez du haren onarpenik edo laguntzarik jasotzen. «Tukonta» titularraren marka erregistratua da, eta hemen bateragarritasuna adierazteko soilik erabiltzen da. Software honek ez du zerga-, lege- edo kontabilitate-aholkurik ematen.

## Zer behar duzu?

- APIrako sarbidea duen Tukontako ordainpeko plana. Eskatu enpresaren titularrari API gakoa sortzeko Tukontaren web aplikazioan, **Configuración → Claves de API** atalean. [Tukontaren API gakoen gida](https://developers.tukonta.com/empezar/autenticacion/)
- Claude Desktop, Codex App edo CLI, edo Claude Code. Tukonta MCP zure ordenagailuan dabil. Zerbitzariaren interfazea ingelesez, gaztelaniaz, euskaraz eta errusieraz dago erabilgarri. Hautatu hizkuntza enpresaren konexio-orrian edo ezarri `TUKONTA_MCP_LANG` aldagaiaren bidez. Lehenespenez, sistemaren hizkuntza erabiltzen da.

## Instalazioa

> Atariko bertsioa: npm paketea eta Claude Desktop paketeak oraindik argitaratu gabe daude. Iturburu-kodetik instalatzeko, ikusi [docs/development.md](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md).

### Claude Desktop

Bertsio bat argitaratzen denean, deskargatu zure ordenagailurako `.mcpb` fitxategia [GitHub Releases](https://github.com/hospinteltech/tukonta-mcp/releases) orritik. Egin klik bikoitza fitxategian eta jarraitu argibideei. Claude Desktop aplikazioan **Settings → Extensions → Advanced settings → Install Extension…** ireki eta fitxategia hauta dezakezu. [Claude Desktop instalatzeko gida](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

`.mcpb` paketeak sinatu gabe daude. Alderatu deskargatutako fitxategiaren SHA-256 hasha bertsio bereko `SHA256SUMS.txt` fitxategian dagokion balioarekin.

### Codex App edo CLI eta Claude Code

Instalatu Node.js 22 LTS (22.13 edo berriagoa) edo onartutako bertsio berriago bat, npm barne.

Ireki terminala txat-aplikazioa erabiltzen duzun ingurune berean eta exekutatu instalazio-komandoa.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 setup
```

Aukeratu konektatu nahi dituzun aplikazioak eta berrabiarazi. Codexen Tukontako gakoak badituzu, instalatzaileak biltegi babestu batera eraman nahi dituzun galdetuko dizu. [Garatzaileentzako eskuzko konfigurazioa](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#install-from-source)

## Lehen urratsak

Hasi Sandboxekin, Tukontaren proba-ingurunearekin. Erabili lehen konexioa egiteko, eskaerak probatzeko eta aurrebista-txartelek eta berrespenek nola funtzionatzen duten ikasteko. Sandbox zure enpresaren, bezeroen, hornitzaileen eta produktuen kopiarekin hasten da, fakturarik, gasturik eta diru-sarrerarik gabe. Sandboxeko fakturak proba-dokumentu gisa markatzen dira. Ez da ezer bidaltzen Ogasunera, eta fakturen mezuak Tukontako zure kontuaren helbide elektronikora bakarrik bidaltzen dira. Sandboxek hilean 100 faktura onartzen ditu, eta egunean 20 mezu fakturak posta elektronikoz bidaltzeko. Sandboxeko gako bat lortzeko, enpresaren titularrak **Configuración → Claves de API** irekitzen du Tukontan eta **Crear entorno de pruebas** aukeratzen du. Sandboxeko gakoak `tuk_test_` aurrizkiarekin hasten dira. Eroso sentitzen zarenean, gehitu Produkzioko konexio bat zure benetako erregistroetarako. Bi konexioak mantendu ditzakezu eta enpresa txatean aukeratu. [Tukontaren Sandbox](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

1. Ireki txat berri bat eta idatzi **«Gehitu enpresa bat»**.
2. Jarraitu estekari zure ordenagailuko konfigurazio-orrira. Sartu han Tukontaren API gakoa eta hautatu **Egiaztatu**.
3. Egiaztatu enpresaren izena, identifikazio fiskaleko zenbakia (NIF) eta ingurunea. Hautatu **Gorde** eta itzuli txatera.

Probatu eskaera hauetakoren bat txatean.

- «Erakutsi konektatuta dauzkadan enpresak».
- «Erakutsi azaroko kobratu gabeko fakturak».
- «Alderatu azaroko gastuak kalkulu-orri honekin».
- «Prestatu faktura-zirriborro bat Rivera bezeroarentzat, bi aholkularitza-ordurengatik, orduko 50 € gehi BEZa».
- «Jaulki zirriborro hau SERIE1 seriean (serie)».
- «Bidali F2026-3 faktura bezeroari posta elektronikoz».

Konexio bat aldatzeko, enpresa lehenetsi bat ezartzeko edo konexio bat kentzeko ere eska dezakezu. Konexio bat kentzean, konexioa eta gordetako gakoa ordenagailutik ezabatzen dira. Erregistroak Tukontan geratzen dira.

## Segurtasuna

- Konexio berriekin datuak irakur daitezke. Aldaketak egiteko, enpresaren titularrak idazteko baimena gaitu behar du konexioan, baita baimen hori duen gakoa eman ere.
- Tukontan ezer aldatu aurretik, txatak aurrebista erakusten du eta zure berrespenaren zain geratzen da. Produkzioan, erabili berrespen-leihoa duen aplikazio bat, adibidez Codex, faktura jaulkitzeko, jaulkipena desegiteko, jaulkitako faktura editatzeko edo postaz bidaltzeko, bezeroa, hornitzailea edo dokumentua ezabatzeko, berretsitako gastua editatzeko (oharra eta ordainketa-egutegia barne), zirriborrora itzultzeko edo haren PDFa erantsi edo ordezteko. Leihoa nahitaezkoa da faktura, gastu edo diru-sarrera baten ordainketa markatu edo desmarkatzeko ere, baita kobratutako ordainketak dituen diru-sarrera baten egutegia aldatzeko eta faktura-zirriborro baten egutegiko kobratutako kuota bat aldatzeko (kobrantza-marka, zenbatekoa edo data), gehitzeko edo kentzeko ere. Leihoa nahitaezkoa da, halaber, faktura, gastua edo diru-sarrera sortzean, ordainketaren bat dagoeneko ordaindutzat edo kobratutzat markatuta badago. [Berrespen-arauak](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/write-design.md#production)
- Txatean berrestean, zerbitzariak ezin du egiaztatu nork eman duen baimena. Laguntzaileak eman dezake. Produkzioko enpresetarako, eskatu berrespena elkarrizketa-koadroan.
- Sandbox proba-ingurunea da. Produkzioak enpresaren benetako datuak erabiltzen ditu eta erantzunek `PRODUCTION —` marka dute. Berretsi aurretik, egiaztatu enpresa eta ingurunea aurrebistan.
- Sartu API gakoa tokiko konfigurazio-orrian soilik. Tukonta MCPk sistemako biltegi seguruan gordetzen du. Biltegia erabilgarri ez badago, zure erabiltzaile-kontuak soilik atzi dezakeen fitxategi batean gordetzen du.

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
| `prepare_invoice_correction` | Jaulkitako faktura bat zuzendu, editatu edo zirriborro bihurtzeko ekintza prestatzen du. |
| `prepare_email_invoice` | Faktura edo zirriborroa eta hartzailea erakusten ditu. |
| `prepare_expense` | Gastu bat sortzeko, editatzeko edo haren egoera aldatzeko ekintza prestatzen du. |
| `prepare_attach_expense_pdf` | Lehendik dagoen gastu bati PDFa erantsi edo ordezteko ekintza prestatzen du. |
| `prepare_income` | Kanpoko dokumentu bateko diru-sarrera erregistratu edo editatzeko ekintza prestatzen du. |
| `prepare_delete_document` | Ezabatu daitekeen faktura-zirriborro, gastu edo diru-sarrera baten aurrebista erakusten du ezabatu aurretik. |
| `prepare_payment` | Ordainketa bat ordaindutzat markatzeko edo marka kentzeko ekintza prestatzen du. |
| `confirm_operation` | Ekintza bat haren aurrebistatik berresten du. |

[APIaren estaldura eta iragazkiak](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/api-coverage.md) · [Gastuak zerrenda batekin nola alderatu](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#expense-reconciliation-and-result-completeness)

## Eguneratu, egiaztatu eta desinstalatu

Claude Desktop luzapena eguneratzeko, deskargatu `.mcpb` fitxategi berria eta ireki. Kentzeko, erabili Claude Desktop aplikazioko luzapenen ezarpenak.

Terminaletik egindako instalazioa eguneratzeko edo aurreko bertsio batera itzultzeko, exekutatu berriro konfigurazio-komandoa nahi duzun [npm paketearen bertsioarekin](https://www.npmjs.com/package/@hospinteltech/tukonta-mcp?activeTab=versions).

Erabili egiaztapen-komandoa instalatutako bertsioa ikusteko eta konexioa egiaztatzeko.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 setup --check
```

Erabili desinstalazio-komandoa instalazioa kentzeko.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 uninstall
```

Desinstalatzaileak bereiz galdetzen du enpresen konexioak eta gordetako gakoak ezabatu nahi dituzun.

## Arazoak konpontzea

- **Tukontak edo konfigurazioak huts egiten du futbol-partidetan (Espainian).** Epailearen aginduz, Movistarrek, O2k, Vodafonek, MásOrangek, Digik eta haien azpimarkek IP helbideak blokeatzen dituzte LaLigak eskatuta, partidak jokatzen ari direnean, gehienetan asteburuetan. Blokeoek Cloudflareko IP helbide partekatuei ere eragiten diete. Tukontaren APIak, npm-k eta nodejs.org-ek Cloudflare erabiltzen dute. Horregatik, txateko eskaerek, instalazio-komandoak edo eguneratze batek huts egin dezakete, nahiz eta beste webgune batzuk ondo ibili. Txatean «Ezin izan da api.tukonta.com ostalariarekin konektatu…» bezalako errore bat agertzen da. Itxaron partida amaitu arte eta saiatu berriro, edo erabili beste konexio bat, adibidez, beste operadore baten datu mugikorrak edo VPN bat. VPN helbide batzuk ere blokeatuta daude. [Egiaztatu blokeorik dagoen une honetan](https://hayahora.futbol/) · [Blokeoei buruz (bandaancha.eu)](https://bandaancha.eu/bloqueos-futbol)
- **Konexio- edo Cloudflare-errorea.** Egiaztatu Interneteko konexioa eta saiatu Tukonta nabigatzailean irekitzen. Cloudflarek sarbidea blokeatzen badu, jarri harremanetan Tukontaren laguntza-zerbitzuarekin edo sareko administratzailearekin.
- **Terminaleko komandoa gelditu egiten da edo errorea ematen du.** Eguneratu Node.js eta npm, eta exekutatu berriro komandoa.
- **Codex Windowsen.** Codex WSL moduan badago, exekutatu konfigurazioa WSL barruan. Windows native moduan badago, exekutatu PowerShellen. Berrabiarazi Codex instalatu ondoren.
- **Tukontaren tresnak ez dira agertzen edo enpresa baten konexioak huts egiten du.** Berrabiarazi aplikazioa eta erabili goiko egiaztapen-komandoa. Gehitu `--verbose` xehetasun gehiago ikusteko. [Arazoak konpontzeko urrats gehiago](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#troubleshooting)

## Pribatutasuna

Txat-aplikazioak Tukontari egindako eskaeren emaitzak jasotzen ditu eta bere pribatutasun-politikaren arabera tratatzen ditu. [Pribatutasunari buruzko informazioa](https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md)

## Lizentzia

MIT © HospIntelTech. [Lizentziaren testua](LICENSE)

## Ekarpenak eta segurtasuna

[Nola egin ekarpenak](https://github.com/hospinteltech/tukonta-mcp/blob/main/CONTRIBUTING.md) · [Nola jakinarazi segurtasun-arazo bat](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md)
