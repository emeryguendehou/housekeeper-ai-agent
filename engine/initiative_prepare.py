#!/usr/bin/env python3
"""
Housekeeper AI Agent — Initiative de contact du bot (F8a, plan
docs/architecture/phase6d-f7-f8-c2-c3.md, sections 4 et 9).

Détection pure des situations où le bot écrit de lui-même, en privé. Un
message d'initiative INFORME, il n'exécute rien. Ce module ne fait que lire
(tables du grand ménage, journal des livraisons, préférences de rappel) :
l'écriture des livraisons est faite par obligations_prepare.prepare, dans un
bloc isolé, seulement si l'interrupteur initiative est allumé.

Cas construits (F8a), chacun avec son interrupteur, tous éteints par défaut :
  overdue_task  les tâches du grand ménage non notées faites après l'échéance
                effective, au responsable, le dimanche qui suit l'échéance,
                un seul message par personne et par cycle qui cite toutes ses
                tâches en retard (état « en_retard » de C2, donc cycle encore
                déclarable ; E02 story 2.3) ;
  mop_blocked   la veille de l'échéance effective, aspirateur et serpillière
                encore ouverts, au titulaire de l'aspirateur (seulement si
                aucun rappel du grand ménage n'est déjà prévu ce jour-là,
                réglable dans config/initiative.json).
Cas réservés à F8b, non construits : agreement_expiring, rule_vote_pending,
commitment_day.

Règles communes (valeurs de config/initiative.json, décidées par délégation) :
- TOUJOURS privé (imposé par le code, jamais une valeur de configuration) ;
- au plus 1 initiative par personne et par jour, 3 sur 7 jours glissants (le
  jour et les 6 précédents), comptées sur les livraisons parties, ambiguës ou
  réservées ; les initiatives restent comptées dans le plafond de 3 messages
  d'obligations par jour (contrôlé par le transport) ;
- départ à l'heure des rappels (send_windows.reminder_hours : 18:00 du lundi
  au vendredi, 10:00 le week-end), dans la fenêtre 10:00-21:00 ;
- priorité entre cas le même jour : liste « priority » de la configuration ;
- une préférence « plus de rappels » active du grand ménage bloque overdue_task
  et mop_blocked (fermé en cas de doute : préférence illisible = rien) ;
- clés ob:initiative:<cas>:<référence>:m<membre> : jamais deux fois le même
  cycle pour une même personne (référence = dimanche du cycle). Les tâches
  déjà relancées sous l'ancien format (une clé par tâche, référence
  <dimanche>_<tâche>) ne sont jamais citées de nouveau ;
- jours de fête (E02 story 2.2) : un jour de silence, aucune initiative ;
- aucun deux-points dans un texte, aucun numéro, aucun envoi.

Commande (lecture seule, aucune écriture, aucun envoi) :
  python3 engine/initiative_prepare.py preview --on 2026-12-20 --days 14
montre ce qui serait préparé, interrupteurs ignorés, sur la base telle
qu'elle est (les tâches ouvertes ne changent pas pendant l'aperçu).
"""

import argparse
import json
import sqlite3
import sys

from datetime import date, timedelta
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import cleaning_outcomes as outcomes  # noqa: E402
import cycle_deadlines  # noqa: E402
import jours_silence  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402

from admin_ops import (  # noqa: E402
    connect_read,
    print_result,
    table_exists,
    today_paris,
)


ROOT = ENGINE_DIR.parent
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"
DEFAULT_CONFIG = ROOT / "config" / "initiative.json"

OBLIGATION = "initiative"
KIND = "initiative"
MASTER_SWITCH = "initiative"

CASES = ("overdue_task", "mop_blocked")
RESERVED_CASES = ("agreement_expiring", "rule_vote_pending", "commitment_day")
ALL_CASES = ("agreement_expiring", "rule_vote_pending", "overdue_task",
             "mop_blocked", "commitment_day")
PRIORITY_VALUE = 3
SENT_STATUSES = rules.SENT_STATUSES
TASK_ORDER = ("bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop")
ROLLING_DAYS = 7


class InitiativeConfigError(ValueError):
    """Configuration de l'initiative invalide (message en français)."""


# ============================================================
# CONFIGURATION (jumelle de app/src/initiative.js)
# ============================================================

DEFAULTS = {
    "max_per_member_per_day": 1,
    "max_per_member_per_7_days": 3,
    "priority": list(ALL_CASES),
    "preference_blocks": ["overdue_task", "mop_blocked"],
    "overdue_task": {"repeat": "once"},
    "mop_blocked": {"skip_when_cleaning_reminder": True},
}


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def validate_config(config):
    """Configuration complète (valeurs absentes = valeurs du code), ou
    InitiativeConfigError. Toute clé inconnue (hors préfixe _) est refusée."""

    if not isinstance(config, dict):
        raise InitiativeConfigError("initiative.json doit être un objet.")

    unknown = [k for k in config if not k.startswith("_") and k not in DEFAULTS]

    if unknown:
        raise InitiativeConfigError("Clé inconnue : " + ", ".join(sorted(unknown)) + ".")

    merged = json.loads(json.dumps(DEFAULTS))

    for key, value in config.items():
        if not key.startswith("_"):
            merged[key] = value

    for key, low, high in (
        ("max_per_member_per_day", 1, 3),
        ("max_per_member_per_7_days", 1, 21),
    ):
        if not _is_int(merged[key]) or not low <= merged[key] <= high:
            raise InitiativeConfigError(f"{key} : entier de {low} à {high} attendu.")

    if merged["max_per_member_per_day"] > merged["max_per_member_per_7_days"]:
        raise InitiativeConfigError(
            "max_per_member_per_day ne peut pas dépasser max_per_member_per_7_days."
        )

    priority = merged["priority"]

    if not isinstance(priority, list) or sorted(priority) != sorted(ALL_CASES):
        raise InitiativeConfigError(
            "priority : liste des cinq cas, chacun une fois (" + ", ".join(ALL_CASES) + ")."
        )

    blocks = merged["preference_blocks"]

    if (
        not isinstance(blocks, list)
        or any(b not in ALL_CASES for b in blocks)
        or len(set(blocks)) != len(blocks)
    ):
        raise InitiativeConfigError(
            "preference_blocks : liste de cas distincts attendue."
        )

    overdue = merged["overdue_task"]

    if (
        not isinstance(overdue, dict)
        or any(not k.startswith("_") and k != "repeat" for k in overdue)
        or overdue.get("repeat") != "once"
    ):
        raise InitiativeConfigError(
            "overdue_task.repeat : seule la valeur once est prise en charge."
        )

    mop = merged["mop_blocked"]

    if (
        not isinstance(mop, dict)
        or any(not k.startswith("_") and k != "skip_when_cleaning_reminder" for k in mop)
        or not isinstance(mop.get("skip_when_cleaning_reminder"), bool)
    ):
        raise InitiativeConfigError(
            "mop_blocked.skip_when_cleaning_reminder : booléen attendu."
        )

    return merged


def load_config(path=None):
    path = Path(path) if path else DEFAULT_CONFIG

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise InitiativeConfigError(f"Configuration introuvable : {path}") from exc
    except json.JSONDecodeError as exc:
        raise InitiativeConfigError(f"Configuration illisible ({path}) : {exc}") from exc

    return validate_config(raw)


# ============================================================
# CLÉS, ÉTATS ET RÈGLES PURES (jumelles de app/src/initiative.js)
# ============================================================

def switch_name(case):
    return f"initiative.{case}"


def delivery_key(case, ref, member_id):
    return f"ob:initiative:{case}:{ref}:m{member_id}"


def case_of_key(key):
    """Cas d'une clé ob:initiative:<cas>:<réf>:m<id>, ou None."""

    parts = str(key).split(":")

    if len(parts) != 5 or parts[0] != "ob" or parts[1] != "initiative":
        return None

    return parts[2] if parts[2] in ALL_CASES else None


def state_ref(case, *parts):
    return "|".join((case, *(str(p) for p in parts)))


def next_sunday_after(day):
    """Premier dimanche strictement après le jour."""

    day = rules.parse_day(day)

    return day + timedelta(days=(6 - day.weekday()) % 7 or 7)


def ordered_tasks(tasks):
    return sorted(
        tasks,
        key=lambda t: TASK_ORDER.index(t["task_code"])
        if t["task_code"] in TASK_ORDER else len(TASK_ORDER),
    )


def detect(cycles, day, config, sent_tasks=frozenset()):
    """Situations du jour, sans plafond ni préférence. cycles : sortie de
    cleaning_outcomes.load_cycles annotée par annotate_declarable. Retourne
    [{case, ref, member, task_code, deadline, sunday, state_ref}], dans
    l'ordre des tâches ; pour overdue_task, une seule situation par cycle et
    par personne (E02 story 2.3), task_code est la première tâche en retard et
    task_codes toutes (dans l'ordre des tâches). sent_tasks : tâches déjà
    relancées sous l'ancien format, {(dimanche, tâche, membre)}, exclues.
    Fonction pure."""

    day = rules.parse_day(day)
    found = []

    for cycle in cycles:
        deadline = rules.parse_day(cycle["deadline"])
        sunday = rules.parse_day(cycle["sunday"])

        # overdue_task : le dimanche qui suit l'échéance effective, un seul
        # message par personne et par cycle, qui cite toutes ses tâches en
        # retard. La clé et la référence d'état gardent la forme d'avant
        # (première tâche), que l'agent revérifie encore à l'envoi.
        if next_sunday_after(deadline) == day:
            late = {}

            for task in ordered_tasks(cycle["tasks"]):
                if not task.get("assigned_to"):
                    continue

                if outcomes.cleaning_outcome(task, cycle, day) != outcomes.OUTCOME_OVERDUE:
                    continue

                if (cycle["sunday"], task["task_code"], task["assigned_to"]) in sent_tasks:
                    continue

                late.setdefault(task["assigned_to"], []).append(task["task_code"])

            for member, codes in late.items():
                found.append({
                    "case": "overdue_task",
                    "ref": cycle["sunday"],
                    "member": member,
                    "task_code": codes[0],
                    "task_codes": codes,
                    "deadline": cycle["deadline"],
                    "sunday": cycle["sunday"],
                    "state_ref": state_ref(
                        "overdue_task", cycle["sunday"], codes[0],
                        member, cycle["deadline"],
                    ),
                })

        # mop_blocked : la veille de l'échéance effective.
        if deadline - timedelta(days=1) == day and sunday <= day:
            vacuum = next(
                (t for t in cycle["tasks"] if t["task_code"] == "vacuum_deep"), None
            )
            mop = next((t for t in cycle["tasks"] if t["task_code"] == "mop"), None)

            if (
                vacuum is not None and mop is not None
                and vacuum.get("assigned_to")
                and vacuum["status"] in outcomes.OPEN_STATUSES
                and outcomes.cleaning_outcome(mop, cycle, day) == outcomes.OUTCOME_BLOCKED
            ):
                found.append({
                    "case": "mop_blocked",
                    "ref": cycle["sunday"],
                    "member": vacuum["assigned_to"],
                    "task_code": "vacuum_deep",
                    "deadline": cycle["deadline"],
                    "sunday": cycle["sunday"],
                    "state_ref": state_ref(
                        "mop_blocked", cycle["sunday"], vacuum["assigned_to"],
                        cycle["deadline"],
                    ),
                })

    return found


def cleaning_reminder_planned(cycle, day, silence=None, db=None, member=None):
    """Un rappel du grand ménage est-il prévu ce jour-là pour ce cycle
    (cadence lundi, mercredi, vendredi, samedi, plus le jour de l'échéance) ?
    silence : jours de silence des fêtes (jours_silence.py), un rappel d'un
    jour de silence passe au dernier jour parlant avant lui.

    Avec db (E02 story 2.5) et la fonction rappels_avancement allumée, la
    réponse est toujours « non » : le rappel du jour peut être sauté après la
    préparation de 09:45 (déclaration entre 09:45 et l'envoi, déclaration
    annulée), donc le message « serpillière bloquée » est toujours préparé la
    veille de l'échéance ; c'est l'agent qui décide à l'envoi, à partir du
    rappel réellement présent dans nm_delivery (initiative.js,
    cleaningReminderPlanned). Au plus un message par personne pour ce moment.
    Sans db, ou fonction éteinte, rien ne change. member n'est plus utilisé,
    il reste dans la signature pour les appelants existants."""

    day = rules.parse_day(day)
    sunday = rules.parse_day(cycle["sunday"])
    cadence = (
        cycle_deadlines.reminder_cadence(db) if db is not None
        else cycle_deadlines.REMINDER_CADENCE
    )

    if db is not None and cadence == cycle_deadlines.AVANCEMENT_CADENCE:
        return False

    jours = cycle_deadlines.jours_de_rappel(db, day, cadence) if db is not None else None

    return day in cycle_deadlines.reminder_days(
        sunday, rules.parse_day(cycle["deadline"]), cadence, silence, jours=jours,
    )


def window_start(day):
    return rules.parse_day(day) - timedelta(days=ROLLING_DAYS - 1)


def cap_status(history, member, day, config):
    """(restant, raison) : combien d'initiatives de plus ce membre peut
    recevoir ce jour, sinon la raison (cap_day, cap_week). history : lignes
    {member, day} des initiatives parties, ambiguës ou réservées."""

    day = rules.parse_day(day)
    first = window_start(day)
    mine = [
        rules.parse_day(h["day"]) for h in history if h["member"] == member
    ]
    today = sum(1 for d in mine if d == day)
    week = sum(1 for d in mine if first <= d <= day)
    per_day = config["max_per_member_per_day"]
    per_week = config["max_per_member_per_7_days"]

    if today >= per_day:
        return 0, "cap_day"

    if week >= per_week:
        return 0, "cap_week"

    return min(per_day - today, per_week - week), None


# ============================================================
# LECTURE EN BASE
# ============================================================

def load_history(db, day):
    """Initiatives parties, ambiguës ou réservées dans la fenêtre glissante
    de 7 jours se terminant au jour donné. Table absente : liste vide."""

    if not table_exists(db, "ob_delivery"):
        return []

    placeholders = ", ".join("?" for _ in SENT_STATUSES)
    rows = db.execute(
        f"""
        SELECT d.delivery_key, d.delivery_day, m.name AS member
        FROM ob_delivery AS d
        LEFT JOIN members AS m ON m.id = d.member_id
        WHERE d.kind = ? AND d.status IN ({placeholders})
          AND d.delivery_day >= ? AND d.delivery_day <= ?
        """,
        (KIND, *SENT_STATUSES, window_start(day).isoformat(),
         rules.parse_day(day).isoformat()),
    ).fetchall()

    return [
        {"key": row["delivery_key"], "member": row["member"], "day": row["delivery_day"]}
        for row in rows if row["member"] is not None
    ]


def preference_allows(db, member, day):
    """Faux si une préférence « plus de rappels » du grand ménage est active ce
    jour-là pour ce membre. Fermé en cas de doute : toute erreur de lecture
    compte comme « bloqué »."""

    if not table_exists(db, "hk_reminder_preferences"):
        return True

    try:
        import reminder_policy

        result = reminder_policy.evaluate_for_member(
            db, member, rules.parse_day(day), "cleaning_reminder"
        )

        return bool(result["send_reminder"])
    except (ValueError, KeyError, TypeError, AttributeError, sqlite3.Error):
        return False


def load_sent_overdue(db):
    """Tâches déjà relancées sous l'ancien format (une clé par tâche,
    ob:initiative:overdue_task:<dimanche>_<tâche>:m<id>), parties, ambiguës ou
    réservées : {(dimanche, tâche, membre)}. Elles ne sont jamais relancées de
    nouveau. Table absente : vide."""

    if not table_exists(db, "ob_delivery"):
        return frozenset()

    placeholders = ", ".join("?" for _ in SENT_STATUSES)
    found = set()

    for row in db.execute(
        f"""
        SELECT delivery_key, state_ref FROM ob_delivery
        WHERE kind = ? AND status IN ({placeholders})
          AND delivery_key LIKE 'ob:initiative:overdue_task:%'
        """,
        (KIND, *SENT_STATUSES),
    ).fetchall():
        parts = str(row["delivery_key"]).split(":")
        state = str(row["state_ref"]).split("|")

        if len(parts) != 5 or "_" not in parts[3] or len(state) < 4:
            continue

        sunday, _, code = parts[3].partition("_")
        found.add((sunday, code, state[3]))

    return frozenset(found)


def desired_initiatives(
    db, rules_config, config, day, members, switches, history=None,
    all_cases=False, sent_tasks=None,
):
    """Initiatives à préparer le jour donné. Retourne (livraisons, notes) :
    mêmes champs que obligations_prepare.desired_reminders, plus "case".
    Seuls les cas dont l'interrupteur est allumé sont préparés (all_cases :
    aperçu, interrupteurs ignorés). Lecture seule."""

    day = rules.parse_day(day)
    iso = day.isoformat()
    notes = []
    enabled = [
        c for c in CASES if all_cases or switches.get(switch_name(c))
    ]

    if not enabled:
        return [], notes

    # Jours de fête (E02 story 2.2) : seulement si la fonction silence_fetes
    # est allumée et que les règles listent des jours. Un jour de silence, le
    # bot n'écrit pas de lui-même.
    silence = jours_silence.lire(db, day)

    if jours_silence.est_silencieux(silence, day):
        notes.append({
            "kind": KIND, "obligation": OBLIGATION,
            "reason": jours_silence.MOTIF_SILENCE, "day": iso,
        })

        return [], notes

    cycles = outcomes.annotate_declarable(outcomes.load_cycles(db), iso)
    by_sunday = {c["sunday"]: c for c in cycles}
    history = load_history(db, day) if history is None else history
    sent_tasks = load_sent_overdue(db) if sent_tasks is None else sent_tasks
    not_before = rules.reminder_not_before(rules_config, day)
    candidates = []

    for item in detect(cycles, day, config, sent_tasks):
        if item["case"] not in enabled:
            continue

        cycle = by_sunday[item["sunday"]]

        if (
            item["case"] == "mop_blocked"
            and config["mop_blocked"]["skip_when_cleaning_reminder"]
            and cleaning_reminder_planned(
                cycle, day, silence, db=db, member=item["member"],
            )
        ):
            notes.append({
                "kind": KIND, "obligation": OBLIGATION, "case": item["case"],
                "member": item["member"], "reason": "cleaning_reminder_planned",
                "day": iso,
            })
            continue

        if item["member"] not in members:
            notes.append({
                "kind": KIND, "obligation": OBLIGATION, "case": item["case"],
                "reason": "member_unknown", "day": iso,
            })
            continue

        if item["case"] in config["preference_blocks"] and not preference_allows(
            db, item["member"], day
        ):
            notes.append({
                "kind": KIND, "obligation": OBLIGATION, "case": item["case"],
                "member": item["member"], "reason": "preference_off", "day": iso,
            })
            continue

        candidates.append(item)

    priority = config["priority"]
    order = rules_config["order"]
    candidates.sort(key=lambda i: (
        priority.index(i["case"]),
        order.index(i["member"]) if i["member"] in order else len(order),
        i["ref"],
    ))
    deliveries = []
    chosen_per_member = {}

    for item in candidates:
        name = item["member"]
        left, reason = cap_status(history, name, day, config)
        left -= chosen_per_member.get(name, 0)

        if left <= 0:
            notes.append({
                "kind": KIND, "obligation": OBLIGATION, "case": item["case"],
                "member": name, "day": iso,
                "reason": reason or "one_per_day",
            })
            continue

        chosen_per_member[name] = chosen_per_member.get(name, 0) + 1
        member = members[name]

        if item["case"] == "overdue_task":
            body = texts.overdue_text(
                name, item["task_codes"], item["deadline"],
            )
        else:
            body = texts.mop_blocked_text(name, item["deadline"])

        deliveries.append({
            "delivery_key": delivery_key(item["case"], item["ref"], member["id"]),
            "obligation": OBLIGATION,
            "kind": KIND,
            "audience": "member",
            "member_id": member["id"],
            "member": name,
            "delivery_day": iso,
            "target_day": item["deadline"],
            "not_before": not_before,
            "state_ref": item["state_ref"],
            "body": body,
            "preference_scope": OBLIGATION,
            "priority": PRIORITY_VALUE,
            "case": item["case"],
        })

    return deliveries, notes


# ============================================================
# APERÇU (lecture seule)
# ============================================================

def load_members(db):
    return {
        row["name"]: {"id": row["id"], "name": row["name"]}
        for row in db.execute("SELECT id, name FROM members WHERE active = 1")
    }


def command_preview(args):
    path = args.db.expanduser().resolve()
    config = load_config(args.config)
    start = rules.parse_day(args.on) if args.on else today_paris()
    rules_config = rules.load_config(args.rules_config, db=path, jour=start)

    if not 1 <= args.days <= 60:
        raise ValueError("--days doit être compris entre 1 et 60.")

    db = connect_read(path)

    try:
        members = load_members(db)
        history = load_history(db, start)
        days = []

        for offset in range(args.days):
            day = start + timedelta(days=offset)
            day_history = history + [
                h for h in load_history(db, day) if h not in history
            ]
            deliveries, notes = desired_initiatives(
                db, rules_config, config, day, members, {}, day_history,
                all_cases=True,
            )

            for item in deliveries:
                history.append({
                    "key": item["delivery_key"], "member": item["member"],
                    "day": item["delivery_day"],
                })

            days.append({
                "day": day.isoformat(),
                "messages": [
                    {
                        "delivery_key": d["delivery_key"],
                        "case": d["case"],
                        "member": d["member"],
                        "not_before": d["not_before"],
                        "body": d["body"],
                    }
                    for d in deliveries
                ],
                "notes": notes,
            })
    finally:
        db.close()

    return {
        "apercu": True,
        "interrupteurs_ignores": True,
        "jours": days,
        "total": sum(len(d["messages"]) for d in days),
        "messages_sent": 0,
    }


def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--config", type=Path, default=None,
                        help="config/initiative.json par défaut")
    parser.add_argument("--rules-config", type=Path, default=None,
                        help="config/obligations.json par défaut")
    commands = parser.add_subparsers(dest="command", required=True)
    preview = commands.add_parser(
        "preview",
        help="aperçu en lecture seule des initiatives préparées (interrupteurs ignorés)",
    )
    preview.add_argument("--on", default=None, help="premier jour AAAA-MM-JJ")
    preview.add_argument("--days", type=int, default=14)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()

    print_result(
        parser, {"preview": command_preview}[args.command], args,
        (OSError, InitiativeConfigError, rules.ConfigError),
    )


if __name__ == "__main__":
    main()
