#!/usr/bin/env python3
"""
Housekeeper — tests des initiatives du bot côté Python (phase 6d, F8a) :
détection (tâche en retard le dimanche suivant, serpillière en attente de
l'aspirateur la veille de l'échéance), plafonds (1 par jour, 3 sur 7 jours
glissants), préférences de rappel, priorité, heures (10:00 week-end, 18:00
semaine), préparation idempotente par obligations_prepare, interrupteurs
éteints = rien de changé, simulation multi-jours, copie de la vraie base.

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_initiative_prepare.py' -v

Bases temporaires ; la vraie base n'est lue qu'en lecture seule
(sqlite3 backup()). Numéros fictifs. Aucun envoi WhatsApp.
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, timedelta
from pathlib import Path

from test_e6_obligation_messages import STAMP, ObBase, set_switches
from test_production_prepare import ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"
INITIATIVE = ENGINE / "initiative_prepare.py"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"
ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cleaning_outcomes as outcomes  # noqa: E402
import initiative_prepare as ini  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402
import obligations_prepare as prepare  # noqa: E402

BASE_ON = {"obligations__prepare": True}
BOTH_ON = {"obligations__prepare": True, "initiative": True,
           "initiative__overdue_task": True, "initiative__mop_blocked": True}
SUNDAY = "2026-12-20"
CONFIG = ini.load_config()


def dump(db_path):
    conn = sqlite3.connect(db_path)

    try:
        return json.dumps({
            table: conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            for table in ("ob_delivery", "ob_delivery_log")
        }, default=str)
    finally:
        conn.close()


class InitBase(ObBase):

    def init_rows(self, where="1=1", params=()):
        return self.ob_rows(f"kind = 'initiative' AND {where}", params)

    def run_prepare(self, day, **kwargs):
        return self.ob_prepare(day, today=day, **kwargs)

    def add_cycle(self, sunday, holders):
        """holders : {task_code: membre}. Échéance le samedi suivant."""
        saturday = (date.fromisoformat(sunday) + timedelta(days=6)).isoformat()

        for code, name in holders.items():
            self.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
                " created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)",
                (f"cleaning:{sunday}:{code}", code, name, f"{saturday}T12:00:00+01:00",
                 STAMP, STAMP),
            )

    def finish(self, sunday, code, when):
        self.execute(
            "UPDATE tm_tasks SET status = 'completed', completed_at = ?, completed_by = assigned_to"
            " WHERE id = ?", (when, f"cleaning:{sunday}:{code}"),
        )

    def move_deadline(self, sunday, deadline):
        self.execute(
            "INSERT OR IGNORE INTO tg_admin_ops (operation_key, kind, payload_json, reason, token,"
            " applied_at) VALUES ('k', 'override', '{}', 'r', 't', 'x')"
        )
        self.execute(
            "INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key,"
            " created_at) VALUES (?, ?, 'holiday', 'k', 'x')", (sunday, deadline),
        )


# ============================================================
# DÉTECTION ET PRÉPARATION
# ============================================================

class PreparationTests(InitBase):

    def test_interrupteurs_eteints_rien_n_est_prepare(self):
        set_switches(self.db, **BASE_ON)
        before = dump(self.db)
        report = self.run_prepare(SUNDAY)

        self.assertEqual(report["warnings"], [])
        self.assertEqual(self.init_rows(), [])
        self.assertEqual(report["messages_sent"], 0)

        # Maître seul, ou maître d'initiative sans cas : rien non plus.
        set_switches(self.db, initiative=True)
        self.run_prepare(SUNDAY)
        self.assertEqual(self.init_rows(), [])

        set_switches(self.db, initiative=False, initiative__overdue_task=True)
        self.run_prepare(SUNDAY)
        self.assertEqual(self.init_rows(), [])
        self.assertNotIn("initiative", before)

    def test_dimanche_apres_l_echeance_une_initiative_par_personne(self):
        set_switches(self.db, **BOTH_ON)
        report = self.run_prepare(SUNDAY)
        rows = self.init_rows()

        self.assertEqual(report["warnings"], [])
        self.assertEqual(
            [r["delivery_key"] for r in rows],
            [
                "ob:initiative:overdue_task:2026-12-13:m1",
                "ob:initiative:overdue_task:2026-12-13:m2",
                "ob:initiative:overdue_task:2026-12-13:m3",
            ],
        )

        for row in rows:
            self.assertEqual(row["audience"], "member")
            self.assertEqual(row["status"], "planned")
            self.assertEqual(row["delivery_day"], SUNDAY)
            self.assertEqual(row["not_before"], "10:00")
            self.assertEqual(row["priority"], 3)
            self.assertEqual(row["created_by"], "scheduler")
            self.assertEqual(row["obligation"], "initiative")
            self.assertNotIn(":", row["body"])
            self.assertTrue(row["state_ref"].startswith("overdue_task|2026-12-13|"))

        alex = next(r for r in rows if r["member_id"] == 1)

        # E02 story 2.3 : un seul message par personne et par cycle, qui cite
        # toutes ses tâches en retard ; la référence d'état garde la première
        # tâche (format que l'agent revérifie à l'envoi).
        self.assertEqual(
            alex["body"], texts.overdue_text("Alex", ["bathroom", "toilets"], "2026-12-19")
        )
        self.assertEqual(alex["state_ref"], "overdue_task|2026-12-13|bathroom|Alex|2026-12-19")
        bruno = next(r for r in rows if r["member_id"] == 2)
        self.assertEqual(
            bruno["body"], texts.overdue_text("Bruno", ["kitchen", "vacuum_deep"], "2026-12-19")
        )
        chris = next(r for r in rows if r["member_id"] == 3)
        self.assertEqual(
            chris["body"], texts.overdue_text("Chris", ["common", "mop"], "2026-12-19")
        )
        self.assertEqual(chris["state_ref"], "overdue_task|2026-12-13|common|Chris|2026-12-19")

        # Plus d'écart « une par jour » entre les tâches d'une même personne.
        reasons = [n for n in report["notes"] if n.get("case") == "overdue_task"]

        self.assertEqual(reasons, [])

    def test_rien_les_autres_jours(self):
        set_switches(self.db, **BOTH_ON)

        for day in ("2026-12-14", "2026-12-17", "2026-12-19", "2026-12-21", "2026-12-26", "2026-12-27"):
            self.run_prepare(day)

        self.assertEqual(self.init_rows(), [])

    def test_idempotence_deux_executions_successives(self):
        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)
        first = dump(self.db)
        again = self.run_prepare(SUNDAY)

        self.assertEqual(dump(self.db), first)
        self.assertEqual(again["messages_sent"], 0)

    def test_aperçu_sans_ecriture(self):
        set_switches(self.db, **BOTH_ON)
        before = dump(self.db)
        report = prepare.prepare(self.db, SUNDAY, False, today=SUNDAY)

        self.assertTrue(report["dry_run"])
        self.assertEqual(dump(self.db), before)
        self.assertEqual(len([d for d in report["deliveries"] if d["kind"] == "initiative"]), 3)

    def test_tache_faite_entre_deux_executions(self):
        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)
        self.finish("2026-12-13", "bathroom", "2026-12-20T08:00:00+01:00")
        self.run_prepare(SUNDAY)

        by_key = {r["delivery_key"]: r for r in self.init_rows()}
        mine = by_key["ob:initiative:overdue_task:2026-12-13:m1"]

        # E02 story 2.3 : le message unique d'Alex, encore planned, ne cite
        # plus que les toilettes (texte d'une seule tâche, première tâche en
        # retard dans la référence d'état).
        self.assertEqual(mine["status"], "planned")
        self.assertEqual(mine["body"], texts.overdue_text("Alex", "toilets", "2026-12-19"))
        self.assertEqual(mine["state_ref"], "overdue_task|2026-12-13|toilets|Alex|2026-12-19")
        self.assertEqual(len([r for r in self.init_rows() if r["member_id"] == 1]), 1)

    def test_toutes_les_taches_faites_plus_rien(self):
        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)

        for code in ("bathroom", "toilets", "kitchen", "vacuum_deep", "common", "mop"):
            self.finish("2026-12-13", code, "2026-12-20T08:00:00+01:00")

        self.run_prepare(SUNDAY)

        self.assertEqual({r["status"] for r in self.init_rows()}, {"skipped"})
        self.assertEqual({r["status_reason"] for r in self.init_rows()}, {"no_longer_needed"})
        self.assertEqual(len([r for r in self.init_rows() if r["status"] == "planned"]), 0)

    def test_message_deja_parti_n_est_jamais_modifie(self):
        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)
        self.execute(
            "UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE kind = 'initiative'"
            " AND member_id = 1", (STAMP,),
        )
        self.finish("2026-12-13", "bathroom", "2026-12-20T08:00:00+01:00")
        self.run_prepare(SUNDAY)

        sent = self.init_rows("member_id = 1")

        # Un message parti reste tel quel ; le plafond du jour empêche d'en ajouter un autre.
        self.assertEqual([(r["status"], r["status_reason"]) for r in sent], [("sent", None)])

    def test_serpillière_en_attente_la_veille_sans_rappel_de_menage(self):
        set_switches(self.db, **BOTH_ON)
        # Échéance avancée au mercredi 16/12 : la veille est un mardi, sans rappel.
        self.move_deadline("2026-12-13", "2026-12-16")

        report = self.run_prepare("2026-12-15")
        rows = self.init_rows()

        self.assertEqual(report["warnings"], [])
        self.assertEqual([r["delivery_key"] for r in rows], ["ob:initiative:mop_blocked:2026-12-13:m2"])
        self.assertEqual(rows[0]["not_before"], "18:00")
        self.assertEqual(rows[0]["body"], texts.mop_blocked_text("Bruno", "2026-12-16"))
        self.assertEqual(rows[0]["state_ref"], "mop_blocked|2026-12-13|Bruno|2026-12-16")
        self.assertNotIn(":", rows[0]["body"])

        # Aspirateur passé : la ligne devient inutile.
        self.finish("2026-12-13", "vacuum_deep", "2026-12-15T09:00:00+01:00")
        self.run_prepare("2026-12-15")

        self.assertEqual(
            [(r["status"], r["status_reason"]) for r in self.init_rows()],
            [("skipped", "no_longer_needed")],
        )

    def test_veille_avec_rappel_de_menage_planifie_pas_de_doublon(self):
        set_switches(self.db, **BOTH_ON)
        report = self.run_prepare("2026-12-18")

        self.assertEqual(self.init_rows(), [])
        self.assertIn(
            "cleaning_reminder_planned",
            [n["reason"] for n in report["notes"] if n.get("case") == "mop_blocked"],
        )

    def test_un_cas_eteint_l_autre_continue(self):
        set_switches(self.db, obligations__prepare=True, initiative=True,
                     initiative__mop_blocked=True)
        self.run_prepare(SUNDAY)
        self.assertEqual(self.init_rows(), [])

        set_switches(self.db, initiative__overdue_task=True, initiative__mop_blocked=False)
        self.run_prepare(SUNDAY)
        self.assertEqual(len(self.init_rows()), 3)

    def test_preference_de_rappel_coupee(self):
        set_switches(self.db, **BOTH_ON)
        self.execute(
            "INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date,"
            " weekday, reason, source_message_key, created_at)"
            " VALUES ('33600000001@s.whatsapp.net', 'mute', 'single_date', ?, ?, NULL, '', 'k1', 'x')",
            (SUNDAY, SUNDAY),
        )
        report = self.run_prepare(SUNDAY)

        self.assertEqual(sorted(r["member_id"] for r in self.init_rows()), [2, 3])
        self.assertIn(("Alex", "preference_off"),
                      [(n["member"], n["reason"]) for n in report["notes"] if n.get("member")])

    def test_plafond_de_3_sur_7_jours_glissants(self):
        set_switches(self.db, **BOTH_ON)

        for index, day in enumerate(("2026-12-15", "2026-12-17", "2026-12-19")):
            self.execute(
                "INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,"
                " delivery_day, not_before, state_ref, body, preference_scope, priority,"
                " created_by, status, sent_at, created_at, updated_at)"
                " VALUES (?, 'initiative', 'initiative', 'member', 2, ?, '10:00', 'x', 'Texte.',"
                " 'initiative', 3, 'scheduler', 'sent', ?, 'x', 'x')",
                (f"ob:initiative:overdue_task:old{index}:m2", day, STAMP),
            )

        report = self.run_prepare(SUNDAY)

        self.assertEqual(sorted(r["member_id"] for r in self.init_rows() if r["status"] == "planned"), [1, 3])
        self.assertIn(("Bruno", "cap_week"),
                      [(n["member"], n["reason"]) for n in report["notes"] if n.get("member")])

    def test_aucune_initiative_dans_le_groupe_ni_sans_membre(self):
        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)

        for row in self.init_rows():
            self.assertEqual(row["audience"], "member")
            self.assertIsNotNone(row["member_id"])

    def test_membre_inactif_ignore(self):
        set_switches(self.db, **BOTH_ON)
        self.execute("UPDATE members SET active = 0 WHERE id = 3")
        report = self.run_prepare(SUNDAY)

        self.assertEqual(sorted(r["member_id"] for r in self.init_rows()), [1, 2])
        self.assertIn("member_unknown", [n["reason"] for n in report["notes"]])

    def test_autres_messages_inchanges_avec_ou_sans_initiatives(self):
        set_switches(self.db, obligations__prepare=True, shutters__reminders=True,
                     shutters__planning=True)
        self.run_prepare(SUNDAY)
        without = [r for r in self.ob_rows() if r["kind"] != "initiative"]

        set_switches(self.db, **BOTH_ON)
        self.run_prepare(SUNDAY)
        with_initiatives = [r for r in self.ob_rows() if r["kind"] != "initiative"]

        self.assertEqual(without, with_initiatives)

    def test_erreur_de_configuration_n_empeche_rien_d_autre(self):
        set_switches(self.db, **BOTH_ON, shutters__reminders=True, shutters__planning=True)
        bad = Path(self.tmp.name) / "bad.json"
        bad.write_text(json.dumps({"max_per_member_per_day": 9}), encoding="utf-8")

        original = ini.DEFAULT_CONFIG
        ini.DEFAULT_CONFIG = bad

        try:
            report = self.run_prepare(SUNDAY)
        finally:
            ini.DEFAULT_CONFIG = original

        self.assertEqual(self.init_rows(), [])
        self.assertTrue(report["warnings"])
        self.assertTrue([r for r in self.ob_rows() if r["kind"] != "initiative"])


# ============================================================
# PARTIES PURES
# ============================================================

class PureTests(unittest.TestCase):

    def test_dimanche_suivant(self):
        self.assertEqual(ini.next_sunday_after("2026-12-19"), date(2026, 12, 20))
        self.assertEqual(ini.next_sunday_after("2026-12-20"), date(2026, 12, 27))
        self.assertEqual(ini.next_sunday_after("2026-12-30"), date(2027, 1, 3))

    def test_plafonds(self):
        history = [{"member": "Alex", "day": "2026-12-17"}, {"member": "Alex", "day": "2026-12-14"}]

        self.assertEqual(ini.cap_status(history, "Alex", "2026-12-20", CONFIG), (1, None))

        history.append({"member": "Alex", "day": "2026-12-16"})
        self.assertEqual(ini.cap_status(history, "Alex", "2026-12-20", CONFIG), (0, "cap_week"))

        history.append({"member": "Alex", "day": "2026-12-20"})
        self.assertEqual(ini.cap_status(history, "Alex", "2026-12-20", CONFIG), (0, "cap_day"))

        # La fenêtre de 7 jours : le 13/12 n'y est plus le 20/12.
        self.assertEqual(
            ini.cap_status([{"member": "Bruno", "day": "2026-12-13"}] * 3, "Bruno", "2026-12-20", CONFIG),
            (1, None),
        )
        self.assertEqual(ini.cap_status(history, "Bruno", "2026-12-20", CONFIG), (1, None))

    def test_cle_de_livraison_et_cas(self):
        key = ini.delivery_key("overdue_task", "2026-12-13_bathroom", 1)

        self.assertEqual(key, "ob:initiative:overdue_task:2026-12-13_bathroom:m1")
        self.assertEqual(ini.case_of_key(key), "overdue_task")
        self.assertIsNone(ini.case_of_key("ob:laundry:nudge:2026-12-20:m1"))
        self.assertEqual(ini.switch_name("mop_blocked"), "initiative.mop_blocked")

    def test_heures_de_depart(self):
        config = rules.load_config()

        self.assertEqual(rules.reminder_not_before(config, date(2026, 12, 20)), "10:00")
        self.assertEqual(rules.reminder_not_before(config, date(2026, 12, 19)), "10:00")
        self.assertEqual(rules.reminder_not_before(config, date(2026, 12, 15)), "18:00")

    def test_la_configuration_du_depot(self):
        self.assertEqual(CONFIG["max_per_member_per_day"], 1)
        self.assertEqual(CONFIG["max_per_member_per_7_days"], 3)
        self.assertEqual(CONFIG["preference_blocks"], ["overdue_task", "mop_blocked"])
        self.assertEqual(CONFIG["priority"][:2], ["agreement_expiring", "rule_vote_pending"])

    def test_aucun_texte_avec_deux_points(self):
        for code in ("bathroom", "kitchen", "common", "toilets", "vacuum_deep", "mop"):
            self.assertNotIn(":", texts.overdue_text("Alex", code))
            self.assertNotIn(":", texts.mop_blocked_text("Bruno", "2026-12-30"))

    def test_apercu_en_ligne_de_commande_lecture_seule(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "t.sqlite"
            shutil_db = ROOT / "tests" / "fixtures" / "production_schema.sql"
            conn = sqlite3.connect(db)
            conn.executescript(shutil_db.read_text(encoding="utf-8"))
            conn.execute(
                "INSERT INTO members (id, name, whatsapp_id, active) VALUES "
                "(1, 'Alex', '33600000001@s.whatsapp.net', 1)"
            )
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, "
                "created_at, updated_at) VALUES ('cleaning:2026-12-13:bathroom', 'bathroom', 'Alex', "
                "'2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')"
            )
            conn.commit()
            conn.close()

            before = db.read_bytes()
            result = subprocess.run(
                [sys.executable, "-B", str(INITIATIVE), "--db", str(db), "preview", "--on", SUNDAY,
                 "--days", "1"],
                cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
            )

            self.assertEqual(result.returncode, 0, result.stderr)

            data = json.loads(result.stdout)

            self.assertEqual(data["total"], 1)
            self.assertEqual(data["messages_sent"], 0)
            self.assertEqual(data["jours"][0]["messages"][0]["not_before"], "10:00")
            self.assertEqual(db.read_bytes(), before)


# ============================================================
# SIMULATION MULTI-JOURS
# ============================================================

class SimulationTests(InitBase):

    def test_cinq_semaines_plafonds_idempotence_et_aucun_deux_points(self):
        self.add_cycle("2026-12-27", {
            "bathroom": "Chris", "toilets": "Chris", "kitchen": "Alex", "mop": "Alex",
            "common": "Bruno", "vacuum_deep": "Bruno",
        })
        self.add_cycle("2027-01-10", {
            "bathroom": "Bruno", "toilets": "Bruno", "kitchen": "Chris", "mop": "Chris",
            "common": "Alex", "vacuum_deep": "Alex",
        })
        set_switches(self.db, **BOTH_ON)

        day = date(2026, 12, 14)
        stop = date(2027, 1, 24)

        while day <= stop:
            # La veille, tout message préparé est considéré parti.
            self.execute(
                "UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE kind = 'initiative'"
                " AND status = 'planned' AND delivery_day < ?", (STAMP, day.isoformat()),
            )
            self.run_prepare(day.isoformat())
            before = dump(self.db)
            self.run_prepare(day.isoformat())
            self.assertEqual(dump(self.db), before, day.isoformat())
            day += timedelta(days=1)

        rows = [r for r in self.init_rows() if r["status"] in ("planned", "sent")]
        days = sorted({r["delivery_day"] for r in rows})

        # Un message par personne et par jour, jamais plus de 3 sur 7 jours.
        for member in (1, 2, 3):
            mine = [r["delivery_day"] for r in rows if r["member_id"] == member]

            self.assertEqual(len(mine), len(set(mine)))

            for first in mine:
                window = [d for d in mine if first <= d < (date.fromisoformat(first) + timedelta(days=7)).isoformat()]
                self.assertLessEqual(len(window), 3)

        # Dimanches suivant les échéances 19/12, 02/01 et 16/01, rien d'autre.
        self.assertEqual(days, ["2026-12-20", "2027-01-03", "2027-01-17"])

        for row in rows:
            self.assertEqual(row["audience"], "member")
            self.assertNotIn(":", row["body"])
            self.assertEqual(row["not_before"], "10:00")


# ============================================================
# COPIE DE LA VRAIE BASE
# ============================================================

class RealCopyTests(unittest.TestCase):

    def setUp(self):
        if not REAL_DB.exists():
            self.skipTest("base réelle absente")

        self.tmp = tempfile.TemporaryDirectory()
        self.copy = Path(self.tmp.name) / "copy.sqlite"
        src = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
        dst = sqlite3.connect(self.copy)

        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()

        self.real_before = self.initiative_count()

    def tearDown(self):
        self.tmp.cleanup()
        self.assertEqual(self.real_before, self.initiative_count())

    @staticmethod
    def initiative_count():
        conn = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)

        try:
            return conn.execute("SELECT COUNT(*) FROM ob_delivery WHERE kind = 'initiative'").fetchone()[0]
        finally:
            conn.close()

    def test_simulation_sur_une_copie_interrupteurs_allumes(self):
        # Seule la copie reçoit les interrupteurs.
        set_switches(self.copy, **BOTH_ON)

        day = date(2026, 12, 14)
        reports = []

        while day <= date(2027, 1, 24):
            conn = sqlite3.connect(self.copy)
            conn.execute(
                "UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE kind = 'initiative' "
                "AND status = 'planned' AND delivery_day < ?", (STAMP, day.isoformat()),
            )
            conn.commit()
            conn.close()

            reports.append(prepare.prepare(self.copy, day.isoformat(), True, today=day.isoformat()))
            snapshot = dump(self.copy)
            prepare.prepare(self.copy, day.isoformat(), True, today=day.isoformat())
            self.assertEqual(dump(self.copy), snapshot, day.isoformat())
            day += timedelta(days=1)

        for report in reports:
            self.assertEqual(report["messages_sent"], 0)
            self.assertEqual([w for w in report["warnings"] if "Initiatives" in w], [])

        conn = sqlite3.connect(self.copy)
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute("SELECT * FROM ob_delivery WHERE kind = 'initiative'")]
        conn.close()

        for row in rows:
            self.assertEqual(row["audience"], "member")
            self.assertNotIn(":", row["body"])

        for member in {r["member_id"] for r in rows}:
            mine = sorted(r["delivery_day"] for r in rows if r["member_id"] == member and r["status"] in ("planned", "sent"))

            self.assertEqual(len(mine), len(set(mine)))

    def test_apercu_en_ligne_de_commande_sur_la_copie(self):
        before = self.copy.read_bytes()
        result = subprocess.run(
            [sys.executable, "-B", str(INITIATIVE), "--db", str(self.copy), "preview",
             "--on", "2026-12-14", "--days", "45"],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=120,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["messages_sent"], 0)
        self.assertEqual(self.copy.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
