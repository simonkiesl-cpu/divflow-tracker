#!/usr/bin/env python3
"""
Lokaler Trade-Republic-Export für DivFlow.

pytr nutzt eine nicht-offizielle Trade-Republic-Schnittstelle. Dieses Skript
startet den Login lokal; Zugangsdaten und Exportdateien werden nicht ins
Repository geschrieben.
"""
from pathlib import Path
import subprocess
import sys


def main() -> int:
    print("=== Trade Republic Export für DivFlow ===")
    print("Der Login läuft lokal über pytr. Bestätige ihn in der Trade-Republic-App.")
    print("Exportdateien werden im Ordner ~/Desktop/tr_export gespeichert.")
    print("")

    try:
        version = subprocess.run(
            ["pytr", "--version"],
            check=True,
            capture_output=True,
            text=True,
        )
        print(f"pytr {version.stdout.strip() or version.stderr.strip()} gefunden.")
    except FileNotFoundError:
        print("[!] pytr ist nicht installiert.")
        print("    Installiere es lokal mit: pip install pytr")
        return 1
    except subprocess.CalledProcessError as error:
        print("[!] pytr konnte nicht gestartet werden.")
        if error.stderr:
            print(error.stderr.strip())
        return error.returncode or 1

    output_dir = Path.home() / "Desktop" / "tr_export"
    output_dir.mkdir(parents=True, exist_ok=True)
    output_file = output_dir / "tr_transactions.csv"

    # pytr legt zusätzliche Timeline-Dateien in seinem Arbeitsordner ab.
    # Deshalb läuft der Prozess im privaten Exportordner und nie im Repository.
    cmd = [
        "pytr",
        "export_transactions",
        "--v2",
        "--lang",
        "de",
        "--no-date-with-time",
        "--sort",
        output_file.name,
    ]

    print(f"Starte den Export nach: {output_file}")
    try:
        subprocess.run(cmd, check=True, cwd=output_dir)
    except FileNotFoundError:
        print("[!] pytr wurde nach der Versionsprüfung nicht gefunden.")
        return 1
    except subprocess.CalledProcessError as error:
        print(f"[X] pytr-Export fehlgeschlagen (Exit-Code {error.returncode}).")
        print("    Prüfe die pytr-Meldung oben und versuche es danach erneut.")
        return error.returncode or 1

    if not output_file.is_file() or output_file.stat().st_size == 0:
        print("[X] pytr hat keine CSV-Datei erzeugt.")
        return 1

    print("")
    print(f"[✓] Export fertig: {output_file}")
    print("    Wähle diese CSV anschließend in DivFlow unter Import aus.")
    print("    Prüfe die Buchungen vor dem Speichern in der App.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
