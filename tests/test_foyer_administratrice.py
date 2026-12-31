"""La personne qui administre est lue en base (fo_foyer) ; sans ligne, les
textes restent identiques. Base en mémoire, aucune vraie base, aucun envoi."""

import sqlite3
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import absences  # noqa: E402
import agreements_admin  # noqa: E402
import decisions_admin  # noqa: E402
import foyer  # noqa: E402
import notification_texts  # noqa: E402


def base(administratrice=None):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
        INSERT INTO members (id, name) VALUES (1, 'Alex'), (2, 'Bruno'), (3, 'Chris');
    """)
    db.executescript((ROOT / "schema" / "e06.sql").read_text(encoding="utf-8"))

    if administratrice is not None:
        db.execute(
            "INSERT INTO fo_foyer (foyer_id, administratrice_id, cree_le, "
            "mis_a_jour) VALUES (1, ?, 'x', 'x')", (administratrice,))

    return db


class Administratrice(unittest.TestCase):
    def test_sans_table_sans_ligne_ou_sans_membre(self):
        self.assertEqual(foyer.administratrice(None), "Alex")
        self.assertEqual(
            foyer.administratrice(sqlite3.connect(":memory:")), "Alex")
        self.assertEqual(foyer.administratrice(base()), "Alex")
        self.assertEqual(foyer.administratrice(base(99), "Ada"), "Ada")

    def test_ligne_presente(self):
        self.assertEqual(foyer.administratrice(base(2)), "Bruno")

    def test_presentation(self):
        actuel = notification_texts.INTRO_TEXT.format(prenom="Chris")

        self.assertEqual(notification_texts.intro_text("Chris"), actuel)
        self.assertEqual(
            notification_texts.intro_text("Chris", "Alex"), actuel)

        autre = notification_texts.intro_text("Chris", "Bruno")

        self.assertIn("administré par Bruno.", autre)
        self.assertNotIn("Alex", autre)

    def test_admin_member_des_configurations(self):
        for module in (agreements_admin, decisions_admin):
            self.assertEqual(
                module.config_or_default()[0]["admin_member"], "Alex")
            self.assertEqual(
                module.config_or_default(db=base(3))[0]["admin_member"],
                "Chris")
            self.assertEqual(module.DEFAULTS["admin_member"], "Alex")

    def test_accord_demande_reste_dans_les_tours(self):
        db = base()

        for membre, etat in ((1, "accepté"), (2, "accord demandé"), (3, "parti")):
            db.execute(
                "CREATE TABLE IF NOT EXISTS fo_membres (foyer_id INTEGER, "
                "member_id INTEGER, etat TEXT, ordre INTEGER)")
            db.execute(
                "INSERT INTO fo_membres VALUES (1, ?, ?, ?)",
                (membre, etat, membre))

        self.assertEqual(absences.lire_membres(db), ["Alex", "Bruno"])


if __name__ == "__main__":
    unittest.main()
