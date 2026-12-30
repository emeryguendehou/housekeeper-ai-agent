#!/usr/bin/env python3
"""
Housekeeper — tests de la mémoire des décisions côté Python (phase 6c, F6) :
migration additive et idempotente, parité avec JavaScript (configuration,
états calculés, accords requis), revoke / restore / revert journalisés,
status sans texte privé, simulation multi-jours sur une copie de la vraie
base, aucun effet sur les messages préparés.

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_decisions_admin.py' -v

Toutes les écritures se font sur des bases temporaires ; la vraie base n'est
lue qu'en lecture seule (sqlite3 backup()), son empreinte est vérifiée avant et
après. Numéros fictifs. Aucun envoi WhatsApp.
"""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from datetime import date, timedelta
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
DECISIONS = ENGINE / "decisions_admin.py"
OBLIGATIONS = ENGINE / "obligations_admin.py"
NOTIFICATIONS = ENGINE / "notification_manager.py"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"
CASES = json.loads(
    (ROOT / "tests" / "fixtures" / "decisions_cases.json").read_text(encoding="utf-8")
)
SCHEMA_SQL = (ROOT / "tests" / "fixtures" / "decisions_schema.sql").read_text(encoding="utf-8")

for path in (ENGINE, ROOT / "tests"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import decisions_admin as dec  # noqa: E402
import obligation_rules as rules  # noqa: E402
from test_cleaning_rotation import switch_off  # noqa: E402

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

# Numéros fictifs.
ALEX = "33600000001@s.whatsapp.net"
BRUNO = "33600000002@s.whatsapp.net"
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


# Tables que les commandes de RealCopyTests peuvent écrire : leur contenu doit
# être le même dans la vraie base à la fin qu'au moment de la copie. La
# production écrit dans la vraie base pendant le test (messages, livraisons) :
# comparer les octets de tout le fichier donnait des échecs sans rapport.
GUARDED_TABLES = (
    "hk_decisions", "hk_decision_votes", "hk_decision_log",
    "ob_admin_ops", "ob_admin_changes",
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
        cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=180,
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


def insert_decision(db, **fields):
    """Insère une décision de test, directement en SQL (jamais sur la vraie base)."""
    row = {
        "kind": "exception", "subject": "dishwasher", "members_json": "[2]", "weekday": None,
        "summary": "essai", "valid_from": TODAY, "valid_to": TODAY, "visibility": "private",
        "owner_member_id": 2, "status": "active", "approval_mode": "none",
        "required_json": "[]", "expires_at": None, "revokes_id": None, "source": "private",
        "source_ref": None, "operation_key": None, "created_at": NOW, "updated_at": NOW,
        "ended_at": None, "ended_by_member_id": None,
    }
    row.update(fields)
    row.setdefault("decision_key", None)

    if row["decision_key"] is None:
        row["decision_key"] = f"dec:test{abs(hash(json.dumps(row, sort_keys=True, default=str)))}"

    columns = ", ".join(row)
    marks = ", ".join("?" for _ in row)
    conn = sqlite3.connect(db)

    try:
        conn.execute("PRAGMA foreign_keys=ON")
        cursor = conn.execute(
            f"INSERT INTO hk_decisions ({columns}) VALUES ({marks})", list(row.values())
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
        conn.executescript(f"""
            CREATE TABLE members (
                id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                whatsapp_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1);
            INSERT INTO members (id, name, whatsapp_id) VALUES
                (1, 'Alex', '{ALEX}'), (2, 'Bruno', '{BRUNO}'), (3, 'Chris', NULL);
        """)
        conn.commit()
        conn.close()
        run(OBLIGATIONS, self.db, "migrate", "--apply")

    def tearDown(self):
        self.tmp.cleanup()

    def dec(self, *args, expect_ok=True):
        out = run(DECISIONS, self.db, "--today", TODAY, "--now", NOW, *args, expect_ok=expect_ok)

        if expect_ok:
            return json.loads(out)

        return out.stderr + out.stdout

    def apply(self, *cmd, key=None, expect_ok=True):
        dry = self.dec(*cmd)
        extra = ["--operation-key", key] if key else []
        return self.dec(
            *cmd, "--apply", "--confirm", dry["confirm_token"], *extra, "--reason", "essai",
            expect_ok=expect_ok,
        )

    def sql(self, query, params=()):
        return sql(self.db, query, params)


class Migrated(Base):

    def setUp(self):
        super().setUp()
        self.dec("migrate", "--apply")


# ============================================================
# MIGRATION
# ============================================================

class MigrationTests(Base):

    def test_apercu_application_et_idempotence(self):
        dry = self.dec("migrate")

        self.assertTrue(dry["dry_run"])
        self.assertEqual(
            sorted(dry["tables_to_create"]),
            ["hk_decision_log", "hk_decision_votes", "hk_decisions"],
        )
        self.assertEqual(
            sorted(dry["indexes_to_create"]),
            sorted(n for n in dec.INDEXES),
        )
        self.assertEqual(dry["messages_sent"], 0)
        self.assertEqual(self.sql("SELECT name FROM sqlite_master WHERE name LIKE 'hk_decision%'"), [])

        applied = self.dec("migrate", "--apply")

        self.assertEqual(sorted(applied["created"]), sorted(dry["tables_to_create"]))

        before = fingerprint(self.db)
        again = self.dec("migrate", "--apply")

        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(again["indexes_to_create"], [])
        self.assertEqual(fingerprint(self.db), before)

    def test_additive_et_identique_au_fichier_de_reference(self):
        before = {
            (r["type"], r["name"]) for r in self.sql("SELECT type, name FROM sqlite_master")
        }

        self.dec("migrate", "--apply")

        after = {
            (r["type"], r["name"]) for r in self.sql("SELECT type, name FROM sqlite_master")
        }

        self.assertTrue(before <= after)

        # Le fichier de référence partagé avec JavaScript crée les mêmes objets.
        other = self.dir / "reference.sqlite"
        conn = sqlite3.connect(other)
        conn.executescript(
            "CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, whatsapp_id TEXT, active INTEGER);"
            "CREATE TABLE ob_admin_ops (operation_key TEXT PRIMARY KEY);"
        )
        conn.executescript(SCHEMA_SQL)
        reference = {
            r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE name LIKE 'hk_decision%'"
            )
        }
        conn.close()

        self.assertEqual(
            {n for _t, n in after if n.startswith("hk_decision")}, reference
        )

    def test_prealables_absents_refuses(self):
        bare = self.dir / "bare.sqlite"
        conn = sqlite3.connect(bare)
        conn.execute("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT)")
        conn.commit()
        conn.close()

        for flag in ([], ["--apply"]):
            result = run(DECISIONS, bare, "migrate", *flag, expect_ok=False)
            self.assertIn("ob_admin_ops", result.stderr)

        self.assertEqual(sql(bare, "SELECT name FROM sqlite_master WHERE name LIKE 'hk_decision%'"), [])

    def test_colonnes_ou_index_inattendus_refuses(self):
        self.sql(
            "CREATE TABLE hk_decision_votes (decision_id INTEGER, member_id INTEGER, extra TEXT)"
        )
        result = run(DECISIONS, self.db, "migrate", "--apply", expect_ok=False)

        self.assertNotEqual(result.stderr.strip(), "")
        # Rien d'autre n'a été créé.
        self.assertEqual(self.sql("SELECT name FROM sqlite_master WHERE name = 'hk_decisions'"), [])

    def test_index_different_refuse(self):
        self.dec("migrate", "--apply")
        self.sql("DROP INDEX hk_decisions_owner")
        self.sql("CREATE INDEX hk_decisions_owner ON hk_decisions(subject)")

        result = run(DECISIONS, self.db, "migrate", "--apply", expect_ok=False)

        self.assertIn("hk_decisions_owner", result.stderr)

    def test_contraintes_de_la_table(self):
        self.dec("migrate", "--apply")

        base = dict(
            kind="exception", valid_from="2026-12-14", valid_to="2026-12-15",
        )
        insert_decision(self.db, **base)

        bad = [
            dict(base, kind="rule", visibility="private"),            # règle privée
            dict(base, kind="rule", visibility="household", valid_to=None, approval_mode="none",
                 status="proposed"),                                  # proposée sans échéance
            dict(base, valid_to=None),                                # exception sans fin
            dict(base, valid_to="2026-12-13"),                        # fin avant début
            dict(base, approval_mode="others"),                       # accord sur une exception
            dict(base, status="expired"),                             # état calculé, pas stocké
            dict(base, subject="Bad Subject"),
            dict(base, summary=""),
            dict(base, summary="x" * 301),
            dict(base, source="admin"),                               # admin sans clé d'opération
        ]

        for index, fields in enumerate(bad):
            with self.assertRaises(sqlite3.IntegrityError, msg=str(fields)):
                insert_decision(self.db, decision_key=f"dec:bad{index}", **fields)

    def test_interrupteurs_valides_et_eteints_par_defaut(self):
        for name in ("decisions.notes", "decisions.rules"):
            self.assertIn(name, rules.GLOBAL_SWITCHES)

        self.assertIn("decisions.notes", rules.switch_names(rules.load_config()))
        self.assertIn("decisions.rules", rules.switch_names(rules.load_config()))

        self.dec("migrate", "--apply")
        self.assertEqual(self.sql("SELECT name FROM ob_switches WHERE name LIKE 'decisions%'"), [])
        self.assertEqual(
            self.dec("status")["interrupteurs"],
            {"decisions.notes": False, "decisions.rules": False},
        )

        for name in ("decisions.notes", "decisions.rules"):
            dry = json.loads(run(OBLIGATIONS, self.db, "switch", "--name", name, "--on"))

            self.assertTrue(dry["dry_run"])
            self.assertEqual(dry["preview"]["apres"], "allumé")

        self.assertEqual(self.sql("SELECT name FROM ob_switches WHERE name LIKE 'decisions%'"), [])


# ============================================================
# PARITÉ AVEC JAVASCRIPT
# ============================================================

class ParityTests(unittest.TestCase):

    def test_validation_de_la_configuration(self):
        for item in CASES["config"]:
            try:
                dec.validate_config(item["config"])
                ok = True
            except dec.DecisionsConfigError:
                ok = False

            self.assertEqual(ok, item["ok"], item["label"])

    def test_etats_calcules(self):
        self.assertGreaterEqual(len(CASES["states"]), 15)

        for item in CASES["states"]:
            self.assertEqual(
                dec.effective_state(item["row"], item["today"], item["now"]),
                item["expected"], item["label"],
            )

    def test_accords_requis(self):
        self.assertGreater(len(CASES["approvers"]), 100)

        for item in CASES["approvers"]:
            self.assertEqual(
                dec.required_approvers(
                    item["mode"], item["declarer"], item["designated"],
                    item["members"], item["admin"],
                ),
                item["expected"], item["label"],
            )

    def test_la_configuration_du_depot_est_valide(self):
        config, rules_ok = dec.config_or_default()

        self.assertTrue(rules_ok)
        self.assertEqual(config["rule_approval"], "others")
        self.assertEqual(config["rule_channel"], "group")
        self.assertEqual(config["proposal_expiry_hours"], 72)
        self.assertEqual(config["exception_max_days"], 31)
        self.assertEqual(config["effects"], [])

    def test_fichier_invalide_ou_absent_ferme_les_regles(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text(json.dumps({"rule_approval": "majority"}), encoding="utf-8")

            config, ok = dec.config_or_default(bad)
            self.assertFalse(ok)
            self.assertEqual(config, dict(dec.DEFAULTS))

            config, ok = dec.config_or_default(Path(tmp) / "absent.json")
            self.assertFalse(ok)


# ============================================================
# REVOKE, RESTORE, REVERT
# ============================================================

class AdminOperationsTests(Migrated):

    def setUp(self):
        super().setUp()
        self.exc = insert_decision(self.db, summary="SECRET_BRUNO rendez-vous")
        self.shared = insert_decision(
            self.db, subject="bins", visibility="household", summary="Poubelles ensemble",
            source="group",
        )

    def status_of(self, decision_id):
        return self.sql("SELECT status FROM hk_decisions WHERE id = ?", (decision_id,))[0]["status"]

    def events(self, decision_id):
        return [
            r["event"] for r in self.sql(
                "SELECT event FROM hk_decision_log WHERE decision_id = ? ORDER BY id",
                (decision_id,),
            )
        ]

    def test_revoke_apercu_puis_application_puis_rejeu(self):
        before = fingerprint(self.db)
        dry = self.dec("revoke", "--id", str(self.exc))

        self.assertTrue(dry["dry_run"])
        self.assertEqual(self.status_of(self.exc), "active")
        self.assertEqual(fingerprint(self.db), before)
        self.assertNotIn("SECRET_BRUNO", json.dumps(dry, ensure_ascii=False))

        done = self.apply("revoke", "--id", str(self.exc), key="rev-1")

        self.assertEqual(self.status_of(self.exc), "revoked")
        self.assertEqual(done["messages_sent"], 0)
        self.assertEqual(self.events(self.exc), ["revoked"])
        self.assertEqual(
            self.sql("SELECT kind FROM ob_admin_ops WHERE operation_key = 'rev-1'")[0]["kind"],
            "decision_revoke",
        )

        # Une décision déjà terminée ne se révoque pas une seconde fois :
        # aucune seconde écriture, même avec la même clé d'opération.
        snapshot = fingerprint(self.db)
        result = self.dec("revoke", "--id", str(self.exc), expect_ok=False)

        self.assertIn("déjà terminée", result)
        self.assertEqual(fingerprint(self.db), snapshot)

    def test_jeton_perime_refuse(self):
        dry = self.dec("revoke", "--id", str(self.exc))
        self.sql("UPDATE hk_decisions SET updated_at = '2026-12-14T10:30:00.000Z' WHERE id = ?", (self.exc,))

        result = self.dec(
            "revoke", "--id", str(self.exc), "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "stale-1", "--reason", "essai", expect_ok=False,
        )

        self.assertTrue(result)
        self.assertEqual(self.status_of(self.exc), "active")
        self.assertEqual(self.sql("SELECT * FROM ob_admin_ops WHERE operation_key = 'stale-1'"), [])

    def test_revoke_introuvable_ou_confirmation_manquante(self):
        self.dec("revoke", "--id", "999", expect_ok=False)
        self.dec("revoke", "--id", str(self.exc), "--apply", expect_ok=False)
        self.assertEqual(self.status_of(self.exc), "active")

    def test_revoke_une_proposition_la_retire_puis_restore_la_remet_en_attente(self):
        rule = insert_decision(
            self.db, kind="rule", subject="bins", visibility="household", weekday=0,
            valid_to=None, status="proposed", approval_mode="others", required_json="[1,2]",
            expires_at="2026-12-17T10:00:00.000Z", owner_member_id=3, source="group",
            summary="règle d'essai",
        )

        self.apply("revoke", "--id", str(rule), key="rev-rule")
        self.assertEqual(self.status_of(rule), "withdrawn")
        self.assertEqual(self.events(rule), ["withdrawn"])

        self.apply("restore", "--id", str(rule), key="res-rule")
        row = self.sql("SELECT status, expires_at FROM hk_decisions WHERE id = ?", (rule,))[0]

        self.assertEqual(row["status"], "proposed")
        self.assertEqual(row["expires_at"], "2026-12-17T10:00:00.000Z")
        self.assertEqual(self.events(rule), ["withdrawn", "restored"])

    def test_restore_une_exception_revoquee(self):
        self.apply("revoke", "--id", str(self.exc), key="rev-2")
        self.apply("restore", "--id", str(self.exc), key="res-2")

        row = self.sql(
            "SELECT status, ended_at, ended_by_member_id FROM hk_decisions WHERE id = ?",
            (self.exc,),
        )[0]

        self.assertEqual(row, {"status": "active", "ended_at": None, "ended_by_member_id": None})
        self.assertEqual(self.events(self.exc), ["revoked", "restored"])
        self.assertEqual(
            self.sql("SELECT kind FROM ob_admin_ops WHERE operation_key = 'res-2'")[0]["kind"],
            "decision_restore",
        )

        # Rétablir une décision déjà en vigueur est refusé.
        self.dec("restore", "--id", str(self.exc), expect_ok=False)

    def test_restore_refuse_si_la_date_de_fin_est_passee(self):
        old = insert_decision(
            self.db, subject="bins", valid_from="2026-12-01", valid_to="2026-12-05",
            status="revoked", ended_at=NOW,
        )

        result = self.dec("restore", "--id", str(old), expect_ok=False)

        self.assertIn("date de fin", result)
        self.assertEqual(self.status_of(old), "revoked")

    def test_revert_annule_un_revoke_et_ajoute_au_journal(self):
        self.apply("revoke", "--id", str(self.exc), key="rev-3")

        done = self.apply("revert", "--operation-key", "rev-3")

        self.assertEqual(self.status_of(self.exc), "active")
        self.assertEqual(self.events(self.exc), ["revoked", "restored"])
        self.assertEqual(done["messages_sent"], 0)
        self.assertEqual(
            self.sql("SELECT reverted_by FROM ob_admin_ops WHERE operation_key = 'rev-3'")[0]["reverted_by"],
            "revert:rev-3",
        )

        # Le journal de l'opération ne contient jamais le texte.
        changes = self.sql(
            "SELECT before_json, after_json FROM ob_admin_changes WHERE operation_key = 'rev-3'"
        )
        dumped = json.dumps(changes, ensure_ascii=False)

        self.assertNotIn("SECRET_BRUNO", dumped)
        self.assertEqual(
            sorted(json.loads(changes[0]["after_json"])),
            ["ended_at", "ended_by_member_id", "expires_at", "id", "status", "updated_at"],
        )

        # Une seconde annulation ne réécrit rien (même clé de revert).
        snapshot = fingerprint(self.db)
        again = self.dec("revert", "--operation-key", "rev-3")

        self.assertTrue(again["already_applied"])
        self.assertEqual(fingerprint(self.db), snapshot)

    def test_revert_refuse_si_l_etat_a_evolue(self):
        self.apply("revoke", "--id", str(self.exc), key="rev-4")
        self.apply("restore", "--id", str(self.exc), key="res-4")

        result = self.dec("revert", "--operation-key", "rev-4", expect_ok=False)

        self.assertIn("a évolué", result)
        self.assertEqual(self.status_of(self.exc), "active")

    def test_revert_refuse_une_operation_inconnue_et_une_annulation(self):
        self.dec("revert", "--operation-key", "n-existe-pas", expect_ok=False)

        self.apply("revoke", "--id", str(self.exc), key="rev-5")
        self.apply("revert", "--operation-key", "rev-5")

        result = self.dec("revert", "--operation-key", "revert:rev-5", expect_ok=False)
        self.assertIn("ne s'annule pas", result)

    def test_revert_refuse_si_une_regle_la_contredit_entre_temps(self):
        rule_args = dict(
            kind="rule", subject="bins", visibility="household", weekday=0, valid_to=None,
            approval_mode="others", required_json="[2,3]", owner_member_id=1, source="group",
        )
        first = insert_decision(self.db, summary="première", **rule_args)

        self.apply("revoke", "--id", str(first), key="rev-conflict")
        insert_decision(self.db, summary="seconde", **rule_args)

        result = self.dec("revert", "--operation-key", "rev-conflict", expect_ok=False)

        self.assertIn("contredit", result)
        self.assertEqual(self.status_of(first), "revoked")

    def test_obligations_admin_refuse_une_operation_de_decisions(self):
        self.apply("revoke", "--id", str(self.exc), key="rev-6")

        result = run(OBLIGATIONS, self.db, "revert", "--operation-key", "rev-6", expect_ok=False)

        self.assertIn("Journal inattendu", result.stderr + result.stdout)
        self.assertEqual(self.status_of(self.exc), "revoked")

    def test_aucun_texte_ni_numero_dans_les_tables_de_journal(self):
        self.apply("revoke", "--id", str(self.exc), key="rev-7")
        self.apply("restore", "--id", str(self.exc), key="res-7")

        dumped = json.dumps(
            self.sql("SELECT * FROM hk_decision_log")
            + self.sql("SELECT * FROM hk_decision_votes")
            + self.sql("SELECT * FROM ob_admin_changes WHERE table_name = 'hk_decisions'"),
            ensure_ascii=False,
        )

        self.assertNotIn("SECRET_BRUNO", dumped)
        self.assertNotIn("33600000", dumped)
        self.assertNotIn("whatsapp", dumped)
        self.assertEqual(
            [c["name"] for c in self.sql("PRAGMA table_info(hk_decision_log)")],
            ["id", "decision_id", "event", "actor_member_id", "source", "source_ref",
             "operation_key", "happened_at"],
        )


# ============================================================
# STATUS
# ============================================================

class StatusTests(Migrated):

    def test_table_absente(self):
        bare = self.dir / "other.sqlite"
        conn = sqlite3.connect(bare)
        conn.executescript(
            "CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT);"
        )
        conn.close()

        status = json.loads(run(DECISIONS, bare, "status"))

        self.assertFalse(status["table_presente"])
        self.assertIn("migrate --apply", status["message"])

    def test_sans_texte_prive_et_sans_numero(self):
        insert_decision(self.db, summary="SECRET_BRUNO rendez-vous")
        insert_decision(
            self.db, subject="bins", visibility="household", summary="Poubelles ensemble",
        )
        insert_decision(
            self.db, subject="laundry", visibility="household", kind="rule", weekday=2,
            valid_to=None, status="proposed", approval_mode="others", required_json="[1,2]",
            expires_at="2026-12-17T10:00:00.000Z", owner_member_id=3, source="group",
            summary="Linge le mercredi",
        )
        status = self.dec("status")
        dumped = json.dumps(status, ensure_ascii=False)

        self.assertNotIn("SECRET_BRUNO", dumped)
        self.assertIn("Poubelles ensemble", dumped)
        self.assertNotIn("33600000", dumped)
        self.assertEqual(status["total"], 3)
        self.assertEqual(status["par_etat"], {"in_force": 2, "pending": 1})
        self.assertEqual(status["propositions_en_attente"][0]["accords_manquants"], ["Alex", "Bruno"])
        self.assertEqual(status["messages_sent"], 0)

    def test_regle_en_vigueur_signalee_sans_effet_automatique(self):
        insert_decision(
            self.db, kind="rule", subject="bins", visibility="household", weekday=0,
            valid_to=None, approval_mode="others", required_json="[2,3]", owner_member_id=1,
            source="group",
        )

        status = self.dec("status")

        self.assertEqual(len(status["regles_en_vigueur_sans_effet_automatique"]), 1)
        self.assertEqual(status["configuration"]["rule_approval"], "others")

    def test_status_ne_modifie_rien(self):
        insert_decision(self.db)
        before = fingerprint(self.db)

        self.dec("status")

        self.assertEqual(fingerprint(self.db), before)


# ============================================================
# SIMULATION SUR UNE COPIE DE LA VRAIE BASE
# ============================================================

class RealCopyTests(unittest.TestCase):

    def setUp(self):
        if not REAL_DB.exists():
            self.skipTest("base réelle absente")

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.copy = self.dir / "copy.sqlite"
        src = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
        dst = sqlite3.connect(self.copy)

        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()

        # Si decisions.notes et decisions.rules sont allumés et que des
        # décisions existent : la copie est remise à l'état « éteint, aucune
        # décision » pour que le test ne dépende pas de l'état du jour (la copie
        # seule est modifiée).
        switch_off(self.copy, ("decisions.notes", "decisions.rules"))
        forced = sqlite3.connect(self.copy)

        try:
            for table in ("hk_decision_log", "hk_decision_votes", "hk_decisions"):
                if forced.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                    (table,),
                ).fetchone():
                    forced.execute(f"DELETE FROM {table}")

            forced.commit()
        finally:
            forced.close()

        self.guard_before = guarded_content(REAL_DB)

    def tearDown(self):
        self.tmp.cleanup()
        self.assertEqual(
            self.guard_before, guarded_content(REAL_DB),
            "Les tables des décisions de la vraie base ont changé pendant le test",
        )

    def previews(self, day="2026-12-13", days=14):
        return (
            run(OBLIGATIONS, self.copy, "preview-obligation-messages", "--on", day,
                "--days", str(days), "--json"),
            run(NOTIFICATIONS, self.copy, "preview-messages", "--on", day, "--days", str(days)),
        )

    def member_ids(self):
        rows = sql(self.copy, "SELECT id FROM members WHERE active = 1 ORDER BY id")
        self.assertGreaterEqual(len(rows), 3)
        return [r["id"] for r in rows[:3]]

    def test_migration_rejeu_et_empreinte_de_la_vraie_base(self):
        run(DECISIONS, self.copy, "migrate", "--apply")
        again = json.loads(run(DECISIONS, self.copy, "migrate", "--apply"))

        self.assertEqual(again["message"], "Migration déjà appliquée.")

        status = json.loads(run(DECISIONS, self.copy, "status"))

        self.assertTrue(status["table_presente"])
        self.assertEqual(status["total"], 0)
        self.assertEqual(status["interrupteurs"], {"decisions.notes": False, "decisions.rules": False})

    def test_simulation_sur_60_jours_etats_et_messages_inchanges(self):
        run(DECISIONS, self.copy, "migrate", "--apply")

        base_previews = self.previews()
        ids = self.member_ids()
        alex, bruno, chris = ids
        start = date(2026, 12, 13)

        def at(offset):
            return (start + timedelta(days=offset)).isoformat()

        created = "2026-12-13T09:00:00.000Z"
        plan = {
            "exception_courte": insert_decision(
                self.copy, subject="dishwasher", members_json=f"[{bruno}]", owner_member_id=bruno,
                valid_from=at(0), valid_to=at(6), created_at=created, updated_at=created,
                summary="SECRET exception courte",
            ),
            "exception_a_venir": insert_decision(
                self.copy, subject="bins", members_json=f"[{chris}]", owner_member_id=chris,
                valid_from=at(20), valid_to=at(30), visibility="household", source="group",
                created_at=created, updated_at=created, summary="exception a venir",
            ),
            "proposition_qui_expire": insert_decision(
                self.copy, kind="rule", subject="bins", members_json=f"[{bruno}]",
                weekday=0, valid_from=at(1), valid_to=None, visibility="household",
                owner_member_id=chris, status="proposed", approval_mode="others",
                required_json=json.dumps([alex, bruno]),
                expires_at="2026-12-16T09:00:00.000Z", source="group",
                created_at=created, updated_at=created, summary="proposition qui expire",
            ),
            "regle_en_vigueur": insert_decision(
                self.copy, kind="rule", subject="dishwasher", members_json=f"[{alex}]",
                weekday=2, valid_from=at(0), valid_to=None, visibility="household",
                owner_member_id=bruno, approval_mode="others",
                required_json=json.dumps([alex, chris]), source="group",
                created_at=created, updated_at=created, summary="règle en vigueur",
            ),
            "regle_retiree_le_jour_10": insert_decision(
                self.copy, kind="rule", subject="laundry", members_json=f"[{chris}]",
                weekday=4, valid_from=at(0), valid_to=None, visibility="household",
                owner_member_id=alex, approval_mode="others",
                required_json=json.dumps([bruno, chris]), source="group",
                created_at=created, updated_at=created, summary="règle retirée",
            ),
            "engagement": insert_decision(
                self.copy, kind="commitment", subject="general", members_json=f"[{chris}]",
                owner_member_id=chris, valid_from=at(2), valid_to=at(2), created_at=created,
                updated_at=created, summary="engagement ponctuel",
            ),
        }

        for day_offset in range(0, 61):
            today = at(day_offset)
            now = f"{today}T10:00:00.000Z"

            if day_offset == 10:
                dry = json.loads(run(
                    DECISIONS, self.copy, "--today", today, "--now", now, "revoke", "--id",
                    str(plan["regle_retiree_le_jour_10"]),
                ))
                run(
                    DECISIONS, self.copy, "--today", today, "--now", now, "revoke", "--id",
                    str(plan["regle_retiree_le_jour_10"]), "--apply", "--confirm",
                    dry["confirm_token"], "--operation-key", "sim-revoke-10", "--reason", "simulation",
                )

            status = json.loads(run(DECISIONS, self.copy, "--today", today, "--now", now, "status"))
            states = {entry["id"]: entry["etat"] for entry in status["decisions"]}

            expected = {
                plan["exception_courte"]: "in_force" if day_offset <= 6 else "ended",
                plan["exception_a_venir"]:
                    "upcoming" if day_offset < 20 else ("in_force" if day_offset <= 30 else "ended"),
                plan["proposition_qui_expire"]: "pending" if day_offset <= 2 else "expired",
                plan["regle_en_vigueur"]: "in_force",
                plan["regle_retiree_le_jour_10"]: "in_force" if day_offset < 10 else "revoked",
                plan["engagement"]: "upcoming" if day_offset < 2 else ("in_force" if day_offset == 2 else "ended"),
            }

            self.assertEqual(states, expected, f"jour {today}")
            self.assertNotIn("SECRET exception", json.dumps(status, ensure_ascii=False))

        # Un jour de plus, la règle retirée reste retirée ; le journal l'a consigné une fois.
        events = sql(
            self.copy,
            "SELECT event FROM hk_decision_log WHERE decision_id = ?",
            (plan["regle_retiree_le_jour_10"],),
        )
        self.assertEqual([e["event"] for e in events], ["revoked"])

        # Les messages préparés sont strictement identiques avec ou sans décisions.
        self.assertEqual(self.previews(), base_previews)

    def test_grand_menage_et_cycles_inchanges_avec_des_decisions(self):
        run(DECISIONS, self.copy, "migrate", "--apply")

        def cycles():
            return json.dumps([
                sql(self.copy, "SELECT * FROM " + table + " ORDER BY 1")
                for table in ("tasks", "members")
                if sql(self.copy, "SELECT name FROM sqlite_master WHERE name = ?", (table,))
            ], ensure_ascii=False, default=str)

        days = ("2026-12-13", "2026-12-27", "2027-01-10")
        before = cycles()
        previews = {day: self.previews(day, 14) for day in days}

        for offset in (0, 14, 28):
            for _ in range(2):
                insert_decision(
                    self.copy, decision_key=f"dec:cycle{offset}{_}",
                    subject="general", summary=f"note du cycle {offset}",
                    valid_from=(date(2026, 12, 13) + timedelta(days=offset)).isoformat(),
                    valid_to=(date(2026, 12, 13) + timedelta(days=offset + 1)).isoformat(),
                )

        self.assertEqual(cycles(), before)

        # Cycles du grand ménage 13/12, 27/12, 10/01 : messages préparés inchangés.
        for day in days:
            self.assertEqual(self.previews(day, 14), previews[day], day)


if __name__ == "__main__":
    unittest.main()
