#!/usr/bin/env python3
"""
Housekeeper — tests de la phase 4 côté moteur :
notification_texts, notification_manager prepare-production,
comms_admin delivery-resolve, scheduler_daemon (préparation quotidienne).

Bases temporaires, membres et numéros fictifs. Aucun envoi WhatsApp.
    python3 -B -m unittest discover -s tests -v
"""

import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
FIXTURES = ROOT / "tests" / "fixtures"
NM = ENGINE / "notification_manager.py"
ADMIN = ENGINE / "comms_admin.py"
TZ = ZoneInfo("Europe/Paris")

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import notification_texts as texts  # noqa: E402
import notification_manager as nm  # noqa: E402
import scheduler_daemon  # noqa: E402

spec = importlib.util.spec_from_file_location(
    "make_prod_fixtures_module", ROOT / "tests" / "make_prod_fixtures.py"
)

PHONES = {1: "33600000001", 2: "33600000002", 3: "33600000003"}

TARGET = {
    "bathroom": "Alex", "toilets": "Alex",
    "kitchen": "Bruno", "vacuum_deep": "Bruno",
    "common": "Chris", "mop": "Chris",
}

STAMP = "2026-12-13T00:05:00+01:00"


def subprocess_env():
    return dict(os.environ, PYTHONDONTWRITEBYTECODE="1",
                GEMINI_AGENT_PRIVATE_JIDS=PHONES[1] + "@s.whatsapp.net")


def fingerprint(path):
    h = hashlib.sha256(Path(path).read_bytes())
    wal = Path(str(path) + "-wal")
    if wal.exists() and wal.stat().st_size > 0:
        h.update(wal.read_bytes())
    return h.hexdigest()


def load_generator():
    module = importlib.util.module_from_spec(spec)
    saved = sys.argv
    sys.argv = ["make_prod_fixtures.py", str(ROOT), "/nonexistent"]
    try:
        spec.loader.exec_module(module)
    finally:
        sys.argv = saved
    return module


class Base(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        schema = (FIXTURES / "production_schema.sql").read_text(encoding="utf-8")
        conn = sqlite3.connect(self.db)
        conn.executescript(schema)
        conn.executescript("""
            INSERT INTO members (id, name, whatsapp_id, active) VALUES
                (1, 'Alex', '33600000001@s.whatsapp.net', 1),
                (2, 'Bruno', '33600000002@s.whatsapp.net', 1),
                (3, 'Chris', '33600000003@s.whatsapp.net', 1);
            INSERT INTO hk_member_identity
                (member_id, status, private_delivery_enabled, updated_at)
            VALUES (1, 'verified', 1, 'x'), (2, 'verified', 1, 'x'),
                   (3, 'verified', 1, 'x');
        """)
        for code, name in TARGET.items():
            # Cycle annulé du 06/12 (toujours exclu) et cycle du 13/12.
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                " cleaning, created_at, updated_at) VALUES (?, ?, ?, ?, 'cancelled', 1, ?, ?)",
                (f"cleaning:2026-12-06:{code}", code, name,
                 "2026-12-12T12:00:00+01:00", STAMP, STAMP),
            )
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                " cleaning, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)",
                (f"cleaning:2026-12-13:{code}", code, name,
                 "2026-12-19T12:00:00+01:00", STAMP, STAMP),
            )
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def run_nm(self, *args):
        return subprocess.run(
            [sys.executable, "-B", str(NM), "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, timeout=60,
            env=subprocess_env(),
        )

    def prepare(self, day, apply=True):
        result = self.run_nm("prepare-production", "--on", day,
                             *(["--apply"] if apply else []))
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def rows(self, sql, params=()):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in conn.execute(sql, params)]
        finally:
            conn.close()

    def execute(self, sql, params=()):
        conn = sqlite3.connect(self.db)
        try:
            with conn:
                conn.execute(sql, params)
        finally:
            conn.close()

    def keys(self, report):
        return [d["delivery_key"] for d in report["deliveries"]]


# ============================================================
# TEXTES ET FIXTURES PARTAGÉES
# ============================================================

class T01Texts(unittest.TestCase):

    def test_fixtures_are_up_to_date(self):
        generator = load_generator()
        self.assertEqual(
            (FIXTURES / "production_schema.sql").read_text(encoding="utf-8"),
            generator.schema_sql(),
            "production_schema.sql à régénérer (make_prod_fixtures.py)",
        )
        self.assertEqual(
            json.loads((FIXTURES / "cleaning_labels.json").read_text(encoding="utf-8")),
            texts.CLEANING_LABELS,
        )
        self.assertEqual(
            json.loads((FIXTURES / "notification_texts_expected.json")
                       .read_text(encoding="utf-8")),
            json.loads(json.dumps(generator.expected_texts(), ensure_ascii=False)),
        )
        self.assertEqual(
            json.loads((FIXTURES / "delivery_not_before_cases.json")
                       .read_text(encoding="utf-8")),
            generator.NOT_BEFORE_CASES,
        )

    def test_texts_have_no_colon_and_no_hour(self):
        expected = json.loads((FIXTURES / "notification_texts_expected.json")
                              .read_text(encoding="utf-8"))
        for name, value in expected.items():
            if not isinstance(value, str):
                continue
            self.assertNotIn(":", value, name)
            self.assertNotRegex(value, r"\b\d{1,2}[:h]\d{2}\b", name)
            self.assertNotRegex(value, r"\d{4}", name)

    def test_wording(self):
        due = date(2026, 12, 19)
        self.assertEqual(texts.french_day(due), "samedi 19 décembre")
        self.assertEqual(texts.french_day(date(2027, 1, 1)), "vendredi 1er janvier")
        announce = texts.announce_text(list(TARGET.items()), due)
        self.assertIn("Alex s'occupe de la salle de bain et des textiles, ainsi que des toilettes.", announce)
        self.assertIn("Bruno s'occupe de la cuisine et de l'aspirateur dans toute la maison.",
                      announce)
        self.assertIn("Chris s'occupe du salon et des espaces communs, ainsi que de la "
                      "serpillière dans tout l'appartement, salle de bain et toilettes "
                      "comprises.", announce)
        remind = texts.remind_text(["kitchen"], due, date(2026, 12, 14))
        self.assertTrue(remind.endswith("Si c'est déjà fait, ignore ce message."))
        self.assertIn("d'ici le samedi 19 décembre", remind)
        self.assertIn("aujourd'hui au plus tard, samedi 19 décembre",
                      texts.remind_text(["kitchen"], due, due))
        self.assertNotIn("aujourd'hui, samedi", texts.remind_text(["kitchen"], due, due))
        self.assertEqual(
            texts.intro_text("Bruno"),
            "Salut Bruno 👋 Moi c'est Housekeeper, l'assistant ménage de l'appart, "
            "créé par Alex. Je t'écrirai ici pour le grand ménage, pour t'envoyer ta "
            "répartition et quelques rappels. Tu peux aussi me parler directement si tu "
            "as une question. Pense à enregistrer ce numéro sous « Housekeeper Bot » "
            "pour me reconnaître 🧹",
        )
        with self.assertRaises(ValueError):
            texts.join_tasks(["inconnue"])

    def test_intro_text_matches_js_module(self):
        source = (ROOT / "app" / "src" / "memberIntro.js").read_text(encoding="utf-8")
        parts = re.findall(r"'((?:[^'\\]|\\.)*)'", source.split("INTRO_TEXT_TEMPLATE =", 1)[1]
                           .split(";", 1)[0])
        template = "".join(parts).replace("\\'", "'")
        self.assertEqual(template.replace("{prénom}", "Bruno"), texts.intro_text("Bruno"))


# ============================================================
# PREPARE-PRODUCTION
# ============================================================

class T02Prepare(Base):

    def test_dry_run_on_sunday_writes_nothing(self):
        before = fingerprint(self.db)
        report = self.prepare("2026-12-13", apply=False)
        self.assertEqual(before, fingerprint(self.db))
        self.assertTrue(report["dry_run"])
        self.assertEqual(report["messages_sent"], 0)
        self.assertEqual(report["cycle"], {"sunday": "2026-12-13", "due": "2026-12-19",
                                           "holiday": False})
        self.assertEqual(self.keys(report), [
            "prod:announce:2026-12-13:group",
            "prod:assign:2026-12-13:m1",
            "prod:intro:m2", "prod:assign:2026-12-13:m2",
            "prod:intro:m3", "prod:assign:2026-12-13:m3",
        ])
        self.assertTrue(all(d["action"] == "create" for d in report["deliveries"]))
        self.assertFalse(any(d["preference_applies"] for d in report["deliveries"]))
        self.assertEqual(self.rows("SELECT * FROM nm_delivery"), [])

    def test_apply_is_idempotent(self):
        self.prepare("2026-12-13")
        first = self.rows("SELECT * FROM nm_delivery ORDER BY delivery_key")
        self.assertEqual(len(first), 6)
        self.assertEqual({r["status"] for r in first}, {"planned"})
        snapshot = fingerprint(self.db)
        again = self.prepare("2026-12-13")
        self.assertTrue(all(d["action"] == "unchanged:planned" for d in again["deliveries"]))
        self.assertEqual(snapshot, fingerprint(self.db))
        logs = self.rows("SELECT event FROM nm_delivery_log")
        self.assertEqual([r["event"] for r in logs], ["planned"] * 6)

    def test_week_schedule(self):
        expected = {
            "2026-12-12": [],
            "2026-12-14": 3, "2026-12-15": 0, "2026-12-16": 3,
            "2026-12-17": 0, "2026-12-18": 3, "2026-12-19": 3, "2026-12-20": [],
        }
        self.prepare("2026-12-13")
        for day, wanted in expected.items():
            report = self.prepare(day)
            reminders = [k for k in self.keys(report) if k.startswith("prod:remind:")]
            if wanted == []:
                self.assertIsNone(report["cycle"], day)
                self.assertEqual(report["deliveries"], [], day)
            else:
                self.assertEqual(len(reminders), wanted, day)
                self.assertEqual(
                    sorted(reminders),
                    sorted(f"prod:remind:{day}:m{i}" for i in (1, 2, 3))[:wanted], day,
                )
        # Présentations planifiées une seule fois (clé unique).
        self.assertEqual(len(self.rows(
            "SELECT * FROM nm_delivery WHERE kind='introduction'")), 2)
        # Aucun rappel pour le cycle annulé, aucun rappel le dimanche.
        self.assertEqual(self.rows(
            "SELECT * FROM nm_delivery WHERE delivery_key LIKE 'prod:remind:2026-12-13%'"), [])
        for row in self.rows("SELECT body, kind FROM nm_delivery"):
            self.assertNotIn(":", row["body"])
            self.assertNotRegex(row["body"], r"\d{5,}")

    def test_reminders_only_for_active_tasks(self):
        self.execute(
            "UPDATE tm_tasks SET status='completed', completed_at='x', completed_by='Alex' "
            "WHERE id IN ('cleaning:2026-12-13:bathroom', 'cleaning:2026-12-13:toilets')")
        self.execute(
            "UPDATE tm_tasks SET status='completed', completed_at='x', completed_by='Bruno' "
            "WHERE id = 'cleaning:2026-12-13:kitchen'")
        report = self.prepare("2026-12-14")
        self.assertEqual(self.keys(report), [
            "prod:intro:m2", "prod:remind:2026-12-14:m2",
            "prod:intro:m3", "prod:remind:2026-12-14:m3",
        ])
        bruno = self.rows("SELECT * FROM nm_delivery WHERE delivery_key="
                           "'prod:remind:2026-12-14:m2'")[0]
        self.assertEqual(json.loads(bruno["task_ids"]), ["cleaning:2026-12-13:vacuum_deep"])
        self.assertNotIn("cuisine", bruno["body"])
        self.assertEqual(bruno["preference_applies"], 1)

    def test_intro_rules(self):
        self.execute("UPDATE hk_member_identity SET intro_sent_at='2026-12-01' WHERE member_id=3")
        report = self.prepare("2026-12-13")
        self.assertIn("prod:intro:m2", self.keys(report))
        self.assertNotIn("prod:intro:m3", self.keys(report))
        self.assertFalse([k for k in self.keys(report) if k == "prod:intro:m1"])
        # Présentation écartée puis replanifiée tant que intro_sent_at est vide.
        self.execute("UPDATE nm_delivery SET status='expired' WHERE delivery_key='prod:intro:m2'")
        report = self.prepare("2026-12-14")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["prod:intro:m2"], "replan")
        row = self.rows("SELECT * FROM nm_delivery WHERE delivery_key='prod:intro:m2'")[0]
        self.assertEqual((row["status"], row["delivery_day"]), ("planned", "2026-12-14"))
        # Envoyée : plus jamais replanifiée.
        self.execute("UPDATE nm_delivery SET status='sent' WHERE delivery_key='prod:intro:m2'")
        self.execute("UPDATE hk_member_identity SET intro_sent_at='x' WHERE member_id=2")
        report = self.prepare("2026-12-16")
        self.assertNotIn("prod:intro:m2", self.keys(report))

    def test_refresh_planned_only(self):
        self.prepare("2026-12-14")
        self.execute("UPDATE nm_delivery SET status='sent' "
                     "WHERE delivery_key='prod:remind:2026-12-14:m1'")
        self.execute("UPDATE tm_tasks SET assigned_to='Bruno' "
                     "WHERE id='cleaning:2026-12-13:toilets'")
        report = self.prepare("2026-12-14")
        actions = {d["delivery_key"]: d["action"] for d in report["deliveries"]}
        self.assertEqual(actions["prod:remind:2026-12-14:m1"], "unchanged:sent")
        self.assertEqual(actions["prod:remind:2026-12-14:m2"], "refresh")
        events = [r["event"] for r in self.rows(
            "SELECT event FROM nm_delivery_log WHERE delivery_key='prod:remind:2026-12-14:m2'")]
        self.assertEqual(events, ["planned", "refreshed"])

    def test_refusals(self):
        conn = sqlite3.connect(self.db)
        conn.execute("DROP TABLE nm_delivery_log")
        conn.commit()
        conn.close()
        result = self.run_nm("prepare-production", "--on", "2026-12-13")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("migrate", result.stderr)

    def test_two_cycles_refused_and_unassigned_blocks_announce(self):
        self.execute("UPDATE tm_tasks SET assigned_to=NULL WHERE id='cleaning:2026-12-13:mop'")
        report = self.prepare("2026-12-13", apply=False)
        self.assertNotIn("prod:announce:2026-12-13:group", self.keys(report))
        self.assertTrue(report["warnings"])
        self.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
            " created_at, updated_at) VALUES ('x', 'kitchen', 'Alex',"
            " '2026-12-19', 'pending', 1, 'x', 'x')")
        self.execute("UPDATE tm_tasks SET due_at='2026-12-19T12:00:00+01:00' WHERE id='x'")
        self.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
            " created_at, updated_at) VALUES ('y', 'kitchen', 'Alex',"
            " '2026-12-26T12:00:00+01:00', 'pending', 1, 'x', 'x')")
        self.execute("UPDATE tm_tasks SET due_at='2026-12-18T12:00:00+01:00' WHERE id='y'")
        result = self.run_nm("prepare-production", "--on", "2026-12-14")
        self.assertNotEqual(result.returncode, 0)

    def test_fingerprint_parity_fixture(self):
        expected = json.loads((FIXTURES / "notification_texts_expected.json")
                              .read_text(encoding="utf-8"))["fingerprint"]
        self.assertEqual(nm.task_fingerprint(expected["tasks"]), expected["sha256"])

    def test_legacy_prepare_removed(self):
        # La commande de l'ancienne chaîne est rangée (E02 story 2.9).
        result = self.run_nm("prepare", "--on", "2026-12-14")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid choice", result.stderr)


# ============================================================
# COMMS_ADMIN DELIVERY-RESOLVE
# ============================================================

class T03Resolve(Base):

    def admin(self, *args):
        return subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(self.db), *args],
            cwd=ROOT, capture_output=True, text=True, timeout=60,
            env=subprocess_env(),
        )

    def ok(self, *args):
        result = self.admin(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def refused(self, *args, contains):
        before = fingerprint(self.db)
        result = self.admin(*args)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(contains, result.stderr)
        self.assertEqual(before, fingerprint(self.db))

    def apply(self, *args, key):
        preview = self.ok(*args)
        return self.ok(*args, "--apply", "--confirm", preview["confirm_token"],
                       "--operation-key", key, "--reason", "test")

    def ambiguous(self, key, day, kind="cleaning_assignment", member=2):
        self.execute(
            "INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,"
            " cycle_sunday, delivery_day, task_ids, fingerprint, body,"
            " preference_applies, priority, status, status_reason, message_id,"
            " created_at, updated_at) VALUES (?, ?, 'member', ?, '2026-12-13', ?,"
            " '[]', 'f', 'Texte', 0, 0, 'ambiguous', 'send_error:Error', 'ID',"
            " 'x', 'x')", (key, kind, member, day))

    def test_resolve_sent_intro_and_revert(self):
        today = datetime.now(TZ).date().isoformat()
        self.ambiguous("prod:intro:m2", today, kind="introduction")
        result = self.apply("delivery-resolve", "--key", "prod:intro:m2", "--as", "sent",
                            key="resolve:intro:m2")
        self.assertFalse(result.get("dry_run"))
        row = self.rows("SELECT * FROM nm_delivery WHERE delivery_key='prod:intro:m2'")[0]
        self.assertEqual(row["status"], "sent")
        self.assertIsNotNone(self.rows(
            "SELECT intro_sent_at FROM hk_member_identity WHERE member_id=2")[0]["intro_sent_at"])
        self.assertEqual(self.rows("SELECT kind FROM nm_admin_ops"),
                         [{"kind": "delivery_resolve"}])
        self.refused("delivery-resolve", "--key", "prod:intro:m2", "--as", "sent",
                     "--operation-key", "other", contains="ambiguous")
        preview = self.ok("revert", "--operation-key", "resolve:intro:m2")
        self.ok("revert", "--operation-key", "resolve:intro:m2", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        row = self.rows("SELECT * FROM nm_delivery WHERE delivery_key='prod:intro:m2'")[0]
        self.assertEqual(row["status"], "ambiguous")
        self.assertIsNone(self.rows(
            "SELECT intro_sent_at FROM hk_member_identity WHERE member_id=2")[0]["intro_sent_at"])

    def test_requeue_today_only(self):
        today = datetime.now(TZ).date().isoformat()
        self.ambiguous("prod:assign:today:m2", today)
        self.ambiguous("prod:assign:old:m2", "2026-01-01")
        self.refused("delivery-resolve", "--key", "prod:assign:old:m2", "--as", "requeue",
                     contains="jour")
        self.refused("delivery-resolve", "--key", "prod:inconnue", "--as", "requeue",
                     contains="inconnue")
        self.apply("delivery-resolve", "--key", "prod:assign:today:m2", "--as", "requeue",
                   key="requeue:1")
        row = self.rows("SELECT * FROM nm_delivery WHERE delivery_key='prod:assign:today:m2'")[0]
        self.assertEqual((row["status"], row["message_id"]), ("planned", None))
        events = [r["event"] for r in self.rows("SELECT event FROM nm_delivery_log")]
        self.assertEqual(events, ["requeued"])


# ============================================================
# MIGRATION ADDITIVE SUR UNE BASE DÉJÀ MIGRÉE (PHASE 2)
# ============================================================

class T04MigrateOverPhase2(unittest.TestCase):

    def test_additive_over_existing_phase2_tables(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "p.sqlite"
            conn = sqlite3.connect(path)
            # Schéma de production des tables phase 2 (sans les tables phase 4).
            conn.executescript("""
                CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                    whatsapp_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1
                    CHECK(active IN (0, 1)));
                INSERT INTO members VALUES (1, 'Alex', '33600000001@s.whatsapp.net', 1);
                CREATE TABLE hk_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO hk_settings VALUES ('laundry_enabled', 'false');
            """)
            for name in ("hk_member_identity", "hk_comms_ops", "hk_comms_changes"):
                import comms_admin
                conn.execute(comms_admin.SCHEMA[name])
            conn.execute("INSERT INTO hk_member_identity (member_id, status, updated_at)"
                         " VALUES (1, 'configured', 'x')")
            conn.execute("INSERT INTO hk_comms_ops VALUES ('identity-import:20261208',"
                         " 'identity_import', '{}', 'r', 't', 'x', NULL)")
            conn.commit()
            conn.close()

            def run(*args):
                result = subprocess.run(
                    [sys.executable, "-B", str(ADMIN), "--db", str(path), *args],
                    cwd=ROOT, capture_output=True, text=True, env=subprocess_env())
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)

            preview = run("migrate")
            self.assertEqual(preview["tables_to_create"],
                             ["nm_delivery", "nm_delivery_log", "nm_sender_lease",
                              "nm_admin_ops", "nm_admin_changes",
                              "nm_delivery_variant"])
            run("migrate", "--apply")
            again = run("migrate", "--apply")
            self.assertEqual((again["tables_to_create"], again["settings_to_insert"]), ([], []))
            conn = sqlite3.connect(path)
            self.assertEqual(conn.execute(
                "SELECT count(*) FROM hk_comms_ops").fetchone()[0], 1)
            self.assertEqual(conn.execute(
                "SELECT status FROM hk_member_identity").fetchone()[0], "configured")
            self.assertEqual(conn.execute(
                "SELECT value FROM hk_settings WHERE name='delivery_paused'").fetchone()[0],
                "false")
            conn.close()


# ============================================================
# SCHEDULER_DAEMON : PRÉPARATION QUOTIDIENNE
# ============================================================

class T05Daemon(unittest.TestCase):

    def test_parse_prepare_at(self):
        self.assertEqual(scheduler_daemon.parse_prepare_at("09:45"), time(9, 45))
        for bad in ("9:45", "24:00", "09h45", "", "09:60"):
            with self.assertRaises(ValueError):
                scheduler_daemon.parse_prepare_at(bad)

    def test_tick_order_once_per_day_and_retry(self):
        calls = []
        outcomes = {"orch": [True], "prep": [False, True]}

        def orch(day, apply):
            calls.append(("orch", day.isoformat(), apply))
            return outcomes["orch"].pop(0) if outcomes["orch"] else True

        def prep(day, apply):
            calls.append(("prep", day.isoformat(), apply))
            return outcomes["prep"].pop(0) if outcomes["prep"] else True

        state = {"orchestrator": None, "prepare": None}
        at = time(9, 45)

        def tick(hh, mm, day=13):
            now = datetime(2026, 12, day, hh, mm, tzinfo=TZ)
            scheduler_daemon.tick(now, state, False, at, orch, prep)

        tick(0, 5)      # orchestrateur seulement
        tick(9, 40)     # trop tôt
        tick(9, 45)     # préparation : échec
        tick(9, 50)     # nouvel essai : réussite
        tick(10, 0)     # rien
        tick(0, 5, 14)  # lendemain : orchestrateur
        tick(9, 50, 14)
        self.assertEqual(calls, [
            ("orch", "2026-12-13", False),
            ("prep", "2026-12-13", False),
            ("prep", "2026-12-13", False),
            ("orch", "2026-12-14", False),
            ("prep", "2026-12-14", False),
        ])

    def test_no_prepare_without_orchestrator_success(self):
        calls = []
        state = {"orchestrator": None, "prepare": None}
        scheduler_daemon.tick(
            datetime(2026, 12, 13, 10, 0, tzinfo=TZ), state, True, time(9, 45),
            lambda d, a: calls.append("orch") or False,
            lambda d, a: calls.append("prep") or True,
        )
        self.assertEqual(calls, ["orch"])
        self.assertEqual(state, {"orchestrator": None, "prepare": None})


# ============================================================
# OUTILS DE VÉRIFICATION (LECTURE SEULE)
# ============================================================

class T06Tools(Base):

    def test_preview_is_read_only_and_explains(self):
        self.execute(
            "INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date,"
            " end_date, weekday, reason, source_message_key, created_at) VALUES"
            " ('33600000001@s.whatsapp.net', 'mute', 'single_date', '2026-12-16',"
            " '2026-12-16', NULL, '', 'k', 'x')")
        # Housekeeper écrit en premier : configured est envoyable ;
        # seul revoked est écarté.
        self.execute("UPDATE hk_member_identity SET status='configured' WHERE member_id=1")
        self.execute("UPDATE hk_member_identity SET status='revoked' WHERE member_id=3")
        self.execute("UPDATE hk_member_identity SET private_delivery_enabled=0 WHERE member_id=2")
        before = fingerprint(self.db)
        result = self.run_nm("preview-messages", "--on", "2026-12-13", "--days", "7")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, fingerprint(self.db))
        out = result.stdout
        self.assertIn("=== dimanche 13 décembre (2026-12-13) ===", out)
        self.assertIn("Alex s'occupe de la salle de bain et des textiles, ainsi que des toilettes.", out)
        self.assertEqual(out.count("] présentation"), 2)
        self.assertIn("écartée : rappel coupé par la préférence", out)
        self.assertIn("écartée : identité revoked", out)
        self.assertNotIn("non vérifiée", out)
        alex_assign = out.split("[Alex] répartition")[1].splitlines()[2]
        self.assertEqual(alex_assign,
                         "Transport : envoyée si HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED=true")
        self.assertIn("écartée : envoi privé non autorisé", out)
        self.assertIn("Aucun message ce jour", out)  # mardi 15
        self.assertNotRegex(out, r"\d{5,}")
        self.assertEqual(self.rows("SELECT * FROM nm_delivery"), [])

    def test_delivery_status_without_text_or_number(self):
        self.prepare("2026-12-13")
        self.execute("UPDATE nm_delivery SET status='ambiguous', status_reason="
                     "'send_error:TimeoutError' WHERE delivery_key='prod:intro:m2'")
        before = fingerprint(self.db)
        result = self.run_nm("delivery-status", "--on", "2026-12-13")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(len(report["deliveries"]), 6)
        self.assertEqual(report["deliveries"][0]["member"], "groupe")
        self.assertNotIn("Salut", result.stdout)
        self.assertNotRegex(result.stdout, r"\d{5,}")
        ambiguous = json.loads(self.run_nm("delivery-status", "--ambiguous").stdout)
        self.assertEqual([d["delivery_key"] for d in ambiguous["deliveries"]], ["prod:intro:m2"])
        self.assertEqual(before, fingerprint(self.db))


if __name__ == "__main__":
    unittest.main()
