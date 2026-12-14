"""Métriques en Python pur (aucune dépendance : l'image Laya n'a ni scikit-learn ni pytest)."""

from __future__ import annotations

import math
from typing import Dict, Iterable, List, Sequence

LABELS = ("RELEVANT", "IRRELEVANT", "UNCERTAIN")


def confusion(gold: Sequence[str], pred: Sequence[str], labels: Sequence[str] = LABELS) -> Dict[str, Dict[str, int]]:
    m = {g: {p: 0 for p in labels} for g in labels}
    for g, p in zip(gold, pred):
        m[g][p] += 1
    return m


def per_class(gold: Sequence[str], pred: Sequence[str], labels: Sequence[str] = LABELS) -> Dict[str, Dict[str, float]]:
    out = {}
    for c in labels:
        tp = sum(1 for g, p in zip(gold, pred) if g == c and p == c)
        fp = sum(1 for g, p in zip(gold, pred) if g != c and p == c)
        fn = sum(1 for g, p in zip(gold, pred) if g == c and p != c)
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        out[c] = {"precision": prec, "recall": rec, "f1": f1, "support": tp + fn, "predicted": tp + fp}
    return out


def macro_f1(gold: Sequence[str], pred: Sequence[str], labels: Sequence[str] = LABELS) -> float:
    pc = per_class(gold, pred, labels)
    return sum(pc[c]["f1"] for c in labels) / len(labels)


def percentile(values: Sequence[float], q: float) -> float:
    if not values:
        return float("nan")
    s = sorted(values)
    k = (len(s) - 1) * q
    lo, hi = math.floor(k), math.ceil(k)
    if lo == hi:
        return s[int(k)]
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def wilson_lower(successes: int, n: int, z: float = 1.96) -> float:
    """Borne basse de Wilson à 95 % : utile pour ne pas sur-interpréter de petits effectifs."""
    if n == 0:
        return 0.0
    p = successes / n
    denom = 1 + z * z / n
    centre = p + z * z / (2 * n)
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return (centre - margin) / denom


def summarize(gold: Sequence[str], pred: Sequence[str], latencies_ms: Iterable[float] = ()) -> Dict[str, object]:
    n = len(gold)
    lat = list(latencies_ms)
    forwarded = [g for g, p in zip(gold, pred) if p == "RELEVANT"]
    fwd_ok = sum(1 for g in forwarded if g == "RELEVANT")
    gold_rel = sum(1 for g in gold if g == "RELEVANT")
    accepted = [(g, p) for g, p in zip(gold, pred) if p != "UNCERTAIN"]
    acc_ok = sum(1 for g, p in accepted if g == p)
    false_pos = sum(1 for g, p in zip(gold, pred) if g == "IRRELEVANT" and p == "RELEVANT")
    false_pos_any = sum(1 for g, p in zip(gold, pred) if g != "RELEVANT" and p == "RELEVANT")
    false_neg = sum(1 for g, p in zip(gold, pred) if g == "RELEVANT" and p == "IRRELEVANT")
    deferred_rel = sum(1 for g, p in zip(gold, pred) if g == "RELEVANT" and p == "UNCERTAIN")
    return {
        "n": n,
        "accuracy": sum(1 for g, p in zip(gold, pred) if g == p) / n if n else 0.0,
        "macro_f1": macro_f1(gold, pred),
        "per_class": per_class(gold, pred),
        "confusion": confusion(gold, pred),
        "false_positives_irrelevant_to_relevant": false_pos,
        "false_positives_any_to_relevant": false_pos_any,
        "false_negatives_relevant_to_irrelevant": false_neg,
        "relevant_deferred_to_uncertain": deferred_rel,
        "uncertain_rate": sum(1 for p in pred if p == "UNCERTAIN") / n if n else 0.0,
        "accepted_rate": len(accepted) / n if n else 0.0,
        "accepted_accuracy": acc_ok / len(accepted) if accepted else 0.0,
        "forwarded": len(forwarded),
        "forwarded_precision": fwd_ok / len(forwarded) if forwarded else 0.0,
        "forwarded_precision_wilson95_low": wilson_lower(fwd_ok, len(forwarded)),
        "relevant_recall_forwarded": fwd_ok / gold_rel if gold_rel else 0.0,
        "latency_ms_mean": sum(lat) / len(lat) if lat else None,
        "latency_ms_p95": percentile(lat, 0.95) if lat else None,
    }


def error_list(rows: List[dict], pred: Sequence[str]) -> List[dict]:
    errs = []
    for r, p in zip(rows, pred):
        if r["gold"] != p:
            severity = (
                "critical_false_positive" if p == "RELEVANT" and r["gold"] == "IRRELEVANT"
                else "false_positive_uncertain" if p == "RELEVANT"
                else "false_negative" if r["gold"] == "RELEVANT" and p == "IRRELEVANT"
                else "deferred" if p == "UNCERTAIN"
                else "other"
            )
            errs.append({"id": r["id"], "message": r["message"], "has_context": r.get("context") is not None,
                         "gold": r["gold"], "pred": p, "severity": severity})
    order = {"critical_false_positive": 0, "false_positive_uncertain": 1, "false_negative": 2, "deferred": 3, "other": 4}
    return sorted(errs, key=lambda e: order[e["severity"]])
