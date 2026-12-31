"""E06 6.2 : l'administratrice du foyer, lue en base (table fo_foyer).

Jumelle de nomAdministratrice (app/src/foyer.js). Lecture seule, ne lève
jamais : sans table, sans ligne ou avec un membre introuvable, la valeur de
repli est rendue, le foyer en service ne change pas.
"""

import sqlite3

ADMINISTRATRICE_PAR_DEFAUT = "Alex"


def administratrice(db, repli=ADMINISTRATRICE_PAR_DEFAUT):
    """Prénom de l'administratrice écrite en base, sinon repli."""

    if db is None:
        return repli

    try:
        ligne = db.execute(
            "SELECT m.name FROM fo_foyer f JOIN members m "
            "ON m.id = f.administratrice_id WHERE f.foyer_id = 1"
        ).fetchone()
    except sqlite3.Error:
        return repli

    nom = ligne[0] if ligne else None

    return nom if isinstance(nom, str) and nom.strip() else repli
