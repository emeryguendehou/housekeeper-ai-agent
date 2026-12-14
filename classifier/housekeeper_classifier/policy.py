"""Politique de décision explicite.

La décision RELEVANT / IRRELEVANT / UNCERTAIN et `forward_to_gemini` sont calculées ici,
par du code, à partir des sorties numériques de Laya. Aucun texte libre généré par un
modèle n'intervient dans la décision.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence


@dataclass
class RawPrediction:
    """Sortie normalisée d'une stratégie, avant politique.

    label : "REL", "IRR" ou "AMB" (argmax de la stratégie, ramené à l'espace décision).
    p_relevant : probabilité (non calibrée) que le message soit pertinent.
    native_route : "auto" / "review" tel que renvoyé par Laya (moteur vegaml), ou None.
    native_abstain : drapeau `abstain` natif de Laya, ou None.
    decision_set : ensemble de prédiction conforme de Laya, ramené à l'espace REL/IRR/AMB.
    """

    label: str
    p_relevant: float
    native_route: Optional[str] = None
    native_abstain: Optional[bool] = None
    decision_set: Sequence[str] = ()
    category: Optional[str] = None
    intent: Optional[str] = None
    p_label: Optional[float] = None
    extra: Dict[str, Any] = field(default_factory=dict)


@dataclass
class PolicyConfig:
    relevant_min_p: float = 0.5
    irrelevant_min_p: float = 0.5
    respect_native_route: bool = True
    forwarding_enabled: bool = False

    @classmethod
    def from_mapping(cls, d: Mapping[str, Any]) -> "PolicyConfig":
        return cls(
            relevant_min_p=float(d.get("relevant_min_p", 0.5)),
            irrelevant_min_p=float(d.get("irrelevant_min_p", 0.5)),
            respect_native_route=bool(d.get("respect_native_route", True)),
            forwarding_enabled=bool(d.get("forwarding_enabled", False)),
        )


@dataclass
class Decision:
    decision: str
    confidence: float
    forward_to_gemini: bool
    requires_context: bool
    reasons: List[str]


def decide(raw: RawPrediction, cfg: PolicyConfig, context_provided: bool) -> Decision:
    reasons: List[str] = []
    p_rel = float(raw.p_relevant)
    p_irr = 1.0 - p_rel

    if raw.label == "AMB":
        decision, conf = "UNCERTAIN", float(raw.p_label if raw.p_label is not None else 1.0 - max(p_rel, p_irr))
        reasons.append("model_says_ambiguous")
    elif cfg.respect_native_route and raw.native_route == "review":
        decision, conf = "UNCERTAIN", max(p_rel, p_irr)
        reasons.append("laya_native_route_review")
    elif raw.label == "REL":
        if p_rel >= cfg.relevant_min_p:
            decision, conf = "RELEVANT", p_rel
            reasons.append("p_relevant>=%.2f" % cfg.relevant_min_p)
        else:
            decision, conf = "UNCERTAIN", p_rel
            reasons.append("p_relevant<%.2f" % cfg.relevant_min_p)
    elif raw.label == "IRR":
        if p_irr >= cfg.irrelevant_min_p:
            decision, conf = "IRRELEVANT", p_irr
            reasons.append("p_irrelevant>=%.2f" % cfg.irrelevant_min_p)
        else:
            decision, conf = "UNCERTAIN", p_irr
            reasons.append("p_irrelevant<%.2f" % cfg.irrelevant_min_p)
    else:
        raise ValueError(f"label inconnu : {raw.label!r}")

    requires_context = decision == "UNCERTAIN" and not context_provided
    if requires_context:
        reasons.append("no_context_provided")
    forward = decision == "RELEVANT" and cfg.forwarding_enabled
    if decision == "RELEVANT" and not cfg.forwarding_enabled:
        reasons.append("forwarding_disabled_by_config")
    return Decision(decision, round(conf, 4), forward, requires_context, reasons)
