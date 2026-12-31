#!/usr/bin/env python3
"""Projet factice pour les tests de la sauvegarde : base en WAL, session
inventée, dépôt Git, deux destinations. Rien ne touche le vrai projet."""

import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "sauvegarde"
for dossier in (SCRIPTS, ROOT / "scripts" / "surveillance"):
    if str(dossier) not in sys.path:
        sys.path.insert(0, str(dossier))

import hk_sauvegarde  # noqa: E402
import relais  # noqa: E402

PARIS = ZoneInfo("Europe/Paris")
SENTINELLE = "33700000000-SENTINELLE"  # nom de fichier de session, jamais affichable


def paris(jour, heure=4, minute=5, mois=12, annee=2026):
    return datetime(annee, mois, jour, heure, minute, tzinfo=PARIS).astimezone(timezone.utc)


class Projet:
    def __init__(self, **reglages):
        self.tmp = Path(tempfile.mkdtemp(prefix="hk-sauvegarde-test-"))
        self.racine = self.tmp / "projet"
        self.copie = self.tmp / "disque_c"
        self.racine.mkdir()
        self.copie.mkdir()
        self.local = self.racine / "backups" / "auto"
        self.config = {
            "version": 1, "actif": True, "heure_debut": "04:00",
            "fenetres_interdites": [["09:40", "10:30"]], "conserver": 14,
            "dossier_local": "backups/auto",
            "copies": [{"nom": "disque_c", "dossier": str(self.copie)}],
            "chiffrement": {"phrase_fichier": None},
            "fichiers_en_plus": ["stt/lexicon_fr.txt"],
            "relais": False, "relais_silence_minutes": 30,
            "relais_compose": ["compose.yaml", "compose.scheduler.yaml"],
        }
        self.config.update(reglages)

        self._ecrire("config/foyer.json", '{"a": 1}')
        self._ecrire("regles/base.yaml", "version: 1\n")
        self._ecrire("schema/x.sql", "CREATE TABLE x (a);\n")
        self._ecrire("compose.yaml", "services: {}\n")
        self._ecrire("compose.scheduler.yaml", "services: {}\n")
        self._ecrire("engine/code.py", "print('code')\n")
        self._ecrire(".gitignore", "/data/\n/backups/\n/secrets/\n.env\n/stt/lexicon_fr.txt\n")
        self._ecrire(".env", "FACTICE=1\n", 0o600)
        self._ecrire("secrets/cle", "cle-factice\n", 0o600)
        self._ecrire("stt/lexicon_fr.txt", "mot\n")
        self.session = self.racine / "data" / "whatsapp-session"
        self._ecrire("data/whatsapp-session/creds.json", '{"me": {"id": "factice"}}', 0o600)
        self._ecrire(f"data/whatsapp-session/session-{SENTINELLE}.json", '{"v": 1}', 0o600)

        self.base = self.racine / "data" / "housekeeper.sqlite"
        self.ecrivain = sqlite3.connect(self.base, timeout=30, check_same_thread=False)
        self.ecrivain.execute("PRAGMA journal_mode = WAL")
        self.ecrivain.execute("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT)")
        self.ecrivain.execute("CREATE TABLE paires (n INTEGER, texte TEXT)")
        self.ecrivain.execute("INSERT INTO members (name) VALUES ('Alpha')")
        self.ecrivain.commit()

        self.git("init", "--quiet")
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "projet factice")

    def _ecrire(self, relatif, texte, mode=0o644):
        chemin = self.racine / relatif
        chemin.parent.mkdir(parents=True, exist_ok=True)
        chemin.write_text(texte, encoding="utf-8")
        chemin.chmod(mode)
        return chemin

    def git(self, *arguments):
        return subprocess.run(
            ["git", "-C", str(self.racine), "-c", "user.name=essai", "-c", "user.email=essai@exemple.test",
             *arguments],
            check=True, capture_output=True, text=True,
        ).stdout

    def sauvegarder(self, maintenant, forcer=False):
        return hk_sauvegarde.sauvegarder(self.racine, self.config, maintenant, forcer)

    def etat(self):
        return json.loads((self.local / "etat.json").read_text(encoding="utf-8"))

    def noms(self, dossier=None):
        return [a.name for a in hk_sauvegarde.archives(dossier or self.local)]

    def restes(self, dossier=None):
        return sorted(
            p.name for p in Path(dossier or self.local).iterdir()
            if p.name.startswith((".partiel", ".travail", ".dechiffrement"))
        )

    def fermer(self):
        self.ecrivain.close()
        shutil.rmtree(self.tmp, ignore_errors=True)
