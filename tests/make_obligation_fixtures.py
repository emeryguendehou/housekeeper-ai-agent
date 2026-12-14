#!/usr/bin/env python3
"""
Génère la fixture partagée des règles d'obligations (phase 6, E1) :
  tests/fixtures/obligation_cases.json
    titulaires calendaires sur ~150 dates, remplacements, scénarios de
    tours (égalités, annulations, remises à zéro, retards), tous
    calculés par engine/obligation_rules.py. La suite JS (étape E2) les
    rejouera à l'identique.

Aucune donnée réelle, aucune base, aucun aléa non fixé (graine 20261209).
Usage : make_obligation_fixtures.py [<dépôt> [<dossier de sortie>]]
Le test tests/test_obligation_rules.py régénère et compare.
"""

import json
import random
import sys

from datetime import date, timedelta
from pathlib import Path


def build(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import obligation_rules as rules

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    order = config["order"]
    anchor = config["obligations"]["shutters"]["anchor"]

    # --- calendrier : 120 jours depuis le 23/11/2026, plus les passages
    # à l'heure d'été (28/03/2027) et d'hiver (31/10/2027).
    days = {date(2026, 11, 23) + timedelta(days=i) for i in range(120)}
    days |= {date(2027, 3, 26) + timedelta(days=i) for i in range(5)}
    days |= {date(2027, 10, 29) + timedelta(days=i) for i in range(5)}
    calendar = [
        {
            "day": d.isoformat(),
            "holder": rules.calendar_holder(config, "shutters", d)["holder"],
        }
        for d in sorted(days)
    ]

    overrides = [
        {"obligation": "shutters", "day": "2026-12-15", "member": "Chris",
         "revoked_at": None},
        {"obligation": "shutters", "day": "2026-12-16", "member": "Alex",
         "revoked_at": "2026-12-10T10:00:00+01:00"},
    ]
    override_cases = [
        {
            "overrides": overrides,
            "day": d,
            "expected": rules.calendar_holder(config, "shutters", d, overrides),
        }
        for d in (
            "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17",
            "2026-12-18",
        )
    ]

    # --- tours
    def ev(i, obligation, who, day, action="done"):
        return {
            "id": i, "obligation": obligation, "action": action,
            "day": day, "performed_by": who if action == "done" else None,
        }

    seed_bins = [
        ev(1, "bins", "Alex", "2026-11-30"),
        ev(2, "bins", "Bruno", "2026-12-02"),
        ev(3, "bins", "Chris", "2026-12-05"),
        ev(4, "bins", "Alex", "2026-12-08"),
    ]
    seed_dish = [
        ev(5, "dishwasher", "Alex", "2026-11-30"),
        ev(6, "dishwasher", "Bruno", "2026-12-02"),
        ev(7, "dishwasher", "Chris", "2026-12-03"),
        ev(8, "dishwasher", "Alex", "2026-12-04"),
        ev(9, "dishwasher", "Bruno", "2026-12-05"),
        ev(10, "dishwasher", "Chris", "2026-12-06"),
    ]

    scenarios = [
        ("vide", "bins", [], [], 0, None),
        ("amorcage_poubelles", "bins", seed_bins + seed_dish, [], 0, None),
        ("amorcage_lave_vaisselle", "dishwasher", seed_bins + seed_dish, [], 0, None),
        ("amorcage_poubelles_au_05_12", "bins", seed_bins, [], 0, "2026-12-05"),
        ("meme_personne_deux_fois", "bins", seed_bins + [
            ev(11, "bins", "Alex", "2026-12-09"),
            ev(12, "bins", "Alex", "2026-12-10"),
        ], [], 0, None),
        ("annulation_du_dernier", "bins", seed_bins, [4], 0, None),
        ("annulation_au_milieu", "bins", seed_bins, [2], 0, None),
        ("remise_a_zero", "bins", seed_bins, [], 4, None),
        ("remise_a_zero_puis_un_passage", "bins", seed_bins + [
            ev(11, "bins", "Bruno", "2026-12-09"),
        ], [], 4, None),
        ("signalement_ignore", "bins", seed_bins + [
            ev(11, "bins", None, "2026-12-09", action="need"),
        ], [], 0, None),
        ("retard_au_seuil", "dishwasher", [
            ev(1, "dishwasher", "Alex", "2026-12-01"),
            ev(2, "dishwasher", "Alex", "2026-12-02"),
            ev(3, "dishwasher", "Alex", "2026-12-03"),
        ], [], 0, None),
        ("retard_sous_le_seuil", "dishwasher", [
            ev(1, "dishwasher", "Alex", "2026-12-01"),
            ev(2, "dishwasher", "Alex", "2026-12-02"),
        ], [], 0, None),
        ("egalite_trois_vers_deux", "laundry", [
            ev(1, "laundry", "Bruno", "2026-12-12"),
        ], [], 0, None),
        ("evenement_apres_le_jour", "bins", seed_bins, [], 0, "2026-12-01"),
    ]

    rng = random.Random(20261209)

    for n in range(30):
        obligation = rng.choice(["bins", "dishwasher", "vacuum_regular", "laundry"])
        events = []
        current = date(2026, 12, 1)

        for i in range(1, rng.randint(1, 18) + 1):
            current += timedelta(days=rng.randint(0, 3))
            events.append(ev(i, obligation, rng.choice(order), current.isoformat()))

        voided = sorted(rng.sample(
            [e["id"] for e in events], k=rng.randint(0, min(3, len(events)))
        ))
        baseline = rng.choice([0, 0, 0, rng.randint(0, len(events))])
        scenarios.append((f"alea_{n:02d}", obligation, events, voided, baseline, None))

    turn_cases = []

    for name, obligation, events, voided, baseline, on_day in scenarios:
        turn_cases.append({
            "name": name,
            "obligation": obligation,
            "events": events,
            "voided_ids": voided,
            "baseline_after_id": baseline,
            "on_day": on_day,
            "expected": rules.turn_state(
                config, obligation, events, voided, baseline, on_day
            ),
            "alerts": [
                {"member": m, "retard": n} for m, n in rules.retard_alerts(
                    config,
                    rules.turn_state(
                        config, obligation, events, voided, baseline, on_day
                    ),
                )
            ],
        })

    return {
        "_format": "obligation_cases_v1",
        "_note": "Généré par make_obligation_fixtures.py. Ne pas éditer.",
        "config": {
            "order": order,
            "shutters_anchor": anchor,
            "retard_threshold": config["retard"]["threshold"],
            "retard_alert_obligations": config["retard"]["alert_obligations"],
        },
        "calendar": calendar,
        "calendar_overrides": override_cases,
        "turns": turn_cases,
    }


def main(repo, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "obligation_cases.json").write_text(
        json.dumps(build(repo), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print("fixtures écrites :", out / "obligation_cases.json")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    main(
        sys.argv[1] if len(sys.argv) > 1 else root,
        sys.argv[2] if len(sys.argv) > 2 else root / "tests" / "fixtures",
    )
