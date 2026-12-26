#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration du grand ménage.

Dry-run par défaut : aucune écriture, affichage d'un jeton de
confirmation (sha256 de l'état lu et des arguments normalisés).

--apply exige :
  --confirm <jeton>      jeton du dry-run, recalculé sous
                         BEGIN IMMEDIATE (refus s'il diffère) ;
  --operation-key <clé>  clé d'idempotence ;
  --reason <texte>       motif journalisé.
Même clé + même contenu : « déjà appliquée », aucune écriture.
Même clé + autre contenu : refus.

Chaque ligne modifiée est journalisée dans tg_admin_changes.
Aucun envoi WhatsApp.

Sous-commandes :
  migrate        tables d'administration (idempotent, sans jeton)
  cancel-cycle   annule un cycle hors grille (ex. 2026-12-06)
  freeze-plan    fige le plan de rotation sur trois créneaux
  set-deadline   échéance avancée d'un cycle pour les fêtes (kind
                 override, tg_cycle_overrides) ; due_at reste le samedi
  set-holiday-label
                 nomme les fêtes d'un cycle à échéance de fête (kind
                 override, tg_cycle_labels) ; annonce et répartition
                 disent « Pas de ménage pendant <libellé>, … »
  freeze-variants
                 fige les répartitions des cycles à partir du 24/01/2027
                 (générateur cleaning_variants.py, table tg_cycle_allocations,
                 kind freeze_plan avec payload.command freeze-variants) ;
                 aperçu : les 4 répartitions possibles de chaque cycle
  auto-freeze    gel automatique 14 jours avant chaque cycle (appelé par
                 l'orchestrateur, clé auto-freeze:<dimanche>, motif
                 « gel automatique ») ; sans --apply : simulation
  revert         annule une opération (clé revert:<clé>)
  show-plan      lecture seule : plan, cycles figés et prochains cycles

Exemples :
  python3 engine/cleaning_admin.py migrate
  python3 engine/cleaning_admin.py cancel-cycle --sunday 2026-12-06
  python3 engine/cleaning_admin.py cancel-cycle --sunday 2026-12-06 \\
      --apply --confirm <jeton> --operation-key cancel-2026-12-06 \\
      --reason "Cycle hors grille"
"""

import argparse
import json
import sys

from datetime import date, timedelta
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402
import cycle_deadlines  # noqa: E402
import notification_texts as texts  # noqa: E402
import tours_lecture  # noqa: E402

from admin_ops import (  # noqa: E402
    Journal,
    Refusal,
    canonical,
    check_tables,
    connect_read,
    connect_write,
    execute as run_operation,
    find_op as journal_find_op,
    mark_reverted,
    print_result,
    row_dict,
    strip_private,
    table_exists,
    today_paris,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
MEMBERS_FILE = ROOT / "config" / "members.json"

TZ = rules.TZ

OP_KINDS = (
    "cancel_cycle",
    "freeze_plan",
    "reassign",
    "override",
    "revert",
)

SCHEMA = {
    "tg_admin_ops": """
        CREATE TABLE IF NOT EXISTS tg_admin_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'cancel_cycle', 'freeze_plan',
                'reassign', 'override', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES tg_admin_ops(operation_key)
        )
    """,
    "tg_admin_changes": """
        CREATE TABLE IF NOT EXISTS tg_admin_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        )
    """,
    "tg_rotation_meta": """
        CREATE TABLE IF NOT EXISTS tg_rotation_meta (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            anchor_sunday TEXT NOT NULL,
            interval_days INTEGER NOT NULL
                CHECK(interval_days IN (7, 14)),
            base_sunday TEXT NOT NULL,
            heavy_codes TEXT NOT NULL,
            light_codes TEXT NOT NULL,
            pairing TEXT NOT NULL
                CHECK(pairing IN ('vary', 'fixed')),
            previous_sunday TEXT NOT NULL,
            previous_allocation_json TEXT NOT NULL,
            previous_source TEXT NOT NULL
                CHECK(previous_source != ''),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            frozen_at TEXT NOT NULL
        )
    """,
    # Échéance avancée d'un cycle (fêtes) : saisie par l'administrateur,
    # jamais calculée. tm_tasks.due_at reste le samedi.
    "tg_cycle_overrides": """
        CREATE TABLE IF NOT EXISTS tg_cycle_overrides (
            cycle_sunday TEXT PRIMARY KEY,
            deadline_day TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('holiday')),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            created_at TEXT NOT NULL,
            CHECK(deadline_day > cycle_sunday)
        )
    """,
    # Attestations « c'est fait » par un témoin (app/src/completionFlow.js).
    "hk_task_attestations": """
        CREATE TABLE IF NOT EXISTS hk_task_attestations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL UNIQUE,
            cycle_sunday TEXT NOT NULL,
            witness TEXT NOT NULL,
            responsible TEXT NOT NULL,
            source_message_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            CHECK(witness != responsible)
        )
    """,
    # Nom des fêtes d'un cycle à échéance de fête (texte de l'annonce et de
    # la répartition). Facultatif : sans libellé, texte générique.
    "tg_cycle_labels": """
        CREATE TABLE IF NOT EXISTS tg_cycle_labels (
            cycle_sunday TEXT PRIMARY KEY
                REFERENCES tg_cycle_overrides(cycle_sunday),
            holiday_label TEXT NOT NULL
                CHECK(length(holiday_label) BETWEEN 1 AND 80
                      AND instr(holiday_label, ':') = 0),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            created_at TEXT NOT NULL
        )
    """,
    # Répartitions figées des cycles à variantes (à partir du 24/01/2027),
    # écrites par freeze-variants / auto-freeze, lues par task_generator.py.
    "tg_cycle_allocations": """
        CREATE TABLE IF NOT EXISTS tg_cycle_allocations (
            cycle_sunday TEXT NOT NULL
                CHECK(cycle_sunday GLOB
                      '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
            member_name TEXT NOT NULL,
            heavy_code TEXT NOT NULL
                CHECK(heavy_code IN ('bathroom', 'kitchen', 'common')),
            light_code TEXT NOT NULL
                CHECK(light_code IN ('toilets', 'vacuum_deep', 'mop')),
            generator_version TEXT NOT NULL,
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            frozen_at TEXT NOT NULL,
            PRIMARY KEY (cycle_sunday, member_name),
            UNIQUE (cycle_sunday, heavy_code),
            UNIQUE (cycle_sunday, light_code)
        )
    """,
    "tg_rotation_plan": """
        CREATE TABLE IF NOT EXISTS tg_rotation_plan (
            slot INTEGER NOT NULL CHECK(slot IN (0, 1, 2)),
            member_name TEXT NOT NULL,
            heavy_code TEXT NOT NULL,
            light_code TEXT NOT NULL,
            PRIMARY KEY (slot, member_name),
            UNIQUE (slot, heavy_code),
            UNIQUE (slot, light_code),
            UNIQUE (member_name, heavy_code),
            UNIQUE (member_name, light_code)
        )
    """,
}

EXPECTED_COLUMNS = {
    "tg_admin_ops": [
        "operation_key", "kind", "payload_json", "reason",
        "token", "applied_at", "reverted_by",
    ],
    "tg_admin_changes": [
        "id", "operation_key", "table_name", "row_key",
        "before_json", "after_json", "happened_at",
    ],
    "tg_rotation_meta": [
        "id", "anchor_sunday", "interval_days", "base_sunday",
        "heavy_codes", "light_codes", "pairing",
        "previous_sunday", "previous_allocation_json",
        "previous_source", "operation_key", "frozen_at",
    ],
    "tg_rotation_plan": [
        "slot", "member_name", "heavy_code", "light_code",
    ],
    "tg_cycle_overrides": [
        "cycle_sunday", "deadline_day", "kind", "operation_key",
        "created_at",
    ],
    "hk_task_attestations": [
        "id", "task_id", "cycle_sunday", "witness", "responsible",
        "source_message_key", "created_at",
    ],
}


# Tables créées par migrate mais non exigées par les autres commandes
# (cancel-cycle, freeze-plan, set-deadline, revert restent utilisables
# avant la migration) ; set-holiday-label l'exige (freeze-variants et
# auto-freeze exigent tg_cycle_allocations en écriture seulement).
OPTIONAL_COLUMNS = {
    "tg_cycle_labels": [
        "cycle_sunday", "holiday_label", "operation_key", "created_at",
    ],
    "tg_cycle_allocations": [
        "cycle_sunday", "member_name", "heavy_code", "light_code",
        "generator_version", "operation_key", "frozen_at",
    ],
}


def check_optional_schema(db, require, names=None):
    """
    Tables facultatives (colonnes exactes). `names` limite le contrôle
    à certaines tables : chaque commande n'exige que les siennes.
    """

    expected = {
        name: columns
        for name, columns in OPTIONAL_COLUMNS.items()
        if names is None or name in names
    }

    return check_tables(
        db,
        expected,
        require,
        "cleaning_admin.py migrate --apply",
    )


def check_admin_schema(db, require):
    """
    Vérifie les tables d'administration existantes.
    require=True : toutes doivent exister (écriture).
    """

    return check_tables(
        db,
        EXPECTED_COLUMNS,
        require,
        "cleaning_admin.py migrate --apply",
    )


JOURNAL = Journal("tg_admin_ops", "tg_admin_changes", check_admin_schema)


# ============================================================
# OUTILS
# ============================================================

def find_op(db, key):
    return journal_find_op(db, JOURNAL, key)


def execute(args, kind, op_key, payload, inspect, mutate):
    return run_operation(
        args, JOURNAL, kind, op_key, payload, inspect, mutate
    )


def fetch_task(db, task_id):
    return row_dict(
        db.execute(
            "SELECT * FROM tm_tasks WHERE id = ?",
            (task_id,),
        ).fetchone()
    )


def fetch_action(db, action_key):
    return row_dict(
        db.execute(
            "SELECT * FROM sch_daily_actions WHERE action_key = ?",
            (action_key,),
        ).fetchone()
    )


def load_config_members():
    if not MEMBERS_FILE.is_file():
        raise Refusal("Fichier config/members.json absent.")

    with MEMBERS_FILE.open("r", encoding="utf-8") as handle:
        document = json.load(handle)

    raw = (
        document.get("members")
        if isinstance(document, dict)
        else None
    )

    if not isinstance(raw, list):
        raise Refusal("Liste des membres absente.")

    names = []

    for member in raw:
        if not isinstance(member, dict):
            raise Refusal("Entrée membre invalide.")

        if member.get("active") is not True:
            continue

        name = member.get("name")

        if (
            not isinstance(name, str)
            or not name.strip()
            or name != name.strip()
        ):
            raise Refusal("Nom de membre actif invalide.")

        names.append(name)

    if len(names) != 3 or len(set(names)) != 3:
        raise Refusal(
            "Le grand ménage demande exactement "
            "trois membres actifs distincts."
        )

    return tuple(sorted(names, key=str.casefold))


def resolve_members(db):
    """Roster figé s'il existe, sinon config/members.json."""

    configured = load_config_members()

    if table_exists(db, "tg_rotation_roster"):
        rows = db.execute(
            """
            SELECT member_name FROM tg_rotation_roster
            ORDER BY position
            """
        ).fetchall()

        if rows:
            roster = tuple(row[0] for row in rows)

            if len(roster) != 3 or set(roster) != set(configured):
                raise Refusal(
                    "Les membres actifs ne correspondent pas "
                    "au roster de rotation figé."
                )

            return roster, "tg_rotation_roster"

    return configured, "config/members.json"


def per_member_view(allocation):
    return {
        member: {"heavy": pair[0], "light": pair[1]}
        for member, pair in sorted(
            rules.couples(allocation).items(),
            key=lambda item: item[0].casefold(),
        )
    }


def swaps_view(swaps):
    return [
        {
            "id": swap["id"],
            "from_cycle": swap["origin_sunday"].isoformat(),
            "until_cycle": swap["applies_until"].isoformat(),
            "size": swap["size"],
            "members": [swap["member_a"], swap["member_b"]],
        }
        for swap in swaps
    ]


def calendar(plan, base_sunday, sundays, frozen=None, swaps=()):
    """
    Prochains cycles. `frozen` ({dimanche: répartition}, show-plan) : à
    partir de VARIANTS_START la répartition vient de tg_cycle_allocations
    (None si le cycle n'est pas figé), jamais du créneau du plan.
    `assignments` est la répartition de base ; un cycle couvert par un
    échange entre colocataires donne en plus effective_assignments et swaps.
    """

    entries = []

    def with_swaps(entry, sunday, allocation):
        covering = variants.swaps_for(sunday, swaps)

        if covering and allocation:
            entry["effective_assignments"] = per_member_view(
                variants.apply_swaps(allocation, covering)
            )
            entry["swaps"] = swaps_view(covering)

        return entry

    for sunday in sundays:
        if frozen is not None and sunday >= variants.VARIANTS_START:
            allocation = frozen.get(sunday)

            entries.append(with_swaps({
                "sunday": sunday.isoformat(),
                "deadline_saturday": (
                    sunday + timedelta(days=6)
                ).isoformat(),
                "due_at": rules.due_for(sunday),
                "cycle_index": rules.cycle_index(sunday),
                "slot": None,
                "source": "variants" if allocation else "non figé",
                "assignments": (
                    per_member_view(allocation) if allocation else None
                ),
            }, sunday, allocation))

            continue

        slot = rules.plan_slot(sunday, base_sunday)

        entries.append(with_swaps({
            "sunday": sunday.isoformat(),
            "deadline_saturday": (
                sunday + timedelta(days=6)
            ).isoformat(),
            "due_at": rules.due_for(sunday),
            "cycle_index": rules.cycle_index(sunday),
            "slot": slot,
            "assignments": per_member_view(plan[slot]),
        }, sunday, plan[slot]))

    return entries


# ============================================================
# MIGRATE
# ============================================================

def command_migrate(args):
    path = args.db.expanduser().resolve()

    reader = connect_read(path)

    try:
        missing = (
            check_admin_schema(reader, require=False)
            + check_optional_schema(reader, require=False)
        )
    finally:
        reader.close()

    result = {
        "dry_run": not args.apply,
        "tables_present": [
            name for name in SCHEMA if name not in missing
        ],
        "tables_to_create": missing,
        "messages_sent": 0,
    }

    if not args.apply or not missing:
        if args.apply:
            result["message"] = "Migration déjà appliquée."
        return result

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            check_admin_schema(db, require=False)
            check_optional_schema(db, require=False)

            for sql in SCHEMA.values():
                db.execute(sql)

            check_admin_schema(db, require=True)
            check_optional_schema(db, require=True)
            db.execute("COMMIT")

        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    result["created"] = missing

    return result


# ============================================================
# CANCEL-CYCLE
# ============================================================

def command_cancel_cycle(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.cancel-cycle",
    )

    sunday = args.sunday
    op_key = args.operation_key

    payload = {"sunday": sunday.isoformat()}

    def inspect(db):
        if sunday.weekday() != 6:
            raise Refusal("La date doit être un dimanche.")

        if rules.is_aligned(sunday):
            raise Refusal(
                f"{sunday.isoformat()} est sur la grille réelle "
                "du grand ménage : annulation refusée."
            )

        saturday = (sunday + timedelta(days=6)).isoformat()
        prefix = f"cleaning:{sunday.isoformat()}:"

        rows = [
            dict(row)
            for row in db.execute(
                """
                SELECT * FROM tm_tasks
                WHERE substr(id, 1, ?) = ?
                   OR (cleaning = 1 AND substr(due_at, 1, 10) = ?)
                ORDER BY id
                """,
                (len(prefix), prefix, saturday),
            )
        ]

        expected = {prefix + code for code in rules.CLEANING_TASKS}
        found = {row["id"] for row in rows}

        if len(rows) != 6 or found != expected:
            raise Refusal(
                "Le cycle doit contenir exactement les 6 tâches "
                f"de ménage {prefix}* (trouvé {len(rows)})."
            )

        for row in rows:
            if (
                row["cleaning"] != 1
                or row["id"] != prefix + row["task_code"]
            ):
                raise Refusal(f"Tâche incohérente : {row['id']}.")

        completed = [r["id"] for r in rows if r["status"] == "completed"]

        if completed:
            raise Refusal(
                "Tâche déjà terminée, annulation refusée : "
                + ", ".join(completed)
            )

        ids = sorted(found)

        actions = []

        if table_exists(db, "sch_daily_actions"):
            marks = ",".join("?" * len(ids))
            actions = [
                dict(row)
                for row in db.execute(
                    f"""
                    SELECT * FROM sch_daily_actions
                    WHERE task_id IN ({marks})
                       OR (task_id IS NULL
                           AND action_kind = 'cleaning_announcement'
                           AND target_day = ?)
                    ORDER BY action_key
                    """,
                    (*ids, saturday),
                )
            ]

        outbox = []

        if actions and table_exists(db, "nm_outbox"):
            keys = [a["action_key"] for a in actions]
            marks = ",".join("?" * len(keys))
            outbox = [
                dict(row)
                for row in db.execute(
                    f"""
                    SELECT notification_key, action_key, status
                    FROM nm_outbox
                    WHERE action_key IN ({marks})
                    ORDER BY notification_key
                    """,
                    keys,
                )
            ]

        blocking = [
            o["notification_key"]
            for o in outbox
            if o["status"] in ("queued", "sent")
        ]

        if blocking:
            raise Refusal(
                "Message préparé ou envoyé lié à ce cycle "
                f"({len(blocking)}) : annulation refusée."
            )

        to_cancel = [
            r for r in rows if r["status"] in ("pending", "in_progress")
        ]
        unexpected = [
            r["id"] for r in rows
            if r["status"] not in ("pending", "in_progress", "cancelled")
        ]

        if unexpected:
            raise Refusal(
                "Statut inattendu : " + ", ".join(unexpected)
            )

        actions_to_cancel = [
            a for a in actions if a["status"] == "pending"
        ]

        state = {
            "tasks": [
                {
                    "id": r["id"],
                    "status": r["status"],
                    "assigned_to": r["assigned_to"],
                    "updated_at": r["updated_at"],
                }
                for r in rows
            ],
            "actions": [
                {
                    "action_key": a["action_key"],
                    "status": a["status"],
                    "updated_at": a["updated_at"],
                }
                for a in actions
            ],
            "outbox": outbox,
        }

        preview = {
            "sunday": sunday.isoformat(),
            "tasks_to_cancel": [
                {
                    "id": r["id"],
                    "status": r["status"],
                    "assigned_to": r["assigned_to"],
                }
                for r in to_cancel
            ],
            "tasks_already_cancelled": [
                r["id"] for r in rows if r["status"] == "cancelled"
            ],
            "actions_to_cancel": [
                a["action_key"] for a in actions_to_cancel
            ],
            "outbox_linked": outbox,
            "nothing_to_do": not to_cancel and not actions_to_cancel,
            "_rows": to_cancel,
            "_actions": actions_to_cancel,
        }

        return state, preview

    def mutate(db, preview, now, key):
        changes = []

        for row in preview["_rows"]:
            result = db.execute(
                """
                UPDATE tm_tasks
                SET status = 'cancelled', updated_at = ?
                WHERE id = ?
                  AND status = ?
                  AND assigned_to IS ?
                  AND updated_at = ?
                """,
                (
                    now,
                    row["id"],
                    row["status"],
                    row["assigned_to"],
                    row["updated_at"],
                ),
            )

            if result.rowcount != 1:
                raise Refusal(
                    f"Modification concurrente de {row['id']}."
                )

            changes.append(
                ("tm_tasks", row["id"], row, fetch_task(db, row["id"]))
            )

            event = {
                "event_key": f"admin-cancel:{key}:{row['id']}",
                "task_id": row["id"],
                "action": "cancelled",
                "actor": None,
                "happened_at": now,
            }

            db.execute(
                """
                INSERT INTO tm_events (
                    event_key, task_id, action, actor, happened_at
                )
                VALUES (?, ?, 'cancelled', NULL, ?)
                """,
                (event["event_key"], row["id"], now),
            )

            changes.append(
                ("tm_events", event["event_key"], None, event)
            )

        for action in preview["_actions"]:
            result = db.execute(
                """
                UPDATE sch_daily_actions
                SET status = 'cancelled', updated_at = ?
                WHERE action_key = ?
                  AND status = 'pending'
                  AND updated_at = ?
                """,
                (now, action["action_key"], action["updated_at"]),
            )

            if result.rowcount != 1:
                raise Refusal(
                    "Modification concurrente d'une action planifiée."
                )

            changes.append((
                "sch_daily_actions",
                action["action_key"],
                action,
                fetch_action(db, action["action_key"]),
            ))

        return changes

    result = execute(args, "cancel_cycle", op_key, payload, inspect, mutate)

    return strip_private(result)


# ============================================================
# FREEZE-PLAN
# ============================================================

def plan_exists(db):
    exists = False

    if table_exists(db, "tg_rotation_meta"):
        exists |= db.execute(
            "SELECT COUNT(*) FROM tg_rotation_meta"
        ).fetchone()[0] > 0

    if table_exists(db, "tg_rotation_plan"):
        exists |= db.execute(
            "SELECT COUNT(*) FROM tg_rotation_plan"
        ).fetchone()[0] > 0

    return exists


def cleaning_tasks_from(db, base_sunday):
    later = []

    for (task_id,) in db.execute(
        "SELECT id FROM tm_tasks WHERE substr(id, 1, 9) = 'cleaning:'"
    ):
        parts = task_id.split(":")

        try:
            day = date.fromisoformat(parts[1])
        except (IndexError, ValueError):
            raise Refusal(f"Identifiant de tâche inattendu : {task_id}")

        if day >= base_sunday:
            later.append(task_id)

    return sorted(later)


def command_freeze_plan(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.freeze-plan",
    )

    base = args.base_sunday
    previous_sunday = args.previous_sunday
    pairing = args.pairing

    previous = rules.parse_allocation(args.previous)
    target = (
        rules.parse_allocation(args.target)
        if args.target is not None
        else None
    )

    if not args.previous_source or not args.previous_source.strip():
        raise Refusal("--previous-source est obligatoire.")

    payload = {
        "base_sunday": base.isoformat(),
        "previous_sunday": previous_sunday.isoformat(),
        "previous": rules.format_allocation(previous) or "none",
        "previous_source": args.previous_source.strip(),
        "target": (
            rules.format_allocation(target)
            if target is not None
            else None
        ),
        "pairing": pairing,
    }

    def inspect(db):
        if not rules.is_on_grid(base):
            raise Refusal(
                f"Dimanche de base {base.isoformat()} hors grille "
                f"(ancre {rules.CLEANING_ANCHOR.isoformat()}, "
                f"tous les {rules.CLEANING_INTERVAL_DAYS} jours)."
            )

        if (
            not rules.is_on_grid(previous_sunday)
            or previous_sunday
            != base - timedelta(days=rules.CLEANING_INTERVAL_DAYS)
        ):
            expected_previous = base - timedelta(
                days=rules.CLEANING_INTERVAL_DAYS
            )

            raise Refusal(
                "Le cycle précédent doit être le dimanche de grille "
                f"qui précède la base ({expected_previous.isoformat()})."
            )

        if plan_exists(db):
            raise Refusal(
                "Un plan de rotation existe déjà. Aucune "
                "modification (revert préalable nécessaire)."
            )

        members, members_source = resolve_members(db)

        rules.validate_allocation(previous, members, partial=True)

        later = cleaning_tasks_from(db, base)

        if later:
            raise Refusal(
                "Tâches de ménage déjà générées à partir de "
                f"{base.isoformat()} : " + ", ".join(later)
            )

        if target is not None:
            rules.validate_allocation(target, members)
            rules.check_no_repeat(previous, target)
            first = target
            first_source = "target"

        elif rules.is_complete(previous):
            first = rules.next_after(previous, members, pairing)
            first_source = "décalage du cycle précédent"

        else:
            options = rules.candidates(previous, members)
            sundays = rules.next_sundays(base, 3)

            listing = []

            for number, allocation in enumerate(options, start=1):
                listing.append({
                    "number": number,
                    "target": rules.format_allocation(allocation),
                    "assignments": per_member_view(allocation),
                    "calendar": [
                        {
                            "sunday": entry["sunday"],
                            "assignments": entry["assignments"],
                        }
                        for entry in calendar(
                            rules.build_plan(allocation, members, pairing),
                            base,
                            sundays,
                        )
                    ],
                })

            reason = (
                "Cycle précédent inconnu"
                if not previous
                else "Cycle précédent partiel"
            )

            raise Refusal(
                f"{reason} : --target obligatoire. "
                f"{len(options)} répartitions possibles listées.",
                details={
                    "refused": True,
                    "previous": payload["previous"],
                    "pairing": pairing,
                    "candidates_count": len(options),
                    "candidates": listing,
                },
            )

        plan = rules.build_plan(first, members, pairing)

        state = {
            "members": list(members),
            "members_source": members_source,
            "plan_exists": False,
            "later_tasks": later,
            "anchor": rules.CLEANING_ANCHOR.isoformat(),
            "interval": rules.CLEANING_INTERVAL_DAYS,
        }

        preview = {
            "members": list(members),
            "members_source": members_source,
            "first_allocation_source": first_source,
            "light_step": rules.light_step(first, members, pairing),
            "meta": {
                "anchor_sunday": rules.CLEANING_ANCHOR.isoformat(),
                "interval_days": rules.CLEANING_INTERVAL_DAYS,
                "base_sunday": base.isoformat(),
                "heavy_codes": list(rules.HEAVY_TASKS),
                "light_codes": list(rules.LIGHT_TASKS),
                "pairing": pairing,
                "previous_sunday": previous_sunday.isoformat(),
                "previous_allocation": previous,
                "previous_source": payload["previous_source"],
            },
            "plan": [
                {
                    "slot": k,
                    "assignments": per_member_view(plan[k]),
                }
                for k in range(rules.SLOTS)
            ],
            "calendar": calendar(
                plan, base, rules.next_sundays(base, 3)
            ),
            "_plan": plan,
        }

        return state, preview

    def mutate(db, preview, now, key):
        meta = dict(preview["meta"])

        row = {
            "id": 1,
            "anchor_sunday": meta["anchor_sunday"],
            "interval_days": meta["interval_days"],
            "base_sunday": meta["base_sunday"],
            "heavy_codes": canonical(meta["heavy_codes"]),
            "light_codes": canonical(meta["light_codes"]),
            "pairing": meta["pairing"],
            "previous_sunday": meta["previous_sunday"],
            "previous_allocation_json": canonical(
                meta["previous_allocation"]
            ),
            "previous_source": meta["previous_source"],
            "operation_key": key,
            "frozen_at": now,
        }

        columns = ", ".join(row)
        marks = ", ".join("?" * len(row))

        db.execute(
            f"INSERT INTO tg_rotation_meta ({columns}) VALUES ({marks})",
            tuple(row.values()),
        )

        changes = [("tg_rotation_meta", "1", None, row)]

        for slot, allocation in enumerate(preview["_plan"]):
            for member, pair in sorted(rules.couples(allocation).items()):
                line = {
                    "slot": slot,
                    "member_name": member,
                    "heavy_code": pair[0],
                    "light_code": pair[1],
                }

                db.execute(
                    """
                    INSERT INTO tg_rotation_plan (
                        slot, member_name, heavy_code, light_code
                    )
                    VALUES (?, ?, ?, ?)
                    """,
                    (slot, member, pair[0], pair[1]),
                )

                changes.append((
                    "tg_rotation_plan",
                    f"{slot}:{member}",
                    None,
                    line,
                ))

        return changes

    result = execute(args, "freeze_plan", args.operation_key, payload, inspect, mutate)

    return strip_private(result)


# ============================================================
# FREEZE-VARIANTS (répartitions à partir du 24/01/2027)
# ============================================================

ALLOCATIONS_TABLE = variants.TABLE
VARIANTS_MAX_COUNT = 9
AUTO_FREEZE_MAX = 3
AUTO_REASON = "gel automatique"
FREEZE_VARIANTS = "freeze-variants"


def fetch_allocation(db, row_key):
    """Ligne de tg_cycle_allocations (clé « dimanche:membre »)."""

    if not table_exists(db, ALLOCATIONS_TABLE):
        return None

    sunday_iso, member = row_key.split(":", 1)

    return row_dict(
        db.execute(
            f"""
            SELECT * FROM {ALLOCATIONS_TABLE}
            WHERE cycle_sunday = ? AND member_name = ?
            """,
            (sunday_iso, member),
        ).fetchone()
    )


def cycle_task_ids(db, sunday):
    """Tâches de ménage existantes (tout statut) du cycle `sunday`."""

    if not table_exists(db, "tm_tasks"):
        return []

    prefix = f"cleaning:{sunday.isoformat()}:"

    return [
        row[0]
        for row in db.execute(
            "SELECT id FROM tm_tasks WHERE substr(id, 1, ?) = ? ORDER BY id",
            (len(prefix), prefix),
        )
    ]


def is_variants_payload(op):
    try:
        payload = json.loads(op["payload_json"])
    except (TypeError, json.JSONDecodeError):
        return False

    return (
        isinstance(payload, dict)
        and payload.get("command") == FREEZE_VARIANTS
    )


def counters_view(history, members):
    """Compteurs par personne (lourdes, légères, couples faits)."""

    result = {}

    for member, data in variants.counts(history, members).items():
        result[member] = {
            "heavy": data["heavy"],
            "light": data["light"],
            "couples_done": {
                key: n for key, n in data["couples"].items() if n
            },
        }

    return result


def command_freeze_variants(args):
    """
    Fige les répartitions de `count` cycles consécutifs à partir de
    `--from` (défaut : premier cycle non figé), avec le générateur
    déterministe cleaning_variants.py. L'aperçu fonctionne avant la
    migration ; --apply exige tg_cycle_allocations (migrate --apply).
    """
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.freeze-variants",
    )


    count = args.count
    auto = bool(getattr(args, "auto", False))
    start_arg = args.start
    # Clé par défaut à l'application seulement : un aperçu ne se heurte pas
    # à une opération annulée portant la même clé.
    op_key = args.operation_key or (
        f"{FREEZE_VARIANTS}:{start_arg.isoformat()}"
        if start_arg is not None and args.apply
        else None
    )

    payload = {
        "command": FREEZE_VARIANTS,
        "from": start_arg.isoformat() if start_arg is not None else None,
        "count": count,
        "generator_version": variants.GENERATOR_VERSION,
        "horizon": variants.HORIZON,
    }

    if auto:
        payload["auto"] = True

    def inspect(db):
        if not 1 <= count <= VARIANTS_MAX_COUNT:
            raise Refusal(
                f"--count hors limites : 1 à {VARIANTS_MAX_COUNT} cycles."
            )

        # En écriture, la table doit exister (migrate --apply d'abord).
        check_optional_schema(
            db, require=args.apply, names=(ALLOCATIONS_TABLE,)
        )

        members, members_source = resolve_members(db)

        try:
            variants.load_plan_slots(db, members)
            first = variants.first_unfrozen(db, members)
        except ValueError as exc:
            raise Refusal(str(exc)) from None

        start = start_arg if start_arg is not None else first

        if not rules.is_on_grid(start):
            raise Refusal(
                f"{start.isoformat()} n'est pas un dimanche de grand "
                "ménage (grille de 14 jours depuis le "
                f"{rules.CLEANING_ANCHOR.isoformat()})."
            )

        if start < variants.VARIANTS_START:
            raise Refusal(
                f"Les cycles avant le {variants.VARIANTS_START.isoformat()} "
                "suivent le plan figé (freeze-plan) : aucune variante."
            )

        if start != first:
            if start < first:
                raise Refusal(
                    f"Le cycle du {start.isoformat()} est déjà figé."
                )

            raise Refusal(
                f"Le premier cycle non figé est le {first.isoformat()} : "
                f"pas de trou dans la chaîne ({start.isoformat()} refusé)."
            )

        sundays = variants.variant_sundays(start, count)

        for sunday in sundays:
            existing = cycle_task_ids(db, sunday)

            if existing:
                raise Refusal(
                    "Des tâches de ménage existent déjà pour le cycle du "
                    f"{sunday.isoformat()} ({len(existing)}) : gel refusé."
                )

        try:
            history = variants.planned_history(db, start, members)
        except ValueError as exc:
            raise Refusal(str(exc)) from None

        if not history:
            raise Refusal("Aucun cycle précédent dans le plan figé.")

        past = [allocation for _, allocation in history]

        try:
            choices = variants.generate_detailed(past, members, count)
            variants.check_chain(
                [past[-1]] + [c["allocation"] for c in choices], members
            )
        except ValueError as exc:
            raise Refusal(str(exc)) from None

        work = list(past)
        cycles = []

        for sunday, choice in zip(sundays, choices):
            work.append(choice["allocation"])

            cycles.append({
                "sunday": sunday.isoformat(),
                "deadline_saturday": (
                    sunday + timedelta(days=6)
                ).isoformat(),
                "cycle_index": rules.cycle_index(sunday),
                "chosen_number": choice["number"],
                "target": rules.format_allocation(choice["allocation"]),
                "assignments": per_member_view(choice["allocation"]),
                "candidates": [
                    {
                        "number": cand["number"],
                        "chosen": i == choice["chosen_index"],
                        "target": rules.format_allocation(
                            cand["allocation"]
                        ),
                        "assignments": per_member_view(cand["allocation"]),
                        "repeated_couples": cand["repeated_couples"],
                        "value": cand["value"],
                        "sequence": cand["sequence"],
                    }
                    for i, cand in enumerate(choice["candidates"])
                ],
                "counters_after": counters_view(work, members),
            })

        state = {
            "members": list(members),
            "members_source": members_source,
            "first_unfrozen": first.isoformat(),
            "history": [
                [sunday.isoformat(), rules.format_allocation(allocation)]
                for sunday, allocation in history
            ],
            "generator_version": variants.GENERATOR_VERSION,
        }

        preview = {
            "from": start.isoformat(),
            "count": count,
            "members": list(members),
            "generator_version": variants.GENERATOR_VERSION,
            "horizon": variants.HORIZON,
            "history_cycles": [
                {
                    "sunday": sunday.isoformat(),
                    "source": (
                        "plan" if sunday < variants.VARIANTS_START
                        else "variants"
                    ),
                    "target": rules.format_allocation(allocation),
                }
                for sunday, allocation in history
            ],
            "cycles": cycles,
            "chain_check": "ok",
            "table_present": table_exists(db, ALLOCATIONS_TABLE),
            "rows_to_write": 3 * count,
            "_choices": choices,
            "_sundays": sundays,
            "_members": members,
        }

        return state, preview

    def mutate(db, preview, now, key):
        changes = []

        for sunday, choice in zip(preview["_sundays"], preview["_choices"]):
            for member, pair in sorted(
                rules.couples(choice["allocation"]).items(),
                key=lambda item: item[0],
            ):
                row = {
                    "cycle_sunday": sunday.isoformat(),
                    "member_name": member,
                    "heavy_code": pair[0],
                    "light_code": pair[1],
                    "generator_version": variants.GENERATOR_VERSION,
                    "operation_key": key,
                    "frozen_at": now,
                }

                columns = ", ".join(row)
                marks = ", ".join("?" * len(row))

                db.execute(
                    f"INSERT INTO {ALLOCATIONS_TABLE} ({columns}) "
                    f"VALUES ({marks})",
                    tuple(row.values()),
                )

                changes.append((
                    ALLOCATIONS_TABLE,
                    f"{sunday.isoformat()}:{member}",
                    None,
                    row,
                ))

        return changes

    result = execute(args, "freeze_plan", op_key, payload, inspect, mutate)

    return strip_private(result)


def command_auto_freeze(args):
    """
    Gel automatique : fige, dans l'ordre, chaque cycle non figé dont le
    dimanche est dans les 14 jours (jour d'exécution >= dimanche - 14),
    un cycle par opération auto-freeze:<dimanche>, motif « gel
    automatique », annulable par revert tant que ses tâches n'existent
    pas. Idempotent. Un refus ou un cas à signaler est retourné dans le
    JSON (code de sortie 0) : l'appelant ne doit jamais être bloqué.
    Sans --apply : simulation (aucune écriture).
    """
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.auto-freeze",
    )


    day = args.on or today_paris()
    path = args.db.expanduser().resolve()

    result = {
        "day": day.isoformat(),
        "dry_run": not args.apply,
        "generator_version": variants.GENERATOR_VERSION,
        "frozen": [],
        "messages_sent": 0,
    }

    def finish(status, message=None, **extra):
        result["status"] = status

        if message is not None:
            result["message"] = message

        result.update(extra)

        return result

    reader = connect_read(path)

    try:
        try:
            check_admin_schema(reader, require=False)
            check_optional_schema(
                reader, require=False, names=(ALLOCATIONS_TABLE,)
            )
        except Refusal as exc:
            return finish("refused", str(exc))

        if not table_exists(reader, ALLOCATIONS_TABLE):
            return finish(
                "skipped",
                "Table tg_cycle_allocations absente (migrate non "
                "appliqué) : aucun gel automatique.",
            )

        try:
            members, _ = resolve_members(reader)
            variants.load_plan_slots(reader, members)
            first = variants.first_unfrozen(reader, members)
        except (Refusal, ValueError) as exc:
            return finish("refused", str(exc))

        horizon = timedelta(days=rules.CLEANING_INTERVAL_DAYS)
        due = []
        sunday = first

        while sunday - horizon <= day and len(due) < AUTO_FREEZE_MAX:
            due.append(sunday)
            sunday += horizon

        if not due:
            return finish(
                "nothing_to_do",
                "Aucun cycle à figer : prochain à figer le "
                f"{(first - horizon).isoformat()} "
                f"(cycle du {first.isoformat()}).",
                next_to_freeze=first.isoformat(),
            )

        # Un gel déjà annulé à la main n'est pas refait automatiquement.
        previous_op = find_op(reader, f"auto-freeze:{due[0].isoformat()}")
        tasks_exist = cycle_task_ids(reader, due[0])
    finally:
        reader.close()

    if previous_op is not None and previous_op["reverted_by"] is not None:
        return finish(
            "skipped",
            f"Le gel automatique du cycle du {due[0].isoformat()} a été "
            "annulé : non refait automatiquement (freeze-variants avec "
            "une autre clé d'opération).",
            next_to_freeze=due[0].isoformat(),
        )

    if tasks_exist:
        return finish(
            "refused",
            f"Des tâches existent déjà pour le cycle du "
            f"{due[0].isoformat()} : aucun gel.",
            next_to_freeze=due[0].isoformat(),
        )

    def namespace(start, count, apply, confirm=None):
        return argparse.Namespace(
            db=args.db,
            start=start,
            count=count,
            operation_key=f"auto-freeze:{start.isoformat()}",
            apply=apply,
            confirm=confirm,
            reason=AUTO_REASON if apply else None,
            auto=True,
        )

    try:
        if not args.apply:
            preview = command_freeze_variants(
                namespace(due[0], len(due), False)
            )

            if preview.get("already_applied"):
                return finish("nothing_to_do", preview["message"])

            return finish(
                "would_freeze",
                would_freeze=[c["sunday"] for c in preview["preview"]["cycles"]],
                targets={
                    c["sunday"]: c["target"]
                    for c in preview["preview"]["cycles"]
                },
            )

        for sunday in due:
            dry = command_freeze_variants(namespace(sunday, 1, False))

            if dry.get("already_applied"):
                continue

            applied = command_freeze_variants(
                namespace(sunday, 1, True, dry["confirm_token"])
            )

            if applied.get("already_applied"):
                continue

            result["frozen"].append({
                "sunday": sunday.isoformat(),
                "operation_key": f"auto-freeze:{sunday.isoformat()}",
                "target": dry["preview"]["cycles"][0]["target"],
            })

    except Refusal as exc:
        return finish("refused", str(exc))

    return finish(
        "frozen" if result["frozen"] else "nothing_to_do",
    )


# ============================================================
# REVERT
# ============================================================

def command_revert(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.revert",
    )

    target_key = args.operation_key
    revert_key = f"revert:{target_key}"
    today = args.today or today_paris()

    payload = {"reverts": target_key}

    def inspect(db):
        if not table_exists(db, "tg_admin_ops"):
            raise Refusal("Aucune opération enregistrée.")

        op = find_op(db, target_key)

        if op is None:
            raise Refusal(f"Opération inconnue : {target_key}")

        if op["reverted_by"] is not None:
            raise Refusal(
                f"Opération déjà annulée par {op['reverted_by']}."
            )

        if op["kind"] not in ("cancel_cycle", "freeze_plan", "override"):
            raise Refusal(
                f"Annulation non prise en charge pour {op['kind']}."
            )

        changes = [
            dict(row)
            for row in db.execute(
                """
                SELECT * FROM tg_admin_changes
                WHERE operation_key = ?
                ORDER BY id
                """,
                (target_key,),
            )
        ]

        evolved = []
        restore_tasks = []
        restore_actions = []
        kept_actions = []
        delete_rows = []
        current_rows = []

        for change in changes:
            table = change["table_name"]
            key = change["row_key"]
            after = (
                json.loads(change["after_json"])
                if change["after_json"] is not None
                else None
            )
            before = (
                json.loads(change["before_json"])
                if change["before_json"] is not None
                else None
            )

            if table == "tm_tasks":
                current = fetch_task(db, key)
                current_rows.append(current)

                if current != after:
                    evolved.append(key)
                else:
                    restore_tasks.append((current, before))

            elif table == "sch_daily_actions":
                current = fetch_action(db, key)
                current_rows.append(current)

                if current != after:
                    evolved.append(key)
                elif date.fromisoformat(current["action_day"]) >= today:
                    restore_actions.append((current, before))
                else:
                    kept_actions.append(key)

            elif table == "tm_events":
                continue

            elif table == "tg_cycle_overrides":
                current = fetch_override(db, key)
                current_rows.append(current)

                if current != after:
                    evolved.append(f"tg_cycle_overrides {key}")
                elif fetch_label(db, key) is not None:
                    raise Refusal(
                        f"Les fêtes du cycle du {key} sont nommées : "
                        "annuler d'abord le libellé (revert de son "
                        "opération holiday-label)."
                    )
                else:
                    delete_rows.append(("tg_cycle_overrides", key, current))

            elif table == "tg_cycle_labels":
                current = fetch_label(db, key)
                current_rows.append(current)

                if current != after:
                    evolved.append(f"tg_cycle_labels {key}")
                else:
                    delete_rows.append(("tg_cycle_labels", key, current))

            elif table == "tg_rotation_meta":
                current = row_dict(
                    db.execute(
                        "SELECT * FROM tg_rotation_meta WHERE id = 1"
                    ).fetchone()
                )
                current_rows.append(current)

                if current != after:
                    evolved.append("tg_rotation_meta")
                else:
                    delete_rows.append(("tg_rotation_meta", key, current))

            elif table == "tg_rotation_plan":
                slot, member = key.split(":", 1)
                current = row_dict(
                    db.execute(
                        """
                        SELECT * FROM tg_rotation_plan
                        WHERE slot = ? AND member_name = ?
                        """,
                        (int(slot), member),
                    ).fetchone()
                )
                current_rows.append(current)

                if current != after:
                    evolved.append(f"tg_rotation_plan {key}")
                else:
                    delete_rows.append(("tg_rotation_plan", key, current))

            elif table == ALLOCATIONS_TABLE:
                current = fetch_allocation(db, key)
                current_rows.append(current)

                if current != after:
                    evolved.append(f"{ALLOCATIONS_TABLE} {key}")
                else:
                    delete_rows.append((ALLOCATIONS_TABLE, key, current))

            else:
                raise Refusal(f"Journal inattendu : {table}.")

        if evolved:
            raise Refusal(
                "L'état a évolué depuis l'opération, annulation "
                "refusée : " + ", ".join(evolved)
            )

        generated = []

        if op["kind"] == "freeze_plan" and is_variants_payload(op):
            # Gel de variantes (freeze-variants / auto-freeze) : il n'y a
            # ni dimanche de base ni plan de 9 lignes, la branche du plan
            # figé ci-dessous lirait payload["base_sunday"] et échouerait.
            cycles = sorted({
                date.fromisoformat(change["row_key"].split(":", 1)[0])
                for change in changes
                if change["table_name"] == ALLOCATIONS_TABLE
            })

            if not cycles:
                raise Refusal(
                    "Journal du gel de variantes vide : annulation refusée."
                )

            swaps = variants.load_swaps(db)

            for sunday in cycles:
                existing = cycle_task_ids(db, sunday)
                generated += existing

                # Un échange actif couvre ce cycle : un nouveau gel partirait
                # de l'historique effectif, puis l'échange serait appliqué une
                # seconde fois.
                covering = variants.swaps_for(sunday, swaps)

                if covering:
                    raise Refusal(
                        "Un échange entre colocataires (hk_cycle_swaps "
                        + ", ".join(str(s["id"]) for s in covering)
                        + f") couvre le cycle du {sunday.isoformat()} : "
                        "annuler d'abord l'échange (agreements_admin.py "
                        "revert)."
                    )

            if generated:
                raise Refusal(
                    "Des tâches ont été générées pour ces cycles, "
                    "annulation refusée : " + ", ".join(generated)
                )

            later = [
                (row[0], row[1])
                for row in db.execute(
                    f"""
                    SELECT DISTINCT cycle_sunday, operation_key
                    FROM {ALLOCATIONS_TABLE}
                    WHERE cycle_sunday > ? AND operation_key != ?
                    ORDER BY cycle_sunday
                    """,
                    (cycles[-1].isoformat(), target_key),
                )
            ]

            if later:
                raise Refusal(
                    f"Le cycle du {later[0][0]} a été figé ensuite par "
                    f"l'opération {later[0][1]} : l'annuler d'abord "
                    "(les lots s'annulent dans l'ordre inverse)."
                )

        elif op["kind"] == "freeze_plan":
            if table_exists(db, "tg_rotation_plan"):
                count = db.execute(
                    "SELECT COUNT(*) FROM tg_rotation_plan"
                ).fetchone()[0]

                if count != 9:
                    raise Refusal(
                        "Plan de rotation modifié depuis l'opération."
                    )

            base = date.fromisoformat(
                json.loads(op["payload_json"])["base_sunday"]
            )

            generated = cleaning_tasks_from(db, base)

            if (
                not generated
                and table_exists(db, "tg_assignment_audit")
            ):
                generated = [
                    row[0]
                    for row in db.execute(
                        """
                        SELECT task_id FROM tg_assignment_audit
                        WHERE assigned_at >= ?
                        ORDER BY task_id
                        """,
                        (op["applied_at"],),
                    )
                ]

            if generated:
                raise Refusal(
                    "Des tâches ont été générées depuis le plan, "
                    "annulation refusée : " + ", ".join(generated)
                )

        state = {
            "operation": op,
            "rows": current_rows,
            "today": today.isoformat(),
        }

        preview = {
            "reverts": target_key,
            "revert_key": revert_key,
            "reverted_kind": op["kind"],
            "tasks_to_restore": [
                {"id": cur["id"], "status": before["status"]}
                for cur, before in restore_tasks
            ],
            "actions_to_restore": [
                cur["action_key"] for cur, _ in restore_actions
            ],
            "actions_left_cancelled_past_day": kept_actions,
            "rows_to_delete": [
                f"{table} {key}" for table, key, _ in delete_rows
            ],
            "_tasks": restore_tasks,
            "_actions": restore_actions,
            "_delete": delete_rows,
        }

        return state, preview

    def mutate(db, preview, now, key):
        changes = []

        for current, before in preview["_tasks"]:
            result = db.execute(
                """
                UPDATE tm_tasks
                SET status = ?, updated_at = ?
                WHERE id = ? AND status = 'cancelled'
                  AND updated_at = ?
                """,
                (
                    before["status"],
                    now,
                    current["id"],
                    current["updated_at"],
                ),
            )

            if result.rowcount != 1:
                raise Refusal(
                    f"Modification concurrente de {current['id']}."
                )

            changes.append((
                "tm_tasks",
                current["id"],
                current,
                fetch_task(db, current["id"]),
            ))

        for current, before in preview["_actions"]:
            result = db.execute(
                """
                UPDATE sch_daily_actions
                SET status = 'pending', updated_at = ?
                WHERE action_key = ? AND status = 'cancelled'
                  AND updated_at = ?
                """,
                (now, current["action_key"], current["updated_at"]),
            )

            if result.rowcount != 1:
                raise Refusal(
                    "Modification concurrente d'une action planifiée."
                )

            changes.append((
                "sch_daily_actions",
                current["action_key"],
                current,
                fetch_action(db, current["action_key"]),
            ))

        for table, row_key, current in preview["_delete"]:
            if table == "tg_cycle_labels":
                result = db.execute(
                    """
                    DELETE FROM tg_cycle_labels
                    WHERE cycle_sunday = ? AND holiday_label = ?
                      AND operation_key = ?
                    """,
                    (
                        current["cycle_sunday"],
                        current["holiday_label"],
                        current["operation_key"],
                    ),
                )
            elif table == "tg_cycle_overrides":
                result = db.execute(
                    """
                    DELETE FROM tg_cycle_overrides
                    WHERE cycle_sunday = ? AND deadline_day = ?
                      AND operation_key = ?
                    """,
                    (
                        current["cycle_sunday"],
                        current["deadline_day"],
                        current["operation_key"],
                    ),
                )
            elif table == ALLOCATIONS_TABLE:
                result = db.execute(
                    f"""
                    DELETE FROM {ALLOCATIONS_TABLE}
                    WHERE cycle_sunday = ? AND member_name = ?
                      AND heavy_code = ? AND light_code = ?
                      AND operation_key = ? AND frozen_at = ?
                    """,
                    (
                        current["cycle_sunday"],
                        current["member_name"],
                        current["heavy_code"],
                        current["light_code"],
                        current["operation_key"],
                        current["frozen_at"],
                    ),
                )
            elif table == "tg_rotation_plan":
                result = db.execute(
                    """
                    DELETE FROM tg_rotation_plan
                    WHERE slot = ? AND member_name = ?
                      AND heavy_code = ? AND light_code = ?
                    """,
                    (
                        current["slot"],
                        current["member_name"],
                        current["heavy_code"],
                        current["light_code"],
                    ),
                )
            else:
                result = db.execute(
                    """
                    DELETE FROM tg_rotation_meta
                    WHERE id = 1 AND operation_key = ?
                      AND frozen_at = ?
                    """,
                    (current["operation_key"], current["frozen_at"]),
                )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente du plan.")

            changes.append((table, row_key, current, None))

        changes.append(
            mark_reverted(db, JOURNAL, target_key, key)
        )

        return changes

    result = execute(args, "revert", revert_key, payload, inspect, mutate)

    return strip_private(result)


# ============================================================
# SET-DEADLINE (fêtes)
# ============================================================

def fetch_override(db, sunday_iso):
    return row_dict(
        db.execute(
            "SELECT * FROM tg_cycle_overrides WHERE cycle_sunday = ?",
            (sunday_iso,),
        ).fetchone()
    )


def command_set_deadline(args):
    """
    Échéance avancée d'un cycle pour les fêtes : entre le lundi et le
    vendredi du cycle, jamais dans le passé, sur la grille du plan figé.
    Une exception existante différente : revert d'abord.
    """
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "cleaning_admin.set-deadline",
    )


    sunday = args.sunday
    deadline = args.deadline
    today = today_paris()
    op_key = args.operation_key or f"set-deadline:{sunday.isoformat()}"

    payload = {
        "sunday": sunday.isoformat(),
        "deadline": deadline.isoformat(),
        "kind": "holiday",
    }

    def inspect(db):
        if sunday.weekday() != 6:
            raise Refusal(f"{sunday.isoformat()} n'est pas un dimanche.")

        if not sunday + timedelta(days=1) <= deadline <= sunday + timedelta(days=5):
            raise Refusal(
                "L'échéance avancée doit tomber entre le lundi et le "
                "vendredi du cycle (le samedi est l'échéance normale)."
            )

        if deadline < today:
            raise Refusal("Échéance déjà passée : aucune modification.")

        meta = db.execute(
            "SELECT base_sunday, interval_days FROM tg_rotation_meta WHERE id = 1"
        ).fetchone()

        if meta is None:
            raise Refusal("Plan de rotation non figé (freeze-plan d'abord).")

        base = date.fromisoformat(meta["base_sunday"])
        offset = (sunday - base).days

        if offset < 0 or offset % meta["interval_days"]:
            raise Refusal(
                f"Le {sunday.isoformat()} n'est pas un dimanche de grand "
                "ménage du plan figé."
            )

        current = fetch_override(db, sunday.isoformat())

        if current is not None and current["deadline_day"] != deadline.isoformat():
            raise Refusal(
                "Une autre échéance est déjà enregistrée pour ce cycle "
                f"({current['deadline_day']}) : revert d'abord."
            )

        days = cycle_deadlines.reminder_days(sunday, deadline)

        state = {"override": current, "today": today.isoformat()}
        preview = {
            "sunday": sunday.isoformat(),
            "deadline": deadline.isoformat(),
            "deadline_french": deadline.strftime("%d/%m"),
            "reminder_days": [d.isoformat() for d in days],
            "tasks_due_at_unchanged": True,
            "nothing_to_do": current is not None,
        }

        return state, preview

    def mutate(db, preview, now, key):
        db.execute(
            """
            INSERT INTO tg_cycle_overrides
                (cycle_sunday, deadline_day, kind, operation_key, created_at)
            VALUES (?, ?, 'holiday', ?, ?)
            """,
            (sunday.isoformat(), deadline.isoformat(), key, now),
        )

        return [(
            "tg_cycle_overrides", sunday.isoformat(), None,
            fetch_override(db, sunday.isoformat()),
        )]

    return execute(args, "override", op_key, payload, inspect, mutate)


# ============================================================
# SET-HOLIDAY-LABEL (fêtes nommées)
# ============================================================

def fetch_label(db, sunday_iso):
    if not table_exists(db, "tg_cycle_labels"):
        return None

    return row_dict(
        db.execute(
            "SELECT * FROM tg_cycle_labels WHERE cycle_sunday = ?",
            (sunday_iso,),
        ).fetchone()
    )


def command_set_holiday_label(args):
    """
    Nomme les fêtes d'un cycle qui a déjà une échéance de fête
    (set-deadline). Annonce et répartition disent alors « Pas de ménage
    pendant <libellé>, tout doit être fini avant. » ; les rappels ne
    changent pas. Un libellé existant différent : revert d'abord.
    """

    sunday = args.sunday
    today = today_paris()
    op_key = args.operation_key or f"holiday-label:{sunday.isoformat()}"

    try:
        label = texts.check_holiday_label(args.label)
    except ValueError as exc:
        raise Refusal(str(exc)) from None

    payload = {
        "sunday": sunday.isoformat(),
        "holiday_label": label,
        "kind": "holiday_label",
    }

    def inspect(db):
        if sunday.weekday() != 6:
            raise Refusal(f"{sunday.isoformat()} n'est pas un dimanche.")

        check_optional_schema(db, require=True, names=("tg_cycle_labels",))

        override = fetch_override(db, sunday.isoformat())

        if override is None or override["kind"] != "holiday":
            raise Refusal(
                f"Aucune échéance de fête pour le cycle du "
                f"{sunday.isoformat()} (set-deadline d'abord)."
            )

        if date.fromisoformat(override["deadline_day"]) < today:
            raise Refusal("Échéance déjà passée : aucune modification.")

        current = fetch_label(db, sunday.isoformat())

        if current is not None and current["holiday_label"] != label:
            raise Refusal(
                "Un autre libellé est déjà enregistré pour ce cycle "
                f"({current['holiday_label']}) : revert d'abord."
            )

        state = {"label": current, "override": override,
                 "today": today.isoformat()}
        preview = {
            "sunday": sunday.isoformat(),
            "deadline": override["deadline_day"],
            "holiday_label": label,
            "note": texts.holiday_note(label),
            "reminders_unchanged": True,
            "nothing_to_do": current is not None,
        }

        return state, preview

    def mutate(db, preview, now, key):
        db.execute(
            """
            INSERT INTO tg_cycle_labels
                (cycle_sunday, holiday_label, operation_key, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (sunday.isoformat(), label, key, now),
        )

        return [(
            "tg_cycle_labels", sunday.isoformat(), None,
            fetch_label(db, sunday.isoformat()),
        )]

    return execute(args, "override", op_key, payload, inspect, mutate)


# ============================================================
# SHOW-PLAN
# ============================================================

def command_show_plan(args):
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        if not (
            table_exists(db, "tg_rotation_meta")
            and table_exists(db, "tg_rotation_plan")
        ):
            return {
                "plan": None,
                "message": "Tables du plan absentes (migrate non appliqué).",
            }

        meta = row_dict(
            db.execute("SELECT * FROM tg_rotation_meta WHERE id = 1").fetchone()
        )

        if meta is None:
            return {"plan": None, "message": "Aucun plan figé."}

        rows = db.execute(
            """
            SELECT slot, member_name, heavy_code, light_code
            FROM tg_rotation_plan
            ORDER BY slot, member_name
            """
        ).fetchall()

        plan = [{} for _ in range(rules.SLOTS)]

        for row in rows:
            plan[row["slot"]][row["heavy_code"]] = row["member_name"]
            plan[row["slot"]][row["light_code"]] = row["member_name"]

        members = sorted(
            {row["member_name"] for row in rows},
            key=str.casefold,
        )
        rules.validate_plan(plan, members)

        base = date.fromisoformat(meta["base_sunday"])
        start = max(args.start or today_paris(), base)

        meta_view = dict(meta)
        meta_view["heavy_codes"] = json.loads(meta["heavy_codes"])
        meta_view["light_codes"] = json.loads(meta["light_codes"])
        meta_view["previous_allocation"] = json.loads(
            meta_view.pop("previous_allocation_json")
        )

        consistent = (
            meta["anchor_sunday"] == rules.CLEANING_ANCHOR.isoformat()
            and meta["interval_days"] == rules.CLEANING_INTERVAL_DAYS
            and meta_view["heavy_codes"] == list(rules.HEAVY_TASKS)
            and meta_view["light_codes"] == list(rules.LIGHT_TASKS)
        )

        members_tuple = tuple(members)
        swaps = variants.load_swaps(db)

        try:
            frozen = variants.frozen_allocations(db, members_tuple)
            variants_error = None
        except ValueError as exc:
            frozen = {}
            variants_error = str(exc)

        variants_view = {
            "generator_version": variants.GENERATOR_VERSION,
            "starts": variants.VARIANTS_START.isoformat(),
            "table_present": table_exists(db, ALLOCATIONS_TABLE),
            "error": variants_error,
            "frozen_cycles": [
                {
                    "sunday": sunday.isoformat(),
                    "assignments": per_member_view(allocation),
                    "frozen_by": db.execute(
                        f"""
                        SELECT operation_key, generator_version, frozen_at
                        FROM {ALLOCATIONS_TABLE}
                        WHERE cycle_sunday = ? LIMIT 1
                        """,
                        (sunday.isoformat(),),
                    ).fetchone()[0],
                }
                for sunday, allocation in sorted(frozen.items())
            ],
        }

        if variants_error is None:
            try:
                variants_view["next_unfrozen"] = variants.first_unfrozen(
                    db, members_tuple
                ).isoformat()
                history = [
                    allocation
                    for _, allocation in variants.planned_history(
                        db,
                        variants.first_unfrozen(db, members_tuple),
                        members_tuple,
                    )
                ]
                variants_view["counters"] = counters_view(
                    history, members_tuple
                )
            except ValueError as exc:
                variants_view["error"] = str(exc)

        return {
            "meta": meta_view,
            "meta_matches_rules": consistent,
            "plan": [
                {"slot": k, "assignments": per_member_view(plan[k])}
                for k in range(rules.SLOTS)
            ],
            "calendar": calendar(
                plan, base, rules.next_sundays(start, args.count),
                frozen=frozen, swaps=swaps,
            ),
            "variants": variants_view,
            **({"swaps": swaps_view(swaps)} if swaps else {}),
            "read_only": True,
        }

    finally:
        db.close()


# ============================================================
# CLI
# ============================================================

def add_write_options(parser):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )

    parser.add_argument("--db", type=Path, default=DEFAULT_DB)

    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")

    cancel = commands.add_parser("cancel-cycle")
    cancel.add_argument("--sunday", type=date.fromisoformat, required=True)
    cancel.add_argument("--operation-key", default=None)
    add_write_options(cancel)

    freeze = commands.add_parser("freeze-plan")
    freeze.add_argument("--base-sunday", type=date.fromisoformat, required=True)
    freeze.add_argument("--previous-sunday", type=date.fromisoformat, required=True)
    freeze.add_argument(
        "--previous",
        default="none",
        help="code=Nom,... (partiel admis) ou none si inconnu",
    )
    freeze.add_argument("--previous-source", required=True)
    freeze.add_argument("--target", default=None)
    freeze.add_argument("--pairing", choices=rules.PAIRINGS, default="vary")
    freeze.add_argument("--operation-key", default=None)
    add_write_options(freeze)

    fvariants = commands.add_parser(
        "freeze-variants",
        help="fige les répartitions des cycles à partir du 24/01/2027",
    )
    fvariants.add_argument(
        "--from", dest="start", type=date.fromisoformat, default=None,
        help="premier cycle à figer (défaut : premier cycle non figé) ; "
             "obligatoire avec --apply sans --operation-key",
    )
    fvariants.add_argument(
        "--count", type=int, default=4,
        help=f"nombre de cycles (1 à {VARIANTS_MAX_COUNT}, défaut 4)",
    )
    fvariants.add_argument("--operation-key", default=None)
    add_write_options(fvariants)

    auto = commands.add_parser(
        "auto-freeze",
        help="gel automatique des cycles à moins de 14 jours (orchestrateur)",
    )
    auto.add_argument(
        "--on", type=date.fromisoformat, default=None,
        help="jour d'exécution (défaut : aujourd'hui, Europe/Paris)",
    )
    auto.add_argument("--apply", action="store_true")

    deadline = commands.add_parser("set-deadline")
    deadline.add_argument("--sunday", type=date.fromisoformat, required=True)
    deadline.add_argument("--deadline", type=date.fromisoformat, required=True)
    deadline.add_argument("--operation-key", default=None)
    add_write_options(deadline)

    label = commands.add_parser("set-holiday-label")
    label.add_argument("--sunday", type=date.fromisoformat, required=True)
    label.add_argument("--label", required=True,
                       help="ex. « les fêtes de Noël et du Nouvel An »")
    label.add_argument("--operation-key", default=None)
    add_write_options(label)

    revert = commands.add_parser("revert")
    revert.add_argument(
        "--operation-key",
        required=True,
        help="Clé de l'opération à annuler (le revert est enregistré "
             "sous revert:<clé>)",
    )
    revert.add_argument(
        "--today",
        type=date.fromisoformat,
        default=None,
        help="Jour de référence (défaut : aujourd'hui, Europe/Paris)",
    )
    add_write_options(revert)

    show = commands.add_parser("show-plan")
    show.add_argument("--count", type=int, default=6)
    show.add_argument("--from", dest="start", type=date.fromisoformat, default=None)

    args = parser.parse_args()

    handlers = {
        "migrate": command_migrate,
        "cancel-cycle": command_cancel_cycle,
        "freeze-plan": command_freeze_plan,
        "freeze-variants": command_freeze_variants,
        "auto-freeze": command_auto_freeze,
        "set-deadline": command_set_deadline,
        "set-holiday-label": command_set_holiday_label,
        "revert": command_revert,
        "show-plan": command_show_plan,
    }

    print_result(parser, handlers[args.command], args)


if __name__ == "__main__":
    main()
