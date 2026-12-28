"""E04 tranche T1 : absences côté Python (jumeau de app/test/e04Absences.test.js).

Fonctions pures, interrupteur de la fonction, état des poubelles et du
lave-vaisselle avec absences, messages de retard, migration du suivi. Aucune
base réelle, aucun envoi.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENGINE = ROOT / "engine"
sys.path.insert(0, str(ENGINE))
sys.path.insert(0, str(ROOT / "tests"))

import absences as ab  # noqa: E402
import audit_log  # noqa: E402
import fonctions_admin  # noqa: E402
import make_absences_fixtures  # noqa: E402
import obligation_rules as rules  # noqa: E402

CONFIG = rules.load_config(ROOT / "config" / "obligations.json")
ORDER = CONFIG["order"]
FIXTURE = ROOT / "tests" / "fixtures" / "absences_cases.json"


def make_db(function=True, bascule=True, rows=True):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row

    for sql in audit_log.SCHEMA.values():
        db.execute(sql)

    db.execute("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1)")
    db.executemany("INSERT INTO members VALUES (?, ?, 1)", [(i + 1, n) for i, n in enumerate(ORDER)])
    fonctions_admin.apply_schema(db)

    if bascule:
        db.execute(
            "INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', 'x', 1)"
        )

    if function is not None:
        db.execute(
            "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('absences', ?, 'essai', 'x')",
            (1 if function else 0,),
        )

    if rows:
        db.execute(
            "INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (1, 2, '2027-01-02', '2027-01-05', 'x')"
        )
        db.execute(
            "INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (1, 1, 'k', 2, 'x')"
        )

    db.commit()

    return db


class FixtureTest(unittest.TestCase):
    def test_fixture_partagee_a_jour(self):
        attendu = json.dumps(make_absences_fixtures.build(ROOT), ensure_ascii=False, indent=1) + "\n"

        self.assertEqual(FIXTURE.read_text(encoding="utf-8"), attendu)

    def test_presences_et_retour_rejoues(self):
        cas = json.loads(FIXTURE.read_text(encoding="utf-8"))

        for c in cas["presences"]:
            self.assertEqual(ab.absents_le(ORDER, c["absences"], c["jour"]), c["absents"])
            self.assertEqual(ab.membres_du_jour(ORDER, c["absences"], c["jour"]), c["membres_du_jour"])

        for c in cas["retour"]:
            def comptes_au(fin, c=c):
                return {
                    m: sum(1 for e in c["evenements"] if e["membre"] == m and e["jour"] <= fin)
                    for m in ORDER
                }

            self.assertEqual(
                ab.bonus_de_retour(ORDER, c["absences"], c["jour"], comptes_au), c["bonus"]
            )


class PuresTest(unittest.TestCase):
    def test_retour_compte_une_fois(self):
        absences = [{"membre": "M3", "debut": "2026-12-10", "fin": "2026-12-14"}]
        membres = ["M1", "M2", "M3"]

        def comptes_au(fin):
            return {"M1": 5, "M2": 4, "M3": 1}

        self.assertEqual(
            ab.bonus_de_retour(membres, absences, "2026-12-20", comptes_au),
            {"M1": 0, "M2": 0, "M3": 3},
        )
        # Encore absent ou sans fin connue : rien.
        self.assertEqual(
            ab.bonus_de_retour(membres, absences, "2026-12-12", comptes_au),
            {"M1": 0, "M2": 0, "M3": 0},
        )
        self.assertEqual(
            ab.bonus_de_retour(
                membres, [{"membre": "M3", "debut": "2026-12-10", "fin": None}],
                "2026-12-20", comptes_au,
            ),
            {"M1": 0, "M2": 0, "M3": 0},
        )

    def test_sans_absence_liste_inchangee(self):
        membres = ["A", "B", "C"]

        self.assertEqual(ab.membres_du_jour(membres, [], "2027-01-01"), membres)
        self.assertEqual(
            ab.membres_du_jour(
                membres,
                [{"membre": m, "debut": "2027-01-01", "fin": None} for m in membres],
                "2027-01-02",
            ),
            membres,
        )


class FonctionTest(unittest.TestCase):
    def test_absences_seulement_bascule_active_et_fonction_allumee(self):
        for function, bascule, attendu in [
            (True, True, 1), (False, True, 0), (None, True, 0), (True, False, 0),
        ]:
            db = make_db(function=function, bascule=bascule)

            self.assertEqual(
                len(ab.lire_absences_pour_calcul(db)), attendu, (function, bascule)
            )
            # La lecture brute voit la ligne, annulée ou non.
            self.assertEqual(len(ab.lire_absences(db)), 1)

    def test_absence_annulee_ecartee(self):
        db = make_db()
        db.execute("UPDATE fo_absences_suivi SET annulee_le = 'x'")

        self.assertEqual(ab.lire_absences(db), [])
        self.assertEqual(ab.lire_absences_pour_calcul(db), [])

    def test_table_absente_aucune_absence_sans_erreur(self):
        db = sqlite3.connect(":memory:")

        self.assertEqual(ab.lire_absences(db), [])
        self.assertEqual(ab.lire_absences_pour_calcul(db), [])

    def test_suivi_sans_suppression(self):
        db = make_db()

        with self.assertRaises(sqlite3.DatabaseError):
            db.execute("DELETE FROM fo_absences_suivi")


class EtatTest(unittest.TestCase):
    EVENTS = [
        {"id": i + 1, "obligation": "bins", "action": "done", "day": d, "performed_by": m}
        for i, (d, m) in enumerate([
            ("2026-12-01", "Alex"), ("2026-12-02", "Alex"), ("2026-12-03", "Alex"),
            ("2026-12-04", "Alex"), ("2026-12-05", "Bruno"),
        ])
    ]

    def setUp(self):
        self.order = ORDER

    def test_sans_absence_etat_identique_et_sans_cle_absents(self):
        sans = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-20")
        avec = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-20", [])

        self.assertEqual(sans, avec)
        self.assertNotIn("absents", sans)
        self.assertEqual(
            rules.state_on(CONFIG, "2026-12-20", self.EVENTS),
            rules.state_on(CONFIG, "2026-12-20", self.EVENTS, absences=[]),
        )

    def test_absent_ecarte_et_pas_de_message_de_retard(self):
        base = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-20")
        absences = [{"membre": base["prochain"], "debut": "2026-12-19", "fin": "2026-12-22"}]
        etat = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-20", absences)

        self.assertNotEqual(etat["prochain"], base["prochain"])
        self.assertEqual(etat["absents"], [base["prochain"]])

        # Le retardataire absent ne reçoit aucun message de retard ; sans absence il en reçoit un.
        retard = [m for m, n in base["retard"].items() if n >= CONFIG["retard"]["threshold"]]

        self.assertTrue(retard)

        candidats = rules.retard_alert_candidates(
            CONFIG, "bins", self.EVENTS, (), [{"obligation": "bins", "after_event_id": 0, "created_at": "2026-12-01"}],
            "2026-12-20",
        )
        absentes = [{"membre": retard[0], "debut": "2026-12-19", "fin": "2026-12-22"}]
        avec = rules.retard_alert_candidates(
            CONFIG, "bins", self.EVENTS, (), [{"obligation": "bins", "after_event_id": 0, "created_at": "2026-12-01"}],
            "2026-12-20", (), absentes,
        )

        self.assertIn(retard[0], [c["member"] for c in candidats])
        self.assertNotIn(retard[0], [c["member"] for c in avec])

    def test_revenu_releve_une_fois(self):
        absences = [{"membre": "Chris", "debut": "2026-12-06", "fin": "2026-12-10"}]
        avant_retour = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-08", absences)
        apres = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2026-12-20", absences)
        plus_tard = rules.turn_state(CONFIG, "bins", self.EVENTS, (), 0, "2027-02-20", absences)

        self.assertEqual(avant_retour["faits"]["Chris"], 0)
        self.assertEqual(apres["faits"]["Chris"], min(apres["faits"][m] for m in ("Alex", "Bruno")))
        self.assertEqual(apres["faits"], plus_tard["faits"])


class MigrationTest(unittest.TestCase):
    def test_migrate_cree_le_suivi_des_absences(self):
        with tempfile.TemporaryDirectory() as tmp:
            chemin = Path(tmp) / "housekeeper.sqlite"
            db = sqlite3.connect(chemin)
            db.executescript(
                "CREATE TABLE ob_switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, "
                "operation_key TEXT NOT NULL, updated_at TEXT NOT NULL);"
            )

            for sql in audit_log.SCHEMA.values():
                db.execute(sql)

            db.commit()
            db.close()
            subprocess.run(
                [sys.executable, "-B", str(ENGINE / "fonctions_admin.py"), "--db", str(chemin), "migrate", "--apply"],
                check=True, capture_output=True, text=True,
            )
            db = sqlite3.connect(chemin)
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}

            self.assertIn("fo_absences_suivi", tables)
            self.assertIn("fo_absences", tables)
            # Sans ancien interrupteur absences.declare, la fonction est créée éteinte.
            self.assertEqual(
                db.execute("SELECT allumee FROM sw_fonctions WHERE nom = 'absences'").fetchone()[0], 0
            )


if __name__ == "__main__":
    unittest.main()
