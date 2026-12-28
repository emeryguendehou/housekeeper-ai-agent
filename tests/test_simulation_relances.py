#!/usr/bin/env python3
"""
Housekeeper — jumeau Python de la simulation des relances (E01, story 1.3).

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_simulation_relances.py' -v

Le test Node (app/test/toursSimulation.test.js) joue des scénarios de 30 jours
sur une base jetable (déclarations du jour et antidatées, ✅ tardifs, annulations,
aspirateur du grand ménage, agent arrêté certains jours) et note, chaque jour, ce
que voit le lecteur Node : événements, tours du moteur, rappels déjà envoyés, puis
le rappel d'aspirateur et le samedi des textiles qu'il calcule. Ce test rejoue les
mêmes entrées avec le lecteur Python (obligation_rules) et exige le même
destinataire, la même étape, la même échéance, la même empreinte d'état, et que le
texte du rappel se construise sans erreur (obligation_texts, comme le fait
obligations_prepare). La trace vient de tests/fixtures/simulation_relances.json
(régénérée par HK_SIM_ECRIRE_REFERENCE=<fichier> côté Node). Une grande passe se
rejoue avec SIM_TRACE=<fichier> (trace de HK_SIM_TRACE). Aucune base, aucun envoi.
"""

import json
import os
import sys
import unittest

from datetime import date
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
FIXTURE = ROOT / "tests" / "fixtures" / "simulation_relances.json"
FIXTURE_ABSENCES = ROOT / "tests" / "fixtures" / "simulation_absences.json"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402


def lire_trace(variable="SIM_TRACE", defaut=FIXTURE):
    chemin = Path(os.environ[variable]) if os.environ.get(variable) else defaut

    return json.loads(chemin.read_text(encoding="utf-8"))


class SimulationRelancesTests(unittest.TestCase):
    def test_python_rejoue_la_trace_de_node(self):
        self.rejouer(lire_trace())

    def test_python_rejoue_la_trace_de_node_avec_des_absences(self):
        # E04 T1 : mêmes scénarios avec des absences tirées au hasard. Les tours du moteur écrits par Node tiennent
        # déjà compte des absents ; le lecteur Python doit désigner le même destinataire, à la même étape.
        self.rejouer(lire_trace("SIM_TRACE_ABS", FIXTURE_ABSENCES))

    def rejouer(self, trace):
        config = rules.load_config()
        self.assertTrue(trace, "trace vide")

        aspirateur = textiles = textes = 0

        for entree in trace:
            jour = date.fromisoformat(entree["jour"])
            contexte = f"scénario {entree['scenario']} jour {entree['jour']}"

            python = rules.cadence_reminder(
                config, "vacuum_regular", entree["evenements"], entree["annules"], 0, jour,
                entree["rappels"], None, entree["moteur"],
            )
            node = entree["aspirateur"]

            if node is None:
                self.assertIsNone(python, contexte)
            else:
                self.assertIsNotNone(python, contexte)
                for cle in ("holder", "stage", "deadline", "state_ref", "last_done_day", "missed_count"):
                    self.assertEqual(python[cle], node[cle], f"{contexte} {cle}")

                aspirateur += 1
                final = python["stage"] == "final"
                texte = texts.vacuum_text(
                    python["holder"], python["last_done_day"], final=final, day=entree["jour"],
                    deadline=None if final else python["deadline"],
                    grand_menage=rules.is_grand_menage_week(config, jour), missed=python["missed_count"],
                )
                self.assertTrue(texte.startswith(python["holder"]), contexte)
                textes += 1

            samedi_node = entree["textiles"]

            if samedi_node is not None:
                samedi = rules.saturday_turn(config, "laundry", jour, entree["moteur"])

                for cle in ("eligible", "holder", "reason"):
                    self.assertEqual(samedi[cle], samedi_node[cle], f"{contexte} textiles {cle}")

                textiles += 1

        # La trace exerce vraiment les deux lecteurs.
        self.assertGreater(aspirateur, 20)
        self.assertGreater(textiles, 20)
        self.assertEqual(textes, aspirateur)


if __name__ == "__main__":
    unittest.main()
