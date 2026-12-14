#!/usr/bin/env python3
"""
Housekeeper — étape E2b : texte des tâches mensuelles du cahier.

Quand le grand ménage du premier dimanche du mois contient des tâches
mensuelles, la répartition privée et l'annonce du groupe disent que c'est
la semaine de grand ménage, avec ces tâches en plus.

Garantie centrale : les cycles SANS tâche mensuelle (13/12, 27/12, 24/01)
produisent exactement les mêmes octets qu'avant E2b. La référence est
tests/fixtures/prepare_texts_no_monthly_golden.json, produite par le code
d'AVANT E2b (python3 tests/test_monthly_text.py --write-golden). Ne la
régénère jamais pour « faire passer » un test.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import sys
import unittest

from pathlib import Path

from test_completion_deadline import AdminBase, freeze
from test_production_prepare import ROOT, STAMP, TARGET

sys.dont_write_bytecode = True

import notification_texts as texts  # noqa: E402

GOLDEN = ROOT / "tests" / "fixtures" / "prepare_texts_no_monthly_golden.json"

# Répartition réelle du cycle du 27/12 (cleaning_rules, grille figée).
ALLOC_1227 = {
    "kitchen": "Alex", "mop": "Alex",
    "common": "Bruno", "toilets": "Bruno",
    "bathroom": "Chris", "vacuum_deep": "Chris",
}
# Répartition du cycle du 10/01 (grille figée) : avec tâches mensuelles.
ALLOC_0110 = {
    "common": "Alex", "vacuum_deep": "Alex",
    "bathroom": "Bruno", "mop": "Bruno",
    "kitchen": "Chris", "toilets": "Chris",
}
ALLOC_0124 = TARGET

LABEL = "les fêtes de Noël et du Nouvel An"

NO_MONTHLY_DAYS = (
    [f"2026-12-{d:02d}" for d in range(13, 20)]
    + [f"2026-12-{d:02d}" for d in range(27, 32)]
    + ["2027-01-01", "2027-01-02"]
    + [f"2027-01-{d:02d}" for d in range(24, 31)]
)

PHRASE_PRIVATE = (
    "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches "
    "mensuelles {tache} ({sujets})."
)


def add_alloc(base, sunday, saturday, alloc):
    for code, name in alloc.items():
        base.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
            " created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)",
            (f"cleaning:{sunday}:{code}", code, name, f"{saturday}T12:00:00+01:00",
             STAMP, STAMP),
        )


class Scenario(AdminBase):
    """13/12 (base), 27/12 (échéance 31/12, fêtes nommées), 10/01 et 24/01."""

    def setUp(self):
        super().setUp()
        freeze(self)
        add_alloc(self, "2026-12-27", "2027-01-02", ALLOC_1227)
        add_alloc(self, "2027-01-10", "2027-01-16", ALLOC_0110)
        add_alloc(self, "2027-01-24", "2027-01-30", ALLOC_0124)
        self.apply("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31",
                   key="set-deadline:2026-12-27")
        self.apply("set-holiday-label", "--sunday", "2026-12-27", "--label", LABEL,
                   key="holiday-label:2026-12-27")

    def bodies(self, days):
        result = {}
        for day in days:
            report = self.prepare(day, apply=False)
            result[day] = [
                {"delivery_key": d["delivery_key"], "kind": d["kind"],
                 "member": d["member"], "body": d["body"]}
                for d in report["deliveries"]
            ]
        return result


class T01NoMonthlyIsByteIdentical(Scenario):

    def test_cycles_without_monthly_tasks_unchanged(self):
        golden = json.loads(GOLDEN.read_text(encoding="utf-8"))
        current = self.bodies(NO_MONTHLY_DAYS)
        self.assertEqual(sorted(golden), sorted(current))

        for day in NO_MONTHLY_DAYS:
            self.assertEqual(golden[day], current[day], day)
            # Octet pour octet, sans normalisation.
            self.assertEqual(
                json.dumps(golden[day], ensure_ascii=False).encode("utf-8"),
                json.dumps(current[day], ensure_ascii=False).encode("utf-8"), day)

        # Le golden contient bien les messages du dimanche 13/12 et du 27/12.
        kinds_1213 = {d["kind"] for d in golden["2026-12-13"]}
        self.assertEqual(kinds_1213, {
            "cleaning_announcement", "cleaning_assignment", "introduction"})
        kinds_1227 = {d["kind"] for d in golden["2026-12-27"]}
        self.assertIn("cleaning_announcement", kinds_1227)
        blob = json.dumps(golden, ensure_ascii=False)
        self.assertNotIn("mensuelles", blob)
        self.assertNotIn("semaine de grand ménage", blob)
        self.assertIn(LABEL, blob)


class T02MonthlyText(Scenario):

    def delivered(self, day):
        report = self.prepare(day, apply=False)
        return {(d["kind"], d["member"]): d["body"] for d in report["deliveries"]}

    def test_private_assignment_says_it_is_cleaning_week(self):
        bodies = self.delivered("2027-01-10")
        chris = bodies[("cleaning_assignment", "Chris")]
        bruno = bodies[("cleaning_assignment", "Bruno")]
        alex = bodies[("cleaning_assignment", "Alex")]

        self.assertTrue(chris.endswith(PHRASE_PRIVATE.format(
            tache="de la cuisine", sujets="fenêtre et volet")), chris)
        self.assertTrue(alex.endswith(PHRASE_PRIVATE.format(
            tache="du salon et des espaces communs",
            sujets="portes et cadres, porte donnant sur le balcon et volet, "
                   "balcon, plafonds")), alex)
        self.assertNotIn("mensuelles", bruno)
        self.assertNotIn("semaine de grand ménage", bruno)
        self.assertNotIn("premier grand ménage du mois", "\n".join(bodies.values()))

    def test_group_announcement_says_it_too(self):
        announce = self.delivered("2027-01-10")[("cleaning_announcement", None)]
        lines = announce.split("\n")
        self.assertEqual(lines[1], texts.ANNOUNCE_MONTHLY)
        self.assertIn("semaine de grand ménage", announce)
        self.assertIn("tâches mensuelles", announce)
        # Seule la phrase générale est ajoutée : le reste est le texte normal.
        plain = texts.announce_text(
            [(c, n) for c, n in ALLOC_0110.items()], texts.date.fromisoformat("2027-01-16"))
        self.assertEqual(announce.replace(texts.ANNOUNCE_MONTHLY + "\n", ""), plain)

    def test_no_colon_anywhere(self):
        for day in ("2027-01-10", "2027-01-11", "2027-01-16"):
            report = self.prepare(day, apply=False)
            for delivery in report["deliveries"]:
                self.assertNotIn(":", delivery["body"], (day, delivery["kind"]))

    def test_reminders_unchanged_in_monthly_week(self):
        report = self.prepare("2027-01-11", apply=False)
        for delivery in report["deliveries"]:
            self.assertNotIn("mensuelles", delivery["body"])
            self.assertNotIn("semaine de grand ménage", delivery["body"])


class T03Templates(unittest.TestCase):

    def test_single_task_sentence_matches_proposal(self):
        self.assertEqual(
            texts.monthly_text("kitchen", ["fenêtre et volet"]),
            "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches "
            "mensuelles de la cuisine (fenêtre et volet).")

    def test_no_subjects_no_sentence(self):
        self.assertIsNone(texts.monthly_text("bathroom", []))
        self.assertIsNone(texts.monthly_sentence({}))
        self.assertIsNone(texts.monthly_sentence({"bathroom": []}))

    def test_two_tasks_one_sentence_in_rule_order(self):
        sentence = texts.monthly_sentence({
            "kitchen": ["fenêtre et volet"], "common": ["balcon"],
        })
        # Grosses dans l'ordre des règles : cuisine avant salon.
        self.assertEqual(
            sentence,
            "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches "
            "mensuelles de la cuisine (fenêtre et volet) et du salon et des espaces "
            "communs (balcon).")
        self.assertNotIn(":", sentence)

    def test_unknown_task_refused(self):
        with self.assertRaises(ValueError):
            texts.monthly_announce({"nope": ["x"]})
        with self.assertRaises(ValueError):
            texts.announce_text(list(ALLOC_0124.items()), texts.date(2027, 1, 16),
                                monthly={"nope": ["x"]})

    def test_announce_without_monthly_unchanged_signature(self):
        tasks = list(ALLOC_0124.items())
        due = texts.date(2026, 12, 19)
        self.assertEqual(
            texts.announce_text(tasks, due),
            texts.announce_text(tasks, due, monthly=None))
        self.assertEqual(
            texts.announce_text(tasks, due),
            texts.announce_text(tasks, due, monthly={"kitchen": []}))


def write_golden():
    import tempfile
    import unittest as _unittest

    class Writer(Scenario):
        def runTest(self):
            pass

    case = Writer()
    case.setUp()
    try:
        data = case.bodies(NO_MONTHLY_DAYS)
    finally:
        case.tearDown()

    GOLDEN.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Référence écrite : {GOLDEN} ({sum(len(v) for v in data.values())} messages)")


if __name__ == "__main__":
    if "--write-golden" in sys.argv:
        write_golden()
    else:
        unittest.main()
