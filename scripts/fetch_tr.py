#!/usr/bin/env python3
"""
Lokales Hilfsskript zum einmaligen Export aller Trade Republic Transaktionen.
Nutzt 'pytr' (https://github.com/pytr-org/pytr) im sicheren Web-Login-Modus.
Speichert KEINE Zugangsdaten im Repository.
"""
import subprocess
import sys
import os

def main():
    print("=== Trade Republic Sicherer Lokaler Export ===")
    print("Hinweis: Deine Zugangsdaten bleiben ausschließlich lokal auf deinem Mac.")
    
    # Prüfen ob pytr installiert ist
    try:
        subprocess.run(["pytr", "--version"], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except FileNotFoundError:
        print("\n[!] 'pytr' ist nicht installiert. Bitte führe aus:")
        print("    pip install pytr")
        sys.exit(1)

    output_dir = os.path.expanduser("~/Desktop/tr_export")
    os.makedirs(output_dir, exist_ok=True)

    print(f"\nStarte Export nach: {output_dir}")
    print("Bitte folge den Anweisungen für Telefonnummer, PIN und 2FA-Code...\n")

    # pytr dl_docs lädt Timeline-Events und erstellt eine events_with_documents.json / CSV
    cmd = [
        "pytr", "export_transactions",
        "--output", os.path.join(output_dir, "tr_transactions.csv"),
        "--lang", "de"
    ]
    
    try:
        subprocess.run(cmd, check=True)
        print(f"\n[✓] Fertig! Importiere nun '{output_dir}/tr_transactions.csv' in deine PWA.")
    except subprocess.CalledProcessError as e:
        print(f"\n[X] Fehler beim Export: {e}")

if __name__ == "__main__":
    main()
