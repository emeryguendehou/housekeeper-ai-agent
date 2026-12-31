
#!/usr/bin/env python3
"""
Housekeeper AI Agent — Orchestrateur local V1.

Coordonne :
- cleaning_admin.py auto-freeze : gel automatique des répartitions à
  variantes, 14 jours avant chaque cycle (à partir du cycle du
  24/01/2027), étape isolée : une erreur est journalisée (sortie
  d'erreur, résultat JSON, journal tg_admin_ops) et ne bloque jamais la
  suite ;
- task_generator.py : création des tâches du grand ménage.

L'ancienne chaîne de rappels (scheduler.py) n'est plus lancée depuis le
31/12/2026 (E02 story 2.9) : elle est rangée dans ancien-code/engine/.
L'orchestrateur reste : le démon attend sa réussite avant de préparer, et la
surveillance lit « Journée … traitée ».

Aucun appel à WhatsApp, Gemini ou Laya.
Aucune attribution automatique des responsables.

Par défaut : simulation sans écriture (dry-run).
Avec --apply : écrit seulement dans SQLite.

Exemples :
    python3 engine/orchestrator.py run-once
    python3 engine/orchestrator.py run-once --on 2026-12-20
    python3 engine/orchestrator.py run-once --on 2026-12-20 --apply

    python3 engine/orchestrator.py \
        --db /tmp/housekeeper_test.sqlite \
        run-once --on 2026-12-20 --apply
"""

import argparse
import json
import subprocess
import sys

from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

# Grille du grand ménage : source unique cleaning_rules.py
from cleaning_rules import (
    CLEANING_ANCHOR,
    CLEANING_INTERVAL_DAYS,
)
from cleaning_variants import VARIANTS_START

import regles_foyer  # noqa: E402
import tours_lecture


ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"

DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"

ADMIN = ENGINE / "cleaning_admin.py"
GENERATOR = ENGINE / "task_generator.py"

TZ = ZoneInfo("Europe/Paris")


def is_cleaning_sunday(day, grille=None):
    """Vérifie si une date est un dimanche de grand ménage. grille : (ancre,
    rythme) des règles du foyer ; sans elle, ceux du code."""

    ancre, rythme = grille or (CLEANING_ANCHOR, CLEANING_INTERVAL_DAYS)

    if day < ancre:
        return False

    if day.weekday() != 6:
        return False

    elapsed = (day - ancre).days

    return elapsed % rythme == 0


def current_cleaning_week(day, grille=None):
    """
    Détermine si la date appartient à une semaine
    de grand ménage : dimanche -> samedi.

    Retourne le dimanche du cycle, ou None.
    """

    days_since_sunday = (day.weekday() + 1) % 7

    sunday = day - timedelta(days=days_since_sunday)

    if is_cleaning_sunday(sunday, grille):
        return sunday

    return None


def verify_environment(db_path):
    """Contrôles préalables sans modifier les données."""

    if not db_path.is_file():
        raise FileNotFoundError(
            f"Base SQLite introuvable : {db_path}"
        )

    for path in (GENERATOR,):
        if not path.is_file():
            raise FileNotFoundError(
                f"Composant manquant : {path}"
            )


def execute_component(command):
    """
    Exécute un module local et récupère sa sortie JSON.

    Aucun shell n'est utilisé.
    Si une étape échoue, l'orchestration s'arrête.
    """

    result = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )

    if result.returncode != 0:
        details = result.stderr.strip()

        # Ne pas afficher des secrets ou contenus familiaux.
        # Les modules appelés ne doivent pas en produire.
        raise RuntimeError(
            f"Échec du composant "
            f"{Path(command[1]).name} "
            f"(code {result.returncode}). "
            f"Voir les diagnostics du composant."
        )

    try:
        return json.loads(result.stdout)

    except json.JSONDecodeError as exc:
        raise RuntimeError(
            "Le composant n'a pas retourné "
            "une réponse JSON valide."
        ) from exc


def generator_command(db_path, sunday, apply):
    """Construit la commande du générateur."""

    command = [
        sys.executable,
        str(GENERATOR),
        "--db",
        str(db_path),
        "cleaning",
        "--sunday",
        sunday.isoformat(),
    ]

    if apply:
        command.append("--apply")

    return command


def variants_freeze_step(db_path, day, apply):
    """
    Gel automatique des répartitions à variantes (14 jours avant le
    cycle). Étape isolée : n'élève jamais d'exception, ne modifie pas
    le code de sortie, ne retarde pas le générateur. Avant le 10/01/2027
    (14 jours avant le premier cycle à variantes, le 24/01) elle ne
    lance rien. Résultat dans le JSON ; erreur ou refus aussi sur la
    sortie d'erreur.
    """

    if day < VARIANTS_START - timedelta(days=CLEANING_INTERVAL_DAYS):
        return {"status": "not_due"}

    try:
        if not ADMIN.is_file():
            raise FileNotFoundError("cleaning_admin.py introuvable")

        command = [
            sys.executable,
            str(ADMIN),
            "--db",
            str(db_path),
            "auto-freeze",
            "--on",
            day.isoformat(),
        ]

        if apply:
            command.append("--apply")

        completed = subprocess.run(
            command,
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

        if completed.returncode != 0:
            raise RuntimeError(
                f"code de sortie {completed.returncode}"
            )

        outcome = json.loads(completed.stdout)

        if not isinstance(outcome, dict):
            raise ValueError("réponse inattendue")

    except Exception as exc:  # filet : jamais bloquante
        message = f"{type(exc).__name__}: {exc}"

        print(
            f"Gel automatique des variantes en erreur ({message}).",
            file=sys.stderr,
        )

        return {"status": "error", "message": message}

    if outcome.get("status") in ("refused", "skipped"):
        print(
            "Gel automatique des variantes non effectué : "
            f"{outcome.get('message')}",
            file=sys.stderr,
        )

    return outcome


def run_once(db_path, day, apply):
    """
    1. Détermine la semaine de ménage.
    2. Fige les répartitions à variantes à moins de 14 jours (isolé).
    3. Génère les tâches si nécessaire.
    4. Affiche le bilan JSON.
    """

    verify_environment(db_path)

    # Après la bascule des tours, le nouveau moteur fige et crée les tours :
    # ni gel des variantes ni génération ici. Journalisé, sans erreur.
    bascule = tours_lecture.bascule_faite_pour(db_path)

    # La grille des règles du foyer (fonction regles_source_unique) ne sert
    # qu'après la bascule : avant elle, le générateur garde celle du code.
    sunday = current_cleaning_week(
        day, regles_foyer.ancre_et_rythme(db_path, day) if bascule else None,
    )

    if bascule:
        print(
            "Bascule des tours faite : gel et génération du grand ménage "
            "laissés au nouveau moteur.",
            file=sys.stderr,
        )

        variants_result = {
            "status": "skipped",
            "message": "bascule des tours faite",
        }

    else:
        variants_result = variants_freeze_step(db_path, day, apply)

    generator_result = None

    if bascule and sunday is not None:
        generator_result = {
            "status": "skipped",
            "message": "bascule des tours faite",
        }

    elif sunday is not None:

        generator_result = execute_component(
            generator_command(
                db_path,
                sunday,
                apply,
            )
        )

    result = {
        "day": day.isoformat(),
        "cleaning_week": sunday is not None,
        "cleaning_sunday": (
            sunday.isoformat()
            if sunday is not None
            else None
        ),
        "mode": (
            "apply" if apply else "dry-run"
        ),
        "variants_freeze": variants_result,
        "generator": generator_result,
        "whatsapp_enabled": False,
        "gemini_enabled": False,
        "messages_sent": 0,
    }

    print(
        json.dumps(
            result,
            ensure_ascii=False,
            indent=2,
        )
    )

    return result


def main():
    parser = argparse.ArgumentParser(
        description=(
            "Housekeeper — orchestration locale "
            "du générateur"
        )
    )

    parser.add_argument(
        "--db",
        type=Path,
        default=DEFAULT_DB,
        help="Chemin de la base SQLite",
    )

    subparsers = parser.add_subparsers(
        dest="command",
        required=True,
    )

    run_parser = subparsers.add_parser(
        "run-once",
        help="Traiter une journée",
    )

    run_parser.add_argument(
        "--on",
        type=date.fromisoformat,
        default=None,
        help="Date au format YYYY-MM-DD",
    )

    run_parser.add_argument(
        "--apply",
        action="store_true",
        help=(
            "Créer réellement les tâches et "
            "les écritures dans SQLite"
        ),
    )

    args = parser.parse_args()

    day = (
        args.on
        if args.on is not None
        else datetime.now(TZ).date()
    )

    db_path = args.db.expanduser().resolve()

    try:
        run_once(
            db_path,
            day,
            args.apply,
        )

    except (
        FileNotFoundError,
        RuntimeError,
        subprocess.TimeoutExpired,
    ) as exc:
        parser.exit(
            1,
            f"Erreur : {exc}\n",
        )


if __name__ == "__main__":
    main()
