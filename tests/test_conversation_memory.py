#!/usr/bin/env python3
"""
Housekeeper — tests de la mémoire conversationnelle côté Python (E17, E18) :
migration additive et idempotente, reprise des échanges privés, purge à 12
mois, parité des règles de texte avec JavaScript.

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_conversation_memory.py' -v

Toutes les écritures se font sur des bases temporaires ; la vraie base n'est
lue qu'en lecture seule (sqlite3 backup()), son empreinte est vérifiée avant et
après. Numéros fictifs. Aucun envoi WhatsApp.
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
MIGRATE = ENGINE / "obligations_admin.py"
MEMORY = ENGINE / "conversation_memory_admin.py"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"
CASES = json.loads(
    (ROOT / "tests" / "fixtures" / "conversation_memory_cases.json").read_text(encoding="utf-8")
)

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import conversation_memory_admin as memory  # noqa: E402
import obligation_rules as rules  # noqa: E402

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

# Numéros fictifs.
ALEX = "33600000001@s.whatsapp.net"
BRUNO = "33600000002@s.whatsapp.net"
STRANGER = "33600000099@s.whatsapp.net"
TODAY = "2026-12-10"


def fingerprint(path):
    h = hashlib.sha256()
    h.update(Path(path).read_bytes())
    wal = Path(str(path) + "-wal")

    if wal.exists() and wal.stat().st_size > 0:
        h.update(b"-wal")
        h.update(wal.read_bytes())

    return h.hexdigest()


class Base(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = self.dir / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(f"""
            CREATE TABLE members (
                id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                whatsapp_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1);
            INSERT INTO members (id, name, whatsapp_id) VALUES
                (1, 'Alex', '{ALEX}'), (2, 'Bruno', '{BRUNO}'),
                (3, 'Chris', NULL);
            CREATE TABLE agent_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('user', 'model')),
                content TEXT NOT NULL, created_at TEXT NOT NULL);
        """)
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def migrate(self, *extra):
        return self.run_cmd(MIGRATE, "migrate", *extra)

    def run_cmd(self, script, *args, expect_ok=True, db=None):
        result = subprocess.run(
            [sys.executable, "-B", str(script), "--db", str(db or self.db), *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )

        if expect_ok:
            self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
            return json.loads(result.stdout)

        self.assertNotEqual(result.returncode, 0, msg=result.stdout)
        return result

    def mem(self, *args, **kwargs):
        today = kwargs.pop("today", TODAY)
        return self.run_cmd(MEMORY, "--today", today, *args, **kwargs)

    def apply(self, *cmd, key, today=TODAY):
        dry = self.mem(*cmd, today=today)
        return self.mem(
            *cmd, "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", key, "--reason", "essai", today=today,
        )

    def sql(self, query, params=()):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")

        try:
            rows = [dict(r) for r in conn.execute(query, params)]
            conn.commit()
            return rows
        finally:
            conn.close()

    def add_turns(self, rows):
        conn = sqlite3.connect(self.db)
        conn.executemany(
            "INSERT INTO agent_turns (chat_key, role, content, created_at) VALUES (?, ?, ?, ?)",
            rows,
        )
        conn.commit()
        conn.close()

    def add_log(self, scope, member, author, ref, text, created):
        self.sql(
            "INSERT INTO hk_conversation_log (scope, conversation_member_id, "
            "author_member_id, msg_ref, text, norm_text, created_at) VALUES (?,?,?,?,?,?,?)",
            (scope, member, author, ref, text, memory.fold_text(text), created),
        )


# ============================================================
# MIGRATION
# ============================================================

class MigrationTests(Base):

    def test_dry_run_puis_application_puis_idempotence(self):
        dry = self.migrate()
        self.assertIn("hk_conversation_log", dry["tables_to_create"])
        self.assertEqual(
            sorted(i for i in dry["indexes_to_create"] if i.startswith("hk_conv")),
            ["hk_conv_private", "hk_conv_time"],
        )
        self.assertEqual(
            self.sql("SELECT name FROM sqlite_master WHERE name = 'hk_conversation_log'"), []
        )

        applied = self.migrate("--apply")
        self.assertIn("hk_conversation_log", applied["created"])

        # Deuxième exécution : rien à créer, rien d'écrit.
        before = fingerprint(self.db)
        again = self.migrate("--apply")
        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(again["indexes_to_create"], [])
        self.assertEqual(fingerprint(self.db), before)

    def test_additive_seules_la_table_et_ses_index_apparaissent(self):
        def objects():
            return {
                (r["type"], r["name"])
                for r in self.sql("SELECT type, name FROM sqlite_master")
            }

        self.migrate("--apply")
        first = objects()
        # Une base déjà migrée avant E17 : on retire la table et ses index,
        # on remigre, on retrouve exactement le même ensemble.
        self.sql("DROP TABLE hk_conversation_log")
        self.assertNotIn(("table", "hk_conversation_log"), objects())
        self.migrate("--apply")
        self.assertEqual(objects(), first)
        self.assertIn(("index", "hk_conv_private"), first)
        self.assertIn(("index", "hk_conv_time"), first)

    def test_contraintes_de_la_table(self):
        self.migrate("--apply")
        insert = (
            "INSERT INTO hk_conversation_log (scope, conversation_member_id, "
            "author_member_id, msg_ref, text, norm_text, created_at) VALUES (?,?,?,?,?,?,?)"
        )
        stamp = "2026-12-10T08:00:00.000Z"
        self.sql(insert, ("private", 1, 1, "r1", "bonjour", "bonjour", stamp))
        self.sql(insert, ("group", None, 2, "r2", "salut", "salut", stamp))

        for params in (
            ("private", None, 1, "r3", "x", "x", stamp),       # privé sans propriétaire
            ("group", 1, 1, "r4", "x", "x", stamp),            # groupe avec propriétaire
            ("autre", None, 1, "r5", "x", "x", stamp),         # portée inconnue
            ("group", None, 1, "r6", "", "", stamp),           # texte vide
            ("group", None, 1, "r7", "x" * 4001, "x", stamp),  # texte trop long
            ("group", None, 1, "r2", "x", "x", stamp),         # msg_ref en double
        ):
            with self.assertRaises(sqlite3.IntegrityError, msg=str(params[3])):
                self.sql(insert, params)

        # NULL multiple autorisé pour msg_ref (messages sans référence).
        self.sql(insert, ("group", None, None, None, "a", "a", stamp))
        self.sql(insert, ("group", None, None, None, "b", "b", stamp))

    def test_interrupteurs_valides_et_eteints_par_defaut(self):
        self.assertIn("memory.week", rules.GLOBAL_SWITCHES)
        self.assertIn("memory.search", rules.GLOBAL_SWITCHES)
        self.assertIn("memory", rules.GLOBAL_SWITCHES)

        self.migrate("--apply")
        self.assertEqual(
            self.sql("SELECT name FROM ob_switches WHERE name LIKE 'memory%'"), []
        )
        status = self.mem("status")
        self.assertEqual(status["interrupteurs"], {"memory.week": False, "memory.search": False})

        # Le nom est accepté par la commande switch (aperçu seulement).
        for name in ("memory.week", "memory.search"):
            dry = self.run_cmd(MIGRATE, "switch", "--name", name, "--on")
            self.assertTrue(dry["dry_run"])
            self.assertEqual(dry["preview"]["apres"], "allumé")

    def test_copie_de_la_vraie_base_la_vraie_base_ne_bouge_pas(self):
        if not REAL_DB.exists():
            self.skipTest("base réelle absente")

        before = fingerprint(REAL_DB)
        copy = self.dir / "copy.sqlite"
        src = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
        dst = sqlite3.connect(copy)

        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()

        names_before = {
            r[0] for r in sqlite3.connect(copy).execute("SELECT name FROM sqlite_master")
        }
        self.run_cmd(MIGRATE, "migrate", "--apply", db=copy)
        again = self.run_cmd(MIGRATE, "migrate", "--apply", db=copy)
        self.assertEqual(again["message"], "Migration déjà appliquée.")

        names_after = {
            r[0] for r in sqlite3.connect(copy).execute("SELECT name FROM sqlite_master")
        }
        # Ni table ni index existant n'a disparu ; seul l'additif est apparu.
        self.assertTrue(names_before <= names_after)
        # La table existe maintenant dans la vraie base (E17 en service) : elle
        # est créée par la migration seulement si elle manquait.
        self.assertIn("hk_conversation_log", names_after)
        self.assertEqual(fingerprint(REAL_DB), before)


# ============================================================
# TEXTE : PARITÉ AVEC JAVASCRIPT
# ============================================================

class ParityTests(unittest.TestCase):

    def test_scrub_fixture_partagee(self):
        for case in CASES["scrub"]:
            self.assertEqual(memory.scrub_for_memory(case["in"]), case["out"], case["in"])

    def test_fold_fixture_partagee(self):
        for case in CASES["fold"]:
            self.assertEqual(memory.fold_text(case["in"]), case["out"], case["in"])

    def test_iso_utc_au_format_javascript(self):
        self.assertEqual(
            memory.iso_utc("2026-12-10T08:00:00+01:00"), "2026-12-10T07:00:00.000Z"
        )
        self.assertEqual(
            memory.iso_utc("2026-12-10T07:00:00.123Z"), "2026-12-10T07:00:00.123Z"
        )


# ============================================================
# REPRISE DES ÉCHANGES PRIVÉS
# ============================================================

class ImportTests(Base):

    def setUp(self):
        super().setUp()
        self.migrate("--apply")
        self.add_turns([
            (ALEX, "user", "Rappelle-moi la poubelle, mon numéro est le 06 12 34 56 78", "2026-12-08T19:00:00.000Z"),
            (ALEX, "model", "C'est noté.", "2026-12-08T19:00:05.000Z"),
            (BRUNO, "user", "Qui vide le lave-vaisselle ?", "2026-12-09T08:00:00.000Z"),
            ("group:m1", "user", "message du groupe, jamais repris", "2026-12-09T09:00:00.000Z"),
            (STRANGER, "user", "inconnu, jamais repris", "2026-12-09T10:00:00.000Z"),
        ])

    def test_apercu_sans_texte_ni_numero(self):
        dry = self.mem("import-agent-turns")
        out = json.dumps(dry, ensure_ascii=False)

        self.assertEqual(dry["preview"]["a_reprendre"], 3)
        self.assertEqual(dry["preview"]["par_membre"], {"Alex": 2, "Bruno": 1})
        self.assertNotIn("poubelle", out)
        self.assertNotIn("33600000001", out)
        self.assertNotIn("06 12", out)
        self.assertEqual(dry["messages_sent"], 0)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 0)

    def test_application_sans_numero_roles_et_journal(self):
        result = self.apply("import-agent-turns", key="import-1")
        self.assertEqual(result["changes_logged"], 3)

        rows = self.sql(
            "SELECT scope, conversation_member_id AS c, author_member_id AS a, text, "
            "norm_text, created_at FROM hk_conversation_log ORDER BY id"
        )
        self.assertEqual(len(rows), 3)
        self.assertEqual([r["scope"] for r in rows], ["private"] * 3)
        self.assertEqual([(r["c"], r["a"]) for r in rows], [(1, 1), (1, None), (2, 2)])
        self.assertIn("[numéro]", rows[0]["text"])
        self.assertEqual(rows[0]["norm_text"], memory.fold_text(rows[0]["text"]))
        self.assertEqual(rows[0]["created_at"], "2026-12-08T19:00:00.000Z")

        # Ni numéro ni identifiant dans la table ni dans le journal.
        everything = json.dumps(
            self.sql("SELECT * FROM hk_conversation_log")
            + self.sql("SELECT * FROM ob_admin_changes")
            + self.sql("SELECT * FROM ob_admin_ops"),
            ensure_ascii=False,
        )
        self.assertNotIn("33600000001", everything)
        self.assertNotIn("06 12 34", everything)
        self.assertNotIn("@s.whatsapp.net", everything)
        # Le journal ne contient jamais le texte repris.
        changes = json.dumps(self.sql("SELECT * FROM ob_admin_changes"), ensure_ascii=False)
        self.assertNotIn("poubelle", changes)
        self.assertNotIn("lave-vaisselle", changes)

    def test_idempotence_meme_cle_puis_nouvelle_cle(self):
        self.apply("import-agent-turns", key="import-1")
        count = self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"]
        again = self.apply("import-agent-turns", key="import-1")
        self.assertTrue(again["already_applied"])

        dry = self.mem("import-agent-turns")
        self.assertTrue(dry["preview"]["nothing_to_do"])
        self.assertEqual(dry["preview"]["a_reprendre"], 0)
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], count
        )

    def test_reprise_apres_le_debut_de_l_ecriture_en_direct(self):
        # Une ligne écrite en direct à 12:00 : les tours plus récents ou égaux
        # existent déjà dans le journal, ils ne sont pas repris en double.
        self.add_log("private", 1, 1, "live-1", "message en direct", "2026-12-09T12:00:00.000Z")
        self.add_turns([(ALEX, "user", "écrit après le direct", "2026-12-10T08:00:00.000Z")])

        dry = self.mem("import-agent-turns")
        self.assertEqual(dry["preview"]["a_reprendre"], 3)
        self.apply("import-agent-turns", key="import-2")
        texts = [r["text"] for r in self.sql("SELECT text FROM hk_conversation_log ORDER BY id")]
        self.assertNotIn("écrit après le direct", texts)

    def test_table_absente_refus_clair(self):
        self.sql("DROP TABLE hk_conversation_log")
        result = self.mem("import-agent-turns", expect_ok=False)
        self.assertIn("migrate", result.stderr)

    def test_la_base_d_origine_agent_turns_n_est_pas_modifiee(self):
        before = self.sql("SELECT * FROM agent_turns ORDER BY id")
        self.apply("import-agent-turns", key="import-1")
        self.assertEqual(self.sql("SELECT * FROM agent_turns ORDER BY id"), before)


# ============================================================
# PURGE À 12 MOIS
# ============================================================

class PurgeTests(Base):

    def setUp(self):
        super().setUp()
        self.migrate("--apply")
        # Aujourd'hui 2026-12-10 : limite 2025-12-10.
        self.add_log("private", 1, 1, "old-p", "très ancien privé secret", "2025-11-01T09:00:00.000Z")
        self.add_log("group", None, 2, "old-g", "très ancien groupe secret", "2025-12-09T23:59:00.000Z")
        self.add_log("group", None, 2, "edge", "pile à la limite", "2025-12-10T00:00:00.000Z")
        self.add_log("private", 2, 2, "new-p", "récent privé", "2026-06-01T09:00:00.000Z")
        self.add_log("group", None, 1, "new-g", "récent groupe", "2026-12-09T09:00:00.000Z")
        self.add_turns([
            (ALEX, "user", "vieux tour secret", "2025-10-01T09:00:00.000Z"),
            (ALEX, "user", "tour récent", "2026-12-09T09:00:00.000Z"),
        ])

    def test_apercu_ne_supprime_rien_et_ne_montre_aucun_texte(self):
        dry = self.mem("purge-conversations")
        out = json.dumps(dry, ensure_ascii=False)

        self.assertEqual(dry["preview"]["avant"], "2025-12-10")
        self.assertEqual(dry["preview"]["hk_conversation_log"], {"prive": 1, "groupe": 1})
        self.assertEqual(dry["preview"]["agent_turns"], 1)
        self.assertNotIn("secret", out)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 5)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM agent_turns")[0]["n"], 2)

    def test_application_supprime_seulement_au_dela_de_12_mois_et_journalise(self):
        result = self.apply("purge-conversations", key="purge-2026-12")
        self.assertEqual(result["changes_logged"], 3)

        remaining = [r["text"] for r in self.sql("SELECT text FROM hk_conversation_log ORDER BY id")]
        self.assertEqual(remaining, ["pile à la limite", "récent privé", "récent groupe"])
        self.assertEqual(
            [r["content"] for r in self.sql("SELECT content FROM agent_turns")], ["tour récent"]
        )

        # Journal : identifiant, portée, date ; jamais le texte.
        op = self.sql("SELECT kind, payload_json FROM ob_admin_ops WHERE operation_key = 'purge-2026-12'")[0]
        self.assertEqual(op["kind"], "purge_conversations")
        self.assertEqual(json.loads(op["payload_json"]), {"before": "2025-12-10"})
        changes = self.sql("SELECT * FROM ob_admin_changes WHERE operation_key = 'purge-2026-12' ORDER BY id")
        self.assertEqual(len(changes), 3)
        self.assertEqual(
            sorted(c["table_name"] for c in changes),
            ["agent_turns", "hk_conversation_log", "hk_conversation_log"],
        )
        self.assertTrue(all(c["after_json"] is None for c in changes))
        self.assertNotIn("secret", json.dumps(changes, ensure_ascii=False))
        before = json.loads(changes[0]["before_json"])
        self.assertEqual(set(before), {"id", "scope", "created_at"})

    def test_idempotence_meme_cle_puis_rien_a_faire(self):
        self.apply("purge-conversations", key="purge-2026-12")
        again = self.apply("purge-conversations", key="purge-2026-12")
        self.assertTrue(again["already_applied"])
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 3)

        dry = self.mem("purge-conversations")
        self.assertTrue(dry["preview"]["nothing_to_do"])

        # Nouvelle clé, rien à supprimer : aucune opération enregistrée.
        dry = self.mem("purge-conversations")
        result = self.mem(
            "purge-conversations", "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "purge-vide", "--reason", "essai",
        )
        self.assertTrue(result["nothing_to_do"])
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM ob_admin_ops WHERE operation_key = 'purge-vide'")[0]["n"], 0
        )

    def test_jamais_moins_de_12_mois(self):
        for before in ("2025-12-11", "2026-06-01", TODAY):
            result = self.mem("purge-conversations", "--before", before, expect_ok=False)
            self.assertIn("12 mois", result.stderr)

        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 5)

        # Plus ancien que la limite : accepté.
        dry = self.mem("purge-conversations", "--before", "2025-11-15")
        self.assertEqual(dry["preview"]["hk_conversation_log"], {"prive": 1, "groupe": 0})

    def test_jeton_obligatoire_et_etat_change(self):
        self.mem("purge-conversations", "--apply", "--operation-key", "k", "--reason", "x",
                 expect_ok=False)

        dry = self.mem("purge-conversations")
        self.add_log("group", None, 1, "old-2", "autre très ancien", "2025-01-01T00:00:00.000Z")
        refused = self.mem(
            "purge-conversations", "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "k2", "--reason", "x", expect_ok=False,
        )
        self.assertIn("Jeton", refused.stderr)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 6)

    def test_la_purge_ne_s_annule_pas(self):
        self.apply("purge-conversations", key="purge-2026-12")
        result = self.run_cmd(MIGRATE, "revert", "--operation-key", "purge-2026-12",
                              expect_ok=False)
        self.assertIn("Journal inattendu", result.stderr)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM hk_conversation_log")[0]["n"], 3)

    def test_status_sans_texte_avec_echeance(self):
        status = self.mem("status")
        out = json.dumps(status, ensure_ascii=False)

        self.assertEqual(status["echanges_prives"], 2)
        self.assertEqual(status["echanges_groupe"], 3)
        self.assertEqual(status["echanges_prives_par_membre"], {"Alex": 1, "Bruno": 1})
        self.assertEqual(status["a_purger"], 2)
        self.assertEqual(status["conservation_jours"], 365)
        self.assertNotIn("secret", out)
        self.assertNotIn("33600000001", out)


if __name__ == "__main__":
    unittest.main()
