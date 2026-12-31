#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration de la mémoire des décisions
(phase 6c, F6, plan docs/architecture/phase6c-f6-decisions.md).

Le registre des décisions du foyer (règles permanentes, exceptions
temporaires, engagements) est tenu par l'agent (app/src/decisions.js). Ce
fichier possède les tables, leur migration et l'administration :

  migrate   crée les 3 tables et 3 index (additif, idempotent). Aperçu par
            défaut ; --apply écrit. Rejouée : « Migration déjà appliquée. »
            Table existante avec des colonnes ou des index inattendus :
            refus, aucune modification. Préalable : obligations_admin.py
            migrate --apply.
  status    lecture seule : totaux par type et par état, propositions en
            attente, règles en vigueur sans effet automatique. Jamais le
            résumé d'une décision privée.
  revoke    met fin à une décision, quelle qu'elle soit (décision_revoke).
  restore   rétablit une décision révoquée ou retirée par erreur, si aucune
            décision en vigueur ne la contredit (decision_restore).
  revert    annule une opération decision_revoke ou decision_restore ; refuse
            si la ligne a changé depuis.

Écritures (revoke, restore, revert) : même mécanique qu'obligations_admin.py
(admin_ops.py) — aperçu par défaut, --apply exige --confirm, --operation-key
et --reason, journal ob_admin_ops et ob_admin_changes. Le journal ne contient
JAMAIS le texte d'une décision : seuls l'identifiant et les colonnes d'état
(statut, fin, auteur de la fin, mise à jour) sont gardés avant et après.
Chaque transition est aussi ajoutée à hk_decision_log, sans texte. Aucune
commande de suppression : rien n'est supprimé. Aucun envoi WhatsApp.

`obligations_admin.py revert` refuse ces opérations (« Journal inattendu ») :
chaque fichier annule ses propres opérations.

Les états d'une décision sont CALCULÉS à la lecture (effective_state), jamais
écrits par une tâche planifiée. La configuration vit dans config/decisions.json
(validée ici et par app/src/decisions.js, parité vérifiée par
tests/fixtures/decisions_cases.json).

Exemples :
  python3 engine/decisions_admin.py migrate
  python3 engine/decisions_admin.py status
  python3 engine/decisions_admin.py revoke --id 3
"""

import argparse
import json
import sys

from datetime import date, datetime, timedelta, timezone
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402
import foyer  # noqa: E402
from admin_ops import (  # noqa: E402
    Journal,
    Refusal,
    check_tables,
    connect_read,
    connect_write,
    execute,
    find_op,
    mark_reverted,
    op_changes,
    print_result,
    row_dict,
    table_exists,
    today_paris,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
DEFAULT_CONFIG = ROOT / "config" / "decisions.json"

HINT = "decisions_admin.py migrate --apply"
PREREQUISITE_HINT = "obligations_admin.py migrate --apply"
PREREQUISITE_TABLES = ("ob_admin_ops", "ob_admin_changes", "members")

KINDS = ("rule", "exception", "commitment")
STATUSES = ("proposed", "active", "rejected", "withdrawn", "revoked")
SWITCHES = ("decisions.notes", "decisions.rules")
DECISION_OPERATIONS = ("decision_revoke", "decision_restore")

# Colonnes d'état seules journalisées avant/après (jamais le texte).
STATE_COLUMNS = (
    "id", "status", "ended_at", "ended_by_member_id", "updated_at", "expires_at",
)


# ============================================================
# SCHÉMA (SQL du plan §3.1, tables additives)
# ============================================================

SCHEMA = {
    "hk_decisions": """
        CREATE TABLE IF NOT EXISTS hk_decisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          decision_key TEXT NOT NULL UNIQUE CHECK(decision_key GLOB 'dec:*'),
          kind TEXT NOT NULL CHECK(kind IN ('rule','exception','commitment')),
          subject TEXT NOT NULL CHECK(subject GLOB '[a-z]*' AND subject NOT GLOB '*[^a-z_]*'),
          members_json TEXT NOT NULL,
          weekday INTEGER CHECK(weekday IS NULL OR weekday BETWEEN 0 AND 6),
          summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 300),
          valid_from TEXT NOT NULL CHECK(valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
          valid_to TEXT CHECK(valid_to IS NULL OR
            (valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND valid_to >= valid_from)),
          visibility TEXT NOT NULL CHECK(visibility IN ('private','household')),
          owner_member_id INTEGER NOT NULL REFERENCES members(id),
          status TEXT NOT NULL CHECK(status IN ('proposed','active','rejected','withdrawn','revoked')),
          approval_mode TEXT NOT NULL CHECK(approval_mode IN ('none','others','admin','affected')),
          required_json TEXT NOT NULL,
          expires_at TEXT,
          revokes_id INTEGER REFERENCES hk_decisions(id),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          ended_at TEXT,
          ended_by_member_id INTEGER REFERENCES members(id),
          CHECK(kind != 'rule' OR visibility = 'household'),
          CHECK(kind = 'rule' OR approval_mode = 'none'),
          CHECK(kind != 'exception' OR valid_to IS NOT NULL),
          CHECK(kind = 'rule' OR revokes_id IS NULL),
          CHECK(status != 'proposed' OR expires_at IS NOT NULL),
          CHECK((source = 'admin') = (operation_key IS NOT NULL)))
    """,
    "hk_decision_votes": """
        CREATE TABLE IF NOT EXISTS hk_decision_votes (
          decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
          member_id INTEGER NOT NULL REFERENCES members(id),
          vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
          source TEXT NOT NULL CHECK(source IN ('private','group')),
          source_ref TEXT,
          voted_at TEXT NOT NULL,
          PRIMARY KEY (decision_id, member_id))
    """,
    "hk_decision_log": """
        CREATE TABLE IF NOT EXISTS hk_decision_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
          event TEXT NOT NULL CHECK(event IN
            ('created','accepted','refused','activated','rejected','withdrawn','revoked','restored')),
          actor_member_id INTEGER REFERENCES members(id),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          happened_at TEXT NOT NULL)
    """,
}

# name -> (table, SQL, unique, partial, colonnes)
INDEXES = {
    "hk_decisions_scope": (
        "hk_decisions",
        """
        CREATE INDEX IF NOT EXISTS hk_decisions_scope
          ON hk_decisions(visibility, status, subject, valid_from)
        """,
        False, False, ["visibility", "status", "subject", "valid_from"],
    ),
    "hk_decisions_owner": (
        "hk_decisions",
        """
        CREATE INDEX IF NOT EXISTS hk_decisions_owner
          ON hk_decisions(owner_member_id, id)
        """,
        False, False, ["owner_member_id", "id"],
    ),
    "hk_decision_log_decision": (
        "hk_decision_log",
        """
        CREATE INDEX IF NOT EXISTS hk_decision_log_decision
          ON hk_decision_log(decision_id, id)
        """,
        False, False, ["decision_id", "id"],
    ),
}

EXPECTED_COLUMNS = {
    "hk_decisions": [
        "id", "decision_key", "kind", "subject", "members_json", "weekday",
        "summary", "valid_from", "valid_to", "visibility", "owner_member_id",
        "status", "approval_mode", "required_json", "expires_at", "revokes_id",
        "source", "source_ref", "operation_key", "created_at", "updated_at",
        "ended_at", "ended_by_member_id",
    ],
    "hk_decision_votes": [
        "decision_id", "member_id", "vote", "source", "source_ref", "voted_at",
    ],
    "hk_decision_log": [
        "id", "decision_id", "event", "actor_member_id", "source", "source_ref",
        "operation_key", "happened_at",
    ],
}


def index_problems(db):
    """(manquants, différents) pour les index des tables existantes."""

    missing = []
    wrong = []

    for name, (table, _sql, unique, partial, columns) in INDEXES.items():
        if not table_exists(db, table):
            continue

        found = None

        for row in db.execute(f"PRAGMA index_list({table})"):
            if row[1] == name:
                found = row

        if found is None:
            missing.append(name)
            continue

        indexed = [r[2] for r in db.execute(f"PRAGMA index_info({name})")]

        if (
            indexed != columns
            or bool(found[2]) != unique
            or bool(found[4]) != partial
        ):
            wrong.append(name)

    return missing, wrong


def require_prerequisites(db):
    absent = [name for name in PREREQUISITE_TABLES if not table_exists(db, name)]

    if absent:
        raise Refusal(
            "Tables préalables absentes (" + ", ".join(absent)
            + f") : exécuter d'abord {PREREQUISITE_HINT}."
        )


def check_schema(db, require):
    """Schéma des décisions (colonnes et index exacts). Retourne les tables
    absentes ; avec require=True, toute absence est un refus."""

    require_prerequisites(db)
    missing = check_tables(db, EXPECTED_COLUMNS, require, HINT)
    absent, wrong = index_problems(db)

    if wrong:
        raise Refusal(
            "Index existant avec une définition inattendue ("
            + ", ".join(wrong) + "). Aucune modification."
        )

    if require and absent:
        raise Refusal(
            "Index absent (" + ", ".join(absent) + f") : exécuter d'abord {HINT}."
        )

    return missing


JOURNAL = Journal("ob_admin_ops", "ob_admin_changes", check_schema)


# ============================================================
# CONFIGURATION (jumelle de app/src/decisions.js)
# ============================================================

class DecisionsConfigError(ValueError):
    """Configuration des décisions invalide (message en français)."""


# Valeurs du code quand le fichier est illisible ou invalide : exceptions et
# engagements restent possibles avec ces limites, les règles sont fermées.
DEFAULTS = {
    "admin_member": "Alex",
    "rule_approval": "others",
    # Façon de changer une règle avec rule_id (fonction regles_adoptees, app/src/reglesAdoptees.js).
    "rule_change_way": "others",
    "rule_channel": "group",
    "rule_revocation": "same_as_creation",
    "proposal_expiry_hours": 72,
    "exception_max_days": 31,
    "commitment_max_days": 31,
    "backdate_max_days": 7,
    "max_active_per_member": 20,
    "list_max_results": 20,
    "context_max_chars": 2000,
    "recording": "direct",
    "exception_for": "self",
    "message_effect": "none",
    "rule_turn_effect": "information",
    "shutters_exception": "note_only",
    "retention_months": 12,
    "vote_change": "final",
    "effects": [],
}

CHOICES = {
    "rule_approval": ("others", "admin", "affected"),
    "rule_change_way": ("others", "admin", "advice", "majority"),
    "rule_channel": ("group", "any"),
    "rule_revocation": ("same_as_creation", "owner", "admin"),
    # Une seule valeur codée dans cette version : un autre choix demande un
    # développement, le fichier le refuse.
    "recording": ("direct",),
    "exception_for": ("self",),
    "message_effect": ("none",),
    "rule_turn_effect": ("information",),
    "shutters_exception": ("note_only",),
    "vote_change": ("final",),
}

INT_RANGES = {
    "proposal_expiry_hours": (1, 720),
    "exception_max_days": (1, 366),
    "commitment_max_days": (1, 366),
    "backdate_max_days": (0, 31),
    "max_active_per_member": (1, 200),
    "list_max_results": (1, 50),
    "context_max_chars": (200, 10000),
    "retention_months": (1, 120),
}


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def validate_config(config):
    """Configuration complète (valeurs absentes = valeurs du code), ou
    DecisionsConfigError. Toute clé inconnue (hors préfixe _) est refusée."""

    if not isinstance(config, dict):
        raise DecisionsConfigError("decisions.json doit être un objet.")

    unknown = [k for k in config if not k.startswith("_") and k not in DEFAULTS]

    if unknown:
        raise DecisionsConfigError("Clé inconnue : " + ", ".join(sorted(unknown)) + ".")

    merged = dict(DEFAULTS)
    merged.update({k: v for k, v in config.items() if not k.startswith("_")})

    for key, allowed in CHOICES.items():
        if merged[key] not in allowed:
            raise DecisionsConfigError(
                f"{key} : valeur non prise en charge ({', '.join(allowed)} attendu)."
            )

    for key, (low, high) in INT_RANGES.items():
        value = merged[key]

        if not _is_int(value) or not low <= value <= high:
            raise DecisionsConfigError(
                f"{key} : entier de {low} à {high} attendu."
            )

    admin = merged["admin_member"]

    if not isinstance(admin, str) or not admin.strip():
        raise DecisionsConfigError("admin_member : prénom attendu.")

    if merged["effects"] != []:
        raise DecisionsConfigError(
            "effects : liste vide attendue (aucun effet automatique en F6)."
        )

    return merged


def load_config(path=None):
    path = Path(path) if path else DEFAULT_CONFIG

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise DecisionsConfigError(f"Configuration introuvable : {path}") from exc
    except json.JSONDecodeError as exc:
        raise DecisionsConfigError(f"Configuration illisible ({path}) : {exc}") from exc

    return validate_config(raw)


def config_or_default(path=None, db=None):
    """(configuration, rules_available). Illisible ou invalide : valeurs du
    code et règles indisponibles (fermé)."""

    try:
        config, lisible = load_config(path), True
    except DecisionsConfigError:
        config, lisible = dict(DEFAULTS), False

    # La personne qui administre, écrite en base (fo_foyer), l'emporte.
    config["admin_member"] = foyer.administratrice(db, config["admin_member"])

    return config, lisible


# ============================================================
# ÉTATS CALCULÉS ET ACCORDS (jumeaux de app/src/decisions.js)
# ============================================================

def parse_instant(value):
    stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))

    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)

    return stamp.astimezone(timezone.utc)


def iso_utc(value):
    """Instant ISO UTC au format de JavaScript (AAAA-MM-JJTHH:MM:SS.mmmZ)."""

    stamp = parse_instant(value)

    return stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{stamp.microsecond // 1000:03d}Z"


def effective_state(row, today, now):
    """État d'une décision à la date `today` (AAAA-MM-JJ, heure de Paris) et à
    l'instant `now` : in_force, upcoming, pending, expired, ended, rejected,
    withdrawn, revoked. Fonction pure, jamais écrite en base."""

    status = row["status"]

    if status == "proposed":
        expires = row.get("expires_at")

        if expires is None or parse_instant(now) >= parse_instant(expires):
            return "expired"

        return "pending"

    if status == "active":
        # Un retrait approuvé a produit son effet : il ne reste pas « en vigueur ».
        if row.get("revokes_id") is not None:
            return "ended"

        if row.get("valid_to") is not None and today > row["valid_to"]:
            return "ended"

        if today < row["valid_from"]:
            return "upcoming"

        return "in_force"

    if status in ("rejected", "withdrawn", "revoked"):
        return status

    raise ValueError(f"Statut inconnu : {status!r}")


def required_approvers(mode, declarer_id, designated_ids, members, admin_member):
    """Identifiants des membres dont l'accord est requis (None : impossible,
    par exemple l'administrateur n'est pas un membre actif). `members` :
    liste de {id, name} des membres actifs, dans l'ordre des identifiants."""

    ids = sorted(m["id"] for m in members)

    if mode == "others":
        return [i for i in ids if i != declarer_id]

    if mode == "admin":
        admin = next((m["id"] for m in members if m["name"] == admin_member), None)

        if admin is None:
            return None

        return [] if admin == declarer_id else [admin]

    if mode == "affected":
        wanted = set(designated_ids)

        return [i for i in ids if i in wanted and i != declarer_id]

    raise ValueError(f"Mode d'accord inconnu : {mode!r}")


# ============================================================
# UTILITAIRES
# ============================================================

def parse_day(value, label):
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise Refusal(f"{label} : jour AAAA-MM-JJ attendu.") from exc


def today_of(args):
    return parse_day(args.today, "--today") if args.today else today_paris()


def now_of(args):
    """Instant courant (UTC), remplaçable par --now pour les tests."""

    if getattr(args, "now", None):
        return parse_instant(args.now)

    return datetime.now(timezone.utc)


def load_rows(db):
    return [dict(row) for row in db.execute("SELECT * FROM hk_decisions ORDER BY id")]


def fetch_decision(db, decision_id):
    return row_dict(
        db.execute("SELECT * FROM hk_decisions WHERE id = ?", (decision_id,)).fetchone()
    )


def state_columns(row):
    return {name: row[name] for name in STATE_COLUMNS}


def member_names(db):
    return {row["id"]: row["name"] for row in db.execute("SELECT id, name FROM members")}


def kind_label(row):
    if row["kind"] == "rule" and row["revokes_id"] is not None:
        return "retrait_de_regle"

    return {"rule": "regle", "exception": "exception", "commitment": "engagement"}[row["kind"]]


def add_log(db, decision_id, event, now_text, operation_key):
    cursor = db.execute(
        """
        INSERT INTO hk_decision_log
          (decision_id, event, actor_member_id, source, source_ref, operation_key,
           happened_at)
        VALUES (?, ?, NULL, 'admin', NULL, ?, ?)
        """,
        (decision_id, event, operation_key, now_text),
    )

    return cursor.lastrowid


def overlaps(a, b):
    """Deux décisions se contredisent-elles (même type, même sujet, même jour
    de semaine ou sans jour) ? Règles : toujours. Exceptions et engagements :
    seulement pour la même personne et sur des dates qui se chevauchent."""

    if a["id"] == b["id"] or a["kind"] != b["kind"] or a["subject"] != b["subject"]:
        return False

    if (a["revokes_id"] is None) != (b["revokes_id"] is None):
        return False

    if a["revokes_id"] is not None and a["revokes_id"] != b["revokes_id"]:
        return False

    if (
        a["weekday"] is not None and b["weekday"] is not None
        and a["weekday"] != b["weekday"]
    ):
        return False

    if a["kind"] == "rule":
        return True

    if a["owner_member_id"] != b["owner_member_id"]:
        return False

    a_to = a["valid_to"] or "9999-12-31"
    b_to = b["valid_to"] or "9999-12-31"

    return a["valid_from"] <= b_to and b["valid_from"] <= a_to


def live_conflicts(db, row, today, now_text):
    """Décisions en vigueur, à venir ou en attente qui contredisent `row`."""

    found = []

    for other in load_rows(db):
        if other["status"] not in ("active", "proposed"):
            continue

        if effective_state(other, today, now_text) not in ("in_force", "upcoming", "pending"):
            continue

        if overlaps(row, other):
            found.append(other["id"])

    return found


# ============================================================
# MIGRATE
# ============================================================

def command_migrate(args):
    path = args.db.expanduser().resolve()
    reader = connect_read(path)

    try:
        require_prerequisites(reader)
        missing = check_tables(reader, EXPECTED_COLUMNS, False, HINT)
        absent, wrong = index_problems(reader)

        if wrong:
            raise Refusal(
                "Index existant avec une définition inattendue ("
                + ", ".join(wrong) + "). Aucune modification."
            )
    finally:
        reader.close()

    indexes_to_create = [
        name for name, (table, *_rest) in INDEXES.items()
        if table in missing or name in absent
    ]

    result = {
        "dry_run": not args.apply,
        "tables_present": [n for n in SCHEMA if n not in missing],
        "tables_to_create": missing,
        "indexes_to_create": indexes_to_create,
        "messages_sent": 0,
    }

    if not args.apply or not (missing or indexes_to_create):
        if args.apply:
            result["message"] = "Migration déjà appliquée."

        return result

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            require_prerequisites(db)
            check_tables(db, EXPECTED_COLUMNS, False, HINT)

            for sql in SCHEMA.values():
                db.execute(sql)

            for _table, sql, *_rest in INDEXES.values():
                db.execute(sql)

            check_schema(db, True)
            db.execute("COMMIT")

        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    result["created"] = missing
    result["indexes_created"] = indexes_to_create

    return result


# ============================================================
# STATUS (lecture seule)
# ============================================================

def command_status(args):
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        if not table_exists(db, "hk_decisions"):
            return {
                "table_presente": False,
                "message": "Tables absentes : lance d'abord "
                           "decisions_admin.py migrate --apply "
                           "(sur une copie pour un essai).",
                "messages_sent": 0,
            }

        check_schema(db, True)

        config, rules_ok = config_or_default(args.config, db)
        today = today_of(args).isoformat()
        now_text = iso_utc(now_of(args))
        names = member_names(db)
        rows = load_rows(db)
        votes = {}

        for vote in db.execute("SELECT decision_id, member_id, vote FROM hk_decision_votes"):
            votes.setdefault(vote["decision_id"], {})[vote["member_id"]] = vote["vote"]

        switches = fonctions.load_switches(db)

        by_kind = {}
        by_state = {}
        pending = []
        rules_without_effect = []
        listing = []
        purge_limit = (
            datetime.fromisoformat(today) - timedelta(days=30 * config["retention_months"])
        ).date().isoformat()
        to_purge = 0

        for row in rows:
            state = effective_state(row, today, now_text)
            by_kind[row["kind"]] = by_kind.get(row["kind"], 0) + 1
            by_state[state] = by_state.get(state, 0) + 1

            entry = {
                "id": row["id"],
                "type": kind_label(row),
                "sujet": row["subject"],
                "du": row["valid_from"],
                "au": row["valid_to"],
                "etat": state,
                "auteur": names.get(row["owner_member_id"]),
                "visibilite": row["visibility"],
            }

            # Jamais le résumé d'une décision privée.
            if row["visibility"] == "household":
                entry["resume"] = row["summary"]

            listing.append(entry)

            if state == "pending":
                have = votes.get(row["id"], {})
                required = json.loads(row["required_json"])
                pending.append({
                    "id": row["id"],
                    "auteur": names.get(row["owner_member_id"]),
                    "sujet": row["subject"],
                    "expire_le": row["expires_at"],
                    "accords_manquants": [
                        names.get(i) for i in required if have.get(i) != "accept"
                    ],
                })

            if row["kind"] == "rule" and row["revokes_id"] is None and state == "in_force":
                rules_without_effect.append({
                    "id": row["id"],
                    "sujet": row["subject"],
                    "jour_de_semaine": row["weekday"],
                    "message": "règle en vigueur sans effet automatique",
                })

            ended = row["ended_at"] or (
                row["valid_to"] if state == "ended" else None
            )

            if state in ("ended", "rejected", "withdrawn", "revoked", "expired") and (
                (ended or row["expires_at"] or row["valid_to"] or "9999")[:10] < purge_limit
            ):
                to_purge += 1

        return {
            "table_presente": True,
            "jour": today,
            "interrupteurs": {name: switches.get(name, False) for name in SWITCHES},
            "configuration": {
                "lisible": rules_ok,
                "rule_approval": config["rule_approval"],
                "rule_channel": config["rule_channel"],
                "proposal_expiry_hours": config["proposal_expiry_hours"],
                "retention_months": config["retention_months"],
            },
            "total": len(rows),
            "par_type": by_kind,
            "par_etat": by_state,
            "propositions_en_attente": pending,
            "regles_en_vigueur_sans_effet_automatique": rules_without_effect,
            "a_purger_apres_conservation": to_purge,
            "decisions": listing[-100:],
            "messages_sent": 0,
        }

    finally:
        db.close()


# ============================================================
# REVOKE et RESTORE
# ============================================================

def add_write_options(parser, operation_key=True):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)

    if operation_key:
        parser.add_argument("--operation-key", default=None)


def preview_of(row, names, before, after, **extra):
    preview = {
        "id": row["id"],
        "type": kind_label(row),
        "sujet": row["subject"],
        "auteur": names.get(row["owner_member_id"]),
        "du": row["valid_from"],
        "au": row["valid_to"],
        "avant": before,
        "apres": after,
        "nothing_to_do": False,
    }

    # Jamais le résumé d'une décision privée.
    if row["visibility"] == "household":
        preview["resume"] = row["summary"]

    preview.update(extra)

    return preview


def command_revoke(args):
    decision_id = args.id
    payload = {"id": decision_id}
    stamp = iso_utc(now_of(args))

    def inspect(db):
        check_schema(db, True)
        row = fetch_decision(db, decision_id)

        if row is None:
            raise Refusal(f"Décision introuvable : {decision_id}.")

        if row["status"] not in ("active", "proposed"):
            raise Refusal(
                f"La décision {decision_id} est déjà terminée ({row['status']})."
            )

        target = "withdrawn" if row["status"] == "proposed" else "revoked"
        names = member_names(db)
        state = {"row": state_columns(row)}

        return state, preview_of(
            row, names, row["status"], target, _row=row, _target=target
        )

    def mutate(db, preview, now, op_key):
        row = preview["_row"]
        target = preview["_target"]
        before = state_columns(row)
        result = db.execute(
            """
            UPDATE hk_decisions
            SET status = ?, ended_at = ?, ended_by_member_id = NULL, updated_at = ?
            WHERE id = ? AND status = ?
            """,
            (target, stamp, stamp, row["id"], row["status"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de la décision.")

        add_log(db, row["id"], target, stamp, op_key)
        after = state_columns(fetch_decision(db, row["id"]))

        return [("hk_decisions", str(row["id"]), before, after)]

    return execute(
        args, JOURNAL, "decision_revoke", args.operation_key, payload, inspect, mutate,
    )


def command_restore(args):
    decision_id = args.id
    payload = {"id": decision_id}
    now = now_of(args)
    stamp = iso_utc(now)
    today = today_of(args).isoformat()

    def inspect(db):
        check_schema(db, True)
        row = fetch_decision(db, decision_id)

        if row is None:
            raise Refusal(f"Décision introuvable : {decision_id}.")

        if row["status"] not in ("revoked", "withdrawn"):
            raise Refusal(
                f"La décision {decision_id} n'est ni révoquée ni retirée "
                f"({row['status']}) : rien à rétablir."
            )

        target = "active" if row["status"] == "revoked" else "proposed"
        config, _ok = config_or_default(args.config, db)
        expires = row["expires_at"]

        if target == "proposed":
            expires = iso_utc(now + timedelta(hours=config["proposal_expiry_hours"]))
        elif row["valid_to"] is not None and today > row["valid_to"]:
            raise Refusal(
                f"La décision {decision_id} serait déjà terminée par sa date de fin "
                f"({row['valid_to']}) : rien à rétablir."
            )

        if row["revokes_id"] is not None:
            parent = fetch_decision(db, row["revokes_id"])

            if parent is None or parent["status"] != "active":
                raise Refusal(
                    f"La règle visée par ce retrait (décision {row['revokes_id']}) "
                    "n'est plus en vigueur : rien à rétablir."
                )

        candidate = dict(row, status=target, expires_at=expires)
        conflicts = live_conflicts(db, candidate, today, stamp)

        if conflicts:
            raise Refusal(
                "Rétablissement refusé : une décision en vigueur la contredit ("
                + ", ".join(str(i) for i in conflicts) + ")."
            )

        names = member_names(db)
        state = {"row": state_columns(row), "conflits": conflicts}

        return state, preview_of(
            row, names, row["status"], target, _row=row, _target=target,
            _expires=expires,
        )

    def mutate(db, preview, now_admin, op_key):
        row = preview["_row"]
        target = preview["_target"]
        before = state_columns(row)
        result = db.execute(
            """
            UPDATE hk_decisions
            SET status = ?, ended_at = NULL, ended_by_member_id = NULL,
                updated_at = ?, expires_at = ?
            WHERE id = ? AND status = ?
            """,
            (target, stamp, preview["_expires"], row["id"], row["status"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de la décision.")

        add_log(db, row["id"], "restored", stamp, op_key)
        after = state_columns(fetch_decision(db, row["id"]))

        return [("hk_decisions", str(row["id"]), before, after)]

    return execute(
        args, JOURNAL, "decision_restore", args.operation_key, payload, inspect, mutate,
    )


# ============================================================
# REVERT
# ============================================================

def command_revert(args):
    target_key = args.operation_key
    revert_key = f"revert:{target_key}"
    now = now_of(args)
    stamp = iso_utc(now)
    today = today_of(args).isoformat()

    def inspect(db):
        check_schema(db, True)
        op = find_op(db, JOURNAL, target_key)

        if op is None:
            raise Refusal(f"Opération inconnue : {target_key}")

        if op["reverted_by"] is not None:
            raise Refusal(f"Opération déjà annulée par {op['reverted_by']}.")

        if op["kind"] == "revert":
            raise Refusal("Une annulation ne s'annule pas.")

        if op["kind"] not in DECISION_OPERATIONS:
            raise Refusal(
                "Ce n'est pas une opération de décisions : "
                "utiliser obligations_admin.py revert."
            )

        changes = []
        current_rows = []
        evolved = []

        for change in op_changes(db, JOURNAL, target_key):
            if change["table_name"] != "hk_decisions":
                raise Refusal(f"Journal inattendu : {change['table_name']}.")

            before = json.loads(change["before_json"])
            after = json.loads(change["after_json"])
            row = fetch_decision(db, int(change["row_key"]))
            current = None if row is None else state_columns(row)
            current_rows.append(current)

            if current != after:
                evolved.append(f"hk_decisions {change['row_key']}")

            changes.append((int(change["row_key"]), before, after, row))

        if evolved:
            raise Refusal(
                "L'état a évolué depuis l'opération, annulation refusée : "
                + ", ".join(evolved)
            )

        for decision_id, before, after, row in changes:
            # Annuler un retrait remet la décision en vigueur : elle ne doit
            # contredire aucune décision en vigueur entre-temps.
            if before["status"] in ("active", "proposed"):
                if (
                    before["status"] == "active" and row["valid_to"] is not None
                    and today > row["valid_to"]
                ):
                    raise Refusal(
                        f"La décision {decision_id} serait déjà terminée par sa date "
                        "de fin : annulation refusée."
                    )

                candidate = dict(
                    row, status=before["status"], expires_at=before["expires_at"]
                )

                if before["status"] == "proposed":
                    candidate["expires_at"] = iso_utc(now + timedelta(hours=1))

                conflicts = live_conflicts(db, candidate, today, stamp)

                if conflicts:
                    raise Refusal(
                        "Annulation refusée : une décision en vigueur la contredit ("
                        + ", ".join(str(i) for i in conflicts) + ")."
                    )

        state = {"operation": op, "rows": current_rows}
        preview = {
            "reverts": target_key,
            "revert_key": revert_key,
            "reverted_kind": op["kind"],
            "rows_to_restore": [f"hk_decisions {c[0]}" for c in changes],
            "nothing_to_do": False,
            "_changes": changes,
        }

        return state, preview

    def mutate(db, preview, now_admin, key):
        logged = []

        for decision_id, before, after, _row in preview["_changes"]:
            result = db.execute(
                """
                UPDATE hk_decisions
                SET status = ?, ended_at = ?, ended_by_member_id = ?,
                    updated_at = ?, expires_at = ?
                WHERE id = ? AND status = ?
                """,
                (
                    before["status"], before["ended_at"], before["ended_by_member_id"],
                    stamp, before["expires_at"], decision_id, after["status"],
                ),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de la décision.")

            # Le journal des transitions est ajouté, jamais effacé.
            event = (
                "restored" if before["status"] in ("active", "proposed")
                else {"revoked": "revoked", "withdrawn": "withdrawn"}.get(
                    before["status"], "revoked"
                )
            )
            add_log(db, decision_id, event, stamp, key)
            logged.append((
                "hk_decisions", str(decision_id), after,
                state_columns(fetch_decision(db, decision_id)),
            ))

        logged.append(mark_reverted(db, JOURNAL, target_key, key))

        return logged

    return execute(
        args, JOURNAL, "revert", revert_key,
        {"reverts": target_key}, inspect, mutate,
    )


# ============================================================
# LIGNE DE COMMANDE
# ============================================================

def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument(
        "--config", type=Path, default=None,
        help="config/decisions.json par défaut",
    )
    parser.add_argument("--today", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--now", default=None, help=argparse.SUPPRESS)

    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")

    commands.add_parser("status")

    revoke = commands.add_parser(
        "revoke", help="met fin à une décision (aperçu par défaut)"
    )
    revoke.add_argument("--id", type=int, required=True)
    add_write_options(revoke)

    restore = commands.add_parser(
        "restore", help="rétablit une décision révoquée ou retirée par erreur"
    )
    restore.add_argument("--id", type=int, required=True)
    add_write_options(restore)

    revert = commands.add_parser("revert")
    revert.add_argument(
        "--operation-key", required=True,
        help="Clé de l'opération decision_* à annuler (enregistrée sous revert:<clé>)",
    )
    add_write_options(revert, operation_key=False)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "migrate": command_migrate,
        "status": command_status,
        "revoke": command_revoke,
        "restore": command_restore,
        "revert": command_revert,
    }

    print_result(parser, handlers[args.command], args, (OSError, DecisionsConfigError))


if __name__ == "__main__":
    main()
