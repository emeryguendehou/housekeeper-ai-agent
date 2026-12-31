#!/usr/bin/env python3
"""
Housekeeper — tests de scripts/hk_releve_okr8.py (E08, story 8.3, relevé d'OKR-8).

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest tests.test_releve_okr8 -v

Toutes les bases sont créées par le test dans un dossier temporaire. Aucune base
réelle n'est ouverte.

Ce que le test prouve :
- les fonctions allumées sont listées « par l'état », les éteintes ou sans ligne
  en base n'y sont pas ;
- les règles du dernier instantané seulement sont listées, une fois chacune ;
- une règle dont un outil rend seulement l'effet est écrite « non » avec l'outil,
  et n'entre pas dans le pourcentage ;
- le pourcentage et les totaux sont justes, aussi quand il n'y a rien ;
- le relevé ne change pas la base et refuse d'écrire (lecture seule) ;
- base absente, table absente, instantané illisible : un message ou une liste
  vide, jamais une trace d'erreur ;
- la sortie ne contient ni numéro ni identifiant WhatsApp.
"""

import hashlib
import io
import json
import re
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import hk_releve_okr8 as releve  # noqa: E402

RE_NUMERO = re.compile(r"\+\d[\d .-]{7,}\d|\d{10,}|@s\.whatsapp\.net|@g\.us")

SCHEMA = """
CREATE TABLE rg_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  empreinte TEXT NOT NULL,
  regles_json TEXT NOT NULL,
  valide_le TEXT NOT NULL,
  fichiers_json TEXT NOT NULL,
  UNIQUE (foyer_id, empreinte)
);
CREATE TABLE sw_fonctions (
  nom TEXT PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  allumee INTEGER NOT NULL CHECK (allumee IN (0, 1)),
  cle_operation TEXT NOT NULL,
  mis_a_jour TEXT NOT NULL
);
"""

ANCIEN = {
    "format": "regles-v1",
    "cycle": {"rythme": {"valeur": 14, "depuis": "2026-11-29", "id": "cycle.rythme"}},
}

RECENT = {
    "format": "regles-v1",
    "cycle": {
        "rythme": {"valeur": 14, "depuis": "2026-11-29", "pourquoi": "x", "id": "cycle.rythme"},
        "ancre": {"valeur": "2026-11-29", "depuis": "2026-11-29", "id": "cycle.ancre"},
    },
    "taches": {
        "bathroom": {
            "taille": {"valeur": "grosse", "depuis": "2026-11-29", "id": "taches.bathroom.taille"},
            "inclut": [{"valeur": ["textiles"], "depuis": "2026-12-13", "id": "taches.bathroom.inclut"}],
        }
    },
    "tours_quotidien": {
        "poubelles": {"seuil": {"valeur": 3, "depuis": "2026-11-30", "id": "tours_quotidien.poubelles.seuil"}}
    },
    "fetes": {"valeur": ["2027-01-01"], "depuis": "2026-12-08", "id": "fetes"},
    "messages": {"silence": {"valeur": ["2026-12-31"], "depuis": "2026-12-23", "id": "messages.silence"}},
}

FONCTIONS = {
    "fonctions": [
        {"nom": "volets", "libelle": "volets", "anciens": []},
        {"nom": "bilans", "libelle": "bilans", "anciens": []},
        {"nom": "silence_fetes", "libelle": "silence des jours de fête", "anciens": []},
        {"nom": "donnees", "libelle": "données", "anciens": []},
    ]
}


class ReleveBase(unittest.TestCase):
    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.addCleanup(self.dossier.cleanup)
        self.racine = Path(self.dossier.name)
        self.base = self.racine / "copie.sqlite"
        self.fonctions = self.racine / "fonctions.json"
        self.fonctions.write_text(json.dumps(FONCTIONS), encoding="utf-8")

        db = sqlite3.connect(self.base)
        db.executescript(SCHEMA)
        for nom, allumee in (("volets", 1), ("bilans", 0), ("donnees", 1), ("inconnue_du_fichier", 1)):
            db.execute(
                "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'k', 'x')",
                (nom, allumee),
            )
        db.execute(
            "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le, fichiers_json) VALUES ('aaaaaaaa11', ?, '2026-12-21T23:40:26Z', '[]')",
            (json.dumps(ANCIEN),),
        )
        db.execute(
            "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le, fichiers_json) VALUES ('bbbbbbbb22', ?, '2026-12-27T10:45:42Z', '[]')",
            (json.dumps(RECENT),),
        )
        db.commit()
        db.close()

    def lancer(self, *options, base=None):
        sortie, erreur = io.StringIO(), io.StringIO()
        with redirect_stdout(sortie), redirect_stderr(erreur):
            code = releve.main(["--db", str(base or self.base), "--fonctions", str(self.fonctions), *options])
        return code, sortie.getvalue(), erreur.getvalue()

    def json(self, **kwargs):
        code, sortie, erreur = self.lancer("--format", "json", **kwargs)
        self.assertEqual(code, 0, erreur)
        return json.loads(sortie)


class ContenuTest(ReleveBase):
    def test_fonctions_allumees_seulement_par_l_etat(self):
        donnees = self.json()
        self.assertEqual(
            [(f["nom"], f["verifiable"]) for f in donnees["fonctions"]],
            [("donnees", "par l'état"), ("volets", "par l'état")],
        )

    def test_regles_du_dernier_instantane_une_fois_chacune(self):
        donnees = self.json()
        self.assertEqual(donnees["instantane"]["id"], 2)
        self.assertEqual(donnees["instantane"]["empreinte"], "bbbbbbbb")
        self.assertEqual(
            [r["id"] for r in donnees["regles"]],
            ["cycle.ancre", "cycle.rythme", "fetes", "messages.silence",
             "taches.bathroom.inclut", "taches.bathroom.taille", "tours_quotidien.poubelles.seuil"],
        )

    def test_effet_seulement_n_est_pas_compte(self):
        donnees = self.json()
        regles = {r["id"]: r for r in donnees["regles"]}
        self.assertEqual(regles["tours_quotidien.poubelles.seuil"]["verifiable"], "non")
        self.assertEqual(regles["tours_quotidien.poubelles.seuil"]["effet_seulement"], "get_household_turns")
        self.assertEqual(regles["taches.bathroom.taille"]["effet_seulement"], "get_cleaning_tasks")
        self.assertEqual(regles["cycle.ancre"]["effet_seulement"], "get_cleaning_tasks")
        self.assertNotIn("effet_seulement", regles["fetes"])
        self.assertNotIn("effet_seulement", regles["messages.silence"])

    def test_pourcentages(self):
        comptes = self.json()["comptes"]
        self.assertEqual(comptes["fonctions"], {"total": 2, "verifiables": 2, "pourcentage": 100})
        self.assertEqual(comptes["regles"], {"total": 7, "verifiables": 0, "pourcentage": 0})
        self.assertEqual(comptes["ensemble"], {"total": 9, "verifiables": 2, "pourcentage": 22})

    def test_regles_visibles_allumee_toutes_les_regles_par_une_question(self):
        fonctions = dict(FONCTIONS)
        fonctions["fonctions"] = FONCTIONS["fonctions"] + [
            {"nom": "regles_visibles", "libelle": "règles visibles avec leur raison", "anciens": ["rules.show"]}
        ]
        self.fonctions.write_text(json.dumps(fonctions), encoding="utf-8")
        db = sqlite3.connect(self.base)
        db.execute(
            "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('regles_visibles', 1, 'k', 'x')"
        )
        db.commit()
        db.close()

        donnees = self.json()
        self.assertEqual({r["outil"] for r in donnees["regles"]}, {"get_household_rules"})
        self.assertEqual(donnees["comptes"]["regles"], {"total": 7, "verifiables": 7, "pourcentage": 100})

    def test_regle_dont_un_outil_rend_la_valeur_est_comptee(self):
        avant = dict(releve.PAR_QUESTION_VALEUR)
        self.addCleanup(lambda: (releve.PAR_QUESTION_VALEUR.clear(), releve.PAR_QUESTION_VALEUR.update(avant)))
        releve.PAR_QUESTION_VALEUR["fetes"] = "un_outil_de_test"

        donnees = self.json()
        regle = next(r for r in donnees["regles"] if r["id"] == "fetes")
        self.assertEqual(regle["verifiable"], "par une question")
        self.assertEqual(regle["outil"], "un_outil_de_test")
        self.assertEqual(donnees["comptes"]["regles"]["verifiables"], 1)

    def test_texte_lisible_en_francais(self):
        code, sortie, _ = self.lancer()
        self.assertEqual(code, 0)
        self.assertRegex(sortie, r"^Relevé d'OKR-8, \w+ \d+(er)? \w+ \d{4}\.")
        self.assertIn("Fonctions allumées : 2 sur 2 vérifiables, soit 100 %.", sortie)
        self.assertIn("Règles du foyer : 0 sur 7 vérifiables, soit 0 %.", sortie)
        self.assertIn("  - volets : par l'état", sortie)
        self.assertIn("  - tours_quotidien.poubelles.seuil : non (effet seulement, outil get_household_turns)", sortie)
        self.assertIn("instantané 2 (bbbbbbbb)", sortie)

    def test_date_en_toutes_lettres(self):
        from datetime import datetime
        from zoneinfo import ZoneInfo

        self.assertEqual(
            releve.jour_en_toutes_lettres(datetime(2027, 1, 1, 9, 0, tzinfo=ZoneInfo("Europe/Paris"))),
            "vendredi 1er janvier 2027",
        )
        self.assertEqual(
            releve.jour_en_toutes_lettres(datetime(2026, 12, 27, 9, 0, tzinfo=ZoneInfo("Europe/Paris"))),
            "dimanche 27 décembre 2026",
        )

    def test_aucun_numero_ni_identifiant(self):
        _, sortie, _ = self.lancer()
        self.assertIsNone(RE_NUMERO.search(sortie))


class LectureSeuleTest(ReleveBase):
    def empreinte(self):
        return hashlib.sha256(self.base.read_bytes()).hexdigest()

    def test_la_base_ne_change_pas(self):
        avant = self.empreinte()
        self.lancer()
        self.lancer("--format", "json")
        self.assertEqual(self.empreinte(), avant)

    def test_connexion_en_lecture_seule(self):
        db = releve.ouvrir_en_lecture_seule(self.base)
        self.addCleanup(db.close)
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('x', 1, 'k', 'x')")
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("DELETE FROM rg_snapshots")

    def test_deux_executions_donnent_le_meme_relevé(self):
        premier = self.json()
        second = self.json()
        self.assertEqual(premier, second)


class CasLimitesTest(ReleveBase):
    def test_base_absente(self):
        code, sortie, erreur = self.lancer(base=self.racine / "absente.sqlite")
        self.assertEqual(code, 2)
        self.assertEqual(sortie, "")
        self.assertIn("Base introuvable", erreur)
        self.assertNotIn("Traceback", erreur)

    def test_tables_absentes(self):
        vide = self.racine / "vide.sqlite"
        sqlite3.connect(vide).close()
        code, sortie, _ = self.lancer(base=vide)
        self.assertEqual(code, 0)
        self.assertIn("aucun instantané enregistré", sortie)
        self.assertIn("Fonctions allumées : aucune.", sortie)
        self.assertIn("Ensemble : aucune.", sortie)

        donnees = json.loads(self.lancer("--format", "json", base=vide)[1])
        self.assertIsNone(donnees["comptes"]["ensemble"]["pourcentage"])

    def test_instantane_illisible(self):
        db = sqlite3.connect(self.base)
        db.execute(
            "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le, fichiers_json) VALUES ('cccccccc33', '{pas du json', 'x', '[]')"
        )
        db.commit()
        db.close()
        code, sortie, _ = self.lancer()
        self.assertEqual(code, 0)
        self.assertIn("(instantané illisible)", sortie)

    def test_fichier_de_fonctions_illisible(self):
        self.fonctions.write_text("{pas du json", encoding="utf-8")
        code, sortie, erreur = self.lancer()
        self.assertEqual(code, 2)
        self.assertNotIn("Traceback", erreur)

    def test_script_reel_sur_les_fichiers_du_depot_sans_base_reelle(self):
        """Les vrais fichiers de configuration, sur une base d'essai : les 22 fonctions déclarées sont connues."""
        declarees = json.loads((ROOT / "config" / "fonctions.json").read_text(encoding="utf-8"))["fonctions"]
        db = sqlite3.connect(self.base)
        for entree in declarees:
            db.execute(
                "INSERT OR REPLACE INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'k', 'x')",
                (entree["nom"],),
            )
        db.commit()
        db.close()
        code, sortie, erreur = self.lancer("--fonctions", str(ROOT / "config" / "fonctions.json"))
        self.assertEqual(code, 0, erreur)
        self.assertIn(f"Fonctions allumées : {len(declarees)} sur {len(declarees)} vérifiables, soit 100 %.", sortie)


if __name__ == "__main__":
    unittest.main()
