#!/usr/bin/env python3
"""
Housekeeper — contrôle du regroupement des messages (E02, story 2.6).
Lecture seule : aucune écriture dans la base, aucun envoi.

Un message regroupé est un message dont plusieurs lignes de nm_delivery et
d'ob_delivery partagent le même message_id. Ce contrôle vérifie trois choses :

1. aucun message_id n'est partagé par deux destinataires (un message regroupé
   n'a qu'un destinataire : une personne, ou le groupe) ;
2. au plus un message regroupé par destinataire et par moment (matin avant
   12 h 00, soir de 18 h 00 à 18 h 59, heure de Paris, selon l'envoi) ;
3. aucune ligne regroupable n'a expiré (day_passed) depuis que la fonction
   « regroupement » est allumée : une ligne qui attendait sa voisine ne doit
   jamais se perdre.

Rien de privé n'est affiché : ni numéro, ni identifiant WhatsApp, ni texte de
message. Seuls des nombres, des types de message et des numéros de membre.

Code de sortie : 0 si tout est conforme, 1 si un écart est relevé, 2 si la
base est illisible.

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_controle_regroupement.py
    python3 scripts/hk_controle_regroupement.py --db /chemin/vers/copie.sqlite
    python3 scripts/hk_controle_regroupement.py --format json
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
TZ = ZoneInfo("Europe/Paris")
FONCTION = "regroupement"

# Types regroupables (app/src/regroupement.js, fonction regroupable).
REGROUPABLES_NM = ("cleaning_assignment", "cleaning_reminder", "cleaning_announcement")
REGROUPABLES_OB = ("initiative", "calendar_reminder", "retard_alert", "turn_nudge", "weekly_planning")


def table_existe(db, nom):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (nom,)
    ).fetchone() is not None


def moment(envoye_le):
    """Moment de Paris d'un envoi : matin, soir, ou l'heure seule."""
    try:
        heure = datetime.fromisoformat(envoye_le.replace("Z", "+00:00")).astimezone(TZ)
    except (AttributeError, ValueError):
        return "inconnu"
    texte = heure.strftime("%H:%M")
    if texte < "12:00":
        return "matin"
    if "18:00" <= texte < "19:00":
        return "soir"
    return f"heure {texte}"


def lignes_envoyees(db):
    """Lignes envoyées avec un message_id : (message_id, table, type, destinataire, jour, envoye_le)."""
    lignes = []
    for table, colonne_membre in (("nm_delivery", "member_id"), ("ob_delivery", "member_id")):
        if not table_existe(db, table):
            continue
        for message_id, kind, audience, membre, jour, envoye_le in db.execute(
            f"""
            SELECT message_id, kind, audience, {colonne_membre}, delivery_day, sent_at
            FROM {table}
            WHERE status = 'sent' AND message_id IS NOT NULL
            """
        ):
            destinataire = "groupe" if audience == "group" else f"membre {membre}"
            lignes.append((message_id, table, kind, destinataire, jour, envoye_le))
    return lignes


def controler(db):
    lignes = lignes_envoyees(db)
    par_message = {}
    for message_id, table, kind, destinataire, jour, envoye_le in lignes:
        par_message.setdefault(message_id, []).append((table, kind, destinataire, jour, envoye_le))

    regroupes = {mid: items for mid, items in par_message.items() if len(items) >= 2}

    # 1. Un destinataire par message.
    partages = []
    for mid, items in sorted(regroupes.items()):
        destinataires = sorted({d for _, _, d, _, _ in items})
        if len(destinataires) > 1:
            partages.append({"message": mid[:12], "destinataires": destinataires})

    # 2. Au plus un message regroupé par destinataire, par jour et par moment.
    par_moment = {}
    for mid, items in regroupes.items():
        _, _, destinataire, jour, envoye_le = items[0]
        par_moment.setdefault((destinataire, jour, moment(envoye_le)), []).append(mid)
    doubles = [
        {"destinataire": d, "jour": j, "moment": m, "messages": len(mids)}
        for (d, j, m), mids in sorted(par_moment.items()) if len(mids) > 1
    ]

    # 3. Aucune ligne regroupable expirée depuis l'allumage de la fonction.
    expirees = []
    allumee = None
    depuis = None
    if table_existe(db, "sw_fonctions"):
        ligne = db.execute(
            "SELECT allumee, mis_a_jour FROM sw_fonctions WHERE nom = ?", (FONCTION,)
        ).fetchone()
        if ligne:
            allumee, depuis = bool(ligne[0]), ligne[1]
    if allumee and depuis:
        for table, kinds in (("nm_delivery", REGROUPABLES_NM), ("ob_delivery", REGROUPABLES_OB)):
            if not table_existe(db, table):
                continue
            marques = ",".join("?" for _ in kinds)
            for kind, jour, n in db.execute(
                f"""
                SELECT kind, delivery_day, COUNT(*) FROM {table}
                WHERE status = 'expired' AND status_reason = 'day_passed'
                  AND kind IN ({marques}) AND updated_at >= ?
                GROUP BY kind, delivery_day ORDER BY delivery_day, kind
                """,
                (*kinds, depuis),
            ):
                expirees.append({"table": table, "type": kind, "jour": jour, "lignes": n})

    ecarts = len(partages) + len(doubles) + len(expirees)
    return {
        "fonction_allumee": allumee,
        "messages_regroupes": len(regroupes),
        "lignes_regroupees": sum(len(items) for items in regroupes.values()),
        "message_id_partage_entre_destinataires": partages,
        "plusieurs_messages_regroupes_au_meme_moment": doubles,
        "lignes_expirees_depuis_l_allumage": expirees,
        "conforme": ecarts == 0,
    }


def texte(donnees):
    etat = {True: "allumée", False: "éteinte", None: "sans ligne (éteinte)"}[donnees["fonction_allumee"]]
    sortie = [
        f"Fonction regroupement : {etat}.",
        f"Messages regroupés envoyés : {donnees['messages_regroupes']} "
        f"({donnees['lignes_regroupees']} lignes).",
    ]
    for cle, titre in (
        ("message_id_partage_entre_destinataires", "Identifiant partagé entre destinataires"),
        ("plusieurs_messages_regroupes_au_meme_moment", "Plusieurs messages regroupés au même moment"),
        ("lignes_expirees_depuis_l_allumage", "Lignes regroupables expirées depuis l'allumage"),
    ):
        elements = donnees[cle]
        sortie.append(f"{titre} : {len(elements) if elements else 'aucun'}.")
        for element in elements:
            sortie.append("  - " + ", ".join(f"{k} {v}" for k, v in element.items()))
    sortie.append("Conforme." if donnees["conforme"] else "Écart relevé.")
    return "\n".join(sortie)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="base SQLite, ouverte en lecture seule")
    parser.add_argument("--format", choices=["texte", "json"], default="texte")
    args = parser.parse_args(argv)

    if not args.db.is_file():
        print(f"Base introuvable : {args.db.name}.", file=sys.stderr)
        return 2
    db = None
    try:
        db = sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True)
        db.execute("PRAGMA query_only = ON")
        donnees = controler(db)
    except sqlite3.Error as erreur:
        print(f"Lecture impossible de la base : {erreur}", file=sys.stderr)
        return 2
    finally:
        if db is not None:
            db.close()

    if args.format == "json":
        print(json.dumps(donnees, ensure_ascii=False, indent=2))
    else:
        print(texte(donnees))
    return 0 if donnees["conforme"] else 1


if __name__ == "__main__":
    sys.exit(main())
