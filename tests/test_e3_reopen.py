#!/usr/bin/env python3
"""
Housekeeper — étape E3, côté moteur (obligations_admin.py) :
- migrate : les deux nouvelles tables (hk_reactions,
  hk_completion_reversals), additif, idempotent, refus d'un schéma
  incohérent, status toujours utilisable sur une base migrée avant E3 ;
- reopen-cleaning : rouvrir une tâche du grand ménage déclarée faite par
  erreur, dry-run, --apply --confirm, idempotence, refus (aspirateur
  quand la serpillière est faite), revert, générations de clés ;
- aucune écriture dans la vraie base (copie par sqlite3 backup()).

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import sqlite3
import sys
import tempfile
import unittest

from pathlib import Path

from test_obligations_admin import (  # noqa: E402
    ADMIN, Base, ENGINE, OB_INDEXES, OB_TABLES, REAL_DB, ROOT, fingerprint,
    snapshot_real_db,
)

sys.dont_write_bytecode = True

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligations_admin as admin  # noqa: E402

SCHEMA_SQL = (ROOT / "tests" / "fixtures" / "production_schema.sql").read_text(
    encoding="utf-8"
)
STAMP = "2026-12-14T19:30:00+01:00"
E3 = set(admin.E3_TABLES)
E4 = set(admin.E4_TABLES)
E6 = set(admin.E6_TABLES)
E17 = set(admin.E17_TABLES)
CONV_INDEXES = ["hk_conv_private", "hk_conv_time"]

TARGET = {
    "bathroom": "Alex", "toilets": "Alex",
    "kitchen": "Bruno", "vacuum_deep": "Bruno",
    "common": "Chris", "mop": "Chris",
}


class CleaningBase(Base):
    """Base temporaire au schéma de production, cycle du 13/12, E3 migré."""

    migrate = False

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = self.dir / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(SCHEMA_SQL)
        conn.executemany(
            "INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)",
            [(1, "Alex", "33600000001@s.whatsapp.net"),
             (2, "Bruno", "33600000002@s.whatsapp.net"),
             (3, "Chris", "33600000003@s.whatsapp.net")],
        )
        conn.commit()
        conn.close()

        for code, name in TARGET.items():
            self.sql(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                " cleaning, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')",
                (f"cleaning:2026-12-13:{code}", code, name,
                 "2026-12-19T12:00:00+01:00"),
            )

        self.j("migrate", "--apply")

    # Écriture identique à completionFlow.js (complete + attest).
    def declare(self, code, gen=0, member=None):
        task_id = f"cleaning:2026-12-13:{code}"
        member = member or TARGET[code]
        suffix = "" if gen == 0 else f":g{gen}"
        self.sql(
            "UPDATE tm_tasks SET status='completed', updated_at=?, completed_at=?,"
            " completed_by=? WHERE id=?", (STAMP, STAMP, member, task_id))
        self.sql(
            "INSERT INTO tm_events (event_key, task_id, action, actor, happened_at)"
            " VALUES (?, ?, 'completed', ?, ?)",
            (f"declare:{task_id}{suffix}", task_id, member, STAMP))
        return task_id

    def attest(self, code, witness, gen=0):
        task_id = f"cleaning:2026-12-13:{code}"
        suffix = "" if gen == 0 else f":g{gen}"
        responsible = TARGET[code]
        self.sql(
            "UPDATE tm_tasks SET status='completed', updated_at=?, completed_at=?,"
            " completed_by=? WHERE id=?", (STAMP, STAMP, responsible, task_id))
        self.sql(
            "INSERT INTO tm_events (event_key, task_id, action, actor, happened_at)"
            " VALUES (?, ?, 'completed', ?, ?)",
            (f"attest:{task_id}{suffix}", task_id, witness, STAMP))
        self.sql(
            "INSERT INTO hk_task_attestations (task_id, cycle_sunday, witness,"
            " responsible, source_message_key, created_at) VALUES (?, '2026-12-13',"
            " ?, ?, 'msg-t', ?)", (task_id, witness, responsible, STAMP))
        return task_id

    def task(self, task_id):
        return self.sql("SELECT * FROM tm_tasks WHERE id = ?", (task_id,))[0]

    def snapshot(self):
        return {
            table: self.sql(f"SELECT * FROM {table} ORDER BY rowid")
            for table in ("tm_tasks", "tm_events", "hk_task_attestations",
                          "hk_completion_reversals", "ob_admin_ops",
                          "ob_admin_changes")
        }

    def reopen(self, task_id, key="reopen-1"):
        return self.apply("reopen-cleaning", "--task-id", task_id,
                          key=key, reason="Déclaration faite par erreur")


# ============================================================
# MIGRATE (E3)
# ============================================================

class MigrateE3Tests(Base):

    migrate = False

    def core_only_db(self):
        """Base migrée avant E3 : les 7 tables et 2 index de l'étape E1."""

        conn = sqlite3.connect(self.db)

        for name in admin.CORE_TABLES:
            conn.execute(admin.SCHEMA[name])

        for table, sql, *_rest in admin.INDEXES.values():
            if table in admin.CORE_TABLES:
                conn.execute(sql)

        conn.commit()
        conn.close()

    def test_base_vide_cree_toutes_les_tables(self):
        dry = self.j("migrate")
        self.assertEqual(set(dry["tables_to_create"]), OB_TABLES)
        self.assertIn("hk_reactions", dry["tables_to_create"])
        self.assertIn("hk_completion_reversals", dry["tables_to_create"])
        self.assertEqual(len(OB_TABLES), 14)  # 7 (E1) + 2 (E3) + 1 (E4) + 3 (E6) + 1 (E17)
        self.j("migrate", "--apply")

        for table, columns in admin.EXPECTED_COLUMNS.items():
            names = [r["name"] for r in self.sql(f"PRAGMA table_info({table})")]
            self.assertEqual(names, columns)

    def test_base_migree_avant_e3_ajoute_exactement_les_tables_e3_et_e4(self):
        self.core_only_db()
        before = fingerprint(self.db)

        # status reste utilisable, sans les nouvelles tables.
        status = self.status()
        self.assertNotIn("tables_absentes", status)
        self.assertEqual(fingerprint(self.db), before)

        dry = self.j("migrate")
        self.assertEqual(set(dry["tables_to_create"]), E3 | E4 | E6 | E17)
        # E17 : les deux index de la mémoire conversationnelle seulement.
        self.assertEqual(dry["indexes_to_create"], CONV_INDEXES)
        self.assertEqual(fingerprint(self.db), before)

        done = self.j("migrate", "--apply")
        self.assertEqual(set(done["created"]), E3 | E4 | E6 | E17)
        again = self.j("migrate", "--apply")
        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])

    def test_refuse_un_schema_incoherent_pour_les_nouvelles_tables(self):
        self.core_only_db()
        self.sql("CREATE TABLE hk_reactions (reaction_key TEXT, emoji TEXT)")
        before = fingerprint(self.db)
        self.refused("migrate", "--apply", fragment="schéma inattendu")
        self.refused("migrate", fragment="schéma inattendu")
        self.assertEqual(fingerprint(self.db), before)
        self.assertNotIn(
            "hk_completion_reversals",
            {r["name"] for r in self.sql("SELECT name FROM sqlite_master")},
        )

    def test_contraintes_des_nouvelles_tables(self):
        self.j("migrate", "--apply")

        ok =("INSERT INTO hk_reactions (reaction_key, chat_kind, target_key_json,"
              " emoji, status, status_reason, covers_json, created_at, updated_at)"
              " VALUES (?, ?, '{}', ?, ?, NULL, NULL, 'n', 'n')")
        self.sql(ok, ("react:abc", "private", "✅", "sent"))
        self.sql(ok, ("unreact:abc", "private", "", "sent"))

        for row in (
            ("react:def", "private", "", "sent"),      # ✅ attendu
            ("unreact:def", "private", "✅", "sent"),  # vide attendu
            ("autre:def", "private", "✅", "sent"),    # préfixe inconnu
            ("react:ghi", "autre", "✅", "sent"),
            ("react:jkl", "private", "👍", "sent"),
            ("react:mno", "private", "✅", "envoyé"),
            ("react:abc", "private", "✅", "sent"),    # clé en double
        ):
            with self.subTest(row=row):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.sql(ok, row)


# ============================================================
# REOPEN-CLEANING
# ============================================================

class ReopenCleaningTests(CleaningBase):

    def test_dry_run_n_ecrit_rien_et_donne_un_jeton(self):
        task_id = self.declare("kitchen")
        before = fingerprint(self.db)
        dry = self.j("reopen-cleaning", "--task-id", task_id)
        self.assertTrue(dry["dry_run"])
        self.assertEqual(dry["kind"], "reopen_cleaning")
        self.assertEqual(dry["preview"]["statut_apres"], "pending")
        self.assertEqual(dry["preview"]["generation_rouverte"], 0)
        self.assertEqual(dry["preview"]["declaration"], f"declare:{task_id}")
        self.assertEqual(
            dry["preview"]["prochaines_cles"],
            [f"declare:{task_id}:g1", f"attest:{task_id}:g1"],
        )
        self.assertEqual(dry["messages_sent"], 0)
        self.assertEqual(fingerprint(self.db), before)

    def test_apply_rouvre_sans_toucher_tm_events(self):
        task_id = self.declare("kitchen")
        events_before = self.sql("SELECT * FROM tm_events ORDER BY id")
        result = self.reopen(task_id)
        self.assertEqual(result["changes_logged"], 2)

        row = self.task(task_id)
        self.assertEqual(row["status"], "pending")
        self.assertIsNone(row["completed_at"])
        self.assertIsNone(row["completed_by"])
        self.assertEqual(self.sql("SELECT * FROM tm_events ORDER BY id"), events_before)

        reversal = self.sql("SELECT * FROM hk_completion_reversals")[0]
        self.assertEqual(reversal["task_id"], task_id)
        self.assertEqual(reversal["generation"], 0)
        self.assertEqual(reversal["original_event_key"], f"declare:{task_id}")
        self.assertEqual(reversal["role"], "admin")
        self.assertEqual(reversal["operation_key"], "reopen-1")
        self.assertIsNone(reversal["attestation_json"])
        self.assertEqual(json.loads(reversal["before_json"])["status"], "completed")

        ops = self.sql("SELECT kind, reverted_by FROM ob_admin_ops")
        self.assertEqual(ops, [{"kind": "reopen_cleaning", "reverted_by": None}])

    def test_attestation_recopiee_puis_supprimee_dans_la_meme_operation(self):
        task_id = self.attest("kitchen", "Chris")
        self.assertEqual(len(self.sql("SELECT * FROM hk_task_attestations")), 1)
        result = self.reopen(task_id)
        self.assertEqual(result["changes_logged"], 3)
        self.assertEqual(self.sql("SELECT * FROM hk_task_attestations"), [])

        reversal = self.sql("SELECT * FROM hk_completion_reversals")[0]
        saved = json.loads(reversal["attestation_json"])
        self.assertEqual(saved["witness"], "Chris")
        self.assertEqual(saved["responsible"], "Bruno")
        self.assertEqual(saved["task_id"], task_id)
        self.assertEqual(reversal["original_event_key"], f"attest:{task_id}")

    def test_idempotent_et_refus_de_rouvrir_une_tache_ouverte(self):
        task_id = self.declare("kitchen")
        dry = self.j("reopen-cleaning", "--task-id", task_id)
        args = ["reopen-cleaning", "--task-id", task_id, "--apply", "--confirm",
                dry["confirm_token"], "--operation-key", "reopen-1",
                "--reason", "Erreur"]
        first = self.j(*args)
        self.assertNotIn("already_applied", first)
        state = self.snapshot()
        again = self.j(*args)
        self.assertTrue(again["already_applied"])
        self.assertEqual(self.snapshot(), state)

        self.refused("reopen-cleaning", "--task-id", task_id,
                     fragment="rien à rouvrir")

    def test_jeton_perime_refuse(self):
        task_id = self.declare("kitchen")
        dry = self.j("reopen-cleaning", "--task-id", task_id)
        self.sql("UPDATE tm_tasks SET updated_at = 'autre' WHERE id = ?", (task_id,))
        state = self.snapshot()
        self.refused("reopen-cleaning", "--task-id", task_id, "--apply",
                     "--confirm", dry["confirm_token"], "--operation-key", "k",
                     "--reason", "r", fragment="Jeton de confirmation différent")
        self.assertEqual(self.snapshot(), state)

    def test_refus_des_cas_non_rouvrables(self):
        self.refused("reopen-cleaning", "--task-id", "inconnue",
                     fragment="Tâche inconnue")
        self.refused("reopen-cleaning", "--task-id", "cleaning:2026-12-13:kitchen",
                     fragment="n'est pas terminée")
        self.sql("UPDATE tm_tasks SET status = 'cancelled' WHERE id = ?",
                 ("cleaning:2026-12-13:common",))
        self.refused("reopen-cleaning", "--task-id", "cleaning:2026-12-13:common",
                     fragment="annulée")
        self.sql("INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                 " cleaning, created_at, updated_at, completed_at, completed_by)"
                 " VALUES ('autre', 'bins', 'Alex', '2026-12-19', 'completed', 0,"
                 " 'x', 'x', 'x', 'Alex')")
        self.refused("reopen-cleaning", "--task-id", "autre",
                     fragment="n'est pas une tâche du grand ménage")

    def test_aspirateur_refuse_quand_la_serpilliere_est_faite(self):
        vacuum = self.declare("vacuum_deep")
        mop = self.declare("mop")
        state = self.snapshot()
        result = self.refused("reopen-cleaning", "--task-id", vacuum)
        self.assertIn("Annule d'abord la serpillière, elle dépend de l'aspirateur.",
                      result.stderr)
        self.assertNotIn(":", "Annule d'abord la serpillière, elle dépend de l'aspirateur.")
        self.assertEqual(self.snapshot(), state)

        # Serpillière d'abord, puis l'aspirateur : possible.
        self.reopen(mop, key="reopen-mop")
        self.reopen(vacuum, key="reopen-vacuum")
        self.assertEqual(self.task(vacuum)["status"], "pending")

    def test_serpilliere_d_un_autre_cycle_ne_bloque_pas(self):
        # Cycle précédent complet : l'aspirateur du cycle en cours se rouvre.
        for code, name in TARGET.items():
            self.sql(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                " cleaning, created_at, updated_at, completed_at, completed_by)"
                " VALUES (?, ?, ?, '2026-12-05T12:00:00+01:00', 'completed', 1, 'x',"
                " 'x', 'x', ?)", (f"cleaning:2026-11-29:{code}", code, name, name))

        vacuum = self.declare("vacuum_deep")
        self.reopen(vacuum)
        self.assertEqual(self.task(vacuum)["status"], "pending")

    def test_tables_e3_absentes_refuse_sans_rien_ecrire(self):
        task_id = self.declare("kitchen")
        self.sql("DROP TABLE hk_completion_reversals")
        before = fingerprint(self.db)
        self.refused("reopen-cleaning", "--task-id", task_id,
                     fragment="Tables d'administration absentes")
        self.assertEqual(fingerprint(self.db), before)

    def test_generations_de_cles_et_deuxieme_reouverture(self):
        task_id = self.declare("kitchen")
        self.reopen(task_id, key="reopen-1")

        # Le défaut d'origine : la clé declare:<id> existe déjà.
        with self.assertRaises(sqlite3.IntegrityError):
            self.declare("kitchen", gen=0)

        # Génération 1, puis nouvelle réouverture : génération 1 rouverte,
        # suivante g2.
        self.declare("kitchen", gen=1)
        dry = self.j("reopen-cleaning", "--task-id", task_id)
        self.assertEqual(dry["preview"]["generation_rouverte"], 1)
        self.assertEqual(dry["preview"]["declaration"], f"declare:{task_id}:g1")
        self.assertEqual(dry["preview"]["prochaines_cles"][0], f"declare:{task_id}:g2")
        self.reopen(task_id, key="reopen-2")

        generations = [r["generation"] for r in self.sql(
            "SELECT generation FROM hk_completion_reversals ORDER BY id")]
        self.assertEqual(generations, [0, 1])
        self.declare("kitchen", gen=2)
        self.assertEqual(self.task(task_id)["status"], "completed")

    def test_revert_restaure_tache_attestation_et_supprime_la_reversion(self):
        task_id = self.attest("kitchen", "Chris")
        before = self.snapshot()
        self.reopen(task_id)
        reverted = self.apply("revert", "--operation-key", "reopen-1",
                              reason="Retour")
        self.assertEqual(reverted["kind"], "revert")

        after = self.snapshot()
        self.assertEqual(after["tm_tasks"], before["tm_tasks"])
        self.assertEqual(after["tm_events"], before["tm_events"])
        self.assertEqual(after["hk_task_attestations"], before["hk_task_attestations"])
        self.assertEqual(after["hk_completion_reversals"], [])
        self.assertEqual(
            self.sql("SELECT reverted_by FROM ob_admin_ops WHERE operation_key = 'reopen-1'"),
            [{"reverted_by": "revert:reopen-1"}],
        )

        # Rejouable ensuite : la réouverture repart de la génération 0.
        dry = self.j("reopen-cleaning", "--task-id", task_id)
        self.assertEqual(dry["preview"]["generation_rouverte"], 0)

    def test_revert_refuse_si_la_tache_a_ete_redeclaree(self):
        task_id = self.declare("kitchen")
        self.reopen(task_id)
        self.declare("kitchen", gen=1)
        state = self.snapshot()
        self.refused("revert", "--operation-key", "reopen-1",
                     fragment="L'état a évolué")
        self.assertEqual(self.snapshot(), state)

    def test_revert_seed_et_obligations_inchanges(self):
        # Le revert générique de l'étape E1 continue de fonctionner.
        self.seed()
        self.reopen(self.declare("kitchen"))
        self.apply("revert", "--operation-key", "seed-2026-12-09")
        self.assertEqual(self.sql("SELECT * FROM ob_events"), [])


# ============================================================
# BASE RÉELLE : COPIE SEULEMENT
# ============================================================

@unittest.skipUnless(REAL_DB.is_file(), "pas de base locale")
class RealCopyTests(Base):

    migrate = False

    def test_migrate_sur_copie_de_la_vraie_base_sans_la_toucher(self):
        before = fingerprint(REAL_DB)

        with tempfile.TemporaryDirectory() as tmp:
            copy = snapshot_real_db(tmp)
            run = lambda *a: self.j(*a, db=copy)  # noqa: E731
            present = {r[0] for r in sqlite3.connect(copy).execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")}
            dry = run("migrate")
            missing = set(dry["tables_to_create"])
            # Indépendant de l'état de la vraie base (migrate déjà appliqué
            # ou non pour E3 et E4) : on manque exactement ce qui n'existe pas.
            self.assertEqual(missing, OB_TABLES - present)

            run("migrate", "--apply")
            self.assertEqual(run("migrate", "--apply")["message"],
                             "Migration déjà appliquée.")
            self.assertNotIn("tables_absentes", run("status", "--on", "2026-12-14"))

            conn = sqlite3.connect(copy)
            tables = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")}
            conn.close()
            self.assertTrue(OB_TABLES <= tables)

        self.assertEqual(fingerprint(REAL_DB), before)


class InertE3Tests(unittest.TestCase):

    def test_pas_d_envoi_whatsapp_dans_le_code_python(self):
        source = ADMIN.read_text(encoding="utf-8")

        for forbidden in ("sendMessage", "baileys", "socket", "requests", "urllib"):
            self.assertNotIn(forbidden, source)

    def test_indexes_inchanges(self):
        # + E17 : deux index de hk_conversation_log (mémoire conversationnelle).
        self.assertEqual(OB_INDEXES, {
            "ob_events_lookup", "ob_cal_override_active",
            "hk_conv_private", "hk_conv_time",
        })


if __name__ == "__main__":
    unittest.main()
