
#!/usr/bin/env python3
"""
Housekeeper AI Agent — Exécution quotidienne autonome.

- Lance orchestrator.py une fois par jour.
- Puis, à partir de NOTIFY_PREPARE_AT (09:45 par défaut, heure de Paris),
  notification_manager.py prepare-production une fois par jour, après la
  réussite de l'orchestrateur du jour (suivi de réussite séparé).
- Puis, dans la même tentative, une troisième étape protégée (phase 6, E6) :
  obligations_admin.py prepare-obligation-messages, avec son propre suivi
  de réussite. Elle s'exécute APRÈS la préparation du grand ménage, ne la
  retarde jamais, et son échec (code de sortie, délai, exception) est
  journalisé sans arrêter le tick ni toucher au grand ménage. Sortie
  immédiate si les tables d'obligations manquent ou si l'interrupteur
  obligations.prepare est éteint.
- Enfin, une fois par jour, conversation_memory_admin.py auto-purge (P10),
  étape protégée : sans effet tant que data.purge est éteint ou que rien ne
  dépasse 365 jours.
- Relance en cas d'échec.
- Reprend après redémarrage.
- Mode lecture/simulation par défaut.
- Aucun envoi WhatsApp ni appel IA.
"""

import argparse
import os
import re
import signal
import subprocess
import sys
import threading
import logging

from datetime import datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
ORCHESTRATOR = ROOT / "engine" / "orchestrator.py"
NOTIFIER = ROOT / "engine" / "notification_manager.py"
OBLIGATIONS = ROOT / "engine" / "obligations_admin.py"
MEMORY = ROOT / "engine" / "conversation_memory_admin.py"
DB = ROOT / "data" / "housekeeper.sqlite"

TZ = ZoneInfo("Europe/Paris")

CHECK_INTERVAL = 300  # 5 minutes

DEFAULT_PREPARE_AT = "09:45"

stop_event = threading.Event()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
    stream=sys.stdout,
)

logger = logging.getLogger("housekeeper-scheduler")


def handle_shutdown(signum, frame):
    logger.info("Arrêt demandé au scheduler.")
    stop_event.set()


def env_bool(name, default=False):
    value = os.getenv(
        name,
        "true" if default else "false",
    ).strip().lower()

    if value not in ("true", "false"):
        raise ValueError(
            f"{name} doit valoir true ou false."
        )

    return value == "true"


def parse_prepare_at(value):
    """HH:MM strict (Europe/Paris)."""

    match = re.fullmatch(r"([01]\d|2[0-3]):([0-5]\d)", value or "")

    if not match:
        raise ValueError(
            "NOTIFY_PREPARE_AT doit être au format HH:MM."
        )

    return time(int(match.group(1)), int(match.group(2)))


def run_prepare(day, apply):
    """Préparation des livraisons de production du jour (aucun envoi)."""

    if not NOTIFIER.is_file():
        raise FileNotFoundError(
            "notification_manager.py introuvable."
        )

    if not DB.is_file():
        raise FileNotFoundError(
            "Base SQLite introuvable."
        )

    command = [
        sys.executable,
        str(NOTIFIER),
        "--db",
        str(DB),
        "prepare-production",
        "--on",
        day.isoformat(),
    ]

    if apply:
        command.append("--apply")

    result = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )

    if result.returncode != 0:
        # Ni texte de message ni numéro dans le journal.
        logger.error(
            "Échec de la préparation des messages pour %s (code %s).",
            day.isoformat(),
            result.returncode,
        )
        return False

    logger.info(
        "Messages du %s préparés. Mode=%s. Aucun envoi.",
        day.isoformat(),
        "apply" if apply else "dry-run",
    )

    return True


def run_obligations_prepare(day, apply):
    """Préparation des messages d'obligations du jour (aucun envoi).

    Étape protégée : n'utilise ni le résultat ni l'état de la préparation du
    grand ménage. Un délai court (60 s) évite qu'elle ne retarde le tick.
    """

    if not OBLIGATIONS.is_file():
        raise FileNotFoundError(
            "obligations_admin.py introuvable."
        )

    if not DB.is_file():
        raise FileNotFoundError(
            "Base SQLite introuvable."
        )

    command = [
        sys.executable,
        str(OBLIGATIONS),
        "--db",
        str(DB),
        "prepare-obligation-messages",
        "--on",
        day.isoformat(),
    ]

    if apply:
        command.append("--apply")

    result = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    if result.returncode != 0:
        # Ni texte de message ni numéro dans le journal.
        logger.error(
            "Échec de la préparation des messages d'obligations pour %s "
            "(code %s).",
            day.isoformat(),
            result.returncode,
        )
        return False

    logger.info(
        "Messages d'obligations du %s examinés. Mode=%s. Aucun envoi.",
        day.isoformat(),
        "apply" if apply else "dry-run",
    )

    return True


def run_purge(day, apply):
    """Purge des conversations de plus de 365 jours (P10).

    La date de coupure vient toujours de l'horloge réelle, jamais de `day`.
    """

    if not MEMORY.is_file():
        raise FileNotFoundError(
            "conversation_memory_admin.py introuvable."
        )

    if not DB.is_file():
        raise FileNotFoundError(
            "Base SQLite introuvable."
        )

    command = [sys.executable, str(MEMORY), "--db", str(DB), "auto-purge"]

    if apply:
        command.append("--apply")

    result = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    if result.returncode != 0:
        logger.error(
            "Échec de la purge des conversations pour %s (code %s).",
            day.isoformat(),
            result.returncode,
        )
        return False

    logger.info(
        "Conservation des conversations vérifiée le %s. Mode=%s.",
        day.isoformat(),
        "apply" if apply else "dry-run",
    )

    return True


def guarded(step, runner, day, apply):
    try:
        return runner(day, apply)

    except subprocess.TimeoutExpired:
        logger.error(
            "Délai dépassé (%s) pour %s.",
            step,
            day.isoformat(),
        )

    except Exception:
        logger.exception(
            "Erreur locale pendant l'étape %s.",
            step,
        )

    return False


def tick(
    now,
    state,
    apply,
    prepare_at,
    run_orch=None,
    run_prep=None,
    run_obl=None,
    run_purge=None,
):
    """
    Une itération : orchestrateur une fois par jour, puis préparation
    une fois par jour à partir de prepare_at, seulement après la
    réussite de l'orchestrateur du même jour. state :
    {"orchestrator": date|None, "prepare": date|None}.

    run_obl (étape E6) : préparation des messages d'obligations, une fois
    par jour à partir de prepare_at, après la tentative de préparation du
    grand ménage dans le même tick, avec son propre suivi
    state["obligations"]. None : étape absente (les tests existants et
    les appels sans cette étape ne changent pas). Toute erreur est
    journalisée par guarded() et isolée : le tick continue.
    """

    run_orch = run_orch or run_orchestrator
    run_prep = run_prep or run_prepare
    today = now.date()

    if state["orchestrator"] != today:
        if guarded("orchestrateur", run_orch, today, apply):
            state["orchestrator"] = today

    if (
        state["orchestrator"] == today
        and state["prepare"] != today
        and now.time() >= prepare_at
    ):
        if guarded("préparation", run_prep, today, apply):
            state["prepare"] = today

    if (
        run_obl is not None
        and state["orchestrator"] == today
        and state.get("obligations") != today
        and now.time() >= prepare_at
    ):
        try:
            done = guarded(
                "préparation des obligations", run_obl, today, apply
            )
        except Exception:  # filet : jamais d'arrêt du tick
            logger.exception(
                "Erreur imprévue dans l'étape des obligations."
            )
            done = False

        if done:
            state["obligations"] = today

    if (
        run_purge is not None
        and state.get("purge") != today
        and now.time() >= prepare_at
    ):
        if guarded("purge des conversations", run_purge, today, apply):
            state["purge"] = today

    return state


def run_orchestrator(day, apply):
    if not ORCHESTRATOR.is_file():
        raise FileNotFoundError(
            "Orchestrateur introuvable."
        )

    if not DB.is_file():
        raise FileNotFoundError(
            "Base SQLite introuvable."
        )

    command = [
        sys.executable,
        str(ORCHESTRATOR),
        "--db",
        str(DB),
        "run-once",
        "--on",
        day.isoformat(),
    ]

    if apply:
        command.append("--apply")

    result = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )

    if result.returncode != 0:
        # Ne pas journaliser de données de conversation.
        logger.error(
            "Échec de l'orchestrateur pour %s (code %s).",
            day.isoformat(),
            result.returncode,
        )
        return False

    logger.info(
        "Journée %s traitée. Mode=%s.",
        day.isoformat(),
        "apply" if apply else "dry-run",
    )

    return True


def run_loop(apply, prepare_at):
    logger.info(
        "Scheduler démarré. Mode=%s. Fuseau=%s. Préparation à %s.",
        "apply" if apply else "dry-run",
        "Europe/Paris",
        prepare_at.strftime("%H:%M"),
    )

    state = {
        "orchestrator": None, "prepare": None, "obligations": None,
        "purge": None,
    }

    while not stop_event.is_set():
        tick(
            datetime.now(TZ), state, apply, prepare_at,
            run_obl=run_obligations_prepare,
            run_purge=run_purge,
        )

        stop_event.wait(CHECK_INTERVAL)

    logger.info("Scheduler arrêté.")


def main():
    parser = argparse.ArgumentParser(
        description="Scheduler autonome Housekeeper"
    )

    parser.add_argument(
        "--once",
        action="store_true",
        help="Une seule exécution, puis arrêt.",
    )

    parser.add_argument(
        "--on",
        default=None,
        help="Date YYYY-MM-DD pour un test ponctuel.",
    )

    parser.add_argument(
        "--apply",
        action="store_true",
        help="Autorise les écritures SQLite.",
    )

    parser.add_argument(
        "--with-prepare",
        action="store_true",
        help="Avec --once : enchaîne prepare-production.",
    )

    args = parser.parse_args()

    apply = args.apply or env_bool(
        "SCHEDULER_APPLY",
        False,
    )

    prepare_at = parse_prepare_at(
        os.getenv("NOTIFY_PREPARE_AT", DEFAULT_PREPARE_AT).strip()
    )

    signal.signal(signal.SIGTERM, handle_shutdown)
    signal.signal(signal.SIGINT, handle_shutdown)

    if args.once:
        if args.on:
            from datetime import date
            day = date.fromisoformat(args.on)
        else:
            day = datetime.now(TZ).date()

        success = run_orchestrator(day, apply)

        if success and args.with_prepare:
            success = run_prepare(day, apply)

            if success:
                # Étape protégée : son échec ne change pas le code de sortie
                # de la préparation du grand ménage (journalisé seulement).
                guarded(
                    "préparation des obligations",
                    run_obligations_prepare, day, apply,
                )

        sys.exit(0 if success else 1)

    run_loop(apply, prepare_at)


if __name__ == "__main__":
    main()

