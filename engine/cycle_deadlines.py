"""
Housekeeper — échéance effective d'un cycle du grand ménage.

tm_tasks.due_at reste le SAMEDI du cycle (ancre du cycle pour la
préparation, le générateur et les empreintes). Une échéance avancée pour
les fêtes est une exception explicite, saisie par l'administrateur
(cleaning_admin.py set-deadline, journalisée et réversible) dans
tg_cycle_overrides. Rien n'est calculé à partir d'un calendrier.

Rappels du grand ménage (cadence every2) : lundi, mercredi, vendredi et
samedi jusqu'à l'échéance comprise, plus le jour de l'échéance lui-même
quand elle est avancée (comme le samedi d'un cycle normal). Aucun rappel
après l'échéance.

Cadence « avancement » (E02 story 2.5, fonction rappels_avancement, éteinte
par défaut) : mercredi, vendredi et jour de l'échéance seulement. Une échéance
avancée au mercredi ou avant ne laisse qu'un rappel, le jour de l'échéance.
Un membre qui a déclaré lui-même une tâche du cycle la veille ou le jour même
n'est pas rappelé (declared_recently). Fonction éteinte, reminder_cadence rend
« every2 » et rien ne change.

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

import regles_foyer  # noqa: E402
from jours_menage import cleaning_reminder_day, local_day, week_sunday  # noqa: E402

TABLE = "tg_cycle_overrides"
REMINDER_CADENCE = "every2"
AVANCEMENT_CADENCE = "avancement"
AVANCEMENT_DAYS = (2, 4)  # mercredi, vendredi (weekday)
AVANCEMENT_SWITCH = "messages.rappels_avancement"
REMINDER_CAP = 4  # rappels au plus par membre et par cycle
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


def jours_de_rappel(db, day, cadence):
    """Jours de la semaine des rappels écrits dans les règles du foyer
    (fonction regles_source_unique), ou None : ceux de la cadence du code."""

    return regles_foyer.jours_de_rappel(db, day, cadence == AVANCEMENT_CADENCE)


def plafond_rappels(db, day):
    return regles_foyer.plafond_rappels(db, day, REMINDER_CAP)


def reminder_days(sunday, deadline, cadence=REMINDER_CADENCE, silence=None, jours=None):
    """Jours de rappel du cycle. jours : jours de la semaine (0 = lundi) des
    règles du foyer, voir jours_de_rappel. silence : jours de silence des fêtes
    (jours_silence.py, ensemble de date) : un rappel prévu un jour de silence
    passe au dernier jour parlant avant lui (après le dimanche), sans doublon ;
    sans jour parlant, il tombe. Sans silence (valeur par défaut), rien ne
    change."""

    days = []
    day = sunday + timedelta(days=1)

    while day <= deadline:
        if jours is not None:
            hit = day.weekday() in jours
        elif cadence == AVANCEMENT_CADENCE:
            hit = day.weekday() in AVANCEMENT_DAYS
        else:
            hit = cleaning_reminder_day(day, cadence)

        if hit or day == deadline:
            days.append(day)
        day += timedelta(days=1)

    if not silence:
        return days

    import jours_silence

    kept = []

    for day in days:
        spoken = (
            jours_silence.dernier_jour_parlant(silence, day, sunday)
            if jours_silence.est_silencieux(silence, day) else day
        )

        if spoken is not None and spoken not in kept:
            kept.append(spoken)

    return sorted(kept)


def reminder_cadence(db, config_path=None):
    """Cadence des rappels du grand ménage : « avancement » si la fonction
    rappels_avancement est allumée, sinon « every2 » (comme avant). Fermé en
    cas de doute : toute erreur de lecture donne « every2 ». Ne lève jamais."""

    try:
        import fonctions

        if fonctions.load_switches(db, config_path).get(AVANCEMENT_SWITCH) is True:
            return AVANCEMENT_CADENCE
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        pass

    return REMINDER_CADENCE


def declared_recently(db, member, day):
    """Le membre a-t-il déclaré lui-même, la veille ou le jour même (jour de
    Paris), une tâche de ses tâches du grand ménage du cycle qui couvre le
    jour ? Seule compte la déclaration du membre
    pour sa propre tâche (clé declare:), pas un témoignage ni un remplacement,
    et une déclaration annulée ne compte pas (la tâche n'est plus faite).
    Table absente : False. Une ligne illisible (échéance ou heure de fin
    invalide) est ignorée, les autres lignes comptent quand même.
    Ne lève jamais."""

    try:
        if not (table_present(db, "tm_tasks") and table_present(db, "tm_events")):
            return False

        first = day - timedelta(days=1)

        for task_id, due_at, completed_at in db.execute(
            "SELECT id, due_at, completed_at FROM tm_tasks"
            " WHERE cleaning = 1 AND assigned_to = ? AND status = 'completed'"
            " AND completed_at IS NOT NULL",
            (member,),
        ).fetchall():
            try:
                due = local_day(due_at)
                sunday = week_sunday(due) if due else None

                if sunday is None or not sunday <= day <= due:
                    continue

                done = local_day(completed_at)

                if done is None or not first <= done <= day:
                    continue

                last = db.execute(
                    "SELECT event_key, actor FROM tm_events"
                    " WHERE task_id = ? AND action = 'completed'"
                    " ORDER BY id DESC LIMIT 1",
                    (task_id,),
                ).fetchone()

                if (
                    last is not None
                    and str(last[0]).startswith("declare:")
                    and last[1] == member
                ):
                    return True
            except Exception:  # noqa: BLE001 - une ligne illisible ne bloque pas les autres
                continue
    except Exception:  # noqa: BLE001 - jamais d'arrêt pour ce contrôle
        return False

    return False


SKIP_DECLARED = "declared"
SKIP_CAP = "cap"


def reminders_counted(db, member_id, sunday, except_key):
    """Rappels du grand ménage déjà réservés, envoyés ou ambigus pour ce membre
    et ce cycle, hors la clé donnée (le rappel du jour lui-même)."""

    return db.execute(
        "SELECT COUNT(*) FROM nm_delivery WHERE kind = 'cleaning_reminder'"
        " AND member_id = ? AND cycle_sunday = ?"
        " AND status IN ('sent', 'ambiguous', 'reserved') AND delivery_key != ?",
        (member_id, sunday.isoformat(), except_key),
    ).fetchone()[0]


def reminder_skip_reason(db, member, member_id, sunday, day):
    """Motif pour lequel le rappel du jour est sauté, cadence « avancement »
    seulement : SKIP_DECLARED (déclaration récente du membre), SKIP_CAP (4
    rappels déjà préparés ou envoyés ce cycle), sinon None. Table absente ou
    erreur de lecture : None (le rappel part comme avant)."""

    if declared_recently(db, member, day):
        return SKIP_DECLARED

    try:
        key = f"prod:remind:{day.isoformat()}:m{member_id}"

        if reminders_counted(db, member_id, sunday, key) >= plafond_rappels(db, day):
            return SKIP_CAP
    except Exception:  # noqa: BLE001 - table absente : pas de plafond
        return None

    return None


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
