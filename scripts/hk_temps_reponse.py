#!/usr/bin/env python3
"""
Housekeeper — temps de réponse de l'agent par semaine (E03, story T3).
Lecture seule : aucune écriture dans la base, aucun envoi.

Source : la table hk_trace (une ligne par message traité, écrite par le suivi
P11, schéma dans app/src/trace.js). Les réactions reçues (kind « reaction »)
ne sont jamais comptées.

Pour chaque semaine (du lundi au dimanche, heure de Paris), puis pour
l'ensemble de la période :

Privé
- écrits et vocaux qui ont reçu une première réponse (reply_ms renseigné) :
  nombre, médiane, 90e centile (rang le plus proche : le plus petit temps tel
  qu'au moins 90 % des messages sont au plus aussi longs), part des messages
  avec au moins une erreur Gemini, médiane des messages sans aucune erreur ;
- ces mêmes chiffres pour les écrits seuls et pour les vocaux seuls (les
  vocaux comprennent le temps de transcription) ;
- nombre de silences : messages privés où l'agent s'est tu (résultat no_reply).

Groupe
- messages sans réponse (aucun texte ni ✅ envoyé) sur les messages envoyés à
  Gemini (gemini_calls supérieur à 0), avec la répartition par résultat.

Groupe, utilité par motif du filtre (E03 lot 2)
- quand les colonnes filtre_motif et ecritures de hk_trace sont remplies (fonction
  mesures_tri allumée), les messages envoyés à Gemini sont répartis par motif du
  filtre (c1_lexicon, d_followup, c2_completion, a_mention...). Un message est
  utile s'il a reçu une réponse (texte ou ✅) ou s'il a donné lieu à une écriture
  même sans réponse ; sinon il est inutile (le filtre l'a laissé passer pour rien).
  Les messages sans motif (avant l'allumage de la fonction) sont comptés à part.
  Sans ces colonnes, rien n'est ajouté et le reste du relevé est identique.

Mesures du tri du groupe (E03 lot 2, lecture seule)
- les trois compteurs que le filtre écrit dans hk_group_gate_stats quand la fonction
  mesures_tri est allumée : variante_ignore (retenu en service, que la variante
  question_ou_citation aurait ignoré), variante_retient (ignoré en service, que la
  variante aurait retenu) et ignore_verbe_fin (ignoré alors que le message contient
  un verbe de fin), avec le total et le détail par motif. Aucun texte, aucun nom.

Jetons (E03 étape F)
- médiane de prompt_tokens, en privé et dans le groupe, sur les messages
  envoyés à Gemini (gemini_calls supérieur à 0), avec leur nombre. Aucune
  fenêtre ne change : ce chiffre sert seulement à juger la taille du contexte.

Rien de privé n'est affiché : ni texte, ni numéro, ni identifiant (la table
n'en contient pas), seulement des nombres et des mots du vocabulaire du suivi.

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_temps_reponse.py
    python3 scripts/hk_temps_reponse.py --depuis 2026-12-14
    python3 scripts/hk_temps_reponse.py --db /chemin/vers/copie.sqlite --format json
"""

import argparse
import json
import math
import re
import sqlite3
import statistics
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
TZ = ZoneInfo("Europe/Paris")

JOURS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"]
MOIS = [
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
    "septembre", "octobre", "novembre", "décembre",
]

SILENCE = "no_reply"
MOT_SUR = re.compile(r"^[a-z][a-z_]{0,31}$")
# Motifs du filtre du groupe : lettres minuscules, chiffres et tiret bas (c1_lexicon).
MOTIF_SUR = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
COMPTEURS_TRI = ("variante_ignore", "variante_retient", "ignore_verbe_fin")


def table_exists(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone() is not None


def parse_instant(text):
    """Instant ISO 8601 -> datetime Paris. Sans fuseau, on lit de l'UTC."""
    if not text:
        return None
    raw = str(text).strip().replace("Z", "+00:00")
    try:
        moment = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(TZ)


def debut_de_semaine(jour):
    return jour - timedelta(days=jour.weekday())


def jour_en_lettres(jour):
    return f"{JOURS[jour.weekday()]} {jour.day} {MOIS[jour.month - 1]} {jour.year}"


def centile(valeurs, p):
    """Rang le plus proche : plus petit élément tel qu'au moins p % sont <= lui."""
    if not valeurs:
        return None
    triees = sorted(valeurs)
    rang = max(1, math.ceil(p * len(triees)))
    return triees[rang - 1]


def mediane(valeurs):
    if not valeurs:
        return None
    return int(round(statistics.median(valeurs)))


def pourcent(partie, total):
    if not total:
        return None
    return round(100.0 * partie / total, 1)


def chiffres_delais(lignes):
    """lignes : liste de (reply_ms, gemini_errors) ; reply_ms déjà renseigné."""
    delais = [reply for reply, _ in lignes]
    avec_erreur = [reply for reply, erreurs in lignes if erreurs > 0]
    sans_erreur = [reply for reply, erreurs in lignes if erreurs == 0]
    return {
        "nombre": len(lignes),
        "mediane_ms": mediane(delais),
        "centile_90_ms": centile(delais, 0.9),
        "avec_erreur_gemini": len(avec_erreur),
        "part_avec_erreur_gemini_pct": pourcent(len(avec_erreur), len(lignes)),
        "mediane_sans_erreur_ms": mediane(sans_erreur),
        "mediane_avec_erreur_ms": mediane(avec_erreur),
    }


def chiffres_jetons(valeurs):
    """valeurs : prompt_tokens des messages envoyés à Gemini."""
    return {"nombre": len(valeurs), "mediane": mediane(valeurs)}


def vocabulaire(mot):
    return mot if isinstance(mot, str) and MOT_SUR.match(mot) else "autre"


def motif_sur(mot):
    return mot if isinstance(mot, str) and MOTIF_SUR.match(mot) else "autre"


def chiffres_motif(compteurs):
    envoyes = compteurs["envoyes"]
    utiles = compteurs["avec_reponse"] + compteurs["ecriture_sans_reponse"]
    return {
        "envoyes": envoyes,
        "avec_reponse": compteurs["avec_reponse"],
        "ecriture_sans_reponse": compteurs["ecriture_sans_reponse"],
        "utiles": utiles,
        "inutiles": compteurs["inutiles"],
        "part_inutile_pct": pourcent(compteurs["inutiles"], envoyes),
    }


def chiffres_tri(lignes):
    """lignes : (outcome, reason, count) de hk_group_gate_stats ; total et détail par motif."""
    sortie = {nom: {"total": 0, "par_motif": {}} for nom in COMPTEURS_TRI}
    for outcome, reason, nombre in lignes:
        if outcome not in sortie:
            continue
        nombre = int(nombre or 0)
        sortie[outcome]["total"] += nombre
        motif = motif_sur(reason)
        sortie[outcome]["par_motif"][motif] = sortie[outcome]["par_motif"].get(motif, 0) + nombre
    for nom in sortie:
        sortie[nom]["par_motif"] = dict(sorted(sortie[nom]["par_motif"].items()))
    return sortie


def regrouper(lignes):
    """lignes : (channel, kind, outcome, reply_ms, gemini_calls, gemini_errors, prompt_tokens)
    ou, avec les colonnes de mesure, le même tuple suivi de (filtre_motif, ecritures)."""
    prive = {"ensemble": [], "ecrits": [], "vocaux": []}
    silences = 0
    prive_total = 0
    groupe_envoyes = 0
    groupe_sans_reponse = 0
    groupe_issues = defaultdict(int)
    jetons = {"private": [], "group": []}
    par_motif = {}
    sans_motif = 0

    for ligne in lignes:
        channel, kind, outcome, reply_ms, calls, errors, prompt_tokens = ligne[:7]
        filtre_motif, ecritures = ligne[7:9] if len(ligne) >= 9 else (None, None)
        if kind not in ("text", "voice"):
            continue
        calls = int(calls or 0)
        errors = int(errors or 0)
        if calls > 0 and prompt_tokens is not None and channel in jetons:
            jetons[channel].append(int(prompt_tokens))
        if channel == "private":
            prive_total += 1
            if outcome == SILENCE:
                silences += 1
            if reply_ms is None:
                continue
            paire = (int(reply_ms), errors)
            prive["ensemble"].append(paire)
            prive["ecrits" if kind == "text" else "vocaux"].append(paire)
        elif channel == "group" and calls > 0:
            groupe_envoyes += 1
            if reply_ms is None:
                groupe_sans_reponse += 1
                groupe_issues[vocabulaire(outcome)] += 1
            if filtre_motif is None:
                sans_motif += 1
            else:
                compteurs = par_motif.setdefault(motif_sur(filtre_motif), {
                    "envoyes": 0, "avec_reponse": 0, "ecriture_sans_reponse": 0, "inutiles": 0,
                })
                compteurs["envoyes"] += 1
                if reply_ms is not None:
                    compteurs["avec_reponse"] += 1
                elif int(ecritures or 0) > 0:
                    compteurs["ecriture_sans_reponse"] += 1
                else:
                    compteurs["inutiles"] += 1

    return {
        "prive": {
            "messages": prive_total,
            "avec_reponse": len(prive["ensemble"]),
            "ensemble": chiffres_delais(prive["ensemble"]),
            "ecrits": chiffres_delais(prive["ecrits"]),
            "vocaux": chiffres_delais(prive["vocaux"]),
            "silences": silences,
            "jetons_prompt": chiffres_jetons(jetons["private"]),
        },
        "groupe": {
            "envoyes_a_gemini": groupe_envoyes,
            "sans_reponse": groupe_sans_reponse,
            "part_sans_reponse_pct": pourcent(groupe_sans_reponse, groupe_envoyes),
            "sans_reponse_par_resultat": dict(sorted(groupe_issues.items())),
            "par_motif": {motif: chiffres_motif(par_motif[motif]) for motif in sorted(par_motif)},
            "sans_motif": sans_motif,
            "jetons_prompt": chiffres_jetons(jetons["group"]),
        },
    }


def releve(db, depuis=None, aujourd_hui=None):
    aujourd_hui = aujourd_hui or datetime.now(TZ).date()
    donnees = {
        "periode": {"depuis": depuis.isoformat() if depuis else None},
        "table_presente": table_exists(db, "hk_trace"),
        "semaines": [],
        "total": None,
    }
    if not donnees["table_presente"]:
        donnees["total"] = regrouper([])
        return donnees

    par_semaine = defaultdict(list)
    toutes = []
    colonnes = {ligne[1] for ligne in db.execute("PRAGMA table_info(hk_trace)")}
    mesures = "filtre_motif" in colonnes and "ecritures" in colonnes
    for recu, *reste in db.execute(
        "SELECT received_at, channel, kind, outcome, reply_ms, gemini_calls, "
        "gemini_errors, prompt_tokens"
        + (", filtre_motif, ecritures" if mesures else "")
        + " FROM hk_trace ORDER BY received_at"
    ):
        moment = parse_instant(recu)
        if moment is None:
            continue
        jour = moment.date()
        if depuis and jour < depuis:
            continue
        ligne = tuple(reste)
        par_semaine[debut_de_semaine(jour)].append(ligne)
        toutes.append(ligne)

    tri_par_semaine = defaultdict(list)
    tri_total = []
    if table_exists(db, "hk_group_gate_stats"):
        for jour_texte, outcome, reason, nombre in db.execute(
            "SELECT day, outcome, reason, SUM(count) FROM hk_group_gate_stats "
            "WHERE outcome IN ('variante_ignore', 'variante_retient', 'ignore_verbe_fin') "
            "GROUP BY day, outcome, reason"
        ):
            try:
                jour = date.fromisoformat(str(jour_texte))
            except ValueError:
                continue
            if depuis and jour < depuis:
                continue
            tri_par_semaine[debut_de_semaine(jour)].append((outcome, reason, nombre))
            tri_total.append((outcome, reason, nombre))

    for debut in sorted(par_semaine):
        fin = debut + timedelta(days=6)
        semaine = {
            "debut": debut.isoformat(),
            "fin": fin.isoformat(),
            "libelle": f"semaine du {jour_en_lettres(debut)}",
            "en_cours": debut <= aujourd_hui <= fin,
        }
        semaine.update(regrouper(par_semaine[debut]))
        semaine["groupe"]["mesures_tri"] = chiffres_tri(tri_par_semaine.get(debut, []))
        donnees["semaines"].append(semaine)

    donnees["total"] = regrouper(toutes)
    donnees["total"]["groupe"]["mesures_tri"] = chiffres_tri(tri_total)
    return donnees


def secondes(valeur_ms):
    if valeur_ms is None:
        return "aucune"
    return f"{valeur_ms / 1000:.1f} s".replace(".", ",")


def pct(valeur):
    return "aucune" if valeur is None else f"{valeur:.1f} %".replace(".", ",")


def bloc_delais(titre, chiffres):
    if not chiffres["nombre"]:
        return f"  {titre:<9} aucun message avec réponse"
    return (
        f"  {titre:<9} {chiffres['nombre']:>4} message(s) ; médiane {secondes(chiffres['mediane_ms'])}, "
        f"90e centile {secondes(chiffres['centile_90_ms'])} ; "
        f"erreur Gemini {pct(chiffres['part_avec_erreur_gemini_pct'])} ; "
        f"médiane sans erreur {secondes(chiffres['mediane_sans_erreur_ms'])}"
    )


def nombre_en_lettres(valeur):
    return f"{valeur:,}".replace(",", " ")


def bloc_jetons(prive, groupe):
    morceaux = []
    for titre, chiffres in (("privé", prive["jetons_prompt"]), ("groupe", groupe["jetons_prompt"])):
        if chiffres["nombre"]:
            morceaux.append(
                f"{titre} {nombre_en_lettres(chiffres['mediane'])} ({chiffres['nombre']} message(s))"
            )
        else:
            morceaux.append(f"{titre} aucun message envoyé à Gemini")
    return "  Jetons du prompt, médiane : " + " ; ".join(morceaux)


def lignes_par_motif(groupe):
    """Utilité des messages envoyés à Gemini, par motif du filtre (rien sans colonnes remplies)."""
    if not groupe["par_motif"]:
        return []
    lignes = ["  Groupe par motif du filtre (utile = réponse, ✅ ou écriture sans réponse)"]
    for motif, chiffres in groupe["par_motif"].items():
        lignes.append(
            f"    {motif} {chiffres['envoyes']} envoyé(s), {chiffres['utiles']} utile(s) "
            f"(dont {chiffres['ecriture_sans_reponse']} écriture(s) sans réponse), "
            f"{chiffres['inutiles']} inutile(s), {pct(chiffres['part_inutile_pct'])}"
        )
    if groupe["sans_motif"]:
        lignes.append(f"    sans motif enregistré {groupe['sans_motif']} envoyé(s)")
    return lignes


def lignes_mesures_tri(tri):
    """Compteurs de la variante du tri, rien quand aucun n'est enregistré."""
    if not tri or not any(tri[nom]["total"] for nom in COMPTEURS_TRI):
        return []
    libelles = {
        "variante_ignore": "retenus que la variante aurait ignorés",
        "variante_retient": "ignorés que la variante aurait retenus",
        "ignore_verbe_fin": "ignorés avec un verbe de fin",
    }
    lignes = ["  Tri du groupe, filtre en service contre variante (mesures_tri)"]
    for nom in COMPTEURS_TRI:
        detail = ", ".join(f"{motif} {nombre}" for motif, nombre in tri[nom]["par_motif"].items())
        lignes.append(f"    {libelles[nom]} {tri[nom]['total']}" + (f" ({detail})" if detail else ""))
    return lignes


def lignes_de_bloc(bloc):
    prive, groupe = bloc["prive"], bloc["groupe"]
    lignes = [
        f"  Privé : {prive['messages']} messages, dont {prive['avec_reponse']} avec réponse, "
        f"{prive['silences']} silence(s)",
        bloc_delais("Ensemble", prive["ensemble"]),
        bloc_delais("Écrits", prive["ecrits"]),
        bloc_delais("Vocaux", prive["vocaux"]),
    ]
    detail = ", ".join(f"{k} {v}" for k, v in groupe["sans_reponse_par_resultat"].items())
    lignes.append(
        f"  Groupe : {groupe['sans_reponse']} sans réponse sur {groupe['envoyes_a_gemini']} "
        f"envoyés à Gemini ({pct(groupe['part_sans_reponse_pct'])})"
        + (f" ; {detail}" if detail else "")
    )
    lignes.extend(lignes_par_motif(groupe))
    lignes.extend(lignes_mesures_tri(groupe.get("mesures_tri")))
    lignes.append(bloc_jetons(prive, groupe))
    return lignes


def en_texte(donnees):
    if not donnees["table_presente"]:
        return "Le suivi des messages (hk_trace) n'existe pas dans cette base."
    lignes = ["Temps de réponse de l'agent, par semaine (heure de Paris)"]
    if donnees["periode"]["depuis"]:
        lignes.append(f"Depuis le {donnees['periode']['depuis']}")
    lignes.append("")
    if not donnees["semaines"]:
        lignes.append("Aucun message suivi sur la période.")
        return "\n".join(lignes)
    for semaine in donnees["semaines"]:
        en_cours = " (en cours)" if semaine["en_cours"] else ""
        lignes.append(f"{semaine['libelle'].capitalize()}{en_cours}")
        lignes.extend(lignes_de_bloc(semaine))
        lignes.append("")
    lignes.append("Ensemble de la période")
    lignes.extend(lignes_de_bloc(donnees["total"]))
    return "\n".join(lignes)


def lire_jour(texte):
    try:
        return date.fromisoformat(texte)
    except ValueError:
        raise argparse.ArgumentTypeError("date attendue au format AAAA-MM-JJ")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--db", type=Path, default=DEFAULT_DB,
                        help="base SQLite, ouverte en lecture seule")
    parser.add_argument("--format", choices=["texte", "json"], default="texte")
    parser.add_argument("--depuis", type=lire_jour, default=None, help="AAAA-MM-JJ")
    parser.add_argument("--aujourdhui", type=lire_jour, default=None,
                        help="jour de référence pour « semaine en cours » (essais)")
    args = parser.parse_args(argv)

    if not args.db.is_file():
        print(f"Base introuvable : {args.db.name}.", file=sys.stderr)
        return 2
    uri = args.db.resolve().as_uri() + "?mode=ro"
    db = None
    try:
        db = sqlite3.connect(uri, uri=True)
        db.execute("PRAGMA query_only = ON")
        donnees = releve(db, depuis=args.depuis, aujourd_hui=args.aujourdhui)
    except sqlite3.Error as error:
        print(f"Lecture impossible de la base : {error}", file=sys.stderr)
        return 2
    finally:
        if db is not None:
            db.close()

    if args.format == "json":
        print(json.dumps(donnees, ensure_ascii=False, indent=2))
    else:
        print(en_texte(donnees))
    return 0


if __name__ == "__main__":
    sys.exit(main())
