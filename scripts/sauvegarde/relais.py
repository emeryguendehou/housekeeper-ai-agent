#!/usr/bin/env python3
"""
Housekeeper : relais par une deuxième machine (E12 story 12.4), livré éteint.

La machine principale (actif et relais à true) écrit un signe de vie dans les
destinations de sauvegarde, à chaque passage de « sauvegarder ». La deuxième
machine (actif à false, relais à true) surveille ce signe et prévient après 30
minutes de silence. Elle ne démarre jamais rien d'elle-même : « reprendre » le
fait en une commande, après confirmation que l'ancienne machine est éteinte.
Deux agents sur la même session WhatsApp se la disputeraient.

Sous-commandes, sur la deuxième machine
    python3 -B scripts/sauvegarde/relais.py etat
    python3 -B scripts/sauvegarde/relais.py surveiller [--a-blanc]
    python3 -B scripts/sauvegarde/relais.py reprendre --vers <dossier vide>
"""

import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
for dossier in (SCRIPTS, SCRIPTS.parent / "surveillance"):
    if str(dossier) not in sys.path:
        sys.path.insert(0, str(dossier))

import hk_sauvegarde as sauvegarde  # noqa: E402
from hk_sauvegarde import ErreurSauvegarde, chemin_dans, ecrire_json, lire_iso, vers_iso  # noqa: E402

BATTEMENT = "hk-relais-battement.json"
REPRISE = "hk-relais-reprise.json"
CONFIRMATION = "ETEINTE"


def destinations(racine, config):
    return [(c["nom"], chemin_dans(racine, c["dossier"])) for c in config["copies"]]


def silence_maximal(config):
    return timedelta(minutes=config.get("relais_silence_minutes", 30))


def ecrire_battement(racine, config, maintenant):
    """Signe de vie de la machine principale. Ne lève jamais d'erreur."""
    if not (config.get("relais") and config.get("actif")):
        return {}
    ecrits = {}
    for nom, dossier in destinations(racine, config):
        if not dossier.is_dir():
            ecrits[nom] = "destination_absente"
            continue
        try:
            ecrire_json(dossier / BATTEMENT, {"le": vers_iso(maintenant)})
            ecrits[nom] = "ecrit"
        except OSError:
            ecrits[nom] = "ecriture_impossible"
    return ecrits


def dernier_battement(racine, config):
    """(dernier signe de vie ou None, nombre de destinations lisibles)."""
    moments, lisibles = [], 0
    for _nom, dossier in destinations(racine, config):
        if not dossier.is_dir():
            continue
        lisibles += 1
        try:
            moments.append(lire_iso(json.loads((dossier / BATTEMENT).read_text(encoding="utf-8"))["le"]))
        except (OSError, ValueError, KeyError, TypeError):
            pass
    return (max(moments) if moments else None), lisibles


def _exiger_deuxieme_machine(config):
    if not config.get("relais"):
        raise ErreurSauvegarde("relais_eteint", "Le relais est éteint (config/sauvegarde.json).")
    if config.get("actif"):
        raise ErreurSauvegarde(
            "machine_principale", "Cette machine sauvegarde, c'est la principale. Le relais se fait ailleurs."
        )


def _envoyer(racine, sujet, corps):
    """Envoie par les canaux de la surveillance de cette machine."""
    import canaux
    import stockage

    try:
        valeurs = stockage.lire_secrets(Path(racine) / "secrets" / "surveillance.env")
    except stockage.ErreurSecrets:
        valeurs = {}
    return canaux.Canaux(valeurs, poste=True, secondes_poste=900).envoyer(sujet, corps)


def surveiller(racine, config, maintenant, envoyer=None, a_blanc=False):
    """Une alerte par silence, à partir de 30 minutes."""
    import textes

    _exiger_deuxieme_machine(config)
    envoyer = envoyer or (lambda sujet, corps: _envoyer(racine, sujet, corps))

    if any((dossier / REPRISE).is_file() for _n, dossier in destinations(racine, config)):
        return {"silence": False, "reprise_deja_faite": True, "alerte": False}

    dossier_local = chemin_dans(racine, config["dossier_local"])
    chemin_etat = dossier_local / "relais_etat.json"
    try:
        etat = json.loads(chemin_etat.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        etat = {}

    dernier, lisibles = dernier_battement(racine, config)
    etat.setdefault("premier_passage", vers_iso(maintenant))
    if dernier:
        etat["dernier_vu"] = vers_iso(dernier)
    reference = dernier or lire_iso(etat.get("dernier_vu") or etat["premier_passage"])
    silence = maintenant - reference >= silence_maximal(config)
    resultat = {
        "silence": silence, "destinations_lisibles": lisibles,
        "dernier_battement": vers_iso(dernier) if dernier else None, "alerte": False,
    }

    if not silence:
        etat["alerte_le"] = None
    elif not etat.get("alerte_le"):
        sujet, corps = textes.relais_silence(reference)
        if a_blanc:
            resultat.update(alerte=True, sujet=sujet, texte=corps)
        else:
            canaux_resultat = envoyer(sujet, corps)
            resultat.update(alerte=True, canaux=canaux_resultat)
            if "ok" in canaux_resultat.values():  # sinon, nouvel essai au passage suivant
                etat["alerte_le"] = vers_iso(maintenant)

    if not a_blanc:
        dossier_local.mkdir(mode=0o700, parents=True, exist_ok=True)
        ecrire_json(chemin_etat, etat)
    return resultat


def _confirmer_au_clavier():
    if not sys.stdin.isatty():
        return False
    reponse = input(
        f"Tape {CONFIRMATION} seulement si l'ancienne machine est éteinte et ne redémarrera pas seule. "
    )
    return reponse.strip() == CONFIRMATION


def reprendre(racine, config, vers, maintenant, confirmer=_confirmer_au_clavier, lancer=subprocess.run):
    """Restaure la dernière archive et démarre l'agent ici."""
    _exiger_deuxieme_machine(config)

    dernier, lisibles = dernier_battement(racine, config)
    if not lisibles:
        raise ErreurSauvegarde("destination_absente", "Aucune destination de sauvegarde n'est lisible.")
    if dernier and maintenant - dernier < silence_maximal(config):
        raise ErreurSauvegarde(
            "principale_vivante", "La machine principale donne encore signe de vie, reprise refusée."
        )
    if any((dossier / REPRISE).is_file() for _n, dossier in destinations(racine, config)):
        raise ErreurSauvegarde("deja_reprise", "Une reprise a déjà été faite, voir la procédure.")

    trouvees = [a for _n, dossier in destinations(racine, config) for a in sauvegarde.archives(dossier)]
    if not trouvees:
        raise ErreurSauvegarde("archive_absente", "Aucune archive dans les destinations.")

    if not confirmer():
        raise ErreurSauvegarde("non_confirme", "Reprise abandonnée, l'arrêt de l'ancienne n'est pas confirmé.")

    # La plus récente qui passe le contrôle : une copie abîmée par une coupure
    # ne bloque pas la reprise. Rien n'est écrit tant que le contrôle échoue.
    resultat = None
    for archive in sorted(trouvees, key=lambda a: a.name, reverse=True):
        try:
            resultat = sauvegarde.restaurer(racine, config, vers, archive)
            break
        except ErreurSauvegarde as erreur:
            if erreur.code not in ("archive_illisible", "archive_refusee", "manifeste", "empreinte_fausse",
                                   "chiffrement"):
                raise
            dernier_refus = erreur
    if resultat is None:
        raise dernier_refus
    vers = Path(resultat["dossier"])

    demarres = []
    for compose in config.get("relais_compose", ["compose.yaml"]):
        code = lancer(
            ["docker", "compose", "-f", str(vers / compose), "up", "-d", "--build"], cwd=str(vers)
        ).returncode
        if code != 0:
            raise ErreurSauvegarde(
                "demarrage", f"Restauration faite, mais {compose} n'a pas démarré. Voir la procédure."
            )
        if not demarres:  # à partir d'ici un agent tourne sur cette machine
            for _n, dossier in destinations(racine, config):
                if dossier.is_dir():
                    ecrire_json(dossier / REPRISE, {"le": vers_iso(maintenant)})
        demarres.append(compose)

    resultat.update(demarres=demarres, attention="Ne pas rallumer l'ancienne machine sans suivre la procédure.")
    return resultat


def main(argv=None):
    commun = argparse.ArgumentParser(add_help=False)
    commun.add_argument("--racine", default=str(sauvegarde.RACINE))
    commun.add_argument("--config")
    commun.add_argument("--maintenant", help=argparse.SUPPRESS)

    analyseur = argparse.ArgumentParser(prog="relais.py", description="Relais par une deuxième machine.")
    sous = analyseur.add_subparsers(dest="commande", required=True)
    sous.add_parser("etat", parents=[commun])
    s = sous.add_parser("surveiller", parents=[commun])
    s.add_argument("--a-blanc", action="store_true")
    r = sous.add_parser("reprendre", parents=[commun])
    r.add_argument("--vers", required=True)
    args = analyseur.parse_args(argv)

    os.umask(0o077)
    racine = Path(args.racine).resolve()
    maintenant = lire_iso(args.maintenant) if args.maintenant else datetime.now(timezone.utc)
    code = 0

    try:
        config = sauvegarde.charger_config(args.config or racine / "config" / "sauvegarde.json")
        if args.commande == "etat":
            dernier, lisibles = dernier_battement(racine, config)
            resultat = {
                "relais": bool(config.get("relais")), "machine_principale": bool(config.get("actif")),
                "destinations_lisibles": lisibles,
                "dernier_battement": vers_iso(dernier) if dernier else None,
            }
        elif args.commande == "surveiller":
            resultat = surveiller(racine, config, maintenant, a_blanc=args.a_blanc)
        else:
            resultat = reprendre(racine, config, args.vers, maintenant)
    except Exception as exception:
        erreur = sauvegarde._erreur_systeme(exception)
        resultat, code = {"erreur": erreur.message, "code": erreur.code}, 1

    print(json.dumps(resultat, ensure_ascii=False, sort_keys=True))
    return code


if __name__ == "__main__":
    sys.exit(main())
