# Bot-brug: handelen via de Bitvavo API

De bot-brug is een klein programma op je eigen Windows-pc. Het koppelt de Crypto Cockpit aan je Bitvavo-account via de officiële Bitvavo API. Je API-sleutel staat alleen op je pc: niet in de cockpit, niet op GitHub en niet in Claude.

```
Cockpit (browser op je pc)  ──►  Bot-brug (127.0.0.1:8787, jouw pc)  ──►  api.bitvavo.com
        jij bevestigt elke order       sleutel + veiligheidsgrenzen          ondertekende order
```

## Wat de brug kan

| Actie | Adres | Wat het doet |
|---|---|---|
| Status | `GET /api/status` | Stand (test/live/uit), budget, gebruikt, over, sleutel werkt? |
| Munten | `GET /api/markets` | Alle verhandelbare euromarkten op Bitvavo met hun minimum |
| Koers | `GET /api/price?market=BTC-EUR` | Actuele koers |
| Saldo | `GET /api/balance` | Je saldo per munt (sleutel met recht *Bekijken*) |
| Order | `POST /api/order` | Marktorder kopen (`amountQuote` in euro) of verkopen (`amount` in munten) |
| Logboek | `GET /api/orders` | Laatste 100 orders via de brug |
| Trader | `GET /api/trader` | Stand van de trader: aan/uit, munten, scores, bezit, wat hij deed |
| Trader instellen | `POST /api/trader` | Aan/uit, munten en instellingen (live aanzetten vraagt `confirmLive: true`) |
| Trader nu | `POST /api/trader/run` | Laat de trader meteen één keer controleren |

Elk verzoek heeft de toegangscode nodig (kop `X-Brug-Token`) en mag alleen komen van je cockpit-adres (`ALLOWED_ORIGINS`).

## Veiligheidsgrenzen (bewaakt door de brug zelf)

- `MODE=test`: orders worden gesimuleerd met de echte koers; er gaat niets naar Bitvavo. **Begin hiermee.**
- `MODE=live`: echte orders. `MODE=uit`: geen orders.
- `BUDGET_EUR=50`: nooit meer dan € 50 aan aankopen vanaf `BUDGET_FROM`.
- `MAX_ORDER_EUR=10`: maximaal € 10 per aankoop; minimaal € 5 (Bitvavo).
- `END_DATE=2026-12-31`: daarna geen orders meer.
- `ALLOWED_MARKETS=ALL`: alle euromarkten, of beperk tot bijvoorbeeld `BTC-EUR,ETH-EUR,NIGHT-EUR`.
- Handmatige orders bevestig je zelf in de cockpit.
- De **trader** plaatst alleen zelf orders als jij hem in het dashboard **AAN** zet. In `MODE=live` vraagt dat een extra bevestiging. Hij volgt dezelfde grenzen: budget, max per order, einddatum.
- De trader stopt vanzelf na de einddatum, bij `MODE=uit` en na 3 fouten op rij.

## Installeren (eenmalig, ±10 minuten)

1. **Node.js**: installeer de LTS-versie van <https://nodejs.org> (standaardopties).
2. **Bestanden**: download deze map `bridge` (op GitHub: *Code → Download ZIP*, pak uit) naar bijvoorbeeld `C:\Botlab\bridge`.
3. **API-sleutel bij Bitvavo**: log in op <https://account.bitvavo.com>, ga naar **Instellingen → API → Nieuwe API-sleutel**.
   - Naam: `Botlab`.
   - Rechten: **Bekijken** en **Handelen**. **Zet Opnemen nooit aan**: opnames via de API vragen geen 2FA.
   - **IP-whitelist**: vul het IP-adres van je internetverbinding thuis in (zoek op "wat is mijn IP").
   - Bevestig met je 2FA-code. **Kopieer het geheim meteen**: Bitvavo toont het maar één keer.
4. **Instellingen**: kopieer `.env.voorbeeld` naar `.env` en vul `BITVAVO_API_KEY` en `BITVAVO_API_SECRET` in. Laat `MODE=test` staan.
5. **Starten**: dubbelklik `start-brug.bat`. Het venster toont het adres en je **toegangscode**.
6. **Koppelen**: open de cockpit op dezelfde pc (<https://tedgoessens-dot.github.io/botlab-training/cockpit/>), kies **Echt geld**, en vul bij **Handelen via bot** het adres `http://127.0.0.1:8787` en de toegangscode in.

## Testen en live gaan met € 50

1. In `MODE=test`: plaats een paar testorders (bijvoorbeeld € 5 BTC). Controleer in de cockpit en in het brugvenster dat alles klopt.
2. Zet in `.env` `MODE=live`, sla op, sluit het brugvenster en start `start-brug.bat` opnieuw.
3. Het dashboard toont nu **LIVE · echt geld**. Elke order vraagt een bevestiging in een rood kader.
4. Controleer na je eerste echte order in de Bitvavo-app dat de aankoop er staat.

## Trader: automatisch handelen

De trader draait **in de brug**: hij blijft werken als de cockpit dicht is, zolang het zwarte venster openstaat. Je bedient hem in het dashboard (Echt geld) in het paneel **Trader**.

- **Aan/uit**: de grote schakelaar. Bovenaan het dashboard staat altijd een balk: rood **LIVE · ECHT GELD** of oranje **TEST · OEFENEN**, met daarnaast *Trader AAN* of *Trader uit*.
- **Munten**: tik je favorieten aan (maximaal 10).
- **Werkwijze**: elke paar minuten bekijkt hij per munt de 15-minutenkoersen met 6 methodes (RSI, Bollinger, trend EMA 20/50, MACD, Heikin-Ashi, uitbraak). Score ≥ +0,33 → kopen. Verkopen bij je winstdoel, bij de stop-loss, of bij een verkoopsignaal met minstens 1% winst.
- **Instellingen** (standaard): € 5 per aankoop, winstdoel +3%, stop-loss −5%, 80% verkopen bij het doel, max 6 orders per dag, 60 min wachten na een aankoop, max 2 aankopen per munt, elke 5 min controleren.
- **Begin in `MODE=test`**: dan zie je wat de trader zou doen zonder geld uit te geven.
- De trader verkoopt alleen wat hij zelf kocht. Zijn stand staat in `trader.json` (niet op GitHub).

Dit is geen financieel advies. Een marktorder kun je niet terugdraaien.

## Goed om te weten

- De brug draait alleen zolang het venster open is en werkt vanaf de pc waarop hij draait (niet vanaf je telefoon).
- Bitvavo vraagt bij elke API-order een `operatorId` (een vast getal per bot); de brug stuurt `OPERATOR_ID` mee.
- Bitvavo staat 1000 gewichtspunten per minuut toe; de brug blijft daar ruim onder.
- Geen financieel advies. Crypto kan sterk dalen; leg alleen in wat je kunt missen.

Documentatie: <https://docs.bitvavo.com/docs/rest-api/introduction/> · Order plaatsen: <https://docs.bitvavo.com/docs/rest-api/create-order> · operatorId: <https://support.bitvavo.com/hc/en-us/articles/37469511891985-What-is-the-operatorId-and-why-is-it-required>
