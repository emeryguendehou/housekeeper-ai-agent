#!/usr/bin/env python3
"""
E07 story 7.5 : purge complète de conversation_memory_admin.py (fonction
effacement_complet). Bases temporaires, date simulée, numéros et textes
fictifs, la vraie base n'est jamais ouverte, aucun envoi.

    python3 -B -m unittest discover -s tests -p 'test_purge_complete.py' -v
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

PHONE = "33600000001@s.whatsapp.net"
LID = "100000000000001@lid"
GROUP = "120363000000000000@g.us"

# Date simulée : dans plus d'un an, tout ce qui date de 2026 est « vieux ».
TODAY = "2028-06-01"
OLD = "2026-12-01T10:00:00.000Z"
RECENT = "2028-05-30T10:00:00.000Z"

OLDER_TABLES = """
    CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);
    CREATE TABLE agent_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE hk_bot_message_refs (sent_ref TEXT PRIMARY KEY, log_ref TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, completed_at TEXT);
    CREATE TABLE hk_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT,
        happened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), domain TEXT NOT NULL,
        name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT);
    CREATE TABLE hk_tool_actions (action_key TEXT PRIMARY KEY, tool_name TEXT NOT NULL, owner_jid TEXT NOT NULL,
        result_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE agent_processed (message_key TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL);
    CREATE TABLE hk_reminder_preferences (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_jid TEXT NOT NULL,
        reason TEXT, created_at TEXT NOT NULL);
    CREATE TABLE nm_delivery (delivery_key TEXT PRIMARY KEY, audience TEXT NOT NULL, member_id INTEGER,
        body TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE nm_delivery_variant (delivery_key TEXT NOT NULL, task_ids TEXT NOT NULL, body TEXT NOT NULL);
"""

# Tout ce qu'une purge complète peut toucher.
TABLES = (
    "hk_conversation_log", "agent_turns", "hk_tool_actions", "wa_entree", "wa_sortie", "agent_processed",
    "hk_reminder_preferences", "ob_delivery", "nm_delivery", "nm_delivery_variant", "ag_demandes", "ag_reveils",
    "ag_decisions", "tm_tasks",
)


class CompletePurgeTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(OLDER_TABLES)
        conn.commit()
        conn.close()
        migrated = self.run_script("obligations_admin.py", "migrate", "--apply")
        self.assertEqual(migrated.returncode, 0, migrated.stderr)

        conn = sqlite3.connect(self.db)

        for name in ("e01", "e04", "agent", "confidentialite"):
            conn.executescript((ROOT / "schema" / f"{name}.sql").read_text(encoding="utf-8"))

        self.seed(conn)
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def seed(self, conn):
        conn.execute("INSERT INTO tm_tasks VALUES ('t1', ?)", (OLD,))

        for name, when in (("vieux", OLD), ("recent", RECENT)):
            run = conn.execute
            run("INSERT INTO hk_tool_actions VALUES (?, 'outil', ?, '{\"t\":\"ZEBRE\"}', ?)",
                (f"a-{name}", PHONE, when))
            run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, ?, 'traité')",
                (f"{LID}:E-{name}", LID, when))
            run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, ?, 'traité')",
                (f"{GROUP}:G-{name}", GROUP, when))
            run("INSERT INTO wa_sortie (cle, chat, cree_le, etat) VALUES (?, ?, ?, 'envoyé')",
                (f"reply:{LID}:E-{name}:0", LID, when))
            run("INSERT INTO agent_processed VALUES (?, 'completed', ?, ?)", (f"{PHONE}:P-{name}", when, when))
            run("INSERT INTO hk_reminder_preferences (owner_jid, reason, created_at) VALUES (?, 'ZEBRE', ?)",
                (PHONE, when))
            run("INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, "
                "state_ref, body, created_by, status, created_at, updated_at) VALUES "
                "(?, 'bins', 'nudge', 'member', 1, '2026-12-01', 's', 'ZEBRE', 'scheduler', 'sent', ?, ?)",
                (f"ob:essai:{name}", when, when))
            run("INSERT INTO nm_delivery VALUES (?, 'member', 1, 'ZEBRE', 'sent', ?)", (f"prod:essai:{name}", when))
            run("INSERT INTO nm_delivery_variant VALUES (?, '[1]', 'ZEBRE')", (f"prod:essai:{name}",))
            run("INSERT INTO ag_demandes (cle, type, member_id, etat, texte, cree_le) "
                "VALUES (?, 'rappel', 1, 'faite', 'ZEBRE', ?)", (f"{LID}:D-{name}", when))
            run("INSERT INTO ag_reveils (cle, member_id, le, pourquoi, etat, cree_le) "
                "VALUES (?, 1, '2026-12-01', 'ZEBRE', 'fait', ?)", (f"r-{name}", when))
            run("INSERT INTO ag_decisions (cle, member_id, declencheur, raison, texte, cree_le) "
                "VALUES (?, 1, 'essai', 'ZEBRE', 'ZEBRE', ?)", (f"d-{name}", when))

    def switch(self, *names):
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE sw_fonctions SET allumee = 0")

        for name in names:
            conn.execute(
                "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x') "
                "ON CONFLICT(nom) DO UPDATE SET allumee = 1", (name,))

        conn.commit()
        conn.close()

    def run_script(self, script, *args):
        command = [sys.executable, "-B", str(ENGINE / script), "--db", str(self.db), *args]

        return subprocess.run(command, capture_output=True, text=True, env=ENV, timeout=120)

    def purge(self, *args):
        result = self.run_script("conversation_memory_admin.py", "--today", TODAY, "purge-conversations", *args)

        # Un refus sort en texte (« Erreur : ... »), le reste en JSON.
        return result.returncode, result.stderr if result.returncode else json.loads(result.stdout)

    def apply(self, token, backup, key="purge:essai:1"):
        extra = ["--sauvegarde", str(backup)] if backup else []

        return self.purge("--apply", "--confirm", token, "--operation-key", key, "--reason", "essai", *extra)

    def backup(self, name="copie.sqlite"):
        path = Path(self.tmp.name) / name
        source = sqlite3.connect(self.db)
        target = sqlite3.connect(path)
        source.backup(target)
        target.close()
        source.close()

        return path

    def dump(self, db=None):
        conn = sqlite3.connect(db or self.db)
        found = {t: conn.execute(f"SELECT * FROM {t} ORDER BY rowid").fetchall() for t in TABLES}
        conn.close()

        return found

    def test_function_off_leaves_everything_else_alone(self):
        self.switch("donnees")
        before = self.dump()
        code, preview = self.purge()
        self.assertEqual(code, 0, preview)
        self.assertNotIn("purge_complete", preview["preview"])

        code, done = self.apply(preview["confirm_token"], None)
        self.assertEqual(code, 0, done)
        self.assertEqual(self.dump(), before)

    def test_dry_run_counts_and_writes_nothing(self):
        self.switch("donnees", "effacement_complet")
        before = self.dump()
        code, preview = self.purge()
        self.assertEqual(code, 0, preview)
        self.assertEqual(preview["preview"]["purge_complete"], {
            table: 1 for table in (
                "hk_tool_actions", "wa_entree", "agent_processed", "wa_sortie", "hk_reminder_preferences",
                "ob_delivery", "nm_delivery", "ag_demandes", "ag_reveils", "ag_decisions")
        })
        self.assertNotIn("@", json.dumps(preview))
        self.assertEqual(self.dump(), before)

    def test_apply_needs_a_verified_backup(self):
        self.switch("donnees", "effacement_complet")
        _, preview = self.purge()
        token = preview["confirm_token"]
        before = self.dump()

        for backup, message in (
            (None, "exige --sauvegarde"),
            (Path(self.tmp.name) / "absente", "introuvable"),
            (self.db, "la base elle-même"),
        ):
            code, refused = self.apply(token, backup)
            self.assertNotEqual(code, 0)
            self.assertIn(message, refused)

        incomplete = self.backup("incomplete.sqlite")
        conn = sqlite3.connect(incomplete)
        conn.execute("DELETE FROM hk_tool_actions WHERE action_key = 'a-vieux'")
        conn.commit()
        conn.close()
        code, refused = self.apply(token, incomplete)
        self.assertNotEqual(code, 0)
        self.assertIn("ne contient pas", refused)
        self.assertEqual(self.dump(), before)

    def test_apply_neutralises_old_rows_only(self):
        self.switch("donnees", "effacement_complet")
        _, preview = self.purge()
        copy = self.backup()
        code, done = self.apply(preview["confirm_token"], copy)
        self.assertEqual(code, 0, done)

        conn = sqlite3.connect(self.db)
        one = lambda sql: conn.execute(sql).fetchall()

        self.assertEqual(one("SELECT owner_jid, result_json FROM hk_tool_actions WHERE action_key = 'a-vieux'"),
                         [("effacé", "{}")])
        self.assertEqual(one("SELECT owner_jid FROM hk_tool_actions WHERE action_key = 'a-recent'"), [(PHONE,)])
        keys = [r[0] for r in one("SELECT message_id FROM wa_entree ORDER BY message_id")]
        # Les entrées du groupe gardent leur clé, l'entrée privée récente aussi.
        self.assertEqual([k for k in keys if not k.startswith("efface:")],
                         [f"{LID}:E-recent", f"{GROUP}:G-recent", f"{GROUP}:G-vieux"])
        self.assertEqual(len(keys), 4)
        self.assertEqual(sorted(r[0] for r in one("SELECT chat FROM wa_sortie")), [LID, "effacé"])
        self.assertEqual(one("SELECT COUNT(*) FROM agent_processed WHERE message_key LIKE '%P-vieux'"), [(0,)])
        self.assertEqual(one("SELECT reason FROM hk_reminder_preferences ORDER BY id"), [(None,), ("ZEBRE",)])

        for table, column in (("ob_delivery", "body"), ("nm_delivery", "body"), ("nm_delivery_variant", "body")):
            self.assertEqual(sorted(r[0] for r in one(f"SELECT {column} FROM {table}")), ["ZEBRE", "effacé"], table)

        self.assertEqual(one("SELECT texte, cle = 'efface-' || id FROM ag_demandes ORDER BY id"),
                         [(None, 1), ("ZEBRE", 0)])
        self.assertEqual(one("SELECT pourquoi FROM ag_reveils ORDER BY id"), [(None,), ("ZEBRE",)])
        self.assertEqual(one("SELECT texte, raison FROM ag_decisions ORDER BY id"),
                         [(None, None), ("ZEBRE", "ZEBRE")])
        self.assertEqual(one("SELECT * FROM tm_tasks"), [("t1", OLD)])

        # Journaux : qui, quand, combien, jamais un numéro ni un texte.
        journal = one("SELECT member_id, origine, raison, comptes_json FROM cf_effacements")
        self.assertEqual([(r[0], r[1], r[2]) for r in journal], [(None, "purge", "essai")])
        self.assertEqual(json.loads(journal[0][3])["wa_entree"], 1)
        changes = json.dumps(one("SELECT row_key, before_json, after_json FROM ob_admin_changes "
                                 "WHERE operation_key = 'purge:essai:1'"))
        self.assertNotIn("@", changes)
        self.assertNotIn("ZEBRE", changes)
        conn.close()

        # Deux fois de suite : la deuxième purge ne trouve rien.
        code, again = self.purge()
        self.assertEqual(code, 0, again)
        self.assertTrue(again["preview"]["nothing_to_do"], again)

    def test_auto_purge_needs_no_backup(self):
        self.switch("donnees", "effacement_complet")
        result = self.run_script("conversation_memory_admin.py", "--today", TODAY, "auto-purge", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)

        conn = sqlite3.connect(self.db)
        self.assertEqual(conn.execute("SELECT owner_jid FROM hk_tool_actions WHERE action_key = 'a-vieux'")
                         .fetchone()[0], "effacé")
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM cf_effacements").fetchone()[0], 1)
        conn.close()


if __name__ == "__main__":
    unittest.main()
