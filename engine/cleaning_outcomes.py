#!/usr/bin/env python3
"""
Housekeeper — C2, tâche non finie à l'échéance (lecture seule).

Plan : docs/architecture/phase6d-f7-f8-c2-c3.md, section 5. L'état d'une
tâche du grand ménage à l'échéance est CALCULÉ à la lecture, jamais stocké :
ce module n'écrit rien, n'envoie rien et ne modifie jamais tm_tasks.

Jumelle de app/src/cleaningOutcomes.js (cas communs dans
tests/fixtures/cleaning_outcome_cases.json).

Jours au format AAAA-MM-JJ (Paris). L'échéance est l'échéance effective
(fêtes comprises, cycle_deadlines.effective_deadline), jamais le samedi
technique ni l'heure 12:00 de due_at.

Forme d'un cycle : {"sunday", "saturday", "deadline", "declarable", "tasks"}.
`declarable` vaut vrai pour les deux cycles que « c'est fait » accepte
(cycle en cours et cycle précédent : app/src/completionFlow.js,
acceptedCycles).

États :
  faite_a_temps, faite_en_retard      tâche faite (jour de completed_at
                                      comparé à l'échéance effective)
  a_faire                             ouverte, échéance pas dépassée
  en_retard                           ouverte, échéance dépassée, cycle
                                      encore déclarable
  non_faite_close                     ouverte, échéance dépassée, cycle
                                      plus déclarable
  bloquee_par_aspirateur              serpillière ouverte, aspirateur du
                                      même cycle pas fait, échéance pas
                                      dépassée
"""

import sys
from datetime import date, timedelta
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from jours_menage import local_day  # noqa: E402

OUTCOME_ON_TIME = "faite_a_temps"
OUTCOME_LATE_DONE = "faite_en_retard"
OUTCOME_TO_DO = "a_faire"
OUTCOME_OVERDUE = "en_retard"
OUTCOME_CLOSED = "non_faite_close"
OUTCOME_BLOCKED = "bloquee_par_aspirateur"

OUTCOMES = (
    OUTCOME_ON_TIME,
    OUTCOME_LATE_DONE,
    OUTCOME_TO_DO,
    OUTCOME_OVERDUE,
    OUTCOME_CLOSED,
    OUTCOME_BLOCKED,
)

OPEN_STATUSES = ("pending", "in_progress")
DONE_STATUSES = ("completed", "verified")


def _iso(value):
    return value.isoformat() if isinstance(value, date) else value


def declarable_cycles(cycles, today):
    """(cycle en cours, cycle précédent) : même règle que acceptedCycles."""

    today = _iso(today)
    ordered = sorted(cycles, key=lambda c: c["sunday"])
    current = next(
        (c for c in ordered if c["sunday"] <= today <= c["saturday"]), None
    )
    previous = next(
        (c for c in reversed(ordered) if c["saturday"] < today), None
    )

    return current, previous


def annotate_declarable(cycles, today):
    """Les mêmes cycles (copies), chacun avec `declarable`."""

    current, previous = declarable_cycles(cycles, today)
    open_sundays = {c["sunday"] for c in (current, previous) if c}

    return [dict(c, declarable=c["sunday"] in open_sundays) for c in cycles]


def _done_day(value):
    # Python 3.10 ne lit pas le suffixe Z ; la jumelle JavaScript l'accepte.
    if isinstance(value, str) and value.endswith("Z"):
        value = value[:-1] + "+00:00"

    try:
        day = local_day(value)
    except (TypeError, ValueError):
        return None

    return day.isoformat() if day else None


def cleaning_outcome(task, cycle, today):
    """État d'une tâche à l'échéance, ou None (statut hors faite ou
    ouverte, par exemple une tâche annulée).

    Priorité : tâche faite (à temps ou en retard), cycle clos sans qu'elle
    soit faite, en retard, serpillière en attente de l'aspirateur, à faire.
    Une tâche faite sans horodatage lisible n'est jamais comptée en retard.
    """

    today = _iso(today)

    if task["status"] in DONE_STATUSES:
        day = _done_day(task.get("completed_at"))

        if day is not None and day > cycle["deadline"]:
            return OUTCOME_LATE_DONE

        return OUTCOME_ON_TIME

    if task["status"] not in OPEN_STATUSES:
        return None

    if today > cycle["deadline"]:
        return OUTCOME_OVERDUE if cycle["declarable"] else OUTCOME_CLOSED

    if task["task_code"] == "mop":
        vacuum = next(
            (t for t in cycle.get("tasks", ()) if t["task_code"] == "vacuum_deep"),
            None,
        )

        if vacuum is None or vacuum["status"] != "completed":
            return OUTCOME_BLOCKED

    return OUTCOME_TO_DO


def load_cycles(db):
    """Cycles du grand ménage (tâches annulées exclues), triés par dimanche,
    avec l'échéance effective : même construction que completionFlow.listCycles.

    Lecture seule. Lève ValueError si une échéance exceptionnelle est hors du
    cycle (cycle_deadlines.override_for).
    """

    from cycle_deadlines import effective_deadline

    rows = db.execute(
        """
        SELECT id, task_code, assigned_to, status, due_at, completed_by,
               completed_at
        FROM tm_tasks
        WHERE cleaning = 1 AND status != 'cancelled'
        ORDER BY id
        """
    ).fetchall()

    cycles = {}

    for row in rows:
        task = {
            "id": row[0], "task_code": row[1], "assigned_to": row[2],
            "status": row[3], "due_at": row[4], "completed_by": row[5],
            "completed_at": row[6],
        }

        try:
            saturday = local_day(task["due_at"])
        except (TypeError, ValueError):
            continue

        if saturday is None or saturday.weekday() != 5:
            continue

        sunday = saturday - timedelta(days=6)
        cycle = cycles.setdefault(
            sunday, {"sunday": sunday, "saturday": saturday, "tasks": []}
        )
        cycle["tasks"].append(task)

    result = []

    for sunday in sorted(cycles):
        cycle = cycles[sunday]
        deadline, _holiday = effective_deadline(db, sunday, cycle["saturday"])
        result.append({
            "sunday": sunday.isoformat(),
            "saturday": cycle["saturday"].isoformat(),
            "deadline": deadline.isoformat(),
            "tasks": cycle["tasks"],
        })

    return result


def cycle_summary(cycles, today):
    """Par cycle : dimanche, échéance, déclarable ou clos, et le nombre de
    tâches par état (jamais un prénom). `sans_responsable` compte les tâches
    qui n'ont pas de responsable."""

    today = _iso(today)
    summary = []

    for cycle in annotate_declarable(cycles, today):
        counts = {name: 0 for name in OUTCOMES}
        unassigned = 0

        for task in cycle["tasks"]:
            outcome = cleaning_outcome(task, cycle, today)

            if outcome is not None:
                counts[outcome] += 1

            if not task.get("assigned_to"):
                unassigned += 1

        summary.append({
            "sunday": cycle["sunday"],
            "deadline": cycle["deadline"],
            "declarable": cycle["declarable"],
            "counts": counts,
            "sans_responsable": unassigned,
        })

    return summary
