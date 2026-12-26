#!/usr/bin/env python3
"""Housekeeper — scheduler journalier, sans envoi de messages.

Les dates de tm_tasks.due_at sont interprétées en Europe/Paris comme des
JOURS, sans heure limite. Pour le grand ménage, due_at désigne le SAMEDI
qui clôt la semaine dimanche-samedi.

- Dimanche de la semaine : une annonce collective si des tâches existent.
- Grand ménage : rappels individuels lundi/mercredi/vendredi/samedi (ou
  lundi...samedi en mode daily), uniquement pour les tâches non terminées.
- Autres tâches datées : annonce le jour même et rappel du jour le cas échéant.
- Poubelles/lave-vaisselle : pilotés par signalement, pas de relance calendaire.

Les actions sont seulement mises en file SQLite. AUCUN envoi WhatsApp.
"""

import argparse
import json
import sqlite3
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import tours_lecture

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
PARIS = ZoneInfo("Europe/Paris")
CLEANING = frozenset({"bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop"})
ON_DEMAND = frozenset({"bins", "dishwasher"})
ACTIVE = ("pending", "in_progress")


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


def now_day():
    return datetime.now(PARIS).date()


def connect(path):
    if not path.is_file():
        raise FileNotFoundError(f"Base SQLite introuvable : {path}")
    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA busy_timeout=5000")
    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    if tours_lecture.rebrancher(db):
        # sch_daily_actions.task_id référence l'ancienne table tm_tasks, qui ne
        # reçoit plus les tours : l'identifiant d'un tour du nouveau moteur n'y
        # figure pas. La clé étrangère ne protégerait plus rien (l'ancienne
        # table est gelée), elle ferait seulement échouer les annonces.
        db.execute("PRAGMA foreign_keys=OFF")
    return db


def prepare(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tm_tasks'").fetchone():
        raise ValueError("Table tm_tasks absente : exécuter task_manager.py init")
    # Nouvelle table : l'ancien sch_reminders n'est ni supprimé ni réutilisé.
    db.executescript("""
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
    """)


def week_sunday(saturday):
    if saturday.weekday() != 5:
        return None
    return saturday - timedelta(days=6)


def cleaning_reminder_day(on_day, cadence):
    # Sunday is for the collective announcement, never an individual reminder.
    index = on_day.weekday()  # Monday=0 ... Saturday=5
    return index in ((0, 2, 4, 5) if cadence == "every2" else (0, 1, 2, 3, 4, 5))


def task_rows(db):
    return db.execute(
        "SELECT id, task_code, assigned_to, due_at, status, cleaning FROM tm_tasks"
    ).fetchall()


def proposed(db, on_day, cadence):
    """Return desired actions for one day; do not modify SQLite."""
    result = {}
    cleaning_groups = {}
    for t in task_rows(db):
        if t["status"] not in ACTIVE or not t["due_at"]:
            continue
        try:
            due = local_day(t["due_at"])
        except (ValueError, TypeError):
            continue  # Fail closed for malformed records.
        is_cleaning = t["task_code"] in CLEANING or bool(t["cleaning"])
        if is_cleaning:
            sunday = week_sunday(due)
            if sunday is None:
                # Refuse to guess the cleaning-week boundary.
                continue
            if not (sunday <= on_day <= due):
                continue
            cleaning_groups[due] = True
            if on_day > sunday and cleaning_reminder_day(on_day, cadence):
                key = json.dumps(["cleaning_reminder", t["id"], on_day.isoformat()], separators=(",", ":"))
                result[key] = (key, t["id"], "cleaning_reminder", on_day.isoformat(), due.isoformat())
        elif t["task_code"] not in ON_DEMAND and due == on_day:
            key = json.dumps(["day_announcement", t["id"], due.isoformat()], separators=(",", ":"))
            result[key] = (key, t["id"], "day_announcement", on_day.isoformat(), due.isoformat())
            # A second action can be dispatched later in the day, at an hour
            # determined by the eventual notification layer, not a due hour.
            key = json.dumps(["day_reminder", t["id"], due.isoformat()], separators=(",", ":"))
            result[key] = (key, t["id"], "day_reminder", on_day.isoformat(), due.isoformat())
    if on_day.weekday() == 6:
        for due in cleaning_groups:
            key = json.dumps(["cleaning_announcement", due.isoformat()], separators=(",", ":"))
            result[key] = (key, None, "cleaning_announcement", on_day.isoformat(), due.isoformat())
    return result


def reconcile(db, on_day, cadence, write):
    wanted = proposed(db, on_day, cadence)
    existing = {r["action_key"]: r for r in db.execute("SELECT * FROM sch_daily_actions")}
    additions = [v for k, v in wanted.items() if k not in existing]
    cancellation = []
    expiration = []
    for key, row in existing.items():
        if row["status"] != "pending":
            continue
        original_day = date.fromisoformat(row["action_day"])
        if original_day < on_day:
            expiration.append(key)
        elif original_day == on_day and key not in wanted:
            cancellation.append(key)
    if write:
        stamp = datetime.now(PARIS).isoformat(timespec="seconds")
        with db:
            for values in additions:
                db.execute("""
                    INSERT OR IGNORE INTO sch_daily_actions
                    (action_key,task_id,action_kind,action_day,target_day,status,created_at,updated_at)
                    VALUES (?,?,?,?,?,'pending',?,?)
                """, (*values, stamp, stamp))
            for status, keys in (("cancelled", cancellation), ("expired", expiration)):
                for key in keys:
                    db.execute("""
                        UPDATE sch_daily_actions SET status=?,updated_at=?
                        WHERE action_key=? AND status='pending'
                    """, (status, stamp, key))
    return {"day": on_day.isoformat(), "created": len(additions),
            "cancelled": len(cancellation), "expired": len(expiration),
            "dry_run": not write, "no_messages_sent": True}


def queue(db, on_day, all_status=False):
    query = """
        SELECT a.action_key, a.task_id, a.action_kind, a.action_day,
               a.target_day, a.status, t.task_code, t.assigned_to
        FROM sch_daily_actions a
        LEFT JOIN tm_tasks t ON t.id=a.task_id
    """
    if not all_status:
        query += " WHERE a.status='pending' AND a.action_day=? "
        params = (on_day.isoformat(),)
    else:
        params = ()
    query += " ORDER BY a.action_day,a.action_kind,a.task_id "
    return [dict(row) for row in db.execute(query, params)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init")
    p = sub.add_parser("run-once")
    p.add_argument("--on", help="Jour local YYYY-MM-DD ; défaut aujourd'hui")
    p.add_argument("--cadence", choices=("daily", "every2"), default="every2")
    p.add_argument("--dry-run", action="store_true")
    p = sub.add_parser("queue")
    p.add_argument("--on", help="Jour local YYYY-MM-DD ; défaut aujourd'hui")
    p.add_argument("--all", action="store_true")
    args = parser.parse_args()
    try:
        db = connect(args.db)
        try:
            prepare(db)
            day = date.fromisoformat(args.on) if getattr(args, "on", None) else now_day()
            if args.command == "init":
                print("sch_daily_actions prête. Aucun message envoyé.")
            elif args.command == "run-once":
                print(json.dumps(reconcile(db, day, args.cadence, not args.dry_run), indent=2, ensure_ascii=False))
            elif args.command == "queue":
                print(json.dumps(queue(db, day, args.all), indent=2, ensure_ascii=False))
        finally:
            db.close()
    except (ValueError, sqlite3.Error, FileNotFoundError) as exc:
        print(f"Erreur : {exc}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
