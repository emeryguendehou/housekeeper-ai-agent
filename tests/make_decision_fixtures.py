#!/usr/bin/env python3
"""
Génère les fixtures partagées de la mémoire des décisions (F6) :
  tests/fixtures/decisions_schema.sql
    les 3 tables hk_decision* et les 3 index, tels que les crée
    engine/decisions_admin.py migrate (source unique : SCHEMA et INDEXES).
  tests/fixtures/decisions_cases.json
    cas de parité Python / JavaScript : validation de la configuration,
    états calculés (effective_state), accords requis (required_approvers),
    tous calculés par engine/decisions_admin.py. La suite JS les rejoue.

Aucune donnée réelle, aucune base, aucun aléa.
Usage : make_decision_fixtures.py [<dépôt> [<dossier de sortie>]]
Le test tests/test_decisions_admin.py régénère et compare.
"""

import copy
import json
import sys
import textwrap

from pathlib import Path


def schema_sql(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import decisions_admin as admin

    statements = [
        textwrap.dedent(sql).strip() + ";" for sql in admin.SCHEMA.values()
    ] + [
        textwrap.dedent(sql).strip() + ";"
        for _table, sql, *_rest in admin.INDEXES.values()
    ]

    return (
        "-- Généré par make_decision_fixtures.py (decisions_admin migrate). "
        "Ne pas éditer.\n" + "\n\n".join(statements) + "\n"
    )


MEMBERS = [
    {"id": 1, "name": "Alex"},
    {"id": 2, "name": "Bruno"},
    {"id": 3, "name": "Chris"},
]


def config_cases(admin):
    base = {k: copy.deepcopy(v) for k, v in admin.DEFAULTS.items()}

    def variant(**changes):
        config = copy.deepcopy(base)
        config.update(changes)
        return config

    cases = [
        ("valeurs du code", {}),
        ("vide", None),
        ("approbation admin", variant(rule_approval="admin")),
        ("approbation affected", variant(rule_approval="affected")),
        ("approbation inconnue", variant(rule_approval="majority")),
        ("canal any", variant(rule_channel="any")),
        ("canal inconnu", variant(rule_channel="private")),
        ("retrait owner", variant(rule_revocation="owner")),
        ("retrait admin", variant(rule_revocation="admin")),
        ("retrait inconnu", variant(rule_revocation="nobody")),
        ("expiration 24 h", variant(proposal_expiry_hours=24)),
        ("expiration 0", variant(proposal_expiry_hours=0)),
        ("expiration texte", variant(proposal_expiry_hours="72")),
        ("expiration booléen", variant(proposal_expiry_hours=True)),
        ("expiration décimale", variant(proposal_expiry_hours=72.5)),
        ("exception 7 jours", variant(exception_max_days=7)),
        ("exception 400 jours", variant(exception_max_days=400)),
        ("engagement 0 jour", variant(commitment_max_days=0)),
        ("rétrodatage 0", variant(backdate_max_days=0)),
        ("rétrodatage 40", variant(backdate_max_days=40)),
        ("plafond par membre 0", variant(max_active_per_member=0)),
        ("liste 51", variant(list_max_results=51)),
        ("contexte 100", variant(context_max_chars=100)),
        ("conservation 24 mois", variant(retention_months=24)),
        ("administrateur vide", variant(admin_member=" ")),
        ("administrateur nombre", variant(admin_member=3)),
        ("enregistrement confirm", variant(recording="confirm")),
        ("exception pour un autre", variant(exception_for="witness")),
        ("effet sur les messages", variant(message_effect="skip")),
        ("effet sur les tours", variant(rule_turn_effect="automatic")),
        ("volets", variant(shutters_exception="swap")),
        ("vote modifiable", variant(vote_change="editable")),
        ("effets non vides", variant(effects=["x"])),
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
        except admin.DecisionsConfigError:
            ok = False

        result.append({"label": label, "config": config, "ok": ok})

    return result


def state_cases(admin):
    now = "2026-12-14T10:00:00.000Z"

    def row(status, valid_from="2026-12-14", valid_to=None, expires_at=None, revokes_id=None):
        return {
            "status": status,
            "valid_from": valid_from,
            "valid_to": valid_to,
            "expires_at": expires_at,
            "revokes_id": revokes_id,
        }

    rows = [
        # Proposition : avant, pile à et après l'échéance.
        ("proposition en cours", row("proposed", expires_at="2026-12-17T10:00:00.000Z"), "2026-12-14"),
        ("proposition échue pile", row("proposed", expires_at="2026-12-14T10:00:00.000Z"), "2026-12-14"),
        ("proposition échue", row("proposed", expires_at="2026-12-14T09:59:59.999Z"), "2026-12-14"),
        ("proposition avec décalage horaire", row("proposed", expires_at="2026-12-14T11:00:00+01:00"), "2026-12-14"),
        ("proposition sans échéance", row("proposed"), "2026-12-14"),
        # Décision active : à venir, en vigueur, dernier jour, terminée.
        ("à venir", row("active", valid_from="2026-12-15", valid_to="2026-12-20"), "2026-12-14"),
        ("premier jour", row("active", valid_from="2026-12-14", valid_to="2026-12-20"), "2026-12-14"),
        ("dernier jour", row("active", valid_from="2026-12-10", valid_to="2026-12-14"), "2026-12-14"),
        ("lendemain de la fin", row("active", valid_from="2026-12-10", valid_to="2026-12-13"), "2026-12-14"),
        ("sans fin", row("active", valid_from="2026-12-01"), "2026-12-14"),
        ("sans fin à venir", row("active", valid_from="2027-01-01"), "2026-12-14"),
        ("un retrait approuvé", row("active", revokes_id=4), "2026-12-14"),
        # Décisions terminées.
        ("refusée", row("rejected", expires_at="2026-12-17T10:00:00.000Z"), "2026-12-14"),
        ("retirée", row("withdrawn", expires_at="2026-12-17T10:00:00.000Z"), "2026-12-14"),
        ("révoquée", row("revoked", valid_to="2027-01-01"), "2026-12-14"),
    ]

    result = []

    for label, data, today in rows:
        result.append({
            "label": label,
            "row": data,
            "today": today,
            "now": now,
            "expected": admin.effective_state(data, today, now),
        })

    return result


def approver_cases(admin):
    result = []
    members_sets = {
        "trois": MEMBERS,
        "sans Chris": MEMBERS[:2],
        "sans Alex": MEMBERS[1:],
    }

    for set_name, members in members_sets.items():
        for mode in ("others", "admin", "affected"):
            for declarer in (1, 2, 3):
                for designated in ([], [declarer], [2], [1, 3], [1, 2, 3]):
                    if declarer not in [m["id"] for m in members]:
                        continue

                    result.append({
                        "label": f"{set_name} {mode} déclarant {declarer} désignés {designated}",
                        "mode": mode,
                        "declarer": declarer,
                        "designated": designated,
                        "members": members,
                        "admin": "Alex",
                        "expected": admin.required_approvers(
                            mode, declarer, designated, members, "Alex"
                        ),
                    })

    return result


def cases(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import decisions_admin as admin

    return {
        "_note": "Généré par make_decision_fixtures.py. Ne pas éditer.",
        "config": config_cases(admin),
        "states": state_cases(admin),
        "approvers": approver_cases(admin),
    }


def cases_json(repo):
    return json.dumps(cases(repo), ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def main(repo, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "decisions_schema.sql").write_text(schema_sql(repo), encoding="utf-8")
    (out / "decisions_cases.json").write_text(cases_json(repo), encoding="utf-8")
    print("fixtures écrites :", out / "decisions_schema.sql", out / "decisions_cases.json")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    main(
        sys.argv[1] if len(sys.argv) > 1 else root,
        sys.argv[2] if len(sys.argv) > 2 else root / "tests" / "fixtures",
    )
