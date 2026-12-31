#!/usr/bin/env python3
"""
Jours de silence des fêtes (E02 story 2.2, S1) : jumeau Python de
app/src/joursSilence.js, vérifié par tests/fixtures/jours_silence_cases.json.

Les jours de fête font taire les messages spontanés de l'agent ; les réponses
aux messages reçus, les ✅ et les boutons ne sont pas touchés.

Le silence s'applique seulement si DEUX conditions sont réunies :
 1. la fonction « silence_fetes » est allumée (ancien nom d'interrupteur
    messages.silence_fetes, lu par fonctions.load_switches) ; aucune ligne en
    base veut dire éteinte ;
 2. le dernier instantané valide des règles (rg_snapshots, du plus récent au
    plus ancien, comme app/src/tours/instantane.js) contient la liste
    messages.silence, valeur datée selon app/src/tours/valeurs.js.
Sinon rien ne change : table, ligne ou clé absente, liste illisible, aucun
silence (avec un avertissement quand la fonction est allumée).

Python ne lit jamais le YAML des règles (seul Node le lit) : il passe par
rg_snapshots, que l'agent remplit toutes les 5 minutes.

Ce n'est pas la liste « fetes » : elle avance les échéances du grand ménage,
celle-ci fait seulement taire les messages spontanés (l'échéance du 31/12 ne
bouge pas).

Les fonctions pures prennent la liste des jours de silence (frozenset de date)
en premier argument. Lecture seule, ne lève jamais.
"""

import json
import re
import sys

from datetime import date, timedelta
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402


FONCTION_SILENCE = "silence_fetes"
INTERRUPTEUR_SILENCE = "messages.silence_fetes"
MOTIF_SILENCE = "jour_de_fete"

FOYER = 1
JOUR_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
# Garde-fou des boucles : une liste de silence est courte, jamais plus d'une
# année de jours (même valeur que le jumeau Node).
GARDE = 400

AUCUN = frozenset()


# ============================================================
# Valeurs datées (jumeau de app/src/tours/valeurs.js)
# ============================================================

def _entrees(regle):
    if regle is None:
        return []

    liste = regle if isinstance(regle, list) else [regle]
    gardees = [
        e for e in liste if isinstance(e, dict) and "valeur" in e
    ]

    # Tri stable par date d'effet (l'ordre d'origine départage deux dates
    # égales).
    return sorted(
        gardees,
        key=lambda e: e["depuis"] if isinstance(e.get("depuis"), str) else "",
    )


def valeur_au(regle, jour):
    """Valeur de l'entrée la plus récente dont la date d'effet est au plus
    `jour` (texte AAAA-MM-JJ) ; None si la règle n'existe pas encore."""

    retenue = None
    trouvee = False

    for entree in _entrees(regle):
        depuis = entree.get("depuis")

        if isinstance(depuis, str) and depuis <= jour:
            retenue, trouvee = entree, True

    return retenue["valeur"] if trouvee else None


# ============================================================
# Fonctions pures
# ============================================================

def jour_reel(texte):
    """Date réelle AAAA-MM-JJ (le motif seul laisse passer un 31 février) :
    la date, ou None."""

    if not isinstance(texte, str) or not JOUR_RE.fullmatch(texte):
        return None

    try:
        return date.fromisoformat(texte)
    except ValueError:
        return None


def normaliser(liste):
    """Jours d'une liste : dates réelles seulement, sans doublon. Autre chose
    qu'une liste : aucun silence."""

    if not isinstance(liste, list):
        return AUCUN

    return frozenset(
        jour for jour in (jour_reel(texte) for texte in liste)
        if jour is not None
    )


def silence_des_regles(regles, jour):
    """Jours de silence d'un instantané de règles, valeur en vigueur au jour
    donné (date). Clé absente : aucun silence."""

    try:
        messages = regles.get("messages") if isinstance(regles, dict) else None
        regle = messages.get("silence") if isinstance(messages, dict) else None

        return normaliser(valeur_au(regle, jour.isoformat()))
    except (AttributeError, TypeError, ValueError):
        return AUCUN


def est_silencieux(silence, jour):
    return bool(silence) and jour in silence


def prochain_jour_parlant(silence, jour):
    """Premier jour parlant à partir du jour (le jour lui-même s'il parle)."""

    courant = jour

    for _ in range(GARDE):
        if not est_silencieux(silence, courant):
            break

        courant += timedelta(days=1)

    return courant


def dernier_jour_parlant(silence, jour, borne):
    """Dernier jour parlant au plus égal au jour et strictement après la
    borne ; None s'il n'y en a pas."""

    courant = jour

    for _ in range(GARDE):
        if courant <= borne:
            break

        if not est_silencieux(silence, courant):
            return courant

        courant -= timedelta(days=1)

    return None


def fin_de_marge(silence, jour, marge):
    """Dernier jour d'une marge de `marge` jours commençant après le jour : la
    marge saute les jours de silence, donc elle finit toujours un jour
    parlant. Marge nulle : le jour lui-même, ou le jour parlant suivant s'il
    est en silence."""

    fin = jour
    comptes = 0

    for _ in range(GARDE):
        if comptes >= marge:
            break

        fin += timedelta(days=1)

        if not est_silencieux(silence, fin):
            comptes += 1

    return prochain_jour_parlant(silence, fin)


def premier_jour_rate_aspirateur(silence, jour_prevu, marge):
    """Premier jour où un tour d'aspirateur prévu ce jour-là est compté raté :
    le lendemain de la fin de la marge, jamais un jour de silence. Sans
    silence, la marge est calendaire (jour prévu + marge + 1)."""

    if not silence:
        return jour_prevu + timedelta(days=marge + 1)

    return prochain_jour_parlant(
        silence,
        fin_de_marge(silence, jour_prevu, marge) + timedelta(days=1),
    )


# ============================================================
# Lecture (base de données)
# ============================================================

def _table_existe(db, nom):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (nom,),
    ).fetchone() is not None


def silence_allume(db, config_path=None):
    """Première condition : la fonction est allumée. Ne lève jamais."""

    try:
        return fonctions.load_switches(db, config_path).get(
            INTERRUPTEUR_SILENCE
        ) is True
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return False


def regles_du_silence(db, jour):
    """
    Lecture du dernier instantané des règles, SANS tenir compte de la
    fonction : {"jours": frozenset de date, "valide_le": texte ou None,
    "avertissement": texte ou None}. Sert à l'affichage (scripts/hk_etat.py) ;
    le silence réel passe par etat(). Ne lève jamais.
    """

    resultat = {"jours": AUCUN, "valide_le": None, "avertissement": None}

    try:
        if not _table_existe(db, "rg_snapshots"):
            resultat["avertissement"] = (
                "Jours de fête : table rg_snapshots absente, aucun silence."
            )
            return resultat

        ligne = db.execute(
            "SELECT regles_json, valide_le FROM rg_snapshots"
            " WHERE foyer_id = ? ORDER BY valide_le DESC, id DESC LIMIT 1",
            (FOYER,),
        ).fetchone()

        if ligne is None:
            resultat["avertissement"] = (
                "Jours de fête : aucun instantané des règles, aucun silence."
            )
            return resultat

        resultat["valide_le"] = ligne[1]
        regles = json.loads(ligne[0])
        messages = regles.get("messages") if isinstance(regles, dict) else None

        if not isinstance(messages, dict) or "silence" not in messages:
            resultat["avertissement"] = (
                "Jours de fête : les règles ne listent aucun jour de "
                "silence (messages.silence), aucun silence."
            )
            return resultat

        resultat["jours"] = silence_des_regles(regles, jour)
    except Exception:  # noqa: BLE001 - jamais d'arrêt pour le silence
        resultat["jours"] = AUCUN
        resultat["avertissement"] = (
            "Jours de fête : règles illisibles, aucun silence."
        )

    return resultat


def etat(db, jour, config_path=None):
    """
    {"allume": bool, "jours": frozenset de date, "avertissement": texte ou
    None}. Jours vide sauf si les deux conditions sont réunies. Un
    avertissement n'existe que fonction allumée et règles inutilisables. Ne
    lève jamais.
    """

    resultat = {"allume": False, "jours": AUCUN, "avertissement": None}

    try:
        if not silence_allume(db, config_path):
            return resultat

        resultat["allume"] = True
        lues = regles_du_silence(db, jour)
        resultat["jours"] = lues["jours"]
        resultat["avertissement"] = lues["avertissement"]

        # Fêtes répétées chaque année (E05 story 5.2, fonction
        # regles_source_unique) : ajoutées aux jours de silence.
        import regles_foyer

        regles = regles_foyer.regles_en_service(db)

        if regles:
            annuelles = regles_foyer.fetes_annuelles(regles, jour)

            if annuelles:
                resultat["jours"] = frozenset(resultat["jours"]) | annuelles
    except Exception:  # noqa: BLE001 - jamais d'arrêt pour le silence
        resultat["jours"] = AUCUN
        resultat["avertissement"] = (
            "Jours de fête : règles illisibles, aucun silence."
        )

    return resultat


def lire(db, jour, config_path=None):
    """Jours de silence en vigueur au jour donné (date) : vide sauf si les
    deux conditions sont réunies. Ne lève jamais."""

    return etat(db, jour, config_path)["jours"]


def jour_de_silence(db, jour, config_path=None):
    return est_silencieux(lire(db, jour, config_path), jour)
