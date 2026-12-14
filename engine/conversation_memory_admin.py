#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration de la mémoire conversationnelle
(phase 6b, étapes E17 et E18).

La table hk_conversation_log est créée par `obligations_admin.py migrate`
(additif, idempotent). Ce fichier fournit ce qui touche à son contenu :

  status                lecture seule : interrupteurs, volumes, échéance de
                        purge. Aucun texte, aucun numéro.
  import-agent-turns    reprend les échanges privés déjà présents dans
                        agent_turns (clé = numéro du colocataire, traduit ici en
                        member_id sans jamais l'afficher ni le recopier).
                        Aperçu par défaut ; --apply exige --confirm,
                        --operation-key et --reason. Idempotent. Le journal
                        d'observation du groupe n'est jamais lu.
  purge-conversations   supprime ce qui dépasse 12 mois (365 jours) dans
                        hk_conversation_log et agent_turns. Aperçu par défaut ;
                        --apply exige --confirm, --operation-key et --reason.
                        Journalisée dans ob_admin_ops / ob_admin_changes (id,
                        portée et date de chaque ligne supprimée, jamais le
                        texte). Irréversible par conception : `revert` la
                        refuse.
  auto-purge            la même purge, lancée chaque jour par le scheduler
                        (P10). Ne fait rien tant que l'interrupteur data.purge
                        est éteint ou que rien ne dépasse 365 jours. Aperçu
                        par défaut ; --apply applique sans jeton à saisir.

Même mécanique que obligations_admin.py (admin_ops.py) : dry-run par défaut,
connexion en lecture seule, jeton recalculé sous BEGIN IMMEDIATE, même clé et
même contenu : « déjà appliquée ». Aucun envoi WhatsApp.

Exemples :
  python3 engine/conversation_memory_admin.py status
  python3 engine/conversation_memory_admin.py import-agent-turns
  python3 engine/conversation_memory_admin.py purge-conversations
  python3 engine/conversation_memory_admin.py auto-purge
"""

import argparse
import hashlib
import re
import sys
import unicodedata

from datetime import date, datetime, timedelta, timezone
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import obligations_admin as oa  # noqa: E402

from admin_ops import (  # noqa: E402
    Journal,
    Refusal,
    connect_read,
    execute,
    print_result,
    table_exists,
    today_paris,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"

TABLE = "hk_conversation_log"
RETENTION_DAYS = 365
MAX_STORED_CHARS = 4000
IMPORT_PREFIX = "imp:"
SWITCHES = ("memory.week", "memory.search")
PURGE_SWITCH = "data.purge"


# ============================================================
# TEXTE : MÊMES RÈGLES QUE app/src/conversationMemory.js
# (parité vérifiée par tests/fixtures/conversation_memory_cases.json)
# ============================================================

MENTION_RE = re.compile(r"@\+?[0-9]{6,}")
NUMBER_RUN = re.compile(r"\+?[0-9](?:[ .\-]?[0-9]){5,}")
DATE_LIKE = re.compile(
    r"(?:[0-9]{1,2}[./-][0-9]{1,2}[./-][0-9]{2,4}|[0-9]{4}-[0-9]{2}-[0-9]{2})"
)


def scrub_for_memory(text):
    """Aucun numéro : @numéro -> @membre, 6 chiffres ou plus -> [numéro]
    (une date n'est pas un numéro)."""

    text = MENTION_RE.sub("@membre", str(text if text is not None else ""))

    return NUMBER_RUN.sub(
        lambda m: m.group(0) if DATE_LIKE.fullmatch(m.group(0)) else "[numéro]",
        text,
    ).strip()


def fold_text(text):
    """Minuscules sans accents, apostrophes et tirets ramenés à l'espace."""

    text = unicodedata.normalize("NFD", str(text if text is not None else ""))
    text = "".join(c for c in text if not unicodedata.category(c).startswith("M"))
    text = text.lower()
    text = re.sub(r"[’‘`´]", "'", text)
    text = re.sub(r"[-‐‑–—]", " ", text)

    return re.sub(r"\s+", " ", text).strip()


def clip(text, limit):
    return text if len(text) <= limit else text[: limit - 1] + "…"


def message_ref(kind, chat_key, message_id):
    return hashlib.sha256(
        f"{kind}:{chat_key}:{message_id}".encode("utf-8")
    ).hexdigest()[:32]


def iso_utc(value):
    """Instant ISO UTC au format de JavaScript (AAAA-MM-JJTHH:MM:SS.mmmZ)."""

    stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))

    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)

    stamp = stamp.astimezone(timezone.utc)

    return stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{stamp.microsecond // 1000:03d}Z"


# ============================================================
# SCHÉMA
# ============================================================

def check_schema(db, require):
    missing = oa.check_schema(db, require)
    missing += oa.check_columns(db, require, oa.E17_TABLES)

    return missing


JOURNAL = Journal("ob_admin_ops", "ob_admin_changes", check_schema)


def parse_day(value, label):
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise Refusal(f"{label} : jour AAAA-MM-JJ attendu.") from exc


def today_of(args):
    return parse_day(args.today, "--today") if args.today else today_paris()


# ============================================================
# STATUS (lecture seule)
# ============================================================

def command_status(args):
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        if not table_exists(db, TABLE):
            return {
                "table_presente": False,
                "message": "Table absente : lance d'abord "
                           "obligations_admin.py migrate --apply "
                           "(sur une copie pour un essai).",
                "messages_sent": 0,
            }

        switches = {}

        if table_exists(db, "ob_switches"):
            switches = {
                row["name"]: bool(row["enabled"])
                for row in db.execute("SELECT name, enabled FROM ob_switches")
            }

        today = today_of(args)
        cutoff = cutoff_iso(today - timedelta(days=RETENTION_DAYS))
        counts = {
            row["scope"]: row["n"]
            for row in db.execute(
                f"SELECT scope, COUNT(*) AS n FROM {TABLE} GROUP BY scope"
            )
        }
        span = db.execute(
            f"SELECT MIN(created_at) AS first, MAX(created_at) AS last FROM {TABLE}"
        ).fetchone()
        per_member = {
            row["name"]: row["n"]
            for row in db.execute(
                f"""
                SELECT m.name AS name, COUNT(*) AS n FROM {TABLE} AS l
                JOIN members AS m ON m.id = l.conversation_member_id
                WHERE l.scope = 'private' GROUP BY m.name ORDER BY m.name
                """
            )
        }
        expired = db.execute(
            f"SELECT COUNT(*) FROM {TABLE} WHERE created_at < ?", (cutoff,)
        ).fetchone()[0]

        return {
            "table_presente": True,
            "interrupteurs": {name: switches.get(name, False) for name in SWITCHES},
            "echanges_prives": counts.get("private", 0),
            "echanges_prives_par_membre": per_member,
            "echanges_groupe": counts.get("group", 0),
            "plus_ancien": span["first"],
            "plus_recent": span["last"],
            "conservation_jours": RETENTION_DAYS,
            "a_purger": expired,
            "agent_turns_a_reprendre": len(importable_turns(db)[0]),
            "messages_sent": 0,
        }

    finally:
        db.close()


def cutoff_iso(day):
    return f"{day.isoformat()}T00:00:00.000Z"


# ============================================================
# IMPORT-AGENT-TURNS (reprise des échanges privés existants)
# ============================================================

def importable_turns(db):
    """(lignes à reprendre, ignorées). Seuls les échanges privés dont la clé
    est le numéro d'un membre connu (jamais group:...), jamais deux fois, et
    jamais ceux qui chevauchent l'écriture en direct déjà commencée."""

    if not table_exists(db, "agent_turns"):
        return [], 0

    owners = {
        row["whatsapp_id"]: row["id"]
        for row in db.execute(
            "SELECT id, whatsapp_id FROM members WHERE whatsapp_id IS NOT NULL"
        )
    }
    live_start = db.execute(
        f"SELECT MIN(created_at) FROM {TABLE} WHERE msg_ref IS NULL "
        f"OR msg_ref NOT LIKE '{IMPORT_PREFIX}%'"
    ).fetchone()[0]
    done = {
        row[0] for row in db.execute(
            f"SELECT msg_ref FROM {TABLE} WHERE msg_ref LIKE '{IMPORT_PREFIX}%'"
        )
    }
    rows = []
    skipped = 0

    for turn in db.execute(
        "SELECT id, chat_key, role, content, created_at FROM agent_turns ORDER BY id"
    ):
        member_id = owners.get(turn["chat_key"])

        if member_id is None:
            continue

        try:
            created = iso_utc(turn["created_at"])
        except ValueError:
            skipped += 1
            continue

        ref = IMPORT_PREFIX + message_ref("turn", "agent_turns", turn["id"])[: 32 - len(IMPORT_PREFIX)]
        text = clip(scrub_for_memory(turn["content"]), MAX_STORED_CHARS)

        if ref in done or not text or (live_start is not None and created >= live_start):
            skipped += 1
            continue

        rows.append({
            "turn_id": turn["id"],
            "member_id": member_id,
            "role": turn["role"],
            "msg_ref": ref,
            "text": text,
            "created_at": created,
        })

    return rows, skipped


def command_import(args):
    payload = {"source": "agent_turns", "scope": "private"}

    def inspect(db):
        check_schema(db, True)
        rows, skipped = importable_turns(db)
        names = {
            row["id"]: row["name"]
            for row in db.execute("SELECT id, name FROM members")
        }
        per_member = {}

        for row in rows:
            name = names[row["member_id"]]
            per_member[name] = per_member.get(name, 0) + 1

        # Le jeton couvre les identifiants repris, jamais le texte.
        state = {"turn_ids": [row["turn_id"] for row in rows]}
        preview = {
            "a_reprendre": len(rows),
            "par_membre": per_member,
            "deja_repris_ou_ignores": skipped,
            "nothing_to_do": not rows,
            "_rows": rows,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        changes = []

        for row in preview["_rows"]:
            cursor = db.execute(
                f"""
                INSERT OR IGNORE INTO {TABLE}
                  (scope, conversation_member_id, author_member_id, msg_ref,
                   text, norm_text, created_at)
                VALUES ('private', ?, ?, ?, ?, ?, ?)
                """,
                (
                    row["member_id"],
                    row["member_id"] if row["role"] == "user" else None,
                    row["msg_ref"],
                    row["text"],
                    fold_text(row["text"]),
                    row["created_at"],
                ),
            )

            if cursor.rowcount == 1:
                changes.append((
                    TABLE, str(cursor.lastrowid), None,
                    {"id": cursor.lastrowid, "scope": "private",
                     "created_at": row["created_at"], "origine": "agent_turns"},
                ))

        return changes

    return execute(
        args, JOURNAL, "import_agent_turns", args.operation_key, payload,
        inspect, mutate,
    )


# ============================================================
# PURGE-CONVERSATIONS (12 mois)
# ============================================================

def command_purge(args):
    today = today_of(args)
    limit = today - timedelta(days=RETENTION_DAYS)

    if args.before:
        before = parse_day(args.before, "--before")

        if before > limit:
            raise Refusal(
                f"Purge refusée : la conservation est de {RETENTION_DAYS} jours "
                f"(12 mois), --before ne peut pas dépasser {limit.isoformat()}."
            )
    else:
        before = limit

    cutoff = cutoff_iso(before)
    payload = {"before": before.isoformat()}

    def inspect(db):
        check_schema(db, True)
        rows = [
            dict(row) for row in db.execute(
                f"SELECT id, scope, created_at FROM {TABLE} "
                "WHERE created_at < ? ORDER BY id",
                (cutoff,),
            )
        ]
        turns = []

        if table_exists(db, "agent_turns"):
            turns = [
                dict(row) for row in db.execute(
                    "SELECT id, created_at FROM agent_turns "
                    "WHERE created_at < ? ORDER BY id",
                    (cutoff,),
                )
            ]

        preview = {
            "avant": before.isoformat(),
            "hk_conversation_log": {
                "prive": sum(1 for r in rows if r["scope"] == "private"),
                "groupe": sum(1 for r in rows if r["scope"] == "group"),
            },
            "agent_turns": len(turns),
            "nothing_to_do": not rows and not turns,
            "_rows": rows,
            "_turns": turns,
        }

        return {"ids": [r["id"] for r in rows], "turn_ids": [t["id"] for t in turns]}, preview

    def mutate(db, preview, now, op_key):
        changes = []
        # Les lignes purgées sont remplacées par des zéros dans le fichier.
        db.execute("PRAGMA secure_delete=ON")

        # Références des réponses du bot vers les lignes purgées.
        if table_exists(db, "hk_bot_message_refs"):
            db.execute(
                "DELETE FROM hk_bot_message_refs WHERE log_ref IN ("
                f"SELECT msg_ref FROM {TABLE} "
                "WHERE created_at < ? AND msg_ref IS NOT NULL)",
                (cutoff,),
            )

        for row in preview["_rows"]:
            db.execute(f"DELETE FROM {TABLE} WHERE id = ? AND created_at < ?",
                       (row["id"], cutoff))
            # Le journal garde l'identifiant, la portée et la date, jamais le texte.
            changes.append((TABLE, str(row["id"]), row, None))

        for turn in preview["_turns"]:
            db.execute("DELETE FROM agent_turns WHERE id = ? AND created_at < ?",
                       (turn["id"], cutoff))
            changes.append(("agent_turns", str(turn["id"]), turn, None))

        return changes

    return execute(
        args, JOURNAL, "purge_conversations", args.operation_key, payload,
        inspect, mutate,
    )


# ============================================================
# AUTO-PURGE (quotidienne, lancée par le scheduler)
# ============================================================

def command_auto(args):
    db = connect_read(args.db.expanduser().resolve())

    try:
        row = None

        if table_exists(db, "ob_switches"):
            row = db.execute(
                "SELECT enabled FROM ob_switches WHERE name = ?",
                (PURGE_SWITCH,),
            ).fetchone()

    finally:
        db.close()

    if row is None or row["enabled"] != 1:
        return {
            "interrupteur": "éteint", "nothing_to_do": True,
            "messages_sent": 0,
        }

    # Toujours la date réelle moins 365 jours : aucune date n'est reçue ici.
    step = argparse.Namespace(
        db=args.db, today=args.today, before=None, apply=False,
        confirm=None, reason=None, operation_key=None,
    )
    preview = command_purge(step)

    if preview["preview"]["nothing_to_do"] or not args.apply:
        return preview

    step.apply = True
    step.confirm = preview["confirm_token"]
    step.reason = "Purge automatique (conservation 12 mois)."
    step.operation_key = f"purge:auto:{today_of(args).isoformat()}"

    return command_purge(step)


# ============================================================
# LIGNE DE COMMANDE
# ============================================================

def add_write_options(parser):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)
    parser.add_argument("--operation-key", default=None)


def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--today", default=None, help=argparse.SUPPRESS)

    commands = parser.add_subparsers(dest="command", required=True)

    commands.add_parser("status")

    importer = commands.add_parser("import-agent-turns")
    add_write_options(importer)

    purge = commands.add_parser("purge-conversations")
    purge.add_argument(
        "--before", default=None,
        help="jour AAAA-MM-JJ (par défaut aujourd'hui moins 365 jours ; "
             "jamais plus récent)",
    )
    add_write_options(purge)

    auto = commands.add_parser("auto-purge")
    auto.add_argument("--apply", action="store_true")

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "status": command_status,
        "import-agent-turns": command_import,
        "purge-conversations": command_purge,
        "auto-purge": command_auto,
    }

    print_result(parser, handlers[args.command], args, (OSError,))


if __name__ == "__main__":
    main()
