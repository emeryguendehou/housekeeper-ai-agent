#!/usr/bin/env python3
"""
Housekeeper — fêtes nommées pour le cycle à échéance de fête.

cleaning_admin.py set-holiday-label enregistre un libellé (table
tg_cycle_labels, opération journalisée, dry-run / jeton / --confirm /
--operation-key / --reason, annulable par revert). L'annonce et la
répartition disent alors « Pas de ménage pendant <libellé>, tout doit être
fini avant. » ; sans libellé, le texte générique reste. Les rappels ne
changent pas.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import sys
import unittest

from datetime import date

from test_completion_deadline import AdminBase, add_cycle, freeze
from test_production_prepare import fingerprint

sys.dont_write_bytecode = True

import notification_texts as texts  # noqa: E402

LABEL = "les fêtes de Noël et du Nouvel An"
WANTED = "Pas de ménage pendant les fêtes de Noël et du Nouvel An, tout doit être fini avant."
ARGS = ("set-holiday-label", "--sunday", "2026-12-27", "--label", LABEL)


class T01SetHolidayLabel(AdminBase):

    def setUp(self):
        super().setUp()
        freeze(self)
        self.apply("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31",
                   key="set-deadline:2026-12-27")

    def test_dry_run_apply_replay_and_revert(self):
        before = fingerprint(self.db)
        preview = self.ok(*ARGS)
        self.assertEqual(before, fingerprint(self.db))
        self.assertTrue(preview["dry_run"])
        self.assertEqual(preview["preview"]["note"], WANTED)
        self.assertTrue(preview["preview"]["reminders_unchanged"])

        token = preview["confirm_token"]
        result = self.ok(*ARGS, "--apply", "--confirm", token, "--operation-key",
                         "holiday-label:2026-12-27", "--reason", "test")
        self.assertFalse(result["dry_run"])
        self.assertEqual(self.rows("SELECT cycle_sunday, holiday_label FROM tg_cycle_labels"),
                         [{"cycle_sunday": "2026-12-27", "holiday_label": LABEL}])
        self.assertEqual(self.rows("SELECT kind FROM tg_admin_ops WHERE operation_key ="
                                   " 'holiday-label:2026-12-27'"), [{"kind": "override"}])
        self.assertEqual(self.rows("SELECT table_name, row_key, before_json FROM tg_admin_changes"
                                   " WHERE operation_key = 'holiday-label:2026-12-27'"),
                         [{"table_name": "tg_cycle_labels", "row_key": "2026-12-27",
                           "before_json": None}])

        # Rejouée : déjà appliquée, rien ne change.
        after = fingerprint(self.db)
        again = self.ok(*ARGS, "--apply", "--confirm", token, "--operation-key",
                        "holiday-label:2026-12-27", "--reason", "test")
        self.assertIn("déjà", json.dumps(again, ensure_ascii=False))
        self.assertEqual(after, fingerprint(self.db))
        other = self.ok(*ARGS, "--operation-key", "autre-cle")
        self.assertTrue(other["preview"]["nothing_to_do"])

        # L'échéance ne s'annule pas tant que les fêtes sont nommées.
        self.refused("revert", "--operation-key", "set-deadline:2026-12-27",
                     contains="annuler d'abord le libellé")

        preview = self.ok("revert", "--operation-key", "holiday-label:2026-12-27")
        self.assertEqual(preview["preview"]["rows_to_delete"], ["tg_cycle_labels 2026-12-27"])
        self.ok("revert", "--operation-key", "holiday-label:2026-12-27", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual(self.rows("SELECT * FROM tg_cycle_labels"), [])
        self.assertEqual(len(self.rows("SELECT * FROM tg_cycle_overrides")), 1)

        preview = self.ok("revert", "--operation-key", "set-deadline:2026-12-27")
        self.ok("revert", "--operation-key", "set-deadline:2026-12-27", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual(self.rows("SELECT * FROM tg_cycle_overrides"), [])

    def test_refusals(self):
        base = ("set-holiday-label", "--sunday", "2026-12-27", "--label")
        self.refused(*base, "Noël : Nouvel An", contains="deux-points")
        self.refused(*base, "   ", contains="vide ou trop long")
        self.refused(*base, "x" * 81, contains="vide ou trop long")
        self.refused("set-holiday-label", "--sunday", "2026-12-26", "--label", LABEL,
                     contains="pas un dimanche")
        self.refused("set-holiday-label", "--sunday", "2027-01-10", "--label", LABEL,
                     contains="set-deadline d'abord")
        self.apply(*ARGS, key="k1")
        self.refused(*base, "les fêtes de fin d'année", contains="revert d'abord")
        result = self.admin(*ARGS, "--apply", "--confirm", "x", "--operation-key", "k2",
                            "--reason", "test")
        self.assertNotEqual(result.returncode, 0)

    def test_table_absent_refused_other_commands_unaffected(self):
        self.execute("DROP TABLE tg_cycle_labels")
        self.refused(*ARGS, contains="migrate --apply")
        # Les autres commandes ne dépendent pas de la nouvelle table.
        self.ok("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31")
        self.ok("revert", "--operation-key", "set-deadline:2026-12-27")
        migrate = self.ok("migrate", "--apply")
        self.assertEqual(migrate["created"], ["tg_cycle_labels"])


class T02Texts(AdminBase):

    def setUp(self):
        super().setUp()
        freeze(self)
        add_cycle(self, "2026-12-27", "2027-01-02")
        self.apply("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31",
                   key="set-deadline:2026-12-27")

    def bodies(self, day):
        report = self.prepare(day, apply=False)
        return {d["delivery_key"]: d["body"] for d in report["deliveries"]}

    def test_announce_and_assignments_name_the_holidays(self):
        generic = self.bodies("2026-12-27")
        self.assertIn(texts.HOLIDAY_NOTE, generic["prod:announce:2026-12-27:group"])
        self.apply(*ARGS, key="holiday-label:2026-12-27")
        named = self.bodies("2026-12-27")
        self.assertEqual(set(named), set(generic))
        cycle_keys = [k for k in named if k.startswith(("prod:announce:", "prod:assign:"))]
        self.assertEqual(len(cycle_keys), 4)
        for key, body in named.items():
            if key not in cycle_keys:
                self.assertEqual(body, generic[key], key)
                continue
            self.assertIn(WANTED, body, key)
            self.assertNotIn("Les jours de fête", body, key)
            self.assertNotIn(":", body, key)
            self.assertEqual(body, generic[key].replace(texts.HOLIDAY_NOTE, WANTED), key)
        self.assertEqual(named["prod:assign:2026-12-27:m2"], texts.assign_text(
            "Bruno", ["kitchen", "vacuum_deep"], date(2026, 12, 31), holiday=True,
            holiday_label=LABEL))

    def test_reminders_unchanged(self):
        before = {day: self.bodies(day) for day in ("2026-12-28", "2026-12-30", "2026-12-31")}
        self.apply(*ARGS, key="holiday-label:2026-12-27")
        for day, bodies in before.items():
            self.assertEqual(self.bodies(day), bodies, day)
            self.assertEqual(len([k for k in bodies if k.startswith("prod:remind:")]), 3, day)

    def test_planned_assignment_refreshed_when_label_added(self):
        self.prepare("2026-12-27")
        self.apply(*ARGS, key="holiday-label:2026-12-27")
        report = self.prepare("2026-12-27")
        kinds = ("cleaning_announcement", "cleaning_assignment")
        self.assertEqual([d["action"] for d in report["deliveries"] if d["kind"] in kinds],
                         ["refresh"] * 4)
        self.assertTrue(all(WANTED in r["body"] for r in self.rows(
            "SELECT body FROM nm_delivery WHERE cycle_sunday='2026-12-27'"
            " AND kind IN ('cleaning_announcement', 'cleaning_assignment')")))
        again = self.prepare("2026-12-27")
        self.assertTrue(all(d["action"].startswith("unchanged") for d in again["deliveries"]))


class T03LabelCheck(unittest.TestCase):

    def test_check_holiday_label(self):
        self.assertEqual(texts.check_holiday_label("  les fêtes  de Noël "), "les fêtes de Noël")
        self.assertEqual(texts.holiday_note(LABEL), WANTED)
        self.assertEqual(texts.holiday_note(None), texts.HOLIDAY_NOTE)
        for bad in ("", "a:b", "x" * 81, None):
            with self.assertRaises(ValueError):
                texts.check_holiday_label(bad)


if __name__ == "__main__":
    unittest.main()
