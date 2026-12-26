#!/usr/bin/env python3
"""
Housekeeper — phase 5 côté moteur :
- échéance avancée pour les fêtes (cleaning_admin.py set-deadline,
  tg_cycle_overrides) et son effet sur prepare-production ;
- sections mensuelles du cahier au premier grand ménage du mois ;
- plus de rappel pour une tâche déclarée faite ;
- migration additive des nouvelles tables.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path

from test_production_prepare import (
    Base, ENGINE, ROOT, STAMP, TARGET, fingerprint, subprocess_env,
)

sys.dont_write_bytecode = True

import notification_texts as texts  # noqa: E402
import cycle_deadlines  # noqa: E402

CLEANING_ADMIN = ENGINE / "cleaning_admin.py"
HOLIDAY = texts.HOLIDAY_NOTE

# Jour de référence fixe : les dates des scénarios restent à venir quelle que soit
# la date à laquelle la suite est lancée.
FROZEN_TODAY = (
    "import runpy, sys\n"
    "from datetime import date\n"
    "sys.path.insert(0, sys.argv[1])\n"
    "import admin_ops\n"
    "admin_ops.today_paris = lambda: date(2026, 12, 20)\n"
    "sys.argv = sys.argv[2:]\n"
    "runpy.run_path(sys.argv[0], run_name='__main__')\n"
)


def add_cycle(base, sunday, saturday, statuses=None):
    statuses = statuses or {}
    for code, name in TARGET.items():
        base.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
            " created_at, updated_at, completed_at, completed_by)"
            " VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
            (f"cleaning:{sunday}:{code}", code, name, f"{saturday}T12:00:00+01:00",
             statuses.get(code, "pending"), STAMP, STAMP,
             STAMP if statuses.get(code) == "completed" else None,
             name if statuses.get(code) == "completed" else None),
        )


def freeze(base):
    base.execute(
        "INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token,"
        " applied_at) VALUES ('freeze-plan:2026-12-13', 'freeze_plan', '{}', 'test', 't', ?)",
        (STAMP,))
    base.execute(
        "INSERT INTO tg_rotation_meta (id, anchor_sunday, interval_days, base_sunday,"
        " heavy_codes, light_codes, pairing, previous_sunday, previous_allocation_json,"
        " previous_source, operation_key, frozen_at) VALUES (1, '2026-11-29', 14,"
        " '2026-12-13', 'x', 'x', 'vary', '2026-11-29', '{}', 'test',"
        " 'freeze-plan:2026-12-13', ?)", (STAMP,))


class AdminBase(Base):

    def admin(self, *args):
        return subprocess.run(
            [sys.executable, "-B", "-c", FROZEN_TODAY, str(ENGINE), str(CLEANING_ADMIN),
             "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, timeout=60, env=subprocess_env(),
        )

    def ok(self, *args):
        result = self.admin(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def refused(self, *args, contains):
        before = fingerprint(self.db)
        result = self.admin(*args)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(contains, result.stderr)
        self.assertEqual(before, fingerprint(self.db))

    def apply(self, *args, key):
        preview = self.ok(*args)
        return self.ok(*args, "--apply", "--confirm", preview["confirm_token"],
                       "--operation-key", key, "--reason", "test")


# ============================================================
# SET-DEADLINE
# ============================================================

class T01SetDeadline(AdminBase):

    def setUp(self):
        super().setUp()
        freeze(self)

    def test_dry_run_apply_idempotence_and_revert(self):
        args = ("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31")
        before = fingerprint(self.db)
        preview = self.ok(*args)
        self.assertEqual(before, fingerprint(self.db))
        self.assertTrue(preview["dry_run"])
        self.assertEqual(preview["preview"]["reminder_days"],
                         ["2026-12-28", "2026-12-30", "2026-12-31"])

        token = preview["confirm_token"]
        result = self.ok(*args, "--apply", "--confirm", token, "--operation-key",
                         "set-deadline:2026-12-27", "--reason", "test")
        self.assertFalse(result["dry_run"])
        self.assertEqual(
            self.rows("SELECT cycle_sunday, deadline_day, kind FROM tg_cycle_overrides"),
            [{"cycle_sunday": "2026-12-27", "deadline_day": "2026-12-31", "kind": "holiday"}])
        self.assertEqual(self.rows("SELECT kind FROM tg_admin_ops WHERE operation_key ="
                                   " 'set-deadline:2026-12-27'"), [{"kind": "override"}])
        changes = self.rows("SELECT table_name, row_key, before_json FROM tg_admin_changes"
                            " WHERE operation_key = 'set-deadline:2026-12-27'")
        self.assertEqual(changes, [{"table_name": "tg_cycle_overrides",
                                    "row_key": "2026-12-27", "before_json": None}])

        again = self.ok(*args, "--apply", "--confirm", token, "--operation-key",
                        "set-deadline:2026-12-27", "--reason", "test")
        self.assertIn("déjà", json.dumps(again, ensure_ascii=False))
        # Dry-run sous la clé par défaut : opération déjà appliquée.
        self.assertIn("déjà", json.dumps(self.ok(*args), ensure_ascii=False))
        # Autre clé, même contenu : rien à faire.
        other = self.ok(*args, "--operation-key", "autre-cle")
        self.assertTrue(other["preview"]["nothing_to_do"])
        self.assertEqual(len(self.rows("SELECT * FROM tg_cycle_overrides")), 1)

        preview = self.ok("revert", "--operation-key", "set-deadline:2026-12-27")
        self.ok("revert", "--operation-key", "set-deadline:2026-12-27", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual(self.rows("SELECT * FROM tg_cycle_overrides"), [])

    def test_refusals(self):
        self.refused("set-deadline", "--sunday", "2026-12-26", "--deadline", "2026-12-31",
                     contains="pas un dimanche")
        self.refused("set-deadline", "--sunday", "2026-12-20", "--deadline", "2026-12-24",
                     contains="plan figé")
        self.refused("set-deadline", "--sunday", "2026-12-27", "--deadline", "2027-01-02",
                     contains="entre le lundi et le vendredi")
        self.refused("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-27",
                     contains="entre le lundi et le vendredi")
        self.apply("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31",
                   key="k1")
        self.refused("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-30",
                     contains="revert d'abord")
        result = self.admin("set-deadline", "--sunday", "2026-12-27", "--deadline",
                            "2026-12-30", "--apply", "--confirm", "x",
                            "--operation-key", "k2", "--reason", "test")
        self.assertNotEqual(result.returncode, 0)

    def test_refused_without_frozen_plan(self):
        self.execute("DELETE FROM tg_rotation_meta")
        self.refused("set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-31",
                     contains="freeze-plan")


# ============================================================
# PREPARE-PRODUCTION AVEC ÉCHÉANCE AVANCÉE
# ============================================================

class T02HolidayPlanning(AdminBase):

    def setUp(self):
        super().setUp()
        freeze(self)
        add_cycle(self, "2026-12-27", "2027-01-02")
        self.execute("INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind,"
                     " operation_key, created_at) VALUES ('2026-12-27', '2026-12-31',"
                     " 'holiday', 'freeze-plan:2026-12-13', ?)", (STAMP,))

    def kinds(self, day):
        report = self.prepare(day, apply=False)
        return [(d["kind"], d["member"]) for d in report["deliveries"]], report

    def test_sunday_texts_mention_deadline_and_holidays(self):
        _, report = self.kinds("2026-12-27")
        self.assertEqual(report["cycle"], {"sunday": "2026-12-27", "due": "2026-12-31",
                                           "holiday": True})
        bodies = {d["delivery_key"]: d["body"] for d in report["deliveries"]}
        announce = bodies["prod:announce:2026-12-27:group"]
        self.assertIn("d'ici le jeudi 31 décembre.", announce)
        self.assertIn(HOLIDAY, announce)
        assign = bodies["prod:assign:2026-12-27:m2"]
        self.assertEqual(assign, texts.assign_text(
            "Bruno", ["kitchen", "vacuum_deep"], date(2026, 12, 31), holiday=True))
        self.assertIn(HOLIDAY, assign)
        for body in bodies.values():
            self.assertNotIn(":", body)
            self.assertNotIn("samedi 2 janvier", body)

    def test_reminders_until_thursday_only(self):
        for day in ("2026-12-28", "2026-12-30", "2026-12-31"):
            kinds, report = self.kinds(day)
            self.assertEqual(sorted(k for k, _ in kinds if k == "cleaning_reminder"),
                             ["cleaning_reminder"] * 3, day)
        _, report = self.kinds("2026-12-31")
        body = next(d["body"] for d in report["deliveries"] if d["member"] == "Bruno"
                    and d["kind"] == "cleaning_reminder")
        self.assertIn("aujourd'hui au plus tard, jeudi 31 décembre", body)
        _, report = self.kinds("2026-12-28")
        body = next(d["body"] for d in report["deliveries"] if d["member"] == "Bruno"
                    and d["kind"] == "cleaning_reminder")
        self.assertIn("d'ici le jeudi 31 décembre", body)
        for day in ("2026-12-29", "2027-01-01", "2027-01-02"):
            kinds, _ = self.kinds(day)
            self.assertEqual([k for k, _ in kinds if k == "cleaning_reminder"], [], day)

    def test_normal_cycle_unchanged(self):
        days = [d for d in ("2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17",
                            "2026-12-18", "2026-12-19")
                if any(k == "cleaning_reminder" for k, _ in self.kinds(d)[0])]
        self.assertEqual(days, ["2026-12-14", "2026-12-16", "2026-12-18", "2026-12-19"])
        _, report = self.kinds("2026-12-13")
        self.assertNotIn(HOLIDAY, json.dumps(report, ensure_ascii=False))


# ============================================================
# SECTIONS MENSUELLES
# ============================================================

class T03MonthlySections(Base):

    def test_first_cycle_of_month_from_2027(self):
        add_cycle(self, "2027-01-10", "2027-01-16")
        add_cycle(self, "2027-01-24", "2027-01-30")
        report = self.prepare("2027-01-10", apply=False)
        bodies = {d["member"]: d["body"] for d in report["deliveries"]
                  if d["kind"] == "cleaning_assignment"}
        self.assertIn("C'est la semaine de grand ménage, avec en plus ce mois-ci les "
                      "tâches mensuelles du salon et des espaces communs (portes et cadres, "
                      "porte donnant sur le balcon et volet, balcon, plafonds).",
                      bodies["Chris"])
        self.assertIn("les tâches mensuelles de la cuisine (fenêtre et volet).",
                      bodies["Bruno"])
        self.assertNotIn("mensuelles", bodies["Alex"])
        for day in ("2027-01-24", "2026-12-13"):
            report = self.prepare(day, apply=False)
            self.assertNotIn("mensuelles", json.dumps(report, ensure_ascii=False), day)

    def test_unreadable_handbook_fails_closed(self):
        add_cycle(self, "2027-01-10", "2027-01-16")
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "h.json"
            bad.write_text("{", encoding="utf-8")
            with self.assertRaises(ValueError):
                texts.monthly_sections("common", bad)


# ============================================================
# TÂCHE FAITE : PLUS DE RAPPEL
# ============================================================

class T04NoReminderOnceDone(Base):

    def test_completed_tasks_are_not_reminded(self):
        self.execute("UPDATE tm_tasks SET status='completed', completed_at=?, completed_by="
                     "'Bruno' WHERE id='cleaning:2026-12-13:kitchen'", (STAMP,))
        self.execute("UPDATE tm_tasks SET status='completed', completed_at=?, completed_by="
                     "assigned_to WHERE id IN ('cleaning:2026-12-13:bathroom',"
                     " 'cleaning:2026-12-13:toilets')", (STAMP,))
        self.prepare("2026-12-14")
        by_member = {r["member"]: r for r in self.rows(
            "SELECT m.name AS member, d.task_ids, d.body FROM nm_delivery d"
            " JOIN members m ON m.id = d.member_id WHERE d.kind = 'cleaning_reminder'")}
        self.assertNotIn("Alex", by_member)
        self.assertEqual(json.loads(by_member["Bruno"]["task_ids"]),
                         ["cleaning:2026-12-13:vacuum_deep"])
        self.assertNotIn("cuisine", by_member["Bruno"]["body"])


# ============================================================
# MIGRATION ADDITIVE
# ============================================================

class T05MigrateAdditive(unittest.TestCase):

    def test_creates_only_new_tables(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.sqlite"
            conn = sqlite3.connect(path)
            sys.path.insert(0, str(ENGINE))
            import cleaning_admin
            for name in ("tg_admin_ops", "tg_admin_changes", "tg_rotation_meta",
                         "tg_rotation_plan"):
                conn.execute(cleaning_admin.SCHEMA[name])
            conn.commit()
            conn.close()
            run = lambda *a: subprocess.run(  # noqa: E731
                [sys.executable, "-B", str(CLEANING_ADMIN), "--db", str(path), *a],
                capture_output=True, text=True, env=subprocess_env())
            dry = json.loads(run("migrate").stdout)
            self.assertEqual(dry["tables_to_create"],
                             ["tg_cycle_overrides", "hk_task_attestations",
                              "tg_cycle_labels", "tg_cycle_allocations"])
            applied = json.loads(run("migrate", "--apply").stdout)
            self.assertEqual(applied["created"], ["tg_cycle_overrides", "hk_task_attestations",
                                                  "tg_cycle_labels", "tg_cycle_allocations"])
            again = json.loads(run("migrate", "--apply").stdout)
            self.assertEqual(again["tables_to_create"], [])


class T06ReminderDays(unittest.TestCase):

    def test_reminder_days(self):
        self.assertEqual(cycle_deadlines.reminder_days(date(2026, 12, 13), date(2026, 12, 19)),
                         [date(2026, 12, 14), date(2026, 12, 16), date(2026, 12, 18),
                          date(2026, 12, 19)])
        self.assertEqual(cycle_deadlines.reminder_days(date(2026, 12, 27), date(2026, 12, 31)),
                         [date(2026, 12, 28), date(2026, 12, 30), date(2026, 12, 31)])


if __name__ == "__main__":
    unittest.main()
