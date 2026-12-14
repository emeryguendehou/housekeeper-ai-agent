"""
Housekeeper — échéance effective d'un cycle du grand ménage.

tm_tasks.due_at reste le SAMEDI du cycle (ancre du cycle pour le
scheduler, le générateur et les empreintes). Une échéance avancée pour
les fêtes est une exception explicite, saisie par l'administrateur
(cleaning_admin.py set-deadline, journalisée et réversible) dans
tg_cycle_overrides. Rien n'est calculé à partir d'un calendrier.

Rappels du grand ménage (cadence every2) : lundi, mercredi, vendredi et
samedi jusqu'à l'échéance comprise, plus le jour de l'échéance lui-même
quand elle est avancée (comme le samedi d'un cycle normal). Aucun rappel
après l'échéance.

Sections mensuelles du cahier : au premier grand ménage de chaque mois
(dimanche du cycle), pas avant MONTHLY_SECTIONS_START (avenant v2,
« mensuel pas avant le 10/01 »).
"""

import sys
from datetime import date, timedelta
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from scheduler import cleaning_reminder_day, local_day, week_sunday  # noqa: E402

TABLE = "tg_cycle_overrides"
REMINDER_CADENCE = "every2"
MONTHLY_SECTIONS_START = date(2027, 1, 1)


def table_present(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,),
    ).fetchone() is not None


def override_for(db, sunday):
    """(jour d'échéance, nature) ou None. Table absente : None."""

    if not table_present(db, TABLE):
        return None

    row = db.execute(
        f"SELECT deadline_day, kind FROM {TABLE} WHERE cycle_sunday = ?",
        (sunday.isoformat(),),
    ).fetchone()

    if row is None:
        return None

    deadline = date.fromisoformat(row[0])

    if not sunday < deadline <= sunday + timedelta(days=6):
        raise ValueError(
            f"Échéance exceptionnelle hors du cycle du {sunday.isoformat()}."
        )

    return deadline, row[1]


LABEL_TABLE = "tg_cycle_labels"


def holiday_label(db, sunday):
    """Libellé des fêtes enregistré pour un cycle à échéance de fête
    (cleaning_admin.py set-holiday-label), sinon None. Table absente
    (migration non faite) : None, le texte générique reste."""

    if not table_present(db, LABEL_TABLE):
        return None

    row = db.execute(
        f"SELECT holiday_label FROM {LABEL_TABLE} WHERE cycle_sunday = ?",
        (sunday.isoformat(),),
    ).fetchone()

    return None if row is None else row[0]


def effective_deadline(db, sunday, saturday):
    """(échéance, fête ?) : exception enregistrée, sinon le samedi."""

    override = override_for(db, sunday)

    if override is None:
        return saturday, False

    deadline, kind = override

    return deadline, kind == "holiday"


def reminder_days(sunday, deadline, cadence=REMINDER_CADENCE):
    days = []
    day = sunday + timedelta(days=1)

    while day <= deadline:
        if cleaning_reminder_day(day, cadence) or day == deadline:
            days.append(day)
        day += timedelta(days=1)

    return days


def cycle_sundays(db):
    """Dimanches des cycles ayant au moins une tâche non annulée."""

    sundays = set()

    for (due_at,) in db.execute(
        "SELECT due_at FROM tm_tasks WHERE cleaning = 1 AND status != 'cancelled'"
    ):
        try:
            due = local_day(due_at)
        except (TypeError, ValueError):
            continue

        sunday = week_sunday(due) if due else None

        if sunday is not None:
            sundays.add(sunday)

    return sorted(sundays)


def first_cycle_of_month(db, sunday):
    """Premier grand ménage (non annulé) du mois du dimanche donné."""

    if sunday < MONTHLY_SECTIONS_START:
        return False

    return not any(
        other < sunday
        and (other.year, other.month) == (sunday.year, sunday.month)
        for other in cycle_sundays(db)
    )
