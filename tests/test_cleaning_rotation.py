#!/usr/bin/env python3
"""
Housekeeper — tests de la rotation du grand ménage (phase 1).

unittest uniquement (Python 3.10+). Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -v

Toutes les écritures se font sur des bases temporaires
(tempfile). La vraie base n'est lue qu'en lecture seule, par
sqlite3 backup() vers un répertoire temporaire. Les essais de
l'ancien système des tours partent d'une copie de la sauvegarde
faite juste avant la bascule des tours.
Aucun envoi WhatsApp.
"""

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, timedelta
from itertools import permutations
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cleaning_rules as rules  # noqa: E402
import fonctions  # noqa: E402
import notification_manager  # noqa: E402
import scheduler  # noqa: E402
import task_manager  # noqa: E402


ADMIN = ENGINE / "cleaning_admin.py"
GENERATOR = ENGINE / "task_generator.py"
ORCHESTRATOR = ENGINE / "orchestrator.py"
SCHEDULER = ENGINE / "scheduler.py"
NOTIFIER = ENGINE / "notification_manager.py"

MEMBERS = ("Alex", "Bruno", "Chris")

TARGET = (
    "bathroom=Alex,toilets=Alex,"
    "kitchen=Bruno,vacuum_deep=Bruno,"
    "common=Chris,mop=Chris"
)

PHANTOM = {
    "bathroom": "Alex",
    "kitchen": "Bruno",
    "common": "Alex",
    "toilets": "Bruno",
    "vacuum_deep": "Chris",
    "mop": "Chris",
}

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")


# ============================================================
# OUTILS
# ============================================================

def fingerprint(path):
    """
    Empreinte des octets de la base et de son WAL non vide.

    Une connexion en lecture seule sur une base en mode WAL peut
    créer un -wal vide et un -shm (index de mémoire partagée) :
    ni l'un ni l'autre ne porte de donnée, ils sont ignorés.
    """

    h = hashlib.sha256()
    h.update(Path(path).read_bytes())

    wal = Path(str(path) + "-wal")

    if wal.exists() and wal.stat().st_size > 0:
        h.update(b"-wal")
        h.update(wal.read_bytes())

    return h.hexdigest()


def new_db(directory):
    path = Path(directory) / "test.sqlite"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    task_manager.init(conn)
    scheduler.prepare(conn)
    notification_manager.prepare(conn)
    conn.commit()
    conn.close()
    return path


def open_db(path):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def seed_phantom(path, codes=None):
    """Six tâches du 06/12 comme en production, et leurs rappels du 07/12."""

    conn = open_db(path)

    try:
        for code in codes or rules.CLEANING_TASKS:
            task_manager.create(
                conn,
                code,
                PHANTOM[code],
                "2026-12-12T12:00:00+01:00",
                f"cleaning:2026-12-06:{code}",
                f"generated:cleaning:2026-12-06:{code}",
            )

        scheduler.reconcile(conn, date(2026, 12, 6), "every2", True)
        scheduler.reconcile(conn, date(2026, 12, 7), "every2", True)
    finally:
        conn.close()


def snapshot_real_db(directory):
    dest = Path(directory) / "snapshot.sqlite"
    src = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
    dst = sqlite3.connect(dest)

    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    return dest


# Sauvegarde faite juste avant la bascule des tours. Après la
# bascule, les anciennes commandes qui écrivent les tours refusent : ce qui les
# essaie part de cet état figé. La sauvegarde n'est jamais ouverte par sqlite
# (même une lecture peut réécrire son -shm) : ses fichiers sont copiés et seule
# la copie est ouverte.
BEFORE_SWITCHOVER_DB = (
    ROOT / "backups" / "avant-bascule" / "housekeeper.sqlite"
)
NO_BEFORE_SWITCHOVER = "sauvegarde d'avant la bascule des tours absente"


def snapshot_before_switchover(directory):
    dest = Path(directory) / "snapshot.sqlite"

    for suffix in ("", "-wal"):
        source = Path(str(BEFORE_SWITCHOVER_DB) + suffix)

        if source.is_file():
            shutil.copyfile(source, str(dest) + suffix)

    return dest


def switch_off(copy, old_names):
    """
    Éteint, dans une COPIE, les interrupteurs désignés par leurs anciens noms :
    ob_switches et les fonctions de sw_fonctions qui les portent.
    """

    names = list(old_names)
    functions = [
        entry["nom"] for entry in fonctions.load_config()
        if set(entry["anciens"]) & set(names)
    ]
    conn = sqlite3.connect(copy)

    try:
        conn.execute(
            f"UPDATE ob_switches SET enabled = 0 WHERE name IN ({','.join('?' * len(names))})",
            names,
        )

        if fonctions.has_table(conn):
            conn.execute(
                f"UPDATE sw_fonctions SET allumee = 0 WHERE nom IN ({','.join('?' * len(functions))})",
                functions,
            )

        conn.commit()
    finally:
        conn.close()


def run(script, db, *args):
    return subprocess.run(
        [sys.executable, "-B", str(script), "--db", str(db), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        env=ENV,
        timeout=120,
    )


class Base(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = new_db(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- exécution

    def ok(self, script, *args, db=None):
        result = run(script, db or self.db, *args)
        self.assertEqual(
            result.returncode, 0,
            f"{script.name} {args} a échoué : {result.stderr}",
        )
        return json.loads(result.stdout)

    def refused(self, script, *args, db=None, contains=None):
        db = db or self.db
        before = fingerprint(db)
        result = run(script, db, *args)
        self.assertNotEqual(
            result.returncode, 0,
            f"{script.name} {args} aurait dû être refusé",
        )
        self.assertIn("Erreur", result.stderr)
        if contains:
            self.assertIn(contains, result.stderr)
        self.assertEqual(
            before, fingerprint(db),
            f"Base modifiée par un refus : {args}",
        )
        return result

    def admin(self, *args, db=None):
        return self.ok(ADMIN, *args, db=db)

    def admin_apply(self, command, key, reason="test", db=None):
        db = db or self.db
        before = fingerprint(db)
        preview = self.admin(*command, db=db)
        self.assertTrue(preview["dry_run"])
        self.assertEqual(before, fingerprint(db), "dry-run a écrit")
        return self.admin(
            *command,
            "--apply",
            "--confirm", preview["confirm_token"],
            "--operation-key", key,
            "--reason", reason,
            db=db,
        )

    def revert_apply(self, target_key, *extra, db=None):
        """revert : --operation-key désigne l'opération annulée."""
        db = db or self.db
        command = ["revert", "--operation-key", target_key, *extra]
        before = fingerprint(db)
        preview = self.admin(*command, db=db)
        self.assertEqual(before, fingerprint(db), "dry-run a écrit")
        return self.admin(
            *command, "--apply", "--confirm", preview["confirm_token"],
            "--reason", "test", db=db,
        )

    def migrate(self, db=None):
        return self.admin("migrate", "--apply", db=db)

    def freeze(self, target=TARGET, previous="none", key="freeze:test",
               pairing="vary", db=None):
        command = [
            "freeze-plan",
            "--base-sunday", "2026-12-13",
            "--previous-sunday", "2026-11-29",
            "--previous", previous,
            "--previous-source", "test",
            "--pairing", pairing,
        ]

        if target is not None:
            command += ["--target", target]

        return self.admin_apply(command, key, db=db)

    def cancel(self, key="cancel:test", db=None):
        return self.admin_apply(
            ["cancel-cycle", "--sunday", "2026-12-06"], key, db=db
        )

    def generate(self, sunday, apply=True, db=None):
        args = ["cleaning", "--sunday", sunday.isoformat()]
        if apply:
            args.append("--apply")
        return self.ok(GENERATOR, *args, db=db)

    def rows(self, sql, params=(), db=None):
        conn = open_db(db or self.db)
        try:
            return [dict(r) for r in conn.execute(sql, params)]
        finally:
            conn.close()


# ============================================================
# 1 à 5 : RÈGLES PURES
# ============================================================

class T01Classification(unittest.TestCase):

    def test_classification_matches_other_sources(self):
        self.assertEqual(rules.HEAVY_TASKS, ("bathroom", "kitchen", "common"))
        self.assertEqual(rules.LIGHT_TASKS, ("toilets", "vacuum_deep", "mop"))
        self.assertEqual(task_manager.CLEANING_TASKS, frozenset(rules.CLEANING_TASKS))
        self.assertEqual(scheduler.CLEANING, frozenset(rules.CLEANING_TASKS))

    @unittest.skipUnless(REAL_DB.is_file(), "instantané indisponible")
    def test_classification_matches_snapshot_tasks_size(self):
        with tempfile.TemporaryDirectory() as tmp:
            snap = snapshot_real_db(tmp)
            conn = sqlite3.connect(snap)
            try:
                sizes = dict(conn.execute(
                    "SELECT code, size FROM tasks WHERE size IN ('heavy', 'light')"
                ))
            finally:
                conn.close()

        self.assertEqual(
            {c for c, s in sizes.items() if s == "heavy"},
            set(rules.HEAVY_TASKS),
        )
        self.assertEqual(
            {c for c, s in sizes.items() if s == "light"},
            set(rules.LIGHT_TASKS),
        )


class T02GridAndConstants(unittest.TestCase):

    def test_constants(self):
        self.assertEqual(rules.CLEANING_ANCHOR, date(2026, 11, 29))
        self.assertEqual(rules.CLEANING_ANCHOR.weekday(), 6)
        self.assertEqual(rules.CLEANING_INTERVAL_DAYS, 14)

    def test_import_checks_refuse_bad_constants(self):
        with self.assertRaises(ValueError):
            rules.check_constants(anchor=date(2026, 11, 28))
        with self.assertRaises(ValueError):
            rules.check_constants(interval=10)
        with self.assertRaises(ValueError):
            rules.check_constants(heavy=("bathroom", "bathroom", "common"))
        with self.assertRaises(ValueError):
            rules.check_constants(light=("toilets", "common", "mop"))
        with self.assertRaises(ValueError):
            rules.check_constants(heavy=("bathroom", "kitchen"))
        rules.check_constants(anchor=date(2027, 1, 3), interval=7)

    def test_grid(self):
        on = [date(2026, 11, 29), date(2026, 12, 13), date(2026, 12, 27),
              date(2027, 1, 10)]
        off = [date(2026, 12, 6), date(2026, 12, 20), date(2026, 12, 14),
               date(2026, 11, 15)]
        for day in on:
            self.assertTrue(rules.is_on_grid(day), day)
        for day in off:
            self.assertFalse(rules.is_on_grid(day), day)
        self.assertTrue(rules.is_aligned(date(2026, 11, 15)))
        self.assertFalse(rules.is_aligned(date(2026, 12, 6)))
        self.assertEqual(rules.cycle_index(date(2026, 12, 13)), 1)
        with self.assertRaises(ValueError):
            rules.cycle_index(date(2026, 12, 6))
        self.assertEqual(
            rules.next_sundays(date(2026, 12, 8), 3),
            [date(2026, 12, 13), date(2026, 12, 27), date(2027, 1, 10)],
        )


class T03ThirtySixStarts(unittest.TestCase):

    def check_plan(self, start, pairing):
        plan = rules.build_plan(start, MEMBERS, pairing)
        self.assertEqual(plan[0], {c: start[c] for c in rules.CLEANING_TASKS})

        # 1 grosse + 1 petite par personne et par créneau.
        for allocation in plan:
            per = rules.validate_allocation(allocation, MEMBERS)
            for member in MEMBERS:
                self.assertIn(per[member]["heavy"], rules.HEAVY_TASKS)
                self.assertIn(per[member]["light"], rules.LIGHT_TASKS)

        # Chaque tâche une fois par personne sur trois créneaux.
        for member in MEMBERS:
            done = sorted(
                code for allocation in plan
                for code, owner in allocation.items() if owner == member
            )
            self.assertEqual(done, sorted(rules.CLEANING_TASKS))

        # Jamais la même tâche d'un créneau au suivant, y compris 2 -> 0.
        for k in range(3):
            current, following = plan[k], plan[(k + 1) % 3]
            for code in rules.CLEANING_TASKS:
                self.assertNotEqual(current[code], following[code])

        # Décalage : grosses +k, petites +s·k.
        s = rules.light_step(start, MEMBERS, pairing)
        self.assertIn(s, (1, 2))
        first = rules.couples(start)
        for k in range(3):
            pairs = rules.couples(plan[k])
            for member, (heavy, light) in first.items():
                h = rules.HEAVY_TASKS.index(heavy)
                l = rules.LIGHT_TASKS.index(light)
                self.assertEqual(
                    pairs[member],
                    (rules.HEAVY_TASKS[(h + k) % 3],
                     rules.LIGHT_TASKS[(l + s * k) % 3]),
                )

        couples = [
            pair for allocation in plan
            for pair in rules.couples(allocation).values()
        ]
        if pairing == "vary":
            self.assertEqual(len(set(couples)), 9)
        else:
            per_slot = [
                frozenset(rules.couples(a).values()) for a in plan
            ]
            self.assertEqual(len(set(per_slot)), 1)
            self.assertEqual(len(set(couples)), 3)
        return s

    def test_all_36_starts_both_pairings(self):
        starts = rules.all_allocations(MEMBERS)
        self.assertEqual(len(starts), 36)
        self.assertEqual(
            len({tuple(sorted(a.items())) for a in starts}), 36
        )
        fixed_s1 = 0
        for start in starts:
            for pairing in ("vary", "fixed"):
                with self.subTest(start=start, pairing=pairing):
                    s = self.check_plan(start, pairing)
                    if pairing == "fixed" and s == 1:
                        fixed_s1 += 1
        # s = 1 ne garde les couples fixes que pour la moitié des départs.
        self.assertEqual(fixed_s1, 18)

    def test_complete_previous_shift_is_consistent(self):
        for previous in rules.all_allocations(MEMBERS):
            for pairing in ("vary", "fixed"):
                base = rules.next_after(previous, MEMBERS, pairing)
                rules.check_no_repeat(previous, base)
                plan = rules.build_plan(base, MEMBERS, pairing)
                self.assertEqual(plan[2], previous)


class T04Candidates(unittest.TestCase):

    def brute_force(self, previous):
        result = []
        for heavies in permutations(MEMBERS):
            for lights in permutations(MEMBERS):
                a = dict(zip(rules.HEAVY_TASKS, heavies))
                a.update(zip(rules.LIGHT_TASKS, lights))
                if all(a[c] != m for c, m in previous.items()):
                    result.append(a)
        return result

    def test_partial_previous_gives_exactly_12(self):
        previous = rules.parse_allocation(
            "common=Alex,vacuum_deep=Chris,mop=Bruno"
        )
        found = rules.candidates(previous, MEMBERS)
        self.assertEqual(len(found), 12)
        self.assertEqual(
            sorted(tuple(sorted(a.items())) for a in found),
            sorted(tuple(sorted(a.items())) for a in self.brute_force(previous)),
        )
        for a in found:
            rules.validate_allocation(a, MEMBERS)
            self.assertNotEqual(a["common"], "Alex")
            self.assertNotEqual(a["vacuum_deep"], "Chris")
            self.assertNotEqual(a["mop"], "Bruno")

    def test_unknown_previous_gives_36_and_complete_gives_4(self):
        self.assertEqual(rules.parse_allocation("none"), {})
        self.assertEqual(len(rules.candidates({}, MEMBERS)), 36)
        complete = rules.parse_allocation(TARGET)
        self.assertEqual(len(rules.candidates(complete, MEMBERS)), 4)

    def test_invalid_allocations(self):
        with self.assertRaises(ValueError):
            rules.validate_allocation(
                rules.parse_allocation("bathroom=Alex,kitchen=Alex"),
                MEMBERS, partial=True,
            )
        with self.assertRaises(ValueError):
            rules.parse_allocation("sink=Alex")
        with self.assertRaises(ValueError):
            rules.validate_allocation({"bathroom": "Zoé"}, MEMBERS, partial=True)
        with self.assertRaises(ValueError):
            rules.validate_allocation({"bathroom": "Alex"}, MEMBERS)
        with self.assertRaises(ValueError):
            rules.check_no_repeat({"mop": "Chris"}, rules.parse_allocation(TARGET))


class T05Cadences(unittest.TestCase):

    def test_parametrised_grids(self):
        cases = [
            (date(2026, 11, 29), 14),
            (date(2026, 11, 29), 7),
            (date(2027, 1, 3), 14),
            (date(2027, 1, 3), 7),
        ]
        for anchor, interval in cases:
            with self.subTest(anchor=anchor, interval=interval):
                rules.check_constants(anchor=anchor, interval=interval)
                sundays = rules.next_sundays(anchor, 8, anchor, interval)
                for i, sunday in enumerate(sundays):
                    self.assertTrue(rules.is_on_grid(sunday, anchor, interval))
                    self.assertEqual(
                        rules.cycle_index(sunday, anchor, interval), i
                    )
                    if i >= 1:
                        self.assertEqual(
                            rules.plan_slot(sunday, sundays[1], anchor, interval),
                            (i - 1) % 3,
                        )
                    due = rules.due_for(sunday)
                    self.assertEqual(
                        date.fromisoformat(due[:10]).weekday(), 5
                    )
                    self.assertTrue(due[10:].startswith("T12:00:00+0"))
                off = anchor + timedelta(days=interval // 2 or 1)
                self.assertFalse(rules.is_on_grid(off, anchor, interval))
                with self.assertRaises(ValueError):
                    rules.plan_slot(sundays[0], sundays[1], anchor, interval)

    def test_due_for_offsets(self):
        self.assertEqual(rules.due_for(date(2027, 3, 21)), "2027-03-27T12:00:00+01:00")
        self.assertEqual(rules.due_for(date(2027, 4, 4)), "2027-04-10T12:00:00+02:00")
        with self.assertRaises(ValueError):
            rules.due_for(date(2026, 12, 14))


# ============================================================
# 6 à 11 : BASES TEMPORAIRES
# ============================================================

class T06NineCycles(Base):

    def test_nine_cycles_from_13_12(self):
        # Cycles 13/12, 27/12 et 10/01 : créneaux du plan figé (inchangés).
        # Cycles du 24/01 au 04/04 : répartitions figées par freeze-variants
        # (cleaning_variants.py) puis lues par le générateur de tâches.
        self.migrate()
        self.freeze()

        sundays = rules.next_sundays(date(2026, 12, 13), 9)
        self.assertEqual(sundays[0], date(2026, 12, 13))
        self.assertEqual(sundays[-1], date(2027, 4, 4))

        self.admin_apply(
            ["freeze-variants", "--from", "2027-01-24", "--count", "6"],
            "freeze-variants:2027-01-24",
        )

        expected_due = [
            "2026-12-19T12:00:00+01:00",
            "2027-01-02T12:00:00+01:00",
            "2027-01-16T12:00:00+01:00",
            "2027-01-30T12:00:00+01:00",
            "2027-02-13T12:00:00+01:00",
            "2027-02-27T12:00:00+01:00",
            "2027-03-13T12:00:00+01:00",
            "2027-03-27T12:00:00+01:00",
            "2027-04-10T12:00:00+02:00",
        ]

        for k, sunday in enumerate(sundays):
            result = self.generate(sunday)
            if sunday < date(2027, 1, 24):
                self.assertEqual(result["plan_slot"], k)
                self.assertEqual(result["allocation_source"], "plan")
            else:
                self.assertIsNone(result["plan_slot"])
                self.assertEqual(result["allocation_source"], "variants")
            self.assertEqual(result["cycle_index"], k + 1)
            self.assertTrue(all(t["state"] == "missing" for t in result["tasks"]))

        tasks = self.rows(
            "SELECT * FROM tm_tasks WHERE id LIKE 'cleaning:%' ORDER BY due_at, id"
        )
        self.assertEqual(len(tasks), 54)
        self.assertEqual(sorted({t["due_at"] for t in tasks}), expected_due)

        for t in tasks:
            sunday = date.fromisoformat(t["id"].split(":")[1])
            self.assertEqual(t["due_at"], rules.due_for(sunday))
            self.assertEqual(date.fromisoformat(t["due_at"][:10]).weekday(), 5)
            self.assertEqual(t["status"], "pending")
            self.assertEqual(t["cleaning"], 1)

        counts = {}
        for t in tasks:
            key = (t["assigned_to"], t["task_code"])
            counts[key] = counts.get(key, 0) + 1
        for member in MEMBERS:
            for code in rules.CLEANING_TASKS:
                self.assertEqual(counts.get((member, code)), 3, (member, code))

        # Jamais la même tâche deux cycles de suite.
        by_cycle = {}
        for t in tasks:
            by_cycle.setdefault(t["id"].split(":")[1], {})[t["task_code"]] = t["assigned_to"]
        ordered = [by_cycle[s.isoformat()] for s in sundays]
        for a, b in zip(ordered, ordered[1:]):
            for code in rules.CLEANING_TASKS:
                self.assertNotEqual(a[code], b[code])

        audit = self.rows("SELECT * FROM tg_assignment_audit")
        self.assertEqual(len(audit), 54)
        for row in audit:
            sunday = date.fromisoformat(row["task_id"].split(":")[1])
            self.assertEqual(row["cycle"], rules.cycle_index(sunday))

        # Premier cycle conforme à la répartition validée.
        self.assertEqual(ordered[0], rules.parse_allocation(TARGET))


class T07IdempotenceAndDryRun(Base):

    def test_dry_runs_never_write_and_reruns_are_noops(self):
        seed_phantom(self.db)

        fp = fingerprint(self.db)
        self.admin("migrate")
        self.admin("cancel-cycle", "--sunday", "2026-12-06")
        self.admin("show-plan")
        self.assertEqual(fp, fingerprint(self.db))

        self.migrate()
        fp = fingerprint(self.db)
        again = self.migrate()
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(fp, fingerprint(self.db))

        first = self.cancel(key="cancel-cycle:2026-12-06")
        self.assertEqual(first["changes_logged"], 18)
        fp = fingerprint(self.db)
        preview = self.admin("cancel-cycle", "--sunday", "2026-12-06",
                             "--operation-key", "cancel-cycle:2026-12-06")
        self.assertTrue(preview["already_applied"])
        second = self.admin(
            "cancel-cycle", "--sunday", "2026-12-06", "--apply",
            "--confirm", "x", "--operation-key", "cancel-cycle:2026-12-06",
            "--reason", "test",
        )
        self.assertTrue(second["already_applied"])
        self.assertEqual(fp, fingerprint(self.db))

        # Nouvelle clé, tout déjà annulé : rien à faire, aucune écriture.
        nothing = self.cancel(key="cancel:other")
        self.assertTrue(nothing["nothing_to_do"])
        self.assertEqual(fp, fingerprint(self.db))

        self.freeze(key="freeze-plan:2026-12-13")
        fp = fingerprint(self.db)
        self.admin("show-plan")
        self.generate(date(2026, 12, 13), apply=False)
        self.assertEqual(fp, fingerprint(self.db))
        twice = self.admin(
            "freeze-plan", "--base-sunday", "2026-12-13",
            "--previous-sunday", "2026-11-29", "--previous", "none",
            "--previous-source", "test", "--pairing", "vary",
            "--target", TARGET, "--apply", "--confirm", "x",
            "--operation-key", "freeze-plan:2026-12-13", "--reason", "test",
        )
        self.assertTrue(twice["already_applied"])
        self.assertEqual(fp, fingerprint(self.db))

        self.generate(date(2026, 12, 13))
        tasks = self.rows("SELECT * FROM tm_tasks ORDER BY id")
        events = self.rows("SELECT * FROM tm_events ORDER BY id")
        rerun = self.generate(date(2026, 12, 13))
        self.assertTrue(all(t["state"] == "already_assigned" for t in rerun["tasks"]))
        self.assertEqual(tasks, self.rows("SELECT * FROM tm_tasks ORDER BY id"))
        self.assertEqual(events, self.rows("SELECT * FROM tm_events ORDER BY id"))


class T08ManualAssignmentConflict(Base):

    def test_conflicting_manual_assignment_is_refused(self):
        self.migrate()
        self.freeze()

        conn = open_db(self.db)
        try:
            task_manager.create(
                conn, "bathroom", "Bruno", "2026-12-19T12:00:00+01:00",
                "cleaning:2026-12-13:bathroom", "manual:1",
            )
            task_manager.create(
                conn, "mop", None, "2026-12-19T12:00:00+01:00",
                "cleaning:2026-12-13:mop", "manual:2",
            )
        finally:
            conn.close()

        for extra in ((), ("--apply",)):
            self.refused(
                GENERATOR, "cleaning", "--sunday", "2026-12-13", *extra,
                contains="Attribution préexistante différente",
            )

        self.assertEqual(
            len(self.rows("SELECT id FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-13:%'")),
            2,
        )

        # Attribution manuelle conforme + tâche non attribuée : acceptées.
        conn = open_db(self.db)
        try:
            with conn:
                conn.execute(
                    "UPDATE tm_tasks SET assigned_to='Alex' "
                    "WHERE id='cleaning:2026-12-13:bathroom'"
                )
        finally:
            conn.close()

        result = self.generate(date(2026, 12, 13))
        states = {t["task_code"]: t["state"] for t in result["tasks"]}
        self.assertEqual(states["bathroom"], "already_assigned")
        self.assertEqual(states["mop"], "needs_assignment")
        mop = self.rows("SELECT assigned_to FROM tm_tasks WHERE id='cleaning:2026-12-13:mop'")
        self.assertEqual(mop[0]["assigned_to"], "Chris")


class T09Refusals(Base):

    def fresh(self, **seed):
        tmp = tempfile.mkdtemp(dir=self.tmp.name)
        path = new_db(tmp)
        if seed.get("phantom", True):
            seed_phantom(path, seed.get("codes"))
        if seed.get("migrate", True):
            self.migrate(db=path)
        return path

    def test_cancel_cycle_refusals(self):
        db = self.fresh()
        for sunday in ("2026-12-13", "2026-11-29", "2026-11-15"):
            self.refused(ADMIN, "cancel-cycle", "--sunday", sunday, db=db,
                         contains="grille réelle")
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-07", db=db,
                     contains="dimanche")

        # Apply sans jeton, mauvais jeton, sans clé, sans motif.
        args = ("cancel-cycle", "--sunday", "2026-12-06", "--apply")
        self.refused(ADMIN, *args, "--operation-key", "k", "--reason", "r",
                     db=db, contains="--confirm")
        self.refused(ADMIN, *args, "--confirm", "0" * 64, "--operation-key", "k",
                     "--reason", "r", db=db, contains="Jeton")
        token = self.admin("cancel-cycle", "--sunday", "2026-12-06", db=db)["confirm_token"]
        self.refused(ADMIN, *args, "--confirm", token, "--reason", "r", db=db,
                     contains="--operation-key")
        self.refused(ADMIN, *args, "--confirm", token, "--operation-key", "k",
                     db=db, contains="--reason")

        # Jeton périmé : l'état a changé entre dry-run et apply.
        conn = open_db(db)
        with conn:
            conn.execute(
                "UPDATE tm_tasks SET updated_at='2026-12-08T15:00:00+01:00' "
                "WHERE id='cleaning:2026-12-06:mop'"
            )
        conn.close()
        self.refused(ADMIN, *args, "--confirm", token, "--operation-key", "k",
                     "--reason", "r", db=db, contains="Jeton")

        # Cycle incomplet.
        db5 = self.fresh(codes=rules.CLEANING_TASKS[:5])
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06", db=db5,
                     contains="exactement les 6")

        # Tâche terminée.
        dbc = self.fresh()
        conn = open_db(dbc)
        task_manager.transition(conn, "cleaning:2026-12-06:bathroom",
                                "complete", "Alex", "done:1")
        conn.close()
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06", db=dbc,
                     contains="terminée")

        # Message préparé lié à une action du cycle.
        for status in ("queued", "sent"):
            dbo = self.fresh()
            conn = open_db(dbo)
            key = self.rows(
                "SELECT action_key FROM sch_daily_actions "
                "WHERE action_kind='cleaning_reminder' LIMIT 1", db=dbo,
            )[0]["action_key"]
            with conn:
                conn.execute(
                    "INSERT INTO nm_outbox (notification_key, action_key, "
                    "action_day, destination, body, status, created_at) "
                    "VALUES (?, ?, '2026-12-07', 'self', 'x', ?, 'now')",
                    ("action:" + key, key, status),
                )
            conn.close()
            self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06",
                         db=dbo, contains="Message")

        # Apply avant migrate.
        dbm = self.fresh(migrate=False)
        token = self.admin("cancel-cycle", "--sunday", "2026-12-06", db=dbm)["confirm_token"]
        self.refused(ADMIN, *args, "--confirm", token, "--operation-key", "k",
                     "--reason", "r", db=dbm, contains="migrate")

    def freeze_args(self, **over):
        values = {
            "--base-sunday": "2026-12-13",
            "--previous-sunday": "2026-11-29",
            "--previous": "none",
            "--previous-source": "test",
            "--target": TARGET,
        }
        values.update(over)
        args = ["freeze-plan"]
        for k, v in values.items():
            if v is not None:
                args += [k, v]
        return args

    def test_freeze_plan_refusals(self):
        db = self.fresh(phantom=False)

        self.refused(ADMIN, *self.freeze_args(**{"--base-sunday": "2026-12-20"}),
                     db=db, contains="hors grille")
        self.refused(ADMIN, *self.freeze_args(**{"--previous-sunday": "2026-12-06"}),
                     db=db, contains="cycle précédent")
        self.refused(ADMIN, *self.freeze_args(**{"--target": TARGET.replace("Chris", "Zoé")}),
                     db=db, contains="Membre inconnu")
        self.refused(ADMIN, *self.freeze_args(**{"--target": "bathroom=Alex,kitchen=Alex,common=Bruno,toilets=Chris,vacuum_deep=Bruno,mop=Chris"}),
                     db=db, contains="deux grosses")
        self.refused(ADMIN, *self.freeze_args(**{"--target": "bathroom=Alex"}),
                     db=db, contains="incomplète")
        self.refused(ADMIN, *self.freeze_args(**{"--previous": "bathroom=Alex", "--previous-sunday": "2026-11-29"}),
                     db=db, contains="deux cycles de suite")

        # Cycle précédent inconnu sans cible : 36 répartitions listées.
        result = self.refused(ADMIN, *self.freeze_args(**{"--target": None}),
                              db=db, contains="--target obligatoire")
        listing = json.loads(result.stdout)
        self.assertEqual(listing["candidates_count"], 36)
        self.assertEqual([c["number"] for c in listing["candidates"]], list(range(1, 37)))

        # Cycle précédent partiel sans cible : 12 répartitions listées.
        result = self.refused(
            ADMIN,
            *self.freeze_args(**{
                "--target": None,
                "--previous": "common=Alex,vacuum_deep=Chris,mop=Bruno",
            }),
            db=db, contains="--target obligatoire",
        )
        listing = json.loads(result.stdout)
        self.assertEqual(listing["candidates_count"], 12)
        for candidate in listing["candidates"]:
            self.assertEqual(
                [c["sunday"] for c in candidate["calendar"]],
                ["2026-12-13", "2026-12-27", "2027-01-10"],
            )

        # --previous-source obligatoire (refus argparse).
        before = fingerprint(db)
        res = run(ADMIN, db, *self.freeze_args(**{"--previous-source": None}))
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(before, fingerprint(db))

        # Membres différents du roster figé.
        dbr = self.fresh(phantom=False)
        conn = open_db(dbr)
        with conn:
            conn.execute(
                "CREATE TABLE tg_rotation_roster (position INTEGER PRIMARY KEY, "
                "member_name TEXT NOT NULL UNIQUE, frozen_at TEXT NOT NULL)"
            )
            for i, name in enumerate(("Alex", "Bruno", "Zoé")):
                conn.execute("INSERT INTO tg_rotation_roster VALUES (?, ?, 'x')", (i, name))
        conn.close()
        self.refused(ADMIN, *self.freeze_args(), db=dbr, contains="roster")

        # Tâches déjà générées à partir de la base.
        dbt = self.fresh(phantom=False)
        conn = open_db(dbt)
        task_manager.create(conn, "mop", "Alex", "2026-12-26T12:00:00+01:00",
                            "cleaning:2026-12-20:mop", "manual:x")
        conn.close()
        self.refused(ADMIN, *self.freeze_args(), db=dbt, contains="déjà générées")

        # Plan existant.
        self.freeze(db=db, key="freeze:1")
        self.refused(ADMIN, *self.freeze_args(), db=db, contains="existe déjà")

        # Même clé, autre contenu.
        db2 = self.fresh()
        self.freeze(db=db2, key="shared-key")
        token = self.admin("cancel-cycle", "--sunday", "2026-12-06", db=db2)["confirm_token"]
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06", "--apply",
                     "--confirm", token, "--operation-key", "shared-key",
                     "--reason", "test", db=db2, contains="déjà utilisée")
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06",
                     "--operation-key", "shared-key", db=db2,
                     contains="déjà utilisée")

    def test_generator_refusals(self):
        db = self.fresh(phantom=False)
        for extra in ((), ("--apply",)):
            self.refused(GENERATOR, "cleaning", "--sunday", "2026-12-13", *extra,
                         db=db, contains="Plan de rotation absent")
        self.freeze(db=db)
        for sunday, text in (
            ("2026-12-06", "pas un dimanche de grand ménage"),
            ("2026-12-20", "pas un dimanche de grand ménage"),
            ("2026-12-14", "dimanche"),
            ("2026-11-29", "antérieur au plan"),
        ):
            for extra in ((), ("--apply",)):
                self.refused(GENERATOR, "cleaning", "--sunday", sunday, *extra,
                             db=db, contains=text)

        conn = open_db(db)
        with conn:
            conn.execute("UPDATE tg_rotation_meta SET anchor_sunday='2026-12-06'")
        conn.close()
        for extra in ((), ("--apply",)):
            self.refused(GENERATOR, "cleaning", "--sunday", "2026-12-13", *extra,
                         db=db, contains="incohérent")

        conn = open_db(db)
        with conn:
            conn.execute("UPDATE tg_rotation_meta SET anchor_sunday='2026-11-29', "
                         "heavy_codes='[\"bathroom\",\"kitchen\",\"vacuum_deep\"]'")
        conn.close()
        self.refused(GENERATOR, "cleaning", "--sunday", "2026-12-13", "--apply",
                     db=db, contains="incohérent")


class T10Atomicity(Base):

    def test_failure_midway_rolls_back_everything(self):
        seed_phantom(self.db)
        self.migrate()

        # Un événement occupe déjà la clé du 3e tâche traitée (kitchen) :
        # l'insertion échoue après deux tâches déjà annulées.
        conn = open_db(self.db)
        with conn:
            conn.execute(
                "INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) "
                "VALUES ('admin-cancel:atomic:cleaning:2026-12-06:kitchen', "
                "'cleaning:2026-12-06:kitchen', 'started', NULL, 'x')"
            )
        conn.close()

        token = self.admin("cancel-cycle", "--sunday", "2026-12-06")["confirm_token"]
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06", "--apply",
                     "--confirm", token, "--operation-key", "atomic",
                     "--reason", "test")

        statuses = {r["status"] for r in self.rows(
            "SELECT status FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-06:%'")}
        self.assertEqual(statuses, {"pending"})
        self.assertEqual(self.rows("SELECT * FROM tg_admin_ops"), [])
        self.assertEqual(self.rows("SELECT * FROM tg_admin_changes"), [])
        self.assertEqual(
            {r["status"] for r in self.rows(
                "SELECT status FROM sch_daily_actions WHERE action_kind='cleaning_reminder'")},
            {"pending"},
        )


class T11Revert(Base):

    def test_revert_cancel_cycle(self):
        seed_phantom(self.db)
        self.migrate()
        self.cancel(key="c1")

        # Revert avec aujourd'hui = 07/12 : les rappels du 07/12 reviennent.
        result = self.revert_apply("c1", "--today", "2026-12-07")
        self.assertEqual(result["operation_key"], "revert:c1")
        tasks = self.rows("SELECT status FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-06:%'")
        self.assertEqual({t["status"] for t in tasks}, {"pending"})
        self.assertEqual(
            {r["status"] for r in self.rows(
                "SELECT status FROM sch_daily_actions WHERE action_kind='cleaning_reminder'")},
            {"pending"},
        )
        events = self.rows("SELECT * FROM tm_events WHERE action='cancelled'")
        self.assertEqual(len(events), 6)
        op = self.rows("SELECT reverted_by FROM tg_admin_ops WHERE operation_key='c1'")
        self.assertEqual(op[0]["reverted_by"], "revert:c1")

        fp = fingerprint(self.db)
        again = self.admin("revert", "--operation-key", "c1", "--apply",
                           "--confirm", "x", "--reason", "test")
        self.assertTrue(again["already_applied"])
        self.assertEqual(fp, fingerprint(self.db))

        # Même clé d'annulation réutilisée après revert : refus.
        token = self.admin("cancel-cycle", "--sunday", "2026-12-06")["confirm_token"]
        self.refused(ADMIN, "cancel-cycle", "--sunday", "2026-12-06", "--apply",
                     "--confirm", token, "--operation-key", "c1", "--reason", "test",
                     contains="annulée")

        # Nouvelle annulation, revert avec aujourd'hui = 08/12 :
        # les rappels du 07/12 (passés) restent annulés.
        self.cancel(key="c2")
        preview = self.admin("revert", "--operation-key", "c2", "--today", "2026-12-08")
        self.assertEqual(preview["preview"]["actions_to_restore"], [])
        self.assertEqual(len(preview["preview"]["actions_left_cancelled_past_day"]), 6)
        self.admin("revert", "--operation-key", "c2", "--today", "2026-12-08",
                   "--apply", "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual(
            {r["status"] for r in self.rows(
                "SELECT status FROM sch_daily_actions WHERE action_kind='cleaning_reminder'")},
            {"cancelled"},
        )

    def test_revert_refused_when_state_evolved(self):
        seed_phantom(self.db)
        self.migrate()
        self.cancel(key="c1")
        conn = open_db(self.db)
        with conn:
            conn.execute(
                "UPDATE tm_tasks SET updated_at='2026-12-09T10:00:00+01:00' "
                "WHERE id='cleaning:2026-12-06:mop'"
            )
        conn.close()
        self.refused(ADMIN, "revert", "--operation-key", "c1", contains="évolué")
        self.refused(ADMIN, "revert", "--operation-key", "inconnue", contains="inconnue")

    def test_revert_freeze_plan(self):
        self.migrate()
        self.freeze(key="f1")
        result = self.revert_apply("f1")
        self.assertEqual(result["preview"]["reverted_kind"], "freeze_plan")
        self.assertEqual(self.rows("SELECT * FROM tg_rotation_plan"), [])
        self.assertEqual(self.rows("SELECT * FROM tg_rotation_meta"), [])

        # Nouveau plan, tâches générées : revert refusé.
        self.freeze(key="f2")
        self.generate(date(2026, 12, 13))
        self.refused(ADMIN, "revert", "--operation-key", "f2", contains="générées")
        self.assertEqual(len(self.rows("SELECT * FROM tg_rotation_plan")), 9)


# ============================================================
# 12 : BOUT EN BOUT SUR INSTANTANÉ
# ============================================================

# Tables de répartition que les commandes de ce test peuvent écrire (gel du
# plan, annulation de cycle, migration) : leur contenu doit être le même dans
# la vraie base à la fin qu'au moment de la copie.
GUARDED_TABLES = (
    "tg_rotation_plan", "tg_rotation_meta", "tg_cycle_allocations",
    "tg_admin_ops", "tg_admin_changes",
)


def guarded_content(path):
    """Empreinte du contenu des tables surveillées, lue en une seule
    transaction en lecture seule (base vivante ou copie)."""

    conn = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    digest = hashlib.sha256()

    try:
        conn.execute("BEGIN")

        for table in GUARDED_TABLES:
            present = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                (table,),
            ).fetchone()
            digest.update(table.encode())

            if present:
                digest.update(json.dumps(
                    conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall(),
                    default=str).encode())

        conn.execute("ROLLBACK")
    finally:
        conn.close()

    return digest.hexdigest()


@unittest.skipUnless(REAL_DB.is_file(), "instantané indisponible")
@unittest.skipUnless(BEFORE_SWITCHOVER_DB.is_file(), NO_BEFORE_SWITCHOVER)
class T12EndToEndSnapshot(Base):
    """Une seule copie de la base d'avant la bascule des tours, faite au début ;
    toutes les commandes du test reçoivent cette copie.

    La production écrit dans la vraie base pendant le test (messages,
    livraisons, journal) : comparer les octets de la vraie base à la fin donnait
    des échecs sans rapport avec le test. Ce que le test garantit reste vérifié :
    la copie est un fichier à part (jamais la vraie base) et le contenu des
    tables que ses commandes peuvent écrire est le même dans la vraie base à la
    fin qu'au début (même correction que T07RealSnapshot de
    test_cleaning_variants.py).
    """

    def setUp(self):
        super().setUp()
        self.db = snapshot_before_switchover(self.tmp.name)
        self.assertFalse(os.path.samefile(self.db, REAL_DB))
        self.assertEqual(Path(self.db).resolve().parent, Path(self.tmp.name).resolve())
        self.forget_cycles_from("2026-12-13")
        self.guard_before = guarded_content(REAL_DB)

    def tearDown(self):
        self.assertEqual(
            self.guard_before, guarded_content(REAL_DB),
            "Les tables de répartition de la vraie base ont changé pendant le test",
        )
        super().tearDown()

    def forget_cycles_from(self, sunday):
        """
        Dans la copie seulement : retire les tâches des cycles à partir de ce
        dimanche, avec leurs rappels et leur historique. Le test génère lui-même
        le cycle du 13/12 et prépare les rappels du 14/12.
        """

        tasks = (
            "SELECT id FROM tm_tasks WHERE id LIKE 'cleaning:%' "
            f"AND substr(id, 10, 10) >= '{date.fromisoformat(sunday)}'"
        )
        conn = open_db(self.db)

        try:
            conn.execute(
                "DELETE FROM nm_outbox WHERE action_key IN (SELECT action_key "
                f"FROM sch_daily_actions WHERE task_id IN ({tasks}))"
            )

            for table in (
                "hk_completion_reversals", "hk_task_attestations",
                "hk_task_reassignments", "hk_task_replacements",
                "tg_assignment_audit", "tm_events", "sch_daily_actions",
            ):
                conn.execute(f"DELETE FROM {table} WHERE task_id IN ({tasks})")

            conn.execute(f"DELETE FROM tm_tasks WHERE id IN ({tasks})")
            conn.commit()
        finally:
            conn.close()

    def test_switchover_on_snapshot(self):
        self.migrate()
        applied = {r["operation_key"] for r in self.rows(
            "SELECT operation_key FROM tg_admin_ops")}
        production = {"cancel-cycle:2026-12-06", "freeze-plan:2026-12-13"}

        if production <= applied:
            # Phase 1 déjà appliquée en production (08/12) : on vérifie
            # l'état obtenu au lieu de rejouer les deux opérations.
            meta = self.rows("SELECT base_sunday FROM tg_rotation_meta WHERE id = 1")
            self.assertEqual(meta, [{"base_sunday": "2026-12-13"}])
        else:
            cancelled = self.cancel(key="cancel-cycle:2026-12-06")
            self.assertEqual(len(cancelled["preview"]["tasks_to_cancel"]), 6)
            frozen = self.freeze(key="freeze-plan:2026-12-13")
            self.assertEqual(frozen["changes_logged"], 10)

        for offset in range(5):
            day = date(2026, 12, 9) + timedelta(days=offset)
            result = self.ok(ORCHESTRATOR, "run-once", "--on", day.isoformat())
            self.assertEqual(result["mode"], "dry-run")
            if day == date(2026, 12, 13):
                self.assertEqual(result["generator"]["plan_slot"], 0)
                assigned = {t["task_code"]: t["assigned_to"]
                            for t in result["generator"]["tasks"]}
                self.assertEqual(assigned, rules.parse_allocation(TARGET))
            else:
                self.assertFalse(result["cleaning_week"])
                self.assertIsNone(result["generator"])

        result = self.ok(ORCHESTRATOR, "run-once", "--on", "2026-12-27")
        self.assertEqual(result["generator"]["plan_slot"], 1)

        # Le 06/12 n'est jamais régénéré.
        result = self.ok(ORCHESTRATOR, "run-once", "--on", "2026-12-06")
        self.assertIsNone(result["generator"])
        self.refused(GENERATOR, "cleaning", "--sunday", "2026-12-06", "--apply",
                     contains="pas un dimanche")
        phantom = self.rows("SELECT status FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-06:%'")
        self.assertEqual(len(phantom), 6)
        self.assertEqual({p["status"] for p in phantom}, {"cancelled"})

        # Scheduler réel (écriture sur la copie) : aucun rappel du 06/12.
        sched = self.ok(SCHEDULER, "run-once", "--on", "2026-12-09")
        self.assertEqual(sched["created"], 0)
        self.assertEqual(
            self.rows("SELECT * FROM sch_daily_actions WHERE action_day='2026-12-09'"),
            [],
        )

        # Génération réelle sur la copie puis préparation du 14/12.
        self.ok(ORCHESTRATOR, "run-once", "--on", "2026-12-13", "--apply")
        self.ok(ORCHESTRATOR, "run-once", "--on", "2026-12-14", "--apply")
        prepared = self.ok(NOTIFIER, "prepare", "--on", "2026-12-14", "--apply")
        self.assertEqual(prepared["possible"], 6)

        outbox = self.rows(
            "SELECT o.body, t.task_code, t.assigned_to FROM nm_outbox o "
            "JOIN sch_daily_actions a ON a.action_key = o.action_key "
            "JOIN tm_tasks t ON t.id = a.task_id "
            "WHERE o.action_day = '2026-12-14'"
        )
        expected = rules.parse_allocation(TARGET)
        self.assertEqual(len(outbox), 6)
        for row in outbox:
            self.assertEqual(row["assigned_to"], expected[row["task_code"]])
            self.assertIn(f"[Test privé pour {expected[row['task_code']]}]", row["body"])
            self.assertIn(notification_manager.TASK_NAMES[row["task_code"]], row["body"])
            self.assertIn("2026-12-19", row["body"])


if __name__ == "__main__":
    unittest.main()
