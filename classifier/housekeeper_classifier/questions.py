"""Questions Laya (format `agent.predict(state, questions)` de Laya 0.5.5).

Contraintes mesurées dans le code de laya.vega : les options sont tronquées à 32 tokens et
les instructions à 256 tokens. Les critères restent donc courts.
"""

from __future__ import annotations

# Version longue (documentée, non utilisée par défaut) : ~135 tokens de plus par appel, soit
# ~+1,9 s de latence CPU mesurée par bench/latency_probe.py (≈13 ms/token sur le HP Envy).
SCOPE_FR_LONG = (
    "Tu filtres les messages d'un groupe WhatsApp de trois colocataires. L'agent gère seulement : "
    "le grand ménage toutes les deux semaines (salle de bain, toilettes, cuisine, salon, entrée, balcon, "
    "serpillière), l'ouverture des volets le matin, la sortie des poubelles, le vidage du lave-vaisselle, "
    "le lavage des textiles communs le samedi (torchons, serviettes, chiffons), l'aspirateur tous les "
    "quatre jours, et les tours de rôle de ces tâches. N'invente aucun contexte."
)

SCOPE_FR = (
    "Messages d'un groupe WhatsApp de colocataires. Tâches gérées : grand ménage, volets, poubelles, "
    "lave-vaisselle, textiles communs, aspirateur tous les 4 jours, tours de rôle."
)

# Stratégie 1 : trois classes.
TERNARY = {
    "pertinence": {
        "type": "choice",
        "instructions": SCOPE_FR + " Classe le message du colocataire.",
        "criteria": {
            "PERTINENT": "Concerne clairement une de ces tâches : fait, à faire, tour, échange, report, rappel ou consigne.",
            "HORS_SUJET": "Conversation ordinaire, achat, loisir, repas ou sujet sans lien avec ces tâches.",
            "AMBIGU": "Trop vague pour savoir s'il parle d'une de ces tâches.",
        },
    }
}

# Stratégie 2 : binaire, l'incertitude est traitée à part (route native + seuils).
BINARY = {
    "lien_tache": {
        "type": "noul",
        "instructions": SCOPE_FR + " Le message du colocataire concerne-t-il une de ces tâches ?",
        "criteria": {
            "false": "Sans lien avec ces tâches ménagères partagées.",
            "true": "Lié à une de ces tâches ménagères partagées ou à leurs tours.",
        },
        "labels": {"false": "UNRELATED", "true": "RELATED"},
    }
}

# Stratégie 3 : hiérarchique (catégorie de tâche, puis décision par le programme).
CATEGORY_CRITERIA = {
    "deep_clean": "Grand ménage : salle de bain, toilettes, cuisine, salon, entrée, balcon ou serpillière.",
    "shutters": "Ouvrir les volets le matin.",
    "trash": "Sortir ou vider les poubelles.",
    "dishwasher": "Vider le lave-vaisselle.",
    "textiles": "Laver, sécher ou ranger les textiles communs : torchons, serviettes, chiffons.",
    "vacuum": "Passer l'aspirateur dans l'appartement.",
    "rota": "Planning ou tours de rôle des corvées en général.",
    "none": "Aucune de ces tâches : conversation ordinaire.",
    "unclear": "Trop vague pour savoir de quelle tâche il s'agit.",
}

INTENT_CRITERIA = {
    "completion": "Annonce qu'une tâche est faite.",
    "question": "Demande qui doit faire une tâche ou quand.",
    "signal": "Signale qu'une tâche doit être faite (plein, sale, pas fait).",
    "postpone": "Ne peut pas faire sa tâche ou demande un report.",
    "swap": "Propose ou accepte un échange de tour.",
    "reminder": "Demande un rappel.",
    "acknowledgement": "Accuse réception ou accepte sa tâche.",
    "info": "Demande ou donne une consigne sur une tâche.",
    "status": "Donne l'avancement d'une tâche en cours.",
    "complaint": "Conteste un tour ou se plaint de la répartition.",
    "equipment": "Parle de l'état d'un appareil ménager.",
    "none": "Aucune intention liée aux tâches.",
}

HIERARCHICAL = {
    "categorie": {
        "type": "choice",
        "instructions": SCOPE_FR + " De quelle tâche parle le message du colocataire ?",
        "criteria": CATEGORY_CRITERIA,
    },
}

INTENT = {
    "intention": {
        "type": "choice",
        "instructions": SCOPE_FR + " Quelle est l'intention du message du colocataire ?",
        "criteria": INTENT_CRITERIA,
    }
}

TERNARY_TO_LABEL = {"PERTINENT": "REL", "HORS_SUJET": "IRR", "AMBIGU": "AMB"}
GOLD_TO_TERNARY = {"RELEVANT": "PERTINENT", "IRRELEVANT": "HORS_SUJET", "UNCERTAIN": "AMBIGU"}
