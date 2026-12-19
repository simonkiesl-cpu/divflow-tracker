# Privater DivFlow-Marktdaten-Worker

Der Worker startet einmal täglich um 04:07 UTC und aktualisiert Marktdaten in Cloudflare KV. Er ruft nur Kennungen aus scripts/tickers.json ab. Die Liste wird lokal aus dem Trade-Republic-Export auf aktuelle Nettobestände gefiltert. Portfolio-Bestände, Stückzahlen, Transaktionen und Broker-Zugangsdaten werden nicht an den Worker gesendet.

## Cloudflare Einrichtung

1. Installiere Wrangler lokal: npm install --save-dev wrangler und melde dich mit npx wrangler login an.
2. Erstelle den KV-Speicher mit npx wrangler kv namespace create DIVFLOW_MARKET_DATA und trage die ausgegebene ID anstelle des Platzhalters in wrangler.toml ein.
3. Deploye mit npx wrangler deploy.
4. Lege die beiden Worker-Secrets an:
   - npx wrangler secret put EODHD_API_TOKEN — EOD Historical Data API-Schlüssel.
   - npx wrangler secret put DIVFLOW_READ_TOKEN — langer, zufälliger Leseschlüssel (mindestens 32 zufällige Bytes).
5. Nach dem täglichen Lauf erscheinen die verfügbaren Daten im Endpunkt. Die erste Befüllung kann mehrere Tage dauern.
6. Kopiere die Worker-URL und den Leseschlüssel in der App unter Import → Privater Marktdaten-Endpunkt. Der Leseschlüssel bleibt nur in diesem Browser und wird nicht in Backup-JSON exportiert.

## Kennungen nach einem neuen TR-Export aktualisieren

Der Helper liest den CSV-Export lokal und ersetzt scripts/tickers.json durch Kennungen, deren Nettobestand noch positiv ist. Er schreibt keine Mengen oder Transaktionen:

\`\`\`sh
python3 scripts/update_tickers_from_tr_export.py ~/Downloads/Transaktionsexport.csv
\`\`\`

Zum Prüfen ohne Änderungen:

\`\`\`sh
python3 scripts/update_tickers_from_tr_export.py --check ~/Downloads/Transaktionsexport.csv
\`\`\`

Kontrolliere danach git diff scripts/tickers.json und committe nur diese öffentliche Kennungsliste. Beim nächsten Cron-Lauf entfernt der Worker zuvor vorhandene, inzwischen nicht mehr aktive Assets aus dem KV-Datensatz.

## Aufrufvolumen und Prognose

Der Worker begrenzt EODHD-Anfragen pro Lauf auf 20. Auch ISIN-Suchen und fehlgeschlagene Anfragen zählen. Nach der Zuordnung benötigen 12 Wertpapiere und 3 Coins typischerweise 15 Kursabfragen pro Tag. Die übrigen 5 Aufrufe aktualisieren Dividenden reihum. Bei 12 Wertpapieren dauert ein vollständiger Dividendenzyklus etwa 3 Tage. Neue oder nicht auflösbare ISINs benötigen zusätzliche Suchaufrufe und können die erste Befüllung verzögern. Bei mehr als 15 Positionen rotieren auch die Kurse. Nicht verfügbare Daten bleiben auf dem letzten bekannten Stand.

Der Tageszähler gilt für diesen Worker-Lauf. Weitere Anwendungen mit demselben EODHD-Schlüssel verbrauchen ebenfalls das Anbieterlimit. Der Free-Plan begrenzt außerdem die verfügbare Historie auf ein Jahr. Siehe [EODHD API-Limits](https://eodhd.com/financial-apis/api-limits) und [Tarife](https://eodhd.com/pricing/).

Wechselkurse kommen vom Frankfurter-Dienst auf Basis der EZB-Referenzkurse. Die Dividendenprognose verwendet die Ausschüttungssumme der letzten zwölf Monate; das ist eine Schätzung, keine offiziell gemeldete Forward-Jahresrate.

Der Worker bietet GET /market-data nur mit Authorization: Bearer <Leseschlüssel> an. GET /health meldet nur, dass der Worker läuft. EODHD-Daten werden nicht in GitHub committet. Das bestehende market_data.json bleibt ein Fallback für Browser ohne eingerichteten privaten Endpunkt.
