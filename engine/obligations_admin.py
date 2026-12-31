#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration des obligations (phase 6, E1).

Moteur de tours, tables additives et amorçage. Aucun module existant
n'importe ce fichier : il est inerte tant qu'on ne le lance pas.

Même mécanique que cleaning_admin.py et comms_admin.py (admin_ops.py) :
dry-run par défaut, connexion en lecture seule ; --apply exige
--confirm <jeton>, --operation-key et --reason ; le jeton est recalculé
sous BEGIN IMMEDIATE (refus s'il diffère) ; même clé et même contenu :
« déjà appliquée », aucune écriture ; chaque ligne modifiée est
journalisée (avant/après JSON) dans ob_admin_changes.
Aucun envoi WhatsApp.

Sous-commandes :
  migrate          tables ob_* (additif, idempotent, sans jeton)
  seed             amorçage des tours (config/obligations_seed.json) ;
                   le contrôle intégré doit passer, sinon refus
  status --on J    lecture seule : titulaires, prochains, derniers
                   passages, retards, interrupteurs
  switch           interrupteur d'obligation (--name, --on|--off)
  override         add|revoke : remplacement ponctuel d'un titulaire
                   calendaire (volets), sans décaler la suite
  baseline         remise à zéro des Faits d'une obligation au tour
                   par tour, donc du retard (vacances) ; journalisée,
                   annulable avec revert ; les messages de déséquilibre
                   encore planifiés et devenus faux sont écartés, et le
                   texte « depuis le <date> » repart de ce jour
  void             annule un événement (--event-id), sans le supprimer
  reopen-cleaning  rouvre une tâche du grand ménage déclarée faite par
                   erreur (--task-id), sans toucher tm_events (étape E3)
  revert           annule une opération (clé revert:<clé>)
  prepare-obligation-messages
                   prépare les livraisons d'obligations du jour (volets,
                   étapes E6 et E8) dans ob_delivery ; aperçu par défaut,
                   --apply pour écrire ; aucun envoi
  preview-obligation-messages --on J --days N
                   lecture seule : ce qui partirait et à quelle heure
  delivery-status  état des livraisons d'obligations (sans texte)

migrate crée aussi, de façon additive, ob_delivery, ob_delivery_log et
ob_sender_lease (étape E6 : transport des obligations ; nm_delivery n'est
pas touchée).

migrate crée aussi, de façon additive, hk_conversation_log (étapes E17 et
E18 : mémoire conversationnelle sans numéro ; voir
conversation_memory_admin.py pour la reprise et la purge).

migrate crée aussi, de façon additive, hk_reactions et
hk_completion_reversals (étape E3), puis hk_group_gate_stats (étape E4 :
compteurs du filtre du groupe, sans texte ni identifiant). status, switch,
override, baseline, void et seed ne dépendent pas de ces trois tables : ils
continuent de fonctionner sur une base migrée avant l'étape E3 ou E4.

Exemples :
  python3 engine/obligations_admin.py migrate
  python3 engine/obligations_admin.py seed
  python3 engine/obligations_admin.py seed --apply --confirm <jeton> \\
      --operation-key seed-2026-12-09 --reason "Amorçage des tours"
  python3 engine/obligations_admin.py status --on 2026-12-14
"""

import argparse
import json
import re
import sqlite3
import sys

from datetime import date, datetime, timedelta
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402
import foyer  # noqa: E402
import obligation_rules as rules  # noqa: E402
import tours_lecture  # noqa: E402

from admin_ops import (  # noqa: E402
    Journal,
    Refusal,
    TZ,
    canonical,
    check_tables,
    connect_read,
    connect_write,
    digest,
    execute,
    find_op,
    mark_reverted,
    op_changes,
    print_result,
    row_dict,
    table_columns,
    table_exists,
    today_paris,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
DEFAULT_SEED = ROOT / "config" / "obligations_seed.json"

OPERATOR_NAME = "Alex"
SEED_DECLARED_BY = "seed"

HINT = "obligations_admin.py migrate --apply"


# ============================================================
# SCHÉMA (SQL exact du plan §2.2 à §2.4, tables additives)
# ============================================================

SCHEMA = {
    "ob_admin_ops": """
        CREATE TABLE IF NOT EXISTS ob_admin_ops (
          operation_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
          payload_json TEXT NOT NULL,
          reason TEXT NOT NULL CHECK(reason != ''),
          token TEXT NOT NULL, applied_at TEXT NOT NULL,
          reverted_by TEXT REFERENCES ob_admin_ops(operation_key))
    """,
    "ob_admin_changes": """
        CREATE TABLE IF NOT EXISTS ob_admin_changes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          table_name TEXT NOT NULL, row_key TEXT NOT NULL,
          before_json TEXT, after_json TEXT, happened_at TEXT NOT NULL)
    """,
    "ob_switches": """
        CREATE TABLE IF NOT EXISTS ob_switches (
          name TEXT PRIMARY KEY CHECK(name GLOB '[a-z]*' AND name NOT GLOB '*[^a-z_.]*'),
          enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          updated_at TEXT NOT NULL)
    """,
    "ob_events": """
        CREATE TABLE IF NOT EXISTS ob_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_key TEXT NOT NULL UNIQUE,
          obligation TEXT NOT NULL CHECK(obligation GLOB '[a-z]*' AND obligation NOT GLOB '*[^a-z_]*'),
          action TEXT NOT NULL CHECK(action IN ('done','need')),
          day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
          performed_by TEXT,
          declared_by TEXT NOT NULL,
          holder_before TEXT,
          source TEXT NOT NULL CHECK(source IN ('seed','private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL,
          CHECK((action = 'done') = (performed_by IS NOT NULL)),
          CHECK((source IN ('seed','admin')) = (operation_key IS NOT NULL)))
    """,
    "ob_event_voids": """
        CREATE TABLE IF NOT EXISTS ob_event_voids (
          event_id INTEGER PRIMARY KEY REFERENCES ob_events(id),
          voided_by TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('declarant','performer','admin')),
          source_ref TEXT, operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          voided_at TEXT NOT NULL)
    """,
    "ob_calendar_overrides": """
        CREATE TABLE IF NOT EXISTS ob_calendar_overrides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          obligation TEXT NOT NULL, day TEXT NOT NULL, member TEXT NOT NULL,
          origin TEXT NOT NULL CHECK(origin IN ('admin','agreement')),
          agreement_id INTEGER, operation_key TEXT,
          created_at TEXT NOT NULL, revoked_at TEXT)
    """,
    "ob_baselines": """
        CREATE TABLE IF NOT EXISTS ob_baselines (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          obligation TEXT NOT NULL,
          after_event_id INTEGER NOT NULL,
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL)
    """,
    # Étape E3 (plan §2.7). Idempotence du ✅ et de son retrait. Seule
    # exception au « pas de JID » : target_key_json (remoteJid, id,
    # participant du message d'origine), sans quoi on ne peut pas retirer
    # le ✅. covers_json liste les déclarations couvertes par le ✅.
    "hk_reactions": """
        CREATE TABLE IF NOT EXISTS hk_reactions (
          reaction_key TEXT PRIMARY KEY
            CHECK(reaction_key GLOB 'react:*' OR reaction_key GLOB 'unreact:*'),
          chat_kind TEXT NOT NULL CHECK(chat_kind IN ('private','group')),
          target_key_json TEXT NOT NULL,
          emoji TEXT NOT NULL CHECK(emoji IN ('✅','')),
          status TEXT NOT NULL
            CHECK(status IN ('reserved','sent','ambiguous','skipped')),
          status_reason TEXT,
          covers_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK((reaction_key GLOB 'react:*') = (emoji = '✅')))
    """,
    # Étape E3 : réouverture d'une tâche du grand ménage, sans toucher
    # tm_events. generation = génération de la déclaration annulée (0 pour
    # declare:<id>, n pour declare:<id>:g<n>) ; la suivante vaut n + 1.
    "hk_completion_reversals": """
        CREATE TABLE IF NOT EXISTS hk_completion_reversals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tm_tasks(id),
          generation INTEGER NOT NULL CHECK(generation >= 0),
          original_event_key TEXT NOT NULL,
          before_json TEXT NOT NULL,
          attestation_json TEXT,
          reversed_by TEXT NOT NULL,
          role TEXT NOT NULL
            CHECK(role IN ('declarant','witness','responsible','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          reversed_at TEXT NOT NULL,
          UNIQUE(task_id, generation),
          CHECK((role = 'admin') = (operation_key IS NOT NULL)))
    """,
    # Étape E4 (plan §2.7) : compteurs du filtre du groupe, sans texte, sans
    # numéro, sans identifiant. Le motif GLOB de outcome et de reason refuse
    # en base tout ce qui ressemblerait à un numéro, un JID ou une phrase :
    # lettre minuscule en tête, puis minuscules, chiffres et soulignés
    # seulement (reason vaut m<id du membre>_phone ou m<id>_lid pour un auteur
    # reconnu, ou ambiguous, conflict, lid_unmapped, unknown).
    "hk_group_gate_stats": """
        CREATE TABLE IF NOT EXISTS hk_group_gate_stats (
          day TEXT NOT NULL
            CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
          mode TEXT NOT NULL CHECK(mode IN ('shadow','live')),
          outcome TEXT NOT NULL
            CHECK(outcome GLOB '[a-z]*' AND outcome NOT GLOB '*[^a-z_]*'
                  AND length(outcome) <= 40),
          reason TEXT NOT NULL
            CHECK(reason GLOB '[a-z]*' AND reason NOT GLOB '*[^a-z0-9_]*'
                  AND length(reason) <= 40),
          count INTEGER NOT NULL CHECK(count >= 1),
          PRIMARY KEY (day, mode, outcome, reason))
    """,
    # Étape E6 (plan §2.6) : transport des obligations. Table additive
    # distincte de nm_delivery (schéma figé, jamais modifié). Le corps n'a
    # jamais de deux-points (CHECK en base) ; aucun JID, aucun numéro : le
    # destinataire est un member_id ou le groupe. L'heure de départ « pas
    # avant » est stockée (not_before), dans la fenêtre 10:00-21:00.
    "ob_delivery": """
        CREATE TABLE IF NOT EXISTS ob_delivery (
          delivery_key TEXT PRIMARY KEY CHECK(delivery_key LIKE 'ob:%'),
          obligation TEXT NOT NULL CHECK(obligation GLOB '[a-z]*' AND obligation NOT GLOB '*[^a-z_]*'),
          kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
          audience TEXT NOT NULL CHECK(audience IN ('group','member')),
          member_id INTEGER REFERENCES members(id),
          delivery_day TEXT NOT NULL,
          not_before TEXT NOT NULL DEFAULT '10:00' CHECK(not_before >= '10:00' AND not_before < '21:00'),
          state_ref TEXT NOT NULL,
          body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1500 AND instr(body, ':') = 0),
          preference_scope TEXT,
          priority INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL CHECK(created_by IN ('scheduler','agent','admin')),
          status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN
            ('planned','reserved','sent','ambiguous','skipped','expired')),
          status_reason TEXT, message_id TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reserved_at TEXT, sent_at TEXT,
          CHECK((audience = 'group' AND member_id IS NULL) OR (audience = 'member' AND member_id IS NOT NULL)))
    """,
    "ob_delivery_log": """
        CREATE TABLE IF NOT EXISTS ob_delivery_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          delivery_key TEXT NOT NULL REFERENCES ob_delivery(delivery_key),
          event TEXT NOT NULL CHECK(event GLOB '[a-z]*' AND event NOT GLOB '*[^a-z_]*'),
          reason TEXT, happened_at TEXT NOT NULL)
    """,
    "ob_sender_lease": """
        CREATE TABLE IF NOT EXISTS ob_sender_lease (
          id INTEGER PRIMARY KEY CHECK(id = 1), instance_id TEXT NOT NULL, expires_at TEXT NOT NULL)
    """,
    # Étapes E17 et E18 (plan phase 6b, section F) : mémoire conversationnelle.
    # Texte gardé en local, sans numéro ni JID (clé interne par membre), 12 mois
    # puis purge par conversation_memory_admin.py purge-conversations.
    # conversation_member_id : membre propriétaire d'une conversation privée
    # (NULL pour le groupe). author_member_id NULL : le bot. msg_ref : 32
    # premiers caractères d'un sha256 (idempotence, jamais l'identifiant).
    "hk_conversation_log": """
        CREATE TABLE IF NOT EXISTS hk_conversation_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL CHECK(scope IN ('private','group')),
          conversation_member_id INTEGER REFERENCES members(id),
          author_member_id INTEGER REFERENCES members(id),
          msg_ref TEXT UNIQUE,
          text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4000),
          norm_text TEXT NOT NULL,
          created_at TEXT NOT NULL,
          CHECK((scope = 'private') = (conversation_member_id IS NOT NULL)))
    """,
}

# Tables de l'étape E1 : seules vérifiées par check_schema (status,
# switch, seed, override, baseline, void, revert restent utilisables sur une
# base migrée avant l'étape E3).
CORE_TABLES = (
    "ob_admin_ops", "ob_admin_changes", "ob_switches", "ob_events",
    "ob_event_voids", "ob_calendar_overrides", "ob_baselines",
)
E3_TABLES = ("hk_reactions", "hk_completion_reversals")
E4_TABLES = ("hk_group_gate_stats",)
E6_TABLES = ("ob_delivery", "ob_delivery_log", "ob_sender_lease")
E17_TABLES = ("hk_conversation_log",)

# name -> (table, SQL, unique, partial, colonnes)
INDEXES = {
    "ob_events_lookup": (
        "ob_events",
        """
        CREATE INDEX IF NOT EXISTS ob_events_lookup
          ON ob_events(obligation, action, id)
        """,
        False, False, ["obligation", "action", "id"],
    ),
    "ob_cal_override_active": (
        "ob_calendar_overrides",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS ob_cal_override_active
          ON ob_calendar_overrides(obligation, day) WHERE revoked_at IS NULL
        """,
        True, True, ["obligation", "day"],
    ),
    "hk_conv_private": (
        "hk_conversation_log",
        """
        CREATE INDEX IF NOT EXISTS hk_conv_private
          ON hk_conversation_log(scope, conversation_member_id, created_at)
        """,
        False, False, ["scope", "conversation_member_id", "created_at"],
    ),
    "hk_conv_time": (
        "hk_conversation_log",
        """
        CREATE INDEX IF NOT EXISTS hk_conv_time
          ON hk_conversation_log(scope, created_at)
        """,
        False, False, ["scope", "created_at"],
    ),
}

EXPECTED_COLUMNS = {
    "ob_admin_ops": [
        "operation_key", "kind", "payload_json", "reason", "token",
        "applied_at", "reverted_by",
    ],
    "ob_admin_changes": [
        "id", "operation_key", "table_name", "row_key", "before_json",
        "after_json", "happened_at",
    ],
    "ob_switches": ["name", "enabled", "operation_key", "updated_at"],
    "ob_events": [
        "id", "event_key", "obligation", "action", "day", "performed_by",
        "declared_by", "holder_before", "source", "source_ref",
        "operation_key", "created_at",
    ],
    "ob_event_voids": [
        "event_id", "voided_by", "role", "source_ref", "operation_key",
        "voided_at",
    ],
    "ob_calendar_overrides": [
        "id", "obligation", "day", "member", "origin", "agreement_id",
        "operation_key", "created_at", "revoked_at",
    ],
    "ob_baselines": [
        "id", "obligation", "after_event_id", "operation_key", "created_at",
    ],
    "hk_reactions": [
        "reaction_key", "chat_kind", "target_key_json", "emoji", "status",
        "status_reason", "covers_json", "created_at", "updated_at",
    ],
    "hk_completion_reversals": [
        "id", "task_id", "generation", "original_event_key", "before_json",
        "attestation_json", "reversed_by", "role", "source_ref",
        "operation_key", "reversed_at",
    ],
    "hk_group_gate_stats": ["day", "mode", "outcome", "reason", "count"],
    "ob_delivery": [
        "delivery_key", "obligation", "kind", "audience", "member_id",
        "delivery_day", "not_before", "state_ref", "body",
        "preference_scope", "priority", "created_by", "status",
        "status_reason", "message_id", "created_at", "updated_at",
        "reserved_at", "sent_at",
    ],
    "ob_delivery_log": ["id", "delivery_key", "event", "reason", "happened_at"],
    "ob_sender_lease": ["id", "instance_id", "expires_at"],
    "hk_conversation_log": [
        "id", "scope", "conversation_member_id", "author_member_id",
        "msg_ref", "text", "norm_text", "created_at",
    ],
}

# Colonnes de tables hors ob_* modifiées par reopen-cleaning (journal
# avant/après et revert). Vérifiées exactement avant toute écriture.
EXTERNAL_COLUMNS = {
    "tm_tasks": [
        "id", "task_code", "assigned_to", "due_at", "status", "cleaning",
        "created_at", "updated_at", "completed_at", "completed_by",
    ],
    "tm_events": ["id", "event_key", "task_id", "action", "actor", "happened_at"],
    "hk_task_attestations": [
        "id", "task_id", "cycle_sunday", "witness", "responsible",
        "source_message_key", "created_at",
    ],
}

TABLE_KEYS = {
    "ob_events": "event_key",
    "ob_event_voids": "event_id",
    "ob_calendar_overrides": "id",
    "ob_baselines": "id",
    "ob_switches": "name",
    # Étape E3 (reopen-cleaning) : lignes restaurables par revert.
    "tm_tasks": "id",
    "hk_task_attestations": "id",
    "hk_completion_reversals": "id",
}

TEXT_KEYS = ("name", "event_key")
# Clé texte malgré le nom de colonne « id » (tm_tasks.id est un TEXT).
TEXT_TABLES = ("tm_tasks",)


def key_value(table, row_key):
    """Valeur de clé typée (texte ou entier) pour une ligne journalisée."""

    if TABLE_KEYS[table] in TEXT_KEYS or table in TEXT_TABLES:
        return row_key

    return int(row_key)


def index_problems(db):
    """(manquants, différents) pour les index des tables existantes."""

    missing = []
    wrong = []

    for name, (table, _sql, unique, partial, columns) in INDEXES.items():
        if not table_exists(db, table):
            continue

        found = None

        # main. : après la bascule des tours, une vue temporaire porte le nom de
        # la table (ob_events, ob_calendar_overrides) ; les index sont ceux de la
        # vraie table.
        for row in db.execute(f"PRAGMA main.index_list({table})"):
            if row["name"] == name:
                found = row

        if found is None:
            missing.append(name)
            continue

        indexed = [
            r["name"] for r in db.execute(f"PRAGMA main.index_info({name})")
        ]

        if (
            indexed != columns
            or bool(found["unique"]) != unique
            or bool(found["partial"]) != partial
        ):
            wrong.append(name)

    return missing, wrong


def check_columns(db, require, tables=CORE_TABLES):
    return check_tables(
        db, {name: EXPECTED_COLUMNS[name] for name in tables}, require, HINT
    )


def check_schema(db, require):
    missing = check_columns(db, require)
    absent, wrong = index_problems(db)

    if wrong:
        raise Refusal(
            "Index existant avec une définition inattendue ("
            + ", ".join(wrong) + "). Aucune modification."
        )

    if absent:
        raise Refusal(
            "Index absent (" + ", ".join(absent)
            + f") : exécuter d'abord {HINT}."
        )

    return missing


def check_reopen_schema(db, require):
    """Schéma complet exigé par reopen-cleaning (E1 puis E3 puis tables
    externes lues et modifiées, colonnes exactes)."""

    missing = check_schema(db, require)
    missing += check_columns(db, require, E3_TABLES)

    for name, columns in EXTERNAL_COLUMNS.items():
        if not table_exists(db, name):
            if require:
                raise Refusal(
                    f"Table {name} absente : réouverture impossible "
                    "(cleaning_admin.py migrate)."
                )

            missing.append(name)
            continue

        if table_columns(db, name) != columns:
            raise Refusal(
                f"Table {name} existante avec un schéma inattendu. "
                "Aucune modification."
            )

    return missing


JOURNAL = Journal("ob_admin_ops", "ob_admin_changes", check_schema)
REOPEN_JOURNAL = Journal(
    "ob_admin_ops", "ob_admin_changes", check_reopen_schema
)


# ============================================================
# LECTURE DU GRAND LIVRE
# ============================================================

def fetch(db, table, row_key):
    column = TABLE_KEYS[table]

    return row_dict(
        db.execute(
            f"SELECT * FROM {table} WHERE {column} = ?",
            (key_value(table, row_key),),
        ).fetchone()
    )


def load_events(db, obligations=None):
    rows = db.execute("SELECT * FROM ob_events ORDER BY id")

    return [
        dict(row) for row in rows
        if obligations is None or row["obligation"] in obligations
    ]


def load_void_ids(db):
    return {
        row[0] for row in db.execute("SELECT event_id FROM ob_event_voids")
    }


def load_baselines(db):
    return [dict(r) for r in db.execute("SELECT * FROM ob_baselines ORDER BY id")]


def load_overrides(db):
    return [
        dict(r) for r in db.execute("SELECT * FROM ob_calendar_overrides ORDER BY id")
    ]


def load_switches(db):
    return fonctions.load_switches(db)


def states_now(db, config, day):
    return rules.state_on(
        config,
        day,
        load_events(db),
        load_void_ids(db),
        load_baselines(db),
        load_overrides(db),
        load_sent_nudges(db),
        tours_lecture.tours_du_moteur(db),
        load_absences(db),
    )


def load_absences(db):
    """Absences pour les calculs ([] sauf bascule active et fonction
    allumée, E04 T1)."""

    import absences

    return absences.lire_absences_pour_calcul(db)


def load_sent_nudges(db):
    """Rappels de tour envoyés (table du transport absente : aucun)."""

    import obligations_prepare  # import tardif : pas de cycle

    return obligations_prepare.load_nudge_history(db)


def next_turn_states(config, obligation, events, voided, baselines, day=None):
    after = max(
        (b["after_event_id"] for b in baselines if b["obligation"] == obligation),
        default=0,
    )

    return rules.turn_state(config, obligation, events, voided, after, day)


def brief_state(state):
    return {
        "faits": state["faits"],
        "retard": state["retard"],
        "prochain": state["prochain"],
        "dernier": state["dernier"],
    }


def check_obligation(config, name, kind):
    spec = config["obligations"].get(name)

    if spec is None:
        raise Refusal(
            f"Obligation inconnue : {name}. Obligations : "
            + ", ".join(config["obligations"])
        )

    if spec["kind"] != kind:
        wanted = (
            "calendaire (volets)" if kind == rules.KIND_CALENDAR
            else "au tour par tour"
        )
        raise Refusal(f"{name} n'est pas une obligation {wanted}.")

    return spec


def parse_day_arg(value):
    try:
        return rules.parse_day(value).isoformat()
    except ValueError as exc:
        raise Refusal(str(exc)) from exc


# ============================================================
# MIGRATE
# ============================================================

def command_migrate(args):
    path = args.db.expanduser().resolve()
    reader = connect_read(path)

    try:
        missing = check_columns(reader, False, tuple(SCHEMA))
        absent, wrong = index_problems(reader)

        if wrong:
            raise Refusal(
                "Index existant avec une définition inattendue ("
                + ", ".join(wrong) + "). Aucune modification."
            )
    finally:
        reader.close()

    indexes_to_create = [
        name for name, (table, *_rest) in INDEXES.items()
        if table in missing or name in absent
    ]

    result = {
        "dry_run": not args.apply,
        "tables_present": [n for n in SCHEMA if n not in missing],
        "tables_to_create": missing,
        "indexes_to_create": indexes_to_create,
        "messages_sent": 0,
    }

    if not args.apply or not (missing or indexes_to_create):
        if args.apply:
            result["message"] = "Migration déjà appliquée."

        return result

    db = connect_write(path)

    # Créer un index sur une table masquée par une vue temporaire (après la
    # bascule des tours) échoue : cette migration travaille sur les vraies tables.
    tours_lecture.debrancher(db)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            check_columns(db, False, tuple(SCHEMA))

            for sql in SCHEMA.values():
                db.execute(sql)

            for _table, sql, *_rest in INDEXES.values():
                db.execute(sql)

            check_schema(db, True)
            check_columns(
                db, True, E3_TABLES + E4_TABLES + E6_TABLES + E17_TABLES
            )
            db.execute("COMMIT")

        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    result["created"] = missing
    result["indexes_created"] = indexes_to_create

    return result


# ============================================================
# STATUS (lecture seule)
# ============================================================

def command_status(args):
    config = rules.load_config(args.config, db=args.db)
    day = rules.parse_day(args.on) if args.on else today_paris()
    path = args.db.expanduser().resolve()
    reader = connect_read(path)

    try:
        missing = check_schema(reader, False)

        if missing:
            return {
                "on": day.isoformat(),
                "tables_absentes": missing,
                "message": (
                    "Tables d'obligations absentes ("
                    + ", ".join(missing)
                    + ") : lance d'abord " + HINT
                    + " (sur une copie pour un essai)."
                ),
                "messages_sent": 0,
            }

        states = states_now(reader, config, day)
        switches = load_switches(reader)

    finally:
        reader.close()

    summary = []
    obligations = {}

    for name, state in states.items():
        if state["kind"] == rules.KIND_CALENDAR:
            summary.append(f"{state['label']} {state['holder']}")
            obligations[name] = {
                "label": state["label"],
                "kind": state["kind"],
                "titulaire": state["holder"],
                "prevu": state["scheduled"],
                "remplace": state["replaced"],
                "dernier_passage": state["dernier_passage"],
            }
        else:
            summary.append(f"{state['label']} {state['prochain']}")
            obligations[name] = {
                "label": state["label"],
                "kind": state["kind"],
                "prochain": state["prochain"],
                "faits": state["faits"],
                "retard": state["retard"],
                "dernier": state["dernier"],
                "dernier_jour": state["dernier_jour"],
                "dernier_passage": state["dernier_passage"],
                "alertes_retard": state["alertes_retard"],
            }

    return {
        "on": day.isoformat(),
        "resume": summary,
        "obligations": obligations,
        "seuil_retard": config["retard"]["threshold"],
        "interrupteurs": {
            name: switches.get(name, False)
            for name in rules.switch_names(config)
        },
        "messages_sent": 0,
    }


# ============================================================
# SEED
# ============================================================

def load_seed(path, config):
    try:
        seed = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise Refusal(f"Fichier d'amorçage introuvable : {path}") from exc
    except json.JSONDecodeError as exc:
        raise Refusal(f"Fichier d'amorçage illisible : {exc}") from exc

    if not isinstance(seed, dict) or seed.get("_format") != "obligations_seed_v1":
        raise Refusal("Fichier d'amorçage : _format obligations_seed_v1 attendu.")

    if not isinstance(seed.get("source"), str) or not seed["source"].strip():
        raise Refusal("Fichier d'amorçage : source attendue.")

    order = config["order"]
    turns = rules.obligation_names(config, rules.KIND_TURNS)
    keys = set()
    events = []

    for raw in seed.get("events", []):
        obligation = raw.get("obligation")
        member = raw.get("member")

        if obligation not in turns:
            raise Refusal(
                f"Amorçage : obligation {obligation!r} inconnue ou non "
                "au tour par tour."
            )

        if member not in order:
            raise Refusal(f"Amorçage : membre {member!r} inconnu.")

        day = parse_day_arg(raw.get("day"))
        key = f"seed:{obligation}:{day}:{member}"

        if key in keys:
            raise Refusal(f"Amorçage : événement en double ({key}).")

        keys.add(key)
        events.append({
            "event_key": key,
            "obligation": obligation,
            "action": "done",
            "day": day,
            "performed_by": member,
        })

    order_index = {name: i for i, name in enumerate(config["obligations"])}
    events.sort(key=lambda e: (e["day"], order_index[e["obligation"]], e["event_key"]))

    control = seed.get("controle")

    if not isinstance(control, dict) or set(control) != set(turns):
        raise Refusal(
            "Amorçage : le contrôle intégré doit couvrir toutes les "
            "obligations au tour par tour (" + ", ".join(turns) + ")."
        )

    return {
        "source": seed["source"].strip(),
        "events": events,
        "controle": control,
    }


def run_control(config, seed_events, control):
    """
    Contrôle intégré : l'amorçage seul doit donner les Faits, le dernier
    et le prochain attendus. Retourne (ok, détail).
    """

    numbered = [dict(e, id=i + 1) for i, e in enumerate(seed_events)]
    detail = {}
    ok = True

    for obligation, expected in control.items():
        state = rules.turn_state(config, obligation, numbered)
        got = {
            "faits": state["faits"],
            "dernier": state["dernier"],
            "prochain": state["prochain"],
        }
        want = {
            "faits": expected.get("faits"),
            "dernier": expected.get("dernier"),
            "prochain": expected.get("prochain"),
        }
        same = got == want
        ok = ok and same
        detail[obligation] = {"ok": same, "obtenu": got, "attendu": want}

    return ok, detail


def command_seed(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "obligations_admin.seed",
    )

    config = rules.load_config(args.config, db=args.db)
    seed = load_seed(args.file or DEFAULT_SEED, config)
    events = seed["events"]
    seeded = sorted({e["obligation"] for e in events} | set(seed["controle"]))
    seed_keys = [e["event_key"] for e in events]
    payload = {"source": seed["source"], "digest": digest(events)}

    ok, detail = run_control(config, events, seed["controle"])

    if not ok:
        raise Refusal(
            "Contrôle intégré de l'amorçage en échec : aucune écriture.",
            {"controle": detail},
        )

    def inspect(db):
        check_schema(db, True)

        existing = load_events(db, seeded)
        by_key = {e["event_key"]: e for e in existing}
        foreign_done = [
            e["event_key"] for e in existing
            if e["source"] != "seed" and e["action"] == "done"
        ]
        stray = [
            e["event_key"] for e in existing
            if e["source"] == "seed" and e["event_key"] not in seed_keys
        ]
        present = [k for k in seed_keys if k in by_key]

        if foreign_done:
            raise Refusal(
                "Des passages réels existent déjà pour ces obligations : "
                "amorçage refusé (" + ", ".join(foreign_done[:5]) + ")."
            )

        if stray:
            raise Refusal(
                "Un autre amorçage existe déjà (" + ", ".join(stray[:5])
                + ") : annuler d'abord son opération avec revert."
            )

        if present and len(present) != len(seed_keys):
            raise Refusal(
                "Amorçage partiel déjà présent : aucune écriture."
            )

        nothing = bool(present)
        state = {
            "existing": [
                [e["id"], e["event_key"], e["source"], e["action"]]
                for e in existing
            ],
            "seed": payload["digest"],
        }
        preview = {
            "source": seed["source"],
            "events_to_insert": [] if nothing else seed_keys,
            "events_already_present": len(present),
            "controle": detail,
            "controle_ok": True,
            "nothing_to_do": nothing,
            "_events": [] if nothing else events,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        changes = []

        for event in preview["_events"]:
            db.execute(
                """
                INSERT INTO ob_events (
                    event_key, obligation, action, day, performed_by,
                    declared_by, holder_before, source, source_ref,
                    operation_key, created_at
                )
                VALUES (?, ?, 'done', ?, ?, ?, NULL, 'seed', NULL, ?, ?)
                """,
                (
                    event["event_key"], event["obligation"], event["day"],
                    event["performed_by"], SEED_DECLARED_BY, op_key, now,
                ),
            )
            changes.append((
                "ob_events", event["event_key"], None,
                fetch(db, "ob_events", event["event_key"]),
            ))

        # Double contrôle sur les lignes réellement écrites.
        stored = [
            e for e in load_events(db, seeded)
            if e["source"] == "seed" and e["operation_key"] == op_key
        ]
        ok_db, _ = run_control(config, stored, seed["controle"])

        if not ok_db:
            raise Refusal(
                "Contrôle de l'amorçage en échec après écriture : annulé."
            )

        return changes

    return execute(
        args, JOURNAL, "seed", args.operation_key, payload, inspect, mutate,
    )


# ============================================================
# SWITCH
# ============================================================

def command_switch(args):
    config = rules.load_config(args.config, db=args.db)
    name = args.name
    enabled = 1 if args.enable else 0

    if name not in rules.switch_names(config):
        raise Refusal(
            f"Interrupteur inconnu : {name}. Valides : "
            + ", ".join(rules.switch_names(config))
        )

    payload = {"name": name, "enabled": bool(enabled)}

    def inspect(db):
        check_schema(db, True)

        if fonctions.has_table(db):
            raise Refusal(
                "Les interrupteurs sont maintenant par fonction. Utilise "
                "python3 engine/fonctions_admin.py set <fonction> on|off "
                "(liste des fonctions, fonctions_admin.py status)."
            )

        row = fetch(db, "ob_switches", name)
        current = bool(row["enabled"]) if row else False
        nothing = current == bool(enabled)

        return {"row": row}, {
            "name": name,
            "avant": "allumé" if current else "éteint",
            "apres": "allumé" if enabled else "éteint",
            "nothing_to_do": nothing,
            "_row": row,
        }

    def mutate(db, preview, now, op_key):
        row = preview["_row"]

        if row is None:
            db.execute(
                """
                INSERT INTO ob_switches (name, enabled, operation_key, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (name, enabled, op_key, now),
            )
        else:
            result = db.execute(
                """
                UPDATE ob_switches
                SET enabled = ?, operation_key = ?, updated_at = ?
                WHERE name = ? AND updated_at = ?
                """,
                (enabled, op_key, now, name, row["updated_at"]),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de l'interrupteur.")

        return [("ob_switches", name, row, fetch(db, "ob_switches", name))]

    return execute(
        args, JOURNAL, "switch", args.operation_key, payload, inspect, mutate,
    )


# ============================================================
# OVERRIDE
# ============================================================

def with_message_reconcile(result, args):
    """Après un remplacement appliqué (ou annulé), remet à jour les
    livraisons d'obligations du jour : le remplaçant est prévenu, l'ancien
    titulaire est écarté, et inversement si le remplacement est révoqué
    (étape E8). Rien ne se passe sans l'interrupteur obligations.prepare ;
    jamais bloquant : le remplacement est déjà enregistré."""

    if (
        not isinstance(result, dict)
        or result.get("dry_run") is not False
        or result.get("already_applied")
        or result.get("nothing_to_do")
    ):
        return result

    import obligations_prepare as prepare_module

    result["livraisons_obligations"] = prepare_module.reconcile_after_change(
        args.db, config_path=args.config,
    )

    return result


def active_override(db, obligation, day):
    return row_dict(
        db.execute(
            """
            SELECT * FROM ob_calendar_overrides
            WHERE obligation = ? AND day = ? AND revoked_at IS NULL
            """,
            (obligation, day),
        ).fetchone()
    )


def command_override(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "obligations_admin.override",
    )

    config = rules.load_config(args.config, db=args.db)
    obligation = args.obligation
    check_obligation(config, obligation, rules.KIND_CALENDAR)
    day = parse_day_arg(args.day)
    adding = args.override_action == "add"

    if adding and args.member not in config["order"]:
        raise Refusal(
            f"Membre inconnu : {args.member}. Membres : "
            + ", ".join(config["order"])
        )

    payload = {
        "action": args.override_action,
        "obligation": obligation,
        "day": day,
    }

    if adding:
        payload["member"] = args.member

    def following(overrides, count=3):
        first = rules.parse_day(day)
        out = {}

        for step in range(1, count + 1):
            current = first + timedelta(days=step)
            out[current.isoformat()] = rules.calendar_holder(
                config, obligation, current, overrides
            )["holder"]

        return out

    def inspect(db):
        check_schema(db, True)
        overrides = load_overrides(db)
        scheduled = rules.calendar_scheduled(config, obligation, day)
        active = active_override(db, obligation, day)

        if adding:
            if active is not None:
                raise Refusal(
                    f"Un remplacement actif existe déjà le {day} "
                    f"({active['member']}) : le révoquer d'abord."
                )

            if args.member == scheduled:
                raise Refusal(
                    f"{args.member} est déjà le titulaire prévu le {day}."
                )

            preview = {
                "obligation": obligation,
                "day": day,
                "prevu": scheduled,
                "remplacant": args.member,
                "jours_suivants_inchanges": following(overrides),
                "nothing_to_do": False,
                "_active": None,
            }
        else:
            if active is None:
                raise Refusal(
                    f"Aucun remplacement actif pour {obligation} le {day}."
                )

            preview = {
                "obligation": obligation,
                "day": day,
                "prevu": scheduled,
                "remplacant_revoque": active["member"],
                "nothing_to_do": False,
                "_active": active,
            }

        return {"active": active, "scheduled": scheduled}, preview

    def mutate(db, preview, now, op_key):
        if adding:
            cursor = db.execute(
                """
                INSERT INTO ob_calendar_overrides (
                    obligation, day, member, origin, agreement_id,
                    operation_key, created_at, revoked_at
                )
                VALUES (?, ?, ?, 'admin', NULL, ?, ?, NULL)
                """,
                (obligation, day, args.member, op_key, now),
            )
            row_id = cursor.lastrowid

            return [(
                "ob_calendar_overrides", str(row_id), None,
                fetch(db, "ob_calendar_overrides", row_id),
            )]

        active = preview["_active"]
        result = db.execute(
            """
            UPDATE ob_calendar_overrides SET revoked_at = ?
            WHERE id = ? AND revoked_at IS NULL
            """,
            (now, active["id"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente du remplacement.")

        return [(
            "ob_calendar_overrides", str(active["id"]), active,
            fetch(db, "ob_calendar_overrides", active["id"]),
        )]

    result = execute(
        args, JOURNAL, "override", args.operation_key, payload,
        inspect, mutate,
    )

    return with_message_reconcile(result, args)


# ============================================================
# BASELINE (remise à zéro)
# ============================================================

def command_baseline(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "obligations_admin.baseline",
    )

    config = rules.load_config(args.config, db=args.db)
    obligation = args.obligation
    check_obligation(config, obligation, rules.KIND_TURNS)
    payload = {"obligation": obligation}

    def inspect(db):
        check_schema(db, True)
        events = load_events(db, {obligation})
        baselines = [
            b for b in load_baselines(db) if b["obligation"] == obligation
        ]
        voided = load_void_ids(db)
        top = max((e["id"] for e in events), default=0)
        last_baseline = max((b["after_event_id"] for b in baselines), default=0)
        before = next_turn_states(
            config, obligation, events, voided, baselines
        )
        nothing = top == 0 or top <= last_baseline

        after_baselines = baselines + [
            {"obligation": obligation, "after_event_id": top}
        ]
        after = next_turn_states(
            config, obligation, events, voided, after_baselines
        )
        state = {
            "max_event_id": top,
            "last_baseline": last_baseline,
            "voided": sorted(i for i in voided if i <= top),
        }
        preview = {
            "obligation": obligation,
            "after_event_id": top,
            "avant": brief_state(before),
            "apres": brief_state(after),
            "nothing_to_do": nothing,
        }

        if nothing:
            preview["message"] = (
                "Aucun événement à remettre à zéro."
                if top == 0 else "Déjà remise à zéro après le dernier événement."
            )

        return state, preview

    def mutate(db, preview, now, op_key):
        cursor = db.execute(
            """
            INSERT INTO ob_baselines (
                obligation, after_event_id, operation_key, created_at
            )
            VALUES (?, ?, ?, ?)
            """,
            (obligation, preview["after_event_id"], op_key, now),
        )

        return [(
            "ob_baselines", str(cursor.lastrowid), None,
            fetch(db, "ob_baselines", cursor.lastrowid),
        )]

    # Après une remise à zéro appliquée, les messages de déséquilibre encore
    # planifiés pour aujourd'hui qui ne sont plus vrais sont écartés tout de
    # suite (jamais bloquant ; l'envoi revérifie de toute façon l'état).
    return with_message_reconcile(
        execute(
            args, JOURNAL, "baseline", args.operation_key, payload,
            inspect, mutate,
        ),
        args,
    )


# ============================================================
# VOID (annulation d'un événement, sans suppression)
# ============================================================

def command_void(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "obligations_admin.void",
    )

    config = rules.load_config(args.config, db=args.db)
    event_id = args.event_id
    payload = {"event_id": event_id}

    def inspect(db):
        check_schema(db, True)
        event = row_dict(
            db.execute(
                "SELECT * FROM ob_events WHERE id = ?", (event_id,)
            ).fetchone()
        )

        if event is None:
            raise Refusal(f"Événement inconnu : {event_id}.")

        if fetch(db, "ob_event_voids", event_id) is not None:
            raise Refusal(f"Événement {event_id} déjà annulé.")

        obligation = event["obligation"]

        if obligation not in config["obligations"]:
            raise Refusal(f"Obligation inconnue : {obligation}.")

        preview = {
            "event_id": event_id,
            "event_key": event["event_key"],
            "obligation": obligation,
            "action": event["action"],
            "day": event["day"],
            "performed_by": event["performed_by"],
            "nothing_to_do": False,
        }

        if (
            config["obligations"][obligation]["kind"] == rules.KIND_TURNS
            and event["action"] == "done"
        ):
            events = load_events(db, {obligation})
            voided = load_void_ids(db)
            baselines = [
                b for b in load_baselines(db) if b["obligation"] == obligation
            ]
            preview["avant"] = brief_state(
                next_turn_states(config, obligation, events, voided, baselines)
            )
            preview["apres"] = brief_state(
                next_turn_states(
                    config, obligation, events, voided | {event_id}, baselines
                )
            )

        return {"event": event}, preview

    def mutate(db, preview, now, op_key):
        db.execute(
            """
            INSERT INTO ob_event_voids (
                event_id, voided_by, role, source_ref, operation_key, voided_at
            )
            VALUES (?, ?, 'admin', NULL, ?, ?)
            """,
            (event_id, foyer.administratrice(db, OPERATOR_NAME), op_key, now),
        )

        return [(
            "ob_event_voids", str(event_id), None,
            fetch(db, "ob_event_voids", event_id),
        )]

    return execute(
        args, JOURNAL, "void", args.operation_key, payload, inspect, mutate,
    )


# ============================================================
# REOPEN-CLEANING (étape E3 : rouvrir une tâche déclarée faite)
# ============================================================

MOP_DEPENDS_TEXT = "Annule d'abord la serpillière, elle dépend de l'aspirateur."


def local_due_day(value):
    """Jour local d'une échéance (même règle que jours_menage.local_day)."""

    if not value:
        return None

    if len(value) == 10:
        return date.fromisoformat(value)

    stamp = datetime.fromisoformat(value)

    if stamp.tzinfo is None or stamp.utcoffset() is None:
        raise Refusal(f"Échéance sans fuseau : {value}")

    return stamp.astimezone(TZ).date()


def completion_event_keys(task_id, generation):
    """Clés d'événement d'une déclaration (declare) ou d'un témoignage
    (attest) à la génération donnée. Génération 0 : sans suffixe."""

    suffix = "" if generation == 0 else f":g{generation}"

    return (f"declare:{task_id}{suffix}", f"attest:{task_id}{suffix}")


def key_generation(task_id, event_key):
    """Génération portée par une clé declare/attest/replace, ou None."""

    for prefix in ("declare", "attest", "replace"):
        base = f"{prefix}:{task_id}"

        if event_key == base:
            return 0

        match = re.fullmatch(re.escape(base) + r":g(\d+)", event_key)

        if match:
            return int(match.group(1))

    return None


def command_reopen_cleaning(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "obligations_admin.reopen-cleaning",
    )

    task_id = args.task_id
    payload = {"task_id": task_id}

    def inspect(db):
        check_reopen_schema(db, True)

        task = row_dict(
            db.execute("SELECT * FROM tm_tasks WHERE id = ?", (task_id,)).fetchone()
        )

        if task is None:
            raise Refusal(f"Tâche inconnue : {task_id}.")

        if not task["cleaning"]:
            raise Refusal(f"{task_id} n'est pas une tâche du grand ménage.")

        if task["status"] == "cancelled":
            raise Refusal(f"{task_id} est annulée : rien à rouvrir.")

        if task["status"] != "completed":
            raise Refusal(
                f"{task_id} n'est pas terminée (statut {task['status']}) : "
                "rien à rouvrir."
            )

        if task["task_code"] == "vacuum_deep":
            due = local_due_day(task["due_at"])

            for sibling in db.execute(
                """
                SELECT id, due_at, status FROM tm_tasks
                WHERE cleaning = 1 AND task_code = 'mop'
                  AND status = 'completed'
                """
            ):
                if local_due_day(sibling["due_at"]) == due:
                    raise Refusal(MOP_DEPENDS_TEXT)

        latest = row_dict(
            db.execute(
                """
                SELECT * FROM tm_events
                WHERE task_id = ? AND action = 'completed'
                ORDER BY id DESC LIMIT 1
                """,
                (task_id,),
            ).fetchone()
        )

        if latest is None:
            raise Refusal(
                f"Aucun événement de fin trouvé pour {task_id} : "
                "réouverture refusée."
            )

        generations = [
            row[0] for row in db.execute(
                "SELECT generation FROM hk_completion_reversals "
                "WHERE task_id = ?", (task_id,)
            )
        ]
        from_reversals = max(generations) + 1 if generations else 0
        from_key = key_generation(task_id, latest["event_key"])
        generation = max(from_reversals, from_key if from_key is not None else 0)

        attestation = row_dict(
            db.execute(
                "SELECT * FROM hk_task_attestations WHERE task_id = ?",
                (task_id,),
            ).fetchone()
        )

        next_declare, next_attest = completion_event_keys(task_id, generation + 1)
        state = {
            "task": task,
            "latest_event": latest,
            "generation": generation,
            "attestation": attestation,
        }
        preview = {
            "task_id": task_id,
            "task_code": task["task_code"],
            "assigned_to": task["assigned_to"],
            "completed_by": task["completed_by"],
            "completed_at": task["completed_at"],
            "declaration": latest["event_key"],
            "temoin": attestation["witness"] if attestation else None,
            "generation_rouverte": generation,
            "statut_apres": "pending",
            "prochaines_cles": [next_declare, next_attest],
            "nothing_to_do": False,
            "_task": task,
            "_event": latest,
            "_generation": generation,
            "_attestation": attestation,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        task = preview["_task"]
        event = preview["_event"]
        generation = preview["_generation"]
        attestation = preview["_attestation"]

        cursor = db.execute(
            """
            INSERT INTO hk_completion_reversals (
                task_id, generation, original_event_key, before_json,
                attestation_json, reversed_by, role, source_ref,
                operation_key, reversed_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 'admin', NULL, ?, ?)
            """,
            (
                task_id, generation, event["event_key"], canonical(task),
                canonical(attestation) if attestation else None,
                foyer.administratrice(db, OPERATOR_NAME), op_key, now,
            ),
        )
        reversal_id = cursor.lastrowid

        changes = [(
            "hk_completion_reversals", str(reversal_id), None,
            fetch(db, "hk_completion_reversals", reversal_id),
        )]

        if attestation is not None:
            result = db.execute(
                "DELETE FROM hk_task_attestations WHERE id = ? AND task_id = ?",
                (attestation["id"], task_id),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de l'attestation.")

            changes.append((
                "hk_task_attestations", str(attestation["id"]), attestation, None,
            ))

        result = db.execute(
            """
            UPDATE tm_tasks
            SET status = 'pending', updated_at = ?, completed_at = NULL,
                completed_by = NULL
            WHERE id = ? AND status = 'completed' AND updated_at = ?
            """,
            (now, task_id, task["updated_at"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de la tâche.")

        changes.append(("tm_tasks", task_id, task, fetch(db, "tm_tasks", task_id)))

        return changes

    return execute(
        args, REOPEN_JOURNAL, "reopen_cleaning", args.operation_key, payload,
        inspect, mutate,
    )


# ============================================================
# REVERT
# ============================================================

def command_revert(args):
    target_key = args.operation_key
    revert_key = f"revert:{target_key}"

    def inspect(db):
        check_schema(db, True)
        op = find_op(db, JOURNAL, target_key)

        if op is None:
            raise Refusal(f"Opération inconnue : {target_key}")

        if op["reverted_by"] is not None:
            raise Refusal(f"Opération déjà annulée par {op['reverted_by']}.")

        if op["kind"] == "revert":
            raise Refusal("Une annulation ne s'annule pas.")

        # Après la bascule des tours, seule l'annulation d'un interrupteur reste
        # possible : les autres opérations ont écrit des tours dans l'ancien
        # système, que les vues de lecture masquent désormais.
        refus = tours_lecture.refus_apres_bascule(db, "obligations_admin.revert")

        if refus and op["kind"] != "switch":
            raise Refusal(refus)

        changes = []
        evolved = []
        current_rows = []

        for change in op_changes(db, JOURNAL, target_key):
            table = change["table_name"]

            if table not in TABLE_KEYS:
                raise Refusal(f"Journal inattendu : {table}.")

            before = (
                json.loads(change["before_json"])
                if change["before_json"] is not None else None
            )
            after = (
                json.loads(change["after_json"])
                if change["after_json"] is not None else None
            )
            current = fetch(db, table, change["row_key"])
            current_rows.append(current)

            if current != after:
                evolved.append(f"{table} {change['row_key']}")

            changes.append((table, change["row_key"], before, after))

        if evolved:
            raise Refusal(
                "L'état a évolué depuis l'opération, annulation "
                "refusée : " + ", ".join(evolved)
            )

        dependents = []

        for table, _row_key, before, after in changes:
            if table != "ob_events" or before is not None:
                continue

            event_id = after["id"]

            if fetch(db, "ob_event_voids", event_id) is not None:
                dependents.append(f"annulation de l'événement {event_id}")

            for row in db.execute(
                "SELECT id FROM ob_baselines WHERE after_event_id = ?",
                (event_id,),
            ):
                dependents.append(f"remise à zéro {row[0]}")

        if dependents:
            raise Refusal(
                "Des opérations ultérieures dépendent de ces événements, "
                "les annuler d'abord : " + ", ".join(sorted(set(dependents)))
            )

        reverted = sorted({
            after["obligation"]
            for table, _row_key, before, after in changes
            if table == "ob_events" and before is None
        })
        later = sum(
            db.execute(
                """
                SELECT COUNT(*) FROM ob_events
                WHERE obligation = ? AND source != 'seed'
                """,
                (obligation,),
            ).fetchone()[0]
            for obligation in reverted
        )

        state = {"operation": op, "rows": current_rows}
        preview = {
            "reverts": target_key,
            "revert_key": revert_key,
            "reverted_kind": op["kind"],
            "rows_to_restore": [
                f"{table} {row_key}" for table, row_key, _, _ in changes
            ],
            "_changes": changes,
        }

        if later:
            preview["avertissement"] = (
                f"{later} événement(s) non issus de l'amorçage existent "
                "pour ces obligations : les tours seront recalculés sans "
                "l'amorçage."
            )

        return state, preview

    def mutate(db, preview, now, key):
        logged = []

        for table, row_key, before, after in reversed(preview["_changes"]):
            column = TABLE_KEYS[table]
            value = key_value(table, row_key)

            if before is None:
                result = db.execute(
                    f"DELETE FROM {table} WHERE {column} = ?", (value,)
                )
            elif after is None:
                columns = ", ".join(before)
                marks = ", ".join("?" * len(before))
                result = db.execute(
                    f"INSERT INTO {table} ({columns}) VALUES ({marks})",
                    tuple(before.values()),
                )
            else:
                assignments = ", ".join(f"{c} = ?" for c in before)
                result = db.execute(
                    f"UPDATE {table} SET {assignments} WHERE {column} = ?",
                    (*before.values(), value),
                )

            if result.rowcount != 1:
                raise Refusal(f"Modification concurrente de {table}.")

            logged.append((table, row_key, after, fetch(db, table, row_key)))

        logged.append(mark_reverted(db, JOURNAL, target_key, key))

        return logged

    result = execute(
        args, JOURNAL, "revert", revert_key,
        {"reverts": target_key}, inspect, mutate,
    )

    preview = result.get("preview") if isinstance(result, dict) else None

    if isinstance(preview, dict) and preview.get("reverted_kind") == "override":
        return with_message_reconcile(result, args)

    return result


# ============================================================
# MESSAGES D'OBLIGATIONS (étapes E6 et E8)
# ============================================================

def command_prepare_messages(args):
    """Préparation des livraisons du jour (aperçu par défaut, --apply pour
    écrire dans ob_delivery). Jamais d'envoi. Appelée chaque jour à 09:45
    par le scheduler (étape protégée)."""

    import obligations_prepare as prepare_module

    day = rules.parse_day(args.on) if args.on else today_paris()

    return prepare_module.prepare(
        args.db, day, args.apply, today=args.today,
        config_path=args.config,
    )


def command_preview_messages(args):
    import obligations_prepare as prepare_module

    start = rules.parse_day(args.on) if args.on else today_paris()

    return prepare_module.preview(
        args.db, start, args.days, config_path=args.config,
        as_json=args.json,
    )


def command_delivery_status(args):
    import obligations_prepare as prepare_module

    if args.ambiguous:
        return prepare_module.delivery_status(args.db, ambiguous=True)

    day = rules.parse_day(args.on) if args.on else today_paris()

    return prepare_module.delivery_status(args.db, day)


# ============================================================
# CLI
# ============================================================

def add_write_options(parser, operation_key=True):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)

    if operation_key:
        parser.add_argument("--operation-key", default=None)


def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )

    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument(
        "--config", type=Path, default=None,
        help="config/obligations.json par défaut",
    )

    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")

    seed = commands.add_parser("seed")
    seed.add_argument("--file", type=Path, default=None)
    add_write_options(seed)

    status = commands.add_parser("status")
    status.add_argument("--on", default=None, help="jour AAAA-MM-JJ")

    switch = commands.add_parser("switch")
    switch.add_argument("--name", required=True)
    group = switch.add_mutually_exclusive_group(required=True)
    group.add_argument("--on", dest="enable", action="store_true")
    group.add_argument("--off", dest="enable", action="store_false")
    add_write_options(switch)

    override = commands.add_parser("override")
    actions = override.add_subparsers(dest="override_action", required=True)

    add = actions.add_parser("add")
    add.add_argument("--obligation", default="shutters")
    add.add_argument("--day", required=True)
    add.add_argument("--member", required=True)
    add_write_options(add)

    revoke = actions.add_parser("revoke")
    revoke.add_argument("--obligation", default="shutters")
    revoke.add_argument("--day", required=True)
    add_write_options(revoke)

    baseline = commands.add_parser("baseline")
    baseline.add_argument("--obligation", required=True)
    add_write_options(baseline)

    void = commands.add_parser("void")
    void.add_argument("--event-id", type=int, required=True)
    add_write_options(void)

    reopen = commands.add_parser(
        "reopen-cleaning",
        help="rouvre une tâche du grand ménage déclarée faite par erreur",
    )
    reopen.add_argument("--task-id", required=True)
    add_write_options(reopen)

    revert = commands.add_parser("revert")
    revert.add_argument(
        "--operation-key",
        required=True,
        help="Clé de l'opération à annuler (enregistrée sous revert:<clé>)",
    )
    add_write_options(revert, operation_key=False)

    prepare_messages = commands.add_parser(
        "prepare-obligation-messages",
        help="prépare les livraisons d'obligations du jour (aucun envoi)",
    )
    prepare_messages.add_argument("--on", default=None, help="jour AAAA-MM-JJ")
    prepare_messages.add_argument("--apply", action="store_true")
    prepare_messages.add_argument(
        "--today", default=None, help=argparse.SUPPRESS
    )

    preview_messages = commands.add_parser(
        "preview-obligation-messages",
        help="aperçu en lecture seule : ce qui partirait, et à quelle heure",
    )
    preview_messages.add_argument("--on", default=None, help="jour AAAA-MM-JJ")
    preview_messages.add_argument("--days", type=int, default=7)
    preview_messages.add_argument("--json", action="store_true")

    delivery_status = commands.add_parser(
        "delivery-status",
        help="état des livraisons d'obligations (sans texte ni numéro)",
    )
    delivery_status.add_argument("--on", default=None, help="jour AAAA-MM-JJ")
    delivery_status.add_argument("--ambiguous", action="store_true")

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()

    handlers = {
        "migrate": command_migrate,
        "seed": command_seed,
        "status": command_status,
        "switch": command_switch,
        "override": command_override,
        "baseline": command_baseline,
        "void": command_void,
        "reopen-cleaning": command_reopen_cleaning,
        "revert": command_revert,
        "prepare-obligation-messages": command_prepare_messages,
        "preview-obligation-messages": command_preview_messages,
        "delivery-status": command_delivery_status,
    }

    if args.command == "preview-obligation-messages":
        # Aperçu (texte lisible ou JSON déjà formé) : rien n'est écrit, rien
        # n'est envoyé.
        try:
            print(command_preview_messages(args))
        except (
            Refusal, ValueError, OSError, sqlite3.Error, rules.ConfigError,
        ) as exc:
            parser.exit(1, f"Erreur : {exc}\n")

        return

    print_result(
        parser, handlers[args.command], args,
        (OSError, rules.ConfigError),
    )


if __name__ == "__main__":
    main()
