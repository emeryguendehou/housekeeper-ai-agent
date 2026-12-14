
# Amorçage manuel d'une base neuve (reprise après perte). Aucun service ne le
# lance : jamais en production courante.
import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent.parent / "data" / "housekeeper.sqlite"
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

TASKS = [
    ("bathroom", "Salle de bain", "heavy", "biweekly"),
    ("kitchen", "Cuisine", "heavy", "biweekly"),
    ("common", "Salon, entrée, communs et balcon", "heavy", "biweekly"),
    ("toilets", "Toilettes", "light", "biweekly"),
    ("vacuum_deep", "Aspirateur du grand ménage", "light", "biweekly"),
    ("mop", "Serpillière", "light", "biweekly"),
    ("shutters", "Ouverture des volets", "routine", "daily"),
    ("bins", "Sortie des poubelles", "routine", "daily_if_full"),
    ("dishwasher", "Vidage du lave-vaisselle", "routine", "on_demand"),
    ("laundry", "Lessive des textiles communs", "routine", "weekly"),
    ("vacuum_regular", "Aspirateur complet", "routine", "every_4_days"),
]

with sqlite3.connect(DB_PATH) as db:
    db.execute("PRAGMA foreign_keys = ON")

    db.executescript("""
    CREATE TABLE IF NOT EXISTS members (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        whatsapp_id TEXT UNIQUE,
        active INTEGER NOT NULL DEFAULT 1
            CHECK(active IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS tasks (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size TEXT NOT NULL,
        frequency TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_code TEXT NOT NULL REFERENCES tasks(code),
        member_id INTEGER NOT NULL REFERENCES members(id),
        cycle_key TEXT NOT NULL,
        due_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN (
                'pending', 'in_progress',
                'completed', 'verified', 'cancelled'
            )),
        completed_at TEXT,
        verified_at TEXT,
        verified_by INTEGER REFERENCES members(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(task_code, cycle_key)
    );

    CREATE TABLE IF NOT EXISTS rotation_state (
        rotation_key TEXT PRIMARY KEY,
        next_member_index INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER REFERENCES assignments(id),
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        metadata TEXT
    );

    CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER NOT NULL REFERENCES assignments(id),
        reminder_key TEXT NOT NULL UNIQUE,
        scheduled_at TEXT NOT NULL,
        sent_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending', 'sent', 'cancelled'))
    );
    """)

    db.executemany(
        """INSERT OR IGNORE INTO tasks
           (code, name, size, frequency)
           VALUES (?, ?, ?, ?)""",
        TASKS
    )

    db.commit()

    total = db.execute(
        "SELECT COUNT(*) FROM tasks"
    ).fetchone()[0]

print(f"Base SQLite initialisée : {DB_PATH}")
print(f"Tâches enregistrées : {total}")
