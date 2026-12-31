#!/usr/bin/env python3
"""
Housekeeper AI Agent — Préparation des messages d'obligations (phase 6,
étapes E6 et E8).

Prépare, une fois par jour (09:45, étape protégée du scheduler), les
livraisons de la table additive ob_delivery. Aucun envoi : l'expéditeur de
l'agent (productionOutboxSender.js, passe « obligations ») les envoie
entre 10:00 et 21:00, sous ses propres contrôles. nm_delivery (schéma figé)
n'est jamais lu pour écrire ni modifié.

Messages préparés (volets) :
- « veille » (kind calendar_reminder, privé) : le jour J, au titulaire du
  jour J+1, à partir de 18:00, tous les jours, week-end compris. Clé
  ob:shutters:eve:<J+1>:m<id>. Interrupteur shutters.reminders.
- « répartition » (kind weekly_planning, groupe) : le dimanche J, qui ouvre
  quels jours de J+1 à J+7, à partir de 10:05. Clé ob:shutters:week:<J+1>.
  Interrupteur shutters.planning.

Rappels des tours (étapes E7, E9 et E10 ;
interrupteurs éteints par défaut, tous privés, jamais dans le groupe) :
- textiles (kind turn_nudge, laundry.reminders) : le samedi, hors semaine de
  grand ménage, au titulaire de la rotation du samedi ;
- aspirateur d'entretien (turn_nudge, vacuum_regular.reminders) : 3 jours
  après le dernier passage noté, puis le lendemain ; sans déclaration, tour
  manqué et la personne suivante est prévenue (rules.cadence_replay, qui lit
  les rappels réellement envoyés) ; continue pendant la semaine de grand
  ménage ;
- déséquilibre (retard_alert, bins.retard et dishwasher.retard) : au
  retardataire à partir de 3 tours d'écart, voir rules.retard_alert_candidates.
  Départ de ces messages : 18:00 du lundi au vendredi, 10:00 le week-end.
  Clés ob:<obligation>:nudge|retard:<jour>:m<id> ; la clé change chaque jour,
  l'état revérifié à l'envoi (state_ref) écarte un message devenu faux.

Règles :
- idempotent : une clé existante n'est jamais dupliquée ; une livraison
  encore planned dont le contenu a changé est rafraîchie ; une livraison
  envoyée, ambiguë ou réservée n'est jamais touchée ;
- remplacement (ob_calendar_overrides) : seul le remplaçant est prévenu ;
  la livraison planned de l'ancien titulaire est écartée (skipped,
  « replaced ») et rétablie si le remplacement est révoqué ;
- aucun message pour un jour déjà passé (le jour de préparation ne peut pas
  être antérieur à aujourd'hui) ;
- titulaire déjà passé : si « volets ouverts » est déjà enregistré pour le
  jour visé, aucune veille n'est préparée ;
- tout est fermé par défaut : obligations.prepare, puis l'interrupteur de
  chaque message. Tables absentes : sortie immédiate, sans erreur ;
- vacances et une seule personne restante (E04 T5, fonction « vacances »
  éteinte par défaut) : aucun message pour un membre absent ce jour-là, aucun
  rappel un jour sans tour (tout le monde absent, ou un seul présent quand la
  règle absences.seul_present vaut « libre »), le planning des volets omet les
  jours sans titulaire. Éteinte, ou sans absence, rien ne change.

Écritures : uniquement ob_delivery et ob_delivery_log, sous BEGIN IMMEDIATE.
Le journal ne contient ni texte ni numéro.
"""

import json
import sqlite3
import sys

from datetime import date, datetime, timedelta
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import absences as absences_mod  # noqa: E402  (E04 T5)
import fonctions  # noqa: E402
import foyer  # noqa: E402
import jours_silence  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402
import tours_lecture  # noqa: E402

from admin_ops import (  # noqa: E402
    TZ,
    connect_read,
    connect_write,
    table_columns,
    table_exists,
    timestamp,
    today_paris,
)


OBLIGATION = "shutters"
KIND_EVE = "calendar_reminder"
KIND_WEEK = "weekly_planning"
KIND_NUDGE = rules.KIND_TURN_NUDGE
KIND_RETARD = rules.KIND_RETARD_ALERT
KIND_SWITCH = {
    KIND_EVE: "reminders",
    KIND_WEEK: "planning",
    KIND_NUDGE: "reminders",
    KIND_RETARD: "retard",
}
KINDS = (KIND_EVE, KIND_WEEK)
# Rappels des tours (E7, E9, E10) : textiles et aspirateur d'entretien
# (turn_nudge, interrupteur <obligation>.reminders), déséquilibre des
# poubelles et du lave-vaisselle (retard_alert, <obligation>.retard).
REMINDER_KINDS = (KIND_NUDGE, KIND_RETARD)
MASTER_SWITCH = "obligations.prepare"
# Initiatives du bot (F8a) : interrupteur maître, un par cas en plus
# (initiative.overdue_task, initiative.mop_blocked).
INITIATIVE_SWITCH = "initiative"
INITIATIVE_KIND = "initiative"
# Messages spontanés qu'un jour de fête fait taire (E02 story 2.2) : veille et
# planning des volets, rappels des tours, déséquilibre, initiatives du bot.
SPONTANEOUS_KINDS = (KIND_EVE, KIND_WEEK, KIND_NUDGE, KIND_RETARD, INITIATIVE_KIND)

INPUT_TABLES = (
    "members", "ob_switches", "ob_events", "ob_event_voids",
    "ob_calendar_overrides", "ob_baselines",
)
DELIVERY_TABLES = ("ob_delivery", "ob_delivery_log", "ob_sender_lease")
# Motifs d'écart propres aux vacances (E04 T5) : une absence annulée, ou une
# personne revenue, remet le message en route.
MOTIF_ABSENT = "absent"
MOTIF_VACANCES = "vacances"
REASONS_REINSTATE = ("replaced", "no_longer_needed", MOTIF_ABSENT, MOTIF_VACANCES)

HINT = "obligations_admin.py migrate --apply"


# ============================================================
# CLÉS ET ÉTATS (règles pures, jumelles de obligationOutbox.js)
# ============================================================

def switch_name(kind, obligation=OBLIGATION):
    return f"{obligation}.{KIND_SWITCH[kind]}"


def nudge_key(obligation, day, member_id):
    """Rappel d'un tour (textiles, aspirateur) : une clé par jour et par
    personne, pour qu'un rappel écarté un jour (plafond, état changé) ne
    bloque jamais celui d'un autre jour."""

    return f"ob:{obligation}:nudge:{day}:m{member_id}"


def retard_key(obligation, day, member_id):
    return f"ob:{obligation}:retard:{day}:m{member_id}"


def eve_key(target_day, member_id):
    return f"ob:{OBLIGATION}:eve:{target_day}:m{member_id}"


def week_key(monday):
    return f"ob:{OBLIGATION}:week:{monday}"


def eve_state_ref(holder, scheduled):
    """Empreinte d'état d'une veille : titulaire du jour visé et titulaire
    prévu par la rotation. Recalculée à l'envoi (obligationOutbox.js)."""

    return f"{holder}|{scheduled}"


def week_state_ref(holders):
    return ",".join(holders)


def week_days(delivery_day):
    """Lundi à dimanche de la semaine annoncée un dimanche (J+1 à J+7)."""

    first = rules.parse_day(delivery_day) + timedelta(days=1)

    return [first + timedelta(days=i) for i in range(7)]


# ============================================================
# LECTURE
# ============================================================

def table_set(db):
    return {
        row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
    }


def missing_tables(db):
    found = table_set(db)

    return [
        name for name in INPUT_TABLES + DELIVERY_TABLES if name not in found
    ]


def load_switches(db):
    return fonctions.load_switches(db)


def load_members(db):
    return {
        row["name"]: {"id": row["id"], "name": row["name"]}
        for row in db.execute("SELECT id, name FROM members WHERE active = 1")
    }


def load_overrides(db):
    return [
        dict(row) for row in db.execute(
            "SELECT * FROM ob_calendar_overrides ORDER BY id"
        )
    ]


def load_done_days(db, obligation=OBLIGATION):
    """Jours où l'obligation est déjà faite (non annulée)."""

    return {
        row["day"] for row in db.execute(
            """
            SELECT day FROM ob_events
            WHERE obligation = ? AND action = 'done'
              AND id NOT IN (SELECT event_id FROM ob_event_voids)
            """,
            (obligation,),
        )
    }


def load_ledger(db):
    """Grand livre pour les rappels des tours : événements, annulations,
    remises à zéro, et messages de déséquilibre déjà partis."""

    events = [
        dict(row) for row in db.execute("SELECT * FROM ob_events ORDER BY id")
    ]
    voided = {
        row["event_id"] for row in db.execute(
            "SELECT event_id FROM ob_event_voids"
        )
    }
    baselines = [
        dict(row) for row in db.execute(
            "SELECT * FROM ob_baselines ORDER BY id"
        )
    ]

    return {
        "events": events,
        "voided": voided,
        "baselines": baselines,
        "alerts": load_retard_history(db),
        "nudges": load_nudge_history(db),
        # Après la bascule : les tours écrits par le moteur (aspirateur,
        # textiles) ; None avant.
        "moteur": tours_lecture.tours_du_moteur(db),
        # E04 T1 : absences en vigueur, vides sans bascule active et sans
        # la fonction « absences » allumée.
        "absences": load_absences(db),
    }


def load_absences(db):
    """Absences pour les calculs ([] sauf bascule active et fonction
    allumée). Ne lève jamais."""

    import absences

    return absences.lire_absences_pour_calcul(db)


def load_nudge_history(db):
    """Rappels de tour réellement envoyés (statut sent uniquement : un envoi
    ambigu, écarté ou expiré ne fait jamais compter un tour manqué). Table
    absente : liste vide."""

    if not (table_exists(db, "ob_delivery") and table_exists(db, "members")):
        return []

    return [
        {
            "obligation": row["obligation"],
            "member": row["member"],
            "day": row["delivery_day"],
        }
        for row in db.execute(
            """
            SELECT d.obligation, d.delivery_day, m.name AS member
            FROM ob_delivery AS d
            JOIN members AS m ON m.id = d.member_id
            WHERE d.kind = ? AND d.status = 'sent'
            ORDER BY d.delivery_day, d.delivery_key
            """,
            (KIND_NUDGE,),
        )
    ]


def load_retard_history(db):
    """Messages de déséquilibre déjà partis (envoyés, ambigus ou réservés,
    donc jamais renvoyés), avec le niveau et la remise à zéro d'origine lus
    dans leur state_ref. Table absente : liste vide."""

    if not table_exists(db, "ob_delivery"):
        return []

    placeholders = ", ".join("?" for _ in rules.SENT_STATUSES)
    history = []

    for row in db.execute(
        f"""
        SELECT d.obligation, d.delivery_day, d.state_ref, d.status,
               m.name AS member
        FROM ob_delivery AS d
        LEFT JOIN members AS m ON m.id = d.member_id
        WHERE d.kind = ? AND d.status IN ({placeholders})
        """,
        (KIND_RETARD, *rules.SENT_STATUSES),
    ):
        parsed = rules.parse_retard_state_ref(row["state_ref"])

        if parsed is None or row["member"] is None:
            continue

        _name, faits, top, epoch = parsed
        history.append({
            "obligation": row["obligation"],
            "member": row["member"],
            "level": top - faits,
            "epoch": epoch,
            "day": row["delivery_day"],
        })

    return history


def load_retard_today(db, day):
    """Prénoms de ceux qui ont déjà un message de déséquilibre parti (ou
    réservé, ou ambigu) à la date donnée : pas de deuxième message ce jour."""

    if not table_exists(db, "ob_delivery"):
        return set()

    placeholders = ", ".join("?" for _ in rules.SENT_STATUSES)

    return {
        row["name"] for row in db.execute(
            f"""
            SELECT m.name FROM ob_delivery AS d
            JOIN members AS m ON m.id = d.member_id
            WHERE d.kind = ? AND d.delivery_day = ?
              AND d.status IN ({placeholders})
            """,
            (KIND_RETARD, rules.parse_day(day).isoformat(),
             *rules.SENT_STATUSES),
        )
    }


# ============================================================
# RAPPELS DES TOURS (fonctions pures : aucune lecture de base)
# ============================================================

def reminder_channels(config):
    """Canaux de rappel des tours prévus par la configuration :
    [(obligation, kind)], dans un ordre stable (textiles, aspirateur,
    puis poubelles et lave-vaisselle)."""

    channels = []

    for name, spec in config["obligations"].items():
        if "saturday_rotation" in spec or "cadence" in spec:
            channels.append((name, KIND_NUDGE))

    for name in config["retard"]["alert_obligations"]:
        channels.append((name, KIND_RETARD))

    return channels


def desired_reminders(config, day, members, ledger):
    """
    Rappels des tours à préparer le jour `day` (date). Retourne
    (liste, notes), comme desired_deliveries ; pure.

    - textiles : le samedi éligible (hors semaine de grand ménage), au
      titulaire de la rotation du samedi ;
    - aspirateur d'entretien : voir rules.cadence_replay (rappel, rappel du
      lendemain, puis tour manqué et personne suivante) ;
    - déséquilibre (poubelles, lave-vaisselle) : au retardataire, en privé,
      à partir de 3 tours d'écart, jamais plus d'un message de ce genre par
      personne et par jour toutes obligations confondues.

    Tous partent à partir de 18:00 du lundi au vendredi et de 10:00 le
    week-end (rules.reminder_not_before). ledger : voir load_ledger, plus
    "retard_today" (noms de ceux qui ont déjà reçu, ou dont l'envoi est
    réservé ou ambigu, un message de déséquilibre ce jour).
    """

    day = rules.parse_day(day)
    iso = day.isoformat()
    deliveries = []
    notes = []
    not_before = rules.reminder_not_before(config, day)

    def make(obligation, kind, member, key, state_ref, body, priority, target):
        return {
            "delivery_key": key,
            "obligation": obligation,
            "kind": kind,
            "audience": "member",
            "member_id": member["id"],
            "member": member["name"],
            "delivery_day": iso,
            "target_day": target,
            "not_before": not_before,
            "state_ref": state_ref,
            "body": body,
            "preference_scope": obligation,
            "priority": priority,
        }

    for name, spec in config["obligations"].items():
        if "saturday_rotation" in spec:
            turn = rules.saturday_turn(config, name, day, ledger.get("moteur"))

            if turn["eligible"]:
                holder = turn["holder"]

                if holder not in members:
                    notes.append({
                        "kind": KIND_NUDGE, "obligation": name,
                        "reason": "member_unknown", "day": iso,
                    })
                else:
                    deliveries.append(make(
                        name, KIND_NUDGE, members[holder],
                        nudge_key(name, iso, members[holder]["id"]),
                        f"{holder}|{iso}", texts.laundry_text(holder), 0,
                        iso,
                    ))
            elif turn["reason"] == "grand_menage_week" and day.weekday() == 5:
                notes.append({
                    "kind": KIND_NUDGE, "obligation": name,
                    "reason": "grand_menage_week", "day": iso,
                })

        if "cadence" in spec:
            after, since = rules.latest_baseline(ledger["baselines"], name)
            due = rules.cadence_reminder(
                config, name, ledger["events"], ledger["voided"], after, day,
                ledger.get("nudges", ()), since, ledger.get("moteur"),
                ledger.get("silence"),
            )

            if due is None:
                continue

            holder = due["holder"]

            if holder not in members:
                notes.append({
                    "kind": KIND_NUDGE, "obligation": name,
                    "reason": "member_unknown", "day": iso,
                })
                continue

            final = due["stage"] == "final"

            deliveries.append(make(
                name, KIND_NUDGE, members[holder],
                nudge_key(name, iso, members[holder]["id"]),
                due["state_ref"],
                texts.vacuum_text(
                    holder,
                    due["last_done_day"],
                    final=final,
                    day=iso,
                    deadline=None if final else due["deadline"],
                    grand_menage=rules.is_grand_menage_week(config, day),
                    missed=due["missed_count"],
                ),
                0, iso,
            ))

    order = config["order"]
    alert_order = config["retard"]["alert_obligations"]
    per_member = {}

    for obligation in alert_order:
        for item in rules.retard_alert_candidates(
            config, obligation, ledger["events"], ledger["voided"],
            ledger["baselines"], day, ledger["alerts"],
            ledger.get("absences", ()),
        ):
            per_member.setdefault(item["member"], []).append(item)

    already = set(ledger.get("retard_today", ()))

    for member_name in order:
        items = per_member.get(member_name)

        if not items:
            continue

        # Au plus un message de déséquilibre par personne et par jour : le
        # plus grand écart d'abord, puis l'ordre de la configuration ; l'autre
        # attend le lendemain.
        items.sort(key=lambda i: (-i["level"], alert_order.index(i["obligation"])))

        if member_name in already:
            for item in items:
                notes.append({
                    "kind": KIND_RETARD, "obligation": item["obligation"],
                    "member": member_name, "reason": "one_per_day",
                    "day": iso,
                })

            continue

        chosen = items[0]

        for item in items[1:]:
            notes.append({
                "kind": KIND_RETARD, "obligation": item["obligation"],
                "member": member_name, "reason": "one_per_day", "day": iso,
            })

        if member_name not in members:
            notes.append({
                "kind": KIND_RETARD, "obligation": chosen["obligation"],
                "reason": "member_unknown", "day": iso,
            })
            continue

        member = members[member_name]
        deliveries.append(make(
            chosen["obligation"], KIND_RETARD, member,
            retard_key(chosen["obligation"], iso, member["id"]),
            chosen["state_ref"],
            texts.retard_text(
                chosen["obligation"], member_name, chosen["level"],
                chosen["leaders"], chosen["since"],
            ),
            2, iso,
        ))

    return deliveries, notes


# ============================================================
# LIVRAISONS SOUHAITÉES (fonction pure)
# ============================================================

def desired_deliveries(
    config, day, members, overrides, done_days, vacances=None,
):
    """
    Livraisons à préparer le jour `day` (date). Retourne (liste, notes) ;
    notes : [{"kind", "reason", ...}] pour ce qui n'est pas préparé.
    Pure : aucune lecture de base.
    vacances (E04 T5) : None (comme avant) ou le contexte de
    absences.vacances_pour_calcul ; une veille pour un jour sans tour n'est
    pas préparée et le planning de la semaine omet les jours sans titulaire.
    """

    settings = rules.message_settings(config)
    day = rules.parse_day(day)
    deliveries = []
    notes = []

    # Veille : titulaire de J+1, prévenu le jour J.
    target = day + timedelta(days=1)
    holder = rules.calendar_holder(config, OBLIGATION, target, overrides)

    if absences_mod.jour_sans_tour(vacances, target.isoformat()):
        notes.append({
            "kind": KIND_EVE, "reason": MOTIF_VACANCES,
            "day": target.isoformat(),
        })
    elif target.isoformat() in done_days:
        notes.append({
            "kind": KIND_EVE, "reason": "already_done",
            "day": target.isoformat(),
        })
    elif holder["holder"] not in members:
        notes.append({
            "kind": KIND_EVE, "reason": "member_unknown",
            "day": target.isoformat(),
        })
    else:
        member = members[holder["holder"]]
        replaced = holder["scheduled"] if holder["replaced"] else None

        deliveries.append({
            "delivery_key": eve_key(target.isoformat(), member["id"]),
            "obligation": OBLIGATION,
            "kind": KIND_EVE,
            "audience": "member",
            "member_id": member["id"],
            "member": member["name"],
            "delivery_day": day.isoformat(),
            "target_day": target.isoformat(),
            "not_before": settings["eve_not_before"],
            "state_ref": eve_state_ref(holder["holder"], holder["scheduled"]),
            "body": texts.eve_text(
                holder["holder"], target.isoformat(), replaced
            ),
            "preference_scope": OBLIGATION,
            "priority": 1,
        })

    # Répartition de la semaine : le dimanche seulement, dans le groupe.
    if day.weekday() == 6:
        # Vacances (E04 T5) : un jour sans titulaire est omis du planning
        # (nom vide, comme dans l'état attendu de l'envoi).
        names = [
            "" if absences_mod.jour_sans_tour(vacances, d.isoformat())
            else rules.calendar_holder(config, OBLIGATION, d, overrides)["holder"]
            for d in week_days(day)
        ]

        if vacances is not None and not any(names):
            notes.append({
                "kind": KIND_WEEK, "reason": MOTIF_VACANCES,
                "day": (day + timedelta(days=1)).isoformat(),
            })

            return deliveries, notes

        deliveries.append({
            "delivery_key": week_key((day + timedelta(days=1)).isoformat()),
            "obligation": OBLIGATION,
            "kind": KIND_WEEK,
            "audience": "group",
            "member_id": None,
            "member": None,
            "delivery_day": day.isoformat(),
            "target_day": (day + timedelta(days=1)).isoformat(),
            "not_before": settings["planning_not_before"],
            "state_ref": week_state_ref(names),
            "body": texts.planning_text(
                names, omit_empty=vacances is not None
            ),
            "preference_scope": OBLIGATION,
            "priority": 0,
        })

    return deliveries, notes


# ============================================================
# PRÉPARATION
# ============================================================

def check_delivery_schema(db):
    """Colonnes exactes des trois tables du transport (refus sinon)."""

    import obligations_admin as admin  # import tardif : pas de cycle

    for name in DELIVERY_TABLES:
        if table_columns(db, name) != admin.EXPECTED_COLUMNS[name]:
            raise ValueError(
                f"Table {name} existante avec un schéma inattendu. "
                "Aucune écriture."
            )


def add_log(db, key, event, reason, stamp):
    db.execute(
        """
        INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
        VALUES (?, ?, ?, ?)
        """,
        (key, event, reason, stamp),
    )


def apply_vacances(wanted, notes, vacances, day):
    """
    Vacances et une seule personne restante (E04 T5). vacances : None (rien
    ne change, sortie identique) ou le contexte de
    absences.vacances_pour_calcul. Écarte :
    - tout message privé pour un membre absent le jour de la livraison ;
    - un jour sans tour (tout le monde absent, ou un seul présent quand la
      règle vaut « libre »), tout message spontané privé qui concerne ce jour
      (la veille concerne le lendemain, déjà traité par desired_deliveries).
    Retourne (livraisons gardées, notes, {clé écartée: motif}). Pure.
    """

    if vacances is None:
        return wanted, notes, {}

    iso = day.isoformat()
    kept = []
    dropped = {}
    extra = []

    for delivery in wanted:
        if delivery["audience"] != "member":
            kept.append(delivery)
            continue

        reason = None

        if absences_mod.absent_le(
            vacances["absences"], delivery["member"], iso
        ):
            reason = MOTIF_ABSENT
        elif (
            delivery["kind"] != KIND_EVE
            and delivery["kind"] in SPONTANEOUS_KINDS
            and absences_mod.jour_sans_tour(vacances, iso)
        ):
            reason = MOTIF_VACANCES

        if reason is None:
            kept.append(delivery)
            continue

        dropped[delivery["delivery_key"]] = reason
        extra.append({
            "kind": delivery["kind"], "obligation": delivery["obligation"],
            "member": delivery["member"], "reason": reason, "day": iso,
        })

    return kept, notes + extra, dropped


def decide(existing, wanted):
    """Action pour une livraison souhaitée face à l'existant."""

    if existing is None:
        return "create"

    if existing["status"] == "skipped" and (
        existing["status_reason"] in REASONS_REINSTATE
    ):
        return "reinstate"

    if existing["status"] == "planned":
        same = all(
            existing[field] == wanted[field]
            for field in (
                "body", "state_ref", "delivery_day", "not_before",
                "member_id", "audience",
            )
        )

        return "unchanged:planned" if same else "refresh"

    return f"unchanged:{existing['status']}"


def prepare(
    path, day, apply, *, today=None, force=False, created_by="scheduler",
    config_path=None,
):
    """
    Prépare les livraisons d'obligations du jour `day`.
    force : ignore les interrupteurs (aperçu) ; refusé avec apply.
    Retourne un rapport JSON-able ; jamais d'envoi.
    """

    if force and apply:
        raise ValueError("force est réservé à l'aperçu (sans écriture).")

    day = rules.parse_day(day)
    today = rules.parse_day(today) if today else today_paris()
    path = Path(path).expanduser().resolve()
    config = rules.load_config(config_path, db=path, jour=day)

    report = {
        "day": day.isoformat(),
        "dry_run": not apply,
        "deliveries": [],
        "notes": [],
        "warnings": [],
        "skipped": None,
        "messages_sent": 0,
    }

    if day < today:
        report["skipped"] = "jour_passe"
        report["message"] = (
            f"Le {day.isoformat()} est passé : aucun message préparé."
        )
        return report

    if apply:
        db = connect_write(path)
    else:
        db = connect_read(path)

    try:
        if apply:
            db.execute("BEGIN IMMEDIATE")

        absent = missing_tables(db)

        if absent:
            report["skipped"] = "tables_absentes"
            report["tables_absentes"] = absent
            report["message"] = (
                "Tables d'obligations absentes (" + ", ".join(absent)
                + ") : lance d'abord " + HINT + " (sur une copie pour un "
                "essai). Rien n'est préparé."
            )

            if apply:
                db.execute("ROLLBACK")

            return report

        check_delivery_schema(db)

        switches = load_switches(db)

        if not force and not switches.get(MASTER_SWITCH):
            report["skipped"] = "interrupteur_eteint"
            report["message"] = (
                f"Interrupteur {MASTER_SWITCH} éteint : rien n'est préparé."
            )

            if apply:
                db.execute("ROLLBACK")

            return report

        # Jours de fête (E02 story 2.2) : seulement si la fonction
        # silence_fetes est allumée et que les règles listent des jours
        # (jours_silence.py). Ce n'est pas un interrupteur : le silence vaut
        # aussi pour l'aperçu. Un jour de silence, aucun message spontané
        # n'est préparé et ceux déjà planned du jour sont écartés ; les
        # messages d'échange (agreement_*) répondent à un geste d'un membre
        # et ne sont pas touchés.
        quiet = jours_silence.etat(db, day)
        silence = quiet["jours"]

        if quiet["avertissement"]:
            report["warnings"].append(quiet["avertissement"])

        if jours_silence.est_silencieux(silence, day):
            stamp = timestamp()
            placeholders = ", ".join("?" for _ in SPONTANEOUS_KINDS)
            rows = db.execute(
                f"""
                SELECT delivery_key, kind FROM ob_delivery
                WHERE delivery_day = ? AND status = 'planned'
                  AND kind IN ({placeholders})
                ORDER BY delivery_key
                """,
                (day.isoformat(), *SPONTANEOUS_KINDS),
            ).fetchall()

            for row in rows:
                report["deliveries"].append({
                    "delivery_key": row["delivery_key"],
                    "kind": row["kind"],
                    "action": f"skip:{jours_silence.MOTIF_SILENCE}",
                })

                if not apply:
                    continue

                result = db.execute(
                    """
                    UPDATE ob_delivery
                    SET status = 'skipped', status_reason = ?, updated_at = ?
                    WHERE delivery_key = ? AND status = 'planned'
                    """,
                    (jours_silence.MOTIF_SILENCE, stamp, row["delivery_key"]),
                )

                if result.rowcount == 1:
                    add_log(
                        db, row["delivery_key"], "skipped",
                        jours_silence.MOTIF_SILENCE, stamp,
                    )

            report["skipped"] = jours_silence.MOTIF_SILENCE
            report["message"] = (
                f"Le {day.isoformat()} est un jour de fête : aucun message "
                "spontané n'est préparé."
            )

            if apply:
                db.execute("COMMIT")

            return report

        members = load_members(db)
        overrides = load_overrides(db)
        done_days = load_done_days(db)
        vacances = absences_mod.vacances_pour_calcul(db, day.isoformat())
        wanted, notes = desired_deliveries(
            config, day, members, overrides, done_days, vacances
        )
        by_kind = {k: [d for d in wanted if d["kind"] == k] for k in KINDS}

        # Rappels des tours (E7, E9, E10) : une erreur de calcul n'empêche
        # jamais la préparation des volets, et ne fait écarter aucun rappel
        # déjà préparé.
        channels = reminder_channels(config)
        extra, extra_notes, reminder_error = [], [], None

        try:
            ledger = load_ledger(db)
            ledger["retard_today"] = load_retard_today(db, day)
            ledger["silence"] = silence
            extra, extra_notes = desired_reminders(
                config, day, members, ledger
            )
        except (ValueError, KeyError, TypeError) as exc:
            reminder_error = str(exc)
            report["warnings"].append(
                "Rappels des tours non préparés (aucune écriture pour eux) : "
                + reminder_error
            )

        wanted = wanted + extra
        notes = notes + extra_notes

        # Initiatives du bot (F8a) : bloc isolé, seulement si l'interrupteur
        # initiative est allumé (jamais sous force : l'aperçu passe par
        # initiative_prepare.py preview). Une erreur de calcul n'empêche rien
        # d'autre et ne fait écarter aucune initiative déjà préparée.
        initiative_ready = False

        if not force and switches.get(INITIATIVE_SWITCH):
            try:
                import initiative_prepare

                init_wanted, init_notes = initiative_prepare.desired_initiatives(
                    db, config, initiative_prepare.load_config(), day,
                    members, switches,
                )
                wanted = wanted + init_wanted
                notes = notes + init_notes
                initiative_ready = True
            except (
                ValueError, KeyError, TypeError, AttributeError, OSError, ImportError,
                sqlite3.Error,
            ) as exc:
                report["warnings"].append(
                    "Initiatives du bot non préparées (aucune écriture pour "
                    "elles) : " + str(exc)
                )

        # Vacances (E04 T5) : messages pour un absent, rappels d'un jour sans
        # tour. Fonction éteinte, ou sans absence : rien n'est écarté.
        wanted, notes, dropped = apply_vacances(wanted, notes, vacances, day)

        report["notes"] = notes
        kinds_on = [
            kind for kind in KINDS
            if force or switches.get(switch_name(kind))
        ]
        report["kinds_on"] = kinds_on
        report["kinds_off"] = [k for k in KINDS if k not in kinds_on]

        def channel_on(obligation, kind):
            return bool(
                force or switches.get(switch_name(kind, obligation))
            )

        channels_on = [] if reminder_error else [
            (o, k) for o, k in channels if channel_on(o, k)
        ]
        report["rappels_on"] = [switch_name(k, o) for o, k in channels_on]
        report["rappels_off"] = [
            switch_name(k, o) for o, k in channels
            if (o, k) not in channels_on
        ]
        stamp = timestamp()
        wanted_keys = {d["delivery_key"] for d in wanted}

        for delivery in wanted:
            if delivery["kind"] in KINDS:
                if delivery["kind"] not in kinds_on:
                    continue
            elif delivery["kind"] == INITIATIVE_KIND:
                if not initiative_ready:
                    continue
            elif (delivery["obligation"], delivery["kind"]) not in channels_on:
                continue

            existing = db.execute(
                "SELECT * FROM ob_delivery WHERE delivery_key = ?",
                (delivery["delivery_key"],),
            ).fetchone()
            existing = None if existing is None else dict(existing)
            action = decide(existing, delivery)

            report["deliveries"].append({
                "delivery_key": delivery["delivery_key"],
                "kind": delivery["kind"],
                "member": delivery["member"],
                "delivery_day": delivery["delivery_day"],
                "target_day": delivery["target_day"],
                "not_before": delivery["not_before"],
                "state_ref": delivery["state_ref"],
                "action": action,
                "body": delivery["body"],
            })

            if not apply or action.startswith("unchanged"):
                continue

            if action == "create":
                db.execute(
                    """
                    INSERT INTO ob_delivery (
                        delivery_key, obligation, kind, audience, member_id,
                        delivery_day, not_before, state_ref, body,
                        preference_scope, priority, created_by, status,
                        created_at, updated_at
                    )
                    VALUES (
                        :delivery_key, :obligation, :kind, :audience,
                        :member_id, :delivery_day, :not_before, :state_ref,
                        :body, :preference_scope, :priority, :created_by,
                        'planned', :stamp, :stamp
                    )
                    """,
                    {
                        **{k: delivery[k] for k in (
                            "delivery_key", "obligation", "kind", "audience",
                            "member_id", "delivery_day", "not_before",
                            "state_ref", "body", "preference_scope",
                            "priority",
                        )},
                        "created_by": created_by,
                        "stamp": stamp,
                    },
                )
                add_log(db, delivery["delivery_key"], "planned",
                        "prepare", stamp)
                continue

            expected = existing["status"]
            result = db.execute(
                """
                UPDATE ob_delivery
                SET delivery_day = :delivery_day, not_before = :not_before,
                    state_ref = :state_ref, body = :body,
                    status = 'planned', status_reason = NULL,
                    message_id = NULL, reserved_at = NULL, updated_at = :stamp
                WHERE delivery_key = :delivery_key AND status = :expected
                """,
                {
                    **{k: delivery[k] for k in (
                        "delivery_key", "delivery_day", "not_before",
                        "state_ref", "body",
                    )},
                    "stamp": stamp,
                    "expected": expected,
                },
            )

            if result.rowcount != 1:
                raise ValueError("Modification concurrente de ob_delivery.")

            add_log(
                db, delivery["delivery_key"],
                "reinstated" if action == "reinstate" else "refreshed",
                "prepare", stamp,
            )

        # Livraisons planned du jour devenues sans objet (remplacement,
        # titulaire déjà passé) : écartées, jamais supprimées.
        for kind in kinds_on:
            rows = db.execute(
                """
                SELECT delivery_key FROM ob_delivery
                WHERE obligation = ? AND kind = ? AND delivery_day = ?
                  AND status = 'planned'
                """,
                (OBLIGATION, kind, day.isoformat()),
            ).fetchall()

            for row in rows:
                if row["delivery_key"] in wanted_keys:
                    continue

                reason = dropped.get(row["delivery_key"]) or (
                    "replaced" if by_kind[kind] else "no_longer_needed"
                )
                report["deliveries"].append({
                    "delivery_key": row["delivery_key"],
                    "kind": kind,
                    "action": f"skip:{reason}",
                })

                if not apply:
                    continue

                result = db.execute(
                    """
                    UPDATE ob_delivery
                    SET status = 'skipped', status_reason = ?, updated_at = ?
                    WHERE delivery_key = ? AND status = 'planned'
                    """,
                    (reason, stamp, row["delivery_key"]),
                )

                if result.rowcount == 1:
                    add_log(db, row["delivery_key"], "skipped", reason, stamp)

        # Même chose pour les rappels des tours : un rappel planned du jour
        # qui n'est plus voulu (un « c'est fait » est arrivé, une remise à
        # zéro a eu lieu, le titulaire a changé) est écarté, jamais supprimé.
        for obligation, kind in channels_on:
            rows = db.execute(
                """
                SELECT delivery_key FROM ob_delivery
                WHERE obligation = ? AND kind = ? AND delivery_day = ?
                  AND status = 'planned'
                """,
                (obligation, kind, day.isoformat()),
            ).fetchall()

            for row in rows:
                if row["delivery_key"] in wanted_keys:
                    continue

                reason = dropped.get(row["delivery_key"], "no_longer_needed")
                report["deliveries"].append({
                    "delivery_key": row["delivery_key"],
                    "kind": kind,
                    "action": f"skip:{reason}",
                })

                if not apply:
                    continue

                result = db.execute(
                    """
                    UPDATE ob_delivery
                    SET status = 'skipped', status_reason = ?, updated_at = ?
                    WHERE delivery_key = ? AND status = 'planned'
                    """,
                    (reason, stamp, row["delivery_key"]),
                )

                if result.rowcount == 1:
                    add_log(
                        db, row["delivery_key"], "skipped",
                        reason, stamp,
                    )

        # Initiatives planned du jour devenues sans objet (tâche faite entre
        # temps, cas éteint, plafond atteint) : écartées, jamais supprimées.
        if initiative_ready:
            rows = db.execute(
                """
                SELECT delivery_key FROM ob_delivery
                WHERE kind = ? AND delivery_day = ? AND status = 'planned'
                """,
                (INITIATIVE_KIND, day.isoformat()),
            ).fetchall()

            for row in rows:
                if row["delivery_key"] in wanted_keys:
                    continue

                reason = dropped.get(row["delivery_key"], "no_longer_needed")
                report["deliveries"].append({
                    "delivery_key": row["delivery_key"],
                    "kind": INITIATIVE_KIND,
                    "action": f"skip:{reason}",
                })

                if not apply:
                    continue

                result = db.execute(
                    """
                    UPDATE ob_delivery
                    SET status = 'skipped', status_reason = ?, updated_at = ?
                    WHERE delivery_key = ? AND status = 'planned'
                    """,
                    (reason, stamp, row["delivery_key"]),
                )

                if result.rowcount == 1:
                    add_log(
                        db, row["delivery_key"], "skipped",
                        reason, stamp,
                    )

        if apply:
            db.execute("COMMIT")

    except BaseException:
        if apply and db.in_transaction:
            db.execute("ROLLBACK")
        raise

    finally:
        db.close()

    return report


def reconcile_after_change(path, today=None, config_path=None):
    """Appelée après un remplacement ajouté, révoqué ou annulé : remet à
    jour les livraisons du jour (remplaçant prévenu, ancien titulaire
    écarté). Jamais bloquante : retourne un court rapport, même en cas
    d'erreur (le remplacement lui-même est déjà enregistré)."""

    try:
        today = rules.parse_day(today) if today else today_paris()
        report = prepare(
            path, today, True, today=today, created_by="admin",
            config_path=config_path,
        )

        return {
            "skipped": report["skipped"],
            "actions": [
                {"key": d["delivery_key"], "action": d["action"]}
                for d in report["deliveries"]
                if not d["action"].startswith("unchanged")
            ],
        }

    except (ValueError, OSError, sqlite3.Error) as exc:
        return {"error": str(exc)}


# ============================================================
# ÉTAT DES LIVRAISONS (lecture seule, sans texte ni numéro)
# ============================================================

def delivery_status(path, day=None, ambiguous=False):
    db = connect_read(Path(path).expanduser().resolve())

    try:
        absent = [n for n in DELIVERY_TABLES if not table_exists(db, n)]

        if absent:
            return {
                "tables_absentes": absent,
                "message": "Transport des obligations non migré : lance "
                           "d'abord " + HINT + ".",
                "messages_sent": 0,
            }

        if ambiguous:
            rows = db.execute(
                """
                SELECT d.*, m.name AS member FROM ob_delivery AS d
                LEFT JOIN members AS m ON m.id = d.member_id
                WHERE d.status = 'ambiguous'
                ORDER BY d.delivery_day, d.delivery_key
                """
            ).fetchall()
        else:
            rows = db.execute(
                """
                SELECT d.*, m.name AS member FROM ob_delivery AS d
                LEFT JOIN members AS m ON m.id = d.member_id
                WHERE d.delivery_day = ?
                ORDER BY d.audience != 'group', d.member_id, d.priority,
                         d.delivery_key
                """,
                (rules.parse_day(day).isoformat(),),
            ).fetchall()

        result = []

        for row in rows:
            result.append({
                "delivery_key": row["delivery_key"],
                "kind": row["kind"],
                "member": row["member"] or "groupe",
                "delivery_day": row["delivery_day"],
                "not_before": row["not_before"],
                "status": row["status"],
                "status_reason": row["status_reason"],
                "sent_at": row["sent_at"],
                "journal": [
                    {
                        "event": entry["event"],
                        "reason": entry["reason"],
                        "at": entry["happened_at"],
                    }
                    for entry in db.execute(
                        "SELECT event, reason, happened_at FROM "
                        "ob_delivery_log WHERE delivery_key = ? ORDER BY id",
                        (row["delivery_key"],),
                    )
                ],
            })

        return {
            "day": None if ambiguous else rules.parse_day(day).isoformat(),
            "deliveries": result,
            "messages_sent": 0,
        }

    finally:
        db.close()


# ============================================================
# APERÇU (lecture seule : simulation sur une copie temporaire)
# ============================================================

MESSAGE_LABELS = {
    (KIND_WEEK, "shutters"): "répartition de la semaine (volets)",
    (KIND_EVE, "shutters"): "veille (volets)",
    (KIND_NUDGE, "laundry"): "rappel du samedi (textiles)",
    (KIND_NUDGE, "vacuum_regular"): "rappel (aspirateur d'entretien)",
    (KIND_RETARD, "bins"): "déséquilibre (poubelles)",
    (KIND_RETARD, "dishwasher"): "déséquilibre (lave-vaisselle)",
}


def message_label(delivery):
    return MESSAGE_LABELS.get(
        (delivery["kind"], delivery["obligation"]),
        f"{delivery['kind']} ({delivery['obligation']})",
    )


def to_minutes(hhmm):
    hours, minutes = hhmm.split(":")

    return int(hours) * 60 + int(minutes)


def to_hhmm(total):
    return f"{total // 60:02d}:{total % 60:02d}"


def send_chain(items, gap, window_end="21:00"):
    """Heures de départ théoriques des messages d'UN destinataire un même
    jour. items : [{"start": "HH:MM", "rank": int, "key": str}] ; l'ordre
    d'envoi est celui de (start, rank, key). Chaque message part à la plus
    tardive de son heure « pas avant » et de l'heure du précédent + l'écart.
    Retourne {clé: {"at", "delayed", "in_window", "index"}}."""

    end = to_minutes(window_end)
    result = {}
    previous = None

    for index, item in enumerate(
        sorted(items, key=lambda i: (to_minutes(i["start"]), i["rank"], i["key"]))
    ):
        start = to_minutes(item["start"])
        earliest = start if previous is None else previous + gap
        at = max(start, earliest)
        result[item["key"]] = {
            "at": to_hhmm(at),
            "delayed": previous is not None and earliest > start,
            "in_window": at < end,
            "index": index,
        }
        previous = at

    return result


def ob_transport(db, delivery, introduced, intro_excluded):
    """Ce que le transport ferait de cette livraison (hors fenêtre
    horaire et connexion). Retourne (texte, envoyable)."""

    if delivery["audience"] == "group":
        return "groupe : envoyée si HOUSEKEEPER_DELIVERY_GROUP_ENABLED=true", True

    member = db.execute(
        """
        SELECT m.name, m.whatsapp_id, m.active, i.status,
               i.private_delivery_enabled
        FROM members AS m
        LEFT JOIN hk_member_identity AS i ON i.member_id = m.id
        WHERE m.id = ?
        """,
        (delivery["member_id"],),
    ).fetchone()

    if member is None or member["active"] != 1:
        return "écartée : membre inactif", False

    if member["status"] is None or member["whatsapp_id"] is None:
        return "écartée : identité non importée", False

    if member["status"] not in ("configured", "verified"):
        return (
            f"écartée : identité {member['status']} (inutilisable pour "
            "l'envoi)", False,
        )

    if member["private_delivery_enabled"] != 1:
        return (
            "écartée : envoi privé non autorisé (comms_admin "
            "enable-delivery)", False,
        )

    if member["name"] not in intro_excluded and (
        delivery["member_id"] not in introduced
    ):
        return (
            "écartée : pas encore présenté (la présentation doit être "
            "partie avant, sinon not_introduced)", False,
        )

    return "envoyée si HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED=true", True


def preview(path, start, days, config_path=None, as_json=False):
    """
    Simulation en lecture seule de ce que le transport des obligations
    enverrait, jour par jour, et à quelle heure (écart de 10 minutes avec
    les messages du grand ménage du même destinataire compris). La vraie
    base est copiée dans un fichier temporaire ; la génération simulée du
    grand ménage et la migration éventuelle se font sur la COPIE seulement.
    Les interrupteurs sont ignorés pour montrer ce qui partirait une fois
    allumés ; leur état réel est indiqué.
    """

    import tempfile

    import notification_manager as nm
    import notification_texts as nt

    path = Path(path).expanduser().resolve()

    if not path.is_file():
        raise ValueError(f"Base absente : {path}")

    start = rules.parse_day(start)
    config = rules.load_config(config_path, db=path, jour=start)

    if not 1 <= days <= 60:
        raise ValueError("--days doit être compris entre 1 et 60.")

    gap, gap_unreadable = nm.recipient_gap_minutes()
    settings = rules.message_settings(config)
    cap = settings["daily_cap"]
    lines = [
        "APERÇU — simulation sur une copie temporaire : la vraie base "
        "n'est pas modifiée, aucun message n'est envoyé.",
    ]
    data = {"days": []}

    with tempfile.TemporaryDirectory(prefix="hk_obpreview_") as tmp:
        copy = Path(tmp) / "simulation.sqlite"
        nm.simulation_copy(path, copy)

        check = sqlite3.connect(copy)
        has_nm = table_exists(check, "nm_delivery")
        has_ob = all(table_exists(check, n) for n in DELIVERY_TABLES)
        check.close()

        if not has_nm:
            error = nm.run_engine(
                "comms_admin.py", "--db", copy, "migrate", "--apply"
            )

            if error:
                raise ValueError(f"Simulation impossible (migrate) : {error}")

        if not has_ob:
            import obligations_admin as admin
            from types import SimpleNamespace

            admin.command_migrate(SimpleNamespace(db=copy, apply=True))
            lines.append(
                "Note : obligations_admin.py migrate n'est pas encore "
                "appliquée sur la vraie base (appliquée ici sur la copie "
                "seulement)."
            )

        db = connect_read(copy)

        try:
            switches = load_switches(db)
            paused_row = db.execute(
                "SELECT value FROM hk_settings WHERE name='delivery_paused'"
            ).fetchone() if table_exists(db, "hk_settings") else None
            members = load_members(db)
            overrides = load_overrides(db)
            done_days = load_done_days(db)
            base_ledger = load_ledger(db)
            introduced = {
                row["member_id"] for row in db.execute(
                    "SELECT member_id FROM hk_member_identity "
                    "WHERE intro_sent_at IS NOT NULL"
                )
            }
        finally:
            db.close()

        # Messages de déséquilibre « partis » pendant la simulation : ils
        # comptent pour l'écart de 3 jours et pour « l'écart doit avoir
        # augmenté » des jours suivants (sinon le même message
        # reviendrait chaque jour).
        sim_alerts = []
        sim_nudges = []

        lines.append(
            "delivery_paused = "
            + ("absent" if paused_row is None else paused_row[0])
            + " (seule la valeur false autorise l'envoi)"
        )
        lines.append(
            "Interrupteurs : "
            + ", ".join(
                f"{name} {'allumé' if switches.get(name) else 'éteint'}"
                for name in (
                    MASTER_SWITCH,
                    *(switch_name(k) for k in KINDS),
                    *(switch_name(k, o) for o, k in reminder_channels(config)),
                )
            )
            + ". Tant qu'un interrupteur est éteint, le message "
            "correspondant n'est ni préparé ni envoyé."
        )
        lines.append(
            "Côté agent : HOUSEKEEPER_DELIVERY_MODE=live, et l'agent "
            "reconstruit avec la passe des obligations."
        )
        lines.append(
            "Écart entre deux messages au même destinataire : au moins "
            f"{gap} minutes (messages du grand ménage compris)."
            + (" ATTENTION : valeur illisible, 10 minutes appliquées."
               if gap_unreadable else "")
        )
        lines.append(
            f"Plafond : {cap} messages d'obligations par personne et par "
            "jour. Fenêtre d'envoi " + settings["window_start"] + " à "
            + settings["window_end"] + "."
        )

        total = 0

        for offset in range(days):
            day = start + timedelta(days=offset)
            day_iso = day.isoformat()

            db = connect_read(copy)

            try:
                needs_generation = nm.cleaning_cycle(db, day) is None
            except ValueError:
                needs_generation = False
            finally:
                db.close()

            generation_error = None

            if needs_generation:
                generation_error = nm.run_engine(
                    "orchestrator.py", "--db", copy, "run-once",
                    "--on", day_iso, "--apply",
                )

            db = connect_read(copy)

            try:
                try:
                    cycle, nm_deliveries, _warnings = nm.plan_production(
                        db, day
                    )
                except ValueError:
                    cycle, nm_deliveries = None, []

                # Jours de fête (E02 story 2.2) : seulement si la fonction
                # silence_fetes est allumée et que les règles listent des
                # jours ; le silence vaut aussi pour l'aperçu.
                quiet = jours_silence.etat(db, day)
                silence_day = quiet["jours"]
                is_silent = jours_silence.est_silencieux(silence_day, day)

                if is_silent:
                    wanted = []
                    notes = [{
                        "kind": "silence",
                        "reason": jours_silence.MOTIF_SILENCE,
                        "day": day_iso,
                    }]
                else:
                    vacances = absences_mod.vacances_pour_calcul(db, day_iso)
                    wanted, notes = desired_deliveries(
                        config, day, members, overrides, done_days, vacances
                    )
                    extra, extra_notes = desired_reminders(
                        config, day, members,
                        {
                            **base_ledger,
                            "alerts": base_ledger["alerts"] + sim_alerts,
                            "nudges": base_ledger["nudges"] + sim_nudges,
                            "retard_today": set(),
                            "silence": silence_day,
                        },
                    )
                    wanted = wanted + extra
                    notes = notes + extra_notes
                    wanted, notes, _dropped = apply_vacances(
                        wanted, notes, vacances, day
                    )

                nm_visible = []

                for delivery in nm_deliveries:
                    if delivery["kind"] == "introduction":
                        if delivery["member_id"] in introduced:
                            continue

                    transport = nm.transport_view(db, delivery, None)

                    if transport.startswith("écartée"):
                        continue

                    nm_visible.append(delivery)

                intro_today = {
                    d["member_id"] for d in nm_visible
                    if d["kind"] == "introduction"
                }
                # Une présentation du jour part avant 18:00 : elle compte
                # pour les messages privés d'obligations du même jour,
                # sinon la personne n'est pas encore présentée.
                introduced_for_day = introduced | intro_today

                chains = {}

                for delivery in nm_visible:
                    who = (
                        "group" if delivery["audience"] == "group"
                        else delivery["member_id"]
                    )
                    chains.setdefault(who, []).append({
                        "start": delivery["not_before"], "rank": 0,
                        "key": delivery["delivery_key"],
                    })

                ob_view = []

                for delivery in wanted:
                    transport, ok = ob_transport(
                        db, delivery, introduced_for_day,
                        (foyer.administratrice(db, nt.INTRO_EXCLUDED_MEMBERS[0]),),
                    )
                    ob_view.append((delivery, transport, ok))

                    if not ok:
                        continue

                    who = (
                        "group" if delivery["audience"] == "group"
                        else delivery["member_id"]
                    )
                    chains.setdefault(who, []).append({
                        "start": delivery["not_before"],
                        "rank": 1 + delivery["priority"],
                        "key": delivery["delivery_key"],
                    })

                    if delivery["kind"] == KIND_NUDGE:
                        sim_nudges.append({
                            "obligation": delivery["obligation"],
                            "member": delivery["member"],
                            "day": day_iso,
                        })

                    if delivery["kind"] == KIND_RETARD:
                        parsed = rules.parse_retard_state_ref(
                            delivery["state_ref"]
                        )
                        sim_alerts.append({
                            "obligation": delivery["obligation"],
                            "member": delivery["member"],
                            "level": parsed[2] - parsed[1],
                            "epoch": parsed[3],
                            "day": day_iso,
                        })

                times = {}

                for who, items in chains.items():
                    times.update(send_chain(
                        items, gap, settings["window_end"]
                    ))

                introduced |= intro_today
            finally:
                db.close()

            lines.append("")
            lines.append(f"=== {nt.french_day(day)} ({day_iso}) ===")

            if generation_error:
                lines.append(
                    "ATTENTION : génération simulée du grand ménage "
                    f"impossible ({generation_error})."
                )

            day_entry = {"day": day_iso, "messages": [], "notes": notes}
            per_member = {}

            for note in notes:
                if note["reason"] == "already_done":
                    lines.append(
                        f"Pas de veille : les volets du {note['day']} sont "
                        "déjà enregistrés comme faits."
                    )

            if is_silent:
                lines.append(
                    "Jour de fête : aucun message spontané ce jour-là."
                )
            elif not ob_view:
                lines.append("Aucun message d'obligation ce jour.")

            for delivery, transport, ok in sorted(
                ob_view,
                key=lambda t: (
                    t[0]["not_before"], t[0]["audience"] != "group",
                    t[0]["delivery_key"],
                ),
            ):
                who = delivery["member"] or "groupe"
                label = message_label(delivery)
                name = switch_name(delivery["kind"], delivery["obligation"])
                on = bool(switches.get(name))
                slot = times.get(delivery["delivery_key"])
                over_cap = False

                if ok and delivery["member_id"] is not None:
                    count = per_member.get(delivery["member_id"], 0) + 1
                    per_member[delivery["member_id"]] = count
                    over_cap = count > cap

                lines.append("")
                lines.append(
                    f"[{who}] {label} ({delivery['delivery_key']})"
                )
                lines.append(
                    f"Interrupteur : {name} "
                    + ("allumé" if on else "éteint, rien ne partira tant "
                       "qu'il n'est pas allumé")
                )
                lines.append("Départ : à partir de " + delivery["not_before"])
                lines.append("Transport : " + transport)

                if ok and slot is not None:
                    if not slot["in_window"]:
                        lines.append(
                            f"Heure prévue : vers {slot['at']}, après la fin "
                            f"de la fenêtre d'envoi ({settings['window_end']}"
                            ") : ce message ne partirait pas ce jour-là"
                        )
                    elif slot["delayed"]:
                        lines.append(
                            f"Heure prévue : vers {slot['at']}, {gap} "
                            "minutes après le message précédent (même "
                            "destinataire)"
                        )
                    else:
                        lines.append(f"Heure prévue : vers {slot['at']}")

                if over_cap:
                    lines.append(
                        f"Plafond : au-delà de {cap} messages d'obligations "
                        "ce jour pour cette personne, il ne partirait pas"
                    )

                lines.append(delivery["body"])
                total += 1
                day_entry["messages"].append({
                    "delivery_key": delivery["delivery_key"],
                    "kind": delivery["kind"],
                    "recipient": who,
                    "switch": name,
                    "switch_on": on,
                    "not_before": delivery["not_before"],
                    "planned_at": (
                        slot["at"] if ok and slot is not None else None
                    ),
                    "in_window": (
                        slot["in_window"] if ok and slot is not None else None
                    ),
                    "transport": transport,
                    "over_cap": over_cap,
                    "body": delivery["body"],
                })

            data["days"].append(day_entry)

        lines.append("")
        lines.append(f"Total : {total} message(s) d'obligations sur {days} jour(s).")

    if as_json:
        return json.dumps(data, ensure_ascii=False, indent=2)

    return "\n".join(lines)
