#!/usr/bin/env python3
"""
Génère la fixture partagée des rappels des tours (phase 6, étapes E7, E9 et
E10) :
  tests/fixtures/obligation_reminder_cases.json
    - heure de départ des rappels (18:00 en semaine, 10:00 le week-end) ;
    - semaines de grand ménage et samedis des textiles (rotation) ;
    - aspirateur d'entretien : rappel du 3e et du 4e jour selon le dernier
      passage noté (jour par jour sur des scénarios) ;
    - déséquilibre des poubelles et du lave-vaisselle : candidats, empreinte
      d'état et position de chaque membre selon des scénarios ;
    - textes de référence (golden).
La suite JS (obligationReminders.test.js) rejoue les règles et les
empreintes ; la suite Python compare ce fichier à sa régénération.

Aucune donnée réelle, aucune base. Usage :
  make_obligation_reminder_fixtures.py [<dépôt> [<dossier de sortie>]]
"""

import json
import sys

from datetime import date, timedelta
from pathlib import Path


def build(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import obligation_rules as rules
    import obligation_texts as texts

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    order = config["order"]
    event_id = [0]

    def ev(obligation, member, day, voided=False):
        event_id[0] += 1
        return {
            "id": event_id[0], "obligation": obligation, "action": "done",
            "day": day, "performed_by": member, "declared_by": member,
            "voided": voided,
        }

    def split(events):
        return (
            [{k: v for k, v in e.items() if k != "voided"} for e in events],
            [e["id"] for e in events if e["voided"]],
        )

    # --- heures de départ -------------------------------------------------
    start = date(2026, 12, 7)
    hours = [
        {"day": (start + timedelta(days=i)).isoformat(),
         "not_before": rules.reminder_not_before(
             config, start + timedelta(days=i))}
        for i in range(14)
    ]

    # --- semaines de grand ménage et samedis ------------------------------
    first = date(2026, 11, 22)
    weeks = [
        {"day": (first + timedelta(days=i)).isoformat(),
         "grand_menage_week": rules.is_grand_menage_week(
             config, first + timedelta(days=i))}
        for i in range(0, 200)
    ]
    saturdays = []

    for i in range(0, 300):
        day = first + timedelta(days=i)
        turn = rules.saturday_turn(config, "laundry", day)

        if day.weekday() == 5 or i % 11 == 0:
            saturdays.append(turn)

    # --- aspirateur d'entretien -------------------------------------------
    cadence = []

    def cadence_scenario(name, events, first_day, last_day, baselines=(),
                         unsent=()):
        # Chaque rappel dû part (statut sent), sauf les jours de `unsent`
        # (panne, envoi ambigu ou refusé).
        rows, voided = split(events)
        after, since = rules.latest_baseline(baselines, "vacuum_regular")
        days, reminders = [], []
        current = date.fromisoformat(first_day)

        while current <= date.fromisoformat(last_day):
            due = rules.cadence_reminder(
                config, "vacuum_regular", rows, voided, after, current,
                reminders, since,
            )
            days.append({"day": current.isoformat(), "due": due})

            if due and current.isoformat() not in unsent:
                reminders.append({
                    "obligation": "vacuum_regular", "member": due["holder"],
                    "day": current.isoformat(),
                })

            current += timedelta(days=1)

        cadence.append({
            "name": name, "events": rows, "voided": voided,
            "baselines": list(baselines), "reminders": reminders,
            "days": days,
        })

    cadence_scenario("aucun passage noté", [], "2026-12-08", "2026-12-20")
    cadence_scenario(
        "Alex passe le 12/12", [ev("vacuum_regular", "Alex", "2026-12-12")],
        "2026-12-10", "2026-12-24",
    )
    cadence_scenario(
        "Alex le 12/12 puis Bruno le 15/12 (repart le décompte)",
        [ev("vacuum_regular", "Alex", "2026-12-12"),
         ev("vacuum_regular", "Bruno", "2026-12-15")],
        "2026-12-10", "2026-12-26",
    )
    cadence_scenario(
        "passage annulé : le décompte revient au passage précédent",
        [ev("vacuum_regular", "Alex", "2026-12-12"),
         ev("vacuum_regular", "Bruno", "2026-12-15", voided=True)],
        "2026-12-10", "2026-12-26",
    )
    cadence_scenario(
        "trois passages en semaine de grand ménage",
        [ev("vacuum_regular", "Alex", "2026-12-13"),
         ev("vacuum_regular", "Bruno", "2026-12-16"),
         ev("vacuum_regular", "Chris", "2026-12-20")],
        "2026-12-12", "2027-01-03",
    )

    cadence_scenario(
        "personne ne déclare : les tours tournent et les oublis s'ajoutent",
        [], "2026-12-13", "2027-01-05",
    )
    cadence_scenario(
        "rappel jamais parti : aucun tour manqué", [], "2026-12-13",
        "2026-12-24", unsent=("2026-12-13", "2026-12-14", "2026-12-15"),
    )
    cadence_scenario(
        "second rappel non parti : le tour reste manqué", [], "2026-12-13",
        "2026-12-20", unsent=("2026-12-14",),
    )
    cadence_scenario(
        "déclaration tardive de l'ancien titulaire",
        [ev("vacuum_regular", "Alex", "2026-12-15")],
        "2026-12-13", "2026-12-28",
    )
    cadence_scenario(
        "une autre personne déclare pendant le tour",
        [ev("vacuum_regular", "Chris", "2026-12-13")],
        "2026-12-13", "2026-12-28",
    )
    cadence_scenario(
        "deux tours manqués par la même personne : aucun rattrapage",
        [ev("vacuum_regular", "Bruno", "2026-12-15"),
         ev("vacuum_regular", "Chris", "2026-12-18"),
         ev("vacuum_regular", "Bruno", "2026-12-26"),
         ev("vacuum_regular", "Chris", "2026-12-29")],
        "2026-12-13", "2027-01-04",
    )
    cadence_scenario(
        "remise à zéro : les oublis d'avant ne comptent plus", [],
        "2026-12-13", "2026-12-24",
        baselines=({"obligation": "vacuum_regular", "after_event_id": 0,
                    "created_at": "2026-12-18T10:00:00+01:00"},),
    )

    # --- « prochain » : textiles (samedi) et aspirateur -------------------
    states = []

    for name, events, reminders, day in (
        ("avant tout rappel", [], [], "2026-12-13"),
        ("Alex n'a rien déclaré", [],
         [("Alex", "2026-12-13"), ("Alex", "2026-12-14")], "2026-12-15"),
        ("le rappel du jour ne change rien", [],
         [("Alex", "2026-12-13"), ("Bruno", "2026-12-15")], "2026-12-15"),
        ("après le premier samedi des textiles", [], [], "2026-12-27"),
        ("samedi 9 janvier", [], [], "2027-01-09"),
    ):
        rows, voided = split(events)
        sent = [
            {"obligation": "vacuum_regular", "member": m, "day": d}
            for m, d in reminders
        ]
        state = rules.state_on(
            config, day, rows, voided, reminders=sent
        )
        states.append({
            "name": name, "day": day, "events": rows, "voided": voided,
            "reminders": sent,
            "vacuum": state["vacuum_regular"]["prochain"],
            "laundry": state["laundry"]["prochain"],
            "laundry_saturday": state["laundry"]["prochain_samedi"],
        })

    # --- déséquilibre ------------------------------------------------------
    retard = []

    def retard_scenario(name, obligation, events, day, baselines=(),
                        history=()):
        rows, voided = split(events)
        candidates = rules.retard_alert_candidates(
            config, obligation, rows, voided, list(baselines), day,
            list(history),
        )
        epoch = max(
            (b["after_event_id"] for b in baselines
             if b["obligation"] == obligation), default=0,
        )
        state = rules.turn_state(
            config, obligation, rows, voided, epoch, day
        )
        top = max(state["faits"].values())
        positions = {
            m: {
                "level": state["retard"][m],
                "state_ref": rules.retard_state_ref(
                    m, state["faits"][m], top, epoch),
            }
            for m in order
        }
        retard.append({
            "name": name, "obligation": obligation, "events": rows,
            "voided": voided, "baselines": list(baselines),
            "history": list(history), "day": day,
            "candidates": candidates, "positions": positions,
        })

    three = [ev("dishwasher", "Alex", d)
             for d in ("2026-12-10", "2026-12-11", "2026-12-12")]
    retard_scenario("trois tours d'Alex : Bruno et Chris à 3",
                    "dishwasher", three, "2026-12-12")
    retard_scenario("deux tours seulement : rien", "dishwasher", three[:2],
                    "2026-12-12")
    retard_scenario(
        "Bruno a pris un tour : seul Chris reste à 3", "dishwasher",
        three + [ev("dishwasher", "Bruno", "2026-12-12")], "2026-12-12",
    )
    retard_scenario(
        "poubelles : quatre tours d'Alex, Bruno et Chris à 4", "bins",
        [ev("bins", "Alex", d) for d in (
            "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11")],
        "2026-12-12",
    )
    four = three + [ev("dishwasher", "Alex", "2026-12-13")]
    sent_level3 = [{"obligation": "dishwasher", "member": "Bruno",
                    "level": 3, "epoch": 0, "day": "2026-12-11"}]
    retard_scenario("message déjà parti au niveau 3, même écart : rien pour Bruno",
                    "dishwasher", three, "2026-12-13", history=sent_level3)
    retard_scenario("écart passé à 4 mais moins de 3 jours après : rien",
                    "dishwasher", four, "2026-12-13", history=sent_level3)
    retard_scenario("écart passé à 4 et 3 jours après : un nouveau message",
                    "dishwasher", four, "2026-12-14", history=sent_level3)
    retard_scenario("égalité en tête : deux meneurs", "dishwasher",
                    [ev("dishwasher", "Alex", "2026-12-10"),
                     ev("dishwasher", "Alex", "2026-12-11"),
                     ev("dishwasher", "Alex", "2026-12-12"),
                     ev("dishwasher", "Chris", "2026-12-10"),
                     ev("dishwasher", "Chris", "2026-12-11"),
                     ev("dishwasher", "Chris", "2026-12-12")],
                    "2026-12-13")
    baseline = {"obligation": "dishwasher",
                "after_event_id": max(e["id"] for e in three),
                "created_at": "2026-12-14T10:00:00+01:00"}
    after = [ev("dishwasher", "Bruno", d) for d in (
        "2026-12-15", "2026-12-16", "2026-12-17")]
    retard_scenario(
        "après une remise à zéro : le décompte repart, texte depuis le 14/12",
        "dishwasher", three + after, "2026-12-18", baselines=[baseline],
        history=sent_level3,
    )
    retard_scenario("tour annulé : l'écart baisse", "dishwasher",
                    [ev("dishwasher", "Alex", "2026-12-10"),
                     ev("dishwasher", "Alex", "2026-12-11"),
                     ev("dishwasher", "Alex", "2026-12-12", voided=True)],
                    "2026-12-12")
    retard_scenario("l'aspirateur n'a pas de message de déséquilibre",
                    "vacuum_regular",
                    [ev("vacuum_regular", "Alex", d) for d in (
                        "2026-12-10", "2026-12-11", "2026-12-12")],
                    "2026-12-12")

    # --- textes de référence ----------------------------------------------
    body = {
        "laundry": {n: texts.laundry_text(n) for n in order},
        "vacuum": [
            {"name": n, "last_day": last, "final": final,
             "day": day, "deadline": deadline, "grand_menage": grand,
             "missed": missed,
             "body": texts.vacuum_text(
                 n, last, final, day=day, deadline=deadline,
                 grand_menage=grand, missed=missed)}
            for n in order
            for grand, missed in ((False, 0), (True, 0), (True, 1), (False, 2))
            # 3e jour après le départ de la cadence (10/12), ou après le
            # dernier passage : l'échéance est le 4e jour.
            for last, day, deadline in (
                (None, "2026-12-13", "2026-12-14"),
                ("2026-12-12", "2026-12-15", "2026-12-16"),
            )
            for final in (False, True)
        ],
        "retard": [
            {"obligation": o, "name": n, "level": level, "leaders": leaders,
             "since": since,
             "body": texts.retard_text(o, n, level, leaders, since)}
            for o in ("bins", "dishwasher")
            for n, leaders in (
                ("Chris", ["Alex"]), ("Alex", ["Bruno"]),
                ("Bruno", ["Alex", "Chris"]),
            )
            for level in (1, 3, 4)
            for since in ("2026-11-30", "2026-12-14")
        ],
    }

    return {
        "_format": "obligation_reminder_cases_v1",
        "_note": "Généré par make_obligation_reminder_fixtures.py. Ne pas éditer.",
        "hours": hours,
        "weeks": weeks,
        "saturdays": saturdays,
        "cadence": cadence,
        "states": states,
        "retard": retard,
        "texts": body,
    }


def main(repo, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "obligation_reminder_cases.json").write_text(
        json.dumps(build(repo), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print("fixture écrite :", out / "obligation_reminder_cases.json")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    main(
        sys.argv[1] if len(sys.argv) > 1 else root,
        sys.argv[2] if len(sys.argv) > 2 else root / "tests" / "fixtures",
    )
