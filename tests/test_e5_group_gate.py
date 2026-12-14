#!/usr/bin/env python3
"""
Housekeeper — étape E5, côté Python : compteurs du filtre dans hk_etat.py.

- sous-section « Filtre » de la section « Groupe » : retenus et ignorés par
  motif, live fermé, réponses texte, par jour ; compteurs seulement ;
- les compteurs d'auteurs (E4) ne sont pas faussés par les nouvelles lignes ;
- lecture seule, aucun texte, aucun numéro, aucun identifiant ;
- fichier de configuration config/group_gate.json : « proposition à valider » ;
- vraie base : COPIE seulement (sqlite3 backup()), jamais d'écriture.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp.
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
from test_obligations_admin import (  # noqa: E402
    ADMIN, ENV, REAL_DB, ROOT, fingerprint, snapshot_real_db,
)

HK_ETAT = ROOT / "scripts" / "hk_etat.py"
GATE_CONFIG = ROOT / "config" / "group_gate.json"

ROWS = [
    ("2026-12-14", "shadow", "recognized", "m1_phone", 5),
    ("2026-12-14", "shadow", "recognized", "m2_phone", 4),
    ("2026-12-14", "shadow", "unrecognized", "unknown", 1),
    ("2026-12-14", "shadow", "retained", "c1_lexicon", 6),
    ("2026-12-14", "shadow", "retained", "c2_completion", 2),
    ("2026-12-14", "shadow", "ignored", "g4_no_match", 7),
    ("2026-12-14", "shadow", "ignored", "g2_forwarded", 1),
    ("2026-12-15", "shadow", "recognized", "m3_phone", 2),
    ("2026-12-15", "shadow", "retained", "d_followup", 1),
    ("2026-12-15", "shadow", "ignored", "g3_url", 2),
    ("2026-12-15", "shadow", "closed", "switch_off", 1),
    ("2026-12-15", "live", "recognized", "m2_phone", 3),
    ("2026-12-15", "live", "retained", "a_mention", 2),
    ("2026-12-15", "live", "reply", "text_sent", 1),
    ("2026-12-15", "live", "reply", "text_capped", 1),
]


class HkEtatFiltreTests(unittest.TestCase):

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

    def groupe(self, db=None):
        result = subprocess.run(
            [sys.executable, "-B", str(HK_ETAT), "--db", str(db or self.db)],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        return result.stdout.split("=== Groupe", 1)[1].split("Lecture seule", 1)[0]

    def test_compteurs_du_filtre_par_motif_et_par_jour(self):
        self.insert(ROWS)
        before = fingerprint(self.db)
        groupe = self.groupe()

        self.assertEqual(fingerprint(self.db), before)  # lecture seule

        shadow = groupe.split("Mode shadow", 1)[1].split("Mode live", 1)[0]
        live = groupe.split("Mode live", 1)[1]

        self.assertIn("filtre : retenus 9, ignorés 10", shadow)
        self.assertIn("retenu : mot du ménage 6", shadow)
        self.assertIn("retenu : « fait » avec une tâche ou un signal ouvert 2", shadow)
        self.assertIn("retenu : suite d'un message retenu 1", shadow)
        self.assertIn("ignoré : rien à voir avec le ménage 7", shadow)
        self.assertIn("ignoré : message transféré 1", shadow)
        self.assertIn("ignoré : lien 2", shadow)
        self.assertIn("live fermé : interrupteur group.gate éteint 1", shadow)
        self.assertIn("2026-12-14 : retenus 8, ignorés 8", shadow)
        self.assertIn("2026-12-15 : retenus 1, ignorés 2", shadow)

        self.assertIn("filtre : retenus 2, ignorés 0", live)
        self.assertIn("retenu : bot mentionné 2", live)
        self.assertIn("réponse : réponse texte envoyée 1", live)
        self.assertIn("réponse : réponse texte plafonnée 1", live)

    def test_les_compteurs_d_auteurs_ne_changent_pas(self):
        self.insert(ROWS)
        shadow = self.groupe().split("Mode shadow", 1)[1].split("Mode live", 1)[0]

        # Seuls « recognized » et « unrecognized » comptent comme auteurs.
        self.assertIn("auteurs reconnus 11, inconnus ou refusés 1", shadow)
        self.assertRegex(shadow, r"Alex\s+5 \(numéro 5\)")
        self.assertRegex(shadow, r"Bruno\s+4 \(numéro 4\)")
        self.assertRegex(shadow, r"Chris\s+2 \(numéro 2\)")
        self.assertIn("2026-12-14 : reconnus 9, inconnus ou refusés 1", shadow)
        self.assertNotIn("refusé : mot du ménage", shadow)
        self.assertNotIn("refusé : rien à voir", shadow)

    def test_sans_ligne_de_filtre(self):
        self.insert([("2026-12-14", "shadow", "recognized", "m1_phone", 1)])

        self.assertIn("filtre : aucun message compté", self.groupe())

    def test_motif_inattendu_sans_exception_et_aucun_numero(self):
        self.insert([("2026-12-14", "shadow", "ignored", "g9_nouveau", 2)])
        groupe = self.groupe()

        self.assertIn("ignoré : g9_nouveau 2", groupe)
        self.assertNotRegex(groupe, r"\d{6,}|@s\.whatsapp|@lid|\*{4}")

    def test_configuration_marquee_proposition_a_valider(self):
        config = json.loads(GATE_CONFIG.read_text(encoding="utf-8"))

        self.assertEqual(config["statut"], "proposition à valider")
        self.assertNotIn("cuisine", [m.lower() for m in config["g4"]["lexicon"]])
        self.assertEqual(config["g3"]["max_chars"], 500)
        self.assertEqual(config["g5"]["per_author_per_hour"], 20)
        self.assertEqual(config["g5"]["per_group_per_hour"], 60)

    @unittest.skipUnless((ROOT / "data" / "housekeeper.sqlite").is_file(), "pas de base locale")
    def test_copie_de_la_vraie_base(self):
        before = fingerprint(REAL_DB)

        with tempfile.TemporaryDirectory() as tmp:
            copy = snapshot_real_db(tmp)
            subprocess.run(
                [sys.executable, "-B", str(ADMIN), "--db", str(copy), "migrate", "--apply"],
                cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60, check=True,
            )
            conn = sqlite3.connect(copy)
            # La vraie base accumule de vrais compteurs en shadow : on les vide dans la copie.
            conn.execute("DELETE FROM hk_group_gate_stats")
            conn.executemany(STATS_INSERT, ROWS[:1] + ROWS[3:7])
            conn.commit()
            conn.close()

            groupe = self.groupe(copy)

            self.assertIn("filtre : retenus 8, ignorés 8", groupe)
            self.assertNotRegex(groupe, r"\d{9,}")

        self.assertEqual(fingerprint(REAL_DB), before)

    def test_pas_d_envoi_whatsapp(self):
        source = HK_ETAT.read_text(encoding="utf-8")

        self.assertFalse(re.search(r"sendMessage|baileys|whatsapp-session", source, re.I))


if __name__ == "__main__":
    unittest.main()
