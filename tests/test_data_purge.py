#!/usr/bin/env python3
"""
P10 : purge automatique des conversations (conversation_memory_admin.py
auto-purge) et étape du scheduler. Bases temporaires, numéros fictifs, la vraie
base n'est jamais ouverte, aucun envoi.

    python3 -B -m unittest discover -s tests -p 'test_data_purge.py' -v
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import scheduler_daemon as daemon  # noqa: E402

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
PHONE = "33600000001@s.whatsapp.net"


def stamp(days_ago):
    # Midi du jour voulu, compté depuis le jour de Paris comme le fait la purge.
    day = datetime.now(ZoneInfo("Europe/Paris")).date() - timedelta(days=days_ago)
    moment = datetime.combine(day, time(12), timezone.utc)

    return moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")


class AutoPurgeTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript("""
            CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);
            CREATE TABLE agent_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
                role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE hk_bot_message_refs (sent_ref TEXT PRIMARY KEY, log_ref TEXT NOT NULL,
                created_at TEXT NOT NULL);
            CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, completed_at TEXT);
        """)
        conn.commit()
        conn.close()
        self.run_script("obligations_admin.py", "migrate", "--apply")

        conn = sqlite3.connect(self.db)

        for days, name in ((800, "vieux"), (367, "limite-passée"), (365, "un-an"), (3, "récent")):
            conn.execute(
                "INSERT INTO hk_conversation_log (scope, conversation_member_id, msg_ref, text, "
                "norm_text, created_at) VALUES ('private', 1, ?, ?, ?, ?)",
                (name, name, name, stamp(days)))
            conn.execute("INSERT INTO agent_turns (chat_key, role, content, created_at) "
                         "VALUES (?, 'user', ?, ?)", (PHONE, name, stamp(days)))
            conn.execute("INSERT INTO hk_bot_message_refs VALUES (?, ?, ?)",
                         (f"s-{name}", name, stamp(days)))

        conn.execute("INSERT INTO tm_tasks VALUES ('t1', ?)", (stamp(900),))
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, script, *args):
        result = subprocess.run(
            [sys.executable, "-B", str(ENGINE / script), "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)

        return json.loads(result.stdout)

    def auto(self, *args):
        return self.run_script("conversation_memory_admin.py", "auto-purge", *args)

    def switch(self, on=True):
        args = ["switch", "--name", "data.purge", "--on" if on else "--off"]
        dry = self.run_script("obligations_admin.py", *args)
        self.run_script("obligations_admin.py", *args, "--apply", "--confirm",
                        dry["confirm_token"], "--operation-key", "sw-purge", "--reason", "essai")

    def column(self, query):
        conn = sqlite3.connect(self.db)

        try:
            return sorted(row[0] for row in conn.execute(query))
        finally:
            conn.close()

    def state(self):
        return (
            self.column("SELECT text FROM hk_conversation_log"),
            self.column("SELECT content FROM agent_turns"),
            self.column("SELECT sent_ref FROM hk_bot_message_refs"),
        )

    def test_eteint_rien_ne_part(self):
        before = self.state()
        result = self.auto("--apply")

        self.assertEqual(result["interrupteur"], "éteint")
        self.assertEqual(self.state(), before)

    def test_apercu_puis_purge_puis_rien(self):
        self.switch()
        before = self.state()

        self.assertTrue(self.auto()["dry_run"])
        self.assertEqual(self.state(), before)

        result = self.auto("--apply")

        self.assertEqual(result["preview"]["hk_conversation_log"]["prive"], 2)
        self.assertEqual(self.state(), (
            sorted(["récent", "un-an"]), sorted(["récent", "un-an"]),
            sorted(["s-récent", "s-un-an"]),
        ))
        self.assertEqual(self.column("SELECT id FROM tm_tasks"), ["t1"])

        again = self.auto("--apply")

        self.assertTrue(again["preview"]["nothing_to_do"])
        self.assertEqual(
            self.column("SELECT COUNT(*) FROM ob_admin_ops WHERE kind = 'purge_conversations'"), [1])


class SchedulerPurgeStepTests(unittest.TestCase):

    def tick(self, hour, state, calls, ok=True):
        now = datetime(2026, 12, 14, hour, 0, tzinfo=daemon.TZ)

        def purge(day, apply):
            calls.append(day.isoformat())

            return ok

        daemon.tick(now, state, True, time(9, 45), run_orch=lambda d, a: True,
                    run_prep=lambda d, a: True, run_purge=purge)

    def test_une_fois_par_jour_apres_l_heure_et_nouvel_essai_si_echec(self):
        state = {"orchestrator": None, "prepare": None, "purge": None}
        calls = []

        self.tick(8, state, calls)
        self.assertEqual(calls, [])
        self.tick(10, state, calls, ok=False)
        self.tick(10, state, calls)
        self.tick(11, state, calls)
        self.assertEqual(calls, ["2026-12-14", "2026-12-14"])

    def test_sans_etape_le_tick_ne_change_pas(self):
        state = {"orchestrator": None, "prepare": None}
        daemon.tick(datetime(2026, 12, 14, 10, 0, tzinfo=daemon.TZ), state, True, time(9, 45),
                    run_orch=lambda d, a: True, run_prep=lambda d, a: True)

        self.assertNotIn("purge", state)


if __name__ == "__main__":
    unittest.main()
