#!/usr/bin/env python3
"""
E06 story 6.6 : répétition d'un foyer de quatre inventé.

Dans un dossier temporaire neuf : copie du dépôt public, mise à jour avec le code de ce dépôt (ce que la publication
fera), installation par scripts/installer_foyer.py, départ sur le nouveau moteur, puis huit cycles avec une arrivée
et un départ (app/test/e2e/foyerQuatre.e2e.js), WhatsApp simulé, chaque jour rejoué.

  python3 -B tests/e2e_foyer_quatre.py

Rien n'est écrit dans ce dépôt ni dans sa base. Les conteneurs sont jetables, sans réseau. Le dossier temporaire est
gardé, son chemin est affiché à la fin.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "publication" / "housekeeper-ai-agent"
IMAGE = "housekeeper-ai-agent-ai-agent"
JOUR = "2027-01-05"
IGNORES = shutil.ignore_patterns("__pycache__", "*.pyc", "data", "secrets", ".env", ".git", "node_modules")
# Ce que la publication remplacera dans le dépôt public.
A_JOUR = [
    "app/src", "app/tools", "app/test", "engine", "schema", "regles", "scripts/installer_foyer.py",
    "config/fonctions.json", "config/tours_lecture.sql"
]
FONCTIONS = [
    "declarations", "absences", "accord", "effacement_complet", "regles_source_unique", "accueil_foyer",
    "arrivees_departs"
]


def lancer(commande, dossier, libelle):
    resultat = subprocess.run(commande, cwd=dossier, capture_output=True, text=True, timeout=900)

    if resultat.returncode:
        print(resultat.stdout[-4000:], file=sys.stderr)
        print(resultat.stderr[-4000:], file=sys.stderr)
        raise SystemExit(f"Échec à l'étape « {libelle} ».")

    return resultat.stdout


def copier(temporaire):
    foyer = temporaire / "foyer"
    shutil.copytree(PUBLIC, foyer, ignore=IGNORES)

    for relatif in A_JOUR:
        source, cible = ROOT / relatif, foyer / relatif

        if source.is_dir():
            shutil.copytree(source, cible, ignore=IGNORES, dirs_exist_ok=True)
        else:
            cible.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, cible)

    if not (foyer / "engine/schema.sql").is_file():
        raise SystemExit("engine/schema.sql absent de la copie publique.")

    return foyer


def brancher(foyer):
    """
    Le branchement dans un fichier d'un autre développeur, appliqué ici à la copie tant qu'il n'est pas dans le dépôt.
    """

    entretien = foyer / "app/src/tours/entretien.js"
    texte = entretien.read_text(encoding="utf-8")

    if "accueilEnCours" not in texte:
        signature = "function geler(db, "
        assert texte.count(signature) == 1, "branchement entretien.js introuvable"
        corps = texte.index("{\n", texte.index(")", texte.index(signature))) + 2
        texte = texte[:corps] + "  if (accueilEnCours(db)) return { ecrits: [], alertes: [] };\n\n" + texte[corps:]
        texte = "import { accueilEnCours } from '../accueilFoyer.js';\n" + texte
        entretien.write_text(texte, encoding="utf-8")
        print("Branchement ajouté à la copie : tours/entretien.js (pas de répartition avant la date confirmée).",
              file=sys.stderr)


def conteneur(foyer, nom, commande, ecriture=False):
    base = ["docker", "run", "--rm", "--pull", "never", "--network", "none",
            "--name", f"hk-repetition-{nom}-{os.getpid()}", "--user", f"{os.getuid()}:{os.getgid()}",
            "-e", "TZ=Europe/Paris", "-e", "HOUSEKEEPER_REGLES_DIR=/app/regles",
            "-e", "HOUSEKEEPER_REGLES_FOYER=/app/config/regles-foyer.yaml",
            "-e", "HOUSEKEEPER_OBLIGATIONS_FILE=/app/config/obligations.json"]

    for source in ("app/src", "app/tools", "app/test", "config", "regles", "schema"):
        cible = "/app/" + source.split("/")[-1]
        base += ["-v", f"{foyer / source}:{cible}:ro"]

    base += ["-v", f"{foyer / 'data'}:/app/data{'' if ecriture else ':ro'}", "-w", "/app", IMAGE]

    return base + commande


def main():
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    temporaire = Path(tempfile.mkdtemp(prefix="hk-foyer-quatre-"))
    foyer = copier(temporaire)
    brancher(foyer)

    reponses = temporaire / "reponses.json"
    reponses.write_text(json.dumps({
        "membres": [{"nom": nom, "numero": f"+3360000000{rang}"}
                    for rang, nom in enumerate(["Alex", "Bruno", "Chloé", "Dana"], 1)],
        "administratrice": "Alex", "numero_agent_dedie": "oui", "premier_grand_menage": "2027-01-17",
        "donnees_au_depart": "effacées"
    }, ensure_ascii=False), encoding="utf-8")

    python = [sys.executable, "-B"]
    lancer(python + ["scripts/installer_foyer.py", "--reponses", str(reponses), "--sans-docker", "--jour", JOUR],
           foyer, "installation")
    lancer(conteneur(foyer, "bascule", [
        "node", "tools/bascule.js", "appliquer", "--db", "/app/data/housekeeper.sqlite",
        "--ancien", "/app/data/installation-ancien.json", "--jour", JOUR, "--vraie-base"
    ], ecriture=True), foyer, "départ sur le nouveau moteur")

    for fonction in FONCTIONS:
        lancer(python + ["engine/fonctions_admin.py", "--db", "data/housekeeper.sqlite", "set", fonction, "on",
                         "--apply"], foyer, f"fonction {fonction}")

    sortie = lancer(conteneur(foyer, "essai", ["node", "--no-warnings", "test/e2e/foyerQuatre.e2e.js"],
                              ecriture=True), foyer, "répétition")
    print(sortie)
    print(f"Dossier gardé : {temporaire}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
