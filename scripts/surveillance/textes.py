#!/usr/bin/env python3
"""
Surveillance Housekeeper : textes des alertes.

Règles des textes du bot appliquées ici et vérifiées par les tests.
- Aucun deux-points dans un texte (sujet compris).
- Dates en toutes lettres, par exemple « mardi 22 décembre à 21 h 30 ».
- « Bonjour Alex » au début (message spontané).
- Aucun prénom de membre, aucun contenu de message, aucun numéro.
"""

from zoneinfo import ZoneInfo

PARIS = ZoneInfo("Europe/Paris")

MOIS = (
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
    "septembre", "octobre", "novembre", "décembre",
)
JOURS = ("lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche")

SALUTATION = "Bonjour Alex"

PHRASES = {
    "agent_conteneur": {
        "absent": "le conteneur de l'agent Housekeeper est introuvable",
        "arrete": "l'agent Housekeeper est arrêté",
        "redemarrage": "l'agent Housekeeper est bloqué en redémarrage",
        "oom": "l'agent Housekeeper s'est arrêté faute de mémoire",
        "redemarrages_repetes": "l'agent Housekeeper redémarre en boucle",
    },
    "whatsapp": {
        "ferme": "la connexion WhatsApp de l'agent est coupée",
        "deconnecte": "WhatsApp a déconnecté l'agent et un nouvel appairage est nécessaire",
        "qr": "l'agent attend un nouvel appairage WhatsApp",
    },
    "scheduler": {
        "conteneur": "le scheduler Housekeeper est arrêté",
        "journee": "le traitement de la journée n'a pas eu lieu",
        "preparation": "la préparation des messages du jour n'a pas eu lieu",
    },
    "ia": {
        "echecs": "Gemini ne répond plus aux demandes de l'agent",
    },
    "regles": {
        "invalide": "les règles du foyer sont invalides et l'alerte prévue n'est pas partie",
    },
    "sauvegarde": {
        "absente": "la sauvegarde automatique de Housekeeper est en retard",
        "copie": "la copie de la sauvegarde sur le second emplacement ne se fait plus",
        "illisible": "le réglage de la sauvegarde est illisible",
    },
}

CONSEQUENCES = {
    "agent_conteneur": "Les réponses et les envois du foyer sont suspendus.",
    "whatsapp": "Les messages ne partent plus vers le groupe ni vers les membres.",
    "scheduler": "Les tâches et les messages du jour risquent de ne pas être préparés.",
    "ia": "L'agent ne peut plus répondre aux messages qui demandent Gemini.",
    "regles": "Les règles du foyer en vigueur sont celles du dernier instantané valide.",
    "sauvegarde": "Une panne ferait perdre tout ce qui a changé depuis la dernière sauvegarde.",
}

CONSEILS = {
    "whatsapp": "La marche à suivre est dans docs/INSTALLATION.md.",
    "sauvegarde": "La marche à suivre est dans docs/EXPLOITATION.md, rubrique Sauvegarde.",
}
CONSEIL_PAR_DEFAUT = (
    "L'état détaillé se lit avec la commande etat du programme de surveillance."
)

RETABLIS = {
    "agent_conteneur": "l'agent Housekeeper fonctionne de nouveau",
    "whatsapp": "la connexion WhatsApp de l'agent est revenue",
    "scheduler": "le scheduler est de nouveau à jour",
    "ia": "Gemini répond de nouveau",
    "regles": "l'alerte sur les règles du foyer est partie",
    "sauvegarde": "la sauvegarde de Housekeeper se fait de nouveau",
}

SUJETS = {
    "agent_conteneur": "agent arrêté",
    "whatsapp": "connexion WhatsApp",
    "scheduler": "scheduler en retard",
    "ia": "Gemini sans réponse",
    "regles": "règles du foyer invalides",
    "sauvegarde": "sauvegarde en retard",
}

NE_RIEN_REDEMARRER = "Rien n'a été redémarré automatiquement."


# ----------------------------------------------------------------------
# Dates et durées en toutes lettres
# ----------------------------------------------------------------------

def _local(moment):
    return moment.astimezone(PARIS)


def jour_long(moment):
    local = _local(moment)
    numero = "1er" if local.day == 1 else str(local.day)
    return f"{JOURS[local.weekday()]} {numero} {MOIS[local.month - 1]}"


def heure_courte(moment):
    local = _local(moment)
    if local.minute:
        return f"{local.hour} h {local.minute:02d}"
    return f"{local.hour} h"


def moment_long(moment):
    return f"{jour_long(moment)} à {heure_courte(moment)}"


def duree_texte(delta):
    minutes = max(0, int(delta.total_seconds() // 60))
    jours, reste = divmod(minutes, 1440)
    heures, minutes = divmod(reste, 60)
    morceaux = []

    if jours:
        morceaux.append(f"{jours} jour" + ("s" if jours > 1 else ""))
    if heures:
        morceaux.append(f"{heures} heure" + ("s" if heures > 1 else ""))
    if minutes or not morceaux:
        morceaux.append(f"{minutes} minute" + ("s" if minutes > 1 else ""))

    return " et ".join(morceaux) if len(morceaux) < 3 else (
        ", ".join(morceaux[:-1]) + " et " + morceaux[-1]
    )


# ----------------------------------------------------------------------
# Construction
# ----------------------------------------------------------------------

def _majuscule(texte):
    return texte[:1].upper() + texte[1:]


def _verifier(sujet, corps):
    for texte in (sujet, corps):
        if ":" in texte:
            raise ValueError("Un texte d'alerte ne contient jamais de deux-points.")
    return sujet, corps


def _assembler(debut, reste, simulation):
    if simulation:
        return f"{SALUTATION}, ceci est une simulation. {_majuscule(debut)}{reste}"
    return f"{SALUTATION}, {debut}{reste}"


def _phrase(controle, motif):
    table = PHRASES[controle]
    return table.get(motif) or next(iter(table.values()))


def alerte(controle, motif, debut, simulation=False):
    phrase = _phrase(controle, motif)
    conseil = CONSEILS.get(controle, CONSEIL_PAR_DEFAUT)
    corps = _assembler(
        f"{phrase} depuis {moment_long(debut)}.",
        f" {CONSEQUENCES[controle]} {conseil} {NE_RIEN_REDEMARRER}",
        simulation,
    )
    return _verifier(f"Housekeeper, {SUJETS[controle]}", corps)


def rappel(controle, motif, debut, maintenant, numero, simulation=False):
    phrase = _phrase(controle, motif)
    conseil = CONSEILS.get(controle, CONSEIL_PAR_DEFAUT)
    corps = _assembler(
        f"rappel, {phrase} toujours, depuis {moment_long(debut)}, soit "
        f"{duree_texte(maintenant - debut)}.",
        f" {conseil} {NE_RIEN_REDEMARRER}",
        simulation,
    )
    return _verifier(f"Housekeeper, rappel, {SUJETS[controle]}", corps)


def retabli(controle, debut, fin, simulation=False):
    corps = _assembler(
        f"c'est rétabli, {RETABLIS[controle]} depuis {moment_long(fin)}.",
        f" Le problème avait commencé le {moment_long(debut)} et a duré "
        f"{duree_texte(fin - debut)}.",
        simulation,
    )
    return _verifier(f"Housekeeper, rétabli, {SUJETS[controle]}", corps)


def interruption(du, au, simulation=False):
    if _local(du).date() == _local(au).date():
        periode = (
            f"le {jour_long(du)}, de {heure_courte(du)} à {heure_courte(au)}"
        )
    else:
        periode = f"du {moment_long(du)} au {moment_long(au)}"

    corps = _assembler(
        f"la surveillance de Housekeeper s'est arrêtée {periode}, soit "
        f"{duree_texte(au - du)}.",
        " Pendant ce temps, rien n'a été contrôlé. Le PC ou WSL était "
        "probablement éteint ou en veille.",
        simulation,
    )
    return _verifier("Housekeeper, surveillance interrompue", corps)


def relais_silence(dernier):
    """Deuxième machine (E12, story 12.4) : la principale se tait."""
    corps = _assembler(
        f"la machine principale de Housekeeper ne donne plus signe de vie depuis {moment_long(dernier)}.",
        " Avant de reprendre sur cette machine, vérifie que l'ancienne est bien éteinte. "
        "La marche à suivre est dans docs/EXPLOITATION.md, rubrique Deuxième machine. "
        "Rien n'a été démarré automatiquement.",
        False,
    )
    return _verifier("Housekeeper, machine principale silencieuse", corps)


def essai(simulation=False):
    corps = f"{SALUTATION}, ceci est un essai de la surveillance de Housekeeper. " \
            "Si tu lis ce message, ce canal fonctionne."
    return _verifier("Housekeeper, essai de la surveillance", corps)


def tous_les_textes(moment):
    """Tous les textes possibles (pour les tests de règles)."""
    from datetime import timedelta

    textes = []
    for controle, motifs in PHRASES.items():
        for motif in motifs:
            for simulation in (False, True):
                textes.append(alerte(controle, motif, moment, simulation))
                textes.append(rappel(
                    controle, motif, moment, moment + timedelta(hours=30), 2, simulation
                ))
        for simulation in (False, True):
            textes.append(retabli(controle, moment, moment + timedelta(hours=2), simulation))

    for simulation in (False, True):
        textes.append(interruption(moment, moment + timedelta(hours=2), simulation))
        textes.append(interruption(moment, moment + timedelta(days=2), simulation))

    textes.append(essai())
    textes.append(relais_silence(moment))
    return textes
