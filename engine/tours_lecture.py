#!/usr/bin/env python3
"""
Housekeeper AI Agent — Lecture des tours après la bascule (E01, story 1.3).

Même logique que app/src/tours/lecture.js : un seul interrupteur, la ligne de
tr_bascule. Sans cette ligne (ou avec active = 0), rien ne change : les
lecteurs lisent les anciennes tables. Avec elle, chaque connexion crée, dans sa
base TEMPORAIRE, des vues qui portent le nom des anciennes tables de tours
(tm_tasks, tm_events, ob_events, ob_event_voids, ob_calendar_overrides,
hk_completion_reversals, tg_cycle_overrides) et en gardent les colonnes, mais
lisent tr_cycles, tr_tours et tr_evenements. Le fichier SQL est partagé avec
l'agent Node (config/tours_lecture.sql) : les deux processus voient les mêmes
lignes.

Les anciennes tables ne sont jamais modifiées. Une vue ne peut pas être
écrite : une écriture oubliée dans une ancienne table échoue au lieu de
diverger. Les anciens écrivains de tours refusent donc d'agir après la
bascule (voir refus_apres_bascule).

Aucune écriture dans la base, aucun envoi WhatsApp.
"""

import os
import re
import sqlite3

from pathlib import Path


FOYER = 1

VUES = (
    "tm_tasks",
    "tm_events",
    "ob_events",
    "ob_event_voids",
    "ob_calendar_overrides",
    "hk_completion_reversals",
    "tg_cycle_overrides",
)

MESSAGE_REFUS = (
    "Refusé, la bascule des tours est faite : cette commande écrivait les "
    "tours dans l'ancien système ; les tours s'écrivent désormais par le "
    "nouveau moteur (app/tools/toursAdmin.js)."
)


class BasculeFaite(ValueError):
    """Commande d'écriture des tours refusée parce que la bascule est faite."""


def fichier_lecture():
    """config/tours_lecture.sql, ou HOUSEKEEPER_TOURS_LECTURE s'il est défini."""

    valeur = os.environ.get("HOUSEKEEPER_TOURS_LECTURE")

    if valeur:
        return Path(valeur)

    return Path(__file__).resolve().parent.parent / "config" / "tours_lecture.sql"


def _inactif():
    return {"actif": False, "jour": None, "faite_le": None}


def etat_bascule(db):
    """
    {actif, jour, faite_le}. Table absente, ligne absente ou active = 0 :
    actif vaut False. Ne lève jamais d'exception.
    """

    try:
        table = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tr_bascule'"
        ).fetchone()

        if table is None:
            return _inactif()

        ligne = db.execute(
            "SELECT jour, faite_le, active FROM tr_bascule WHERE foyer_id = ?",
            (FOYER,),
        ).fetchone()

    except sqlite3.Error:
        return _inactif()

    if ligne is None:
        return _inactif()

    return {
        "actif": ligne[2] == 1,
        "jour": ligne[0],
        "faite_le": ligne[1],
    }


def bascule_active(db):
    """Vrai si la ligne de tr_bascule est active. Ne rebranche rien."""

    return etat_bascule(db)["actif"]


def instructions_lecture(texte):
    """Découpe le fichier SQL : séparateur = ligne « -- fin » seule."""

    blocs = re.split(r"^-- fin[ \t\r]*$", texte, flags=re.MULTILINE)

    return [bloc.strip() for bloc in blocs if bloc.strip()]


def vues_presentes(db):
    return db.execute(
        "SELECT 1 FROM sqlite_temp_master WHERE type = 'view' AND name = 'tm_tasks'"
    ).fetchone() is not None


def rebrancher(db, fichier=None):
    """
    Crée, sur cette connexion, les vues de lecture. Retourne False sans rien
    faire quand la bascule n'est pas active, True quand les vues sont en place
    (déjà là ou créées). Peut être rappelée.

    Quand la bascule est active et que le fichier SQL manque, l'erreur est
    levée : lire l'ancien système en silence après la bascule serait pire.
    """

    if not etat_bascule(db)["actif"]:
        return False

    if vues_presentes(db):
        return True

    chemin = Path(fichier) if fichier else fichier_lecture()
    texte = chemin.read_text(encoding="utf-8")

    # Une instruction à la fois : jamais executescript, qui validerait la
    # transaction en cours de l'appelant.
    for instruction in instructions_lecture(texte):
        db.execute(instruction)

    return True


def debrancher(db):
    """Retire les vues de cette connexion (tests, retour arrière local)."""

    for nom in VUES:
        db.execute(f"DROP VIEW IF EXISTS temp.{nom}")


ANCIEN_NOM = {"aspirateur": "vacuum_regular", "textiles": "laundry"}


def tours_du_moteur(db):
    """
    Après la bascule, les lecteurs désignent le titulaire que le moteur a écrit
    dans tr_tours (aspirateur d'entretien, textiles) au lieu de le recalculer
    avec l'ancienne logique : {"vacuum_regular": [...], "laundry": [...]},
    chaque tour {"jour", "titulaire", "etat", "origine"} par jour croissant (hors annulés,
    hors déclarations hors plan). None quand la bascule n'est pas active (les
    anciens lecteurs gardent leur calcul). Lecture seule.
    """

    if not etat_bascule(db)["actif"]:
        return None

    lignes = db.execute(
        """
        SELECT t.tache, t.jour, t.etat, m.name, t.origine
        FROM tr_tours AS t JOIN members AS m ON m.id = t.titulaire_id
        WHERE t.foyer_id = ? AND t.genre = 'quotidien'
          AND t.tache IN ('aspirateur', 'textiles')
          AND t.origine IN ('moteur', 'import') AND t.etat != 'annulé'
        ORDER BY t.jour, t.id
        """,
        (FOYER,),
    ).fetchall()
    moteur = {"vacuum_regular": [], "laundry": []}

    for tache, jour, etat, nom, origine in lignes:
        moteur[ANCIEN_NOM[tache]].append(
            {"jour": jour, "titulaire": nom, "etat": etat, "origine": origine}
        )

    return moteur


def refus_apres_bascule(db, commande=None):
    """
    None tant que la bascule n'est pas faite ; sinon le message de refus d'une
    commande qui écrirait les tours dans l'ancien système. commande : nom de la
    commande refusée (information pour l'appelant, le texte reste le même).
    """

    if etat_bascule(db)["actif"]:
        return MESSAGE_REFUS

    return None


def bascule_faite_pour(chemin):
    """
    Vrai si la base à ce chemin porte une bascule active. Ouvre une connexion
    en lecture seule, brève ; base absente ou illisible : faux (l'appelant
    échouera de lui-même avec son propre message).
    """

    chemin = Path(chemin)

    if not chemin.is_file():
        return False

    try:
        db = sqlite3.connect(chemin.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    except sqlite3.Error:
        return False

    try:
        db.execute("PRAGMA busy_timeout=5000")
        return etat_bascule(db)["actif"]

    finally:
        db.close()


def exiger_avant_bascule(chemin, commande=None):
    """
    Lève BasculeFaite (une ValueError, donc « Erreur : ... » et code de sortie
    1 dans tous les outils) si la bascule est faite pour la base à ce chemin.
    À appeler en tête des commandes qui écrivent des tours dans l'ancien
    système, en simulation comme en application.
    """

    if bascule_faite_pour(chemin):
        raise BasculeFaite(MESSAGE_REFUS)
