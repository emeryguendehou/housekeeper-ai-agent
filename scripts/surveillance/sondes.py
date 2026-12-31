#!/usr/bin/env python3
"""
Surveillance Housekeeper : les contrôles (sondes).

Chaque sonde rend un dictionnaire
    {"statut": "ok" | "suspect" | "inconnu", "motif": <code court ou None>,
     "detail": <phrase courte sans numéro ni texte de message>}
et peut garder une mémoire entre deux passages (dictionnaire fourni, enregistré
dans l'état). Elle rend None quand ce qu'elle surveille est éteint : elle est
alors muette, absente de l'état et sans alerte. Une sonde ne modifie jamais rien : Docker en lecture (inspect,
logs), base ouverte en mode=ro.

L'alerte n'est décidée qu'après deux contrôles de suite en « suspect »
(voir moteur.py).
"""

import json
import re
import sqlite3
from datetime import datetime, time, timedelta
from pathlib import Path
from urllib.parse import quote
from zoneinfo import ZoneInfo

from docker_acces import ConteneurAbsent, DockerIndisponible
from stockage import lire_iso, vers_iso

PARIS = ZoneInfo("Europe/Paris")

OK = "ok"
SUSPECT = "suspect"
INCONNU = "inconnu"

NOMS = (
    "agent_conteneur",
    "whatsapp",
    "scheduler",
    "ia",
    "regles",
    "sauvegarde",
)


def resultat(statut, motif=None, detail=""):
    return {"statut": statut, "motif": motif, "detail": detail}


# ----------------------------------------------------------------------
# Lecture de la base, seulement en lecture
# ----------------------------------------------------------------------

def ouvrir_base_lecture(chemin):
    """Ouvre la base en mode=ro (aucune écriture possible) ou lève
    sqlite3.OperationalError."""
    chemin = Path(chemin)
    if not chemin.is_file():
        raise sqlite3.OperationalError("base absente")

    connexion = sqlite3.connect(
        f"file:{quote(str(chemin))}?mode=ro", uri=True, timeout=5
    )
    connexion.execute("PRAGMA query_only = ON")
    return connexion


def table_existe(connexion, nom):
    return connexion.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (nom,)
    ).fetchone() is not None


# ----------------------------------------------------------------------
# Docker : inspection mise en cache pour la durée d'un passage
# ----------------------------------------------------------------------

def inspecter(contexte, nom):
    cache = contexte.cache_inspection
    if nom not in cache:
        try:
            cache[nom] = ("ok", contexte.docker.inspecter(nom))
        except ConteneurAbsent:
            cache[nom] = ("absent", None)
        except DockerIndisponible:
            cache[nom] = ("indisponible", None)
    return cache[nom]


def _depuis(memoire, contexte, demarrage, heures_initiales):
    """Début de la lecture incrémentale des journaux d'un conteneur."""
    maintenant = contexte.maintenant
    plancher = maintenant - timedelta(hours=heures_initiales)

    if demarrage is not None:
        plancher = max(plancher, demarrage)

    dernier_releve = lire_iso(memoire.get("releve"))
    if dernier_releve is not None:
        # 30 s de recouvrement ; les lignes déjà vues sont ignorées.
        return max(plancher, dernier_releve - timedelta(seconds=30))

    return plancher


def _lignes_nouvelles(memoire, contexte, nom, depuis):
    lignes = contexte.docker.journaux(nom, depuis=depuis)
    dernier = lire_iso(memoire.get("dernier"))

    nouvelles = [
        (moment, texte)
        for moment, texte in lignes
        if dernier is None or moment > dernier
    ]

    if nouvelles:
        memoire["dernier"] = vers_iso(nouvelles[-1][0])

    return nouvelles


# ----------------------------------------------------------------------
# 1. agent_conteneur
# ----------------------------------------------------------------------

def sonde_agent(contexte, memoire):
    config = contexte.config
    nom = config["conteneurs"]["agent"]
    reglages = config["agent"]

    etat_docker, info = inspecter(contexte, nom)
    if etat_docker == "indisponible":
        return resultat(INCONNU, "docker", "Docker ne répond pas.")
    if etat_docker == "absent":
        return resultat(SUSPECT, "absent", "Le conteneur de l'agent est introuvable.")

    etat = info["state"]
    maintenant = contexte.maintenant

    # Historique du compteur de redémarrages (fenêtre glissante).
    historique = [
        (lire_iso(ts), compte) for ts, compte in memoire.get("redemarrages", [])
    ]
    if historique and info["restart"] < historique[-1][1]:
        historique = []  # conteneur recréé : le compteur est reparti de zéro
    historique.append((maintenant, info["restart"]))

    fenetre = timedelta(minutes=reglages["redemarrages_fenetre_minutes"])
    gardes = [(ts, compte) for ts, compte in historique if maintenant - ts <= fenetre]
    anterieurs = [(ts, compte) for ts, compte in historique if maintenant - ts > fenetre]
    if anterieurs:
        gardes.insert(0, anterieurs[-1])  # un point d'ancrage juste avant la fenêtre
    memoire["redemarrages"] = [[vers_iso(ts), compte] for ts, compte in gardes]
    hausse = info["restart"] - gardes[0][1]

    if etat.get("Restarting"):
        return resultat(SUSPECT, "redemarrage", "L'agent est en cours de redémarrage.")

    if not etat.get("Running") or etat.get("Paused"):
        return resultat(SUSPECT, "arrete", "L'agent est arrêté.")

    if etat.get("OOMKilled"):
        demarre = lire_iso(etat.get("StartedAt"))
        recent = timedelta(minutes=reglages["oom_fenetre_minutes"])
        if demarre is not None and maintenant - demarre <= recent:
            return resultat(SUSPECT, "oom", "L'agent a manqué de mémoire.")

    if hausse >= reglages["redemarrages_max"]:
        return resultat(
            SUSPECT,
            "redemarrages_repetes",
            f"{hausse} redémarrages en {reglages['redemarrages_fenetre_minutes']} minutes.",
        )

    return resultat(OK, None, "L'agent tourne.")


# ----------------------------------------------------------------------
# 2. whatsapp
# ----------------------------------------------------------------------

def sonde_whatsapp(contexte, memoire):
    config = contexte.config
    nom = config["conteneurs"]["agent"]
    reglages = config["whatsapp"]
    motifs = config["motifs_journal"]["whatsapp"]

    etat_docker, info = inspecter(contexte, nom)
    if etat_docker != "ok" or not info["state"].get("Running"):
        return resultat(INCONNU, "conteneur", "L'agent ne tourne pas, voir le contrôle du conteneur.")

    demarrage = lire_iso(info["state"].get("StartedAt"))

    if memoire.get("demarrage") != vers_iso(demarrage):
        # Nouveau démarrage : l'état de la connexion repart de zéro.
        memoire.clear()
        memoire["demarrage"] = vers_iso(demarrage)

    maintenant = contexte.maintenant
    depuis = _depuis(memoire, contexte, demarrage, reglages["releve_initial_heures"])

    try:
        nouvelles = _lignes_nouvelles(memoire, contexte, nom, depuis)
    except DockerIndisponible:
        return resultat(INCONNU, "docker", "Docker ne répond pas.")
    except ConteneurAbsent:
        return resultat(INCONNU, "conteneur", "L'agent est introuvable.")

    for moment, texte in nouvelles:
        if motifs["connecte"] in texte:
            memoire["etat"], memoire["depuis"] = "connecte", vers_iso(moment)
        elif motifs["fermee"] in texte:
            if memoire.get("etat") != "ferme":
                memoire["etat"], memoire["depuis"] = "ferme", vers_iso(moment)
        elif motifs["deconnectee"] in texte:
            memoire["etat"], memoire["depuis"] = "deconnecte", vers_iso(moment)
        elif motifs["qr"] in texte:
            memoire["etat"], memoire["depuis"] = "qr", vers_iso(moment)

    memoire["releve"] = vers_iso(maintenant)

    etat = memoire.get("etat")
    depuis_etat = lire_iso(memoire.get("depuis"))

    if etat is None:
        return resultat(INCONNU, None, "Aucune ligne de connexion WhatsApp relevée.")
    if etat == "connecte":
        return resultat(OK, None, "WhatsApp est connecté.")
    if etat == "deconnecte":
        return resultat(SUSPECT, "deconnecte", "WhatsApp a déconnecté l'agent, nouvel appairage nécessaire.")
    if etat == "qr":
        return resultat(SUSPECT, "qr", "L'agent attend un nouvel appairage.")

    duree = maintenant - depuis_etat
    if duree >= timedelta(minutes=reglages["fermee_minutes"]):
        return resultat(
            SUSPECT, "ferme",
            f"Connexion fermée depuis {int(duree.total_seconds() // 60)} minutes.",
        )

    return resultat(OK, None, "Connexion fermée depuis peu, reconnexion en cours.")


# ----------------------------------------------------------------------
# 3. scheduler
# ----------------------------------------------------------------------

def _heure(texte):
    heures, minutes = texte.split(":")
    return time(int(heures), int(minutes))


def sonde_scheduler(contexte, memoire):
    config = contexte.config
    nom = config["conteneurs"]["scheduler"]
    reglages = config["scheduler"]
    motifs = config["motifs_journal"]["scheduler"]

    etat_docker, info = inspecter(contexte, nom)
    if etat_docker == "indisponible":
        return resultat(INCONNU, "docker", "Docker ne répond pas.")
    if etat_docker == "absent":
        return resultat(SUSPECT, "conteneur", "Le conteneur du scheduler est introuvable.")
    if not info["state"].get("Running") or info["state"].get("Paused"):
        return resultat(SUSPECT, "conteneur", "Le scheduler est arrêté.")

    maintenant = contexte.maintenant
    depuis = _depuis(memoire, contexte, None, reglages["releve_initial_heures"])

    try:
        nouvelles = _lignes_nouvelles(memoire, contexte, nom, depuis)
    except DockerIndisponible:
        return resultat(INCONNU, "docker", "Docker ne répond pas.")
    except ConteneurAbsent:
        return resultat(SUSPECT, "conteneur", "Le conteneur du scheduler est introuvable.")

    motif_journee = re.compile(motifs["journee"])
    motif_preparation = re.compile(motifs["preparation"])

    for _moment, texte in nouvelles:
        trouve = motif_journee.search(texte)
        if trouve:
            memoire["journee"] = max(memoire.get("journee", ""), trouve.group(1))
        trouve = motif_preparation.search(texte)
        if trouve:
            memoire["preparation"] = max(memoire.get("preparation", ""), trouve.group(1))

    memoire["releve"] = vers_iso(maintenant)

    local = maintenant.astimezone(PARIS)
    aujourdhui = local.date().isoformat()
    heure_locale = local.time().replace(tzinfo=None)

    limite_journee = _heure(reglages["journee_apres"])
    prepare = datetime.combine(local.date(), _heure(reglages["heure_preparation"]))
    limite_preparation = (
        prepare + timedelta(minutes=reglages["preparation_delai_minutes"])
    ).time()

    if heure_locale >= limite_journee and memoire.get("journee", "") < aujourdhui:
        return resultat(SUSPECT, "journee", "Le traitement de la journée n'est pas passé.")

    if heure_locale >= limite_preparation and memoire.get("preparation", "") < aujourdhui:
        return resultat(SUSPECT, "preparation", "La préparation des messages du jour n'est pas passée.")

    return resultat(OK, None, "Le scheduler est à jour.")


# ----------------------------------------------------------------------
# 4. ia (Gemini), d'après la table hk_trace
# ----------------------------------------------------------------------

def sonde_ia(contexte, memoire):
    reglages = contexte.config["ia"]
    maintenant = contexte.maintenant

    try:
        base = ouvrir_base_lecture(contexte.base)
    except sqlite3.Error:
        return resultat(INCONNU, "base", "La base est illisible.")

    try:
        if not table_existe(base, "hk_trace"):
            return resultat(INCONNU, "table", "La table de suivi est absente.")

        depuis = vers_iso(maintenant - timedelta(hours=reglages["fenetre_heures"]))
        lignes = base.execute(
            "SELECT received_at, gemini_calls, gemini_errors FROM hk_trace "
            "WHERE received_at >= ? ORDER BY received_at DESC LIMIT 500",
            (depuis,),
        ).fetchall()
    except sqlite3.Error:
        return resultat(INCONNU, "base", "La table de suivi est illisible.")
    finally:
        base.close()

    echecs = []
    for recu, appels, erreurs in lignes:
        if not appels:
            continue  # échange sans appel à Gemini : ni échec ni réussite
        if erreurs >= appels:
            echecs.append(lire_iso(recu))
        else:
            break  # un appel a réussi : la série d'échecs est terminée

    if len(echecs) >= reglages["echecs_consecutifs"]:
        premier = echecs[-1]
        duree = maintenant - premier
        if duree >= timedelta(minutes=reglages["duree_minutes"]):
            return resultat(
                SUSPECT, "echecs",
                f"{len(echecs)} échanges de suite sans réponse de Gemini depuis "
                f"{int(duree.total_seconds() // 60)} minutes.",
            )
        return resultat(OK, None, "Échecs récents de Gemini, sous le délai d'alerte.")

    return resultat(OK, None, "Gemini répond.")


# ----------------------------------------------------------------------
# 5. regles : alerte d'invalidité des règles du foyer non partie
# ----------------------------------------------------------------------

def sonde_regles(contexte, memoire):
    reglages = contexte.config["regles"]
    maintenant = contexte.maintenant

    try:
        base = ouvrir_base_lecture(contexte.base)
    except sqlite3.Error:
        return resultat(INCONNU, "base", "La base est illisible.")

    try:
        if not table_existe(base, "wa_sortie"):
            return resultat(INCONNU, "table", "La table des envois est absente.")

        depuis = vers_iso(maintenant - timedelta(hours=reglages["fenetre_heures"]))
        lignes = base.execute(
            "SELECT etat, cree_le FROM wa_sortie "
            "WHERE substr(cle, 1, ?) = ? AND cree_le >= ?",
            (len(reglages["prefixe_cle"]), reglages["prefixe_cle"], depuis),
        ).fetchall()
    except sqlite3.Error:
        return resultat(INCONNU, "base", "La table des envois est illisible.")
    finally:
        base.close()

    delai = timedelta(minutes=reglages["delai_minutes"])
    en_retard = 0

    for etat, cree_le in lignes:
        if etat == "envoyé":
            continue
        try:
            cree = lire_iso(cree_le)
        except ValueError:
            continue
        if maintenant - cree >= delai:
            en_retard += 1

    if en_retard:
        return resultat(
            SUSPECT, "invalide",
            f"{en_retard} alerte(s) sur les règles du foyer non envoyée(s) depuis plus de "
            f"{reglages['delai_minutes']} minutes.",
        )

    return resultat(OK, None, "Aucune alerte de règles en attente.")


# ----------------------------------------------------------------------
# 6. sauvegarde : plus d'archive valide depuis 36 heures (E12, story 12.3)
# ----------------------------------------------------------------------

def _sauvegarde_fraiche(dossier, fiche, maintenant, limite):
    """Vrai si l'archive notée dans l'état existe encore, a la taille notée
    (une coupure peut la tronquer) et date de moins de `limite`."""
    try:
        archive = dossier / fiche["archive"]
        if not archive.is_file():
            return False
        if "octets" in fiche and archive.stat().st_size != fiche["octets"]:
            return False
        return maintenant - lire_iso(fiche["cree_le"]) <= limite
    except (KeyError, TypeError, ValueError, OSError):
        return False


def sonde_sauvegarde(contexte, memoire):
    """Muette tant que config/sauvegarde.json est absent ou que actif vaut
    false. Lit l'état écrit par scripts/sauvegarde, ne lance rien."""
    reglages = contexte.config.get("sauvegarde", {})
    chemin = contexte.sauvegarde

    if chemin is None or not chemin.is_file():
        memoire.clear()
        return None

    try:
        config = json.loads(chemin.read_text(encoding="utf-8"))
        actif = config["actif"]
        dossier = Path(config["dossier_local"])
        if not isinstance(actif, bool):
            raise ValueError("actif")
    except (OSError, ValueError, KeyError, TypeError):
        return resultat(SUSPECT, "illisible", "config/sauvegarde.json est illisible.")

    if not actif:
        memoire.clear()
        return None

    if not dossier.is_absolute():
        dossier = chemin.parent.parent / dossier

    maintenant = contexte.maintenant
    limite = timedelta(hours=reglages.get("retard_heures", 36))
    active_depuis = lire_iso(memoire.setdefault("actif_depuis", vers_iso(maintenant)))

    # Après un arrêt du PC, la sauvegarde rattrapée a le temps de se faire.
    vu = lire_iso(memoire.get("vu"))
    memoire["vu"] = vers_iso(maintenant)
    if vu is not None and maintenant - vu > timedelta(minutes=contexte.config["interruption_minutes"]):
        memoire["reprise"] = vers_iso(maintenant)

    try:
        etat = json.loads((dossier / "etat.json").read_text(encoding="utf-8"))
        complete, derniere = etat.get("complete"), etat.get("derniere")
    except (OSError, ValueError, AttributeError):
        complete, derniere = None, None

    if complete and _sauvegarde_fraiche(dossier, complete, maintenant, limite):
        return resultat(OK, None, "La sauvegarde est à jour.")

    if complete is None and maintenant - active_depuis <= limite:
        return resultat(OK, None, "La première sauvegarde complète est attendue.")

    reprise = lire_iso(memoire.get("reprise"))
    rattrapage = timedelta(minutes=reglages.get("rattrapage_minutes", 30))
    if reprise is not None and maintenant - reprise < rattrapage:
        return resultat(INCONNU, "rattrapage", "Retard constaté, la sauvegarde a le temps de se rattraper.")

    if derniere and _sauvegarde_fraiche(dossier, derniere, maintenant, limite):
        return resultat(SUSPECT, "copie", "L'archive locale est faite, sa copie ne l'est plus.")

    return resultat(
        SUSPECT, "absente", f"Aucune sauvegarde valide depuis plus de {int(limite.total_seconds() // 3600)} heures."
    )


SONDES = {
    "agent_conteneur": sonde_agent,
    "whatsapp": sonde_whatsapp,
    "scheduler": sonde_scheduler,
    "ia": sonde_ia,
    "regles": sonde_regles,
    "sauvegarde": sonde_sauvegarde,
}


def executer_sondes(contexte, memoire_globale):
    """Lance toutes les sondes. Une sonde qui plante devient « inconnu »,
    jamais un arrêt du passage. Une sonde muette (None) n'est pas rendue."""
    resultats = {}

    for nom in NOMS:
        memoire = memoire_globale.setdefault(nom, {})
        try:
            rendu = SONDES[nom](contexte, memoire)
        except Exception as exception:  # filet : un contrôle ne bloque pas les autres
            rendu = resultat(
                INCONNU, "erreur", f"Contrôle en erreur ({type(exception).__name__})."
            )
        if rendu is not None:
            resultats[nom] = rendu

    return resultats
