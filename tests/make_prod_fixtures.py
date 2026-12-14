"""
Génère les fixtures partagées Python/JS de la phase 4 (aucune donnée réelle) :
  tests/fixtures/production_schema.sql      schéma après comms_admin migrate
  tests/fixtures/cleaning_labels.json       libellés (notification_texts)
  tests/fixtures/notification_texts_expected.json  textes attendus
  tests/fixtures/delivery_not_before_cases.json  heures de départ « pas avant »
                                    (littéraux, partagés avec productionOutboxSender.js)
Usage : make_prod_fixtures.py <dépôt> <dossier de sortie>
Le test tests/test_production_prepare.py régénère et compare.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
from datetime import date
from pathlib import Path

repo = Path(sys.argv[1])
out = Path(sys.argv[2])
sys.path.insert(0, str(repo / "engine"))

import notification_manager as nm  # noqa: E402
import notification_texts as texts  # noqa: E402

# Schéma de production de tm_tasks (task_manager) et des préférences
# (householdTools.js), plus members (init_db.py).
BASE_SCHEMA = """
CREATE TABLE members (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1
        CHECK(active IN (0, 1))
);
CREATE TABLE tm_tasks (
    id TEXT PRIMARY KEY,
    task_code TEXT NOT NULL,
    assigned_to TEXT,
    due_at TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
       CHECK(status IN ('pending','in_progress','completed','cancelled')),
    cleaning INTEGER NOT NULL CHECK(cleaning IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    completed_by TEXT,
    CHECK(task_code != ''),
    CHECK (status != 'completed' OR (completed_at IS NOT NULL AND completed_by IS NOT NULL))
);
CREATE TABLE tm_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL REFERENCES tm_tasks(id),
    action TEXT NOT NULL CHECK(action IN ('created','started','completed','cancelled')),
    actor TEXT,
    happened_at TEXT NOT NULL
);
CREATE TABLE hk_reminder_preferences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_jid TEXT NOT NULL,
    mode TEXT NOT NULL,
    scope TEXT NOT NULL,
    start_date TEXT,
    end_date TEXT,
    weekday INTEGER,
    reason TEXT,
    source_message_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
);
"""

TABLES = (
    "members", "tm_tasks", "hk_reminder_preferences", "hk_settings",
    "hk_member_identity", "nm_delivery", "nm_delivery_log",
    "nm_delivery_variant", "nm_sender_lease", "hk_comms_ops", "hk_comms_changes",
    "nm_admin_ops", "nm_admin_changes", "tm_events",
    "tg_admin_ops", "tg_admin_changes", "tg_rotation_meta",
    "tg_rotation_plan", "tg_cycle_overrides",
    "hk_task_attestations", "tg_cycle_labels", "tg_cycle_allocations",
)


def schema_sql():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "f.sqlite"
        db = sqlite3.connect(path)
        db.executescript(BASE_SCHEMA)
        db.close()

        result = subprocess.run(
            [sys.executable, "-B", str(repo / "engine" / "comms_admin.py"),
             "--db", str(path), "migrate", "--apply"],
            capture_output=True, text=True,
        )

        if result.returncode != 0:
            raise SystemExit(result.stderr)

        # Tables du grand ménage (exceptions de fête, attestations).
        result = subprocess.run(
            [sys.executable, "-B", str(repo / "engine" / "cleaning_admin.py"),
             "--db", str(path), "migrate", "--apply"],
            capture_output=True, text=True,
        )

        if result.returncode != 0:
            raise SystemExit(result.stderr)

        db = sqlite3.connect(path)
        statements = []

        for name in TABLES:
            sql = db.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                (name,),
            ).fetchone()[0]
            statements.append(sql.strip() + ";")

        for (sql,) in db.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL "
            "AND tbl_name IN (%s) ORDER BY name" % ",".join("?" * len(TABLES)),
            TABLES,
        ):
            statements.append(sql.strip() + ";")

        statements.append(
            "INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false');"
        )
        db.close()

    return "-- Généré par make_prod_fixtures.py (comms_admin migrate). Ne pas éditer.\n" + \
        "\n\n".join(statements) + "\n"


def expected_texts():
    tasks = [
        ("bathroom", "Alex"), ("toilets", "Alex"),
        ("kitchen", "Bruno"), ("vacuum_deep", "Bruno"),
        ("common", "Chris"), ("mop", "Chris"),
    ]
    due = date(2026, 12, 19)

    fingerprint_tasks = [
        {"id": "cleaning:2026-12-13:kitchen", "task_code": "kitchen",
         "assigned_to": "Bruno", "due_at": "2026-12-19T12:00:00+01:00"},
        {"id": "cleaning:2026-12-13:vacuum_deep", "task_code": "vacuum_deep",
         "assigned_to": "Bruno", "due_at": "2026-12-19T12:00:00+01:00"},
    ]

    return {
        "intro_Bruno": texts.intro_text("Bruno"),
        "announce_2026-12-19": texts.announce_text(tasks, due),
        "assign_Bruno": texts.assign_text("Bruno", ["kitchen", "vacuum_deep"], due),
        "remind_Chris_2026-12-14": texts.remind_text(["common", "mop"], due, date(2026, 12, 14)),
        "remind_Alex_2026-12-19": texts.remind_text(["toilets"], due, due),
        "french_day_2027-01-01": texts.french_day(date(2027, 1, 1)),
        "announce_holiday_2026-12-31": texts.announce_text(
            tasks, date(2026, 12, 31), holiday=True),
        "assign_holiday_Bruno": texts.assign_text(
            "Bruno", ["kitchen", "vacuum_deep"], date(2026, 12, 31), holiday=True),
        "monthly_sections": {
            code: texts.monthly_sections(code, repo / "config" / "cleaning_handbook.json")
            for code in ("bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop")
        },
        "assign_monthly_Chris": texts.assign_text(
            "Chris", ["common", "mop"], date(2027, 1, 16),
            monthly={"common": texts.monthly_sections(
                "common", repo / "config" / "cleaning_handbook.json")}),
        # Étape E2b : phrases des tâches mensuelles (parité avec
        # app/src/completionFlow.js). Aucune ne contient de deux-points.
        "monthly_templates": {
            "private": texts.MONTHLY_TEXT,
            "item": texts.MONTHLY_ITEM,
            "announce": texts.ANNOUNCE_MONTHLY,
        },
        "monthly_sentence_one_task": texts.monthly_sentence({
            "common": texts.monthly_sections(
                "common", repo / "config" / "cleaning_handbook.json")}),
        "monthly_sentence_two_tasks": texts.monthly_sentence({
            "kitchen": texts.monthly_sections(
                "kitchen", repo / "config" / "cleaning_handbook.json"),
            "common": texts.monthly_sections(
                "common", repo / "config" / "cleaning_handbook.json")}),
        "monthly_announce_with": texts.monthly_announce({"kitchen": ["fenêtre et volet"]}),
        "monthly_announce_without": texts.monthly_announce({"bathroom": []}),
        "announce_monthly_2027-01-16": texts.announce_text(
            tasks, date(2027, 1, 16),
            monthly={"kitchen": texts.monthly_sections(
                "kitchen", repo / "config" / "cleaning_handbook.json")}),
        # Rappel du jour de l'échéance (décision du 10/12) : « au plus tard »,
        # y compris quand l'échéance tombe en semaine (cycle des fêtes).
        "remind_Bruno_2026-12-31": texts.remind_text(
            ["kitchen", "vacuum_deep"], date(2026, 12, 31), date(2026, 12, 31)),
        "remind_templates": {
            "later": texts.REMIND_DUE_LATER,
            "today": texts.REMIND_DUE_TODAY,
        },
        # Rappel partiel (nm_delivery_variant) : textes précalculés par
        # Python pour chaque sous-ensemble des tâches de Bruno le 16/12.
        "remind_Bruno_2026-12-16": texts.remind_text(
            ["kitchen", "vacuum_deep"], due, date(2026, 12, 16)),
        "remind_variants_Bruno_2026-12-16": nm.reminder_variants(
            fingerprint_tasks, due, date(2026, 12, 16)),
        "remind_Bruno_2026-12-19": texts.remind_text(
            ["kitchen", "vacuum_deep"], due, due),
        "remind_variants_Bruno_2026-12-19": nm.reminder_variants(
            fingerprint_tasks, due, due),
        # Note des fêtes (parité avec app/src/completionFlow.js).
        "holiday_note_generic": texts.holiday_note(None),
        "holiday_note_named": {
            "label": "les fêtes de Noël et du Nouvel An",
            "note": texts.holiday_note("les fêtes de Noël et du Nouvel An"),
        },
        "holiday_label_max": texts.HOLIDAY_LABEL_MAX,
        "fingerprint": {
            "tasks": fingerprint_tasks,
            "sha256": nm.task_fingerprint(fingerprint_tasks),
        },
    }


# Heures de départ « pas avant » (décision du 10/12) : rappels du lundi au
# vendredi à 18:00, rappels du week-end et tous les autres messages à
# 10:00. Valeurs écrites à la main, indépendantes du code : les tests Python
# (notification_manager.not_before) et JS (productionOutboxSender.notBefore)
# les comparent à leur implémentation.
NOT_BEFORE_CASES = [
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-14", "weekday": "lundi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-15", "weekday": "mardi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-16", "weekday": "mercredi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-17", "weekday": "jeudi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-18", "weekday": "vendredi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-19", "weekday": "samedi", "not_before": "10:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-20", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-28", "weekday": "lundi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-30", "weekday": "mercredi", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2026-12-31", "weekday": "jeudi (échéance des fêtes)", "not_before": "18:00"},
    {"kind": "cleaning_reminder", "delivery_day": "2027-01-02", "weekday": "samedi", "not_before": "10:00"},
    {"kind": "cleaning_announcement", "delivery_day": "2026-12-13", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "cleaning_assignment", "delivery_day": "2026-12-13", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "introduction", "delivery_day": "2026-12-13", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "cleaning_announcement", "delivery_day": "2026-12-27", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "cleaning_assignment", "delivery_day": "2026-12-27", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "introduction", "delivery_day": "2026-12-27", "weekday": "dimanche", "not_before": "10:00"},
    {"kind": "introduction", "delivery_day": "2026-12-14", "weekday": "lundi (présentation rejouée)", "not_before": "10:00"},
]


def main():
    out.mkdir(parents=True, exist_ok=True)
    (out / "delivery_not_before_cases.json").write_text(
        json.dumps(NOT_BEFORE_CASES, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (out / "production_schema.sql").write_text(schema_sql(), encoding="utf-8")
    (out / "cleaning_labels.json").write_text(
        json.dumps(texts.CLEANING_LABELS, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (out / "notification_texts_expected.json").write_text(
        json.dumps(expected_texts(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print("fixtures écrites :", out)


if __name__ == "__main__":
    main()
