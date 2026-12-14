#!/usr/bin/env python3
"""
Housekeeper — échanges du grand ménage (F7b, plan phase 6e), côté Python.

1. Fonctions pures : permutation par taille, ordre des id, portée, échange
   annulé, table absente.
2. Générateur : répartition effective, tâches réaffectées acceptées, rotation
   automatique sans répétition, échange dans un cycle à variantes accepté même
   s'il répète (décision du 13/12).
3. Suite des cycles : exemples chiffrés de la section 1 du plan.
4. cleaning_admin.py : show-plan, annulation d'un gel couvert refusée.

Bases temporaires seulement. Aucun envoi.
"""

import json
import sqlite3
import sys
import unittest

from datetime import date
from pathlib import Path

sys.dont_write_bytecode = True

from test_cleaning_rotation import GENERATOR, ORCHESTRATOR, MEMBERS, open_db  # noqa: E402
from test_cleaning_variants import AdminCase, PLAN, to_allocation  # noqa: E402
import test_agreements_admin as agreements_tests  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]

import agreements_admin as agr  # noqa: E402
import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402

CREATED = "2026-12-13T12:00:00+01:00"


def swap(number, origin, size, a, b, until="2027-01-10"):
    return {
        "id": number, "origin_sunday": date.fromisoformat(origin),
        "applies_until": date.fromisoformat(until), "size": size,
        "member_a": a, "member_b": b,
    }


def pairs(allocation):
    """{membre: (grosse, petite)}."""

    return rules.couples(allocation)


def expected(alex, bruno, chris):
    return to_allocation({"Alex": alex, "Bruno": bruno, "Chris": chris})


class T01Pure(unittest.TestCase):

    def test_apply_swaps_only_touches_the_size(self):
        result = variants.apply_swaps(PLAN[0], [swap(1, "2026-12-13", "heavy", "Alex", "Bruno")])
        self.assertEqual(pairs(result), {
            "Alex": ("kitchen", "toilets"), "Bruno": ("bathroom", "vacuum_deep"),
            "Chris": ("common", "mop"),
        })
        rules.validate_allocation(result, MEMBERS)
        # La répartition reçue n'est pas modifiée.
        self.assertEqual(pairs(PLAN[0])["Alex"], ("bathroom", "toilets"))

    def test_two_swaps_compose_in_id_order_and_sizes_are_independent(self):
        first = swap(1, "2026-12-13", "heavy", "Alex", "Bruno")
        second = swap(2, "2026-12-13", "heavy", "Bruno", "Chris")
        light = swap(3, "2026-12-13", "light", "Alex", "Chris")
        forward = variants.apply_swaps(PLAN[0], [first, second, light])
        shuffled = variants.apply_swaps(PLAN[0], [light, second, first])
        self.assertEqual(forward, shuffled)
        self.assertEqual(pairs(forward), {
            "Alex": ("kitchen", "mop"), "Bruno": ("common", "vacuum_deep"),
            "Chris": ("bathroom", "toilets"),
        })

    def test_same_swap_twice_cancels_itself(self):
        twice = [swap(1, "2026-12-13", "light", "Alex", "Bruno"),
                 swap(2, "2026-12-13", "light", "Alex", "Bruno")]
        self.assertEqual(variants.apply_swaps(PLAN[0], twice), PLAN[0])

    def test_scope(self):
        swaps = [swap(1, "2026-12-27", "heavy", "Alex", "Bruno", until="2027-01-24")]
        covered = [d for d in variants.variant_sundays(date(2026, 12, 13), 5)
                   if variants.swaps_for(d, swaps)]
        self.assertEqual(covered, [date(2026, 12, 27), date(2027, 1, 10), date(2027, 1, 24)])
        self.assertEqual(variants.swaps_for(date(2026, 12, 27), swaps, date(2026, 12, 27)), [])
        self.assertEqual(len(variants.swaps_for(date(2027, 1, 10), swaps, date(2027, 1, 10))), 1)

    def test_missing_table(self):
        db = sqlite3.connect(":memory:")
        self.assertEqual(variants.load_swaps(db), [])
        self.assertEqual(variants.swap_applies_until(db), date(2027, 1, 10))


class SwapCase(AdminCase):

    def setUp(self):
        super().setUp()
        conn = open_db(self.db)
        conn.execute("PRAGMA foreign_keys=OFF")
        conn.execute(agr.SCHEMA["hk_cycle_swaps"])
        conn.commit()
        conn.close()

    def execute(self, sql, *params):
        conn = sqlite3.connect(self.db)
        try:
            cursor = conn.execute(sql, params)
            conn.commit()
            return cursor.rowcount
        finally:
            conn.close()

    def add_swap(self, origin, size, a, b, until="2027-01-10", reverted=None):
        self.execute(
            "INSERT INTO hk_cycle_swaps (agreement_id, operation_key, origin_sunday,"
            " applies_until, size, member_a, member_b, created_at, reverted_at)"
            " VALUES (NULL, 'test', ?, ?, ?, ?, ?, ?, ?)",
            origin, until, size, a, b, CREATED, reverted)

    def reassign(self, sunday, size, a, b):
        """Ce que fait l'échange : les deux tâches de cette taille permutées."""

        codes = rules.HEAVY_TASKS if size == "heavy" else rules.LIGHT_TASKS
        tasks = {
            row["assigned_to"]: row["id"] for row in self.rows(
                "SELECT id, assigned_to, task_code FROM tm_tasks WHERE id LIKE ?",
                (f"cleaning:{sunday}:%",))
            if row["task_code"] in codes
        }
        self.assertEqual(self.execute("UPDATE tm_tasks SET assigned_to = ? WHERE id = ?", b, tasks[a]), 1)
        self.assertEqual(self.execute("UPDATE tm_tasks SET assigned_to = ? WHERE id = ?", a, tasks[b]), 1)

    def effective(self, sunday):
        conn = open_db(self.db)
        try:
            return variants.allocation_of(conn, date.fromisoformat(sunday), MEMBERS)
        finally:
            conn.close()

    def generate(self, sunday, *extra):
        return self.ok(GENERATOR, "cleaning", "--sunday", sunday, *extra)

    def assignments(self, sunday):
        return {t["task_code"]: t["assigned_to"] for t in self.generate(sunday)["tasks"]}


class T02Generator(SwapCase):

    def test_without_swap_the_plan_is_unchanged(self):
        result = self.generate("2026-12-13")
        self.assertEqual(result["swaps_applied"], [])
        self.assertEqual({t["task_code"]: t["assigned_to"] for t in result["tasks"]}, PLAN[0])

    def test_reassigned_tasks_no_longer_block_the_generator(self):
        self.generate("2026-12-13", "--apply")
        self.reassign("2026-12-13", "heavy", "Alex", "Bruno")
        # Sans la ligne d'échange : blocage (constat 1 du plan).
        self.refused(GENERATOR, "cleaning", "--sunday", "2026-12-13", "--apply",
                     contains="Attribution préexistante différente")
        self.add_swap("2026-12-13", "heavy", "Alex", "Bruno")

        for _ in range(2):
            result = self.generate("2026-12-13", "--apply")
            self.assertEqual({t["state"] for t in result["tasks"]}, {"already_assigned"})
            self.assertEqual(result["swaps_applied"],
                             [{"id": 1, "size": "heavy", "members": ["Alex", "Bruno"]}])

        # L'orchestrateur du lendemain passe.
        day = self.ok(ORCHESTRATOR, "run-once", "--on", "2026-12-14", "--apply")
        self.assertEqual(day["generator"]["allocation_source"], "plan")

    def test_reverted_swap_is_ignored(self):
        self.add_swap("2026-12-13", "heavy", "Alex", "Bruno", reverted=CREATED)
        self.assertEqual(self.assignments("2026-12-13"), PLAN[0])


class T03Following(SwapCase):

    def test_heavy_swap_on_13_12_changes_only_the_two_people(self):
        self.add_swap("2026-12-13", "heavy", "Alex", "Bruno")
        self.assertEqual(self.effective("2026-12-13"), expected(
            ("kitchen", "toilets"), ("bathroom", "vacuum_deep"), ("common", "mop")))
        self.assertEqual(self.effective("2026-12-27"), expected(
            ("common", "mop"), ("kitchen", "toilets"), ("bathroom", "vacuum_deep")))
        self.assertEqual(self.effective("2027-01-10"), expected(
            ("bathroom", "vacuum_deep"), ("common", "mop"), ("kitchen", "toilets")))

        # 24/01, figé après l'échange : calculé sur l'historique effectif.
        self.freeze_variants(count=1)
        self.assertEqual(self.effective("2027-01-24"), expected(
            ("kitchen", "mop"), ("bathroom", "toilets"), ("common", "vacuum_deep")))
        chain = [self.effective(s) for s in
                 ("2026-12-13", "2026-12-27", "2027-01-10", "2027-01-24")]
        variants.check_chain(chain, MEMBERS)

        for sunday in ("2026-12-27", "2027-01-10", "2027-01-24"):
            self.assertEqual(self.assignments(sunday), self.effective(sunday))

    def test_light_swap_on_10_01_with_24_01_already_frozen(self):
        self.freeze_variants(count=1)
        base = expected(("bathroom", "mop"), ("kitchen", "toilets"), ("common", "vacuum_deep"))
        self.assertEqual(self.effective("2027-01-24"), base)
        self.add_swap("2027-01-10", "light", "Bruno", "Chris", until="2027-01-24")
        self.assertEqual(self.effective("2027-01-24"), expected(
            ("bathroom", "mop"), ("kitchen", "vacuum_deep"), ("common", "toilets")))
        self.assertEqual(self.effective("2026-12-27"), PLAN[1])

        # La répétition du constat 5 : Bruno a les toilettes le 27/12 et le 10/01.
        self.assertEqual(pairs(self.effective("2027-01-10"))["Bruno"][1], "toilets")
        self.assertEqual(pairs(self.effective("2026-12-27"))["Bruno"][1], "toilets")
        # La rotation automatique, elle, ne répète pas du 10/01 au 24/01.
        variants.check_chain([self.effective("2027-01-10"), self.effective("2027-01-24")], MEMBERS)
        self.assertEqual(self.assignments("2027-01-24"), self.effective("2027-01-24"))

    def test_swap_in_a_variant_cycle_is_an_exception_and_freeze_continues(self):
        self.freeze_variants(count=1)
        # Échange au 24/01 : Bruno reprend une tâche faite le 10/01.
        self.add_swap("2027-01-24", "heavy", "Alex", "Bruno", until="2027-01-24")
        with self.assertRaises(ValueError):
            variants.check_chain(
                [self.effective("2027-01-10"), self.effective("2027-01-24")], MEMBERS)

        self.assertEqual(self.assignments("2027-01-24"), self.effective("2027-01-24"))
        self.freeze_variants(start="2027-02-07", count=1)
        variants.check_chain(
            [self.effective("2027-01-24"), self.effective("2027-02-07")], MEMBERS)
        self.assertEqual(self.assignments("2027-02-07"), self.effective("2027-02-07"))


class T04Admin(SwapCase):

    def test_show_plan_displays_base_effective_and_swaps(self):
        before = self.admin("show-plan", "--from", "2026-12-13", "--count", "3")
        self.assertNotIn("swaps", before)
        self.assertNotIn("effective_assignments", before["calendar"][0])

        self.add_swap("2026-12-13", "heavy", "Alex", "Bruno")
        after = self.admin("show-plan", "--from", "2026-12-13", "--count", "3")
        first = after["calendar"][0]
        self.assertEqual(first["assignments"], before["calendar"][0]["assignments"])
        self.assertEqual(first["effective_assignments"]["Alex"],
                         {"heavy": "kitchen", "light": "toilets"})
        self.assertEqual(first["swaps"][0]["members"], ["Alex", "Bruno"])
        self.assertEqual(after["swaps"][0]["until_cycle"], "2027-01-10")
        self.assertEqual(after["plan"], before["plan"])

    def test_revert_of_a_freeze_covered_by_a_swap_is_refused(self):
        self.freeze_variants(count=1)
        self.add_swap("2027-01-10", "light", "Bruno", "Chris", until="2027-01-24")
        token_needed = ["revert", "--operation-key", "freeze-variants:2027-01-24"]
        self.refused_admin(token_needed, "couvre le cycle du 2027-01-24")
        self.execute("UPDATE hk_cycle_swaps SET reverted_at = ?", CREATED)
        self.revert_apply("freeze-variants:2027-01-24")
        self.assertEqual(self.rows("SELECT * FROM tg_cycle_allocations"), [])

    def refused_admin(self, args, fragment):
        from test_cleaning_rotation import ADMIN

        self.refused(ADMIN, *args, contains=fragment)


NOW = "2026-12-15T10:00:00.000Z"


class T05AgreementRevert(unittest.TestCase):
    """agreements_admin.py revert d'un échange de tâches appliqué."""

    def setUp(self):
        self.case = agreements_tests.Migrated("run")
        self.case.setUp()
        self.db = self.case.db
        self.case.agr("migrate", "--apply")

        for code, member in PLAN[0].items():
            self.sql(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
                " created_at, updated_at) VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00',"
                " 'pending', 1, 'x', 'x')",
                (f"cleaning:2026-12-13:{code}", code, member))

        # Ce que l'agent écrit à l'application (Alex et Bruno, grosses).
        swap = [
            {"task_id": "cleaning:2026-12-13:bathroom", "code": "bathroom", "from": 1, "to": 2},
            {"task_id": "cleaning:2026-12-13:kitchen", "code": "kitchen", "from": 2, "to": 1},
        ]
        self.id = agreements_tests.insert_agreement(
            self.db, kind="cleaning_swap", proposer_member_id=1, required_json="[2]",
            payload_json=json.dumps({"counterparty": 2, "swap": swap}),
            targets_json=json.dumps([f"task:{item['task_id']}" for item in swap]),
            status="applied", ended_at=NOW)

        for item, source, target in ((swap[0], "Alex", "Bruno"), (swap[1], "Bruno", "Alex")):
            self.sql("UPDATE tm_tasks SET assigned_to = ? WHERE id = ?", (target, item["task_id"]))
            self.sql(
                "INSERT INTO hk_task_reassignments (task_id, from_member, to_member,"
                " agreement_id, created_at) VALUES (?, ?, ?, ?, 'x')",
                (item["task_id"], source, target, self.id))

        self.sql(
            "INSERT INTO hk_cycle_swaps (agreement_id, origin_sunday, applies_until, size,"
            " member_a, member_b, created_at) VALUES (?, '2026-12-13', '2027-01-10',"
            " 'heavy', 'Alex', 'Bruno', 'x')", (self.id,))

    def tearDown(self):
        self.case.tearDown()

    def sql(self, query, params=()):
        return agreements_tests.sql(self.db, query, params)

    def owners(self):
        return {r["task_code"]: r["assigned_to"]
                for r in self.sql("SELECT task_code, assigned_to FROM tm_tasks")}

    def revert(self, *extra, **kwargs):
        return self.case.agr("revert", "--id", str(self.id), *extra, **kwargs)

    def test_preview_apply_status_and_no_undo(self):
        before = agreements_tests.fingerprint(self.db)
        dry = self.revert()
        self.assertTrue(dry["dry_run"])
        self.assertEqual(agreements_tests.fingerprint(self.db), before)

        self.case.apply("revert", "--id", str(self.id), key="swap-rv-1")
        self.assertEqual(self.owners(), PLAN[0])
        self.assertEqual(self.sql("SELECT status FROM hk_agreements")[0]["status"], "reverted")
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM hk_cycle_swaps WHERE reverted_at IS NULL")[0]["n"], 0)
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM hk_task_reassignments WHERE reverted_at IS NULL")[0]["n"], 0)

        status = self.case.agr("status")
        self.assertIsNotNone(status["echanges_grand_menage"][0]["annule_le"])

        refused = self.case.agr("revert", "--id", str(self.id), expect_ok=False)
        self.assertIn("n'est pas appliqué", refused)
        undo = self.case.agr("undo", "--operation-key", "swap-rv-1", expect_ok=False)
        self.assertIn("ne s'annule pas", undo)
        self.assertEqual(self.owners(), PLAN[0])

    def refused_revert(self, fragment):
        before = agreements_tests.fingerprint(self.db)
        self.assertIn(fragment, self.revert(expect_ok=False))
        self.assertEqual(agreements_tests.fingerprint(self.db), before)

    def test_refused_when_the_state_has_changed(self):
        self.sql("UPDATE tm_tasks SET status = 'completed', completed_at = 'x', completed_by = 'Bruno' "
                 "WHERE task_code = 'bathroom'")
        self.refused_revert("a changé depuis l'échange")

    def test_refused_when_a_newer_swap_or_a_later_cycle_exists(self):
        self.sql(
            "INSERT INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)"
            " VALUES ('k', 'agreement_revoke', '{}', 'r', 't', 'x')")
        self.sql(
            "INSERT INTO hk_cycle_swaps (operation_key, origin_sunday, applies_until, size,"
            " member_a, member_b, created_at) VALUES ('k', '2026-12-13', '2027-01-10',"
            " 'heavy', 'Bruno', 'Chris', 'x')")
        self.refused_revert("plus récent")
        self.sql("UPDATE hk_cycle_swaps SET reverted_at = 'x' WHERE operation_key = 'k'")
        self.sql(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,"
            " created_at, updated_at) VALUES ('cleaning:2026-12-27:mop', 'mop', 'Alex',"
            " '2027-01-02T12:00:00+01:00', 'pending', 1, 'x', 'x')")
        self.refused_revert("cycle suivant existent déjà")


if __name__ == "__main__":
    unittest.main()
