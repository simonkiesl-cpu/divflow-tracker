import json
import datetime
import yfinance as yf
import pandas as pd

def get_fx_rates():
    """Holt aktuelle Wechselkurse zu EUR (wie viel EUR ist 1 Einheit Fremdwährung wert)."""
    pairs = {
        "EUR": 1.0,
        "USD": "USDEUR=X",
        "GBP": "GBPEUR=X",
        "GBp": "GBPEUR=X", # Pence wird unten durch 100 geteilt
        "CHF": "CHFEUR=X",
        "CAD": "CADEUR=X",
        "JPY": "JPYEUR=X"
    }
    rates = {"EUR": 1.0}
    for curr, symbol in pairs.items():
        if curr == "EUR":
            continue
        try:
            ticker = yf.Ticker(symbol)
            hist = ticker.history(period="2d")
            if not hist.empty:
                val = float(hist['Close'].iloc[-1])
                rates[curr] = val / 100.0 if curr == "GBp" else val
        except Exception as e:
            print(f"Fehler bei FX {curr}: {e}")
            rates[curr] = 1.0
    return rates

def infer_frequency(dividends_series):
    """Schätzt die Ausschüttungsfrequenz anhand der letzten 12 Monate."""
    if dividends_series is None or dividends_series.empty:
        return 0
    one_year_ago = pd.Timestamp.now(tz=dividends_series.index.tz) - pd.DateOffset(days=370)
    recent = dividends_series[dividends_series.index >= one_year_ago]
    count = len(recent)
    if count >= 10:
        return 12 # Monatlich
    elif count >= 3:
        return 4  # Quartalsweise
    elif count == 2:
        return 2  # Halbjährlich
    elif count == 1:
        return 1  # Jährlich
    return 0

def main():
    with open("scripts/tickers.json", "r", encoding="utf-8") as f:
        config = json.load(f)

    fx_rates = get_fx_rates()
    output = {
        "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "fxToEur": fx_rates,
        "assets": {}
    }

    for item in config["assets"]:
        symbol = item["ticker"]
        print(f"Lade Daten für {symbol}...")
        try:
            t = yf.Ticker(symbol)
            info = t.info or {}
            hist = t.history(period="5d")
            
            price = float(hist['Close'].iloc[-1]) if not hist.empty else info.get("currentPrice", 0.0)
            currency = info.get("currency", "EUR")
            
            # Dividenden-Daten extrahieren
            divs = t.dividends
            freq = infer_frequency(divs)
            last_div = float(divs.iloc[-1]) if (divs is not None and not divs.empty) else 0.0
            
            # Ex-Dividend Date & Pay Date aus info/calendar extrahieren
            ex_date_ts = info.get("exDividendDate")
            ex_date = datetime.datetime.fromtimestamp(ex_date_ts, tz=datetime.timezone.utc).strftime("%Y-%m-%d") if ex_date_ts else None
            
            # Zahltag (falls im Kalender verfügbar)
            pay_date = None
            try:
                cal = t.calendar
                if isinstance(cal, dict) and "Dividend Date" in cal and cal["Dividend Date"]:
                    d = cal["Dividend Date"]
                    pay_date = d.strftime("%Y-%m-%d") if hasattr(d, "strftime") else str(d)
            except Exception:
                pass

            # Historische Ausschüttungsmonate für Kalender-Prognose (1-12)
            pay_months = []
            if divs is not None and not divs.empty:
                one_year_ago = pd.Timestamp.now(tz=divs.index.tz) - pd.DateOffset(days=370)
                recent_divs = divs[divs.index >= one_year_ago]
                pay_months = sorted(list(set(recent_divs.index.month.tolist())))

            asset_data = {
                "ticker": symbol,
                "isin": item.get("isin", ""),
                "name": item.get("name", info.get("shortName", symbol)),
                "type": item.get("type", "stock"),
                "currency": currency,
                "price": price,
                "priceEur": price * fx_rates.get(currency, 1.0),
                "lastDividend": last_div,
                "lastDividendEur": last_div * fx_rates.get(currency, 1.0),
                "frequency": freq,
                "exDividendDate": ex_date,
                "payDate": pay_date,
                "payMonths": pay_months,
                "stakingApy": item.get("stakingApy", 0.0)
            }
            output["assets"][symbol] = asset_data
            if item.get("isin"):
                output["assets"][item["isin"]] = asset_data

        except Exception as e:
            print(f"Fehler bei {symbol}: {e}")

    with open("market_data.json", "w", encoding="utf-8") as f:
        json.dump(output, f, indent=2, ensure_ascii=False)
    print("market_data.json erfolgreich aktualisiert.")

if __name__ == "__main__":
    main()
