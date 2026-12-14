#!/usr/bin/env python3
"""
Génère la fixture partagée du transport des obligations (phase 6, E6/E8) :
  tests/fixtures/obligation_delivery_cases.json
    pour des jours de livraison (dont la semaine du 12 au 20/12/2026, les
    dimanches jusqu'au 28/02/2027 et le passage à l'heure d'été du
    28/03/2027), avec ou sans remplacement : clés, heure de départ, texte
    (golden), empreinte d'état (state_ref), titulaire. La suite JS
    (obligationOutbox.test.js) rejoue l'empreinte et le titulaire.

Aucune donnée réelle, aucune base. Usage :
  make_obligation_delivery_fixtures.py [<dépôt> [<dossier de sortie>]]
Le test tests/test_e6_obligation_messages.py régénère et compare.
"""

import json
import sys

from datetime import date, timedelta
from pathlib import Path


def build(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import obligation_rules as rules
    import obligation_texts as texts
    import obligations_prepare as prepare

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    members = {
        name: {"id": index + 1, "name": name}
        for index, name in enumerate(config["order"])
    }

    overrides = [
        {"obligation": "shutters", "day": "2026-12-15", "member": "Chris",
         "revoked_at": None},
        {"obligation": "shutters", "day": "2026-12-16", "member": "Alex",
         "revoked_at": "2026-12-10T10:00:00+01:00"},
        {"obligation": "shutters", "day": "2026-12-20", "member": "Alex",
         "revoked_at": None},
    ]
    days = {date(2026, 12, 12) + timedelta(days=i) for i in range(10)}
    days |= {
        date(2026, 12, 13) + timedelta(days=7 * i) for i in range(12)
    }
    days |= {date(2027, 3, 25) + timedelta(days=i) for i in range(6)}
    cases = []

    for with_overrides in (False, True):
        active = overrides if with_overrides else []

        for day in sorted(days):
            wanted, notes = prepare.desired_deliveries(
                config, day, members, active, set()
            )
            cases.append({
                "delivery_day": day.isoformat(),
                "overrides": active,
                "deliveries": [
                    {
                        key: delivery[key] for key in (
                            "delivery_key", "kind", "audience", "member",
                            "target_day", "not_before", "state_ref", "body",
                        )
                    }
                    for delivery in wanted
                ],
                "notes": notes,
            })

    return {
        "_format": "obligation_delivery_cases_v1",
        "_note": "Généré par make_obligation_delivery_fixtures.py. Ne pas éditer.",
        "settings": rules.message_settings(config),
        "text_cases": [
            {"name": name, "replaced": replaced, "target_day": target_day,
             "body": texts.eve_text(name, target_day, replaced)}
            for target_day in ("2026-12-12", "2027-01-01")
            for name in config["order"]
            for replaced in [None] + [
                other for other in config["order"] if other != name
            ]
        ],
        "cases": cases,
    }


def main(repo, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "obligation_delivery_cases.json").write_text(
        json.dumps(build(repo), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print("fixture écrite :", out / "obligation_delivery_cases.json")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    main(
        sys.argv[1] if len(sys.argv) > 1 else root,
        sys.argv[2] if len(sys.argv) > 2 else root / "tests" / "fixtures",
    )
