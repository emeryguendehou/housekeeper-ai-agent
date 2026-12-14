#!/usr/bin/env python3
"""
Housekeeper — rappel partiel (correctif du 08/12/2026).

Un rappel préparé à 09:45 ne doit plus être écarté en entier quand la
personne a déclaré une partie seulement de ses tâches après la
préparation. prepare-production précalcule, avec le même gabarit
(notification_texts.remind_text), le texte de chaque sous-ensemble des
tâches d'un rappel (nm_delivery_variant) ; l'expéditeur JS choisit au
moment de l'envoi celui des tâches encore ouvertes, sans composer de texte.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date
from pathlib import Path

from test_production_prepare import (
    Base, ENGINE, ROOT, STAMP, fingerprint, subprocess_env,
)

sys.dont_write_bytecode = True

import notification_texts as texts  # noqa: E402

DUE = date(2026, 12, 19)
DAY = date(2026, 12, 16)
KEY = "prod:remind:2026-12-16:m2"
KITCHEN = "cleaning:2026-12-13:kitchen"
VACUUM = "cleaning:2026-12-13:vacuum_deep"


class T01Variants(Base):

    def variants(self, key=KEY):
        return {r["task_ids"]: r["body"] for r in self.rows(
            "SELECT task_ids, body FROM nm_delivery_variant WHERE delivery_key = ?"
            " ORDER BY task_ids", (key,))}

    def test_prepare_stores_python_texts_for_each_subset(self):
        self.prepare(DAY.isoformat())
        self.assertEqual(self.variants(), {
            json.dumps([KITCHEN]): texts.remind_text(["kitchen"], DUE, DAY),
            json.dumps([VACUUM]): texts.remind_text(["vacuum_deep"], DUE, DAY),
        })
        for body in self.variants().values():
            self.assertNotIn(":", body)
        # Trois rappels de deux tâches : deux variantes chacun.
        self.assertEqual(len(self.rows("SELECT * FROM nm_delivery_variant")), 6)

    def test_prepare_replayed_changes_nothing(self):
        self.prepare(DAY.isoformat())
        before = fingerprint(self.db)
        again = self.prepare(DAY.isoformat())
        self.assertTrue(all(d["action"].startswith("unchanged") for d in again["deliveries"]))
        self.assertEqual(before, fingerprint(self.db))

    def test_variant_equals_what_a_new_preparation_would_say(self):
        """Parité : le texte de la variante « aspirateur » est exactement celui
        que prepare-production écrit quand la cuisine est déjà faite."""
        self.prepare(DAY.isoformat())
        variant = self.variants()[json.dumps([VACUUM])]
        self.execute("UPDATE tm_tasks SET status='completed', completed_at=?,"
                     " completed_by='Bruno' WHERE id=?", (STAMP, KITCHEN))
        report = self.prepare(DAY.isoformat(), apply=False)
        bruno = next(d for d in report["deliveries"] if d["delivery_key"] == KEY)
        self.assertEqual(bruno["action"], "refresh")
        self.assertEqual(bruno["body"], variant)
        # Appliquée : la livraison ne cite plus que l'aspirateur, plus de variante.
        self.prepare(DAY.isoformat())
        row = self.rows("SELECT task_ids, body FROM nm_delivery WHERE delivery_key=?", (KEY,))[0]
        self.assertEqual((row["task_ids"], row["body"]), (json.dumps([VACUUM]), variant))
        self.assertEqual(self.variants(), {})

    def test_single_task_reminder_has_no_variant(self):
        self.execute("UPDATE tm_tasks SET status='completed', completed_at=?,"
                     " completed_by='Bruno' WHERE id=?", (STAMP, KITCHEN))
        self.prepare(DAY.isoformat())
        self.assertEqual(self.variants(), {})

    def test_variants_added_to_rows_prepared_before_migration(self):
        self.execute("DROP TABLE nm_delivery_variant")
        report = self.prepare(DAY.isoformat())
        self.assertEqual(len([d for d in report["deliveries"]
                              if d["kind"] == "cleaning_reminder"]), 3)
        result = subprocess.run(
            [sys.executable, "-B", str(ENGINE / "comms_admin.py"), "--db", str(self.db),
             "migrate", "--apply"],
            cwd=ROOT, capture_output=True, text=True, env=subprocess_env())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["created"], ["nm_delivery_variant"])
        again = self.prepare(DAY.isoformat())
        self.assertTrue(all(d["action"].startswith("unchanged") for d in again["deliveries"]))
        self.assertEqual(len(self.variants()), 2)

    def test_sent_rows_are_left_alone(self):
        self.prepare(DAY.isoformat())
        self.execute("UPDATE nm_delivery SET status='sent' WHERE delivery_key=?", (KEY,))
        self.execute("UPDATE tm_tasks SET status='completed', completed_at=?,"
                     " completed_by='Bruno' WHERE id=?", (STAMP, KITCHEN))
        before = self.variants()
        self.prepare(DAY.isoformat())
        self.assertEqual(before, self.variants())


class T02AdminWithoutVariantTable(unittest.TestCase):

    def test_pause_works_before_migration(self):
        """La table est facultative : pause reste utilisable sans elle."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "a.sqlite"
            schema = (ROOT / "tests" / "fixtures" / "production_schema.sql").read_text(
                encoding="utf-8")
            conn = sqlite3.connect(path)
            conn.executescript(schema)
            conn.execute("DROP TABLE nm_delivery_variant")
            conn.commit()
            conn.close()
            result = subprocess.run(
                [sys.executable, "-B", str(ENGINE / "comms_admin.py"), "--db", str(path),
                 "pause"],
                cwd=ROOT, capture_output=True, text=True, env=subprocess_env())
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("confirm_token", json.loads(result.stdout))


if __name__ == "__main__":
    unittest.main()
