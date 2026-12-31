"""
Essais seulement : la table sch_daily_actions de l'ancienne chaîne de rappels.

La chaîne n'est plus lancée depuis le 31/12/2026 (E02 story 2.9, scheduler.py
rangé dans ancien-code/engine/). La table et ses lignes restent dans les bases,
et cleaning_admin.py les tient toujours à jour quand une tâche est annulée ou
réattribuée : ces essais ont donc besoin de la table et de quelques lignes.
"""

import json
from datetime import timedelta

SCHEMA = """
CREATE TABLE IF NOT EXISTS sch_daily_actions (
    action_key TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tm_tasks(id),
    action_kind TEXT NOT NULL CHECK(action_kind IN
        ('cleaning_announcement', 'cleaning_reminder',
         'day_announcement', 'day_reminder')),
    action_day TEXT NOT NULL,
    target_day TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'cancelled', 'expired')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sch_daily_actions_day
    ON sch_daily_actions(action_day, status);
"""

STAMP = "2026-12-06T09:00:00+01:00"


def creer_table(conn):
    conn.executescript(SCHEMA)


def inscrire(conn, kind, action_day, target_day, task_id=None):
    parts = [kind, target_day] if task_id is None else [kind, task_id, action_day]
    conn.execute(
        "INSERT OR IGNORE INTO sch_daily_actions (action_key, task_id, action_kind, action_day,"
        " target_day, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
        (json.dumps(parts, separators=(",", ":")), task_id, kind, action_day, target_day, STAMP, STAMP),
    )


def semer_cycle(conn, dimanche, task_ids):
    """Comme l'ancienne chaîne le dimanche puis le lundi : l'annonce du dimanche (périmée le
    lendemain) et un rappel en attente par tâche le lundi."""

    lundi = dimanche + timedelta(days=1)
    samedi = (dimanche + timedelta(days=6)).isoformat()
    inscrire(conn, "cleaning_announcement", dimanche.isoformat(), samedi)

    for task_id in task_ids:
        inscrire(conn, "cleaning_reminder", lundi.isoformat(), samedi, task_id)

    conn.execute(
        "UPDATE sch_daily_actions SET status = 'expired' WHERE status = 'pending' AND action_day < ?",
        (lundi.isoformat(),),
    )
    conn.commit()
