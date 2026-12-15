import datetime
import json
import math
import os

import pandas as pd
import yfinance as yf


DATA_PATH = "market_data.json"
DIVIDEND_HISTORY_YEARS = 15


def finite_number(value):
    """Return a JSON-safe finite float, or None for missing/invalid values."""
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def load_previous_data():
    """Read the last snapshot, tolerating the old non-standard NaN values."""
    try:
        with open(DATA_PATH, "r", encoding="utf-8") as file:
            return json.load(file, parse_constant=lambda _value: None)
    except (OSError, json.JSONDecodeError):
        return {}


def get_fx_rates(previous_rates):
    """Return EUR per currency unit; retain the last good quote on fetch errors."""
    pairs = {
        "USD": ("USDEUR=X", 1.0),
        "GBP": ("GBPEUR=X", 1.0),
        "GBp": ("GBPEUR=X", 0.01),
        "CHF": ("CHFEUR=X", 1.0),
        "CAD": ("CADEUR=X", 1.0),
        "JPY": ("JPYEUR=X", 1.0),
    }
    rates = {"EUR": 1.0}

    for currency, (symbol, multiplier) in pairs.items():
        value = None
        try:
            history = yf.Ticker(symbol).history(period="2d")
            if not history.empty:
                value = finite_number(history["Close"].dropna().iloc[-1])
        except Exception as error:
            print(f"Fehler bei FX {currency}: {error}")

        if value is not None and value > 0:
            rates[currency] = value * multiplier
        else:
            previous = finite_number(previous_rates.get(currency))
            rates[currency] = previous if previous is not None and previous > 0 else 1.0
    return rates


def infer_frequency(dividends_series):
    """Estimate a payment cadence from the last 370 days of events."""
    if dividends_series is None or dividends_series.empty:
        return 0
    cutoff = (datetime.date.today() - datetime.timedelta(days=370)).isoformat()
    recent_count = sum(
        1 for event_date in dividends_series.index
        if pd.Timestamp(event_date).date().isoformat() >= cutoff
    )
    if recent_count >= 10:
        return 12
    if recent_count >= 3:
        return 4
    if recent_count == 2:
        return 2
    if recent_count == 1:
        return 1
    return 0


def as_iso_date(value):
    """Convert provider date values to YYYY-MM-DD where possible."""
    if value is None:
        return None
    try:
        timestamp = pd.Timestamp(value)
        if pd.isna(timestamp):
            return None
        return timestamp.date().isoformat()
    except (TypeError, ValueError, OverflowError):
        return None


def previous_asset(previous_assets, item):
    for key in (item.get("ticker"), item.get("isin")):
        if key and isinstance(previous_assets.get(key), dict):
            return previous_assets[key]
    return {}


def main():
    with open("scripts/tickers.json", "r", encoding="utf-8") as file:
        config = json.load(file)

    previous = load_previous_data()
    previous_assets = previous.get("assets", {}) if isinstance(previous.get("assets"), dict) else {}
    previous_fx = previous.get("fxToEur", {}) if isinstance(previous.get("fxToEur"), dict) else {}
    fx_rates = get_fx_rates(previous_fx)
    updated_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    output = {"updatedAt": updated_at, "fxToEur": fx_rates, "assets": {}}

    for item in config.get("assets", []):
        symbol = item["ticker"]
        old = previous_asset(previous_assets, item)
        print(f"Lade Daten für {symbol}...")

        try:
            ticker = yf.Ticker(symbol)
            try:
                info = ticker.info or {}
            except Exception as error:
                print(f"Info für {symbol} nicht verfügbar: {error}")
                info = {}

            try:
                price_history = ticker.history(period="5d")
            except Exception as error:
                print(f"Kurse für {symbol} nicht verfügbar: {error}")
                price_history = pd.DataFrame()

            price = None
            if not price_history.empty and "Close" in price_history:
                closes = price_history["Close"].dropna()
                if not closes.empty:
                    price = finite_number(closes.iloc[-1])
            if price is None:
                price = finite_number(info.get("currentPrice"))
            if price is None:
                price = finite_number(old.get("price"))

            currency = info.get("currency") or old.get("currency") or "EUR"
            fx_rate = finite_number(fx_rates.get(currency))
            if fx_rate is None or fx_rate <= 0:
                fx_rate = 1.0
            price_eur = price * fx_rate if price is not None else finite_number(old.get("priceEur"))

            history_fetched = False
            dividend_events = old.get("dividendHistory", [])
            frequency = int(old.get("frequency") or 0)
            last_dividend = finite_number(old.get("lastDividend"))
            pay_months = old.get("payMonths", [])
            try:
                dividends = ticker.dividends
                if dividends is not None:
                    if dividends.empty and old.get("dividendHistory"):
                        raise ValueError("Yahoo lieferte eine leere Reihe; bisherige Historie bleibt erhalten.")
                    history_fetched = True
                    cutoff = datetime.date.today() - datetime.timedelta(days=365 * DIVIDEND_HISTORY_YEARS)
                    dividend_events = []
                    for event_date, event_amount in dividends.items():
                        event_day = pd.Timestamp(event_date).date()
                        amount = finite_number(event_amount)
                        if event_day >= cutoff and amount is not None:
                            dividend_events.append({
                                "date": event_day.isoformat(),
                                "amount": amount,
                                "currency": currency,
                            })
                    dividend_events.sort(key=lambda event: event["date"])
                    frequency = infer_frequency(dividends)
                    last_dividend = dividend_events[-1]["amount"] if dividend_events else 0.0
                    recent_cutoff = (datetime.date.today() - datetime.timedelta(days=370)).isoformat()
                    pay_months = sorted({
                        int(event["date"][5:7])
                        for event in dividend_events
                        if event["date"] >= recent_cutoff
                    })
            except Exception as error:
                print(f"Dividendenhistorie für {symbol} nicht verfügbar: {error}")

            if not isinstance(dividend_events, list):
                dividend_events = []
            history_available = history_fetched or bool(old.get("dividendHistoryAvailable"))

            reported_rate = finite_number(info.get("dividendRate"))
            if reported_rate is None:
                reported_rate = finite_number(old.get("reportedAnnualDividend"))
            reported_rate_eur = reported_rate * fx_rate if reported_rate is not None else None

            ex_date = None
            ex_date_ts = finite_number(info.get("exDividendDate"))
            if ex_date_ts is not None and ex_date_ts > 0:
                ex_date = datetime.datetime.fromtimestamp(
                    ex_date_ts, tz=datetime.timezone.utc
                ).date().isoformat()
            if ex_date is None:
                ex_date = old.get("exDividendDate")

            pay_date = None
            try:
                calendar = ticker.calendar or {}
                if isinstance(calendar, dict):
                    pay_date = as_iso_date(calendar.get("Dividend Date"))
                    if ex_date is None:
                        ex_date = as_iso_date(calendar.get("Ex-Dividend Date"))
            except Exception:
                pass
            if pay_date is None:
                pay_date = old.get("payDate")

            asset_data = {
                "ticker": symbol,
                "isin": item.get("isin", ""),
                "name": item.get("name") or info.get("shortName") or old.get("name") or symbol,
                "type": item.get("type", old.get("type", "stock")),
                "currency": currency,
                "price": price,
                "priceEur": price_eur,
                "lastDividend": last_dividend if last_dividend is not None else 0.0,
                "lastDividendEur": (
                    last_dividend * fx_rate
                    if last_dividend is not None
                    else finite_number(old.get("lastDividendEur")) or 0.0
                ),
                "frequency": frequency,
                "reportedAnnualDividend": reported_rate,
                "reportedAnnualDividendEur": reported_rate_eur,
                "dividendHistory": dividend_events,
                "dividendHistoryAvailable": history_available,
                "dividendHistoryUpdatedAt": updated_at if history_fetched else old.get("dividendHistoryUpdatedAt"),
                "exDividendDate": ex_date,
                "payDate": pay_date,
                "payMonths": pay_months if isinstance(pay_months, list) else [],
                "stakingApy": finite_number(item.get("stakingApy", old.get("stakingApy", 0.0))) or 0.0,
                "priceUpdatedAt": updated_at if price is not None else old.get("priceUpdatedAt"),
            }
            output["assets"][symbol] = asset_data
            if item.get("isin"):
                output["assets"][item["isin"]] = asset_data
        except Exception as error:
            print(f"Fehler bei {symbol}: {error}")
            if old:
                old_copy = dict(old)
                old_copy["dataStatus"] = "stale"
                output["assets"][symbol] = old_copy
                if item.get("isin"):
                    output["assets"][item["isin"]] = old_copy
            else:
                print(f"Keine vorherigen Daten für {symbol}; Asset wird ausgelassen.")

    # Strict JSON serialization rejects NaN/Infinity instead of publishing a broken file.
    temporary_path = DATA_PATH + ".tmp"
    with open(temporary_path, "w", encoding="utf-8") as file:
        json.dump(output, file, indent=2, ensure_ascii=False, allow_nan=False)
        file.write("\n")
    os.replace(temporary_path, DATA_PATH)
    print("market_data.json erfolgreich und als striktes JSON aktualisiert.")


if __name__ == "__main__":
    main()
