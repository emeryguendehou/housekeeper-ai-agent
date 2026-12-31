#!/usr/bin/env python3
"""
Housekeeper AI Agent — Règles des obligations (phase 6, étape E1).

Fonctions pures : aucune lecture de base, aucune écriture, aucun envoi.
Le chargement de config/obligations.json est la seule entrée-sortie,
et il est explicite (load_config).

Deux familles d'obligations :

- calendaires (volets) : titulaire du jour J =
    remplacement actif de ce jour, sinon
    ordre[(indice de l'ancre + (J - jour de l'ancre)) mod n].
  La différence se fait sur des dates calendaires, jamais sur des
  heures : le passage à l'heure d'été ou d'hiver ne décale rien.
  Un remplacement ne décale pas la suite.

- au tour par tour (poubelles, lave-vaisselle, aspirateur d'entretien,
  textiles) :
    Faits[m]  = nombre de `done` non annulés de m depuis la dernière
                remise à zéro ;
    prochain  = plus petit Faits ; en cas d'égalité, premier dans
                l'ordre qui suit le dernier à l'avoir fait (celui qui
                a le dernier `done` non annulé, par jour puis par
                identifiant) ;
    Retard[m] = max Faits - Faits[m].

Les événements sont des dictionnaires avec les clés id, obligation,
action, day, performed_by (lignes de ob_events). Les annulations sont
un ensemble d'identifiants d'événements (ob_event_voids). Une remise
à zéro est un after_event_id : seuls les événements d'identifiant
supérieur comptent dans Faits.
"""

import json
import re

import sys

from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo


ENGINE_DIR = Path(__file__).resolve().parent
ROOT = ENGINE_DIR.parent
TZ = ZoneInfo("Europe/Paris")

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import absences as _absences  # noqa: E402  (E04 T1, fonctions pures)

DEFAULT_CONFIG = ROOT / "config" / "obligations.json"

DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
NAME_RE = re.compile(r"^[a-z][a-z_]*$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")

KIND_CALENDAR = "calendar"
KIND_TURNS = "turns"
KINDS = (KIND_CALENDAR, KIND_TURNS)

# Interrupteurs prévus par le plan (§2.3) : par obligation, puis globaux.
SWITCH_SUFFIXES = ("tools", "reminders", "retard")
GLOBAL_SWITCHES = (
    "handbook.read",
    "reactions",
    "group.gate",
    "memory",
    "memory.week",
    "memory.search",
    "agreements",
    "initiative",
    "cleaning.cancel",
    "obligations.prepare",
    # F6 (phase 6c) : mémoire des décisions, éteints par défaut.
    "decisions.notes",
    "decisions.rules",
    # C2 (phase 6d) : tâche non finie à l'échéance, états de retard lus par
    # get_cleaning_tasks et get_task_counts. Éteint par défaut.
    "cleaning.overdue",
    # F7a et F8a (phase 6d) : échanges de volets entre colocataires et initiatives
    # du bot, éteints par défaut. « agreements » et « initiative » (plus haut)
    # sont les interrupteurs maîtres.
    "agreements.shutters",
    "agreements.group",
    # F7b et C3 (phase 6e) : échange d'une tâche du grand ménage, « j'ai fait
    # la tâche d'un autre » et contestation d'un témoignage.
    "agreements.cleaning",
    "cleaning.replacement",
    "cleaning.contest",
    "initiative.overdue_task",
    "initiative.mop_blocked",
    # Vocaux (12/12/2026) : transcription locale des messages vocaux WhatsApp
    # (conteneur housekeeper-stt), éteint par défaut.
    "voice.transcribe",
    # P16 (13/12/2026) : annonce groupée, dans le groupe, des tâches déclarées
    # faites en privé. Éteint par défaut.
    "announce.done",
)


class ConfigError(ValueError):
    """Configuration des obligations invalide (message en français)."""


# ============================================================
# CONFIGURATION
# ============================================================

def parse_day(value):
    """Date ISO stricte AAAA-MM-JJ (str) -> date. Accepte aussi un date."""

    if isinstance(value, date) and not hasattr(value, "hour"):
        return value

    if not isinstance(value, str) or not DAY_RE.match(value):
        raise ValueError(f"Jour invalide (AAAA-MM-JJ attendu) : {value!r}")

    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"Jour invalide : {value!r}") from exc


def _require(condition, message):
    if not condition:
        raise ConfigError(message)


def validate_config(config):
    """Valide la structure ; retourne la configuration inchangée."""

    _require(isinstance(config, dict), "obligations.json doit être un objet.")

    order = config.get("order")
    _require(
        isinstance(order, list)
        and len(order) >= 2
        and all(isinstance(m, str) and m.strip() for m in order)
        and len(set(order)) == len(order),
        "order : liste d'au moins deux prénoms distincts attendue.",
    )

    obligations = config.get("obligations")
    _require(
        isinstance(obligations, dict) and obligations,
        "obligations : objet non vide attendu.",
    )

    for name, spec in obligations.items():
        _require(
            NAME_RE.match(name),
            f"Nom d'obligation invalide : {name!r}.",
        )
        _require(isinstance(spec, dict), f"{name} : objet attendu.")
        _require(
            spec.get("kind") in KINDS,
            f"{name} : kind doit valoir calendar ou turns.",
        )
        _require(
            isinstance(spec.get("label"), str) and spec["label"].strip(),
            f"{name} : label attendu.",
        )

        if spec["kind"] == KIND_CALENDAR:
            anchor = spec.get("anchor")
            _require(
                isinstance(anchor, dict),
                f"{name} : anchor {{day, member}} attendu.",
            )
            try:
                parse_day(anchor.get("day"))
            except ValueError as exc:
                raise ConfigError(f"{name} : ancre, {exc}") from exc

            _require(
                anchor.get("member") in order,
                f"{name} : le membre de l'ancre doit figurer dans order.",
            )

        if "checklist_ref" in spec:
            ref = spec["checklist_ref"]
            _require(
                ref is None or (isinstance(ref, str) and ref.strip()),
                f"{name} : checklist_ref doit être vide ou un texte.",
            )

        # Interrupteurs supplémentaires de l'obligation (étape E8 :
        # shutters.planning). Nom = <obligation>.<suffixe>.
        extra = spec.get("extra_switches", [])
        _require(
            isinstance(extra, list)
            and all(
                isinstance(s, str) and NAME_RE.match(s)
                and s not in SWITCH_SUFFIXES
                for s in extra
            )
            and len(set(extra)) == len(extra),
            f"{name} : extra_switches doit être une liste de suffixes "
            "distincts (lettres minuscules et soulignés), différents de "
            "tools, reminders et retard.",
        )

    declared = config.get("global_switches", [])
    _require(
        isinstance(declared, list)
        and all(
            isinstance(s, str) and re.fullmatch(r"[a-z][a-z_.]*", s)
            for s in declared
        )
        and len(set(declared)) == len(declared),
        "global_switches : liste de noms distincts attendue "
        "(lettres minuscules, soulignés et points).",
    )

    retard = config.get("retard")
    _require(isinstance(retard, dict), "retard : objet attendu.")
    threshold = retard.get("threshold")
    _require(
        isinstance(threshold, int)
        and not isinstance(threshold, bool)
        and threshold >= 1,
        "retard.threshold : entier supérieur ou égal à 1 attendu.",
    )
    alerts = retard.get("alert_obligations")
    _require(
        isinstance(alerts, list)
        and all(
            a in obligations and obligations[a]["kind"] == KIND_TURNS
            for a in alerts
        ),
        "retard.alert_obligations : obligations au tour par tour attendues.",
    )

    windows = config.get("send_windows")
    _require(isinstance(windows, dict), "send_windows : objet attendu.")
    window = windows.get("window")
    _require(
        isinstance(window, dict)
        and TIME_RE.match(str(window.get("start")))
        and TIME_RE.match(str(window.get("end")))
        and window["start"] < window["end"],
        "send_windows.window : start et end (HH:MM, start < end) attendus.",
    )
    _require(
        TIME_RE.match(str(windows.get("prepare_at"))),
        "send_windows.prepare_at : HH:MM attendu.",
    )

    # Heures de départ des messages d'obligations (étape E6), facultatives :
    # sans réglage, valeurs par défaut de message_settings. Une heure de
    # départ reste dans la fenêtre d'envoi (en base : >= 10:00 et < 21:00).
    for block in ("calendar_reminder", "weekly_planning"):
        entry = windows.get(block)

        if entry is None:
            continue

        _require(
            isinstance(entry, dict)
            and TIME_RE.match(str(entry.get("not_before")))
            and window["start"] <= entry["not_before"] < window["end"],
            f"send_windows.{block}.not_before : HH:MM dans la fenêtre "
            "d'envoi attendu.",
        )

    cap = windows.get("max_messages_per_member_per_day")
    _require(
        cap is None
        or (isinstance(cap, int) and not isinstance(cap, bool) and cap >= 1),
        "send_windows.max_messages_per_member_per_day : entier supérieur "
        "ou égal à 1 attendu.",
    )

    validate_reminder_config(config, window)

    return config


def _positive_int(value, minimum=1):
    return (
        isinstance(value, int) and not isinstance(value, bool)
        and value >= minimum
    )


def validate_reminder_config(config, window):
    """Réglages facultatifs des rappels (étapes E7, E9 et E10) : absents,
    les rappels correspondants sont simplement inactifs ; présents, ils
    doivent être valides."""

    order = config["order"]
    windows = config["send_windows"]

    hours = windows.get("reminder_hours")

    if hours is not None:
        _require(
            isinstance(hours, dict)
            and all(
                TIME_RE.match(str(hours.get(key)))
                and window["start"] <= hours[key] < window["end"]
                for key in ("weekday", "weekend")
            ),
            "send_windows.reminder_hours : weekday et weekend (HH:MM dans "
            "la fenêtre d'envoi) attendus.",
        )

    retard = config["retard"]
    since = retard.get("since")

    if since is not None:
        try:
            parse_day(since)
        except ValueError as exc:
            raise ConfigError(f"retard.since : {exc}") from exc

    for key in ("min_days_between_alerts", "max_alerts_per_member_per_day"):
        _require(
            key not in retard or _positive_int(retard[key]),
            f"retard.{key} : entier supérieur ou égal à 1 attendu.",
        )

    grand = config.get("grand_menage")

    if grand is not None:
        _require(
            isinstance(grand, dict), "grand_menage : objet attendu."
        )

        try:
            anchor = parse_day(grand.get("anchor"))
        except ValueError as exc:
            raise ConfigError(f"grand_menage.anchor : {exc}") from exc

        _require(
            anchor.weekday() == 6,
            "grand_menage.anchor : un dimanche est attendu.",
        )
        _require(
            _positive_int(grand.get("interval_days"), 7)
            and grand["interval_days"] % 7 == 0,
            "grand_menage.interval_days : multiple de 7 attendu.",
        )

    for name, spec in config["obligations"].items():
        rotation = spec.get("saturday_rotation")
        cadence = spec.get("cadence")

        if rotation is not None:
            _require(
                spec["kind"] == KIND_TURNS and isinstance(rotation, dict),
                f"{name} : saturday_rotation attendu sur une obligation au "
                "tour par tour.",
            )
            anchor = rotation.get("anchor")
            _require(
                isinstance(anchor, dict) and anchor.get("member") in order,
                f"{name} : saturday_rotation.anchor {{day, member}} attendu "
                "(membre de order).",
            )

            try:
                anchor_day = parse_day(anchor.get("day"))
            except ValueError as exc:
                raise ConfigError(
                    f"{name} : saturday_rotation.anchor, {exc}"
                ) from exc

            _require(
                anchor_day.weekday() == 5,
                f"{name} : l'ancre de saturday_rotation doit être un samedi.",
            )
            _require(
                grand is not None
                and not is_grand_menage_week(config, anchor_day),
                f"{name} : saturday_rotation exige le bloc grand_menage et "
                "une ancre hors semaine de grand ménage.",
            )

        if cadence is not None:
            _require(
                spec["kind"] == KIND_TURNS and isinstance(cadence, dict),
                f"{name} : cadence attendue sur une obligation au tour par "
                "tour.",
            )
            first = cadence.get("first_day")
            final = cadence.get("final_day")
            _require(
                _positive_int(first) and _positive_int(final)
                and first < final <= 14,
                f"{name} : cadence.first_day et cadence.final_day (entiers, "
                "first_day < final_day <= 14) attendus.",
            )

            if cadence.get("start") is not None:
                try:
                    parse_day(cadence["start"])
                except ValueError as exc:
                    raise ConfigError(f"{name} : cadence.start, {exc}") from exc


# Valeurs par défaut des messages d'obligations (config facultative).
DEFAULT_EVE_NOT_BEFORE = "18:00"
DEFAULT_PLANNING_NOT_BEFORE = "10:05"
DEFAULT_DAILY_CAP = 3


def message_settings(config):
    """Heures de départ et plafond quotidien des messages d'obligations."""

    windows = config["send_windows"]

    return {
        "eve_not_before": windows.get("calendar_reminder", {}).get(
            "not_before", DEFAULT_EVE_NOT_BEFORE
        ),
        "planning_not_before": windows.get("weekly_planning", {}).get(
            "not_before", DEFAULT_PLANNING_NOT_BEFORE
        ),
        "daily_cap": windows.get(
            "max_messages_per_member_per_day", DEFAULT_DAILY_CAP
        ),
        "window_start": windows["window"]["start"],
        "window_end": windows["window"]["end"],
    }


def load_config(path=None, db=None, jour=None):
    """db (chemin ou connexion) : fonction regles_source_unique allumée, les
    règles du foyer recouvrent le fichier (regles_foyer.py). Sans db ou
    fonction éteinte, le fichier seul, comme avant."""

    path = Path(path) if path else DEFAULT_CONFIG

    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ConfigError(f"Configuration introuvable : {path}") from exc
    except json.JSONDecodeError as exc:
        raise ConfigError(f"Configuration illisible ({path}) : {exc}") from exc

    config = validate_config(config)

    if db is None:
        return config

    import regles_foyer

    return regles_foyer.appliquer_obligations(
        config, db, jour or datetime.now(TZ).date(), validate_config,
    )


def seuil_de_retard(config, obligation):
    """Seuil propre à l'obligation (règles du foyer), sinon retard.threshold."""

    return config["retard"].get("thresholds", {}).get(obligation, config["retard"]["threshold"])


def obligation_names(config, kind=None):
    return [
        name
        for name, spec in config["obligations"].items()
        if kind is None or spec["kind"] == kind
    ]


def switch_names(config):
    """Noms d'interrupteurs valides : par obligation, puis globaux."""

    names = [
        f"{name}.{suffix}"
        for name, spec in config["obligations"].items()
        for suffix in SWITCH_SUFFIXES + tuple(spec.get("extra_switches", ()))
    ] + list(GLOBAL_SWITCHES)

    # F6 : interrupteurs globaux déclarés dans config/obligations.json
    # (« global_switches »), sans doublon avec ceux du code.
    for name in config.get("global_switches", ()):
        if name not in names:
            names.append(name)

    return names


def _spec(config, obligation, kind=None):
    spec = config["obligations"].get(obligation)

    if spec is None:
        raise ValueError(f"Obligation inconnue : {obligation!r}")

    if kind is not None and spec["kind"] != kind:
        wanted = "calendaire" if kind == KIND_CALENDAR else "au tour par tour"
        raise ValueError(f"{obligation} n'est pas une obligation {wanted}.")

    return spec


def _member(config, member):
    if member not in config["order"]:
        raise ValueError(f"Membre inconnu : {member!r}")

    return member


# ============================================================
# TOURS CALENDAIRES (VOLETS)
# ============================================================

def calendar_scheduled(config, obligation, day):
    """Titulaire prévu par la rotation, sans remplacement."""

    anchor = _spec(config, obligation, KIND_CALENDAR)["anchor"]
    order = config["order"]
    offset = (parse_day(day) - parse_day(anchor["day"])).days

    return order[(order.index(anchor["member"]) + offset) % len(order)]


def calendar_holder(config, obligation, day, overrides=()):
    """
    Titulaire du jour : remplacement actif sinon rotation.
    overrides : lignes de ob_calendar_overrides (revoked_at vide = actif).
    """

    day = parse_day(day)
    scheduled = calendar_scheduled(config, obligation, day)
    active = [
        o for o in overrides
        if o["obligation"] == obligation
        and parse_day(o["day"]) == day
        and not o.get("revoked_at")
    ]

    if len(active) > 1:
        raise ValueError(
            f"Plusieurs remplacements actifs pour {obligation} le {day}."
        )

    holder = _member(config, active[0]["member"]) if active else scheduled

    return {
        "day": day.isoformat(),
        "scheduled": scheduled,
        "holder": holder,
        "replaced": bool(active) and holder != scheduled,
    }


# ============================================================
# TOURS PAR TOUR
# ============================================================

def _sort_key(event):
    return (parse_day(event["day"]), event["id"])


def counted_events(
    config, obligation, events, voided_ids=(), on_day=None,
):
    """Les `done` non annulés de l'obligation (jusqu'à on_day inclus)."""

    _spec(config, obligation)
    voided = set(voided_ids)
    limit = parse_day(on_day) if on_day is not None else None
    kept = []

    for event in events:
        if event["obligation"] != obligation or event["action"] != "done":
            continue

        if event["id"] in voided:
            continue

        if limit is not None and parse_day(event["day"]) > limit:
            continue

        _member(config, event["performed_by"])
        kept.append(event)

    return sorted(kept, key=_sort_key)


def next_holder(order, faits, last, exclude=()):
    """
    Plus petit Faits ; égalité : premier dans l'ordre circulaire qui
    suit le dernier à l'avoir fait (ordre[0] si personne n'a rien fait).
    `exclude` écarte des membres pour ce tour (E04 : les absents) ; si tout
    le monde est écarté, personne ne l'est. Sans exclusion, rien ne change.
    """

    kept = [m for m in order if m not in exclude] if exclude else list(order)
    kept = kept or list(order)
    lowest = min(faits[m] for m in kept)
    start = (order.index(last) + 1) % len(order) if last else 0

    for step in range(len(order)):
        member = order[(start + step) % len(order)]

        if member in kept and faits[member] == lowest:
            return member

    raise AssertionError("inatteignable")


def retard_of(faits):
    """Retard[m] = max Faits - Faits[m]."""

    top = max(faits.values())

    return {m: top - n for m, n in faits.items()}


def _counts_absences(config, obligation):
    """Les absences changent les comptes des obligations au tour par tour
    simples (poubelles, lave-vaisselle) ; les textiles et l'aspirateur ont
    leurs propres tours."""

    spec = config["obligations"][obligation]

    return "cadence" not in spec and "saturday_rotation" not in spec


def turn_state(
    config, obligation, events, voided_ids=(),
    baseline_after_id=0, on_day=None, absences=(),
):
    """État d'une obligation au tour par tour, calculé depuis le grand livre.

    absences (E04 T1) : [{"membre", "debut", "fin"}], vide par défaut. Sans
    absence, ou sans jour, le résultat est celui d'avant. Avec absences :
    un membre revenu repart au plus petit compte des présents (une seule
    fois), un absent du jour ne reçoit pas le tour, et `absents` figure dans
    l'état quand il y en a."""

    _spec(config, obligation, KIND_TURNS)
    order = config["order"]
    counted = counted_events(config, obligation, events, voided_ids, on_day)

    faits = {m: 0 for m in order}

    for event in counted:
        if event["id"] > baseline_after_id:
            faits[event["performed_by"]] += 1

    absents = []

    if absences and on_day is not None and _counts_absences(config, obligation):
        today = parse_day(on_day).isoformat()

        def counts_at(end):
            seen = {m: 0 for m in order}

            for event in counted:
                if event["id"] > baseline_after_id and event["day"] <= end:
                    seen[event["performed_by"]] += 1

            return seen

        faits = _absences.ajouter_bonus(
            faits,
            _absences.bonus_de_retour(order, absences, today, counts_at),
        )
        absents = _absences.absents_le(order, absences, today)

    last = counted[-1] if counted else None
    passages = {m: None for m in order}

    for event in counted:
        passages[event["performed_by"]] = event["day"]

    state = {
        "obligation": obligation,
        "faits": faits,
        "retard": retard_of(faits),
        "dernier": last["performed_by"] if last else None,
        "dernier_jour": last["day"] if last else None,
        "dernier_passage": passages,
        "prochain": next_holder(
            order, faits, last["performed_by"] if last else None, absents
        ),
        "remise_a_zero_apres": baseline_after_id,
    }

    if absents:
        state["absents"] = absents

    return state


def retard_alerts(config, state):
    """
    Membres au seuil de retard (retard >= seuil) pour une obligation
    au tour par tour dont les alertes sont prévues. Liste triée par
    retard décroissant puis par ordre.
    """

    retard = config["retard"]

    if state["obligation"] not in retard["alert_obligations"]:
        return []

    order = config["order"]
    seuil = seuil_de_retard(config, state["obligation"])
    late = [
        (m, n) for m, n in state["retard"].items()
        if n >= seuil and m not in state.get("absents", ())
    ]

    return sorted(late, key=lambda item: (-item[1], order.index(item[0])))


# ============================================================
# ÉTAT COMPLET
# ============================================================

def last_done(config, obligation, events, voided_ids=(), on_day=None):
    """Dernier passage non annulé (n'importe quel type d'obligation)."""

    counted = counted_events(config, obligation, events, voided_ids, on_day)

    if not counted:
        return None

    last = counted[-1]

    return {"membre": last["performed_by"], "jour": last["day"]}


def state_on(
    config, day, events, voided_ids=(), baselines=(), overrides=(),
    reminders=(), moteur=None, absences=(),
):
    """
    État de toutes les obligations au jour J (lecture seule).

    baselines : lignes de ob_baselines ; la plus récente (plus grand
    after_event_id) d'une obligation fait foi. Les événements datés
    après J sont ignorés.

    « prochain » suit la règle propre à l'obligation : rotation du samedi
    (textiles, avec prochain_samedi) ou tours de l'aspirateur, rappels
    envoyés compris (reminders, voir cadence_replay).
    """

    day = parse_day(day)
    result = {}

    for name, spec in config["obligations"].items():
        if spec["kind"] == KIND_CALENDAR:
            entry = calendar_holder(config, name, day, overrides)
            entry["dernier_passage"] = last_done(
                config, name, events, voided_ids, day
            )
        else:
            after = max(
                (
                    b["after_event_id"] for b in baselines
                    if b["obligation"] == name
                ),
                default=0,
            )
            entry = turn_state(
                config, name, events, voided_ids, after, day, absences
            )
            entry["alertes_retard"] = [
                {"membre": m, "retard": n}
                for m, n in retard_alerts(config, entry)
            ]

            if "saturday_rotation" in spec:
                upcoming = next_saturday_turn(config, name, day, moteur)
                entry["prochain"] = upcoming["holder"]
                entry["prochain_samedi"] = upcoming["day"]
            elif "cadence" in spec:
                since_id, since_day = latest_baseline(baselines, name)
                replay = cadence_replay(
                    config, name, events, voided_ids, since_id, day,
                    reminders, since_day, moteur,
                )

                if replay is not None:
                    entry["prochain"] = replay["holder"]

        entry["label"] = spec["label"]
        entry["kind"] = spec["kind"]
        result[name] = entry

    return result


# ============================================================
# RAPPELS (étapes E7, E9 et E10 ;)
# ============================================================

KIND_TURN_NUDGE = "turn_nudge"
KIND_RETARD_ALERT = "retard_alert"

DEFAULT_REMINDER_WEEKDAY = "18:00"
DEFAULT_REMINDER_WEEKEND = "10:00"
DEFAULT_RETARD_MIN_DAYS = 3
DEFAULT_RETARD_MAX_PER_DAY = 1

# Statuts d'une livraison qui compte comme « déjà envoyée » : un envoi
# ambigu n'est jamais renvoyé, donc il compte aussi.
SENT_STATUSES = ("sent", "ambiguous", "reserved")


def reminder_hours(config):
    """(heure en semaine, heure le week-end) à partir de laquelle un rappel
    peut partir : 18:00 du lundi au vendredi, 10:00 le samedi et le
    dimanche (décision du 10/12)."""

    block = config["send_windows"].get("reminder_hours", {})

    return (
        block.get("weekday", DEFAULT_REMINDER_WEEKDAY),
        block.get("weekend", DEFAULT_REMINDER_WEEKEND),
    )


def reminder_not_before(config, day):
    """Heure « pas avant » d'un rappel un jour donné."""

    weekday, weekend = reminder_hours(config)

    return weekday if parse_day(day).weekday() < 5 else weekend


def week_sunday(day):
    """Dimanche qui ouvre la semaine (dimanche au samedi) du jour."""

    day = parse_day(day)

    return day - timedelta(days=(day.weekday() + 1) % 7)


def is_grand_menage_week(config, day):
    """Vrai si le jour tombe dans une semaine de grand ménage (du dimanche
    au samedi d'un cycle). Grille de 14 jours depuis le 29/11 (config,
    bloc grand_menage), la même que le moteur du grand ménage : un test de
    parité le vérifie. Un cycle à échéance de fête garde la même semaine."""

    block = config.get("grand_menage")

    if not block:
        return False

    delta = (week_sunday(day) - parse_day(block["anchor"])).days

    return delta >= 0 and delta % block["interval_days"] == 0


def saturday_turn(config, obligation, day, moteur=None):
    """
    Textiles : rotation calendaire sur les samedis hors semaine de grand
    ménage, sans attendre aucun « c'est fait ». Retourne
    {"day", "eligible", "holder", "reason"} ; reason vaut None quand le
    samedi est éligible, sinon not_saturday, before_start ou
    grand_menage_week. Titulaire = order[(indice de l'ancre + nombre de
    samedis éligibles entre l'ancre (exclue) et le jour (inclus)) mod n].
    """

    spec = _spec(config, obligation, KIND_TURNS)
    rotation = spec.get("saturday_rotation")

    if rotation is None:
        raise ValueError(f"{obligation} n'a pas de rotation du samedi.")

    day = parse_day(day)
    anchor = parse_day(rotation["anchor"]["day"])
    result = {
        "day": day.isoformat(), "eligible": False, "holder": None,
        "reason": None,
    }

    if day.weekday() != 5:
        result["reason"] = "not_saturday"
    elif day < anchor:
        result["reason"] = "before_start"
    elif is_grand_menage_week(config, day):
        result["reason"] = "grand_menage_week"
    else:
        order = config["order"]
        count = 0
        current = anchor + timedelta(days=7)

        while current <= day:
            if not is_grand_menage_week(config, current):
                count += 1

            current += timedelta(days=7)

        result["eligible"] = True
        result["holder"] = order[
            (order.index(rotation["anchor"]["member"]) + count) % len(order)
        ]

        # Après la bascule : le titulaire du tour que le moteur a écrit pour
        # ce samedi (un rattrapage de dette le change) l'emporte sur la
        # rotation recalculée.
        for tour in (moteur or {}).get(obligation, ()):
            if tour["jour"] == day.isoformat():
                result["holder"] = tour["titulaire"]
                break

    return result


def latest_baseline(baselines, obligation):
    """(after_event_id, jour) de la dernière remise à zéro, sinon (0, None)."""

    mine = [b for b in baselines if b["obligation"] == obligation]

    if not mine:
        return 0, None

    latest = max(mine, key=lambda b: b["after_event_id"])
    created = str(latest.get("created_at") or "")[:10]

    return latest["after_event_id"], created if DAY_RE.match(created) else None


def cadence_replay(
    config, obligation, events, voided_ids=(), baseline_after_id=0, day=None,
    reminders=(), baseline_day=None, moteur=None, silence=None,
):
    """
    Aspirateur d'entretien : état au jour J, rejoué jour par jour depuis le
    grand livre et les rappels réellement envoyés (aucun curseur stocké).

    reminders : [{"obligation", "member", "day"}], les rappels au statut
    « sent » uniquement. Seuls ceux d'avant J comptent : le résultat d'un
    jour ne change pas quand le rappel de ce jour part.

    Règles (décision du 13/12) :
    - le tour commence le jour où le rappel part vraiment, au plus tôt
      first_day jours après le dernier passage ; marge jusqu'au soir de
      final_day - first_day jour(s) plus tard ;
    - rien de déclaré à la fin de la marge : tour manqué pour cette
      personne, le suivant dans l'ordre est prévenu dès le lendemain ;
    - rappel jamais parti (panne, envoi ambigu, envoi refusé) : aucun tour
      manqué, la même personne est prévenue à nouveau ;
    - un tour manqué compte comme un tour passé pour la rotation (aucun
      rattrapage). Une déclaration tardive de cette personne est un passage
      normal : le tour manqué reste compté mais ne la fait pas sauter en
      plus au tour suivant.

    silence : jours de silence des fêtes (jours_silence.py, ensemble de date ;
    E02 story 2.2). La marge saute ces jours, et un tour n'est
    jamais compté manqué un jour de silence : il l'est le premier jour parlant
    qui suit la fin de la marge (même règle que le jumeau Node,
    app/src/tours/jours.js). Sans silence (valeur par défaut), rien ne change.

    Retourne None sans passage noté ni cadence.start.
    """

    spec = _spec(config, obligation, KIND_TURNS)
    cadence = spec.get("cadence")

    if cadence is None:
        raise ValueError(f"{obligation} n'a pas de cadence.")

    day = parse_day(day)
    order = config["order"]
    counted = counted_events(config, obligation, events, voided_ids, day)
    start = parse_day(cadence["start"]) if cadence.get("start") else None
    origins = [parse_day(e["day"]) for e in counted[:1]]

    if start is not None:
        origins.append(start)

    if not origins:
        return None

    margin_days = cadence["final_day"] - cadence["first_day"]
    margin = timedelta(days=margin_days)
    first = timedelta(days=cadence["first_day"])

    if silence:
        import jours_silence

    def end_of(start):
        """Dernier jour de la marge d'un tour commencé ce jour-là."""

        if not silence:
            return start + margin

        return jours_silence.fin_de_marge(silence, start, margin_days)

    def first_missed(start):
        """Premier jour où ce tour est compté manqué."""

        if not silence:
            return start + margin + timedelta(days=1)

        return jours_silence.premier_jour_rate_aspirateur(
            silence, start, margin_days
        )
    since = parse_day(baseline_day) if baseline_day else None
    sent = {}

    for reminder in reminders:
        if reminder["obligation"] != obligation:
            continue

        when = parse_day(reminder["day"])

        if when < day and reminder["member"] in order:
            sent.setdefault(when, []).append(reminder["member"])

    faits = {m: 0 for m in order}
    misses = []
    cycle = []
    last = None
    last_done_day = None
    ref, source = start, "start" if start else None
    turn = None
    index = 0
    current = min(origins)

    def rotation():
        counts = dict(faits)

        for miss in misses:
            if not miss["redeemed"] and (since is None or miss["day"] >= since):
                counts[miss["member"]] += 1

        return next_holder(order, counts, last)

    def due_day():
        if ref is None:
            return None

        return ref + (timedelta(days=1) if source == "missed" else first)

    while current <= day:
        if turn is not None and current >= first_missed(turn[1]):
            miss = {
                "member": turn[0], "day": end_of(turn[1]), "redeemed": False,
            }
            misses.append(miss)
            cycle.append(miss)
            last = turn[0]
            ref, source = miss["day"], "missed"
            turn = None

        due = due_day()

        if turn is None and current < day and current in sent and (
            due is not None and current >= due
        ):
            holder = rotation()
            reminded = sent[current]
            turn = (holder if holder in reminded else reminded[0], current)

        while index < len(counted) and parse_day(counted[index]["day"]) == current:
            event = counted[index]
            performer = event["performed_by"]

            if event["id"] > baseline_after_id:
                faits[performer] += 1

            for miss in cycle:
                if miss["member"] == performer and not miss["redeemed"]:
                    miss["redeemed"] = True
                    break

            cycle = []
            last = performer
            last_done_day = current
            ref, source = current, "passage"
            turn = None
            index += 1

        current += timedelta(days=1)

    # Après la bascule, le tour écrit par le moteur fait foi : le titulaire, le
    # jour du premier rappel (le jour du tour), l'échéance (jour du tour +
    # marge) et les tours manqués (ratés écrits). Sans tour ouvert écrit, ou
    # avant la bascule, le calcul d'avant reste. Les ratés d'avant le moteur
    # (calculés d'après l'historique) restent comptés.
    ecrits = (moteur or {}).get(obligation, ())
    ouvert = next(
        (t for t in ecrits if t["etat"] in ("prévu", "rappelé")), None
    )
    tous_les_rates = misses

    if ouvert is not None:
        premier = next((t for t in ecrits if t.get("origine") == "moteur"), None)
        avant = [
            m for m in misses
            if premier is None or m["day"] < parse_day(premier["jour"])
        ]
        ecrits_rates = [
            {"member": t["titulaire"], "day": end_of(parse_day(t["jour"]))}
            for t in ecrits if t["etat"] == "raté"
        ]
        tous_les_rates = avant + ecrits_rates

    kept = [m for m in tous_les_rates if since is None or m["day"] >= since]
    missed = {m: sum(1 for x in kept if x["member"] == m) for m in order}

    # Tours manqués pas encore annoncés : aucun rappel parti depuis le dernier.
    announce = {}

    for member in order:
        days = [x["day"] for x in kept if x["member"] == member]

        if days and not any(
            when > max(days) and member in reminded
            for when, reminded in sent.items()
        ):
            announce[member] = missed[member]

    holder = (
        ouvert["titulaire"] if ouvert is not None
        else turn[0] if turn is not None else rotation()
    )
    stage = deadline = None
    due = due_day()

    if ouvert is not None:
        jour_tour = parse_day(ouvert["jour"])
        deadline = end_of(jour_tour)

        if jour_tour <= day <= deadline:
            rappele = any(
                when >= jour_tour and ouvert["titulaire"] in reminded
                for when, reminded in sent.items()
            )

            if not rappele:
                stage = "first"
            elif day == deadline:
                stage = "final"
    elif turn is not None:
        deadline = end_of(turn[1])

        if day == deadline:
            stage = "final"
    elif due is not None and day >= due:
        stage, deadline = "first", end_of(day)

    return {
        "holder": holder,
        "stage": stage,
        "ref_day": None if ref is None else ref.isoformat(),
        "source": source,
        "deadline": None if deadline is None else deadline.isoformat(),
        "last_done_day": (
            None if last_done_day is None else last_done_day.isoformat()
        ),
        "missed": missed,
        "announce": announce,
    }


def cadence_reminder(
    config, obligation, events, voided_ids=(), baseline_after_id=0, day=None,
    reminders=(), baseline_day=None, moteur=None, silence=None,
):
    """
    Aspirateur d'entretien : rappel privé à préparer le jour J, ou None.
    stage « first » : jour du rappel, avec marge jusqu'à deadline ; stage
    « final » : dernier jour de la marge (« à faire aujourd'hui au plus
    tard »). Aucune exception de semaine de grand ménage : les tours
    continuent (seul le texte du premier rappel change). Voir
    cadence_replay. missed_count : tours manqués à annoncer dans ce rappel
    (0 sinon).
    """

    state = cadence_replay(
        config, obligation, events, voided_ids, baseline_after_id, day,
        reminders, baseline_day, moteur, silence,
    )

    if state is None or state["stage"] is None:
        return None

    holder, stage = state["holder"], state["stage"]

    return {
        "holder": holder,
        "stage": stage,
        "ref_day": state["ref_day"],
        "source": state["source"],
        "deadline": state["deadline"],
        "last_done_day": state["last_done_day"],
        "missed_count": (
            state["announce"].get(holder, 0) if stage == "first" else 0
        ),
        "state_ref": f"{holder}|{state['ref_day']}|{stage}|{state['source']}",
    }


def next_saturday_turn(config, obligation, day, moteur=None):
    """Prochain samedi éligible (jour compris) de la rotation du samedi :
    {"day", "holder"}."""

    spec = _spec(config, obligation, KIND_TURNS)
    day = parse_day(day)
    current = max(day, parse_day(spec["saturday_rotation"]["anchor"]["day"]))
    current += timedelta(days=(5 - current.weekday()) % 7)

    while is_grand_menage_week(config, current):
        current += timedelta(days=7)

    turn = saturday_turn(config, obligation, current, moteur)

    return {"day": turn["day"], "holder": turn["holder"]}


def retard_since(config, obligation, baselines):
    """Jour de début du décompte du déséquilibre : date de la dernière
    remise à zéro de l'obligation, sinon retard.since (30/11)."""

    mine = [b for b in baselines if b["obligation"] == obligation]

    if mine:
        latest = max(mine, key=lambda b: b["after_event_id"])
        created = str(latest.get("created_at") or "")[:10]

        if DAY_RE.match(created):
            return created

    return config["retard"].get("since_by", {}).get(obligation, config["retard"].get("since"))


def retard_state_ref(member, faits, top, epoch):
    """Empreinte d'état d'un message de déséquilibre, recalculée à l'envoi :
    si la personne a pris un tour depuis, si un autre en a pris un de plus
    ou si le retard a été remis à zéro, le message est écarté."""

    return f"{member}|{faits}|{top}|{epoch}"


def parse_retard_state_ref(value):
    """(membre, faits, top, epoch) depuis un state_ref, ou None."""

    parts = str(value).split("|")

    if len(parts) != 4:
        return None

    try:
        return parts[0], int(parts[1]), int(parts[2]), int(parts[3])
    except ValueError:
        return None


def retard_alert_candidates(
    config, obligation, events, voided_ids=(), baselines=(), day=None,
    history=(), absences=(),
):
    """
    Messages de déséquilibre à envoyer à des retardataires (poubelles,
    lave-vaisselle). Seuil : retard >= retard.threshold (3 tours). Pas de
    relance après « la poubelle est pleine » : seul le décompte des tours
    compte. Fréquence par obligation et par personne : un nouveau message
    seulement si l'écart a augmenté depuis le dernier message déjà parti
    (envoyé, ambigu ou réservé), au plus tôt min_days_between_alerts jours
    après (3). Une remise à zéro (baseline) repart de zéro : les messages
    d'avant ne comptent plus. history : [{"obligation", "member", "level",
    "epoch", "day"}]. Jamais de message de groupe : ce sont des candidats
    privés.
    """

    retard = config["retard"]

    if obligation not in retard["alert_obligations"]:
        return []

    day = parse_day(day)
    order = config["order"]
    mine = [b for b in baselines if b["obligation"] == obligation]
    epoch = max((b["after_event_id"] for b in mine), default=0)
    since = retard_since(config, obligation, mine)

    if since is None:
        return []

    state = turn_state(
        config, obligation, events, voided_ids, epoch, day, absences
    )
    top = max(state["faits"].values())
    leaders = [m for m in order if state["faits"][m] == top]
    min_days = retard.get("min_days_between_alerts", DEFAULT_RETARD_MIN_DAYS)
    candidates = []

    for member in order:
        level = state["retard"][member]

        if level < seuil_de_retard(config, obligation):
            continue

        # Un absent ce jour-là ne reçoit aucun message de retard (E04).
        if member in state.get("absents", ()):
            continue

        past = [
            h for h in history
            if h["obligation"] == obligation
            and h["member"] == member
            and h["epoch"] == epoch
        ]

        if past:
            last = max(past, key=lambda h: (h["day"], h["level"]))

            if level <= last["level"]:
                continue

            if (day - parse_day(last["day"])).days < min_days:
                continue

        candidates.append({
            "obligation": obligation,
            "member": member,
            "level": level,
            "faits": state["faits"][member],
            "top": top,
            "leaders": leaders,
            "epoch": epoch,
            "since": since,
            "state_ref": retard_state_ref(
                member, state["faits"][member], top, epoch
            ),
        })

    return candidates
