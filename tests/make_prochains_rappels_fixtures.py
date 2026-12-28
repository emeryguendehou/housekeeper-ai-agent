#!/usr/bin/env python3
"""
Génère la fixture partagée de « mes prochains rappels » (E03 étape B) :
  tests/fixtures/prochains_rappels_cases.json
    - une base fictive (cycle du 27/12, remplacement d'un jour de volets) ;
    - pour chaque membre, les rappels privés des aperçus du moteur Python du
      28/12 au 04/01 (grand ménage, volets, textiles : jour, sujet, heure de départ).
La suite JS (e03ProchainsRappels.test.js) rejoue le calcul de l'agent sur la même
base ; la suite Python (test_prochains_rappels.py) compare ce fichier à sa
régénération. Aucune donnée réelle, aucune vraie base.

Usage, depuis le dépôt :
  python3 -B tests/make_prochains_rappels_fixtures.py
"""

import sys

from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_prochains_rappels  # noqa: E402

if __name__ == "__main__":
    test_prochains_rappels.ecrire()
    print("tests/fixtures/prochains_rappels_cases.json écrit.")
