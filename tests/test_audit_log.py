"""P12 : journal d'audit unique (engine/audit_log.py).

Tout se passe sur des bases temporaires construites avec les schémas des
fixtures et les vraies commandes d'administration : la vraie base n'est ni
ouverte ni copiée.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"


class AuditCase(unittest.TestCase):

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "base.sqlite"

        db = sqlite3.connect(self.path)
        db.execute(
            "CREATE TABLE hk_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        db.execute(
            "INSERT INTO hk_settings VALUES ('delivery_paused', 'false')"
        )
        db.commit()
        db.close()

        self.run_engine("obligations_admin.py", "migrate", "--apply")

    def run_engine(self, script, *args):
        result = subprocess.run(
            [sys.executable, "-B", str(ENGINE / script),
             "--db", str(self.path), *args],
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

        return result.stdout

    def audit(self, *args):
        return self.run_engine("audit_log.py", *args)

    def sql(self, query, *values):
        db = sqlite3.connect(self.path)

        try:
            rows = db.execute(query, values).fetchall()
            db.commit()
        finally:
            db.close()

        return rows

    def switch(self, name, state, key):
        base = [
            "switch", "--name", name, state,
            "--reason", "essai", "--operation-key", key,
        ]
        token = json.loads(
            self.run_engine("obligations_admin.py", *base)
        )["confirm_token"]
        self.run_engine(
            "obligations_admin.py", *base, "--apply", "--confirm", token
        )

    def rows(self, domain="switch"):
        return self.sql(
            "SELECT name, before_value, after_value, ref, reason "
            "FROM hk_audit_log WHERE domain = ? ORDER BY id", domain
        )

    def test_migration_apercu_puis_application_idempotente(self):
        preview = json.loads(self.audit("migrate"))
        self.assertTrue(preview["dry_run"])
        self.assertIn("hk_audit_log", preview["tables_a_creer"])
        self.assertEqual(
            self.sql("SELECT name FROM sqlite_master WHERE name LIKE 'hk_audit%'"),
            [],
        )

        first = json.loads(self.audit("migrate", "--apply"))
        self.assertIn("hk_audit_switch_update", first["declencheurs_crees"])

        second = json.loads(self.audit("migrate", "--apply"))
        self.assertEqual(second["tables_creees"], [])
        self.assertEqual(second["declencheurs_crees"], [])
        self.assertEqual(second["lignes_reprises"], 0)

    def test_reprise_de_l_historique_une_seule_fois(self):
        self.switch("bins.tools", "--on", "sw:bins:1")
        self.switch("bins.tools", "--off", "sw:bins:2")

        result = json.loads(self.audit("migrate", "--apply"))
        self.assertEqual(result["lignes_reprises"], 2)
        self.assertEqual(
            self.rows(),
            [
                ("bins.tools", None, "allumé", "sw:bins:1", "essai"),
                ("bins.tools", "allumé", "éteint", "sw:bins:2", "essai"),
            ],
        )

        self.audit("migrate", "--apply")
        self.assertEqual(len(self.rows()), 2)

    def test_chaque_changement_d_interrupteur_est_releve(self):
        self.audit("migrate", "--apply")
        self.switch("handbook.read", "--on", "sw:h:1")
        self.switch("handbook.read", "--on", "sw:h:2")  # rien à faire
        self.switch("handbook.read", "--off", "sw:h:3")

        self.assertEqual(
            [row[:3] for row in self.rows()],
            [
                ("handbook.read", None, "allumé"),
                ("handbook.read", "allumé", "éteint"),
            ],
        )

        # Écriture directe, hors commande : relevée aussi.
        self.sql("UPDATE ob_switches SET enabled = 1 WHERE name = 'handbook.read'")
        self.assertEqual(self.rows()[-1][1:3], ("éteint", "allumé"))

    def test_annulation_d_une_operation_relevee(self):
        self.audit("migrate", "--apply")
        self.switch("bins.tools", "--on", "sw:r:1")

        base = [
            "revert", "--operation-key", "sw:r:1", "--reason", "retour",
        ]
        token = json.loads(
            self.run_engine("obligations_admin.py", *base)
        )["confirm_token"]
        self.run_engine(
            "obligations_admin.py", *base, "--apply", "--confirm", token
        )

        self.assertEqual(len(self.rows()), 2)
        self.assertIn(self.rows()[-1][2], ("retiré", "éteint"))
        self.assertEqual(
            [row[0] for row in self.rows("admin")], ["obligations.revert"]
        )

    def test_reglages_d_envoi(self):
        self.audit("migrate", "--apply")
        self.sql("UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'")
        self.sql("UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'")
        self.sql("INSERT INTO hk_settings VALUES ('libre', 'texte quelconque')")

        self.assertEqual(
            [row[:3] for row in self.rows("setting")],
            [("delivery_paused", "false", "true"), ("libre", None, "modifié")],
        )

    def test_regles_du_foyer_sans_texte_ni_exception(self):
        db = sqlite3.connect(self.path)
        db.execute(
            "CREATE TABLE hk_decisions (id INTEGER PRIMARY KEY, decision_key TEXT, "
            "kind TEXT, subject TEXT, summary TEXT, status TEXT)"
        )
        db.commit()
        db.close()
        self.audit("migrate", "--apply")
        insert = (
            "INSERT INTO hk_decisions (decision_key, kind, subject, summary, status) "
            "VALUES (?, ?, ?, ?, ?)"
        )
        self.sql(insert, "dec:1", "rule", "bins", "texte privé", "proposed")
        self.sql(insert, "dec:2", "exception", "bins", "texte privé", "active")
        self.sql("UPDATE hk_decisions SET status = 'active' WHERE decision_key = 'dec:1'")

        self.assertEqual(
            self.rows("rule"),
            [
                ("bins", None, "proposed", "dec:1", None),
                ("bins", "proposed", "active", "dec:1", None),
            ],
        )
        self.assertNotIn("texte privé", self.audit("list", "--limit", "50"))

    def test_journal_en_ajout_seul(self):
        self.audit("migrate", "--apply")
        self.switch("bins.tools", "--on", "sw:a:1")

        for query in ("UPDATE hk_audit_log SET name = 'x'",
                      "DELETE FROM hk_audit_log"):
            with self.assertRaises(sqlite3.DatabaseError):
                self.sql(query)

        self.assertEqual(len(self.rows()), 1)

    def test_liste_en_lecture_seule_et_sans_longs_nombres(self):
        self.assertIn("absent", self.audit("list"))
        self.audit("migrate", "--apply")
        self.sql(
            "INSERT INTO hk_audit_log (happened_at, domain, name, after_value, "
            "origin, reason) VALUES ('2026-12-13T11:54:00.000Z', 'admin', 'x', "
            "'appliquée', 'test', 'appel 0612345678')"
        )
        output = self.audit("list")
        self.assertIn("13/12/2026 12h54", output)
        self.assertNotIn("0612345678", output)


if __name__ == "__main__":
    unittest.main()
