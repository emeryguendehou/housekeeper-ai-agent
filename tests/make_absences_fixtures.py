#!/usr/bin/env python3
"""
Génère la fixture partagée des absences (E04 tranche T1) :
  tests/fixtures/absences_cases.json
    - présences : absents, présents et membres du jour selon des listes d'absences ;
    - retour d'absence : bonus de chaque membre revenu, compté une seule fois ;
    - états des poubelles et du lave-vaisselle avec absences : comptes, retard,
      prochain titulaire, absents, membres au seuil de retard ;
    - positions de retard d'un membre (niveau, empreinte d'état, absent), chacune
      rattachée à l'un des états ci-dessus par son rang.
La suite JS (e04Absences.test.js) rejoue ces cas ; la suite Python compare ce
fichier à sa régénération.

Aucune donnée réelle, aucune base. Usage :
  make_absences_fixtures.py [<dépôt> [<dossier de sortie>]]
"""

import json
import random
import sys

from datetime import date, timedelta
from pathlib import Path

GRAINE = 20261227
DEBUT = date(2026, 12, 1)


def jour(decalage):
    return (DEBUT + timedelta(days=decalage)).isoformat()


def build(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import absences as ab
    import obligation_rules as rules

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    order = config["order"]
    hasard = random.Random(GRAINE)

    def absences_au_hasard():
        liste = []

        for _ in range(hasard.randint(0, 3)):
            debut = hasard.randint(0, 50)
            fin = None if hasard.random() < 0.15 else debut + hasard.randint(0, 12)
            liste.append({
                "membre": hasard.choice(order),
                "debut": jour(debut),
                "fin": None if fin is None else jour(fin),
            })

        return liste

    presences = []

    for _ in range(40):
        absences = absences_au_hasard()
        d = jour(hasard.randint(0, 70))
        presences.append({
            "absences": absences,
            "jour": d,
            "absents": ab.absents_le(order, absences, d),
            "presents": ab.presents_le(order, absences, d),
            "membres_du_jour": ab.membres_du_jour(order, absences, d),
        })

    def evenements_au_hasard(nom, depart=0):
        liste = []
        courant = depart

        for rang in range(hasard.randint(0, 24)):
            courant += hasard.randint(0, 3)
            liste.append({
                "id": depart + rang + 1,
                "obligation": nom,
                "action": "done",
                "day": jour(courant),
                "performed_by": hasard.choice(order),
                "declared_by": "x",
            })

        return liste

    retour = []

    for _ in range(60):
        evenements = evenements_au_hasard("bins")
        absences = absences_au_hasard()
        d = jour(hasard.randint(10, 75))

        def comptes_au(fin, evenements=evenements):
            return {
                m: sum(
                    1 for e in evenements
                    if e["performed_by"] == m and e["day"] <= fin
                )
                for m in order
            }

        retour.append({
            "evenements": [
                {"jour": e["day"], "membre": e["performed_by"]}
                for e in evenements
            ],
            "absences": absences,
            "jour": d,
            "bonus": ab.bonus_de_retour(order, absences, d, comptes_au),
        })

    simples = [
        nom for nom, spec in config["obligations"].items()
        if spec["kind"] == rules.KIND_TURNS
        and "cadence" not in spec and "saturday_rotation" not in spec
    ]
    etats = []
    positions = []

    for _ in range(120):
        nom = hasard.choice(simples)
        evenements = evenements_au_hasard(nom)
        absences = absences_au_hasard()
        d = jour(hasard.randint(5, 75))
        etat = rules.turn_state(config, nom, evenements, (), 0, d, absences)
        alertes = [
            {"membre": m, "retard": n}
            for m, n in rules.retard_alerts(config, etat)
        ]
        etats.append({
            "obligation": nom,
            "evenements": evenements,
            "absences": absences,
            "jour": d,
            "faits": etat["faits"],
            "retard": etat["retard"],
            "prochain": etat["prochain"],
            "absents": etat.get("absents"),
            "alertes": alertes,
        })

        top = max(etat["faits"].values())

        for membre in order:
            positions.append({
                "etat": len(etats) - 1,
                "membre": membre,
                "niveau": etat["retard"][membre],
                "faits": etat["faits"][membre],
                "top": top,
                "empreinte": rules.retard_state_ref(
                    membre, etat["faits"][membre], top, 0
                ),
                "absent": membre in etat.get("absents", []),
            })

    return {
        "membres": order,
        "presences": presences,
        "retour": retour,
        "etats": etats,
        "positions": positions,
    }


def main():
    repo = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
    sortie = Path(sys.argv[2]) if len(sys.argv) > 2 else repo / "tests" / "fixtures"
    sortie.mkdir(parents=True, exist_ok=True)
    texte = json.dumps(build(repo), ensure_ascii=False, indent=1) + "\n"
    (sortie / "absences_cases.json").write_text(texte, encoding="utf-8")
    print(f"{sortie / 'absences_cases.json'} écrit.")


if __name__ == "__main__":
    main()
