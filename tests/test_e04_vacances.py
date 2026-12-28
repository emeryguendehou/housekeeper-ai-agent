"""E04 tranche T5 : vacances et une seule personne restante côté Python (jumeau de app/test/e04Vacances.test.js).

Fonctions pures rejouées sur la fixture partagée, interrupteur de la fonction, lecture de la règle
absences.seul_present dans l'instantané, préparation des messages de volets sur plusieurs jours (veille d'un jour sans
tour, planning sans les jours vides, personne absente), une absence annulée remet tout en route, rejouer ne change
rien, fonction éteinte identique à sans la fonction. Bases temporaires, membres fictifs, aucun envoi, aucune lecture de
la vraie base.
"""

import json
import sqlite3
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
ENGINE = ROOT / "engine"
sys.path.insert(0, str(ENGINE))
sys.path.insert(0, str(ROOT / "tests"))

import absences as ab  # noqa: E402
import audit_log  # noqa: E402
import fonctions  # noqa: E402
import fonctions_admin  # noqa: E402
import make_vacances_fixtures  # noqa: E402
import obligation_texts as texts  # noqa: E402
from test_e6_obligation_messages import STAMP, set_switches  # noqa: E402
from test_e7_reminders import RBase  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "vacances_cases.json"
ON = {"obligations__prepare": True, "shutters__reminders": True, "shutters__planning": True}


def regles(libre=True, depuis="2026-12-28"):
    contenu = {"absences": {}}

    if libre is not None:
        contenu["absences"]["seul_present"] = {
            "valeur": "libre" if libre else "rotation", "depuis": depuis, "pourquoi": "Essai des vacances",
        }

    return contenu


class FixtureTest(unittest.TestCase):
    def test_fixture_partagee_a_jour(self):
        attendu = json.dumps(make_vacances_fixtures.build(ROOT), ensure_ascii=False, indent=1) + "\n"

        self.assertEqual(FIXTURE.read_text(encoding="utf-8"), attendu)

    def test_jours_sans_tour_rejoues(self):
        cas = json.loads(FIXTURE.read_text(encoding="utf-8"))
        ordre = cas["membres"]

        self.assertGreater(sum(1 for c in cas["sans_tour"] if c["sans_tour"]), 20)
        self.assertTrue(any(not c["sans_tour"] and c["absences"] for c in cas["sans_tour"]))

        for c in cas["sans_tour"]:
            self.assertEqual(ab.sans_tour_le(ordre, c["absences"], c["jour"], c["seul_present"]), c["sans_tour"])
            self.assertEqual(
                ab.membres_du_jour(ordre, c["absences"], c["jour"], {"seul_present": c["seul_present"]}),
                c["membres_du_jour"],
            )

    def test_planning_sans_les_jours_vides(self):
        cas = json.loads(FIXTURE.read_text(encoding="utf-8"))

        for c in cas["planning"]:
            self.assertEqual(texts.planning_text(c["titulaires"], omit_empty=True), c["texte"])
            self.assertNotIn(":", c["texte"])

    def test_planning_strict_comme_avant(self):
        pleins = ["A", "B", "C", "D", "E", "F", "G"]

        self.assertEqual(texts.planning_text(pleins), texts.planning_text(pleins, omit_empty=True))

        with self.assertRaises(ValueError):
            texts.planning_text(["A", "", "C", "D", "E", "F", "G"])

        with self.assertRaises(ValueError):
            texts.planning_text([""] * 7, omit_empty=True)


class PuresTest(unittest.TestCase):
    ORDRE = ["M1", "M2", "M3"]

    def test_sans_absence_ou_sans_contexte_comme_avant(self):
        absences = [{"membre": m, "debut": "2027-01-01", "fin": None} for m in self.ORDRE]

        self.assertFalse(ab.sans_tour_le(self.ORDRE, [], "2027-01-02", "libre"))
        self.assertEqual(ab.membres_du_jour(self.ORDRE, absences, "2027-01-02"), self.ORDRE)
        self.assertEqual(ab.membres_du_jour(self.ORDRE, absences, "2027-01-02", {"seul_present": None}), [])
        self.assertFalse(ab.jour_sans_tour(None, "2027-01-02"))


class Base(RBase):
    """Base de production fictive avec les tables des fonctions, la bascule, les absences et un instantané."""

    def setUp(self):
        super().setUp()
        set_switches(self.db, **ON)
        self.config_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.config_dir.cleanup)
        self.config = Path(self.config_dir.name) / "fonctions.json"
        patcher = mock.patch.object(fonctions, "CONFIG_PATH", self.config)
        patcher.start()
        self.addCleanup(patcher.stop)

    def preparer(self, vacances=True, absences=True, libre=True, bascule=True):
        conn = sqlite3.connect(self.db)
        noms = [r[0] for r in conn.execute("SELECT name FROM ob_switches WHERE enabled = 1")]
        entrees = [
            {"nom": "f_" + n.replace(".", "_"), "libelle": n, "anciens": [n], "variables": {}} for n in noms
        ]
        entrees.append({"nom": "absences", "libelle": "absences", "anciens": [ab.INTERRUPTEUR_ABSENCES], "variables": {}})
        entrees.append({"nom": "vacances", "libelle": "vacances", "anciens": [ab.INTERRUPTEUR_VACANCES], "variables": {}})
        self.config.write_text(json.dumps({"fonctions": entrees}), encoding="utf-8")
        for sql in audit_log.SCHEMA.values():
            conn.execute(sql)

        fonctions_admin.apply_schema(conn)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS rg_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " foyer_id INTEGER NOT NULL DEFAULT 1, empreinte TEXT NOT NULL, regles_json TEXT NOT NULL,"
            " valide_le TEXT NOT NULL, fichiers_json TEXT NOT NULL, UNIQUE (foyer_id, empreinte))"
        )
        conn.execute(
            "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le, fichiers_json)"
            " VALUES ('e1', ?, '2026-12-28T10:00:00.000Z', '{}')", (json.dumps(regles(libre)),),
        )

        for entree in entrees:
            if entree["nom"] in ("absences", "vacances"):
                allumee = absences if entree["nom"] == "absences" else vacances
            else:
                allumee = True

            conn.execute(
                "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'test', 'x')",
                (entree["nom"], 1 if allumee else 0),
            )

        if bascule:
            conn.execute(
                "INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', 'x', 1)"
            )

        conn.commit()
        conn.close()

    def absenter(self, membre, debut, fin):
        conn = sqlite3.connect(self.db)
        identifiant = conn.execute("SELECT id FROM members WHERE name = ?", (membre,)).fetchone()[0]
        conn.execute(
            "INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (1, ?, ?, ?, 'essai')",
            (identifiant, debut, fin),
        )
        absence = conn.execute("SELECT MAX(id) FROM fo_absences").fetchone()[0]
        conn.execute(
            "INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (?, 1, ?, ?, 'x')",
            (absence, f"essai:{absence}", identifiant),
        )
        conn.commit()
        conn.close()

        return absence

    def annuler(self, absence):
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE fo_absences_suivi SET annulee_le = 'x', annulee_par = 1 WHERE absence_id = ?", (absence,))
        conn.commit()
        conn.close()

    def resume(self):
        return (
            self.rows("SELECT delivery_key, delivery_day, status, status_reason, state_ref, body FROM ob_delivery ORDER BY 1"),
            self.rows("SELECT delivery_key, event, reason FROM ob_delivery_log ORDER BY id"),
        )

    def eves(self, jour):
        return [r for r in self.ob_rows() if r["kind"] == "calendar_reminder" and r["delivery_day"] == jour]


class FonctionTest(Base):
    def test_seulement_bascule_absences_vacances_et_une_absence(self):
        for vacances, absences, bascule, absence, attendu in [
            (True, True, True, True, True), (False, True, True, True, False),
            (True, False, True, True, False), (True, True, False, True, False), (True, True, True, False, False),
        ]:
            self.tearDown()
            self.setUp()
            self.preparer(vacances=vacances, absences=absences, bascule=bascule)

            if absence:
                self.absenter("Bruno", "2027-01-04", "2027-01-06")

            conn = sqlite3.connect(self.db)
            contexte = ab.vacances_pour_calcul(conn, "2027-01-04")
            conn.close()
            self.assertEqual(contexte is not None, attendu, (vacances, absences, bascule, absence))

    def test_regle_seul_present_lue_dans_l_instantane(self):
        for libre, attendu in [(True, "libre"), (False, "rotation"), (None, "rotation")]:
            self.tearDown()
            self.setUp()
            self.preparer(libre=libre)
            self.absenter("Bruno", "2027-01-04", "2027-01-06")
            conn = sqlite3.connect(self.db)
            self.assertEqual(ab.vacances_pour_calcul(conn, "2027-01-04")["seul_present"], attendu)
            conn.close()

        # Avant la date d'effet de la règle : rotation.
        self.tearDown()
        self.setUp()
        self.preparer(libre=True)
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        conn = sqlite3.connect(self.db)
        self.assertEqual(ab.vacances_pour_calcul(conn, "2026-12-27")["seul_present"], "rotation")
        conn.close()


class PreparationTest(Base):
    JOURS = ["2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07"]

    def deroule(self):
        for jour in self.JOURS:
            self.ob_prepare(jour, today=jour)

    def test_fonction_eteinte_identique_a_sans_la_fonction(self):
        self.preparer(vacances=False)
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        self.absenter("Chris", "2027-01-04", "2027-01-06")
        self.deroule()
        eteinte = self.resume()

        self.tearDown()
        self.setUp()
        self.preparer(vacances=True, absences=False)  # absences éteintes : la fonction ne compte pas
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        self.absenter("Chris", "2027-01-04", "2027-01-06")
        self.deroule()
        self.assertEqual(self.resume(), eteinte)

        # Et par rapport à l'ancien comportement : base sans aucune absence.
        self.tearDown()
        self.setUp()
        self.preparer(vacances=True)
        self.deroule()
        self.assertEqual(self.resume(), eteinte)

    def test_jour_sans_tour_pas_de_veille_et_planning_sans_les_jours_vides(self):
        self.preparer()
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        self.absenter("Chris", "2027-01-04", "2027-01-06")
        rapport = self.ob_prepare("2027-01-03", today="2027-01-03")

        # Alex est seul du 4 au 6, règle libre : la veille du 4 (envoyée le 3) n'existe pas.
        self.assertEqual(self.eves("2027-01-03"), [])
        self.assertTrue(any(n.get("reason") == "vacances" for n in rapport["notes"]), rapport["notes"])

        plannings = [r for r in self.ob_rows() if r["kind"] == "weekly_planning"]

        self.assertEqual(len(plannings), 1)

        refs = plannings[0]["state_ref"].split(",")

        self.assertEqual([nom == "" for nom in refs], [True, True, True, False, False, False, False])
        self.assertNotIn(":", plannings[0]["body"])
        self.assertIn("jeudi", plannings[0]["body"].lower())

        for jour in ("lundi", "mardi", "mercredi"):
            self.assertNotIn(jour, plannings[0]["body"].lower())

    def test_regle_rotation_rien_ne_change(self):
        self.preparer(libre=False)
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        self.absenter("Chris", "2027-01-04", "2027-01-06")
        self.ob_prepare("2027-01-03", today="2027-01-03")

        plannings = [r for r in self.ob_rows() if r["kind"] == "weekly_planning"]

        self.assertEqual(len(plannings), 1)
        self.assertTrue(all(plannings[0]["state_ref"].split(",")))

    def test_tout_le_monde_absent_aucune_livraison_et_pas_de_planning(self):
        self.preparer()

        for membre in ("Alex", "Bruno", "Chris"):
            self.absenter(membre, "2027-01-04", "2027-01-10")

        self.ob_prepare("2027-01-03", today="2027-01-03")

        self.assertEqual([r for r in self.ob_rows() if r["kind"] == "weekly_planning"], [])
        self.assertEqual(self.eves("2027-01-03"), [])

    def test_absent_ecarte_puis_remis_en_route_et_rejouer_ne_change_rien(self):
        self.preparer()
        # La veille préparée le 3 janvier (pour le 4) est pour le titulaire du 4 ; il s'absente le 3, déclaré après.
        self.ob_prepare("2027-01-03", today="2027-01-03")
        veille = self.eves("2027-01-03")

        self.assertEqual(len(veille), 1)

        membre = self.rows("SELECT name FROM members WHERE id = ?", (veille[0]["member_id"],))[0]["name"]
        absence = self.absenter(membre, "2027-01-03", "2027-01-03")

        self.ob_prepare("2027-01-03", today="2027-01-03")
        ecarte = self.eves("2027-01-03")

        self.assertEqual([(r["status"], r["status_reason"]) for r in ecarte], [("skipped", "absent")])

        deja = self.resume()

        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.assertEqual(self.resume(), deja, "rejouer ne change rien")

        # Absence annulée : le message revient (reinstate), journalisé.
        self.annuler(absence)
        self.ob_prepare("2027-01-03", today="2027-01-03")

        remis = self.eves("2027-01-03")

        self.assertEqual([(r["status"], r["status_reason"]) for r in remis], [("planned", None)])
        self.assertIn(("reinstated"), [e["event"] for e in self.rows("SELECT event FROM ob_delivery_log")])

    def test_apercu_identique_a_la_preparation(self):
        self.preparer()
        self.absenter("Bruno", "2027-01-04", "2027-01-06")
        self.absenter("Chris", "2027-01-04", "2027-01-06")

        import obligations_prepare as prepare

        avant = Path(self.db).read_bytes()
        apercu = prepare.preview(self.db, date(2027, 1, 3), 1)

        self.assertEqual(Path(self.db).read_bytes(), avant, "l'aperçu n'écrit rien")
        # Même texte que celui que la préparation écrit : les jours sans tour sont omis du planning.
        self.ob_prepare("2027-01-03", today="2027-01-03")

        corps = [r["body"] for r in self.ob_rows() if r["kind"] == "weekly_planning"][0]

        self.assertIn(corps, str(apercu))
        self.assertNotIn("Lundi", corps)


if __name__ == "__main__":
    unittest.main()
