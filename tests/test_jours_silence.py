#!/usr/bin/env python3
"""
Housekeeper — E02 story 2.2, jours de silence des fêtes (Python).

- parité avec le jumeau Node (app/src/joursSilence.js) par la fixture commune
  tests/fixtures/jours_silence_cases.json ;
- lecture : table, ligne ou clé absente, interrupteur éteint, plusieurs
  instantanés, valeurs datées, date impossible ;
- cycle_deadlines.reminder_days avec silence.

Bases temporaires en mémoire, aucune lecture de la vraie base.
"""

import json
import sqlite3
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
FIXTURE = ROOT / "tests" / "fixtures" / "jours_silence_cases.json"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cycle_deadlines  # noqa: E402
import jours_silence as js  # noqa: E402


CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))
D = date.fromisoformat
LISTE = frozenset(D(x) for x in CASES["silence"])


def liste(textes):
    return frozenset(D(x) for x in textes)


def iso(jour):
    return None if jour is None else jour.isoformat()


class T01Parite(unittest.TestCase):
    """Même fixture que le test Node (app/test/e02Fetes.test.js)."""

    def test_est_silencieux(self):
        for cas in CASES["est_silencieux"]:
            with self.subTest(cas):
                self.assertEqual(
                    js.est_silencieux(LISTE, D(cas["jour"])), cas["attendu"]
                )

        for cas in CASES["est_silencieux_sans_liste"]:
            with self.subTest(cas):
                self.assertEqual(
                    js.est_silencieux(liste(cas["silence"]), D(cas["jour"])),
                    cas["attendu"],
                )

    def test_prochain_jour_parlant(self):
        for cas in CASES["prochain_jour_parlant"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.prochain_jour_parlant(LISTE, D(cas["jour"]))),
                    cas["attendu"],
                )

    def test_dernier_jour_parlant(self):
        for cas in CASES["dernier_jour_parlant"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.dernier_jour_parlant(
                        LISTE, D(cas["jour"]), D(cas["borne"])
                    )),
                    cas["attendu"],
                )

    def test_fin_de_marge(self):
        for cas in CASES["fin_de_marge"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.fin_de_marge(LISTE, D(cas["jour"]), cas["marge"])),
                    cas["attendu"],
                )

        for cas in CASES["fin_de_marge_sans_liste"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.fin_de_marge(
                        liste(cas["silence"]), D(cas["jour"]), cas["marge"]
                    )),
                    cas["attendu"],
                )

    def test_premier_jour_rate_aspirateur(self):
        for cas in CASES["premier_jour_rate_aspirateur"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.premier_jour_rate_aspirateur(
                        LISTE, D(cas["jour"]), cas["marge"]
                    )),
                    cas["attendu"],
                )

        for cas in CASES["premier_jour_rate_aspirateur_sans_liste"]:
            with self.subTest(cas):
                self.assertEqual(
                    iso(js.premier_jour_rate_aspirateur(
                        liste(cas["silence"]), D(cas["jour"]), cas["marge"]
                    )),
                    cas["attendu"],
                )

    def test_rappels(self):
        for cas in CASES["rappels"]:
            with self.subTest(cas):
                jours = cycle_deadlines.reminder_days(
                    D(cas["dimanche"]), D(cas["echeance"]),
                    silence=liste(cas["silence"]),
                )
                self.assertEqual([j.isoformat() for j in jours], cas["attendu"])

    def test_lecture_des_regles(self):
        for cas in CASES["lecture_des_regles"]:
            with self.subTest(cas["nom"]):
                self.assertEqual(
                    sorted(j.isoformat() for j in js.silence_des_regles(
                        cas["regles"], D(cas["jour"])
                    )),
                    cas["attendu"],
                )


class T02Rappels(unittest.TestCase):

    def test_sans_silence_rien_ne_change(self):
        for sunday, deadline in ((D("2026-12-13"), D("2026-12-19")),
                                 (D("2026-12-27"), D("2026-12-31"))):
            avant = cycle_deadlines.reminder_days(sunday, deadline)
            self.assertEqual(
                cycle_deadlines.reminder_days(sunday, deadline, silence=None),
                avant,
            )
            self.assertEqual(
                cycle_deadlines.reminder_days(
                    sunday, deadline, silence=frozenset()
                ),
                avant,
            )

    def test_27_et_31_decembre(self):
        jours = cycle_deadlines.reminder_days(
            D("2026-12-27"), D("2026-12-31"), silence=LISTE
        )
        self.assertEqual([j.isoformat() for j in jours],
                         ["2026-12-28", "2026-12-30"])

    def test_echeance_un_samedi_de_silence_recule_au_jeudi(self):
        # Échéance le samedi 2 janvier, avec vendredi 1er et samedi 2 en silence.
        silence = liste(["2027-01-01", "2027-01-02"])
        jours = cycle_deadlines.reminder_days(
            D("2026-12-27"), D("2027-01-02"), silence=silence
        )
        # Lundi 28, mercredi 30 parlent ; vendredi 1er et samedi 2 se taisent
        # et reculent au jeudi 31 (dernier jour parlant).
        self.assertEqual([j.isoformat() for j in jours],
                         ["2026-12-28", "2026-12-30", "2026-12-31"])

    def test_rappel_qui_retomberait_sur_le_dimanche_est_supprime(self):
        jours = cycle_deadlines.reminder_days(
            D("2026-12-27"), D("2026-12-29"),
            silence=liste(["2026-12-28", "2026-12-29"]),
        )
        self.assertEqual(jours, [])


CONFIG = {
    "fonctions": [
        {"nom": "silence_fetes", "libelle": "Silence des jours de fête",
         "anciens": ["messages.silence_fetes"], "variables": {}},
    ]
}


class LectureBase(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.config = Path(self.tmp.name) / "fonctions.json"
        self.config.write_text(json.dumps(CONFIG), encoding="utf-8")
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def fonctions(self, allumee):
        self.db.execute(
            "CREATE TABLE sw_fonctions (nom TEXT PRIMARY KEY, allumee INTEGER"
            " NOT NULL, version INTEGER, par TEXT, quand TEXT)"
        )

        if allumee is not None:
            self.db.execute(
                "INSERT INTO sw_fonctions (nom, allumee) VALUES (?, ?)",
                ("silence_fetes", 1 if allumee else 0),
            )

    def snapshots(self, *lignes):
        self.db.execute(
            "CREATE TABLE rg_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " foyer_id INTEGER NOT NULL DEFAULT 1, empreinte TEXT NOT NULL,"
            " regles_json TEXT NOT NULL, valide_le TEXT NOT NULL,"
            " fichiers_json TEXT NOT NULL)"
        )

        for rang, (valide_le, regles) in enumerate(lignes):
            self.db.execute(
                "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le,"
                " fichiers_json) VALUES (?, ?, ?, '{}')",
                (f"e{rang}", regles if isinstance(regles, str)
                 else json.dumps(regles), valide_le),
            )

    def etat(self, jour="2026-12-30"):
        return js.etat(self.db, D(jour), self.config)


def regles(valeur, depuis="2026-12-23"):
    return {"messages": {"silence": {
        "valeur": valeur, "depuis": depuis, "pourquoi": "Jours de fête",
    }}}


JOURS = ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"]


class T03Lecture(LectureBase):

    def test_tout_est_absent(self):
        resultat = self.etat()
        self.assertFalse(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIsNone(resultat["avertissement"])

    def test_fonction_absente_de_la_base(self):
        self.fonctions(None)
        self.snapshots(("2026-12-23T10:00:00.000Z", regles(JOURS)))
        resultat = self.etat()
        self.assertFalse(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())

    def test_interrupteur_eteint_aucun_silence_ni_avertissement(self):
        self.fonctions(False)
        self.snapshots(("2026-12-23T10:00:00.000Z", regles(JOURS)))
        resultat = self.etat()
        self.assertFalse(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIsNone(resultat["avertissement"])

    def test_fonction_inconnue_de_la_config_reste_eteinte(self):
        # La fonction est allumée en base mais config/fonctions.json ne la
        # connaît pas (A7 pas encore posé) : éteinte.
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z", regles(JOURS)))
        autre = Path(self.tmp.name) / "autre.json"
        autre.write_text(json.dumps({"fonctions": [
            {"nom": "autre", "libelle": "x", "anciens": ["x.y"],
             "variables": {}},
        ]}), encoding="utf-8")
        resultat = js.etat(self.db, D("2026-12-30"), autre)
        self.assertFalse(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())

    def test_config_illisible_tout_est_eteint(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z", regles(JOURS)))
        cassee = Path(self.tmp.name) / "cassee.json"
        cassee.write_text("{pas du json", encoding="utf-8")
        resultat = js.etat(self.db, D("2026-12-30"), cassee)
        self.assertFalse(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())

    def test_allume_et_liste_presente(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z", regles(JOURS)))
        resultat = self.etat()
        self.assertTrue(resultat["allume"])
        self.assertEqual(resultat["jours"], liste(JOURS))
        self.assertIsNone(resultat["avertissement"])
        self.assertTrue(js.jour_de_silence(
            self.db, D("2026-12-31"), self.config))
        self.assertFalse(js.jour_de_silence(
            self.db, D("2026-12-30"), self.config))

    def test_allume_sans_table_rg_snapshots(self):
        self.fonctions(True)
        resultat = self.etat()
        self.assertTrue(resultat["allume"])
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIn("rg_snapshots", resultat["avertissement"])

    def test_allume_sans_ligne(self):
        self.fonctions(True)
        self.snapshots()
        resultat = self.etat()
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIn("aucun instantané", resultat["avertissement"])

    def test_allume_sans_cle(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z", {"fetes": {}}))
        resultat = self.etat()
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIn("messages.silence", resultat["avertissement"])

    def test_json_illisible(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z", "{pas du json"))
        resultat = self.etat()
        self.assertEqual(resultat["jours"], frozenset())
        self.assertIn("illisibles", resultat["avertissement"])

    def test_dernier_instantane_par_valide_le_puis_par_id(self):
        self.fonctions(True)
        # Le plus récent par valide_le gagne, même inséré en premier.
        self.snapshots(
            ("2026-12-28T10:00:00.000Z", regles(["2026-12-31"])),
            ("2026-12-23T10:00:00.000Z", regles(JOURS)),
        )
        self.assertEqual(self.etat()["jours"], liste(["2026-12-31"]))

    def test_meme_valide_le_le_plus_grand_id_gagne(self):
        self.fonctions(True)
        self.snapshots(
            ("2026-12-28T10:00:00.000Z", regles(["2026-12-31"])),
            ("2026-12-28T10:00:00.000Z", regles(["2027-01-01"])),
        )
        self.assertEqual(self.etat()["jours"], liste(["2027-01-01"]))

    def test_valeur_datee(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z",
                        regles(JOURS, depuis="2026-12-28")))
        self.assertEqual(self.etat("2026-12-27")["jours"], frozenset())
        self.assertEqual(self.etat("2026-12-28")["jours"], liste(JOURS))

    def test_date_impossible_ignoree(self):
        self.fonctions(True)
        self.snapshots(("2026-12-23T10:00:00.000Z",
                        regles(["2026-02-31", "abc", "2026-12-31", 5, None])))
        self.assertEqual(self.etat()["jours"], liste(["2026-12-31"]))

    def test_lire_ne_leve_jamais(self):
        # Connexion fermée : aucune exception, aucun silence.
        self.db.close()
        self.assertEqual(js.lire(self.db, D("2026-12-31"), self.config),
                         frozenset())
        self.db = sqlite3.connect(":memory:")


if __name__ == "__main__":
    unittest.main()
