"""
Housekeeper — textes des messages de production (source unique côté moteur).

Le transport (app/src/productionOutboxSender.js) envoie le corps préparé
ici, sans le modifier.

Règles d'écriture :
- phrases naturelles, sans deux-points ni listes « Nom : tâche » ;
- dates en français, en toutes lettres, sans heure ni année
  (« samedi 19 décembre ») ;
- libellés humains (tests/fixtures/cleaning_labels.json, partagé avec
  app/src/householdTools.js) ;
- jamais de numéro ni d'identifiant WhatsApp dans un texte.

Annonce, répartition et rappel sont en service. La présentation est
le texte validé par le coordinateur, identique à app/src/memberIntro.js
(tests/fixtures/notification_texts_expected.json).

Fêtes : quand l'échéance d'un cycle est avancée (cleaning_admin.py
set-deadline), l'annonce et la répartition ajoutent HOLIDAY_NOTE, sans
nommer de fête. Sections mensuelles du cahier (E2b) : MONTHLY_TEXT dans la
répartition privée et ANNOUNCE_MONTHLY dans l'annonce du groupe, au premier
grand ménage du mois (cycle_deadlines.py) ; rien pour un cycle sans tâche
mensuelle.
"""

import json
import sys
from datetime import date
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import cleaning_rules
from cleaning_rules import (  # noqa: E402
    HEAVY_TASKS,
    LIGHT_TASKS,
    includes_textiles,
)


# ============================================================
# LIBELLÉS
# ============================================================

# label : forme autonome (outil Gemini) ;
# de    : complément de « s'occuper de … ».
CLEANING_LABELS = {
    "bathroom": {
        "label": "Salle de bain",
        "de": "de la salle de bain",
    },
    "kitchen": {
        "label": "Cuisine",
        "de": "de la cuisine",
    },
    "common": {
        "label": "Salon et espaces communs",
        "de": "du salon et des espaces communs",
    },
    "toilets": {
        "label": "Toilettes",
        "de": "des toilettes",
    },
    "vacuum_deep": {
        "label": "Aspirateur dans toute la maison",
        "de": "de l'aspirateur dans toute la maison",
    },
    "mop": {
        "label": "Serpillière dans tout l'appartement, salle de bain et toilettes comprises",
        "de": "de la serpillière dans tout l'appartement, salle de bain et toilettes comprises",
    },
}

# Salle de bain d'un grand ménage qui comprend les textiles (cleaning_rules).
TEXTILES_LABELS = {
    "label": "Salle de bain et textiles",
    "de": "de la salle de bain et des textiles",
}

WEEKDAYS = (
    "lundi", "mardi", "mercredi", "jeudi",
    "vendredi", "samedi", "dimanche",
)

MONTHS = (
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet",
    "août", "septembre", "octobre", "novembre", "décembre",
)


# ============================================================
# TEXTES
# ============================================================

# Présentation : une seule fois par membre (jamais Alex), avant son
# premier message privé.
INTRO_EXCLUDED_MEMBERS = ("Alex",)

INTRO_TEXT = (
    "Salut {prenom} 👋 Moi c'est Housekeeper, l'assistant ménage de "
    "l'appart, créé par Alex. Je t'écrirai ici pour le grand ménage, "
    "pour t'envoyer ta répartition et quelques rappels. Tu peux aussi me "
    "parler directement si tu as une question. Pense à enregistrer ce "
    "numéro sous « Housekeeper Bot » pour me reconnaître 🧹"
)

# Annonce au groupe, le dimanche du cycle : une phrase par personne.
ANNOUNCE_TITLE = (
    "🧹 C'est parti pour le grand ménage, à faire d'ici le {echeance}."
)
ANNOUNCE_LINE = "{responsable} s'occupe {taches}."

# Répartition privée, le dimanche du cycle (hors préférences).
ASSIGN_TEXT = (
    "🧹 {prenom}, pour ce grand ménage tu t'occupes {taches}. "
    "C'est à faire d'ici le {echeance}."
)

# Rappel privé (lundi, mercredi, vendredi, samedi), soumis aux
# préférences du membre. Dernière phrase imposée.
REMIND_TEXT = (
    "🔔 Petit rappel pour le grand ménage, tu t'occupes {taches}, "
    "à faire {echeance}. Si c'est déjà fait, ignore ce message."
)
REMIND_DUE_LATER = "d'ici le {jour}"
# Le jour de l'échéance, y compris quand elle tombe en
# semaine (fêtes) : « au plus tard ». Aucun deux-points.
REMIND_DUE_TODAY = "aujourd'hui au plus tard, {jour}"

# Échéance avancée pour les fêtes (annonce et répartition). Texte
# générique, ou fêtes nommées si l'administrateur a enregistré un libellé
# (cleaning_admin.py set-holiday-label, table tg_cycle_labels), par exemple
# « les fêtes de Noël et du Nouvel An ».
HOLIDAY_NOTE = (
    "Les jours de fête il n'y a pas de ménage, tout doit être fini avant."
)
HOLIDAY_NOTE_NAMED = "Pas de ménage pendant {fetes}, tout doit être fini avant."
HOLIDAY_LABEL_MAX = 80

# Premier grand ménage du mois, pour chaque tâche qui a des sections
# mensuelles dans le cahier (config/cleaning_handbook.json). Étape E2b :
# la phrase dit que c'est la semaine de grand ménage, avec ces tâches en
# plus (texte à valider par le coordinateur, aucun deux-points).
#   - répartition privée : les tâches mensuelles de la personne ;
#   - annonce du groupe : une phrase générale du même ton.
# Un cycle sans tâche mensuelle n'a aucune de ces phrases : son texte est
# identique à celui d'avant E2b (tests/test_monthly_text.py).
MONTHLY_TEXT = (
    "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches "
    "mensuelles {taches}."
)
MONTHLY_ITEM = "{tache} ({sujets})"
ANNOUNCE_MONTHLY = (
    "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches "
    "mensuelles."
)
MONTHLY_TITLE_GENERIC = "Une fois par mois"
HANDBOOK = ENGINE_DIR.parent / "config" / "cleaning_handbook.json"


# ============================================================
# MISE EN FORME
# ============================================================

def french_day(day):
    """date -> « samedi 19 décembre » (sans année ni heure)."""

    if not isinstance(day, date):
        raise ValueError("Date invalide.")

    number = "1er" if day.day == 1 else str(day.day)

    return f"{WEEKDAYS[day.weekday()]} {number} {MONTHS[day.month - 1]}"


def entry(task_code):
    try:
        return CLEANING_LABELS[task_code]
    except KeyError:
        raise ValueError(f"Tâche de grand ménage inconnue : {task_code}")


_LISTES_DU_CODE = (HEAVY_TASKS, LIGHT_TASKS, cleaning_rules.TEXTILES_SINCE)


def utiliser_listes(listes):
    """(grosses, petites, textiles depuis) des règles du foyer, ou None pour
    revenir à celles du code (cleaning_rules). Sert à l'ordre et à la
    formulation des messages."""

    global HEAVY_TASKS, LIGHT_TASKS

    grosses, petites, textiles = listes or _LISTES_DU_CODE

    # Une tâche sans libellé ici reste hors des listes du code : listes ignorées.
    if set(grosses) | set(petites) != set(_LISTES_DU_CODE[0]) | set(_LISTES_DU_CODE[1]):
        grosses, petites, textiles = _LISTES_DU_CODE

    HEAVY_TASKS, LIGHT_TASKS = tuple(grosses), tuple(petites)
    cleaning_rules.TEXTILES_SINCE = textiles or _LISTES_DU_CODE[2]


def category(task_code):
    if task_code in HEAVY_TASKS:
        return "heavy"
    if task_code in LIGHT_TASKS:
        return "light"
    raise ValueError(f"Tâche de grand ménage inconnue : {task_code}")


def ordered(task_codes):
    """Grosses puis petites, dans l'ordre des règles."""

    order = list(HEAVY_TASKS) + list(LIGHT_TASKS)

    for code in task_codes:
        entry(code)

    return sorted(task_codes, key=order.index)


def de_phrase(task_code, due=None):
    """Complément « de … » ; due : échéance du cycle (textiles compris dans
    la salle de bain à partir de cleaning_rules.TEXTILES_SINCE)."""

    if includes_textiles(task_code, due):
        return TEXTILES_LABELS["de"]

    return entry(task_code)["de"]


def join_tasks(task_codes, due=None):
    """« de la cuisine et de l'aspirateur… » ; « , ainsi que » si un
    complément contient déjà « et »."""

    parts = [de_phrase(code, due) for code in ordered(task_codes)]

    if not parts:
        raise ValueError("Aucune tâche.")

    if len(parts) == 1:
        return parts[0]

    head = parts[:-1]
    glue = ", ainsi que " if any(" et " in p for p in head) else " et "

    return ", ".join(head) + glue + parts[-1]


def intro_text(name, administratrice=INTRO_EXCLUDED_MEMBERS[0]):
    if not name or not name.strip():
        raise ValueError("Prénom obligatoire.")

    # « créé par Alex » n'est vrai que pour ce foyer : ailleurs, la personne
    # qui administre est nommée. Jumelle de introText (app/src/memberIntro.js).
    modele = INTRO_TEXT

    if administratrice != INTRO_EXCLUDED_MEMBERS[0]:
        nom = administratrice.replace("{", "{{").replace("}", "}}")
        modele = modele.replace("créé par Alex.", f"administré par {nom}.")

    return modele.format(prenom=name.strip())


def monthly_sections(task_code, handbook=None):
    """Sujets des sections « monthly » du cahier pour une tâche.
    Cahier illisible ou mal formé : ValueError (aucune supposition)."""

    entry(task_code)
    path = Path(handbook) if handbook else HANDBOOK

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        sections = data["tasks"][task_code]["sections"]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ValueError("Cahier de ménage illisible.") from exc

    subjects = []

    for section in sections:
        if not isinstance(section, dict) or section.get("frequency") != "monthly":
            continue

        title = str(section.get("title") or "").strip()
        subject = title

        if not title or title == MONTHLY_TITLE_GENERIC:
            subject = str(section.get("products") or "").split("—")[0].strip()

        if not subject:
            raise ValueError("Section mensuelle sans sujet dans le cahier.")

        subjects.append(subject[0].lower() + subject[1:])

    return subjects


def monthly_item(task_code, subjects):
    return MONTHLY_ITEM.format(
        tache=entry(task_code)["de"], sujets=", ".join(subjects),
    )


def monthly_text(task_code, subjects):
    """Phrase pour une seule tâche (aucune si elle n'a pas de sujets)."""

    if not subjects:
        return None

    return MONTHLY_TEXT.format(taches=monthly_item(task_code, subjects))


def monthly_sentence(monthly):
    """Répartition privée : une seule phrase pour toutes les tâches
    mensuelles de la personne, dans l'ordre des règles (grosses puis
    petites). monthly : {task_code: [sujets]}. Aucune phrase sans sujets."""

    items = [
        monthly_item(code, monthly[code])
        for code in ordered(list(monthly or {}))
        if monthly[code]
    ]

    if not items:
        return None

    joined = items[0] if len(items) == 1 else (
        ", ".join(items[:-1]) + " et " + items[-1]
    )

    return MONTHLY_TEXT.format(taches=joined)


def monthly_announce(monthly):
    """Annonce du groupe : phrase générale, seulement si au moins une
    tâche du cycle a des sections mensuelles."""

    monthly = monthly or {}

    for code in monthly:
        entry(code)

    return ANNOUNCE_MONTHLY if any(monthly.values()) else None


def check_holiday_label(label):
    """Libellé des fêtes : une ligne, 1 à 80 caractères, sans deux-points
    (aucun texte du bot n'a de deux-points). Retourne le libellé nettoyé
    ou lève ValueError."""

    if not isinstance(label, str):
        raise ValueError("Libellé des fêtes absent.")

    label = " ".join(label.split())

    if not 1 <= len(label) <= HOLIDAY_LABEL_MAX:
        raise ValueError(
            f"Libellé des fêtes vide ou trop long (max {HOLIDAY_LABEL_MAX})."
        )

    if ":" in label:
        raise ValueError("Libellé des fêtes sans deux-points.")

    return label


def holiday_note(label=None):
    """Note des fêtes : nommées si un libellé est enregistré."""

    if label is None:
        return HOLIDAY_NOTE

    return HOLIDAY_NOTE_NAMED.format(fetes=check_holiday_label(label))


def announce_text(tasks, due, holiday=False, holiday_label=None,
                  monthly=None):
    """tasks : [(task_code, assigned_to)] ; une phrase par responsable,
    dans l'ordre de sa première tâche (grosses puis petites).
    monthly : {task_code: [sujets]} du cycle entier (premier grand ménage
    du mois) ; une phrase générale s'ajoute avant les responsables."""

    by_person = {}

    for code in ordered([code for code, _ in tasks]):
        person = dict(tasks)[code]
        by_person.setdefault(person, []).append(code)

    lines = [ANNOUNCE_TITLE.format(echeance=french_day(due))]

    if holiday:
        lines.append(holiday_note(holiday_label))

    general = monthly_announce(monthly)

    if general:
        lines.append(general)

    for person, codes in by_person.items():
        lines.append(ANNOUNCE_LINE.format(
            responsable=person, taches=join_tasks(codes, due),
        ))

    return "\n".join(lines)


def assign_text(name, task_codes, due, holiday=False, monthly=None,
                holiday_label=None):
    """monthly : {task_code: [sujets]} des tâches de CETTE personne
    (premier grand ménage du mois)."""

    parts = [ASSIGN_TEXT.format(
        prenom=name, taches=join_tasks(task_codes, due),
        echeance=french_day(due),
    )]

    if holiday:
        parts.append(holiday_note(holiday_label))

    sentence = monthly_sentence(monthly)

    if sentence:
        parts.append(sentence)

    return " ".join(parts)


def remind_text(task_codes, due, day):
    template = REMIND_DUE_TODAY if day == due else REMIND_DUE_LATER

    return REMIND_TEXT.format(
        taches=join_tasks(task_codes, due),
        echeance=template.format(jour=french_day(due)),
    )
