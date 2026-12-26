#!/usr/bin/env python3
"""
Interrupteurs par fonction (E01, AD-9) : lecture seule.

La liste des fonctions et les anciens noms d'interrupteurs qu'elles remplacent
sont dans config/fonctions.json, lue aussi par app/src/fonctions.js (parité
vérifiée par tests/fixtures/fonctions_cases.json). La position de chaque
fonction est dans la table sw_fonctions.

load_switches rend les mêmes noms qu'avant à tout le code existant. Un ancien
nom cité par plusieurs fonctions vaut le « ou » de ces fonctions. Tant que la
table sw_fonctions n'existe pas (migration non faite), ob_switches est lue
comme avant ; ce repli est retiré avec la story 1.3.

Fermé en cas de doute : table présente et fonction absente, ou liste illisible,
tout est éteint.
"""

import json
import sys

from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config" / "fonctions.json"
TABLE = "sw_fonctions"


class ConfigError(Exception):
    pass


def load_config(path=None):
    """Liste validée des fonctions : [{nom, libelle, anciens, variables}]."""

    try:
        data = json.loads(Path(path or CONFIG_PATH).read_text(encoding="utf-8"))
        functions = data["fonctions"]
        names = set()

        for entry in functions:
            if (
                not isinstance(entry["nom"], str)
                or not isinstance(entry["libelle"], str)
                or not all(isinstance(n, str) for n in entry["anciens"])
                or not isinstance(entry["variables"], dict)
                or entry["nom"] in names
            ):
                raise ValueError(entry.get("nom"))

            names.add(entry["nom"])

        if not names:
            raise ValueError("liste vide")

    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise ConfigError(
            f"Liste des fonctions illisible ou invalide (config/fonctions.json) : {error}"
        ) from error

    return functions


def _exists(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone() is not None


def has_table(db):
    return _exists(db, TABLE)


def positions(db):
    """{nom de fonction: allumée} tel qu'écrit dans sw_fonctions."""

    return {
        row[0]: row[1] == 1
        for row in db.execute(f"SELECT nom, allumee FROM {TABLE}")
    }


def old_switches(db):
    if not _exists(db, "ob_switches"):
        return {}

    return {
        row[0]: bool(row[1])
        for row in db.execute("SELECT name, enabled FROM ob_switches")
    }


def derive(functions, on):
    """Anciens noms déduits des positions : « ou » des fonctions qui les citent."""

    switches = {}

    for entry in functions:
        for name in entry["anciens"]:
            switches[name] = switches.get(name, False) or on.get(entry["nom"], False)

    return switches


def load_switches(db, config_path=None):
    """{ancien nom d'interrupteur: allumé}, pour le code qui lit ces noms."""

    if not has_table(db):
        return old_switches(db)

    try:
        functions = load_config(config_path)
    except ConfigError as error:
        print(f"{error} Toutes les fonctions sont tenues pour éteintes.", file=sys.stderr)
        return {}

    return derive(functions, positions(db))
