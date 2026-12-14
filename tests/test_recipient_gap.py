#!/usr/bin/env python3
"""
Housekeeper — écart de 10 minutes entre deux messages envoyés au MÊME
destinataire (décision d'Alex du 10/12).

- Règle : au moins 10 minutes (réglable, 0 pour désactiver) entre deux
  messages d'une même conversation privée, ou du groupe pris comme un
  destinataire ; destinataires différents : 3 secondes comme avant. L'ordre
  d'un destinataire est conservé (présentation, répartition, rappel).
- L'envoi réel est dans app/src/productionOutboxSender.js (testé par
  app/test/productionOutboxSender.test.js, qui rejoue le dimanche 13/12 avec
  une horloge simulée). Ici : la règle jumelle côté Python, utilisée par
  preview-messages (heure prévue de chaque message), avec les MÊMES cas
  partagés (tests/fixtures/delivery_recipient_gap_cases.json), et
  l'identité octet pour octet des textes du 13/12 et du 27/12.
- Aucune colonne ajoutée à nm_delivery.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import subprocess
import sys
import unittest

from datetime import date

from test_monthly_text import Scenario
from test_production_prepare import (
    Base, FIXTURES, NM, ROOT, fingerprint, subprocess_env,
)
from test_reminder_18h import SUNDAY_1213_SHA, SUNDAY_1227_SHA, sha

sys.dont_write_bytecode = True

import comms_admin  # noqa: E402
import notification_manager as nm  # noqa: E402

CASES = json.loads(
    (FIXTURES / "delivery_recipient_gap_cases.json").read_text(encoding="utf-8")
)
ENV = nm.RECIPIENT_GAP_ENV


def run_preview(db, days="7", value=None, start="2026-12-13"):
    env = {k: v for k, v in subprocess_env().items() if k != ENV}

    if value is not None:
        env[ENV] = value

    return subprocess.run(
        [sys.executable, "-B", str(NM), "--db", str(db),
         "preview-messages", "--on", start, "--days", days],
        cwd=ROOT, capture_output=True, text=True, timeout=120, env=env,
    )


def blocks(output, day_header):
    """Messages d'un jour de l'aperçu : {clé: [lignes après l'en-tête]}."""

    section = output.split(day_header)[1].split("\n=== ")[0]
    result = {}
    current = None

    for line in section.splitlines():
        if line.startswith("["):
            current = line.split("(", 1)[1].split(")", 1)[0]
            result[current] = []
        elif current:
            result[current].append(line)

    return result


class T01SharedCases(unittest.TestCase):

    def test_constant_and_defaults(self):
        self.assertEqual(nm.RECIPIENT_GAP_MINUTES, 10)
        self.assertEqual(nm.RECIPIENT_GAP_ENV, "HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES")
        self.assertEqual(nm.recipient_gap_minutes({}), (10, False))

    def test_environment_cases_shared_with_js(self):
        self.assertGreaterEqual(len(CASES["env"]), 14)

        for case in CASES["env"]:
            given = {} if case["value"] is None else {ENV: case["value"]}
            self.assertEqual(
                nm.recipient_gap_minutes(given),
                (case["minutes"], case["invalid"]), case)

    def test_schedule_cases_shared_with_js(self):
        self.assertGreaterEqual(len(CASES["schedules"]), 10)

        for case in CASES["schedules"]:
            items = [
                (m["kind"], date.fromisoformat(m["delivery_day"]))
                for m in case["messages"]
            ]
            self.assertEqual(
                nm.planned_send_times(items, case["gap_minutes"]),
                case["expected"], case["label"])

    def test_sunday_1213_order_is_conserved_and_ten_minutes_apart(self):
        day = date(2026, 12, 13)
        slots = nm.planned_send_times(
            [("introduction", day), ("cleaning_assignment", day)], 10)
        self.assertEqual([s["at"] for s in slots], ["10:00", "10:10"])

    def test_invalid_day_still_refused(self):
        with self.assertRaises(ValueError):
            nm.planned_send_times([("cleaning_reminder", "2026-12-14")], 10)


class T02Preview(Base):

    DAY13 = "=== dimanche 13 décembre (2026-12-13) ==="

    def test_sunday_shows_start_and_planned_times(self):
        before = fingerprint(self.db)
        result = run_preview(self.db)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, fingerprint(self.db))
        out = result.stdout

        self.assertIn("au moins 10 minutes ; destinataires différents : 3 secondes", out)
        self.assertIn(
            "Écart entre deux messages au même destinataire (une conversation "
            "privée, ou le groupe)", out)

        sunday = blocks(out, self.DAY13)
        self.assertEqual(len(sunday), 6)
        planned = "Heure prévue : vers 10:10, 10 minutes après le message précédent (même destinataire)"

        for key, lines in sunday.items():
            self.assertEqual(lines[0], "Départ : à partir de 10:00", key)
            self.assertTrue(lines[1].startswith("Transport : "), key)

            if key in ("prod:assign:2026-12-13:m2", "prod:assign:2026-12-13:m3"):
                self.assertEqual(lines[2], planned, key)
            else:
                self.assertFalse(
                    [l for l in lines if l.startswith("Heure prévue")], key)

        # Présentation avant la répartition, pour Bruno et pour Chris.
        order = [k for k in sunday if k.endswith(("m2", "m3"))]
        self.assertEqual(order, [
            "prod:intro:m2", "prod:assign:2026-12-13:m2",
            "prod:intro:m3", "prod:assign:2026-12-13:m3"])
        self.assertEqual(out.count("Heure prévue"), 2)
        self.assertNotRegex(out, r"\d{5,}")

    def test_weekday_reminders_have_a_single_message_per_person(self):
        out = run_preview(self.db).stdout
        monday = blocks(out, "=== lundi 14 décembre (2026-12-14) ===")
        self.assertEqual(len(monday), 3)
        for key, lines in monday.items():
            self.assertEqual(lines[0], "Départ : à partir de 18:00", key)
            self.assertFalse([l for l in lines if l.startswith("Heure prévue")], key)

    def test_disabled_gap(self):
        result = run_preview(self.db, value="0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Heure prévue", result.stdout)
        self.assertIn(f"désactivé ({ENV}=0)", result.stdout)

    def test_other_value_and_unreadable_value(self):
        five = run_preview(self.db, value="5").stdout
        self.assertIn("Heure prévue : vers 10:05, 5 minutes après le message précédent", five)

        bad = run_preview(self.db, value="dix").stdout
        self.assertIn("ATTENTION : valeur illisible, 10 minutes appliquées.", bad)
        self.assertIn("vers 10:10, 10 minutes après", bad)

    def test_nothing_else_changes_in_the_preview(self):
        # Hors ligne d'écart et lignes « Heure prévue », l'aperçu est
        # identique à celui sans écart : mêmes messages, mêmes textes.
        def strip(text):
            return [l for l in text.splitlines()
                    if not l.startswith(("Heure prévue", "Écart entre deux"))]

        self.assertEqual(
            strip(run_preview(self.db).stdout),
            strip(run_preview(self.db, value="0").stdout))

    def test_discarded_or_already_sent_messages_do_not_count(self):
        # Bruno n'est pas autorisé : ses messages sont écartés, donc aucune
        # heure prévue pour lui ; Chris garde la sienne.
        self.execute("UPDATE hk_member_identity SET private_delivery_enabled=0 WHERE member_id=2")
        sunday = blocks(run_preview(self.db).stdout, self.DAY13)
        self.assertFalse([l for l in sunday["prod:assign:2026-12-13:m2"]
                          if l.startswith("Heure prévue")])
        self.assertTrue([l for l in sunday["prod:assign:2026-12-13:m3"]
                         if l.startswith("Heure prévue")])

    def test_schema_of_nm_delivery_unchanged(self):
        columns = [row["name"] for row in self.rows("PRAGMA table_info(nm_delivery)")]
        self.assertEqual(columns, comms_admin.EXPECTED_COLUMNS["nm_delivery"])


class T03ByteIdentity(Scenario):
    """Annonce, présentations et répartitions du 13/12 et du 27/12 :
    octet pour octet comme avant (empreintes d'avant la règle de 18h, celles
    de tests/test_reminder_18h.py). Ni cette règle ni l'aperçu ne touchent
    aux textes."""

    def test_sundays_1213_and_1227_are_byte_identical(self):
        current = self.bodies(["2026-12-13", "2026-12-27"])
        self.assertEqual(sha(current["2026-12-13"]), SUNDAY_1213_SHA)
        self.assertEqual(sha(current["2026-12-27"]), SUNDAY_1227_SHA)

        for day in current:
            self.assertEqual(len(current[day]), 6, day)

    def test_preview_does_not_alter_the_texts(self):
        before = self.bodies(["2026-12-13", "2026-12-27"])
        result = run_preview(self.db, days="1", start="2026-12-13")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, self.bodies(["2026-12-13", "2026-12-27"]))
        for delivery in before["2026-12-13"]:
            self.assertIn(delivery["body"], result.stdout)


if __name__ == "__main__":
    unittest.main()
