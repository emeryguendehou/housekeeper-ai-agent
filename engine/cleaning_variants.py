#!/usr/bin/env python3
"""
Housekeeper AI Agent — Variantes du grand ménage (à partir du 24/01/2027).

Générateur déterministe des répartitions du grand ménage. Les cycles
du 13/12/2026, 27/12/2026 et 10/01/2027 restent ceux du plan figé
(tg_rotation_plan, trois créneaux) ; à partir de VARIANTS_START, chaque
répartition est calculée ici, figée dans tg_cycle_allocations par
cleaning_admin.py freeze-variants (ou par le gel automatique de
l'orchestrateur 14 jours avant le cycle), puis lue telle quelle par
task_generator.py. Rien n'est jamais recalculé après le gel.

Contraintes dures entre deux cycles consécutifs (cleaning_rules) : une
grosse et une petite par personne, jamais la même grosse, jamais la
même petite, jamais le même couple. Avec trois personnes il reste
exactement 4 répartitions possibles à chaque cycle (les trois grosses
tournent d'un cran dans un sens ou dans l'autre, idem pour les
petites).

Choix parmi ces 4 : on examine toutes les suites de HORIZON cycles et
on garde la plus petite selon, dans l'ordre :
  R  nombre de fois où une personne reçoit un couple qu'elle a déjà
     fait (on vise 0) ;
  W  pire écart, sur la suite, entre la grosse la plus faite et la
     moins faite d'une personne, et pareil pour les petites ;
  S  somme de ces écarts sur la suite ;
  Q  somme des carrés des compteurs à la fin de la suite ;
  puis la suite des numéros de candidats (0 à 35, ordre de
  cleaning_rules.all_allocations), la plus petite d'abord.
Seul le premier cycle de la meilleure suite est figé.

Fonctions pures (aucune base, aucun réseau), plus une section de
lecture SQLite en lecture seule (aucune écriture ici).

Toute modification de l'algorithme doit changer GENERATOR_VERSION et la
fixture tests/fixtures/cleaning_variants_expected.json.
"""

import sys

from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path


ENGINE_DIR = Path(__file__).resolve().parent

if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import cleaning_rules as rules  # noqa: E402


# Premier cycle dont la répartition n'est plus lue dans le plan figé.
VARIANTS_START = date(2027, 1, 24)

GENERATOR_VERSION = "variants-v1"

# Nombre de cycles examinés d'avance pour choisir le cycle suivant.
HORIZON = 3

# Répartitions possibles quand le cycle précédent est complet.
EXPECTED_CANDIDATES = 4

TABLE = "tg_cycle_allocations"

# Échanges du grand ménage entre colocataires (F7b, plan phase 6e), créée par
# agreements_admin.py migrate. Table absente : aucun échange.
SWAPS_TABLE = "hk_cycle_swaps"

# Dernier cycle du plan figé : un échange vaut au moins jusque-là.
LAST_PLAN_SUNDAY = VARIANTS_START - timedelta(days=rules.CLEANING_INTERVAL_DAYS)

SWAP_SIZES = {"heavy": rules.HEAVY_TASKS, "light": rules.LIGHT_TASKS}


# ============================================================
# FORMES D'UNE RÉPARTITION
# ============================================================

def normalize(allocation, members):
    """
    Une répartition sous forme {code: membre}, ordre de
    cleaning_rules.CLEANING_TASKS, validée (1 grosse + 1 petite par
    personne). Accepte un dict {code: membre} ou des lignes
    (member_name, heavy_code, light_code) : tuples, dicts ou
    sqlite3.Row.
    """

    members = tuple(members)

    if isinstance(allocation, dict):
        result = dict(allocation)
    else:
        result = {}

        for row in allocation:
            if hasattr(row, "keys"):
                member = row["member_name"]
                heavy = row["heavy_code"]
                light = row["light_code"]
            else:
                member, heavy, light = row

            for code in (heavy, light):
                if code in result:
                    raise ValueError(f"Tâche répétée : {code}.")

                result[code] = member

    rules.validate_allocation(result, members)

    return {code: result[code] for code in rules.CLEANING_TASKS}


def _pairs(allocation, members):
    """((grosse, petite) de chaque membre, dans l'ordre de `members`)."""

    couples = rules.couples(allocation)

    return tuple(couples[member] for member in members)


@lru_cache(maxsize=None)
def _universe(members):
    """
    Les 36 répartitions valides, numérotées dans l'ordre de
    cleaning_rules.all_allocations, sous forme de couples par membre,
    et pour chacune la liste des numéros de ses successeurs possibles
    (aucune grosse, aucune petite, aucun couple repris).
    """

    allocations = rules.all_allocations(members)
    pairs = tuple(_pairs(a, members) for a in allocations)
    successors = []

    for before in pairs:
        successors.append(tuple(
            number
            for number, after in enumerate(pairs)
            if all(
                after[p][0] != before[p][0]
                and after[p][1] != before[p][1]
                for p in range(len(members))
            )
        ))

    return allocations, pairs, tuple(successors)


def number_of(allocation, members):
    """Numéro (0 à 35) de la répartition dans all_allocations."""

    members = tuple(members)
    allocations, pairs, _ = _universe(members)

    return pairs.index(_pairs(normalize(allocation, members), members))


def candidate_numbers(previous, members):
    """Numéros des répartitions possibles après `previous`."""

    members = tuple(members)
    allocations, pairs, successors = _universe(members)
    number = number_of(previous, members)

    return list(successors[number])


# ============================================================
# COMPTEURS
# ============================================================

def counts(history, members):
    """
    Compteurs par personne : {membre: {"heavy": {code: n},
    "light": {code: n}, "couples": {"grosse+petite": n}}}.
    """

    members = tuple(members)
    result = {
        member: {
            "heavy": {code: 0 for code in rules.HEAVY_TASKS},
            "light": {code: 0 for code in rules.LIGHT_TASKS},
            "couples": {
                f"{h}+{l}": 0
                for h in rules.HEAVY_TASKS
                for l in rules.LIGHT_TASKS
            },
        }
        for member in members
    }

    for allocation in history:
        allocation = normalize(allocation, members)

        for member, (heavy, light) in rules.couples(allocation).items():
            result[member]["heavy"][heavy] += 1
            result[member]["light"][light] += 1
            result[member]["couples"][f"{heavy}+{light}"] += 1

    return result


def spreads(history, members):
    """(pire écart des grosses, pire écart des petites) sur l'historique."""

    heavy = light = 0

    for member_counts in counts(history, members).values():
        h = member_counts["heavy"].values()
        l = member_counts["light"].values()
        heavy = max(heavy, max(h) - min(h))
        light = max(light, max(l) - min(l))

    return heavy, light


# ============================================================
# CHOIX
# ============================================================

class _Tally:
    """Compteurs modifiables (avec retour arrière) pour l'exploration."""

    def __init__(self, history_pairs, size):
        self.size = size
        self.couple = [[[0] * 3 for _ in range(3)] for _ in range(size)]
        self.heavy = [[0] * 3 for _ in range(size)]
        self.light = [[0] * 3 for _ in range(size)]

        for pairs in history_pairs:
            self.add(pairs, 1)

    def add(self, pairs, sign):
        for p in range(self.size):
            h = rules.HEAVY_TASKS.index(pairs[p][0])
            l = rules.LIGHT_TASKS.index(pairs[p][1])
            self.couple[p][h][l] += sign
            self.heavy[p][h] += sign
            self.light[p][l] += sign

    def repeats(self, pairs):
        total = 0

        for p in range(self.size):
            h = rules.HEAVY_TASKS.index(pairs[p][0])
            l = rules.LIGHT_TASKS.index(pairs[p][1])
            total += self.couple[p][h][l]

        return total

    def spreads(self):
        heavy = max(max(row) - min(row) for row in self.heavy)
        light = max(max(row) - min(row) for row in self.light)

        return heavy, light

    def squares(self):
        return sum(
            v * v
            for rows in (self.heavy, self.light)
            for row in rows
            for v in row
        )


def _explore(tally, pairs, successors, number, depth, horizon, state, path):
    """
    Meilleure valeur (R, W, S, Q, suite) des suites de `horizon`
    cycles qui commencent par le candidat `number`.
    """

    repeats, worst, total = state
    candidate = pairs[number]

    repeats += tally.repeats(candidate)
    tally.add(candidate, 1)
    heavy, light = tally.spreads()
    worst = max(worst, heavy, light)
    total += heavy + light
    path = path + (number,)

    if depth + 1 == horizon:
        value = (repeats, worst, total, tally.squares(), path)
    else:
        value = min(
            _explore(
                tally, pairs, successors, following,
                depth + 1, horizon, (repeats, worst, total), path,
            )
            for following in successors[number]
        )

    tally.add(candidate, -1)

    return value


def choose_next(history, members, horizon=HORIZON):
    """
    Répartition du cycle qui suit le dernier de `history` (liste de
    répartitions complètes, du plus ancien au plus récent).

    Retourne {"allocation": {code: membre}, "number": n,
    "candidates": [{"number", "allocation", "repeated_couples",
    "value": {"R", "W", "S", "Q"}, "sequence": [numéros]}, ...],
    "chosen_index": i}. Les candidats sont dans l'ordre de leur numéro.
    """

    members = tuple(members)

    if horizon < 1:
        raise ValueError("L'horizon doit être d'au moins 1.")

    history = [normalize(a, members) for a in history]

    if not history:
        raise ValueError(
            "L'historique doit contenir au moins le cycle précédent."
        )

    allocations, pairs, successors = _universe(members)
    previous_number = number_of(history[-1], members)
    numbers = list(successors[previous_number])

    if len(numbers) != EXPECTED_CANDIDATES:
        raise ValueError(
            f"{len(numbers)} répartitions possibles trouvées, "
            f"{EXPECTED_CANDIDATES} attendues."
        )

    tally = _Tally([_pairs(a, members) for a in history], len(members))
    candidates = []

    for number in numbers:
        repeated = tally.repeats(pairs[number])
        r, w, s, q, path = _explore(
            tally, pairs, successors, number, 0, horizon, (0, 0, 0), (),
        )

        candidates.append({
            "number": number,
            "allocation": dict(allocations[number]),
            "repeated_couples": repeated,
            "value": {"R": r, "W": w, "S": s, "Q": q},
            "sequence": list(path),
            "_key": (r, w, s, q, path),
        })

    best = min(range(len(candidates)), key=lambda i: candidates[i]["_key"])

    for candidate in candidates:
        del candidate["_key"]

    return {
        "allocation": dict(candidates[best]["allocation"]),
        "number": candidates[best]["number"],
        "candidates": candidates,
        "chosen_index": best,
    }


def generate_detailed(history, members, count, horizon=HORIZON):
    """`count` choix successifs (chacun tient compte des précédents)."""

    if count < 1:
        raise ValueError("Il faut générer au moins un cycle.")

    members = tuple(members)
    work = [normalize(a, members) for a in history]
    choices = []

    for _ in range(count):
        choice = choose_next(work, members, horizon)
        choices.append(choice)
        work.append(choice["allocation"])

    return choices


def generate(history, members, count, horizon=HORIZON):
    """Les `count` répartitions suivantes, {code: membre}."""

    return [
        choice["allocation"]
        for choice in generate_detailed(history, members, count, horizon)
    ]


def check_chain(allocations, members):
    """
    Contraintes dures entre cycles consécutifs : chaque répartition
    est complète (1 grosse + 1 petite par personne) ; d'un cycle au
    suivant, ni la même grosse, ni la même petite, ni le même couple.
    Lève ValueError, sinon retourne True.
    """

    members = tuple(members)
    chain = [normalize(a, members) for a in allocations]

    for before, after in zip(chain, chain[1:]):
        rules.check_no_repeat(before, after)

        same = [
            member
            for member, pair in rules.couples(after).items()
            if rules.couples(before)[member] == pair
        ]

        if same:
            raise ValueError(
                "Même couple deux cycles de suite : "
                + ", ".join(sorted(same))
            )

    return True


def variant_sundays(start, count):
    """`count` dimanches de grille à partir de `start` (inclus)."""

    if not rules.is_on_grid(start):
        raise ValueError(
            f"{start.isoformat()} n'est pas un dimanche de grand ménage."
        )

    return [
        start + timedelta(days=rules.CLEANING_INTERVAL_DAYS * i)
        for i in range(count)
    ]


# ============================================================
# LECTURE SQLITE (lecture seule)
# ============================================================

PLAN_MISSING = (
    "Plan de rotation absent : exécuter d'abord "
    "cleaning_admin.py freeze-plan."
)


def table_present(db, name=TABLE):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone() is not None


def load_plan_slots(db, members):
    """(dimanche de base, [créneau 0, 1, 2]) du plan figé."""

    if not (
        table_present(db, "tg_rotation_meta")
        and table_present(db, "tg_rotation_plan")
    ):
        raise ValueError(PLAN_MISSING)

    meta = db.execute(
        "SELECT base_sunday FROM tg_rotation_meta WHERE id = 1"
    ).fetchone()

    if meta is None:
        raise ValueError(PLAN_MISSING)

    rows = db.execute(
        """
        SELECT slot, member_name, heavy_code, light_code
        FROM tg_rotation_plan
        ORDER BY slot, member_name
        """
    ).fetchall()

    if len(rows) != 9:
        raise ValueError("Plan de rotation incomplet.")

    plan = [{}, {}, {}]

    for row in rows:
        for code in (row[2], row[3]):
            if code in plan[row[0]]:
                raise ValueError("Plan de rotation invalide.")

            plan[row[0]][code] = row[1]

    rules.validate_plan(plan, tuple(members))

    return date.fromisoformat(meta[0]), plan


def frozen_allocations(db, members):
    """
    {dimanche: répartition} lues dans tg_cycle_allocations (table
    absente : {}). Chaque cycle doit avoir ses trois lignes et une
    répartition valide.
    """

    if not table_present(db):
        return {}

    members = tuple(members)
    grouped = {}

    for row in db.execute(
        f"""
        SELECT cycle_sunday, member_name, heavy_code, light_code
        FROM {TABLE}
        ORDER BY cycle_sunday, member_name
        """
    ):
        grouped.setdefault(row[0], []).append(row)

    result = {}

    for sunday_iso, rows in grouped.items():
        sunday = date.fromisoformat(sunday_iso)

        if sunday < VARIANTS_START or not rules.is_on_grid(sunday):
            raise ValueError(
                f"Cycle figé {sunday_iso} hors grille ou avant "
                f"{VARIANTS_START.isoformat()}."
            )

        try:
            result[sunday] = normalize(rows, members)
        except ValueError as exc:
            raise ValueError(
                f"Répartition figée du {sunday_iso} invalide : {exc}"
            ) from None

    return result


# ------------------------------------------------------------
# Échanges entre colocataires (F7b) : répartition effective
# ------------------------------------------------------------
#
# répartition effective = répartition de base (plan ou gel), plus les échanges
# actifs dont la portée couvre le cycle. Un échange permute, dans la seule
# taille concernée, les tâches de deux personnes : les deux échangent leur
# suite, la troisième ne change jamais, et deux cycles qui ne se répétaient
# pas ne se répètent pas davantage. Le plan et les gels ne sont pas réécrits.

def load_swaps(db):
    """Échanges actifs dans l'ordre des id (table absente : [])."""

    if not table_present(db, SWAPS_TABLE):
        return []

    return [
        {
            "id": row[0],
            "origin_sunday": date.fromisoformat(row[1]),
            "applies_until": date.fromisoformat(row[2]),
            "size": row[3],
            "member_a": row[4],
            "member_b": row[5],
        }
        for row in db.execute(
            f"""
            SELECT id, origin_sunday, applies_until, size, member_a, member_b
            FROM {SWAPS_TABLE}
            WHERE reverted_at IS NULL
            ORDER BY id
            """
        )
    ]


def swaps_for(sunday, swaps, origin_before=None):
    """
    Échanges qui couvrent le cycle `sunday` ; avec origin_before, seulement
    ceux nés dans un cycle antérieur à ce dimanche.
    """

    return [
        swap for swap in swaps
        if swap["origin_sunday"] <= sunday <= swap["applies_until"]
        and (origin_before is None or swap["origin_sunday"] < origin_before)
    ]


def apply_swaps(allocation, swaps):
    """Nouvelle répartition {code: membre}, échanges dans l'ordre des id."""

    result = dict(allocation)

    for swap in sorted(swaps, key=lambda item: item["id"]):
        other = {
            swap["member_a"]: swap["member_b"],
            swap["member_b"]: swap["member_a"],
        }

        for code in SWAP_SIZES[swap["size"]]:
            if code in result:
                result[code] = other.get(result[code], result[code])

    return result


def swap_applies_until(db):
    """
    Portée d'un échange décidé maintenant : le dernier cycle dont la
    répartition est déjà fixée (plan ou gel). Figée à l'application ; les
    cycles fixés ensuite sont calculés à partir de l'historique effectif.
    """

    if not table_present(db):
        return LAST_PLAN_SUNDAY

    row = db.execute(f"SELECT MAX(cycle_sunday) FROM {TABLE}").fetchone()

    if row is None or row[0] is None:
        return LAST_PLAN_SUNDAY

    return max(LAST_PLAN_SUNDAY, date.fromisoformat(row[0]))


def base_allocation(db, sunday, members):
    """
    Répartition de base du cycle `sunday`, sans les échanges : créneau du
    plan figé avant VARIANTS_START, sinon lignes de tg_cycle_allocations.
    None si le cycle n'est pas figé (ou antérieur au plan).
    """

    members = tuple(members)
    base, plan = load_plan_slots(db, members)

    if sunday < base:
        return None

    if sunday < VARIANTS_START:
        return dict(plan[rules.plan_slot(sunday, base)])

    return frozen_allocations(db, members).get(sunday)


def effective_allocation(db, sunday, members, origin_before=None):
    """Répartition de base plus les échanges qui couvrent ce cycle."""

    allocation = base_allocation(db, sunday, members)

    if allocation is None:
        return None

    return apply_swaps(
        allocation, swaps_for(sunday, load_swaps(db), origin_before)
    )


def allocation_of(db, sunday, members):
    """Répartition prévue du cycle `sunday`, échanges compris (ou None)."""

    return effective_allocation(db, sunday, members)


def planned_history(db, before, members):
    """
    Répartitions effectives (échanges compris), dans l'ordre, du dimanche de
    base du plan jusqu'au cycle qui précède `before` :
    [(dimanche, répartition)]. Une chaîne qui a un trou lève ValueError.
    """

    members = tuple(members)
    base, plan = load_plan_slots(db, members)
    frozen = frozen_allocations(db, members)
    swaps = load_swaps(db)
    history = []
    sunday = base

    while sunday < before:
        if sunday < VARIANTS_START:
            allocation = dict(plan[rules.plan_slot(sunday, base)])
        else:
            allocation = frozen.get(sunday)

            if allocation is None:
                raise ValueError(
                    f"Le cycle du {sunday.isoformat()} n'est pas figé : "
                    "chaîne des répartitions interrompue."
                )

        history.append((sunday, apply_swaps(allocation, swaps_for(sunday, swaps))))
        sunday += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    return history


def first_unfrozen(db, members):
    """Premier cycle à partir de VARIANTS_START sans répartition figée."""

    members = tuple(members)
    frozen = frozen_allocations(db, members)
    sunday = VARIANTS_START

    while sunday in frozen:
        sunday += timedelta(days=rules.CLEANING_INTERVAL_DAYS)

    later = [s for s in frozen if s > sunday]

    if later:
        raise ValueError(
            f"Cycle figé après un trou : {later[0].isoformat()} "
            f"(le {sunday.isoformat()} n'est pas figé)."
        )

    return sunday
