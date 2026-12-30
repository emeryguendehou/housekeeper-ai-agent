#!/usr/bin/env python3
"""
Housekeeper — tests des accords entre colocataires côté Python (phase 6d, F7a) :
fixtures régénérées et identiques, parité avec JavaScript (configuration,
états, accords requis, expiration, textes, messages des volets), migration
additive et idempotente, status sans texte, revoke / revert / undo journalisés,
rotation de base inchangée, simulation sur une copie de la vraie base.

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_agreements_admin.py' -v

Toutes les écritures se font sur des bases temporaires ; la vraie base n'est
lue qu'en lecture seule. La simulation part d'une copie de la sauvegarde faite
juste avant la bascule des tours. Numéros fictifs. Aucun envoi.
"""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
TESTS = ROOT / "tests"
AGREEMENTS = ENGINE / "agreements_admin.py"
DECISIONS = ENGINE / "decisions_admin.py"
OBLIGATIONS = ENGINE / "obligations_admin.py"
NOTIFICATIONS = ENGINE / "notification_manager.py"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"
CASES = json.loads((TESTS / "fixtures" / "agreements_cases.json").read_text(encoding="utf-8"))
SCHEMA_SQL = (TESTS / "fixtures" / "agreements_schema.sql").read_text(encoding="utf-8")

for path in (ENGINE, TESTS):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import agreements_admin as agr  # noqa: E402
import make_agreements_fixtures as maker  # noqa: E402
import obligation_rules as rules  # noqa: E402
import obligation_texts as texts  # noqa: E402
from test_cleaning_rotation import (  # noqa: E402
    BEFORE_SWITCHOVER_DB, NO_BEFORE_SWITCHOVER, snapshot_before_switchover, switch_off,
)

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

# Numéros fictifs.
ALEX = "33600000001@s.whatsapp.net"
BRUNO = "33600000002@s.whatsapp.net"
CHRIS = "33600000003@s.whatsapp.net"
TODAY = "2026-12-14"
NOW = "2026-12-14T10:00:00.000Z"


def fingerprint(path):
    h = hashlib.sha256()
    h.update(Path(path).read_bytes())
    wal = Path(str(path) + "-wal")

    if wal.exists() and wal.stat().st_size > 0:
        h.update(b"-wal")
        h.update(wal.read_bytes())

    return h.hexdigest()


# Tables des accords : leur contenu dans la vraie base ne doit pas changer
# pendant les tests (la production écrit ailleurs, d'où pas d'empreinte du
# fichier entier).
GUARDED_TABLES = (
    "hk_agreements", "hk_agreement_votes", "hk_agreement_log",
    "hk_task_reassignments", "hk_task_replacements", "hk_cycle_swaps",
    "ob_admin_ops", "ob_admin_changes", "ob_calendar_overrides",
)


def guarded_content(path):
    conn = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    digest = hashlib.sha256()

    try:
        conn.execute("BEGIN")

        for table in GUARDED_TABLES:
            present = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                (table,),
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


def run(script, db, *args, expect_ok=True):
    result = subprocess.run(
        [sys.executable, "-B", str(script), "--db", str(db), *args],
        cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=240,
    )

    if expect_ok:
        assert result.returncode == 0, result.stderr + result.stdout
        return result.stdout

    assert result.returncode != 0, result.stdout
    return result


def sql(db, query, params=()):
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")

    try:
        rows = [dict(r) for r in conn.execute(query, params)]
        conn.commit()
        return rows
    finally:
        conn.close()


def insert_agreement(db, **fields):
    """Insère un accord de test directement en SQL (jamais sur la vraie base)."""
    row = {
        "kind": "shutters_replace", "proposer_member_id": 2,
        "payload_json": json.dumps({"moves": [{"day": "2026-12-19", "from": 2, "to": 3}],
                                    "counterparty": 3}),
        "targets_json": '["shutters:2026-12-19"]', "required_json": "[3]",
        "approval_mode": "counterparty", "status": "pending",
        "expires_at": "2026-12-15T10:00:00.000Z", "reverts_id": None, "applied_ref": None,
        "failure_reason": None, "source": "private", "source_ref": "a" * 32,
        "operation_key": None, "created_at": NOW, "updated_at": NOW, "ended_at": None,
    }
    row.update(fields)
    row.setdefault("agreement_key", None)

    if row["agreement_key"] is None:
        digest = hashlib.sha256(json.dumps(row, sort_keys=True, default=str).encode()).hexdigest()[:32]
        row["agreement_key"] = f"agr:{digest}:{row['kind']}"

    columns = ", ".join(row)
    marks = ", ".join("?" for _ in row)
    conn = sqlite3.connect(db)

    try:
        conn.execute("PRAGMA foreign_keys=ON")
        cursor = conn.execute(
            f"INSERT INTO hk_agreements ({columns}) VALUES ({marks})", list(row.values())
        )
        conn.commit()
        return cursor.lastrowid
    finally:
        conn.close()


def insert_override(db, agreement_id, day="2026-12-19", member="Chris", origin="agreement"):
    conn = sqlite3.connect(db)

    try:
        cursor = conn.execute(
            "INSERT INTO ob_calendar_overrides (obligation, day, member, origin, agreement_id, "
            "operation_key, created_at) VALUES ('shutters', ?, ?, ?, ?, NULL, ?)",
            (day, member, origin, agreement_id, NOW),
        )
        conn.commit()
        return cursor.lastrowid
    finally:
        conn.close()


class Base(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = self.dir / "test.sqlite"
        conn = sqlite3.connect(self.db)
        conn.executescript(
            (TESTS / "fixtures" / "production_schema.sql").read_text(encoding="utf-8")
        )
        conn.executescript(f"""
            INSERT INTO members (id, name, whatsapp_id) VALUES
                (1, 'Alex', '{ALEX}'), (2, 'Bruno', '{BRUNO}'), (3, 'Chris', '{CHRIS}');
        """)
        conn.commit()
        conn.close()
        run(OBLIGATIONS, self.db, "migrate", "--apply")

    def tearDown(self):
        self.tmp.cleanup()

    def agr(self, *args, expect_ok=True, today=TODAY, now=NOW):
        out = run(AGREEMENTS, self.db, "--today", today, "--now", now, *args, expect_ok=expect_ok)

        if expect_ok:
            return json.loads(out)

        return out.stderr + out.stdout

    def apply(self, *cmd, key=None, expect_ok=True, today=TODAY, now=NOW):
        dry = self.agr(*cmd, today=today, now=now)
        extra = ["--operation-key", key] if key else []
        return self.agr(
            *cmd, "--apply", "--confirm", dry["confirm_token"], *extra, "--reason", "essai",
            expect_ok=expect_ok, today=today, now=now,
        )

    def sql(self, query, params=()):
        return sql(self.db, query, params)


class Migrated(Base):

    def setUp(self):
        super().setUp()
        self.agr("migrate", "--apply")


# ============================================================
# FIXTURES
# ============================================================

class FixtureTests(unittest.TestCase):

    def test_fixtures_regenerees_identiques(self):
        self.assertEqual(maker.schema_sql(ROOT), SCHEMA_SQL)

        fresh = json.loads(json.dumps(maker.cases(ROOT), ensure_ascii=False, sort_keys=True))

        self.assertEqual(fresh, CASES)


# ============================================================
# PARITÉ AVEC JAVASCRIPT
# ============================================================

class ParityTests(unittest.TestCase):

    def test_validation_de_la_configuration_des_accords(self):
        self.assertGreaterEqual(len(CASES["config"]), 30)

        for item in CASES["config"]:
            try:
                agr.validate_config(item["config"])
                ok = True
            except agr.AgreementsConfigError:
                ok = False

            self.assertEqual(ok, item["ok"], item["label"])

    def test_validation_de_la_configuration_des_initiatives(self):
        import initiative_prepare as ini

        for item in CASES["initiative_config"]:
            try:
                ini.validate_config(item["config"])
                ok = True
            except ini.InitiativeConfigError:
                ok = False

            self.assertEqual(ok, item["ok"], item["label"])

    def test_etats_calcules(self):
        for item in CASES["states"]:
            self.assertEqual(
                agr.agreement_state(item["row"], item["now"]), item["expected"], item["label"]
            )

    def test_accords_requis_et_annulation(self):
        self.assertGreater(len(CASES["approvers"]), 100)

        for item in CASES["approvers"]:
            self.assertEqual(
                agr.required_approvers(
                    item["mode"], item["proposer"], item["counterparty"],
                    item["members"], item["admin"],
                ),
                item["expected"], item["label"],
            )

        for item in CASES["revert_required"]:
            self.assertEqual(
                agr.revert_required(item["original"], item["proposer"]),
                item["expected"], item["label"],
            )

    def test_expiration(self):
        for item in CASES["expiry"]:
            self.assertEqual(
                agr.expiry_for(item["created"], item["first_day"], item["config"]),
                item["expected"], str(item),
            )

        # Veille à 17:00 de Paris, heure d'été et d'hiver.
        self.assertEqual(agr.day_limit("2026-12-22", "17:00"), "2026-12-21T16:00:00.000Z")
        self.assertEqual(agr.day_limit("2026-06-23", "17:00"), "2026-06-22T15:00:00.000Z")

    def test_la_configuration_du_depot_est_valide_avec_les_valeurs_retenues(self):
        config, ok = agr.config_or_default()

        self.assertTrue(ok)
        self.assertEqual(config["approval"], "counterparty")
        self.assertEqual(config["expiry_hours"], 24)
        self.assertEqual(config["shutters_limit_time"], "17:00")
        self.assertEqual(config["shutters_horizon_days"], 14)
        self.assertEqual(config["max_pending_per_proposer"], 3)
        self.assertEqual(config["max_pending_per_voter"], 2)
        self.assertEqual(config["max_messages_per_member_per_day"], 4)
        self.assertFalse(config["announce_in_group"])
        self.assertFalse(config["message_on_expiry"])

    def test_fichier_invalide_ou_absent_signale(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text(json.dumps({"approval": "majority"}), encoding="utf-8")

            config, ok = agr.config_or_default(bad)
            self.assertFalse(ok)
            self.assertEqual(config, dict(agr.DEFAULTS))

            config, ok = agr.config_or_default(Path(tmp) / "absent.json")
            self.assertFalse(ok)

    def test_textes_sans_deux_points(self):
        everything = (
            CASES["texts"]["request"] + CASES["texts"]["result"] + CASES["texts"]["shutters"]
        )

        for item in everything:
            self.assertNotIn(":", item["expected"], item["expected"])

        self.assertEqual(
            texts.request_text(
                "shutters_replace", "Bruno", texts.limit_text("2026-12-21T16:00:00.000Z"),
                day="2026-12-22",
            ),
            CASES["texts"]["request"][0]["expected"],
        )

    def test_messages_des_volets_avec_remplacements(self):
        config = rules.load_config(ROOT / "config" / "obligations.json")
        members = {m["name"]: m for m in maker.MEMBERS}
        replaced = [c for c in CASES["shutters"] if c["overrides"]]

        self.assertGreaterEqual(len(replaced), 8)

        import obligations_prepare as prepare

        for item in CASES["shutters"]:
            deliveries, notes = prepare.desired_deliveries(
                config, item["day"], members, item["overrides"], set(item["done_days"]),
            )

            self.assertEqual(
                [d["delivery_key"] for d in deliveries],
                [d["delivery_key"] for d in item["deliveries"]], item["label"],
            )
            self.assertEqual(notes, item["notes"], item["label"])


# ============================================================
# MIGRATION
# ============================================================

class MigrationTests(Base):

    def test_apercu_application_et_idempotence(self):
        dry = self.agr("migrate")

        self.assertTrue(dry["dry_run"])
        self.assertEqual(sorted(dry["tables_to_create"]), sorted(agr.SCHEMA))
        self.assertEqual(sorted(dry["indexes_to_create"]), sorted(agr.INDEXES))
        self.assertEqual(dry["messages_sent"], 0)
        self.assertEqual(self.sql("SELECT name FROM sqlite_master WHERE name LIKE 'hk_agreement%'"), [])

        applied = self.agr("migrate", "--apply")

        self.assertEqual(sorted(applied["created"]), sorted(dry["tables_to_create"]))

        before = fingerprint(self.db)
        again = self.agr("migrate", "--apply")

        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(again["indexes_to_create"], [])
        self.assertEqual(fingerprint(self.db), before)

    def test_additive_et_identique_au_fichier_de_reference(self):
        before = {(r["type"], r["name"]) for r in self.sql("SELECT type, name FROM sqlite_master")}

        self.agr("migrate", "--apply")

        after = {(r["type"], r["name"]) for r in self.sql("SELECT type, name FROM sqlite_master")}

        self.assertTrue(before <= after)

        other = self.dir / "reference.sqlite"
        conn = sqlite3.connect(other)
        conn.executescript(
            "CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);"
            "CREATE TABLE ob_admin_ops (operation_key TEXT PRIMARY KEY);"
        )
        conn.executescript(SCHEMA_SQL)
        reference = {
            r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE name LIKE 'hk_agreement%' "
                "OR name LIKE 'hk_task_re%'"
            )
        }
        conn.close()

        self.assertEqual(
            {n for _t, n in after if n.startswith(("hk_agreement", "hk_task_re"))}, reference
        )

    def test_prealables_absents_refuses(self):
        bare = self.dir / "bare.sqlite"
        conn = sqlite3.connect(bare)
        conn.execute("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT)")
        conn.commit()
        conn.close()

        for flag in ([], ["--apply"]):
            result = run(AGREEMENTS, bare, "migrate", *flag, expect_ok=False)
            self.assertIn("ob_admin_ops", result.stderr)

        self.assertEqual(sql(bare, "SELECT name FROM sqlite_master WHERE name LIKE 'hk_agreement%'"), [])

    def test_colonnes_ou_index_inattendus_refuses(self):
        self.sql("CREATE TABLE hk_agreement_votes (agreement_id INTEGER, member_id INTEGER, extra TEXT)")
        result = run(AGREEMENTS, self.db, "migrate", "--apply", expect_ok=False)

        self.assertNotEqual(result.stderr.strip(), "")
        self.assertEqual(self.sql("SELECT name FROM sqlite_master WHERE name = 'hk_agreements'"), [])

    def test_index_different_refuse(self):
        self.agr("migrate", "--apply")
        self.sql("DROP INDEX hk_agreements_status")
        self.sql("CREATE INDEX hk_agreements_status ON hk_agreements(kind)")

        result = run(AGREEMENTS, self.db, "migrate", "--apply", expect_ok=False)

        self.assertIn("hk_agreements_status", result.stderr)

    def test_contraintes_de_la_table(self):
        self.agr("migrate", "--apply")
        first = insert_agreement(self.db)
        bad = [
            dict(kind="inconnu"),
            dict(status="expired"),                                   # état calculé, pas stocké
            dict(approval_mode="majority"),
            dict(source="web"),
            dict(source="admin"),                                     # admin sans clé d'opération
            dict(kind="revert"),                                      # annulation sans cible
            dict(reverts_id=first),                                   # cible sans type revert
            dict(agreement_key="mauvaise"),
            dict(failure_reason="Erreur"),
        ]

        for index, fields in enumerate(bad):
            with self.assertRaises(sqlite3.IntegrityError, msg=str(fields)):
                insert_agreement(self.db, agreement_key=fields.pop("agreement_key", f"agr:bad{index}"), **fields)

    def test_interrupteurs_valides_et_eteints_par_defaut(self):
        names = ("agreements", "agreements.shutters", "agreements.group",
                 "initiative", "initiative.overdue_task", "initiative.mop_blocked")
        known = rules.switch_names(rules.load_config())

        for name in names:
            self.assertIn(name, known)

        self.agr("migrate", "--apply")
        self.assertEqual(self.sql("SELECT name FROM ob_switches WHERE name LIKE 'agreements%'"), [])
        self.assertEqual(
            self.agr("status")["interrupteurs"],
            dict.fromkeys(agr.SWITCHES, False),
        )

        for name in names:
            dry = json.loads(run(OBLIGATIONS, self.db, "switch", "--name", name, "--on"))

            self.assertTrue(dry["dry_run"])
            self.assertEqual(dry["preview"]["apres"], "allumé")

        self.assertEqual(self.sql("SELECT name FROM ob_switches WHERE name LIKE 'agreements%' OR name LIKE 'initiative%'"), [])


# ============================================================
# STATUS
# ============================================================

class StatusTests(Migrated):

    def test_table_absente(self):
        bare = self.dir / "other.sqlite"
        conn = sqlite3.connect(bare)
        conn.executescript("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT);")
        conn.close()

        status = json.loads(run(AGREEMENTS, bare, "status"))

        self.assertFalse(status["table_presente"])
        self.assertIn("migrate --apply", status["message"])

    def test_sans_numero_et_avec_accords_manquants(self):
        insert_agreement(self.db)
        insert_agreement(
            self.db, status="applied", ended_at=NOW, source_ref="b" * 32,
            targets_json='["shutters:2026-12-20"]',
        )

        status = self.agr("status")
        dumped = json.dumps(status, ensure_ascii=False)

        self.assertNotIn("33600000", dumped)
        self.assertNotIn("whatsapp", dumped)
        self.assertEqual(status["total"], 2)
        self.assertEqual(status["par_etat"], {"pending": 1, "applied": 1})
        self.assertEqual(status["demandes_en_attente"][0]["accords_manquants"], ["Chris"])
        self.assertEqual(status["messages_sent"], 0)
        self.assertEqual(status["configuration"]["approval"], "counterparty")

    def test_status_ne_modifie_rien(self):
        insert_agreement(self.db)
        before = fingerprint(self.db)

        self.agr("status")

        self.assertEqual(fingerprint(self.db), before)


# ============================================================
# REVOKE, REVERT, UNDO
# ============================================================

class AdminOperationsTests(Migrated):

    def setUp(self):
        super().setUp()
        self.pending = insert_agreement(self.db)
        self.applied = insert_agreement(
            self.db, status="applied", targets_json='["shutters:2026-12-23"]',
            payload_json=json.dumps({"moves": [{"day": "2026-12-23", "from": 1, "to": 3}],
                                     "counterparty": 3}),
            proposer_member_id=1, ended_at=NOW, applied_ref="ob_calendar_overrides:1",
            source_ref="c" * 32,
        )
        self.override = insert_override(self.db, self.applied, day="2026-12-23")

    def status_of(self, agreement_id):
        return self.sql("SELECT status FROM hk_agreements WHERE id = ?", (agreement_id,))[0]["status"]

    def events(self, agreement_id):
        return [
            r["event"] for r in self.sql(
                "SELECT event FROM hk_agreement_log WHERE agreement_id = ? ORDER BY id",
                (agreement_id,),
            )
        ]

    def test_revoke_apercu_application_et_refus_de_rejeu(self):
        before = fingerprint(self.db)
        dry = self.agr("revoke", "--id", str(self.pending))

        self.assertTrue(dry["dry_run"])
        self.assertEqual(self.status_of(self.pending), "pending")
        self.assertEqual(fingerprint(self.db), before)

        done = self.apply("revoke", "--id", str(self.pending), key="rev-1")

        self.assertEqual(self.status_of(self.pending), "withdrawn")
        self.assertEqual(done["messages_sent"], 0)
        self.assertEqual(self.events(self.pending), ["withdrawn"])
        self.assertEqual(
            self.sql("SELECT kind FROM ob_admin_ops WHERE operation_key = 'rev-1'")[0]["kind"],
            "agreement_revoke",
        )

        snapshot = fingerprint(self.db)
        result = self.agr("revoke", "--id", str(self.pending), expect_ok=False)

        self.assertIn("n'est pas en attente", result)
        self.assertEqual(fingerprint(self.db), snapshot)

    def test_revoke_refuse_un_echange_applique_ou_inconnu(self):
        self.assertIn("revert", self.agr("revoke", "--id", str(self.applied), expect_ok=False))
        self.agr("revoke", "--id", "999", expect_ok=False)
        self.agr("revoke", "--id", str(self.pending), "--apply", expect_ok=False)
        self.assertEqual(self.status_of(self.pending), "pending")

    def test_jeton_perime_refuse(self):
        dry = self.agr("revoke", "--id", str(self.pending))

        self.sql("UPDATE hk_agreements SET updated_at = '2026-12-14T10:30:00.000Z' WHERE id = ?", (self.pending,))

        result = self.agr(
            "revoke", "--id", str(self.pending), "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "stale-1", "--reason", "essai", expect_ok=False,
        )

        self.assertTrue(result)
        self.assertEqual(self.status_of(self.pending), "pending")
        self.assertEqual(self.sql("SELECT * FROM ob_admin_ops WHERE operation_key = 'stale-1'"), [])

    def test_revert_revoque_les_remplacements_sans_toucher_la_rotation_de_base(self):
        config = rules.load_config(ROOT / "config" / "obligations.json")
        before = rules.calendar_holder(config, "shutters", "2026-12-23", [])
        overridden = rules.calendar_holder(
            config, "shutters", "2026-12-23",
            [{"obligation": "shutters", "day": "2026-12-23", "member": "Chris", "revoked_at": None}],
        )

        self.assertEqual(overridden["holder"], "Chris")

        dry = self.agr("revert", "--id", str(self.applied))

        self.assertEqual(dry["preview"]["rotation_de_base"], "inchangée")
        self.assertEqual(dry["preview"]["jours"], [{"jour": "2026-12-23", "remplacant": "Chris"}])

        done = self.apply("revert", "--id", str(self.applied), key="rv-1")

        self.assertEqual(done["messages_sent"], 0)
        self.assertEqual(self.status_of(self.applied), "reverted")
        self.assertIsNotNone(
            self.sql("SELECT revoked_at FROM ob_calendar_overrides WHERE id = ?", (self.override,))[0]["revoked_at"]
        )
        self.assertEqual(self.events(self.applied), ["reverted"])
        # Rien n'est supprimé, la rotation de base est la même qu'avant.
        self.assertEqual(len(self.sql("SELECT * FROM ob_calendar_overrides")), 1)
        self.assertEqual(rules.calendar_holder(config, "shutters", "2026-12-23", [])["holder"], before["holder"])

        import obligations_prepare as prepare

        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        active = [o for o in prepare.load_overrides(conn) if o["day"] == "2026-12-23" and o["revoked_at"] is None]
        conn.close()

        self.assertEqual(active, [])
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        every = prepare.load_overrides(conn)
        conn.close()
        self.assertEqual(
            rules.calendar_holder(config, "shutters", "2026-12-23", every)["holder"],
            before["holder"],
        )

    def test_revert_refuse_jour_passe_et_etat_non_applique(self):
        result = self.agr("revert", "--id", str(self.applied), today="2026-12-24", expect_ok=False)

        self.assertIn("déjà passé", result)
        self.assertEqual(self.status_of(self.applied), "applied")
        self.assertIn("revoke", self.agr("revert", "--id", str(self.pending), expect_ok=False))
        self.assertIsNone(
            self.sql("SELECT revoked_at FROM ob_calendar_overrides WHERE id = ?", (self.override,))[0]["revoked_at"]
        )

    def test_undo_remet_un_retrait_puis_une_annulation(self):
        self.apply("revoke", "--id", str(self.pending), key="rev-2")
        self.apply("undo", "--operation-key", "rev-2", key=None)

        self.assertEqual(self.status_of(self.pending), "pending")
        self.assertEqual(self.events(self.pending), ["withdrawn", "restored"])

        self.apply("revert", "--id", str(self.applied), key="rv-2")
        self.assertEqual(self.status_of(self.applied), "reverted")
        self.apply("undo", "--operation-key", "rv-2")

        self.assertEqual(self.status_of(self.applied), "applied")
        self.assertIsNone(
            self.sql("SELECT revoked_at FROM ob_calendar_overrides WHERE id = ?", (self.override,))[0]["revoked_at"]
        )

        # Une opération déjà annulée ne s'annule pas deux fois : aucune écriture.
        snapshot = fingerprint(self.db)
        again = self.agr("undo", "--operation-key", "rv-2")

        self.assertTrue(again["already_applied"])
        self.assertEqual(fingerprint(self.db), snapshot)

    def test_undo_refuse_si_l_etat_a_evolue_ou_cle_inconnue(self):
        self.apply("revoke", "--id", str(self.pending), key="rev-3")
        self.sql("UPDATE hk_agreements SET failure_reason = 'autre' WHERE id = ?", (self.pending,))

        self.assertIn("a évolué", self.agr("undo", "--operation-key", "rev-3", expect_ok=False))
        self.assertEqual(self.status_of(self.pending), "withdrawn")
        self.assertIn("inconnue", self.agr("undo", "--operation-key", "nope", expect_ok=False))

    def test_les_autres_outils_refusent_une_operation_d_accords(self):
        self.apply("revoke", "--id", str(self.pending), key="rev-4")

        for script in (OBLIGATIONS, DECISIONS):
            result = run(script, self.db, "revert", "--operation-key", "rev-4", expect_ok=False)

            self.assertTrue((result.stderr + result.stdout).strip(), script.name)

        self.assertEqual(self.status_of(self.pending), "withdrawn")

    def test_aucun_texte_ni_numero_dans_les_tables_de_journal(self):
        self.apply("revoke", "--id", str(self.pending), key="rev-5")
        self.apply("revert", "--id", str(self.applied), key="rv-5")

        dumped = json.dumps(
            self.sql("SELECT * FROM hk_agreement_log")
            + self.sql("SELECT * FROM hk_agreement_votes")
            + self.sql("SELECT * FROM ob_admin_changes WHERE table_name IN ('hk_agreements', 'ob_calendar_overrides')"),
            ensure_ascii=False,
        )

        self.assertNotIn("33600000", dumped)
        self.assertNotIn("whatsapp", dumped)
        self.assertEqual(
            [c["name"] for c in self.sql("PRAGMA table_info(hk_agreement_log)")],
            ["id", "agreement_id", "event", "actor_member_id", "source", "source_ref",
             "operation_key", "happened_at"],
        )


# ============================================================
# SIMULATION SUR UNE COPIE DE LA VRAIE BASE
# ============================================================

class RealCopyTests(unittest.TestCase):

    def setUp(self):
        if not REAL_DB.exists():
            self.skipTest("base réelle absente")

        if not BEFORE_SWITCHOVER_DB.is_file():
            self.skipTest(NO_BEFORE_SWITCHOVER)

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        # Copie de la base d'avant la bascule des tours : revert écrit des tours
        # dans l'ancien système, refusé après la bascule.
        self.copy = snapshot_before_switchover(self.dir)

        # La copie seule est remise « tout éteint » pour que le test ne dépende
        # pas de l'état des interrupteurs au moment de la sauvegarde.
        switch_off(
            self.copy,
            agr.SWITCHES + ("initiative", "initiative.overdue_task", "initiative.mop_blocked"),
        )

        self.guard_before = guarded_content(REAL_DB)

    def tearDown(self):
        self.tmp.cleanup()
        self.assertEqual(
            self.guard_before, guarded_content(REAL_DB),
            "Les tables des accords de la vraie base ont changé pendant le test",
        )

    def previews(self, day="2026-12-13", days=14):
        return (
            run(OBLIGATIONS, self.copy, "preview-obligation-messages", "--on", day,
                "--days", str(days), "--json"),
            run(NOTIFICATIONS, self.copy, "preview-messages", "--on", day, "--days", str(days)),
        )

    def test_migration_rejeu_et_status(self):
        run(AGREEMENTS, self.copy, "migrate", "--apply")
        again = json.loads(run(AGREEMENTS, self.copy, "migrate", "--apply"))

        self.assertEqual(again["message"], "Migration déjà appliquée.")

        status = json.loads(run(AGREEMENTS, self.copy, "status"))

        self.assertTrue(status["table_presente"])
        self.assertEqual(status["total"], 0)
        self.assertEqual(
            status["interrupteurs"],
            dict.fromkeys(agr.SWITCHES, False),
        )

    def test_messages_prepares_inchanges_apres_migration_et_echange_applique(self):
        base_previews = self.previews()

        run(AGREEMENTS, self.copy, "migrate", "--apply")
        self.assertEqual(self.previews(), base_previews)

        members = {
            r["name"]: r["id"] for r in sql(self.copy, "SELECT id, name FROM members WHERE active = 1")
        }

        self.assertGreaterEqual(len(members), 3)

        # Un échange appliqué (accords d'essai, sur la copie) puis révoqué : les
        # messages de volets changent le temps de l'échange et reviennent après.
        agreement = insert_agreement(
            self.copy, status="applied", ended_at=NOW, proposer_member_id=members["Bruno"],
            required_json=json.dumps([members["Chris"]]),
            payload_json=json.dumps({"moves": [{"day": "2026-12-16", "from": members["Bruno"],
                                                "to": members["Chris"]}],
                                     "counterparty": members["Chris"]}),
            targets_json='["shutters:2026-12-16"]', source_ref="d" * 32,
        )
        insert_override(self.copy, agreement, day="2026-12-16", member="Chris")

        out = run(AGREEMENTS, self.copy, "--today", TODAY, "--now", NOW, "revert", "--id", str(agreement))
        dry = json.loads(out)

        run(
            AGREEMENTS, self.copy, "--today", TODAY, "--now", NOW, "revert", "--id", str(agreement),
            "--apply", "--confirm", dry["confirm_token"], "--operation-key", "sim-rv-1",
            "--reason", "essai",
        )

        self.assertEqual(
            sql(self.copy, "SELECT status FROM hk_agreements WHERE id = ?", (agreement,))[0]["status"],
            "reverted",
        )
        self.assertEqual(self.previews(), base_previews)

    def test_base_reelle_sans_tables_d_accords_inchangee(self):
        # La vraie base n'a reçu aucune migration d'accords de ce test.
        before = guarded_content(REAL_DB)

        run(AGREEMENTS, self.copy, "migrate", "--apply")

        self.assertEqual(guarded_content(REAL_DB), before)


if __name__ == "__main__":
    unittest.main()
