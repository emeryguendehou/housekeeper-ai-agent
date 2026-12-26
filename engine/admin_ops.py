#!/usr/bin/env python3
"""
Housekeeper AI Agent — Mécanisme commun des opérations d'administration.

Utilisé par cleaning_admin.py et comms_admin.py :
- dry-run par défaut, connexion SQLite en lecture seule ;
- --apply exige --confirm <jeton>, --operation-key et --reason ;
- jeton = sha256(kind, payload normalisé, état lu), recalculé sous
  BEGIN IMMEDIATE (busy_timeout 5000) : refus s'il diffère ;
- même clé + même contenu : « déjà appliquée », aucune écriture ;
  même clé + autre contenu : refus ;
- chaque ligne modifiée est journalisée (avant/après JSON).

Chaque outil dispose de sa propre paire de tables (ops, changes),
décrite par un Journal. Aucun envoi WhatsApp.
"""

import hashlib
import json
import sqlite3

from datetime import datetime
from zoneinfo import ZoneInfo

import tours_lecture


TZ = ZoneInfo("Europe/Paris")


class Refusal(ValueError):
    """Refus métier, éventuellement accompagné de détails JSON."""

    def __init__(self, message, details=None):
        super().__init__(message)
        self.details = details


class Journal:
    """Tables d'opérations et de changements d'un outil."""

    def __init__(self, ops_table, changes_table, check_schema):
        self.ops_table = ops_table
        self.changes_table = changes_table
        # check_schema(db, require) -> liste des tables manquantes
        self.check_schema = check_schema


# ============================================================
# OUTILS
# ============================================================

def timestamp():
    return datetime.now(TZ).isoformat(timespec="seconds")


def today_paris():
    return datetime.now(TZ).date()


def canonical(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def digest(value):
    return hashlib.sha256(
        canonical(value).encode("utf-8")
    ).hexdigest()


def connect_read(path):
    if not path.is_file():
        raise FileNotFoundError(
            f"Base SQLite introuvable : {path}"
        )

    db = sqlite3.connect(
        path.as_uri() + "?mode=ro",
        uri=True,
        timeout=5,
    )
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=5000")

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    # Avant query_only, qui interdirait de les créer.
    tours_lecture.rebrancher(db)

    db.execute("PRAGMA query_only=ON")

    return db


def connect_write(path):
    if not path.is_file():
        raise FileNotFoundError(
            f"Base SQLite introuvable : {path}"
        )

    db = sqlite3.connect(
        path,
        timeout=5,
        isolation_level=None,
    )
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA busy_timeout=5000")

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    tours_lecture.rebrancher(db)

    return db


def table_exists(db, name):
    return db.execute(
        """
        SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = ?
        """,
        (name,),
    ).fetchone() is not None


def table_columns(db, name):
    return [
        row[1]
        for row in db.execute(f"PRAGMA table_info({name})")
    ]


def row_dict(row):
    return None if row is None else dict(row)


def check_tables(db, expected_columns, require, hint):
    """
    Vérifie des tables existantes (colonnes exactes).
    require=True : toutes doivent exister.
    Retourne la liste des tables absentes.
    """

    missing = []

    for name, columns in expected_columns.items():
        if not table_exists(db, name):
            missing.append(name)
            continue

        if table_columns(db, name) != columns:
            raise Refusal(
                f"Table {name} existante avec un schéma "
                "inattendu. Aucune modification."
            )

    if require and missing:
        raise Refusal(
            "Tables d'administration absentes ("
            + ", ".join(missing)
            + f") : exécuter d'abord {hint}."
        )

    return missing


def strip_private(result):
    """Retire les clés internes (préfixe _) de l'aperçu."""

    preview = result.get("preview")

    if isinstance(preview, dict):
        for key in [k for k in preview if k.startswith("_")]:
            del preview[key]

    return result


# ============================================================
# OPÉRATIONS
# ============================================================

def find_op(db, journal, key):
    if not table_exists(db, journal.ops_table):
        return None

    return row_dict(
        db.execute(
            f"SELECT * FROM {journal.ops_table} "
            "WHERE operation_key = ?",
            (key,),
        ).fetchone()
    )


def op_changes(db, journal, key):
    return [
        dict(row)
        for row in db.execute(
            f"SELECT * FROM {journal.changes_table} "
            "WHERE operation_key = ? ORDER BY id",
            (key,),
        )
    ]


def already_applied(existing, kind, payload, reason):
    if (
        existing["kind"] != kind
        or existing["payload_json"] != canonical(payload)
        or (reason is not None and existing["reason"] != reason)
    ):
        raise Refusal(
            f"Clé d'opération {existing['operation_key']} déjà "
            "utilisée pour une autre opération. Aucune écriture."
        )

    if existing["reverted_by"] is not None:
        raise Refusal(
            f"Opération {existing['operation_key']} déjà appliquée "
            f"puis annulée ({existing['reverted_by']}). "
            "Utiliser une nouvelle clé."
        )

    return {
        "operation_key": existing["operation_key"],
        "kind": kind,
        "already_applied": True,
        "applied_at": existing["applied_at"],
        "message": "Opération déjà appliquée : aucune écriture.",
        "dry_run": None,
        "messages_sent": 0,
    }


def execute(args, journal, kind, op_key, payload, inspect, mutate):
    """
    inspect(db) -> (state, preview) ; lève Refusal si refus.
    mutate(db, preview, now, op_key) -> [(table, row_key, before, after)].

    preview["nothing_to_do"] vrai : aucune écriture, aucune opération
    enregistrée.
    """

    path = args.db.expanduser().resolve()

    if not args.apply:
        db = connect_read(path)

        try:
            journal.check_schema(db, False)

            existing = find_op(db, journal, op_key) if op_key else None

            if existing is not None:
                result = already_applied(
                    existing, kind, payload, args.reason
                )
                result["dry_run"] = True
                return result

            state, preview = inspect(db)

        finally:
            db.close()

        token = digest({
            "kind": kind,
            "payload": payload,
            "state": state,
        })

        return strip_private({
            "kind": kind,
            "dry_run": True,
            "payload": payload,
            "preview": preview,
            "confirm_token": token,
            "messages_sent": 0,
        })

    if not args.confirm:
        raise Refusal("--apply exige --confirm <jeton du dry-run>.")

    if not op_key:
        raise Refusal("--apply exige --operation-key.")

    if not args.reason or not args.reason.strip():
        raise Refusal("--apply exige --reason.")

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            journal.check_schema(db, True)

            existing = find_op(db, journal, op_key)

            if existing is not None:
                result = already_applied(
                    existing, kind, payload, args.reason
                )
                result["dry_run"] = False
                db.execute("ROLLBACK")
                return result

            state, preview = inspect(db)

            token = digest({
                "kind": kind,
                "payload": payload,
                "state": state,
            })

            if token != args.confirm:
                raise Refusal(
                    "Jeton de confirmation différent : l'état de "
                    "la base ou les arguments ont changé depuis le "
                    "dry-run. Aucune écriture."
                )

            if preview.get("nothing_to_do"):
                db.execute("ROLLBACK")
                return strip_private({
                    "kind": kind,
                    "dry_run": False,
                    "nothing_to_do": True,
                    "preview": preview,
                    "messages_sent": 0,
                })

            now = timestamp()

            db.execute(
                f"""
                INSERT INTO {journal.ops_table} (
                    operation_key, kind, payload_json, reason,
                    token, applied_at, reverted_by
                )
                VALUES (?, ?, ?, ?, ?, ?, NULL)
                """,
                (
                    op_key,
                    kind,
                    canonical(payload),
                    args.reason.strip(),
                    token,
                    now,
                ),
            )

            changes = mutate(db, preview, now, op_key)

            for table, row_key, before, after in changes:
                db.execute(
                    f"""
                    INSERT INTO {journal.changes_table} (
                        operation_key, table_name, row_key,
                        before_json, after_json, happened_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        op_key,
                        table,
                        row_key,
                        None if before is None else canonical(before),
                        None if after is None else canonical(after),
                        now,
                    ),
                )

            db.execute("COMMIT")

        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    return strip_private({
        "kind": kind,
        "operation_key": op_key,
        "dry_run": False,
        "applied_at": now,
        "payload": payload,
        "preview": preview,
        "changes_logged": len(changes),
        "messages_sent": 0,
    })


def mark_reverted(db, journal, target_key, revert_key):
    """Marque l'opération annulée ; retourne la ligne de changement."""

    before = find_op(db, journal, target_key)

    result = db.execute(
        f"""
        UPDATE {journal.ops_table}
        SET reverted_by = ?
        WHERE operation_key = ? AND reverted_by IS NULL
        """,
        (revert_key, target_key),
    )

    if result.rowcount != 1:
        raise Refusal("Opération annulée entre-temps.")

    return (
        journal.ops_table,
        target_key,
        before,
        find_op(db, journal, target_key),
    )


def print_result(parser, handler, args, error_types=()):
    """Exécute une commande et imprime son JSON ; erreurs en français."""

    try:
        result = handler(args)

    except Refusal as exc:
        if exc.details is not None:
            print(json.dumps(exc.details, ensure_ascii=False, indent=2))
        parser.exit(1, f"Erreur : {exc}\n")

    except (
        ValueError,
        FileNotFoundError,
        json.JSONDecodeError,
        sqlite3.Error,
        *error_types,
    ) as exc:
        parser.exit(1, f"Erreur : {exc}\n")

    print(json.dumps(result, ensure_ascii=False, indent=2))
