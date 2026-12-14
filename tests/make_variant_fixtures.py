"""
Génère la fixture dorée des variantes du grand ménage (aucune donnée réelle) :
  tests/fixtures/cleaning_variants_expected.json
    les 100 premiers cycles depuis le 13/12/2026 : les 3 premiers sont ceux
    du plan figé, les 97 suivants viennent de engine/cleaning_variants.py.
Usage : make_variant_fixtures.py <dépôt> <dossier de sortie>
Le test tests/test_cleaning_variants.py régénère et compare : toute
modification de l'algorithme casse ce test et oblige à changer
GENERATOR_VERSION puis à régénérer la fixture.
"""

import json
import sys
from datetime import date, timedelta
from pathlib import Path

repo = Path(sys.argv[1])
out = Path(sys.argv[2])
sys.path.insert(0, str(repo / "engine"))

import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402

MEMBERS = ("Alex", "Bruno", "Chris")
TARGET = (
    "bathroom=Alex,toilets=Alex,"
    "kitchen=Bruno,vacuum_deep=Bruno,"
    "common=Chris,mop=Chris"
)
CYCLES = 100


def build():
    plan = rules.build_plan(rules.parse_allocation(TARGET), MEMBERS, "vary")
    generated = variants.generate(plan, MEMBERS, CYCLES - len(plan))
    cycles = []
    sunday = date(2026, 12, 13)

    for index, allocation in enumerate(plan + generated):
        cycles.append({
            "sunday": sunday.isoformat(),
            "source": "plan" if index < len(plan) else "variants",
            "allocation": rules.format_allocation(allocation),
        })
        sunday += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    return {
        "generator_version": variants.GENERATOR_VERSION,
        "horizon": variants.HORIZON,
        "members": list(MEMBERS),
        "cycles": cycles,
    }


(out / "cleaning_variants_expected.json").write_text(
    json.dumps(build(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
)
