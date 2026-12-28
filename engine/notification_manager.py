
#!/usr/bin/env python3
"""Housekeeper — preparation locale de notifications WhatsApp (aucun envoi).

Source : sch_daily_actions + tm_tasks.

prepare-production (phase 4) : livraisons de production dans nm_delivery
(clés prod:), envoyées ensuite par app/src/productionOutboxSender.js.
preview-messages et delivery-status : vérifications en lecture seule.
L'ancienne commande prepare (nm_outbox) est inchangée.

Aucune lecture des conversations WhatsApp.
L'ancienne file nm_outbox (commandes prepare, test-private, test-group et
queue) est un chemin de test, jamais en production.
"""

import argparse
import json
import os
import re
import sqlite3
import sys

from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo


DEFAULT_DB = (
    Path(__file__).resolve().parents[1]
    / "data"
    / "housekeeper.sqlite"
)

TZ = ZoneInfo("Europe/Paris")

TASK_NAMES = {
    "bathroom": "Salle de bain",
    "kitchen": "Cuisine",
    "common": "Salon, entrée, communs et balcon",
    "toilets": "Toilettes",
    "vacuum_deep": "Aspirateur du grand ménage",
    "mop": "Serpillière",
    "shutters": "Ouverture des volets",
    "laundry": "Lessive des textiles communs",
    "vacuum_regular": "Aspirateur complet",
    "bins": "Poubelles",
    "dishwasher": "Vidage du lave-vaisselle",
}

ACTIVE = ("pending", "in_progress")


# ============================================================
# SQLITE
# ============================================================

def connect(path):
    if not path.is_file():
        raise ValueError(f"Base absente : {path}")

    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row

    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA busy_timeout=5000")

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    tours_lecture.rebrancher(db)

    return db


def prepare(db):
    required = ("tm_tasks", "sch_daily_actions")

    for name in required:
        found = db.execute(
            """
            SELECT 1
            FROM sqlite_master
            WHERE type='table' AND name=?
            """,
            (name,),
        ).fetchone()

        if not found:
            raise ValueError(f"Table {name} absente")

    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS nm_outbox (
            notification_key TEXT PRIMARY KEY,
            action_key TEXT,
            action_day TEXT NOT NULL,
            destination TEXT NOT NULL
                CHECK(destination IN ('self', 'group')),
            body TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued'
                CHECK(status IN (
                    'queued', 'blocked',
                    'cancelled', 'sent'
                )),
            created_at TEXT NOT NULL,
            sent_at TEXT
        );

        CREATE INDEX IF NOT EXISTS nm_status_day
            ON nm_outbox(status, action_day);
        """
    )


def clock():
    return datetime.now(TZ).isoformat(
        timespec="seconds"
    )


# ============================================================
# ACTIONS DU SCHEDULER
# ============================================================

def pending_actions(db, day):
    return db.execute(
        """
        SELECT
            a.*,
            t.task_code,
            t.assigned_to,
            t.status AS task_status
        FROM sch_daily_actions AS a
        LEFT JOIN tm_tasks AS t
            ON a.task_id = t.id
        WHERE a.action_day = ?
          AND a.status = 'pending'
        ORDER BY a.action_kind, a.task_id
        """,
        (day.isoformat(),),
    ).fetchall()


# ============================================================
# PRÉPARATION DES MESSAGES
# ============================================================

def message_for_action(db, action, day):
    kind = action["action_kind"]

    # Annonce collective du grand ménage
    if kind == "cleaning_announcement":
        tasks = db.execute(
            """
            SELECT task_code, assigned_to, status
            FROM tm_tasks
            WHERE cleaning = 1
              AND substr(due_at, 1, 10) = ?
            ORDER BY task_code
            """,
            (action["target_day"],),
        ).fetchall()

        if not tasks:
            return None

        # On bloque une annonce incomplète :
        # chaque tâche doit avoir un responsable.
        if any(not t["assigned_to"] for t in tasks):
            return None

        lines = [
            "🧹 Grand ménage de la semaine"
            " — à terminer avant le samedi "
            + action["target_day"]
        ]

        for task in tasks:
            task_name = TASK_NAMES.get(
                task["task_code"],
                task["task_code"],
            )

            lines.append(
                f"• {task_name} : {task['assigned_to']}"
            )

        lines.append(
            "Merci de confirmer les tâches terminées "
            "après vérification."
        )

        return "group", "\n".join(lines)

    # Rappel individuel du grand ménage
    if kind == "cleaning_reminder":
        if (
            not action["assigned_to"]
            or action["task_status"] not in ACTIVE
        ):
            return None

        task = TASK_NAMES.get(
            action["task_code"],
            action["task_code"],
        )

        body = (
            f"🔔 [Test privé pour {action['assigned_to']}] "
            f"Grand ménage : {task}. "
            f"Date limite : samedi {action['target_day']}."
        )

        return "self", body

    # Tâches à réaliser dans la journée
    if kind in (
        "day_announcement",
        "day_reminder",
    ):
        if (
            not action["assigned_to"]
            or action["task_status"] not in ACTIVE
        ):
            return None

        task = TASK_NAMES.get(
            action["task_code"],
            action["task_code"],
        )

        if kind == "day_announcement":
            body = (
                f"📌 [Test privé pour {action['assigned_to']}] "
                f"Aujourd'hui : {task}."
            )

        else:
            body = (
                f"🔔 [Test privé pour {action['assigned_to']}] "
                f"Rappel pour aujourd'hui : {task}."
            )

        return "self", body

    return None


# ============================================================
# FILE DE NOTIFICATIONS (chemin de test, jamais en production)
# ============================================================

def prepare_day(db, day, apply):
    actions = pending_actions(db, day)

    prepared = 0
    blocked = 0
    existing = 0
    preview = []

    with db:
        for action in actions:
            key = "action:" + action["action_key"]

            already = db.execute(
                """
                SELECT 1
                FROM nm_outbox
                WHERE notification_key = ?
                """,
                (key,),
            ).fetchone()

            if already:
                existing += 1
                continue

            message = message_for_action(
                db,
                action,
                day,
            )

            if message is None:
                blocked += 1
                continue

            destination, body = message

            prepared += 1

            preview.append(
                {
                    "destination": destination,
                    "kind": action["action_kind"],
                    "action_day": day.isoformat(),
                }
            )

            if apply:
                db.execute(
                    """
                    INSERT INTO nm_outbox (
                        notification_key,
                        action_key,
                        action_day,
                        destination,
                        body,
                        status,
                        created_at
                    )
                    VALUES (
                        ?, ?, ?, ?, ?,
                        'queued', ?
                    )
                    """,
                    (
                        key,
                        action["action_key"],
                        day.isoformat(),
                        destination,
                        body,
                        clock(),
                    ),
                )

    return {
        "day": day.isoformat(),
        "possible": prepared,
        "blocked_missing_assignment_or_completed": blocked,
        "already_prepared": existing,
        "dry_run": not apply,
        "no_messages_sent": True,
        "preview_metadata": preview,
    }


# ============================================================
# MESSAGES DE TEST EXPLICITES (chemin de test, jamais en production)
# ============================================================

def queue_test(db, destination, body, key):
    if not body.startswith("TEST HOUSEKEEPER :"):
        raise ValueError(
            "Le texte doit commencer par TEST HOUSEKEEPER :"
        )

    if len(body) > 400:
        raise ValueError(
            "Message de test trop long"
        )

    if not key.startswith("test:"):
        raise ValueError(
            "Clé de test obligatoire (test:...)"
        )

    with db:
        db.execute(
            """
            INSERT OR IGNORE INTO nm_outbox (
                notification_key,
                action_key,
                action_day,
                destination,
                body,
                status,
                created_at
            )
            VALUES (
                ?, NULL, ?, ?, ?,
                'queued', ?
            )
            """,
            (
                key,
                datetime.now(TZ).date().isoformat(),
                destination,
                body,
                clock(),
            ),
        )

    print(
        "Message de test placé dans la file locale. "
        "Aucun envoi effectué."
    )


def queue_view(db):
    rows = db.execute(
        """
        SELECT
            notification_key,
            action_day,
            destination,
            status
        FROM nm_outbox
        ORDER BY action_day, notification_key
        """
    ).fetchall()

    return [dict(row) for row in rows]


# ============================================================
# PRODUCTION (phase 4) — nm_delivery, clés prod:
# ============================================================
#
# Prépare les livraisons d'un jour, sans aucun envoi :
#   prod:intro:m<id>               présentation, une seule fois par membre
#                                  (jamais Alex), juste avant son premier
#                                  message privé du jour ;
#   prod:announce:<dimanche>:group annonce au groupe, le dimanche du cycle ;
#   prod:assign:<dimanche>:m<id>   répartition privée, le dimanche du cycle
#                                  (non soumise aux préférences) ;
#   prod:remind:<jour>:m<id>       un rappel par membre et par jour de rappel
#                                  (cycle_deadlines.reminder_days : cadence
#                                  every2 jusqu'à l'échéance effective),
#                                  tâches actives seulement (soumis aux
#                                  préférences, appliquées à l'envoi).
# Heure de départ « pas avant » : règle dérivée du type et
# du jour de la livraison, sans colonne dans nm_delivery (voir not_before) ;
# la préparation de 09:45 crée toujours la livraison le matin, c'est
# l'expéditeur JS (productionOutboxSender.js) qui attend l'heure.
# Échéance effective : exception de fête (tg_cycle_overrides), sinon le
# samedi. Sections mensuelles du cahier dans la répartition du premier
# grand ménage du mois.
# Tâches annulées toujours exclues. Idempotent : une clé existante n'est
# jamais dupliquée ; une livraison encore planned du jour est rafraîchie si
# les tâches ont changé ; une présentation expirée ou écartée est
# replanifiée tant que intro_sent_at est vide.

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import hashlib  # noqa: E402
import itertools  # noqa: E402

import cycle_deadlines  # noqa: E402
import jours_silence  # noqa: E402
import tours_lecture  # noqa: E402
import notification_texts as texts  # noqa: E402
from scheduler import (  # noqa: E402
    cleaning_reminder_day,
    local_day,
    week_sunday,
)

PRODUCTION_TABLES = (
    "tm_tasks", "members", "hk_member_identity",
    "nm_delivery", "nm_delivery_log",
)

REMINDER_CADENCE = "every2"

# Rappels selon l'avancement (E02 story 2.5) : motifs inscrits dans le rapport de
# préparation, seulement fonction rappels_avancement allumée.
REMINDER_SKIPPED_DECLARED = (
    "Rappel sauté, déclaration récente de {member} (la veille ou le jour même)."
)
REMINDER_SKIPPED_CAP = (
    "Rappel sauté pour {member} : {cap} rappels déjà préparés ou envoyés ce cycle."
)

# Message de plan_production un jour de silence des fêtes (E02 story 2.2).
SILENCE_WARNING = "Jour de fête : aucun message spontané ce jour-là."

PRIORITY = {
    "cleaning_announcement": 0,
    "introduction": 0,
    "cleaning_assignment": 1,
    "cleaning_reminder": 2,
}

# Heure de départ « pas avant » (Europe/Paris). Début de la fenêtre
# d'envoi : 10:00 (productionOutboxSender.js, WINDOW_START). Les rappels
# du lundi au vendredi partent à partir de 18:00 (les colocataires sont en
# cours) ; le samedi et le dimanche, à partir de 10:00. Port JS fidèle :
# notBefore() de productionOutboxSender.js ; cas partagés :
# tests/fixtures/delivery_not_before_cases.json.
WINDOW_START = "10:00"
WEEKDAY_REMINDER_START = "18:00"


def not_before(kind, delivery_day):
    """Heure « HH:MM » avant laquelle la livraison ne part pas.
    Règle pure (type, jour) : rien n'est stocké dans nm_delivery."""

    if not isinstance(delivery_day, date):
        raise ValueError("Jour de livraison invalide.")

    if kind == "cleaning_reminder" and delivery_day.weekday() < 5:
        return WEEKDAY_REMINDER_START

    return WINDOW_START


# Écart minimal entre deux messages envoyés au MÊME destinataire (la
# conversation privée d'un membre, ou le groupe pris comme un destinataire),
# en minutes. Une personne ne lit pas plusieurs
# messages d'un coup. Règle jumelle : RECIPIENT_GAP_MINUTES de
# productionOutboxSender.js (l'envoi réel mesure l'écart sur sent_at) ;
# cas partagés : tests/fixtures/delivery_recipient_gap_cases.json. Ici, la
# règle ne sert qu'à l'aperçu (preview-messages) : rien n'est stocké.
RECIPIENT_GAP_MINUTES = 10
RECIPIENT_GAP_ENV = "HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES"
RECIPIENT_GAP_MAX_MINUTES = 120
WINDOW_END = "21:00"


def recipient_gap_minutes(environ=None):
    """(minutes, illisible) : variable absente ou vide, 10 ; entier de 0 à 120,
    cette valeur (0 désactive) ; autre valeur, 10 avec illisible=True (une
    faute de frappe ne supprime pas l'écart). Jumeau : recipientGapOptions."""

    raw = (os.environ if environ is None else environ).get(RECIPIENT_GAP_ENV)

    if raw is None or str(raw).strip() == "":
        return RECIPIENT_GAP_MINUTES, False

    text = str(raw).strip()

    if (
        re.fullmatch(r"[0-9]{1,3}", text)
        and int(text) <= RECIPIENT_GAP_MAX_MINUTES
    ):
        return int(text), False

    return RECIPIENT_GAP_MINUTES, True


def _to_minutes(hhmm):
    hours, minutes = hhmm.split(":")

    return int(hours) * 60 + int(minutes)


def _to_hhmm(total):
    return f"{total // 60:02d}:{total % 60:02d}"


def planned_send_times(items, gap_minutes):
    """Heures de départ théoriques des messages d'UN destinataire un même
    jour, dans l'ordre d'envoi. items : [(type, jour)]. Le premier part à son
    heure « pas avant » ; chaque suivant à la plus tardive de son heure « pas
    avant » et de l'heure du précédent + l'écart. Retourne une liste de
    {"at": "HH:MM", "delayed": bool, "in_window": bool} ; in_window faux : l'heure
    atteint la fin de fenêtre (21:00), le message ne partirait pas ce jour-là.
    Prévision à la minute, sans lecture de la base. Jumeau : plannedSendTimes."""

    end = _to_minutes(WINDOW_END)
    result = []
    previous = None

    for kind, day in items:
        start = _to_minutes(not_before(kind, day))
        earliest = start if previous is None else previous + gap_minutes
        at = max(start, earliest)

        result.append({
            "at": _to_hhmm(at),
            "delayed": previous is not None and earliest > start,
            "in_window": at < end,
        })
        previous = at

    return result


def connect_read_only(path):
    if not path.is_file():
        raise ValueError(f"Base absente : {path}")

    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=5000")

    # Après la bascule des tours : vues temporaires sur le nouveau moteur.
    # Avant query_only, qui interdirait de les créer.
    tours_lecture.rebrancher(db)

    db.execute("PRAGMA query_only=ON")

    return db


def require_production_tables(db):
    for name in PRODUCTION_TABLES:
        found = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (name,),
        ).fetchone()

        if not found:
            raise ValueError(
                f"Table {name} absente : exécuter "
                "engine/comms_admin.py migrate --apply."
            )


def task_fingerprint(tasks):
    """Empreinte partagée avec productionOutboxSender.js :
    sha256 du JSON [[id, task_code, assigned_to, jour_echeance], ...]
    trié par id (sans espaces, UTF-8)."""

    rows = sorted(
        [
            t["id"], t["task_code"], t["assigned_to"],
            local_day(t["due_at"]).isoformat(),
        ]
        for t in tasks
    )

    payload = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))

    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def cleaning_cycle(db, day):
    """(dimanche, samedi, tâches non annulées) du cycle couvrant le jour."""

    cycles = {}

    for task in db.execute(
        """
        SELECT id, task_code, assigned_to, due_at, status
        FROM tm_tasks
        WHERE cleaning = 1 AND status != 'cancelled'
        ORDER BY id
        """
    ):
        due = local_day(task["due_at"])
        sunday = week_sunday(due) if due else None

        if sunday is None:
            raise ValueError(
                f"Échéance hors samedi pour la tâche {task['id']} : "
                "aucune préparation."
            )

        if sunday <= day <= due:
            cycles.setdefault((sunday, due), []).append(dict(task))

    if len(cycles) > 1:
        raise ValueError("Plusieurs cycles couvrent ce jour : aucune préparation.")

    if not cycles:
        return None

    (sunday, due), tasks = next(iter(cycles.items()))

    return sunday, due, tasks


def plan_production(db, day):
    members = {
        row["name"]: dict(row)
        for row in db.execute(
            "SELECT id, name FROM members WHERE active = 1"
        )
    }

    identities = {
        row["member_id"]: dict(row)
        for row in db.execute("SELECT * FROM hk_member_identity")
    }

    cycle = cleaning_cycle(db, day)
    deliveries = []
    warnings = []

    if cycle is None:
        return None, deliveries, warnings

    sunday, saturday, tasks = cycle
    due, holiday = cycle_deadlines.effective_deadline(db, sunday, saturday)

    # Jours de fête (E02 story 2.2) : seulement si la fonction silence_fetes
    # est allumée et que les règles listent des jours (jours_silence.py).
    # Un jour de silence, aucun message spontané n'est préparé ; un rappel
    # prévu un jour de silence passe au dernier jour parlant avant lui.
    quiet = jours_silence.etat(db, day)
    silence = quiet["jours"]

    if quiet["avertissement"]:
        warnings.append(quiet["avertissement"])

    if jours_silence.est_silencieux(silence, day):
        warnings.append(SILENCE_WARNING)

        return (sunday, due, holiday), deliveries, warnings

    # Cadence des rappels : « every2 » sauf fonction rappels_avancement allumée.
    cadence = cycle_deadlines.reminder_cadence(db)

    label = None

    if holiday and day == sunday:
        # Fêtes nommées (set-holiday-label) ; libellé illisible : texte
        # générique et avertissement, jamais d'arrêt de la préparation.
        try:
            label = cycle_deadlines.holiday_label(db, sunday)
            if label is not None:
                label = texts.check_holiday_label(label)
        except ValueError as exc:
            warnings.append(f"Libellé des fêtes ignoré : {exc}")
            label = None

    for task in tasks:
        texts.entry(task["task_code"])

    monthly = {}

    if day == sunday and cycle_deadlines.first_cycle_of_month(db, sunday):
        try:
            monthly = {
                code: texts.monthly_sections(code)
                for code in {t["task_code"] for t in tasks}
            }
        except ValueError as exc:
            warnings.append(f"Sections mensuelles absentes : {exc}")
            monthly = {}

    by_member = {}

    for task in tasks:
        if not task["assigned_to"]:
            warnings.append(f"Tâche sans responsable : {task['task_code']}")
            continue

        by_member.setdefault(task["assigned_to"], []).append(task)

    def add(key, kind, member, chosen, body, variants=()):
        deliveries.append({
            "delivery_key": key,
            "kind": kind,
            "audience": "group" if member is None else "member",
            "member_id": None if member is None else member["id"],
            "member": None if member is None else member["name"],
            "cycle_sunday": sunday.isoformat(),
            "delivery_day": day.isoformat(),
            "task_ids": json.dumps(sorted(t["id"] for t in chosen)),
            "fingerprint": task_fingerprint(chosen),
            "body": body,
            "preference_applies": 1 if kind == "cleaning_reminder" else 0,
            "priority": PRIORITY[kind],
            "not_before": not_before(kind, day),
            "variants": list(variants),
        })

    if day == sunday:
        if any(not t["assigned_to"] for t in tasks):
            warnings.append("Annonce bloquée : tâche sans responsable.")
        else:
            add(
                f"prod:announce:{sunday.isoformat()}:group",
                "cleaning_announcement", None, tasks,
                texts.announce_text(
                    [(t["task_code"], t["assigned_to"]) for t in tasks], due,
                    holiday=holiday, holiday_label=label, monthly=monthly,
                ),
            )

        for name, own in by_member.items():
            member = members.get(name)

            if member is None:
                warnings.append(f"Responsable inconnu ou inactif : {name}")
                continue

            add(
                f"prod:assign:{sunday.isoformat()}:m{member['id']}",
                "cleaning_assignment", member, own,
                texts.assign_text(
                    name, [t["task_code"] for t in own], due,
                    holiday=holiday, holiday_label=label,
                    monthly={
                        t["task_code"]: monthly[t["task_code"]]
                        for t in own if monthly.get(t["task_code"])
                    },
                ),
            )

    elif day in cycle_deadlines.reminder_days(
        sunday, due, cadence, silence,
    ):
        for name, own in by_member.items():
            active = [t for t in own if t["status"] in ACTIVE]

            if not active:
                continue

            member = members.get(name)

            if member is None:
                warnings.append(f"Responsable inconnu ou inactif : {name}")
                continue

            remind_key = f"prod:remind:{day.isoformat()}:m{member['id']}"

            # Rappels selon l'avancement (fonction allumée seulement) : sauté
            # après une déclaration récente, et au plus 4 par membre et par cycle.
            if cadence == cycle_deadlines.AVANCEMENT_CADENCE:
                skip = cycle_deadlines.reminder_skip_reason(
                    db, name, member["id"], sunday, day,
                )

                if skip == cycle_deadlines.SKIP_DECLARED:
                    warnings.append(
                        REMINDER_SKIPPED_DECLARED.format(member=name)
                    )
                    continue

                if skip == cycle_deadlines.SKIP_CAP:
                    warnings.append(REMINDER_SKIPPED_CAP.format(
                        member=name, cap=cycle_deadlines.REMINDER_CAP,
                    ))
                    continue

            add(
                remind_key,
                "cleaning_reminder", member, active,
                texts.remind_text(
                    [t["task_code"] for t in active], due, day,
                ),
                reminder_variants(active, due, day),
            )

    # Présentation avant le premier message privé du jour.
    for member in members.values():
        if member["name"] in texts.INTRO_EXCLUDED_MEMBERS:
            continue

        if not any(d["member_id"] == member["id"] for d in deliveries):
            continue

        identity = identities.get(member["id"])

        if identity is None or identity["intro_sent_at"]:
            continue

        add(
            f"prod:intro:m{member['id']}",
            "introduction", member, [],
            texts.intro_text(member["name"]),
        )

    deliveries.sort(key=lambda d: (
        d["audience"] != "group", d["member_id"] or 0, d["priority"],
    ))

    return (sunday, due, holiday), deliveries, warnings


# Rappel partiel : si une partie des tâches d'un rappel déjà préparé est
# déclarée faite avant l'envoi, l'expéditeur JS envoie le texte du
# sous-ensemble encore ouvert. Ces textes sont précalculés ici, avec le
# même gabarit (texts.remind_text) et le même ordre que la préparation :
# une seule source de vérité, aucun texte composé côté JS.
MAX_VARIANT_TASKS = 4


def reminder_variants(active, due, day):
    """Sous-ensembles non vides et stricts des tâches d'un rappel :
    [{task_ids, fingerprint, body}], task_ids au format de nm_delivery."""

    if not 1 < len(active) <= MAX_VARIANT_TASKS:
        return []

    variants = []

    for size in range(1, len(active)):
        for subset in itertools.combinations(active, size):
            variants.append({
                "task_ids": json.dumps(sorted(t["id"] for t in subset)),
                "fingerprint": task_fingerprint(subset),
                "body": texts.remind_text(
                    [t["task_code"] for t in subset], due, day,
                ),
            })

    return variants


def sync_variants(db, delivery):
    """Aligne nm_delivery_variant sur les variantes voulues d'un rappel
    encore planned. Table absente (migration non faite) : rien. Retourne
    True si quelque chose a été écrit."""

    if not table_present(db, "nm_delivery_variant"):
        return False

    key = delivery["delivery_key"]
    current = sorted(
        tuple(row) for row in db.execute(
            "SELECT task_ids, fingerprint, body FROM nm_delivery_variant"
            " WHERE delivery_key = ?", (key,),
        )
    )
    desired = sorted(
        (v["task_ids"], v["fingerprint"], v["body"])
        for v in delivery["variants"]
    )

    if current == desired:
        return False

    db.execute("DELETE FROM nm_delivery_variant WHERE delivery_key = ?", (key,))
    db.executemany(
        "INSERT INTO nm_delivery_variant (delivery_key, task_ids, fingerprint,"
        " body) VALUES (?, ?, ?, ?)",
        [(key, *values) for values in desired],
    )

    return True


def decide(existing, delivery, day):
    """Action pour une livraison souhaitée face à l'existant."""

    if existing is None:
        return "create"

    same = (
        existing["body"] == delivery["body"]
        and existing["fingerprint"] == delivery["fingerprint"]
        and existing["task_ids"] == delivery["task_ids"]
        and existing["delivery_day"] == delivery["delivery_day"]
    )

    if delivery["kind"] == "introduction":
        if existing["status"] in ("expired", "skipped"):
            return "replan"

        if (
            existing["status"] == "planned"
            and existing["delivery_day"] < day.isoformat()
        ):
            return "replan"

    if existing["status"] == "planned" and not same:
        return "refresh"

    return f"unchanged:{existing['status']}"


def prepare_production(path, day, apply):
    if apply:
        db = connect(path)
        db.isolation_level = None
    else:
        db = connect_read_only(path)

    try:
        if apply:
            db.execute("BEGIN IMMEDIATE")

        require_production_tables(db)

        cycle, deliveries, warnings = plan_production(db, day)
        stamp = clock()
        report = []

        # Jour de fête (E02 story 2.2) : les livraisons encore planned du
        # jour sont écartées (motif jour_de_fete), jamais rattrapées ni
        # supprimées, comme le fait aussi l'expéditeur côté agent.
        if jours_silence.est_silencieux(jours_silence.lire(db, day), day):
            if cycle is None:
                warnings.append(SILENCE_WARNING)

            for row in db.execute(
                "SELECT delivery_key, kind, member_id FROM nm_delivery"
                " WHERE delivery_day = ? AND status = 'planned'"
                " ORDER BY delivery_key", (day.isoformat(),),
            ).fetchall():
                report.append({
                    "delivery_key": row["delivery_key"],
                    "kind": row["kind"],
                    "member": None,
                    "action": f"skip:{jours_silence.MOTIF_SILENCE}",
                    "preference_applies": False,
                    "not_before": None,
                    "body": None,
                })

                if not apply:
                    continue

                db.execute(
                    "UPDATE nm_delivery SET status = 'skipped',"
                    " status_reason = ?, updated_at = ?"
                    " WHERE delivery_key = ? AND status = 'planned'",
                    (jours_silence.MOTIF_SILENCE, stamp, row["delivery_key"]),
                )
                db.execute(
                    "INSERT INTO nm_delivery_log"
                    " (delivery_key, event, reason, happened_at)"
                    " VALUES (?, 'skipped', ?, ?)",
                    (row["delivery_key"], jours_silence.MOTIF_SILENCE, stamp),
                )

        for delivery in deliveries:
            existing = db.execute(
                "SELECT * FROM nm_delivery WHERE delivery_key = ?",
                (delivery["delivery_key"],),
            ).fetchone()

            action = decide(existing, delivery, day)

            report.append({
                "delivery_key": delivery["delivery_key"],
                "kind": delivery["kind"],
                "member": delivery["member"],
                "action": action,
                "preference_applies": bool(delivery["preference_applies"]),
                "not_before": delivery["not_before"],
                "body": delivery["body"],
            })

            if not apply:
                continue

            if action.startswith("unchanged"):
                if (
                    delivery["kind"] == "cleaning_reminder"
                    and existing["status"] == "planned"
                ):
                    sync_variants(db, delivery)
                continue

            values = {
                k: delivery[k] for k in (
                    "delivery_key", "kind", "audience", "member_id",
                    "cycle_sunday", "delivery_day", "task_ids",
                    "fingerprint", "body", "preference_applies", "priority",
                )
            }

            if action == "create":
                db.execute(
                    """
                    INSERT INTO nm_delivery (
                        delivery_key, kind, audience, member_id,
                        cycle_sunday, delivery_day, task_ids, fingerprint,
                        body, preference_applies, priority, status,
                        created_at, updated_at
                    )
                    VALUES (
                        :delivery_key, :kind, :audience, :member_id,
                        :cycle_sunday, :delivery_day, :task_ids,
                        :fingerprint, :body, :preference_applies,
                        :priority, 'planned', :stamp, :stamp
                    )
                    """,
                    {**values, "stamp": stamp},
                )
                event = "planned"

            else:
                result = db.execute(
                    """
                    UPDATE nm_delivery
                    SET cycle_sunday = :cycle_sunday,
                        delivery_day = :delivery_day,
                        task_ids = :task_ids,
                        fingerprint = :fingerprint,
                        body = :body,
                        status = 'planned',
                        status_reason = NULL,
                        message_id = NULL,
                        reserved_at = NULL,
                        updated_at = :stamp
                    WHERE delivery_key = :delivery_key
                      AND status = :expected
                    """,
                    {**values, "stamp": stamp,
                     "expected": existing["status"]},
                )

                if result.rowcount != 1:
                    raise ValueError("Modification concurrente de nm_delivery.")

                event = "refreshed" if action == "refresh" else "replanned"

            db.execute(
                """
                INSERT INTO nm_delivery_log
                    (delivery_key, event, reason, happened_at)
                VALUES (?, ?, 'prepare-production', ?)
                """,
                (delivery["delivery_key"], event, stamp),
            )

            if delivery["kind"] == "cleaning_reminder":
                sync_variants(db, delivery)

        if apply:
            db.execute("COMMIT")

    except BaseException:
        if apply and db.in_transaction:
            db.execute("ROLLBACK")
        raise

    finally:
        db.close()

    return {
        "day": day.isoformat(),
        "cycle": None if cycle is None else {
            "sunday": cycle[0].isoformat(), "due": cycle[1].isoformat(),
            "holiday": cycle[2],
        },
        "dry_run": not apply,
        "deliveries": report,
        "warnings": warnings,
        "messages_sent": 0,
    }


# ============================================================
# OUTILS DE VÉRIFICATION (lecture seule, pour l'utilisateur)
# ============================================================
#
# preview-messages --on J [--days N] : simulation sur une copie temporaire
#   (génération du grand ménage comprise) ; textes jour par jour et ce que
#   le transport en ferait (identité, autorisation d'envoi privé,
#   préférences pour les rappels), l'heure de départ « pas avant » et, pour
#   le deuxième message et les suivants d'un même destinataire, l'heure
#   prévue avec l'écart de 10 minutes. N'écrit rien dans
#   la vraie base.
# delivery-status --on J | --ambiguous : état des livraisons et journal
#   nm_delivery_log, sans texte ni numéro. N'écrit rien.

import reminder_policy  # noqa: E402

KIND_LABELS = {
    "cleaning_announcement": "annonce au groupe",
    "introduction": "présentation",
    "cleaning_assignment": "répartition",
    "cleaning_reminder": "rappel",
}


def table_present(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,),
    ).fetchone() is not None


def transport_view(db, delivery, settings):
    """Ce que productionOutboxSender.js ferait de cette livraison
    (hors fenêtre horaire et connexion)."""

    if delivery["audience"] == "group":
        return "groupe : envoyée si HOUSEKEEPER_DELIVERY_GROUP_ENABLED=true"

    member = db.execute(
        """
        SELECT m.whatsapp_id, m.active, i.status,
               i.private_delivery_enabled, i.intro_sent_at
        FROM members AS m
        LEFT JOIN hk_member_identity AS i ON i.member_id = m.id
        WHERE m.id = ?
        """,
        (delivery["member_id"],),
    ).fetchone()

    if member is None or member["active"] != 1:
        return "écartée : membre inactif"
    if member["status"] is None or member["whatsapp_id"] is None:
        return "écartée : identité non importée"
    # Housekeeper écrit en premier : configured suffit pour l'envoi.
    if member["status"] not in ("configured", "verified"):
        return f"écartée : identité {member['status']} (inutilisable pour l'envoi)"
    if member["private_delivery_enabled"] != 1:
        return "écartée : envoi privé non autorisé (comms_admin enable-delivery)"

    if delivery["preference_applies"]:
        if not table_present(db, "hk_reminder_preferences"):
            return "envoyée (aucune préférence enregistrée)"

        decision = reminder_policy.evaluate(
            db, member["whatsapp_id"],
            date.fromisoformat(delivery["delivery_day"]), "cleaning_reminder",
        )

        if not decision["send_reminder"]:
            return (
                "écartée : rappel coupé par la préférence "
                f"n°{decision['preference_id']} ({decision['scope']})"
            )

        if decision["preference_id"]:
            return (
                "envoyée : préférence "
                f"n°{decision['preference_id']} (unmute) appliquée"
            )

    return "envoyée si HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED=true"


def send_order_lines(visible, gap):
    """{clé: ligne « Heure prévue »} pour les messages qui ne sont pas les
    premiers de leur destinataire ce jour-là (le groupe est un destinataire).
    visible : [(livraison, ligne nm_delivery ou None, texte « Transport »)]
    dans l'ordre d'envoi. Ne comptent que les messages qui partiraient (ni
    écartés, ni déjà traités) ; écart de 0 : aucune ligne."""

    if gap <= 0:
        return {}

    chains = {}

    for delivery, existing, transport in visible:
        if transport.startswith("écartée"):
            continue

        if existing is not None and existing["status"] != "planned":
            continue

        chains.setdefault(delivery["member_id"], []).append(delivery)

    result = {}

    for chain in chains.values():
        slots = planned_send_times(
            [
                (d["kind"], date.fromisoformat(d["delivery_day"]))
                for d in chain
            ],
            gap,
        )

        for index, (delivery, slot) in enumerate(zip(chain, slots)):
            if index == 0:
                continue

            if not slot["in_window"]:
                text = (
                    f"vers {slot['at']}, après la fin de la fenêtre d'envoi "
                    f"({WINDOW_END}) : ce message ne partirait pas ce jour-là"
                )
            elif slot["delayed"]:
                text = (
                    f"vers {slot['at']}, {gap} minutes après le message "
                    "précédent (même destinataire)"
                )
            else:
                text = (
                    f"vers {slot['at']} (le message précédent du même "
                    f"destinataire part plus de {gap} minutes avant)"
                )

            result[delivery["delivery_key"]] = "Heure prévue : " + text

    return result


def simulation_copy(path, target):
    """Instantané de la base (lecture seule) dans un fichier temporaire."""

    source = connect_read_only(path)
    copy = sqlite3.connect(target)

    try:
        source.backup(copy)
    finally:
        copy.close()
        source.close()


def run_engine(script, *args):
    """Lance un outil du moteur sur la COPIE de simulation."""

    import subprocess

    result = subprocess.run(
        [sys.executable, "-B", str(Path(__file__).resolve().parent / script),
         *map(str, args)],
        capture_output=True, text=True, timeout=120,
    )

    if result.returncode != 0:
        message = (result.stderr or result.stdout).strip().splitlines()
        return message[-1] if message else f"{script} en échec"

    return None


def preview_messages(path, start, days):
    """
    Simulation en lecture seule : la vraie base est copiée dans un fichier
    temporaire ; sur cette copie seulement, migrate (si besoin) puis, pour
    chaque jour sans grand ménage déjà généré, orchestrator run-once
    --apply (comme le scheduler). Les textes sont ceux que
    prepare-production préparerait ; la ligne « Transport » dit ce que
    l'expéditeur en ferait avec les identités et préférences actuelles.
    """

    import tempfile

    if not path.is_file():
        raise ValueError(f"Base absente : {path}")

    with tempfile.TemporaryDirectory(prefix="hk_preview_") as tmp:
        copy = Path(tmp) / "simulation.sqlite"
        simulation_copy(path, copy)

        lines = [
            "APERÇU — simulation sur une copie temporaire : la vraie base "
            "n'est pas modifiée, aucun message n'est envoyé.",
        ]

        check = sqlite3.connect(copy)
        migrated = table_present(check, "nm_delivery")
        check.close()

        if not migrated:
            error = run_engine("comms_admin.py", "--db", copy, "migrate", "--apply")
            if error:
                raise ValueError(f"Simulation impossible (migrate) : {error}")
            lines.append(
                "Note : comms_admin.py migrate n'est pas encore appliquée sur "
                "la vraie base (appliquée ici sur la copie seulement)."
            )

        introduced = set()
        paused = None
        gap, gap_unreadable = recipient_gap_minutes()

        for offset in range(days):
            day = start + timedelta(days=offset)

            db = connect_read_only(copy)
            try:
                needs_generation = cleaning_cycle(db, day) is None
            except ValueError:
                needs_generation = False
            finally:
                db.close()

            generation_error = None
            if needs_generation:
                generation_error = run_engine(
                    "orchestrator.py", "--db", copy, "run-once",
                    "--on", day.isoformat(), "--apply",
                )

            db = connect_read_only(copy)

            try:
                if paused is None:
                    row = db.execute(
                        "SELECT value FROM hk_settings WHERE name='delivery_paused'"
                    ).fetchone() if table_present(db, "hk_settings") else None
                    paused = "absent" if row is None else row[0]
                    lines.append(
                        f"delivery_paused = {paused} (seule la valeur false "
                        "autorise l'envoi)"
                    )
                    lines.append(
                        "Envois réels : de 10:00 à 21:00, seulement avec "
                        "HOUSEKEEPER_DELIVERY_MODE=live ; les rappels du lundi "
                        "au vendredi partent à partir de 18:00."
                    )

                    if gap > 0:
                        spacing = (
                            "Écart entre deux messages au même destinataire "
                            "(une conversation privée, ou le groupe) : au "
                            f"moins {gap} minutes ; destinataires différents : "
                            "3 secondes. Réglage lu dans cet environnement "
                            f"({RECIPIENT_GAP_ENV}, {RECIPIENT_GAP_MINUTES} "
                            "par défaut, 0 pour désactiver) ; l'agent "
                            "applique le sien."
                        )
                    else:
                        spacing = (
                            "Écart entre deux messages au même destinataire "
                            f"désactivé ({RECIPIENT_GAP_ENV}=0) ; "
                            "destinataires différents : 3 secondes."
                        )

                    if gap_unreadable:
                        spacing += (
                            " ATTENTION : valeur illisible, "
                            f"{RECIPIENT_GAP_MINUTES} minutes appliquées."
                        )

                    lines.append(spacing)

                cycle, deliveries, warnings = plan_production(db, day)
                lines.append("")
                lines.append(f"=== {texts.french_day(day)} ({day.isoformat()}) ===")

                if generation_error:
                    lines.append(
                        "ATTENTION : génération simulée du grand ménage "
                        f"impossible ({generation_error})."
                    )

                if cycle is None:
                    lines.append("Aucun grand ménage en cours : aucun message.")
                    continue

                for warning in warnings:
                    if warning != SILENCE_WARNING:
                        lines.append(f"ATTENTION : {warning}")

                shown = 0
                visible = []

                for delivery in deliveries:
                    if delivery["kind"] == "introduction":
                        if delivery["member_id"] in introduced:
                            continue
                        introduced.add(delivery["member_id"])

                    existing = db.execute(
                        "SELECT status FROM nm_delivery WHERE delivery_key = ?",
                        (delivery["delivery_key"],),
                    ).fetchone()

                    visible.append((
                        delivery, existing,
                        transport_view(db, delivery, paused),
                    ))

                order = send_order_lines(visible, gap)

                for delivery, existing, transport in visible:
                    who = delivery["member"] or "groupe"
                    state = (
                        "pas encore préparée" if existing is None
                        else f"déjà en base, statut {existing['status']}"
                    )

                    lines.append("")
                    lines.append(
                        f"[{who}] {KIND_LABELS[delivery['kind']]} "
                        f"({delivery['delivery_key']}) ; {state}"
                    )
                    lines.append(
                        "Départ : à partir de " + delivery["not_before"]
                    )
                    lines.append("Transport : " + transport)

                    if delivery["delivery_key"] in order:
                        lines.append(order[delivery["delivery_key"]])

                    lines.append(delivery["body"])
                    shown += 1

                if SILENCE_WARNING in warnings:
                    lines.append(
                        "Jour de fête : aucun message spontané ce jour-là."
                    )
                elif not shown:
                    lines.append("Aucun message ce jour (pas de rappel prévu).")

            finally:
                db.close()

        return "\n".join(lines)


def delivery_status(path, day=None, ambiguous=False):
    db = connect_read_only(path)

    try:
        require_production_tables(db)

        if ambiguous:
            rows = db.execute(
                """
                SELECT d.*, m.name AS member
                FROM nm_delivery AS d
                LEFT JOIN members AS m ON m.id = d.member_id
                WHERE d.status = 'ambiguous'
                ORDER BY d.delivery_day, d.delivery_key
                """
            ).fetchall()
        else:
            rows = db.execute(
                """
                SELECT d.*, m.name AS member
                FROM nm_delivery AS d
                LEFT JOIN members AS m ON m.id = d.member_id
                WHERE d.delivery_day = ?
                ORDER BY d.audience != 'group', d.member_id, d.priority
                """,
                (day.isoformat(),),
            ).fetchall()

        result = []

        for row in rows:
            log = [
                {
                    "event": entry["event"],
                    "reason": entry["reason"],
                    "at": entry["happened_at"],
                }
                for entry in db.execute(
                    "SELECT event, reason, happened_at FROM nm_delivery_log "
                    "WHERE delivery_key = ? ORDER BY id",
                    (row["delivery_key"],),
                )
            ]

            result.append({
                "delivery_key": row["delivery_key"],
                "kind": row["kind"],
                "member": row["member"] or "groupe",
                "delivery_day": row["delivery_day"],
                "status": row["status"],
                "reason": row["status_reason"],
                "sent_at": row["sent_at"],
                "log": log,
            })

        return {
            "day": None if day is None else day.isoformat(),
            "ambiguous_only": ambiguous,
            "deliveries": result,
            "read_only": True,
        }

    finally:
        db.close()


# ============================================================
# COMMANDES
# ============================================================

def main():
    parser = argparse.ArgumentParser(
        description=__doc__
    )

    parser.add_argument(
        "--db",
        type=Path,
        default=DEFAULT_DB,
    )

    commands = parser.add_subparsers(
        dest="command",
        required=True,
    )

    commands.add_parser("init")

    prepare_cmd = commands.add_parser("prepare")

    prepare_cmd.add_argument(
        "--on",
        required=True,
        type=date.fromisoformat,
    )

    prepare_cmd.add_argument(
        "--apply",
        action="store_true",
    )

    private_cmd = commands.add_parser(
        "test-private"
    )

    private_cmd.add_argument(
        "--key",
        required=True,
    )

    group_cmd = commands.add_parser(
        "test-group"
    )

    group_cmd.add_argument(
        "--key",
        required=True,
    )

    commands.add_parser("queue")

    production_cmd = commands.add_parser(
        "prepare-production",
        help="Livraisons de production du jour (nm_delivery), sans envoi.",
    )

    production_cmd.add_argument(
        "--on",
        required=True,
        type=date.fromisoformat,
    )

    production_cmd.add_argument(
        "--apply",
        action="store_true",
    )

    preview_cmd = commands.add_parser(
        "preview-messages",
        help="Lecture seule : textes qui partiraient, jour par jour.",
    )

    preview_cmd.add_argument(
        "--on",
        required=True,
        type=date.fromisoformat,
    )

    preview_cmd.add_argument(
        "--days",
        type=int,
        default=1,
        choices=range(1, 15),
        metavar="1..14",
    )

    status_cmd = commands.add_parser(
        "delivery-status",
        help="Lecture seule : état des livraisons et journal, sans texte.",
    )

    which = status_cmd.add_mutually_exclusive_group(required=True)
    which.add_argument("--on", type=date.fromisoformat)
    which.add_argument("--ambiguous", action="store_true")

    args = parser.parse_args()

    try:
        if args.command == "preview-messages":
            print(preview_messages(
                args.db.expanduser().resolve(), args.on, args.days,
            ))
            return

        if args.command == "delivery-status":
            print(json.dumps(
                delivery_status(
                    args.db.expanduser().resolve(),
                    args.on, args.ambiguous,
                ),
                ensure_ascii=False,
                indent=2,
            ))
            return

        if args.command == "prepare-production":
            # Pas de prepare() : aucune écriture en dry-run.
            print(
                json.dumps(
                    prepare_production(
                        args.db.expanduser().resolve(),
                        args.on,
                        args.apply,
                    ),
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return

        db = connect(args.db)

        try:
            prepare(db)

            if args.command == "init":
                print(
                    "nm_outbox initialisée. "
                    "Aucun envoi WhatsApp."
                )

            elif args.command == "prepare":
                result = prepare_day(
                    db,
                    args.on,
                    args.apply,
                )

                print(
                    json.dumps(
                        result,
                        ensure_ascii=False,
                        indent=2,
                    )
                )

            elif args.command in (
                "test-private",
                "test-group",
            ):
                destination = (
                    "self"
                    if args.command == "test-private"
                    else "group"
                )

                if destination == "self":
                    body = (
                        "TEST HOUSEKEEPER : "
                        "essai privé, aucune tâche réelle."
                    )

                else:
                    body = (
                        "TEST HOUSEKEEPER : "
                        "essai dans le groupe, "
                        "aucune tâche réelle."
                    )

                queue_test(
                    db,
                    destination,
                    body,
                    args.key,
                )

            elif args.command == "queue":
                print(
                    json.dumps(
                        queue_view(db),
                        ensure_ascii=False,
                        indent=2,
                    )
                )

        finally:
            db.close()

    except (
        ValueError,
        sqlite3.Error,
    ) as exc:
        parser.exit(
            1,
            f"Erreur : {exc}\n",
        )


if __name__ == "__main__":
    main()
