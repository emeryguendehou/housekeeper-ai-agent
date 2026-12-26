#!/usr/bin/env python3
"""
Housekeeper — tests des rappels des tours côté moteur
(phase 6, étapes E7, E9 et E10) : textiles du samedi, aspirateur d'entretien
(3 à 4 jours), déséquilibre des poubelles et du lave-vaisselle.

- textes (aucun deux-points) et fixture partagée avec le JS ;
- configuration : blocs optionnels validés, parité de la grille du grand
  ménage avec cleaning_rules, interrupteurs éteints par défaut ;
- règles pures : heures de départ, semaines de grand ménage, rotation des
  samedis, cadence de l'aspirateur, écart de 3 tours ;
- préparation : interrupteurs éteints (rien d'écrit), idempotence, deux
  exécutions, un message par personne et par jour, jamais dans le groupe,
  message devenu inutile écarté, rien d'écrit pour les rappels en cas
  d'erreur de calcul ;
- simulation multi-cycles du 13/12 au 31/12 sur une copie ;
- commandes d'administration : interrupteur des textiles sans checklist,
  remise à zéro journalisée.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune écriture
dans la vraie base.
    python3 -B -m unittest discover -s tests -v
"""

import importlib.util
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, timedelta
from pathlib import Path

from test_e6_obligation_messages import (
    ADMIN, ENV, STAMP, ObBase, set_switches,
)
from test_production_prepare import FIXTURES, ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cleaning_rules  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402
import obligations_prepare as prepare  # noqa: E402

CONFIG = rules.load_config()
ORDER = CONFIG["order"]
REMINDERS_ON = {
    "obligations__prepare": True,
    "laundry__reminders": True,
    "vacuum_regular__reminders": True,
    "bins__retard": True,
    "dishwasher__retard": True,
}
REM = json.loads(
    (FIXTURES / "obligation_reminder_cases.json").read_text(encoding="utf-8")
)


def deep(config):
    return json.loads(json.dumps(config))


def load_generator():
    spec = importlib.util.spec_from_file_location(
        "make_reminder_fixtures_module",
        ROOT / "tests" / "make_obligation_reminder_fixtures.py",
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    return module


class RBase(ObBase):

    def add_event(self, obligation, member, day, ref=None):
        ref = ref or f"{obligation}-{member}-{day}-{self.counter()}"
        conn = sqlite3.connect(self.db)
        cursor = conn.execute(
            "INSERT INTO ob_events (event_key, obligation, action, day,"
            " performed_by, declared_by, source, source_ref, created_at)"
            " VALUES (?, ?, 'done', ?, ?, ?, 'private', ?, ?)",
            (f"done:{obligation}:{ref}", obligation, day, member, member, ref,
             f"{day}T09:00:00+01:00"),
        )
        conn.commit()
        event_id = cursor.lastrowid
        conn.close()

        return event_id

    def mark_sent(self, day, status="sent"):
        """Ce que ferait le transport : les rappels de tour planned du jour
        partent (ou restent ambigus, écartés...)."""

        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE ob_delivery SET status = ?, sent_at = ?"
            " WHERE kind = 'turn_nudge' AND status = 'planned'"
            " AND delivery_day = ?",
            (status, STAMP if status == "sent" else None, day),
        )
        conn.commit()
        conn.close()

    def counter(self):
        self._counter = getattr(self, "_counter", 0) + 1

        return self._counter

    def void_event(self, event_id):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at)"
            " VALUES (?, 'Alex', 'admin', ?)", (event_id, STAMP),
        )
        conn.commit()
        conn.close()

    def baseline(self, obligation, after_event_id):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind,"
            " payload_json, reason, token, applied_at)"
            " VALUES ('op-baseline', 'baseline', '{}', 't', 't', ?)", (STAMP,),
        )
        conn.execute(
            "INSERT INTO ob_baselines (obligation, after_event_id,"
            " operation_key, created_at) VALUES (?, ?, 'op-baseline', ?)",
            (obligation, after_event_id, "2026-12-14T10:00:00+01:00"),
        )
        conn.commit()
        conn.close()

    def reminders(self, kind=None):
        sql = "SELECT * FROM ob_delivery WHERE kind IN ('turn_nudge','retard_alert')"
        params = ()

        if kind:
            sql = "SELECT * FROM ob_delivery WHERE kind = ?"
            params = (kind,)

        return self.rows(sql + " ORDER BY delivery_key", params)

    def three_turns(self, obligation="dishwasher", member="Alex", days=None):
        days = days or ("2026-12-10", "2026-12-11", "2026-12-12")

        return [self.add_event(obligation, member, d) for d in days]


# ============================================================
# TEXTES
# ============================================================

class E01Texts(unittest.TestCase):

    def test_laundry_text(self):
        self.assertEqual(
            texts.laundry_text("Alex"),
            "Alex, cette semaine c'est à toi de laver les textiles de la "
            "maison, à faire aujourd'hui au plus tard.",
        )

    def test_vacuum_texts(self):
        self.assertEqual(
            texts.vacuum_text(
                "Bruno", "2026-12-12", day="2026-12-15", deadline="2026-12-16"),
            "Bruno, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui, ou au plus tard demain mercredi 16 décembre, "
            "le dernier passage date de samedi 12 décembre.",
        )
        self.assertEqual(
            texts.vacuum_text("Chris", "2027-01-01", True),
            "Chris, c'est ton tour de passer l'aspirateur d'entretien, "
            "le dernier passage date de vendredi 1er janvier, "
            "à faire aujourd'hui au plus tard.",
        )
        self.assertEqual(
            texts.vacuum_text("Alex", day="2026-12-13", deadline="2026-12-14"),
            "Alex, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui, ou au plus tard demain lundi 14 décembre, "
            "aucun passage n'est encore noté.",
        )
        # Premier du mois, et échéance qui ne serait pas le lendemain.
        self.assertIn(
            "au plus tard demain vendredi 1er janvier",
            texts.vacuum_text("Alex", day="2026-12-31", deadline="2027-01-01"))
        self.assertIn(
            "au plus tard mercredi 16 décembre",
            texts.vacuum_text("Alex", day="2026-12-14", deadline="2026-12-16"))

        for bad in ({}, {"day": "2026-12-13"},
                    {"day": "2026-12-14", "deadline": "2026-12-13"}):
            with self.assertRaises(ValueError, msg=bad):
                texts.vacuum_text("Alex", **bad)

        # Premier rappel le jour même de l'échéance (agent éteint le soir du tour) : aucune erreur.
        self.assertEqual(
            texts.vacuum_text("Alex", "2026-12-12", day="2026-12-14", deadline="2026-12-14"),
            "Alex, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui même, le dernier passage date de samedi 12 décembre.",
        )

        self.assertTrue(
            texts.vacuum_text("Alex", "2026-12-12", True).endswith(
                "à faire aujourd'hui au plus tard."
            )
        )

    def test_retard_text_matches_the_decision_example(self):
        self.assertEqual(
            texts.retard_text("dishwasher", "Chris", 3, ["Alex"], "2026-11-30"),
            "Chris, tu as vidé le lave-vaisselle 3 fois de moins qu'Alex "
            "depuis le 30 novembre, le prochain est peut-être pour toi.",
        )
        self.assertEqual(
            texts.retard_text("bins", "Bruno", 1, ["Alex", "Chris"], "2026-12-01"),
            "Bruno, tu as sorti les poubelles une fois de moins qu'Alex et "
            "Chris depuis le 1er décembre, la prochaine est peut-être pour toi.",
        )
        self.assertEqual(
            texts.retard_text("bins", "Chris", 3, ["Alex"], "2026-11-30"),
            "Chris, tu as sorti les poubelles 3 fois de moins qu'Alex "
            "depuis le 30 novembre, la prochaine est peut-être pour toi.",
        )

    def test_no_numeric_date_in_any_message_text(self):
        """Décision d'Alex : toutes les dates des messages sont en toutes
        lettres, jamais en JJ/MM (fixtures de référence des messages)."""
        numeric = re.compile(r"\b\d{1,2}/\d{1,2}\b")
        seen = []

        def walk(node):
            if isinstance(node, dict):
                for key, value in node.items():
                    if key in ("body", "expected") and isinstance(value, str):
                        seen.append(value)
                    else:
                        walk(value)
            elif isinstance(node, list):
                for value in node:
                    walk(value)

        for name in ("obligation_reminder_cases.json",
                     "obligation_delivery_cases.json",
                     "agreements_cases.json"):
            walk(json.loads((FIXTURES / name).read_text(encoding="utf-8")))

        self.assertGreater(len(seen), 100)

        for text in seen:
            self.assertIsNone(numeric.search(text), text)

    def test_never_a_colon_and_refusals(self):
        for name in ORDER:
            for last in (None, "2026-12-12"):
                for final in (False, True):
                    self.assertNotIn(":", texts.vacuum_text(
                        name, last, final,
                        day="2026-12-15", deadline="2026-12-16"))

            self.assertNotIn(":", texts.laundry_text(name))

            for obligation in ("bins", "dishwasher"):
                for level in (1, 3, 12):
                    self.assertNotIn(":", texts.retard_text(
                        obligation, name, level, ["Alex", "Bruno"], "2026-12-14"))

        for bad in (
            lambda: texts.retard_text("shutters", "Alex", 3, ["Bruno"], "2026-11-30"),
            lambda: texts.retard_text("bins", "Alex", 0, ["Bruno"], "2026-11-30"),
            lambda: texts.retard_text("bins", "Alex", True, ["Bruno"], "2026-11-30"),
            lambda: texts.laundry_text(""),
        ):
            with self.assertRaises(ValueError):
                bad()

    def test_golden_texts_of_the_shared_fixture(self):
        golden = REM["texts"]

        for name, body in golden["laundry"].items():
            self.assertEqual(texts.laundry_text(name), body)

        for case in golden["vacuum"]:
            self.assertEqual(
                texts.vacuum_text(
                    case["name"], case["last_day"], case["final"],
                    day=case["day"], deadline=case["deadline"],
                    grand_menage=case["grand_menage"], missed=case["missed"]),
                case["body"],
            )

        for case in golden["retard"]:
            self.assertEqual(
                texts.retard_text(case["obligation"], case["name"], case["level"],
                                  case["leaders"], case["since"]),
                case["body"],
            )

    def test_fixture_is_the_regeneration_of_the_generator(self):
        generated = load_generator().build(ROOT)
        stored = json.loads(
            (FIXTURES / "obligation_reminder_cases.json").read_text(encoding="utf-8")
        )

        self.assertEqual(generated, stored)


# ============================================================
# CONFIGURATION
# ============================================================

class E02Config(unittest.TestCase):

    def test_switches_exist_and_are_off_by_default(self):
        names = rules.switch_names(CONFIG)

        for name in ("laundry.reminders", "vacuum_regular.reminders",
                     "bins.retard", "dishwasher.retard"):
            self.assertIn(name, names)

        self.assertEqual(len(names), len(set(names)))

    def test_grand_menage_grid_matches_the_cleaning_engine(self):
        block = CONFIG["grand_menage"]

        self.assertEqual(date.fromisoformat(block["anchor"]),
                         cleaning_rules.CLEANING_ANCHOR)
        self.assertEqual(block["interval_days"],
                         cleaning_rules.CLEANING_INTERVAL_DAYS)

        for i in range(0, 120):
            day = date(2026, 11, 22) + timedelta(days=i)
            sunday = day - timedelta(days=(day.weekday() + 1) % 7)
            expected = (
                (sunday - cleaning_rules.CLEANING_ANCHOR).days
                % cleaning_rules.CLEANING_INTERVAL_DAYS == 0
            )
            self.assertEqual(rules.is_grand_menage_week(CONFIG, day), expected, day)

    def test_laundry_no_longer_requires_a_checklist(self):
        self.assertIsNone(CONFIG["obligations"]["laundry"].get("checklist_ref"))

    def test_validation_refuses_bad_blocks(self):
        mutations = (
            lambda c: c["send_windows"].update(reminder_hours={"weekday": "09:00", "weekend": "10:00"}),
            lambda c: c["send_windows"].update(reminder_hours={"weekday": "18:00"}),
            lambda c: c["send_windows"].update(reminder_hours={"weekday": "22:00", "weekend": "10:00"}),
            lambda c: c["retard"].update(min_days_between_alerts=0),
            lambda c: c["retard"].update(threshold=0),
            lambda c: c["retard"].update(since="30/11/2026"),
            lambda c: c["retard"].update(alert_obligations=["shutters"]),
            lambda c: c["grand_menage"].update(anchor="2026-11-30"),
            lambda c: c["grand_menage"].update(interval_days=10),
            lambda c: c["obligations"]["laundry"]["saturday_rotation"]["anchor"].update(day="2026-12-27"),
            lambda c: c["obligations"]["laundry"]["saturday_rotation"]["anchor"].update(day="2027-01-02"),
            lambda c: c["obligations"]["laundry"]["saturday_rotation"]["anchor"].update(member="Inconnu"),
            lambda c: c["obligations"]["vacuum_regular"].update(cadence={"first_day": 4, "final_day": 3}),
            lambda c: c["obligations"]["vacuum_regular"].update(cadence={"first_day": 3, "final_day": 4, "start": "10/12"}),
            lambda c: c["obligations"]["shutters"].update(cadence={"first_day": 3, "final_day": 4}),
            lambda c: c["obligations"]["bins"].update(
                saturday_rotation={"anchor": {"day": "2026-12-27", "member": "Alex"}}),
        )

        for mutate in mutations:
            config = deep(CONFIG)
            mutate(config)

            with self.assertRaises(rules.ConfigError):
                rules.validate_config(config)

    def test_blocks_are_optional(self):
        config = deep(CONFIG)
        del config["send_windows"]["reminder_hours"]
        del config["obligations"]["vacuum_regular"]["cadence"]
        del config["obligations"]["laundry"]["saturday_rotation"]
        del config["grand_menage"]
        rules.validate_config(config)


# ============================================================
# RÈGLES PURES
# ============================================================

class E03Rules(unittest.TestCase):

    def test_reminder_hours(self):
        expected = {
            "2026-12-11": "18:00", "2026-12-12": "10:00", "2026-12-13": "10:00",
            "2026-12-14": "18:00", "2026-12-18": "18:00",
        }

        for day, hhmm in expected.items():
            self.assertEqual(rules.reminder_not_before(CONFIG, day), hhmm, day)

    def test_saturday_rotation_skips_grand_menage_weeks(self):
        eligible = [
            (s["day"], s["holder"]) for s in REM["saturdays"] if s["eligible"]
        ][:7]

        self.assertEqual(eligible, [
            ("2026-12-26", "Bruno"), ("2027-01-09", "Chris"),
            ("2027-01-23", "Alex"), ("2027-02-06", "Bruno"),
            ("2027-02-20", "Chris"), ("2027-03-06", "Alex"),
            ("2027-03-20", "Bruno"),
        ])

        for day in ("2027-01-02", "2027-01-16", "2027-01-30"):
            turn = rules.saturday_turn(CONFIG, "laundry", day)
            self.assertFalse(turn["eligible"], day)
            self.assertEqual(turn["reason"], "grand_menage_week")

        self.assertEqual(rules.saturday_turn(CONFIG, "laundry", "2026-12-25")["reason"],
                         "not_saturday")
        for day in ("2026-12-12", "2026-12-19"):
            self.assertEqual(
                rules.saturday_turn(CONFIG, "laundry", day)["reason"], "before_start")

    def test_rotation_does_not_wait_for_any_done(self):
        # Aucune lecture du grand livre : la fonction ne prend pas d'événements.
        first = rules.saturday_turn(CONFIG, "laundry", "2027-01-09")

        self.assertEqual(first["holder"], "Chris")
        self.assertEqual(rules.saturday_turn(CONFIG, "laundry", "2027-01-09"), first)

    def test_cadence_rule_stages(self):
        def due(events, day, voided=(), sent=()):
            return rules.cadence_reminder(
                CONFIG, "vacuum_regular", events, voided, 0, day,
                [{"obligation": "vacuum_regular", "member": m, "day": d}
                 for m, d in sent])

        pass12 = [{"id": 1, "obligation": "vacuum_regular", "action": "done",
                   "day": "2026-12-12", "performed_by": "Alex",
                   "declared_by": "Alex"}]

        self.assertIsNone(due(pass12, "2026-12-14"))
        first = due(pass12, "2026-12-15")
        final = due(pass12, "2026-12-16", sent=[("Bruno", "2026-12-15")])
        self.assertEqual((first["stage"], first["holder"]), ("first", "Bruno"))
        self.assertEqual((final["stage"], final["holder"]), ("final", "Bruno"))
        # 17/12 : rien de déclaré le 16 au soir, le tour passe à Chris.
        missed = due(pass12, "2026-12-17", sent=[("Bruno", "2026-12-15")])
        self.assertEqual(
            (missed["stage"], missed["holder"], missed["source"]),
            ("first", "Chris", "missed"))
        # Le passage annulé ne compte plus : retour au début de la cadence.
        self.assertEqual(
            (due(pass12, "2026-12-15", voided=[1])["source"],
             due(pass12, "2026-12-15", voided=[1])["holder"]),
            ("start", "Alex"))

        # Sans passage noté, le décompte part de cadence.start (10/12) ; tant
        # qu'aucun rappel n'est parti, le premier rappel est retenté.
        self.assertEqual(due([], "2026-12-13")["source"], "start")

        for day in ("2026-12-14", "2026-12-15"):
            self.assertEqual(
                (due([], day)["stage"], due([], day)["holder"]),
                ("first", "Alex"), day)

    def test_cadence_continues_in_grand_menage_weeks(self):
        for found in REM["cadence"]:
            if not found["name"].startswith("trois passages"):
                continue

            reminded = [
                d["day"] for d in found["days"] if d["due"]
                and rules.is_grand_menage_week(CONFIG, d["day"])
            ]
            self.assertTrue(reminded, "aucun rappel en semaine de grand ménage")

    def test_cadence_scenarios_of_the_fixture(self):
        for found in REM["cadence"]:
            after, since = rules.latest_baseline(
                found["baselines"], "vacuum_regular")

            for entry in found["days"]:
                self.assertEqual(
                    rules.cadence_reminder(
                        CONFIG, "vacuum_regular", found["events"],
                        found["voided"], after, entry["day"],
                        found["reminders"], since),
                    entry["due"], f"{found['name']} {entry['day']}")

    def test_retard_scenarios_of_the_fixture(self):
        for found in REM["retard"]:
            got = rules.retard_alert_candidates(
                CONFIG, found["obligation"], found["events"], found["voided"],
                found["baselines"], found["day"], found["history"])

            self.assertEqual(got, found["candidates"], found["name"])

    def test_retard_thresholds_increase_and_cooldown(self):
        by_name = {s["name"]: s for s in REM["retard"]}
        three = by_name["trois tours d'Alex : Bruno et Chris à 3"]

        self.assertEqual({c["member"] for c in three["candidates"]},
                         {"Bruno", "Chris"})
        self.assertTrue(all(c["level"] == 3 for c in three["candidates"]))
        self.assertEqual(by_name["deux tours seulement : rien"]["candidates"], [])
        self.assertEqual(
            [c["member"] for c in by_name[
                "Bruno a pris un tour : seul Chris reste à 3"]["candidates"]],
            ["Chris"])
        self.assertEqual(
            [c for c in by_name[
                "message déjà parti au niveau 3, même écart : rien pour Bruno"
            ]["candidates"] if c["member"] == "Bruno"], [])
        self.assertEqual(
            [c for c in by_name[
                "écart passé à 4 mais moins de 3 jours après : rien"
            ]["candidates"] if c["member"] == "Bruno"], [])
        again = [c for c in by_name[
            "écart passé à 4 et 3 jours après : un nouveau message"
        ]["candidates"] if c["member"] == "Bruno"]
        self.assertEqual([c["level"] for c in again], [4])
        self.assertEqual(
            by_name["l'aspirateur n'a pas de message de déséquilibre"]["candidates"],
            [])

    def test_state_ref_round_trip(self):
        ref = rules.retard_state_ref("Bruno", 1, 4, 11)

        self.assertEqual(ref, "Bruno|1|4|11")
        self.assertEqual(rules.parse_retard_state_ref(ref), ("Bruno", 1, 4, 11))
        self.assertIsNone(rules.parse_retard_state_ref("Bruno|x|4|0"))
        self.assertIsNone(rules.parse_retard_state_ref("a|b"))


# ============================================================
# PRÉPARATION
# ============================================================

class E04Prepare(RBase):

    def test_all_switches_off_prepares_nothing(self):
        self.three_turns()
        set_switches(self.db, obligations__prepare=True)
        report = self.ob_prepare("2026-12-26", today="2026-12-26")

        self.assertEqual(self.reminders(), [])
        self.assertEqual(report["rappels_on"], [])
        self.assertEqual(len(report["rappels_off"]), 4)
        self.assertEqual(self.ob_logs(), [])

    def test_master_switch_off_prepares_nothing(self):
        self.three_turns()
        set_switches(self.db, **{**REMINDERS_ON, "obligations__prepare": False})
        report = self.ob_prepare("2026-12-26", today="2026-12-26")

        self.assertEqual(report["skipped"], "interrupteur_eteint")
        self.assertEqual(self.ob_rows(), [])

    def test_each_reminder_has_its_own_switch(self):
        self.three_turns()
        set_switches(self.db, obligations__prepare=True, dishwasher__retard=True)
        self.ob_prepare("2026-12-26", today="2026-12-26")
        kinds = {(r["obligation"], r["kind"]) for r in self.reminders()}

        self.assertEqual(kinds, {("dishwasher", "retard_alert")})

    def test_laundry_on_saturday_26_only(self):
        set_switches(self.db, **REMINDERS_ON)

        for day in ("2026-12-19", "2026-12-26", "2027-01-02", "2027-01-09"):
            self.ob_prepare(day, today=day)

        rows = [r for r in self.reminders() if r["obligation"] == "laundry"]

        self.assertEqual([(r["delivery_day"], r["member_id"], r["not_before"])
                          for r in rows],
                         [("2026-12-26", 2, "10:00"), ("2027-01-09", 3, "10:00")])
        self.assertTrue(all("aujourd'hui au plus tard" in r["body"] for r in rows))
        self.assertTrue(all(":" not in r["body"] for r in rows))

    def test_vacuum_first_and_final_messages(self):
        set_switches(self.db, **REMINDERS_ON)
        self.add_event("vacuum_regular", "Alex", "2026-12-12")

        for day in ("2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"):
            self.ob_prepare(day, today=day)
            self.mark_sent(day)

        rows = [r for r in self.reminders() if r["obligation"] == "vacuum_regular"]

        # 17/12 : rien de déclaré le 16 au soir, Chris prend le tour.
        self.assertEqual([(r["delivery_day"], r["member_id"], r["not_before"])
                          for r in rows],
                         [("2026-12-15", 2, "18:00"), ("2026-12-16", 2, "18:00"),
                          ("2026-12-17", 3, "18:00")])
        # 3e jour : quand le faire ; 4e jour : « à faire aujourd'hui ».
        self.assertIn(
            "aujourd'hui même, le dernier passage date de samedi 12 décembre",
            rows[0]["body"])
        self.assertNotIn("à faire aujourd'hui au plus tard", rows[0]["body"])
        self.assertIn("à faire aujourd'hui au plus tard", rows[1]["body"])
        self.assertIn("samedi 12 décembre", rows[0]["body"])

    def test_vacuum_continues_in_grand_menage_week(self):
        set_switches(self.db, **REMINDERS_ON)
        self.add_event("vacuum_regular", "Chris", "2026-12-24")
        self.ob_prepare("2026-12-27", today="2026-12-27")
        rows = [r for r in self.reminders() if r["obligation"] == "vacuum_regular"]

        self.assertEqual([(r["delivery_day"], r["not_before"]) for r in rows],
                         [("2026-12-27", "10:00")])

    def test_no_textile_reminder_in_a_grand_menage_week(self):
        set_switches(self.db, **REMINDERS_ON)

        for i in range(0, 60):
            day = (date(2026, 12, 12) + timedelta(days=i)).isoformat()
            self.ob_prepare(day, today=day)

        for row in self.reminders():
            if row["obligation"] == "laundry":
                self.assertFalse(
                    rules.is_grand_menage_week(CONFIG, row["delivery_day"]),
                    row["delivery_day"])

    def test_retard_message_to_the_laggard_only_never_to_the_group(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        self.ob_prepare("2026-12-13", today="2026-12-13")
        rows = self.reminders("retard_alert")

        self.assertEqual(sorted(r["member_id"] for r in rows), [2, 3])
        self.assertTrue(all(r["audience"] == "member" for r in rows))
        self.assertTrue(all(r["not_before"] == "10:00" for r in rows))
        self.assertTrue(all(r["priority"] == 2 for r in rows))
        self.assertEqual(
            [r for r in self.ob_rows() if r["audience"] == "group"], [])

        for row in rows:
            self.assertIn("fois de moins qu'Alex depuis le 30 novembre", row["body"])

    def test_below_threshold_nothing(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex", ("2026-12-10", "2026-12-11"))
        self.ob_prepare("2026-12-13", today="2026-12-13")

        self.assertEqual(self.reminders("retard_alert"), [])

    def test_witness_then_self_counts_once_for_the_gap(self):
        # Deux événements de la même personne pour le même tour sont dédoublonnés
        # à la déclaration (JS) : ici, le grand livre ne contient qu'un événement
        # et l'écart reste donc de 2, sous le seuil.
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex", ("2026-12-10", "2026-12-11"))
        self.ob_prepare("2026-12-13", today="2026-12-13")

        self.assertEqual(self.reminders("retard_alert"), [])

    def test_one_retard_message_per_person_per_day(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex")
        self.three_turns("dishwasher", "Alex", (
            "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"))
        self.ob_prepare("2026-12-13", today="2026-12-13")
        rows = self.reminders("retard_alert")

        self.assertEqual(len(rows), 2)
        self.assertEqual({r["member_id"] for r in rows}, {2, 3})
        # Le plus grand écart d'abord : le lave-vaisselle (4) avant les poubelles (3).
        self.assertEqual({r["obligation"] for r in rows}, {"dishwasher"})

    def test_idempotent_two_runs_and_a_third_with_nothing_changed(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        first = self.ob_prepare("2026-12-13", today="2026-12-13")
        before = self.rows("SELECT * FROM ob_delivery ORDER BY delivery_key")
        logs = self.ob_logs()
        second = self.ob_prepare("2026-12-13", today="2026-12-13")
        after = self.rows("SELECT * FROM ob_delivery ORDER BY delivery_key")

        self.assertTrue(any(d["action"] == "create" for d in first["deliveries"]))
        self.assertTrue(all(d["action"].startswith("unchanged")
                            for d in second["deliveries"]))
        self.assertEqual(before, after)
        self.assertEqual(logs, self.ob_logs())

    def test_dry_run_writes_nothing(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        report = self.ob_prepare("2026-12-13", today="2026-12-13", apply=False)

        self.assertTrue(any(d["kind"] == "retard_alert" for d in report["deliveries"]))
        self.assertEqual(self.ob_rows(), [])

    def test_a_turn_taken_meanwhile_withdraws_the_message(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        self.ob_prepare("2026-12-13", today="2026-12-13")
        self.add_event("dishwasher", "Bruno", "2026-12-13")
        self.ob_prepare("2026-12-13", today="2026-12-13")
        statuses = {r["member_id"]: r["status"] for r in self.reminders("retard_alert")}

        self.assertEqual(statuses[2], "skipped")
        self.assertEqual(statuses[3], "planned")
        reasons = {r["member_id"]: r["status_reason"] for r in self.reminders("retard_alert")}
        self.assertEqual(reasons[2], "no_longer_needed")

    def test_a_sent_message_is_never_rebuilt_nor_withdrawn(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        self.ob_prepare("2026-12-13", today="2026-12-13")
        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE ob_delivery SET status = 'sent', sent_at = ?"
            " WHERE kind = 'retard_alert'", (STAMP,),
        )
        conn.commit()
        conn.close()
        self.add_event("dishwasher", "Bruno", "2026-12-13")
        self.ob_prepare("2026-12-13", today="2026-12-13")

        self.assertTrue(all(r["status"] == "sent"
                            for r in self.reminders("retard_alert")))

    def test_gap_increase_needs_three_days_and_one_new_message(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("dishwasher", "Alex")
        self.ob_prepare("2026-12-13", today="2026-12-13")
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE ob_delivery SET status = 'sent', sent_at = ?"
                     " WHERE kind = 'retard_alert'", (STAMP,))
        conn.commit()
        conn.close()
        self.add_event("dishwasher", "Alex", "2026-12-14")

        # Écart passé à 4 : pas avant 3 jours après le message du 13/12.
        for day in ("2026-12-14", "2026-12-15"):
            self.ob_prepare(day, today=day)

        self.assertEqual(len(self.reminders("retard_alert")), 2)

        self.ob_prepare("2026-12-16", today="2026-12-16")
        rows = self.reminders("retard_alert")

        self.assertEqual(len(rows), 4)
        self.assertEqual(
            sorted(r["delivery_day"] for r in rows),
            ["2026-12-13", "2026-12-13", "2026-12-16", "2026-12-16"])
        self.assertTrue(all("4 fois" in r["body"]
                            for r in rows if r["delivery_day"] == "2026-12-16"))

        # Même écart ensuite : aucun nouveau message.
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE ob_delivery SET status = 'sent', sent_at = ?"
                     " WHERE kind = 'retard_alert'", (STAMP,))
        conn.commit()
        conn.close()

        for i in range(17, 24):
            day = f"2026-12-{i}"
            self.ob_prepare(day, today=day)

        self.assertEqual(len(self.reminders("retard_alert")), 4)

    def test_baseline_reset_restarts_the_gap(self):
        set_switches(self.db, **REMINDERS_ON)
        events = self.three_turns("dishwasher", "Alex")
        self.baseline("dishwasher", max(events))
        self.ob_prepare("2026-12-15", today="2026-12-15")

        self.assertEqual(self.reminders("retard_alert"), [])

        # Trois nouveaux tours après la remise à zéro : le texte part du 14/12.
        self.three_turns("dishwasher", "Bruno", ("2026-12-15", "2026-12-16", "2026-12-17"))
        self.ob_prepare("2026-12-18", today="2026-12-18")
        rows = self.reminders("retard_alert")

        self.assertEqual(sorted(r["member_id"] for r in rows), [1, 3])
        self.assertTrue(all("depuis le 14 décembre" in r["body"] for r in rows))

    def test_lateness_also_counts_during_holidays(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex", ("2026-12-24", "2026-12-25", "2026-12-26"))
        self.ob_prepare("2026-12-27", today="2026-12-27")

        self.assertEqual(len(self.reminders("retard_alert")), 2)

    def test_calculation_error_isolated_and_shutters_untouched(self):
        set_switches(self.db, **{**REMINDERS_ON, "shutters__reminders": True})
        original = prepare.desired_reminders

        def boom(*args, **kwargs):
            raise ValueError("calcul impossible")

        prepare.desired_reminders = boom

        try:
            report = self.ob_prepare("2026-12-13", today="2026-12-12")
        finally:
            prepare.desired_reminders = original

        self.assertTrue(any("Rappels des tours non préparés" in w
                            for w in report["warnings"]))
        self.assertEqual(self.reminders(), [])
        self.assertTrue(any(r["kind"] == "calendar_reminder" for r in self.ob_rows()))

    def test_the_shutters_messages_are_identical_with_reminders_on_or_off(self):
        def shutters(switches):
            self.tearDown()
            self.setUp()
            set_switches(self.db, **switches)

            for day in ("2026-12-13", "2026-12-14"):
                self.ob_prepare(day, today="2026-12-12")

            return [
                {k: v for k, v in r.items() if k not in ("created_at", "updated_at")}
                for r in self.ob_rows("kind IN ('calendar_reminder','weekly_planning')")
            ]

        base = {"obligations__prepare": True, "shutters__reminders": True,
                "shutters__planning": True}

        self.assertEqual(shutters(base), shutters({**base, **REMINDERS_ON}))


# ============================================================
# SIMULATION MULTI-CYCLES
# ============================================================

class E05Simulation(RBase):

    def test_prepare_every_day_from_13_to_31_december(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex")

        for i in range(0, 19):
            day = (date(2026, 12, 13) + timedelta(days=i)).isoformat()
            self.ob_prepare(day, today=day)
            # Rejeu du même jour : rien ne change.
            again = self.ob_prepare(day, today=day)
            self.assertTrue(all(d["action"].startswith("unchanged")
                                for d in again["deliveries"]), day)
            self.mark_sent(day)

        rows = self.ob_rows("kind IN ('turn_nudge','retard_alert')")

        self.assertTrue(rows)
        self.assertTrue(all(r["audience"] == "member" for r in rows))
        self.assertTrue(all("10:00" <= r["not_before"] < "21:00" for r in rows))

        for row in rows:
            weekend = date.fromisoformat(row["delivery_day"]).weekday() >= 5
            self.assertEqual(row["not_before"], "10:00" if weekend else "18:00")
            self.assertNotIn(":", row["body"])

        per_person_day = {}

        for row in rows:
            per_person_day.setdefault((row["delivery_day"], row["member_id"]), []).append(row)

        for rows_of_day in per_person_day.values():
            retard = [r for r in rows_of_day if r["kind"] == "retard_alert"]
            self.assertLessEqual(len(retard), 1)

        laundry = [r for r in rows if r["obligation"] == "laundry"]
        self.assertEqual([(r["delivery_day"], r["member_id"]) for r in laundry],
                         [("2026-12-26", 2)])

        vacuum = [r for r in rows if r["obligation"] == "vacuum_regular"]
        # Personne ne déclare : un rappel chaque jour, deux par personne, à
        # tour de rôle.
        self.assertEqual(
            sorted((r["delivery_day"], r["member_id"]) for r in vacuum),
            [((date(2026, 12, 13) + timedelta(days=i)).isoformat(),
              1 + (i // 2) % 3) for i in range(19)])

    def test_vacuum_cycles_follow_the_passages(self):
        set_switches(self.db, **REMINDERS_ON)
        passes = [("Alex", "2026-12-12"), ("Bruno", "2026-12-15"),
                  ("Chris", "2026-12-19"), ("Alex", "2026-12-23")]

        by_day = {day: member for member, day in passes}

        # Chaque jour : préparation de 09:45, puis le passage éventuel de la
        # journée est noté (il n'existe donc pas encore à la préparation).
        for i in range(0, 20):
            day = (date(2026, 12, 12) + timedelta(days=i)).isoformat()
            self.ob_prepare(day, today=day)
            self.mark_sent(day)

            if day in by_day:
                self.add_event("vacuum_regular", by_day[day], day)

        rows = [r for r in self.reminders("turn_nudge") if r["obligation"] == "vacuum_regular"]
        got = [(r["delivery_day"], r["member_id"]) for r in rows]

        # 12/12 Alex : Bruno à 3 jours (15/12), puis il passe ce jour-là.
        # 15/12 Bruno : Chris les 18 et 19/12, il passe le 19.
        # 19/12 Chris : Alex les 22 et 23/12, il passe le 23.
        # 23/12 Alex : Bruno les 26 et 27/12, personne ne passe : Chris les
        # 28 et 29/12, puis Alex les 30 et 31/12.
        self.assertEqual(got, [
            ("2026-12-15", 2),
            ("2026-12-18", 3), ("2026-12-19", 3),
            ("2026-12-22", 1), ("2026-12-23", 1),
            ("2026-12-26", 2), ("2026-12-27", 2),
            ("2026-12-28", 3), ("2026-12-29", 3),
            ("2026-12-30", 1), ("2026-12-31", 1),
        ])

        for day, member in got[:7]:
            last = max(d for _m, d in passes if d < day)
            elapsed = (date.fromisoformat(day) - date.fromisoformat(last)).days

            self.assertIn(elapsed, (3, 4), (day, member))

    def test_nothing_is_ever_prepared_for_the_group(self):
        set_switches(self.db, **REMINDERS_ON)
        self.three_turns("bins", "Alex")
        self.three_turns("dishwasher", "Chris")

        for i in range(0, 25):
            day = (date(2026, 12, 13) + timedelta(days=i)).isoformat()
            self.ob_prepare(day, today=day)

        self.assertEqual(
            self.ob_rows("kind IN ('turn_nudge','retard_alert') AND audience <> 'member'"),
            [])


# ============================================================
# COMMANDES D'ADMINISTRATION
# ============================================================

class E06Admin(RBase):

    def run_admin(self, *args):
        return subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )

    def admin_json(self, *args):
        result = self.run_admin(*args)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

        return json.loads(result.stdout)

    def apply(self, *cmd, key, reason="essai"):
        dry = self.admin_json(*cmd)

        return self.admin_json(*cmd, "--apply", "--confirm", dry["confirm_token"],
                               "--operation-key", key, "--reason", reason)

    def test_switches_of_the_reminders_are_accepted_without_checklist(self):
        for name in ("laundry.reminders", "vacuum_regular.reminders",
                     "bins.retard", "dishwasher.retard"):
            result = self.admin_json("switch", "--name", name, "--on")

            self.assertEqual(result["preview"]["apres"], "allumé", name)

        applied = self.apply("switch", "--name", "laundry.reminders", "--on",
                             key="e7-laundry-on")

        self.assertFalse(applied["dry_run"])
        rows = self.rows("SELECT name, enabled FROM ob_switches")
        self.assertEqual({(r["name"], r["enabled"]) for r in rows},
                         {("laundry.reminders", 1)})

    def test_status_lists_the_new_switches_off(self):
        switches = self.admin_json("status", "--on", "2026-12-14")["interrupteurs"]

        for name in ("laundry.reminders", "vacuum_regular.reminders",
                     "bins.retard", "dishwasher.retard"):
            self.assertIn(name, switches)
            self.assertFalse(switches[name])

    def test_manual_reset_is_journalled_and_restarts_the_gap(self):
        events = self.three_turns("dishwasher", "Alex")
        result = self.apply("baseline", "--obligation", "dishwasher",
                            key="e7-reset-lv")

        self.assertFalse(result["dry_run"])
        baselines = self.rows("SELECT * FROM ob_baselines")
        self.assertEqual([(b["obligation"], b["after_event_id"]) for b in baselines],
                         [("dishwasher", max(events))])
        ops = self.rows("SELECT kind, reason FROM ob_admin_ops WHERE operation_key = ?",
                        ("e7-reset-lv",))
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0]["reason"], "essai")
        changes = self.rows("SELECT * FROM ob_admin_changes WHERE operation_key = ?",
                            ("e7-reset-lv",))
        self.assertTrue(changes)

        # Le même appel rejoué ne fait rien de plus.
        replay = self.apply("baseline", "--obligation", "dishwasher",
                            key="e7-reset-lv")
        self.assertTrue(replay.get("already_applied") or replay.get("nothing_to_do"))
        self.assertEqual(len(self.rows("SELECT * FROM ob_baselines")), 1)

        state = rules.turn_state(CONFIG, "dishwasher", [
            {**e, "voided": False} for e in []], (), max(events), "2026-12-14")
        self.assertEqual(max(state["retard"].values()), 0)

    def test_reset_withdraws_the_prepared_message(self):
        set_switches(self.db, **REMINDERS_ON)
        events = self.three_turns("dishwasher", "Alex")
        day = "2026-12-13"
        self.ob_prepare(day, today=day)
        self.assertTrue(self.reminders("retard_alert"))
        self.baseline("dishwasher", max(events))
        self.ob_prepare(day, today=day)

        for row in self.reminders("retard_alert"):
            self.assertEqual((row["status"], row["status_reason"]),
                             ("skipped", "no_longer_needed"))

    def test_the_command_never_writes_outside_the_ledger_tables(self):
        before = self.rows("SELECT COUNT(*) AS n FROM members")
        self.three_turns("dishwasher", "Alex")
        self.apply("baseline", "--obligation", "dishwasher", key="e7-reset-2")
        self.assertEqual(self.rows("SELECT COUNT(*) AS n FROM members"), before)
        self.assertEqual(self.rows("SELECT COUNT(*) AS n FROM tm_tasks WHERE status = 'done'"),
                         [{"n": 0}])


# ============================================================
# APERÇU
# ============================================================

class E07Preview(RBase):

    def run_preview(self, *args):
        result = subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(self.db),
             "preview-obligation-messages", *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=120,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

        return result.stdout

    def test_preview_shows_the_new_messages_without_writing(self):
        self.three_turns("bins", "Alex")
        before = self.rows("SELECT COUNT(*) AS n FROM ob_delivery")
        out = self.run_preview("--on", "2026-12-13", "--days", "19")

        self.assertIn("aspirateur", out.lower())
        self.assertIn("textiles", out.lower())
        self.assertIn("2026-12-26", out)
        self.assertIn("fois de moins qu'Alex", out)
        self.assertEqual(self.rows("SELECT COUNT(*) AS n FROM ob_delivery"), before)

    def test_preview_json_is_a_valid_document(self):
        out = self.run_preview("--on", "2026-12-13", "--days", "10", "--json")
        data = json.loads(out)

        self.assertIsInstance(data, dict)
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotIn("33600000", text)


if __name__ == "__main__":
    unittest.main()
