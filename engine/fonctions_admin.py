#!/usr/bin/env python3
"""
Housekeeper AI Agent — interrupteurs par fonction (E01-REQ-27 et 28, INV-10).

Sous-commandes :
  status     lecture seule : chaque fonction, allumée ou éteinte
  migrate    crée les tables de schema/e01.sql et remplit sw_fonctions depuis
             les anciens interrupteurs (ob_switches) et les variables relevées
             par l'agent (hk_audit_state) ; une fonction est allumée si tous
             ses anciens noms et toutes ses variables d'origine l'étaient.
             Les lignes déjà présentes ne sont jamais changées.
  set        allume ou éteint une fonction (set volets off)
  verifier   lecture seule : les anciens noms déduits des fonctions sont-ils
             identiques à ob_switches ? Sortie en erreur sinon.

migrate et set ne montrent qu'un aperçu sans --apply. Toute écriture est tracée
dans hk_audit_log ; sans cette table, rien n'est écrit. Aucun envoi WhatsApp.

Exemples :
  python3 engine/fonctions_admin.py status
  python3 engine/fonctions_admin.py migrate
  python3 engine/fonctions_admin.py migrate --apply
  python3 engine/fonctions_admin.py set volets off --apply
"""

import argparse
import re
import sqlite3
import sys

from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402

from admin_ops import (  # noqa: E402
    Refusal,
    connect_read,
    connect_write,
    print_result,
    table_exists,
    timestamp,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
SCHEMA_PATH = ROOT / "schema" / "e01.sql"
TABLES = ("sw_fonctions", "wa_entree", "wa_sortie")
# Fichiers de tables neuves appliqués après schema/e01.sql, dans cet ordre. Même liste que
# app/src/fonctions.js (SCHEMAS_SUITE).
SCHEMAS_SUITE = (
    "e04.sql", "agent.sql", "confidentialite.sql", "briques.sql",
    "verification.sql", "e06.sql", "e11.sql",
)


def label(on):
    return "allumée" if on else "éteinte"


def statements(text):
    """Instructions complètes d'un script (les déclencheurs contiennent « ; »)."""

    buffer = ""

    for line in text.splitlines(keepends=True):
        buffer += line

        if sqlite3.complete_statement(buffer):
            yield buffer
            buffer = ""


def tables_suite(path=SCHEMA_PATH):
    """Tables déclarées par les fichiers de SCHEMAS_SUITE présents à côté de
    e01.sql (dont celles d'E06)."""

    tables = []

    for name in SCHEMAS_SUITE:
        suite = Path(path).with_name(name)

        if suite.exists():
            tables += re.findall(
                r"^CREATE TABLE IF NOT EXISTS (\w+)",
                suite.read_text(encoding="utf-8"), re.M,
            )

    return tables


def apply_schema(db, path=SCHEMA_PATH):
    """Idempotent ; utilisable dans une transaction déjà ouverte."""

    for statement in statements(Path(path).read_text(encoding="utf-8")):
        db.execute(statement)

    if Path(path).name != "e01.sql":
        return

    # Les fichiers de SCHEMAS_SUITE présents à côté de e01.sql.
    for name in SCHEMAS_SUITE:
        suite = Path(path).with_name(name)

        if suite.exists():
            apply_schema(db, suite)


def require_audit(db):
    if not table_exists(db, "hk_audit_log"):
        raise Refusal(
            "Journal d'audit absent (hk_audit_log) : lance d'abord "
            "engine/audit_log.py migrate --apply. Aucune écriture."
        )


def recorded_variables(db):
    """Variables d'environnement relevées par l'agent (jamais lues dans .env)."""

    if not table_exists(db, "hk_audit_state"):
        return {}

    return {
        row[0][len("env:"):]: row[1]
        for row in db.execute(
            "SELECT name, value FROM hk_audit_state WHERE name LIKE 'env:%'"
        )
    }


def plan_migration(db, functions, schema=SCHEMA_PATH):
    require_audit(db)

    if not table_exists(db, "ob_switches"):
        raise Refusal("Table ob_switches absente : rien à reprendre.")

    switches = fonctions.old_switches(db)
    variables = recorded_variables(db)
    existing = fonctions.positions(db) if fonctions.has_table(db) else {}
    entries = []

    for entry in functions:
        name = entry["nom"]
        off = [old for old in entry["anciens"] if not switches.get(old)]
        other = [
            f"{variable} vaut {variables.get(variable, 'non relevée')}"
            for variable, expected in entry["variables"].items()
            if variables.get(variable) != expected
        ]
        computed = not off and not other
        line = {
            "fonction": name,
            "position": label(existing[name] if name in existing else computed),
            "ligne": "déjà présente, conservée" if name in existing else "à créer",
            "_allumee": computed,
        }

        if off:
            line["anciens_eteints"] = off

        if other:
            line["variables"] = other

        entries.append(line)

    known = {old for entry in functions for old in entry["anciens"]}

    return {
        "tables_a_creer": [t for t in TABLES if not table_exists(db, t)],
        "tables_suite_a_creer": [
            t for t in tables_suite(schema) if not table_exists(db, t)
        ],
        "fonctions": entries,
        "anciens_sans_fonction": sorted(set(switches) - known),
    }


def public(plan):
    return {
        **plan,
        "fonctions": [
            {k: v for k, v in entry.items() if not k.startswith("_")}
            for entry in plan["fonctions"]
        ],
    }


def command_migrate(args):
    functions = fonctions.load_config(args.config)
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        plan = plan_migration(db, functions, args.schema)
    finally:
        db.close()

    missing = [e for e in plan["fonctions"] if e["ligne"] == "à créer"]
    nothing = not (
        missing or plan["tables_a_creer"] or plan["tables_suite_a_creer"]
    )

    if not args.apply or nothing:
        return {"dry_run": not args.apply, "nothing_to_do": nothing, **public(plan)}

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            plan = plan_migration(db, functions, args.schema)
            apply_schema(db, args.schema)
            now = timestamp()
            added = 0

            for entry in plan["fonctions"]:
                added += db.execute(
                    """
                    INSERT OR IGNORE INTO sw_fonctions
                        (nom, allumee, cle_operation, mis_a_jour)
                    VALUES (?, ?, ?, ?)
                    """,
                    (entry["fonction"], 1 if entry["_allumee"] else 0,
                     f"migrate:{now}", now),
                ).rowcount

            db.execute("COMMIT")

        except BaseException:
            db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    return {
        "dry_run": False, "nothing_to_do": False, "lignes_ajoutees": added,
        **public(plan),
    }


def command_status(args):
    functions = fonctions.load_config(args.config)
    db = connect_read(args.db.expanduser().resolve())

    try:
        if fonctions.has_table(db):
            source = "sw_fonctions"
            on = fonctions.positions(db)
        else:
            source = "ob_switches (migration non faite, position qu'elle donnerait)"
            on = {
                e["fonction"]: e["_allumee"]
                for e in plan_migration(db, functions)["fonctions"]
            }
    finally:
        db.close()

    return {
        "source": source,
        "allumees": sum(1 for e in functions if on.get(e["nom"])),
        "eteintes": sum(1 for e in functions if not on.get(e["nom"])),
        "fonctions": {e["nom"]: label(on.get(e["nom"], False)) for e in functions},
    }


def current_position(db, name):
    require_audit(db)

    if not fonctions.has_table(db):
        raise Refusal(
            "Table sw_fonctions absente : lance d'abord "
            "engine/fonctions_admin.py migrate --apply. Aucune écriture."
        )

    return fonctions.positions(db).get(name, False)


def command_set(args):
    names = [e["nom"] for e in fonctions.load_config(args.config)]

    if args.fonction not in names:
        raise Refusal(
            f"Fonction inconnue : {args.fonction}. Valides : " + ", ".join(names)
        )

    wanted = args.position == "on"
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        before = current_position(db, args.fonction)
    finally:
        db.close()

    result = {
        "dry_run": not args.apply,
        "fonction": args.fonction,
        "avant": label(before),
        "apres": label(wanted),
        "nothing_to_do": before == wanted,
    }

    if not args.apply or before == wanted:
        return result

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            if current_position(db, args.fonction) != before:
                raise Refusal("Modification concurrente de l'interrupteur.")

            now = timestamp()
            db.execute(
                """
                INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(nom) DO UPDATE SET
                    allumee = excluded.allumee,
                    cle_operation = excluded.cle_operation,
                    mis_a_jour = excluded.mis_a_jour
                """,
                (args.fonction, 1 if wanted else 0,
                 f"set:{args.fonction}:{now}", now),
            )
            db.execute("COMMIT")

        except BaseException:
            db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    return result


def command_verify(args):
    functions = fonctions.load_config(args.config)
    db = connect_read(args.db.expanduser().resolve())

    try:
        if not fonctions.has_table(db):
            raise Refusal("Table sw_fonctions absente : migration non faite.")

        old = fonctions.old_switches(db)
        derived = fonctions.derive(functions, fonctions.positions(db))
    finally:
        db.close()

    gaps = [
        {
            "nom": name,
            "ob_switches": "allumé" if old[name] else "éteint",
            "par_fonction": "allumé" if derived.get(name, False) else "éteint",
        }
        for name in sorted(old)
        if derived.get(name, False) != old[name]
    ]
    result = {
        "anciens_noms": len(old),
        "identiques": len(old) - len(gaps),
        "ecarts": gaps,
    }

    if gaps:
        raise Refusal(
            f"{len(gaps)} ancien(s) interrupteur(s) ne donnent plus la même position.",
            result,
        )

    return result


def build_parser():
    parser = argparse.ArgumentParser(
        description="Interrupteurs par fonction de Housekeeper."
    )
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--config", type=Path, default=fonctions.CONFIG_PATH)
    parser.add_argument("--schema", type=Path, default=SCHEMA_PATH)

    commands = parser.add_subparsers(dest="command", required=True)

    commands.add_parser("status").set_defaults(handler=command_status)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")
    migrate.set_defaults(handler=command_migrate)

    switch = commands.add_parser("set")
    switch.add_argument("fonction")
    switch.add_argument("position", choices=("on", "off"))
    switch.add_argument("--apply", action="store_true")
    switch.set_defaults(handler=command_set)

    commands.add_parser("verifier").set_defaults(handler=command_verify)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    print_result(parser, args.handler, args, (fonctions.ConfigError,))


if __name__ == "__main__":
    main()
