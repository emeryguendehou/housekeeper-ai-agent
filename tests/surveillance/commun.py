#!/usr/bin/env python3
"""Aides communes des tests de la surveillance (scripts/surveillance)."""

import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "surveillance"

if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import moteur  # noqa: E402
import simulation  # noqa: E402
from simulation import Banc, FauxCanaux  # noqa: E402

DEBUT = datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)  # 11 h, heure de Paris

# Numéros et identifiants : ce qui ne doit jamais apparaître dans une sortie.
RE_NUMERO = re.compile(r"\+\d[\d .-]{7,}\d|\d{10,}|@s\.whatsapp\.net|@g\.us")


def banc_sain(distants=("email",), debut=DEBUT):
    """Banc dont tous les contrôles sont ok : agent et scheduler en marche,
    WhatsApp connecté, journée et préparation du jour passées, base de copie vide."""
    banc = Banc(debut=debut, distants=distants)
    simulation._preparer_commun(banc)
    banc.creer_base()
    return banc


def scheduler_a_jour(banc):
    """Écrit les lignes du scheduler pour le jour courant (heure de Paris),
    comme le ferait le scheduler réel, pour les scénarios qui durent plusieurs jours."""
    noms = banc.config["conteneurs"]
    jour = banc.maintenant.astimezone(simulation.PARIS).date().isoformat()
    marque = banc.dossier_docker / f".jour-{jour}"
    if marque.exists():
        return
    marque.write_text("", encoding="utf-8")
    banc.ligne(noms["scheduler"], banc.maintenant - timedelta(seconds=1),
               f"INFO | Journée {jour} traitée. Mode=apply.")
    banc.ligne(noms["scheduler"], banc.maintenant - timedelta(seconds=1),
               f"INFO | Messages du {jour} préparés. Mode=apply. Aucun envoi.")


def passer(banc, minutes=5):
    """Avance l'horloge, met le scheduler à jour pour le jour atteint, puis passe."""
    banc.avancer(minutes=minutes)
    scheduler_a_jour(banc)
    return banc.passage(0)


def envois(banc):
    return banc.canaux.envois


def toute_la_sortie(dossier):
    """Contenu de tous les fichiers d'un dossier, pour y chercher des secrets."""
    texte = ""
    for chemin in Path(dossier).rglob("*"):
        if chemin.is_file():
            texte += chemin.read_text(encoding="utf-8", errors="replace") + "\n"
    return texte


__all__ = [
    "ROOT", "SCRIPTS", "DEBUT", "RE_NUMERO", "Banc", "FauxCanaux", "banc_sain",
    "scheduler_a_jour", "passer", "envois", "toute_la_sortie", "moteur", "simulation",
]
