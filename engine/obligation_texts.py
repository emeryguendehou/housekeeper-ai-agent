#!/usr/bin/env python3
"""
Housekeeper AI Agent — Textes des messages d'obligations (phase 6, E6/E8).

Source unique des gabarits envoyés par le transport des obligations
(ob_delivery). Fonctions pures : aucune lecture de base, aucun envoi.
Le texte est calculé ici, à la préparation (09:45) : l'expéditeur JS
n'écrit jamais de texte, il envoie le corps préparé.

Textes en service (textes courts, sans
deux-points, sans commentaire superflu). Les changer ici suffit, la
fixture et les tests (tests/fixtures/obligation_delivery_cases.json)
suivent.

Règles communes :
- aucun deux-points (en base : CHECK instr(body, ':') = 0) ;
- 1 à 1500 caractères ;
- aucun prénom codé en dur : les prénoms viennent de config/obligations.json.
"""

from datetime import date

from cleaning_rules import includes_textiles
from notification_texts import CLEANING_LABELS, TEXTILES_LABELS

WEEKDAYS = (
    "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche",
)

MAX_BODY = 1500

# {day} : jour et date en toutes lettres du jour visé (J+1), calculés par le
# code (long_day), par exemple « samedi 12 décembre » ou « jeudi 1er janvier ».
EVE_TEMPLATE = "🪟 {name}, demain {day}, c'est à toi d'ouvrir les volets."
EVE_REPLACED_TEMPLATE = (
    "🪟 {name}, demain {day}, c'est à toi d'ouvrir les volets, "
    "à la place {of}."
)
PLANNING_TEMPLATE = "🪟 Volets cette semaine. {days}."

_ELISION = "aeiouéèêëâîïôûùAEIOUÉÈÊËÂÎÏÔÛÙ"


def of_name(name):
    """« de Bruno », « d'Alex » : élision devant une voyelle."""

    if not isinstance(name, str) or not name.strip():
        raise ValueError("Prénom obligatoire.")

    name = name.strip()

    return f"d'{name}" if name[0] in _ELISION else f"de {name}"


def check_body(body):
    """Texte valide pour ob_delivery : jamais de deux-points."""

    if not isinstance(body, str) or not body.strip():
        raise ValueError("Texte vide.")

    if len(body) > MAX_BODY:
        raise ValueError("Texte trop long.")

    if ":" in body:
        raise ValueError("Un texte envoyé ne contient aucun deux-points.")

    return body


def eve_text(name, target_day, replaced=None):
    """Message privé de la veille au titulaire du lendemain.
    target_day : jour visé (J+1) au format AAAA-MM-JJ, écrit en toutes
    lettres par long_day (jamais par Gemini).
    replaced : prénom du titulaire prévu par la rotation quand un
    remplacement est actif (le remplaçant seul est prévenu)."""

    if not isinstance(name, str) or not name.strip():
        raise ValueError("Prénom obligatoire.")

    day = long_day(target_day)

    if replaced:
        text = EVE_REPLACED_TEMPLATE.format(
            name=name.strip(), day=day, of=of_name(replaced)
        )
    else:
        text = EVE_TEMPLATE.format(name=name.strip(), day=day)

    return check_body(text)


def planning_text(holders, omit_empty=False):
    """Répartition de la semaine dans le groupe. holders : sept prénoms,
    du lundi au dimanche. omit_empty (E04 T5, vacances) : un jour sans titulaire
    (texte vide) est omis du message ; au moins un jour doit rester. Sans
    cette option, un prénom vide est refusé, comme avant."""

    if not isinstance(holders, (list, tuple)) or len(holders) != 7:
        raise ValueError("Sept titulaires attendus, du lundi au dimanche.")

    parts = []

    for weekday, name in zip(WEEKDAYS, holders):
        if omit_empty and isinstance(name, str) and not name.strip():
            continue

        if not isinstance(name, str) or not name.strip():
            raise ValueError("Prénom obligatoire.")

        label = weekday.capitalize() if not parts else weekday
        parts.append(f"{label} {name.strip()}")

    if not parts:
        raise ValueError("Prénom obligatoire.")

    return check_body(PLANNING_TEMPLATE.format(days=", ".join(parts)))


# ============================================================
# RAPPELS DES TOURS ( : textiles, aspirateur
# d'entretien, déséquilibre des poubelles et du lave-vaisselle).
# Textes courts, aucun deux-points, aucun prénom codé en dur.
# ============================================================

LAUNDRY_TEMPLATE = (
    "{name}, cette semaine c'est à toi de laver les textiles de la maison, "
    "à faire aujourd'hui au plus tard."
)
VACUUM_CORE = "{name}, c'est ton tour de passer l'aspirateur d'entretien"
# Premier rappel : quand le faire (le dernier jour de la cadence).
VACUUM_DEADLINE = " aujourd'hui, ou au plus tard {day}"
VACUUM_LAST = "le dernier passage date de {day}"
VACUUM_NONE = "aucun passage n'est encore noté"
VACUUM_FINAL = "à faire aujourd'hui au plus tard"
# Semaine de grand ménage : le premier rappel insiste.
VACUUM_TODAY = " aujourd'hui même"
VACUUM_GRAND = "C'est la semaine de grand ménage, ne le remets pas à demain."
# Tours manqués, dit une fois dans le premier rappel suivant.
VACUUM_MISSED = "Tu comptes {count} d'aspirateur {missed}."

# Déséquilibre : (ce qui a été fait, « le prochain » accordé).
RETARD_PHRASES = {
    "bins": ("sorti les poubelles", "la prochaine"),
    "dishwasher": ("vidé le lave-vaisselle", "le prochain"),
}
RETARD_TEMPLATE = (
    "{name}, tu as {action} {times} de moins {than} depuis le {since}, "
    "{next} est peut-être pour toi."
)


def _name(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Prénom obligatoire.")

    return value.strip()


def than_names(names):
    """« qu'Alex », « qu'Alex et Bruno » : élision devant une voyelle,
    sur le premier prénom seulement."""

    if not isinstance(names, (list, tuple)) or not names:
        raise ValueError("Au moins un prénom attendu.")

    clean = [_name(n) for n in names]
    first = clean[0]
    text = f"qu'{first}" if first[0] in _ELISION else f"que {first}"
    rest = clean[1:]

    if not rest:
        return text

    if len(rest) == 1:
        return f"{text} et {rest[0]}"

    return f"{text}, {', '.join(rest[:-1])} et {rest[-1]}"


def _iso_day(day):
    from datetime import date as _date

    try:
        return _date.fromisoformat(day)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Jour invalide : {day!r}") from exc


def laundry_text(name):
    """Textiles : rappel privé du samedi au titulaire de la semaine."""

    return check_body(LAUNDRY_TEMPLATE.format(name=_name(name)))


def vacuum_text(
    name, last_day=None, final=False, *, day=None, deadline=None,
    grand_menage=False, missed=0,
):
    """Aspirateur d'entretien. last_day : jour du dernier passage noté
    (AAAA-MM-JJ) ou None. final : dernier jour de la marge. Avant ce
    dernier jour, day (jour du rappel) et deadline (dernier jour de la
    marge) sont obligatoires : le message dit quand le faire (« aujourd'hui
    même » si l'échéance est le jour du rappel). En semaine
    de grand ménage (grand_menage), le premier rappel demande de le passer
    le jour même. missed : tours manqués à annoncer (premier rappel)."""

    core = VACUUM_CORE.format(name=_name(name))

    if not isinstance(missed, int) or isinstance(missed, bool) or missed < 0:
        raise ValueError("Nombre de tours manqués invalide.")

    if not final:
        start = _iso_day(day)
        end = _iso_day(deadline)

        if end < start:
            raise ValueError("Échéance de l'aspirateur avant le rappel.")

        # Premier rappel le jour même de l'échéance (agent éteint le soir du
        # tour) : « aujourd'hui même », jamais d'erreur.
        if grand_menage or end == start:
            core += VACUUM_TODAY
        else:
            tomorrow = "demain " if (end - start).days == 1 else ""
            core += VACUUM_DEADLINE.format(day=tomorrow + long_day(deadline))

    parts = [
        core,
        VACUUM_LAST.format(day=long_day(last_day)) if last_day
        else VACUUM_NONE,
    ]

    if final:
        parts.append(VACUUM_FINAL)

    text = ", ".join(parts) + "."

    if not final and grand_menage:
        text += " " + VACUUM_GRAND

    if not final and missed:
        text += " " + VACUUM_MISSED.format(
            count="un tour" if missed == 1 else f"{missed} tours",
            missed="manqué" if missed == 1 else "manqués",
        )

    return check_body(text)


def retard_text(obligation, name, level, leaders, since):
    """Déséquilibre, message privé au retardataire. level : écart avec
    celui qui en a fait le plus (au moins 1) ; leaders : prénoms de ceux qui
    en ont fait le plus ; since : jour AAAA-MM-JJ du début du décompte."""

    if obligation not in RETARD_PHRASES:
        raise ValueError(f"Pas de message de déséquilibre pour {obligation!r}.")

    if not isinstance(level, int) or isinstance(level, bool) or level < 1:
        raise ValueError("Écart invalide.")

    action, upcoming = RETARD_PHRASES[obligation]

    return check_body(RETARD_TEMPLATE.format(
        name=_name(name),
        action=action,
        times="une fois" if level == 1 else f"{level} fois",
        than=than_names(leaders),
        since=day_month(since),
        next=upcoming,
    ))


# ============================================================
# INITIATIVES DU BOT (F8a, plan phase 6d section 4) : messages d'information
# privés, jamais dans le groupe. Textes fixes, sans deux-points.
# ============================================================

MONTHS = (
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
    "septembre", "octobre", "novembre", "décembre",
)

# Nom court de la tâche du grand ménage dans « la tâche … du grand ménage ».
OVERDUE_NOUNS = {
    "bathroom": "salle de bain",
    "kitchen": "cuisine",
    "common": "salon et espaces communs",
    "toilets": "toilettes",
    "vacuum_deep": "aspirateur",
    "mop": "serpillière",
}
OVERDUE_TEXTILES_NOUN = "salle de bain et textiles"
OVERDUE_TEMPLATE = (
    "{name}, la tâche {noun} du grand ménage n'a pas été notée comme faite. "
    "Si c'est fait, dis-le-moi ici."
)
# Plusieurs tâches (E02 story 2.3) : une tâche par ligne, précédée d'un
# tiret, avec les libellés habituels. Les retours à la ligne passent check_body
# (ni deux-points, ni limite de ligne) et le contrôle d'envoi de l'agent.
OVERDUE_PLURAL_TEMPLATE = (
    "{name}, ces tâches du grand ménage n'ont pas été notées comme faites.\n"
    "{lines}\n"
    "Si c'est fait, dis-le-moi ici."
)
MOP_BLOCKED_TEMPLATE = (
    "{name}, la serpillière attend que l'aspirateur soit passé, "
    "pense à le faire d'ici {day}."
)


def long_day(day):
    """« samedi 19 décembre » depuis un jour AAAA-MM-JJ (sans année, « 1er »
    pour le premier du mois) : jumelle de frenchDayShort (JavaScript)."""

    parsed = _iso_day(day)
    number = "1er" if parsed.day == 1 else str(parsed.day)

    return f"{WEEKDAYS[parsed.weekday()]} {number} {MONTHS[parsed.month - 1]}"


def day_month(day):
    """« 30 novembre » (« 1er décembre » pour le premier du mois) depuis un
    jour AAAA-MM-JJ : aucune date numérique dans un message."""

    parsed = _iso_day(day)
    number = "1er" if parsed.day == 1 else str(parsed.day)

    return f"{number} {MONTHS[parsed.month - 1]}"


def overdue_text(name, task_code, deadline=None):
    """Tâche du grand ménage non notée faite le dimanche après l'échéance.
    deadline (AAAA-MM-JJ) : échéance du cycle (textiles compris dans la
    salle de bain, cleaning_rules).

    task_code : un code de tâche (texte d'avant, à l'identique) ou une liste
    de codes (E02 story 2.3, un seul message par personne et par cycle : une
    tâche par ligne précédée d'un tiret, dans l'ordre donné)."""

    codes = [task_code] if isinstance(task_code, str) else list(task_code)

    if not codes:
        raise ValueError("Aucune tâche de grand ménage à citer.")

    for code in codes:
        if code not in OVERDUE_NOUNS:
            raise ValueError(f"Tâche de grand ménage inconnue : {code!r}")

    textiles = deadline is not None
    nouns = []

    for code in codes:
        noun = OVERDUE_NOUNS[code]

        if textiles and includes_textiles(code, _iso_day(deadline)):
            noun = OVERDUE_TEXTILES_NOUN

        nouns.append(noun)

    if len(nouns) == 1:
        return check_body(OVERDUE_TEMPLATE.format(name=_name(name), noun=nouns[0]))

    lines = "\n".join(f"- {noun}" for noun in nouns)

    return check_body(OVERDUE_PLURAL_TEMPLATE.format(name=_name(name), lines=lines))


def mop_blocked_text(name, deadline_day):
    """Veille de l'échéance : la serpillière attend l'aspirateur."""

    return check_body(MOP_BLOCKED_TEMPLATE.format(
        name=_name(name), day=long_day(deadline_day),
    ))


# ============================================================
# ÉCHANGES ENTRE COLOCATAIRES (F7a, plan phase 6d section 3.8) : demandes et
# résultats d'échange de volets. Jumelles de app/src/obligationTexts.js
# (fixture commune tests/fixtures/agreements_cases.json).
# ============================================================

REQUEST_END = "Tu es d'accord ? Réponds-moi d'ici {limit}."
REQUEST_REPLACE_TEMPLATE = (
    "{proposer} te propose de prendre les volets {day} à sa place. " + REQUEST_END
)
REQUEST_SWAP_TEMPLATE = (
    "{proposer} te propose d'échanger, tu ouvrirais les volets {take_day} "
    "et lui {give_day}. " + REQUEST_END
)
REQUEST_REVERT_TEMPLATE = (
    "{proposer} te propose d'annuler l'échange des volets. " + REQUEST_END
)
REQUEST_THIRD_TEMPLATE = (
    "{proposer} propose un échange de volets avec {other}. " + REQUEST_END
)
RESULT_TAKER_TEMPLATE = "C'est fait, tu ouvres les volets {day} à la place {of}."
RESULT_RELIEVED_TEMPLATE = "C'est fait, {name} ouvre les volets {day} à ta place."
RESULT_SWAP_TEMPLATE = (
    "C'est fait, tu ouvres les volets {take_day} à la place {of} "
    "et {other} ouvre les volets {give_day} à ta place."
)
RESULT_REFUSED_TEMPLATE = "{name} n'a pas accepté l'échange, rien ne change."
RESULT_FAILED_TEXT = (
    "L'échange n'a pas pu se faire, la situation a changé entre-temps."
)
RESULT_REVERTED_TEXT = (
    "C'est fait, l'échange est annulé et les volets reviennent comme avant."
)


def limit_text(instant, tz="Europe/Paris"):
    """« jeudi 17 décembre à 17h » (ou « 17h05 ») depuis un instant ISO avec
    fuseau, en heure de Paris, sans deux-points."""

    from datetime import datetime
    from zoneinfo import ZoneInfo

    stamp = datetime.fromisoformat(str(instant).replace("Z", "+00:00"))

    if stamp.tzinfo is None:
        raise ValueError("Instant sans fuseau.")

    local = stamp.astimezone(ZoneInfo(tz))
    hour = f"{local.hour}h" + (f"{local.minute:02d}" if local.minute else "")

    return f"{long_day(local.date().isoformat())} à {hour}"


def request_text(kind, proposer, limit, *, day=None, take_day=None,
                 give_day=None, other=None, third=False):
    """Message d'un votant. kind : shutters_replace, shutters_swap ou revert.
    third : le votant n'est pas une des deux personnes concernées (accords
    others ou admin), texte neutre."""

    proposer = _name(proposer)

    if third:
        return check_body(REQUEST_THIRD_TEMPLATE.format(
            proposer=proposer, other=_name(other), limit=limit,
        ))

    if kind == "shutters_replace":
        return check_body(REQUEST_REPLACE_TEMPLATE.format(
            proposer=proposer, day=long_day(day), limit=limit,
        ))

    if kind == "shutters_swap":
        return check_body(REQUEST_SWAP_TEMPLATE.format(
            proposer=proposer, take_day=long_day(take_day),
            give_day=long_day(give_day), limit=limit,
        ))

    if kind == "revert":
        return check_body(REQUEST_REVERT_TEMPLATE.format(
            proposer=proposer, limit=limit,
        ))

    raise ValueError(f"Type d'échange inconnu : {kind!r}")


def result_taker_text(day, replaced):
    return check_body(RESULT_TAKER_TEMPLATE.format(
        day=long_day(day), of=of_name(replaced),
    ))


def result_relieved_text(name, day):
    return check_body(RESULT_RELIEVED_TEMPLATE.format(
        name=_name(name), day=long_day(day),
    ))


def result_swap_text(take_day, other, give_day):
    return check_body(RESULT_SWAP_TEMPLATE.format(
        take_day=long_day(take_day), of=of_name(other), other=_name(other),
        give_day=long_day(give_day),
    ))


def result_refused_text(name):
    return check_body(RESULT_REFUSED_TEMPLATE.format(name=_name(name)))


def result_failed_text():
    return check_body(RESULT_FAILED_TEXT)


def result_reverted_text():
    return check_body(RESULT_REVERTED_TEXT)


# ============================================================
# GRAND MÉNAGE ENTRE COLOCATAIRES (F7b et C3, plan phase 6e) : échange d'une tâche,
# remplacement et contestation d'un témoignage. Jumelles de
# app/src/obligationTexts.js (même fixture).
# ============================================================

# Forme « la cuisine » ; la forme « de la cuisine » et la salle de bain avec
# textiles viennent de notification_texts.
TASK_THE = {
    "bathroom": "la salle de bain",
    "kitchen": "la cuisine",
    "common": "le salon et les espaces communs",
    "toilets": "les toilettes",
    "vacuum_deep": "l'aspirateur dans toute la maison",
    "mop": "la serpillière dans tout l'appartement, salle de bain et toilettes comprises",
}
TASK_THE_TEXTILES = "la salle de bain et les textiles"

REQUEST_CLEANING_SWAP_TEMPLATE = (
    "{proposer} te propose d'échanger ta tâche {voter_task} contre sa tâche "
    "{proposer_task} pour ce grand ménage. " + REQUEST_END
)
REQUEST_CLEANING_THIRD_TEMPLATE = (
    "{proposer} propose un échange du grand ménage avec {other}. " + REQUEST_END
)
REQUEST_CLEANING_REVERT_TEMPLATE = (
    "{proposer} te propose d'annuler l'échange du grand ménage. " + REQUEST_END
)
REQUEST_REPLACEMENT_TEMPLATE = (
    "{proposer} dit avoir fait {task} à ta place. Tu confirmes ? "
    "Réponds-moi d'ici {limit}."
)
REQUEST_CONTEST_TEMPLATE = (
    "{proposer} conteste ton témoignage pour {task}. Si tu es d'accord, la "
    "tâche redevient à faire. Réponds-moi d'ici {limit}."
)
RESULT_CLEANING_SWAP_TEMPLATE = (
    "C'est fait, pour ce grand ménage ta tâche devient celle {task_of}."
)
RESULT_CLEANING_REVERTED_TEXT = (
    "C'est fait, l'échange est annulé et les tâches reviennent comme avant."
)
RESULT_REPLACEMENT_DONE_TEMPLATE = (
    "C'est confirmé, la tâche {task_of} est notée comme faite."
)
RESULT_REPLACEMENT_REFUSED_TEMPLATE = "{name} n'a pas confirmé, rien ne change."
RESULT_CONTEST_DONE_TEMPLATE = "C'est accepté, la tâche {task_of} redevient à faire."
RESULT_CONTEST_REFUSED_TEMPLATE = "{name} maintient son témoignage, rien ne change."
RESULT_CLAIM_FAILED_TEXT = (
    "La demande n'a pas pu aboutir, la situation a changé entre-temps."
)


def _due_day(due):
    return None if due is None else date.fromisoformat(str(due))


def task_the(code, due=None):
    """« la cuisine » ; la salle de bain comprend les textiles selon
    l'échéance `due` (AAAA-MM-JJ) du cycle."""

    if includes_textiles(code, _due_day(due)):
        return TASK_THE_TEXTILES

    if code not in TASK_THE:
        raise ValueError(f"Tâche inconnue : {code!r}")

    return TASK_THE[code]


def task_of(code, due=None):
    """« de la cuisine », comme dans les messages du grand ménage."""

    if includes_textiles(code, _due_day(due)):
        return TEXTILES_LABELS["de"]

    if code not in CLEANING_LABELS:
        raise ValueError(f"Tâche inconnue : {code!r}")

    return CLEANING_LABELS[code]["de"]


def cleaning_swap_request_text(proposer, limit, voter_code, proposer_code, due):
    return check_body(REQUEST_CLEANING_SWAP_TEMPLATE.format(
        proposer=_name(proposer), voter_task=task_of(voter_code, due),
        proposer_task=task_of(proposer_code, due), limit=limit,
    ))


def cleaning_third_request_text(proposer, limit, other):
    return check_body(REQUEST_CLEANING_THIRD_TEMPLATE.format(
        proposer=_name(proposer), other=_name(other), limit=limit,
    ))


def cleaning_revert_request_text(proposer, limit):
    return check_body(REQUEST_CLEANING_REVERT_TEMPLATE.format(
        proposer=_name(proposer), limit=limit,
    ))


def replacement_request_text(proposer, limit, code, due):
    return check_body(REQUEST_REPLACEMENT_TEMPLATE.format(
        proposer=_name(proposer), task=task_the(code, due), limit=limit,
    ))


def contest_request_text(proposer, limit, code, due):
    return check_body(REQUEST_CONTEST_TEMPLATE.format(
        proposer=_name(proposer), task=task_the(code, due), limit=limit,
    ))


def cleaning_swap_result_text(code, due):
    return check_body(RESULT_CLEANING_SWAP_TEMPLATE.format(task_of=task_of(code, due)))


def cleaning_reverted_text():
    return check_body(RESULT_CLEANING_REVERTED_TEXT)


def replacement_done_text(code, due):
    return check_body(RESULT_REPLACEMENT_DONE_TEMPLATE.format(task_of=task_of(code, due)))


def replacement_refused_text(name):
    return check_body(RESULT_REPLACEMENT_REFUSED_TEMPLATE.format(name=_name(name)))


def contest_done_text(code, due):
    return check_body(RESULT_CONTEST_DONE_TEMPLATE.format(task_of=task_of(code, due)))


def contest_refused_text(name):
    return check_body(RESULT_CONTEST_REFUSED_TEMPLATE.format(name=_name(name)))


def claim_failed_text():
    return check_body(RESULT_CLAIM_FAILED_TEXT)
