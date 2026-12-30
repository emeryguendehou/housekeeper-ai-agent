"""Relevé à blanc : les conversations privées des autres membres ne s'affichent pas."""

import importlib.util
import json
import sqlite3
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("hk_agent_a_blanc", ROOT / "scripts" / "hk_agent_a_blanc.py")
a_blanc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a_blanc)

JOUR = date(2026, 12, 29)


def base():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT);
        INSERT INTO members VALUES (1, 'Alex'), (2, 'Bruno');
        CREATE TABLE nm_delivery (delivery_key TEXT, kind TEXT, audience TEXT, member_id INTEGER, message_id TEXT,
          body TEXT, status TEXT, sent_at TEXT, reserved_at TEXT);
        CREATE TABLE ag_decisions (id INTEGER PRIMARY KEY, member_id INTEGER, declencheur TEXT, decision TEXT,
          raison TEXT, texte TEXT, faits_json TEXT, refus TEXT, modele TEXT, duree_ms INTEGER,
          jetons_entree INTEGER, jetons_sortie INTEGER, repli INTEGER, cree_le TEXT);
    """)
    for cle, audience, membre, corps in (
        ("a", "member", 1, "TEXTE-ALEX"), ("b", "member", 2, "PRIVE-BRUNO-PARTI"), ("c", "group", None, "TEXTE-GROUPE"),
    ):
        db.execute(
            "INSERT INTO nm_delivery VALUES (?, 'TYPE-' || ?, ?, ?, ?, ?, 'sent', '2026-12-29T10:00:00Z', NULL)",
            (cle, cle, audience, membre, cle, corps),
        )
    for membre, nom in ((1, "ALEX"), (2, "BRUNO"), (None, "GROUPE")):
        db.execute(
            """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, texte, faits_json, refus, modele,
               repli, cree_le) VALUES (?, ?, 'envoyer', ?, ?, ?, ?, 'm', 0, '2026-12-29T11:00:00Z')""",
            (membre, f"DECLENCHEUR-{nom}", f"RAISON-{nom} [heure 18:30]", f"BROUILLON-{nom}",
             json.dumps([{"texte": f"FAIT-{nom}"}]), f"REFUS-{nom}"),
        )
    db.execute(
        """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, repli, cree_le)
           VALUES (2, 'DECLENCHEUR-BRUNO', NULL, 'filtre:absent', 0, '2026-12-29T12:00:00Z')"""
    )
    return db


class ReleveABlanc(unittest.TestCase):
    def releve(self, personne=None):
        donnees = a_blanc.releve(base(), depuis=JOUR, jusqu_au=JOUR, personne=personne)
        return donnees, json.dumps(donnees, ensure_ascii=False) + a_blanc.en_texte(donnees, 150)

    def test_alex_et_le_groupe_en_entier(self):
        _, sortie = self.releve()

        for temoin in ("TEXTE-ALEX", "TEXTE-GROUPE", "RAISON-ALEX", "BROUILLON-GROUPE", "FAIT-ALEX", "REFUS-GROUPE"):
            self.assertIn(temoin, sortie)

    def test_rien_des_conversations_des_autres(self):
        for personne in (None, "Bruno"):
            donnees, sortie = self.releve(personne)

            for temoin in ("PRIVE-BRUNO", "TYPE-b", "RAISON-BRUNO", "BROUILLON-BRUNO", "FAIT-BRUNO",
                           "REFUS-BRUNO", "DECLENCHEUR-BRUNO", "absent"):
                self.assertNotIn(temoin, sortie)

            bruno = next(p for p in donnees["jours"][0]["personnes"] if p["nom"] == "Bruno")
            self.assertEqual(bruno["parti"], [{"heure": "11 h 00", "incertain": False}])
            self.assertEqual(bruno["agent"], [
                {"heure": "12 h 00", "decision": "envoyer", "heure_voulue": "18:30"},
                {"heure": "13 h 00", "decision": None, "heure_voulue": None},
            ])
            resume = donnees["resume"]["Bruno"]
            self.assertEqual(
                (resume["partis"], resume["decisions_refusees"], resume["appels"], resume["sans_appel"]),
                (1, 1, 1, {"total": 1}),
            )
            self.assertIn("18 h 30", sortie)


if __name__ == "__main__":
    unittest.main()
