#!/usr/bin/env python3
"""
Housekeeper : sauvegarde automatique et restauration (E12, stories 12.1 et 12.2).

À part de l'agent et du scheduler : ne les arrête ni ne les redémarre, et ouvre
la base en lecture seule (API de sauvegarde de SQLite, jamais une copie de
fichier). Une archive contient la base, la session WhatsApp, config, regles,
schema, les fichiers compose, .env, secrets, le dépôt Git (bundle) et un
manifeste d'empreintes SHA-256. Elle est donc aussi sensible que la machine :
droits 600, jamais de contenu ni de nom de fichier de session affiché.

Arrêt brutal (coupure de courant) : tout est écrit sous un nom provisoire, forcé
sur le disque puis renommé, et une archive n'est tenue pour valide que si l'état
note son empreinte. Au passage suivant, une archive non notée est relue en
entier : intacte elle est reprise, abîmée elle est mise de côté (.invalide).

Sous-commandes (depuis ~/housekeeper-ai-agent)
    python3 -B scripts/sauvegarde/hk_sauvegarde.py sauvegarder [--a-blanc] [--forcer]
    python3 -B scripts/sauvegarde/hk_sauvegarde.py etat
    python3 -B scripts/sauvegarde/hk_sauvegarde.py verifier [archive]
    python3 -B scripts/sauvegarde/hk_sauvegarde.py restaurer --vers <dossier vide> [--archive X] [--avec-image]

Cron (toutes les dix minutes, le programme décide s'il y a quelque chose à faire)
    */10 * * * * cd /home/vous/housekeeper-ai-agent && umask 077 && /usr/bin/python3 -B scripts/sauvegarde/hk_sauvegarde.py sauvegarder > logs/.derniere_sauvegarde.json 2>&1
"""

import argparse
import contextlib
import errno
import fcntl
import fnmatch
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, time, timezone
from pathlib import Path, PurePosixPath
from urllib.parse import quote
from zoneinfo import ZoneInfo

PARIS = ZoneInfo("Europe/Paris")
RACINE = Path(__file__).resolve().parents[2]
SCRIPTS = Path(__file__).resolve().parent

PREFIXE = "hk-sauvegarde-"
MOTIF_ARCHIVE = re.compile(r"^hk-sauvegarde-(\d{8})-(\d{6})\.tar\.gz(\.gpg)?$")
MANIFESTE = "manifeste.json"
BUNDLE = "depot.bundle"
BASE_REL = "data/housekeeper.sqlite"
SESSION_REL = "data/whatsapp-session"
DOSSIERS = ("config", "regles", "schema", "secrets")
ESSAIS_SESSION = 5
SYNCHRONISES = ("onedrive", "dropbox", "google drive", "googledrive", "icloud")


class ErreurSauvegarde(Exception):
    """Erreur prévue : un code court et une phrase sans chemin de session."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _erreur_systeme(exception):
    """Transforme une erreur du système sans jamais reprendre son chemin
    (il peut désigner un fichier de la session)."""
    if isinstance(exception, ErreurSauvegarde):
        return exception
    if isinstance(exception, OSError) and exception.errno in (errno.ENOSPC, errno.EDQUOT):
        return ErreurSauvegarde("disque_plein", "Plus de place sur le disque.")
    if isinstance(exception, OSError):
        nom = errno.errorcode.get(exception.errno, type(exception).__name__)
        return ErreurSauvegarde("ecriture_impossible", f"Lecture ou écriture impossible ({nom}).")
    return ErreurSauvegarde("erreur", f"Erreur inattendue ({type(exception).__name__}).")


# ----------------------------------------------------------------------
# Réglages, dates, fichiers
# ----------------------------------------------------------------------

def _heure(texte):
    heures, minutes = str(texte).split(":")
    return time(int(heures), int(minutes))


def charger_config(chemin):
    try:
        config = json.loads(Path(chemin).read_text(encoding="utf-8"))
        actif = config["actif"]
        conserver = config["conserver"]
        _heure(config["heure_debut"])
        for debut, fin in config["fenetres_interdites"]:
            _heure(debut)
            _heure(fin)
        config["dossier_local"]
        for copie in config["copies"]:
            copie["nom"]
            copie["dossier"]
    except (OSError, ValueError, KeyError, TypeError):
        raise ErreurSauvegarde("config", "config/sauvegarde.json est absent ou invalide.") from None

    if not isinstance(actif, bool) or not isinstance(conserver, int) or conserver < 1:
        raise ErreurSauvegarde("config", "config/sauvegarde.json est invalide (actif ou conserver).")
    return config


def chemin_dans(racine, chemin):
    chemin = Path(chemin)
    return chemin if chemin.is_absolute() else Path(racine) / chemin


def vers_iso(moment):
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def lire_iso(texte):
    moment = datetime.fromisoformat(str(texte).replace("Z", "+00:00"))
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def empreinte(chemin):
    calcul = hashlib.sha256()
    with open(chemin, "rb") as fichier:
        for bloc in iter(lambda: fichier.read(1 << 20), b""):
            calcul.update(bloc)
    return calcul.hexdigest()


def restreindre(chemin, mode):
    """chmod sans échec : un disque Windows (C:) ne tient pas les droits POSIX."""
    with contextlib.suppress(OSError):
        os.chmod(chemin, mode)


def forcer_sur_disque(dossier):
    """Rend un renommage durable. Sans effet là où le système ne le permet pas
    (disque Windows)."""
    with contextlib.suppress(OSError):
        descripteur = os.open(dossier, os.O_RDONLY)
        try:
            os.fsync(descripteur)
        finally:
            os.close(descripteur)


def ecrire_json(chemin, donnees):
    """Écriture atomique en 600."""
    chemin = Path(chemin)
    temporaire = chemin.parent / f".{chemin.name}.{os.getpid()}.tmp"
    descripteur = os.open(temporaire, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descripteur, "w", encoding="utf-8") as fichier:
        json.dump(donnees, fichier, ensure_ascii=False, indent=1, sort_keys=True)
        fichier.flush()
        os.fsync(fichier.fileno())
    os.replace(temporaire, chemin)
    forcer_sur_disque(chemin.parent)


def lire_etat(dossier_local):
    try:
        etat = json.loads((Path(dossier_local) / "etat.json").read_text(encoding="utf-8"))
        return etat if isinstance(etat, dict) else {}
    except (OSError, ValueError):
        return {}


def archives(dossier):
    """Archives de ce programme dans un dossier, de la plus récente à la plus
    ancienne. Tout autre fichier (copie manuelle) est ignoré."""
    try:
        noms = [n for n in os.listdir(dossier) if MOTIF_ARCHIVE.match(n)]
    except OSError:
        return []
    return [Path(dossier) / n for n in sorted(noms, reverse=True)]


def sur_ce_pc(dossier, racine):
    """Vrai seulement pour le disque de WSL et le disque C: hors dossier
    synchronisé. Tout le reste (clé, autre disque, partage, OneDrive) est
    considéré hors machine."""
    reel = Path(os.path.realpath(dossier))
    if any(mot in partie.lower() for partie in reel.parts for mot in SYNCHRONISES):
        return False
    if reel.parts[:3] == ("/", "mnt", "c"):
        return True

    voisin = reel
    while not voisin.exists() and voisin != voisin.parent:
        voisin = voisin.parent
    try:
        return os.stat(voisin).st_dev == os.stat(racine).st_dev
    except OSError:
        return False


@contextlib.contextmanager
def verrou(dossier_local):
    descripteur = os.open(Path(dossier_local) / ".verrou", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(descripteur, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ErreurSauvegarde("occupe", "Une sauvegarde est déjà en cours.") from None
        yield
    finally:
        os.close(descripteur)


def _nettoyer_restes(dossier):
    """Retire les fichiers de travail laissés par un arrêt brutal. Seuls les
    préfixes de ce programme sont touchés (le verrou est tenu). Rend leur nombre."""
    try:
        noms = os.listdir(dossier)
    except OSError:
        return 0
    retires = 0
    for nom in noms:
        chemin = Path(dossier) / nom
        if nom.startswith(".travail-") and chemin.is_dir() and not chemin.is_symlink():
            shutil.rmtree(chemin, ignore_errors=True)
            retires += 1
        elif nom.startswith(f".partiel-{PREFIXE}"):
            with contextlib.suppress(OSError):
                chemin.unlink()
                retires += 1
    return retires


# ----------------------------------------------------------------------
# Constitution de l'archive
# ----------------------------------------------------------------------

def _copier_fichier(source, cible):
    cible.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    shutil.copyfile(source, cible)


def _copier_base(racine, travail):
    source = Path(racine) / BASE_REL
    if not source.is_file():
        raise ErreurSauvegarde("base_absente", "La base est absente.")

    cible = travail / BASE_REL
    cible.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        origine = sqlite3.connect(f"file:{quote(str(source))}?mode=ro", uri=True, timeout=30)
        try:
            copie = sqlite3.connect(cible)
            try:
                origine.backup(copie)
                controle = copie.execute("PRAGMA integrity_check").fetchall()
            finally:
                copie.close()
        finally:
            origine.close()
    except sqlite3.Error as erreur:
        if "full" in str(erreur).lower():
            raise ErreurSauvegarde("disque_plein", "Plus de place sur le disque.") from None
        raise ErreurSauvegarde("base", f"La base n'a pas pu être copiée ({type(erreur).__name__}).") from None

    if controle != [("ok",)]:
        raise ErreurSauvegarde("base_corrompue", "La copie de la base échoue au contrôle d'intégrité.")

    for suffixe in ("-wal", "-shm"):
        if Path(f"{cible}{suffixe}").exists():
            raise ErreurSauvegarde("base", "La copie de la base n'est pas tenue dans un seul fichier.")


def _signature(dossier):
    vue = {}
    for base, _sous, fichiers in os.walk(dossier):
        for nom in fichiers:
            chemin = os.path.join(base, nom)
            try:
                infos = os.stat(chemin)
            except FileNotFoundError:
                continue
            vue[os.path.relpath(chemin, dossier)] = (infos.st_size, infos.st_mtime_ns, infos.st_ino)
    return vue


def _copier_session(racine, travail):
    """Copie la session tant qu'elle bouge : on ne garde qu'un passage pendant
    lequel aucun fichier n'a changé."""
    source = Path(racine) / SESSION_REL
    cible = travail / SESSION_REL
    if not source.is_dir():
        raise ErreurSauvegarde("session_absente", "La session WhatsApp est absente.")

    copies = {}
    for _essai in range(ESSAIS_SESSION):
        avant = _signature(source)
        for relatif, signe in avant.items():
            if copies.get(relatif) == signe:
                continue
            try:
                _copier_fichier(source / relatif, cible / relatif)
                copies[relatif] = signe
            except FileNotFoundError:
                copies.pop(relatif, None)
        for relatif in [r for r in copies if r not in avant]:
            (cible / relatif).unlink(missing_ok=True)
            del copies[relatif]

        abimee = False
        if _signature(source) == avant and copies == avant:
            identifiants = cible / "creds.json"
            if identifiants.is_file():
                try:
                    json.loads(identifiants.read_bytes())
                except ValueError:
                    abimee = True
                    continue
            if not copies:
                raise ErreurSauvegarde("session_vide", "La session WhatsApp est vide.")
            return len(copies)

    if abimee:  # stable mais illisible, par exemple après une coupure de courant
        raise ErreurSauvegarde("session_abimee", "Les identifiants de la session WhatsApp sont illisibles.")
    raise ErreurSauvegarde(
        "session_instable", "La session WhatsApp changeait pendant la copie, nouvel essai plus tard."
    )


def _git(racine, *arguments):
    resultat = subprocess.run(
        ["git", "--no-optional-locks", "-c", f"safe.directory={racine}", "-C", str(racine), *arguments],
        capture_output=True, text=True, timeout=600,
    )
    if resultat.returncode != 0:
        raise ErreurSauvegarde("git", "La copie du dépôt Git a échoué.")
    return resultat.stdout


def _sources(racine, config):
    """Fichiers copiés tels quels, en chemins relatifs."""
    racine = Path(racine)
    relatifs = []

    for nom in DOSSIERS:
        dossier = racine / nom
        if not dossier.is_dir():
            raise ErreurSauvegarde("source_absente", f"Le dossier {nom} est absent.")
        for base, sous, fichiers in os.walk(dossier):
            sous[:] = [s for s in sous if s != "__pycache__"]
            for fichier in fichiers:
                chemin = Path(base) / fichier
                if chemin.is_file():
                    relatifs.append(chemin.relative_to(racine).as_posix())

    if not (racine / ".env").is_file():
        raise ErreurSauvegarde("source_absente", "Le fichier .env est absent.")
    relatifs.append(".env")

    compose = sorted(p.name for p in racine.iterdir() if fnmatch.fnmatch(p.name, "compose*.yaml"))
    if not compose:
        raise ErreurSauvegarde("source_absente", "Aucun fichier compose.")
    relatifs += compose

    relatifs += [r for r in config.get("fichiers_en_plus", []) if (racine / r).is_file()]
    return sorted(set(relatifs))


def _constituer(racine, config, travail, maintenant):
    """Rassemble tout dans le dossier de travail et rend le manifeste."""
    modes = {}
    for relatif in _sources(racine, config):
        _copier_fichier(Path(racine) / relatif, travail / relatif)
        modes[relatif] = stat.S_IMODE(os.stat(Path(racine) / relatif).st_mode)

    _copier_base(racine, travail)
    session = _copier_session(racine, travail)

    _git(racine, "bundle", "create", str(travail / BUNDLE), "--all")
    commit = _git(racine, "rev-parse", "HEAD").strip()
    non_commit = len(_git(racine, "status", "--porcelain").splitlines())

    fichiers = {}
    for base, _sous, noms in os.walk(travail):
        for nom in noms:
            chemin = Path(base) / nom
            relatif = chemin.relative_to(travail).as_posix()
            fichiers[relatif] = {
                "sha256": empreinte(chemin),
                "octets": chemin.stat().st_size,
                "mode": modes.get(relatif, 0o600),
            }

    return {
        "version": 1,
        "cree_le": vers_iso(maintenant),
        "session_fichiers": session,
        "git": {"commit": commit, "fichiers_non_commit": non_commit},
        "fichiers": fichiers,
    }


def _creer_archive(racine, config, dossier_local, maintenant):
    local = maintenant.astimezone(PARIS)
    nom = f"{PREFIXE}{local.strftime('%Y%m%d-%H%M%S')}.tar.gz"
    final = dossier_local / nom
    partiel = dossier_local / f".partiel-{nom}"
    if final.exists():
        raise ErreurSauvegarde("archive_existe", "Une archive porte déjà ce nom.")

    travail = Path(tempfile.mkdtemp(prefix=".travail-", dir=dossier_local))
    try:
        contenu = travail / "contenu"
        contenu.mkdir(mode=0o700)
        manifeste = _constituer(racine, config, contenu, maintenant)
        ecrire_json(travail / MANIFESTE, manifeste)

        descripteur = os.open(partiel, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descripteur, "wb") as brut:
            with tarfile.open(fileobj=brut, mode="w:gz", compresslevel=6) as archive:
                archive.add(travail / MANIFESTE, arcname=MANIFESTE)
                for relatif in sorted(manifeste["fichiers"]):
                    archive.add(contenu / relatif, arcname=relatif, recursive=False)
            brut.flush()
            os.fsync(brut.fileno())

        lire_archive(partiel)  # relue en entier avant d'être tenue pour valide
        os.replace(partiel, final)
        forcer_sur_disque(dossier_local)
        return final, manifeste
    finally:
        with contextlib.suppress(OSError):
            partiel.unlink()
        shutil.rmtree(travail, ignore_errors=True)


# ----------------------------------------------------------------------
# Lecture et contrôle d'une archive
# ----------------------------------------------------------------------

def _nom_sur(nom):
    chemin = PurePosixPath(nom)
    return (
        bool(nom) and not chemin.is_absolute() and "\\" not in nom
        and ".." not in chemin.parts and ".git" not in chemin.parts
        and chemin.as_posix() == nom
    )


def _zone(relatif):
    """Désigne l'endroit d'un fichier sans le nommer."""
    if relatif.startswith(SESSION_REL + "/"):
        return "la session WhatsApp"
    return relatif.split("/")[0]


def lire_archive(chemin, vers=None):
    """Contrôle toutes les empreintes d'une archive en clair et rend son
    manifeste. Avec `vers`, écrit les fichiers dans ce dossier privé."""
    try:
        with tarfile.open(chemin, "r:gz") as archive:
            membres = {}
            for membre in archive.getmembers():
                if not membre.isreg() or not _nom_sur(membre.name) or membre.name in membres:
                    raise ErreurSauvegarde("archive_refusee", "L'archive contient une entrée refusée.")
                membres[membre.name] = membre

            manifeste = json.load(archive.extractfile(membres.pop(MANIFESTE)))
            attendus = manifeste["fichiers"]
            if set(attendus) != set(membres):
                raise ErreurSauvegarde("manifeste", "Le manifeste ne correspond pas au contenu de l'archive.")

            for relatif, membre in membres.items():
                calcul = hashlib.sha256()
                sortie = None
                if vers is not None:
                    cible = Path(vers) / relatif
                    cible.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    sortie = open(cible, "xb")
                try:
                    source = archive.extractfile(membre)
                    for bloc in iter(lambda: source.read(1 << 20), b""):
                        calcul.update(bloc)
                        if sortie:
                            sortie.write(bloc)
                finally:
                    if sortie:
                        sortie.close()
                if calcul.hexdigest() != attendus[relatif]["sha256"]:
                    raise ErreurSauvegarde("empreinte_fausse", f"Empreinte fausse dans {_zone(relatif)}.")
    except ErreurSauvegarde:
        raise
    except (tarfile.TarError, EOFError, KeyError, ValueError, TypeError):
        raise ErreurSauvegarde("archive_illisible", "L'archive est illisible ou incomplète.") from None
    except OSError as erreur:
        if erreur.errno is None:
            raise ErreurSauvegarde("archive_illisible", "L'archive est illisible ou incomplète.") from None
        raise _erreur_systeme(erreur) from None

    return manifeste


# ----------------------------------------------------------------------
# Chiffrement (destinations hors machine)
# ----------------------------------------------------------------------

def _phrase(racine, config):
    fichier = (config.get("chiffrement") or {}).get("phrase_fichier")
    if not fichier:
        return None
    chemin = chemin_dans(racine, fichier)
    if not chemin.is_file() or chemin.stat().st_size == 0:
        raise ErreurSauvegarde("phrase_absente", "Le fichier de la phrase de chiffrement est absent ou vide.")
    return chemin


def _gpg(phrase, *arguments):
    maison = tempfile.mkdtemp(prefix="hkgpg-")
    try:
        resultat = subprocess.run(
            [
                "gpg", "--batch", "--yes", "--quiet", "--no-tty", "--homedir", maison,
                "--pinentry-mode", "loopback", "--passphrase-file", str(phrase), *arguments,
            ],
            capture_output=True, timeout=900,
        )
        if resultat.returncode != 0:
            raise ErreurSauvegarde("chiffrement", "gpg a refusé (phrase fausse ou fichier abîmé).")
    finally:
        subprocess.run(["gpgconf", "--homedir", maison, "--kill", "all"], capture_output=True, timeout=30)
        shutil.rmtree(maison, ignore_errors=True)


@contextlib.contextmanager
def en_clair(racine, config, archive, dossier_temporaire):
    """Rend le chemin d'une archive lisible (déchiffrée au besoin)."""
    archive = Path(archive)
    if not archive.is_file():
        raise ErreurSauvegarde("archive_absente", "Archive introuvable.")
    if archive.suffix != ".gpg":
        yield archive
        return

    phrase = _phrase(racine, config)
    if phrase is None:
        raise ErreurSauvegarde("phrase_absente", "Archive chiffrée et aucune phrase de chiffrement réglée.")
    travail = Path(tempfile.mkdtemp(prefix=".dechiffrement-", dir=dossier_temporaire))
    try:
        clair = travail / "archive.tar.gz"
        _gpg(phrase, "--output", str(clair), "--decrypt", str(archive))
        yield clair
    finally:
        shutil.rmtree(travail, ignore_errors=True)


# ----------------------------------------------------------------------
# Copies et rotation
# ----------------------------------------------------------------------

def _tourner(dossier, conserver):
    retirees = 0
    for ancienne in archives(dossier)[conserver:]:
        try:
            ancienne.unlink()
            retirees += 1
        except OSError:
            pass
    return retirees


def _copier_vers(racine, config, archive, dossier, travail_local, attendues):
    """Une copie dans une destination. Rend (écrite ?, fiche de la copie). Une
    copie déjà là n'est gardée que si son empreinte est la bonne : celle de
    l'archive, ou pour une copie chiffrée celle notée à son écriture."""
    dossier = Path(dossier)
    chiffrer = not sur_ce_pc(dossier, racine)
    phrase = _phrase(racine, config) if chiffrer else None
    if chiffrer and phrase is None:
        raise ErreurSauvegarde(
            "hors_pc_sans_chiffrement", "Destination hors de ce PC refusée sans chiffrement."
        )
    if not dossier.is_dir():
        raise ErreurSauvegarde("destination_absente", "La destination est absente.")

    nom = archive.name + (".gpg" if chiffrer else "")
    final = dossier / nom
    if chiffrer:
        attendue = attendues.get("sha256") if attendues.get("fichier") == nom else None
    else:
        attendue = empreinte(archive)
    if attendue and final.is_file() and empreinte(final) == attendue:
        return False, {"fichier": nom, "sha256": attendue}

    partiel = dossier / f".partiel-{nom}"
    travail = Path(tempfile.mkdtemp(prefix=".travail-", dir=travail_local))
    try:
        source = archive
        if chiffrer:
            source = travail / nom
            _gpg(phrase, "--symmetric", "--cipher-algo", "AES256", "--output", str(source), str(archive))
            relu = travail / "relu"
            _gpg(phrase, "--output", str(relu), "--decrypt", str(source))
            if empreinte(relu) != empreinte(archive):
                raise ErreurSauvegarde("chiffrement", "La copie chiffrée ne redonne pas l'archive.")

        shutil.copyfile(source, partiel)
        restreindre(partiel, 0o600)
        with open(partiel, "rb+") as ecrit:
            os.fsync(ecrit.fileno())
        somme = empreinte(source)
        if empreinte(partiel) != somme:
            raise ErreurSauvegarde("copie_fausse", "La copie écrite diffère de l'archive.")
        os.replace(partiel, final)
        forcer_sur_disque(dossier)
        return True, {"fichier": nom, "sha256": somme}
    finally:
        with contextlib.suppress(OSError):
            partiel.unlink()
        shutil.rmtree(travail, ignore_errors=True)


# ----------------------------------------------------------------------
# sauvegarder
# ----------------------------------------------------------------------

def _dans_fenetre(local, config):
    moment = local.time().replace(tzinfo=None)
    return any(_heure(debut) <= moment < _heure(fin) for debut, fin in config["fenetres_interdites"])


def _plan(racine, config, maintenant, forcer):
    """Ce qu'il y a à faire maintenant : (créer une archive, raison)."""
    local = maintenant.astimezone(PARIS)
    if _dans_fenetre(local, config):
        return False, "fenetre_interdite"
    if forcer:
        return True, "forcee"

    jour = local.strftime("%Y%m%d")
    dossier_local = chemin_dans(racine, config["dossier_local"])
    if any(MOTIF_ARCHIVE.match(a.name).group(1) == jour for a in archives(dossier_local)):
        return False, "deja_faite"
    if local.time().replace(tzinfo=None) < _heure(config["heure_debut"]):
        return False, "avant_l_heure"
    return True, "a_faire"


def _fiche(archive, cree_le):
    return {
        "archive": archive.name, "cree_le": cree_le,
        "octets": archive.stat().st_size, "sha256": empreinte(archive),
    }


def _reconcilier(dossier_local, etat, maintenant):
    """La plus récente archive doit être celle que l'état connaît. Sinon (arrêt
    brutal entre l'écriture et la note, état perdu, fichier abîmé), elle est
    relue en entier : intacte elle est reprise, abîmée elle est mise de côté."""
    mises_de_cote = 0
    for archive in archives(dossier_local):
        fiche = etat.get("derniere") or {}
        if fiche.get("archive") == archive.name and fiche.get("sha256") == empreinte(archive):
            break
        try:
            manifeste = lire_archive(archive)
        except ErreurSauvegarde as erreur:
            if erreur.code not in ("archive_illisible", "archive_refusee", "manifeste", "empreinte_fausse"):
                raise
            os.replace(archive, archive.with_name(archive.name + ".invalide"))
            forcer_sur_disque(dossier_local)
            mises_de_cote += 1
            for cle in ("derniere", "complete"):
                if (etat.get(cle) or {}).get("archive") == archive.name:
                    etat.pop(cle)
            etat["dernier_echec"] = {"le": vers_iso(maintenant), "etape": "controle", "code": "archive_abimee"}
            continue
        etat["derniere"] = _fiche(archive, manifeste["cree_le"])
        break
    return mises_de_cote


def sauvegarder(racine, config, maintenant, forcer=False):
    """Rend (résultat, code de sortie). Ne lève pas d'erreur pour un échec
    prévu : il est écrit dans l'état et dans le résultat."""
    racine = Path(racine)
    dossier_local = chemin_dans(racine, config["dossier_local"])

    if not config["actif"]:
        return {"actif": False, "action": "rien"}, 0

    creer, raison = _plan(racine, config, maintenant, forcer)
    if raison == "fenetre_interdite":
        return {"actif": True, "action": "rien", "raison": raison}, 0

    if not sur_ce_pc(dossier_local, racine):
        raise ErreurSauvegarde("local_hors_pc", "Le dossier des archives doit être sur ce PC.")
    dossier_local.mkdir(mode=0o700, parents=True, exist_ok=True)
    restreindre(dossier_local, 0o700)

    resultat = {"actif": True, "action": "rien", "raison": raison, "copies": {}, "retirees": 0}
    echec = None

    with verrou(dossier_local):
        resultat["restes_nettoyes"] = _nettoyer_restes(dossier_local)
        etat = lire_etat(dossier_local)
        resultat["mises_de_cote"] = _reconcilier(dossier_local, etat, maintenant)
        creer, resultat["raison"] = _plan(racine, config, maintenant, forcer)  # relu sous verrou

        if creer:
            try:
                archive, manifeste = _creer_archive(racine, config, dossier_local, maintenant)
                resultat.update(
                    action="archive", archive=archive.name, octets=archive.stat().st_size,
                    session_fichiers=manifeste["session_fichiers"],
                    fichiers_non_commit=manifeste["git"]["fichiers_non_commit"],
                )
                etat["derniere"] = _fiche(archive, vers_iso(maintenant))
                ecrire_json(dossier_local / "etat.json", {**etat, "version": 1})  # notée avant les copies
            except Exception as exception:  # tout échec est consigné, jamais de chemin
                erreur = _erreur_systeme(exception)
                echec = {"le": vers_iso(maintenant), "etape": "archive", "code": erreur.code}
                resultat["erreur"] = erreur.message

        derniere = etat.get("derniere")
        archive = dossier_local / derniere["archive"] if derniere else None

        if archive is not None and archive.is_file():
            toutes = True
            for copie in config["copies"]:
                nom = copie["nom"]
                destination = chemin_dans(racine, copie["dossier"])
                try:
                    resultat["restes_nettoyes"] += _nettoyer_restes(destination)
                    empreintes = etat.setdefault("empreintes_copies", {})
                    ecrite, empreintes[nom] = _copier_vers(
                        racine, config, archive, destination, dossier_local, empreintes.get(nom) or {}
                    )
                    resultat["copies"][nom] = "ecrite" if ecrite else "presente"
                    resultat["retirees"] += _tourner(destination, config["conserver"])
                except Exception as exception:
                    erreur = _erreur_systeme(exception)
                    toutes = False
                    resultat["copies"][nom] = erreur.code
                    echec = {"le": vers_iso(maintenant), "etape": f"copie {nom}", "code": erreur.code}
                    resultat["erreur"] = erreur.message

            if toutes:
                etat["complete"] = dict(derniere)
            etat["copies"] = {
                nom: "ok" if valeur in ("ecrite", "presente") else valeur
                for nom, valeur in resultat["copies"].items()
            }
            # La rotation ne vient qu'après une archive valide.
            resultat["retirees"] += _tourner(dossier_local, config["conserver"])

        if echec:
            etat["dernier_echec"] = echec
        elif etat.get("complete") == etat.get("derniere"):
            etat["dernier_echec"] = None
        etat["version"] = 1
        ecrire_json(dossier_local / "etat.json", etat)

    return resultat, 1 if echec else 0


def a_blanc(racine, config, maintenant, forcer=False):
    """Montre ce qui serait fait, sans rien écrire."""
    racine = Path(racine)
    creer, raison = _plan(racine, config, maintenant, forcer)
    dossier_local = chemin_dans(racine, config["dossier_local"])

    resultat = {
        "a_blanc": True, "actif": config["actif"], "creerait_une_archive": creer, "raison": raison,
        "dossier_local_sur_ce_pc": sur_ce_pc(dossier_local, racine),
        "archives_locales": len(archives(dossier_local)), "copies": {},
    }
    try:
        resultat["fichiers"] = len(_sources(racine, config))
        resultat["base_presente"] = (racine / BASE_REL).is_file()
        resultat["session_fichiers"] = len(_signature(racine / SESSION_REL))
    except ErreurSauvegarde as erreur:
        resultat["erreur"] = erreur.message

    for copie in config["copies"]:
        dossier = chemin_dans(racine, copie["dossier"])
        local = sur_ce_pc(dossier, racine)
        resultat["copies"][copie["nom"]] = {
            "presente": dossier.is_dir(), "sur_ce_pc": local,
            "acceptee": local or bool((config.get("chiffrement") or {}).get("phrase_fichier")),
        }
    return resultat


# ----------------------------------------------------------------------
# verifier, restaurer
# ----------------------------------------------------------------------

def _derniere_archive(racine, config):
    liste = archives(chemin_dans(racine, config["dossier_local"]))
    if not liste:
        raise ErreurSauvegarde("archive_absente", "Aucune archive dans le dossier local.")
    return liste[0]


def _controler_base(chemin):
    connexion = sqlite3.connect(f"file:{quote(str(chemin))}?mode=ro&immutable=1", uri=True)
    try:
        if connexion.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ErreurSauvegarde("base_corrompue", "La base de l'archive échoue au contrôle d'intégrité.")
    finally:
        connexion.close()


def verifier(racine, config, archive=None):
    archive = Path(archive) if archive else _derniere_archive(racine, config)
    travail = Path(tempfile.mkdtemp(prefix="hk-verification-"))
    try:
        with en_clair(racine, config, archive, travail) as clair:
            manifeste = lire_archive(clair, vers=travail / "contenu")
        _controler_base(travail / "contenu" / BASE_REL)
    finally:
        shutil.rmtree(travail, ignore_errors=True)

    return {
        "archive": archive.name, "valide": True, "cree_le": manifeste["cree_le"],
        "fichiers": len(manifeste["fichiers"]), "session_fichiers": manifeste["session_fichiers"],
        "integrite_base": "ok", "git": manifeste["git"],
    }


def _destination_libre(vers, racine):
    brut = Path(vers).absolute()
    if brut.is_symlink():
        raise ErreurSauvegarde("destination_refusee", "La destination est un lien symbolique.")
    vers = Path(os.path.realpath(brut))
    racine = Path(os.path.realpath(racine))

    if vers == racine or racine in vers.parents or vers in racine.parents:
        raise ErreurSauvegarde("destination_refusee", "Jamais de restauration dans ou par-dessus la production.")
    if vers.exists() and (not vers.is_dir() or any(vers.iterdir())):
        raise ErreurSauvegarde("dossier_non_vide", "Le dossier de restauration n'est pas vide.")
    if not vers.parent.is_dir():
        raise ErreurSauvegarde("destination_refusee", "Le dossier parent de la destination est absent.")
    if not sur_ce_pc(vers, racine):
        raise ErreurSauvegarde("destination_refusee", "La restauration se fait sur ce PC.")
    return vers


def _nettoyer_restaurations(parent):
    """Les restes d'une restauration interrompue contiennent des secrets : ceux
    de plus de deux heures sont retirés."""
    limite = datetime.now().timestamp() - 7200
    for reste in Path(parent).glob(".restauration-*"):
        with contextlib.suppress(OSError):
            if reste.is_dir() and not reste.is_symlink() and reste.stat().st_mtime < limite:
                shutil.rmtree(reste, ignore_errors=True)


def restaurer(racine, config, vers, archive=None):
    racine = Path(racine)
    vers = _destination_libre(vers, racine)
    archive = Path(archive) if archive else _derniere_archive(racine, config)

    # Tout est assemblé à côté, puis mis en place d'un seul renommage : une
    # restauration interrompue ne laisse jamais un dossier à moitié rempli.
    _nettoyer_restaurations(vers.parent)
    travail = Path(tempfile.mkdtemp(prefix=".restauration-", dir=vers.parent))
    ancien_masque = os.umask(0o077)
    try:
        contenu = travail / "contenu"
        with en_clair(racine, config, archive, travail) as clair:
            manifeste = lire_archive(clair, vers=contenu)
        _controler_base(contenu / BASE_REL)
        arbre = travail / "arbre"

        # Le code avec les droits habituels, les données et les secrets en privé.
        os.umask(0o022)
        clone = subprocess.run(
            ["git", "clone", "--quiet", str(contenu / BUNDLE), str(arbre)],
            capture_output=True, timeout=900,
        )
        os.umask(0o077)
        if clone.returncode != 0:
            raise ErreurSauvegarde("git", "Le dépôt Git de l'archive ne se restaure pas.")
        subprocess.run(["git", "-C", str(arbre), "remote", "remove", "origin"], capture_output=True, timeout=60)
        os.chmod(arbre, 0o700)

        for nom in DOSSIERS:  # exactement ceux de l'archive
            if (arbre / nom).is_dir():
                shutil.rmtree(arbre / nom)

        for relatif, infos in manifeste["fichiers"].items():
            if relatif == BUNDLE:
                continue
            cible = arbre / relatif
            prive = relatif.startswith(("data/", "secrets/"))
            os.umask(0o077 if prive else 0o022)
            cible.parent.mkdir(parents=True, exist_ok=True)
            os.umask(0o077)
            shutil.move(str(contenu / relatif), str(cible))
            os.chmod(cible, infos.get("mode", 0o600) & 0o777)
        (arbre / "secrets").mkdir(mode=0o700, exist_ok=True)
        os.sync()
        os.replace(arbre, vers)  # remplace un dossier absent ou vide seulement
        forcer_sur_disque(vers.parent)
    finally:
        os.umask(ancien_masque)
        shutil.rmtree(travail, ignore_errors=True)

    return {
        "restaure": True, "archive": archive.name, "dossier": str(vers), "cree_le": manifeste["cree_le"],
        "fichiers": len(manifeste["fichiers"]), "session_fichiers": manifeste["session_fichiers"],
        "git": manifeste["git"],
        "attention": "Ne jamais démarrer cet agent avec le réseau tant que l'autre tourne.",
    }


def essayer_image(racine, config, vers, lancer=subprocess.run):
    """Fait lire la base et la session restaurées par l'image de l'agent, sans
    aucun réseau. Ne rend que des comptes et des oui ou non."""
    nom = f"hk-essai-restauration-{secrets.token_hex(4)}"
    commande = [
        "docker", "run", "--rm", "--network", "none", "--name", nom,
        "--user", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{Path(vers) / 'data'}:/essai",
        "-v", f"{SCRIPTS / 'lecture_image.mjs'}:/app/lecture_image.mjs:ro",
        config.get("image", "housekeeper-ai-agent-ai-agent"),
        "node", "/app/lecture_image.mjs", "/essai",
    ]
    try:
        resultat = lancer(commande, capture_output=True, text=True, timeout=180)
    except subprocess.TimeoutExpired:
        lancer(["docker", "rm", "-f", nom], capture_output=True, timeout=60)
        raise ErreurSauvegarde("image", "L'image n'a pas répondu à temps.") from None
    except OSError:
        raise ErreurSauvegarde("image", "Docker est introuvable.") from None

    if resultat.returncode != 0:
        raise ErreurSauvegarde("image", "L'image n'a pas pu lire la base restaurée.")
    try:
        return json.loads(resultat.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise ErreurSauvegarde("image", "Réponse de l'image illisible.") from None


# ----------------------------------------------------------------------
# Programme
# ----------------------------------------------------------------------

def construire_analyseur():
    commun = argparse.ArgumentParser(add_help=False)
    commun.add_argument("--racine", default=str(RACINE), help="racine du projet (essais)")
    commun.add_argument("--config", help="réglages (par défaut config/sauvegarde.json)")
    commun.add_argument("--maintenant", help=argparse.SUPPRESS)

    analyseur = argparse.ArgumentParser(
        prog="hk_sauvegarde.py", description="Sauvegarde et restauration de Housekeeper."
    )
    sous = analyseur.add_subparsers(dest="commande", required=True)

    s = sous.add_parser("sauvegarder", parents=[commun], help="une archive par jour (cron)")
    s.add_argument("--a-blanc", action="store_true", help="rien n'est écrit")
    s.add_argument("--forcer", action="store_true", help="une archive maintenant, même si celle du jour existe")

    sous.add_parser("etat", parents=[commun], help="dernière archive et copies")

    v = sous.add_parser("verifier", parents=[commun], help="contrôle une archive")
    v.add_argument("archive", nargs="?")

    r = sous.add_parser("restaurer", parents=[commun], help="restaure dans un dossier vide")
    r.add_argument("--vers", required=True)
    r.add_argument("--archive")
    r.add_argument("--avec-image", action="store_true", help="fait lire le résultat par l'image, sans réseau")
    return analyseur


def main(argv=None):
    args = construire_analyseur().parse_args(argv)
    os.umask(0o077)
    racine = Path(args.racine).resolve()
    maintenant = lire_iso(args.maintenant) if args.maintenant else datetime.now(timezone.utc)
    code = 0

    try:
        config = charger_config(args.config or racine / "config" / "sauvegarde.json")

        if args.commande == "sauvegarder":
            if args.a_blanc:
                resultat = a_blanc(racine, config, maintenant, args.forcer)
            else:
                if config.get("relais"):
                    sys.path.insert(0, str(SCRIPTS))
                    import relais
                    battement = relais.ecrire_battement(racine, config, maintenant)
                resultat, code = sauvegarder(racine, config, maintenant, args.forcer)
                if config.get("relais"):
                    resultat["battement"] = battement
        elif args.commande == "etat":
            dossier = chemin_dans(racine, config["dossier_local"])
            resultat = {
                "actif": config["actif"], "relais": bool(config.get("relais")),
                "archives_locales": len(archives(dossier)), **lire_etat(dossier),
            }
        elif args.commande == "verifier":
            resultat = verifier(racine, config, args.archive)
        else:
            resultat = restaurer(racine, config, args.vers, args.archive)
            if args.avec_image:
                resultat["image"] = essayer_image(racine, config, resultat["dossier"])
    except Exception as exception:
        erreur = _erreur_systeme(exception)
        resultat, code = {"erreur": erreur.message, "code": erreur.code}, 1

    resultat.setdefault("passage", vers_iso(maintenant))
    print(json.dumps(resultat, ensure_ascii=False, sort_keys=True))
    return code


if __name__ == "__main__":
    sys.exit(main())
