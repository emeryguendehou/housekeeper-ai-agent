#!/usr/bin/env python3
"""
Surveillance Housekeeper : stockage local (état, journal, secrets).

- état : data/surveillance/etat.json, écriture atomique (fichier temporaire,
  fsync, renommage), droits 600 ;
- journal : data/surveillance/journal-AAAA-MM.jsonl, une ligne JSON par
  événement, gardé 90 jours ;
- secrets : secrets/surveillance.env (600), jamais monté dans un conteneur,
  jamais affiché, jamais écrit dans l'état ni dans le journal.

Compatible Python 3.10, sans dépendance à installer.
"""

import json
import os
import re
import stat
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

VERSION_ETAT = 1

CLES_SECRETS = (
    "HK_SMTP_HOTE",
    "HK_SMTP_PORT",
    "HK_SMTP_UTILISATEUR",
    "HK_SMTP_MOT_DE_PASSE",
    "HK_SMTP_EXPEDITEUR",
    "HK_SMTP_DESTINATAIRE",
    "HK_CALLMEBOT_TELEPHONE",
    "HK_CALLMEBOT_CLE",
    "HK_RELAIS_URL",
)

# Numéros et identifiants WhatsApp : jamais écrits dans l'état ni le journal.
RE_TELEPHONE = re.compile(r"\+\d[\d .-]{7,}\d|\d{10,}")
RE_IDENTIFIANT = re.compile(r"[\w.-]+@(?:s\.whatsapp\.net|g\.us|lid)")


# ----------------------------------------------------------------------
# Dates
# ----------------------------------------------------------------------

def maintenant_utc():
    return datetime.now(timezone.utc)


def vers_iso(moment):
    """ISO 8601 UTC à la microseconde, suffixe Z."""
    moment = moment.astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond:06d}Z"


def lire_iso(texte):
    """Lit un ISO 8601 (suffixe Z, fraction de 1 à 9 chiffres) en datetime UTC.

    Python 3.10 ne lit ni le suffixe Z ni les neuf chiffres de Docker : on
    normalise à la main."""
    if not texte:
        return None

    valeur = str(texte).strip()
    if valeur.endswith("Z"):
        valeur = valeur[:-1] + "+00:00"

    correspondance = re.match(
        r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$", valeur
    )
    if not correspondance:
        raise ValueError("date illisible")

    base, fraction, reste = correspondance.groups()
    fraction = ((fraction or "") + "000000")[:6]
    moment = datetime.fromisoformat(f"{base}.{fraction}{reste or '+00:00'}")

    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)

    return moment.astimezone(timezone.utc)


def compact(moment):
    """20261223T091500Z : forme des clés d'alerte."""
    return moment.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


# ----------------------------------------------------------------------
# Chemins
# ----------------------------------------------------------------------

def chemins(racine=None, donnees=None, secrets=None):
    racine = Path(racine) if racine else ROOT
    dossier = Path(donnees) if donnees else racine / "data" / "surveillance"

    return {
        "racine": racine,
        "dossier": dossier,
        "etat": dossier / "etat.json",
        "verrou": dossier / ".verrou-programme",
        "secrets": Path(secrets) if secrets else racine / "secrets" / "surveillance.env",
        "config": racine / "config" / "surveillance.json",
        "base": racine / "data" / "housekeeper.sqlite",
    }


def preparer_dossier(dossier):
    dossier = Path(dossier)
    dossier.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(dossier, 0o700)
    except OSError:
        pass
    return dossier


# ----------------------------------------------------------------------
# Écriture atomique
# ----------------------------------------------------------------------

def ecrire_atomique(chemin, octets, mode=0o600):
    """Écrit puis renomme : on lit l'ancien contenu ou le nouveau, jamais un
    contenu à moitié écrit."""
    chemin = Path(chemin)
    chemin.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporaire = chemin.parent / f".{chemin.name}.{os.getpid()}.tmp"

    if isinstance(octets, str):
        octets = octets.encode("utf-8")

    descripteur = os.open(
        temporaire, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode
    )
    try:
        with os.fdopen(descripteur, "wb") as fichier:
            fichier.write(octets)
            fichier.flush()
            os.fsync(fichier.fileno())
        os.chmod(temporaire, mode)
        os.replace(temporaire, chemin)
    except BaseException:
        try:
            os.unlink(temporaire)
        except OSError:
            pass
        raise

    try:
        descripteur_dossier = os.open(chemin.parent, os.O_RDONLY)
        try:
            os.fsync(descripteur_dossier)
        finally:
            os.close(descripteur_dossier)
    except OSError:
        pass


# ----------------------------------------------------------------------
# Nettoyage : rien de secret ni de personnel dans l'état et le journal
# ----------------------------------------------------------------------

def nettoyer_texte(texte, valeurs_secretes=()):
    resultat = str(texte)

    for valeur in valeurs_secretes:
        if valeur and len(valeur) >= 4:
            resultat = resultat.replace(valeur, "***")

    resultat = RE_IDENTIFIANT.sub("***", resultat)
    resultat = RE_TELEPHONE.sub("***", resultat)
    return resultat


def nettoyer(valeur, valeurs_secretes=()):
    if isinstance(valeur, str):
        return nettoyer_texte(valeur, valeurs_secretes)
    if isinstance(valeur, dict):
        return {
            nettoyer_texte(cle, valeurs_secretes): nettoyer(element, valeurs_secretes)
            for cle, element in valeur.items()
        }
    if isinstance(valeur, (list, tuple)):
        return [nettoyer(element, valeurs_secretes) for element in valeur]
    return valeur


# ----------------------------------------------------------------------
# État
# ----------------------------------------------------------------------

def etat_initial(maintenant):
    return {
        "version": VERSION_ETAT,
        "cree_le": vers_iso(maintenant),
        "dernier_passage": None,
        "passages": 0,
        "maintenance": None,
        "memoire": {},
        "controles": {},
        "incidents_clos": [],
        "evenements": {},
    }


def charger_etat(chemin, maintenant, ranger=True):
    chemin = Path(chemin)
    if not chemin.is_file():
        return etat_initial(maintenant), False

    try:
        etat = json.loads(chemin.read_text(encoding="utf-8"))
        if not isinstance(etat, dict) or etat.get("version") != VERSION_ETAT:
            raise ValueError("version inconnue")
        return etat, False
    except (OSError, ValueError):
        # État illisible : on le range à côté (jamais supprimé) et on repart.
        if not ranger:
            return etat_initial(maintenant), True
        rangement = chemin.with_name(
            f"{chemin.name}.illisible-{compact(maintenant)}"
        )
        try:
            os.replace(chemin, rangement)
        except OSError:
            pass
        return etat_initial(maintenant), True


def sauver_etat(chemin, etat, valeurs_secretes=()):
    propre = nettoyer(etat, valeurs_secretes)
    ecrire_atomique(
        chemin,
        json.dumps(propre, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
    )


# ----------------------------------------------------------------------
# Journal
# ----------------------------------------------------------------------

def chemin_journal(dossier, moment):
    moment = moment.astimezone(timezone.utc)
    return Path(dossier) / f"journal-{moment.year:04d}-{moment.month:02d}.jsonl"


def ecrire_journal(dossier, moment, evenement, valeurs_secretes=()):
    ligne = {"ts": vers_iso(moment)}
    ligne.update(evenement)
    ligne = nettoyer(ligne, valeurs_secretes)

    chemin = chemin_journal(dossier, moment)
    preparer_dossier(dossier)
    descripteur = os.open(chemin, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(descripteur, "a", encoding="utf-8") as fichier:
        fichier.write(json.dumps(ligne, ensure_ascii=False, sort_keys=True) + "\n")


def purger_journaux(dossier, maintenant, jours=90):
    """Efface les fichiers mensuels dont la dernière journée a plus de `jours`
    jours. Ne touche à rien d'autre que journal-AAAA-MM.jsonl."""
    efface = []
    limite = maintenant.astimezone(timezone.utc) - timedelta(days=jours)

    for chemin in sorted(Path(dossier).glob("journal-*.jsonl")):
        correspondance = re.fullmatch(r"journal-(\d{4})-(\d{2})\.jsonl", chemin.name)
        if not correspondance:
            continue

        annee, mois = int(correspondance.group(1)), int(correspondance.group(2))
        if not 1 <= mois <= 12:
            continue

        premier_du_suivant = datetime(
            annee + (mois == 12), 1 if mois == 12 else mois + 1, 1,
            tzinfo=timezone.utc,
        )
        if premier_du_suivant <= limite:
            chemin.unlink()
            efface.append(chemin.name)

    return efface


# ----------------------------------------------------------------------
# Secrets
# ----------------------------------------------------------------------

class ErreurSecrets(Exception):
    pass


def droits_secrets_trop_larges(chemin):
    chemin = Path(chemin)
    try:
        return bool(chemin.stat().st_mode & (stat.S_IRWXG | stat.S_IRWXO))
    except OSError:
        return False


def lire_secrets(chemin):
    """Lit secrets/surveillance.env (CLE=valeur). Absent : dictionnaire vide.
    Refuse un fichier lisible par d'autres que le propriétaire."""
    chemin = Path(chemin)
    if not chemin.is_file():
        return {}

    if droits_secrets_trop_larges(chemin):
        raise ErreurSecrets(
            "Le fichier des secrets de surveillance doit être en 600 "
            "(chmod 600 secrets/surveillance.env)."
        )

    valeurs = {}
    for ligne in chemin.read_text(encoding="utf-8").splitlines():
        ligne = ligne.strip()
        if not ligne or ligne.startswith("#") or "=" not in ligne:
            continue
        cle, valeur = ligne.split("=", 1)
        cle = cle.strip()
        valeur = valeur.strip()
        if len(valeur) >= 2 and valeur[0] == valeur[-1] and valeur[0] in "\"'":
            valeur = valeur[1:-1]
        if cle in CLES_SECRETS and valeur:
            valeurs[cle] = valeur

    return valeurs


def ecrire_secrets(chemin, valeurs):
    chemin = Path(chemin)
    chemin.parent.mkdir(mode=0o700, parents=True, exist_ok=True)

    lignes = [
        "# Secrets de la surveillance Housekeeper (600, hors Git, jamais monté dans un conteneur).",
        "# Ne jamais copier ce fichier ailleurs ni le coller dans une conversation.",
    ]
    for cle in CLES_SECRETS:
        if valeurs.get(cle):
            lignes.append(f"{cle}={valeurs[cle]}")

    ecrire_atomique(chemin, "\n".join(lignes) + "\n", mode=0o600)


def valeurs_secretes(secrets):
    """Les valeurs à masquer partout, y compris les fragments d'URL."""
    resultat = set()
    for cle, valeur in (secrets or {}).items():
        if cle in ("HK_SMTP_HOTE", "HK_SMTP_PORT"):
            continue
        resultat.add(valeur)
    return sorted(resultat, key=len, reverse=True)
