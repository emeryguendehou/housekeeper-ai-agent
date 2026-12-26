#!/usr/bin/env python3
"""
Surveillance Housekeeper : accès à Docker en lecture seule.

Le programme de surveillance ne redémarre, n'arrête et ne crée jamais rien.
Seules deux sous-commandes sont acceptées, vérifiées par le code avant tout
lancement.

- docker inspect --format <modèle fixe> <conteneur> : état et compteur de
  redémarrages. Le modèle fixe ne lit pas la configuration du conteneur
  (jamais les variables d'environnement).
- docker logs --timestamps [--since <date>] <conteneur>.

DockerSimule remplace Docker par des fichiers d'exemple (essais et tests).
"""

import json
import re
import subprocess
from datetime import timezone
from pathlib import Path

from stockage import lire_iso

SOUS_COMMANDES = ("inspect", "logs")

# Seul modèle d'inspection accepté : État, compteur, nom. Rien de Config.
MODELE_INSPECTION = (
    '{"state":{{json .State}},"restart":{{.RestartCount}},"nom":{{json .Name}}}'
)

RE_NOM = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$")
RE_LIGNE = re.compile(
    r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s(.*)$"
)


class DockerRefuse(Exception):
    """Commande Docker non autorisée par le programme."""


class DockerIndisponible(Exception):
    """Docker ne répond pas : le contrôle devient « inconnu »."""


class ConteneurAbsent(Exception):
    """Docker répond, mais le conteneur n'existe pas."""


def verifier_commande(arguments):
    """Valide une commande docker (sans le mot « docker »). Lève DockerRefuse."""
    arguments = list(arguments)

    if not arguments or arguments[0] not in SOUS_COMMANDES:
        raise DockerRefuse(
            "Sous-commande Docker refusée : seules inspect et logs sont permises."
        )

    nom = arguments[-1]
    if not isinstance(nom, str) or not RE_NOM.match(nom):
        raise DockerRefuse("Nom de conteneur refusé.")

    milieu = arguments[1:-1]

    if arguments[0] == "inspect":
        if milieu != ["--format", MODELE_INSPECTION]:
            raise DockerRefuse("Modèle d'inspection refusé.")
        return arguments

    # logs
    index = 0
    while index < len(milieu):
        option = milieu[index]
        if option == "--timestamps":
            index += 1
        elif option == "--since" and index + 1 < len(milieu):
            if not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", milieu[index + 1]
            ):
                raise DockerRefuse("Date de lecture des journaux refusée.")
            index += 2
        else:
            raise DockerRefuse("Option Docker refusée.")

    if "--timestamps" not in milieu:
        raise DockerRefuse("Les journaux se lisent avec --timestamps.")
    return arguments


def lire_lignes(texte):
    """Lignes horodatées « <date> <texte> » en couples (datetime UTC, texte).
    Les lignes sans horodatage (suite d'un dessin de code QR) sont ignorées."""
    lignes = []

    for brut in texte.splitlines():
        correspondance = RE_LIGNE.match(brut)
        if not correspondance:
            continue
        try:
            moment = lire_iso(correspondance.group(1))
        except ValueError:
            continue
        lignes.append((moment, correspondance.group(2)))

    lignes.sort(key=lambda couple: couple[0])
    return lignes


def _vers_docker(moment):
    moment = moment.astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond:06d}Z"


class DockerReel:
    def __init__(self, lanceur=None, delai=25):
        self._lanceur = lanceur or self._lancer_vraiment
        self._delai = delai

    @staticmethod
    def _lancer_vraiment(arguments, delai):
        resultat = subprocess.run(
            ["docker", *arguments],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=delai,
        )
        return resultat.returncode, resultat.stdout, resultat.stderr

    def _executer(self, arguments):
        verifier_commande(arguments)

        try:
            code, sortie, erreur = self._lanceur(list(arguments), self._delai)
        except (OSError, subprocess.TimeoutExpired) as exception:
            raise DockerIndisponible(type(exception).__name__) from None

        return code, sortie, erreur

    def inspecter(self, nom):
        code, sortie, erreur = self._executer(
            ["inspect", "--format", MODELE_INSPECTION, nom]
        )

        if code != 0:
            if "no such" in (erreur or "").lower():
                raise ConteneurAbsent(nom)
            raise DockerIndisponible("docker inspect a échoué")

        try:
            donnees = json.loads(sortie)
            return {
                "state": dict(donnees["state"]),
                "restart": int(donnees["restart"]),
            }
        except (ValueError, KeyError, TypeError):
            raise DockerIndisponible("réponse de docker inspect illisible") from None

    def journaux(self, nom, depuis=None):
        arguments = ["logs", "--timestamps"]
        if depuis is not None:
            arguments += ["--since", _vers_docker(depuis)]
        arguments.append(nom)

        code, sortie, erreur = self._executer(arguments)

        if code != 0:
            if "no such" in (erreur or "").lower():
                raise ConteneurAbsent(nom)
            raise DockerIndisponible("docker logs a échoué")

        # Docker renvoie la sortie standard et l'erreur standard à part.
        return lire_lignes((sortie or "") + "\n" + (erreur or ""))


class DockerSimule:
    """Docker remplacé par des fichiers d'exemple.

    <dossier>/<conteneur>.inspect.json  : {"state": {...}, "restart": 0}
    <dossier>/<conteneur>.logs          : lignes « <date> <texte> »
    <dossier>/<conteneur>.indisponible  : présent, Docker « ne répond pas »
    Un conteneur sans fichier inspect.json est absent."""

    def __init__(self, dossier):
        self.dossier = Path(dossier)

    def _chemin(self, nom, suffixe):
        if not RE_NOM.match(nom):
            raise DockerRefuse("Nom de conteneur refusé.")
        return self.dossier / f"{nom}.{suffixe}"

    def inspecter(self, nom):
        if self._chemin(nom, "indisponible").exists():
            raise DockerIndisponible("simulé")
        chemin = self._chemin(nom, "inspect.json")
        if not chemin.is_file():
            raise ConteneurAbsent(nom)
        donnees = json.loads(chemin.read_text(encoding="utf-8"))
        return {"state": dict(donnees["state"]), "restart": int(donnees["restart"])}

    def journaux(self, nom, depuis=None):
        if self._chemin(nom, "indisponible").exists():
            raise DockerIndisponible("simulé")
        if not self._chemin(nom, "inspect.json").is_file():
            raise ConteneurAbsent(nom)
        chemin = self._chemin(nom, "logs")
        texte = chemin.read_text(encoding="utf-8") if chemin.is_file() else ""
        lignes = lire_lignes(texte)
        if depuis is not None:
            lignes = [couple for couple in lignes if couple[0] >= depuis]
        return lignes
