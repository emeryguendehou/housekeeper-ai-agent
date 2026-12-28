#!/usr/bin/env python3
"""
Housekeeper — E03 étape B, parité « mes prochains rappels » (agent Node,
app/src/prochainsRappels.js) avec le moteur Python.

La fixture tests/fixtures/prochains_rappels_cases.json contient une base fictive
(cycle du 27/12, volets, textiles, remplacement d'un jour) et, pour chaque membre,
les rappels privés que les aperçus Python annoncent du 28/12 au 04/01
(preview-messages pour le grand ménage, preview-obligation-messages pour les volets
et les textiles ; l'aspirateur n'est pas comparé : l'agent ne le lit qu'après la
bascule). La suite JS (app/test/e03ProchainsRappels.test.js) construit la même base
et doit trouver les mêmes jours, les mêmes sujets et les mêmes heures de départ.
Ce fichier compare la fixture à sa régénération.

Bases temporaires, membres fictifs. Aucun envoi, aucune lecture de la vraie base.
    python3 -B -m unittest discover -s tests -p 'test_prochains_rappels.py' -v
"""

import json
import re
import sqlite3
import sys

from datetime import date
from pathlib import Path

from test_e6_obligation_messages import STAMP, set_switches
from test_e7_reminders import REMINDERS_ON, RBase
from test_production_prepare import FIXTURES, ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import notification_manager as nm  # noqa: E402
import obligations_prepare as prepare  # noqa: E402

FIXTURE = FIXTURES / "prochains_rappels_cases.json"
JOURS = 8
NOMS = {1: "Alex", 2: "Bruno", 3: "Chris"}
SUJETS = {
    "prod:remind:": "grand_menage",
    "ob:shutters:eve:": "volets",
    "ob:laundry:nudge:": "textiles",
}
ON = {
    **REMINDERS_ON,
    "shutters__reminders": True,
    "shutters__planning": True,
}


class Parite(RBase):

    def cycle(self, sunday, saturday):
        conn = sqlite3.connect(self.db)

        for code, name in (
            ("bathroom", "Alex"), ("toilets", "Alex"),
            ("kitchen", "Bruno"), ("vacuum_deep", "Bruno"),
            ("common", "Chris"), ("mop", "Chris"),
        ):
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at,"
                " status, cleaning, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)",
                (f"cleaning:{sunday}:{code}", code, name,
                 f"{saturday}T12:00:00+01:00", STAMP, STAMP),
            )

        conn.commit()
        conn.close()

    def construire(self, scenario):
        conn = sqlite3.connect(self.db)
        # Le cycle du 13/12 est écarté (tâches annulées) : seul celui du 27/12 est ouvert.
        conn.execute(
            "UPDATE tm_tasks SET status = 'cancelled' WHERE id LIKE 'cleaning:2026-12-13:%'"
        )

        if scenario == "janvier":
            # Semaine sans grand ménage : le samedi 09/01 est un samedi des textiles.
            conn.execute(
                "UPDATE tm_tasks SET status = 'cancelled' WHERE id LIKE 'cleaning:2026-12-27:%'"
            )

        conn.commit()
        conn.close()

        if scenario == "janvier":
            self.cycle("2027-01-10", "2027-01-16")
        else:
            self.cycle("2026-12-27", "2027-01-02")

        set_switches(self.db, **ON)
        # Un remplacement : le 31/12, Bruno prend les volets.
        self.add_override("2026-12-31", "Bruno")

    def attendu(self, debut):
        """{ membre: [[jour, sujet, heure de départ]] } lu dans les aperçus."""

        attendu = {nom: [] for nom in NOMS.values()}
        sorties = (
            nm.preview_messages(self.db, date.fromisoformat(debut), JOURS),
            prepare.preview(self.db, debut, JOURS),
        )

        for sortie in sorties:
            jour = None
            courant = None

            for ligne in str(sortie).splitlines():
                titre = re.match(r"^=== .* \((\d{4}-\d{2}-\d{2})\) ===$", ligne)

                if titre:
                    jour, courant = titre.group(1), None
                    continue

                message = re.match(r"^\[(\w+)\] .*\(((?:prod|ob):[^)]*)\)", ligne)

                if message:
                    cle = message.group(2)
                    sujet = next((v for k, v in SUJETS.items() if cle.startswith(k)), None)
                    courant = [message.group(1), sujet, jour] if sujet else None
                    continue

                depart = re.match(r"^Départ : à partir de (\d{2}:\d{2})$", ligne)

                if depart and courant:
                    attendu[courant[0]].append([courant[2], courant[1], depart.group(1)])
                    courant = None

        return {nom: sorted(liste) for nom, liste in attendu.items()}

    def scenario(self, nom, debut):
        self.construire(nom)
        conn = sqlite3.connect(self.db)
        setup = [
            ligne for ligne in conn.iterdump()
            if ligne not in ("BEGIN TRANSACTION;", "COMMIT;")
        ]
        conn.close()

        return {
            "nom": nom,
            "maintenant": f"{debut}T08:00:00Z",
            "jours": JOURS,
            "setup": setup,
            "attendu": self.attendu(debut),
        }

    NOM = "fin_decembre"
    DEBUT = "2026-12-28"

    def fixture(self):
        return self.scenario(self.NOM, self.DEBUT)

    def enregistre(self):
        contenu = json.loads(FIXTURE.read_text(encoding="utf-8"))

        return next(x for x in contenu["scenarios"] if x["nom"] == self.NOM)

    def test_la_fixture_est_celle_du_moteur(self):
        self.assertEqual(self.enregistre(), self.fixture())

    def test_les_apercus_annoncent_quelque_chose_pour_chacun(self):
        attendu = self.fixture()["attendu"]

        for nom, liste in attendu.items():
            sujets = {s for _, s, _ in liste}
            self.assertIn("grand_menage", sujets, nom)
            self.assertIn("volets", sujets, nom)

        # Le remplacement du 31/12 porte sur le jour 31 : la veille est donnée le 30.
        self.assertTrue(any(s == "volets" and j == "2026-12-30" for j, s, _ in attendu["Bruno"]))


class PariteJanvier(Parite):
    """Semaine sans grand ménage : un samedi des textiles dans la fenêtre."""

    NOM = "janvier"
    DEBUT = "2027-01-04"

    def test_les_apercus_annoncent_quelque_chose_pour_chacun(self):
        attendu = self.fixture()["attendu"]
        sujets = {s for liste in attendu.values() for _, s, _ in liste}

        self.assertIn("textiles", sujets)
        self.assertIn("grand_menage", sujets)
        self.assertIn("volets", sujets)


def ecrire():
    """Régénère la fixture (voir tests/make_prochains_rappels_fixtures.py)."""

    scenarios = []

    for classe in (Parite, PariteJanvier):
        cas = classe("test_la_fixture_est_celle_du_moteur")
        cas.setUp()

        try:
            scenarios.append(cas.fixture())
        finally:
            cas.tearDown()

    FIXTURE.write_text(
        json.dumps({"scenarios": scenarios}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    import unittest

    unittest.main()
