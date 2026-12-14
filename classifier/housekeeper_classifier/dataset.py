"""Chargement et validation du jeu d'évaluation synthétique."""

from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path
from typing import Dict, Iterable, List, Tuple

from .schema import CATEGORIES, CONTEXT_FIELDS, DECISIONS, INTENTS, ClassificationContext

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
BUCKETS = ("clear_relevant", "clear_irrelevant", "ambiguous", "context_dependent")


def load_split(name: str) -> List[dict]:
    path = DATA_DIR / f"{name}.jsonl"
    rows = []
    with open(path, encoding="utf-8") as f:
        for i, line in enumerate(f, 1):
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def validate_row(r: dict) -> List[str]:
    errs = []
    for k in ("id", "message", "gold", "category", "intent", "bucket"):
        if k not in r:
            errs.append(f"{r.get('id')}: champ manquant {k}")
    if r.get("gold") not in DECISIONS:
        errs.append(f"{r.get('id')}: gold invalide {r.get('gold')}")
    if r.get("category") not in tuple(CATEGORIES) + ("none",):
        errs.append(f"{r.get('id')}: catégorie invalide {r.get('category')}")
    if r.get("intent") not in INTENTS:
        errs.append(f"{r.get('id')}: intention invalide {r.get('intent')}")
    if r.get("bucket") not in BUCKETS:
        errs.append(f"{r.get('id')}: bucket invalide {r.get('bucket')}")
    ctx = r.get("context")
    if ctx is not None:
        if set(ctx) - set(CONTEXT_FIELDS):
            errs.append(f"{r.get('id')}: champs de contexte hors liste blanche")
        try:
            ClassificationContext.from_mapping(ctx)
        except ValueError as e:
            errs.append(f"{r.get('id')}: {e}")
    if r.get("bucket") == "context_dependent" and ctx is None:
        errs.append(f"{r.get('id')}: exemple dépendant du contexte sans contexte")
    if r.get("gold") == "IRRELEVANT" and r.get("category") != "none":
        errs.append(f"{r.get('id')}: un message hors sujet doit avoir la catégorie none")
    return errs


def normalize(text: str) -> str:
    t = unicodedata.normalize("NFKD", text.lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9 ]+", " ", t).strip()


def char_ngrams(text: str, n: int = 3) -> set:
    t = f"  {normalize(text)}  "
    return {t[i: i + n] for i in range(len(t) - n + 1)}


def jaccard(a: set, b: set) -> float:
    return len(a & b) / len(a | b) if a | b else 0.0


def cross_split_similarity(a: Iterable[dict], b: Iterable[dict]) -> List[Tuple[float, str, str]]:
    """Similarité (Jaccard sur trigrammes de caractères) entre messages de deux ensembles.

    Les paires *identiques* sont autorisées seulement si le contexte diffère ET qu'il s'agit
    d'un même énoncé volontairement réutilisé dans le même ensemble ; entre dev et test on
    les interdit.
    """
    b = list(b)
    grams_b = [(r, char_ngrams(r["message"])) for r in b]
    out = []
    for ra in a:
        ga = char_ngrams(ra["message"])
        for rb, gb in grams_b:
            out.append((jaccard(ga, gb), ra["id"], rb["id"]))
    out.sort(reverse=True)
    return out


def gold_category_label(r: dict) -> str:
    """Cible de la question hiérarchique `categorie`."""
    if r["gold"] == "IRRELEVANT":
        return "none"
    if r["gold"] == "UNCERTAIN":
        return "unclear"
    return r["category"]


def counts(rows: List[dict]) -> Dict[str, Dict[str, int]]:
    out: Dict[str, Dict[str, int]] = {"gold": {}, "bucket": {}, "category": {}}
    for r in rows:
        for k in out:
            out[k][r[k]] = out[k].get(r[k], 0) + 1
    return out
