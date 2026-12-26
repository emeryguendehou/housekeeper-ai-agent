"""E01 story 1.2 : les constantes et répartitions de référence du nouveau calcul
des tours viennent de l'ancien moteur. Le fichier de référence doit être à jour,
et regles/base.yaml ne doit citer aucun prénom ni numéro."""

import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FICHIERS_REGLES = [
    ROOT / "regles" / "base.yaml",
    ROOT / "config" / "regles-foyer.yaml",
]


class ReglesParite(unittest.TestCase):
    def test_fixture_a_jour(self):
        resultat = subprocess.run(
            [sys.executable, "-B", str(ROOT / "tests" / "make_regles_parite.py"), "--verifier"],
            capture_output=True, text=True,
        )

        self.assertEqual(resultat.returncode, 0, resultat.stdout + resultat.stderr)

    def test_aucun_prenom_ni_numero_dans_les_regles(self):
        for fichier in FICHIERS_REGLES:
            texte = fichier.read_text(encoding="utf-8")

            for prenom in ("Alex", "Bruno", "Chris"):
                self.assertNotIn(prenom, texte, fichier.name)

            sans_dates = re.sub(r"\d{4}-\d{2}-\d{2}", " ", texte)

            self.assertIsNone(re.search(r"\d{8,}", sans_dates), fichier.name)
            self.assertNotIn("@s.whatsapp.net", texte, fichier.name)


if __name__ == "__main__":
    unittest.main()
