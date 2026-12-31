#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration des accords entre colocataires
(phase 6d, F7a, plan docs/architecture/phase6d-f7-f8-c2-c3.md section 3).

Les échanges de volets (remplacer quelqu'un, échanger deux jours) sont
proposés, votés et appliqués par l'agent (app/src/agreements.js), avec les
règles de vote de F6 mais leur propre table de votes. Ce fichier possède les
tables, leur migration et l'administration :

  migrate   crée les 5 tables et 3 index (additif, idempotent). Aperçu par
            défaut ; --apply écrit. Rejouée : « Migration déjà appliquée. »
            Table existante avec des colonnes ou des index inattendus :
            refus, aucune modification. Préalable : obligations_admin.py
            migrate --apply. hk_task_reassignments et hk_task_replacements
            restent vides et inutilisées tant que F7b et C3 ne sont pas
            livrés ; elles sont créées maintenant pour n'avoir qu'une seule
            migration sur la vraie base.
  status    lecture seule : demandes en attente, appliquées, échouées,
            interrupteurs. Prénoms seulement, jamais de texte ni de numéro.
  revoke    retire une demande en attente (pending -> withdrawn).
  revert    annule un échange appliqué et passe l'accord à « reverted ».
            Volets : révoque les remplacements datés (revoked_at), la
            rotation de base n'est jamais touchée. Tâches du grand ménage
            (cleaning_swap) : rend les tâches et désactive la ligne
            hk_cycle_swaps, refusé dès que l'état a bougé.
  undo      annule une opération agreement_revoke ou agreement_revert
            (celle d'un autre fichier est refusée : « Journal inattendu »).

Écritures (revoke, revert, undo) : même mécanique que decisions_admin.py
(admin_ops.py) — aperçu par défaut, --apply exige --confirm, --operation-key
et --reason ; journal ob_admin_ops et ob_admin_changes, sans texte. Chaque
transition est aussi ajoutée à hk_agreement_log. Aucune suppression. Aucun
envoi WhatsApp.

`obligations_admin.py revert` et `decisions_admin.py revert` refusent ces
opérations : chaque fichier annule les siennes.

Les états d'une demande sont CALCULÉS à la lecture (agreement_state) : une
demande en attente dont l'expiration est passée est « expired », sans tâche
planifiée. La configuration vit dans config/agreements.json (validée ici et
par app/src/agreements.js, parité vérifiée par
tests/fixtures/agreements_cases.json).

Exemples :
  python3 engine/agreements_admin.py migrate
  python3 engine/agreements_admin.py status
  python3 engine/agreements_admin.py revert --id 3
"""

import argparse
import json
import re
import sys

from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import fonctions  # noqa: E402
import foyer  # noqa: E402
import tours_lecture  # noqa: E402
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
from decisions_admin import iso_utc, parse_instant  # noqa: E402


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
DEFAULT_CONFIG = ROOT / "config" / "agreements.json"
PARIS = ZoneInfo("Europe/Paris")

HINT = "agreements_admin.py migrate --apply"
PREREQUISITE_HINT = "obligations_admin.py migrate --apply"
PREREQUISITE_TABLES = (
    "ob_admin_ops", "ob_admin_changes", "ob_calendar_overrides", "members",
    "tm_tasks",
)

KINDS = (
    "shutters_replace", "shutters_swap", "cleaning_swap",
    "cleaning_replacement", "cleaning_contest", "revert",
)
# Types construits (F7a, puis F7b et C3).
BUILT_KINDS = KINDS
STATUSES = ("pending", "applied", "rejected", "withdrawn", "failed", "reverted")
APPROVAL_MODES = ("counterparty", "others", "admin", "responsible", "witness")
CODED_APPROVALS = ("counterparty", "others", "admin")
SWITCHES = (
    "agreements", "agreements.shutters", "agreements.group",
    "agreements.cleaning", "cleaning.replacement", "cleaning.contest",
)
AGREEMENT_OPERATIONS = ("agreement_revoke", "agreement_revert")
SHUTTERS = "shutters"

# Colonnes d'état seules journalisées avant/après (jamais de texte).
STATE_COLUMNS = (
    "id", "status", "applied_ref", "failure_reason", "updated_at", "ended_at",
)
OVERRIDE_COLUMNS = (
    "id", "obligation", "day", "member", "origin", "agreement_id",
    "operation_key", "created_at", "revoked_at",
)


# ============================================================
# SCHÉMA (SQL du plan §3.5, tables additives)
# ============================================================

SCHEMA = {
    "hk_agreements": """
        CREATE TABLE IF NOT EXISTS hk_agreements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agreement_key TEXT NOT NULL UNIQUE CHECK(agreement_key GLOB 'agr:*'),
          kind TEXT NOT NULL CHECK(kind IN ('shutters_replace','shutters_swap','cleaning_swap',
                                            'cleaning_replacement','cleaning_contest','revert')),
          proposer_member_id INTEGER NOT NULL REFERENCES members(id),
          payload_json TEXT NOT NULL,
          targets_json TEXT NOT NULL,
          required_json TEXT NOT NULL,
          approval_mode TEXT NOT NULL CHECK(approval_mode IN ('counterparty','others','admin','responsible','witness')),
          status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected','withdrawn','failed','reverted')),
          expires_at TEXT NOT NULL,
          reverts_id INTEGER REFERENCES hk_agreements(id),
          applied_ref TEXT,
          failure_reason TEXT CHECK(failure_reason IS NULL OR failure_reason GLOB '[a-z]*'),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          ended_at TEXT,
          CHECK((kind = 'revert') = (reverts_id IS NOT NULL)),
          CHECK((source = 'admin') = (operation_key IS NOT NULL)))
    """,
    "hk_agreement_votes": """
        CREATE TABLE IF NOT EXISTS hk_agreement_votes (
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          member_id INTEGER NOT NULL REFERENCES members(id),
          vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
          source TEXT NOT NULL CHECK(source IN ('private','group')),
          source_ref TEXT,
          voted_at TEXT NOT NULL,
          PRIMARY KEY (agreement_id, member_id))
    """,
    "hk_agreement_log": """
        CREATE TABLE IF NOT EXISTS hk_agreement_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          event TEXT NOT NULL CHECK(event IN
            ('created','accepted','refused','applied','rejected','withdrawn','failed','reverted','restored')),
          actor_member_id INTEGER REFERENCES members(id),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          happened_at TEXT NOT NULL)
    """,
    "hk_task_reassignments": """
        CREATE TABLE IF NOT EXISTS hk_task_reassignments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tm_tasks(id),
          from_member TEXT NOT NULL,
          to_member TEXT NOT NULL,
          agreement_id INTEGER REFERENCES hk_agreements(id),
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL,
          reverted_at TEXT,
          CHECK(from_member != to_member),
          CHECK((agreement_id IS NULL) != (operation_key IS NULL)))
    """,
    "hk_task_replacements": """
        CREATE TABLE IF NOT EXISTS hk_task_replacements (
          task_id TEXT NOT NULL REFERENCES tm_tasks(id),
          generation INTEGER NOT NULL,
          performer TEXT NOT NULL,
          responsible TEXT NOT NULL,
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          event_key TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          PRIMARY KEY (task_id, generation),
          CHECK(performer != responsible))
    """,
    # F7b (phase 6e) : échanges du grand ménage. Une ligne = « dans les cycles
    # du dimanche origin_sunday à applies_until, les tâches de cette taille de
    # member_a et de member_b sont permutées ». Lue par cleaning_variants.py
    # (répartition effective) ; le plan et les gels ne sont jamais réécrits.
    "hk_cycle_swaps": """
        CREATE TABLE IF NOT EXISTS hk_cycle_swaps (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agreement_id INTEGER UNIQUE REFERENCES hk_agreements(id),
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          origin_sunday TEXT NOT NULL CHECK(origin_sunday GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
          applies_until TEXT NOT NULL CHECK(applies_until >= origin_sunday),
          size TEXT NOT NULL CHECK(size IN ('heavy','light')),
          member_a TEXT NOT NULL,
          member_b TEXT NOT NULL CHECK(member_a < member_b),
          created_at TEXT NOT NULL,
          reverted_at TEXT,
          CHECK((agreement_id IS NULL) != (operation_key IS NULL)))
    """,
}

# name -> (table, SQL, unique, partial, colonnes)
INDEXES = {
    "hk_agreements_status": (
        "hk_agreements",
        """
        CREATE INDEX IF NOT EXISTS hk_agreements_status
          ON hk_agreements(status, kind, id)
        """,
        False, False, ["status", "kind", "id"],
    ),
    "hk_agreement_log_agreement": (
        "hk_agreement_log",
        """
        CREATE INDEX IF NOT EXISTS hk_agreement_log_agreement
          ON hk_agreement_log(agreement_id, id)
        """,
        False, False, ["agreement_id", "id"],
    ),
    "hk_task_reassignments_task": (
        "hk_task_reassignments",
        """
        CREATE INDEX IF NOT EXISTS hk_task_reassignments_task
          ON hk_task_reassignments(task_id, id)
        """,
        False, False, ["task_id", "id"],
    ),
    "hk_cycle_swaps_origin": (
        "hk_cycle_swaps",
        """
        CREATE INDEX IF NOT EXISTS hk_cycle_swaps_origin
          ON hk_cycle_swaps(origin_sunday, id)
        """,
        False, False, ["origin_sunday", "id"],
    ),
}

EXPECTED_COLUMNS = {
    "hk_agreements": [
        "id", "agreement_key", "kind", "proposer_member_id", "payload_json",
        "targets_json", "required_json", "approval_mode", "status",
        "expires_at", "reverts_id", "applied_ref", "failure_reason", "source",
        "source_ref", "operation_key", "created_at", "updated_at", "ended_at",
    ],
    "hk_agreement_votes": [
        "agreement_id", "member_id", "vote", "source", "source_ref", "voted_at",
    ],
    "hk_agreement_log": [
        "id", "agreement_id", "event", "actor_member_id", "source",
        "source_ref", "operation_key", "happened_at",
    ],
    "hk_task_reassignments": [
        "id", "task_id", "from_member", "to_member", "agreement_id",
        "operation_key", "created_at", "reverted_at",
    ],
    "hk_task_replacements": [
        "task_id", "generation", "performer", "responsible", "agreement_id",
        "event_key", "created_at",
    ],
    "hk_cycle_swaps": [
        "id", "agreement_id", "operation_key", "origin_sunday",
        "applies_until", "size", "member_a", "member_b", "created_at",
        "reverted_at",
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
    """Schéma des accords (colonnes et index exacts). Retourne les tables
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
# CONFIGURATION (jumelle de app/src/agreements.js)
# ============================================================

class AgreementsConfigError(ValueError):
    """Configuration des accords invalide (message en français)."""


# Valeurs du code quand le fichier est illisible ou invalide : les échanges
# sont alors indisponibles (fermé), jamais ouverts avec d'autres valeurs.
DEFAULTS = {
    "admin_member": "Alex",
    "approval": "counterparty",
    "expiry_hours": 24,
    "shutters_limit_time": "17:00",
    "shutters_horizon_days": 14,
    "cleaning_limit_time": "20:00",
    "cleaning_scope": "current_cycle",
    "revert_approval": "same_as_creation",
    "max_pending_per_proposer": 3,
    "max_pending_per_voter": 2,
    "announce_in_group": False,
    "message_earliest": "10:00",
    "message_latest": "20:50",
    "max_messages_per_member_per_day": 4,
    "message_on_expiry": False,
}

CHOICES = {
    "approval": CODED_APPROVALS,
    "cleaning_scope": ("current_cycle",),
    "revert_approval": ("same_as_creation",),
    # Valeurs codées en F7a : un autre choix demande un développement.
    "announce_in_group": (False,),
    "message_on_expiry": (False,),
}

INT_RANGES = {
    "expiry_hours": (1, 168),
    "shutters_horizon_days": (1, 60),
    "max_pending_per_proposer": (1, 20),
    "max_pending_per_voter": (1, 20),
    "max_messages_per_member_per_day": (1, 20),
}

TIME_KEYS = (
    "shutters_limit_time", "cleaning_limit_time", "message_earliest",
    "message_latest",
)
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def validate_config(config):
    """Configuration complète (valeurs absentes = valeurs du code), ou
    AgreementsConfigError. Toute clé inconnue (hors préfixe _) est refusée."""

    if not isinstance(config, dict):
        raise AgreementsConfigError("agreements.json doit être un objet.")

    unknown = [k for k in config if not k.startswith("_") and k not in DEFAULTS]

    if unknown:
        raise AgreementsConfigError("Clé inconnue : " + ", ".join(sorted(unknown)) + ".")

    merged = dict(DEFAULTS)
    merged.update({k: v for k, v in config.items() if not k.startswith("_")})

    for key, allowed in CHOICES.items():
        if merged[key] not in allowed or type(merged[key]) is not type(allowed[0]):
            raise AgreementsConfigError(
                f"{key} : valeur non prise en charge "
                f"({', '.join(str(a).lower() for a in allowed)} attendu)."
            )

    for key, (low, high) in INT_RANGES.items():
        if not _is_int(merged[key]) or not low <= merged[key] <= high:
            raise AgreementsConfigError(f"{key} : entier de {low} à {high} attendu.")

    for key in TIME_KEYS:
        if not isinstance(merged[key], str) or not TIME_RE.match(merged[key]):
            raise AgreementsConfigError(f"{key} : heure HH:MM attendue.")

    if not (merged["message_earliest"] < merged["message_latest"] < "21:00"):
        raise AgreementsConfigError(
            "message_earliest doit précéder message_latest, avant 21:00."
        )

    if merged["message_earliest"] < "10:00":
        raise AgreementsConfigError("message_earliest : pas avant 10:00.")

    admin = merged["admin_member"]

    if not isinstance(admin, str) or not admin.strip():
        raise AgreementsConfigError("admin_member : prénom attendu.")

    return merged


def load_config(path=None):
    path = Path(path) if path else DEFAULT_CONFIG

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise AgreementsConfigError(f"Configuration introuvable : {path}") from exc
    except json.JSONDecodeError as exc:
        raise AgreementsConfigError(f"Configuration illisible ({path}) : {exc}") from exc

    return validate_config(raw)


def config_or_default(path=None, db=None):
    """(configuration, lisible). Illisible ou invalide : valeurs du code."""

    try:
        config, lisible = load_config(path), True
    except AgreementsConfigError:
        config, lisible = dict(DEFAULTS), False

    # La personne qui administre, écrite en base (fo_foyer), l'emporte.
    config["admin_member"] = foyer.administratrice(db, config["admin_member"])

    return config, lisible


# ============================================================
# ÉTATS CALCULÉS, ACCORDS ET ÉCHÉANCES (jumeaux de app/src/agreements.js)
# ============================================================

def agreement_state(row, now):
    """État d'une demande à l'instant `now` : pending, expired, applied,
    rejected, withdrawn, failed, reverted. Fonction pure, jamais écrite."""

    status = row["status"]

    if status == "pending":
        expires = row.get("expires_at")

        if expires is None or parse_instant(now) >= parse_instant(expires):
            return "expired"

        return "pending"

    if status in STATUSES:
        return status

    raise ValueError(f"Statut inconnu : {status!r}")


def required_approvers(mode, proposer_id, counterparty_ids, members, admin_member):
    """Identifiants des membres dont l'accord est requis (None : impossible,
    par exemple l'administrateur n'est pas un membre actif). `members` :
    liste de {id, name} des membres actifs. counterparty : chaque membre dont
    la charge change, sauf le proposant ; others : les autres colocataires ; admin :
    l'administrateur seul (aucun accord requis s'il est le proposant)."""

    ids = sorted(m["id"] for m in members)

    if mode == "counterparty":
        wanted = set(counterparty_ids)

        return [i for i in ids if i in wanted and i != proposer_id]

    if mode == "others":
        return [i for i in ids if i != proposer_id]

    if mode == "admin":
        admin = next((m["id"] for m in members if m["name"] == admin_member), None)

        if admin is None:
            return None

        return [] if admin == proposer_id else [admin]

    raise ValueError(f"Mode d'accord inconnu : {mode!r}")


def revert_required(original, proposer_id):
    """Accords d'un `revert` : les mêmes personnes que l'échange d'origine
    (le proposant d'origine et ses votants requis, ou l'administrateur seul
    pour le mode admin), sauf celle qui propose l'annulation. None : le
    proposant n'est pas une des personnes concernées."""

    required = json.loads(original["required_json"])
    parties = set(required)

    if original["approval_mode"] != "admin":
        parties.add(original["proposer_member_id"])

    if proposer_id not in parties and original["approval_mode"] != "admin":
        return None

    if original["approval_mode"] == "admin":
        return [i for i in sorted(required) if i != proposer_id]

    return sorted(i for i in parties if i != proposer_id)


def day_limit(first_day, limit_time):
    """Instant (UTC, ISO) de limit_time heure de Paris, la veille du jour."""

    day = date.fromisoformat(first_day) - timedelta(days=1)
    hour, minute = (int(part) for part in limit_time.split(":"))
    local = datetime.combine(day, time(hour, minute), tzinfo=PARIS)

    return iso_utc(local)


def expiry_for(created, first_day, config):
    """Expiration d'une demande de volets : 24 h après la création et au plus
    tard la veille du premier jour concerné à l'heure limite. None si cette
    limite est déjà passée (« C'est trop tard pour demain »)."""

    created = parse_instant(created)
    by_delay = created + timedelta(hours=config["expiry_hours"])
    limit = parse_instant(day_limit(first_day, config["shutters_limit_time"]))

    if limit <= created:
        return None

    return iso_utc(min(by_delay, limit))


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
    return [dict(row) for row in db.execute("SELECT * FROM hk_agreements ORDER BY id")]


def fetch_agreement(db, agreement_id):
    return row_dict(
        db.execute("SELECT * FROM hk_agreements WHERE id = ?", (agreement_id,)).fetchone()
    )


def fetch_override(db, override_id):
    return row_dict(
        db.execute(
            "SELECT * FROM ob_calendar_overrides WHERE id = ?", (override_id,)
        ).fetchone()
    )


def state_columns(row):
    return {name: row[name] for name in STATE_COLUMNS}


def member_names(db):
    return {row["id"]: row["name"] for row in db.execute("SELECT id, name FROM members")}


def add_log(db, agreement_id, event, now_text, operation_key):
    cursor = db.execute(
        """
        INSERT INTO hk_agreement_log
          (agreement_id, event, actor_member_id, source, source_ref,
           operation_key, happened_at)
        VALUES (?, ?, NULL, 'admin', NULL, ?, ?)
        """,
        (agreement_id, event, operation_key, now_text),
    )

    return cursor.lastrowid


def linked_overrides(db, agreement_id):
    """Remplacements datés posés par un accord (tous, révoqués ou non)."""

    return [
        dict(row) for row in db.execute(
            """
            SELECT * FROM ob_calendar_overrides
            WHERE origin = 'agreement' AND agreement_id = ? ORDER BY id
            """,
            (agreement_id,),
        )
    ]


def cycle_swap_rows(db, agreement_id):
    """Lignes hk_cycle_swaps posées par un accord (toutes)."""

    return [
        dict(row) for row in db.execute(
            "SELECT * FROM hk_cycle_swaps WHERE agreement_id = ? ORDER BY id",
            (agreement_id,),
        )
    ]


def concerned_days(row):
    """Jours de volets concernés par un accord (targets_json)."""

    return sorted(
        t.split(":", 1)[1] for t in json.loads(row["targets_json"])
        if t.startswith(f"{SHUTTERS}:")
    )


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
        if not table_exists(db, "hk_agreements"):
            return {
                "table_presente": False,
                "message": "Tables absentes : lance d'abord "
                           "agreements_admin.py migrate --apply "
                           "(sur une copie pour un essai).",
                "messages_sent": 0,
            }

        check_schema(db, True)

        config, readable = config_or_default(args.config, db)
        now = now_of(args)
        now_text = iso_utc(now)
        names = member_names(db)
        rows = load_rows(db)
        votes = {}

        for vote in db.execute(
            "SELECT agreement_id, member_id, vote FROM hk_agreement_votes"
        ):
            votes.setdefault(vote["agreement_id"], {})[vote["member_id"]] = vote["vote"]

        switches = fonctions.load_switches(db)

        by_kind = {}
        by_state = {}
        pending = []
        listing = []

        for row in rows:
            state = agreement_state(row, now_text)
            by_kind[row["kind"]] = by_kind.get(row["kind"], 0) + 1
            by_state[state] = by_state.get(state, 0) + 1
            required = json.loads(row["required_json"])
            have = votes.get(row["id"], {})
            listing.append({
                "id": row["id"],
                "type": row["kind"],
                "proposant": names.get(row["proposer_member_id"]),
                "cibles": json.loads(row["targets_json"]),
                "etat": state,
                "mode": row["approval_mode"],
                "expire_le": row["expires_at"],
                "annule": row["reverts_id"],
                "motif_echec": row["failure_reason"],
            })

            if state == "pending":
                pending.append({
                    "id": row["id"],
                    "proposant": names.get(row["proposer_member_id"]),
                    "cibles": json.loads(row["targets_json"]),
                    "expire_le": row["expires_at"],
                    "accords_manquants": [
                        names.get(i) for i in required if have.get(i) != "accept"
                    ],
                })

        swaps = [
            {
                "id": s["id"], "accord": s["agreement_id"],
                "du_cycle": s["origin_sunday"], "au_cycle": s["applies_until"],
                "taille": s["size"], "membres": [s["member_a"], s["member_b"]],
                "annule_le": s["reverted_at"],
            }
            for s in db.execute("SELECT * FROM hk_cycle_swaps ORDER BY id")
        ]

        return {
            "table_presente": True,
            **({"echanges_grand_menage": swaps} if swaps else {}),
            "interrupteurs": {name: switches.get(name, False) for name in SWITCHES},
            "configuration": {
                "lisible": readable,
                "approval": config["approval"],
                "expiry_hours": config["expiry_hours"],
                "shutters_limit_time": config["shutters_limit_time"],
                "shutters_horizon_days": config["shutters_horizon_days"],
            },
            "total": len(rows),
            "par_type": by_kind,
            "par_etat": by_state,
            "demandes_en_attente": pending,
            "accords": listing[-100:],
            "messages_sent": 0,
        }

    finally:
        db.close()


# ============================================================
# REVOKE (retrait d'une demande en attente)
# ============================================================

def add_write_options(parser, operation_key=True):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)

    if operation_key:
        parser.add_argument("--operation-key", default=None)


def command_revoke(args):
    agreement_id = args.id
    payload = {"id": agreement_id}
    stamp = iso_utc(now_of(args))

    def inspect(db):
        check_schema(db, True)
        row = fetch_agreement(db, agreement_id)

        if row is None:
            raise Refusal(f"Accord introuvable : {agreement_id}.")

        if row["status"] != "pending":
            raise Refusal(
                f"L'accord {agreement_id} n'est pas en attente ({row['status']}) : "
                "rien à retirer (pour un échange appliqué, utiliser revert)."
            )

        names = member_names(db)
        state = {"row": state_columns(row)}
        preview = {
            "id": row["id"],
            "type": row["kind"],
            "proposant": names.get(row["proposer_member_id"]),
            "cibles": json.loads(row["targets_json"]),
            "avant": "pending",
            "apres": "withdrawn",
            "nothing_to_do": False,
            "_row": row,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        row = preview["_row"]
        before = state_columns(row)
        result = db.execute(
            """
            UPDATE hk_agreements
            SET status = 'withdrawn', ended_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'
            """,
            (stamp, stamp, row["id"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de l'accord.")

        add_log(db, row["id"], "withdrawn", stamp, op_key)

        return [(
            "hk_agreements", str(row["id"]), before,
            state_columns(fetch_agreement(db, row["id"])),
        )]

    return execute(
        args, JOURNAL, "agreement_revoke", args.operation_key, payload, inspect, mutate,
    )


# ============================================================
# REVERT (annulation d'un échange de volets ou de tâches appliqué)
# ============================================================

TASK_COLUMNS = ("id", "assigned_to", "status", "updated_at")
REASSIGNMENT_COLUMNS = (
    "id", "task_id", "from_member", "to_member", "agreement_id", "created_at",
    "reverted_at",
)
CYCLE_SWAP_COLUMNS = EXPECTED_COLUMNS["hk_cycle_swaps"]
CLEANING_TABLES = ("tm_tasks", "hk_task_reassignments", "hk_cycle_swaps")


def task_row(db, task_id):
    return row_dict(db.execute(
        "SELECT id, assigned_to, status, updated_at, due_at FROM tm_tasks WHERE id = ?",
        (task_id,),
    ).fetchone())


def cleaning_swap_state(db, agreement):
    """
    Contrôles de l'annulation d'un échange de tâches (jumeaux de
    cleaningAgreements.checkSwapRevert, sans l'heure limite) : refus dès que
    l'état a bougé. Retourne (échange actif, [(tâche, depuis, vers)]).
    """

    active = [s for s in cycle_swap_rows(db, agreement["id"]) if s["reverted_at"] is None]

    if len(active) != 1:
        raise Refusal(f"Aucun échange de tâches actif lié à l'accord {agreement['id']}.")

    swap = active[0]
    names = member_names(db)
    moved = []

    for item in json.loads(agreement["payload_json"])["swap"]:
        task = task_row(db, item["task_id"])
        source, target = names.get(item["from"]), names.get(item["to"])

        if (
            task is None or task["assigned_to"] != target
            or task["status"] not in ("pending", "in_progress")
        ):
            raise Refusal(
                f"La tâche {item['task_id']} a changé depuis l'échange : annulation refusée."
            )

        moved.append((task, source, target))

    newer = db.execute(
        """
        SELECT id FROM hk_cycle_swaps
        WHERE origin_sunday = ? AND size = ? AND reverted_at IS NULL AND id > ?
        """,
        (swap["origin_sunday"], swap["size"], swap["id"]),
    ).fetchone()

    if newer is not None:
        raise Refusal(
            f"Un échange plus récent du même cycle est actif ({newer['id']}) : "
            "l'annuler d'abord."
        )

    if table_exists(db, "tg_cycle_allocations") and db.execute(
        "SELECT 1 FROM tg_cycle_allocations WHERE cycle_sunday > ?",
        (swap["applies_until"],),
    ).fetchone():
        raise Refusal(
            "Un cycle a été figé après l'échange : annulation refusée."
        )

    for row in db.execute("SELECT id, due_at FROM tm_tasks WHERE cleaning = 1"):
        saturday = datetime.fromisoformat(row["due_at"]).astimezone(PARIS).date()
        sunday = (saturday - timedelta(days=6)).isoformat()

        if swap["origin_sunday"] < sunday <= swap["applies_until"]:
            raise Refusal(
                f"Les tâches d'un cycle suivant existent déjà ({row['id']}) : "
                "annulation refusée."
            )

    return swap, moved


def revert_cleaning_swap(args, agreement_id, payload, stamp):
    def inspect(db):
        check_schema(db, True)
        row = fetch_agreement(db, agreement_id)

        if row is None or row["status"] != "applied":
            raise Refusal(f"L'accord {agreement_id} n'est pas appliqué.")

        swap, moved = cleaning_swap_state(db, row)
        names = member_names(db)
        state = {
            "row": state_columns(row),
            "swap": {k: swap[k] for k in CYCLE_SWAP_COLUMNS},
            "tasks": [{k: task[k] for k in TASK_COLUMNS} for task, _s, _t in moved],
        }
        preview = {
            "id": row["id"],
            "type": row["kind"],
            "proposant": names.get(row["proposer_member_id"]),
            "taches": [
                {"tache": task["id"], "de": target, "a": source}
                for task, source, target in moved
            ],
            "avant": "applied",
            "apres": "reverted",
            "nothing_to_do": False,
            "_row": row,
            "_swap": swap,
            "_moved": moved,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        row = preview["_row"]
        before = state_columns(row)
        swap = preview["_swap"]
        task_stamp = now_of(args).astimezone(PARIS).isoformat(timespec="seconds")
        logged = []

        for task, source, target in preview["_moved"]:
            result = db.execute(
                """
                UPDATE tm_tasks SET assigned_to = ?, updated_at = ?
                WHERE id = ? AND assigned_to = ? AND status IN ('pending', 'in_progress')
                """,
                (source, task_stamp, task["id"], target),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de la tâche.")

            after = task_row(db, task["id"])
            logged.append((
                "tm_tasks", task["id"], {k: task[k] for k in TASK_COLUMNS},
                {k: after[k] for k in TASK_COLUMNS},
            ))

        for old in [
            dict(r) for r in db.execute(
                "SELECT * FROM hk_task_reassignments WHERE agreement_id = ? "
                "AND reverted_at IS NULL ORDER BY id",
                (row["id"],),
            )
        ]:
            db.execute(
                "UPDATE hk_task_reassignments SET reverted_at = ? "
                "WHERE id = ? AND reverted_at IS NULL",
                (stamp, old["id"]),
            )
            logged.append((
                "hk_task_reassignments", str(old["id"]),
                {k: old[k] for k in REASSIGNMENT_COLUMNS},
                {**{k: old[k] for k in REASSIGNMENT_COLUMNS}, "reverted_at": stamp},
            ))

        result = db.execute(
            "UPDATE hk_cycle_swaps SET reverted_at = ? WHERE id = ? AND reverted_at IS NULL",
            (stamp, swap["id"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de l'échange.")

        logged.append((
            "hk_cycle_swaps", str(swap["id"]), {k: swap[k] for k in CYCLE_SWAP_COLUMNS},
            {**{k: swap[k] for k in CYCLE_SWAP_COLUMNS}, "reverted_at": stamp},
        ))

        result = db.execute(
            """
            UPDATE hk_agreements
            SET status = 'reverted', ended_at = ?, updated_at = ?
            WHERE id = ? AND status = 'applied'
            """,
            (stamp, stamp, row["id"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de l'accord.")

        add_log(db, row["id"], "reverted", stamp, op_key)
        logged.append((
            "hk_agreements", str(row["id"]), before,
            state_columns(fetch_agreement(db, row["id"])),
        ))

        return logged

    return execute(
        args, JOURNAL, "agreement_revert", args.operation_key, payload, inspect, mutate,
    )


def command_revert(args):
    # Après la bascule des tours, cette commande écrirait dans l'ancien
    # système : refusée (simulation comprise).
    tours_lecture.exiger_avant_bascule(
        args.db.expanduser().resolve(),
        "agreements_admin.revert",
    )

    agreement_id = args.id
    payload = {"id": agreement_id}
    stamp = iso_utc(now_of(args))
    today = today_of(args).isoformat()
    reader = connect_read(args.db.expanduser().resolve())

    try:
        kind = None

        if table_exists(reader, "hk_agreements"):
            found = fetch_agreement(reader, agreement_id)
            kind = found["kind"] if found else None
    finally:
        reader.close()

    if kind == "cleaning_swap":
        return revert_cleaning_swap(args, agreement_id, payload, stamp)

    def inspect(db):
        check_schema(db, True)
        row = fetch_agreement(db, agreement_id)

        if row is None:
            raise Refusal(f"Accord introuvable : {agreement_id}.")

        if row["status"] != "applied":
            raise Refusal(
                f"L'accord {agreement_id} n'est pas appliqué ({row['status']}) : "
                "rien à annuler (pour une demande en attente, utiliser revoke)."
            )

        if row["kind"] not in ("shutters_replace", "shutters_swap"):
            raise Refusal(
                f"Annulation non prise en charge pour ce type d'accord ({row['kind']})."
            )

        overrides = [o for o in linked_overrides(db, agreement_id) if o["revoked_at"] is None]

        if not overrides:
            raise Refusal(f"Aucun remplacement actif lié à l'accord {agreement_id}.")

        passed = [o["day"] for o in overrides if o["day"] < today]

        if passed:
            raise Refusal(
                "Un jour concerné est déjà passé (" + ", ".join(passed)
                + ") : annulation refusée."
            )

        names = member_names(db)
        state = {
            "row": state_columns(row),
            "overrides": [{k: o[k] for k in OVERRIDE_COLUMNS} for o in overrides],
        }
        preview = {
            "id": row["id"],
            "type": row["kind"],
            "proposant": names.get(row["proposer_member_id"]),
            "jours": [{"jour": o["day"], "remplacant": o["member"]} for o in overrides],
            "avant": "applied",
            "apres": "reverted",
            "rotation_de_base": "inchangée",
            "nothing_to_do": False,
            "_row": row,
            "_overrides": overrides,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        row = preview["_row"]
        before = state_columns(row)
        logged = []

        for override in preview["_overrides"]:
            result = db.execute(
                """
                UPDATE ob_calendar_overrides SET revoked_at = ?
                WHERE id = ? AND revoked_at IS NULL
                """,
                (stamp, override["id"]),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente du remplacement.")

            logged.append((
                "ob_calendar_overrides", str(override["id"]), override,
                fetch_override(db, override["id"]),
            ))

        result = db.execute(
            """
            UPDATE hk_agreements
            SET status = 'reverted', ended_at = ?, updated_at = ?
            WHERE id = ? AND status = 'applied'
            """,
            (stamp, stamp, row["id"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de l'accord.")

        add_log(db, row["id"], "reverted", stamp, op_key)
        logged.append((
            "hk_agreements", str(row["id"]), before,
            state_columns(fetch_agreement(db, row["id"])),
        ))

        return logged

    result = execute(
        args, JOURNAL, "agreement_revert", args.operation_key, payload, inspect, mutate,
    )

    return result


# ============================================================
# UNDO (annulation d'une opération agreement_*)
# ============================================================

def command_undo(args):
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

        # Après la bascule des tours, annuler un échange appliqué restaurerait
        # un remplacement dans l'ancien système : refusé. Rétablir un accord
        # retiré (agreement_revoke) ne touche pas aux tours.
        refus = tours_lecture.refus_apres_bascule(db, "agreements_admin.undo")

        if refus and op["kind"] == "agreement_revert":
            raise Refusal(refus)

        if op["kind"] not in AGREEMENT_OPERATIONS:
            raise Refusal(
                "Ce n'est pas une opération d'accords : "
                "utiliser obligations_admin.py ou decisions_admin.py revert."
            )

        agreements = []
        overrides = []
        evolved = []

        for change in op_changes(db, JOURNAL, target_key):
            table = change["table_name"]
            before = json.loads(change["before_json"])
            after = json.loads(change["after_json"])

            if table == "hk_agreements":
                row = fetch_agreement(db, int(change["row_key"]))
                current = None if row is None else state_columns(row)

                if current != after:
                    evolved.append(f"hk_agreements {change['row_key']}")

                agreements.append((int(change["row_key"]), before, after, row))
            elif table == "ob_calendar_overrides":
                row = fetch_override(db, int(change["row_key"]))
                current = None if row is None else {k: row[k] for k in OVERRIDE_COLUMNS}

                if current != after:
                    evolved.append(f"ob_calendar_overrides {change['row_key']}")

                overrides.append((int(change["row_key"]), before, after, row))
            elif table in CLEANING_TABLES:
                raise Refusal(
                    "L'annulation d'un échange de tâches du grand ménage ne "
                    "s'annule pas : refaire un échange."
                )
            else:
                raise Refusal(f"Journal inattendu : {table}.")

        if evolved:
            raise Refusal(
                "L'état a évolué depuis l'opération, annulation refusée : "
                + ", ".join(evolved)
            )

        for override_id, before, _after, row in overrides:
            if row["day"] < today:
                raise Refusal(
                    f"Le jour {row['day']} est déjà passé : annulation refusée."
                )

            clash = db.execute(
                """
                SELECT id FROM ob_calendar_overrides
                WHERE obligation = ? AND day = ? AND revoked_at IS NULL AND id != ?
                """,
                (row["obligation"], row["day"], override_id),
            ).fetchone()

            if clash is not None:
                raise Refusal(
                    f"Un remplacement actif existe déjà le {row['day']} : "
                    "annulation refusée."
                )

        for agreement_id, before, _after, row in agreements:
            if before["status"] == "pending":
                # Le retrait d'une demande est annulé : elle ne doit pas
                # contredire une autre demande en attente sur la même cible.
                for other in load_rows(db):
                    if (
                        other["id"] != agreement_id
                        and agreement_state(other, stamp) == "pending"
                        and set(json.loads(other["targets_json"]))
                        & set(json.loads(row["targets_json"]))
                    ):
                        raise Refusal(
                            "Annulation refusée : une autre demande est en attente "
                            f"sur la même cible ({other['id']})."
                        )

        preview = {
            "reverts": target_key,
            "revert_key": revert_key,
            "reverted_kind": op["kind"],
            "rows_to_restore": (
                [f"hk_agreements {a[0]}" for a in agreements]
                + [f"ob_calendar_overrides {o[0]}" for o in overrides]
            ),
            "nothing_to_do": False,
            "_agreements": agreements,
            "_overrides": overrides,
        }

        return {"operation": op}, preview

    def mutate(db, preview, now_admin, key):
        logged = []

        for override_id, before, after, _row in preview["_overrides"]:
            result = db.execute(
                """
                UPDATE ob_calendar_overrides SET revoked_at = ?
                WHERE id = ? AND revoked_at IS ?
                """,
                (before["revoked_at"], override_id, after["revoked_at"]),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente du remplacement.")

            logged.append((
                "ob_calendar_overrides", str(override_id), after,
                {k: fetch_override(db, override_id)[k] for k in OVERRIDE_COLUMNS},
            ))

        for agreement_id, before, after, row in preview["_agreements"]:
            expires = row["expires_at"]

            if before["status"] == "pending":
                config, _ok = config_or_default(args.config, db)
                expires = iso_utc(now + timedelta(hours=config["expiry_hours"]))

            result = db.execute(
                """
                UPDATE hk_agreements
                SET status = ?, applied_ref = ?, failure_reason = ?,
                    ended_at = ?, updated_at = ?, expires_at = ?
                WHERE id = ? AND status = ?
                """,
                (
                    before["status"], before["applied_ref"], before["failure_reason"],
                    before["ended_at"], stamp, expires, agreement_id, after["status"],
                ),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de l'accord.")

            add_log(db, agreement_id, "restored", stamp, key)
            logged.append((
                "hk_agreements", str(agreement_id), after,
                state_columns(fetch_agreement(db, agreement_id)),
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
        help="config/agreements.json par défaut",
    )
    parser.add_argument("--today", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--now", default=None, help=argparse.SUPPRESS)

    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")

    commands.add_parser("status")

    revoke = commands.add_parser(
        "revoke", help="retire une demande en attente (aperçu par défaut)"
    )
    revoke.add_argument("--id", type=int, required=True)
    add_write_options(revoke)

    revert = commands.add_parser(
        "revert", help="annule un échange de volets ou de tâches appliqué (aperçu par défaut)"
    )
    revert.add_argument("--id", type=int, required=True)
    add_write_options(revert)

    undo = commands.add_parser(
        "undo", help="annule une opération agreement_revoke ou agreement_revert"
    )
    undo.add_argument(
        "--operation-key", required=True,
        help="Clé de l'opération agreement_* à annuler (enregistrée sous revert:<clé>)",
    )
    add_write_options(undo, operation_key=False)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "migrate": command_migrate,
        "status": command_status,
        "revoke": command_revoke,
        "revert": command_revert,
        "undo": command_undo,
    }

    print_result(parser, handlers[args.command], args, (OSError, AgreementsConfigError))


if __name__ == "__main__":
    main()
