"""Stratégies de classification : questions Laya + conversion de la réponse en RawPrediction."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, Mapping, Optional

from . import questions as Q
from .policy import RawPrediction

TASK_CATEGORIES = ("deep_clean", "shutters", "trash", "dishwasher", "textiles", "vacuum", "rota")


def _probs(answer: Mapping[str, Any]) -> Dict[str, float]:
    return {str(k): float(v) for k, v in (answer.get("probabilities") or {}).items()}


def _native(answer: Mapping[str, Any]):
    return answer.get("route"), answer.get("abstain")


def parse_ternary(out: Mapping[str, Any]) -> RawPrediction:
    a = out["answers"]["pertinence"]
    p = _probs(a)
    choice = a.get("choice") or max(p, key=p.get)
    route, abstain = _native(a)
    return RawPrediction(
        label=Q.TERNARY_TO_LABEL[choice],
        p_relevant=p.get("PERTINENT", 0.0),
        p_label=p.get(choice),
        native_route=route,
        native_abstain=abstain,
        decision_set=tuple(Q.TERNARY_TO_LABEL[s] for s in a.get("prediction_set") or () if s in Q.TERNARY_TO_LABEL),
        extra={"probabilities": p},
    )


def _p_true(a: Mapping[str, Any]) -> float:
    if a.get("noul") is not None:
        return float(a["noul"])
    p = _probs(a)
    for k in ("true", "RELATED"):
        if k in p:
            return p[k]
    raise KeyError("réponse noul sans probabilité 'true'")


def parse_binary(out: Mapping[str, Any]) -> RawPrediction:
    a = out["answers"]["lien_tache"]
    p_rel = _p_true(a)
    route, abstain = _native(a)
    mapping = {"true": "REL", "RELATED": "REL", "false": "IRR", "UNRELATED": "IRR"}
    return RawPrediction(
        label="REL" if p_rel >= 0.5 else "IRR",
        p_relevant=p_rel,
        p_label=max(p_rel, 1 - p_rel),
        native_route=route,
        native_abstain=abstain,
        decision_set=tuple(mapping[str(s)] for s in a.get("prediction_set") or () if str(s) in mapping),
        extra={"probabilities": _probs(a)},
    )


def _cat_to_label(cat: str) -> str:
    if cat == "none":
        return "IRR"
    if cat == "unclear":
        return "AMB"
    return "REL"


def parse_hierarchical(out: Mapping[str, Any]) -> RawPrediction:
    a = out["answers"]["categorie"]
    p = _probs(a)
    cat = a.get("choice") or max(p, key=p.get)
    # Niveau 1 agrégé : pertinent = masse sur les catégories de tâche.
    p_rel = sum(p.get(c, 0.0) for c in TASK_CATEGORIES)
    label_mass = {
        "REL": p_rel,
        "IRR": p.get("none", 0.0),
        "AMB": p.get("unclear", 0.0),
    }
    label = _cat_to_label(cat)
    # Décision de niveau 1 prise sur la masse agrégée (plus stable que l'argmax d'une seule catégorie).
    agg_label = max(label_mass, key=label_mass.get)
    route, abstain = _native(a)
    intent = None
    if "intention" in out["answers"]:
        ia = out["answers"]["intention"]
        ip = _probs(ia)
        intent = ia.get("choice") or (max(ip, key=ip.get) if ip else None)
    return RawPrediction(
        label=agg_label,
        p_relevant=p_rel / max(1e-9, p_rel + label_mass["IRR"]) if agg_label != "AMB" else p_rel,
        p_label=label_mass[agg_label],
        native_route=route,
        native_abstain=abstain,
        decision_set=tuple(sorted({_cat_to_label(str(s)) for s in a.get("prediction_set") or ()})),
        category=cat if label == "REL" else None,
        intent=intent,
        extra={"probabilities": p, "argmax_category_label": label},
    )


def parse_hierarchical_argmax(out: Mapping[str, Any]) -> RawPrediction:
    """Variante : niveau 1 décidé par l'argmax de la catégorie (pas par la masse agrégée).

    La masse agrégée de 7 catégories de tâche domine mécaniquement « none » quand le modèle est
    peu discriminant (biais structurel mesuré en zéro-shot) ; l'argmax n'a pas ce biais.
    """
    rp = parse_hierarchical(out)
    p = rp.extra["probabilities"]
    cat = out["answers"]["categorie"].get("choice") or max(p, key=p.get)
    label = _cat_to_label(cat)
    p_rel_cat = p.get(cat, 0.0) if label == "REL" else 0.0
    p_none = p.get("none", 0.0)
    if label == "REL":
        p_relevant = p_rel_cat / max(1e-9, p_rel_cat + p_none)
    elif label == "IRR":
        best_task = max((p.get(c, 0.0) for c in TASK_CATEGORIES), default=0.0)
        p_relevant = best_task / max(1e-9, best_task + p_none)
    else:
        p_relevant = rp.p_relevant
    rp.label, rp.p_relevant, rp.p_label = label, p_relevant, p.get(cat)
    return rp


@dataclass(frozen=True)
class Strategy:
    name: str
    questions: Dict[str, Any]
    parse: Callable[[Mapping[str, Any]], RawPrediction]
    description: str


STRATEGIES: Dict[str, Strategy] = {
    "ternary": Strategy("ternary", Q.TERNARY, parse_ternary, "Choix PERTINENT / HORS_SUJET / AMBIGU"),
    "binary": Strategy("binary", Q.BINARY, parse_binary, "Noul RELATED / UNRELATED + incertitude séparée"),
    "hierarchical": Strategy(
        "hierarchical", Q.HIERARCHICAL, parse_hierarchical,
        "Catégorie de tâche (7 tâches + none + unclear), décision par agrégation ; intention en option",
    ),
    "hierarchical_argmax": Strategy(
        "hierarchical_argmax", Q.HIERARCHICAL, parse_hierarchical_argmax,
        "Même question que hierarchical, niveau 1 décidé par l'argmax de la catégorie",
    ),
}

# Stratégies qui réutilisent les sorties brutes d'une autre (même question Laya, autre lecture).
RAW_SOURCE = {"hierarchical_argmax": "hierarchical"}
INFERENCE_STRATEGIES = tuple(s for s in STRATEGIES if s not in RAW_SOURCE)


def get_strategy(name: str) -> Strategy:
    try:
        return STRATEGIES[name]
    except KeyError:
        raise ValueError(f"stratégie inconnue {name!r} ; disponibles : {', '.join(STRATEGIES)}") from None


def with_intent(questions: Dict[str, Any]) -> Dict[str, Any]:
    merged = dict(questions)
    merged.update(Q.INTENT)
    return merged


def native_summary(out: Mapping[str, Any], qid: Optional[str] = None) -> Dict[str, Any]:
    answers = out.get("answers") or {}
    if qid is None and answers:
        qid = next(iter(answers))
    a = answers.get(qid) or {}
    return {
        "question": qid,
        "route": a.get("route"),
        "route_reason": a.get("route_reason"),
        "abstain": a.get("abstain"),
        "prediction_set": a.get("prediction_set"),
        "readout": a.get("readout"),
        "answer_confidence": a.get("answer_confidence"),
    }
