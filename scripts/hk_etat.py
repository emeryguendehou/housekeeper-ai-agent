#!/usr/bin/env python3
"""
Housekeeper — état du système en lecture seule.

Affiche, sans rien modifier :
- les tâches du grand ménage par cycle ;
- les actions du scheduler et la file des notifications (compteurs) ;
- les envois de production (nm_delivery, compteurs par jour, pause) ;
- les identités des membres (numéros masqués) ;
- le groupe : qui écrit (compteurs par prénom, sans numéro ni texte).

Usage (depuis ~/housekeeper-ai-agent) :
    python3 scripts/hk_etat.py
    python3 scripts/hk_etat.py --db /chemin/vers/copie.sqlite
"""

import argparse
import json
import re
import sqlite3
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]

if str(ROOT / "engine") not in sys.path:
    sys.path.insert(0, str(ROOT / "engine"))

import fonctions  # noqa: E402
import jours_silence  # noqa: E402
import tours_lecture  # noqa: E402
DEFAULT_DB = ROOT / "data" / "housekeeper.sqlite"

LABELS = {
    "bathroom": "salle de bain",
    "kitchen": "cuisine",
    "common": "salon et espaces communs",
    "toilets": "toilettes",
    "vacuum_deep": "aspirateur dans toute la maison",
    "mop": "serpillière",
}

STATUS = {
    "pending": "à faire",
    "in_progress": "en cours",
    "completed": "faite",
    "cancelled": "annulée",
}


def table_exists(db, name):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone() is not None


def mask(number):
    if not number:
        return "non renseigné"
    digits = "".join(ch for ch in number if ch.isdigit())
    return "****" + digits[-4:] if digits else "format inattendu"


GATE_REASONS = {
    "unknown": "auteur inconnu (ni numéro ni @lid vérifié connu)",
    "lid_unmapped": "@lid sans numéro, pas encore vérifié par un échange privé",
    "conflict": "numéro et @lid de deux membres différents (conflit)",
    "ambiguous": "plusieurs membres correspondent (ambigu)",
    "from_me": "message du bot",
}

GATE_VIA = {"phone": "numéro", "lid": "@lid vérifié"}

# Étape E5 : noms lisibles des règles du filtre (aucun texte de message).
FILTER_REASONS = {
    "a_mention": "bot mentionné",
    "b_reply_bot": "réponse à un message du bot",
    "c1_lexicon": "mot du ménage",
    "c2_completion": "« fait » avec une tâche ou un signal ouvert",
    "d_followup": "suite d'un message retenu",
    "g0_from_me": "message du bot",
    "g0_from_bot": "message écrit par le bot (identifiant du bot), jamais traité",
    "g0_not_notify": "pas un message neuf",
    "g0_history": "historique au démarrage",
    "g0_duplicate": "relivraison",
    "g1_unknown": "auteur inconnu",
    "g1_lid_unmapped": "@lid non vérifié",
    "g1_conflict": "auteur en conflit",
    "g1_ambiguous": "auteur ambigu",
    "g1_from_me": "message du bot",
    "g2_reaction": "réaction",
    "g2_not_text": "pas du texte saisi",
    "g2_forwarded": "message transféré",
    "g3_empty": "message vide",
    "g3_too_long": "message trop long",
    "g3_url": "lien",
    "g4_no_match": "rien à voir avec le ménage",
    "g5_rate_author": "limite horaire de l'auteur",
    "g5_rate_group": "limite horaire du groupe",
    "g5_rate_direct_author": "limite de sécurité des messages adressés au bot (auteur)",
    "g5_rate_direct_group": "limite de sécurité des messages adressés au bot (groupe)",
    "switch_off": "interrupteur group.gate éteint",
    "group_env_off": "GEMINI_AGENT_GROUP_ENABLED non activé",
    "text_sent": "réponse texte envoyée",
    "text_capped": "réponse texte plafonnée",
    "direct_text_sent": "réponse texte à un message adressé au bot",
}

AUTHOR_OUTCOMES = ("recognized", "unrecognized")
FILTER_OUTCOMES = ("retained", "ignored", "closed", "reply")


def print_group(db):
    """Section « Groupe » (étape E4), lecture seule : compteurs agrégés de
    hk_group_gate_stats (jour, mode, résultat, raison, nombre). Aucun texte,
    aucun numéro, aucun identifiant : les membres sont désignés par prénom."""

    print("\n=== Groupe (qui écrit dans le groupe, observation seule) ===")

    if not table_exists(db, "hk_group_gate_stats"):
        print("  table absente (obligations_admin.py migrate pas encore appliquée)")
        return

    print(
        "  Le filtre suit la fonction conversation_groupe (engine/fonctions_admin.py "
        "status). Compteurs seulement, jamais de texte."
    )

    rows = db.execute(
        "SELECT day, mode, outcome, reason, count FROM hk_group_gate_stats "
        "ORDER BY mode, day, outcome, reason"
    ).fetchall()

    if not rows:
        print("  aucun message compté (fonction éteinte, ou aucun message)")
        return

    names = {r["id"]: r["name"] for r in db.execute("SELECT id, name FROM members")}

    def member_of(reason):
        match = re.fullmatch(r"m(\d+)_(phone|lid)", reason)

        if not match:
            return "membre inconnu", reason
        return names.get(int(match.group(1)), "membre inconnu"), GATE_VIA[match.group(2)]

    for mode in sorted({r["mode"] for r in rows}):
        part = [r for r in rows if r["mode"] == mode]
        days = sorted({r["day"] for r in part})
        recognized = sum(r["count"] for r in part if r["outcome"] == "recognized")
        unrecognized = sum(r["count"] for r in part if r["outcome"] == "unrecognized")

        print(f"\n  Mode {mode}, du {days[0]} au {days[-1]}")
        print(f"    auteurs reconnus {recognized}, inconnus ou refusés {unrecognized}")

        per_member = {}
        for r in part:
            if r["outcome"] == "recognized":
                name, via = member_of(r["reason"])
                per_member.setdefault(name, {})
                per_member[name][via] = per_member[name].get(via, 0) + r["count"]

        for name in sorted(per_member):
            detail = ", ".join(f"{via} {n}" for via, n in sorted(per_member[name].items()))
            print(f"      {name:8} {sum(per_member[name].values())} ({detail})")

        reasons = {}
        for r in part:
            if r["outcome"] == "unrecognized":
                reasons[r["reason"]] = reasons.get(r["reason"], 0) + r["count"]

        for reason in sorted(reasons):
            print(f"      refusé : {GATE_REASONS.get(reason, reason)} {reasons[reason]}")

        print("    derniers jours :")
        for day in days[-7:]:
            ok = sum(r["count"] for r in part if r["day"] == day and r["outcome"] == "recognized")
            ko = sum(r["count"] for r in part if r["day"] == day and r["outcome"] == "unrecognized")
            print(f"      {day} : reconnus {ok}, inconnus ou refusés {ko}")

        print_filter(part, days)
        print_measures(part)


def print_filter(part, days):
    """Sous-section « Filtre » (étape E5) : messages retenus ou ignorés par
    motif, ouvertures refusées et réponses texte. Compteurs seulement."""

    rows = [r for r in part if r["outcome"] in FILTER_OUTCOMES]

    if not rows:
        print("    filtre : aucun message compté")
        return

    def total(outcome, day=None):
        return sum(r["count"] for r in rows
                   if r["outcome"] == outcome and (day is None or r["day"] == day))

    print(f"    filtre : retenus {total('retained')}, ignorés {total('ignored')}")

    # C10 : messages adressés directement au bot (mention, réponse à un de ses
    # messages), retenus quel que soit le mot-clé.
    def retained_for(reason):
        return sum(r["count"] for r in rows
                   if r["outcome"] == "retained" and r["reason"] == reason)

    print(
        f"    adressés au bot : mention {retained_for('a_mention')}, "
        f"réponse au bot {retained_for('b_reply_bot')}"
    )

    for outcome, label in (("retained", "retenu"), ("ignored", "ignoré"),
                           ("closed", "live fermé"), ("reply", "réponse")):
        reasons = {}
        for r in rows:
            if r["outcome"] == outcome:
                reasons[r["reason"]] = reasons.get(r["reason"], 0) + r["count"]
        for reason in sorted(reasons, key=lambda k: (-reasons[k], k)):
            print(f"      {label} : {FILTER_REASONS.get(reason, reason)} {reasons[reason]}")

    print("    filtre, derniers jours :")
    for day in days[-7:]:
        print(f"      {day} : retenus {total('retained', day)}, ignorés {total('ignored', day)}")


# E03 lot 2 et E07 story 7.2 : compteurs de la fonction mesures_tri.
TRI_OUTCOMES = (
    ("variante_ignore", "retenus que le tri strict aurait ignorés"),
    ("variante_retient", "ignorés que le tri strict aurait retenus"),
    ("ignore_verbe_fin", "ignorés alors qu'ils contiennent un verbe de fin"),
)


def print_measures(part):
    """Sous-section « Mesures du tri » : ce que compte la fonction mesures_tri
    (rien tant qu'elle est éteinte). Compteurs seulement."""

    totals = [
        (label, sum(r["count"] for r in part if r["outcome"] == outcome))
        for outcome, label in TRI_OUTCOMES
    ]

    if not any(n for _, n in totals):
        print("    mesures du tri : rien (fonction mesures_tri éteinte, ou aucun écart)")
        return

    for label, n in totals:
        print(f"    mesures du tri : {label} {n}")


VARIANTS_START = date(2027, 1, 24)  # engine/cleaning_variants.py
VARIANTS_HORIZON_DAYS = 14


def print_variants(db, today):
    """Cycles figés par variantes (à partir du 24/01/2027), alerte 14 jours."""

    print("\n=== Variantes du grand ménage ===")

    frozen = []
    if table_exists(db, "tg_cycle_allocations"):
        frozen = [
            row[0] for row in db.execute(
                "SELECT DISTINCT cycle_sunday FROM tg_cycle_allocations "
                "ORDER BY cycle_sunday"
            )
        ]
    else:
        print("  table tg_cycle_allocations absente (cleaning_admin.py migrate pas appliquée)")

    if frozen:
        print(f"  Cycles figés jusqu'au {frozen[-1]} ({len(frozen)} cycle(s)).")
    else:
        print(f"  Aucun cycle figé par variantes (premier : {VARIANTS_START.isoformat()}).")

    # Premier cycle sans répartition figée à partir du 24/01/2027.
    first = VARIANTS_START
    while first.isoformat() in frozen:
        first += timedelta(days=14)

    days_left = (first - today).days
    if days_left <= VARIANTS_HORIZON_DAYS:
        night = max(first - timedelta(days=VARIANTS_HORIZON_DAYS), today)
        print(
            f"  ATTENTION : le cycle du {first.isoformat()} n'est pas figé "
            f"(commence dans {days_left} jour(s)). Gel automatique prévu dans la "
            f"nuit du {night.isoformat()} ; sinon : "
            "python3 engine/cleaning_admin.py freeze-variants"
        )
    else:
        print(
            f"  Prochain cycle à figer : {first.isoformat()} "
            f"(gel automatique dans la nuit du "
            f"{(first - timedelta(days=VARIANTS_HORIZON_DAYS)).isoformat()})."
        )


# C8 : fêtes du calendrier chrétien (règle validée : « le jour de fête, pas de
# ménage, tout doit être fini avant »). Calendrier fixe, déterministe, lu ici
# pour avertir seulement ; l'échéance avancée reste une saisie de l'administrateur
# (cleaning_admin.py set-deadline), jamais calculée ni modifiée par ce contrôle.
CLEANING_ANCHOR = date(2026, 11, 29)  # engine/cleaning_rules.py
CLEANING_INTERVAL_DAYS = 14
HOLIDAYS_HORIZON_DAYS = 450  # environ 15 mois : couvre le cycle du 26/12/2027
HOLIDAYS_SOON_DAYS = 60
DAYS_FR = ("lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche")


def easter_sunday(year):
    """Dimanche de Pâques (calendrier grégorien, algorithme de Meeus/Jones/Butcher)."""

    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = (h + l - 7 * m + 114) % 31 + 1
    return date(year, month, day)


def holidays_in_cycle(sunday):
    """Fêtes tombant du lundi au samedi du cycle commençant ce dimanche, triées.

    Le dimanche du cycle est exclu : l'annonce y est collective, aucune échéance
    avancée ne peut le précéder. Pâques étant toujours un dimanche, elle ne
    tombe jamais dans cette fenêtre."""

    window = {sunday + timedelta(days=n) for n in range(1, 7)}
    found = []

    for year in sorted({sunday.year, (sunday + timedelta(days=6)).year}):
        for day, name in (
            (date(year, 1, 1), "Nouvel An"),
            (easter_sunday(year), "Pâques"),
            (date(year, 12, 25), "Noël"),
        ):
            if day in window:
                found.append((day, name))

    return sorted(found)


def holiday_cycles(db, today, horizon_days=HOLIDAYS_HORIZON_DAYS):
    """Cycles de la grille, du cycle en cours jusqu'à l'horizon, dont la semaine
    contient une fête. Pour chacun : dimanche, fêtes, échéance avancée enregistrée
    et état (« reglee », « absente », « trop_tard », « impossible », « illisible »).
    Lecture seule : aucune écriture, aucune échéance modifiée."""

    anchor, interval = CLEANING_ANCHOR, CLEANING_INTERVAL_DAYS

    if table_exists(db, "tg_rotation_meta"):
        meta = db.execute(
            "SELECT base_sunday, interval_days FROM tg_rotation_meta WHERE id = 1"
        ).fetchone()
        if meta:
            anchor = date.fromisoformat(meta["base_sunday"])
            interval = meta["interval_days"]

    overrides = {}
    if table_exists(db, "tg_cycle_overrides"):
        overrides = {
            r["cycle_sunday"]: r["deadline_day"]
            for r in db.execute("SELECT cycle_sunday, deadline_day FROM tg_cycle_overrides")
        }

    sunday = anchor
    if today - timedelta(days=6) > anchor:
        sunday = anchor + timedelta(days=((today - timedelta(days=6) - anchor).days // interval) * interval)
        while sunday + timedelta(days=6) < today:
            sunday += timedelta(days=interval)

    result = []
    limit = today + timedelta(days=horizon_days)

    while sunday <= limit:
        holidays = holidays_in_cycle(sunday)

        if holidays:
            first = holidays[0][0]
            raw = overrides.get(sunday.isoformat())
            deadline = None
            state = "absente"

            if raw is not None:
                try:
                    deadline = date.fromisoformat(raw)
                    state = "reglee" if deadline < first else "trop_tard"
                except ValueError:
                    state = "illisible"

            # set-deadline n'accepte qu'un jour du lundi au vendredi : une fête
            # le lundi ne peut pas être précédée d'une échéance avancée.
            if state == "absente" and first == sunday + timedelta(days=1):
                state = "impossible"

            result.append({
                "sunday": sunday, "holidays": holidays,
                "deadline": deadline, "state": state,
            })

        sunday += timedelta(days=interval)

    return result


def fr_date(day):
    return f"{DAYS_FR[day.weekday()]} {day.strftime('%d/%m/%Y')}"


def print_holidays(db, today):
    """Section C8 : semaines de grand ménage contenant une fête, avec leur état."""

    print("\n=== Fêtes et échéances du grand ménage ===")

    cycles = holiday_cycles(db, today)
    unsettled = [c for c in cycles if c["state"] != "reglee"]

    if not table_exists(db, "tg_cycle_overrides"):
        print("  table tg_cycle_overrides absente (cleaning_admin.py migrate pas appliquée)")

    for cycle in cycles:
        sunday = cycle["sunday"]
        names = ", ".join(f"{name} le {fr_date(day)}" for day, name in cycle["holidays"])
        state = cycle["state"]
        days_left = (sunday - today).days
        when = f"commence dans {days_left} jour(s)" if days_left > 0 else "en cours"
        head = f"cycle du {sunday.isoformat()} ({when}) : {names}"

        if state == "reglee":
            print(f"  OK : {head}. Échéance avancée au {cycle['deadline'].isoformat()}, avant la fête.")
            continue

        level = "ATTENTION" if days_left <= HOLIDAYS_SOON_DAYS else "À prévoir"

        if state == "absente":
            detail = "aucune échéance avancée enregistrée, le samedi reste l'échéance"
        elif state == "trop_tard":
            detail = (f"l'échéance avancée enregistrée ({cycle['deadline'].isoformat()}) "
                      "n'est pas avant la fête")
        elif state == "illisible":
            detail = "l'échéance avancée enregistrée est illisible"
        else:
            detail = ("fête le lundi : set-deadline n'accepte que du lundi au vendredi, "
                      "donc aucune échéance avancée possible avec la commande actuelle (à trancher par Alex)")

        print(f"  {level} : {head}. {detail[0].upper()}{detail[1:]}.")

        if state != "impossible":
            print(
                "    À régler : python3 engine/cleaning_admin.py set-deadline "
                f"--sunday {sunday.isoformat()} --deadline AAAA-MM-JJ "
                "(un jour du lundi au vendredi du cycle, avant la fête). "
                "Rien n'est modifié par ce contrôle."
            )

    if not cycles:
        print(f"  aucune fête dans un cycle d'ici {HOLIDAYS_HORIZON_DAYS} jours.")
    elif not unsettled:
        print("  Toutes les semaines à fête ont une échéance avancée.")


def print_decisions(db, today):
    """Mémoire des décisions (F6) : totaux seulement, jamais un texte privé."""
    print("\n=== Décisions du foyer (mémoire, sans effet sur les tours ni les rappels) ===")

    if not table_exists(db, "hk_decisions"):
        print("  tables absentes (decisions_admin.py migrate pas encore appliquée)")
        return

    names = {r["id"]: r["name"] for r in db.execute("SELECT id, name FROM members")}
    switches = fonctions.load_switches(db)

    for name in ("decisions.notes", "decisions.rules"):
        print(f"  interrupteur {name} : " + ("allumé" if switches.get(name) else "éteint"))

    now_text = datetime.now(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    day = today.isoformat()
    counts = {}
    pending = []

    for row in db.execute("SELECT * FROM hk_decisions ORDER BY id"):
        status = row["status"]
        valid_to = row["valid_to"]
        expired = status == "proposed" and row["expires_at"] is not None and row["expires_at"] <= now_text

        if status == "proposed":
            state = "proposition expirée" if expired else "proposition en attente"
        elif status == "active":
            if row["valid_from"] > day:
                state = "à venir"
            elif valid_to is not None and day > valid_to:
                state = "terminée"
            else:
                state = "en vigueur"
        else:
            state = {"rejected": "refusée", "withdrawn": "retirée par son auteur", "revoked": "retirée"}[status]

        label = {"rule": "règle", "exception": "exception", "commitment": "engagement"}[row["kind"]]
        counts[(label, state)] = counts.get((label, state), 0) + 1

        if state == "proposition en attente":
            have = {
                v["member_id"] for v in db.execute(
                    "SELECT member_id FROM hk_decision_votes WHERE decision_id = ? AND vote = 'accept'",
                    (row["id"],),
                )
            }
            missing = [names.get(i, "?") for i in json.loads(row["required_json"]) if i not in have]
            pending.append(
                f"  proposition n°{row['id']} ({row['subject']}), de {names.get(row['owner_member_id'], '?')}, "
                f"accords attendus de {', '.join(missing) or 'personne'}, expire le {row['expires_at'][:16]}"
            )

    if not counts:
        print("  aucune décision enregistrée")
        return

    for (label, state), count in sorted(counts.items()):
        print(f"  {label} {state} : {count}")

    for line in pending:
        print(line)


OUTCOME_LABELS = (
    ("faite_a_temps", "faites à temps"),
    ("faite_en_retard", "faites en retard"),
    ("en_retard", "en retard (ouvertes, encore déclarables)"),
    ("non_faite_close", "non faites et closes"),
    ("a_faire", "à faire dans les temps"),
    ("bloquee_par_aspirateur", "serpillière en attente de l'aspirateur"),
)


def print_outcomes(db, today):
    """C2 : état des tâches du grand ménage à l'échéance, par cycle. Calculé à
    la lecture (engine/cleaning_outcomes.py), jamais stocké ; totaux seulement,
    aucun prénom."""
    print("\n=== Tâche non finie à l'échéance (calculé à la lecture, rien n'est écrit) ===")

    switches = fonctions.load_switches(db)

    print("  interrupteur cleaning.overdue : " + ("allumé" if switches.get("cleaning.overdue") else "éteint")
          + " (les totaux ci-dessous sont calculés dans tous les cas, l'interrupteur ne règle que la réponse du bot)")

    columns = {r["name"] for r in db.execute("PRAGMA table_info(tm_tasks)")}

    if "completed_at" not in columns:
        print("  colonne tm_tasks.completed_at absente : calcul impossible")
        return

    engine = str(ROOT / "engine")

    if engine not in sys.path:
        sys.path.insert(0, engine)

    try:
        import cleaning_outcomes

        summary = cleaning_outcomes.cycle_summary(cleaning_outcomes.load_cycles(db), today)
    except (ImportError, sqlite3.Error, ValueError) as exc:
        print(f"  calcul impossible : {exc}")
        return

    if not summary:
        print("  aucun cycle")
        return

    for item in summary:
        state = "encore déclarable" if item["declarable"] else "pas déclarable"
        parts = [f"{label} {item['counts'][key]}" for key, label in OUTCOME_LABELS]
        parts.append(f"sans responsable {item['sans_responsable']}")
        print(
            f"  cycle du {item['sunday']}, échéance le {item['deadline']} ({state}) : "
            + ", ".join(parts)
        )


def print_silence(db, today):
    """E02 story 2.2 : silence des messages spontanés les jours de fête
    (fonction silence_fetes et liste messages.silence des règles), lecture
    seule."""

    print("\n=== Jours de fête : silence des messages spontanés ===")

    allume = jours_silence.silence_allume(db)
    lues = jours_silence.regles_du_silence(db, today)
    print("  fonction silence_fetes : " + (
        "allumée" if allume else "éteinte (aucun message n'est tu)"
    ))

    if lues["valide_le"] is None:
        print("  instantané des règles : aucun lu")
    else:
        print(f"  instantané des règles lu : {lues['valide_le']}")

    if lues["avertissement"]:
        print(f"  {lues['avertissement']}")

    a_venir = sorted(day for day in lues["jours"] if day >= today)

    if a_venir:
        print("  jours de silence à venir : " + ", ".join(
            fr_date(day) for day in a_venir
        ))
        if allume:
            print("  ces jours-là, les messages spontanés sont tus.")
        else:
            print(
                "  ces jours-là, les messages spontanés ne seront tus qu'une "
                "fois la fonction allumée."
            )
    elif not lues["avertissement"]:
        print("  aucun jour de silence à venir dans les règles")

    jours_passes = [day for day in lues["jours"] if day < today]

    if jours_passes:
        print(f"  jours de silence passés : {len(jours_passes)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument(
        "--on", type=date.fromisoformat, default=None,
        help="jour de référence AAAA-MM-JJ (défaut : aujourd'hui, Europe/Paris)",
    )
    args = parser.parse_args()
    today = args.on or datetime.now(ZoneInfo("Europe/Paris")).date()

    path = args.db.expanduser().resolve()
    if not path.is_file():
        parser.exit(1, f"Base introuvable : {path}\n")

    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row

    # Après la bascule des tours : lecture du nouveau moteur par des vues.
    tours_lecture.rebrancher(db)

    print("=== Grand ménage (tâches par cycle) ===")
    rows = db.execute(
        """
        SELECT id, task_code, assigned_to, due_at, status, completed_by
        FROM tm_tasks
        WHERE cleaning = 1
        ORDER BY id
        """
    ).fetchall()
    current = None
    for row in rows:
        cycle = row["id"].split(":")[1] if row["id"].count(":") >= 2 else "?"
        if cycle != current:
            current = cycle
            due = (row["due_at"] or "")[:10]
            print(f"\nCycle du dimanche {cycle} (à finir au plus tard le {due})")
        label = LABELS.get(row["task_code"], row["task_code"])
        status = STATUS.get(row["status"], row["status"])
        done = f", faite par {row['completed_by']}" if row["completed_by"] else ""
        print(f"  {row['assigned_to'] or 'sans responsable':8}  {label:34} {status}{done}")
    if not rows:
        print("  aucune tâche")

    if table_exists(db, "tg_rotation_meta"):
        meta = db.execute("SELECT * FROM tg_rotation_meta WHERE id = 1").fetchone()
        if meta:
            print(
                f"\nRotation figée à partir du {meta['base_sunday']} "
                f"(tous les {meta['interval_days']} jours, paires {meta['pairing']})."
            )

    print_variants(db, today)
    print_holidays(db, today)
    print_silence(db, today)
    print_outcomes(db, today)

    print("\n=== Scheduler et notifications ===")
    for table, column in (("sch_daily_actions", "status"), ("nm_outbox", "status")):
        if table_exists(db, table):
            counts = db.execute(
                f"SELECT {column}, COUNT(*) FROM {table} GROUP BY {column} ORDER BY 1"
            ).fetchall()
            text = ", ".join(f"{c[0]} {c[1]}" for c in counts) or "vide"
            print(f"  {table}: {text}")

    print("\n=== Envois de production (nm_delivery) ===")
    if table_exists(db, "nm_delivery"):
        paused = None
        if table_exists(db, "hk_settings"):
            row = db.execute(
                "SELECT value FROM hk_settings WHERE name = 'delivery_paused'"
            ).fetchone()
            paused = row[0] if row else None
        print(f"  delivery_paused = {paused} (seule la valeur false autorise l'envoi)")
        days = db.execute(
            """
            SELECT delivery_day, status, COUNT(*) FROM nm_delivery
            GROUP BY delivery_day, status
            ORDER BY delivery_day DESC, status
            LIMIT 30
            """
        ).fetchall()
        by_day = {}
        for day, status, count in days:
            by_day.setdefault(day, []).append(f"{status} {count}")
        for day in sorted(by_day, reverse=True)[:10]:
            print(f"  {day} : " + ", ".join(by_day[day]))
        if not by_day:
            print("  aucune livraison préparée")
        ambiguous = db.execute(
            "SELECT COUNT(*) FROM nm_delivery WHERE status = 'ambiguous'"
        ).fetchone()[0]
        if ambiguous:
            print(
                f"  ATTENTION : {ambiguous} livraison(s) ambiguous, à vérifier "
                "(notification_manager.py delivery-status --ambiguous)"
            )
    else:
        print("  tables absentes (comms_admin.py migrate pas encore appliquée)")

    print("\n=== Identités ===")
    has_identity = table_exists(db, "hk_member_identity")
    for member in db.execute("SELECT id, name, whatsapp_id, active FROM members ORDER BY id"):
        line = f"  {member['name']:8} numéro {mask(member['whatsapp_id'])}"
        if has_identity:
            ident = db.execute(
                "SELECT * FROM hk_member_identity WHERE member_id = ?",
                (member["id"],),
            ).fetchone()
            if ident:
                keys = ident.keys()
                line += f", identité {ident['status']}"
                if "private_delivery_enabled" in keys:
                    line += ", envois privés " + ("autorisés" if ident["private_delivery_enabled"] else "non autorisés")
                if "intro_sent_at" in keys:
                    line += ", présentation " + ("envoyée" if ident["intro_sent_at"] else "pas encore envoyée")
        print(line)

    print_group(db)
    print_decisions(db, today)

    db.close()
    print("\nLecture seule : rien n'a été modifié.")


if __name__ == "__main__":
    main()
