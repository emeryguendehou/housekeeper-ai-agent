#!/usr/bin/env python3
"""
P8 : transfert de la clé Gemini de .env vers le secret Docker. Racine
temporaire, clé fictive, aucune sortie ne doit la contenir. Aucun accès à la
vraie .env ni à Docker (--no-docker).

    python3 -B -m unittest discover -s tests -p 'test_gemini_secret.py' -v
"""

import json
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "gemini_secret.py"
FAKE = "AQ.cle-fictive_0123456789ABCDEFGHIJ"


class GeminiSecretTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.env = self.root / ".env"
        self.secret = self.root / "secrets" / "gemini_api_key"
        self.env.write_text(
            f"# commentaire\nTZ=Europe/Paris\nGEMINI_API_KEY={FAKE}\nSCHEDULER_APPLY=true\n",
            encoding="utf-8")
        self.env.chmod(0o600)
        (self.root / "compose.yaml").write_text("GEMINI_API_KEY_FILE\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, command, ok=True):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), command, "--root", str(self.root), "--no-docker"],
            capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL,
        )
        output = result.stdout + result.stderr
        self.assertNotIn(FAKE, output)
        self.assertNotIn("cle-fictive", output)
        self.assertEqual(result.returncode == 0, ok, msg=output)

        return json.loads(result.stdout) if ok else result.stderr

    def test_copier_puis_retirer_puis_remettre(self):
        before = self.env.read_text(encoding="utf-8")
        self.run_script("copier")

        self.assertEqual(self.secret.read_text(encoding="utf-8"), FAKE)
        self.assertEqual(self.secret.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.secret.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.env.read_text(encoding="utf-8"), before)
        self.assertEqual(self.run_script("copier")["fait"], "déjà copiée")

        removed = self.run_script("retirer")
        text = self.env.read_text(encoding="utf-8")

        self.assertNotIn("GEMINI_API_KEY", text)
        self.assertIn("TZ=Europe/Paris\nSCHEDULER_APPLY=true\n", text)
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        saved = self.root / removed["copie_d_avant"]
        self.assertEqual(saved.read_text(encoding="utf-8"), before)
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
        self.assertEqual(saved.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.run_script("retirer")["fait"], "déjà retirée de .env")

        self.run_script("remettre")
        self.assertIn(f"GEMINI_API_KEY={FAKE}\n", self.env.read_text(encoding="utf-8"))
        self.assertEqual(self.run_script("remettre")["fait"], "GEMINI_API_KEY déjà présente dans .env")
        self.assertTrue(self.run_script("etat")["identiques"])

    def test_retirer_refuse_sans_secret_ou_avec_une_autre_cle(self):
        before = self.env.read_text(encoding="utf-8")
        self.assertIn("Secret absent", self.run_script("retirer", ok=False))

        self.run_script("copier")
        self.secret.write_text("autre-cle-012345678901234567", encoding="utf-8")

        self.assertIn("pas la même clé", self.run_script("retirer", ok=False))
        self.assertIn("autre valeur", self.run_script("copier", ok=False))
        self.assertEqual(self.env.read_text(encoding="utf-8"), before)

    def test_guillemets_et_valeur_invalide(self):
        self.env.write_text(f'GEMINI_API_KEY="{FAKE}"\n', encoding="utf-8")
        self.run_script("copier")
        self.assertEqual(self.secret.read_text(encoding="utf-8"), FAKE)

        self.secret.unlink()
        self.env.write_text("GEMINI_API_KEY=trop court\n", encoding="utf-8")
        self.assertIn("ne ressemble pas", self.run_script("copier", ok=False))
        self.assertFalse(self.secret.exists())

    def test_remplacer_exige_un_terminal(self):
        self.assertIn("à la main", self.run_script("remplacer", ok=False))


if __name__ == "__main__":
    unittest.main()
