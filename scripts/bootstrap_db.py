#!/usr/bin/env python3
"""Crée une base neuve pour un nouveau foyer.

Applique la structure (engine/schema.sql), enregistre les tâches et les
membres de config/members.json, puis les deux réglages de départ. Refuse
d'écrire si la base existe déjà.

    python3 scripts/bootstrap_db.py

La suite (rotation du grand ménage, interrupteurs) est décrite dans
docs/INSTALLATION.md.
"""

import json
import runpy
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "housekeeper.sqlite"


def main():
    if DB_PATH.exists():
        sys.exit(f"Refusé : {DB_PATH} existe déjà, rien n'a été modifié.")

    members = json.loads(
        (ROOT / "config" / "members.json").read_text(encoding="utf-8")
    )["members"]

    if len(members) != 3:
        sys.exit("Refusé : la rotation actuelle demande exactement trois membres.")

    DB_PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)

    with sqlite3.connect(DB_PATH) as db:
        db.executescript((ROOT / "engine" / "schema.sql").read_text(encoding="utf-8"))
        db.executemany(
            "INSERT INTO members (id, name, active) VALUES (?, ?, ?)",
            [(m["id"], m["name"], int(m["active"])) for m in members],
        )
        db.executemany(
            "INSERT INTO hk_settings (name, value) VALUES (?, ?)",
            [("laundry_enabled", "false"), ("delivery_paused", "false")],
        )

    db.close()
    # Liste des tâches : la même que celle du moteur.
    runpy.run_path(str(ROOT / "engine" / "init_db.py"))
    DB_PATH.chmod(0o600)
    print("Base prête. Suite : docs/INSTALLATION.md")


if __name__ == "__main__":
    main()
