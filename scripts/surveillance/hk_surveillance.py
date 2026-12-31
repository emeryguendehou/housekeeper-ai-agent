#!/usr/bin/env python3
"""
Housekeeper : programme de surveillance, à part de l'agent et du scheduler.

Il tourne sous cron toutes les cinq minutes, ne redémarre jamais rien, n'écrit
dans aucune base, et prévient Alex quand l'agent, WhatsApp, le scheduler,
l'IA, les règles du foyer ou la sauvegarde ne vont plus.

Sous-commandes (depuis ~/housekeeper-ai-agent)
    python3 -B scripts/surveillance/hk_surveillance.py verifier [--a-blanc]
    python3 -B scripts/surveillance/hk_surveillance.py etat [--json]
    python3 -B scripts/surveillance/hk_surveillance.py configurer
    python3 -B scripts/surveillance/hk_surveillance.py essai-alerte [--canal email|autre_numero|relais|poste]
    python3 -B scripts/surveillance/hk_surveillance.py simuler agent|whatsapp|scheduler|ia|regles|sauvegarde [--envoyer]
    python3 -B scripts/surveillance/hk_surveillance.py maintenance <minutes>
    python3 -B scripts/surveillance/hk_surveillance.py fin-maintenance

Activation prévue (cron) :
    */5 * * * * cd /chemin/vers/housekeeper-ai-agent && umask 077 && /usr/bin/flock -n data/surveillance/.verrou /usr/bin/python3 -B scripts/surveillance/hk_surveillance.py verifier
"""

import argparse
import contextlib
import fcntl
import getpass
import json
import os
import sys
import time
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import canaux as modcanaux  # noqa: E402
import moteur  # noqa: E402
import simulation  # noqa: E402
import sondes  # noqa: E402
import stockage  # noqa: E402
import textes  # noqa: E402
from docker_acces import DockerReel, DockerSimule  # noqa: E402
from stockage import lire_iso, vers_iso  # noqa: E402

CODE_OCCUPE = 3
CODE_SECRETS = 4


class VerrouOccupe(Exception):
    pass


@contextlib.contextmanager
def verrou(chemin, attente=0.0):
    """Verrou du programme (un seul passage ou une seule modification à la
    fois). Ce n'est pas le fichier .verrou du cron : flock(1) et ce verrou
    sont deux fichiers différents, sinon le programme se bloquerait lui-même."""
    stockage.preparer_dossier(Path(chemin).parent)
    descripteur = os.open(chemin, os.O_RDWR | os.O_CREAT, 0o600)
    limite = time.monotonic() + attente

    try:
        while True:
            try:
                fcntl.flock(descripteur, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= limite:
                    raise VerrouOccupe() from None
                time.sleep(0.2)
        yield
    finally:
        try:
            fcntl.flock(descripteur, fcntl.LOCK_UN)
        finally:
            os.close(descripteur)


# ----------------------------------------------------------------------
# Construction du contexte
# ----------------------------------------------------------------------

def _chemins(args):
    return stockage.chemins(
        racine=getattr(args, "racine", None),
        donnees=getattr(args, "donnees", None),
        secrets=getattr(args, "secrets", None),
    )


def _lire_secrets(chemin, sortie_erreur):
    try:
        return stockage.lire_secrets(chemin), None
    except stockage.ErreurSecrets as erreur:
        print(f"Attention. {erreur} Les canaux distants sont ignorés.", file=sortie_erreur)
        return {}, "droits"


def _contexte(args, ecrire=True, canaux=None):
    chemins = _chemins(args)
    config = moteur.charger_config(chemins["config"])
    secrets, _ = _lire_secrets(chemins["secrets"], sys.stderr)

    maintenant = lire_iso(args.maintenant) if getattr(args, "maintenant", None) \
        else stockage.maintenant_utc()
    docker = DockerSimule(args.docker_simule) if getattr(args, "docker_simule", None) \
        else DockerReel()
    base = Path(args.db) if getattr(args, "db", None) else chemins["base"]

    if canaux is None:
        canaux = modcanaux.Canaux(
            secrets, poste=config.get("poste", True),
            secondes_poste=config.get("poste_secondes", 900),
        )

    # Avec un Docker simulé et sans racine d'essai, les réglages réels de la
    # sauvegarde ne sont pas lus : un essai ne dépend pas de la production.
    essai = getattr(args, "docker_simule", None) and not getattr(args, "racine", None)
    sauvegarde = None if essai else chemins["racine"] / "config" / "sauvegarde.json"

    return moteur.Contexte(
        maintenant=maintenant, config=config, docker=docker, base=base,
        dossier=chemins["dossier"], canaux=canaux, secrets=secrets, ecrire=ecrire,
        sauvegarde=sauvegarde,
    ), chemins


# ----------------------------------------------------------------------
# verifier
# ----------------------------------------------------------------------

def commande_verifier(args):
    a_blanc = bool(args.a_blanc)
    contexte, chemins = _contexte(args, ecrire=not a_blanc)

    try:
        if a_blanc:
            # Lecture seule : ni verrou, ni dossier, ni fichier créé.
            resultat = moteur.passage_a_blanc(contexte)
        else:
            with verrou(chemins["verrou"], attente=0):
                resultat = moteur.executer_passage(contexte)
    except VerrouOccupe:
        print("Un passage de surveillance est déjà en cours, rien n'est fait.")
        return CODE_OCCUPE

    resultat.pop("etat", None)
    if not a_blanc:
        # Les textes envoyés sont dans le courriel, pas dans la sortie de cron.
        for action in resultat["actions"]:
            action.pop("texte", None)
            action.pop("sujet", None)

    resultat["a_blanc"] = a_blanc
    print(json.dumps(resultat, ensure_ascii=False, sort_keys=True))
    return 0


# ----------------------------------------------------------------------
# etat
# ----------------------------------------------------------------------

def _minutes(delta):
    return int(delta.total_seconds() // 60)


def commande_etat(args):
    chemins = _chemins(args)
    maintenant = stockage.maintenant_utc()
    secrets, _ = _lire_secrets(chemins["secrets"], sys.stderr)
    config = moteur.charger_config(chemins["config"])
    actifs = modcanaux.configures(secrets, config.get("poste", True))

    etat, _ = stockage.charger_etat(chemins["etat"], maintenant, ranger=False)
    dernier = lire_iso(etat.get("dernier_passage"))

    synthese = {
        "dernier_passage": etat.get("dernier_passage"),
        "passages": etat.get("passages", 0),
        "maintenance": etat.get("maintenance"),
        "canaux_configures": actifs,
        "controles": {
            nom: {
                "statut": c.get("statut"), "detail": c.get("detail"),
                "depuis": c.get("depuis"), "suspects": c.get("suspects"),
                "incident": (c.get("incident") or {}).get("cle"),
            }
            for nom, c in etat.get("controles", {}).items()
        },
    }

    if args.json:
        print(json.dumps(synthese, ensure_ascii=False, indent=2, sort_keys=True))
        return 0

    print("Surveillance Housekeeper, état.")
    if dernier is None:
        print("Dernier passage, aucun. La surveillance n'a jamais tourné ici.")
    else:
        ecart = _minutes(maintenant - dernier)
        print(f"Dernier passage il y a {ecart} minutes, le {textes.moment_long(dernier)}.")
        if ecart > config["interruption_minutes"]:
            print(f"Attention, plus de {config['interruption_minutes']} minutes sans passage. "
                  "Vérifier que WSL tourne et que la ligne cron est en place.")

    maintenance = etat.get("maintenance")
    if maintenance and lire_iso(maintenance["jusqu_a"]) > maintenant:
        reste = _minutes(lire_iso(maintenance["jusqu_a"]) - maintenant)
        print(f"Maintenance en cours, encore {reste} minutes. Aucune alerte n'est envoyée.")
    else:
        print("Maintenance, aucune.")

    print("Canaux d'alerte.")
    for canal in modcanaux.TOUS_CANAUX:
        print(f"  {canal} {'configuré' if actifs[canal] else 'non configuré'}")
    if not any(actifs[canal] for canal in modcanaux.CANAUX_DISTANTS):
        print("  Aucun canal distant, les alertes restent dans le journal, l'état et la fenêtre Windows.")

    print("Contrôles.")
    if not synthese["controles"]:
        print("  Aucun contrôle enregistré.")
    for nom in sondes.NOMS:
        c = synthese["controles"].get(nom)
        if c:
            suite = f", incident {c['incident']}" if c["incident"] else ""
            print(f"  {nom} {c['statut']}{suite}. {c['detail']}")

    print(f"Dossier des données {chemins['dossier']}")
    return 0


# ----------------------------------------------------------------------
# configurer
# ----------------------------------------------------------------------

def commande_configurer(args, saisir=input, saisir_secret=getpass.getpass, est_terminal=None):
    chemins = _chemins(args)
    if est_terminal is None:
        est_terminal = sys.stdin.isatty()

    if not est_terminal:
        print("Cette commande demande des secrets, à saisir au clavier dans un terminal.")
        return 2

    try:
        valeurs = stockage.lire_secrets(chemins["secrets"])
    except stockage.ErreurSecrets as erreur:
        print(str(erreur))
        return CODE_SECRETS

    print("Configuration de la surveillance. Chaque canal est facultatif.")
    print("Entrée garde la valeur actuelle, un tiret l'efface. Les secrets ne s'affichent pas.")

    def demander(cle, question, secret=False, defaut=None):
        actuel = valeurs.get(cle)
        indice = " (déjà renseigné)" if actuel else ""
        lecture = saisir_secret if secret else saisir
        reponse = lecture(f"{question}{indice} ").strip()
        if reponse == "-":
            valeurs.pop(cle, None)
        elif reponse:
            valeurs[cle] = reponse
        elif not actuel and defaut:
            valeurs[cle] = defaut

    print("\nCourriel (SMTP, ports 465 ou 587 seulement).")
    demander("HK_SMTP_HOTE", "Serveur SMTP, laisser vide pour passer.")
    if valeurs.get("HK_SMTP_HOTE"):
        demander("HK_SMTP_PORT", "Port 465 ou 587.", defaut="465")
        if valeurs.get("HK_SMTP_PORT") not in ("465", "587"):
            print("Port refusé, 465 (SSL) ou 587 (STARTTLS) seulement.")
            valeurs.pop("HK_SMTP_PORT", None)
        demander("HK_SMTP_UTILISATEUR", "Identifiant du compte.", secret=True)
        demander("HK_SMTP_MOT_DE_PASSE", "Mot de passe du compte.", secret=True)
        demander("HK_SMTP_EXPEDITEUR", "Adresse d'expédition, vide pour reprendre l'identifiant.", secret=True)
        demander("HK_SMTP_DESTINATAIRE", "Adresse qui reçoit les alertes.", secret=True)

    print("\nAutre numéro WhatsApp par CallMeBot (arrive même si l'agent est bloqué).")
    demander("HK_CALLMEBOT_TELEPHONE", "Numéro qui reçoit, laisser vide pour passer.", secret=True)
    if valeurs.get("HK_CALLMEBOT_TELEPHONE"):
        demander("HK_CALLMEBOT_CLE", "Clé CallMeBot.", secret=True)

    print("\nRelais, signal de vie vers une adresse HTTPS (type healthchecks.io).")
    demander("HK_RELAIS_URL", "Adresse du relais, laisser vide pour passer.", secret=True)
    adresse = valeurs.get("HK_RELAIS_URL")
    if adresse:
        try:
            modcanaux.verifier_https(adresse)
        except modcanaux.ErreurCanal:
            print("Adresse refusée, HTTPS obligatoire. Elle n'est pas enregistrée.")
            valeurs.pop("HK_RELAIS_URL", None)

    stockage.ecrire_secrets(chemins["secrets"], valeurs)
    actifs = modcanaux.configures(valeurs)

    print("\nEnregistré en 600, hors Git, jamais monté dans un conteneur.")
    for canal in modcanaux.TOUS_CANAUX:
        print(f"  {canal} {'configuré' if actifs[canal] else 'non configuré'}")
    print("Pour vérifier, lancer la commande essai-alerte.")
    return 0


# ----------------------------------------------------------------------
# essai-alerte
# ----------------------------------------------------------------------

def _restreindre(secrets, canal):
    """Secrets limités à un seul canal, pour un essai ciblé."""
    prefixes = {
        "email": "HK_SMTP_", "autre_numero": "HK_CALLMEBOT_", "relais": "HK_RELAIS_",
    }
    if canal == "tous":
        return dict(secrets), True
    if canal == "poste":
        return {}, True
    return {k: v for k, v in secrets.items() if k.startswith(prefixes[canal])}, False


def commande_essai_alerte(args, canaux=None):
    chemins = _chemins(args)
    config = moteur.charger_config(chemins["config"])
    secrets, _ = _lire_secrets(chemins["secrets"], sys.stderr)
    maintenant = stockage.maintenant_utc()

    restreints, avec_poste = _restreindre(secrets, args.canal)
    if args.canal != "tous" and args.canal not in ("poste",) \
            and not modcanaux.configures(restreints)[args.canal]:
        print(f"Le canal {args.canal} n'est pas configuré. Lancer d'abord la commande configurer.")
        return 2

    if canaux is None:
        canaux = modcanaux.Canaux(
            restreints, poste=avec_poste and config.get("poste", True),
            secondes_poste=config.get("poste_secondes", 900),
        )

    sujet, corps = textes.essai()
    resultats = canaux.envoyer(sujet, corps)
    signal = canaux.signal_vie() if args.canal in ("tous", "relais") else "absent"

    print("Essai d'alerte.")
    for canal, valeur in resultats.items():
        detail = f" ({canaux.erreurs[canal]})" if canal in getattr(canaux, "erreurs", {}) else ""
        print(f"  {canal} {valeur}{detail}")
    if signal != "absent":
        print(f"  relais {signal}")
    if not canaux.distants_configures():
        print("Aucun canal distant configuré, seule la fenêtre Windows est essayée.")

    try:
        stockage.ecrire_journal(
            chemins["dossier"], maintenant,
            {"type": "essai", "canal": args.canal, "resultats": resultats},
            stockage.valeurs_secretes(secrets),
        )
    except OSError:
        pass

    echec = any(valeur == "echec" for valeur in resultats.values()) or signal == "echec"
    return 1 if echec else 0


# ----------------------------------------------------------------------
# simuler
# ----------------------------------------------------------------------

def commande_simuler(args):
    chemins = _chemins(args)
    secrets, _ = _lire_secrets(chemins["secrets"], sys.stderr)
    base = Path(args.db) if args.db else chemins["base"]
    config = moteur.charger_config(chemins["config"])

    canaux = None
    if args.envoyer:
        canaux = modcanaux.Canaux(
            secrets, poste=config.get("poste", True),
            secondes_poste=config.get("poste_secondes", 900),
        )
        print("Option --envoyer, les alertes simulées partent pour de vrai, marquées comme simulation.")
    else:
        canaux = simulation.FauxCanaux(distants=("email",))

    banc, _ = simulation.jouer(
        args.scenario, print, copie_de=base, canaux=canaux, secrets=secrets,
        racine=chemins["racine"],
    )
    print(f"Les fichiers de la simulation sont dans {banc.dossier_temp} (rien n'est supprimé).")
    return 0


# ----------------------------------------------------------------------
# maintenance
# ----------------------------------------------------------------------

def commande_maintenance(args):
    contexte, chemins = _contexte(args)
    try:
        with verrou(chemins["verrou"], attente=30):
            en_cours = moteur.demarrer_maintenance(contexte, args.minutes)
    except ValueError as erreur:
        print(str(erreur))
        return 2
    except VerrouOccupe:
        print("Un passage est en cours, réessayer dans un instant.")
        return CODE_OCCUPE

    fin = lire_iso(en_cours["jusqu_a"])
    print(f"Maintenance de {args.minutes} minutes, jusqu'au {textes.moment_long(fin)}. "
          "Aucune alerte n'est envoyée d'ici là.")
    return 0


def commande_fin_maintenance(args):
    contexte, chemins = _contexte(args)
    try:
        with verrou(chemins["verrou"], attente=30):
            en_cours = moteur.terminer_maintenance(contexte)
    except VerrouOccupe:
        print("Un passage est en cours, réessayer dans un instant.")
        return CODE_OCCUPE

    print("Maintenance terminée, les alertes reprennent." if en_cours
          else "Aucune maintenance n'était en cours.")
    return 0


# ----------------------------------------------------------------------
# Programme
# ----------------------------------------------------------------------

def construire_analyseur():
    commun = argparse.ArgumentParser(add_help=False)
    commun.add_argument("--donnees", help="dossier des données de surveillance (essais)")
    commun.add_argument("--db", help="base à lire, lecture seule (par défaut data/housekeeper.sqlite)")
    commun.add_argument("--secrets", help="fichier des secrets (essais)")
    commun.add_argument("--racine", help=argparse.SUPPRESS)
    commun.add_argument("--maintenant", help=argparse.SUPPRESS)

    analyseur = argparse.ArgumentParser(
        prog="hk_surveillance.py", description="Surveillance de Housekeeper, à part de l'agent."
    )
    sous = analyseur.add_subparsers(dest="commande", required=True)

    verifier = sous.add_parser("verifier", parents=[commun], help="un passage (cron)")
    verifier.add_argument("--a-blanc", action="store_true",
                          help="rien n'est envoyé, écrit ni journalisé")
    verifier.add_argument("--docker-simule", help="dossier de fichiers d'exemple à la place de Docker")

    etat = sous.add_parser("etat", parents=[commun], help="affiche l'état, sans rien modifier")
    etat.add_argument("--json", action="store_true")

    sous.add_parser("configurer", parents=[commun], help="saisir les secrets des canaux")

    essai = sous.add_parser("essai-alerte", parents=[commun], help="envoie une alerte d'essai")
    essai.add_argument("--canal", default="tous",
                       choices=("tous",) + modcanaux.TOUS_CANAUX)

    simuler = sous.add_parser("simuler", parents=[commun], help="simule une panne sur une copie")
    simuler.add_argument("scenario", choices=simulation.SCENARIOS)
    simuler.add_argument("--envoyer", action="store_true",
                         help="envoie réellement les alertes simulées")

    maintenance = sous.add_parser("maintenance", parents=[commun],
                                  help="suspend les alertes pendant N minutes")
    maintenance.add_argument("minutes", type=int)

    sous.add_parser("fin-maintenance", parents=[commun], help="reprend les alertes")
    return analyseur


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")

    args = construire_analyseur().parse_args(argv)

    commandes = {
        "verifier": commande_verifier,
        "etat": commande_etat,
        "configurer": commande_configurer,
        "essai-alerte": commande_essai_alerte,
        "simuler": commande_simuler,
        "maintenance": commande_maintenance,
        "fin-maintenance": commande_fin_maintenance,
    }
    return commandes[args.commande](args)


if __name__ == "__main__":
    sys.exit(main())
