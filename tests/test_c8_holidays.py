#!/usr/bin/env python3
"""
Housekeeper — C8 : avertir quand une semaine de grand ménage contient une fête
dont l'échéance n'est pas réglée (scripts/hk_etat.py, lecture seule).

- calendrier fixe : Noël, Nouvel An, Pâques (algorithme grégorien) ;
- fenêtre du lundi au samedi du cycle (le dimanche d'annonce est exclu) ;
- états : réglée, absente, trop tard, illisible, impossible (fête un lundi) ;
- cycle du 27/12/2026 réglé (31/12), cycle du 26/12/2027 signalé ;
- aucune écriture : la base est ouverte en lecture seule, empreinte inchangée,
  deux exécutions donnent la même sortie ;
- bases temporaires uniquement, aucun envoi.
"""

import hashlib
import importlib.util
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HK_ETAT = ROOT / "scripts" / "hk_etat.py"

sys.path.insert(0, str(ROOT / "engine"))

import cleaning_rules  # noqa: E402

spec = importlib.util.spec_from_file_location("hk_etat_c8", HK_ETAT)
hk_etat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hk_etat)

SCHEMA = """
CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);
CREATE TABLE tm_tasks (
    id TEXT PRIMARY KEY, task_code TEXT, assigned_to TEXT, due_at TEXT,
    status TEXT, completed_by TEXT, cleaning INTEGER
);
CREATE TABLE tg_rotation_meta (
    id INTEGER PRIMARY KEY, base_sunday TEXT, interval_days INTEGER, pairing TEXT
);
INSERT INTO tg_rotation_meta VALUES (1, '2026-11-29', 14, 'vary');
CREATE TABLE tg_cycle_overrides (
    cycle_sunday TEXT PRIMARY KEY, deadline_day TEXT NOT NULL, kind TEXT NOT NULL,
    operation_key TEXT NOT NULL, created_at TEXT NOT NULL
);
"""


def make_db(overrides=()):
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    for sunday, deadline in overrides:
        conn.execute(
            "INSERT INTO tg_cycle_overrides VALUES (?, ?, 'holiday', ?, '2026-12-11T00:00:00+01:00')",
            (sunday, deadline, f"set-deadline:{sunday}"),
        )
    return conn


def by_sunday(cycles):
    return {c["sunday"].isoformat(): c for c in cycles}


class CalendrierTests(unittest.TestCase):

    def test_constantes_identiques_au_moteur(self):
        self.assertEqual(hk_etat.CLEANING_ANCHOR, cleaning_rules.CLEANING_ANCHOR)
        self.assertEqual(hk_etat.CLEANING_INTERVAL_DAYS, cleaning_rules.CLEANING_INTERVAL_DAYS)

    def test_paques(self):
        self.assertEqual(hk_etat.easter_sunday(2027), date(2027, 3, 28))
        self.assertEqual(hk_etat.easter_sunday(2028), date(2028, 4, 16))
        self.assertEqual(hk_etat.easter_sunday(2029), date(2029, 4, 1))
        self.assertEqual(hk_etat.easter_sunday(2030), date(2030, 4, 21))

    def test_fetes_du_cycle(self):
        self.assertEqual(
            hk_etat.holidays_in_cycle(date(2026, 12, 27)),
            [(date(2027, 1, 1), "Nouvel An")],
        )
        self.assertEqual(
            hk_etat.holidays_in_cycle(date(2027, 12, 26)),
            [(date(2028, 1, 1), "Nouvel An")],
        )
        self.assertEqual(
            hk_etat.holidays_in_cycle(date(2028, 12, 24)),
            [(date(2028, 12, 25), "Noël")],
        )

    def test_cycles_sans_fete(self):
        for sunday in (date(2026, 12, 13), date(2027, 1, 10), date(2027, 1, 24)):
            self.assertEqual(hk_etat.holidays_in_cycle(sunday), [], sunday)

    def test_paques_hors_fenetre(self):
        # Pâques 2027 (dimanche 28/03) n'est ni dans la semaine du 21/03, ni
        # dans une fenêtre qui commencerait ce dimanche-là (dimanche exclu).
        self.assertEqual(hk_etat.holidays_in_cycle(date(2027, 3, 21)), [])
        self.assertEqual(hk_etat.holidays_in_cycle(date(2027, 3, 28)), [])

    def test_dimanche_du_cycle_exclu(self):
        # Noël un dimanche (2022) : aucune échéance avancée possible avant lui.
        self.assertEqual(hk_etat.holidays_in_cycle(date(2022, 12, 25)), [])


class EtatTests(unittest.TestCase):

    def test_cycle_27_12_2026_regle(self):
        db = make_db([("2026-12-27", "2026-12-31")])
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2026, 12, 11)))
        self.assertEqual(cycles["2026-12-27"]["state"], "reglee")
        self.assertEqual(cycles["2026-12-27"]["deadline"], date(2026, 12, 31))

    def test_cycle_26_12_2027_signale(self):
        db = make_db([("2026-12-27", "2026-12-31")])
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2026, 12, 11)))
        self.assertEqual(cycles["2027-12-26"]["state"], "absente")
        self.assertIsNone(cycles["2027-12-26"]["deadline"])
        self.assertEqual(
            [c["sunday"].isoformat() for c in hk_etat.holiday_cycles(db, date(2026, 12, 11))
             if c["state"] != "reglee"],
            ["2027-12-26"],
        )

    def test_cycle_26_12_2027_regle_par_le_vendredi(self):
        db = make_db([("2027-12-26", "2027-12-31")])
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2027, 12, 1)))
        self.assertEqual(cycles["2027-12-26"]["state"], "reglee")

    def test_echeance_pas_avant_la_fete(self):
        # Le samedi 01/01/2028 est la fête elle-même : ce n'est pas « avant ».
        db = make_db([("2027-12-26", "2028-01-01")])
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2027, 12, 1)))
        self.assertEqual(cycles["2027-12-26"]["state"], "trop_tard")

    def test_echeance_illisible(self):
        db = make_db([("2027-12-26", "pas-une-date")])
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2027, 12, 1)))
        self.assertEqual(cycles["2027-12-26"]["state"], "illisible")

    def test_fete_un_lundi_impossible(self):
        db = make_db()
        cycles = by_sunday(hk_etat.holiday_cycles(db, date(2028, 12, 1)))
        self.assertEqual(cycles["2028-12-24"]["state"], "impossible")

    def test_table_absente(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        cycles = by_sunday(hk_etat.holiday_cycles(conn, date(2026, 12, 11)))
        self.assertEqual(cycles["2026-12-27"]["state"], "absente")
        self.assertEqual(cycles["2027-12-26"]["state"], "absente")

    def test_cycle_passe_ignore(self):
        db = make_db()
        sundays = by_sunday(hk_etat.holiday_cycles(db, date(2027, 1, 20)))
        self.assertNotIn("2026-12-27", sundays)
        self.assertIn("2027-12-26", sundays)

    def test_cycle_en_cours_inclus(self):
        # Le samedi du cycle (02/01/2027) en fait encore partie.
        db = make_db()
        sundays = by_sunday(hk_etat.holiday_cycles(db, date(2027, 1, 2)))
        self.assertIn("2026-12-27", sundays)

    def test_horizon(self):
        db = make_db()
        sundays = by_sunday(hk_etat.holiday_cycles(db, date(2026, 12, 11)))
        self.assertNotIn("2028-12-24", sundays)

    def test_aucun_cycle_modifie(self):
        db = make_db([("2026-12-27", "2026-12-31")])
        before = db.execute("SELECT * FROM tg_cycle_overrides").fetchall()
        hk_etat.holiday_cycles(db, date(2026, 12, 11))
        self.assertEqual(db.execute("SELECT * FROM tg_cycle_overrides").fetchall(), before)


class LigneDeCommandeTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(SCHEMA)
        conn.execute(
            "INSERT INTO tg_cycle_overrides VALUES ('2026-12-27', '2026-12-31', 'holiday', "
            "'set-deadline:2026-12-27', '2026-12-11T00:00:00+01:00')"
        )
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def digest(self):
        return hashlib.sha256(self.db.read_bytes()).hexdigest()

    def run_etat(self, on):
        result = subprocess.run(
            [sys.executable, "-B", str(HK_ETAT), "--db", str(self.db), "--on", on],
            cwd=ROOT, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        return result.stdout.split("=== Fêtes", 1)[1].split("=== Scheduler", 1)[0]

    def test_alerte_lisible_cycle_26_12_2027(self):
        out = self.run_etat("2027-12-01")
        self.assertIn("ATTENTION", out)
        self.assertIn("cycle du 2027-12-26", out)
        self.assertIn("Nouvel An le samedi 01/01/2028", out)
        self.assertIn("Aucune échéance avancée enregistrée", out)
        self.assertIn("set-deadline --sunday 2027-12-26", out)

    def test_a_prevoir_quand_loin(self):
        out = self.run_etat("2026-12-11")
        self.assertIn("OK : cycle du 2026-12-27", out)
        self.assertIn("À prévoir : cycle du 2027-12-26", out)
        self.assertNotIn("ATTENTION", out)

    def test_tout_regle(self):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO tg_cycle_overrides VALUES ('2027-12-26', '2027-12-31', 'holiday', "
            "'set-deadline:2027-12-26', '2026-12-11T00:00:00+01:00')"
        )
        conn.commit()
        conn.close()
        out = self.run_etat("2027-01-20")
        self.assertNotIn("ATTENTION", out)
        self.assertNotIn("À prévoir", out)
        self.assertIn("OK : cycle du 2027-12-26", out)
        self.assertIn("Toutes les semaines à fête ont une échéance avancée.", out)

    def test_lecture_seule_et_idempotent(self):
        before = self.digest()
        first = self.run_etat("2027-12-01")
        second = self.run_etat("2027-12-01")
        self.assertEqual(first, second)
        self.assertEqual(self.digest(), before)
        conn = sqlite3.connect(self.db)
        self.assertEqual(
            conn.execute("SELECT cycle_sunday, deadline_day FROM tg_cycle_overrides").fetchall(),
            [("2026-12-27", "2026-12-31")],
        )
        conn.close()

    def test_aucun_numero_ni_envoi(self):
        out = self.run_etat("2027-12-01")
        self.assertNotIn("@s.whatsapp.net", out)
        source = HK_ETAT.read_text(encoding="utf-8")
        self.assertIn("mode=ro", source)


if __name__ == "__main__":
    unittest.main()
