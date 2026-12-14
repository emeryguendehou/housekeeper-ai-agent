"""Classificateur local de pertinence domestique pour Housekeeper AI Agent.

Le module est indépendant du bot WhatsApp : il reçoit un message et un contexte
minimal, interroge Laya localement et applique une politique de décision explicite.
Il n'effectue aucun appel réseau et n'appelle aucun LLM externe.
"""

from .schema import (
    CATEGORIES,
    DECISIONS,
    INTENTS,
    ClassificationContext,
    ClassificationResult,
)
from .policy import PolicyConfig, RawPrediction, decide
from .strategies import STRATEGIES

__all__ = [
    "CATEGORIES",
    "DECISIONS",
    "INTENTS",
    "ClassificationContext",
    "ClassificationResult",
    "PolicyConfig",
    "RawPrediction",
    "decide",
    "STRATEGIES",
]

__version__ = "0.1.0"
