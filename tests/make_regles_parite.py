#!/usr/bin/env python3
"""
Fabrique tests/fixtures/regles_parite.json (E01 story 1.2) : les constantes de
l'ancien moteur Python, que regles/base.yaml doit reproduire, et les répartitions
que l'ancien générateur donne pour des membres fictifs. Les tests Node comparent
le nouveau calcul à ce fichier ; tests/test_regles_parite.py vérifie qu'il est à jour.

Aucune base, aucun prénom réel : seulement des constantes et trois membres fictifs.

Usage : python3 tests/make_regles_parite.py [--verifier]
"""

import json
import sys
from datetime import timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "engine"))

import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402

FICHIER = ROOT / "tests" / "fixtures" / "regles_parite.json"
MEMBRES = ("M1", "M2", "M3")
CYCLES_GENERES = 6
ECHEANCE_DE_FETE = {"2026-12-27": "2026-12-31"}


def construire():
    obligations = json.loads((ROOT / "config" / "obligations.json").read_text(encoding="utf-8"))
    premiere = rules.all_allocations(MEMBRES)[0]
    plan = rules.build_plan(premiere, MEMBRES)
    base = rules.CLEANING_ANCHOR + timedelta(days=rules.CLEANING_INTERVAL_DAYS)
    cycles = []

    for rang, repartition in enumerate(plan):
        dimanche = base + timedelta(days=rules.CLEANING_INTERVAL_DAYS * rang)
        cycles.append({
            "dimanche": dimanche.isoformat(),
            "echeance": ECHEANCE_DE_FETE.get(
                dimanche.isoformat(), (dimanche + timedelta(days=6)).isoformat()
            ),
            "repartition": dict(repartition),
        })

    historique = [dict(repartition) for repartition in plan]
    generes = variants.generate(historique, MEMBRES, CYCLES_GENERES)
    dimanche = variants.VARIANTS_START

    suite = []

    for repartition in generes:
        suite.append({"dimanche": dimanche.isoformat(), "repartition": dict(repartition)})
        dimanche += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    retard = obligations["retard"]
    cadence = obligations["obligations"]["vacuum_regular"]["cadence"]

    return {
        "_note": "Fabriqué par tests/make_regles_parite.py, ne pas modifier à la main.",
        "constantes": {
            "grosses": list(rules.HEAVY_TASKS),
            "petites": list(rules.LIGHT_TASKS),
            "ancre": rules.CLEANING_ANCHOR.isoformat(),
            "rythme": rules.CLEANING_INTERVAL_DAYS,
            "textiles_tache": rules.TEXTILES_TASK,
            "textiles_depuis": rules.TEXTILES_SINCE.isoformat(),
            "horizon_variete": variants.HORIZON,
            "volets_ancre": obligations["obligations"]["shutters"]["anchor"]["day"],
            "retard_seuil": retard["threshold"],
            "retard_depuis": retard["since"],
            "aspirateur_premier_jour": cadence["first_day"],
            "aspirateur_dernier_jour": cadence["final_day"],
        },
        "membres": list(MEMBRES),
        "cycles_poses": cycles,
        "cycles_generes": suite,
    }


def main(argv):
    contenu = json.dumps(construire(), ensure_ascii=False, indent=2, sort_keys=True) + "\n"

    if "--verifier" in argv:
        if not FICHIER.exists() or FICHIER.read_text(encoding="utf-8") != contenu:
            print("regles_parite.json n'est pas à jour : relancer tests/make_regles_parite.py")

            return 1

        return 0

    FICHIER.write_text(contenu, encoding="utf-8")

    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
