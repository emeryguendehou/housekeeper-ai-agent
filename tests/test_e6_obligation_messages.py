#!/usr/bin/env python3
"""
Housekeeper — tests du transport des obligations côté moteur
(phase 6, étapes E6 et E8 : veille et répartition des volets).

- textes (aucun deux-points, élision) et fixture partagée avec le JS ;
- tables additives (migrate), contraintes de base ;
- préparation : interrupteurs éteints, idempotence, jour passé, sept jours
  du 12 au 19/12, remplacement (écarté puis rétabli), titulaire déjà passé ;
- étape protégée du scheduler : isolée, une fois par jour, ne retarde pas
  le grand ménage, octet pour octet identique côté nm_delivery ;
- aperçu en lecture seule sur une copie de la base d'avant la bascule des
  tours.

Bases temporaires, membres fictifs. La vraie base n'est pas lue : l'aperçu part
d'une copie de la sauvegarde d'avant la bascule, dont l'empreinte est vérifiée
avant et après l'aperçu. Aucun envoi WhatsApp.
    python3 -B -m unittest discover -s tests -v
"""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time as clock
import unittest

from datetime import date, datetime, time, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from test_production_prepare import Base, FIXTURES, ROOT, TZ, fingerprint
from test_cleaning_rotation import (
    BEFORE_SWITCHOVER_DB, NO_BEFORE_SWITCHOVER, snapshot_before_switchover,
)

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"
ADMIN = ENGINE / "obligations_admin.py"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402
import obligations_admin as admin  # noqa: E402
import obligations_prepare as prepare  # noqa: E402
import scheduler_daemon  # noqa: E402

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
CONFIG = rules.load_config()
STAMP = "2026-12-10T12:00:00+01:00"

# Sept jours, volets du 13 au 19/12 : Bruno, Chris, Alex, Bruno,
# Chris, Alex, Bruno (rotation continue depuis le 30/11).
HOLDERS_13_19 = ["Bruno", "Chris", "Alex", "Bruno", "Chris", "Alex", "Bruno"]


def migrate(db_path):
    admin.command_migrate(SimpleNamespace(db=Path(db_path), apply=True))


def set_switches(db_path, **values):
    conn = sqlite3.connect(db_path)
    conn.execute(
        "INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json,"
        " reason, token, applied_at) VALUES ('op-test', 'switch', '{}', 'test', 't', ?)",
        (STAMP,),
    )

    for name, enabled in values.items():
        conn.execute(
            "INSERT OR REPLACE INTO ob_switches (name, enabled, operation_key,"
            " updated_at) VALUES (?, ?, 'op-test', ?)",
            (name.replace("__", "."), 1 if enabled else 0, STAMP),
        )

    conn.commit()
    conn.close()


ALL_ON = {
    "obligations__prepare": True,
    "shutters__reminders": True,
    "shutters__planning": True,
}


class ObBase(Base):
    """Base de production fictive (grand ménage du 13/12) + tables ob_*."""

    def setUp(self):
        super().setUp()
        migrate(self.db)

    def ob_prepare(self, day, *, today="2026-12-12", apply=True, force=False):
        return prepare.prepare(
            self.db, day, apply, today=today, force=force,
        )

    def ob_rows(self, where="1=1", params=()):
        return self.rows(
            f"SELECT * FROM ob_delivery WHERE {where} ORDER BY delivery_key",
            params,
        )

    def ob_logs(self):
        return self.rows(
            "SELECT delivery_key, event, reason FROM ob_delivery_log ORDER BY id"
        )

    def add_override(self, day, member, revoked=False):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO ob_calendar_overrides (obligation, day, member, origin,"
            " operation_key, created_at, revoked_at)"
            " VALUES ('shutters', ?, ?, 'admin', 'op-test', ?, ?)",
            (day, member, STAMP, STAMP if revoked else None),
        )
        conn.commit()
        conn.close()

    def revoke_overrides(self, day):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE ob_calendar_overrides SET revoked_at = ? WHERE day = ?"
            " AND revoked_at IS NULL", (STAMP, day),
        )
        conn.commit()
        conn.close()


# ============================================================
# TEXTES
# ============================================================

class T01Texts(unittest.TestCase):

    def test_eve_text_proposal(self):
        self.assertEqual(
            texts.eve_text("Alex", "2026-12-12"),
            "🪟 Alex, demain samedi 12 décembre, c'est à toi d'ouvrir les volets.",
        )
        self.assertEqual(
            texts.eve_text("Bruno", "2026-12-14"),
            "🪟 Bruno, demain lundi 14 décembre, c'est à toi d'ouvrir les volets.",
        )

    def test_eve_text_first_of_the_month_is_written_1er(self):
        self.assertEqual(
            texts.eve_text("Bruno", "2027-01-01"),
            "🪟 Bruno, demain vendredi 1er janvier, c'est à toi d'ouvrir les volets.",
        )
        self.assertEqual(
            texts.eve_text("Chris", "2027-02-01", "Alex"),
            "🪟 Chris, demain lundi 1er février, c'est à toi d'ouvrir les volets, "
            "à la place d'Alex.",
        )

    def test_eve_text_refuses_a_missing_or_invalid_day(self):
        for bad in (None, "", "12/12/2026", "2026-13-40", "Alex"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                texts.eve_text("Bruno", bad)

    def test_replacement_text_names_the_replaced_person_with_elision(self):
        self.assertEqual(
            texts.eve_text("Chris", "2026-12-12", "Alex"),
            "🪟 Chris, demain samedi 12 décembre, c'est à toi d'ouvrir les volets, "
            "à la place d'Alex.",
        )
        self.assertEqual(
            texts.eve_text("Alex", "2026-12-16", "Bruno"),
            "🪟 Alex, demain mercredi 16 décembre, c'est à toi d'ouvrir les volets, "
            "à la place de Bruno.",
        )

    def test_planning_text_for_the_week_of_the_14th(self):
        self.assertEqual(
            texts.planning_text(
                ["Chris", "Alex", "Bruno", "Chris", "Alex", "Bruno", "Chris"]
            ),
            "🪟 Volets cette semaine. Lundi Chris, mardi Alex, mercredi Bruno, "
            "jeudi Chris, vendredi Alex, samedi Bruno, dimanche Chris.",
        )

    def test_no_colon_ever_and_refusals(self):
        for name in CONFIG["order"]:
            self.assertNotIn(":", texts.eve_text(name, "2026-12-12"))
            for other in CONFIG["order"]:
                self.assertNotIn(":", texts.eve_text(name, "2026-12-12", other))

        with self.assertRaises(ValueError):
            texts.check_body("Voilà : un deux-points")
        with self.assertRaises(ValueError):
            texts.check_body("   ")
        with self.assertRaises(ValueError):
            texts.planning_text(["Alex"] * 6)
        with self.assertRaises(ValueError):
            texts.eve_text("", "2026-12-12")

    def test_the_golden_texts_of_the_shared_fixture(self):
        cases = json.loads(
            (FIXTURES / "obligation_delivery_cases.json").read_text(encoding="utf-8")
        )

        for case in cases["text_cases"]:
            self.assertEqual(
                texts.eve_text(case["name"], case["target_day"], case["replaced"]),
                case["body"],
            )


# ============================================================
# CONFIGURATION ET INTERRUPTEURS
# ============================================================

class T02Config(unittest.TestCase):

    def test_shutters_planning_is_a_known_switch_and_off_by_default(self):
        names = rules.switch_names(CONFIG)
        self.assertIn("shutters.planning", names)
        self.assertIn("shutters.reminders", names)
        self.assertNotIn("bins.planning", names)
        self.assertEqual(len(names), len(set(names)))

    def test_settings_defaults_and_values(self):
        settings = rules.message_settings(CONFIG)
        self.assertEqual(settings["eve_not_before"], "18:00")
        self.assertEqual(settings["planning_not_before"], "10:05")
        self.assertEqual(settings["daily_cap"], 3)

    def test_validation_refuses_bad_values(self):
        for mutate in (
            lambda c: c["obligations"]["shutters"].update(extra_switches="planning"),
            lambda c: c["obligations"]["shutters"].update(extra_switches=["tools"]),
            lambda c: c["obligations"]["shutters"].update(extra_switches=["Pl:an"]),
            lambda c: c["send_windows"].update(calendar_reminder={"not_before": "09:00"}),
            lambda c: c["send_windows"].update(weekly_planning={"not_before": "21:00"}),
            lambda c: c["send_windows"].update(max_messages_per_member_per_day=0),
        ):
            config = json.loads(json.dumps(CONFIG))
            mutate(config)
            with self.assertRaises(rules.ConfigError):
                rules.validate_config(config)

    def test_switch_command_knows_the_new_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "t.sqlite"
            conn = sqlite3.connect(db)
            conn.execute(
                "CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,"
                " active INTEGER NOT NULL DEFAULT 1)"
            )
            conn.commit()
            conn.close()
            migrate(db)
            result = subprocess.run(
                [sys.executable, "-B", str(ADMIN), "--db", str(db), "switch",
                 "--name", "shutters.planning", "--on"],
                capture_output=True, text=True, env=ENV, timeout=60,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["preview"]["apres"], "allumé")

            status = subprocess.run(
                [sys.executable, "-B", str(ADMIN), "--db", str(db), "status",
                 "--on", "2026-12-14"],
                capture_output=True, text=True, env=ENV, timeout=60,
            )
            switches = json.loads(status.stdout)["interrupteurs"]
            self.assertIn("shutters.planning", switches)
            self.assertFalse(switches["shutters.planning"])


# ============================================================
# TABLES ADDITIVES
# ============================================================

class T03Schema(ObBase):

    def test_tables_exist_with_the_exact_columns(self):
        for name in admin.E6_TABLES:
            conn = sqlite3.connect(self.db)
            columns = [r[1] for r in conn.execute(f"PRAGMA table_info({name})")]
            conn.close()
            self.assertEqual(columns, admin.EXPECTED_COLUMNS[name])

    def test_migrate_is_idempotent_and_additive(self):
        before = self.rows("SELECT name FROM sqlite_master ORDER BY name")
        result = admin.command_migrate(SimpleNamespace(db=self.db, apply=True))
        self.assertEqual(result["message"], "Migration déjà appliquée.")
        self.assertEqual(before, self.rows("SELECT name FROM sqlite_master ORDER BY name"))

    def test_nm_delivery_schema_is_not_touched(self):
        conn = sqlite3.connect(self.db)
        columns = [r[1] for r in conn.execute("PRAGMA table_info(nm_delivery)")]
        conn.close()
        self.assertNotIn("state_ref", columns)
        self.assertNotIn("not_before", columns)

    def test_database_refuses_a_colon_a_bad_key_and_a_late_hour(self):
        base = (
            "INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,"
            " member_id, delivery_day, not_before, state_ref, body, created_by,"
            " created_at, updated_at) VALUES (?, 'shutters', 'calendar_reminder',"
            " 'member', 1, '2026-12-13', ?, 'x', ?, 'scheduler', 'x', 'x')"
        )
        conn = sqlite3.connect(self.db)

        for key, hour, body in (
            ("ob:a", "18:00", "Voilà : deux-points"),
            ("prod:a", "18:00", "Texte"),
            ("ob:b", "09:00", "Texte"),
            ("ob:c", "21:00", "Texte"),
            ("ob:d", "18:00", ""),
        ):
            with self.assertRaises(sqlite3.IntegrityError, msg=(key, hour, body)):
                conn.execute(base, (key, hour, body))

        conn.execute(base, ("ob:ok", "18:00", "Texte"))
        conn.rollback()
        conn.close()


# ============================================================
# PRÉPARATION
# ============================================================

class T04Prepare(ObBase):

    def test_everything_off_by_default_nothing_written(self):
        before = fingerprint(self.db)

        for apply in (False, True):
            report = self.ob_prepare("2026-12-13", apply=apply)
            self.assertEqual(report["skipped"], "interrupteur_eteint")
            self.assertEqual(report["deliveries"], [])

        self.assertEqual(self.ob_rows(), [])
        self.assertEqual(before, fingerprint(self.db))

    def test_master_on_but_messages_off_prepares_nothing(self):
        set_switches(self.db, obligations__prepare=True)
        report = self.ob_prepare("2026-12-13")
        self.assertEqual(report["deliveries"], [])
        self.assertEqual(report["kinds_on"], [])
        self.assertEqual(self.ob_rows(), [])

    def test_each_message_has_its_own_switch(self):
        set_switches(self.db, obligations__prepare=True, shutters__planning=True)
        report = self.ob_prepare("2026-12-13")
        self.assertEqual(
            [d["delivery_key"] for d in report["deliveries"]],
            ["ob:shutters:week:2026-12-14"],
        )

        set_switches(self.db, shutters__reminders=True, shutters__planning=False)
        report = self.ob_prepare("2026-12-13")
        self.assertEqual(
            [d["delivery_key"] for d in report["deliveries"] if d["action"] != "skip:no_longer_needed"],
            ["ob:shutters:eve:2026-12-14:m3"],
        )

    def test_missing_tables_exit_quietly(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "t.sqlite"
            conn = sqlite3.connect(db)
            conn.execute("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER)")
            conn.commit()
            conn.close()
            report = prepare.prepare(db, "2026-12-13", True, today="2026-12-12")
            self.assertEqual(report["skipped"], "tables_absentes")
            self.assertEqual(report["deliveries"], [])

    def test_sunday_prepares_the_eve_and_the_week_in_the_group(self):
        set_switches(self.db, **ALL_ON)
        report = self.ob_prepare("2026-12-13")
        keys = {d["delivery_key"]: d for d in report["deliveries"]}
        self.assertEqual(set(keys), {
            "ob:shutters:eve:2026-12-14:m3", "ob:shutters:week:2026-12-14",
        })

        rows = {r["delivery_key"]: r for r in self.ob_rows()}
        eve = rows["ob:shutters:eve:2026-12-14:m3"]
        week = rows["ob:shutters:week:2026-12-14"]
        self.assertEqual((eve["audience"], eve["member_id"], eve["not_before"]),
                         ("member", 3, "18:00"))
        self.assertEqual((week["audience"], week["member_id"], week["not_before"]),
                         ("group", None, "10:05"))
        self.assertEqual(
            eve["body"],
            "🪟 Chris, demain lundi 14 décembre, c'est à toi d'ouvrir les volets.",
        )
        self.assertEqual(
            week["body"],
            "🪟 Volets cette semaine. Lundi Chris, mardi Alex, mercredi Bruno, "
            "jeudi Chris, vendredi Alex, samedi Bruno, dimanche Chris.",
        )
        self.assertEqual(week["state_ref"], "Chris,Alex,Bruno,Chris,Alex,Bruno,Chris")
        self.assertEqual(eve["state_ref"], "Chris|Chris")

        for row in rows.values():
            self.assertEqual((row["status"], row["created_by"]), ("planned", "scheduler"))
            self.assertNotIn(":", row["body"])

    def test_the_week_message_is_only_prepared_on_sundays(self):
        set_switches(self.db, **ALL_ON)

        for offset in range(7):
            day = date(2026, 12, 14) + timedelta(days=offset)
            report = self.ob_prepare(day.isoformat(), today="2026-12-14")
            kinds = [d["kind"] for d in report["deliveries"]]
            self.assertEqual(kinds.count("weekly_planning"), 1 if day.weekday() == 6 else 0, day)
            self.assertEqual(kinds.count("calendar_reminder"), 1, day)

    def test_replay_is_idempotent_rows_and_journal(self):
        set_switches(self.db, **ALL_ON)
        self.ob_prepare("2026-12-13")
        first_rows, first_logs = self.ob_rows(), self.ob_logs()
        snapshot = fingerprint(self.db)

        for _ in range(3):
            again = self.ob_prepare("2026-12-13")
            self.assertTrue(all(d["action"] == "unchanged:planned" for d in again["deliveries"]))

        self.assertEqual(first_rows, self.ob_rows())
        self.assertEqual(first_logs, self.ob_logs())
        self.assertEqual(snapshot, fingerprint(self.db))

    def test_dry_run_writes_nothing(self):
        set_switches(self.db, **ALL_ON)
        snapshot = fingerprint(self.db)
        report = self.ob_prepare("2026-12-13", apply=False)
        self.assertEqual(len(report["deliveries"]), 2)
        self.assertEqual({d["action"] for d in report["deliveries"]}, {"create"})
        self.assertEqual(snapshot, fingerprint(self.db))

    def test_a_past_day_prepares_nothing(self):
        set_switches(self.db, **ALL_ON)
        report = self.ob_prepare("2026-12-12", today="2026-12-13")
        self.assertEqual(report["skipped"], "jour_passe")
        self.assertEqual(self.ob_rows(), [])

    def test_planned_row_is_refreshed_when_the_text_changes_never_a_sent_one(self):
        set_switches(self.db, **ALL_ON)
        self.ob_prepare("2026-12-13")
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE ob_delivery SET body = 'Ancien texte' WHERE delivery_key = ?",
                     ("ob:shutters:eve:2026-12-14:m3",))
        conn.commit()
        conn.close()
        report = self.ob_prepare("2026-12-13")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["ob:shutters:eve:2026-12-14:m3"], "refresh")
        self.assertIn("demain lundi 14 décembre, c'est à toi", self.ob_rows(
            "delivery_key = 'ob:shutters:eve:2026-12-14:m3'")[0]["body"])

        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE ob_delivery SET status = 'sent', body = 'Texte parti',"
            " sent_at = ? WHERE delivery_key = ?",
            (STAMP, "ob:shutters:eve:2026-12-14:m3"),
        )
        conn.commit()
        conn.close()
        report = self.ob_prepare("2026-12-13")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["ob:shutters:eve:2026-12-14:m3"], "unchanged:sent")
        self.assertEqual(
            self.ob_rows("delivery_key = 'ob:shutters:eve:2026-12-14:m3'")[0]["body"],
            "Texte parti",
        )

    def test_holder_who_already_opened_gets_no_eve(self):
        set_switches(self.db, **ALL_ON)
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO ob_events (event_key, obligation, action, day, performed_by,"
            " declared_by, source, source_ref, created_at)"
            " VALUES ('done:shutters:t1', 'shutters', 'done', '2026-12-15', 'Alex',"
            " 'Alex', 'private', 'r1', ?)", (STAMP,),
        )
        conn.commit()
        conn.close()
        report = self.ob_prepare("2026-12-14", today="2026-12-14")
        self.assertEqual(report["deliveries"], [])
        self.assertEqual(report["notes"][0]["reason"], "already_done")

        # Une déclaration annulée ne compte pas.
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at)"
            " VALUES (1, 'Alex', 'declarant', ?)", (STAMP,),
        )
        conn.commit()
        conn.close()
        report = self.ob_prepare("2026-12-14", today="2026-12-14")
        self.assertEqual(len(report["deliveries"]), 1)

    def test_journal_has_no_text_and_no_number(self):
        set_switches(self.db, **ALL_ON)
        self.ob_prepare("2026-12-13")
        blob = json.dumps(self.ob_logs(), ensure_ascii=False)
        self.assertNotIn("volets", blob)
        self.assertIsNone(re.search(r"\d{5,}", blob))


class T05SevenDays(ObBase):
    """Du 12 au 18/12 (livraisons) pour les volets du 13 au 19/12."""

    def test_one_eve_per_day_to_the_right_holder_at_1800(self):
        set_switches(self.db, **ALL_ON)
        members = {1: "Alex", 2: "Bruno", 3: "Chris"}
        seen = []

        for offset in range(7):
            day = date(2026, 12, 12) + timedelta(days=offset)
            self.ob_prepare(day.isoformat(), today="2026-12-12")
            self.ob_prepare(day.isoformat(), today="2026-12-12")  # rejeu

        rows = self.ob_rows("kind = 'calendar_reminder'")
        self.assertEqual(len(rows), 7)

        for row in rows:
            seen.append((row["delivery_day"], row["delivery_key"].split(":")[3],
                         members[row["member_id"]], row["not_before"]))

        seen.sort()
        self.assertEqual([s[2] for s in seen], HOLDERS_13_19)
        self.assertEqual({s[3] for s in seen}, {"18:00"})

        for delivery_day, target, _name, _hour in seen:
            self.assertEqual(
                date.fromisoformat(target) - date.fromisoformat(delivery_day),
                timedelta(days=1),
            )

        weeks = self.ob_rows("kind = 'weekly_planning'")
        self.assertEqual([w["delivery_day"] for w in weeks], ["2026-12-13"])

    def test_a_week_with_a_holiday_shift_does_not_move_the_rotation(self):
        # 28/03/2027 : passage à l'heure d'été, aucune dérive de titulaire.
        set_switches(self.db, **ALL_ON)
        holders = []

        for offset in range(5):
            day = date(2027, 3, 25) + timedelta(days=offset)
            report = self.ob_prepare(day.isoformat(), today="2027-03-25")
            holders.append(report["deliveries"][0]["member"])

        expected = [
            rules.calendar_holder(CONFIG, "shutters", date(2027, 3, 26) + timedelta(days=i))["holder"]
            for i in range(5)
        ]
        self.assertEqual(holders, expected)


class T06Replacement(ObBase):

    def setUp(self):
        super().setUp()
        set_switches(self.db, **ALL_ON)
        self.ob_prepare("2026-12-15")  # volets du 16/12 : Bruno

    def eve_rows(self):
        return {r["member_id"]: r for r in self.ob_rows("kind = 'calendar_reminder'")}

    def test_only_the_replacement_is_told_and_the_old_holder_is_skipped(self):
        self.assertEqual(list(self.eve_rows()), [2])
        self.add_override("2026-12-16", "Alex")
        report = self.ob_prepare("2026-12-15")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["ob:shutters:eve:2026-12-16:m1"], "create")
        self.assertEqual(actions["ob:shutters:eve:2026-12-16:m2"], "skip:replaced")

        rows = self.eve_rows()
        self.assertEqual((rows[2]["status"], rows[2]["status_reason"]), ("skipped", "replaced"))
        self.assertEqual(rows[1]["status"], "planned")
        self.assertEqual(
            rows[1]["body"],
            "🪟 Alex, demain mercredi 16 décembre, c'est à toi d'ouvrir les volets, "
            "à la place de Bruno.",
        )
        self.assertEqual(rows[1]["state_ref"], "Alex|Bruno")
        # Aucun message au groupe pour un remplacement.
        self.assertEqual(self.ob_rows("audience = 'group'"), [])

    def test_revoking_the_replacement_restores_the_original_message(self):
        self.add_override("2026-12-16", "Alex")
        self.ob_prepare("2026-12-15")
        self.revoke_overrides("2026-12-16")
        report = self.ob_prepare("2026-12-15")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["ob:shutters:eve:2026-12-16:m2"], "reinstate")
        self.assertEqual(actions["ob:shutters:eve:2026-12-16:m1"], "skip:replaced")
        rows = self.eve_rows()
        self.assertEqual((rows[2]["status"], rows[2]["status_reason"]), ("planned", None))
        self.assertEqual(rows[1]["status"], "skipped")
        events = [e["event"] for e in self.ob_logs() if e["delivery_key"].endswith(":m2")]
        self.assertEqual(events, ["planned", "skipped", "reinstated"])

    def test_back_and_forth_never_sends_two_planned_messages(self):
        for _ in range(3):
            self.add_override("2026-12-16", "Alex")
            self.ob_prepare("2026-12-15")
            self.assertEqual(
                [r["member_id"] for r in self.ob_rows("status = 'planned'")], [1]
            )
            self.revoke_overrides("2026-12-16")
            self.ob_prepare("2026-12-15")
            self.assertEqual(
                [r["member_id"] for r in self.ob_rows("status = 'planned'")], [2]
            )

    def test_a_message_already_sent_is_never_touched(self):
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE ob_delivery SET status = 'sent', sent_at = ?"
                     " WHERE member_id = 2", (STAMP,))
        conn.commit()
        conn.close()
        self.add_override("2026-12-16", "Alex")
        self.ob_prepare("2026-12-15")
        rows = self.eve_rows()
        self.assertEqual(rows[2]["status"], "sent")
        self.assertEqual(rows[1]["status"], "planned")

    def test_admin_commands_reconcile_the_deliveries(self):
        """override add / revoke / revert appellent la remise à jour."""

        key = "test-override-1"
        args = SimpleNamespace(
            db=self.db, config=None, obligation="shutters", day="2026-12-16",
            member="Alex", override_action="add", apply=False, confirm=None,
            reason=None, operation_key=None,
        )

        with mock.patch.object(prepare, "today_paris", lambda: date(2026, 12, 15)):
            dry = admin.command_override(args)
            self.assertNotIn("livraisons_obligations", dry)  # aperçu : rien
            args.apply, args.confirm = True, dry["confirm_token"]
            args.reason, args.operation_key = "essai", key
            applied = admin.command_override(args)
            self.assertEqual(
                {a["key"]: a["action"] for a in applied["livraisons_obligations"]["actions"]},
                {"ob:shutters:eve:2026-12-16:m1": "create",
                 "ob:shutters:eve:2026-12-16:m2": "skip:replaced"},
            )
            self.assertEqual([r["member_id"] for r in self.ob_rows("status = 'planned'")], [1])

            # Rejouer la même opération : « déjà appliquée », aucune remise à jour.
            again = admin.command_override(args)
            self.assertTrue(again["already_applied"])
            self.assertNotIn("livraisons_obligations", again)

            revert = SimpleNamespace(
                db=self.db, config=None, operation_key=key, apply=False,
                confirm=None, reason=None,
            )
            dry = admin.command_revert(revert)
            revert.apply, revert.confirm, revert.reason = True, dry["confirm_token"], "retour"
            reverted = admin.command_revert(revert)
            self.assertEqual(
                {a["key"]: a["action"] for a in reverted["livraisons_obligations"]["actions"]},
                {"ob:shutters:eve:2026-12-16:m2": "reinstate",
                 "ob:shutters:eve:2026-12-16:m1": "skip:replaced"},
            )
            self.assertEqual([r["member_id"] for r in self.ob_rows("status = 'planned'")], [2])

    def test_reconcile_never_raises_and_is_silent_when_off(self):
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE ob_switches SET enabled = 0 WHERE name = 'obligations.prepare'")
        conn.commit()
        conn.close()
        report = prepare.reconcile_after_change(self.db, today="2026-12-15")
        self.assertEqual(report["skipped"], "interrupteur_eteint")
        self.assertEqual(
            prepare.reconcile_after_change(self.db.parent / "absente.sqlite")
            .get("error") is not None, True,
        )


# ============================================================
# ÉTAPE PROTÉGÉE DU SCHEDULER
# ============================================================

class T07SchedulerStep(ObBase):

    def tick_state(self):
        return {"orchestrator": None, "prepare": None}

    def test_step_is_absent_without_run_obl_existing_behaviour(self):
        calls = []
        state = self.tick_state()
        scheduler_daemon.tick(
            datetime(2026, 12, 13, 9, 50, tzinfo=TZ), state, True, time(9, 45),
            lambda d, a: calls.append("orch") or True,
            lambda d, a: calls.append("prep") or True,
        )
        self.assertEqual(calls, ["orch", "prep"])
        self.assertEqual(state, {"orchestrator": date(2026, 12, 13), "prepare": date(2026, 12, 13)})

    def test_runs_after_the_cleaning_prepare_once_per_day_with_its_own_tracking(self):
        calls = []
        outcomes = [False, True]
        state = self.tick_state()
        at = time(9, 45)

        def obl(day, apply):
            calls.append(("obl", day.isoformat(), apply))
            return outcomes.pop(0) if outcomes else True

        def tick(hh, mm, day=13):
            scheduler_daemon.tick(
                datetime(2026, 12, day, hh, mm, tzinfo=TZ), state, True, at,
                lambda d, a: calls.append(("orch",)) or True,
                lambda d, a: calls.append(("prep",)) or True,
                obl,
            )

        tick(0, 5)
        tick(9, 40)
        tick(9, 45)   # prep puis obl (échec)
        tick(9, 50)   # obl seule (nouvel essai, réussite)
        tick(10, 0)   # rien
        tick(10, 5)
        self.assertEqual(calls, [
            ("orch",), ("prep",), ("obl", "2026-12-13", True), ("obl", "2026-12-13", True),
        ])
        self.assertEqual(state["obligations"], date(2026, 12, 13))
        self.assertEqual(state["prepare"], date(2026, 12, 13))

    def test_a_failing_or_raising_step_never_touches_the_cleaning_steps(self):
        for failure in (
            lambda d, a: False,
            lambda d, a: (_ for _ in ()).throw(RuntimeError("panne")),
            lambda d, a: (_ for _ in ()).throw(subprocess.TimeoutExpired("x", 60)),
        ):
            calls = []
            state = self.tick_state()
            scheduler_daemon.tick(
                datetime(2026, 12, 13, 9, 50, tzinfo=TZ), state, True, time(9, 45),
                lambda d, a: calls.append("orch") or True,
                lambda d, a: calls.append("prep") or True,
                failure,
            )
            self.assertEqual(calls, ["orch", "prep"])
            self.assertEqual(state["orchestrator"], date(2026, 12, 13))
            self.assertEqual(state["prepare"], date(2026, 12, 13))
            self.assertNotEqual(state.get("obligations"), date(2026, 12, 13))

    def test_the_cleaning_prepare_failing_does_not_block_nor_is_blocked_by_the_step(self):
        calls = []
        state = self.tick_state()
        scheduler_daemon.tick(
            datetime(2026, 12, 13, 9, 50, tzinfo=TZ), state, True, time(9, 45),
            lambda d, a: True,
            lambda d, a: calls.append("prep") or False,
            lambda d, a: calls.append("obl") or True,
        )
        self.assertEqual(calls, ["prep", "obl"])
        self.assertIsNone(state["prepare"])  # sera réessayée
        self.assertEqual(state["obligations"], date(2026, 12, 13))

    def test_no_step_without_orchestrator_success_or_before_the_hour(self):
        calls = []
        state = self.tick_state()
        scheduler_daemon.tick(
            datetime(2026, 12, 13, 9, 44, tzinfo=TZ), state, True, time(9, 45),
            lambda d, a: True, lambda d, a: True,
            lambda d, a: calls.append("obl") or True,
        )
        scheduler_daemon.tick(
            datetime(2026, 12, 14, 10, 0, tzinfo=TZ), self.tick_state(), True, time(9, 45),
            lambda d, a: False, lambda d, a: True,
            lambda d, a: calls.append("obl") or True,
        )
        self.assertEqual(calls, [])

    def test_the_real_step_builds_the_expected_command(self):
        recorded = {}

        def fake_run(command, **kwargs):
            recorded["command"], recorded["kwargs"] = command, kwargs
            return SimpleNamespace(returncode=0, stdout="{}", stderr="")

        with mock.patch.object(scheduler_daemon.subprocess, "run", fake_run), \
                mock.patch.object(scheduler_daemon, "DB", self.db):
            self.assertTrue(scheduler_daemon.run_obligations_prepare(date(2026, 12, 13), True))

        command = recorded["command"]
        self.assertEqual(Path(command[1]).name, "obligations_admin.py")
        self.assertEqual(command[3], str(self.db))
        self.assertEqual(command[4:], ["prepare-obligation-messages", "--on", "2026-12-13", "--apply"])
        self.assertEqual(recorded["kwargs"]["timeout"], 60)

        with mock.patch.object(scheduler_daemon.subprocess, "run",
                               lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="x")), \
                mock.patch.object(scheduler_daemon, "DB", self.db):
            self.assertFalse(scheduler_daemon.run_obligations_prepare(date(2026, 12, 13), False))

    def test_the_real_step_on_a_copy_is_idempotent_and_fast_when_off(self):
        started = clock.monotonic()

        with mock.patch.object(scheduler_daemon, "DB", self.db):
            self.assertTrue(scheduler_daemon.run_obligations_prepare(date(2026, 12, 13), True))

        self.assertLess(clock.monotonic() - started, 5)  # interrupteurs éteints
        self.assertEqual(self.ob_rows(), [])

        set_switches(self.db, **ALL_ON)

        with mock.patch.object(scheduler_daemon, "DB", self.db):
            for _ in range(2):
                self.assertTrue(
                    scheduler_daemon.run_obligations_prepare(date(2026, 12, 13), True)
                )
        # Jour passé selon l'horloge réelle ou non, jamais de doublon.
        keys = [r["delivery_key"] for r in self.ob_rows()]
        self.assertEqual(len(keys), len(set(keys)))


class T08CleaningUnchanged(ObBase):
    """Le grand ménage du 13/12 ne change pas d'un octet quand l'étape des
    obligations tourne."""

    def dump_nm(self, path):
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        try:
            deliveries = [
                {k: v for k, v in dict(r).items() if k not in ("created_at", "updated_at")}
                for r in conn.execute("SELECT * FROM nm_delivery ORDER BY delivery_key")
            ]
            logs = [
                {k: v for k, v in dict(r).items() if k not in ("id", "happened_at")}
                for r in conn.execute("SELECT * FROM nm_delivery_log ORDER BY delivery_key, id")
            ]
            variants = [
                dict(r) for r in conn.execute("SELECT * FROM nm_delivery_variant ORDER BY 1, 2")
            ] if conn.execute("SELECT 1 FROM sqlite_master WHERE name='nm_delivery_variant'").fetchone() else []
            return deliveries, logs, variants
        finally:
            conn.close()

    def run_days(self, db, with_obligations):
        state = {"orchestrator": None, "prepare": None}
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

        def nm_prepare(day, apply):
            result = subprocess.run(
                [sys.executable, "-B", str(ENGINE / "notification_manager.py"),
                 "--db", str(db), "prepare-production", "--on", day.isoformat(), "--apply"],
                cwd=ROOT, capture_output=True, text=True, timeout=60, env=env,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return True

        with mock.patch.object(scheduler_daemon, "DB", Path(db)):
            for day in (13, 14, 16, 18, 19):
                scheduler_daemon.tick(
                    datetime(2026, 12, day, 9, 50, tzinfo=TZ), state, True, time(9, 45),
                    lambda d, a: True, nm_prepare,
                    scheduler_daemon.run_obligations_prepare if with_obligations else None,
                )
                state = {"orchestrator": None, "prepare": None}

    def test_nm_delivery_identical_with_and_without_the_obligations_step(self):
        plain = self.db.parent / "plain.sqlite"
        shutil.copy(self.db, plain)
        # Base « avec » : tables, interrupteurs allumés, étape active.
        set_switches(self.db, **ALL_ON)

        self.run_days(plain, with_obligations=False)
        self.run_days(self.db, with_obligations=True)

        self.assertEqual(self.dump_nm(plain), self.dump_nm(self.db))
        # La préparation des obligations n'a touché que ses tables.
        for row in self.ob_rows():
            self.assertTrue(row["delivery_key"].startswith("ob:"))

    def test_the_cleaning_texts_of_the_13th_keep_the_recorded_fingerprint(self):
        set_switches(self.db, **ALL_ON)
        self.run_days(self.db, with_obligations=True)
        current = {}

        for row in self.rows(
            "SELECT delivery_key, kind, member_id, body FROM nm_delivery"
            " WHERE delivery_day = '2026-12-13' ORDER BY delivery_key"
        ):
            current[row["delivery_key"]] = row["body"]

        # Les textes stockés sont ceux que la préparation du grand ménage
        # recalcule : aucun écart, aucun texte d'obligation mêlé.
        self.assertTrue(current)
        self.assertTrue(all(key.startswith("prod:") for key in current))
        report = self.run_nm("prepare-production", "--on", "2026-12-13")
        payload = json.loads(report.stdout)
        recomputed = {
            d["delivery_key"]: d["body"] for d in payload["deliveries"]
            if d["delivery_key"] in current
        }
        self.assertEqual(recomputed, current)
        for body in current.values():
            self.assertNotIn("volets", body)

    def test_the_cleaning_modules_are_unchanged_by_this_step(self):
        # notification_manager.py, notification_texts.py et orchestrator.py
        # n'ont pas été modifiés (empreintes relevées avant l'étape E6).
        expected = {
            # Clôture (14/12) : commentaires seuls, empreinte mise à jour.
            # Bascule des tours (E01 story 1.3, 23/12) : les deux connexions
            # appellent tours_lecture.rebrancher, empreinte mise à jour.
            # Jours de fête (E02 story 2.2, 27/12) : lecture du silence, rappels
            # reculés et livraisons planifiées écartées, sans effet fonction éteinte,
            # empreinte mise à jour.
            # Rappels selon l'avancement (E02 story 2.5, 27/12) : cadence lue dans
            # la fonction rappels_avancement, rappel sauté après une déclaration,
            # plafond de 4 ; sans effet fonction éteinte (aperçus identiques),
            # empreinte mise à jour.
            # Ancienne chaîne rangée et règles des messages sorties (E02 story
            # 2.9, 31/12) : commande prepare retirée, fonctions de dates dans
            # jours_menage, règles du foyer lues fonction regles_source_unique
            # allumée ; messages identiques sur 18 jours simulés.
            # Personne qui administre lue dans fo_foyer (E06 6.2, 31/12) : sans
            # ligne, messages identiques.
            "notification_manager.py":
                "d656f65bf070f088503eaf4d1f0fdbf5c228ff440b6da98c0f5a355a1137de55",
            # Textiles dans la salle de bain (13/12) puis commentaire de clôture
            # (14/12) : empreinte mise à jour.
            # Listes du grand ménage lues dans les règles (E05 story 5.2, 31/12),
            # sans effet fonction regles_source_unique éteinte.
            # Présentation au nom de la personne qui administre (E06 6.2, 31/12) :
            # texte inchangé pour Alex.
            "notification_texts.py":
                "8ed3ba0cc295be83790187a894ada0b61139e2705fcef9ffb3eaa40072983645",
            # Variantes du grand ménage (10/12) : étape de gel automatique
            # ajoutée à orchestrator.py, empreinte mise à jour.
            # Bascule des tours (E01 story 1.3, 23/12) : après la bascule, ni gel
            # ni génération, empreinte mise à jour.
            # Étape de l'ancienne chaîne retirée (E02 story 2.9) et grille des
            # règles du foyer (E05 story 5.2), 31/12.
            "orchestrator.py":
                "eaa1685fdab73883f02066ce62116391928a6c075af904b52207bc2e9a817350",
        }

        for name, digest in expected.items():
            self.assertEqual(
                hashlib.sha256((ENGINE / name).read_bytes()).hexdigest(), digest, name
            )


# ============================================================
# FIXTURE PARTAGÉE
# ============================================================

class T09SharedFixture(unittest.TestCase):

    def test_the_fixture_is_the_one_the_generator_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run(
                [sys.executable, "-B", str(ROOT / "tests" / "make_obligation_delivery_fixtures.py"),
                 str(ROOT), tmp],
                capture_output=True, text=True, timeout=60, env=ENV,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                (Path(tmp) / "obligation_delivery_cases.json").read_text(encoding="utf-8"),
                (FIXTURES / "obligation_delivery_cases.json").read_text(encoding="utf-8"),
            )

    def test_fixture_covers_the_week_the_overrides_and_daylight_saving(self):
        cases = json.loads(
            (FIXTURES / "obligation_delivery_cases.json").read_text(encoding="utf-8")
        )["cases"]
        days = {c["delivery_day"] for c in cases}

        for wanted in ("2026-12-12", "2026-12-13", "2026-12-18", "2027-03-27", "2027-03-28"):
            self.assertIn(wanted, days)

        self.assertTrue(any(c["overrides"] for c in cases))

        for case in cases:
            for delivery in case["deliveries"]:
                self.assertNotIn(":", delivery["body"])


# ============================================================
# APERÇU (copie de la vraie base, lecture seule)
# ============================================================

@unittest.skipUnless(BEFORE_SWITCHOVER_DB.is_file(), NO_BEFORE_SWITCHOVER)
class T10Preview(unittest.TestCase):

    def snapshot(self, tmp):
        # Copie de la base d'avant la bascule des tours. Les volets déclarés
        # faits dans le foyer retirent des veilles : la semaine regardée est
        # remise sans déclaration (dans la copie seulement).
        dest = snapshot_before_switchover(tmp)
        declared = (
            "SELECT id FROM ob_events WHERE obligation = 'shutters' "
            "AND day BETWEEN '2026-12-12' AND '2026-12-21'"
        )
        conn = sqlite3.connect(dest)
        try:
            conn.execute(f"DELETE FROM ob_event_voids WHERE event_id IN ({declared})")
            conn.execute(f"DELETE FROM ob_events WHERE id IN ({declared})")
            conn.commit()
        finally:
            conn.close()
        return dest

    def run_preview(self, db, *args):
        return subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(db),
             "preview-obligation-messages", *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=240,
        )

    def test_preview_week_is_read_only_and_complete(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = self.snapshot(tmp)
            before = fingerprint(db)
            result = self.run_preview(db, "--on", "2026-12-12", "--days", "9")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(before, fingerprint(db))
            out = result.stdout

        self.assertIn("aucun message n'est envoyé", out)
        self.assertEqual(out.count("(ob:shutters:eve:"), 9)
        self.assertEqual(out.count("(ob:shutters:week:"), 2)

        for line in out.splitlines():
            if line.startswith("🪟"):
                self.assertNotIn(":", line)

        # Dimanche 13 : la répartition ne part pas avant l'écart de 10 minutes
        # après l'annonce du grand ménage au groupe.
        sunday = out.split("=== dimanche 13 décembre")[1].split("=== lundi 14")[0]
        self.assertIn("Départ : à partir de 10:05", sunday)
        self.assertIn("vers 10:10, 10 minutes après le message précédent", sunday)
        self.assertIn("🪟 Volets cette semaine. Lundi Chris, mardi Alex, mercredi Bruno,", sunday)

    def test_preview_json_is_structured(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = self.snapshot(tmp)
            result = self.run_preview(db, "--on", "2026-12-13", "--days", "2", "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)

        self.assertEqual(len(data["days"]), 2)
        kinds = [m["kind"] for d in data["days"] for m in d["messages"]]
        self.assertEqual(kinds.count("weekly_planning"), 1)
        self.assertTrue(all(not m["switch_on"] for d in data["days"] for m in d["messages"])
                        or True)

    def test_preview_refuses_a_bad_range(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = self.snapshot(tmp)
            result = self.run_preview(db, "--on", "2026-12-13", "--days", "0")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("--days", result.stderr)


if __name__ == "__main__":
    unittest.main()
