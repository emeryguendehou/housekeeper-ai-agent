#!/usr/bin/env python3
"""
Génère la fixture partagée des vacances (E04 tranche T5) :
  tests/fixtures/vacances_cases.json
    - jours sans tour : selon des listes d'absences et la valeur de la règle absences.seul_present
      (libre, rotation ou absente), le jour a-t-il un tour, et qui tourne (membres du jour) ;
    - planning de la semaine : les sept titulaires, dont des jours vides, et le texte du message
      (jours vides omis).
La suite JS (e04Vacances.test.js) rejoue ces cas ; la suite Python compare ce fichier à sa régénération.
Le fichier absences_cases.json n'est pas touché.

Aucune donnée réelle, aucune base. Usage :
  make_vacances_fixtures.py [<dépôt> [<dossier de sortie>]]
"""

import json
import random
import sys

from datetime import date, timedelta
from pathlib import Path

GRAINE = 20261228
DEBUT = date(2026, 12, 28)


def jour(decalage):
    return (DEBUT + timedelta(days=decalage)).isoformat()


def build(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import absences as ab
    import obligation_rules as rules
    import obligation_texts as texts

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    order = config["order"]
    hasard = random.Random(GRAINE)
    valeurs = ["libre", "rotation", None]
    sans_tour = []

    for _ in range(150):
        absences = []

        for _ in range(hasard.randint(2, 9)):
            debut = hasard.randint(0, 10)
            fin = None if hasard.random() < 0.1 else debut + hasard.randint(4, 16)
            absences.append({
                "membre": hasard.choice(order),
                "debut": jour(debut),
                "fin": None if fin is None else jour(fin),
            })

        d = jour(hasard.randint(0, 20))
        seul = hasard.choice(valeurs)
        sans_tour.append({
            "absences": absences,
            "jour": d,
            "seul_present": seul,
            "sans_tour": ab.sans_tour_le(order, absences, d, seul),
            "membres_du_jour": ab.membres_du_jour(order, absences, d, {"seul_present": seul}),
        })

    noms = list(order) + [""]
    planning = []

    for _ in range(40):
        titulaires = [hasard.choice(noms) for _ in range(7)]

        if not any(titulaires):
            titulaires[hasard.randint(0, 6)] = hasard.choice(order)

        planning.append({
            "titulaires": titulaires,
            "texte": texts.planning_text(titulaires, omit_empty=True),
        })

    return {"membres": order, "sans_tour": sans_tour, "planning": planning}


def main():
    repo = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
    sortie = Path(sys.argv[2]) if len(sys.argv) > 2 else repo / "tests" / "fixtures"
    sortie.mkdir(parents=True, exist_ok=True)
    texte = json.dumps(build(repo), ensure_ascii=False, indent=1) + "\n"
    (sortie / "vacances_cases.json").write_text(texte, encoding="utf-8")
    print(f"{sortie / 'vacances_cases.json'} écrit.")


if __name__ == "__main__":
    main()
