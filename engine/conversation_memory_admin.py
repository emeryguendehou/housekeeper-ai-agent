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
                        Fonction effacement_complet (éteinte par défaut) : la
                        même échéance vaut aussi pour les numéros des entrées
                        techniques privées, la raison des préférences, les
                        messages privés préparés et les textes de l'agent
                        proactif (tables ag_*). Les lignes restent, sans
                        numéro ni texte ; le journal cf_effacements dit combien.
                        --apply exige alors aussi --sauvegarde <copie de la
                        base>, vérifiée avant toute écriture.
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
import json
import re
import sqlite3
import sys
import unicodedata

from datetime import date, datetime, timedelta, timezone
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402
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
COMPLETE_SWITCH = "data.complete"
ERASED = "effacé"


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

        switches = fonctions.load_switches(db)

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
# PURGE COMPLÈTE (E07 story 7.5, fonction effacement_complet)
# ============================================================
#
# Même périmètre que l'effacement d'un membre (app/src/dataErasure.js), pour ce
# qui dépasse 12 mois : aucune ligne supprimée, seulement le numéro, la raison
# ou le texte. Les entrées de groupe gardent leur clé (elle ne porte aucun
# numéro de personne).

PRIVATE_CHAT = "chat != 'effacé' AND chat NOT LIKE '%@g.us'"
FINAL_STATUS = "status IN ('sent', 'skipped', 'expired', 'ambiguous')"
OLD = "julianday({}) < julianday(?)"

# table : (colonne d'identification, colonne de date, condition)
COMPLETE_ROWS = {
    "hk_tool_actions": ("action_key", "created_at", "owner_jid != 'effacé'"),
    "wa_entree": ("message_id", "recu_le",
                  PRIVATE_CHAT + " AND etat IN ('traité', 'écarté')"),
    "agent_processed": ("message_key", "created_at",
                        "(message_key LIKE '%@s.whatsapp.net:%' "
                        "OR message_key LIKE '%@lid:%')"),
    "wa_sortie": ("cle", "cree_le",
                  PRIVATE_CHAT + " AND etat IN ('envoyé', 'expiré', 'ambigu')"),
    "hk_reminder_preferences": ("id", "created_at", "reason IS NOT NULL"),
    "ob_delivery": ("delivery_key", "created_at",
                    f"audience = 'member' AND {FINAL_STATUS} AND body != 'effacé'"),
    "nm_delivery": ("delivery_key", "created_at",
                    f"audience = 'member' AND {FINAL_STATUS} AND body != 'effacé'"),
    "ag_demandes": ("id", "cree_le", "etat != 'ouverte' AND cle != 'efface-' || id"),
    "ag_reveils": ("id", "cree_le", "etat != 'prévu' AND pourquoi IS NOT NULL"),
    "ag_decisions": ("id", "cree_le",
                     "(texte IS NOT NULL OR raison IS NOT NULL "
                     "OR sujets_json != '[]' OR faits_json != '[]')"),
}


def mark(value):
    return "efface:" + hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:32]


def complete_on(db):
    return bool(fonctions.load_switches(db).get(COMPLETE_SWITCH, False))


def complete_rows(db, cutoff):
    """{table: [(identifiant, date)]} de ce que la purge complète changerait."""

    found = {}

    for table, (key, stamp, condition) in COMPLETE_ROWS.items():
        if not table_exists(db, table):
            continue

        rows = db.execute(
            f"SELECT {key}, {stamp} FROM {table} "
            f"WHERE {condition} AND {OLD.format(stamp)} ORDER BY 1",
            (cutoff,),
        ).fetchall()

        if rows:
            found[table] = [(row[0], row[1]) for row in rows]

    return found


def complete_apply(db, found):
    """Applique, dans la transaction en cours. Retourne les lignes du journal :
    jamais un numéro ni un texte, un identifiant neutre et la date."""

    changes = []

    for table, rows in found.items():
        key = COMPLETE_ROWS[table][0]

        for value, stamp in rows:
            where = f"WHERE {key} = ?"
            shown = value

            if table == "hk_tool_actions":
                db.execute(f"UPDATE {table} SET owner_jid = ?, result_json = '{{}}' {where}", (ERASED, value))
            elif table == "wa_entree":
                shown = mark(value)
                db.execute(f"UPDATE {table} SET message_id = ?, chat = ? {where}", (shown, ERASED, value))
            elif table == "agent_processed":
                shown = mark(value)
                db.execute(f"UPDATE {table} SET message_key = ? {where}", (shown, value))
            elif table == "wa_sortie":
                shown = mark(value)
                db.execute(f"UPDATE {table} SET cle = ?, chat = ?, contenu_json = NULL {where}",
                           (shown, ERASED, value))
            elif table == "hk_reminder_preferences":
                db.execute(f"UPDATE {table} SET reason = NULL {where}", (value,))
            elif table in ("ob_delivery", "nm_delivery"):
                db.execute(f"UPDATE {table} SET body = ? {where}", (ERASED, value))

                if table == "nm_delivery" and table_exists(db, "nm_delivery_variant"):
                    db.execute("UPDATE nm_delivery_variant SET body = ? WHERE delivery_key = ?",
                               (ERASED, value))
            elif table == "ag_demandes":
                db.execute(f"UPDATE {table} SET texte = NULL, cle = 'efface-' || id {where}", (value,))
            elif table == "ag_reveils":
                db.execute(f"UPDATE {table} SET pourquoi = NULL {where}", (value,))
            else:
                db.execute(
                    f"UPDATE {table} SET texte = NULL, raison = NULL, sujets_json = '[]', "
                    f"faits_json = '[]' {where}", (value,))

            changes.append((table, str(shown), {"date": stamp}, {"purge": "effacé"}))

    return changes


def verify_backup(path, original, expected):
    """Sauvegarde vérifiée : une autre base, saine, qui contient chaque ligne
    qui va être supprimée ou changée. expected : {table: (colonne, [valeurs])}."""

    if not path:
        raise Refusal("--apply exige --sauvegarde <copie de la base>.")

    backup = Path(path).expanduser()

    if not backup.is_file():
        raise Refusal("Sauvegarde introuvable.")

    if backup.samefile(original):
        raise Refusal("La sauvegarde est la base elle-même, il en faut une copie.")

    try:
        copy = sqlite3.connect(f"{backup.resolve().as_uri()}?mode=ro", uri=True)

        try:
            if copy.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise Refusal("Sauvegarde abîmée.")

            for table, (column, values) in expected.items():
                query = f"SELECT 1 FROM {table} WHERE {column} = ?"

                if any(copy.execute(query, (value,)).fetchone() is None for value in values):
                    raise Refusal("La sauvegarde ne contient pas tout ce qui serait "
                                  "purgé : refais-la puis relance l'aperçu.")
        finally:
            copy.close()

    except sqlite3.Error as error:
        raise Refusal("Sauvegarde illisible.") from error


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

        complete = complete_on(db)
        found = complete_rows(db, cutoff) if complete else {}
        preview = {
            "avant": before.isoformat(),
            "hk_conversation_log": {
                "prive": sum(1 for r in rows if r["scope"] == "private"),
                "groupe": sum(1 for r in rows if r["scope"] == "group"),
            },
            "agent_turns": len(turns),
            "nothing_to_do": not rows and not turns and not found,
            "_rows": rows,
            "_turns": turns,
            "_complete": complete,
            "_found": found,
        }
        state = {"ids": [r["id"] for r in rows], "turn_ids": [t["id"] for t in turns]}

        if complete:
            preview["purge_complete"] = {table: len(found[table]) for table in found}
            # Le jeton couvre aussi ces lignes, sans que leur clé sorte d'ici.
            state["complete"] = {table: [mark(k) for k, _ in found[table]] for table in found}

        return state, preview

    def mutate(db, preview, now, op_key):
        changes = []
        complete = preview["_complete"]

        # La purge automatique (scheduler) n'a pas de sauvegarde à présenter.
        if complete and not getattr(args, "auto", False):
            expected = {
                TABLE: ("id", [row["id"] for row in preview["_rows"]]),
                "agent_turns": ("id", [turn["id"] for turn in preview["_turns"]]),
            }
            expected.update({
                table: (COMPLETE_ROWS[table][0], [k for k, _ in rows])
                for table, rows in preview["_found"].items()
            })
            verify_backup(args.sauvegarde, args.db.expanduser().resolve(),
                          {t: v for t, v in expected.items() if v[1]})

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

        if complete:
            changes.extend(complete_apply(db, preview["_found"]))

            if table_exists(db, "cf_effacements"):
                counts = {table: len(rows) for table, rows in preview["_found"].items()}
                counts[TABLE] = len(preview["_rows"])
                counts["agent_turns"] = len(preview["_turns"])
                db.execute(
                    "INSERT INTO cf_effacements (cle, member_id, demande_par, origine, raison, le, "
                    "comptes_json) VALUES (?, NULL, NULL, 'purge', ?, ?, ?)",
                    (f"purge:{op_key}", args.reason.strip(), now, json.dumps(counts, sort_keys=True)),
                )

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
        purge_on = fonctions.load_switches(db).get(PURGE_SWITCH, False)

    finally:
        db.close()

    if not purge_on:
        return {
            "interrupteur": "éteint", "nothing_to_do": True,
            "messages_sent": 0,
        }

    # Toujours la date réelle moins 365 jours : aucune date n'est reçue ici.
    step = argparse.Namespace(
        db=args.db, today=args.today, before=None, apply=False,
        confirm=None, reason=None, operation_key=None, sauvegarde=None, auto=True,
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
    purge.add_argument(
        "--sauvegarde", default=None,
        help="copie de la base, exigée par --apply quand effacement_complet est allumée",
    )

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
