#!/usr/bin/env python3
"""
Housekeeper — étape E4, côté Python : compteurs du filtre du groupe.

- migrate : la table hk_group_gate_stats, additive, idempotente, sur une base
  déjà migrée pour E1 et E3 (état de la vraie base) comme sur une base vide ;
  refus d'un schéma incohérent ; status toujours utilisable sans cette table ;
- contraintes de la table : aucun texte, numéro ou identifiant ne peut y entrer ;
- scripts/hk_etat.py : section « Groupe » en lecture seule, par prénom, sans
  numéro ;
- vraie base : COPIE seulement (sqlite3 backup()), jamais d'écriture dans
  data/housekeeper.sqlite.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path

from test_obligations_admin import (  # noqa: E402
    ADMIN, Base, ENGINE, ENV, OB_INDEXES, OB_TABLES, REAL_DB, ROOT,
    fingerprint, snapshot_real_db,
)

sys.dont_write_bytecode = True

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligations_admin as admin  # noqa: E402

HK_ETAT = ROOT / "scripts" / "hk_etat.py"
SCHEMA_SQL = (ROOT / "tests" / "fixtures" / "production_schema.sql").read_text(
    encoding="utf-8"
)
E4 = set(admin.E4_TABLES)

STATS_INSERT = (
    "INSERT INTO hk_group_gate_stats (day, mode, outcome, reason, count)"
    " VALUES (?, ?, ?, ?, ?)"
)


def tables_of(path):
    conn = sqlite3.connect(path)
    try:
        return {
            r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")
        }
    finally:
        conn.close()


class MigrateE4Tests(Base):

    migrate = False

    def e3_state_db(self):
        """Base telle que la vraie : E1 et E3 migrés, E4 pas encore."""

        conn = sqlite3.connect(self.db)

        for name in admin.SCHEMA:
            if name not in E4:
                conn.execute(admin.SCHEMA[name])

        for _table, sql, *_rest in admin.INDEXES.values():
            conn.execute(sql)

        conn.commit()
        conn.close()

    def test_base_deja_migree_e1_e3_ajoute_exactement_la_table_e4(self):
        self.e3_state_db()
        before_tables = tables_of(self.db)
        before = fingerprint(self.db)

        # status reste utilisable sans la table E4.
        self.assertNotIn("tables_absentes", self.status())
        self.assertEqual(fingerprint(self.db), before)

        dry = self.j("migrate")
        self.assertEqual(set(dry["tables_to_create"]), E4)
        self.assertEqual(dry["indexes_to_create"], [])
        self.assertTrue(dry["dry_run"])
        self.assertEqual(fingerprint(self.db), before)

        done = self.j("migrate", "--apply")
        self.assertEqual(set(done["created"]), E4)
        self.assertEqual(tables_of(self.db) - before_tables, E4)

        # Deux exécutions successives : la seconde ne fait rien.
        after_first = fingerprint(self.db)
        again = self.j("migrate", "--apply")
        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(fingerprint(self.db), after_first)

        names = [r["name"] for r in self.sql("PRAGMA table_info(hk_group_gate_stats)")]
        self.assertEqual(names, ["day", "mode", "outcome", "reason", "count"])

    def test_base_vide_cree_toutes_les_tables_dont_celle_ci(self):
        dry = self.j("migrate")
        self.assertEqual(set(dry["tables_to_create"]), OB_TABLES)
        self.assertIn("hk_group_gate_stats", dry["tables_to_create"])
        self.assertEqual(set(dry["indexes_to_create"]), OB_INDEXES)
        self.j("migrate", "--apply")
        self.assertTrue(E4 <= tables_of(self.db))

    def test_refuse_un_schema_incoherent(self):
        self.e3_state_db()
        self.sql("CREATE TABLE hk_group_gate_stats (day TEXT, text TEXT)")
        before = fingerprint(self.db)
        self.refused("migrate", "--apply", fragment="schéma inattendu")
        self.refused("migrate", fragment="schéma inattendu")
        self.assertEqual(fingerprint(self.db), before)

    def test_contraintes_aucun_texte_numero_ou_identifiant(self):
        self.j("migrate", "--apply")
        ok = ("2026-12-13", "shadow", "recognized", "m1_phone", 1)
        self.sql(STATS_INSERT, ok)
        self.sql(STATS_INSERT, ("2026-12-13", "shadow", "unrecognized", "lid_unmapped", 3))
        self.sql(STATS_INSERT, ("2026-12-14", "live", "recognized", "m2_lid", 1))

        refused = [
            # jour mal formé
            ("13/12/2026", "shadow", "recognized", "m1_phone", 1),
            ("2026-12-13 10:00", "shadow", "recognized", "m1_phone", 1),
            # mode inconnu (off ne compte rien)
            ("2026-12-13", "off", "recognized", "m1_phone", 1),
            # numéro, identifiant WhatsApp, phrase
            ("2026-12-13", "shadow", "recognized", "33600000001", 1),
            ("2026-12-13", "shadow", "recognized", "33600000001@s.whatsapp.net", 1),
            ("2026-12-13", "shadow", "recognized", "m1@lid", 1),
            ("2026-12-13", "shadow", "recognized", "c est fait", 1),
            ("2026-12-13", "shadow", "recognized", "Alex", 1),
            ("2026-12-13", "shadow", "recognized", "a" * 41, 1),
            ("2026-12-13", "shadow", "100000000000001@lid", "m1_phone", 1),
            ("2026-12-13", "shadow", "recognized", "", 1),
            # compteur nul ou négatif
            ("2026-12-13", "shadow", "recognized", "m3_phone", 0),
            ("2026-12-13", "shadow", "recognized", "m3_phone", -1),
        ]

        for row in refused:
            with self.assertRaises(sqlite3.IntegrityError, msg=str(row)):
                self.sql(STATS_INSERT, row)

        # Clé primaire : une ligne par (jour, mode, résultat, raison).
        with self.assertRaises(sqlite3.IntegrityError):
            self.sql(STATS_INSERT, ok)

        self.assertEqual(len(self.sql("SELECT * FROM hk_group_gate_stats")), 3)

    def test_upsert_comme_l_agent(self):
        self.j("migrate", "--apply")
        upsert = (
            "INSERT INTO hk_group_gate_stats (day, mode, outcome, reason, count)"
            " VALUES (?, 'shadow', ?, ?, 1)"
            " ON CONFLICT(day, mode, outcome, reason) DO UPDATE SET count = count + 1"
        )

        for _ in range(3):
            self.sql(upsert, ("2026-12-13", "recognized", "m2_phone"))

        self.assertEqual(
            self.sql("SELECT count FROM hk_group_gate_stats")[0]["count"], 3)


class HkEtatGroupeTests(unittest.TestCase):
    """Section « Groupe » de scripts/hk_etat.py : lecture seule, par prénom."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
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

    def tearDown(self):
        self.tmp.cleanup()

    def etat(self):
        result = subprocess.run(
            [sys.executable, "-B", str(HK_ETAT), "--db", str(self.db)],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        return result.stdout

    def groupe(self, out):
        return out.split("=== Groupe", 1)[1].split("Lecture seule", 1)[0]

    def migrate(self):
        subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(self.db),
             "migrate", "--apply"],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
            check=True,
        )

    def insert(self, rows):
        conn = sqlite3.connect(self.db)
        conn.executemany(STATS_INSERT, rows)
        conn.commit()
        conn.close()

    def test_table_absente(self):
        out = self.etat()
        self.assertIn("=== Groupe", out)
        self.assertIn("table absente", self.groupe(out))
        self.assertTrue(out.rstrip().endswith("Lecture seule : rien n'a été modifié."))

    def test_table_vide(self):
        self.migrate()
        self.assertIn("aucun message compté", self.groupe(self.etat()))

    def test_compteurs_par_prenom_sans_numero(self):
        self.migrate()
        self.insert([
            ("2026-12-13", "shadow", "recognized", "m1_phone", 2),
            ("2026-12-13", "shadow", "recognized", "m1_lid", 1),
            ("2026-12-13", "shadow", "recognized", "m2_phone", 4),
            ("2026-12-14", "shadow", "recognized", "m3_phone", 1),
            ("2026-12-14", "shadow", "unrecognized", "lid_unmapped", 2),
            ("2026-12-14", "shadow", "unrecognized", "unknown", 1),
        ])
        before = fingerprint(self.db)
        out = self.etat()
        groupe = self.groupe(out)

        self.assertEqual(fingerprint(self.db), before)  # lecture seule
        self.assertIn("Mode shadow, du 2026-12-13 au 2026-12-14", groupe)
        self.assertIn("auteurs reconnus 8, inconnus ou refusés 3", groupe)
        self.assertRegex(groupe, r"Alex\s+3 \(@lid vérifié 1, numéro 2\)")
        self.assertRegex(groupe, r"Bruno\s+4 \(numéro 4\)")
        self.assertRegex(groupe, r"Chris\s+1 \(numéro 1\)")
        self.assertIn("@lid sans numéro, pas encore vérifié par un échange privé 2", groupe)
        self.assertIn("auteur inconnu (ni numéro ni @lid vérifié connu) 1", groupe)
        self.assertIn("2026-12-13 : reconnus 7, inconnus ou refusés 0", groupe)
        self.assertIn("2026-12-14 : reconnus 1, inconnus ou refusés 3", groupe)

        # Jamais un numéro ni un identifiant dans la section.
        self.assertNotRegex(groupe, r"\d{6,}|@s\.whatsapp|\*{4}")

    def test_membre_supprime_ou_raison_inattendue_sans_exception(self):
        self.migrate()
        self.insert([
            ("2026-12-13", "shadow", "recognized", "m9_phone", 1),
            ("2026-12-13", "shadow", "recognized", "autre", 1),
        ])
        groupe = self.groupe(self.etat())
        self.assertIn("membre inconnu", groupe)


@unittest.skipUnless(REAL_DB.is_file(), "pas de base locale")
class RealCopyE4Tests(Base):

    migrate = False

    def test_migrate_et_etat_sur_copie_de_la_vraie_base(self):
        before = fingerprint(REAL_DB)

        with tempfile.TemporaryDirectory() as tmp:
            copy = snapshot_real_db(tmp)
            present = tables_of(copy)
            dry = self.j("migrate", db=copy)
            self.assertEqual(set(dry["tables_to_create"]), OB_TABLES - present)

            self.j("migrate", "--apply", db=copy)
            self.assertEqual(
                self.j("migrate", "--apply", db=copy)["message"],
                "Migration déjà appliquée.")
            self.assertTrue(E4 <= tables_of(copy))

            conn = sqlite3.connect(copy)
            # La vraie base accumule de vrais compteurs en shadow : on les vide dans la copie.
            conn.execute("DELETE FROM hk_group_gate_stats")
            conn.execute(STATS_INSERT, ("2026-12-13", "shadow", "recognized", "m1_phone", 1))
            conn.commit()
            conn.close()

            result = subprocess.run(
                [sys.executable, "-B", str(HK_ETAT), "--db", str(copy)],
                cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
            )
            self.assertEqual(result.returncode, 0, msg=result.stderr)
            groupe = result.stdout.split("=== Groupe", 1)[1]
            self.assertRegex(groupe, r"Alex\s+1 \(numéro 1\)")
            self.assertNotRegex(groupe, r"\d{9,}")

        self.assertEqual(fingerprint(REAL_DB), before)


class InertE4Tests(unittest.TestCase):

    def test_pas_d_envoi_whatsapp_dans_les_fichiers_modifies(self):
        for path in (ADMIN, HK_ETAT):
            source = path.read_text(encoding="utf-8")
            self.assertFalse(
                re.search(r"sendMessage|baileys|whatsapp-session", source, re.I),
                msg=str(path),
            )


if __name__ == "__main__":
    unittest.main()
