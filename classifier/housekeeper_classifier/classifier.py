"""Point d'entrée applicatif : `HousekeeperClassifier.classify(message, context)`.

Aucun appel réseau : le modèle Laya est chargé depuis le cache Hugging Face local.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Union

from .masking import load_terms, mask
from .policy import PolicyConfig, decide
from .schema import ClassificationContext, ClassificationResult, build_state
from .strategies import get_strategy, native_summary, with_intent

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CLASSIFIER_CONFIG = ROOT / "config" / "classifier.json"
DEFAULT_THRESHOLDS = ROOT / "config" / "thresholds.json"


def _load_json(path: Union[str, Path]) -> Dict[str, Any]:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_agent(model_cfg: Mapping[str, Any]):
    """Charge Laya 0.5.5 hors ligne. Import différé pour garder les tests unitaires légers."""
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    calib = model_cfg.get("calibration_dir")
    path = None
    if calib:
        path = calib if os.path.isabs(calib) else str(ROOT / calib)
        if not os.path.isdir(path):  # vérifié AVANT de charger ~5 Go de modèle
            raise FileNotFoundError(
                f"têtes Laya introuvables : {path} (lancer bench/export_policy.py). "
                "Le zéro-shot n'est pas fiable et ne doit pas servir de repli silencieux."
            )
    import laya  # noqa: WPS433
    import torch

    kwargs = {}
    if model_cfg.get("vegaml") is not None:
        kwargs["vegaml"] = model_cfg["vegaml"]
    agent = laya.Agent(**kwargs)
    threads = model_cfg.get("threads")
    if threads:
        torch.set_num_threads(int(threads))
    if path:
        agent.load_calibration(path, verify=False)
    if model_cfg.get("require_fitted_heads"):
        heads = {}
        try:
            heads = (agent.thresholds() or {}).get("heads") or {}
        except Exception:  # pragma: no cover - dépend de la version de Laya
            pass
        if not heads:
            raise RuntimeError("aucune tête supervisée chargée alors que require_fitted_heads=true")
    return agent


class HousekeeperClassifier:
    def __init__(
        self,
        config: Optional[Mapping[str, Any]] = None,
        thresholds: Optional[Mapping[str, Any]] = None,
        agent: Any = None,
    ) -> None:
        self.config = dict(config) if config is not None else _load_json(DEFAULT_CLASSIFIER_CONFIG)
        th = dict(thresholds) if thresholds is not None else _load_json(DEFAULT_THRESHOLDS)
        self.strategy = get_strategy(self.config["strategy"])
        self.use_context = bool(self.config.get("use_context", True))
        key = f"{self.strategy.name}/{'context' if self.use_context else 'message_only'}"
        policy_map = th.get("policies", {}).get(key) or th.get("default") or {}
        policy_map = dict(policy_map)
        policy_map["forwarding_enabled"] = bool(th.get("forwarding_enabled", False))
        self.policy = PolicyConfig.from_mapping(policy_map)
        self.policy_key = key
        self._agent = agent
        # Masquage facultatif (clé "masking" absente = comportement inchangé octet pour octet).
        self.masking_terms = self._load_masking(self.config.get("masking"))

    @staticmethod
    def _load_masking(masking: Optional[Mapping[str, Any]]):
        if masking is None:
            return None
        if not isinstance(masking, Mapping) or set(masking) != {"terms_file"} or not masking["terms_file"]:
            raise ValueError('config "masking" : seule la clé "terms_file" est attendue')
        path = str(masking["terms_file"])
        path = path if os.path.isabs(path) else str(ROOT / path)
        # Échec franc si le fichier manque : ne jamais classer sans masquer quand le masquage est demandé.
        return load_terms(path)

    @property
    def agent(self):
        if self._agent is None:
            self._agent = load_agent(self.config.get("model", {}))
        return self._agent

    def questions(self) -> Dict[str, Any]:
        q = self.strategy.questions
        if self.config.get("ask_intent", False) and "intention" not in q:
            return with_intent(q)
        return dict(q)

    def classify(
        self,
        message: str,
        context: Union[None, ClassificationContext, Mapping[str, Any]] = None,
    ) -> ClassificationResult:
        if not isinstance(message, str) or not message.strip():
            raise ValueError("message vide")
        if context is not None and not isinstance(context, ClassificationContext):
            context = ClassificationContext.from_mapping(context)
        if self.masking_terms is not None:
            message = mask(message, self.masking_terms)
        state = build_state(message, context, self.use_context)
        t0 = time.perf_counter()
        out = self.agent.predict(state, self.questions())
        latency_ms = (time.perf_counter() - t0) * 1000.0
        raw = self.strategy.parse(out)
        context_provided = self.use_context and context is not None and not context.is_empty()
        d = decide(raw, self.policy, context_provided=context_provided)
        category = raw.category
        if category is None and d.decision == "RELEVANT" and context is not None:
            category = context.task
        return ClassificationResult(
            decision=d.decision,
            category=category if d.decision != "IRRELEVANT" else None,
            intent=raw.intent if d.decision != "IRRELEVANT" else None,
            confidence=d.confidence,
            requires_context=d.requires_context,
            forward_to_gemini=d.forward_to_gemini,
            strategy=self.policy_key,
            reasons=d.reasons,
            native=native_summary(out, next(iter(self.strategy.questions))),
            latency_ms=round(latency_ms, 1),
        )
