#!/usr/bin/env python3
"""
Housekeeper — clé Gemini en secret Docker (P8). Aucune sortie, aucun journal
ne contient la clé.

  etat        présence et droits, sans rien écrire
  copier      écrit secrets/gemini_api_key (dossier 700, fichier 600) à partir
              de .env ; .env n'est pas modifié (la variable reste en repli)
  retirer     retire GEMINI_API_KEY de .env, seulement si le secret contient la
              même clé ; .env d'avant copié dans backups/ (600)
  remettre    repli : remet GEMINI_API_KEY dans .env à partir du secret
  remplacer   nouvelle clé (créée par Alex) saisie sans affichage, écrite dans
              le secret ; nouvelle date de renouvellement dans
              config/gemini_key.json

Après retirer, remettre ou remplacer : l'agent ne relit la clé qu'à son
démarrage (voir docs/GUIDE-TESTS.md, lot 3).
"""

import argparse
import getpass
import hashlib
import json
import os
import re
import subprocess
import sys

from datetime import date, datetime, timedelta
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
VARIABLE = "GEMINI_API_KEY"
LINE = re.compile(r"^\s*(?:export\s+)?GEMINI_API_KEY\s*=(.*)$")
KEY_SHAPE = re.compile(r"[^\s\"'#]{20,400}")
CONTAINER = "housekeeper-ai-agent"
RENEW_DAYS = 90
WARN_DAYS = 14


class Refusal(Exception):
    pass


def paths(root):
    return root / ".env", root / "secrets" / "gemini_api_key"


def parse_value(raw):
    raw = raw.strip()

    if raw[:1] in ("\"", "'"):
        end = raw.find(raw[0], 1)

        return raw[1:end] if end > 0 else ""

    return re.split(r"\s+#", raw)[0].strip()


def env_key(env_file):
    """Clé présente dans .env (la dernière ligne l'emporte), ou None."""

    if not env_file.is_file():
        raise Refusal(".env introuvable.")

    found = None

    for line in env_file.read_text(encoding="utf-8").splitlines():
        match = LINE.match(line)

        if match:
            found = parse_value(match.group(1))

    return found or None


def secret_key(secret_file):
    try:
        return secret_file.read_text(encoding="utf-8").strip() or None
    except FileNotFoundError:
        return None


def check_shape(key):
    if not key or not KEY_SHAPE.fullmatch(key):
        raise Refusal("La valeur ne ressemble pas à une clé (vide ou mal formée).")


def mode(path):
    return oct(path.stat().st_mode & 0o777)[2:] if path.exists() else "absent"


def write_private(path, data):
    """Fichier 600. Existant : réécrit sur place (le montage Docker d'un seul
    fichier suit l'inode). Nouveau : créé directement en 600."""

    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.parent.chmod(0o700)
    handle = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)

    with os.fdopen(handle, "w", encoding="utf-8") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(data)


def replace_env(env_file, lines):
    """.env récrit d'un bloc, en 600."""

    temp = env_file.with_name(".env.tmp")
    handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)

    with os.fdopen(handle, "w", encoding="utf-8") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write("".join(line + "\n" for line in lines))

    os.replace(temp, env_file)


def backup(root, source, name):
    folder = root / "backups" / (datetime.now().strftime("%Y%m%d-%H%M%S-%f") + "-P8")
    folder.parent.mkdir(mode=0o700, exist_ok=True)
    folder.mkdir(mode=0o700)
    write_private(folder / name, source.read_text(encoding="utf-8"))

    return str((folder / name).relative_to(root))


def agent_matches(key):
    """La clé du conteneur en service est-elle la même ? True, False, ou None
    (conteneur absent ou sans la variable). Comparaison d'empreintes, rien
    n'est affiché."""

    try:
        result = subprocess.run(
            ["docker", "exec", CONTAINER, "sh", "-c",
             'printf %s "$GEMINI_API_KEY" | sha256sum'],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None

    value = result.stdout.split(" ")[0]

    if result.returncode != 0 or value == hashlib.sha256(b"").hexdigest():
        return None

    return value == hashlib.sha256(key.encode()).hexdigest()


def command_state(root, _args):
    env_file, secret_file = paths(root)
    in_env = env_key(env_file) if env_file.is_file() else None
    stored = secret_key(secret_file)

    return {
        "cle_dans_env": in_env is not None,
        "droits_env": mode(env_file),
        "secret_present": stored is not None,
        "droits_secret": mode(secret_file),
        "droits_dossier_secrets": mode(secret_file.parent),
        "identiques": None if in_env is None or stored is None else in_env == stored,
    }


def command_copy(root, args):
    env_file, secret_file = paths(root)
    key = env_key(env_file)

    if key is None:
        raise Refusal("GEMINI_API_KEY absente de .env : rien à copier.")

    check_shape(key)
    stored = secret_key(secret_file)

    if stored is not None and stored != key:
        raise Refusal(
            "Le secret existe déjà avec une autre valeur : rien n'est écrit. "
            "Utiliser remplacer pour une nouvelle clé."
        )

    if stored is None:
        write_private(secret_file, key)

    if secret_key(secret_file) != key:
        raise Refusal("Relecture différente : secret non valide.")

    result = {
        "fait": "déjà copiée" if stored else "copiée dans le secret",
        "droits_secret": mode(secret_file),
        "env_modifie": False,
    }

    if not args.no_docker:
        result["identique_a_l_agent_en_service"] = agent_matches(key)

    return result


def command_remove(root, _args):
    env_file, secret_file = paths(root)
    key = env_key(env_file)
    stored = secret_key(secret_file)

    if stored is None:
        raise Refusal("Secret absent : lancer d'abord copier. .env inchangé.")

    if key is None:
        return {"fait": "déjà retirée de .env"}

    if key != stored:
        raise Refusal("Le secret et .env ne contiennent pas la même clé. .env inchangé.")

    compose = root / "compose.yaml"

    if not compose.is_file() or "GEMINI_API_KEY_FILE" not in compose.read_text(encoding="utf-8"):
        raise Refusal("compose.yaml ne lit pas le secret. .env inchangé.")

    saved = backup(root, env_file, "env")
    replace_env(env_file, [
        line for line in env_file.read_text(encoding="utf-8").splitlines()
        if not LINE.match(line)
    ])

    if env_key(env_file) is not None:
        raise Refusal("La clé est encore dans .env.")

    return {"fait": "retirée de .env", "copie_d_avant": saved, "droits_env": mode(env_file)}


def command_restore(root, _args):
    env_file, secret_file = paths(root)
    stored = secret_key(secret_file)

    if stored is None:
        raise Refusal("Secret absent : rien à remettre.")

    if env_key(env_file) is not None:
        return {"fait": "GEMINI_API_KEY déjà présente dans .env"}

    lines = env_file.read_text(encoding="utf-8").splitlines()
    replace_env(env_file, [*lines, f"{VARIABLE}={stored}"])

    return {"fait": "remise dans .env", "droits_env": mode(env_file)}


def command_replace(root, args):
    _env_file, secret_file = paths(root)
    info_file = root / "config" / "gemini_key.json"

    if not sys.stdin.isatty():
        raise Refusal("La nouvelle clé se saisit à la main dans un terminal.")

    key = getpass.getpass("Nouvelle clé Gemini (rien ne s'affiche) : ").strip()
    check_shape(key)

    saved = backup(root, secret_file, "gemini_api_key") if secret_file.is_file() else None
    write_private(secret_file, key)

    today = date.fromisoformat(args.today) if args.today else date.today()

    try:
        info = json.loads(info_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        info = {}

    info.update(
        recorded_on=today.isoformat(),
        renew_before=(today + timedelta(days=RENEW_DAYS)).isoformat(),
        warn_days=info.get("warn_days", WARN_DAYS),
    )
    info_file.write_text(
        json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return {
        "fait": "nouvelle clé dans le secret",
        "copie_d_avant": saved,
        "a_renouveler_avant": info["renew_before"],
        "ensuite": "docker restart housekeeper-ai-agent, puis un message au bot, "
                   "puis supprimer l'ancienne clé chez Google",
    }


COMMANDS = {
    "etat": command_state,
    "copier": command_copy,
    "retirer": command_remove,
    "remettre": command_restore,
    "remplacer": command_replace,
}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Clé Gemini en secret Docker")
    parser.add_argument("commande", choices=COMMANDS)
    parser.add_argument("--root", type=Path, default=ROOT, help=argparse.SUPPRESS)
    parser.add_argument("--today", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--no-docker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)

    os.umask(0o077)

    try:
        result = COMMANDS[args.commande](args.root.resolve(), args)
    except Refusal as error:
        print(f"Erreur : {error}", file=sys.stderr)
        sys.exit(1)
    except (OSError, UnicodeDecodeError) as error:
        # Le type et le fichier seulement, jamais un contenu.
        print(f"Erreur : {type(error).__name__} sur un fichier.", file=sys.stderr)
        sys.exit(1)

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
