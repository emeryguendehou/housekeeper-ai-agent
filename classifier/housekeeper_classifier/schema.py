"""Types d'entrée et de sortie du classificateur.

Le contexte conversationnel est volontairement limité à une liste blanche de champs :
le classificateur ne doit jamais recevoir l'historique complet du groupe.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Mapping, Optional

DECISIONS = ("RELEVANT", "IRRELEVANT", "UNCERTAIN")

# Périmètre fonctionnel de Housekeeper AI Agent.
CATEGORIES = {
    "deep_clean": "grand ménage bimensuel (salle de bain, toilettes, cuisine, salon/entrée/balcon, serpillière)",
    "shutters": "ouverture des volets le matin",
    "trash": "sortie des poubelles",
    "dishwasher": "vidage du lave-vaisselle",
    "textiles": "lavage des textiles communs du samedi (torchons, serviettes, chiffons, serpillières)",
    "vacuum": "aspirateur dans tout l'appartement tous les quatre jours",
    "rota": "tours de rôle et planning des corvées en général",
}

INTENTS = (
    "completion",
    "question",
    "signal",
    "postpone",
    "swap",
    "reminder",
    "acknowledgement",
    "info",
    "status",
    "complaint",
    "equipment",
    "none",
)

# Champs de contexte autorisés et longueur maximale du message précédent du bot.
CONTEXT_FIELDS = ("previous_bot_message", "task", "turn_assigned_to_sender", "reply_to_reminder")
MAX_BOT_MESSAGE_CHARS = 280
MAX_MESSAGE_CHARS = 500

_TASK_LABELS_FR = {
    "deep_clean": "grand ménage",
    "shutters": "ouverture des volets",
    "trash": "sortie des poubelles",
    "dishwasher": "vidage du lave-vaisselle",
    "textiles": "lavage des textiles communs",
    "vacuum": "aspirateur périodique (tous les 4 jours)",
    "rota": "tours de rôle",
}


def _yes_no(v: Optional[bool]) -> str:
    return "inconnu" if v is None else ("oui" if v else "non")


def _clip(text: str, limit: int) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


@dataclass(frozen=True)
class ClassificationContext:
    """Contexte minimal fourni par l'orchestrateur (jamais l'historique du groupe)."""

    previous_bot_message: Optional[str] = None
    task: Optional[str] = None
    turn_assigned_to_sender: Optional[bool] = None
    reply_to_reminder: Optional[bool] = None

    def __post_init__(self) -> None:
        if self.task is not None and self.task not in CATEGORIES:
            raise ValueError(f"tâche inconnue dans le contexte : {self.task!r}")
        for name in ("turn_assigned_to_sender", "reply_to_reminder"):
            v = getattr(self, name)
            if v is not None and not isinstance(v, bool):
                raise ValueError(f"{name} doit être un booléen ou None")
        if self.previous_bot_message is not None:
            object.__setattr__(
                self, "previous_bot_message", _clip(self.previous_bot_message, MAX_BOT_MESSAGE_CHARS)
            )

    @classmethod
    def from_mapping(cls, data: Optional[Mapping[str, Any]]) -> Optional["ClassificationContext"]:
        """Construit un contexte en refusant tout champ hors liste blanche."""
        if data is None:
            return None
        unknown = set(data) - set(CONTEXT_FIELDS)
        if unknown:
            raise ValueError(
                "champs de contexte non autorisés (liste blanche : %s) : %s"
                % (", ".join(CONTEXT_FIELDS), ", ".join(sorted(unknown)))
            )
        return cls(**{k: data.get(k) for k in CONTEXT_FIELDS})

    def is_empty(self) -> bool:
        return all(getattr(self, k) is None for k in CONTEXT_FIELDS)

    def render_fr(self) -> str:
        lines = []
        if self.previous_bot_message:
            lines.append(f"Message précédent du bot : « {self.previous_bot_message} »")
        if self.task:
            lines.append(f"Tâche concernée : {_TASK_LABELS_FR[self.task]}")
        if self.turn_assigned_to_sender is not None:
            lines.append(f"Tour actuellement attribué à l'expéditeur : {_yes_no(self.turn_assigned_to_sender)}")
        if self.reply_to_reminder is not None:
            lines.append(f"Répond directement à un rappel du bot : {_yes_no(self.reply_to_reminder)}")
        return "\n".join(lines)


def build_state(message: str, context: Optional[ClassificationContext], use_context: bool) -> str:
    """Texte présenté à Laya.

    - ``use_context=False`` : le message seul, tel quel (stratégie sans contexte).
    - ``use_context=True`` : un bloc structuré avec le contexte minimal (ou « aucun »).
    """
    msg = _clip(message, MAX_MESSAGE_CHARS)
    if not use_context:
        return msg
    ctx = context.render_fr() if context is not None and not context.is_empty() else ""
    if not ctx:
        ctx = "Contexte : aucun (pas de message récent du bot)"
    return f"{ctx}\nMessage du colocataire à classer : « {msg} »"


@dataclass
class ClassificationResult:
    decision: str
    category: Optional[str]
    intent: Optional[str]
    confidence: float
    requires_context: bool
    forward_to_gemini: bool
    strategy: str
    reasons: List[str] = field(default_factory=list)
    native: Dict[str, Any] = field(default_factory=dict)
    latency_ms: Optional[float] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)
