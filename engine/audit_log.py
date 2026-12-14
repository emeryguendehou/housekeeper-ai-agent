#!/usr/bin/env python3
"""
Housekeeper AI Agent — journal d'audit unique (P12, lot 4).

Une seule table, hk_audit_log, qui garde les changements de règles et
d'interrupteurs, quel que soit le chemin de l'écriture :

- interrupteurs en base (ob_switches) et réglages (hk_settings) ;
- règles permanentes du foyer (hk_decisions, type rule seulement : jamais le
  texte d'une décision, jamais une exception personnelle) ;
- opérations d'administration (obligations, grand ménage, envois) ;
- réglages d'environnement et fichiers de config/, relevés par l'agent
  (app/src/auditState.js).

La table est remplie par des déclencheurs SQLite et elle est en ajout seul :
la base refuse toute modification ou suppression d'une ligne. Elle ne contient
ni message ni numéro.

Commandes :
  migrate            aperçu, rien n'est écrit
  migrate --apply    crée la table et les déclencheurs, reprend l'historique
                     des journaux existants la première fois (idempotent)
  list               les derniers changements (lecture seule)
"""

import argparse
import json
import re
import sqlite3
import sys

from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / "data" / "housekeeper.sqlite"
TZ = ZoneInfo("Europe/Paris")

DOMAINS = ("switch", "setting", "rule", "env", "config", "admin")

NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"

# Opérations qui ne sont pas des changements de règles ou d'interrupteurs, ou
# déjà relevées ailleurs.
OB_SKIPPED_KINDS = ("switch", "import_agent_turns")
COMMS_SKIPPED_KINDS = ("identity_import",)

SCHEMA = {
    "hk_audit_log": """
        CREATE TABLE IF NOT EXISTS hk_audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          happened_at TEXT NOT NULL,
          domain TEXT NOT NULL CHECK(domain IN
            ('switch','setting','rule','env','config','admin')),
          name TEXT NOT NULL,
          before_value TEXT,
          after_value TEXT,
          origin TEXT NOT NULL,
          ref TEXT,
          reason TEXT)
    """,
    "hk_audit_state": """
        CREATE TABLE IF NOT EXISTS hk_audit_state (
          name TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL)
    """,
}

_COLUMNS = (
    "happened_at, domain, name, before_value, after_value, origin, ref, reason"
)


def _on_off(expression):
    return f"CASE {expression} WHEN 1 THEN 'allumé' ELSE 'éteint' END"


def _setting(expression):
    return (
        f"CASE WHEN {expression} IN ('true','false') THEN {expression} "
        "ELSE 'modifié' END"
    )


def _trigger(name, event, table, values, when=None):
    condition = f"WHEN {when} " if when else ""

    return (
        f"CREATE TRIGGER {name} AFTER {event} ON {table} {condition}"
        f"BEGIN INSERT INTO hk_audit_log ({_COLUMNS}) "
        f"VALUES ({NOW_SQL}, {values}); END"
    )


def _ob_reason(row):
    return (
        "(SELECT reason FROM ob_admin_ops "
        f"WHERE operation_key = {row}.operation_key)"
    )


def _quoted(values):
    return ", ".join(f"'{value}'" for value in values)


# (nom, tables nécessaires, SQL)
TRIGGERS = (
    (
        "hk_audit_log_no_update", ("hk_audit_log",),
        "CREATE TRIGGER hk_audit_log_no_update BEFORE UPDATE ON hk_audit_log "
        "BEGIN SELECT RAISE(ABORT, 'journal d''audit en ajout seul'); END",
    ),
    (
        "hk_audit_log_no_delete", ("hk_audit_log",),
        "CREATE TRIGGER hk_audit_log_no_delete BEFORE DELETE ON hk_audit_log "
        "BEGIN SELECT RAISE(ABORT, 'journal d''audit en ajout seul'); END",
    ),
    (
        "hk_audit_switch_insert", ("ob_switches", "ob_admin_ops"),
        _trigger(
            "hk_audit_switch_insert", "INSERT", "ob_switches",
            f"'switch', NEW.name, NULL, {_on_off('NEW.enabled')}, "
            f"'ob_switches', NEW.operation_key, {_ob_reason('NEW')}",
        ),
    ),
    (
        "hk_audit_switch_update", ("ob_switches", "ob_admin_ops"),
        _trigger(
            "hk_audit_switch_update", "UPDATE", "ob_switches",
            f"'switch', NEW.name, {_on_off('OLD.enabled')}, "
            f"{_on_off('NEW.enabled')}, 'ob_switches', NEW.operation_key, "
            f"{_ob_reason('NEW')}",
            when="OLD.enabled IS NOT NEW.enabled",
        ),
    ),
    (
        "hk_audit_switch_delete", ("ob_switches",),
        _trigger(
            "hk_audit_switch_delete", "DELETE", "ob_switches",
            f"'switch', OLD.name, {_on_off('OLD.enabled')}, 'retiré', "
            "'ob_switches', NULL, NULL",
        ),
    ),
    (
        "hk_audit_setting_insert", ("hk_settings",),
        _trigger(
            "hk_audit_setting_insert", "INSERT", "hk_settings",
            f"'setting', NEW.name, NULL, {_setting('NEW.value')}, "
            "'hk_settings', NULL, NULL",
        ),
    ),
    (
        "hk_audit_setting_update", ("hk_settings",),
        _trigger(
            "hk_audit_setting_update", "UPDATE", "hk_settings",
            f"'setting', NEW.name, {_setting('OLD.value')}, "
            f"{_setting('NEW.value')}, 'hk_settings', NULL, NULL",
            when="OLD.value IS NOT NEW.value",
        ),
    ),
    (
        "hk_audit_setting_delete", ("hk_settings",),
        _trigger(
            "hk_audit_setting_delete", "DELETE", "hk_settings",
            f"'setting', OLD.name, {_setting('OLD.value')}, 'retiré', "
            "'hk_settings', NULL, NULL",
        ),
    ),
    (
        "hk_audit_rule_insert", ("hk_decisions",),
        _trigger(
            "hk_audit_rule_insert", "INSERT", "hk_decisions",
            "'rule', NEW.subject, NULL, NEW.status, 'hk_decisions', "
            "NEW.decision_key, NULL",
            when="NEW.kind = 'rule'",
        ),
    ),
    (
        "hk_audit_rule_update", ("hk_decisions",),
        _trigger(
            "hk_audit_rule_update", "UPDATE", "hk_decisions",
            "'rule', NEW.subject, OLD.status, NEW.status, 'hk_decisions', "
            "NEW.decision_key, NULL",
            when="NEW.kind = 'rule' AND OLD.status IS NOT NEW.status",
        ),
    ),
    (
        "hk_audit_ob_op", ("ob_admin_ops",),
        _trigger(
            "hk_audit_ob_op", "INSERT", "ob_admin_ops",
            "'admin', 'obligations.' || NEW.kind, NULL, 'appliquée', "
            "'ob_admin_ops', NEW.operation_key, NEW.reason",
            when=f"NEW.kind NOT IN ({_quoted(OB_SKIPPED_KINDS)})",
        ),
    ),
    (
        "hk_audit_tg_op", ("tg_admin_ops",),
        _trigger(
            "hk_audit_tg_op", "INSERT", "tg_admin_ops",
            "'admin', 'menage.' || NEW.kind, NULL, 'appliquée', "
            "'tg_admin_ops', NEW.operation_key, NEW.reason",
        ),
    ),
    (
        "hk_audit_comms_op", ("hk_comms_ops",),
        _trigger(
            "hk_audit_comms_op", "INSERT", "hk_comms_ops",
            "'admin', 'envois.' || NEW.kind, NULL, 'appliquée', "
            "'hk_comms_ops', NEW.operation_key, NEW.reason",
            when=f"NEW.kind NOT IN ({_quoted(COMMS_SKIPPED_KINDS)})",
        ),
    ),
)

# Reprise unique de l'historique : (tables nécessaires, SELECT des 8 colonnes).
BACKFILL = (
    (
        ("ob_admin_changes", "ob_admin_ops"),
        f"""
        SELECT c.happened_at, 'switch', c.row_key,
               CASE json_extract(c.before_json, '$.enabled')
                 WHEN 1 THEN 'allumé' WHEN 0 THEN 'éteint' END,
               CASE json_extract(c.after_json, '$.enabled')
                 WHEN 1 THEN 'allumé' WHEN 0 THEN 'éteint' ELSE 'retiré' END,
               'ob_switches', c.operation_key, o.reason
        FROM ob_admin_changes AS c
        JOIN ob_admin_ops AS o ON o.operation_key = c.operation_key
        WHERE c.table_name = 'ob_switches'
          AND json_extract(c.before_json, '$.enabled') IS NOT
              json_extract(c.after_json, '$.enabled')
        """,
    ),
    (
        ("ob_admin_ops",),
        f"""
        SELECT applied_at, 'admin', 'obligations.' || kind, NULL, 'appliquée',
               'ob_admin_ops', operation_key, reason
        FROM ob_admin_ops WHERE kind NOT IN ({_quoted(OB_SKIPPED_KINDS)})
        """,
    ),
    (
        ("tg_admin_ops",),
        """
        SELECT applied_at, 'admin', 'menage.' || kind, NULL, 'appliquée',
               'tg_admin_ops', operation_key, reason
        FROM tg_admin_ops
        """,
    ),
    (
        ("hk_comms_ops",),
        f"""
        SELECT applied_at, 'admin', 'envois.' || kind, NULL, 'appliquée',
               'hk_comms_ops', operation_key, reason
        FROM hk_comms_ops WHERE kind NOT IN ({_quoted(COMMS_SKIPPED_KINDS)})
        """,
    ),
    (
        ("hk_decisions", "hk_decision_log"),
        """
        SELECT l.happened_at, 'rule', d.subject, NULL, l.event,
               'hk_decisions', d.decision_key, NULL
        FROM hk_decision_log AS l
        JOIN hk_decisions AS d ON d.id = l.decision_id
        WHERE d.kind = 'rule'
        """,
    ),
)


def _objects(db, kind):
    return {
        row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type = ?", (kind,)
        )
    }


def plan(db):
    """Ce que migrate ferait : (tables, déclencheurs, reprise)."""

    tables = _objects(db, "table")
    triggers = _objects(db, "trigger")
    new_tables = [name for name in SCHEMA if name not in tables]
    available = tables | set(SCHEMA)
    new_triggers = [
        name for name, needed, _sql in TRIGGERS
        if name not in triggers and set(needed) <= available
    ]

    return new_tables, new_triggers, "hk_audit_log" not in tables


def migrate(db):
    """Dans une transaction déjà ouverte. Retourne un résumé."""

    new_tables, new_triggers, backfill = plan(db)

    for name in new_tables:
        db.execute(SCHEMA[name])

    copied = 0

    if backfill:
        tables = _objects(db, "table")
        parts = [
            sql for needed, sql in BACKFILL if set(needed) <= tables
        ]

        if parts:
            copied = db.execute(
                f"INSERT INTO hk_audit_log ({_COLUMNS}) "
                "SELECT * FROM ("
                + " UNION ALL ".join(parts)
                + ") ORDER BY 1"
            ).rowcount

    for name, _needed, sql in TRIGGERS:
        if name in new_triggers:
            db.execute(sql)

    return {
        "tables_creees": new_tables,
        "declencheurs_crees": new_triggers,
        "lignes_reprises": copied,
    }


def _connect_read(path):
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    db.row_factory = sqlite3.Row

    return db


def command_migrate(args):
    path = args.db.expanduser().resolve()

    if not path.is_file():
        raise SystemExit("Erreur : base SQLite introuvable.")

    if not args.apply:
        db = _connect_read(path)

        try:
            tables, triggers, backfill = plan(db)
        finally:
            db.close()

        return {
            "dry_run": True,
            "tables_a_creer": tables,
            "declencheurs_a_creer": triggers,
            "reprise_historique": backfill,
        }

    db = sqlite3.connect(path, timeout=10, isolation_level=None)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            result = migrate(db)
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise
    finally:
        db.close()

    return {"dry_run": False, **result}


def local_time(value):
    """Horodatage ISO -> « 13/12 12h54 » heure de Paris (sortie console)."""

    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return "?"

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)

    return parsed.astimezone(TZ).strftime("%d/%m/%Y %Hh%M")


def _redact(value):
    return None if value is None else re.sub(r"\d{6,}", "[nombre]", str(value))


def read_entries(db, limit=30, domain=None):
    if "hk_audit_log" not in _objects(db, "table"):
        return None

    where, values = "", []

    if domain:
        where, values = "WHERE domain = ?", [domain]

    rows = db.execute(
        f"SELECT id, {_COLUMNS} FROM hk_audit_log {where} "
        "ORDER BY id DESC LIMIT ?",
        (*values, limit),
    ).fetchall()

    return [
        {
            "quand": local_time(row["happened_at"]),
            "domaine": row["domain"],
            "nom": row["name"],
            "avant": row["before_value"],
            "apres": row["after_value"],
            "origine": row["origin"],
            "operation": _redact(row["ref"]),
            "raison": _redact(row["reason"]),
        }
        for row in reversed(rows)
    ]


def command_list(args):
    path = args.db.expanduser().resolve()

    if not path.is_file():
        raise SystemExit("Erreur : base SQLite introuvable.")

    db = _connect_read(path)

    try:
        entries = read_entries(db, args.limit, args.domain)
    finally:
        db.close()

    if args.json:
        return {"entrees": entries}

    if entries is None:
        return "Journal d'audit absent : lancer migrate --apply."

    if not entries:
        return "Aucun changement relevé."

    lines = []

    for entry in entries:
        change = (
            f"{entry['avant']} -> {entry['apres']}"
            if entry["avant"] is not None else str(entry["apres"])
        )
        reason = f"  ({entry['raison']})" if entry["raison"] else ""
        lines.append(
            f"{entry['quand']}  {entry['domaine']:<7} {entry['nom']}  "
            f"{change}{reason}"
        )

    return "\n".join(lines)


def build_parser():
    parser = argparse.ArgumentParser(
        description="Journal d'audit des règles et interrupteurs"
    )
    parser.add_argument("--db", type=Path, default=DB)
    commands = parser.add_subparsers(dest="command", required=True)

    migration = commands.add_parser("migrate")
    migration.add_argument("--apply", action="store_true")

    listing = commands.add_parser("list")
    listing.add_argument("--limit", type=int, default=30)
    listing.add_argument("--domain", choices=DOMAINS, default=None)
    listing.add_argument("--json", action="store_true")

    return parser


def main():
    args = build_parser().parse_args()
    handler = command_migrate if args.command == "migrate" else command_list

    try:
        result = handler(args)
    except (OSError, sqlite3.Error) as exc:
        sys.exit(f"Erreur : {exc}")

    if isinstance(result, str):
        print(result)
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
