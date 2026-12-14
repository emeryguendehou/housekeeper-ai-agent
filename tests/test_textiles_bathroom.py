"""
Décisions du 13/12 : pendant le grand ménage les textiles font partie de la
tâche salle de bain ; le tour séparé des textiles commence par Bruno le
26/12. Fonctions pures et fichiers de configuration, aucune base.

  python3 -B -m unittest discover -s tests -p 'test_textiles_bathroom.py' -v
"""

import json
import re
import sys
import unittest

from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
sys.dont_write_bytecode = True

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cleaning_rules  # noqa: E402
import notification_manager as nm  # noqa: E402
import notification_texts as texts  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts  # noqa: E402

DUE = date(2026, 12, 19)
OLD = date(2026, 12, 5)


class GrandMenageTexts(unittest.TestCase):

    def test_assignment_announce_and_reminder(self):
        self.assertEqual(
            texts.assign_text("Alex", ["bathroom", "toilets"], DUE),
            "🧹 Alex, pour ce grand ménage tu t'occupes de la salle de bain "
            "et des textiles, ainsi que des toilettes. C'est à faire d'ici le "
            "samedi 19 décembre.")
        self.assertIn(
            "Alex s'occupe de la salle de bain et des textiles, ainsi que "
            "des toilettes.",
            texts.announce_text(
                [("bathroom", "Alex"), ("toilets", "Alex")], DUE))
        self.assertEqual(
            texts.remind_text(["bathroom", "toilets"], DUE, date(2026, 12, 14)),
            "🔔 Petit rappel pour le grand ménage, tu t'occupes de la salle de "
            "bain et des textiles, ainsi que des toilettes, à faire d'ici le "
            "samedi 19 décembre. Si c'est déjà fait, ignore ce message.")
        self.assertIn(
            "tu t'occupes de la salle de bain et des textiles, à faire "
            "aujourd'hui au plus tard",
            texts.remind_text(["bathroom"], DUE, DUE))

    def test_partial_reminder_variants(self):
        active = [
            {"id": "a", "task_code": "bathroom", "status": "pending",
             "assigned_to": "Alex",
             "due_at": "2026-12-19T12:00:00+01:00"},
            {"id": "b", "task_code": "toilets", "status": "pending",
             "assigned_to": "Alex",
             "due_at": "2026-12-19T12:00:00+01:00"},
        ]
        bodies = [v["body"] for v in
                  nm.reminder_variants(active, DUE, date(2026, 12, 14))]

        self.assertTrue(
            any("de la salle de bain et des textiles" in b for b in bodies))
        self.assertTrue(any("textiles" not in b for b in bodies))

    def test_past_cycles_and_other_tasks_are_unchanged(self):
        self.assertNotIn(
            "textiles", texts.assign_text("Bruno", ["bathroom"], OLD))
        self.assertNotIn(
            "textiles",
            texts.assign_text("Bruno", ["kitchen", "mop"], DUE))

    def test_overdue_initiative(self):
        self.assertIn(
            "la tâche salle de bain et textiles du grand ménage",
            obligation_texts.overdue_text("Alex", "bathroom", "2026-12-19"))
        self.assertIn(
            "la tâche salle de bain du grand ménage",
            obligation_texts.overdue_text("Alex", "bathroom", "2026-12-05"))
        self.assertNotIn(
            "textiles",
            obligation_texts.overdue_text("Alex", "kitchen", "2026-12-19"))

    def test_agent_copy_matches_the_engine(self):
        source = (ROOT / "app" / "src" / "householdTools.js").read_text(
            encoding="utf-8")

        def constant(name):
            return re.search(rf"export const {name} = '([^']+)';", source).group(1)

        self.assertEqual(constant("TEXTILES_TASK"), cleaning_rules.TEXTILES_TASK)
        self.assertEqual(constant("TEXTILES_SINCE"),
                         cleaning_rules.TEXTILES_SINCE.isoformat())
        self.assertEqual(constant("TEXTILES_TASK_LABEL"),
                         texts.TEXTILES_LABELS["label"])

    def test_handbook_only_says_textiles_belong_to_the_task(self):
        data = json.loads(
            (ROOT / "config" / "cleaning_handbook.json").read_text(
                encoding="utf-8"))
        task = data["tasks"]["bathroom"]
        sections = [s for s in task["sections"] if s["title"] == "Textiles"]

        self.assertEqual(
            sections,
            [{"title": "Textiles", "frequency": "each_cycle", "items": [
                "Les textiles de la maison font partie de la tâche salle de "
                "bain."]}])
        self.assertEqual(
            [q["id"] for q in task["verification_questions"]][-1],
            "sdb-textiles")


class SeparateTurn(unittest.TestCase):

    def test_first_separate_turn_is_bruno(self):
        config = rules.load_config()

        self.assertEqual(config["order"], ["Alex", "Bruno", "Chris"])

        for day, holder in (("2026-12-26", "Bruno"), ("2027-01-09", "Chris"),
                            ("2027-01-23", "Alex")):
            self.assertEqual(
                rules.saturday_turn(config, "laundry", day)["holder"], holder)

    def test_who_is_next_follows_the_saturday_rotation(self):
        config = rules.load_config()

        for day, expected in (
            ("2026-12-13", ("Bruno", "2026-12-26")),
            ("2026-12-26", ("Bruno", "2026-12-26")),
            ("2026-12-27", ("Chris", "2027-01-09")),
        ):
            state = rules.state_on(config, day, [])["laundry"]
            self.assertEqual(
                (state["prochain"], state["prochain_samedi"]), expected, day)


if __name__ == "__main__":
    unittest.main()
