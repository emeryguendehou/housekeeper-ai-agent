#!/usr/bin/env python3
"""
Housekeeper — relevé des messages non sollicités par semaine (E02, story 2.1,
mesure d'OKR-4). Lecture seule : aucune écriture dans la base, aucun envoi.

Pour chaque semaine et chaque personne, le relevé compte les messages PRIVÉS
que l'agent a envoyés de sa propre initiative. Les messages au groupe sont
comptés à part, hors du compte par personne.

Ce qui est lu (messages dont l'état est « sent », jamais les « ambigus » ni
les « réservés ») :
- nm_delivery : annonce du grand ménage, attributions, rappels, présentation,
  avis d'attestation, relance de vérification ;
- ob_delivery : volets, aspirateur d'entretien, initiatives, accords, recherches de remplaçant ;
- hk_done_announce_batch : annonce au groupe des tâches déclarées faites ;
- hk_digest : bilan du dimanche au groupe.

Règles de compte :
- un message qui regroupe plusieurs sujets (plusieurs lignes du journal avec le
  même message_id et le même destinataire) compte pour 1 ;
- les réponses à un message reçu et les réactions (file wa_sortie) ne sont pas
  des messages non sollicités : exclues, simplement dénombrées à part ;
- les relances d'aspirateur du jour même (aspirateur d'entretien, envoyées le
  jour prévu) sont exclues du compte par personne ; leur nombre est affiché à
  côté. Avec --compter-aspirateur, elles sont comptées.

Rien de privé n'est affiché : ni numéro, ni identifiant WhatsApp, ni texte de
message. Seuls des prénoms (ou « Membre N » avec --anonyme) et des nombres.

Semaine : du lundi au dimanche (heure de Paris) ; --debut-semaine dimanche
donne des semaines du dimanche au samedi, comme les cycles du grand ménage.

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_messages_semaine.py
    python3 scripts/hk_messages_semaine.py --db /chemin/vers/copie.sqlite
    python3 scripts/hk_messages_semaine.py --format json --anonyme
"""

import argparse
import json
import re
import sqlite3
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

GROUPE = "groupe"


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
        match = re.match(
            r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$",
            str(text).strip(),
        )
        if not match:
            return None
        zone = match.group(3) or "+00:00"
        zone = "+00:00" if zone == "Z" else zone
        try:
            moment = datetime.fromisoformat(f"{match.group(1)}T{match.group(2)}{zone}")
        except ValueError:
            return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(TZ)


def debut_de_semaine(jour, premier):
    """premier = 'lundi' ou 'dimanche'."""
    decalage = jour.weekday() if premier == "lundi" else (jour.weekday() + 1) % 7
    return jour - timedelta(days=decalage)


def jour_en_lettres(jour):
    return f"{JOURS[jour.weekday()]} {jour.day} {MOIS[jour.month - 1]} {jour.year}"


def lire_membres(db):
    if not table_exists(db, "members"):
        return {}
    return {
        row[0]: row[1]
        for row in db.execute("SELECT id, name FROM members ORDER BY id")
    }


def lire_actifs(db):
    if not table_exists(db, "members"):
        return set()
    return {row[0] for row in db.execute("SELECT id FROM members WHERE active = 1")}


def lire_envois(db):
    """Une entrée par ligne envoyée du journal : destinataire, type, instant."""
    envois = []

    if table_exists(db, "nm_delivery"):
        for key, kind, audience, member_id, day, message_id, sent_at in db.execute(
            """
            SELECT delivery_key, kind, audience, member_id, delivery_day,
                   message_id, sent_at
            FROM nm_delivery WHERE status = 'sent'
            """
        ):
            envois.append({
                "source": "nm_delivery", "cle": key, "type": kind,
                "destinataire": GROUPE if audience == "group" else member_id,
                "message_id": message_id, "instant": parse_instant(sent_at),
                "aspirateur_du_jour": False,
            })

    if table_exists(db, "ob_delivery"):
        for key, obligation, kind, audience, member_id, day, message_id, sent_at in db.execute(
            """
            SELECT delivery_key, obligation, kind, audience, member_id,
                   delivery_day, message_id, sent_at
            FROM ob_delivery WHERE status = 'sent'
            """
        ):
            instant = parse_instant(sent_at)
            # E02 story 2.7 : les relances du jour (turn_relance) sont des relances de l'aspirateur du jour comme
            # le premier message ; le rappel d'un passage partiel (turn_partial) est compté comme les autres.
            relance_aspirateur = (
                obligation == "vacuum_regular" and kind in ("turn_nudge", "turn_relance")
            )
            meme_jour = bool(
                relance_aspirateur and instant is not None
                and instant.date().isoformat() == day
            )
            envois.append({
                "source": "ob_delivery", "cle": key,
                "type": f"{obligation}/{kind}",
                "destinataire": GROUPE if audience == "group" else member_id,
                "message_id": message_id, "instant": instant,
                "aspirateur_du_jour": meme_jour,
            })

    if table_exists(db, "hk_done_announce_batch"):
        for batch_id, message_id, sent_at in db.execute(
            "SELECT id, message_id, sent_at FROM hk_done_announce_batch WHERE status = 'sent'"
        ):
            envois.append({
                "source": "hk_done_announce_batch", "cle": f"batch:{batch_id}",
                "type": "annonce_faites", "destinataire": GROUPE,
                "message_id": message_id, "instant": parse_instant(sent_at),
                "aspirateur_du_jour": False,
            })

    if table_exists(db, "hk_digest"):
        for day, message_id, sent_at in db.execute(
            "SELECT delivery_day, message_id, sent_at FROM hk_digest WHERE status = 'sent'"
        ):
            envois.append({
                "source": "hk_digest", "cle": f"digest:{day}",
                "type": "bilan", "destinataire": GROUPE,
                "message_id": message_id, "instant": parse_instant(sent_at),
                "aspirateur_du_jour": False,
            })

    return envois


def lire_reponses(db):
    """Instants des réponses envoyées (wa_sortie), exclues du compte."""
    instants = []
    if not table_exists(db, "wa_sortie"):
        return instants
    for (created,) in db.execute(
        "SELECT cree_le FROM wa_sortie WHERE etat = 'envoyé' AND cle LIKE 'reply:%'"
    ):
        instant = parse_instant(created)
        if instant is not None:
            instants.append(instant)
    return instants


def regrouper(envois):
    """Un message = (destinataire, message_id) ; sans message_id, un par ligne."""
    messages = {}
    ignores = 0
    for envoi in envois:
        if envoi["instant"] is None:
            ignores += 1
            continue
        if envoi["message_id"]:
            cle = (envoi["destinataire"], "m", envoi["message_id"])
        else:
            cle = (envoi["destinataire"], "l", envoi["source"], envoi["cle"])
        message = messages.setdefault(cle, {
            "destinataire": envoi["destinataire"],
            "instant": envoi["instant"],
            "types": [],
            "aspirateur_du_jour": True,
        })
        message["instant"] = min(message["instant"], envoi["instant"])
        message["types"].append(envoi["type"])
        # Le message n'est « une relance d'aspirateur du jour » que si tous ses
        # sujets le sont ; un sujet de plus et il compte pour 1.
        message["aspirateur_du_jour"] = (
            message["aspirateur_du_jour"] and envoi["aspirateur_du_jour"]
        )
    return list(messages.values()), ignores


def releve(db, *, debut_semaine="lundi", depuis=None, jusqu_au=None,
           aujourd_hui=None, compter_aspirateur=False, anonyme=False):
    membres = lire_membres(db)
    actifs = lire_actifs(db)
    messages, ignores = regrouper(lire_envois(db))
    reponses = lire_reponses(db)
    aujourd_hui = aujourd_hui or datetime.now(TZ).date()

    def etiquette(member_id):
        if anonyme:
            return f"Membre {member_id}"
        return membres.get(member_id, f"membre inconnu {member_id}")

    jours_vus = [m["instant"].date() for m in messages] + [r.date() for r in reponses]
    if not jours_vus and depuis is None:
        return {
            "lecture_seule": True, "fuseau": "Europe/Paris",
            "debut_semaine": debut_semaine, "semaines": [], "resume": {},
            "lignes_sans_date": ignores,
        }
    premier_jour = depuis or min(jours_vus)
    dernier_jour = jusqu_au or max(max(jours_vus, default=premier_jour), aujourd_hui)
    if dernier_jour < premier_jour:
        raise ValueError("--jusqu-au est avant --depuis.")

    semaines = []
    debut = debut_de_semaine(premier_jour, debut_semaine)
    fin_de_boucle = debut_de_semaine(dernier_jour, debut_semaine)
    while debut <= fin_de_boucle:
        semaines.append(debut)
        debut += timedelta(days=7)

    par_semaine = defaultdict(lambda: {
        "prive": defaultdict(lambda: {"compte": 0, "aspirateur_exclu": 0, "types": defaultdict(int)}),
        "groupe": {"compte": 0, "types": defaultdict(int)},
        "reponses_exclues": 0,
    })
    for message in messages:
        jour = message["instant"].date()
        if not (premier_jour <= jour <= dernier_jour):
            continue
        semaine = par_semaine[debut_de_semaine(jour, debut_semaine)]
        types = sorted(set(message["types"]))
        if message["destinataire"] == GROUPE:
            semaine["groupe"]["compte"] += 1
            for type_ in types:
                semaine["groupe"]["types"][type_] += 1
            continue
        ligne = semaine["prive"][message["destinataire"]]
        if message["aspirateur_du_jour"] and not compter_aspirateur:
            ligne["aspirateur_exclu"] += 1
            continue
        ligne["compte"] += 1
        for type_ in types:
            ligne["types"][type_] += 1
    for reponse in reponses:
        jour = reponse.date()
        if premier_jour <= jour <= dernier_jour:
            par_semaine[debut_de_semaine(jour, debut_semaine)]["reponses_exclues"] += 1

    sortie_semaines = []
    maxima = defaultdict(int)
    totaux = defaultdict(int)
    nb_semaines_completes = 0
    for debut in semaines:
        fin = debut + timedelta(days=6)
        donnees = par_semaine.get(debut)
        en_cours = fin >= aujourd_hui
        ids = set(actifs)
        if donnees:
            ids |= set(donnees["prive"].keys())
        prive = []
        for member_id in sorted(ids, key=lambda i: (str(etiquette(i)).lower(), str(i))):
            ligne = donnees["prive"].get(member_id) if donnees else None
            prive.append({
                "personne": etiquette(member_id),
                "compte": ligne["compte"] if ligne else 0,
                "aspirateur_du_jour_exclu": ligne["aspirateur_exclu"] if ligne else 0,
                "par_type": dict(sorted(ligne["types"].items())) if ligne else {},
            })
        groupe = {
            "compte": donnees["groupe"]["compte"] if donnees else 0,
            "par_type": dict(sorted(donnees["groupe"]["types"].items())) if donnees else {},
        }
        sortie_semaines.append({
            "du": debut.isoformat(), "au": fin.isoformat(),
            "en_cours": en_cours,
            "prive": prive, "groupe": groupe,
            "reponses_exclues": donnees["reponses_exclues"] if donnees else 0,
        })
        if not en_cours:
            nb_semaines_completes += 1
            for ligne in prive:
                maxima[ligne["personne"]] = max(maxima[ligne["personne"]], ligne["compte"])
                totaux[ligne["personne"]] += ligne["compte"]

    resume = {
        "semaines_completes": nb_semaines_completes,
        "maximum_par_personne": dict(sorted(maxima.items())),
        "moyenne_par_personne": {
            nom: round(total / nb_semaines_completes, 2)
            for nom, total in sorted(totaux.items())
        } if nb_semaines_completes else {},
    }
    return {
        "lecture_seule": True, "fuseau": "Europe/Paris",
        "debut_semaine": debut_semaine,
        "aspirateur_du_jour": "compté" if compter_aspirateur else "exclu",
        "semaines": sortie_semaines, "resume": resume,
        "lignes_sans_date": ignores,
    }


def en_texte(donnees):
    lignes = [
        "Messages non sollicités par semaine (lecture seule, aucun texte ni numéro).",
        f"Semaines du {donnees['debut_semaine']} au "
        f"{'dimanche' if donnees['debut_semaine'] == 'lundi' else 'samedi'}, heure de Paris. "
        f"Relances d'aspirateur du jour : {donnees.get('aspirateur_du_jour', 'exclues')}.",
        "",
    ]
    if not donnees["semaines"]:
        lignes.append("Aucun message envoyé dans le journal.")
        return "\n".join(lignes)
    for semaine in donnees["semaines"]:
        du = date.fromisoformat(semaine["du"])
        au = date.fromisoformat(semaine["au"])
        marque = " (semaine en cours, incomplète)" if semaine["en_cours"] else ""
        lignes.append(f"Du {jour_en_lettres(du)} au {jour_en_lettres(au)}{marque}")
        for ligne in semaine["prive"]:
            detail = ", ".join(f"{k} {v}" for k, v in ligne["par_type"].items())
            extra = []
            if detail:
                extra.append(detail)
            if ligne["aspirateur_du_jour_exclu"]:
                extra.append(f"aspirateur du jour exclu {ligne['aspirateur_du_jour_exclu']}")
            lignes.append(
                f"  {ligne['personne']:<16} {ligne['compte']:>3}"
                + (f"   ({' ; '.join(extra)})" if extra else "")
            )
        groupe = semaine["groupe"]
        detail = ", ".join(f"{k} {v}" for k, v in groupe["par_type"].items())
        lignes.append(
            f"  {'Groupe (à part)':<16} {groupe['compte']:>3}"
            + (f"   ({detail})" if detail else "")
        )
        lignes.append(f"  Réponses exclues du compte : {semaine['reponses_exclues']}")
        lignes.append("")
    resume = donnees["resume"]
    if resume.get("semaines_completes"):
        lignes.append(f"Sur {resume['semaines_completes']} semaine(s) complète(s) :")
        for nom, maximum in resume["maximum_par_personne"].items():
            moyenne = resume["moyenne_par_personne"][nom]
            lignes.append(f"  {nom:<16} maximum {maximum}, moyenne {moyenne}")
    else:
        lignes.append("Aucune semaine complète pour l'instant.")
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
    parser.add_argument("--jusqu-au", dest="jusqu_au", type=lire_jour, default=None,
                        help="AAAA-MM-JJ")
    parser.add_argument("--debut-semaine", choices=["lundi", "dimanche"], default="lundi")
    parser.add_argument("--aujourdhui", type=lire_jour, default=None,
                        help="jour de référence pour « semaine en cours » (essais)")
    parser.add_argument("--compter-aspirateur", action="store_true",
                        help="compter aussi les relances d'aspirateur du jour")
    parser.add_argument("--anonyme", action="store_true",
                        help="« Membre N » à la place des prénoms")
    args = parser.parse_args(argv)

    if not args.db.is_file():
        print(f"Base introuvable : {args.db.name}.", file=sys.stderr)
        return 2
    uri = args.db.resolve().as_uri() + "?mode=ro"
    db = None
    try:
        db = sqlite3.connect(uri, uri=True)
        db.execute("PRAGMA query_only = ON")
        donnees = releve(
            db, debut_semaine=args.debut_semaine, depuis=args.depuis,
            jusqu_au=args.jusqu_au, aujourd_hui=args.aujourdhui,
            compter_aspirateur=args.compter_aspirateur, anonyme=args.anonyme,
        )
    except sqlite3.Error as error:
        print(f"Lecture impossible de la base : {error}", file=sys.stderr)
        return 2
    except ValueError as error:
        print(str(error), file=sys.stderr)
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
