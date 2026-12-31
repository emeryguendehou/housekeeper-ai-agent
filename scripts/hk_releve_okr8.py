#!/usr/bin/env python3
"""
Housekeeper — relevé d'OKR-8 (E08, story 8.3). Lecture seule : la base est ouverte
en lecture seule (mode=ro), rien n'est écrit, rien n'est envoyé.

OKR-8 : part des règles en service que l'administrateur peut vérifier lui-même, par
« fais-moi un état » ou par une question posée à l'agent.

Ce que le script liste, à la date du jour :
- les fonctions allumées (config/fonctions.json et table sw_fonctions ; une
  fonction sans ligne en base est éteinte) ;
- les règles du dernier instantané des règles du foyer (table rg_snapshots).

Pour chacune, une de ces trois réponses :
- « par l'état » : « fais-moi un état » donne la valeur ;
- « par une question » : un outil existant de l'agent rend la valeur elle-même ;
- « non » : aucune des deux. Quand un outil rend seulement l'effet de la règle
  (par exemple à qui est le tour) et non sa valeur (le seuil, le rythme), le
  script l'écrit à côté (« effet seulement, outil ... ») mais ne le compte pas.

Le critère : un outil
existant rend la valeur. La correspondance règles et moyens de vérification est la
table EFFET_SEULEMENT ci-dessous, à relire à chaque version de l'agent (outils
de app/src/householdTools.js et de app/src/systemReport.js). Fonction
regles_visibles allumée, toutes les règles sont vérifiables par une question.

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_releve_okr8.py
    python3 scripts/hk_releve_okr8.py --db /chemin/vers/copie.sqlite
    python3 scripts/hk_releve_okr8.py --format json
"""

import argparse
import json
import sqlite3
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
DEFAULT_FONCTIONS = ROOT / "config" / "fonctions.json"
TZ = ZoneInfo("Europe/Paris")

JOURS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"]
MOIS = [
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
    "septembre", "octobre", "novembre", "décembre",
]

PAR_ETAT = "par l'état"
PAR_QUESTION = "par une question"
NON = "non"

# « Fais-moi un état » (app/src/systemReport.js, statusReport) écrit une ligne
# « Fonction <libellé>, allumée ou éteinte » pour chaque fonction de
# config/fonctions.json. Vérifié par le test « état : chaque fonction allumée ou
# éteinte » de app/test/e01Durable.test.js.
FONCTIONS_DANS_L_ETAT = True

# Règles pour lesquelles un outil rend l'effet sans rendre la valeur : le
# préfixe de l'identifiant de la règle, puis l'outil. Plus long préfixe d'abord.
# Aucun outil ne rend la valeur d'une règle du foyer aujourd'hui : cette table
# ne sert qu'à l'information, elle n'entre pas dans le pourcentage.
EFFET_SEULEMENT = (
    ("tours_quotidien.volets.", "get_household_turns"),
    ("tours_quotidien.textiles.", "get_household_turns"),
    ("tours_quotidien.aspirateur.", "get_household_turns"),
    ("tours_quotidien.poubelles.", "get_household_turns"),
    ("tours_quotidien.lave_vaisselle.", "get_household_turns"),
    ("equilibre.", "get_household_turns"),
    ("taches.", "get_cleaning_tasks"),
    ("cycle.", "get_cleaning_tasks"),
    # E02 story 2.6 : le choix des volets (planning, veille ou les deux) se constate dans les prochains rappels.
    ("messages.volets", "get_my_upcoming_reminders"),
    # E02 story 2.7 : les heures des relances de l'aspirateur et le nombre de rappels d'un passage partiel se constatent
    # dans les prochains rappels (fonction aspirateur_jour_meme allumée).
    ("messages.aspirateur_", "get_my_upcoming_reminders"),
)

# Règles dont la valeur est donnée par un outil existant (identifiant exact).
# Vide aujourd'hui : voir plus haut. Une valeur de cette table est un nom d'outil.
PAR_QUESTION_VALEUR = {}

# E05 story 5.1 : fonction regles_visibles allumée, l'outil get_household_rules
# (app/src/reglesOutils.js) rend la valeur, la date et le pourquoi de chaque règle
# du dernier instantané, et « fais-moi un état des règles » les liste.
FONCTION_REGLES_VISIBLES = "regles_visibles"
OUTIL_REGLES = "get_household_rules"


def jour_en_toutes_lettres(moment):
    jour = "1er" if moment.day == 1 else str(moment.day)
    return f"{JOURS[moment.weekday()]} {jour} {MOIS[moment.month - 1]} {moment.year}"


def ouvrir_en_lecture_seule(chemin):
    chemin = Path(chemin)
    if not chemin.is_file():
        raise FileNotFoundError(f"Base introuvable : {chemin.name}")
    return sqlite3.connect(f"file:{chemin.resolve()}?mode=ro", uri=True)


def table_existe(db, nom):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (nom,)
    ).fetchone() is not None


def regles_du_dernier_instantane(db):
    """(instantané, liste de règles). Une règle : identifiant et date d'effet."""
    if not table_existe(db, "rg_snapshots"):
        return None, []

    ligne = db.execute(
        "SELECT id, empreinte, valide_le, regles_json FROM rg_snapshots ORDER BY id DESC LIMIT 1"
    ).fetchone()
    if ligne is None:
        return None, []

    try:
        regles = json.loads(ligne[3])
    except ValueError:
        return {"id": ligne[0], "empreinte": ligne[1][:8], "valide_le": ligne[2], "lisible": False}, []

    trouvees = {}

    def parcourir(noeud):
        if isinstance(noeud, dict):
            identifiant = noeud.get("id")
            if isinstance(identifiant, str) and ("valeur" in noeud or "depuis" in noeud):
                trouvees.setdefault(identifiant, {"id": identifiant, "depuis": noeud.get("depuis")})
            for enfant in noeud.values():
                parcourir(enfant)
        elif isinstance(noeud, list):
            for enfant in noeud:
                parcourir(enfant)

    parcourir(regles)
    instantane = {"id": ligne[0], "empreinte": ligne[1][:8], "valide_le": ligne[2], "lisible": True}
    return instantane, [trouvees[cle] for cle in sorted(trouvees)]


def verification_regle(identifiant, regles_visibles=False):
    if regles_visibles:
        return {"verifiable": PAR_QUESTION, "outil": OUTIL_REGLES}

    outil = PAR_QUESTION_VALEUR.get(identifiant)
    if outil:
        return {"verifiable": PAR_QUESTION, "outil": outil}

    for prefixe, outil in EFFET_SEULEMENT:
        if identifiant.startswith(prefixe):
            return {"verifiable": NON, "effet_seulement": outil}

    return {"verifiable": NON}


def fonctions_en_service(db, chemin_fonctions):
    """Fonctions allumées : celles de config/fonctions.json qui ont une ligne allumée."""
    declarees = json.loads(Path(chemin_fonctions).read_text(encoding="utf-8")).get("fonctions", [])
    allumees = set()
    if table_existe(db, "sw_fonctions"):
        allumees = {nom for (nom,) in db.execute("SELECT nom FROM sw_fonctions WHERE allumee = 1")}

    liste = []
    for entree in declarees:
        if entree.get("nom") in allumees:
            liste.append({
                "nom": entree["nom"],
                "libelle": entree.get("libelle", entree["nom"]),
                "verifiable": PAR_ETAT if FONCTIONS_DANS_L_ETAT else NON,
            })
    return sorted(liste, key=lambda f: f["nom"])


def pourcentage(verifiables, total):
    return None if total == 0 else round(100 * verifiables / total)


def construire(db, chemin_fonctions, maintenant):
    instantane, regles = regles_du_dernier_instantane(db)
    fonctions = fonctions_en_service(db, chemin_fonctions)
    visibles = any(f["nom"] == FONCTION_REGLES_VISIBLES for f in fonctions)

    for regle in regles:
        regle.update(verification_regle(regle["id"], visibles))

    def compte(liste):
        verifiables = sum(1 for element in liste if element["verifiable"] != NON)
        return {
            "total": len(liste),
            "verifiables": verifiables,
            "pourcentage": pourcentage(verifiables, len(liste)),
        }

    ensemble = fonctions + regles
    return {
        "date": maintenant.date().isoformat(),
        "date_en_toutes_lettres": jour_en_toutes_lettres(maintenant),
        "critere": "un outil existant rend la valeur",
        "instantane": instantane,
        "fonctions": fonctions,
        "regles": regles,
        "comptes": {
            "fonctions": compte(fonctions),
            "regles": compte(regles),
            "ensemble": compte(ensemble),
        },
    }


def texte(releve):
    lignes = [f"Relevé d'OKR-8, {releve['date_en_toutes_lettres']}."]
    lignes.append(f"Critère : {releve['critere']}.")
    comptes = releve["comptes"]

    def resume(nom, libelle):
        c = comptes[nom]
        if c["total"] == 0:
            return f"{libelle} : aucune."
        return f"{libelle} : {c['verifiables']} sur {c['total']} vérifiables, soit {c['pourcentage']} %."

    lignes.append("")
    lignes.append(resume("ensemble", "Ensemble"))
    lignes.append(resume("fonctions", "Fonctions allumées"))
    lignes.append(resume("regles", "Règles du foyer"))

    lignes.append("")
    lignes.append("Fonctions allumées :")
    if releve["fonctions"]:
        for fonction in releve["fonctions"]:
            lignes.append(f"  - {fonction['libelle']} : {fonction['verifiable']}")
    else:
        lignes.append("  (aucune)")

    instantane = releve["instantane"]
    lignes.append("")
    if instantane is None:
        lignes.append("Règles du foyer : aucun instantané enregistré.")
    else:
        lignes.append(
            f"Règles du foyer, instantané {instantane['id']} ({instantane['empreinte']}), "
            f"enregistré le {instantane['valide_le']} :"
        )
        if not instantane.get("lisible", True):
            lignes.append("  (instantané illisible)")
        for regle in releve["regles"]:
            detail = ""
            if regle.get("effet_seulement"):
                detail = f" (effet seulement, outil {regle['effet_seulement']})"
            elif regle.get("outil"):
                detail = f" (outil {regle['outil']})"
            lignes.append(f"  - {regle['id']} : {regle['verifiable']}{detail}")

    return "\n".join(lignes)


def main(argv=None):
    parseur = argparse.ArgumentParser(description="Relevé d'OKR-8 (lecture seule).")
    parseur.add_argument("--db", default=str(DEFAULT_DB), help="base SQLite (copie ou vraie base, lue en lecture seule)")
    parseur.add_argument("--fonctions", default=str(DEFAULT_FONCTIONS), help="config/fonctions.json")
    parseur.add_argument("--format", choices=("texte", "json"), default="texte")
    args = parseur.parse_args(argv)

    try:
        db = ouvrir_en_lecture_seule(args.db)
    except (FileNotFoundError, sqlite3.Error) as erreur:
        print(f"Erreur : {erreur}", file=sys.stderr)
        return 2

    try:
        releve = construire(db, args.fonctions, datetime.now(TZ))
    except (OSError, ValueError, sqlite3.Error) as erreur:
        print(f"Erreur : {type(erreur).__name__}", file=sys.stderr)
        return 2
    finally:
        db.close()

    if args.format == "json":
        print(json.dumps(releve, ensure_ascii=False, indent=2))
    else:
        print(texte(releve))
    return 0


if __name__ == "__main__":
    sys.exit(main())
