#!/usr/bin/env python3
"""
Surveillance Housekeeper : banc de simulation (essais et tests).

Le banc remplace tout ce qui touche au système réel.
- Docker : des fichiers d'exemple (DockerSimule) ;
- base : une COPIE de la base, faite avec l'API de sauvegarde de SQLite
  (source ouverte en lecture seule), plus des lignes de synthèse ;
- horloge : le temps est simulé, aucun passage n'attend réellement ;
- canaux : FauxCanaux, rien n'est envoyé (sauf demande explicite --envoyer
  dans la commande « simuler », qui utilise alors les vrais canaux).
"""

import json
import shutil
import sqlite3
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote
from zoneinfo import ZoneInfo

import moteur
import stockage
from docker_acces import DockerSimule
from stockage import vers_iso

PARIS = ZoneInfo("Europe/Paris")
RACINE = stockage.ROOT

DDL_TRACE = """
CREATE TABLE IF NOT EXISTS hk_trace (
  trace_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('private','group')),
  kind TEXT NOT NULL CHECK(kind IN ('text','voice','reaction')),
  outcome TEXT NOT NULL,
  reply_ms INTEGER,
  total_ms INTEGER NOT NULL,
  gemini_calls INTEGER NOT NULL,
  gemini_errors INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL
);
"""

DDL_SORTIE = """
CREATE TABLE IF NOT EXISTS wa_sortie (
  cle TEXT PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  chat TEXT NOT NULL,
  contenu_json TEXT,
  cree_le TEXT NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('prévu', 'en cours', 'envoyé', 'ambigu', 'expiré')),
  message_id TEXT
);
"""


class SimulationPlantage(BaseException):
    """Arrêt brutal simulé (comme un kill) : n'est pas une Exception."""


class FauxCanaux:
    """Canaux qui n'envoient rien et gardent ce qui serait parti."""

    def __init__(self, distants=("email",), panne=False, plantage_avant_envoi=False):
        self.distants = tuple(distants)
        self.panne = panne
        self.plantage_avant_envoi = plantage_avant_envoi
        self.envois = []
        self.signaux = []
        self.erreurs = {}

    def configures(self):
        return {
            "email": "email" in self.distants,
            "autre_numero": "autre_numero" in self.distants,
            "relais": False,
            "poste": True,
        }

    def distants_configures(self):
        return list(self.distants)

    def envoyer(self, sujet, corps, ignorer=(), avec_poste=True):
        if self.plantage_avant_envoi:
            raise SimulationPlantage("arrêt brutal simulé")

        resultats = {}
        for canal in self.distants:
            if canal in ignorer:
                resultats[canal] = "ok"
            elif self.panne:
                resultats[canal] = "echec"
                self.erreurs[canal] = "PanneSimulee"
            else:
                resultats[canal] = "ok"
                self.envois.append({"canal": canal, "sujet": sujet, "corps": corps})
        if avec_poste:
            resultats["poste"] = "ok"
        return resultats

    def signal_vie(self, echec=False):
        self.signaux.append("fail" if echec else "ok")
        return "ok"


class Banc:
    def __init__(self, debut=None, racine=None, dossier=None, distants=("email",)):
        self.racine = Path(racine) if racine else RACINE
        self.dossier_temp = Path(dossier) if dossier else Path(
            tempfile.mkdtemp(prefix="hk-surveillance-banc-")
        )
        self.donnees = self.dossier_temp / "surveillance"
        self.dossier_docker = self.dossier_temp / "docker"
        self.base = self.dossier_temp / "copie.sqlite"
        # Jamais les réglages réels de la sauvegarde : absent, le contrôle est muet.
        self.sauvegarde = self.dossier_temp / "config" / "sauvegarde.json"
        self.dossier_docker.mkdir(parents=True, exist_ok=True)
        self.maintenant = debut or datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)
        self.config = moteur.charger_config(self.racine / "config" / "surveillance.json")
        self.docker = DockerSimule(self.dossier_docker)
        self.canaux = FauxCanaux(distants)
        self.secrets = {}
        self.simulation = False
        self.derniere = None

    # ---- nettoyage -------------------------------------------------
    def nettoyer(self):
        shutil.rmtree(self.dossier_temp, ignore_errors=True)

    # ---- Docker simulé ---------------------------------------------
    def conteneur(self, nom, en_marche=True, redemarrage=False, oom=False,
                  restart=0, demarre=None, en_pause=False):
        demarre = demarre or (self.maintenant - timedelta(days=2))
        donnees = {
            "state": {
                "Status": "running" if en_marche else "exited",
                "Running": en_marche, "Paused": en_pause,
                "Restarting": redemarrage, "OOMKilled": oom, "Dead": False,
                "ExitCode": 0, "Error": "",
                "StartedAt": vers_iso(demarre).replace(".000000Z", ".000000000Z"),
                "FinishedAt": "0001-01-01T00:00:00Z",
            },
            "restart": restart,
        }
        (self.dossier_docker / f"{nom}.inspect.json").write_text(
            json.dumps(donnees), encoding="utf-8"
        )

    def retirer_conteneur(self, nom):
        (self.dossier_docker / f"{nom}.inspect.json").unlink(missing_ok=True)

    def docker_indisponible(self, nom, oui=True):
        chemin = self.dossier_docker / f"{nom}.indisponible"
        if oui:
            chemin.write_text("", encoding="utf-8")
        else:
            chemin.unlink(missing_ok=True)

    def ligne(self, nom, moment, texte):
        horodatage = moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + \
            f"{moment.microsecond:06d}000Z"
        with open(self.dossier_docker / f"{nom}.logs", "a", encoding="utf-8") as fichier:
            fichier.write(f"{horodatage} {texte}\n")

    # ---- base de copie ---------------------------------------------
    def creer_base(self, copie_de=None):
        """Copie la base réelle avec l'API de sauvegarde (source en lecture
        seule), puis vide les deux tables lues pour un scénario déterministe.
        Sans base source, crée des tables vides au même schéma."""
        if copie_de is not None and Path(copie_de).is_file():
            source = sqlite3.connect(
                f"file:{quote(str(copie_de))}?mode=ro", uri=True, timeout=10
            )
            try:
                destination = sqlite3.connect(self.base)
                try:
                    source.backup(destination)
                finally:
                    destination.close()
            finally:
                source.close()

        connexion = sqlite3.connect(self.base)
        try:
            connexion.executescript(DDL_TRACE + DDL_SORTIE)
            connexion.execute("DELETE FROM hk_trace")
            connexion.execute("DELETE FROM wa_sortie WHERE substr(cle, 1, 16) = 'regles:invalide:'")
            connexion.commit()
        finally:
            connexion.close()

    def trace(self, moment, appels, erreurs, identifiant=None):
        connexion = sqlite3.connect(self.base)
        try:
            identifiant = identifiant or f"synthese-{vers_iso(moment)}-{appels}-{erreurs}"
            connexion.execute(
                "INSERT INTO hk_trace (trace_id, received_at, channel, kind, outcome, "
                "reply_ms, total_ms, gemini_calls, gemini_errors, prompt_tokens, output_tokens) "
                "VALUES (?, ?, 'private', 'text', 'replied', 100, 200, ?, ?, 0, 0)",
                (identifiant, vers_iso(moment)[:-4] + "Z", appels, erreurs),
            )
            connexion.commit()
        finally:
            connexion.close()

    def sortie(self, cle, etat, cree_le):
        connexion = sqlite3.connect(self.base)
        try:
            connexion.execute(
                "INSERT OR REPLACE INTO wa_sortie (cle, chat, contenu_json, cree_le, etat) "
                "VALUES (?, 'synthese', NULL, ?, ?)",
                (cle, vers_iso(cree_le)[:-4] + "Z", etat),
            )
            connexion.commit()
        finally:
            connexion.close()

    def changer_etat_sortie(self, cle, etat):
        connexion = sqlite3.connect(self.base)
        try:
            connexion.execute("UPDATE wa_sortie SET etat = ? WHERE cle = ?", (etat, cle))
            connexion.commit()
        finally:
            connexion.close()

    # ---- sauvegarde simulée ------------------------------------------
    def regler_sauvegarde(self, actif=True):
        self.sauvegarde.parent.mkdir(parents=True, exist_ok=True)
        self.sauvegarde.write_text(
            json.dumps({"actif": actif, "dossier_local": "backups/auto"}), encoding="utf-8"
        )

    def sauvegarde_faite(self, moment, copie=True):
        """Écrit l'état que laisse le programme de sauvegarde, avec une fausse archive."""
        dossier = self.dossier_temp / "backups" / "auto"
        dossier.mkdir(parents=True, exist_ok=True)
        nom = f"hk-sauvegarde-{moment.astimezone(PARIS).strftime('%Y%m%d-%H%M%S')}.tar.gz"
        (dossier / nom).write_bytes(b"")
        chemin = dossier / "etat.json"
        etat = json.loads(chemin.read_text(encoding="utf-8")) if chemin.is_file() else {}
        etat["derniere"] = {"archive": nom, "cree_le": vers_iso(moment)}
        if copie:
            etat["complete"] = dict(etat["derniere"])
        chemin.write_text(json.dumps(etat), encoding="utf-8")

    # ---- passages ----------------------------------------------------
    def contexte(self, ecrire=True):
        return moteur.Contexte(
            maintenant=self.maintenant, config=self.config, docker=self.docker,
            base=self.base, dossier=self.donnees, canaux=self.canaux,
            secrets=self.secrets, ecrire=ecrire, simulation=self.simulation,
            sauvegarde=self.sauvegarde,
        )

    def passage(self, avance_minutes=0):
        self.maintenant = self.maintenant + timedelta(minutes=avance_minutes)
        self.derniere = moteur.executer_passage(self.contexte())
        return self.derniere

    def etat(self):
        return json.loads((self.donnees / "etat.json").read_text(encoding="utf-8"))

    def avancer(self, **kwargs):
        self.maintenant = self.maintenant + timedelta(**kwargs)


# ----------------------------------------------------------------------
# Scénarios de la commande « simuler »
# ----------------------------------------------------------------------

SCENARIOS = ("agent", "whatsapp", "scheduler", "ia", "regles", "sauvegarde")


def midi_paris(moment=None):
    """Midi, heure de Paris, du jour courant : départ de l'horloge simulée,
    loin de minuit et de l'heure de préparation."""
    local = (moment or datetime.now(timezone.utc)).astimezone(PARIS)
    return datetime(local.year, local.month, local.day, 12, 0, tzinfo=PARIS).astimezone(timezone.utc)


def _preparer_commun(banc):
    """État sain : agent et scheduler en marche, WhatsApp connecté, journée et
    préparation du jour déjà passées."""
    noms = banc.config["conteneurs"]
    jour = banc.maintenant.astimezone(PARIS).date().isoformat()

    banc.conteneur(noms["agent"], demarre=banc.maintenant - timedelta(days=2))
    banc.conteneur(noms["scheduler"], demarre=banc.maintenant - timedelta(days=5))
    banc.ligne(noms["agent"], banc.maintenant - timedelta(hours=2), "✅ WhatsApp connecté !")
    banc.ligne(noms["scheduler"], banc.maintenant - timedelta(hours=11),
               f"INFO | Journée {jour} traitée. Mode=apply.")
    banc.ligne(noms["scheduler"], banc.maintenant - timedelta(hours=2),
               f"INFO | Messages du {jour} préparés. Mode=apply. Aucun envoi.")


def scenario(banc, nom, copie_de=None):
    """Prépare le banc et rend (minutes des passages, actions), où actions associe
    une minute à une modification du décor, appliquée avant le premier passage
    à cette minute ou après."""
    noms = banc.config["conteneurs"]
    debut = banc.maintenant

    def a(minutes):
        return debut + timedelta(minutes=minutes)

    pas = list(range(0, 65, 5))

    if nom == "agent":
        _preparer_commun(banc)
        banc.creer_base(copie_de)
        actions = {7: lambda: banc.conteneur(noms["agent"], en_marche=False),
                   37: lambda: banc.conteneur(noms["agent"])}
        return pas, actions

    if nom == "whatsapp":
        _preparer_commun(banc)
        banc.creer_base(copie_de)
        actions = {7: lambda: banc.ligne(noms["agent"], a(7), "⚠️ Connexion WhatsApp fermée. Code : 408"),
                   42: lambda: banc.ligne(noms["agent"], a(42), "✅ WhatsApp connecté !")}
        return pas, actions

    if nom == "scheduler":
        # L'horloge démarre à 00 h 20, heure de Paris : la journée est attendue dès 00 h 30.
        local = debut.astimezone(PARIS)
        zero = datetime(local.year, local.month, local.day, 0, 20, tzinfo=PARIS)
        banc.maintenant = debut = zero.astimezone(timezone.utc)
        veille = (zero - timedelta(days=1)).date().isoformat()
        jour = zero.date().isoformat()
        banc.conteneur(noms["agent"], demarre=debut - timedelta(days=2))
        banc.conteneur(noms["scheduler"], demarre=debut - timedelta(days=5))
        banc.ligne(noms["agent"], debut - timedelta(hours=2), "✅ WhatsApp connecté !")
        banc.ligne(noms["scheduler"], debut - timedelta(hours=14), f"INFO | Journée {veille} traitée. Mode=apply.")
        banc.ligne(noms["scheduler"], debut - timedelta(hours=10),
                   f"INFO | Messages du {veille} préparés. Mode=apply. Aucun envoi.")
        banc.creer_base(copie_de)
        actions = {21: lambda: banc.ligne(
            noms["scheduler"], debut + timedelta(minutes=21), f"INFO | Journée {jour} traitée. Mode=apply.")}
        return pas, actions

    if nom == "ia":
        _preparer_commun(banc)
        banc.creer_base(copie_de)
        # Deux échanges de suite sans aucune réponse de Gemini, dès le début.
        banc.trace(a(0), 2, 2)
        banc.trace(a(2), 1, 1)
        minutes = [0, 5, 10, 15, 20, 25, 29, 30, 35, 40, 45, 50]
        actions = {42: lambda: banc.trace(a(42), 1, 0)}
        return minutes, actions

    if nom == "regles":
        _preparer_commun(banc)
        banc.creer_base(copie_de)
        cle = "regles:invalide:synthese:" + banc.maintenant.astimezone(PARIS).date().isoformat()
        banc.sortie(cle, "prévu", a(0))
        actions = {27: lambda: banc.changer_etat_sortie(cle, "envoyé")}
        return pas, actions

    if nom == "sauvegarde":
        # La dernière sauvegarde complète atteint 36 heures douze minutes après le début.
        _preparer_commun(banc)
        banc.creer_base(copie_de)
        banc.regler_sauvegarde()
        banc.sauvegarde_faite(debut - timedelta(hours=36) + timedelta(minutes=12))
        actions = {37: lambda: banc.sauvegarde_faite(a(37))}
        return pas, actions

    raise ValueError("Scénario inconnu.")


def jouer(nom, sortie, copie_de=None, canaux=None, secrets=None, racine=None):
    """Joue un scénario sur une copie de la base, dans un dossier temporaire,
    avec une horloge simulée. `sortie` reçoit chaque ligne affichée. Rend le
    banc et la liste des passages (minutes, résultat)."""
    banc = Banc(debut=midi_paris(), racine=racine)
    banc.simulation = True
    if canaux is not None:
        banc.canaux = canaux
    if secrets:
        banc.secrets = secrets

    minutes_passages, actions = scenario(banc, nom, copie_de)
    debut = banc.maintenant

    sortie(f"Simulation du scénario {nom}, sur une copie de la base et avec une horloge simulée.")
    sortie("Rien n'est envoyé, sauf si la commande a reçu l'option --envoyer.")

    passages = []
    en_attente = sorted(actions)
    for minutes in minutes_passages:
        while en_attente and en_attente[0] <= minutes:
            actions[en_attente.pop(0)]()
        banc.maintenant = debut + timedelta(minutes=minutes)
        resultat = moteur.executer_passage(banc.contexte())
        passages.append((minutes, resultat))

        local = banc.maintenant.astimezone(PARIS)
        anormaux = [f"{n} {s}" for n, s in resultat["controles"].items() if s != "ok"]
        sortie(f"Simulé {local.strftime('%H h %M')} (plus {minutes} minutes) : "
               + (", ".join(anormaux) or "tout est ok"))
        for action_passage in resultat["actions"]:
            if action_passage["action"] == "envoi":
                canaux_texte = ", ".join(f"{c} {v}" for c, v in action_passage["canaux"].items()) or "aucun canal"
                sortie(f"   Envoi {action_passage['genre']} ({action_passage['etat']}) sur {canaux_texte}")
                sortie(f"   Texte {action_passage['texte']}")

    return banc, passages
