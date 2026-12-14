"""
Tours de l'aspirateur d'entretien (décision du 13/12) : rappel le jour J,
rappel du lendemain, puis tour manqué et personne suivante. Bases
temporaires seulement, aucun envoi : le statut « sent » est posé à la main,
comme le ferait le transport.

  python3 -B -m unittest discover -s tests -p 'test_vacuum_turns.py' -v
"""

import sqlite3
import unittest

from test_e6_obligation_messages import set_switches
from test_e7_reminders import CONFIG, REMINDERS_ON, RBase, rules, texts

OBL = "vacuum_regular"
ALEX, BRUNO, CHRIS = 1, 2, 3


class VacuumBase(RBase):

    def setUp(self):
        super().setUp()
        set_switches(self.db, **REMINDERS_ON)

    def run_day(self, day, status="sent"):
        """Préparation de 09:45 puis envoi (ou échec) du jour."""

        report = self.ob_prepare(day, today=day)

        if status is not None:
            self.mark_sent(day, status)

        return report

    def vacuum(self, *columns):
        columns = columns or ("delivery_day", "member_id")

        return [
            tuple(r[c] for c in columns)
            for r in sorted(self.reminders("turn_nudge"),
                            key=lambda r: r["delivery_day"])
            if r["obligation"] == OBL
        ]

    def body(self, day):
        rows = [r for r in self.reminders("turn_nudge")
                if r["obligation"] == OBL and r["delivery_day"] == day]
        self.assertEqual(len(rows), 1, day)

        return rows[0]["body"]


class CurrentCase(VacuumBase):
    """Cas en cours : rappel envoyé à Alex le dimanche 13/12."""

    def test_week_without_any_declaration(self):
        for day in ("2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16",
                    "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"):
            self.run_day(day)

        self.assertEqual(
            self.vacuum("delivery_day", "member_id", "not_before", "state_ref"),
            [
                ("2026-12-13", ALEX, "10:00", "Alex|2026-12-10|first|start"),
                ("2026-12-14", ALEX, "18:00", "Alex|2026-12-10|final|start"),
                ("2026-12-15", BRUNO, "18:00", "Bruno|2026-12-14|first|missed"),
                ("2026-12-16", BRUNO, "18:00", "Bruno|2026-12-14|final|missed"),
                ("2026-12-17", CHRIS, "18:00", "Chris|2026-12-16|first|missed"),
                ("2026-12-18", CHRIS, "18:00", "Chris|2026-12-16|final|missed"),
                ("2026-12-19", ALEX, "10:00", "Alex|2026-12-18|first|missed"),
                ("2026-12-20", ALEX, "10:00", "Alex|2026-12-18|final|missed"),
            ])

        self.assertEqual(
            self.body("2026-12-15"),
            "Bruno, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui même, aucun passage n'est encore noté. "
            "C'est la semaine de grand ménage, ne le remets pas à demain.")
        self.assertEqual(
            self.body("2026-12-16"),
            "Bruno, c'est ton tour de passer l'aspirateur d'entretien, "
            "aucun passage n'est encore noté, à faire aujourd'hui au plus tard.")
        self.assertEqual(
            self.body("2026-12-19"),
            "Alex, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui même, aucun passage n'est encore noté. "
            "C'est la semaine de grand ménage, ne le remets pas à demain. "
            "Tu comptes un tour d'aspirateur manqué.")
        self.assertNotIn("manqué", self.body("2026-12-20"))
        self.assertEqual(
            [r for r in self.ob_rows() if r["audience"] == "group"
             and r["obligation"] == OBL], [])

    def test_outside_grand_menage_week_the_deadline_is_tomorrow(self):
        self.add_event(OBL, "Alex", "2026-12-18")
        self.run_day("2026-12-21")

        self.assertEqual(
            self.body("2026-12-21"),
            "Bruno, c'est ton tour de passer l'aspirateur d'entretien "
            "aujourd'hui, ou au plus tard demain mardi 22 décembre, "
            "le dernier passage date de vendredi 18 décembre.")


class NotReallySent(VacuumBase):
    """Un tour n'est manqué que si le rappel est réellement parti."""

    def test_unsent_reminder_is_no_missed_turn(self):
        for status in ("ambiguous", "skipped", "expired", None):
            with self.subTest(status=status):
                with sqlite3.connect(self.db) as conn:
                    conn.execute("DELETE FROM ob_delivery")

                for day in ("2026-12-13", "2026-12-14", "2026-12-15"):
                    self.run_day(day, status)

                self.assertEqual(
                    self.vacuum(),
                    [("2026-12-13", ALEX), ("2026-12-14", ALEX),
                     ("2026-12-15", ALEX)])
                self.assertNotIn("manqué", self.body("2026-12-15"))

    def test_turn_starts_the_day_the_reminder_really_leaves(self):
        self.run_day("2026-12-13", "ambiguous")

        for day in ("2026-12-14", "2026-12-15", "2026-12-16"):
            self.run_day(day)

        self.assertEqual(
            self.vacuum("delivery_day", "member_id", "state_ref"),
            [
                ("2026-12-13", ALEX, "Alex|2026-12-10|first|start"),
                ("2026-12-14", ALEX, "Alex|2026-12-10|first|start"),
                ("2026-12-15", ALEX, "Alex|2026-12-10|final|start"),
                ("2026-12-16", BRUNO, "Bruno|2026-12-15|first|missed"),
            ])

    def test_second_reminder_not_sent_the_turn_is_still_missed(self):
        self.run_day("2026-12-13")
        self.run_day("2026-12-14", "ambiguous")
        self.run_day("2026-12-15")

        self.assertEqual(self.vacuum()[-1], ("2026-12-15", BRUNO))


class Declarations(VacuumBase):

    def test_done_the_day_after_keeps_the_rhythm(self):
        self.run_day("2026-12-13")
        self.run_day("2026-12-14")
        self.add_event(OBL, "Alex", "2026-12-14")

        for day in ("2026-12-15", "2026-12-16", "2026-12-17"):
            self.run_day(day)

        self.assertEqual(self.vacuum()[-1], ("2026-12-17", BRUNO))
        self.assertEqual(len(self.vacuum()), 3)
        self.assertNotIn("manqué", self.body("2026-12-17"))

    def test_backdated_declaration_within_the_margin_erases_the_miss(self):
        self.run_day("2026-12-13")
        self.run_day("2026-12-14")
        self.ob_prepare("2026-12-15", today="2026-12-15")
        # « je l'ai fait hier », dit le 15 avant 18:00.
        self.add_event(OBL, "Alex", "2026-12-14")
        self.ob_prepare("2026-12-15", today="2026-12-15")
        row = [r for r in self.reminders("turn_nudge")
               if r["delivery_day"] == "2026-12-15"][0]

        self.assertEqual((row["status"], row["status_reason"]),
                         ("skipped", "no_longer_needed"))
        self.run_day("2026-12-17")
        self.assertNotIn("manqué", self.body("2026-12-17"))

    def test_late_declaration_counts_as_a_pass_and_keeps_the_miss(self):
        self.run_day("2026-12-13")
        self.run_day("2026-12-14")
        self.ob_prepare("2026-12-15", today="2026-12-15")
        self.add_event(OBL, "Alex", "2026-12-15")
        self.ob_prepare("2026-12-15", today="2026-12-15")
        row = [r for r in self.reminders("turn_nudge")
               if r["delivery_day"] == "2026-12-15"][0]
        self.assertEqual((row["member_id"], row["status"]), (BRUNO, "skipped"))

        for day in ("2026-12-16", "2026-12-17", "2026-12-18"):
            self.run_day(day)

        # Le rythme repart du 15/12 : Bruno le 18, puis Chris, puis Alex
        # (la déclaration tardive ne le fait pas sauter en plus).
        self.assertEqual(self.vacuum()[-1], ("2026-12-18", BRUNO))
        self.add_event(OBL, "Bruno", "2026-12-18")
        self.run_day("2026-12-21")
        self.assertEqual(self.vacuum()[-1], ("2026-12-21", CHRIS))
        self.add_event(OBL, "Chris", "2026-12-21")
        self.run_day("2026-12-24")
        self.assertEqual(self.vacuum()[-1], ("2026-12-24", ALEX))
        self.assertIn("Tu comptes un tour d'aspirateur manqué.",
                      self.body("2026-12-24"))

    def test_someone_else_keeps_the_current_behaviour(self):
        self.run_day("2026-12-13")
        self.add_event(OBL, "Chris", "2026-12-13")

        for day in ("2026-12-14", "2026-12-15", "2026-12-16"):
            self.run_day(day)

        self.assertEqual(self.vacuum(),
                         [("2026-12-13", ALEX), ("2026-12-16", ALEX)])
        self.assertNotIn("manqué", self.body("2026-12-16"))

    def test_two_missed_turns_give_no_catch_up_turn(self):
        # Alex ne déclare jamais, les deux autres passent le jour du rappel.
        done = {"2026-12-15": "Bruno", "2026-12-18": "Chris",
                "2026-12-23": "Bruno", "2026-12-26": "Chris",
                "2026-12-31": "Bruno"}

        for i in range(13, 32):
            day = f"2026-12-{i}"
            self.run_day(day)

            if day in done:
                self.add_event(OBL, done[day], day)

        firsts = [
            (day, member) for day, member, ref in self.vacuum(
                "delivery_day", "member_id", "state_ref")
            if "|first|" in ref
        ]
        # Jamais deux tours de suite pour Alex afin de « rattraper ».
        self.assertEqual(firsts, [
            ("2026-12-13", ALEX), ("2026-12-15", BRUNO),
            ("2026-12-18", CHRIS), ("2026-12-21", ALEX),
            ("2026-12-23", BRUNO), ("2026-12-26", CHRIS),
            ("2026-12-29", ALEX), ("2026-12-31", BRUNO),
        ])
        self.assertIn("Tu comptes un tour d'aspirateur manqué.",
                      self.body("2026-12-21"))
        self.assertIn("Tu comptes 2 tours d'aspirateur manqués.",
                      self.body("2026-12-29"))


class Stability(VacuumBase):

    def test_two_runs_and_todays_send_change_nothing(self):
        self.run_day("2026-12-13")
        self.run_day("2026-12-14")
        first = self.ob_prepare("2026-12-15", today="2026-12-15")
        before = self.rows("SELECT * FROM ob_delivery ORDER BY delivery_key")
        second = self.ob_prepare("2026-12-15", today="2026-12-15")
        self.assertEqual(
            before,
            self.rows("SELECT * FROM ob_delivery ORDER BY delivery_key"))
        self.assertTrue(any(d["action"] == "create" for d in first["deliveries"]))
        self.assertTrue(all(d["action"].startswith("unchanged")
                            for d in second["deliveries"]))
        self.mark_sent("2026-12-15")
        third = self.ob_prepare("2026-12-15", today="2026-12-15")
        self.assertEqual(
            [d["action"] for d in third["deliveries"]
             if d["kind"] == "turn_nudge"], ["unchanged:sent"])
        self.assertEqual(len(self.vacuum()), 3)


class Rules(unittest.TestCase):

    def test_state_on_names_the_next_person_after_a_miss(self):
        sent = [{"obligation": OBL, "member": "Alex", "day": "2026-12-13"}]

        for day, expected in (("2026-12-14", "Alex"), ("2026-12-15", "Bruno")):
            self.assertEqual(
                rules.state_on(CONFIG, day, [], reminders=sent)[OBL]["prochain"],
                expected, day)

        replay = rules.cadence_replay(
            CONFIG, OBL, [], day="2026-12-15", reminders=sent)
        self.assertEqual(replay["missed"],
                         {"Alex": 1, "Bruno": 0, "Chris": 0})
        self.assertEqual(replay["announce"], {"Alex": 1})

    def test_baseline_forgets_older_misses(self):
        sent = [{"obligation": OBL, "member": "Alex", "day": "2026-12-13"}]
        replay = rules.cadence_replay(
            CONFIG, OBL, [], day="2026-12-20", reminders=sent,
            baseline_day="2026-12-18")

        self.assertEqual(replay["missed"]["Alex"], 0)
        self.assertEqual(replay["announce"], {})

    def test_text_refusals_and_no_colon(self):
        with self.assertRaises(ValueError):
            texts.vacuum_text("Alex", day="2026-12-13",
                              deadline="2026-12-14", missed=-1)

        text = texts.vacuum_text(
            "Alex", day="2026-12-19", deadline="2026-12-20",
            grand_menage=True, missed=3)
        self.assertNotIn(":", text)
        self.assertIn("3 tours d'aspirateur manqués", text)


if __name__ == "__main__":
    unittest.main()
