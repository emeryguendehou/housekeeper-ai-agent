#!/usr/bin/env python3
"""
Housekeeper — tests de reminder_policy.py (phase 3).

Cas partagés avec app/test/reminderPolicy.test.js :
tests/fixtures/reminder_policy_cases.json.

unittest uniquement (Python 3.10+). Bases temporaires,
numéros fictifs ; GEMINI_AGENT_PRIVATE_JIDS fixé pour les
sous-processus (le vrai .env n'est jamais lu).
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
POLICY = ENGINE / "reminder_policy.py"
CASES = ROOT / "tests" / "fixtures" / "reminder_policy_cases.json"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import notification_manager  # noqa: E402
import reminder_policy  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ancienne_chaine  # noqa: E402
import task_manager  # noqa: E402


ALEX = "33600000001@s.whatsapp.net"
BRUNO = "33600000002@s.whatsapp.net"


class T01SharedCases(unittest.TestCase):

    def test_shared_cases(self):
        document = json.loads(CASES.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(document["cases"]), 20)

        for case in document["cases"]:
            with self.subTest(case=case["name"]):
                day = date.fromisoformat(case["day"])
                kind = case.get("kind", "reminder")

                if case["expected"].get("error"):
                    with self.assertRaises(ValueError):
                        reminder_policy.decide(case["preferences"], day, kind)
                    continue

                result = reminder_policy.decide(case["preferences"], day, kind)
                self.assertEqual(result, {"day": case["day"], **case["expected"]})


class T02Members(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        conn = sqlite3.connect(self.db)
        task_manager.init(conn)
        ancienne_chaine.creer_table(conn)
        notification_manager.prepare(conn)
        conn.executescript(f"""
            CREATE TABLE members (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                whatsapp_id TEXT UNIQUE,
                active INTEGER NOT NULL DEFAULT 1
            );
            INSERT INTO members VALUES
                (1, 'Alex', '{ALEX}', 1),
                (2, 'Bruno', '{BRUNO}', 1),
                (3, 'Chris', NULL, 1),
                (4, 'Ancien', NULL, 0);
            CREATE TABLE hk_reminder_preferences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                owner_jid TEXT NOT NULL, mode TEXT NOT NULL,
                scope TEXT NOT NULL, start_date TEXT, end_date TEXT,
                weekday INTEGER, reason TEXT,
                source_message_key TEXT NOT NULL,
                created_at TEXT NOT NULL, revoked_at TEXT
            );
            INSERT INTO hk_reminder_preferences
                (owner_jid, mode, scope, start_date, end_date, weekday,
                 reason, source_message_key, created_at)
            VALUES
                ('{ALEX}', 'mute', 'single_date', '2026-12-09',
                 '2026-12-09', NULL, '', 'k1', 'x'),
                ('{BRUNO}', 'mute', 'weekly', NULL, NULL, 0, '', 'k2', 'x');
        """)
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def connect(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        return conn

    def test_owner_and_evaluate_for_member(self):
        conn = self.connect()
        try:
            self.assertEqual(reminder_policy.owner_jid_for_member(conn, "Bruno"), BRUNO)
            for name, text in (("Chris", "non configuré"), ("Ancien", "inconnu"),
                               ("Zoé", "inconnu"), ("", "obligatoire")):
                with self.assertRaisesRegex(ValueError, text):
                    reminder_policy.owner_jid_for_member(conn, name)

            alex = reminder_policy.evaluate_for_member(conn, "Alex", date(2026, 12, 9))
            self.assertFalse(alex["send_reminder"])
            self.assertEqual(alex["member"], "Alex")

            # Le mute d'Alex ne touche jamais Bruno, ni la répartition.
            bruno = reminder_policy.evaluate_for_member(conn, "Bruno", date(2026, 12, 9))
            self.assertTrue(bruno["send_reminder"])
            monday = reminder_policy.evaluate_for_member(conn, "Bruno", date(2026, 12, 14))
            self.assertFalse(monday["send_reminder"])
            assignment = reminder_policy.evaluate_for_member(
                conn, "Bruno", date(2026, 12, 14), "assignment")
            self.assertTrue(assignment["send_reminder"])
        finally:
            conn.close()

    def cli(self, *args, private=ALEX):
        return subprocess.run(
            [sys.executable, "-B", str(POLICY), "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, timeout=60,
            env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1",
                     GEMINI_AGENT_PRIVATE_JIDS=private),
        )

    def test_cli_member_and_self_alias(self):
        result = self.cli("check", "--member", "Bruno", "--on", "2026-12-14")
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertFalse(data["send_reminder"])
        self.assertEqual(data["member"], "Bruno")

        result = self.cli("check", "--self", "--on", "2026-12-09")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(json.loads(result.stdout)["send_reminder"])

        result = self.cli("check", "--self", "--member", "Bruno")
        self.assertNotEqual(result.returncode, 0)

        result = self.cli("check", "--member", "Chris")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("non configuré", result.stderr)

        result = self.cli("audit-outbox", "--member", "Bruno", "--on", "2026-12-14")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["assigned_to"], "Bruno")

        result = self.cli("audit-outbox", "--member", "Bruno", "--assigned-to", "Alex")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("doit être ce membre", result.stderr)

        result = self.cli("audit-outbox", "--self")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--assigned-to", result.stderr)

        result = self.cli("enforce-outbox", "--member", "Bruno", "--on", "2026-12-14")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["dry_run"])


if __name__ == "__main__":
    unittest.main()
