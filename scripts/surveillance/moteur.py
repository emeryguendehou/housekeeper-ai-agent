#!/usr/bin/env python3
"""
Surveillance Housekeeper : moteur d'un passage.

Un passage (lancé toutes les cinq minutes par cron) enchaîne
  1. les envois restés sans issue (réservation sans résultat) deviennent
     « ambigu » et ne sont jamais renvoyés ;
  2. détection d'une interruption de la surveillance (plus de 20 minutes
     depuis le dernier passage) ;
  3. les contrôles (sondes.py), chacun ok, suspect ou inconnu (un contrôle
     d'une fonction éteinte est muet) ;
  4. décisions : une alerte seulement après deux contrôles de suite en
     suspect ; un rappel à 6 heures, puis un par jour ; un seul « rétabli » ;
     rien pendant une maintenance ;
  5. envois : chaque envoi est d'abord réservé dans l'état (écriture
     atomique), puis envoyé, puis confirmé. Un arrêt brutal entre la
     réservation et l'envoi donne « ambigu » au passage suivant, jamais un
     second envoi.

Le moteur ne redémarre rien, n'écrit dans aucune base, et ne garde dans l'état
ni secret, ni numéro, ni texte de message.
"""

import copy
import json
from datetime import timedelta
from pathlib import Path

import canaux as modcanaux
import sondes
import stockage
import textes
from stockage import compact, lire_iso, vers_iso

ETATS_FINAUX = ("envoyee", "ambigu", "abandon", "obsolete")
TENTATIVES_MAX = 6
INCIDENTS_GARDES = 50


class Contexte:
    def __init__(
        self, maintenant, config, docker, base, dossier, canaux,
        secrets=None, ecrire=True, simulation=False, sauvegarde=None,
    ):
        self.maintenant = maintenant
        self.config = config
        self.docker = docker
        self.base = Path(base)
        self.dossier = Path(dossier)
        self.canaux = canaux
        self.secrets = dict(secrets or {})
        self.ecrire = ecrire
        self.simulation = simulation
        self.sauvegarde = Path(sauvegarde) if sauvegarde else None  # config/sauvegarde.json
        self.cache_inspection = {}

    @property
    def chemin_etat(self):
        return self.dossier / "etat.json"

    @property
    def valeurs_secretes(self):
        return stockage.valeurs_secretes(self.secrets)

    def charger(self):
        return stockage.charger_etat(
            self.chemin_etat, self.maintenant, ranger=self.ecrire
        )

    def sauver(self, etat):
        if self.ecrire:
            stockage.sauver_etat(self.chemin_etat, etat, self.valeurs_secretes)

    def journaliser(self, evenement):
        if self.ecrire:
            stockage.ecrire_journal(
                self.dossier, self.maintenant, evenement, self.valeurs_secretes
            )


# ----------------------------------------------------------------------
# Configuration
# ----------------------------------------------------------------------

CLES_CONFIG = (
    "passage_minutes", "interruption_minutes", "alerte_apres_controles",
    "rappel_apres_heures", "rappel_ensuite_heures", "journal_jours",
    "conteneurs", "agent", "whatsapp", "scheduler", "ia", "regles",
    "motifs_journal",
)


def charger_config(chemin):
    config = json.loads(Path(chemin).read_text(encoding="utf-8"))
    manquantes = [cle for cle in CLES_CONFIG if cle not in config]
    if manquantes:
        raise ValueError("config/surveillance.json incomplet, il manque " + ", ".join(manquantes))
    return config


# ----------------------------------------------------------------------
# Envois dans l'état
# ----------------------------------------------------------------------

def _tous_les_envois(etat):
    for controle in etat["controles"].values():
        incident = controle.get("incident")
        if incident:
            yield from incident["envois"].values()
    for incident in etat["incidents_clos"]:
        yield from incident["envois"].values()
    yield from etat["evenements"].values()


def _nouvel_envoi(type_envoi, maintenant, **champs):
    envoi = {
        "type": type_envoi,
        "etat": "a_envoyer",
        "cree_le": vers_iso(maintenant),
        "tentatives": 0,
        "reserve_le": None,
        "envoye_le": None,
        "canaux": {},
    }
    envoi.update(champs)
    return envoi


def _archiver(etat, controle):
    incident = controle["incident"]
    if incident is None:
        return

    for envoi in incident["envois"].values():
        if envoi["etat"] in ("a_envoyer", "echec", "reserve"):
            envoi["etat"] = "abandon"

    etat["incidents_clos"].append(incident)
    del etat["incidents_clos"][:-INCIDENTS_GARDES]
    controle["incident"] = None


def _maintenance_active(etat, maintenant):
    maintenance = etat.get("maintenance")
    if not maintenance:
        return False
    return lire_iso(maintenance["jusqu_a"]) > maintenant


# ----------------------------------------------------------------------
# Décisions
# ----------------------------------------------------------------------

def _decider(contexte, etat, resultats, en_maintenance, interruption, actions):
    config = contexte.config
    maintenant = contexte.maintenant
    seuil = config["alerte_apres_controles"]

    for nom in sondes.NOMS:
        r = resultats.get(nom)
        if r is None:  # contrôle muet : il quitte l'état, sans message
            if nom in etat["controles"]:
                _archiver(etat, etat["controles"][nom])
                del etat["controles"][nom]
            continue
        controle = etat["controles"].setdefault(nom, {
            "statut": None, "motif": None, "detail": "", "depuis": None,
            "vu_le": None, "suspects": 0, "debut_suspect": None, "incident": None,
        })

        if controle["statut"] != r["statut"]:
            actions.append({
                "action": "changement", "controle": nom,
                "de": controle["statut"], "a": r["statut"],
            })
            contexte.journaliser({
                "type": "changement", "controle": nom,
                "de": controle["statut"], "a": r["statut"],
                "motif": r["motif"], "detail": r["detail"],
            })
            controle["depuis"] = vers_iso(maintenant)

        controle["statut"] = r["statut"]
        controle["motif"] = r["motif"]
        controle["detail"] = r["detail"]
        controle["vu_le"] = vers_iso(maintenant)

        # Un incident refermé dont le « rétabli » est réglé quitte l'état courant.
        incident = controle["incident"]
        if incident and incident.get("ferme_le"):
            retabli = incident["envois"].get(incident["cle"] + ":retabli")
            if retabli is None or retabli["etat"] in ETATS_FINAUX:
                _archiver(etat, controle)
                incident = None

        if en_maintenance:
            continue  # rien n'avance pendant une maintenance

        if r["statut"] == sondes.SUSPECT:
            if incident and incident.get("ferme_le"):
                _archiver(etat, controle)  # nouvelle panne : le « rétabli » est abandonné
                incident = None

            controle["suspects"] += 1
            if controle["suspects"] == 1:
                controle["debut_suspect"] = vers_iso(maintenant)

            if incident is None and controle["suspects"] >= seuil:
                debut = lire_iso(controle["debut_suspect"])
                cle = f"{nom}:{compact(debut)}"
                incident = controle["incident"] = {
                    "cle": cle, "controle": nom, "debut": controle["debut_suspect"],
                    "motif": r["motif"], "ferme_le": None, "rappels": 0,
                    "prochain_rappel": vers_iso(
                        maintenant + timedelta(hours=config["rappel_apres_heures"])
                    ),
                    "envois": {},
                }
                incident["envois"][cle] = _nouvel_envoi(
                    "alerte", maintenant, controle=nom, motif=r["motif"], debut=incident["debut"],
                )
                actions.append({"action": "alerte_decidee", "cle": cle})
            elif incident:
                incident["motif"] = r["motif"]

        elif r["statut"] == sondes.OK:
            controle["suspects"] = 0
            controle["debut_suspect"] = None

            if incident and not incident.get("ferme_le"):
                incident["ferme_le"] = vers_iso(maintenant)
                alerte = incident["envois"][incident["cle"]]

                if alerte["etat"] in ("envoyee", "ambigu"):
                    cle = incident["cle"] + ":retabli"
                    incident["envois"][cle] = _nouvel_envoi(
                        "retabli", maintenant, controle=nom,
                        debut=incident["debut"], fin=vers_iso(maintenant),
                    )
                    actions.append({"action": "retabli_decide", "cle": cle})
                else:
                    # L'alerte n'est jamais partie : rien à rétablir.
                    if alerte["etat"] in ("a_envoyer", "echec", "reserve"):
                        alerte["etat"] = "obsolete"
                    _archiver(etat, controle)
                    incident = None

        # « inconnu » ne change ni la série ni l'incident.

        # Rappel : à 6 heures, puis un par jour, tant que le contrôle reste suspect.
        if (
            incident and not incident.get("ferme_le")
            and r["statut"] == sondes.SUSPECT
        ):
            alerte = incident["envois"][incident["cle"]]
            attente = [
                envoi for envoi in incident["envois"].values()
                if envoi["etat"] in ("a_envoyer", "echec")
            ]
            if (
                alerte["etat"] in ("envoyee", "ambigu")
                and not attente
                and maintenant >= lire_iso(incident["prochain_rappel"])
            ):
                incident["rappels"] += 1
                cle = f"{incident['cle']}:rappel{incident['rappels']}"
                incident["envois"][cle] = _nouvel_envoi(
                    "rappel", maintenant, controle=nom, numero=incident["rappels"],
                    debut=incident["debut"],
                )
                incident["prochain_rappel"] = vers_iso(
                    maintenant + timedelta(hours=config["rappel_ensuite_heures"])
                )
                actions.append({"action": "rappel_decide", "cle": cle})

    if interruption and not en_maintenance:
        du, au = interruption
        cle = f"interruption:{compact(du)}"
        if cle not in etat["evenements"]:
            etat["evenements"][cle] = _nouvel_envoi(
                "interruption", maintenant, du=vers_iso(du), au=vers_iso(au),
            )
            actions.append({"action": "interruption_decidee", "cle": cle})


# ----------------------------------------------------------------------
# Envois
# ----------------------------------------------------------------------

def _texte(contexte, etat, cle, envoi):
    """Sujet et corps d'un envoi, ou None si l'envoi n'a plus de raison d'être."""
    simulation = contexte.simulation
    type_envoi = envoi["type"]

    if type_envoi == "interruption":
        return textes.interruption(
            lire_iso(envoi["du"]), lire_iso(envoi["au"]), simulation
        )

    controle = etat["controles"].get(envoi["controle"], {})
    incident = controle.get("incident")

    if type_envoi == "retabli":
        return textes.retabli(
            envoi["controle"], lire_iso(envoi["debut"]), lire_iso(envoi["fin"]), simulation
        )

    # Alerte ou rappel : seulement si l'incident est toujours ouvert.
    if (
        not incident or incident.get("ferme_le")
        or not (cle == incident["cle"] or cle.startswith(incident["cle"] + ":"))
    ):
        return None

    if type_envoi == "alerte":
        return textes.alerte(
            envoi["controle"], incident["motif"], lire_iso(envoi["debut"]), simulation
        )

    return textes.rappel(
        envoi["controle"], incident["motif"], lire_iso(envoi["debut"]),
        contexte.maintenant, envoi["numero"], simulation,
    )


def _a_traiter(etat):
    liste = []
    for controle in etat["controles"].values():
        incident = controle.get("incident")
        if incident:
            liste += list(incident["envois"].items())
    liste += list(etat["evenements"].items())

    return [
        (cle, envoi) for cle, envoi in liste
        if envoi["etat"] == "a_envoyer"
        or (envoi["etat"] == "echec" and envoi["tentatives"] < TENTATIVES_MAX)
    ]


def _envoyer(contexte, etat, actions):
    maintenant = contexte.maintenant
    distants = set(contexte.canaux.distants_configures())

    for cle, envoi in sorted(_a_traiter(etat), key=lambda couple: couple[1]["cree_le"]):
        texte = _texte(contexte, etat, cle, envoi)

        if texte is None:
            envoi["etat"] = "obsolete"
            contexte.journaliser({"type": "envoi", "cle": cle, "etat": "obsolete"})
            contexte.sauver(etat)
            continue

        sujet, corps = texte
        deja_ok = {canal for canal, valeur in envoi["canaux"].items() if valeur == "ok"}

        # Réservation écrite avant l'envoi.
        envoi["etat"] = "reserve"
        envoi["reserve_le"] = vers_iso(maintenant)
        envoi["tentatives"] += 1
        contexte.sauver(etat)

        resultats = contexte.canaux.envoyer(
            sujet, corps, ignorer=deja_ok, avec_poste=(envoi["tentatives"] == 1),
        )
        envoi["canaux"].update(resultats)

        livre = (not distants) or any(
            envoi["canaux"].get(canal) in ("ok", "a_blanc") for canal in distants
        )

        if livre:
            envoi["etat"] = "envoyee"
            envoi["envoye_le"] = vers_iso(maintenant)
        elif envoi["tentatives"] >= TENTATIVES_MAX:
            envoi["etat"] = "abandon"
        else:
            envoi["etat"] = "echec"

        contexte.sauver(etat)
        contexte.journaliser({
            "type": "envoi", "cle": cle, "genre": envoi["type"], "etat": envoi["etat"],
            "tentatives": envoi["tentatives"], "canaux": dict(envoi["canaux"]),
            "erreurs": dict(getattr(contexte.canaux, "erreurs", {})),
            "simulation": contexte.simulation,
        })
        actions.append({
            "action": "envoi", "cle": cle, "genre": envoi["type"],
            "etat": envoi["etat"], "canaux": dict(envoi["canaux"]),
            "sujet": sujet, "texte": corps,
        })


# ----------------------------------------------------------------------
# Canaux d'alerte configurés, pour « fais-moi un état » (E08, story 8.3)
# ----------------------------------------------------------------------

def _canaux_configures(contexte):
    """Oui ou non pour chaque canal d'alerte (poste, courriel, autre numéro, relais).

    Jamais une adresse, un numéro ni une clé : l'agent lit cet état et ne doit
    jamais voir les secrets (INV-9). Rend None si les canaux ne savent pas se
    décrire, auquel cas l'état n'est pas touché."""
    try:
        actifs = contexte.canaux.configures()
    except Exception:
        return None
    return {str(nom): bool(valeur) for nom, valeur in sorted(actifs.items())}


# ----------------------------------------------------------------------
# Passage
# ----------------------------------------------------------------------

def executer_passage(contexte):
    maintenant = contexte.maintenant
    actions = []

    etat, reinitialise = contexte.charger()
    if reinitialise:
        contexte.journaliser({"type": "etat_reinitialise"})
        actions.append({"action": "etat_reinitialise"})

    # 1. Envois restés sans issue : ambigus, jamais renvoyés.
    for envoi in _tous_les_envois(etat):
        if envoi["etat"] == "reserve":
            envoi["etat"] = "ambigu"
            actions.append({"action": "ambigu", "genre": envoi["type"]})
            contexte.journaliser({"type": "ambigu", "genre": envoi["type"]})

    # 2. Interruption et maintenance.
    maintenance = etat.get("maintenance")
    if maintenance and not _maintenance_active(etat, maintenant):
        etat["maintenance"] = None
        contexte.journaliser({"type": "fin_maintenance_auto"})
        actions.append({"action": "fin_maintenance_auto"})
    en_maintenance = _maintenance_active(etat, maintenant)

    interruption = None
    precedent = lire_iso(etat["dernier_passage"])
    limite = timedelta(minutes=contexte.config["interruption_minutes"])
    if precedent is not None and maintenant - precedent > limite:
        interruption = (precedent, maintenant)
        contexte.journaliser({
            "type": "interruption", "du": vers_iso(precedent), "au": vers_iso(maintenant),
        })

    etat["dernier_passage"] = vers_iso(maintenant)
    etat["passages"] += 1

    # 3. Contrôles.
    resultats = sondes.executer_sondes(contexte, etat["memoire"])

    # 4. Décisions, puis enregistrement avant tout envoi.
    _decider(contexte, etat, resultats, en_maintenance, interruption, actions)
    canaux = _canaux_configures(contexte)
    if canaux is not None:
        etat["canaux"] = canaux
    contexte.sauver(etat)

    # 5. Envois (aucun pendant une maintenance).
    if not en_maintenance:
        _envoyer(contexte, etat, actions)

    # Signal de vie vers le relais, s'il est configuré.
    ouvert = any(
        c.get("incident") and not c["incident"].get("ferme_le")
        for c in etat["controles"].values()
    )
    relais = contexte.canaux.signal_vie(echec=ouvert)

    if contexte.ecrire:
        stockage.purger_journaux(
            contexte.dossier, maintenant, contexte.config["journal_jours"]
        )

    return {
        "passage": vers_iso(maintenant),
        "maintenance": bool(en_maintenance),
        "controles": {nom: r["statut"] for nom, r in resultats.items()},
        "details": {nom: r["detail"] for nom, r in resultats.items()},
        "incidents_ouverts": sorted(
            c["incident"]["cle"] for c in etat["controles"].values()
            if c.get("incident") and not c["incident"].get("ferme_le")
        ),
        "relais": relais,
        "actions": actions,
        "etat": etat,
    }


def passage_a_blanc(contexte):
    """Un passage sans rien envoyer, écrire ni journaliser : même logique,
    sur une copie de l'état en mémoire."""
    blanc = copy.copy(contexte)
    blanc.ecrire = False
    blanc.canaux = modcanaux.CanauxBlanc(contexte.secrets, contexte.config.get("poste", True))
    return executer_passage(blanc)


# ----------------------------------------------------------------------
# Maintenance
# ----------------------------------------------------------------------

def demarrer_maintenance(contexte, minutes):
    maximum = contexte.config.get("maintenance_max_minutes", 1440)
    if minutes < 1 or minutes > maximum:
        raise ValueError(f"La maintenance dure de 1 à {maximum} minutes.")

    etat, _ = contexte.charger()
    maintenant = contexte.maintenant
    etat["maintenance"] = {
        "debut": vers_iso(maintenant),
        "jusqu_a": vers_iso(maintenant + timedelta(minutes=minutes)),
    }
    contexte.sauver(etat)
    contexte.journaliser({"type": "maintenance", "minutes": minutes})
    return etat["maintenance"]


def terminer_maintenance(contexte):
    etat, _ = contexte.charger()
    en_cours = etat.get("maintenance")
    etat["maintenance"] = None
    contexte.sauver(etat)
    contexte.journaliser({"type": "fin_maintenance"})
    return en_cours
