#!/usr/bin/env python3
"""
Housekeeper — conservation des journaux Docker sur disque, 30 jours.

Les journaux Docker sont limités en taille et disparaissent quand un
conteneur est recréé. Ce script recopie les lignes nouvelles de chaque
conteneur du projet dans logs/<service>/<AAAA-MM-JJ>.log (jour de Paris,
dossiers 700, fichiers 600), puis efface les copies de plus de 30 jours.

Tout reste sur le PC : aucun réseau, aucune écriture hors de logs/, aucune
action sur les conteneurs (docker ps et docker logs seulement).

Lancé par cron toutes les 10 minutes, et à la main juste avant toute
recréation de conteneur. Deux exécutions de suite ne dupliquent rien.
"""

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys

from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
TZ = ZoneInfo("Europe/Paris")
RETENTION_DAYS = 30

# Les lignes des dernières secondes attendent le passage suivant : elles
# peuvent ne pas être encore toutes écrites par Docker.
SETTLE_SECONDS = 5

TIMESTAMP = re.compile(rb"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z) ")
SERVICE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
ARCHIVE_NAME = re.compile(r"(\d{4}-\d\d-\d\d)\.log")

PS_FORMAT = (
    "{{.ID}}\t"
    '{{.Label "com.docker.compose.project.working_dir"}}\t'
    '{{.Label "com.docker.compose.service"}}'
)


class Failure(Exception):
    pass


def docker(arguments):
    """Sortie standard et sortie d'erreur d'une commande docker (octets)."""

    result = subprocess.run(
        ["docker", *arguments],
        capture_output=True,
        timeout=120,
        check=False,
    )

    if result.returncode != 0:
        raise Failure(f"docker {arguments[0]} : code {result.returncode}.")

    return result.stdout, result.stderr


def list_containers(run, project_dir):
    """(identifiant, service) des conteneurs compose de ce projet."""

    output, _ = run([
        "ps", "-a", "--no-trunc",
        "--filter", "label=com.docker.compose.project",
        "--format", PS_FORMAT,
    ])

    base = str(project_dir)
    found = []

    for line in output.decode("utf-8", "replace").splitlines():
        parts = line.split("\t")

        if len(parts) != 3:
            continue

        container, working_dir, service = parts

        if working_dir != base and not working_dir.startswith(base + "/"):
            continue

        if SERVICE_NAME.fullmatch(service):
            found.append((container, service))

    return found


def read_entries(run, container, since, until):
    """Lignes horodatées du conteneur, stdout et stderr remis dans l'ordre."""

    arguments = ["logs", "--timestamps", "--until", until]

    if since:
        arguments += ["--since", since]

    entries = []

    for stream in run(arguments + [container]):
        stamp = None

        for line in stream.split(b"\n"):
            if not line:
                continue

            match = TIMESTAMP.match(line)

            if match:
                stamp = match.group(1).decode()

            if stamp:
                entries.append((stamp, line))

    # Tri stable : l'ordre d'origine est gardé à horodatage égal.
    entries.sort(key=lambda entry: entry[0])

    return entries


def fresh_entries(entries, cursor):
    """
    Écarte ce qui est déjà copié. cursor : {"last": horodatage, "count": n},
    n étant le nombre de lignes déjà copiées à cet horodatage.
    """

    last = cursor.get("last", "")
    skip = cursor.get("count", 0)
    fresh = []

    for stamp, line in entries:
        if stamp < last:
            continue

        if stamp == last and skip > 0:
            skip -= 1
            continue

        fresh.append((stamp, line))

    if not fresh:
        return fresh, cursor

    newest = fresh[-1][0]
    count = sum(1 for stamp, _ in fresh if stamp == newest)

    if newest == last:
        count += cursor.get("count", 0)

    return fresh, {"last": newest, "count": count}


def paris_day(stamp):
    moment = datetime.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S")

    return moment.replace(tzinfo=timezone.utc).astimezone(TZ).date()


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)


def append(logs_dir, service, entries):
    folder = logs_dir / service
    private_dir(folder)
    days = {}

    for stamp, line in entries:
        days.setdefault(paris_day(stamp), []).append(line)

    for day, lines in sorted(days.items()):
        handle = os.open(
            folder / f"{day.isoformat()}.log",
            os.O_WRONLY | os.O_APPEND | os.O_CREAT,
            0o600,
        )

        with os.fdopen(handle, "ab") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(b"".join(line + b"\n" for line in lines))


def purge(logs_dir, today, days=RETENTION_DAYS):
    """Efface les seules copies datées de plus de `days` jours."""

    limit = today - timedelta(days=days)
    removed = 0

    for folder in sorted(logs_dir.iterdir()):
        if not folder.is_dir() or folder.is_symlink():
            continue

        for path in sorted(folder.iterdir()):
            match = ARCHIVE_NAME.fullmatch(path.name)

            if not match or not path.is_file():
                continue

            try:
                day = datetime.strptime(match.group(1), "%Y-%m-%d").date()
            except ValueError:
                continue

            if day < limit:
                path.unlink()
                removed += 1

    return removed


def load_state(path):
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (ValueError, OSError) as error:
        raise Failure(f"État illisible : {path.name}.") from error

    return state if isinstance(state, dict) else {}


def save_state(path, state):
    temp = path.with_name(path.name + ".tmp")
    handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)

    with os.fdopen(handle, "w", encoding="utf-8") as output:
        json.dump(state, output, indent=1, sort_keys=True)

    os.replace(temp, path)


def archive(logs_dir, project_dir=ROOT, run=docker, now=None,
            retention=RETENTION_DAYS):
    now = now or datetime.now(timezone.utc)
    until = (now - timedelta(seconds=SETTLE_SECONDS)).astimezone(
        timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000000000Z")

    private_dir(logs_dir)
    lock = os.open(logs_dir / ".lock", os.O_WRONLY | os.O_CREAT, 0o600)

    try:
        fcntl.flock(lock, fcntl.LOCK_EX)

        state_file = logs_dir / ".state.json"
        state = load_state(state_file)
        containers = list_containers(run, project_dir)
        copied = {}
        errors = []

        for container, service in containers:
            cursor = state.get(container, {})

            try:
                entries = read_entries(
                    run, container, cursor.get("last"), until)
                fresh, cursor = fresh_entries(entries, cursor)

                if fresh:
                    append(logs_dir, service, fresh)
                    state[container] = cursor
                    save_state(state_file, state)

            except (Failure, OSError, subprocess.TimeoutExpired):
                errors.append(f"Journaux non copiés : {service}.")
                continue

            copied[service] = copied.get(service, 0) + len(fresh)

        # Les repères des conteneurs disparus ne servent plus.
        present = {container for container, _ in containers}
        save_state(state_file, {
            key: value for key, value in state.items() if key in present
        })

        removed = purge(logs_dir, now.astimezone(TZ).date(), retention)

    finally:
        os.close(lock)

    return {"copiees": copied, "fichiers_effaces": removed, "erreurs": errors}


def main():
    parser = argparse.ArgumentParser(
        description="Conservation des journaux Docker du projet"
    )
    parser.add_argument("--logs-dir", type=Path, default=ROOT / "logs")
    parser.add_argument("--retention-days", type=int, default=RETENTION_DAYS)
    args = parser.parse_args()

    if args.retention_days < 1:
        parser.error("La conservation doit être d'au moins 1 jour.")

    os.umask(0o077)

    try:
        result = archive(
            args.logs_dir.resolve(), retention=args.retention_days)
    except (Failure, OSError, subprocess.TimeoutExpired) as error:
        print(json.dumps({"erreurs": [str(error)]}, ensure_ascii=False))
        sys.exit(1)

    print(json.dumps(result, ensure_ascii=False))
    sys.exit(1 if result["erreurs"] else 0)


if __name__ == "__main__":
    main()
