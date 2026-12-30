#!/usr/bin/env python3
"""
Housekeeper — variantes du grand ménage à partir du 24/01/2027.

1. Générateur pur (engine/cleaning_variants.py) : contraintes dures,
   équité sur 100 cycles, fixture dorée, déterminisme, formes d'historique.
2. cleaning_admin.py freeze-variants / auto-freeze / revert / show-plan,
   migration additive, sur bases temporaires.
3. task_generator.py (E16) : cycles du plan inchangés, cycles à variantes
   lus dans tg_cycle_allocations, refus si non figé.
4. Orchestrateur : étape de gel automatique isolée.
5. Instantané de la vraie base (lecture seule, copie backup()).

Aucun envoi WhatsApp. La vraie base n'est jamais écrite.
"""

import hashlib
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, timedelta
from itertools import permutations
from pathlib import Path

from test_cleaning_rotation import (
    ADMIN, GENERATOR, ORCHESTRATOR, REAL_DB, Base, TARGET, MEMBERS,
    BEFORE_SWITCHOVER_DB, NO_BEFORE_SWITCHOVER,
    fingerprint, open_db, snapshot_before_switchover,
)

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"

import cleaning_rules as rules  # noqa: E402
import cleaning_variants as variants  # noqa: E402

# Répartition validée des trois cycles figés (13/12, 27/12, 10/01).
VALIDATED = [
    {"Alex": ("bathroom", "toilets"), "Bruno": ("kitchen", "vacuum_deep"),
     "Chris": ("common", "mop")},
    {"Alex": ("kitchen", "mop"), "Bruno": ("common", "toilets"),
     "Chris": ("bathroom", "vacuum_deep")},
    {"Alex": ("common", "vacuum_deep"), "Bruno": ("bathroom", "mop"),
     "Chris": ("kitchen", "toilets")},
]

# Exemple chiffré de l'architecte (24/01 à 04/04).
EXAMPLE = [
    ("2027-01-24", {"Alex": ("bathroom", "mop"), "Bruno": ("kitchen", "toilets"),
                    "Chris": ("common", "vacuum_deep")}),
    ("2027-02-07", {"Alex": ("common", "toilets"), "Bruno": ("bathroom", "vacuum_deep"),
                    "Chris": ("kitchen", "mop")}),
    ("2027-02-21", {"Alex": ("kitchen", "vacuum_deep"), "Bruno": ("common", "mop"),
                    "Chris": ("bathroom", "toilets")}),
    ("2027-03-07", {"Alex": ("common", "mop"), "Bruno": ("bathroom", "toilets"),
                    "Chris": ("kitchen", "vacuum_deep")}),
    ("2027-03-21", {"Alex": ("bathroom", "vacuum_deep"), "Bruno": ("kitchen", "mop"),
                    "Chris": ("common", "toilets")}),
    ("2027-04-04", {"Alex": ("kitchen", "toilets"), "Bruno": ("common", "vacuum_deep"),
                    "Chris": ("bathroom", "mop")}),
]


def to_allocation(by_member):
    allocation = {}
    for member, (heavy, light) in by_member.items():
        allocation[heavy] = member
        allocation[light] = member
    return {code: allocation[code] for code in rules.CLEANING_TASKS}


PLAN = [to_allocation(a) for a in VALIDATED]


def fixture_generator():
    spec = importlib.util.spec_from_file_location(
        "make_variant_fixtures_module", ROOT / "tests" / "make_variant_fixtures.py"
    )
    module = importlib.util.module_from_spec(spec)
    saved = sys.argv
    sys.argv = ["make_variant_fixtures.py", str(ROOT), "/nonexistent"]
    try:
        try:
            spec.loader.exec_module(module)
        except FileNotFoundError:
            pass  # l'écriture finale vers /nonexistent n'est pas utilisée
    finally:
        sys.argv = saved
    return module


def all_allocations():
    return rules.all_allocations(MEMBERS)


def hard_constraints(testcase, chain):
    """Une grosse + une petite par personne ; jamais même grosse/petite/couple."""

    for allocation in chain:
        rules.validate_allocation(allocation, MEMBERS)
        testcase.assertEqual(set(allocation), set(rules.CLEANING_TASKS))

    for before, after in zip(chain, chain[1:]):
        for member in MEMBERS:
            b = rules.couples(before)[member]
            a = rules.couples(after)[member]
            testcase.assertNotEqual(b[0], a[0], member)
            testcase.assertNotEqual(b[1], a[1], member)
            testcase.assertNotEqual(b, a, member)


# ============================================================
# 1. GÉNÉRATEUR PUR
# ============================================================

class T01Generator(unittest.TestCase):

    def test_plan_cycles_are_the_validated_allocation(self):
        plan = rules.build_plan(rules.parse_allocation(TARGET), MEMBERS, "vary")
        self.assertEqual(plan, PLAN)

    def test_four_candidates_and_numbering(self):
        choice = variants.choose_next(PLAN, MEMBERS)
        self.assertEqual(len(choice["candidates"]), 4)
        numbers = [c["number"] for c in choice["candidates"]]
        self.assertEqual(numbers, sorted(numbers))
        every = all_allocations()
        for cand in choice["candidates"]:
            self.assertEqual(cand["allocation"], every[cand["number"]])
        # Le 24/01 : 3 candidats à 0 ou 3 couples déjà faits (retour à la
        # tranche du 13/12 et cycle du 27/12 compris).
        self.assertEqual(sorted(c["repeated_couples"] for c in choice["candidates"]),
                         [0, 0, 3, 3])
        self.assertEqual(choice["allocation"], to_allocation(EXAMPLE[0][1]))

    def test_example_of_the_architect(self):
        generated = variants.generate(PLAN, MEMBERS, 6)
        for (sunday, expected), allocation in zip(EXAMPLE, generated):
            self.assertEqual(allocation, to_allocation(expected), sunday)

    def test_hundred_cycles_hard_constraints_and_equity(self):
        history = list(PLAN) + variants.generate(PLAN, MEMBERS, 97)
        self.assertEqual(len(history), 100)
        hard_constraints(self, history)
        self.assertEqual(variants.check_chain(history, MEMBERS), True)

        for t in range(1, len(history) + 1):
            heavy, light = variants.spreads(history[:t], MEMBERS)
            self.assertLessEqual(heavy, 1, t)
            self.assertLessEqual(light, 1, t)
            counted = variants.counts(history[:t], MEMBERS)

            if t % 9 == 0:
                for member in MEMBERS:
                    self.assertEqual(
                        set(counted[member]["couples"].values()), {t // 9},
                        (t, member),
                    )

            for member in MEMBERS:
                couples = counted[member]["couples"].values()
                self.assertLessEqual(max(couples) - min(couples), 1, (t, member))

        # Chaque tâche une seule fois par cycle.
        for allocation in history:
            self.assertEqual(sorted(allocation), sorted(rules.CLEANING_TASKS))

    def test_golden_fixture_of_one_hundred_cycles(self):
        generator = fixture_generator()
        built = json.loads(json.dumps(generator.build(), ensure_ascii=False))
        stored = json.loads(
            (FIXTURES / "cleaning_variants_expected.json").read_text(encoding="utf-8")
        )
        self.assertEqual(
            stored, built,
            "cleaning_variants_expected.json à régénérer (make_variant_fixtures.py) "
            "et GENERATOR_VERSION à changer",
        )
        self.assertEqual(stored["generator_version"], variants.GENERATOR_VERSION)
        self.assertEqual(len(stored["cycles"]), 100)
        self.assertEqual([c["source"] for c in stored["cycles"][:4]],
                         ["plan", "plan", "plan", "variants"])

    def test_deterministic_and_input_forms(self):
        first = variants.generate(PLAN, MEMBERS, 12)
        self.assertEqual(first, variants.generate(PLAN, MEMBERS, 12))

        rows = [
            [(member, pair[0], pair[1]) for member, pair in sorted(rules.couples(a).items())]
            for a in PLAN
        ]
        self.assertEqual(first, variants.generate(rows, MEMBERS, 12))

        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute("CREATE TABLE t (member_name, heavy_code, light_code)")
        sql_history = []
        for allocation in PLAN:
            conn.execute("DELETE FROM t")
            for member, pair in rules.couples(allocation).items():
                conn.execute("INSERT INTO t VALUES (?, ?, ?)", (member, pair[0], pair[1]))
            sql_history.append(conn.execute("SELECT * FROM t").fetchall())
        self.assertEqual(first, variants.generate(sql_history, MEMBERS, 12))

        dict_rows = [
            [{"member_name": m, "heavy_code": p[0], "light_code": p[1]}
             for m, p in rules.couples(a).items()]
            for a in PLAN
        ]
        self.assertEqual(first, variants.generate(dict_rows, MEMBERS, 12))

    def test_freezing_four_then_four_equals_eight(self):
        eight = variants.generate(PLAN, MEMBERS, 8)
        four = variants.generate(PLAN, MEMBERS, 4)
        self.assertEqual(four, eight[:4])
        self.assertEqual(variants.generate(PLAN + four, MEMBERS, 4), eight[4:])

    def test_every_starting_allocation_keeps_constraints_and_equity(self):
        for start in all_allocations():
            history = [start] + variants.generate([start], MEMBERS, 60)
            hard_constraints(self, history)

            for t in range(1, len(history) + 1):
                heavy, light = variants.spreads(history[:t], MEMBERS)
                self.assertLessEqual(heavy, 1, (start, t))
                self.assertLessEqual(light, 1, (start, t))

    def test_history_with_a_swap_keeps_four_candidates(self):
        # Échange de deux grosses entre Alex et Bruno au 27/12.
        swapped = dict(PLAN[1])
        swapped["kitchen"], swapped["common"] = swapped["common"], swapped["kitchen"]
        rules.validate_allocation(swapped, MEMBERS)
        history = [PLAN[0], swapped, PLAN[2]]
        choice = variants.choose_next(history, MEMBERS)
        self.assertEqual(len(choice["candidates"]), 4)
        chain = history + variants.generate(history, MEMBERS, 30)
        hard_constraints(self, chain[2:])

    def test_check_chain_refuses_repeats(self):
        again = dict(PLAN[0])
        with self.assertRaises(ValueError):
            variants.check_chain([PLAN[0], again], MEMBERS)

        # Même grosse refaite par la même personne.
        shifted = dict(PLAN[1])
        shifted["bathroom"] = PLAN[0]["bathroom"]
        shifted[PLAN[1]["bathroom"] and "kitchen"] = PLAN[1]["bathroom"]
        with self.assertRaises(ValueError):
            variants.check_chain([PLAN[0], shifted], MEMBERS)

        with self.assertRaises(ValueError):
            variants.choose_next([], MEMBERS)

        with self.assertRaises(ValueError):
            variants.generate(PLAN, MEMBERS, 0)

    def test_normalize_rejects_invalid_rows(self):
        with self.assertRaises(ValueError):
            variants.normalize([("Alex", "bathroom", "toilets")], MEMBERS)
        with self.assertRaises(ValueError):
            variants.normalize({"bathroom": "Inconnu"}, MEMBERS)

    def test_grid_helpers(self):
        self.assertTrue(rules.is_on_grid(variants.VARIANTS_START))
        self.assertEqual(
            variants.variant_sundays(variants.VARIANTS_START, 3),
            [date(2027, 1, 24), date(2027, 2, 7), date(2027, 2, 21)],
        )
        with self.assertRaises(ValueError):
            variants.variant_sundays(date(2027, 1, 17), 2)


# ============================================================
# 2. COMMANDES D'ADMINISTRATION
# ============================================================

FROM = "2027-01-24"


class AdminCase(Base):

    def setUp(self):
        super().setUp()
        self.migrate()
        self.freeze()

    def preview(self, *extra, **kwargs):
        return self.admin("freeze-variants", *extra, **kwargs)

    def freeze_variants(self, start=FROM, count=4, key=None, db=None):
        key = key or f"freeze-variants:{start}"
        return self.admin_apply(
            ["freeze-variants", "--from", start, "--count", str(count)],
            key, reason="test", db=db,
        )

    def frozen_rows(self):
        return self.rows(
            "SELECT * FROM tg_cycle_allocations ORDER BY cycle_sunday, member_name"
        )

    def history(self):
        conn = open_db(self.db)
        try:
            members = rules.CLEANING_TASKS and MEMBERS
            return variants.planned_history(
                conn, date(2027, 3, 21), members
            )
        finally:
            conn.close()


class T02Migrate(Base):

    def test_migration_is_additive_and_idempotent(self):
        before = {r["name"] for r in self.rows(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertNotIn("tg_cycle_allocations", before)

        dry = self.admin("migrate")
        self.assertIn("tg_cycle_allocations", dry["tables_to_create"])

        created = self.migrate()
        self.assertIn("tg_cycle_allocations", created["created"])
        again = self.migrate()
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(again["message"], "Migration déjà appliquée.")

        columns = [r["name"] for r in self.rows("PRAGMA table_info(tg_cycle_allocations)")]
        self.assertEqual(columns, [
            "cycle_sunday", "member_name", "heavy_code", "light_code",
            "generator_version", "operation_key", "frozen_at",
        ])
        after = {r["name"] for r in self.rows(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertEqual(after - before, {
            "tg_admin_ops", "tg_admin_changes", "tg_rotation_meta",
            "tg_rotation_plan", "tg_cycle_overrides", "hk_task_attestations",
            "tg_cycle_labels", "tg_cycle_allocations",
        } - before)

    def test_table_constraints(self):
        self.migrate()
        self.freeze()
        conn = open_db(self.db)
        try:
            conn.execute(
                "INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason,"
                " token, applied_at) VALUES ('k', 'freeze_plan', '{}', 'x', 't', 'now')")

            def insert(*values):
                conn.execute(
                    "INSERT INTO tg_cycle_allocations VALUES (?, ?, ?, ?, 'v', 'k', 'now')",
                    values)

            insert("2027-01-24", "Alex", "bathroom", "mop")
            with self.assertRaises(sqlite3.IntegrityError):
                insert("2027-01-24", "Bruno", "bathroom", "toilets")  # grosse en double
            with self.assertRaises(sqlite3.IntegrityError):
                insert("2027-01-24", "Bruno", "kitchen", "mop")  # petite en double
            with self.assertRaises(sqlite3.IntegrityError):
                insert("2027-01-24", "Alex", "kitchen", "toilets")  # membre en double
            with self.assertRaises(sqlite3.IntegrityError):
                insert("2027-01-24", "Bruno", "mop", "toilets")  # codes inversés
            with self.assertRaises(sqlite3.IntegrityError):
                insert("24/01/2027", "Bruno", "kitchen", "toilets")  # date invalide
        finally:
            conn.close()


class T03FreezeVariants(AdminCase):

    def test_preview_writes_nothing_and_shows_four_candidates(self):
        before = fingerprint(self.db)
        result = self.preview("--from", FROM, "--count", "4")
        self.assertEqual(before, fingerprint(self.db))
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["kind"], "freeze_plan")

        preview = result["preview"]
        self.assertEqual(preview["from"], FROM)
        self.assertEqual(preview["generator_version"], variants.GENERATOR_VERSION)
        self.assertEqual(preview["chain_check"], "ok")
        self.assertEqual(preview["rows_to_write"], 12)
        self.assertEqual([c["sunday"] for c in preview["cycles"]],
                         ["2027-01-24", "2027-02-07", "2027-02-21", "2027-03-07"])
        self.assertEqual([h["sunday"] for h in preview["history_cycles"]],
                         ["2026-12-13", "2026-12-27", "2027-01-10"])
        self.assertEqual({h["source"] for h in preview["history_cycles"]}, {"plan"})

        for cycle, (_, expected) in zip(preview["cycles"], EXAMPLE):
            self.assertEqual(len(cycle["candidates"]), 4)
            self.assertEqual(sum(1 for c in cycle["candidates"] if c["chosen"]), 1)
            self.assertEqual(
                {m: (v["heavy"], v["light"]) for m, v in cycle["assignments"].items()},
                expected,
            )
            self.assertEqual(set(cycle["counters_after"]), set(MEMBERS))

        # Sans --from : premier cycle non figé, 4 cycles par défaut.
        default = self.preview()
        self.assertEqual(default["preview"]["from"], FROM)
        self.assertEqual(default["preview"]["count"], 4)

    def test_apply_writes_logs_and_replays(self):
        result = self.freeze_variants()
        self.assertEqual(result["changes_logged"], 12)
        self.assertEqual(len(self.frozen_rows()), 12)

        op = self.rows("SELECT * FROM tg_admin_ops WHERE operation_key = ?",
                       (f"freeze-variants:{FROM}",))[0]
        self.assertEqual(op["kind"], "freeze_plan")
        self.assertEqual(json.loads(op["payload_json"])["command"], "freeze-variants")
        self.assertIsNone(op["reverted_by"])

        changes = self.rows(
            "SELECT table_name, row_key, before_json FROM tg_admin_changes"
            " WHERE operation_key = ? ORDER BY id", (f"freeze-variants:{FROM}",))
        self.assertEqual(len(changes), 12)
        self.assertEqual({c["table_name"] for c in changes}, {"tg_cycle_allocations"})
        self.assertEqual(changes[0]["row_key"], "2027-01-24:Alex")
        self.assertTrue(all(c["before_json"] is None for c in changes))

        for row in self.frozen_rows():
            self.assertEqual(row["generator_version"], variants.GENERATOR_VERSION)
            self.assertEqual(row["operation_key"], f"freeze-variants:{FROM}")

        # Les lignes figées sont celles du générateur.
        by_cycle = {}
        for row in self.frozen_rows():
            by_cycle.setdefault(row["cycle_sunday"], []).append(row)
        for (sunday, expected), (key, rows) in zip(EXAMPLE, sorted(by_cycle.items())):
            self.assertEqual(key, sunday)
            self.assertEqual(variants.normalize(rows, MEMBERS), to_allocation(expected))

        # Rejeu : déjà appliquée, aucune écriture, y compris sans jeton valide.
        before = fingerprint(self.db)
        again = self.admin("freeze-variants", "--from", FROM, "--count", "4",
                           "--apply", "--confirm", "x",
                           "--operation-key", f"freeze-variants:{FROM}",
                           "--reason", "test")
        self.assertTrue(again["already_applied"])
        self.assertEqual(before, fingerprint(self.db))

        # Même clé, autre contenu : refus.
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--count", "3",
                     "--apply", "--confirm", "x",
                     "--operation-key", f"freeze-variants:{FROM}", "--reason", "test",
                     contains="déjà utilisée")

    def test_wrong_token_and_missing_options_refused(self):
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--apply",
                     "--confirm", "mauvais", "--operation-key", "k", "--reason", "t",
                     contains="Jeton de confirmation différent")
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--apply",
                     contains="--confirm")
        preview = self.preview("--from", FROM)
        self.refused(ADMIN, "freeze-variants", "--apply",
                     "--confirm", preview["confirm_token"], "--reason", "t",
                     contains="--operation-key")
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--apply",
                     "--confirm", preview["confirm_token"], "--operation-key", "k",
                     contains="--reason")

    def test_token_covers_the_history_read(self):
        preview = self.preview("--from", FROM, "--count", "2")
        # Un autre lot est figé entre l'aperçu et l'application.
        self.freeze_variants(start=FROM, count=1, key="freeze-variants:first")
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--count", "2",
                     "--apply", "--confirm", preview["confirm_token"],
                     "--operation-key", "freeze-variants:late", "--reason", "t",
                     contains="déjà figé")

    def test_refusals(self):
        self.refused(ADMIN, "freeze-variants", "--from", "2027-02-07",
                     contains="Le premier cycle non figé est le 2027-01-24")
        self.refused(ADMIN, "freeze-variants", "--from", "2027-01-10",
                     contains="suivent le plan figé")
        self.refused(ADMIN, "freeze-variants", "--from", "2027-01-17",
                     contains="n'est pas un dimanche de grand ménage")
        self.refused(ADMIN, "freeze-variants", "--from", "2027-01-25",
                     contains="n'est pas un dimanche de grand ménage")
        self.refused(ADMIN, "freeze-variants", "--count", "0", contains="--count hors limites")
        self.refused(ADMIN, "freeze-variants", "--count", "10", contains="--count hors limites")

        self.freeze_variants(count=2)
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--operation-key", "autre",
                     contains="déjà figé")
        self.refused(ADMIN, "freeze-variants", "--from", "2027-03-07", "--count", "1",
                     contains="Le premier cycle non figé est le 2027-02-21")
        # Défaut : le cycle suivant le lot figé.
        self.assertEqual(self.preview()["preview"]["from"], "2027-02-21")

    def test_refused_when_tasks_exist_for_a_cycle(self):
        conn = open_db(self.db)
        try:
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
                " cleaning, created_at, updated_at) VALUES"
                " ('cleaning:2027-02-07:mop', 'mop', 'Alex',"
                " '2027-02-13T12:00:00+01:00', 'pending', 1, 'x', 'x')")
            conn.commit()
        finally:
            conn.close()

        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--count", "3",
                     contains="Des tâches de ménage existent déjà pour le cycle du 2027-02-07")
        # Un lot qui s'arrête avant ce cycle reste possible.
        self.freeze_variants(count=1)

    def test_refused_without_plan_or_table(self):
        # Sans plan figé.
        other = Base()
        other.setUp()
        try:
            other.migrate()
            other.refused(ADMIN, "freeze-variants", "--from", FROM,
                          contains="Plan de rotation absent")
        finally:
            other.tearDown()

    def test_preview_works_before_migration_but_apply_needs_the_table(self):
        other = Base()
        other.setUp()
        try:
            conn = open_db(other.db)
            conn.close()
            other.migrate()
            other.freeze()
            conn = open_db(other.db)
            conn.execute("DROP TABLE tg_cycle_allocations")
            conn.commit()
            conn.close()
            fp = fingerprint(other.db)
            result = other.admin("freeze-variants", "--from", FROM)
            self.assertFalse(result["preview"]["table_present"])
            self.assertEqual(fp, fingerprint(other.db))
            other.refused(ADMIN, "freeze-variants", "--from", FROM, "--apply",
                          "--confirm", result["confirm_token"], "--operation-key", "k",
                          "--reason", "t", contains="migrate --apply")
        finally:
            other.tearDown()

    def test_unexpected_schema_is_refused(self):
        conn = open_db(self.db)
        conn.execute("DROP TABLE tg_cycle_allocations")
        conn.execute("CREATE TABLE tg_cycle_allocations (cycle_sunday TEXT)")
        conn.commit()
        conn.close()
        self.refused(ADMIN, "freeze-variants", "--from", FROM,
                     contains="schéma inattendu")

    def test_show_plan_lists_frozen_cycles_and_counters(self):
        shown = self.admin("show-plan", "--from", "2027-01-10", "--count", "4")
        self.assertEqual(shown["variants"]["frozen_cycles"], [])
        self.assertEqual(shown["variants"]["next_unfrozen"], FROM)
        sources = [(e["sunday"], e["source"] if "source" in e else "plan")
                   for e in shown["calendar"]]
        self.assertEqual(sources[0], ("2027-01-10", "plan"))
        self.assertEqual(sources[1], ("2027-01-24", "non figé"))
        self.assertIsNone(shown["calendar"][1]["assignments"])

        self.freeze_variants(count=2)
        shown = self.admin("show-plan", "--from", "2027-01-10", "--count", "4")
        self.assertEqual([c["sunday"] for c in shown["variants"]["frozen_cycles"]],
                         ["2027-01-24", "2027-02-07"])
        self.assertEqual(shown["variants"]["next_unfrozen"], "2027-02-21")
        self.assertEqual(shown["calendar"][1]["source"], "variants")
        expected = {m: {"heavy": p[0], "light": p[1]} for m, p in EXAMPLE[0][1].items()}
        self.assertEqual(shown["calendar"][1]["assignments"], expected)
        self.assertIn("Alex", shown["variants"]["counters"])


class T04Revert(AdminCase):

    def revert(self, key, *extra):
        return self.revert_apply(key, *extra)

    def test_revert_removes_rows_and_blocks_key_reuse(self):
        self.freeze_variants(count=2)
        result = self.revert(f"freeze-variants:{FROM}")
        self.assertEqual(self.frozen_rows(), [])
        self.assertEqual(result["preview"]["reverted_kind"], "freeze_plan")
        self.assertEqual(len(result["preview"]["rows_to_delete"]), 6)

        ops = self.rows("SELECT operation_key, reverted_by FROM tg_admin_ops"
                        " WHERE operation_key = ?", (f"freeze-variants:{FROM}",))
        self.assertEqual(ops[0]["reverted_by"], f"revert:freeze-variants:{FROM}")
        logged = self.rows("SELECT table_name FROM tg_admin_changes WHERE operation_key = ?",
                           (f"revert:freeze-variants:{FROM}",))
        self.assertEqual(sum(1 for c in logged if c["table_name"] == "tg_cycle_allocations"), 6)

        # Déjà annulée ; clé réutilisée refusée, nouvelle clé acceptée.
        again = self.admin("revert", "--operation-key", f"freeze-variants:{FROM}")
        self.assertTrue(again["already_applied"])
        self.refused(ADMIN, "freeze-variants", "--from", FROM, "--count", "2",
                     "--apply", "--confirm", "x",
                     "--operation-key", f"freeze-variants:{FROM}", "--reason", "test",
                     contains="déjà appliquée")
        self.freeze_variants(count=2, key="freeze-variants:retry")
        self.assertEqual(len(self.frozen_rows()), 6)

    def test_revert_refused_after_tasks_are_generated(self):
        self.freeze_variants(count=2)
        self.ok(GENERATOR, "cleaning", "--sunday", FROM, "--apply")
        self.refused(ADMIN, "revert", "--operation-key", f"freeze-variants:{FROM}",
                     contains="Des tâches ont été générées pour ces cycles")
        self.assertEqual(len(self.frozen_rows()), 6)

    def test_revert_refused_when_a_later_batch_exists(self):
        self.freeze_variants(count=2, key="lot1")
        self.freeze_variants(start="2027-02-21", count=2, key="lot2")
        self.refused(ADMIN, "revert", "--operation-key", "lot1",
                     contains="l'annuler d'abord")
        self.assertEqual(len(self.frozen_rows()), 12)
        # Ordre inverse.
        self.revert("lot2")
        self.revert("lot1")
        self.assertEqual(self.frozen_rows(), [])

    def test_revert_refused_when_a_row_changed(self):
        self.freeze_variants(count=1)
        conn = open_db(self.db)
        conn.execute("UPDATE tg_cycle_allocations SET generator_version = 'x'"
                     " WHERE member_name = 'Alex'")
        conn.commit()
        conn.close()
        self.refused(ADMIN, "revert", "--operation-key", f"freeze-variants:{FROM}",
                     contains="L'état a évolué")

    def test_revert_of_a_freeze_plan_still_works(self):
        # Branche historique inchangée : plan figé annulé tant que rien n'est généré.
        self.revert("freeze:test")
        self.assertEqual(self.rows("SELECT * FROM tg_rotation_plan"), [])
        self.assertEqual(self.rows("SELECT * FROM tg_rotation_meta"), [])

    def test_revert_of_the_plan_is_not_confused_with_variants(self):
        self.freeze_variants(count=1)
        # Le plan ne s'annule pas pendant que les variantes existent ? Le plan
        # n'a pas de tâche : seule la règle historique s'applique.
        self.revert(f"freeze-variants:{FROM}")
        self.revert("freeze:test")
        self.assertEqual(self.rows("SELECT * FROM tg_rotation_plan"), [])


# ============================================================
# 3. GÉNÉRATEUR DE TÂCHES (E16)
# ============================================================

class T05TaskGenerator(AdminCase):

    def assigned(self, sunday):
        rows = self.rows("SELECT task_code, assigned_to FROM tm_tasks WHERE id LIKE ?",
                         (f"cleaning:{sunday}:%",))
        return {r["task_code"]: r["assigned_to"] for r in rows}

    def test_plan_cycles_are_unchanged(self):
        for k, sunday in enumerate(["2026-12-13", "2026-12-27", "2027-01-10"]):
            dry = self.ok(GENERATOR, "cleaning", "--sunday", sunday)
            self.assertEqual(dry["plan_slot"], k)
            self.assertEqual(dry["allocation_source"], "plan")
            result = self.generate(date.fromisoformat(sunday))
            self.assertEqual(result["plan_slot"], k)
            self.assertEqual(self.assigned(sunday), PLAN[k])

    def test_variant_cycle_reads_the_frozen_allocation(self):
        self.freeze_variants(count=3)
        for sunday in ("2026-12-13", "2026-12-27", "2027-01-10"):
            self.generate(date.fromisoformat(sunday))

        for (sunday, expected) in EXAMPLE[:3]:
            dry = self.ok(GENERATOR, "cleaning", "--sunday", sunday)
            self.assertIsNone(dry["plan_slot"])
            self.assertEqual(dry["allocation_source"], "variants")
            result = self.generate(date.fromisoformat(sunday))
            self.assertTrue(all(t["state"] == "missing" for t in result["tasks"]))
            self.assertEqual(self.assigned(sunday), to_allocation(expected))

        # Rejouée sept jours de suite : aucun conflit, aucune écriture de plus.
        count = self.rows("SELECT COUNT(*) AS n FROM tm_tasks")[0]["n"]
        for _ in range(7):
            again = self.generate(date(2027, 1, 24))
            self.assertTrue(all(t["state"] == "already_assigned" for t in again["tasks"]))
        self.assertEqual(self.rows("SELECT COUNT(*) AS n FROM tm_tasks")[0]["n"], count)

    def test_unfrozen_cycle_is_refused_without_writing(self):
        self.refused(GENERATOR, "cleaning", "--sunday", FROM, "--apply",
                     contains="non figée, exécuter cleaning_admin.py freeze-variants")
        self.refused(GENERATOR, "cleaning", "--sunday", FROM,
                     contains="Aucune génération")
        self.assertEqual(self.rows("SELECT * FROM tm_tasks WHERE id LIKE 'cleaning:2027%'"), [])

    def test_missing_table_is_refused_for_a_variant_cycle(self):
        conn = open_db(self.db)
        conn.execute("DROP TABLE tg_cycle_allocations")
        conn.commit()
        conn.close()
        self.refused(GENERATOR, "cleaning", "--sunday", FROM, "--apply",
                     contains="non figée")
        # Les cycles du plan restent générables sans la table.
        self.generate(date(2027, 1, 10))

    def test_generator_refuses_a_repeat_with_the_previous_cycle(self):
        self.freeze_variants(count=1)
        conn = open_db(self.db)
        # Falsification volontaire : même couple que le 10/01 pour Alex.
        conn.execute("DELETE FROM tg_cycle_allocations")
        for member, (heavy, light) in VALIDATED[2].items():
            conn.execute(
                "INSERT INTO tg_cycle_allocations VALUES (?, ?, ?, ?, 'x', ?, 'now')",
                ("2027-01-24", member, heavy, light, f"freeze-variants:{FROM}"))
        conn.commit()
        conn.close()
        self.refused(GENERATOR, "cleaning", "--sunday", FROM, "--apply",
                     contains="Même tâche deux cycles de suite")

    def test_existing_assignment_conflict_is_still_refused(self):
        self.freeze_variants(count=1)
        self.generate(date(2027, 1, 24))
        conn = open_db(self.db)
        conn.execute("UPDATE tm_tasks SET assigned_to = 'Bruno'"
                     " WHERE id = 'cleaning:2027-01-24:bathroom'")
        conn.commit()
        conn.close()
        self.refused(GENERATOR, "cleaning", "--sunday", FROM, "--apply",
                     contains="Attribution préexistante différente")

    def test_orchestrator_week_of_a_variant_cycle(self):
        self.freeze_variants(count=2)
        for k in range(7):
            day = date(2027, 1, 24) + timedelta(days=k)
            result = self.ok(ORCHESTRATOR, "run-once", "--on", day.isoformat(), "--apply")
            self.assertTrue(result["cleaning_week"])
            self.assertEqual(result["generator"]["allocation_source"], "variants")
            self.assertEqual(result["variants_freeze"]["status"] in
                             ("nothing_to_do", "frozen"), True)

        self.assertEqual(self.assigned("2027-01-24"), to_allocation(EXAMPLE[0][1]))
        self.assertEqual(len(self.rows("SELECT * FROM tm_tasks WHERE id LIKE 'cleaning:2027-01-24:%'")), 6)

    def test_monthly_sections_only_in_the_first_cycle_of_the_month(self):
        import cycle_deadlines
        self.freeze_variants(count=4)
        for sunday in ("2026-12-13", "2026-12-27", "2027-01-10", "2027-01-24",
                       "2027-02-07", "2027-02-21", "2027-03-07"):
            self.generate(date.fromisoformat(sunday))

        conn = open_db(self.db)
        try:
            firsts = [s for s in ("2027-01-24", "2027-02-07", "2027-02-21", "2027-03-07")
                      if cycle_deadlines.first_cycle_of_month(conn, date.fromisoformat(s))]
        finally:
            conn.close()
        self.assertEqual(firsts, ["2027-02-07", "2027-03-07"])


# ============================================================
# 4. GEL AUTOMATIQUE ET ORCHESTRATEUR
# ============================================================

class T06AutoFreeze(AdminCase):

    def auto(self, day, apply=True, db=None):
        args = ["auto-freeze", "--on", day]
        if apply:
            args.append("--apply")
        return self.admin(*args, db=db)

    def test_nothing_before_the_fourteen_days(self):
        result = self.auto("2027-01-09")
        self.assertEqual(result["status"], "nothing_to_do")
        self.assertEqual(result["next_to_freeze"], FROM)
        self.assertEqual(self.frozen_rows(), [])

    def test_freezes_one_cycle_fourteen_days_before_and_is_idempotent(self):
        dry = self.auto("2027-01-10", apply=False)
        self.assertEqual(dry["status"], "would_freeze")
        self.assertEqual(dry["would_freeze"], [FROM])
        self.assertEqual(self.frozen_rows(), [])

        result = self.auto("2027-01-10")
        self.assertEqual(result["status"], "frozen")
        self.assertEqual([f["sunday"] for f in result["frozen"]], [FROM])
        self.assertEqual(len(self.frozen_rows()), 3)

        op = self.rows("SELECT * FROM tg_admin_ops WHERE operation_key = 'auto-freeze:2027-01-24'")[0]
        self.assertEqual(op["reason"], "gel automatique")
        self.assertEqual(op["kind"], "freeze_plan")
        payload = json.loads(op["payload_json"])
        self.assertEqual(payload["command"], "freeze-variants")
        self.assertTrue(payload["auto"])

        # Mêmes lignes que le gel manuel de ce cycle.
        rows = self.frozen_rows()
        self.assertEqual(variants.normalize(rows, MEMBERS), to_allocation(EXAMPLE[0][1]))

        before = fingerprint(self.db)
        for day in ("2027-01-10", "2027-01-11", "2027-01-23"):
            again = self.auto(day)
            self.assertEqual(again["status"], "nothing_to_do", day)
        self.assertEqual(before, fingerprint(self.db))

        # Le 24/01, le cycle suivant devient à figer.
        later = self.auto("2027-01-24")
        self.assertEqual([f["sunday"] for f in later["frozen"]], ["2027-02-07"])
        self.assertEqual(variants.normalize(
            [r for r in self.frozen_rows() if r["cycle_sunday"] == "2027-02-07"], MEMBERS),
            to_allocation(EXAMPLE[1][1]))

    def test_catch_up_after_missed_nights_and_automatic_equals_manual(self):
        # Trois nuits manquées : le rattrapage fige dans l'ordre (3 au plus).
        result = self.auto("2027-03-01")
        self.assertEqual([f["sunday"] for f in result["frozen"]],
                         ["2027-01-24", "2027-02-07", "2027-02-21"])
        automatic = [(r["cycle_sunday"], r["member_name"], r["heavy_code"], r["light_code"])
                     for r in self.frozen_rows()]

        self.revert("auto-freeze:2027-02-21")
        self.revert("auto-freeze:2027-02-07")
        self.revert("auto-freeze:2027-01-24")
        self.freeze_variants(count=3)
        manual = [(r["cycle_sunday"], r["member_name"], r["heavy_code"], r["light_code"])
                  for r in self.frozen_rows()]
        self.assertEqual(automatic, manual)

    def revert(self, key):
        return self.revert_apply(key)

    def test_manual_lot_then_automatic_follow_up(self):
        self.freeze_variants(count=4)
        self.assertEqual(self.auto("2027-03-06")["status"], "nothing_to_do")
        result = self.auto("2027-03-07")
        self.assertEqual([f["sunday"] for f in result["frozen"]], ["2027-03-21"])
        self.assertEqual(variants.normalize(
            [r for r in self.frozen_rows() if r["cycle_sunday"] == "2027-03-21"], MEMBERS),
            to_allocation(EXAMPLE[4][1]))

    def test_reverted_automatic_freeze_is_not_redone(self):
        self.auto("2027-01-10")
        self.revert("auto-freeze:2027-01-24")
        self.assertEqual(self.frozen_rows(), [])
        again = self.auto("2027-01-11")
        self.assertEqual(again["status"], "skipped")
        self.assertIn("annulé", again["message"])
        self.assertEqual(self.frozen_rows(), [])
        # Le gel manuel reste possible.
        self.freeze_variants(count=1, key="freeze-variants:manual")
        self.assertEqual(len(self.frozen_rows()), 3)

    def test_missing_table_or_plan_never_raises(self):
        conn = open_db(self.db)
        conn.execute("DROP TABLE tg_cycle_allocations")
        conn.commit()
        conn.close()
        result = self.auto("2027-01-10")
        self.assertEqual(result["status"], "skipped")

        other = Base()
        other.setUp()
        try:
            other.migrate()
            res = other.admin("auto-freeze", "--on", "2027-01-10", "--apply")
            self.assertEqual(res["status"], "refused")
            self.assertIn("Plan de rotation absent", res["message"])
        finally:
            other.tearDown()

    def test_tasks_present_block_the_freeze(self):
        conn = open_db(self.db)
        conn.execute(
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,"
            " cleaning, created_at, updated_at) VALUES"
            " ('cleaning:2027-01-24:mop', 'mop', 'Alex',"
            " '2027-01-30T12:00:00+01:00', 'pending', 1, 'x', 'x')")
        conn.commit()
        conn.close()
        result = self.auto("2027-01-10")
        self.assertEqual(result["status"], "refused")
        self.assertEqual(self.frozen_rows(), [])

    def test_orchestrator_freezes_before_generating_and_never_blocks(self):
        # Avant le 10/01 : l'étape ne lance rien.
        early = self.ok(ORCHESTRATOR, "run-once", "--on", "2027-01-09", "--apply")
        self.assertEqual(early["variants_freeze"], {"status": "not_due"})

        # Nuit du 10/01 : gel du 24/01 puis génération du cycle du 10/01.
        result = self.ok(ORCHESTRATOR, "run-once", "--on", "2027-01-10", "--apply")
        self.assertEqual(result["variants_freeze"]["status"], "frozen")
        self.assertEqual(result["generator"]["plan_slot"], 2)
        self.assertEqual(len(self.frozen_rows()), 3)

        # Dry-run : aucune écriture.
        before = fingerprint(self.db)
        dry = self.ok(ORCHESTRATOR, "run-once", "--on", "2027-01-24")
        self.assertEqual(before, fingerprint(self.db))
        self.assertEqual(dry["variants_freeze"]["status"], "would_freeze")

        # Filet : le 24/01, cycle déjà figé, tâches générées dans la foulée.
        done = self.ok(ORCHESTRATOR, "run-once", "--on", "2027-01-24", "--apply")
        self.assertEqual(done["generator"]["allocation_source"], "variants")
        self.assertEqual([f["sunday"] for f in done["variants_freeze"]["frozen"]],
                         ["2027-02-07"])

    def test_orchestrator_survives_a_failing_freeze_step(self):
        sys.path.insert(0, str(ROOT / "engine"))
        import orchestrator
        saved = orchestrator.ADMIN
        try:
            orchestrator.ADMIN = Path(self.tmp.name) / "absent.py"
            outcome = orchestrator.variants_freeze_step(self.db, date(2027, 1, 10), True)
            self.assertEqual(outcome["status"], "error")

            broken = Path(self.tmp.name) / "broken.py"
            broken.write_text("import sys\nsys.exit(3)\n", encoding="utf-8")
            orchestrator.ADMIN = broken
            outcome = orchestrator.variants_freeze_step(self.db, date(2027, 1, 10), True)
            self.assertEqual(outcome["status"], "error")

            junk = Path(self.tmp.name) / "junk.py"
            junk.write_text("print('pas du json')\n", encoding="utf-8")
            orchestrator.ADMIN = junk
            outcome = orchestrator.variants_freeze_step(self.db, date(2027, 1, 10), True)
            self.assertEqual(outcome["status"], "error")
        finally:
            orchestrator.ADMIN = saved

    def test_orchestrator_generates_even_if_the_freeze_step_fails(self):
        # Schéma de table corrompu : l'étape de gel refuse, le jour est traité.
        conn = open_db(self.db)
        conn.execute("DROP TABLE tg_cycle_allocations")
        conn.execute("CREATE TABLE tg_cycle_allocations (cycle_sunday TEXT)")
        conn.commit()
        conn.close()
        result = self.ok(ORCHESTRATOR, "run-once", "--on", "2027-01-10", "--apply")
        self.assertEqual(result["variants_freeze"]["status"], "refused")
        self.assertEqual(result["generator"]["plan_slot"], 2)
        self.assertEqual(len(self.rows("SELECT * FROM tm_tasks WHERE id LIKE 'cleaning:2027-01-10:%'")), 6)


# ============================================================
# 5. INSTANTANÉ DE LA VRAIE BASE (copie backup(), jamais écrite)
# ============================================================

# Tables que les commandes de ce test peuvent écrire (freeze-variants et
# revert : répartitions figées et journal des opérations de cycle).
GUARDED_TABLES = ("tg_cycle_allocations", "tg_admin_ops", "tg_admin_changes")


def guarded_content(path):
    """Empreinte du contenu des tables surveillées, lue en une seule
    transaction en lecture seule (base vivante ou copie)."""

    conn = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    digest = hashlib.sha256()

    try:
        conn.execute("BEGIN")

        for table in GUARDED_TABLES:
            present = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
            ).fetchone()
            digest.update(table.encode())

            if present:
                digest.update(json.dumps(
                    conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall(),
                    default=str).encode())

        conn.execute("ROLLBACK")
    finally:
        conn.close()

    return digest.hexdigest()


@unittest.skipUnless(REAL_DB.is_file(), "instantané indisponible")
@unittest.skipUnless(BEFORE_SWITCHOVER_DB.is_file(), NO_BEFORE_SWITCHOVER)
class T07RealSnapshot(Base):
    """Une seule copie de la base d'avant la bascule des tours, faite au début ;
    toutes les commandes du test reçoivent cette copie.

    La production écrit dans la vraie base pendant le test (messages,
    livraisons, journal) : comparer les octets de la vraie base à la fin donnait
    des échecs sans rapport avec le test. Ce que le test garantit reste vérifié :
    la copie est un fichier à part (jamais la vraie base) et le contenu des
    tables que ses commandes peuvent écrire est le même dans la vraie base à la
    fin qu'au début.
    """

    def setUp(self):
        super().setUp()
        self.db = snapshot_before_switchover(self.tmp.name)
        self.assertFalse(os.path.samefile(self.db, REAL_DB))
        self.assertEqual(Path(self.db).resolve().parent, Path(self.tmp.name).resolve())
        self.guard_before = guarded_content(REAL_DB)

    def tearDown(self):
        self.assertEqual(
            self.guard_before, guarded_content(REAL_DB),
            "Les tables de répartition de la vraie base ont changé pendant le test")
        super().tearDown()

    def test_preview_on_the_real_plan_then_freeze_and_revert_on_the_copy(self):
        # Aperçu possible avant migration de la copie (table absente).
        has_table = bool(self.rows(
            "SELECT 1 FROM sqlite_master WHERE name = 'tg_cycle_allocations'"))
        if not has_table:
            preview = self.admin("freeze-variants", "--from", FROM, "--count", "4")
            self.assertFalse(preview["preview"]["table_present"])
            self.migrate()

        preview = self.admin("freeze-variants", "--from", FROM, "--count", "4")
        cycles = preview["preview"]["cycles"]
        self.assertEqual([c["sunday"] for c in cycles],
                         ["2027-01-24", "2027-02-07", "2027-02-21", "2027-03-07"])
        history = [h["target"] for h in preview["preview"]["history_cycles"]]
        # Les trois cycles figés de la production sont ceux du plan validé.
        self.assertEqual(
            [rules.parse_allocation(h) for h in history],
            [{c: m for c, m in a.items()} for a in PLAN],
        )

        result = self.freeze_variants_snapshot(count=4)
        self.assertEqual(result["changes_logged"], 12)
        self.revert_apply("freeze-variants:" + FROM)
        self.assertEqual(self.rows("SELECT * FROM tg_cycle_allocations"), [])

        # Les cycles du plan se générent toujours comme avant sur la copie.
        for k, sunday in enumerate(["2026-12-13", "2026-12-27", "2027-01-10"]):
            dry = self.ok(GENERATOR, "cleaning", "--sunday", sunday)
            self.assertEqual(dry["plan_slot"], k)
            self.assertEqual(
                {t["task_code"]: t["assigned_to"] for t in dry["tasks"]}, PLAN[k])

    def freeze_variants_snapshot(self, count):
        return self.admin_apply(
            ["freeze-variants", "--from", FROM, "--count", str(count)],
            f"freeze-variants:{FROM}")


if __name__ == "__main__":
    unittest.main()
