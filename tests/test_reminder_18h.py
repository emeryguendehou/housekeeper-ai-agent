#!/usr/bin/env python3
"""
Housekeeper — rappels du grand ménage à partir de 18:00 en semaine
(décision d'Alex du 10/12).

- Les RAPPELS partent à partir de 18:00 du lundi au vendredi, à partir de
  10:00 le samedi et le dimanche. Annonce, présentations et répartitions
  restent à 10:00.
- Le rappel du jour de l'échéance dit « à faire aujourd'hui au plus tard »,
  même quand l'échéance tombe en semaine (cycle des fêtes, jeudi 31/12).
- L'heure de départ est une règle (type, jour) : aucune colonne de
  nm_delivery, la préparation de 09:45 crée toujours la livraison le matin.
  Le côté JS (productionOutboxSender.js) est testé par
  app/test/productionOutboxSender.test.js avec les mêmes cas partagés
  (tests/fixtures/delivery_not_before_cases.json).

Identité octet pour octet : les empreintes ci-dessous ont été calculées sur
la référence tests/fixtures/prepare_texts_no_monthly_golden.json AVANT cette
modification (sauvegarde backups/*_before_R18_*). Ne les recalcule jamais pour
« faire passer » un test.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import hashlib
import json
import sys
import unittest

from datetime import date, datetime, time, timedelta

from test_monthly_text import GOLDEN, NO_MONTHLY_DAYS, Scenario
from test_production_prepare import Base, FIXTURES, TZ, fingerprint

sys.dont_write_bytecode = True

import comms_admin  # noqa: E402
import notification_manager as nm  # noqa: E402
import notification_texts as texts  # noqa: E402
import scheduler_daemon  # noqa: E402

# Empreintes SHA-256 (JSON ensure_ascii=False, UTF-8) de la référence d'avant R18.
SUNDAY_1213_SHA = "36dab9006c240178cc3f57c511e8a6bc739e467ec9400420419085ce32f1fa6e"
SUNDAY_1227_SHA = "3bfebdb0f6f2d16af2a85a19036c0c7ab11f0dfb9082583620b8f31d26be6c0f"
# Empreintes relevées à nouveau le 13/12 (textiles dans la salle de bain) ;
# textiles neutralisés, les valeurs d'avant sont retrouvées à l'octet près.
# Les 24 rappels « d'ici le » (jours qui ne sont pas l'échéance), tous cycles.
REMINDERS_LATER_SHA = "37a029f7cb8d6dbdccafebf13bf9375171f60c99615974486d910c316dca1ab3"
# Les 64 messages qui ne sont pas un rappel du jour de l'échéance.
NON_DUE_SHA = "dd64cddd9c88f651ff3bca42fd019cbbaa7da11f590181e44f33b9a2f4f2fc0e"

OLD_REMINDER_DUE_LATER = (
    "🔔 Petit rappel pour le grand ménage, tu t'occupes de la cuisine, "
    "à faire d'ici le samedi 19 décembre. Si c'est déjà fait, ignore ce message."
)


def sha(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False).encode("utf-8")).hexdigest()


def reminders(report):
    return [d for d in report["deliveries"] if d["kind"] == "cleaning_reminder"]


class T01NotBeforeRule(unittest.TestCase):

    def test_shared_cases_match_the_implementation(self):
        cases = json.loads((FIXTURES / "delivery_not_before_cases.json")
                           .read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 17)
        for case in cases:
            self.assertEqual(
                nm.not_before(case["kind"], date.fromisoformat(case["delivery_day"])),
                case["not_before"], case)

    def test_every_weekday(self):
        # Du lundi 14/12 au dimanche 20/12.
        expected = ["18:00", "18:00", "18:00", "18:00", "18:00", "10:00", "10:00"]
        for offset, wanted in enumerate(expected):
            day = date(2026, 12, 14) + timedelta(days=offset)
            self.assertEqual(nm.not_before("cleaning_reminder", day), wanted, day)

    def test_other_kinds_always_at_window_start(self):
        for kind in ("cleaning_announcement", "cleaning_assignment", "introduction"):
            for offset in range(14):
                day = date(2026, 12, 13) + timedelta(days=offset)
                self.assertEqual(nm.not_before(kind, day), "10:00", (kind, day))

    def test_invalid_day_refused(self):
        for bad in ("2026-12-14", None, 20261214):
            with self.assertRaises(ValueError):
                nm.not_before("cleaning_reminder", bad)


class T02Preparation(Base):

    def test_preparation_at_0945_still_creates_the_reminders_in_the_morning(self):
        calls = []

        def prepare(day, apply):
            calls.append(day)
            self.prepare(day.isoformat(), apply=apply)
            return True

        state = {"orchestrator": None, "prepare": None}
        at = time(9, 45)
        monday = date(2026, 12, 14)

        scheduler_daemon.tick(datetime(2026, 12, 14, 9, 44, tzinfo=TZ), state, True, at,
                              run_orch=lambda d, a: True, run_prep=prepare)
        self.assertEqual(calls, [])
        self.assertEqual(self.rows("SELECT * FROM nm_delivery"), [])

        scheduler_daemon.tick(datetime(2026, 12, 14, 9, 45, tzinfo=TZ), state, True, at,
                              run_orch=lambda d, a: True, run_prep=prepare)
        self.assertEqual(calls, [monday])

        rows = self.rows("SELECT delivery_key, kind, delivery_day, status FROM nm_delivery"
                         " WHERE kind = 'cleaning_reminder' ORDER BY delivery_key")
        self.assertEqual(rows, [
            {"delivery_key": f"prod:remind:2026-12-14:m{i}", "kind": "cleaning_reminder",
             "delivery_day": "2026-12-14", "status": "planned"}
            for i in (1, 2, 3)
        ])

    def test_schema_of_nm_delivery_is_unchanged(self):
        columns = [row["name"] for row in self.rows("PRAGMA table_info(nm_delivery)")]
        self.assertEqual(columns, comms_admin.EXPECTED_COLUMNS["nm_delivery"])
        self.assertFalse([c for c in columns if "hour" in c or "heure" in c or "not_before" in c])
        self.prepare("2026-12-14")
        self.assertEqual(
            [row["name"] for row in self.rows("PRAGMA table_info(nm_delivery)")], columns)

    def test_not_before_in_the_report_by_day(self):
        # Heure des rappels ; tout ce qui n'est pas un rappel reste à 10:00
        # (présentations comprises, même un jour de semaine).
        reminder_hour = {
            "2026-12-13": None, "2026-12-14": "18:00", "2026-12-16": "18:00",
            "2026-12-18": "18:00", "2026-12-19": "10:00",
        }
        self.prepare("2026-12-13")

        for day, wanted in reminder_hour.items():
            report = self.prepare(day, apply=False)
            self.assertTrue(report["deliveries"], day)
            for delivery in report["deliveries"]:
                if delivery["kind"] == "cleaning_reminder":
                    self.assertEqual(delivery["not_before"], wanted, (day, delivery["kind"]))
                else:
                    self.assertEqual(delivery["not_before"], "10:00", (day, delivery["kind"]))
            self.assertEqual(
                bool(reminders(report)), wanted is not None, day)

    def test_apply_is_idempotent_and_stores_no_hour(self):
        self.prepare("2026-12-14")
        first = self.rows("SELECT * FROM nm_delivery ORDER BY delivery_key")
        snapshot = fingerprint(self.db)
        again = self.prepare("2026-12-14")
        self.assertTrue(all(d["action"].startswith("unchanged") for d in again["deliveries"]))
        self.assertEqual(snapshot, fingerprint(self.db))
        self.assertEqual(first, self.rows("SELECT * FROM nm_delivery ORDER BY delivery_key"))

    def test_due_day_wording_and_other_days_unchanged(self):
        self.prepare("2026-12-13")

        due = self.prepare("2026-12-19", apply=False)
        for delivery in reminders(due):
            self.assertIn("à faire aujourd'hui au plus tard, samedi 19 décembre. "
                          "Si c'est déjà fait, ignore ce message.", delivery["body"])
            self.assertNotIn("aujourd'hui, samedi", delivery["body"])
            self.assertNotIn(":", delivery["body"])

        for day in ("2026-12-14", "2026-12-16", "2026-12-18"):
            for delivery in reminders(self.prepare(day, apply=False)):
                self.assertIn("à faire d'ici le samedi 19 décembre. Si c'est déjà fait",
                              delivery["body"], day)
                self.assertNotIn("au plus tard", delivery["body"])

        # Texte « d'ici le » : identique, octet pour octet, à celui d'avant.
        self.assertEqual(texts.remind_text(["kitchen"], date(2026, 12, 19), date(2026, 12, 14)),
                         OLD_REMINDER_DUE_LATER)

    def test_partial_variants_use_the_new_wording_on_the_due_day(self):
        self.prepare("2026-12-19")
        variants = self.rows("SELECT body FROM nm_delivery_variant"
                             " WHERE delivery_key LIKE 'prod:remind:2026-12-19:%'")
        self.assertTrue(variants)
        for variant in variants:
            self.assertIn("à faire aujourd'hui au plus tard, samedi 19 décembre.",
                          variant["body"])


class T03HolidayCycle(Scenario):
    """Cycle du 27/12 avancé au jeudi 31/12 : rappels les 28, 30 et 31."""

    def test_reminders_at_1800_and_wording(self):
        for day, phrase in (
            ("2026-12-28", "à faire d'ici le jeudi 31 décembre."),
            ("2026-12-30", "à faire d'ici le jeudi 31 décembre."),
            ("2026-12-31", "à faire aujourd'hui au plus tard, jeudi 31 décembre."),
        ):
            report = self.prepare(day, apply=False)
            found = reminders(report)
            self.assertEqual(len(found), 3, day)
            for delivery in found:
                self.assertEqual(delivery["not_before"], "18:00", day)
                self.assertIn(phrase + " Si c'est déjà fait, ignore ce message.",
                              delivery["body"], day)
                self.assertNotIn(":", delivery["body"])

        for day in ("2026-12-29", "2027-01-01", "2027-01-02"):
            self.assertEqual(reminders(self.prepare(day, apply=False)), [], day)

    def test_sunday_1227_and_saturday_still_at_1000(self):
        report = self.prepare("2026-12-27", apply=False)
        self.assertEqual(
            {d["kind"] for d in report["deliveries"]},
            {"cleaning_announcement", "cleaning_assignment", "introduction"})
        self.assertEqual({d["not_before"] for d in report["deliveries"]}, {"10:00"})


class T04ByteIdentity(Scenario):
    """Annonce, présentations et répartitions du 13/12 et du 27/12, et tout ce
    qui n'est pas un rappel du jour de l'échéance : octet pour octet comme
    avant (empreintes figées d'avant R18)."""

    def test_sundays_1213_and_1227_are_byte_identical(self):
        current = self.bodies(["2026-12-13", "2026-12-27"])
        self.assertEqual(sha(current["2026-12-13"]), SUNDAY_1213_SHA)
        self.assertEqual(sha(current["2026-12-27"]), SUNDAY_1227_SHA)

        for day in ("2026-12-13", "2026-12-27"):
            self.assertEqual(
                {d["kind"] for d in current[day]},
                {"cleaning_announcement", "cleaning_assignment", "introduction"})
            self.assertEqual(len(current[day]), 6)

        blob = json.dumps(current, ensure_ascii=False)
        self.assertNotIn("au plus tard", blob)
        self.assertIn("🧹 C'est parti pour le grand ménage, à faire d'ici le samedi 19 décembre.",
                      blob)
        self.assertIn("Pas de ménage pendant les fêtes de Noël et du Nouvel An, "
                      "tout doit être fini avant.", blob)

    def test_everything_except_due_day_reminders_is_unchanged(self):
        current = self.bodies(NO_MONTHLY_DAYS)
        golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

        for source in (current, golden):
            non_due = [
                [day, d] for day in sorted(source) for d in source[day]
                if not (d["kind"] == "cleaning_reminder" and "au plus tard" in d["body"])
            ]
            self.assertEqual(len(non_due), 64)
            self.assertEqual(sha(non_due), NON_DUE_SHA)

            later = [
                [day, d] for day in sorted(source) for d in source[day]
                if d["kind"] == "cleaning_reminder" and "d'ici le" in d["body"]
            ]
            self.assertEqual(len(later), 24)
            self.assertEqual(sha(later), REMINDERS_LATER_SHA)

            due = [d for day in source for d in source[day]
                   if d["kind"] == "cleaning_reminder" and "au plus tard" in d["body"]]
            self.assertEqual(len(due), 9)
            for delivery in due:
                self.assertIn("à faire aujourd'hui au plus tard, ", delivery["body"])
                self.assertNotIn("aujourd'hui, ", delivery["body"])


class T05Preview(Base):

    def test_preview_shows_the_start_time_of_every_message(self):
        before = fingerprint(self.db)
        result = self.run_nm("preview-messages", "--on", "2026-12-13", "--days", "7")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, fingerprint(self.db))
        lines = result.stdout.splitlines()

        expected_by_day = {
            "2026-12-14": "18:00", "2026-12-16": "18:00", "2026-12-18": "18:00",
            "2026-12-19": "10:00",
        }
        seen = []

        for index, line in enumerate(lines):
            if not line.startswith("["):
                continue
            key = line.split("(", 1)[1].split(")", 1)[0]
            self.assertEqual(lines[index + 2].split(" ", 1)[0], "Transport", line)
            departure = lines[index + 1]
            self.assertTrue(departure.startswith("Départ : à partir de "), departure)
            if key.startswith("prod:remind:"):
                wanted = expected_by_day[key.split(":")[2]]
            else:
                wanted = "10:00"
            self.assertEqual(departure, f"Départ : à partir de {wanted}", key)
            seen.append(key)

        self.assertEqual(len(seen), 6 + 3 * 4)
        self.assertEqual(result.stdout.count("Départ : à partir de 18:00"), 9)
        self.assertEqual(result.stdout.count("Départ : à partir de 10:00"), 6 + 3)
        self.assertIn("les rappels du lundi au vendredi partent à partir de 18:00", result.stdout)
        self.assertIn("à faire aujourd'hui au plus tard, samedi 19 décembre", result.stdout)
        self.assertNotRegex(result.stdout, r"\d{5,}")


class T06PreviewHolidays(Scenario):

    def test_preview_of_the_holiday_cycle(self):
        result = self.run_nm("preview-messages", "--on", "2026-12-27", "--days", "6")
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        self.assertIn("=== jeudi 31 décembre (2026-12-31) ===", out)
        thursday = out.split("=== jeudi 31 décembre (2026-12-31) ===")[1].split("===")[0]
        self.assertEqual(thursday.count("Départ : à partir de 18:00"), 3)
        self.assertEqual(thursday.count("à faire aujourd'hui au plus tard, jeudi 31 décembre"), 3)
        sunday = out.split("=== dimanche 27 décembre (2026-12-27) ===")[1].split("===")[0]
        self.assertEqual(sunday.count("Départ : à partir de 10:00"), 6)
        self.assertNotIn("18:00", sunday)


if __name__ == "__main__":
    unittest.main()
