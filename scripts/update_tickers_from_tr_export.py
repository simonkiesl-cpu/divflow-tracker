#!/usr/bin/env python3
"""Regenerate the public ticker list from a local Trade Republic CSV export.

Only currently held public identifiers are written to scripts/tickers.json.
Share quantities, transactions, amounts, and broker data are never written.
"""
import argparse
import csv
import json
import re
import sys
from collections import defaultdict
from decimal import Decimal, InvalidOperation
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
OUTPUT_PATH = SCRIPT_DIR / "tickers.json"
SUPPORTED_CLASSES = {"STOCK", "FUND", "CRYPTO"}
ISIN_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{10}$")

CRYPTO_CONFIG = {
    "BTC": {
        "ticker": "BTC-EUR", "isin": "CRYPTO-BTC", "name": "Bitcoin",
        "eodhdSymbol": "BTC-USD.CC", "currency": "USD",
    },
    "ETH": {
        "ticker": "ETH-EUR", "isin": "CRYPTO-ETH", "name": "Ethereum",
        "eodhdSymbol": "ETH-USD.CC", "currency": "USD",
    },
    "SUI": {
        "ticker": "SUI", "isin": "CRYPTO-SUI", "name": "Sui",
        "eodhdSymbol": "SUI20947-USD.CC", "currency": "USD",
    },
}


def decimal_value(value):
    text = str(value or "0").strip().replace(" ", "")
    if "," in text and "." in text:
        text = text.replace(".", "").replace(",", ".")
    else:
        text = text.replace(",", ".")
    try:
        return Decimal(text)
    except InvalidOperation:
        return Decimal("0")


def current_assets(csv_path, existing_assets):
    quantities = defaultdict(Decimal)
    labels = {}

    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        required = {"type", "asset_class", "symbol", "shares", "name"}
        if not reader.fieldnames or not required.issubset(reader.fieldnames):
            missing = sorted(required - set(reader.fieldnames or []))
            raise ValueError("CSV-Spalten fehlen: " + ", ".join(missing))

        for row in reader:
            asset_class = str(row.get("asset_class") or "").strip().upper()
            transaction_type = str(row.get("type") or "").strip().upper()
            symbol = str(row.get("symbol") or "").strip().upper()
            if asset_class not in SUPPORTED_CLASSES or not symbol:
                continue

            shares = decimal_value(row.get("shares"))
            delta = None
            if transaction_type == "BUY":
                delta = abs(shares)
            elif transaction_type == "SELL":
                delta = -abs(shares)
            elif transaction_type == "FREE_RECEIPT" and asset_class == "CRYPTO":
                delta = abs(shares)
            elif transaction_type == "STOCKPERK" and asset_class == "STOCK":
                delta = abs(shares)
            elif transaction_type == "MERGER" and asset_class == "STOCK":
                delta = shares

            if delta is None:
                continue
            key = (symbol, asset_class)
            quantities[key] += delta
            label = str(row.get("name") or "").strip()
            if label:
                labels[key] = label

    previous_by_isin = {
        str(asset.get("isin") or "").upper(): asset
        for asset in existing_assets
        if asset.get("isin")
    }
    output = []
    unsupported = []
    for (symbol, asset_class), quantity in quantities.items():
        if quantity <= Decimal("0.00000001"):
            continue

        if asset_class == "CRYPTO":
            crypto = CRYPTO_CONFIG.get(symbol)
            if not crypto:
                unsupported.append(symbol)
                continue
            asset = {**crypto, "type": "crypto"}
            old = previous_by_isin.get(asset["isin"], {})
            if old.get("stakingApy") is not None:
                asset["stakingApy"] = old["stakingApy"]
            output.append(asset)
            continue

        if not ISIN_RE.fullmatch(symbol):
            unsupported.append(symbol)
            continue
        output.append({
            "ticker": symbol,
            "isin": symbol,
            "name": labels.get((symbol, asset_class), symbol),
            "type": "etf" if asset_class == "FUND" else "stock",
        })

    output.sort(key=lambda asset: (asset["type"], asset["ticker"]))
    if unsupported:
        raise ValueError(
            "Aktuelle Positionen ohne unterstützte Kennung: " + ", ".join(sorted(set(unsupported)))
        )
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv_file", type=Path, help="Lokale Trade-Republic-Transaktionsexport-CSV")
    parser.add_argument("--check", action="store_true", help="Nur prüfen, ob die öffentliche Kennungsliste aktuell ist")
    args = parser.parse_args()

    try:
        existing = json.loads(OUTPUT_PATH.read_text(encoding="utf-8")).get("assets", [])
        assets = current_assets(args.csv_file.expanduser(), existing)
        expected = {"assets": assets}
        current = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
        if args.check:
            if current == expected:
                print(f"Aktuell: {len(assets)} offene Positionen; keine Mengen oder Transaktionen ausgegeben.")
                return 0
            print("Tickerliste weicht von den offenen Positionen im CSV-Export ab.")
            return 1
        OUTPUT_PATH.write_text(json.dumps(expected, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Tickerliste aktualisiert: {len(assets)} offene Positionen; keine Mengen oder Transaktionen ausgegeben.")
        return 0
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"Fehler: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
