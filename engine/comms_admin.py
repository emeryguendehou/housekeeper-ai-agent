#!/usr/bin/env python3
"""
Housekeeper AI Agent — Administration des identités WhatsApp
et des communications.

Même mécanisme que cleaning_admin.py (admin_ops.py) :
dry-run par défaut ; --apply exige --confirm <jeton>,
--operation-key et --reason ; journal avant/après dans
hk_comms_changes ; opérations dans hk_comms_ops.

Les numéros ne sont jamais affichés : 4 derniers chiffres au plus.
Aucun envoi WhatsApp.

Sous-commandes :
  migrate          hk_member_identity, hk_comms_ops, hk_comms_changes
  identity-import  config/identities.local.json -> members.whatsapp_id
                   (statut configured)
  identity-status  lecture seule, numéros masqués
  enable-delivery  autorise l'envoi privé (identité configured ou
                   verified : Housekeeper écrit en premier)
  pause / resume   hk_settings.delivery_paused
  delivery-resolve résout une livraison ambiguous (--as sent|requeue)
  revert           annule une opération (clé revert:<clé>)

Consentement : recueilli hors du bot par Alex ; aucune garde
« J'ACCEPTE ». Présentation : intro_sent_at (date d'envoi du
message de présentation, une seule fois par membre, hors
Alex ; texte dans app/src/memberIntro.js ; envoi réel par le
transport de la phase 4).
"""

import argparse
import json
import re
import stat
import sys

from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from admin_ops import (  # noqa: E402
    Journal,
    Refusal,
    check_tables,
    connect_read,
    connect_write,
    digest,
    execute,
    find_op,
    mark_reverted,
    op_changes,
    print_result,
    row_dict,
    table_exists,
    today_paris,
)
from reminder_policy import load_private_jids  # noqa: E402
from obligation_texts import of_name  # noqa: E402
import foyer  # noqa: E402


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
MEMBERS_FILE = ROOT / "config" / "members.json"
IDENTITIES_FILE = ROOT / "config" / "identities.local.json"

PHONE_DIGITS_RE = re.compile(r"^[1-9]\d{7,14}$")
PHONE_JID_RE = re.compile(r"^\d{8,15}@s\.whatsapp\.net$")

OPERATOR_NAME = "Alex"

SCHEMA = {
    "hk_member_identity": """
        CREATE TABLE IF NOT EXISTS hk_member_identity (
            member_id INTEGER PRIMARY KEY
                REFERENCES members(id),
            lid_jid TEXT UNIQUE,
            status TEXT NOT NULL CHECK(status IN (
                'configured', 'verified', 'revoked'
            )),
            verified_at TEXT,
            intro_sent_at TEXT,
            private_delivery_enabled INTEGER NOT NULL DEFAULT 0
                CHECK(private_delivery_enabled IN (0, 1)),
            updated_at TEXT NOT NULL
        )
    """,
    "hk_comms_ops": """
        CREATE TABLE IF NOT EXISTS hk_comms_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'identity_import',
                'enable_delivery', 'pause', 'resume', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES hk_comms_ops(operation_key)
        )
    """,
    "hk_settings": """
        CREATE TABLE IF NOT EXISTS hk_settings (
            name TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """,
    # Transport de production (phase 4). Aucun numéro ni JID stocké :
    # le destinataire est résolu à l'envoi depuis member_id.
    "nm_delivery": """
        CREATE TABLE IF NOT EXISTS nm_delivery (
            delivery_key TEXT PRIMARY KEY
                CHECK(delivery_key LIKE 'prod:%'),
            kind TEXT NOT NULL CHECK(kind IN (
                'introduction', 'cleaning_announcement',
                'cleaning_assignment', 'cleaning_reminder',
                'attestation_notice', 'verification_followup'
            )),
            audience TEXT NOT NULL
                CHECK(audience IN ('group', 'member')),
            member_id INTEGER REFERENCES members(id),
            cycle_sunday TEXT,
            delivery_day TEXT NOT NULL,
            task_ids TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            body TEXT NOT NULL
                CHECK(length(body) BETWEEN 1 AND 1500),
            preference_applies INTEGER NOT NULL
                CHECK(preference_applies IN (0, 1)),
            priority INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN (
                'planned', 'reserved', 'sent',
                'ambiguous', 'skipped', 'expired'
            )),
            status_reason TEXT,
            message_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            reserved_at TEXT,
            sent_at TEXT,
            CHECK(
                (kind = 'cleaning_announcement'
                    AND audience = 'group' AND member_id IS NULL)
                OR (kind != 'cleaning_announcement'
                    AND audience = 'member' AND member_id IS NOT NULL)
            ),
            CHECK(preference_applies = (kind = 'cleaning_reminder'))
        )
    """,
    "nm_delivery_log": """
        CREATE TABLE IF NOT EXISTS nm_delivery_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            delivery_key TEXT NOT NULL
                REFERENCES nm_delivery(delivery_key),
            event TEXT NOT NULL CHECK(event IN (
                'planned', 'refreshed', 'replanned', 'reserved',
                'sent', 'ambiguous', 'skipped', 'expired',
                'simulated', 'resolved_sent', 'requeued'
            )),
            reason TEXT,
            happened_at TEXT NOT NULL
        )
    """,
    "nm_sender_lease": """
        CREATE TABLE IF NOT EXISTS nm_sender_lease (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            instance_id TEXT NOT NULL,
            expires_at TEXT NOT NULL
        )
    """,
    # Journal des opérations sur les livraisons : le CHECK de
    # hk_comms_ops (déjà en production) ne connaît pas ce type ;
    # table d'ops dédiée, sans reconstruire hk_comms_ops.
    "nm_admin_ops": """
        CREATE TABLE IF NOT EXISTS nm_admin_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'delivery_resolve', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES nm_admin_ops(operation_key)
        )
    """,
    "nm_admin_changes": """
        CREATE TABLE IF NOT EXISTS nm_admin_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES nm_admin_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        )
    """,
    # Textes de rappel précalculés par notification_manager (même gabarit
    # Python) pour chaque sous-ensemble non vide des tâches d'un rappel :
    # si une partie des tâches est déclarée faite après la préparation,
    # l'expéditeur envoie le texte du sous-ensemble encore ouvert, sans
    # jamais composer de texte lui-même. Table facultative : absente,
    # l'expéditeur écarte le rappel (task_not_active) comme avant.
    "nm_delivery_variant": """
        CREATE TABLE IF NOT EXISTS nm_delivery_variant (
            delivery_key TEXT NOT NULL
                REFERENCES nm_delivery(delivery_key),
            task_ids TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            body TEXT NOT NULL
                CHECK(length(body) BETWEEN 1 AND 1500),
            PRIMARY KEY (delivery_key, task_ids)
        )
    """,
    "hk_comms_changes": """
        CREATE TABLE IF NOT EXISTS hk_comms_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES hk_comms_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        )
    """,
}

EXPECTED_COLUMNS = {
    "hk_member_identity": [
        "member_id", "lid_jid", "status", "verified_at",
        "intro_sent_at",
        "private_delivery_enabled", "updated_at",
    ],
    "hk_comms_ops": [
        "operation_key", "kind", "payload_json", "reason",
        "token", "applied_at", "reverted_by",
    ],
    "hk_comms_changes": [
        "id", "operation_key", "table_name", "row_key",
        "before_json", "after_json", "happened_at",
    ],
    "hk_settings": ["name", "value"],
    "nm_delivery": [
        "delivery_key", "kind", "audience", "member_id",
        "cycle_sunday", "delivery_day", "task_ids", "fingerprint",
        "body", "preference_applies", "priority", "status",
        "status_reason", "message_id", "created_at", "updated_at",
        "reserved_at", "sent_at",
    ],
    "nm_delivery_log": [
        "id", "delivery_key", "event", "reason", "happened_at",
    ],
    "nm_sender_lease": ["id", "instance_id", "expires_at"],
    "nm_admin_ops": [
        "operation_key", "kind", "payload_json", "reason",
        "token", "applied_at", "reverted_by",
    ],
    "nm_admin_changes": [
        "id", "operation_key", "table_name", "row_key",
        "before_json", "after_json", "happened_at",
    ],
}

# Tables créées par migrate mais non exigées par les commandes
# d'administration (pause, enable-delivery… restent utilisables avant la
# migration).
OPTIONAL_COLUMNS = {
    "nm_delivery_variant": [
        "delivery_key", "task_ids", "fingerprint", "body",
    ],
}

INDEXES = (
    "CREATE INDEX IF NOT EXISTS nm_delivery_day "
    "ON nm_delivery(delivery_day, status)",
    "CREATE INDEX IF NOT EXISTS nm_delivery_log_key "
    "ON nm_delivery_log(delivery_key, id)",
)

# Réglages ajoutés par la migration (jamais écrasés).
DEFAULT_SETTINGS = {
    "delivery_paused": "false",
}

# Clé primaire des tables modifiables (revert générique).
TABLE_KEYS = {
    "members": "id",
    "hk_member_identity": "member_id",
    "hk_settings": "name",
    "nm_delivery": "delivery_key",
}

TEXT_KEYS = ("name", "delivery_key")


def check_schema(db, require):
    return check_tables(
        db,
        EXPECTED_COLUMNS,
        require,
        "comms_admin.py migrate --apply",
    )


def check_optional(db, require):
    return check_tables(
        db,
        OPTIONAL_COLUMNS,
        require,
        "comms_admin.py migrate --apply",
    )


JOURNAL = Journal("hk_comms_ops", "hk_comms_changes", check_schema)
DELIVERY_JOURNAL = Journal("nm_admin_ops", "nm_admin_changes", check_schema)
JOURNALS = (JOURNAL, DELIVERY_JOURNAL)


# ============================================================
# OUTILS
# ============================================================

def mask(jid):
    """Jamais plus que les 4 derniers chiffres."""

    if not jid:
        return None

    digits = jid.split("@", 1)[0].split(":", 1)[0]

    return "****" + digits[-4:]


def require_members_table(db):
    if not table_exists(db, "members"):
        raise Refusal("Table members absente : exécuter engine/init_db.py.")


def active_config_names():
    with MEMBERS_FILE.open("r", encoding="utf-8") as handle:
        document = json.load(handle)

    return sorted(
        member["name"]
        for member in document.get("members", [])
        if isinstance(member, dict) and member.get("active") is True
    )


def active_members(db):
    """Membres actifs de la base, contrôlés contre config/members.json."""

    require_members_table(db)

    rows = [
        dict(row)
        for row in db.execute(
            "SELECT id, name, whatsapp_id, active FROM members "
            "WHERE active = 1 ORDER BY id"
        )
    ]

    if sorted(r["name"] for r in rows) != active_config_names():
        raise Refusal(
            "Les membres actifs de la base ne correspondent pas "
            "à config/members.json. Aucune modification."
        )

    return rows


# Statuts d'identité qui autorisent l'envoi privé (revoked : jamais).
DELIVERY_STATUSES = ("configured", "verified")


def member_by_name(db, name):
    for row in active_members(db):
        if row["name"] == name:
            return row

    raise Refusal(f"Membre inconnu ou inactif : {name}")


def identity_row(db, member_id):
    if not table_exists(db, "hk_member_identity"):
        return None

    return row_dict(
        db.execute(
            "SELECT * FROM hk_member_identity WHERE member_id = ?",
            (member_id,),
        ).fetchone()
    )


def fetch(db, table, row_key):
    column = TABLE_KEYS[table]
    value = row_key if column in TEXT_KEYS else int(row_key)

    return row_dict(
        db.execute(
            f"SELECT * FROM {table} WHERE {column} = ?",
            (value,),
        ).fetchone()
    )


def setting(db, name):
    if not table_exists(db, "hk_settings"):
        return None

    row = db.execute(
        "SELECT value FROM hk_settings WHERE name = ?",
        (name,),
    ).fetchone()

    return None if row is None else row[0]


def env_private_jids():
    """GEMINI_AGENT_PRIVATE_JIDS (env ou .env), jamais affiché."""

    try:
        return load_private_jids()
    except OSError:
        return []


# ============================================================
# FICHIER D'IDENTITÉS
# ============================================================

def read_identities_file(path, members, check_mode=True):
    """
    Retourne {nom: jid ou None}. Aucun numéro dans les messages
    d'erreur.
    """

    if not path.is_file():
        raise Refusal(f"Fichier d'identités absent : {path.name}")

    if check_mode:
        mode = stat.S_IMODE(path.stat().st_mode)

        if mode & 0o077:
            raise Refusal(
                f"Droits trop ouverts sur {path.name} "
                f"({oct(mode)}) : exécuter chmod 600."
            )

    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        raise Refusal(f"{path.name} n'est pas un JSON valide.")

    entries = (
        document.get("members")
        if isinstance(document, dict)
        else None
    )

    if not isinstance(entries, list):
        raise Refusal(f"{path.name} : liste « members » absente.")

    expected = {m["name"] for m in members}
    result = {}

    for entry in entries:
        if not isinstance(entry, dict):
            raise Refusal(f"{path.name} : entrée invalide.")

        name = entry.get("name")
        phone = entry.get("phone", "")

        if name not in expected:
            raise Refusal(
                f"{path.name} : membre inconnu ou inactif ({name})."
            )

        if name in result:
            raise Refusal(f"{path.name} : membre répété ({name}).")

        if phone is None or phone == "":
            result[name] = None
            continue

        if not isinstance(phone, str):
            raise Refusal(f"Numéro invalide pour {name}.")

        if phone.startswith("0"):
            raise Refusal(
                f"Numéro de {name} au format national (commence par 0) : "
                "indicatif pays attendu, sans + (ex. 33…)."
            )

        if not PHONE_DIGITS_RE.fullmatch(phone):
            raise Refusal(
                f"Numéro invalide pour {name} : chiffres uniquement, "
                "format international sans + ni espaces, 8 à 15 chiffres."
            )

        result[name] = f"{phone}@s.whatsapp.net"

    missing = sorted(expected - set(result))

    if missing:
        raise Refusal(
            f"{path.name} : membres absents ({', '.join(missing)})."
        )

    jids = [jid for jid in result.values() if jid]

    if len(jids) != len(set(jids)):
        raise Refusal(f"{path.name} : même numéro pour deux membres.")

    return result


# ============================================================
# MIGRATE
# ============================================================

def command_migrate(args):
    path = args.db.expanduser().resolve()

    reader = connect_read(path)

    try:
        require_members_table(reader)
        missing = check_schema(reader, False) + check_optional(reader, False)
        settings_missing = missing_settings(reader)
    finally:
        reader.close()

    result = {
        "dry_run": not args.apply,
        "tables_present": [n for n in SCHEMA if n not in missing],
        "tables_to_create": missing,
        "settings_to_insert": settings_missing,
        "messages_sent": 0,
    }

    if not args.apply or not (missing or settings_missing):
        if args.apply:
            result["message"] = "Migration déjà appliquée."
        return result

    db = connect_write(path)

    try:
        db.execute("BEGIN IMMEDIATE")

        try:
            check_schema(db, False)
            check_optional(db, False)

            for sql in SCHEMA.values():
                db.execute(sql)

            for sql in INDEXES:
                db.execute(sql)

            check_schema(db, True)
            check_optional(db, True)

            for name in missing_settings(db):
                db.execute(
                    "INSERT OR IGNORE INTO hk_settings (name, value) "
                    "VALUES (?, ?)",
                    (name, DEFAULT_SETTINGS[name]),
                )

            db.execute("COMMIT")

        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    finally:
        db.close()

    result["created"] = missing
    result["settings_inserted"] = settings_missing

    return result


def missing_settings(db):
    if not table_exists(db, "hk_settings"):
        return sorted(DEFAULT_SETTINGS)

    return sorted(
        name for name in DEFAULT_SETTINGS
        if db.execute(
            "SELECT 1 FROM hk_settings WHERE name = ?", (name,)
        ).fetchone() is None
    )


# ============================================================
# IDENTITY-IMPORT
# ============================================================

def command_identity_import(args):
    path = (args.file or IDENTITIES_FILE).expanduser().resolve()

    def inspect(db):
        members = active_members(db)
        wanted = read_identities_file(path, members)

        plan = []
        state_members = []

        for member in members:
            jid = wanted[member["name"]]
            identity = identity_row(db, member["id"])
            current = member["whatsapp_id"]

            state_members.append({
                "member": member,
                "identity": identity,
            })

            if jid is None:
                plan.append((member, None, identity, "skipped_empty"))
                continue

            if current is not None and current != jid:
                raise Refusal(
                    f"Un autre numéro est déjà configuré pour "
                    f"{member['name']} : aucune modification "
                    "(annuler d'abord l'import précédent)."
                )

            owner = db.execute(
                "SELECT name FROM members WHERE whatsapp_id = ? AND id != ?",
                (jid, member["id"]),
            ).fetchone()

            if owner is not None:
                raise Refusal(
                    f"Numéro de {member['name']} déjà attribué à "
                    f"{owner[0]}."
                )

            if identity is not None and identity["status"] == "revoked":
                raise Refusal(
                    f"Identité de {member['name']} révoquée : "
                    "aucune réactivation automatique."
                )

            if current == jid and identity is not None:
                action = "unchanged"
            elif current == jid:
                action = "add_identity"
            else:
                action = "set_number"

            plan.append((member, jid, identity, action))

        state = {
            "members": state_members,
            "file": digest(wanted),
        }

        preview = {
            "file": path.name,
            "members": [
                {
                    "name": member["name"],
                    "phone": mask(jid),
                    "action": action,
                }
                for member, jid, _, action in plan
            ],
            "nothing_to_do": all(
                action in ("unchanged", "skipped_empty")
                for _, _, _, action in plan
            ),
            "_plan": plan,
        }

        return state, preview

    def mutate(db, preview, now, key):
        changes = []

        for member, jid, identity, action in preview["_plan"]:
            if action in ("unchanged", "skipped_empty"):
                continue

            if action == "set_number":
                before = fetch(db, "members", str(member["id"]))
                result = db.execute(
                    "UPDATE members SET whatsapp_id = ? "
                    "WHERE id = ? AND whatsapp_id IS NULL AND active = 1",
                    (jid, member["id"]),
                )

                if result.rowcount != 1:
                    raise Refusal("Modification concurrente des membres.")

                changes.append((
                    "members", str(member["id"]), before,
                    fetch(db, "members", str(member["id"])),
                ))

            if identity is None:
                db.execute(
                    """
                    INSERT INTO hk_member_identity (
                        member_id, lid_jid, status, verified_at,
                        intro_sent_at, private_delivery_enabled,
                        updated_at
                    )
                    VALUES (?, NULL, 'configured', NULL, NULL, 0, ?)
                    """,
                    (member["id"], now),
                )

                changes.append((
                    "hk_member_identity", str(member["id"]), None,
                    fetch(db, "hk_member_identity", str(member["id"])),
                ))

        return changes

    payload = {
        "file": path.name,
        "identities_sha256": None,
    }

    # Empreinte du contenu (pour l'idempotence), sans numéro en clair.
    reader = connect_read(args.db.expanduser().resolve())

    try:
        members = active_members(reader)
    finally:
        reader.close()

    payload["identities_sha256"] = digest(
        read_identities_file(path, members)
    )

    return execute(
        args, JOURNAL, "identity_import", args.operation_key,
        payload, inspect, mutate,
    )


# ============================================================
# IDENTITY-STATUS
# ============================================================

def command_identity_status(args):
    path = args.db.expanduser().resolve()
    db = connect_read(path)

    try:
        members = active_members(db)
        migrated = table_exists(db, "hk_member_identity")
        env_jids = env_private_jids()

        entries = []

        for member in members:
            identity = identity_row(db, member["id"]) if migrated else None

            entries.append({
                "name": member["name"],
                "phone": mask(member["whatsapp_id"]),
                "identity_status": identity["status"] if identity else None,
                "lid_known": bool(identity and identity["lid_jid"]),
                "verified_at": identity["verified_at"] if identity else None,
                "intro_sent_at": (
                    identity["intro_sent_at"] if identity else None
                ),
                "private_delivery_enabled": bool(
                    identity and identity["private_delivery_enabled"]
                ),
            })

        by_jid = {
            m["whatsapp_id"]: m["name"]
            for m in members
            if m["whatsapp_id"]
        }

        env_info = {
            "count": len(env_jids),
            "all_valid": all(PHONE_JID_RE.fullmatch(j) for j in env_jids),
            "matching_members": sorted(
                {by_jid[j] for j in env_jids if j in by_jid}
            ),
            "unmatched_count": sum(1 for j in env_jids if j not in by_jid),
        }
        operateur = foyer.administratrice(db, OPERATOR_NAME)
        alex_jid = next(
            (
                m["whatsapp_id"] for m in members
                if m["name"] == operateur and m["whatsapp_id"]
            ),
            None,
        )

        # Vrai seulement si la variable contient exactement le numéro
        # importé pour la personne qui administre ; None si ce numéro n'est pas encore importé.
        env_info["corresponds_to_alex"] = (
            None if alex_jid is None else env_jids == [alex_jid]
        )

        if alex_jid is None:
            env_info["note"] = (
                f"Numéro {of_name(operateur)} non importé : comparaison possible "
                "avec le fichier d'identités (file_check)."
            )

        file_check = None
        identities = (args.file or IDENTITIES_FILE).expanduser().resolve()

        if identities.is_file():
            mode = stat.S_IMODE(identities.stat().st_mode)
            file_check = {
                "file": identities.name,
                "mode": oct(mode),
                "mode_ok": not (mode & 0o077),
            }

            try:
                wanted = read_identities_file(
                    identities, members, check_mode=False
                )
                file_check["valid"] = True
                file_check["members"] = {
                    name: mask(jid) for name, jid in sorted(wanted.items())
                }
                alex_jid = wanted.get(operateur)
                file_check["env_matches_alex_in_file"] = (
                    None if alex_jid is None
                    else (len(env_jids) == 1 and env_jids[0] == alex_jid)
                )
                file_check["differs_from_database"] = sorted(
                    m["name"] for m in members
                    if wanted[m["name"]] is not None
                    and m["whatsapp_id"] is not None
                    and m["whatsapp_id"] != wanted[m["name"]]
                )
            except Refusal as exc:
                file_check["valid"] = False
                file_check["error"] = str(exc)

        return {
            "migrated": migrated,
            "members": entries,
            "delivery_paused": setting(db, "delivery_paused"),
            "gemini_agent_private_jids": env_info,
            "identities_file": file_check,
            "read_only": True,
        }

    finally:
        db.close()


# ============================================================
# ENVOI PRIVÉ, PAUSE
# ============================================================

def command_enable_delivery(args):
    name = args.member

    def inspect(db):
        member = member_by_name(db, name)
        identity = identity_row(db, member["id"])

        if member["whatsapp_id"] is None or identity is None:
            raise Refusal(
                f"Identité de {name} non importée : identity-import d'abord."
            )

        # Décision utilisateur (08/12) : Housekeeper écrit en premier.
        # Le numéro importé par l'admin (configured) suffit pour l'ENVOI ;
        # la vérification @lid au premier message reçu reste inchangée.
        if identity["status"] not in DELIVERY_STATUSES:
            raise Refusal(
                f"Identité de {name} inutilisable pour l'envoi (statut "
                f"{identity['status']}) : identity-import d'abord."
            )

        state = {"member": member, "identity": identity}
        preview = {
            "member": name,
            "already_enabled": bool(identity["private_delivery_enabled"]),
            "nothing_to_do": bool(identity["private_delivery_enabled"]),
            "_member": member,
            "_identity": identity,
        }

        return state, preview

    def mutate(db, preview, now, key):
        identity = preview["_identity"]
        member_id = preview["_member"]["id"]

        result = db.execute(
            """
            UPDATE hk_member_identity
            SET private_delivery_enabled = 1, updated_at = ?
            WHERE member_id = ? AND private_delivery_enabled = 0
              AND status IN ('configured', 'verified')
              AND updated_at = ?
            """,
            (now, member_id, identity["updated_at"]),
        )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de l'identité.")

        return [(
            "hk_member_identity", str(member_id), identity,
            fetch(db, "hk_member_identity", str(member_id)),
        )]

    return execute(
        args, JOURNAL, "enable_delivery", args.operation_key,
        {"member": name}, inspect, mutate,
    )


def command_pause(args, paused):
    value = "true" if paused else "false"
    kind = "pause" if paused else "resume"

    def inspect(db):
        if not table_exists(db, "hk_settings"):
            raise Refusal("Table hk_settings absente.")

        current = fetch(db, "hk_settings", "delivery_paused")
        effective = current["value"] if current else None
        unchanged = (
            effective == value
            or (not paused and effective is None)
        )

        state = {"delivery_paused": current}
        preview = {
            "delivery_paused_before": effective,
            "delivery_paused_after": effective if unchanged else value,
            "nothing_to_do": unchanged,
            "_current": current,
        }

        return state, preview

    def mutate(db, preview, now, key):
        current = preview["_current"]

        if current is None:
            db.execute(
                "INSERT INTO hk_settings (name, value) "
                "VALUES ('delivery_paused', ?)",
                (value,),
            )
        else:
            result = db.execute(
                "UPDATE hk_settings SET value = ? "
                "WHERE name = 'delivery_paused' AND value = ?",
                (value, current["value"]),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de hk_settings.")

        return [(
            "hk_settings", "delivery_paused", current,
            fetch(db, "hk_settings", "delivery_paused"),
        )]

    return execute(
        args, JOURNAL, kind, args.operation_key,
        {"delivery_paused": value}, inspect, mutate,
    )


# ============================================================
# LIVRAISONS DE PRODUCTION
# ============================================================

def command_delivery_resolve(args):
    """
    Une livraison ambiguous (envoi peut-être parti) n'est jamais
    renvoyée automatiquement. L'administrateur vérifie sur WhatsApp :
    --as sent    : elle est bien arrivée (présentation : intro_sent_at) ;
    --as requeue : elle n'est pas arrivée, nouvel essai le jour même.
    """

    key = args.key
    target = args.resolve_as

    def inspect(db):
        if not table_exists(db, "nm_delivery"):
            raise Refusal("Table nm_delivery absente : migrate d'abord.")

        row = fetch(db, "nm_delivery", key)

        if row is None:
            raise Refusal(f"Livraison inconnue : {key}")

        if row["status"] != "ambiguous":
            raise Refusal(
                f"Livraison {key} au statut {row['status']} : seule une "
                "livraison ambiguous se résout."
            )

        if (
            target == "requeue"
            and row["delivery_day"] != today_paris().isoformat()
        ):
            raise Refusal(
                "Remise en file refusée : la livraison n'est pas du jour "
                "même (aucun envoi pour un jour passé)."
            )

        identity = None

        if target == "sent" and row["kind"] == "introduction":
            identity = identity_row(db, row["member_id"])

        state = {"delivery": row, "identity": identity}
        preview = {
            "delivery_key": key,
            "kind": row["kind"],
            "delivery_day": row["delivery_day"],
            "status_before": "ambiguous",
            "status_after": "sent" if target == "sent" else "planned",
            "intro_sent_at_set": bool(
                identity and identity["intro_sent_at"] is None
            ),
            "_row": row,
            "_identity": identity,
        }

        return state, preview

    def mutate(db, preview, now, op_key):
        row = preview["_row"]
        changes = []

        if target == "sent":
            result = db.execute(
                """
                UPDATE nm_delivery
                SET status = 'sent', status_reason = 'resolved_by_admin',
                    sent_at = COALESCE(sent_at, ?), updated_at = ?
                WHERE delivery_key = ? AND status = 'ambiguous'
                """,
                (now, now, key),
            )
        else:
            result = db.execute(
                """
                UPDATE nm_delivery
                SET status = 'planned', status_reason = 'requeued_by_admin',
                    message_id = NULL, reserved_at = NULL, updated_at = ?
                WHERE delivery_key = ? AND status = 'ambiguous'
                """,
                (now, key),
            )

        if result.rowcount != 1:
            raise Refusal("Modification concurrente de la livraison.")

        changes.append((
            "nm_delivery", key, row, fetch(db, "nm_delivery", key),
        ))

        identity = preview["_identity"]

        if identity is not None and identity["intro_sent_at"] is None:
            member_id = str(identity["member_id"])
            result = db.execute(
                """
                UPDATE hk_member_identity
                SET intro_sent_at = ?, updated_at = ?
                WHERE member_id = ? AND intro_sent_at IS NULL
                """,
                (now, now, identity["member_id"]),
            )

            if result.rowcount != 1:
                raise Refusal("Modification concurrente de l'identité.")

            changes.append((
                "hk_member_identity", member_id, identity,
                fetch(db, "hk_member_identity", member_id),
            ))

        db.execute(
            """
            INSERT INTO nm_delivery_log
                (delivery_key, event, reason, happened_at)
            VALUES (?, ?, 'admin', ?)
            """,
            (key, "resolved_sent" if target == "sent" else "requeued", now),
        )

        return changes

    return execute(
        args, DELIVERY_JOURNAL, "delivery_resolve", args.operation_key,
        {"delivery_key": key, "as": target}, inspect, mutate,
    )


# ============================================================
# REVERT
# ============================================================

def journal_of(args, target_key):
    """Journal qui contient l'opération (hk_comms_ops par défaut)."""

    reader = connect_read(args.db.expanduser().resolve())

    try:
        for journal in JOURNALS:
            if (
                table_exists(reader, journal.ops_table)
                and find_op(reader, journal, target_key) is not None
            ):
                return journal
    finally:
        reader.close()

    return JOURNAL


def command_revert(args):
    target_key = args.operation_key
    revert_key = f"revert:{target_key}"
    journal = journal_of(args, target_key)

    def inspect(db):
        op = find_op(db, journal, target_key)

        if op is None:
            raise Refusal(f"Opération inconnue : {target_key}")

        if op["reverted_by"] is not None:
            raise Refusal(f"Opération déjà annulée par {op['reverted_by']}.")

        if op["kind"] == "revert":
            raise Refusal("Une annulation ne s'annule pas.")

        changes = []
        evolved = []
        current_rows = []

        for change in op_changes(db, journal, target_key):
            table = change["table_name"]

            if table not in TABLE_KEYS:
                raise Refusal(f"Journal inattendu : {table}.")

            before = (
                json.loads(change["before_json"])
                if change["before_json"] is not None else None
            )
            after = (
                json.loads(change["after_json"])
                if change["after_json"] is not None else None
            )
            current = fetch(db, table, change["row_key"])
            current_rows.append(current)

            if current != after:
                evolved.append(f"{table} {change['row_key']}")

            changes.append((table, change["row_key"], before, after))

        if evolved:
            raise Refusal(
                "L'état a évolué depuis l'opération, annulation "
                "refusée : " + ", ".join(evolved)
            )

        state = {"operation": op, "rows": current_rows}
        preview = {
            "reverts": target_key,
            "revert_key": revert_key,
            "reverted_kind": op["kind"],
            "rows_to_restore": [
                f"{table} {row_key}" for table, row_key, _, _ in changes
            ],
            "_changes": changes,
        }

        return state, preview

    def mutate(db, preview, now, key):
        logged = []

        for table, row_key, before, after in reversed(preview["_changes"]):
            column = TABLE_KEYS[table]
            value = row_key if column in TEXT_KEYS else int(row_key)

            if before is None:
                result = db.execute(
                    f"DELETE FROM {table} WHERE {column} = ?",
                    (value,),
                )
            elif after is None:
                columns = ", ".join(before)
                marks = ", ".join("?" * len(before))
                result = db.execute(
                    f"INSERT INTO {table} ({columns}) VALUES ({marks})",
                    tuple(before.values()),
                )
            else:
                assignments = ", ".join(f"{c} = ?" for c in before)
                result = db.execute(
                    f"UPDATE {table} SET {assignments} WHERE {column} = ?",
                    (*before.values(), value),
                )

            if result.rowcount != 1:
                raise Refusal(f"Modification concurrente de {table}.")

            logged.append((table, row_key, after, fetch(db, table, row_key)))

        logged.append(mark_reverted(db, journal, target_key, key))

        return logged

    return execute(
        args, journal, "revert", revert_key,
        {"reverts": target_key}, inspect, mutate,
    )


# ============================================================
# CLI
# ============================================================

def add_write_options(parser, operation_key=True):
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm", default=None)
    parser.add_argument("--reason", default=None)

    if operation_key:
        parser.add_argument("--operation-key", default=None)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )

    parser.add_argument("--db", type=Path, default=DEFAULT_DB)

    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate")
    migrate.add_argument("--apply", action="store_true")

    imp = commands.add_parser("identity-import")
    imp.add_argument("--file", type=Path, default=None)
    add_write_options(imp)

    status = commands.add_parser("identity-status")
    status.add_argument("--file", type=Path, default=None)

    delivery = commands.add_parser("enable-delivery")
    delivery.add_argument("--member", required=True)
    add_write_options(delivery)

    for name in ("pause", "resume"):
        add_write_options(commands.add_parser(name))

    resolve = commands.add_parser("delivery-resolve")
    resolve.add_argument("--key", required=True)
    resolve.add_argument(
        "--as", dest="resolve_as", required=True,
        choices=("sent", "requeue"),
    )
    add_write_options(resolve)

    revert = commands.add_parser("revert")
    revert.add_argument(
        "--operation-key",
        required=True,
        help="Clé de l'opération à annuler (enregistrée sous revert:<clé>)",
    )
    add_write_options(revert, operation_key=False)

    args = parser.parse_args()

    handlers = {
        "migrate": command_migrate,
        "identity-import": command_identity_import,
        "identity-status": command_identity_status,
        "enable-delivery": command_enable_delivery,
        "pause": lambda a: command_pause(a, True),
        "resume": lambda a: command_pause(a, False),
        "delivery-resolve": command_delivery_resolve,
        "revert": command_revert,
    }

    print_result(parser, handlers[args.command], args, (OSError,))


if __name__ == "__main__":
    main()
