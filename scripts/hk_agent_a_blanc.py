#!/usr/bin/env python3
"""
Housekeeper — relevé de la boucle à blanc et de l'agent actif.
Lecture seule : aucune écriture dans la base, aucun envoi, aucun fichier produit.

Par jour et par destinataire, côte à côte :
- à gauche, les messages réellement partis (nm_delivery, ob_delivery et, pour
  le groupe, l'annonce des tâches faites et le bilan). Un message envoyé par
  l'agent (destinataire « actif », lignes ob:agent:decision) est repéré ;
- à droite, ce que l'agent a décidé (table ag_decisions), ce qui est parti
  pour de bon, ce qu'il a tu (motif tu_par_agent) et ce qu'un contrôle a
  refusé au moment d'envoyer (le texte fixe est alors parti à sa place).

Les textes et les raisons ne sont affichés que pour Alex et le groupe. Les
conversations privées des autres membres le restent : pour eux, seulement la
décision, l'heure et des comptes. Les longues suites de chiffres sont masquées.

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_agent_a_blanc.py
    python3 scripts/hk_agent_a_blanc.py --db /chemin/vers/copie.sqlite --jours 3
    python3 scripts/hk_agent_a_blanc.py --personne groupe --format json
"""

import argparse
import json
import re
import sqlite3
import sys
import textwrap
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from itertools import zip_longest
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

GROUPE = "groupe"
# Destinataires dont le relevé montre les textes et les raisons (prénoms en minuscules).
DETAILLES = ("alex", GROUPE)
CLE_AGENT = "ob:agent:decision:"
FILTRES = {
    "jour_de_fete": "jour de fête", "pause": "pause demandée", "absent": "absent",
    "budget_atteint": "budget de la semaine atteint", "plafond_appels": "plafond d'appels du jour",
}


def table_exists(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone() is not None


def instant(text):
    """Instant ISO 8601 -> datetime Paris. Sans fuseau, on lit de l'UTC."""
    if not text:
        return None
    try:
        moment = datetime.fromisoformat(str(text).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(TZ)


def jour_en_lettres(jour):
    numero = "1er" if jour.day == 1 else str(jour.day)
    return f"{JOURS[jour.weekday()]} {numero} {MOIS[jour.month - 1]} {jour.year}"


def heure(moment):
    return f"{moment.hour} h {moment.minute:02d}"


def masquer(texte):
    return None if texte is None else re.sub(r"\+?\d{9,}", "[numéro]", " ".join(str(texte).split()))


def colonnes(db, table):
    return {ligne[1] for ligne in db.execute(f"PRAGMA table_info({table})")}


def lire_partis(db):
    """Messages réellement partis : un message = (destinataire, message_id)."""
    lignes = []

    for table, sujet in (("nm_delivery", "kind"), ("ob_delivery", "obligation || '/' || kind")):
        if not table_exists(db, table):
            continue
        for cle, type_, audience, membre, message_id, body, statut, envoye, reserve in db.execute(
            f"""
            SELECT delivery_key, {sujet}, audience, member_id, message_id, body, status, sent_at, reserved_at
            FROM {table} WHERE status IN ('sent', 'ambiguous')
            """
        ):
            lignes.append((
                GROUPE if audience == "group" else membre, message_id or f"{table}:{cle}",
                instant(envoye or reserve), type_, body, statut == "ambiguous", str(cle).startswith(CLE_AGENT),
            ))

    if table_exists(db, "hk_done_announce_batch"):
        for numero, message_id, envoye in db.execute(
            "SELECT id, message_id, sent_at FROM hk_done_announce_batch WHERE status = 'sent'"
        ):
            lignes.append((GROUPE, message_id or f"annonce:{numero}", instant(envoye), "annonce_faites", None, False, False))

    if table_exists(db, "hk_digest"):
        for jour, message_id, envoye in db.execute(
            "SELECT delivery_day, message_id, sent_at FROM hk_digest WHERE status = 'sent'"
        ):
            lignes.append((GROUPE, message_id or f"bilan:{jour}", instant(envoye), "bilan", None, False, False))

    messages = {}
    for destinataire, identifiant, moment, type_, body, incertain, par_agent in lignes:
        if moment is None:
            continue
        message = messages.setdefault((destinataire, identifiant), {
            "destinataire": destinataire, "moment": moment, "types": [], "textes": [], "incertain": False,
            "par_agent": False,
        })
        message["moment"] = min(message["moment"], moment)
        message["types"].append(type_)
        message["incertain"] = message["incertain"] or incertain
        message["par_agent"] = message["par_agent"] or par_agent
        if body and masquer(body) not in message["textes"]:
            message["textes"].append(masquer(body))

    return sorted(messages.values(), key=lambda m: m["moment"])


def envois_de_l_agent(db):
    """Numéros des décisions devenues un message, avec leur statut (sent ou ambiguous)."""
    if not table_exists(db, "ob_delivery"):
        return {}
    envoyes = {}
    for cle, statut in db.execute(
        "SELECT delivery_key, status FROM ob_delivery WHERE delivery_key LIKE ? AND status IN ('sent', 'ambiguous')",
        (CLE_AGENT + "%",),
    ):
        suite = str(cle)[len(CLE_AGENT):]
        if suite.isdigit():
            envoyes[int(suite)] = statut
    return envoyes


def lire_decisions(db):
    if not table_exists(db, "ag_decisions"):
        return []

    envoyes = envois_de_l_agent(db)
    decisions = []
    for (numero, membre, declencheur, decision, raison, texte, faits, refus, modele, duree, entree, sortie, repli,
         cree) in db.execute(
        """
        SELECT id, member_id, declencheur, decision, raison, texte, faits_json, refus, modele, duree_ms,
               jetons_entree, jetons_sortie, repli, cree_le
        FROM ag_decisions ORDER BY cree_le, id
        """
    ):
        moment = instant(cree)
        if moment is None:
            continue
        note = re.search(r"\[heure (\d{2}:\d{2})\]$", raison or "")
        try:
            cites = [masquer(f.get("texte")) for f in json.loads(faits or "[]")]
        except (ValueError, AttributeError):
            cites = []
        filtre = (raison or "").removeprefix("filtre:") if (raison or "").startswith("filtre:") else None
        decisions.append({
            "destinataire": GROUPE if membre is None else membre,
            "moment": moment,
            "declencheur": declencheur,
            "decision": decision,
            "filtre": filtre,
            "raison": masquer((raison or "")[:note.start()].strip() if note else raison),
            "heure_voulue": note.group(1) if note else None,
            "texte": masquer(texte),
            "faits_cites": cites,
            "refus": refus.split(",") if refus else [],
            "modele": modele,
            "duree_ms": duree,
            "jetons_entree": entree,
            "jetons_sortie": sortie,
            "repli": bool(repli),
            "envoye": numero in envoyes,
            # Refus au moment d'envoyer (noté par le transport) : le texte fixe est parti à la place.
            "refus_envoi": [m.removeprefix("envoi.") for m in (refus.split(",") if refus else []) if m.startswith("envoi.")],
        })

    return decisions


def lire_tus(db):
    """Lignes que l'agent a tues (statut skipped, motif tu_par_agent) : (destinataire, instant, type)."""
    tus = []
    for table, sujet in (("nm_delivery", "kind"), ("ob_delivery", "obligation || '/' || kind")):
        if not table_exists(db, table) or not {"status_reason", "updated_at"} <= colonnes(db, table):
            continue
        for audience, membre, type_, quand in db.execute(
            f"SELECT audience, member_id, {sujet}, updated_at FROM {table} "
            "WHERE status = 'skipped' AND status_reason = 'tu_par_agent'"
        ):
            moment = instant(quand)
            if moment is not None:
                tus.append({"destinataire": GROUPE if audience == "group" else membre, "moment": moment, "type": type_})
    return tus


def lire_modes(db):
    if not table_exists(db, "ag_pilotage"):
        return {}
    return {cible: etat for cible, etat in db.execute("SELECT cible, etat FROM ag_pilotage WHERE foyer_id = 1")}


def detaille(nom):
    return nom.casefold() in DETAILLES


def releve(db, *, depuis, jusqu_au, personne=None):
    membres = dict(db.execute("SELECT id, name FROM members ORDER BY id"))
    noms = {**membres, GROUPE: GROUPE}
    partis = lire_partis(db)
    decisions = lire_decisions(db)
    tus = lire_tus(db)
    modes = lire_modes(db)

    if personne:
        voulus = {cle for cle, nom in noms.items() if nom.casefold() == personne.casefold()}
        if not voulus:
            raise ValueError(f"Destinataire inconnu. Choix : {', '.join(noms.values())}.")
    else:
        voulus = set(noms)

    def garder(element):
        return element["destinataire"] in voulus and depuis <= element["moment"].date() <= jusqu_au

    partis = [p for p in partis if garder(p)]
    decisions = [d for d in decisions if garder(d)]
    tus = [t for t in tus if garder(t)]
    jours = []

    for jour in sorted({e["moment"].date() for e in partis + decisions + tus}):
        personnes = []
        for cle, nom in noms.items():
            reels = [p for p in partis if p["destinataire"] == cle and p["moment"].date() == jour]
            agent = [d for d in decisions if d["destinataire"] == cle and d["moment"].date() == jour]
            tait = [t for t in tus if t["destinataire"] == cle and t["moment"].date() == jour]
            if not reels and not agent and not tait:
                continue
            complet = detaille(nom)
            personnes.append({
                "nom": nom,
                "parti": [{
                    "heure": heure(p["moment"]),
                    **({"types": p["types"], "textes": p["textes"]} if complet else {}),
                    "incertain": p["incertain"],
                    **({"par_agent": True} if p["par_agent"] else {}),
                } for p in reels],
                "agent": [{
                    "heure": heure(d["moment"]),
                    **({k: v for k, v in d.items() if k not in ("destinataire", "moment", "refus_envoi")} if complet
                       else {"decision": d["decision"], "heure_voulue": d["heure_voulue"]}),
                    **({"envoye": True} if d["envoye"] else {}),
                    **({"refus_envoi": d["refus_envoi"] if complet else True} if d["refus_envoi"] else {}),
                } for d in agent],
                # Les lignes tues : le type seulement pour Alex et le groupe.
                **({"tu_par_agent": [
                    {"heure": heure(t["moment"]), **({"type": t["type"]} if complet else {})} for t in tait
                ]} if tait else {}),
            })
        jours.append({"jour": jour.isoformat(), "jour_en_lettres": jour_en_lettres(jour), "personnes": personnes})

    resume = {}
    for cle, nom in noms.items():
        reels = [p for p in partis if p["destinataire"] == cle]
        agent = [d for d in decisions if d["destinataire"] == cle]
        tait = [t for t in tus if t["destinataire"] == cle]
        if not reels and not agent and not tait:
            continue
        appels = [d for d in agent if d["modele"]]
        durees = [d["duree_ms"] for d in appels if d["duree_ms"] is not None]
        refus = Counter(m for d in agent for m in d["refus"])
        sans_appel = Counter(d["filtre"] for d in agent if d["filtre"])
        if not detaille(nom):
            # Des comptes seulement : un motif (« absent », « pause ») dirait ce qui est privé.
            refus = {}
            sans_appel = {"total": sum(sans_appel.values())} if sans_appel else {}
        resume[nom] = {
            "partis": len(reels),
            "envoyes_par_agent": sum(p["par_agent"] for p in reels),
            "tus_par_agent": len(tait),
            "refus_a_l_envoi": sum(bool(d["refus_envoi"]) for d in agent),
            "aurait_envoye": sum(d["decision"] == "envoyer" and not d["refus"] for d in agent),
            "reporte": sum(d["decision"] == "reporter" and not d["refus"] for d in agent),
            "tu": sum(d["decision"] == "se_taire" and not d["refus"] for d in agent),
            "decisions_refusees": sum(bool([m for m in d["refus"] if not m.startswith("envoi.")]) for d in agent),
            "motifs_de_refus": dict(refus),
            "sans_appel": dict(sans_appel),
            # Replis de la boucle (pas de réponse utilisable), sans les refus à l'envoi comptés plus haut.
            "replis": sum(d["repli"] and not d["refus_envoi"] for d in agent),
            "appels": len(appels),
            "duree_moyenne_ms": round(sum(durees) / len(durees)) if durees else None,
            "jetons_entree": sum(d["jetons_entree"] or 0 for d in appels),
            "jetons_sortie": sum(d["jetons_sortie"] or 0 for d in appels),
        }

    return {
        "lecture_seule": True, "fuseau": "Europe/Paris",
        "depuis": depuis.isoformat(), "jusqu_au": jusqu_au.isoformat(),
        "modes": {noms.get(int(c[1:]) if c[1:].isdigit() else c, c): e for c, e in modes.items()},
        "envois_par_la_boucle": sum(p["par_agent"] for p in partis),
        "jours": jours, "resume": resume,
    }


def blocs_partis(parti):
    for p in parti:
        quoi = ", ".join(p.get("types", ["message"]))
        agent = "ENVOYÉ PAR L'AGENT  " if p.get("par_agent") else ""
        yield f"{p['heure']}  {agent}{quoi}{' (envoi incertain)' if p['incertain'] else ''}"
        for texte in p.get("textes", []):
            yield f"  « {texte} »"


def heure_voulue(d):
    return f" à {d['heure_voulue']}".replace(":", " h ") if d["heure_voulue"] else ""


def blocs_agent(agent, tait=()):
    for t in tait:
        yield f"{t['heure']}  tu par l'agent{', ' + t['type'] if t.get('type') else ''}"
    for d in agent:
        if "raison" not in d:
            decision = d["decision"].replace("_", " ") if d["decision"] else "aucune décision"
            yield f"{d['heure']}  {decision}{heure_voulue(d)}{'  PARTI' if d.get('envoye') else ''}"
            if d.get("refus_envoi"):
                yield "  refusé au moment d'envoyer, le texte fixe est parti"
            continue
        debut = f"{d['heure']}  {d['declencheur']}"
        if d["filtre"]:
            tus = ", rappels répétés tus" if d["decision"] == "se_taire" else ""
            yield f"{debut}  aucun appel, {FILTRES.get(d['filtre'], d['filtre'])}{tus}"
            continue
        if d["decision"] is None:
            yield f"{debut}  pas de réponse utilisable, {d['raison']}"
            continue
        yield f"{debut}  {d['decision'].replace('_', ' ')}{heure_voulue(d)}{'  PARTI' if d.get('envoye') else ''}"
        if d.get("refus_envoi"):
            yield f"  REFUSÉ au moment d'envoyer, le texte fixe est parti, {', '.join(d['refus_envoi'])}"
        refus_boucle = [m for m in d["refus"] if not m.startswith("envoi.")]
        if refus_boucle:
            yield f"  REFUSÉ par les garde-fous, {', '.join(refus_boucle)}"
        yield f"  pourquoi, {d['raison']}"
        if d["texte"]:
            yield f"  « {d['texte']} »"


def en_texte(donnees, largeur=150):
    colonne = max(30, (largeur - 7) // 2)

    def plier(blocs):
        lignes = []
        for bloc in blocs:
            marge = len(bloc) - len(bloc.lstrip(" "))
            lignes += textwrap.wrap(
                bloc, colonne, subsequent_indent=" " * (marge + 2)
            ) or [""]
        return lignes or ["rien"]

    modes = donnees.get("modes", {})
    sortie = [
        "Boucle à blanc et agent actif, lecture seule. Ce script n'envoie rien.",
        "Modes. " + (", ".join(f"{nom} {etat}" for nom, etat in modes.items()) if modes else "aucun destinataire piloté")
        + f". Messages envoyés par l'agent sur la période, {donnees['envois_par_la_boucle']}.",
        f"Du {jour_en_lettres(date.fromisoformat(donnees['depuis']))} "
        f"au {jour_en_lettres(date.fromisoformat(donnees['jusqu_au']))}.",
    ]

    if not donnees["jours"]:
        sortie.append("Aucun message parti et aucune décision sur la période.")

    for jour in donnees["jours"]:
        sortie += ["", jour["jour_en_lettres"].capitalize()]
        for personne in jour["personnes"]:
            sortie.append(f"  {personne['nom']}")
            sortie.append(f"    {'PARTI RÉELLEMENT':<{colonne}} | CE QUE L'AGENT A DÉCIDÉ")
            for gauche, droite in zip_longest(
                plier(blocs_partis(personne["parti"])),
                plier(blocs_agent(personne["agent"], personne.get("tu_par_agent", ()))), fillvalue=""
            ):
                sortie.append(f"    {gauche:<{colonne}} | {droite}".rstrip())

    if donnees["resume"]:
        sortie += ["", "Résumé"]
        for nom, r in donnees["resume"].items():
            sortie.append(
                f"  {nom}. Partis {r['partis']}, dont envoyés par l'agent {r['envoyes_par_agent']}. "
                f"Agent, envoyer {r['aurait_envoye']}, reporter {r['reporte']}, "
                f"se taire {r['tu']}, tus pour de bon {r['tus_par_agent']}, refusées {r['decisions_refusees']}, "
                f"refusées à l'envoi {r['refus_a_l_envoi']}, replis de la boucle {r['replis']}, "
                f"appels {r['appels']}, jetons {r['jetons_entree']} et {r['jetons_sortie']}."
            )
            if r["motifs_de_refus"]:
                sortie.append("    Refus. " + ", ".join(f"{m} {n}" for m, n in r["motifs_de_refus"].items()) + ".")
            if r["sans_appel"]:
                sortie.append(
                    "    Sans appel. " + ", ".join(f"{FILTRES.get(m, m)} {n}" for m, n in r["sans_appel"].items()) + "."
                )

    return "\n".join(sortie)


def lire_jour(texte):
    try:
        return date.fromisoformat(texte)
    except ValueError:
        raise argparse.ArgumentTypeError("date attendue au format AAAA-MM-JJ") from None


def main(argv=None):
    parser = argparse.ArgumentParser(description="Relevé de la boucle à blanc et de l'agent actif (lecture seule).")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="base SQLite à lire")
    parser.add_argument("--jours", type=int, default=7, help="nombre de jours jusqu'à la fin (7)")
    parser.add_argument("--depuis", type=lire_jour, help="premier jour, AAAA-MM-JJ")
    parser.add_argument("--jusqu-au", type=lire_jour, dest="jusqu_au", help="dernier jour, AAAA-MM-JJ")
    parser.add_argument("--personne", help="un prénom, ou groupe")
    parser.add_argument("--format", choices=("texte", "json"), default="texte")
    parser.add_argument("--largeur", type=int, default=150, help="largeur de l'affichage texte")
    args = parser.parse_args(argv)

    if args.jours < 1:
        print("--jours doit être au moins 1.", file=sys.stderr)
        return 2
    if not args.db.is_file():
        print("Base introuvable.", file=sys.stderr)
        return 2

    jusqu_au = args.jusqu_au or datetime.now(TZ).date()
    depuis = args.depuis or jusqu_au - timedelta(days=args.jours - 1)

    if jusqu_au < depuis:
        print("--jusqu-au est avant --depuis.", file=sys.stderr)
        return 2

    uri = args.db.resolve().as_uri() + "?mode=ro"
    db = None
    try:
        db = sqlite3.connect(uri, uri=True, timeout=5)
        db.execute("PRAGMA query_only = ON")
        donnees = releve(db, depuis=depuis, jusqu_au=jusqu_au, personne=args.personne)
    except ValueError as erreur:
        print(str(erreur), file=sys.stderr)
        return 2
    except sqlite3.Error as erreur:
        print(f"Base illisible ({erreur.__class__.__name__}).", file=sys.stderr)
        return 2
    finally:
        if db is not None:
            db.close()

    if args.format == "json":
        print(json.dumps(donnees, ensure_ascii=False, indent=2))
    else:
        print(en_texte(donnees, args.largeur))

    return 0


if __name__ == "__main__":
    sys.exit(main())
