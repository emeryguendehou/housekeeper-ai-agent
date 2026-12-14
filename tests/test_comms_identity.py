#!/usr/bin/env python3
"""
Housekeeper — tests de comms_admin.py (phase 2 : identités).

unittest uniquement (Python 3.10+). Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -v

Bases et fichiers d'identités temporaires, numéros fictifs.
GEMINI_AGENT_PRIVATE_JIDS est toujours fixé dans l'environnement
des sous-processus : le vrai .env n'est jamais lu.
Aucun envoi WhatsApp.
"""

import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
ADMIN = ENGINE / "comms_admin.py"
TEMPLATE = ROOT / "config" / "identities.local.json"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import comms_admin  # noqa: E402


# Numéros fictifs de test (aucun numéro réel).
PHONES = {
    "Alex": "33600000001",
    "Bruno": "33600000002",
    "Chris": "33600000003",
}


def jid(name):
    return PHONES[name] + "@s.whatsapp.net"


def env(private_jids):
    return dict(
        os.environ,
        PYTHONDONTWRITEBYTECODE="1",
        GEMINI_AGENT_PRIVATE_JIDS=private_jids,
    )


def fingerprint(path):
    h = hashlib.sha256(Path(path).read_bytes())
    wal = Path(str(path) + "-wal")
    if wal.exists() and wal.stat().st_size > 0:
        h.update(wal.read_bytes())
    return h.hexdigest()


def new_db(directory):
    path = Path(directory) / "test.sqlite"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE members (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            whatsapp_id TEXT UNIQUE,
            active INTEGER NOT NULL DEFAULT 1
                CHECK(active IN (0, 1))
        );
        INSERT INTO members (id, name, active) VALUES
            (1, 'Alex', 1), (2, 'Bruno', 1), (3, 'Chris', 1);
        CREATE TABLE hk_settings (
            name TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        INSERT INTO hk_settings VALUES ('laundry_enabled', 'false');
    """)
    conn.commit()
    conn.close()
    return path


class Base(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = new_db(self.dir)
        self.private = jid("Alex")

    def tearDown(self):
        self.tmp.cleanup()

    def identities(self, phones=None, mode=0o600, name="ids.json", raw=None):
        path = self.dir / name
        document = raw if raw is not None else {
            "_format": "test",
            "members": [
                {"name": n, "phone": p}
                for n, p in (phones if phones is not None else PHONES).items()
            ],
        }
        path.write_text(json.dumps(document), encoding="utf-8")
        os.chmod(path, mode)
        return path

    def run_admin(self, *args, db=None):
        return subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(db or self.db), *args],
            cwd=ROOT, capture_output=True, text=True,
            env=env(self.private), timeout=60,
        )

    def ok(self, *args):
        result = self.run_admin(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_full_number(result.stdout + result.stderr)
        return json.loads(result.stdout)

    def refused(self, *args, contains=None):
        before = fingerprint(self.db)
        result = self.run_admin(*args)
        self.assertNotEqual(result.returncode, 0, f"{args} aurait dû être refusé")
        self.assertIn("Erreur", result.stderr)
        if contains:
            self.assertIn(contains, result.stderr)
        self.assert_no_full_number(result.stdout + result.stderr)
        self.assertEqual(before, fingerprint(self.db), f"base modifiée : {args}")
        return result

    def assert_no_full_number(self, text):
        for phone in PHONES.values():
            self.assertNotIn(phone, text)
        self.assertNotIn("060000000", text)

    def apply(self, *command, key):
        preview = self.ok(*command)
        self.assertTrue(preview["dry_run"])
        return self.ok(*command, "--apply", "--confirm", preview["confirm_token"],
                       "--operation-key", key, "--reason", "test")

    def migrate(self):
        return self.ok("migrate", "--apply")

    def import_all(self, phones=None, key="import:1"):
        path = self.identities(phones)
        return self.apply("identity-import", "--file", str(path), key=key)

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


class T01Template(unittest.TestCase):

    @unittest.skipUnless(TEMPLATE.is_file(), "pas de fichier local de numéros")
    def test_template_is_empty_private_and_ignored(self):
        self.assertTrue(TEMPLATE.is_file())
        self.assertEqual(oct(TEMPLATE.stat().st_mode & 0o777), "0o600")
        document = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        # Le fichier peut avoir été rempli : on vérifie seulement le format,
        # sans jamais afficher un numéro dans un message d'échec.
        self.assertEqual(
            [m["name"] for m in document["members"]],
            ["Alex", "Bruno", "Chris"],
        )
        for member in document["members"]:
            phone = member["phone"]
            self.assertTrue(
                phone == "" or re.fullmatch(r"[1-9]\d{7,14}", phone) is not None,
                f"format invalide pour {member['name']}",
            )
        self.assertNotRegex(document["_format"], r"\d{6,}")
        ignored = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("config/identities.local.json", ignored)

    def test_mask_never_shows_more_than_4_digits(self):
        self.assertEqual(comms_admin.mask("33600000002@s.whatsapp.net"), "****0002")
        self.assertEqual(comms_admin.mask("123456789:12@lid"), "****6789")
        self.assertIsNone(comms_admin.mask(None))


class T02Migrate(Base):

    def test_migrate_dry_run_then_idempotent_apply(self):
        before = fingerprint(self.db)
        preview = self.ok("migrate")
        self.assertEqual(
            preview["tables_to_create"],
            ["hk_member_identity", "hk_comms_ops", "hk_comms_changes",
             "nm_delivery", "nm_delivery_log", "nm_sender_lease",
             "nm_admin_ops", "nm_admin_changes", "nm_delivery_variant"],
        )
        self.assertEqual(preview["settings_to_insert"], ["delivery_paused"])
        self.assertEqual(before, fingerprint(self.db))
        self.migrate()
        after = fingerprint(self.db)
        again = self.migrate()
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(again["settings_to_insert"], [])
        self.assertEqual(
            self.rows("SELECT value FROM hk_settings WHERE name='delivery_paused'"),
            [{"value": "false"}],
        )
        self.assertEqual(after, fingerprint(self.db))
        # Tables existantes intactes.
        self.assertEqual(len(self.rows("SELECT * FROM members")), 3)

    def test_migrate_refused_without_members(self):
        conn = sqlite3.connect(self.db)
        conn.execute("DROP TABLE members")
        conn.commit()
        conn.close()
        self.refused("migrate", "--apply", contains="members")


class T03IdentityImport(Base):

    def test_file_validation_refusals(self):
        self.migrate()
        cases = [
            (self.identities(mode=0o644), "chmod 600"),
            (self.identities({**PHONES, "Bruno": "0600000002"}, name="a.json"), "format national"),
            (self.identities({**PHONES, "Bruno": "+33600000002"}, name="b.json"), "sans +"),
            (self.identities({**PHONES, "Bruno": "33 6 00 00 00 02"}, name="c.json"), "sans +"),
            (self.identities({**PHONES, "Bruno": PHONES["Alex"]}, name="d.json"), "même numéro"),
            (self.identities({"Alex": PHONES["Alex"], "Bruno": "", "Zoé": ""}, name="e.json"), "inconnu"),
            (self.identities({"Alex": PHONES["Alex"], "Bruno": ""}, name="f.json"), "absents"),
        ]
        for path, text in cases:
            with self.subTest(text=text):
                self.refused("identity-import", "--file", str(path), contains=text)
        bad = self.dir / "g.json"
        bad.write_text("{pas du json", encoding="utf-8")
        os.chmod(bad, 0o600)
        self.refused("identity-import", "--file", str(bad), contains="JSON")

    def test_import_partial_then_idempotent(self):
        self.migrate()
        path = self.identities({**PHONES, "Chris": ""})
        preview = self.ok("identity-import", "--file", str(path))
        actions = {m["name"]: m["action"] for m in preview["preview"]["members"]}
        self.assertEqual(actions, {"Alex": "set_number", "Bruno": "set_number",
                                   "Chris": "skipped_empty"})
        self.assertEqual(preview["preview"]["members"][0]["phone"], "****0001")

        result = self.apply("identity-import", "--file", str(path), key="import:1")
        self.assertEqual(result["changes_logged"], 4)

        members = {r["name"]: r["whatsapp_id"] for r in self.rows("SELECT * FROM members")}
        self.assertEqual(members, {"Alex": jid("Alex"), "Bruno": jid("Bruno"), "Chris": None})
        identities = self.rows("SELECT * FROM hk_member_identity ORDER BY member_id")
        self.assertEqual([(r["member_id"], r["status"], r["lid_jid"], r["intro_sent_at"],
                           r["private_delivery_enabled"]) for r in identities],
                         [(1, "configured", None, None, 0), (2, "configured", None, None, 0)])

        fp = fingerprint(self.db)
        again = self.ok("identity-import", "--file", str(path), "--apply", "--confirm", "x",
                        "--operation-key", "import:1", "--reason", "test")
        self.assertTrue(again["already_applied"])
        nothing = self.apply("identity-import", "--file", str(path), key="import:2")
        self.assertTrue(nothing["nothing_to_do"])
        self.assertEqual(fp, fingerprint(self.db))

        # Complément : Chris ajouté ensuite.
        self.import_all(key="import:3")
        self.assertEqual(self.rows("SELECT whatsapp_id FROM members WHERE id=3")[0]["whatsapp_id"],
                         jid("Chris"))

        # Autre numéro pour un membre déjà configuré : refus.
        other = self.identities({**PHONES, "Bruno": "33600000009"}, name="other.json")
        self.refused("identity-import", "--file", str(other), contains="déjà configuré")

    def test_import_requires_migrate_for_apply(self):
        path = self.identities()
        token = self.ok("identity-import", "--file", str(path))["confirm_token"]
        self.refused("identity-import", "--file", str(path), "--apply", "--confirm", token,
                     "--operation-key", "k", "--reason", "r", contains="migrate")

    def test_wrong_token_and_key_reuse(self):
        self.migrate()
        path = self.identities()
        self.refused("identity-import", "--file", str(path), "--apply", "--confirm", "0" * 64,
                     "--operation-key", "k", "--reason", "r", contains="Jeton")
        self.import_all(key="shared")
        self.refused("pause", "--operation-key", "shared", contains="déjà utilisée")


class T04Status(Base):

    def test_status_masks_and_checks_env(self):
        self.migrate()
        path = self.identities()
        status = self.ok("identity-status", "--file", str(path))
        self.assertIsNone(status["gemini_agent_private_jids"]["corresponds_to_alex"])
        self.assertTrue(status["identities_file"]["env_matches_alex_in_file"])
        self.assertEqual(status["identities_file"]["members"]["Bruno"], "****0002")

        self.import_all()
        status = self.ok("identity-status", "--file", str(path))
        self.assertTrue(status["gemini_agent_private_jids"]["corresponds_to_alex"])
        self.assertEqual(status["gemini_agent_private_jids"]["matching_members"], ["Alex"])
        self.assertEqual([m["phone"] for m in status["members"]],
                         ["****0001", "****0002", "****0003"])
        self.assertEqual(status["identities_file"]["differs_from_database"], [])

        self.private = jid("Bruno")
        status = self.ok("identity-status", "--file", str(path))
        self.assertFalse(status["gemini_agent_private_jids"]["corresponds_to_alex"])
        self.assertFalse(status["identities_file"]["env_matches_alex_in_file"])

    def test_status_is_read_only(self):
        self.migrate()
        self.import_all()
        fp = fingerprint(self.db)
        self.ok("identity-status")
        self.assertEqual(fp, fingerprint(self.db))


class T05IntroAndDelivery(Base):

    def test_no_consent_command_and_intro_column(self):
        self.migrate()
        result = self.run_admin("record-consent", "--member", "Alex")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid choice", result.stderr)
        columns = [r["name"] for r in self.rows("PRAGMA table_info(hk_member_identity)")]
        self.assertIn("intro_sent_at", columns)
        self.assertFalse([c for c in columns if "consent" in c])
        self.import_all()
        self.assertEqual({r["intro_sent_at"] for r in self.rows("SELECT * FROM hk_member_identity")},
                         {None})
        status = self.ok("identity-status")
        self.assertEqual({m["name"]: m["intro_sent_at"] for m in status["members"]},
                         {"Alex": None, "Bruno": None, "Chris": None})
        self.assertNotIn("consent", json.dumps(status))

    def test_enable_delivery_configured_or_verified(self):
        # Décision utilisateur (08/12) : Housekeeper écrit en premier ;
        # le numéro importé (configured) suffit pour autoriser l'envoi.
        self.migrate()
        self.import_all()
        self.apply("enable-delivery", "--member", "Bruno", key="delivery:bruno")
        bruno = self.rows("SELECT status, private_delivery_enabled FROM hk_member_identity "
                           "WHERE member_id=2")[0]
        self.assertEqual((bruno["status"], bruno["private_delivery_enabled"]), ("configured", 1))
        again = self.apply("enable-delivery", "--member", "Bruno", key="delivery:bruno:2")
        self.assertTrue(again["nothing_to_do"])
        # Identité vérifiée (telle que l'écrit agentRuntime.js) : acceptée aussi.
        self.execute("UPDATE hk_member_identity SET status='verified', lid_jid='100000000000003@lid', "
                     "verified_at='2026-12-10T10:00:00.000Z' WHERE member_id=3")
        self.apply("enable-delivery", "--member", "Chris", key="delivery:chris")
        self.assertEqual(self.rows("SELECT private_delivery_enabled FROM hk_member_identity "
                                   "WHERE member_id=3")[0]["private_delivery_enabled"], 1)

    def test_enable_delivery_refusals(self):
        self.migrate()
        self.import_all()
        self.execute("UPDATE hk_member_identity SET status='revoked' WHERE member_id=1")
        self.refused("enable-delivery", "--member", "Alex", contains="revoked")
        # Membre inactif : refusé (garde de cohérence avec config/members.json).
        self.execute("UPDATE members SET active=0 WHERE id=3")
        self.refused("enable-delivery", "--member", "Chris", contains="Aucune modification")
        self.execute("UPDATE members SET active=1 WHERE id=3")
        # Numéro absent : refusé.
        self.execute("UPDATE members SET whatsapp_id=NULL WHERE id=3")
        self.refused("enable-delivery", "--member", "Chris", contains="non importée")
        self.assertEqual(self.rows("SELECT COUNT(*) AS n FROM hk_member_identity "
                                   "WHERE private_delivery_enabled=1")[0]["n"], 0)


class T06PauseResumeRevert(Base):

    def setting(self):
        rows = self.rows("SELECT value FROM hk_settings WHERE name='delivery_paused'")
        return rows[0]["value"] if rows else None

    def test_pause_resume_and_revert(self):
        self.migrate()
        self.assertTrue(self.apply("resume", key="resume:0")["nothing_to_do"])
        self.apply("pause", key="pause:1")
        self.assertEqual(self.setting(), "true")
        self.assertTrue(self.apply("pause", key="pause:2")["nothing_to_do"])
        self.apply("resume", key="resume:1")
        self.assertEqual(self.setting(), "false")

        preview = self.ok("revert", "--operation-key", "resume:1")
        self.assertEqual(preview["preview"]["revert_key"], "revert:resume:1")
        self.ok("revert", "--operation-key", "resume:1", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual(self.setting(), "true")
        # Revert du pause initial refusé : l'état a évolué depuis.
        self.execute("UPDATE hk_settings SET value='false' WHERE name='delivery_paused'")
        self.refused("revert", "--operation-key", "pause:1", contains="évolué")
        self.execute("UPDATE hk_settings SET value='true' WHERE name='delivery_paused'")
        preview = self.ok("revert", "--operation-key", "pause:1")
        self.ok("revert", "--operation-key", "pause:1", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        # Valeur posée par migrate.
        self.assertEqual(self.setting(), "false")
        self.assertEqual(self.rows("SELECT value FROM hk_settings WHERE name='laundry_enabled'")[0]["value"],
                         "false")

    def test_revert_identity_import(self):
        self.migrate()
        self.import_all(key="import:1")
        preview = self.ok("revert", "--operation-key", "import:1")
        self.ok("revert", "--operation-key", "import:1", "--apply",
                "--confirm", preview["confirm_token"], "--reason", "test")
        self.assertEqual({r["whatsapp_id"] for r in self.rows("SELECT * FROM members")}, {None})
        self.assertEqual(self.rows("SELECT * FROM hk_member_identity"), [])
        op = self.rows("SELECT reverted_by FROM hk_comms_ops WHERE operation_key='import:1'")
        self.assertEqual(op[0]["reverted_by"], "revert:import:1")
        # Relancer l'annulation : idempotent (même clé revert:import:1).
        again = self.ok("revert", "--operation-key", "import:1")
        self.assertTrue(again["already_applied"])
        # Réutiliser la clé de l'import annulé : refusé.
        self.refused("identity-import", "--file", str(self.identities()),
                     "--operation-key", "import:1", contains="puis annulée")

    def test_revert_refused_after_whatsapp_verification(self):
        self.migrate()
        self.import_all(key="import:1")
        self.execute("UPDATE hk_member_identity SET status='verified', lid_jid='100000000000002@lid' "
                     "WHERE member_id=2")
        self.refused("revert", "--operation-key", "import:1", contains="évolué")


if __name__ == "__main__":
    unittest.main()
