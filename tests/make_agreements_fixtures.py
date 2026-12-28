#!/usr/bin/env python3
"""
Génère les fixtures partagées des accords entre colocataires (F7a) et des
initiatives du bot (F8a) :
  tests/fixtures/agreements_schema.sql
    les 5 tables hk_agreement* / hk_task_* et les 3 index, tels que les crée
    engine/agreements_admin.py migrate (source unique : SCHEMA et INDEXES).
  tests/fixtures/agreements_cases.json
    cas de parité Python / JavaScript : configuration des accords et des
    initiatives, états calculés, accords requis, expiration, textes (demandes
    et résultats d'échange), livraisons des volets (desired_deliveries), tous
    calculés par le code Python. La suite JS les rejoue.

Aucune donnée réelle, aucune base, aucun aléa.
Usage : make_agreements_fixtures.py [<dépôt> [<dossier de sortie>]]
Le test tests/test_agreements_admin.py régénère et compare.
"""

import copy
import json
import sys
import textwrap

from datetime import date, timedelta
from pathlib import Path


def schema_sql(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import agreements_admin as admin

    statements = [
        textwrap.dedent(sql).strip() + ";" for sql in admin.SCHEMA.values()
    ] + [
        textwrap.dedent(sql).strip() + ";"
        for _table, sql, *_rest in admin.INDEXES.values()
    ]

    return (
        "-- Généré par make_agreements_fixtures.py (agreements_admin migrate). "
        "Ne pas éditer.\n" + "\n\n".join(statements) + "\n"
    )


MEMBERS = [
    {"id": 1, "name": "Alex"},
    {"id": 2, "name": "Bruno"},
    {"id": 3, "name": "Chris"},
]


def agreements_config_cases(admin):
    base = copy.deepcopy(admin.DEFAULTS)

    def variant(**changes):
        config = copy.deepcopy(base)
        config.update(changes)
        return config

    cases = [
        ("valeurs du code", {}),
        ("vide", None),
        ("approbation others", variant(approval="others")),
        ("approbation admin", variant(approval="admin")),
        ("approbation inconnue", variant(approval="majority")),
        ("expiration 48 h", variant(expiry_hours=48)),
        ("expiration 0", variant(expiry_hours=0)),
        ("expiration 169", variant(expiry_hours=169)),
        ("expiration texte", variant(expiry_hours="24")),
        ("expiration booléen", variant(expiry_hours=True)),
        ("expiration décimale", variant(expiry_hours=24.5)),
        ("limite volets 16:30", variant(shutters_limit_time="16:30")),
        ("limite volets mal écrite", variant(shutters_limit_time="5pm")),
        ("limite volets 24:00", variant(shutters_limit_time="24:00")),
        ("horizon 30", variant(shutters_horizon_days=30)),
        ("horizon 0", variant(shutters_horizon_days=0)),
        ("horizon 61", variant(shutters_horizon_days=61)),
        ("portée du ménage", variant(cleaning_scope="all")),
        ("annulation proposant", variant(revert_approval="proposer")),
        ("en attente par proposant 5", variant(max_pending_per_proposer=5)),
        ("en attente par proposant 0", variant(max_pending_per_proposer=0)),
        ("en attente par votant 0", variant(max_pending_per_voter=0)),
        ("annonce dans le groupe", variant(announce_in_group=True)),
        ("message à l'expiration", variant(message_on_expiry=True)),
        ("messages 09:30", variant(message_earliest="09:30")),
        ("messages 11:00", variant(message_earliest="11:00")),
        ("messages jusqu'à 21:00", variant(message_latest="21:00")),
        ("messages inversés", variant(message_earliest="20:00", message_latest="10:30")),
        ("plafond de messages 6", variant(max_messages_per_member_per_day=6)),
        ("plafond de messages 0", variant(max_messages_per_member_per_day=0)),
        ("administrateur vide", variant(admin_member=" ")),
        ("administrateur nombre", variant(admin_member=3)),
        ("clé inconnue", variant(surprise=1)),
        ("clé de commentaire", variant(_note="ok")),
        ("liste au lieu d'un objet", []),
    ]

    result = []

    for label, config in cases:
        if config is None:
            config = {}

        try:
            admin.validate_config(config)
            ok = True
        except admin.AgreementsConfigError:
            ok = False

        result.append({"label": label, "config": config, "ok": ok})

    return result


def initiative_config_cases(initiative):
    base = copy.deepcopy(initiative.DEFAULTS)

    def variant(**changes):
        config = copy.deepcopy(base)
        config.update(changes)
        return config

    cases = [
        ("valeurs du code", {}),
        ("vide", None),
        ("2 par jour", variant(max_per_member_per_day=2)),
        ("0 par jour", variant(max_per_member_per_day=0)),
        ("4 par jour", variant(max_per_member_per_day=4)),
        ("5 sur 7 jours", variant(max_per_member_per_7_days=5)),
        ("22 sur 7 jours", variant(max_per_member_per_7_days=22)),
        ("jour supérieur à la semaine", variant(max_per_member_per_day=3, max_per_member_per_7_days=2)),
        ("jour texte", variant(max_per_member_per_day="1")),
        ("jour booléen", variant(max_per_member_per_day=True)),
        ("priorité inversée", variant(priority=list(reversed(base["priority"])))),
        ("priorité incomplète", variant(priority=["overdue_task", "mop_blocked"])),
        ("priorité avec doublon", variant(priority=["overdue_task"] * 5)),
        ("blocage vide", variant(preference_blocks=[])),
        ("blocage inconnu", variant(preference_blocks=["tout"])),
        ("blocage en double", variant(preference_blocks=["mop_blocked", "mop_blocked"])),
        ("retard répété", variant(overdue_task={"repeat": "daily"})),
        ("retard avec note", variant(overdue_task={"repeat": "once", "_note": "ok"})),
        ("retard clé inconnue", variant(overdue_task={"repeat": "once", "when": "x"})),
        ("serpillière sans rappel faux", variant(mop_blocked={"skip_when_cleaning_reminder": False})),
        ("serpillière texte", variant(mop_blocked={"skip_when_cleaning_reminder": "oui"})),
        ("serpillière vide", variant(mop_blocked={})),
        ("clé inconnue", variant(surprise=1)),
        ("clé de commentaire", variant(_note="ok")),
        ("liste au lieu d'un objet", []),
    ]

    result = []

    for label, config in cases:
        if config is None:
            config = {}

        try:
            initiative.validate_config(config)
            ok = True
        except initiative.InitiativeConfigError:
            ok = False

        result.append({"label": label, "config": config, "ok": ok})

    return result


def state_cases(admin):
    now = "2026-12-14T10:00:00.000Z"

    def row(status, expires_at=None):
        return {"status": status, "expires_at": expires_at}

    rows = [
        ("en cours", row("pending", "2026-12-15T10:00:00.000Z")),
        ("échue pile", row("pending", "2026-12-14T10:00:00.000Z")),
        ("échue", row("pending", "2026-12-14T09:59:59.999Z")),
        ("décalage horaire", row("pending", "2026-12-14T11:00:00+01:00")),
        ("sans échéance", row("pending")),
        ("appliquée", row("applied", "2026-12-13T10:00:00.000Z")),
        ("refusée", row("rejected", "2026-12-20T10:00:00.000Z")),
        ("retirée", row("withdrawn", "2026-12-20T10:00:00.000Z")),
        ("échouée", row("failed", "2026-12-20T10:00:00.000Z")),
        ("annulée", row("reverted", "2026-12-20T10:00:00.000Z")),
    ]

    return [
        {
            "label": label,
            "row": data,
            "now": now,
            "expected": admin.agreement_state(data, now),
        }
        for label, data in rows
    ]


def approver_cases(admin):
    result = []
    members_sets = {
        "trois": MEMBERS,
        "sans Chris": MEMBERS[:2],
        "sans Alex": MEMBERS[1:],
    }

    for set_name, members in members_sets.items():
        ids = [m["id"] for m in members]

        for mode in ("counterparty", "others", "admin"):
            for proposer in ids:
                for counterparty in ([], [2], [3], [1, 3], [1, 2, 3]):
                    result.append({
                        "label": f"{set_name} {mode} proposant {proposer} concernés {counterparty}",
                        "mode": mode,
                        "proposer": proposer,
                        "counterparty": counterparty,
                        "members": members,
                        "admin": "Alex",
                        "expected": admin.required_approvers(
                            mode, proposer, counterparty, members, "Alex"
                        ),
                    })

    return result


def revert_cases(admin):
    result = []
    originals = {
        "contrepartie": {"approval_mode": "counterparty", "proposer_member_id": 2, "required_json": "[3]"},
        "autres": {"approval_mode": "others", "proposer_member_id": 2, "required_json": "[1, 3]"},
        "administrateur": {"approval_mode": "admin", "proposer_member_id": 2, "required_json": "[1]"},
    }

    for label, original in originals.items():
        for proposer in (1, 2, 3):
            result.append({
                "label": f"{label} annulation par {proposer}",
                "original": original,
                "proposer": proposer,
                "expected": admin.revert_required(original, proposer),
            })

    return result


def expiry_cases(admin):
    config = copy.deepcopy(admin.DEFAULTS)
    cases = [
        # (création, premier jour concerné, configuration)
        ("2026-12-14T10:00:00.000Z", "2026-12-22", config),
        ("2026-12-14T10:00:00.000Z", "2026-12-15", config),
        ("2026-12-14T10:00:00.000Z", "2026-12-14", config),
        ("2026-12-14T15:59:59.000Z", "2026-12-15", config),
        ("2026-12-14T16:00:00.000Z", "2026-12-15", config),
        ("2026-12-14T16:00:01.000Z", "2026-12-15", config),
        ("2026-12-14T20:00:00.000Z", "2026-12-15", config),
        ("2026-12-14T20:00:00.000Z", "2026-12-16", config),
        ("2026-12-14T08:15:30.000Z", "2026-12-16", config),
        ("2026-12-14T08:15:30.000Z", "2026-12-16", dict(config, expiry_hours=48)),
        ("2026-12-14T08:15:30.000Z", "2026-12-30", dict(config, shutters_limit_time="16:30")),
        ("2026-03-27T10:00:00.000Z", "2026-03-29", config),
        ("2026-03-28T10:00:00.000Z", "2026-03-30", config),
        ("2026-10-24T10:00:00.000Z", "2026-10-26", config),
        ("2026-10-25T10:00:00.000Z", "2026-10-26", config),
        ("2026-12-31T10:00:00.000Z", "2027-01-01", config),
        ("2026-12-30T10:00:00.000Z", "2027-01-01", config),
    ]
    result = []

    for created, first_day, cfg in cases:
        result.append({
            "created": created,
            "first_day": first_day,
            "config": cfg,
            "expected": admin.expiry_for(created, first_day, cfg),
            "limit": admin.day_limit(first_day, cfg["shutters_limit_time"]),
        })

    return result


def text_cases(texts):
    limits = [
        "2026-12-21T16:00:00.000Z",
        "2026-12-21T16:05:00.000Z",
        "2026-03-30T15:00:00.000Z",
        "2026-12-31T23:30:00.000Z",
        "2027-01-01T08:00:00.000Z",
    ]
    days = ["2026-12-22", "2026-12-24", "2027-01-01", "2026-12-01", "2026-02-15"]
    result = {
        "long_day": [{"day": d, "expected": texts.long_day(d)} for d in days],
        "limit": [{"instant": i, "expected": texts.limit_text(i)} for i in limits],
        "request": [],
        "result": [],
    }
    limit = texts.limit_text(limits[0])

    for proposer, other in (("Bruno", "Chris"), ("Alex", "Bruno"), ("Chris", "Alex")):
        result["request"] += [
            {
                "kind": "shutters_replace", "proposer": proposer, "limit": limit,
                "day": days[0],
                "expected": texts.request_text("shutters_replace", proposer, limit, day=days[0]),
            },
            {
                "kind": "shutters_swap", "proposer": proposer, "limit": limit,
                "take_day": days[0], "give_day": days[1],
                "expected": texts.request_text(
                    "shutters_swap", proposer, limit, take_day=days[0], give_day=days[1]
                ),
            },
            {
                "kind": "revert", "proposer": proposer, "limit": limit,
                "expected": texts.request_text("revert", proposer, limit),
            },
            {
                "kind": "shutters_swap", "proposer": proposer, "limit": limit, "third": True,
                "other": other,
                "expected": texts.request_text(
                    "shutters_swap", proposer, limit, other=other, third=True
                ),
            },
        ]

    for name in ("Alex", "Bruno", "Chris"):
        for day in days[:3]:
            result["result"] += [
                {"fn": "taker", "day": day, "name": name,
                 "expected": texts.result_taker_text(day, name)},
                {"fn": "relieved", "day": day, "name": name,
                 "expected": texts.result_relieved_text(name, day)},
                {"fn": "swap", "take_day": day, "other": name, "give_day": days[1],
                 "expected": texts.result_swap_text(day, name, days[1])},
            ]

        result["result"].append(
            {"fn": "refused", "name": name, "expected": texts.result_refused_text(name)}
        )

    result["result"] += [
        {"fn": "failed", "expected": texts.result_failed_text()},
        {"fn": "reverted", "expected": texts.result_reverted_text()},
    ]
    result["shutters"] = [
        {"fn": "eve", "name": "Alex", "day": "2026-12-12", "replaced": None,
         "expected": texts.eve_text("Alex", "2026-12-12")},
        {"fn": "eve", "name": "Bruno", "day": "2026-12-14", "replaced": "Alex",
         "expected": texts.eve_text("Bruno", "2026-12-14", "Alex")},
        {"fn": "eve", "name": "Chris", "day": "2026-12-16", "replaced": "Bruno",
         "expected": texts.eve_text("Chris", "2026-12-16", "Bruno")},
        {"fn": "eve", "name": "Alex", "day": "2027-01-01", "replaced": None,
         "expected": texts.eve_text("Alex", "2027-01-01")},
        {"fn": "eve", "name": "Chris", "day": "2027-02-01", "replaced": "Alex",
         "expected": texts.eve_text("Chris", "2027-02-01", "Alex")},
        {"fn": "planning", "holders": ["Alex", "Bruno", "Chris", "Alex", "Bruno", "Chris", "Alex"],
         "expected": texts.planning_text(
             ["Alex", "Bruno", "Chris", "Alex", "Bruno", "Chris", "Alex"])},
    ]

    return result


def shutters_cases(prepare, rules, config):
    members = {m["name"]: m for m in MEMBERS}

    def override(day, member, revoked=None, origin="agreement"):
        return {
            "obligation": "shutters", "day": day, "member": member,
            "origin": origin, "agreement_id": 1, "operation_key": None,
            "created_at": "2026-12-10T10:00:00.000Z", "revoked_at": revoked,
        }

    scenarios = [
        ("sans remplacement, un lundi", "2026-12-14", [], []),
        ("sans remplacement, un dimanche", "2026-12-13", [], []),
        ("sans remplacement, le dimanche suivant", "2026-12-20", [], []),
        ("la veille remplacée", "2026-12-14", [override("2026-12-15", "Chris")], []),
        ("une veille échangée, premier jour", "2026-12-14",
         [override("2026-12-15", "Chris"), override("2026-12-17", "Alex")], []),
        ("une veille échangée, second jour", "2026-12-16",
         [override("2026-12-15", "Chris"), override("2026-12-17", "Alex")], []),
        ("remplacement révoqué", "2026-12-14",
         [override("2026-12-15", "Chris", revoked="2026-12-14T09:00:00.000Z")], []),
        ("dimanche avec échange dans la semaine", "2026-12-13",
         [override("2026-12-15", "Chris"), override("2026-12-17", "Alex")], []),
        ("dimanche avec échange le lundi", "2026-12-20",
         [override("2026-12-21", "Bruno")], []),
        ("veille déjà faite", "2026-12-14", [override("2026-12-15", "Chris")], ["2026-12-15"]),
        ("remplaçant égal au titulaire prévu", "2026-12-14", [override("2026-12-15", "Bruno")], []),
        ("passage d'année", "2026-12-31", [override("2027-01-01", "Alex")], []),
    ]
    result = []

    for label, day, overrides, done in scenarios:
        deliveries, notes = prepare.desired_deliveries(
            config, day, members, overrides, set(done)
        )
        result.append({
            "label": label,
            "day": day,
            "overrides": overrides,
            "done_days": done,
            "deliveries": [
                {k: d[k] for k in (
                    "delivery_key", "obligation", "kind", "audience", "member_id",
                    "delivery_day", "target_day", "not_before", "state_ref", "body",
                    "preference_scope", "priority",
                )}
                for d in deliveries
            ],
            "notes": notes,
        })

    return result


def initiative_parity(repo, rules, initiative):
    """Mêmes tâches rejouées côté JavaScript : pour chaque jour, les état_ref
    d'initiatives voulues selon Python (plafonds relevés pour ne comparer que
    la détection, les préférences et le rappel de ménage)."""

    import sqlite3

    import cleaning_outcomes as outcomes

    db = sqlite3.connect(":memory:")
    db.executescript(
        (Path(repo) / "tests" / "fixtures" / "production_schema.sql").read_text(encoding="utf-8")
    )
    for m in MEMBERS:
        db.execute(
            "INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)",
            (m["id"], m["name"], f"3360000000{m['id']}@s.whatsapp.net"),
        )

    tasks = []

    def add(sunday, saturday, code, member, status="pending", done=None):
        tasks.append({
            "id": f"cleaning:{sunday}:{code}", "task_code": code, "assigned_to": member,
            "due_at": f"{saturday}T12:00:00+01:00", "status": status,
            "completed_at": done, "completed_by": member if done else None,
        })

    first = ("2026-12-13", "2026-12-19")
    add(*first, "bathroom", "Alex")
    add(*first, "toilets", "Alex", "completed", "2026-12-21T10:00:00+01:00")
    add(*first, "kitchen", "Bruno", "completed", "2026-12-18T20:00:00+01:00")
    add(*first, "vacuum_deep", "Bruno")
    add(*first, "common", "Chris", "completed", "2026-12-19T19:00:00+01:00")
    add(*first, "mop", "Chris")

    second = ("2026-12-27", "2027-01-02")

    for code, member in [
        ("kitchen", "Alex"), ("mop", "Alex"), ("common", "Bruno"),
        ("toilets", "Bruno"), ("bathroom", "Chris"), ("vacuum_deep", "Chris"),
    ]:
        add(*second, code, member)

    third = ("2027-01-10", "2027-01-16")

    for code, member in [
        ("common", "Alex"), ("vacuum_deep", "Alex"), ("bathroom", "Bruno"),
        ("mop", "Bruno"), ("kitchen", "Chris"), ("toilets", "Chris"),
    ]:
        add(*third, code, member)

    overrides = [{"cycle_sunday": "2026-12-27", "deadline_day": "2026-12-30", "kind": "holiday"}]

    db.execute(
        "INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at) "
        "VALUES ('k', 'override', '{}', 'r', 't', 'x')"
    )

    for o in overrides:
        db.execute(
            "INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, "
            "created_at) VALUES (?, ?, ?, 'k', 'x')",
            (o["cycle_sunday"], o["deadline_day"], o["kind"]),
        )

    for t in tasks:
        db.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, "
            "created_at, updated_at, completed_at, completed_by) "
            "VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)",
            (t["id"], t["task_code"], t["assigned_to"], t["due_at"], t["status"],
             t["completed_at"], t["completed_by"]),
        )

    config = rules.load_config(Path(repo) / "config" / "obligations.json")
    loose = dict(initiative.DEFAULTS)
    loose.update(max_per_member_per_day=3, max_per_member_per_7_days=21)
    members = {m["name"]: m for m in MEMBERS}
    days = []
    day = date(2026, 12, 14)

    def per_task_refs(deliveries, detected):
        """Côté JavaScript, initiativeProblem valide chaque tâche à part. Côté
        Python (E02 story 2.3), une livraison regroupe les tâches en retard
        d'une personne et cite la première dans sa référence d'état : chaque
        livraison est développée ici en une référence par tâche citée."""

        refs = []

        for d in deliveries:
            parts = d["state_ref"].split("|")

            if d["case"] != "overdue_task":
                refs.append(d["state_ref"])
                continue

            for item in detected:
                if (
                    item["case"] == "overdue_task" and item["sunday"] == parts[1]
                    and item["member"] == parts[3]
                ):
                    refs += [
                        initiative.state_ref("overdue_task", item["sunday"], code,
                                             item["member"], item["deadline"])
                        for code in item["task_codes"]
                    ]

        return sorted(refs)

    while day <= date(2027, 1, 20):
        deliveries, notes = initiative.desired_initiatives(
            db, config, loose, day, members, {}, history=[], all_cases=True,
        )
        cycles = outcomes.annotate_declarable(outcomes.load_cycles(db), day.isoformat())
        detected = initiative.detect(cycles, day, loose, frozenset())
        days.append({
            "day": day.isoformat(),
            "refs": per_task_refs(deliveries, detected),
            "keys": sorted(d["delivery_key"] for d in deliveries),
            "bodies": {d["delivery_key"]: d["body"] for d in deliveries},
            "skipped": sorted(
                f"{n['case']}|{n.get('member')}|{n['reason']}" for n in notes
            ),
        })
        day += timedelta(days=1)

    db.close()

    return {"tasks": tasks, "overrides": overrides, "days": days}


def cleaning_text_cases(texts):
    """Grand ménage entre colocataires (F7b, C3) : chaque texte, avec et sans les
    textiles de la salle de bain (échéance avant ou à partir du 13/12/2026)."""

    codes = ("bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop")
    dues = ("2026-12-05", "2026-12-19")
    limit = texts.limit_text("2026-12-18T19:00:00.000Z")
    result = []

    for due in dues:
        for code, other in zip(codes, codes[1:] + codes[:1]):
            result += [
                {"fn": "taskThe", "args": [code, due], "expected": texts.task_the(code, due)},
                {"fn": "taskOf", "args": [code, due], "expected": texts.task_of(code, due)},
                {"fn": "cleaningSwapRequestText", "args": ["Bruno", limit, code, other, due],
                 "expected": texts.cleaning_swap_request_text("Bruno", limit, code, other, due)},
                {"fn": "replacementRequestText", "args": ["Alex", limit, code, due],
                 "expected": texts.replacement_request_text("Alex", limit, code, due)},
                {"fn": "contestRequestText", "args": ["Chris", limit, code, due],
                 "expected": texts.contest_request_text("Chris", limit, code, due)},
                {"fn": "cleaningSwapResultText", "args": [code, due],
                 "expected": texts.cleaning_swap_result_text(code, due)},
                {"fn": "replacementDoneText", "args": [code, due],
                 "expected": texts.replacement_done_text(code, due)},
                {"fn": "contestDoneText", "args": [code, due],
                 "expected": texts.contest_done_text(code, due)},
            ]

    result += [
        {"fn": "cleaningThirdRequestText", "args": ["Alex", limit, "Bruno"],
         "expected": texts.cleaning_third_request_text("Alex", limit, "Bruno")},
        {"fn": "cleaningRevertRequestText", "args": ["Alex", limit],
         "expected": texts.cleaning_revert_request_text("Alex", limit)},
        {"fn": "cleaningRevertedText", "args": [], "expected": texts.cleaning_reverted_text()},
        {"fn": "replacementRefusedText", "args": ["Bruno"],
         "expected": texts.replacement_refused_text("Bruno")},
        {"fn": "contestRefusedText", "args": ["Chris"],
         "expected": texts.contest_refused_text("Chris")},
        {"fn": "claimFailedText", "args": [], "expected": texts.claim_failed_text()},
    ]

    return result


def swap_until_cases(variants):
    """Portée d'un échange selon les cycles déjà figés."""

    import sqlite3

    result = []

    for label, frozen in (
        ("sans gel", []),
        ("gel du 24/01", ["2027-01-24"]),
        ("gels jusqu'au 07/03", ["2027-01-24", "2027-02-07", "2027-02-21", "2027-03-07"]),
    ):
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE tg_cycle_allocations (cycle_sunday TEXT)")
        db.executemany(
            "INSERT INTO tg_cycle_allocations VALUES (?)", [(s,) for s in frozen]
        )
        result.append({
            "label": label,
            "frozen": frozen,
            "expected": variants.swap_applies_until(db).isoformat(),
        })
        db.close()

    return result


def cases(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import agreements_admin as admin
    import cleaning_variants as variants
    import initiative_prepare as initiative
    import obligation_rules as rules
    import obligation_texts as texts
    import obligations_prepare as prepare

    config = rules.load_config(Path(repo) / "config" / "obligations.json")

    return {
        "_note": "Généré par make_agreements_fixtures.py. Ne pas éditer.",
        "config": agreements_config_cases(admin),
        "initiative_config": initiative_config_cases(initiative),
        "states": state_cases(admin),
        "approvers": approver_cases(admin),
        "revert_required": revert_cases(admin),
        "expiry": expiry_cases(admin),
        "texts": text_cases(texts),
        "cleaning_texts": cleaning_text_cases(texts),
        "swap_applies_until": swap_until_cases(variants),
        "shutters": shutters_cases(prepare, rules, config),
        "initiative_parity": initiative_parity(repo, rules, initiative),
    }


def main(argv):
    repo = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parents[1]
    out = Path(argv[2]) if len(argv) > 2 else repo / "tests" / "fixtures"
    out.mkdir(parents=True, exist_ok=True)
    (out / "agreements_schema.sql").write_text(schema_sql(repo), encoding="utf-8")
    (out / "agreements_cases.json").write_text(
        json.dumps(cases(repo), ensure_ascii=False, indent=1, sort_keys=True) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main(sys.argv)
