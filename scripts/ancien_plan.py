#!/usr/bin/env python3
"""
Lit le plan de l'ancien moteur (Python) et l'écrit en JSON pour la comparaison
avec le calcul des tours à blanc (app/tools/toursABlanc.js, E01 story 1.2).

Lecture seule : la base est ouverte en mode « ro », aucune écriture, aucun
envoi. Refuse la vraie base (data/housekeeper.sqlite) : on lit une copie.

Sortie : un objet JSON avec les membres dans l'ordre, les cycles du plan déjà
posés (avec l'état de leurs tâches), les répartitions que l'ancien générateur
donnerait ensuite, les passages déclarés depuis la base, et les tours calendaires
(volets) et du samedi (textiles) de l'ancienne règle.

Usage :
  python3 scripts/ancien_plan.py --db <copie.sqlite> --du 2026-12-21 [--jours 60]
      [--cycles 3] [--sortie ancien.json]
"""

import argparse
import json
import os
import sqlite3
import sys
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "engine"))

import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402
import obligation_rules as obligations  # noqa: E402

REAL_DB = ROOT / "data" / "housekeeper.sqlite"
TACHES = {
    "bins": "poubelles",
    "dishwasher": "lave_vaisselle",
    "vacuum_regular": "aspirateur",
    "shutters": "volets",
    "laundry": "textiles",
}
ETATS = {"completed": "fait", "pending": "prévu", "cancelled": "annulé"}


class Refus(Exception):
    pass


def refuser_vraie_base(chemin):
    chemin = Path(chemin)

    if not chemin.exists():
        raise Refus(f"Base introuvable : {chemin.name}")

    if chemin.resolve() == REAL_DB.resolve():
        raise Refus("Refus : c'est la vraie base. Lance ce script sur une copie.")

    try:
        if os.path.samefile(chemin, REAL_DB):
            raise Refus("Refus : c'est la vraie base. Lance ce script sur une copie.")
    except FileNotFoundError:
        pass


def ouvrir(chemin):
    refuser_vraie_base(chemin)
    uri = f"file:{Path(chemin).resolve().as_posix()}?mode=ro"
    db = sqlite3.connect(uri, uri=True)
    db.execute("PRAGMA query_only = ON")

    return db


def echeance_de(db, dimanche):
    ligne = db.execute(
        "SELECT deadline_day FROM tg_cycle_overrides WHERE cycle_sunday = ?",
        (dimanche.isoformat(),),
    ).fetchone() if variants.table_present(db, "tg_cycle_overrides") else None

    return ligne[0] if ligne else (dimanche + timedelta(days=6)).isoformat()


def cycles_poses(db, membres):
    base, plan = variants.load_plan_slots(db, membres)
    resultat = []
    dimanche = base

    while dimanche < variants.VARIANTS_START:
        repartition = variants.effective_allocation(db, dimanche, membres)
        taches = {}

        for code, titulaire in repartition.items():
            ligne = db.execute(
                "SELECT status, completed_by FROM tm_tasks WHERE id = ?",
                (f"cleaning:{dimanche.isoformat()}:{code}",),
            ).fetchone()
            etat = ETATS.get(ligne[0], "prévu") if ligne else "prévu"
            taches[code] = {
                "titulaire": titulaire,
                "etat": etat,
                "auteur": ligne[1] if ligne and etat == "fait" else None,
            }

        resultat.append({
            "dimanche": dimanche.isoformat(),
            "echeance": echeance_de(db, dimanche),
            "taches": taches,
        })
        dimanche += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    return resultat, [
        {code: info["titulaire"] for code, info in cycle["taches"].items()}
        for cycle in resultat
    ]


def generateur(db, membres, historique, nombre):
    suivants = variants.generate(historique, tuple(membres), nombre)
    dimanche = variants.VARIANTS_START
    resultat = []

    for repartition in suivants:
        resultat.append({"dimanche": dimanche.isoformat(), "repartition": dict(repartition)})
        dimanche += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    return resultat


def passages(db):
    voids = {
        ligne[0] for ligne in db.execute("SELECT event_id FROM ob_event_voids")
    } if variants.table_present(db, "ob_event_voids") else set()
    resultat = []

    for ligne in db.execute(
        "SELECT id, obligation, action, day, performed_by FROM ob_events ORDER BY day, id"
    ):
        if ligne[0] in voids or ligne[2] != "done" or ligne[1] not in TACHES:
            continue

        resultat.append({
            "id": ligne[0], "tache": TACHES[ligne[1]], "jour": ligne[3], "auteur": ligne[4],
        })

    return resultat


def volets(config, du, jours):
    resultat = {}

    for i in range(jours):
        jour = du + timedelta(days=i)
        resultat[jour.isoformat()] = obligations.calendar_scheduled(config, "shutters", jour)

    return resultat


def textiles(config, du, jours):
    resultat = {}

    for i in range(jours):
        jour = du + timedelta(days=i)
        tour = obligations.saturday_turn(config, "laundry", jour)

        if tour["eligible"]:
            resultat[jour.isoformat()] = tour["holder"]

    return resultat


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--db", required=True, help="copie de la base (jamais la vraie)")
    parser.add_argument("--config", default=str(obligations.DEFAULT_CONFIG))
    parser.add_argument("--du", required=True, help="premier jour (AAAA-MM-JJ)")
    parser.add_argument("--jours", type=int, default=60)
    parser.add_argument("--cycles", type=int, default=3, help="cycles à générer après le plan")
    parser.add_argument("--sortie", help="fichier de sortie (sinon la sortie standard)")
    args = parser.parse_args(argv)

    try:
        du = date.fromisoformat(args.du)
        config = obligations.load_config(args.config)
        membres = list(config["order"])
        db = ouvrir(args.db)
        cycles, historique = cycles_poses(db, membres)
        contenu = {
            "version": 1,
            "membres": membres,
            "cycles": cycles,
            "generateur": generateur(db, membres, historique, args.cycles),
            "evenements": passages(db),
            "volets": volets(config, du, args.jours),
            "textiles": textiles(config, du, args.jours),
        }
    except (Refus, ValueError, sqlite3.Error, OSError) as erreur:
        print(json.dumps({"ok": False, "erreur": str(erreur)}, ensure_ascii=False), file=sys.stderr)

        return 2

    texte = json.dumps(contenu, ensure_ascii=False, indent=2, sort_keys=True) + "\n"

    if args.sortie:
        Path(args.sortie).write_text(texte, encoding="utf-8")
    else:
        sys.stdout.write(texte)

    return 0


if __name__ == "__main__":
    sys.exit(main())
