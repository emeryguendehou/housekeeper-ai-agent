"""
Housekeeper — jours du grand ménage (E02 story 2.9).

Les trois fonctions de dates que l'ancienne chaîne (scheduler.py, rangée dans
ancien-code/engine/) partageait avec la préparation en service. Elles sont
copiées à l'identique : mêmes entrées, mêmes résultats, mêmes erreurs.

Les dates de tm_tasks.due_at sont interprétées en Europe/Paris comme des
JOURS, sans heure limite. Pour le grand ménage, due_at désigne le SAMEDI
qui clôt la semaine dimanche-samedi.
"""

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

PARIS = ZoneInfo("Europe/Paris")


def local_day(value):
    """YYYY-MM-DD or ISO timestamp; timestamp must include an offset."""
    if not value:
        return None
    if len(value) == 10:
        return date.fromisoformat(value)
    ts = datetime.fromisoformat(value)
    if ts.tzinfo is None or ts.utcoffset() is None:
        raise ValueError(f"Horodatage sans fuseau : {value}")
    return ts.astimezone(PARIS).date()


def week_sunday(saturday):
    if saturday.weekday() != 5:
        return None
    return saturday - timedelta(days=6)


def cleaning_reminder_day(on_day, cadence):
    # Sunday is for the collective announcement, never an individual reminder.
    index = on_day.weekday()  # Monday=0 ... Saturday=5
    return index in ((0, 2, 4, 5) if cadence == "every2" else (0, 1, 2, 3, 4, 5))
