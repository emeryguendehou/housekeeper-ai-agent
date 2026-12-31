"""
Présences et absences (E04 tranche T1), côté Python.

Jumeau de app/src/tours/presences.js et de app/src/absencesFonction.js :
mêmes règles, vérifiées par tests/fixtures/absences_cases.json.

Une absence est {"membre", "debut", "fin"} : bornes incluses, la personne
reprend le lendemain de la fin. Une fin vide veut dire sans fin connue.

Les absences ne comptent que si DEUX conditions sont réunies : la bascule
des tours est active et la fonction « absences » est allumée (ancien nom
d'interrupteur absences.declare). Sinon lire_absences_pour_calcul rend une
liste vide, même si la table contient des lignes : rien ne change.

Retour d'absence : à son retour, le compte du membre est
porté au plus petit compte des membres restés présents, une seule fois, sans
dette ni avance. Le relevé se fait à la fin de chaque absence, au compte
qu'avaient les autres ce jour-là, puis les tours comptent normalement.

Vacances et une seule personne restante (E04 tranche T5) : la fonction
« vacances » (ancien nom d'interrupteur absences.holiday) ne compte que si
les absences comptent aussi (bascule active et fonction « absences »
allumée). Un jour où tout le monde est absent, ou où un seul membre est
présent quand la règle absences.seul_present vaut « libre », aucun tour de
rotation n'existe ce jour-là (sans_tour_le) et aucun message prépare pour un
absent. Éteinte, ou sans aucune absence, rien ne change : vacances_pour_calcul
rend None. La règle est lue dans le dernier instantané des règles
(rg_snapshots), comme jours_silence.py : Python ne lit jamais le YAML.
"""

FONCTION_ABSENCES = "absences"
INTERRUPTEUR_ABSENCES = "absences.declare"
FONCTION_VACANCES = "vacances"
INTERRUPTEUR_VACANCES = "absences.holiday"
# Valeurs de la règle absences.seul_present : « libre » (rien n'est imposé à la
# personne seule) ou « rotation » (elle garde tous les tours, comme avant).
SEUL_PRESENT_LIBRE = "libre"
SEUL_PRESENT_ROTATION = "rotation"
FOYER = 1


# ============================================================
# Fonctions pures (jumeau de presences.js)
# ============================================================

def absent_le(absences, membre, jour):
    return any(
        a["membre"] == membre
        and a["debut"] <= jour
        and (a.get("fin") is None or a["fin"] >= jour)
        for a in absences
    )


def absents_le(membres, absences, jour):
    return [m for m in membres if absent_le(absences, m, jour)]


def presents_le(membres, absences, jour):
    return [m for m in membres if not absent_le(absences, m, jour)]


def sans_tour_le(membres, absences, jour, seul_present=None):
    """E04 T5 : vrai si aucun tour de rotation n'existe ce jour-là, parce que
    tout le monde est absent, ou qu'un seul membre est présent et que la règle
    absences.seul_present vaut « libre ». Sans absence, ou sans absent ce
    jour-là : faux."""

    if not absences:
        return False

    presents = presents_le(membres, absences, jour)

    if len(presents) >= len(membres):
        return False

    if not presents:
        return True

    return len(presents) == 1 and seul_present == SEUL_PRESENT_LIBRE


def membres_du_jour(membres, absences, jour, vacances=None):
    """Les membres qui tournent ce jour-là : les présents si au moins un
    membre est absent et que quelqu'un reste présent, sinon tout le monde.
    vacances (E04 T5) : None (comme avant) ou {"seul_present": valeur} ; un
    jour sans tour (voir sans_tour_le), la liste est vide."""

    if not absences:
        return list(membres)

    if vacances is not None and sans_tour_le(
        membres, absences, jour, vacances.get("seul_present")
    ):
        return []

    presents = presents_le(membres, absences, jour)

    if presents and len(presents) < len(membres):
        return presents

    return list(membres)


def bonus_de_retour(membres, absences, jour, comptes_au):
    """Compte ajouté à chaque membre revenu : {membre: bonus}. comptes_au(j)
    donne les comptes du jour (jusqu'à ce jour inclus), sans aucun bonus.
    Seules comptent les absences finies avant `jour`, prises dans l'ordre de
    leur fin (puis de leur début, puis de l'ordre des membres)."""

    bonus = {m: 0 for m in membres}
    revenues = sorted(
        (
            a for a in absences
            if a.get("fin") is not None and a["fin"] < jour
            and a["membre"] in membres
        ),
        key=lambda a: (a["fin"], a["debut"], membres.index(a["membre"])),
    )

    for absence in revenues:
        presents = presents_le(membres, absences, absence["fin"])

        if not presents:
            continue

        comptes = comptes_au(absence["fin"])

        def compte(m):
            return comptes.get(m, 0) + bonus[m]

        cible = min(compte(m) for m in presents)
        ecart = cible - compte(absence["membre"])

        if ecart > 0:
            bonus[absence["membre"]] += ecart

    return bonus


def ajouter_bonus(compte, bonus):
    return {m: n + bonus.get(m, 0) for m, n in compte.items()}


# ============================================================
# Lecture (base de données)
# ============================================================

def _table_existe(db, nom):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (nom,),
    ).fetchone() is not None


def absences_allumees(db, config_path=None):
    """La fonction est allumée. Ne lève jamais."""

    try:
        import fonctions  # import tardif : ce module reste pur à l importer

        return fonctions.load_switches(db, config_path).get(
            INTERRUPTEUR_ABSENCES
        ) is True
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return False


def absences_actives(db, config_path=None):
    """Bascule active ET fonction allumée. Ne lève jamais."""

    try:
        import tours_lecture  # import tardif

        return bool(
            tours_lecture.etat_bascule(db)["actif"]
            and absences_allumees(db, config_path)
        )
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return False


def lire_absences(db):
    """Absences en vigueur : [{id, membre, debut, fin}]. Une absence annulée
    (table de suivi fo_absences_suivi) est écartée ; sans table de suivi,
    toutes les lignes comptent."""

    if not _table_existe(db, "fo_absences"):
        return []

    if _table_existe(db, "fo_absences_suivi"):
        rows = db.execute(
            """
            SELECT a.id, m.name, a.debut, a.fin FROM fo_absences a
              JOIN members m ON m.id = a.member_id
              LEFT JOIN fo_absences_suivi s ON s.absence_id = a.id
            WHERE a.foyer_id = ? AND s.annulee_le IS NULL ORDER BY a.id
            """,
            (FOYER,),
        )
    else:
        rows = db.execute(
            """
            SELECT a.id, m.name, a.debut, a.fin FROM fo_absences a
              JOIN members m ON m.id = a.member_id
            WHERE a.foyer_id = ? ORDER BY a.id
            """,
            (FOYER,),
        )

    return [
        {"id": r[0], "membre": r[1], "debut": r[2], "fin": r[3]}
        for r in rows
    ]


def lire_absences_pour_calcul(db, config_path=None):
    """Absences pour les calculs : [] sauf si les deux conditions sont
    réunies. Ne lève jamais."""

    try:
        return lire_absences(db) if absences_actives(db, config_path) else []
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return []


# ============================================================
# Vacances et une seule personne restante (E04 T5)
# ============================================================

def vacances_allumees(db, config_path=None):
    """La fonction « vacances » est allumée. Ne lève jamais."""

    try:
        import fonctions  # import tardif : ce module reste pur à l importer

        return fonctions.load_switches(db, config_path).get(
            INTERRUPTEUR_VACANCES
        ) is True
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return False


def vacances_actives(db, config_path=None):
    """Les absences comptent ET la fonction « vacances » est allumée. Ne lève
    jamais."""

    try:
        return bool(
            absences_actives(db, config_path)
            and vacances_allumees(db, config_path)
        )
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return False


def lire_membres(db):
    """Membres du foyer, dans l'ordre : fo_membres (accepté) sinon la table
    members (actifs), comme app/src/tours/donnees.js lireMembres."""

    if _table_existe(db, "fo_membres") and _table_existe(db, "members"):
        rows = db.execute(
            """
            SELECT m.name FROM fo_membres f JOIN members m ON m.id = f.member_id
            WHERE f.foyer_id = ? AND f.etat IN ('accord demandé', 'accepté', 'refusé', 'mis de côté') ORDER BY f.ordre
            """,
            (FOYER,),
        ).fetchall()

        if rows:
            return [r[0] for r in rows]

    if not _table_existe(db, "members"):
        return []

    return [
        r[0] for r in db.execute(
            "SELECT name FROM members WHERE active = 1 ORDER BY id"
        )
    ]


def seul_present_regle(db, jour):
    """Valeur de la règle absences.seul_present au jour donné (texte
    AAAA-MM-JJ), lue dans le dernier instantané valide des règles
    (rg_snapshots). Règle ou instantané absent, valeur inconnue : « rotation »
    (la personne seule garde les tours, comme avant). Ne lève jamais."""

    try:
        import json

        import jours_silence  # import tardif

        if not _table_existe(db, "rg_snapshots"):
            return SEUL_PRESENT_ROTATION

        ligne = db.execute(
            "SELECT regles_json FROM rg_snapshots WHERE foyer_id = ?"
            " ORDER BY valide_le DESC, id DESC LIMIT 1",
            (FOYER,),
        ).fetchone()

        if ligne is None:
            return SEUL_PRESENT_ROTATION

        regles = json.loads(ligne[0])
        bloc = regles.get("absences") if isinstance(regles, dict) else None
        regle = bloc.get("seul_present") if isinstance(bloc, dict) else None
        valeur = jours_silence.valeur_au(regle, jour)

        return valeur if valeur == SEUL_PRESENT_LIBRE else SEUL_PRESENT_ROTATION
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return SEUL_PRESENT_ROTATION


def vacances_pour_calcul(db, jour, config_path=None):
    """Contexte des vacances pour un jour (texte AAAA-MM-JJ) : None sauf si
    les absences comptent, la fonction « vacances » est allumée et qu'au moins
    une absence existe. Sinon {"membres", "absences", "seul_present"}. Ne lève
    jamais."""

    try:
        if not vacances_actives(db, config_path):
            return None

        absences = lire_absences(db)

        if not absences:
            return None

        return {
            "membres": lire_membres(db),
            "absences": absences,
            "seul_present": seul_present_regle(db, jour),
        }
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return None


def jour_sans_tour(vacances, jour):
    """Vrai si ce jour-là n'a aucun tour de rotation (vacances est le contexte
    de vacances_pour_calcul, ou None : jamais)."""

    if vacances is None:
        return False

    return sans_tour_le(
        vacances["membres"], vacances["absences"], jour,
        vacances["seul_present"],
    )
