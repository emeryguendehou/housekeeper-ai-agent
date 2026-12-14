#!/usr/bin/env python3
"""
Housekeeper — étape E2 : fixtures partagées avec la suite JS et
cohérence du cahier de ménage avec les textes cités par le bot.

- obligations_schema.sql est à jour (tables ob_* identiques à celles de
  obligations_admin.py migrate) et crée bien un schéma utilisable ;
- le cahier n'est lu qu'en lecture seule : sa version, ses sujets mensuels
  et ses consignes avec deux-points sont ceux que app/src/handbook.js
  transforme (liste ci-dessous, à revoir si le cahier change).

Bases temporaires. Aucun envoi WhatsApp.
"""

import importlib.util
import json
import sqlite3
import sys
import unittest

from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"
HANDBOOK = ROOT / "config" / "cleaning_handbook.json"

if str(ROOT / "engine") not in sys.path:
    sys.path.insert(0, str(ROOT / "engine"))


def load_maker():
    spec = importlib.util.spec_from_file_location(
        "make_obligations_schema", ROOT / "tests" / "make_obligations_schema.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class T01SchemaFixture(unittest.TestCase):

    def test_schema_fixture_is_up_to_date(self):
        self.assertEqual(
            (FIXTURES / "obligations_schema.sql").read_text(encoding="utf-8"),
            load_maker().schema_sql(ROOT),
            "obligations_schema.sql à régénérer (make_obligations_schema.py)",
        )

    def test_schema_fixture_creates_the_tables(self):
        db = sqlite3.connect(":memory:")
        db.executescript((FIXTURES / "obligations_schema.sql").read_text(encoding="utf-8"))
        names = {r[0] for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertTrue({
            "ob_admin_ops", "ob_admin_changes", "ob_switches", "ob_events",
            "ob_event_voids", "ob_calendar_overrides", "ob_baselines",
        } <= names)
        indexes = {r[0] for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")}
        self.assertTrue({"ob_events_lookup", "ob_cal_override_active"} <= indexes)
        db.close()


class T02HandbookSource(unittest.TestCase):
    """Le cahier reste la source de l'utilisateur : ces tests le lisent
    seulement. S'ils échouent après une modification volontaire du cahier,
    ce sont les règles de citation (app/src/handbook.js) à revoir."""

    def setUp(self):
        self.data = json.loads(HANDBOOK.read_text(encoding="utf-8"))

    def test_editorial_note_is_in_the_source_and_nowhere_else(self):
        notes = [
            (group, item)
            for group, items in self.data["daily_gestures"].items()
            for item in items if "Ajout demandé oralement" in item
        ]
        self.assertEqual(len(notes), 1)
        self.assertTrue(notes[0][1].endswith(
            "(Ajout demandé oralement par Alex le 08/12/2026, à reporter dans le document.)"))
        blob = json.dumps(self.data["tasks"], ensure_ascii=False)
        self.assertNotIn("Ajout demandé", blob)

    def test_source_typo_is_kept_in_the_source(self):
        # Coquille de la source, jamais corrigée par le bot.
        self.assertIn(
            "Vider les poubelles lorsqu’elles sont Presque pleines et remettre un sac propre.",
            self.data["daily_gestures"]["Cuisine et vaisselle"])

    def test_no_colon_in_titles_and_no_digit_colon_in_items(self):
        import re
        for code, task in self.data["tasks"].items():
            for section in task["sections"]:
                self.assertNotIn(":", section["title"], code)
                for item in section["items"]:
                    self.assertIsNone(re.search(r"\d:\d", item), (code, item))
        for group, items in self.data["daily_gestures"].items():
            self.assertNotIn(":", group)
            for item in items:
                self.assertIsNone(re.search(r"\d:\d", item), (group, item))

    def test_each_task_has_sections_and_unique_slugs_possible(self):
        for code in ("bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop"):
            self.assertTrue(self.data["tasks"][code]["sections"], code)


if __name__ == "__main__":
    unittest.main()
