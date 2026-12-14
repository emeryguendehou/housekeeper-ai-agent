#!/usr/bin/env python3
"""
Housekeeper AI Agent — Règles du grand ménage (source unique).

- Grosses tâches : bathroom, kitchen, common.
- Petites tâches : toilets, vacuum_deep, mop.
- Une grosse + une petite par personne et par cycle.
- Cycle du dimanche au samedi ; échéance au jour (samedi).
  L'heure 12:00 Europe/Paris est purement technique.
- Grille : ancre CLEANING_ANCHOR (dimanche), intervalle
  CLEANING_INTERVAL_DAYS.

Fonctions pures, sans accès SQLite ni réseau. L'ancre et
l'intervalle sont paramétrables (valeurs par défaut = constantes).

Rotation sur 3 créneaux (slot 0, 1, 2), à partir d'une première
répartition : au créneau k, la grosse de chaque personne est
décalée de +k dans l'ordre HEAVY_TASKS, sa petite de +s·k dans
l'ordre LIGHT_TASKS. Avec h et l les indices de la grosse et de la
petite d'une même personne au créneau 0, les couples (grosse,
petite) suivent une bijection affine l = a·h + c (mod 3), a ∈ {1, 2}.
- pairing 'fixed' : s = a, les trois couples restent identiques ;
- pairing 'vary'  : s = 3 − a, les 9 couples (personne, créneau)
  sont tous distincts.
Dans les deux cas : chaque personne fait chaque tâche une fois sur
3 créneaux et ne refait jamais la même tâche d'un créneau au
suivant (y compris du créneau 2 au créneau 0).
"""

from datetime import date, datetime, time, timedelta
from itertools import permutations
from zoneinfo import ZoneInfo


TZ = ZoneInfo("Europe/Paris")

HEAVY_TASKS = (
    "bathroom",
    "kitchen",
    "common",
)

LIGHT_TASKS = (
    "toilets",
    "vacuum_deep",
    "mop",
)

CLEANING_TASKS = HEAVY_TASKS + LIGHT_TASKS

# Décision du 13/12 : pendant le grand ménage, les textiles de la maison font
# partie de la tâche salle de bain (même personne, même échéance). Vaut pour
# les cycles dont l'échéance est à partir de cette date ; les cycles passés ne
# changent pas. L'identifiant de la tâche et la rotation ne changent pas.
TEXTILES_TASK = "bathroom"
TEXTILES_SINCE = date(2026, 12, 13)


def includes_textiles(task_code, due):
    """Vrai si la tâche, à cette échéance (date), comprend les textiles."""

    return (
        task_code == TEXTILES_TASK and due is not None and due >= TEXTILES_SINCE
    )

# Dernier grand ménage réel : dimanche 29 novembre 2026.
CLEANING_ANCHOR = date(2026, 11, 29)

# Fréquence du grand ménage.
CLEANING_INTERVAL_DAYS = 14

ALLOWED_INTERVALS = (7, 14)

PAIRINGS = ("vary", "fixed")

DUE_TIME = time(12)

SLOTS = 3


# ============================================================
# CONTRÔLES DES CONSTANTES
# ============================================================

def check_constants(
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
    heavy=HEAVY_TASKS,
    light=LIGHT_TASKS,
):
    if not isinstance(anchor, date) or isinstance(anchor, datetime):
        raise ValueError("Ancre du grand ménage invalide.")

    if anchor.weekday() != 6:
        raise ValueError(
            "L'ancre du grand ménage doit être un dimanche."
        )

    if interval not in ALLOWED_INTERVALS:
        raise ValueError(
            "Intervalle du grand ménage invalide : "
            "7 ou 14 jours attendus."
        )

    heavy = tuple(heavy)
    light = tuple(light)

    if len(heavy) != 3 or len(set(heavy)) != 3:
        raise ValueError(
            "Il faut exactement trois grosses tâches distinctes."
        )

    if len(light) != 3 or len(set(light)) != 3:
        raise ValueError(
            "Il faut exactement trois petites tâches distinctes."
        )

    if set(heavy) & set(light):
        raise ValueError(
            "Une tâche ne peut être à la fois grosse et petite."
        )


# Contrôle à l'import : un module mal configuré ne se charge pas.
check_constants()


# ============================================================
# GRILLE ET ÉCHÉANCES
# ============================================================

def is_aligned(
    day,
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
):
    """Dimanche aligné sur la grille, avant ou après l'ancre."""

    return (
        day.weekday() == 6
        and (day - anchor).days % interval == 0
    )


def is_on_grid(
    day,
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
):
    """Dimanche de grand ménage, à partir de l'ancre incluse."""

    return day >= anchor and is_aligned(day, anchor, interval)


def cycle_index(
    sunday,
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
):
    """Indice du cycle depuis l'ancre (0 = ancre)."""

    if not is_on_grid(sunday, anchor, interval):
        raise ValueError(
            f"{sunday.isoformat()} n'est pas un dimanche "
            "de grand ménage."
        )

    return (sunday - anchor).days // interval


def next_sundays(
    start,
    count,
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
):
    """Les `count` dimanches de la grille à partir de `start` inclus."""

    if start <= anchor:
        first = anchor
    else:
        elapsed = (start - anchor).days
        steps = -(-elapsed // interval)
        first = anchor + timedelta(days=steps * interval)

    return [
        first + timedelta(days=i * interval)
        for i in range(count)
    ]


def due_for(sunday):
    """Échéance technique : samedi suivant, 12:00 Europe/Paris."""

    if sunday.weekday() != 6:
        raise ValueError("La date doit être un dimanche.")

    saturday = sunday + timedelta(days=6)

    return datetime.combine(
        saturday,
        DUE_TIME,
        TZ,
    ).isoformat(timespec="seconds")


def plan_slot(
    sunday,
    base_sunday,
    anchor=CLEANING_ANCHOR,
    interval=CLEANING_INTERVAL_DAYS,
):
    if not is_on_grid(base_sunday, anchor, interval):
        raise ValueError(
            "Le dimanche de base du plan est hors grille."
        )

    cycle_index(sunday, anchor, interval)

    if sunday < base_sunday:
        raise ValueError(
            f"Cycle {sunday.isoformat()} antérieur au plan "
            f"(base {base_sunday.isoformat()})."
        )

    return ((sunday - base_sunday).days // interval) % SLOTS


# ============================================================
# RÉPARTITIONS
# ============================================================

def category(code):
    if code in HEAVY_TASKS:
        return "heavy"

    if code in LIGHT_TASKS:
        return "light"

    raise ValueError(f"Tâche de grand ménage inconnue : {code}")


def parse_allocation(text):
    """
    "code=Nom,code=Nom" -> {code: Nom}.
    "none" ou chaîne vide -> {} (cycle précédent inconnu).
    """

    if text is None:
        return {}

    text = text.strip()

    if text == "" or text.lower() == "none":
        return {}

    allocation = {}

    for chunk in text.split(","):
        chunk = chunk.strip()

        if not chunk:
            continue

        if chunk.count("=") != 1:
            raise ValueError(
                f"Élément invalide : « {chunk} » "
                "(format attendu code=Nom)."
            )

        code, name = (part.strip() for part in chunk.split("="))

        category(code)

        if not name:
            raise ValueError(f"Nom manquant pour {code}.")

        if code in allocation:
            raise ValueError(f"Tâche répétée : {code}.")

        allocation[code] = name

    return allocation


def format_allocation(allocation):
    return ",".join(
        f"{code}={allocation[code]}"
        for code in CLEANING_TASKS
        if code in allocation
    )


def validate_allocation(allocation, members, partial=False):
    """
    Vérifie qu'une répartition {code: membre} respecte
    1 grosse + 1 petite par personne.

    partial=True : répartition incomplète admise (cycle précédent
    partiellement connu), mais jamais deux grosses ou deux petites
    pour une même personne, ni de membre inconnu.

    Retourne {membre: {"heavy": code|None, "light": code|None}}.
    """

    members = tuple(members)

    if len(members) != 3 or len(set(members)) != 3:
        raise ValueError("Il faut exactement trois membres distincts.")

    if not isinstance(allocation, dict):
        raise ValueError("Répartition invalide.")

    per_member = {
        member: {"heavy": None, "light": None}
        for member in members
    }

    for code, member in allocation.items():
        kind = category(code)

        if member not in per_member:
            raise ValueError(
                f"Membre inconnu ou inactif : {member}"
            )

        if per_member[member][kind] is not None:
            label = "grosses" if kind == "heavy" else "petites"
            raise ValueError(
                f"{member} aurait deux {label} tâches "
                f"({per_member[member][kind]} et {code})."
            )

        per_member[member][kind] = code

    if not partial:
        missing = [
            code for code in CLEANING_TASKS
            if code not in allocation
        ]

        if missing:
            raise ValueError(
                "Répartition incomplète, tâches manquantes : "
                + ", ".join(missing)
            )

    return per_member


def is_complete(allocation):
    return set(allocation) == set(CLEANING_TASKS)


def check_no_repeat(previous, target):
    """Aucune tâche connue du cycle précédent refaite par la même personne."""

    repeats = [
        f"{code} ({previous[code]})"
        for code in CLEANING_TASKS
        if code in previous
        and code in target
        and previous[code] == target[code]
    ]

    if repeats:
        raise ValueError(
            "Même tâche deux cycles de suite : "
            + ", ".join(repeats)
        )


def all_allocations(members):
    """Les 36 répartitions valides, dans un ordre déterministe."""

    members = tuple(members)
    result = []

    for heavy_owners in permutations(members):
        for light_owners in permutations(members):
            allocation = dict(zip(HEAVY_TASKS, heavy_owners))
            allocation.update(zip(LIGHT_TASKS, light_owners))
            result.append(allocation)

    return result


def candidates(previous, members):
    """
    Répartitions possibles pour le cycle suivant un cycle
    `previous` (partiel, complet ou vide {}).
    """

    validate_allocation(previous, members, partial=True)

    result = []

    for allocation in all_allocations(members):
        try:
            check_no_repeat(previous, allocation)
        except ValueError:
            continue

        result.append(allocation)

    return result


# ============================================================
# PLAN SUR TROIS CRÉNEAUX
# ============================================================

def _indices(allocation, members):
    per_member = validate_allocation(allocation, members)

    return {
        member: (
            HEAVY_TASKS.index(codes["heavy"]),
            LIGHT_TASKS.index(codes["light"]),
        )
        for member, codes in per_member.items()
    }


def pairing_slope(allocation, members):
    """
    Pente a de la bijection grosse -> petite (l = a·h + c mod 3).
    Toute permutation de Z/3 est affine : a vaut 1 ou 2.
    """

    indices = _indices(allocation, members)
    sigma = {h: l for h, l in indices.values()}

    for slope in (1, 2):
        offset = (sigma[0] - slope * 0) % 3

        if all(
            sigma[h] == (slope * h + offset) % 3
            for h in range(3)
        ):
            return slope

    raise ValueError("Répartition inattendue.")  # pragma: no cover


def light_step(allocation, members, pairing="vary"):
    if pairing not in PAIRINGS:
        raise ValueError(
            "Pairing invalide : 'vary' ou 'fixed' attendu."
        )

    slope = pairing_slope(allocation, members)

    return slope if pairing == "fixed" else 3 - slope


def shift(allocation, members, steps, light_steps):
    """Décale chaque grosse de +steps et chaque petite de +light_steps."""

    shifted = {}

    for member, (h, l) in _indices(allocation, members).items():
        shifted[HEAVY_TASKS[(h + steps) % 3]] = member
        shifted[LIGHT_TASKS[(l + light_steps) % 3]] = member

    return {code: shifted[code] for code in CLEANING_TASKS}


def build_plan(first_allocation, members, pairing="vary"):
    """
    Trois créneaux à partir de la première répartition.
    Retourne [ {code: membre}, {…}, {…} ] (créneaux 0, 1, 2).
    """

    step = light_step(first_allocation, members, pairing)

    plan = [
        shift(first_allocation, members, k, step * k)
        for k in range(SLOTS)
    ]

    validate_plan(plan, members)

    return plan


def next_after(previous, members, pairing="vary"):
    """Cycle suivant un cycle complet, par simple décalage."""

    step = light_step(previous, members, pairing)

    return shift(previous, members, 1, step)


def validate_plan(plan, members):
    if len(plan) != SLOTS:
        raise ValueError("Le plan doit contenir trois créneaux.")

    for allocation in plan:
        validate_allocation(allocation, members)

    for k in range(SLOTS):
        check_no_repeat(plan[k], plan[(k + 1) % SLOTS])

    for member in members:
        done = [
            code
            for allocation in plan
            for code, owner in allocation.items()
            if owner == member
        ]

        if sorted(done) != sorted(CLEANING_TASKS):
            raise ValueError(
                f"Plan déséquilibré pour {member}."
            )


def couples(allocation):
    """{membre: (grosse, petite)}."""

    result = {}

    for code, member in allocation.items():
        result.setdefault(member, [None, None])
        result[member][0 if code in HEAVY_TASKS else 1] = code

    return {member: tuple(pair) for member, pair in result.items()}
