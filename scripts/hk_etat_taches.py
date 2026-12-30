#!/usr/bin/env python3
"""Conserve l'état des tâches et des tours, et montre ce qui a changé depuis.

    python3 scripts/hk_etat_taches.py sauver
    python3 scripts/hk_etat_taches.py comparer backups/etat-taches-AAAAMMJJ-HHMM/etat.json

La base n'est ouverte qu'en lecture. Aucun texte de message ni identifiant WhatsApp n'est écrit.
« sauver » crée un dossier privé avec etat.json (complet) et etat.md (lisible, pour remettre les tours à la main).
"""

import argparse
import datetime
import json
import os
import sqlite3
import sys
from pathlib import Path

RACINE = Path(__file__).resolve().parents[1]
BASE = RACINE / "data" / "housekeeper.sqlite"

PREFIXES = ("tm_", "tr_", "fo_")
AUTRES = (
    "ob_events", "ob_event_voids", "ob_baselines", "ob_calendar_overrides", "ob_switches",
    "sw_fonctions", "ag_pilotage", "rg_snapshots",
)


def lire(base):
    db = sqlite3.connect(f"file:{base}?mode=ro", uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    try:
        db.execute("BEGIN")  # une seule photo cohérente
        presentes = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
        tables = {
            t: [dict(r) for r in db.execute(f'SELECT * FROM "{t}"')]
            for t in presentes
            if t.startswith(PREFIXES) or t in AUTRES
        }
        membres = {str(r[0]): r[1] for r in db.execute("SELECT id, name FROM members")}
    finally:
        db.close()
    return {"pris_le": datetime.datetime.now().isoformat(timespec="seconds"), "membres": membres, "tables": tables}


def nom(etat, membre):
    return "personne" if membre is None else etat["membres"].get(str(membre), f"membre {membre}")


def texte_lisible(etat):
    t = etat["tables"]
    tours = t.get("tr_tours", [])
    lignes = [f"# État des tâches et des tours, {etat['pris_le']}", ""]

    lignes += ["## Grand ménage, par cycle", ""]
    for cycle in sorted(t.get("tr_cycles", []), key=lambda c: c["dimanche"]):
        lignes.append(f"### Cycle du {cycle['dimanche']}, échéance {cycle['echeance']} ({cycle['etat']})")
        for tour in sorted((x for x in tours if x["cycle_id"] == cycle["id"]), key=lambda x: x["tache"]):
            fait = f", fait par {nom(etat, tour['auteur_id'])}" if tour["auteur_id"] is not None else ""
            lignes.append(f"- {tour['tache']} : {nom(etat, tour['titulaire_id'])}, {tour['etat']}{fait}")
        lignes.append("")

    lignes += ["## Tâches du quotidien, les dix derniers tours de chacune", ""]
    quotidien = [x for x in tours if x["cycle_id"] is None]
    for tache in sorted({x["tache"] for x in quotidien}):
        lignes.append(f"### {tache}")
        de_la_tache = sorted((x for x in quotidien if x["tache"] == tache), key=lambda x: (x["jour"] or "", x["id"]))
        for tour in de_la_tache[-10:]:
            fait = f", fait par {nom(etat, tour['auteur_id'])}" if tour["auteur_id"] is not None else ""
            lignes.append(f"- {tour['jour']} : {nom(etat, tour['titulaire_id'])}, {tour['etat']}{fait}")
        lignes.append("")

    lignes += ["## Dettes de tour encore ouvertes", ""]
    dettes = [d for d in t.get("tr_dettes", []) if not d.get("annulee_le") and not d.get("soldee_par_tour_id")]
    lignes += [f"- {nom(etat, d['remplacant_id'])} a remplacé {nom(etat, d['remplace_id'])} ({d['tache']})" for d in dettes] or ["- aucune"]

    lignes += ["", "## Fonctions et agent", ""]
    for f in sorted(t.get("sw_fonctions", []), key=lambda f: f["nom"]):
        lignes.append(f"- {f['nom']} : {'allumée' if f['allumee'] else 'éteinte'}")
    for p in t.get("ag_pilotage", []):
        lignes.append(f"- agent pour {p['cible']} : {p['etat']}")
    return "\n".join(lignes) + "\n"


def sauver(base, dossier):
    etat = lire(base)
    dossier.mkdir(parents=True, exist_ok=True)
    os.chmod(dossier, 0o700)
    for fichier, contenu in (
        ("etat.json", json.dumps(etat, ensure_ascii=False, indent=1, default=str)),
        ("etat.md", texte_lisible(etat)),
    ):
        chemin = dossier / fichier
        chemin.write_text(contenu, encoding="utf-8")
        os.chmod(chemin, 0o600)
    print(f"État conservé dans {dossier}")


# Clé d'une ligne et colonnes comparées, par table.
COMPARE = {
    "tr_tours": ("cle", ("titulaire_id", "auteur_id", "etat", "jour")),
    "tr_cycles": ("dimanche", ("echeance", "etat")),
    "tm_tasks": ("id", ("assigned_to", "status", "due_at")),
    "tr_dettes": ("id", ("tache", "remplace_id", "remplacant_id", "annulee_le", "soldee_par_tour_id")),
    "sw_fonctions": ("nom", ("allumee",)),
    "ag_pilotage": ("cible", ("etat",)),
}


def comparer(avant, maintenant):
    ecarts = []
    for table, (cle, colonnes) in COMPARE.items():
        a = {r[cle]: r for r in avant["tables"].get(table, []) if cle in r}
        b = {r[cle]: r for r in maintenant["tables"].get(table, []) if cle in r}
        for k in sorted(set(a) | set(b), key=str):
            if k not in b:
                ecarts.append(f"{table} {k} : disparu")
            elif k not in a:
                detail = ", ".join(f"{c}={valeur(maintenant, c, b[k].get(c))}" for c in colonnes if b[k].get(c) is not None)
                ecarts.append(f"{table} {k} : nouveau ({detail})")
            else:
                changes = [
                    f"{c} {valeur(avant, c, a[k].get(c))} → {valeur(maintenant, c, b[k].get(c))}"
                    for c in colonnes
                    if a[k].get(c) != b[k].get(c)
                ]
                if changes:
                    ecarts.append(f"{table} {k} : {', '.join(changes)}")
    return ecarts


def valeur(etat, colonne, v):
    return nom(etat, v) if colonne in ("titulaire_id", "auteur_id", "remplace_id", "remplacant_id") else v


def main():
    analyse = argparse.ArgumentParser(description="Conserve ou compare l'état des tâches et des tours.")
    analyse.add_argument("--db", type=Path, default=BASE)
    commandes = analyse.add_subparsers(dest="commande", required=True)
    s = commandes.add_parser("sauver")
    s.add_argument("--dossier", type=Path)
    c = commandes.add_parser("comparer")
    c.add_argument("fichier", type=Path)
    args = analyse.parse_args()

    if args.commande == "sauver":
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M")
        sauver(args.db, args.dossier or RACINE / "backups" / f"etat-taches-{stamp}")
        return 0

    avant = json.loads(args.fichier.read_text(encoding="utf-8"))
    ecarts = comparer(avant, lire(args.db))
    print(f"Depuis le {avant['pris_le']}, {len(ecarts)} écart(s).")
    for e in ecarts:
        print("-", e)
    return 0


if __name__ == "__main__":
    sys.exit(main())
