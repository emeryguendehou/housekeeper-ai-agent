
#!/usr/bin/env python3
"""
Housekeeper AI Agent — Générateur et rotation du grand ménage.

Six tâches à chaque cycle de la grille
(cleaning_rules.py : ancre, intervalle, grosses/petites) :
- Une grosse tâche par membre.
- Une petite tâche par membre.
- Trois membres actifs obligatoires.
- Répartition lue dans le plan figé tg_rotation_plan
  (cleaning_admin.py freeze-plan) ; plan absent : refus.
- À partir de VARIANTS_START (24/01/2027, cleaning_variants.py) :
  répartition lue dans tg_cycle_allocations (cleaning_admin.py
  freeze-variants ou gel automatique de l'orchestrateur) ; cycle non
  figé : refus. Le résultat JSON donne allocation_source (plan ou
  variants) et plan_slot (null pour un cycle à variantes).

Le roster initial est figé dans SQLite au premier
--apply pour garantir la stabilité des rotations.

Aucune modification des tâches déjà attribuées,
terminées ou annulées.
Aucun envoi WhatsApp.

Exemples :
  python3 engine/task_generator.py cleaning \
    --sunday 2026-12-13

  python3 engine/task_generator.py cleaning \
    --sunday 2026-12-13 --apply
"""

import argparse
import json
import sqlite3
import sys

from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo


ENGINE_DIR = Path(__file__).resolve().parent

# Import fonctionnel aussi hors lancement direct du script.
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import cleaning_variants as variants  # noqa: E402
import tours_lecture  # noqa: E402

from cleaning_rules import (  # noqa: E402
    CLEANING_ANCHOR,
    CLEANING_INTERVAL_DAYS,
    CLEANING_TASKS,
    HEAVY_TASKS,
    LIGHT_TASKS,
    cycle_index,
    due_for,
    is_on_grid,
    plan_slot,
    validate_allocation,
    validate_plan,
)


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
MEMBERS_FILE = ROOT / "config" / "members.json"

TZ = ZoneInfo("Europe/Paris")

EXPECTED_TASKS = frozenset(CLEANING_TASKS)


def timestamp():
    return datetime.now(TZ).isoformat(
        timespec="seconds"
    )


def validate_cycle(sunday):
    """Indice du cycle depuis l'ancre (colonne cycle de l'audit)."""

    if sunday.weekday() != 6:
        raise ValueError(
            "La date doit être un dimanche."
        )

    if not is_on_grid(sunday):
        raise ValueError(
            f"{sunday.isoformat()} n'est pas un dimanche de "
            f"grand ménage (grille : "
            f"{CLEANING_ANCHOR.isoformat()} puis tous les "
            f"{CLEANING_INTERVAL_DAYS} jours)."
        )

    return cycle_index(sunday)


def due_timestamp(sunday):
    # Échéance au jour (samedi) ; 12:00 est technique.
    saturday = sunday + timedelta(days=6)

    return (
        saturday,
        due_for(sunday)
    )


def load_members():
    if not MEMBERS_FILE.is_file():
        raise ValueError(
            "Fichier config/members.json absent."
        )

    with MEMBERS_FILE.open(
        "r",
        encoding="utf-8"
    ) as handle:
        document = json.load(handle)

    if not isinstance(document, dict):
        raise ValueError(
            "Configuration des membres invalide."
        )

    raw_members = document.get("members")

    if not isinstance(raw_members, list):
        raise ValueError(
            "Liste des membres absente."
        )

    names = []

    for member in raw_members:
        if not isinstance(member, dict):
            raise ValueError(
                "Entrée membre invalide."
            )

        if member.get("active") is not True:
            continue

        name = member.get("name")

        if (
            not isinstance(name, str)
            or not name.strip()
            or name != name.strip()
        ):
            raise ValueError(
                "Nom de membre actif invalide."
            )

        names.append(name)

    if len(names) != 3:
        raise ValueError(
            "Le cycle demande exactement "
            "trois membres actifs."
        )

    if len(set(names)) != 3:
        raise ValueError(
            "Noms de membres en doublon."
        )

    return tuple(sorted(names, key=str.casefold))


def connect(path):
    if not path.is_file():
        raise FileNotFoundError(
            f"Base SQLite introuvable : {path}"
        )

    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row

    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA busy_timeout=5000")

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    tours_lecture.rebrancher(db)

    tables = {
        row[0]
        for row in db.execute(
            """
            SELECT name
            FROM sqlite_master
            WHERE type = 'table'
            """
        )
    }

    if not {
        "tm_tasks",
        "tm_events",
    }.issubset(tables):
        db.close()

        raise ValueError(
            "Initialise d'abord task_manager.py."
        )

    return db


def roster_exists(db):
    return db.execute(
        """
        SELECT 1
        FROM sqlite_master
        WHERE type = 'table'
          AND name = 'tg_rotation_roster'
        """
    ).fetchone() is not None


def load_frozen_roster(db):
    if not roster_exists(db):
        return None

    rows = db.execute(
        """
        SELECT member_name
        FROM tg_rotation_roster
        ORDER BY position
        """
    ).fetchall()

    if not rows:
        return None

    return tuple(
        row["member_name"]
        for row in rows
    )


def prepare_rotation_tables(db):
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS tg_rotation_roster (
            position INTEGER PRIMARY KEY,
            member_name TEXT NOT NULL UNIQUE,
            frozen_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS tg_assignment_audit (
            task_id TEXT PRIMARY KEY,
            member_name TEXT NOT NULL,
            cycle INTEGER NOT NULL,
            assigned_at TEXT NOT NULL
        )
        """
    )


def resolve_roster(db, configured):
    frozen = load_frozen_roster(db)

    if frozen is not None:
        if set(frozen) != set(configured):
            raise ValueError(
                "Les membres actifs ne correspondent "
                "plus au roster de rotation figé. "
                "Aucune réattribution automatique."
            )

        if len(frozen) != 3:
            raise ValueError(
                "Roster enregistré invalide."
            )

        return frozen, True

    return configured, False


def freeze_roster(db, members):
    frozen = load_frozen_roster(db)

    if frozen is not None:
        if frozen != members:
            raise ValueError(
                "Conflit avec le roster existant."
            )

        return

    now = timestamp()

    for position, name in enumerate(members):
        db.execute(
            """
            INSERT INTO tg_rotation_roster
                (position, member_name, frozen_at)
            VALUES (?, ?, ?)
            """,
            (position, name, now)
        )


PLAN_MISSING = (
    "Plan de rotation absent : exécuter d'abord "
    "cleaning_admin.py freeze-plan. Aucune génération."
)


def load_plan(db, members):
    """
    Lit tg_rotation_meta et tg_rotation_plan.

    Refus si le plan est absent, incomplet, ou si
    l'ancre, l'intervalle ou les codes ordonnés diffèrent
    de cleaning_rules.py.
    """

    tables = {
        row[0]
        for row in db.execute(
            """
            SELECT name
            FROM sqlite_master
            WHERE type = 'table'
              AND name IN (
                  'tg_rotation_meta',
                  'tg_rotation_plan'
              )
            """
        )
    }

    if tables != {"tg_rotation_meta", "tg_rotation_plan"}:
        raise ValueError(PLAN_MISSING)

    meta = db.execute(
        """
        SELECT *
        FROM tg_rotation_meta
        WHERE id = 1
        """
    ).fetchone()

    if meta is None:
        raise ValueError(PLAN_MISSING)

    try:
        heavy_codes = tuple(json.loads(meta["heavy_codes"]))
        light_codes = tuple(json.loads(meta["light_codes"]))
    except (TypeError, json.JSONDecodeError):
        heavy_codes = light_codes = None

    if (
        meta["anchor_sunday"] != CLEANING_ANCHOR.isoformat()
        or meta["interval_days"] != CLEANING_INTERVAL_DAYS
        or heavy_codes != HEAVY_TASKS
        or light_codes != LIGHT_TASKS
    ):
        raise ValueError(
            "Plan de rotation incohérent avec cleaning_rules.py "
            "(ancre, intervalle ou codes). Aucune génération."
        )

    rows = db.execute(
        """
        SELECT slot, member_name, heavy_code, light_code
        FROM tg_rotation_plan
        ORDER BY slot, member_name
        """
    ).fetchall()

    if len(rows) != 9:
        raise ValueError(
            "Plan de rotation incomplet. Aucune génération."
        )

    if {row["member_name"] for row in rows} != set(members):
        raise ValueError(
            "Les membres du plan ne correspondent pas "
            "au roster. Aucune réattribution automatique."
        )

    plan = [{}, {}, {}]

    for row in rows:
        slot = plan[row["slot"]]

        for code in (row["heavy_code"], row["light_code"]):
            if code in slot:
                raise ValueError(
                    "Plan de rotation invalide."
                )

            slot[code] = row["member_name"]

    validate_plan(plan, members)

    return (
        date.fromisoformat(meta["base_sunday"]),
        plan
    )


def assignments_for_cycle(plan, slot, members):
    """
    Répartition du créneau `slot` du plan figé.

    Sur trois cycles, chacun effectue toutes les
    grosses et toutes les petites tâches.
    """

    assignments = dict(plan[slot])

    validate_allocation(assignments, members)

    if set(assignments) != EXPECTED_TASKS:
        raise ValueError(
            "Rotation incomplète."
        )

    counts = {
        member: {"heavy": 0, "light": 0}
        for member in members
    }

    for code, member in assignments.items():
        category = (
            "heavy"
            if code in HEAVY_TASKS
            else "light"
        )

        counts[member][category] += 1

    for totals in counts.values():
        if totals != {
            "heavy": 1,
            "light": 1
        }:
            raise ValueError(
                "Répartition déséquilibrée."
            )

    return assignments


def not_frozen_message(sunday):
    return (
        f"Répartition du cycle {sunday.isoformat()} non figée, "
        "exécuter cleaning_admin.py freeze-variants. Aucune génération."
    )


def cycle_allocation(db, sunday, members, base_sunday, rotation_plan):
    """
    Répartition du cycle `sunday` : (assignments, slot, source).

    - avant VARIANTS_START : créneau du plan figé (source « plan ») ;
    - ensuite : lignes de tg_cycle_allocations (source « variants », slot
      None), validées, puis contrôlées contre le cycle précédent (même
      lecture) : jamais la même grosse, la même petite ni le même couple.
    Dans les deux cas, les échanges entre colocataires qui couvrent le cycle
    (hk_cycle_swaps, F7b) sont appliqués : c'est la répartition effective,
    lue quel que soit l'état des interrupteurs.
    Aucun calcul de répartition ici : cycle non figé, refus.
    """

    swaps = variants.load_swaps(db)
    covering = variants.swaps_for(sunday, swaps)

    def effective(allocation, day, origin_before=None):
        return variants.apply_swaps(
            allocation, variants.swaps_for(day, swaps, origin_before)
        )

    if sunday < variants.VARIANTS_START:
        slot = plan_slot(sunday, base_sunday)
        assignments = effective(
            assignments_for_cycle(rotation_plan, slot, members), sunday
        )

        if covering:
            validate_allocation(assignments, members)

        return (assignments, slot, "plan")

    frozen = variants.frozen_allocations(db, members)
    allocation = frozen.get(sunday)

    if allocation is None:
        raise ValueError(not_frozen_message(sunday))

    base = assignments_for_cycle([allocation], 0, members)
    assignments = effective(base, sunday)

    if covering:
        validate_allocation(assignments, members)

    previous_sunday = sunday - timedelta(days=CLEANING_INTERVAL_DAYS)

    if previous_sunday >= base_sunday:
        if previous_sunday < variants.VARIANTS_START:
            previous = rotation_plan[
                plan_slot(previous_sunday, base_sunday)
            ]
        else:
            previous = frozen.get(previous_sunday)

        if previous is None:
            raise ValueError(
                f"Cycle précédent du {previous_sunday.isoformat()} non "
                "figé. Aucune génération."
            )

        # La rotation automatique ne répète jamais. Un échange décidé dans ce
        # cycle vaut exception : il est donc écarté de la
        # comparaison, pas de la répartition.
        variants.check_chain(
            [
                effective(previous, previous_sunday),
                effective(base, sunday, origin_before=sunday),
            ],
            members,
        )

    return assignments, None, "variants"


def validate_existing(
    existing,
    task_id,
    code,
    saturday,
    member
):
    if existing is None:
        return "missing"

    if (
        existing["task_code"] != code
        or existing["cleaning"] != 1
        or not existing["due_at"]
        or existing["due_at"][:10]
        != saturday.isoformat()
    ):
        raise ValueError(
            f"Conflit de données pour {task_id}."
        )

    current = existing["assigned_to"]

    if current is not None:
        if current != member:
            raise ValueError(
                f"Attribution préexistante différente "
                f"pour {task_id}. Aucun écrasement."
            )

        return "already_assigned"

    if existing["status"] in (
        "completed",
        "cancelled"
    ):
        return "closed_unassigned"

    if existing["status"] not in (
        "pending",
        "in_progress"
    ):
        raise ValueError(
            f"Statut inattendu pour {task_id}."
        )

    return "needs_assignment"


def create_task(
    db,
    task_id,
    code,
    member,
    due,
    now
):
    db.execute(
        """
        INSERT INTO tm_tasks (
            id,
            task_code,
            assigned_to,
            due_at,
            status,
            cleaning,
            created_at,
            updated_at
        )
        VALUES (
            ?, ?, ?, ?, 'pending', 1, ?, ?
        )
        """,
        (
            task_id,
            code,
            member,
            due,
            now,
            now
        )
    )

    db.execute(
        """
        INSERT INTO tm_events (
            event_key,
            task_id,
            action,
            actor,
            happened_at
        )
        VALUES (?, ?, 'created', NULL, ?)
        """,
        (
            f"generated:{task_id}",
            task_id,
            now
        )
    )


def record_assignment(
    db,
    task_id,
    member,
    cycle,
    now
):
    db.execute(
        """
        INSERT OR IGNORE INTO tg_assignment_audit (
            task_id,
            member_name,
            cycle,
            assigned_at
        )
        VALUES (?, ?, ?, ?)
        """,
        (
            task_id,
            member,
            cycle,
            now
        )
    )


def generate(db, sunday, apply):
    # Après la bascule, les tours se créent par le nouveau moteur : aucune
    # écriture dans l'ancienne table tm_tasks.
    if apply:
        refus = tours_lecture.refus_apres_bascule(
            db,
            "task_generator cleaning"
        )

        if refus:
            raise tours_lecture.BasculeFaite(refus)

    if (
        len(HEAVY_TASKS) != 3
        or len(LIGHT_TASKS) != 3
        or len(EXPECTED_TASKS) != 6
    ):
        raise ValueError(
            "Il faut exactement trois grosses "
            "et trois petites tâches distinctes."
        )

    cycle = validate_cycle(sunday)

    configured = load_members()

    saturday, due = due_timestamp(sunday)

    if apply:
        db.execute("BEGIN IMMEDIATE")

    try:
        # Ces tables ne sont créées qu'en mode écriture.
        if apply:
            prepare_rotation_tables(db)

        members, roster_frozen = resolve_roster(
            db,
            configured
        )

        base_sunday, rotation_plan = load_plan(
            db,
            members
        )

        assignments, slot, source = cycle_allocation(
            db,
            sunday,
            members,
            base_sunday,
            rotation_plan
        )

        swaps_applied = [
            {
                "id": swap["id"],
                "size": swap["size"],
                "members": [swap["member_a"], swap["member_b"]],
            }
            for swap in variants.swaps_for(sunday, variants.load_swaps(db))
        ]

        plan = []
        operations = []

        for code in HEAVY_TASKS + LIGHT_TASKS:
            task_id = (
                f"cleaning:{sunday.isoformat()}:{code}"
            )

            member = assignments[code]

            existing = db.execute(
                """
                SELECT
                    task_code,
                    assigned_to,
                    due_at,
                    status,
                    cleaning
                FROM tm_tasks
                WHERE id = ?
                """,
                (task_id,)
            ).fetchone()

            state = validate_existing(
                existing,
                task_id,
                code,
                saturday,
                member
            )

            plan.append({
                "task_id": task_id,
                "task_code": code,
                "category": (
                    "heavy"
                    if code in HEAVY_TASKS
                    else "light"
                ),
                "assigned_to": member,
                "state": state
            })

            operations.append(
                (
                    state,
                    task_id,
                    code,
                    member
                )
            )

        # Tous les conflits sont vérifiés avant
        # la première modification de tâche.
        if apply:
            freeze_roster(db, members)

            now = timestamp()

            for (
                state,
                task_id,
                code,
                member
            ) in operations:
                if state == "missing":
                    create_task(
                        db,
                        task_id,
                        code,
                        member,
                        due,
                        now
                    )

                    record_assignment(
                        db,
                        task_id,
                        member,
                        cycle,
                        now
                    )

                elif state == "needs_assignment":
                    result = db.execute(
                        """
                        UPDATE tm_tasks
                        SET assigned_to = ?,
                            updated_at = ?
                        WHERE id = ?
                          AND assigned_to IS NULL
                          AND status IN (
                              'pending',
                              'in_progress'
                          )
                        """,
                        (
                            member,
                            now,
                            task_id
                        )
                    )

                    if result.rowcount != 1:
                        raise ValueError(
                            "Attribution concurrente détectée."
                        )

                    record_assignment(
                        db,
                        task_id,
                        member,
                        cycle,
                        now
                    )

            db.commit()

    except Exception:
        if apply:
            db.rollback()
        raise

    return {
        "cleaning_sunday": sunday.isoformat(),
        "deadline_saturday": saturday.isoformat(),
        "cycle_index": cycle,
        "plan_base_sunday": base_sunday.isoformat(),
        "plan_slot": slot,
        "allocation_source": source,
        "swaps_applied": swaps_applied,
        "roster": list(members),
        "roster_frozen_before_run": roster_frozen,
        "dry_run": not apply,
        "tasks": plan,
        "messages_sent": 0
    }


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

    cleaning = commands.add_parser(
        "cleaning"
    )

    cleaning.add_argument(
        "--sunday",
        type=date.fromisoformat,
        required=True
    )

    cleaning.add_argument(
        "--apply",
        action="store_true"
    )

    args = parser.parse_args()

    try:
        db = connect(
            args.db.expanduser().resolve()
        )

        try:
            # Simulation comprise : la grille et le plan de l'ancien
            # système ne décrivent plus les tours après la bascule.
            refus = tours_lecture.refus_apres_bascule(
                db,
                "task_generator cleaning"
            )

            if refus:
                raise tours_lecture.BasculeFaite(refus)

            result = generate(
                db,
                args.sunday,
                args.apply
            )

            print(
                json.dumps(
                    result,
                    ensure_ascii=False,
                    indent=2
                )
            )
        finally:
            db.close()

    except (
        ValueError,
        FileNotFoundError,
        json.JSONDecodeError,
        sqlite3.Error
    ) as exc:
        parser.exit(
            1,
            f"Erreur : {exc}\n"
        )


if __name__ == "__main__":
    main()

