#!/usr/bin/env python3
"""
Housekeeper — C10, côté Python : compteurs des messages adressés au bot dans
hk_etat.py.

- la ligne « adressés au bot : mention X, réponse au bot Y » ;
- les motifs « bot mentionné », « réponse à un message du bot », « message écrit
  par le bot », les limites de sécurité des messages directs, la réponse texte
  directe, tous lisibles (jamais un code brut) ;
- compteurs seulement : aucun texte, aucun numéro, aucun identifiant ;
- config/group_gate.json : limites des messages directs marquées « proposition
  à valider », limites passives inchangées ;
- lecture seule, bases temporaires, membres fictifs, aucun envoi WhatsApp.
"""

import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path

from test_e4_group_gate import STATS_INSERT, SCHEMA_SQL  # noqa: E402
from test_obligations_admin import ADMIN, ENV, ROOT, fingerprint  # noqa: E402

HK_ETAT = ROOT / "scripts" / "hk_etat.py"
GATE_CONFIG = ROOT / "config" / "group_gate.json"

ROWS = [
    ("2026-12-10", "live", "recognized", "m1_phone", 4),
    ("2026-12-10", "live", "retained", "a_mention", 3),
    ("2026-12-10", "live", "retained", "b_reply_bot", 2),
    ("2026-12-10", "live", "retained", "c1_lexicon", 5),
    ("2026-12-10", "live", "ignored", "g0_from_bot", 1),
    ("2026-12-10", "live", "ignored", "g5_rate_direct_author", 1),
    ("2026-12-10", "live", "ignored", "g5_rate_direct_group", 2),
    ("2026-12-10", "live", "ignored", "g4_no_match", 8),
    ("2026-12-10", "live", "reply", "direct_text_sent", 4),
    ("2026-12-10", "live", "reply", "text_sent", 1),
    ("2026-12-11", "live", "retained", "a_mention", 1),
]


class HkEtatMentionsTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(SCHEMA_SQL)
        conn.execute(
            "INSERT INTO members (id, name, whatsapp_id, active) VALUES (1, 'Alex', '33600000001@s.whatsapp.net', 1)"
        )
        conn.commit()
        conn.close()
        subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(self.db), "migrate", "--apply"],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60, check=True,
        )

    def tearDown(self):
        self.tmp.cleanup()

    def insert(self, rows):
        conn = sqlite3.connect(self.db)
        conn.executemany(STATS_INSERT, rows)
        conn.commit()
        conn.close()

    def groupe(self):
        result = subprocess.run(
            [sys.executable, "-B", str(HK_ETAT), "--db", str(self.db)],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        return result.stdout.split("=== Groupe", 1)[1].split("Lecture seule", 1)[0]

    def test_mentions_et_reponses_au_bot_comptees_a_part(self):
        self.insert(ROWS)
        before = fingerprint(self.db)
        groupe = self.groupe()

        self.assertEqual(fingerprint(self.db), before)  # lecture seule
        self.assertIn("adressés au bot : mention 4, réponse au bot 2", groupe)
        self.assertIn("retenu : bot mentionné 4", groupe)
        self.assertIn("retenu : réponse à un message du bot 2", groupe)
        self.assertIn("filtre : retenus 11, ignorés 12", groupe)

    def test_motifs_lisibles(self):
        self.insert(ROWS)
        groupe = self.groupe()

        self.assertIn("ignoré : message écrit par le bot (identifiant du bot), jamais traité 1", groupe)
        self.assertIn("ignoré : limite de sécurité des messages adressés au bot (auteur) 1", groupe)
        self.assertIn("ignoré : limite de sécurité des messages adressés au bot (groupe) 2", groupe)
        self.assertIn("réponse : réponse texte à un message adressé au bot 4", groupe)
        self.assertIn("réponse : réponse texte envoyée 1", groupe)
        self.assertNotRegex(groupe, r"g0_from_bot|g5_rate_direct|direct_text_sent|a_mention|b_reply_bot")

    def test_sans_mention_la_ligne_affiche_zero(self):
        self.insert([("2026-12-10", "live", "retained", "c1_lexicon", 2)])

        self.assertIn("adressés au bot : mention 0, réponse au bot 0", self.groupe())

    def test_aucun_numero_ni_identifiant(self):
        self.insert(ROWS)

        self.assertNotRegex(self.groupe(), r"\d{6,}|@s\.whatsapp|@lid|\*{4}")

    def test_configuration_limites_directes_a_valider(self):
        config = json.loads(GATE_CONFIG.read_text(encoding="utf-8"))

        self.assertEqual(config["statut"], "proposition à valider")
        self.assertEqual(config["g5"]["direct_per_author_per_hour"], 10)
        self.assertEqual(config["g5"]["direct_per_group_per_hour"], 20)
        self.assertTrue(config["g5"]["direct_note"].startswith("Proposition à valider"))
        # Les limites passives de G5 et le plafond de réponses ne changent pas.
        self.assertEqual(config["g5"]["per_author_per_hour"], 20)
        self.assertEqual(config["g5"]["per_group_per_hour"], 60)
        self.assertEqual(config["g6"]["text_replies_per_hour"], 6)
        # Aucun identifiant dans le fichier de configuration.
        self.assertFalse(re.search(r"\d{6,}|@s\.whatsapp|@lid", GATE_CONFIG.read_text(encoding="utf-8")))

    def test_pas_d_envoi_whatsapp(self):
        source = HK_ETAT.read_text(encoding="utf-8")

        self.assertFalse(re.search(r"sendMessage|baileys|whatsapp-session", source, re.I))


if __name__ == "__main__":
    unittest.main()
