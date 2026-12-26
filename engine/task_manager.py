#!/usr/bin/env python3
"""Housekeeper: gestion des instances de tâches, indépendante des rotations.

Usage: python3 engine/task_manager.py --help
Aucun envoi WhatsApp, appel LLM ni tâche programmée.

Les commandes create, start, complete et cancel sont un chemin de test,
jamais en production (les tâches réelles viennent de task_generator.py et de
l'agent). init crée le schéma tm_tasks d'une base neuve.
"""

import argparse
import json
import sqlite3
import sys
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import tours_lecture

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / 'data' / 'housekeeper.sqlite'
TZ = ZoneInfo('Europe/Paris')
TASK_KINDS = {
    'bathroom': 'Salle de bain',
    'kitchen': 'Cuisine',
    'common': 'Salon / entrée / communs / balcon',
    'toilets': 'Toilettes',
    'vacuum_deep': 'Aspirateur du grand ménage',
    'mop': 'Serpillière',
    'shutters': 'Ouverture des volets',
    'bins': 'Sortie des poubelles',
    'dishwasher': 'Vidage du lave-vaisselle',
    'laundry': 'Lavage des textiles communs',
    'vacuum_regular': 'Aspirateur régulier',
}
STATUSES = ('pending', 'in_progress', 'completed', 'cancelled')
CLEANING_TASKS = frozenset({'bathroom','kitchen','common','toilets','vacuum_deep','mop'})


def now():
    return datetime.now(TZ).isoformat(timespec='seconds')


def validate_instant(value):
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            raise ValueError('Fuseau horaire obligatoire')
        return parsed.isoformat(timespec='seconds')
    except (ValueError, TypeError) as exc:
        raise ValueError('Date attendue au format ISO avec fuseau, ex. 2026-12-20T14:00:00+01:00') from exc


def validate_member(name):
    if name is None:
        return
    cfg = ROOT / 'config' / 'members.json'
    data = json.loads(cfg.read_text(encoding='utf-8'))
    allowed = {m['name'] for m in data['members'] if m.get('active')}
    if name not in allowed:
        raise ValueError(f'Membre inconnu ou inactif : {name}')


def connect(path):
    if not path.is_file():
        raise FileNotFoundError(f'Base SQLite introuvable : {path}')
    conn = sqlite3.connect(path, timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys=ON')
    conn.execute('PRAGMA busy_timeout=5000')
    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    tours_lecture.rebrancher(conn)
    return conn


def init(conn):
    # Tables autonomes : aucune modification des anciennes tables du moteur.
    conn.executescript('''
    CREATE TABLE IF NOT EXISTS tm_tasks (
        id TEXT PRIMARY KEY,
        task_code TEXT NOT NULL,
        assigned_to TEXT,
        due_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
           CHECK(status IN ('pending','in_progress','completed','cancelled')),
        cleaning INTEGER NOT NULL CHECK(cleaning IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        completed_by TEXT,
        CHECK(task_code != ''),
        CHECK (status != 'completed' OR (completed_at IS NOT NULL AND completed_by IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS tm_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL REFERENCES tm_tasks(id),
        action TEXT NOT NULL CHECK(action IN ('created','started','completed','cancelled')),
        actor TEXT,
        happened_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tm_tasks_status_due ON tm_tasks(status, due_at);
    CREATE INDEX IF NOT EXISTS tm_events_task ON tm_events(task_id, id);
    ''')


def get_task(conn, task_id):
    row = conn.execute('SELECT * FROM tm_tasks WHERE id=?', (task_id,)).fetchone()
    if row is None:
        raise ValueError(f'Tâche introuvable : {task_id}')
    return row


def event_seen(conn, event_key):
    return conn.execute('SELECT task_id, action FROM tm_events WHERE event_key=?', (event_key,)).fetchone()


def refuser_apres_bascule(conn, commande):
    refus = tours_lecture.refus_apres_bascule(conn, commande)
    if refus:
        raise tours_lecture.BasculeFaite(refus)


def create(conn, code, assignee, due_at, task_id, event_key):
    refuser_apres_bascule(conn, 'task_manager create')
    if code not in TASK_KINDS:
        raise ValueError(f'Code tâche inconnu : {code}')
    validate_member(assignee)
    due_at = validate_instant(due_at)
    if not task_id or not event_key:
        raise ValueError('task-id et event-key obligatoires')
    stamp = now()
    with conn:
        existing = event_seen(conn, event_key)
        if existing:
            if existing['action'] == 'created' and existing['task_id'] == task_id:
                return get_task(conn, task_id), False
            raise ValueError('event-key déjà utilisée pour une autre opération')
        if conn.execute('SELECT 1 FROM tm_tasks WHERE id=?', (task_id,)).fetchone():
            raise ValueError('task-id déjà utilisée')
        conn.execute('''INSERT INTO tm_tasks
            (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)''',
            (task_id, code, assignee, due_at, int(code in CLEANING_TASKS), stamp, stamp))
        conn.execute('''INSERT INTO tm_events(event_key, task_id, action, actor, happened_at)
                        VALUES (?, ?, 'created', NULL, ?)''', (event_key, task_id, stamp))
    return get_task(conn, task_id), True


def transition(conn, task_id, action, actor, event_key):
    refuser_apres_bascule(conn, 'task_manager ' + str(action))
    if not event_key:
        raise ValueError('event-key obligatoire')
    validate_member(actor)
    if actor is None:
        raise ValueError('Acteur obligatoire')
    target = {'start':'in_progress','complete':'completed','cancel':'cancelled'}.get(action)
    if target is None:
        raise ValueError('Action inconnue')
    stamp = now()
    with conn:
        previous_event = event_seen(conn, event_key)
        if previous_event:
            expected_action = {'start':'started','complete':'completed','cancel':'cancelled'}[action]
            if previous_event['task_id'] == task_id and previous_event['action'] == expected_action:
                return get_task(conn, task_id), False
            raise ValueError('event-key déjà utilisée pour une autre opération')
        current = get_task(conn, task_id)
        allowed = {
            'pending': {'in_progress','completed','cancelled'},
            'in_progress': {'completed','cancelled'},
            'completed': set(),
            'cancelled': set(),
        }
        if target not in allowed[current['status']]:
            raise ValueError(f'Transition interdite : {current["status"]} -> {target}')
        if target == 'completed' and current['assigned_to'] is not None and actor != current['assigned_to']:
            raise ValueError('Exécutant différent du responsable : remplacement non activé')
        conn.execute('''UPDATE tm_tasks SET status=?, updated_at=?,
                       completed_at=?, completed_by=? WHERE id=?''',
                     (target, stamp, stamp if target == 'completed' else None,
                      actor if target == 'completed' else None, task_id))
        event_action = {'start':'started','complete':'completed','cancel':'cancelled'}[action]
        conn.execute('''INSERT INTO tm_events(event_key, task_id, action, actor, happened_at)
                        VALUES (?, ?, ?, ?, ?)''', (event_key, task_id, event_action, actor, stamp))
    return get_task(conn, task_id), True


def present(row):
    result = dict(row)
    result['task_name'] = TASK_KINDS[result['task_code']]
    result['status_label'] = {
        'pending':'À faire', 'in_progress':'En cours',
        'completed':'Terminé (vérifié)' if result['cleaning'] else 'Terminé',
        'cancelled':'Annulé',
    }[result['status']]
    return result


def main():
    parser = argparse.ArgumentParser(description='Gestionnaire autonome de tâches Housekeeper')
    parser.add_argument('--db', type=Path, default=DEFAULT_DB, help='Base SQLite (test isolé possible)')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('init')
    p = sub.add_parser('create')
    p.add_argument('task', choices=tuple(TASK_KINDS))
    p.add_argument('--member', required=False)
    p.add_argument('--due-at', help='ISO avec fuseau horaire')
    p.add_argument('--task-id', required=True, help='Identifiant stable métier')
    p.add_argument('--event-key', required=True, help='Identifiant unique de commande')
    p = sub.add_parser('list')
    p.add_argument('--status', choices=STATUSES)
    p = sub.add_parser('show')
    p.add_argument('task_id')
    p = sub.add_parser('events')
    p.add_argument('task_id')
    for cmd in ('start', 'complete', 'cancel'):
        p = sub.add_parser(cmd)
        p.add_argument('task_id')
        p.add_argument('--by', required=True, help='Membre effectuant l’action')
        p.add_argument('--event-key', required=True)
    args = parser.parse_args()
    try:
        conn = connect(args.db)
        try:
            # Après la bascule des tours : create, start, complete et cancel
            # écrivaient dans l'ancienne table tm_tasks, ils sont refusés ; init
            # n'a plus rien à créer (les anciennes tables existent déjà et sont
            # masquées par des vues sur cette connexion).
            if tours_lecture.bascule_active(conn):
                if args.command in ('create', 'start', 'complete', 'cancel'):
                    refuser_apres_bascule(conn, 'task_manager ' + args.command)
            else:
                init(conn)
            if args.command == 'init':
                print('Tables tm_tasks et tm_events prêtes. Anciennes tables inchangées.')
            elif args.command == 'create':
                row, created = create(conn, args.task, args.member, args.due_at, args.task_id, args.event_key)
                print(json.dumps({'created': created, 'task': present(row)}, ensure_ascii=False, indent=2))
            elif args.command in ('start', 'complete', 'cancel'):
                row, changed = transition(conn, args.task_id, args.command, args.by, args.event_key)
                print(json.dumps({'changed': changed, 'task': present(row)}, ensure_ascii=False, indent=2))
            elif args.command == 'show':
                print(json.dumps(present(get_task(conn, args.task_id)), ensure_ascii=False, indent=2))
            elif args.command == 'list':
                sql = 'SELECT * FROM tm_tasks'
                params = ()
                if args.status:
                    sql += ' WHERE status=?'
                    params = (args.status,)
                sql += ' ORDER BY (due_at IS NULL), due_at, created_at, id'
                print(json.dumps([present(r) for r in conn.execute(sql, params)], ensure_ascii=False, indent=2))
            elif args.command == 'events':
                get_task(conn, args.task_id)
                rows = conn.execute('SELECT event_key, action, actor, happened_at FROM tm_events WHERE task_id=? ORDER BY id', (args.task_id,))
                print(json.dumps([dict(r) for r in rows], ensure_ascii=False, indent=2))
        finally:
            conn.close()
    except (ValueError, FileNotFoundError, sqlite3.Error) as exc:
        print(f'Erreur : {exc}', file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
