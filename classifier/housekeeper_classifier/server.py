"""Service HTTP interne du classificateur (mode observation uniquement).

Bibliothèque standard seulement (pas de FastAPI/uvicorn : l'image Laya existante suffit, sans rebuild
ni téléchargement). Le service est prévu pour le réseau Docker interne, sans port publié.

  GET  /healthz       -> 200 {"status": "ok", ...} une fois le modèle chargé, 503 sinon
  POST /v1/classify   -> {"text": "...", "context": null | {4 champs de la liste blanche}}

Garanties :
- le modèle est chargé une seule fois, au démarrage, puis réutilisé ; une seule inférence à la fois ;
- entrée validée strictement (type, taille du corps, clés autorisées, longueur du texte) ;
- le texte des messages n'est jamais journalisé ni renvoyé dans les erreurs ;
- aucun appel réseau sortant : `forward_to_gemini` est toujours `false` et le service refuse de
  démarrer si `forwarding_enabled` est activé dans config/thresholds.json.

  python -m housekeeper_classifier.server
"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, Optional, Tuple

API_VERSION = 1
ALLOWED_BODY_KEYS = frozenset({"text", "context"})

log = logging.getLogger("housekeeper.classifier.server")


def _env_int(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    v = int(raw)
    if not lo <= v <= hi:
        raise ValueError(f"{name} hors bornes [{lo}, {hi}]")
    return v


class Settings:
    def __init__(self) -> None:
        self.host = os.environ.get("CLASSIFIER_HOST", "0.0.0.0")
        self.port = _env_int("CLASSIFIER_PORT", 8088, 1, 65535)
        self.max_text_chars = _env_int("CLASSIFIER_MAX_TEXT_CHARS", 1000, 1, 4000)
        self.max_body_bytes = _env_int("CLASSIFIER_MAX_BODY_BYTES", 8192, 256, 65536)
        # Attente maximale d'un créneau d'inférence (une seule à la fois) avant de répondre 503 busy.
        self.queue_wait_s = _env_int("CLASSIFIER_QUEUE_WAIT_S", 10, 0, 120)
        # Délai de lecture du socket (protège contre les clients lents).
        self.socket_timeout_s = _env_int("CLASSIFIER_SOCKET_TIMEOUT_S", 5, 1, 60)
        self.warmup = os.environ.get("CLASSIFIER_WARMUP", "1") != "0"


class ClientError(Exception):
    """Erreur imputable à la requête. `code` est un identifiant stable, jamais le contenu reçu."""

    def __init__(self, status: HTTPStatus, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


def validate_payload(raw: bytes, max_text_chars: int) -> Tuple[str, Optional[Dict[str, Any]]]:
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ClientError(HTTPStatus.BAD_REQUEST, "invalid_json") from None
    if not isinstance(body, dict):
        raise ClientError(HTTPStatus.BAD_REQUEST, "body_must_be_object")
    if set(body) - ALLOWED_BODY_KEYS:
        raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "unknown_field")
    text = body.get("text")
    if not isinstance(text, str):
        raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "text_must_be_string")
    if "\x00" in text:
        raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "text_invalid_characters")
    if not text.strip():
        raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "text_empty")
    if len(text) > max_text_chars:
        raise ClientError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "text_too_long")
    context = body.get("context")
    if context is not None and not isinstance(context, dict):
        raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "context_must_be_object")
    return text, context


class ClassifierService:
    """Détient l'unique instance du classificateur et sérialise les inférences."""

    def __init__(self, factory: Callable[[], Any], settings: Settings) -> None:
        self._factory = factory
        self.settings = settings
        self._clf = None
        self._lock = threading.Lock()
        self.status = "loading"
        self.error: Optional[str] = None
        self.loaded_at: Optional[float] = None
        self.load_seconds: Optional[float] = None
        self.policy_key: Optional[str] = None
        self.counters = {"requests": 0, "ok": 0, "client_error": 0, "busy": 0, "internal_error": 0}
        self._counters_lock = threading.Lock()

    def count(self, key: str) -> None:
        with self._counters_lock:
            self.counters[key] = self.counters.get(key, 0) + 1

    def load(self) -> None:
        t0 = time.perf_counter()
        try:
            clf = self._factory()
            if clf.policy.forwarding_enabled:
                raise RuntimeError("forwarding_enabled=true refusé : service en mode observation uniquement")
            _ = clf.agent  # charge le modèle et les têtes supervisées maintenant, pas à la 1re requête
            if self.settings.warmup:
                clf.classify("Message synthétique de préchauffage.")
            self._clf = clf
            self.policy_key = clf.policy_key
            self.load_seconds = round(time.perf_counter() - t0, 1)
            self.loaded_at = time.time()
            self.status = "ok"
            log.info("modèle chargé en %.1f s (stratégie %s)", self.load_seconds, self.policy_key)
        except Exception as exc:  # noqa: BLE001 - l'état d'erreur est exposé par /healthz
            self.status = "error"
            self.error = type(exc).__name__
            log.error("échec du chargement du modèle : %s", type(exc).__name__)

    def health(self) -> Tuple[HTTPStatus, Dict[str, Any]]:
        body = {
            "api_version": API_VERSION,
            "status": self.status,
            "model_loaded": self._clf is not None,
            "strategy": self.policy_key,
            "forwarding_enabled": False,
            "load_seconds": self.load_seconds,
            "busy": self._lock.locked(),
            "counters": dict(self.counters),
        }
        if self.error:
            body["error"] = self.error
        return (HTTPStatus.OK if self.status == "ok" else HTTPStatus.SERVICE_UNAVAILABLE), body

    def classify(self, text: str, context: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        if self._clf is None:
            raise ClientError(HTTPStatus.SERVICE_UNAVAILABLE, "not_ready")
        if not self._lock.acquire(timeout=self.settings.queue_wait_s):
            raise ClientError(HTTPStatus.SERVICE_UNAVAILABLE, "busy")
        try:
            try:
                result = self._clf.classify(text, context)
            except ValueError:
                # Contexte hors liste blanche, tâche inconnue, message vide… (message d'erreur non renvoyé :
                # il peut contenir la valeur reçue).
                raise ClientError(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_input") from None
        finally:
            self._lock.release()
        native = result.native or {}
        return {
            "api_version": API_VERSION,
            "decision": result.decision,
            "confidence": result.confidence,
            "requires_context": result.requires_context,
            # Toujours false : le service est réservé au mode observation.
            "forward_to_gemini": False,
            "strategy": result.strategy,
            "reasons": list(result.reasons),
            "route": native.get("route"),
            "abstain": native.get("abstain"),
            "latency_ms": result.latency_ms,
        }


def make_handler(service: ClassifierService):
    settings = service.settings

    class Handler(BaseHTTPRequestHandler):
        server_version = "housekeeper-classifier"
        sys_version = ""
        protocol_version = "HTTP/1.1"
        timeout = settings.socket_timeout_s

        # Journal d'accès sans contenu : méthode, chemin connu, statut, durée.
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send(self, status: HTTPStatus, body: Dict[str, Any]) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if self.close_connection:
                # Annonce la fermeture : sinon un client HTTP/1.1 peut réutiliser la connexion fermée.
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            path = self.path if self.path in ("/healthz", "/v1/classify") else "<other>"
            dt = (time.perf_counter() - getattr(self, "_t0", time.perf_counter())) * 1000
            if path != "/healthz" or status != HTTPStatus.OK:
                log.info("%s %s %d %.0fms", self.command, path, int(status), dt)

        def _error(self, status: HTTPStatus, code: str) -> None:
            self.close_connection = True
            self._send(status, {"api_version": API_VERSION, "error": code})

        def do_GET(self) -> None:  # noqa: N802
            self._t0 = time.perf_counter()
            if self.path == "/healthz":
                status, body = service.health()
                self._send(status, body)
            else:
                self._error(HTTPStatus.NOT_FOUND, "not_found")

        def do_POST(self) -> None:  # noqa: N802
            self._t0 = time.perf_counter()
            if self.path != "/v1/classify":
                self._error(HTTPStatus.NOT_FOUND, "not_found")
                return
            service.count("requests")
            try:
                ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                if ctype != "application/json":
                    raise ClientError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "content_type_must_be_json")
                if self.headers.get("Transfer-Encoding"):
                    raise ClientError(HTTPStatus.LENGTH_REQUIRED, "chunked_not_supported")
                length_raw = self.headers.get("Content-Length")
                if length_raw is None or not length_raw.isdigit():
                    raise ClientError(HTTPStatus.LENGTH_REQUIRED, "content_length_required")
                length = int(length_raw)
                if length > settings.max_body_bytes:
                    raise ClientError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "body_too_large")
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ClientError(HTTPStatus.BAD_REQUEST, "incomplete_body")
                text, context = validate_payload(raw, settings.max_text_chars)
                body = service.classify(text, context)
            except ClientError as err:
                service.count("busy" if err.code == "busy" else "client_error")
                self._error(err.status, err.code)
                return
            except Exception as exc:  # noqa: BLE001
                service.count("internal_error")
                log.error("erreur interne : %s", type(exc).__name__)
                self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "internal")
                return
            service.count("ok")
            self._send(HTTPStatus.OK, body)

        def do_PUT(self) -> None:  # noqa: N802
            self._t0 = time.perf_counter()
            self._error(HTTPStatus.METHOD_NOT_ALLOWED, "method_not_allowed")

        do_DELETE = do_PATCH = do_PUT

    return Handler


def build_server(service: ClassifierService) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer((service.settings.host, service.settings.port), make_handler(service))
    server.daemon_threads = True
    return server


def _default_factory():
    from .classifier import HousekeeperClassifier

    return HousekeeperClassifier()


def main() -> int:
    logging.basicConfig(
        level=logging.INFO, stream=sys.stdout, format="%(asctime)s %(levelname)s %(name)s %(message)s"
    )
    # Bibliothèques tierces : avertissements seulement (aucune ne reçoit le texte, mais par prudence).
    for noisy in ("transformers", "huggingface_hub", "urllib3", "laya", "vegaml"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    settings = Settings()
    service = ClassifierService(_default_factory, settings)
    server = build_server(service)
    log.info("écoute sur %s:%d (réseau Docker interne uniquement)", settings.host, settings.port)
    loader = threading.Thread(target=service.load, name="model-loader", daemon=True)
    loader.start()

    def _stop(signum, _frame):
        log.info("arrêt demandé (signal %d)", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
