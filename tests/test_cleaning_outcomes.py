#!/usr/bin/env python3
"""
Housekeeper — C2, tâche non finie à l'échéance (engine/cleaning_outcomes.py).

- parité avec la jumelle JavaScript : mêmes cas, mêmes valeurs attendues
  (tests/fixtures/cleaning_outcome_cases.json) ;
- simulation jour par jour des cycles du 13/12, du 27/12 (échéance avancée au
  31/12) et du 10/01 : états, clôture de la fenêtre de déclaration ;
- lecture seule : aucune écriture, aucune instruction d'écriture dans le module ;
- section de scripts/hk_etat.py (totaux par cycle, jamais un prénom) ;
- copie de la vraie base faite une seule fois avec backup() : la vraie base
  n'est jamais ouverte autrement qu'en lecture seule pour cette copie.

Aucun envoi WhatsApp.
"""

import contextlib
import importlib.util
import io
import json
import re
import sqlite3
import sys
import tempfile
import unittest

from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
FIXTURES = ROOT / "tests" / "fixtures"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"

sys.dont_write_bytecode = True
sys.path.insert(0, str(ENGINE))

import cleaning_outcomes as outcomes  # noqa: E402

CASES = json.loads((FIXTURES / "cleaning_outcome_cases.json").read_text(encoding="utf-8"))

spec = importlib.util.spec_from_file_location("hk_etat_c2", ROOT / "scripts" / "hk_etat.py")
hk_etat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hk_etat)

SCHEMA = """
CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);
CREATE TABLE tm_tasks (
    id TEXT PRIMARY KEY, task_code TEXT NOT NULL, assigned_to TEXT, due_at TEXT,
    status TEXT NOT NULL, cleaning INTEGER NOT NULL, completed_at TEXT, completed_by TEXT
);
CREATE TABLE tg_cycle_overrides (
    cycle_sunday TEXT PRIMARY KEY, deadline_day TEXT NOT NULL, kind TEXT NOT NULL,
    operation_key TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE ob_switches (
    name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, operation_key TEXT, updated_at TEXT
);
"""


def make_db():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    return db


def add_task(db, sunday, saturday, code, member, status="pending", completed_at=None):
    db.execute(
        "INSERT INTO tm_tasks VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        (f"cleaning:{sunday}:{code}", code, member, f"{saturday}T12:00:00+01:00",
         status, completed_at, member if completed_at else None),
    )


def seed(db):
    """Les trois cycles du plan, comme les tests JavaScript."""

    first = ("2026-12-13", "2026-12-19")
    add_task(db, *first, "bathroom", "Alex")
    add_task(db, *first, "toilets", "Alex", "completed", "2026-12-21T10:00:00+01:00")
    add_task(db, *first, "kitchen", "Bruno", "completed", "2026-12-18T20:00:00+01:00")
    add_task(db, *first, "vacuum_deep", "Bruno")
    add_task(db, *first, "common", "Chris", "completed", "2026-12-19T19:00:00+01:00")
    add_task(db, *first, "mop", "Chris")

    second = ("2026-12-27", "2027-01-02")
    for code, member in (("kitchen", "Alex"), ("mop", "Alex"), ("common", "Bruno"),
                         ("toilets", "Bruno"), ("bathroom", "Chris"),
                         ("vacuum_deep", "Chris")):
        add_task(db, *second, code, member)

    third = ("2027-01-10", "2027-01-16")
    for code, member in (("common", "Alex"), ("vacuum_deep", "Alex"),
                         ("bathroom", "Bruno"), ("mop", "Bruno"),
                         ("kitchen", "Chris"), ("toilets", "Chris")):
        add_task(db, *third, code, member)

    db.execute(
        "INSERT INTO tg_cycle_overrides VALUES ('2026-12-27', '2026-12-31', 'holiday', 'k', 'x')"
    )


def dump(db):
    return json.dumps([
        (name, [tuple(r) for r in db.execute(f"SELECT * FROM {name} ORDER BY rowid")])
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    ])


def cycle_of(key, declarable, tasks):
    return {
        **CASES["cycles"][key],
        "declarable": declarable,
        "tasks": [{"task_code": code, **task} for code, task in tasks.items()],
    }


class ParityTests(unittest.TestCase):

    def test_cycles_declarables_comme_javascript(self):
        for item in CASES["declarable"]:
            cycles = [{**CASES["cycles"][k], "tasks": []} for k in item["cycles"]]
            current, previous = outcomes.declarable_cycles(cycles, item["today"])

            self.assertEqual(current["sunday"] if current else None, item["current"], item["name"])
            self.assertEqual(previous["sunday"] if previous else None, item["previous"], item["name"])

            opened = sorted(
                c["sunday"] for c in outcomes.annotate_declarable(cycles, item["today"])
                if c["declarable"]
            )
            self.assertEqual(
                opened, sorted(x for x in (item["current"], item["previous"]) if x), item["name"]
            )

    def test_etats_comme_javascript(self):
        self.assertGreaterEqual(len(CASES["outcomes"]), 25)

        for item in CASES["outcomes"]:
            cycle = cycle_of(item["cycle"], item["declarable"], item["tasks"])
            row = next(t for t in cycle["tasks"] if t["task_code"] == item["task"])

            self.assertEqual(
                outcomes.cleaning_outcome(row, cycle, item["today"]), item["expected"], item["name"]
            )

    def test_la_fixture_couvre_chaque_etat(self):
        seen = {c["expected"] for c in CASES["outcomes"] if c["expected"]}
        self.assertEqual(seen, set(outcomes.OUTCOMES))

    def test_dates_acceptees_en_objets_date(self):
        cycle = cycle_of("c1213", True, {"kitchen": {"status": "pending"}})
        row = cycle["tasks"][0]

        self.assertEqual(outcomes.cleaning_outcome(row, cycle, date(2026, 12, 20)), "en_retard")

    def test_arguments_non_modifies(self):
        cycle = cycle_of("c1213", True, {"mop": {"status": "pending"},
                                          "vacuum_deep": {"status": "pending"}})
        before = json.dumps(cycle, sort_keys=True)

        outcomes.cleaning_outcome(cycle["tasks"][0], cycle, "2026-12-16")
        outcomes.annotate_declarable([cycle], "2026-12-16")
        self.assertEqual(json.dumps(cycle, sort_keys=True), before)


class SimulationTests(unittest.TestCase):

    def setUp(self):
        self.db = make_db()
        seed(self.db)
        self.cycles = outcomes.load_cycles(self.db)

    def outcome(self, sunday, code, today):
        annotated = {c["sunday"]: c for c in outcomes.annotate_declarable(self.cycles, today)}
        cycle = annotated[sunday]
        task = next(t for t in cycle["tasks"] if t["task_code"] == code)

        return outcomes.cleaning_outcome(task, cycle, today)

    def days(self, first, last):
        day = date.fromisoformat(first)

        while day <= date.fromisoformat(last):
            yield day.isoformat()
            day += timedelta(days=1)

    def test_cycles_charges_avec_echeance_effective(self):
        self.assertEqual(
            [(c["sunday"], c["saturday"], c["deadline"]) for c in self.cycles],
            [("2026-12-13", "2026-12-19", "2026-12-19"),
             ("2026-12-27", "2027-01-02", "2026-12-31"),
             ("2027-01-10", "2027-01-16", "2027-01-16")],
        )

    def test_salle_de_bain_d_alex_jamais_faite(self):
        for today in self.days("2026-12-13", "2026-12-19"):
            self.assertEqual(self.outcome("2026-12-13", "bathroom", today), "a_faire", today)
        for today in self.days("2026-12-20", "2027-01-02"):
            self.assertEqual(self.outcome("2026-12-13", "bathroom", today), "en_retard", today)
        for today in self.days("2027-01-03", "2027-03-01"):
            self.assertEqual(self.outcome("2026-12-13", "bathroom", today), "non_faite_close", today)

    def test_cycle_de_fin_d_annee_en_retard_des_le_1er_janvier(self):
        for today in self.days("2026-12-27", "2026-12-31"):
            self.assertEqual(self.outcome("2026-12-27", "kitchen", today), "a_faire", today)
        # Les 01 et 02/01 sont « en cours » (samedi technique) mais passés.
        for today in self.days("2027-01-01", "2027-01-16"):
            self.assertEqual(self.outcome("2026-12-27", "kitchen", today), "en_retard", today)
        for today in self.days("2027-01-17", "2027-02-15"):
            self.assertEqual(self.outcome("2026-12-27", "kitchen", today), "non_faite_close", today)

    def test_toilettes_faites_le_21_12_en_retard_et_pour_toujours(self):
        for today in self.days("2026-12-21", "2027-03-01"):
            self.assertEqual(self.outcome("2026-12-13", "toilets", today), "faite_en_retard", today)

    def test_cuisine_faite_a_temps_pour_toujours(self):
        for today in self.days("2026-12-18", "2027-03-01"):
            self.assertEqual(self.outcome("2026-12-13", "kitchen", today), "faite_a_temps", today)

    def test_serpilliere_attend_l_aspirateur_puis_prend_du_retard(self):
        self.assertEqual(self.outcome("2026-12-13", "mop", "2026-12-15"), "bloquee_par_aspirateur")
        self.assertEqual(self.outcome("2026-12-13", "mop", "2026-12-19"), "bloquee_par_aspirateur")
        self.assertEqual(self.outcome("2026-12-13", "mop", "2026-12-20"), "en_retard")

    def test_resume_par_cycle(self):
        summary = {s["sunday"]: s for s in outcomes.cycle_summary(self.cycles, "2026-12-20")}

        self.assertEqual(
            summary["2026-12-13"]["counts"],
            {"faite_a_temps": 2, "faite_en_retard": 1, "a_faire": 0, "en_retard": 3,
             "non_faite_close": 0, "bloquee_par_aspirateur": 0},
        )
        self.assertTrue(summary["2026-12-13"]["declarable"])
        self.assertEqual(summary["2026-12-13"]["sans_responsable"], 0)
        self.assertEqual(summary["2026-12-27"]["counts"]["a_faire"], 5)
        self.assertEqual(summary["2026-12-27"]["counts"]["bloquee_par_aspirateur"], 1)
        self.assertFalse(summary["2026-12-27"]["declarable"])

        closed = {s["sunday"]: s for s in outcomes.cycle_summary(self.cycles, "2027-01-03")}

        self.assertFalse(closed["2026-12-13"]["declarable"])
        self.assertEqual(closed["2026-12-13"]["counts"]["non_faite_close"], 3)
        self.assertEqual(closed["2026-12-13"]["counts"]["en_retard"], 0)

    def test_resume_sans_prenom(self):
        text = json.dumps(outcomes.cycle_summary(self.cycles, "2027-01-03"))

        for name in ("Alex", "Bruno", "Chris"):
            self.assertNotIn(name, text)

    def test_tache_sans_responsable_comptee(self):
        add_task(self.db, "2027-01-10", "2027-01-16", "extra", None)
        self.db.execute("UPDATE tm_tasks SET assigned_to = NULL WHERE id = 'cleaning:2027-01-10:kitchen'")
        summary = {s["sunday"]: s for s in
                   outcomes.cycle_summary(outcomes.load_cycles(self.db), "2026-12-20")}

        self.assertEqual(summary["2027-01-10"]["sans_responsable"], 2)

    def test_echeance_hors_cycle_refusee(self):
        self.db.execute("UPDATE tg_cycle_overrides SET deadline_day = '2027-02-01'")

        with self.assertRaises(ValueError):
            outcomes.load_cycles(self.db)


class ReadOnlyTests(unittest.TestCase):

    def test_aucune_ecriture(self):
        db = make_db()
        seed(db)
        before = dump(db)
        changes = db.total_changes

        for today in ("2026-12-15", "2026-12-20", "2027-01-03"):
            cycles = outcomes.load_cycles(db)
            first = outcomes.cycle_summary(cycles, today)

            self.assertEqual(outcomes.cycle_summary(outcomes.load_cycles(db), today), first)

        self.assertEqual(dump(db), before)
        self.assertEqual(db.total_changes, changes)

    def test_le_module_ne_contient_aucune_ecriture_sql(self):
        source = (ENGINE / "cleaning_outcomes.py").read_text(encoding="utf-8")
        # Instructions SQL (le mot français « mise à jour » ne compte pas).
        self.assertIsNone(re.search(r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\s", source))
        self.assertNotIn(".commit(", source)
        self.assertNotIn("executescript", source)

    def test_aucun_deux_points_dans_les_etats(self):
        for name in outcomes.OUTCOMES:
            self.assertNotIn(":", name)


class HkEtatTests(unittest.TestCase):

    def run_section(self, db, today):
        buffer = io.StringIO()

        with contextlib.redirect_stdout(buffer):
            hk_etat.print_outcomes(db, today)

        return buffer.getvalue()

    def test_section_par_cycle_sans_prenom(self):
        db = make_db()
        seed(db)
        db.execute("INSERT INTO ob_switches VALUES ('cleaning.overdue', 1, 'k', 'x')")
        text = self.run_section(db, date(2026, 12, 20))

        self.assertIn("Tâche non finie à l'échéance", text)
        self.assertIn("interrupteur cleaning.overdue : allumé", text)
        self.assertIn(
            "cycle du 2026-12-13, échéance le 2026-12-19 (encore déclarable) : "
            "faites à temps 2, faites en retard 1, en retard (ouvertes, encore déclarables) 3, "
            "non faites et closes 0, à faire dans les temps 0, "
            "serpillière en attente de l'aspirateur 0, sans responsable 0",
            text,
        )
        self.assertIn("cycle du 2026-12-27, échéance le 2026-12-31 (pas déclarable)", text)

        for name in ("Alex", "Bruno", "Chris"):
            self.assertNotIn(name, text)

    def test_interrupteur_eteint_par_defaut(self):
        db = make_db()
        seed(db)

        self.assertIn("interrupteur cleaning.overdue : éteint", self.run_section(db, date(2026, 12, 20)))

    def test_colonne_absente_ou_base_vide(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript(
            "CREATE TABLE tm_tasks (id TEXT, task_code TEXT, assigned_to TEXT, due_at TEXT,"
            " status TEXT, completed_by TEXT, cleaning INTEGER);"
        )

        self.assertIn("completed_at absente", self.run_section(db, date(2026, 12, 20)))

        empty = make_db()

        self.assertIn("aucun cycle", self.run_section(empty, date(2026, 12, 20)))

    def test_deux_executions_identiques_et_sans_ecriture(self):
        db = make_db()
        seed(db)
        before = dump(db)
        first = self.run_section(db, date(2027, 1, 3))

        self.assertEqual(self.run_section(db, date(2027, 1, 3)), first)
        self.assertEqual(dump(db), before)


PLAN = (
    # Répartition validée des trois premiers cycles (docs/ETAT-DU-PROJET.md).
    ("2026-12-13", "2026-12-19", {"bathroom": "Alex", "toilets": "Alex", "kitchen": "Bruno",
                                   "vacuum_deep": "Bruno", "common": "Chris", "mop": "Chris"}),
    ("2026-12-27", "2027-01-02", {"kitchen": "Alex", "mop": "Alex", "common": "Bruno",
                                   "toilets": "Bruno", "bathroom": "Chris", "vacuum_deep": "Chris"}),
    ("2027-01-10", "2027-01-16", {"common": "Alex", "vacuum_deep": "Alex", "bathroom": "Bruno",
                                   "mop": "Bruno", "kitchen": "Chris", "toilets": "Chris"}),
)


@unittest.skipUnless(REAL_DB.is_file(), "base réelle absente")
class RealCopyTests(unittest.TestCase):
    """Une seule copie backup() de la vraie base, faite au début ; tout le reste
    travaille sur cette copie (jamais sur la vraie base). Les cycles du plan ne
    sont pas encore générés en vraie base : ils sont ajoutés dans la copie."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.copy = Path(cls.tmp.name) / "copie.sqlite"
        source = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
        target = sqlite3.connect(cls.copy)

        try:
            source.backup(target)
        finally:
            target.close()
            source.close()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def open_with_plan(self):
        db = sqlite3.connect(self.copy)
        db.row_factory = sqlite3.Row

        for sunday, saturday, allocation in PLAN:
            for code, member in allocation.items():
                db.execute(
                    "INSERT OR IGNORE INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                    " cleaning, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')",
                    (f"cleaning:{sunday}:{code}", code, member, f"{saturday}T12:00:00+01:00"),
                )

        return db

    def test_la_copie_ne_change_pas_la_lecture_des_cycles_annules(self):
        # Le cycle fictif du 06/12 est annulé : il n'apparaît jamais.
        db = sqlite3.connect(self.copy)
        db.row_factory = sqlite3.Row

        try:
            self.assertNotIn("2026-12-06", [c["sunday"] for c in outcomes.load_cycles(db)])
        finally:
            db.close()

    def test_echeance_de_fete_reelle_et_trajectoire(self):
        db = self.open_with_plan()

        try:
            cycles = outcomes.load_cycles(db)
            by_sunday = {c["sunday"]: c for c in cycles}

            # L'échéance avancée du 27/12 vient de la vraie table tg_cycle_overrides.
            self.assertEqual(by_sunday["2026-12-27"]["deadline"], "2026-12-31")
            self.assertEqual(by_sunday["2026-12-13"]["deadline"], "2026-12-19")
            self.assertEqual(len(by_sunday["2026-12-13"]["tasks"]), 6)

            before = dump(db)
            rank = {"a_faire": 0, "bloquee_par_aspirateur": 0, "en_retard": 1, "non_faite_close": 2}
            level_by_day = {}
            day = date(2026, 12, 12)

            while day <= date(2027, 3, 1):
                for item in outcomes.cycle_summary(cycles, day):
                    if item["sunday"] == "2026-12-13":
                        level_by_day[day.isoformat()] = max(
                            (rank[k] for k, v in item["counts"].items() if v and k in rank),
                            default=0,
                        )

                day += timedelta(days=1)

            levels = list(level_by_day.values())

            self.assertEqual(levels, sorted(levels))  # ne fait que durcir
            self.assertEqual(level_by_day["2026-12-19"], 0)
            self.assertEqual(level_by_day["2026-12-20"], 1)
            self.assertEqual(level_by_day["2027-01-02"], 1)
            self.assertEqual(level_by_day["2027-01-03"], 2)
            self.assertEqual(dump(db), before)
        finally:
            db.close()

    def test_hk_etat_sur_la_copie(self):
        db = self.open_with_plan()

        try:
            buffer = io.StringIO()

            with contextlib.redirect_stdout(buffer):
                hk_etat.print_outcomes(db, date(2026, 12, 20))

            text = buffer.getvalue()

            self.assertIn("cycle du 2026-12-13, échéance le 2026-12-19 (encore déclarable)", text)
            self.assertIn("cycle du 2026-12-27, échéance le 2026-12-31 (pas déclarable)", text)
            self.assertNotIn("calcul impossible", text)
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
