"""
Règles écrites une seule fois (E02 story 2.9 et E05 story 5.2, fonction
regles_source_unique, ancien nom d'interrupteur « rules.single_source »).

Éteinte (par défaut) : chaque module garde ses constantes et
config/obligations.json, les sorties sont identiques à celles d'avant.

Allumée : les valeurs viennent du dernier instantané valide des règles (table
rg_snapshots, écrit par l'agent à partir de regles/base.yaml et
config/regles-foyer.yaml) et l'ordre des membres de la table fo_membres.
Python ne lit pas le YAML. Une règle absente ou inutilisable garde la valeur
actuelle ; un fichier de règles invalide laisse l'instantané précédent en
service.

Lecture seule. Jumeau Node : app/src/reglesFoyer.js.
"""

import copy
import json
import re
import sqlite3
import sys
from contextlib import contextmanager
from datetime import date
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402
from jours_silence import valeur_au  # noqa: E402

INTERRUPTEUR = "rules.single_source"
FOYER = 1
HEURE_RE = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")
JOUR_MOIS_RE = re.compile(r"(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])")
JOURS_SEMAINE = ("lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche")
ETATS_DANS_LES_TOURS = ("accord demandé", "accepté", "refusé", "mis de côté")
# Années après le jour traité pour lesquelles les fêtes annuelles sont écrites.
ANNEES_D_AVANCE = 1


@contextmanager
def _connexion(db):
    """db : connexion déjà ouverte, ou chemin de la base (ouverte en lecture seule)."""

    if isinstance(db, sqlite3.Connection):
        yield db
        return

    chemin = Path(db).expanduser().resolve()
    ouverte = sqlite3.connect(f"{chemin.as_uri()}?mode=ro", uri=True, timeout=10)

    try:
        yield ouverte
    finally:
        ouverte.close()


def regles_en_service(db):
    """Règles du dernier instantané valide si la fonction est allumée, sinon
    None. Fermé en cas de doute : toute erreur de lecture rend None. Ne lève
    jamais."""

    if db is None:
        return None

    try:
        with _connexion(db) as conn:
            if fonctions.load_switches(conn).get(INTERRUPTEUR) is not True:
                return None

            ligne = conn.execute(
                "SELECT regles_json FROM rg_snapshots WHERE foyer_id = ? "
                "ORDER BY valide_le DESC, id DESC LIMIT 1",
                (FOYER,),
            ).fetchone()

        regles = json.loads(ligne[0]) if ligne else None

        return regles if isinstance(regles, dict) else None
    except Exception:  # noqa: BLE001 - fermé en cas de doute
        return None


def ordre_membres(db):
    """Prénoms dans l'ordre du foyer (fo_membres), ou liste vide."""

    try:
        with _connexion(db) as conn:
            marques = ", ".join("?" for _ in ETATS_DANS_LES_TOURS)

            return [
                ligne[0] for ligne in conn.execute(
                    "SELECT m.name FROM fo_membres f JOIN members m ON m.id = f.member_id "
                    f"WHERE f.foyer_id = ? AND f.etat IN ({marques}) ORDER BY f.ordre",
                    (FOYER, *ETATS_DANS_LES_TOURS),
                )
            ]
    except Exception:  # noqa: BLE001
        return []


def _valeur(regles, chemin, jour):
    """Valeur d'une règle au jour donné (date), ou None."""

    noeud = regles

    for cle in chemin.split("."):
        noeud = noeud.get(cle) if isinstance(noeud, dict) else None

    try:
        return valeur_au(noeud, jour.isoformat())
    except (AttributeError, TypeError, ValueError):
        return None


def _premiere_date(regle):
    liste = regle if isinstance(regle, list) else [regle]
    dates = sorted(
        e["depuis"] for e in liste
        if isinstance(e, dict) and isinstance(e.get("depuis"), str)
    )

    return dates[0] if dates else None


def _entier(valeur, minimum=1):
    return isinstance(valeur, int) and not isinstance(valeur, bool) and valeur >= minimum


def _jour(texte):
    try:
        return date.fromisoformat(texte)
    except (TypeError, ValueError):
        return None


# ============================================================
# Messages (E02 story 2.9)
# ============================================================

def jours_de_rappel(db, jour, avancement):
    """Jours de la semaine (0 = lundi) des rappels du grand ménage, ou None
    pour garder ceux du code."""

    regles = regles_en_service(db)
    cle = "rappels_avancement_jours" if avancement else "rappels_jours"
    valeur = _valeur(regles, f"messages.{cle}", jour) if regles else None

    if not isinstance(valeur, list) or not valeur or any(j not in JOURS_SEMAINE for j in valeur):
        return None

    return frozenset(JOURS_SEMAINE.index(j) for j in valeur)


def plafond_rappels(db, jour, defaut):
    """Rappels au plus par membre et par cycle."""

    regles = regles_en_service(db)
    valeur = _valeur(regles, "messages.rappels_plafond", jour) if regles else None

    return valeur if _entier(valeur) else defaut


def heures(db, jour, defauts):
    """Heures d'envoi : {"debut", "fin", "semaine", "week_end"}. defauts :
    les valeurs du code, rendues telles quelles si la fonction est éteinte ou
    si les valeurs du fichier ne tiennent pas ensemble."""

    regles = regles_en_service(db)

    if not regles:
        return dict(defauts)

    lues = {}

    for nom, cle in (
        ("debut", "envoi_debut"), ("fin", "envoi_fin"),
        ("semaine", "rappel_heure_semaine"), ("week_end", "rappel_heure_week_end"),
    ):
        valeur = _valeur(regles, f"messages.{cle}", jour)
        lues[nom] = valeur if isinstance(valeur, str) and HEURE_RE.fullmatch(valeur) else defauts[nom]

    if not all(lues["debut"] <= lues[nom] < lues["fin"] for nom in ("semaine", "week_end")):
        return dict(defauts)

    return lues


def delais_annonce(db, jour):
    """Délais de l'annonce au groupe, {"attente", "attente_max"} en minutes,
    ou None pour config/announce.json. Jumelle de delaisAnnonce (Node, qui
    seul envoie l'annonce)."""

    regles = regles_en_service(db)

    if not regles:
        return None

    attente = _valeur(regles, "messages.annonce_attente_minutes", jour)
    maximum = _valeur(regles, "messages.annonce_attente_max_minutes", jour)

    if not (_entier(attente) and _entier(maximum) and maximum >= attente):
        return None

    return {"attente": attente, "attente_max": maximum}


# ============================================================
# Grand ménage (listes et textiles)
# ============================================================

def ancre_et_rythme(db, jour):
    """(dimanche d'ancre, rythme en jours), ou None."""

    regles = regles_en_service(db)

    if not regles:
        return None

    ancre = _jour(_valeur(regles, "cycle.ancre", jour))
    rythme = _valeur(regles, "cycle.rythme", jour)

    if ancre is None or ancre.weekday() != 6 or not _entier(rythme, 7) or rythme % 7:
        return None

    return ancre, rythme


def listes_du_grand_menage(db, jour):
    """(grosses, petites, textiles depuis) d'après les tailles, les rangs et
    « inclut » des règles, ou None."""

    regles = regles_en_service(db)
    taches = regles.get("taches") if regles else None

    if not isinstance(taches, dict) or not taches:
        return None

    par_taille = {"grosse": [], "petite": []}
    textiles = []

    for code, tache in taches.items():
        taille = _valeur(regles, f"taches.{code}.taille", jour)

        if taille not in par_taille:
            return None

        rang = _valeur(regles, f"taches.{code}.rang", jour)
        par_taille[taille].append((rang if _entier(rang) else 99, code))
        inclut = tache.get("inclut") if isinstance(tache, dict) else None

        for entree in inclut if isinstance(inclut, list) else [inclut]:
            if isinstance(entree, dict) and "textiles" in (entree.get("valeur") or []):
                depuis = _jour(entree.get("depuis"))

                if depuis:
                    textiles.append((depuis, code))

    grosses, petites = (tuple(code for _, code in sorted(par_taille[t])) for t in ("grosse", "petite"))

    return grosses, petites, (min(textiles)[0] if textiles else None)


# ============================================================
# Fêtes répétées chaque année
# ============================================================

def fetes_annuelles(regles, jour):
    """Dates des fêtes répétées chaque année, à partir de la date d'effet de
    la règle fetes_annuelles et jusqu'à l'année suivant celle du jour."""

    regle = regles.get("fetes_annuelles") if isinstance(regles, dict) else None
    valeur = _valeur(regles, "fetes_annuelles", jour) if regle else None
    depuis = _premiere_date(regle) if regle else None

    if not isinstance(valeur, list) or depuis is None:
        return frozenset()

    dates = set()

    for annee in range(date.fromisoformat(depuis).year, jour.year + ANNEES_D_AVANCE + 1):
        for texte in valeur:
            if isinstance(texte, str) and JOUR_MOIS_RE.fullmatch(texte):
                fete = _jour(f"{annee}-{texte}")

                if fete and fete.isoformat() >= depuis:
                    dates.add(fete)

    return frozenset(dates)


# ============================================================
# Obligations (config/obligations.json)
# ============================================================

def appliquer_obligations(config, db, jour, valider):
    """config/obligations.json recouvert par les règles du foyer. valider :
    contrôle de la configuration (obligation_rules.validate_config) ; un
    résultat refusé rend la configuration du fichier, inchangée."""

    regles = regles_en_service(db)

    if not regles:
        return config

    neuve = copy.deepcopy(config)
    obligations = neuve.get("obligations", {})
    ordre = ordre_membres(db)

    if ordre:
        neuve["order"] = ordre

    premier = neuve["order"][0]
    bloc = ancre_et_rythme(db, jour)

    if bloc and neuve.get("grand_menage"):
        neuve["grand_menage"]["anchor"] = bloc[0].isoformat()
        neuve["grand_menage"]["interval_days"] = bloc[1]

    volets = _valeur(regles, "tours_quotidien.volets.ancre", jour)

    if _jour(volets) and obligations.get("shutters", {}).get("anchor"):
        obligations["shutters"]["anchor"] = {"day": volets, "member": premier}

    textiles = _valeur(regles, "tours_quotidien.textiles.ancre", jour)

    if _jour(textiles) and obligations.get("laundry", {}).get("saturday_rotation"):
        obligations["laundry"]["saturday_rotation"]["anchor"] = {"day": textiles, "member": premier}

    rythme = _valeur(regles, "tours_quotidien.aspirateur.rythme", jour)
    marge = _valeur(regles, "tours_quotidien.aspirateur.marge", jour)
    cadence = obligations.get("vacuum_regular", {}).get("cadence")

    if cadence and _entier(rythme) and _entier(marge):
        cadence["first_day"] = rythme
        cadence["final_day"] = rythme + marge
        debut = _premiere_date(regles["tours_quotidien"]["aspirateur"].get("mode"))

        if debut:
            cadence["start"] = debut

    retard = neuve.get("retard", {})
    seuils, depuis = {}, {}

    for nom, tour in (("bins", "poubelles"), ("dishwasher", "lave_vaisselle")):
        seuil = _valeur(regles, f"tours_quotidien.{tour}.seuil", jour)

        if seuil is None:
            seuil = _valeur(regles, "equilibre.seuil_retard", jour)

        if _entier(seuil):
            seuils[nom] = seuil

        debut = _valeur(regles, f"tours_quotidien.{tour}.comptes_depuis", jour)

        if _jour(debut):
            depuis[nom] = debut

    if seuils:
        retard["thresholds"] = seuils

    if depuis:
        retard["since_by"] = depuis

    fenetre = neuve.get("send_windows", {})

    if fenetre.get("window") and fenetre.get("reminder_hours"):
        lues = heures(db, jour, {
            "debut": fenetre["window"]["start"], "fin": fenetre["window"]["end"],
            "semaine": fenetre["reminder_hours"]["weekday"],
            "week_end": fenetre["reminder_hours"]["weekend"],
        })
        fenetre["window"] = {**fenetre["window"], "start": lues["debut"], "end": lues["fin"]}
        fenetre["reminder_hours"] = {
            **fenetre["reminder_hours"], "weekday": lues["semaine"], "weekend": lues["week_end"],
        }

    try:
        return valider(neuve)
    except Exception as error:  # noqa: BLE001 - la configuration du fichier reste
        print(
            f"Règles du foyer inutilisables pour les obligations ({error}). "
            "config/obligations.json reste en service.",
            file=sys.stderr,
        )

        return config
