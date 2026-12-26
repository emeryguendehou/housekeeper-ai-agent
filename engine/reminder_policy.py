
#!/usr/bin/env python3
"""
Housekeeper AI Agent — Politique des rappels V2.

Fonctions :
- Consulter les préférences d'un compte WhatsApp autorisé.
- Résoudre les règles ponctuelles, hebdomadaires
  et permanentes.
- Auditer les rappels réellement attribués à un membre.
- Annuler explicitement les rappels correspondants,
  sans toucher aux tâches ni aux autres colocataires.

Aucun envoi WhatsApp.

Cette version ne présume jamais que destination='self'
signifie que la tâche appartient au propriétaire
du numéro WhatsApp.

Identité :
- --self : le numéro unique de GEMINI_AGENT_PRIVATE_JIDS
  (comportement historique, conservé) ;
- --member NOM : le numéro members.whatsapp_id du membre actif.

Priorité : la préférence active la plus récente qui couvre
le jour gagne (mute ou unmute). Seuls les rappels individuels
sont soumis aux préférences ; la répartition privée du
dimanche et les messages de groupe ne le sont jamais.
Port JS fidèle : app/src/reminderPolicy.js ; cas partagés :
tests/fixtures/reminder_policy_cases.json.

Usage :

python3 engine/reminder_policy.py check \
    --self --on 2026-12-09

python3 engine/reminder_policy.py check \
    --member Bruno --on 2026-12-09

python3 engine/reminder_policy.py audit-outbox \
    --self --assigned-to "NOM EXACT" \
    --on 2026-12-09

python3 engine/reminder_policy.py enforce-outbox \
    --self --assigned-to "NOM EXACT" \
    --on 2026-12-09 --apply
"""

import argparse
import json
import os
import re
import sqlite3

from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import tours_lecture


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"

TZ = ZoneInfo("Europe/Paris")

PHONE_JID_RE = re.compile(
    r"^\d{8,15}@s\.whatsapp\.net$"
)

REMINDER_KINDS = (
    "cleaning_reminder",
    "day_reminder",
)

# Livraisons soumises aux préférences individuelles.
SUBJECT_KINDS = ("reminder",) + REMINDER_KINDS

# Livraisons jamais soumises aux préférences.
EXEMPT_KINDS = ("assignment", "announcement", "group")


# ============================================================
# CONFIGURATION ET IDENTITÉ
# ============================================================

def load_private_jids():
    value = os.getenv(
        "GEMINI_AGENT_PRIVATE_JIDS", ""
    ).strip()

    if not value:
        env_file = ROOT / ".env"

        if env_file.is_file():
            for line in env_file.read_text(
                encoding="utf-8"
            ).splitlines():
                line = line.strip()

                if line.startswith(
                    "GEMINI_AGENT_PRIVATE_JIDS="
                ):
                    value = (
                        line.split("=", 1)[1]
                        .strip()
                        .strip('"')
                        .strip("'")
                    )
                    break

    return [
        item.strip()
        for item in value.split(",")
        if item.strip()
    ]


def resolve_self():
    jids = load_private_jids()

    if (
        len(jids) != 1
        or not PHONE_JID_RE.fullmatch(jids[0])
    ):
        raise ValueError(
            "Cette version nécessite un seul numéro "
            "autorisé dans GEMINI_AGENT_PRIVATE_JIDS."
        )

    return jids[0]


def owner_jid_for_member(db, member_name):
    """Numéro WhatsApp (members.whatsapp_id) d'un membre actif."""

    if (
        not isinstance(member_name, str)
        or not member_name.strip()
    ):
        raise ValueError("Nom de membre obligatoire.")

    found = db.execute(
        """
        SELECT 1
        FROM sqlite_master
        WHERE type = 'table'
          AND name = 'members'
        """
    ).fetchone()

    if not found:
        raise ValueError("Table requise absente : members")

    row = db.execute(
        """
        SELECT whatsapp_id
        FROM members
        WHERE name = ?
          AND active = 1
        """,
        (member_name,)
    ).fetchone()

    if row is None:
        raise ValueError(
            f"Membre inconnu ou inactif : {member_name}"
        )

    jid = row[0]

    if not jid or not PHONE_JID_RE.fullmatch(jid):
        raise ValueError(
            f"Numéro WhatsApp non configuré pour {member_name}."
        )

    return jid


# ============================================================
# BASE DE DONNÉES
# ============================================================

def connect(path):
    if not path.is_file():
        raise ValueError(
            f"Base SQLite absente : {path}"
        )

    db = sqlite3.connect(
        path,
        timeout=5
    )

    db.row_factory = sqlite3.Row

    db.execute(
        "PRAGMA busy_timeout=5000"
    )

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    tours_lecture.rebrancher(db)

    required = (
        "hk_reminder_preferences",
        "nm_outbox",
        "sch_daily_actions",
        "tm_tasks",
    )

    for table in required:
        found = db.execute(
            """
            SELECT 1
            FROM sqlite_master
            WHERE type = 'table'
              AND name = ?
            """,
            (table,)
        ).fetchone()

        if not found:
            db.close()
            raise ValueError(
                f"Table requise absente : {table}"
            )

    return db


# ============================================================
# CORRESPONDANCE DES PRÉFÉRENCES
# ============================================================

def matches(rule, day):
    scope = rule["scope"]
    target = day.isoformat()

    if scope == "permanent":
        return True

    if scope in (
        "single_date",
        "date_range",
    ):
        start = rule.get("start_date")
        end = rule.get("end_date")

        return bool(
            start
            and end
            and start <= target <= end
        )

    if scope == "weekly":
        # 0 = lundi ... 6 = dimanche
        return (
            rule.get("weekday") == day.weekday()
        )

    return False


def decide(rules, day, kind="reminder"):
    """
    Décision pure, partagée avec app/src/reminderPolicy.js.

    rules : préférences du membre (dicts id, mode, scope,
    start_date, end_date, weekday, revoked_at facultatif).
    La plus récente (id le plus grand) qui couvre le jour gagne.
    """

    if kind in EXEMPT_KINDS:
        return {
            "day": day.isoformat(),
            "send_reminder": True,
            "reason": "not_subject_to_preferences",
            "preference_id": None,
            "mode": None,
            "scope": None,
        }

    if kind not in SUBJECT_KINDS:
        raise ValueError(
            f"Type de livraison inconnu : {kind}"
        )

    active = sorted(
        (
            rule for rule in rules
            if not rule.get("revoked_at")
        ),
        key=lambda rule: rule["id"],
        reverse=True
    )

    for rule in active:
        if not matches(rule, day):
            continue

        mode = rule["mode"]

        if mode not in ("mute", "unmute"):
            raise ValueError(
                "Préférence enregistrée invalide."
            )

        return {
            "day": day.isoformat(),
            "send_reminder": mode == "unmute",
            "reason": "matching_preference",
            "preference_id": rule["id"],
            "mode": mode,
            "scope": rule["scope"],
        }

    return {
        "day": day.isoformat(),
        "send_reminder": True,
        "reason": "no_matching_preference",
        "preference_id": None,
        "mode": None,
        "scope": None,
    }


def evaluate(db, owner_jid, day, kind="reminder"):
    if not PHONE_JID_RE.fullmatch(owner_jid):
        raise ValueError(
            "Compte WhatsApp invalide."
        )

    rows = db.execute(
        """
        SELECT
            id,
            mode,
            scope,
            start_date,
            end_date,
            weekday
        FROM hk_reminder_preferences
        WHERE owner_jid = ?
          AND revoked_at IS NULL
        ORDER BY id DESC
        """,
        (owner_jid,)
    ).fetchall()

    return decide(
        [dict(row) for row in rows],
        day,
        kind
    )


def evaluate_for_member(db, member_name, day, kind="reminder"):
    result = evaluate(
        db,
        owner_jid_for_member(db, member_name),
        day,
        kind
    )

    result["member"] = member_name

    return result


# ============================================================
# SÉLECTION SÉCURISÉE DES RAPPELS
# ============================================================

def reminder_rows(
    db,
    day,
    assigned_to
):
    """
    Exige une correspondance exacte du responsable
    au niveau de tm_tasks.

    Les annonces collectives et les messages de test
    sont exclus.

    Une tâche sans responsable ne correspond jamais.
    """

    if (
        not isinstance(assigned_to, str)
        or not assigned_to.strip()
    ):
        raise ValueError(
            "Le responsable exact est obligatoire."
        )

    return db.execute(
        """
        SELECT
            o.notification_key,
            o.status,
            o.action_day,
            a.action_kind
        FROM nm_outbox AS o
        INNER JOIN sch_daily_actions AS a
            ON a.action_key = o.action_key
        INNER JOIN tm_tasks AS t
            ON t.id = a.task_id
        WHERE o.destination = 'self'
          AND o.action_day = ?
          AND a.action_day = o.action_day
          AND a.action_kind IN (?, ?)
          AND t.assigned_to = ?
          AND o.status = 'queued'
        ORDER BY o.notification_key
        """,
        (
            day.isoformat(),
            *REMINDER_KINDS,
            assigned_to,
        )
    ).fetchall()


# ============================================================
# AUDIT ET APPLICATION
# ============================================================

def audit(
    db,
    owner_jid,
    day,
    assigned_to
):
    policy = evaluate(
        db,
        owner_jid,
        day
    )

    rows = reminder_rows(
        db,
        day,
        assigned_to
    )

    return {
        "policy": policy,
        "assigned_to": assigned_to,
        "matching_queued_reminders": len(rows),
        "would_cancel": (
            len(rows)
            if not policy["send_reminder"]
            else 0
        ),
        "messages_sent": 0,
        "changes_applied": False,
        "notice": (
            "Le nom du responsable est fourni "
            "explicitement. Aucune correspondance "
            "automatique WhatsApp n'est supposée."
        ),
    }


def enforce(
    db,
    owner_jid,
    day,
    assigned_to
):
    """
    Annule uniquement les rappels encore en attente
    pour le responsable explicitement sélectionné.

    Les statuts blocked, sent et cancelled
    restent inchangés.

    Ne touche jamais aux tâches d'origine.
    """

    # Verrouille la base avant de recalculer la
    # politique et de modifier la file.
    db.execute("BEGIN IMMEDIATE")

    try:
        policy = evaluate(
            db,
            owner_jid,
            day
        )

        rows = reminder_rows(
            db,
            day,
            assigned_to
        )

        cancelled = 0

        if not policy["send_reminder"]:
            for row in rows:
                result = db.execute(
                    """
                    UPDATE nm_outbox
                    SET status = 'cancelled'
                    WHERE notification_key = ?
                      AND destination = 'self'
                      AND status = 'queued'
                    """,
                    (
                        row["notification_key"],
                    )
                )

                cancelled += result.rowcount

        db.commit()

    except Exception:
        db.rollback()
        raise

    return {
        "policy": policy,
        "assigned_to": assigned_to,
        "matching_queued_reminders": len(rows),
        "cancelled": cancelled,
        "messages_sent": 0,
        "changes_applied": True,
        "notice": (
            "Les tâches et leurs échéances "
            "n'ont pas été modifiées."
        ),
    }


# ============================================================
# CLI
# ============================================================

def main():
    parser = argparse.ArgumentParser(
        description=__doc__
    )

    parser.add_argument(
        "--db",
        type=Path,
        default=DEFAULT_DB
    )

    commands = parser.add_subparsers(
        dest="command",
        required=True
    )

    check = commands.add_parser("check")

    audit_cmd = commands.add_parser(
        "audit-outbox"
    )

    enforce_cmd = commands.add_parser(
        "enforce-outbox"
    )

    for command in (
        check,
        audit_cmd,
        enforce_cmd
    ):
        who = command.add_mutually_exclusive_group(
            required=True
        )

        who.add_argument(
            "--self",
            action="store_true",
            help=(
                "Numéro unique de "
                "GEMINI_AGENT_PRIVATE_JIDS."
            )
        )

        who.add_argument(
            "--member",
            help=(
                "Nom exact d'un membre actif "
                "(numéro members.whatsapp_id)."
            )
        )

        command.add_argument(
            "--on",
            type=date.fromisoformat,
            default=datetime.now(TZ).date()
        )

    for command in (
        audit_cmd,
        enforce_cmd
    ):
        command.add_argument(
            "--assigned-to",
            default=None,
            help=(
                "Nom exact du responsable tel "
                "qu'enregistré dans tm_tasks. "
                "Obligatoire avec --self ; avec "
                "--member, égal au membre."
            )
        )

    enforce_cmd.add_argument(
        "--apply",
        action="store_true",
        help="Autorise les annulations SQLite."
    )

    args = parser.parse_args()

    try:
        if args.command != "check":
            if args.member is not None:
                if args.assigned_to is None:
                    args.assigned_to = args.member

                elif args.assigned_to != args.member:
                    raise ValueError(
                        "Avec --member, le responsable "
                        "doit être ce membre."
                    )

            elif args.assigned_to is None:
                raise ValueError(
                    "--assigned-to est obligatoire "
                    "avec --self."
                )

        db_path = (
            args.db.expanduser().resolve()
        )

        with connect(db_path) as db:
            if args.member is not None:
                owner_jid = owner_jid_for_member(
                    db,
                    args.member
                )
            else:
                owner_jid = resolve_self()

            if args.command == "check":
                result = evaluate(
                    db,
                    owner_jid,
                    args.on
                )

                if args.member is not None:
                    result["member"] = args.member

            elif args.command == "audit-outbox":
                result = audit(
                    db,
                    owner_jid,
                    args.on,
                    args.assigned_to
                )

            else:
                if args.apply:
                    result = enforce(
                        db,
                        owner_jid,
                        args.on,
                        args.assigned_to
                    )
                else:
                    result = audit(
                        db,
                        owner_jid,
                        args.on,
                        args.assigned_to
                    )

                    result["dry_run"] = True

        print(
            json.dumps(
                result,
                ensure_ascii=False,
                indent=2
            )
        )

    except (
        ValueError,
        sqlite3.Error
    ) as exc:
        parser.exit(
            1,
            f"Erreur : {exc}\n"
        )


if __name__ == "__main__":
    main()
