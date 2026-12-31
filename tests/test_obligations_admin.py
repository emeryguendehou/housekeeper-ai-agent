#!/usr/bin/env python3
"""
Housekeeper — tests de obligations_admin.py (phase 6, E1).

unittest uniquement (Python 3.10+). Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -v

Toutes les écritures se font sur des bases temporaires. La vraie base
n'est lue qu'en lecture seule, par sqlite3 backup() vers un répertoire
temporaire ; son empreinte est vérifiée avant et après.
Aucun envoi WhatsApp.
"""

import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
ADMIN = ENGINE / "obligations_admin.py"
REAL_DB = ROOT / "data" / "housekeeper.sqlite"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligation_rules as rules  # noqa: E402
import obligations_admin as admin  # noqa: E402


ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")

OB_TABLES = set(admin.SCHEMA)
OB_INDEXES = set(admin.INDEXES)
CONFIG = rules.load_config()
ORDER = CONFIG["order"]


# ============================================================
# OUTILS
# ============================================================

def fingerprint(path):
    """Octets de la base et de son WAL non vide (le -shm est ignoré)."""

    h = hashlib.sha256()
    h.update(Path(path).read_bytes())

    wal = Path(str(path) + "-wal")

    if wal.exists() and wal.stat().st_size > 0:
        h.update(b"-wal")
        h.update(wal.read_bytes())

    return h.hexdigest()


def new_db(directory):
    path = Path(directory) / "test.sqlite"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE members (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            active INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO members (id, name) VALUES
            (1, 'Alex'), (2, 'Bruno'), (3, 'Chris');
    """)
    conn.commit()
    conn.close()
    return path


def snapshot_real_db(directory):
    dest = Path(directory) / "snapshot.sqlite"
    src = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)
    dst = sqlite3.connect(dest)

    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    return dest


class Base(unittest.TestCase):

    migrate = True

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = new_db(self.dir)

        if self.migrate:
            self.j("migrate", "--apply")

    def tearDown(self):
        self.tmp.cleanup()

    def run_admin(self, *args, db=None):
        return subprocess.run(
            [sys.executable, "-B", str(ADMIN), "--db", str(db or self.db), *args],
            cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
        )

    def j(self, *args, db=None):
        result = self.run_admin(*args, db=db)
        self.assertEqual(
            result.returncode, 0, msg=result.stderr + result.stdout
        )
        return json.loads(result.stdout)

    def refused(self, *args, fragment=None, db=None):
        result = self.run_admin(*args, db=db)
        self.assertNotEqual(result.returncode, 0, msg=result.stdout)

        if fragment is not None:
            self.assertIn(fragment, result.stderr + result.stdout)

        return result

    def apply(self, *cmd, key=None, reason="essai"):
        dry = self.j(*cmd)
        args = [*cmd, "--apply", "--confirm", dry["confirm_token"],
                "--reason", reason]

        if key:
            args += ["--operation-key", key]

        return self.j(*args)

    def sql(self, query, params=()):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")

        try:
            rows = [dict(r) for r in conn.execute(query, params)]
            conn.commit()
            return rows
        finally:
            conn.close()

    def status(self, day="2026-12-14"):
        return self.j("status", "--on", day)

    def seed(self, key="seed-2026-12-09"):
        return self.apply("seed", key=key, reason="Amorçage des tours")

    def add_done(self, obligation, who, day, ref=None):
        ref = ref or f"{obligation}-{who}-{day}"
        self.sql(
            """
            INSERT INTO ob_events (
                event_key, obligation, action, day, performed_by,
                declared_by, source, source_ref, created_at
            )
            VALUES (?, ?, 'done', ?, ?, ?, 'private', ?, '2026-12-10T10:00:00+01:00')
            """,
            (f"done:{obligation}:{ref}", obligation, day, who, who, ref),
        )

    def event_id(self, key):
        return self.sql(
            "SELECT id FROM ob_events WHERE event_key = ?", (key,)
        )[0]["id"]


# ============================================================
# MIGRATE
# ============================================================

class MigrateTests(Base):

    migrate = False

    def objects(self):
        return {
            r["name"] for r in self.sql(
                "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"
            )
        }

    def test_dry_run_n_ecrit_rien(self):
        before = fingerprint(self.db)
        result = self.j("migrate")
        self.assertTrue(result["dry_run"])
        self.assertEqual(set(result["tables_to_create"]), OB_TABLES)
        self.assertEqual(set(result["indexes_to_create"]), OB_INDEXES)
        self.assertEqual(result["messages_sent"], 0)
        self.assertEqual(fingerprint(self.db), before)

    def test_apply_cree_exactement_les_tables_additives(self):
        before = self.objects()
        members = self.sql("SELECT * FROM members")
        self.j("migrate", "--apply")
        added = self.objects() - before

        self.assertEqual(added, OB_TABLES | OB_INDEXES)
        self.assertEqual(self.sql("SELECT * FROM members"), members)

        for table, columns in admin.EXPECTED_COLUMNS.items():
            names = [r["name"] for r in self.sql(f"PRAGMA table_info({table})")]
            self.assertEqual(names, columns)

    def test_idempotent(self):
        self.j("migrate", "--apply")
        before = fingerprint(self.db)
        again = self.j("migrate", "--apply")
        self.assertEqual(again["message"], "Migration déjà appliquée.")
        self.assertEqual(again["tables_to_create"], [])
        self.assertEqual(fingerprint(self.db), before)

    def test_refuse_un_schema_incoherent(self):
        self.sql("CREATE TABLE ob_switches (name TEXT, enabled INTEGER)")
        before = fingerprint(self.db)
        self.refused("migrate", "--apply", fragment="schéma inattendu")
        self.assertEqual(fingerprint(self.db), before)
        self.assertNotIn("ob_events", self.objects())
        self.refused("migrate", fragment="schéma inattendu")
        self.refused("status", fragment="schéma inattendu")

    def test_refuse_un_index_different(self):
        self.j("migrate", "--apply")
        self.sql("DROP INDEX ob_cal_override_active")
        self.sql(
            "CREATE INDEX ob_cal_override_active "
            "ON ob_calendar_overrides(obligation, day)"
        )
        before = fingerprint(self.db)
        self.refused("migrate", "--apply", fragment="définition inattendue")
        self.refused("status", fragment="définition inattendue")
        self.assertEqual(fingerprint(self.db), before)

    def test_index_manquant_recree(self):
        self.j("migrate", "--apply")
        self.sql("DROP INDEX ob_events_lookup")
        self.refused("status", fragment="Index absent")
        dry = self.j("migrate")
        self.assertEqual(dry["indexes_to_create"], ["ob_events_lookup"])
        self.assertEqual(dry["tables_to_create"], [])
        self.j("migrate", "--apply")
        self.assertIn("ob_events_lookup", self.objects())
        self.status()

    def test_contraintes_du_plan(self):
        self.j("migrate", "--apply")
        self.sql(
            "INSERT INTO ob_admin_ops VALUES "
            "('k', 'seed', '{}', 'r', 't', '2026-12-09T00:00:00+01:00', NULL)"
        )
        base = (
            "INSERT INTO ob_events (event_key, obligation, action, day, "
            "performed_by, declared_by, source, operation_key, created_at) "
            "VALUES (?, ?, ?, ?, ?, 'x', ?, ?, 'now')"
        )
        good = ("e1", "bins", "done", "2026-12-09", "Alex", "seed", "k")
        self.sql(base, good)

        bad = [
            ("e2", "bins", "other", "2026-12-09", "Alex", "seed", "k"),
            ("e3", "bins", "done", "09/12/2026", "Alex", "seed", "k"),
            ("e4", "bins", "done", "2026-12-09", None, "seed", "k"),
            ("e5", "bins", "need", "2026-12-09", "Alex", "seed", "k"),
            ("e6", "bins", "done", "2026-12-09", "Alex", "seed", None),
            ("e7", "bins", "done", "2026-12-09", "Alex", "private", "k"),
            ("e8", "Bins", "done", "2026-12-09", "Alex", "seed", "k"),
            ("e1", "bins", "done", "2026-12-09", "Alex", "seed", "k"),
            ("e9", "bins", "done", "2026-12-09", "Alex", "seed", "inconnue"),
        ]

        for row in bad:
            with self.subTest(row=row):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.sql(base, row)

        for sql in (
            "INSERT INTO ob_switches VALUES ('Bins.tools', 1, 'k', 'now')",
            "INSERT INTO ob_switches VALUES ('bins.tools', 2, 'k', 'now')",
            "INSERT INTO ob_admin_ops VALUES ('k2', 'Seed', '{}', 'r', 't', 'n', NULL)",
            "INSERT INTO ob_admin_ops VALUES ('k3', 'seed', '{}', '', 't', 'n', NULL)",
            "INSERT INTO ob_event_voids VALUES (999, 'x', 'admin', NULL, NULL, 'now')",
            "INSERT INTO ob_event_voids VALUES (1, 'x', 'autre', NULL, NULL, 'now')",
            "INSERT INTO ob_calendar_overrides (obligation, day, member, origin, "
            "created_at) VALUES ('shutters', '2026-12-15', 'Bruno', 'autre', 'now')",
        ):
            with self.subTest(sql=sql):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.sql(sql)

        # Un seul remplacement actif par jour, mais plusieurs révoqués.
        add = (
            "INSERT INTO ob_calendar_overrides (obligation, day, member, "
            "origin, created_at, revoked_at) VALUES "
            "('shutters', '2026-12-15', ?, 'admin', 'now', ?)"
        )
        self.sql(add, ("Bruno", None))
        self.sql(add, ("Chris", "revoked"))
        self.sql(add, ("Alex", "revoked"))

        with self.assertRaises(sqlite3.IntegrityError):
            self.sql(add, ("Chris", None))


# ============================================================
# STATUS
# ============================================================

class StatusTests(Base):

    migrate = False

    def test_tables_absentes_sans_rien_ecrire(self):
        before = fingerprint(self.db)
        result = self.j("status", "--on", "2026-12-14")
        # status ne vérifie que les tables de l'étape E1 : il reste utilisable
        # sur une base migrée avant l'étape E3.
        self.assertEqual(set(result["tables_absentes"]), set(admin.CORE_TABLES))
        self.assertIn("tables d'obligations absentes".lower(), result["message"].lower())
        self.assertIn("migrate", result["message"])
        self.assertEqual(result["messages_sent"], 0)
        self.assertEqual(fingerprint(self.db), before)

    def test_base_vide_apres_migrate(self):
        self.j("migrate", "--apply")
        before = fingerprint(self.db)
        result = self.status()
        self.assertEqual(
            result["resume"],
            [
                "volets Chris",
                "poubelles Alex",
                "lave-vaisselle Alex",
                "aspirateur d'entretien Alex",
                "textiles Bruno",
            ],
        )
        self.assertEqual(result["seuil_retard"], 3)
        self.assertTrue(all(v is False for v in result["interrupteurs"].values()))
        self.assertEqual(fingerprint(self.db), before)

    def test_jour_invalide_et_defaut(self):
        self.j("migrate", "--apply")
        self.refused("status", "--on", "14/12/2026", fragment="Jour invalide")
        today = self.j("status")
        self.assertRegex(today["on"], r"^\d{4}-\d{2}-\d{2}$")

    def test_base_introuvable(self):
        self.refused(
            "status", db=self.dir / "absente.sqlite", fragment="introuvable"
        )
        self.assertFalse((self.dir / "absente.sqlite").exists())


# ============================================================
# SEED
# ============================================================

class SeedTests(Base):

    def seed_file(self, mutate, name="seed.json"):
        data = json.loads(
            (ROOT / "config" / "obligations_seed.json").read_text(encoding="utf-8")
        )
        mutate(data)
        path = self.dir / name
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def test_dry_run_n_ecrit_rien(self):
        before = fingerprint(self.db)
        result = self.j("seed")
        self.assertTrue(result["dry_run"])
        self.assertEqual(len(result["preview"]["events_to_insert"]), 10)
        self.assertTrue(result["preview"]["controle_ok"])
        self.assertEqual(result["preview"]["controle"]["bins"]["obtenu"]["prochain"], "Bruno")
        self.assertEqual(
            result["preview"]["controle"]["dishwasher"]["obtenu"]["prochain"], "Alex"
        )
        self.assertRegex(result["confirm_token"], r"^[0-9a-f]{64}$")
        self.assertEqual(fingerprint(self.db), before)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 0)

    def test_apply_exige_confirm_cle_et_motif(self):
        dry = self.j("seed")
        token = dry["confirm_token"]
        before = fingerprint(self.db)

        self.refused("seed", "--apply", fragment="--confirm")
        self.refused("seed", "--apply", "--confirm", token, fragment="--operation-key")
        self.refused(
            "seed", "--apply", "--confirm", token, "--operation-key", "k",
            fragment="--reason",
        )
        self.refused(
            "seed", "--apply", "--confirm", token, "--operation-key", "k",
            "--reason", "  ", fragment="--reason",
        )
        self.assertEqual(fingerprint(self.db), before)

    def test_jeton_errone_refuse(self):
        before = fingerprint(self.db)
        self.refused(
            "seed", "--apply", "--confirm", "0" * 64, "--operation-key", "k",
            "--reason", "essai", fragment="Jeton de confirmation différent",
        )
        self.assertEqual(fingerprint(self.db), before)

    def test_jeton_perime_refuse(self):
        dry = self.j("seed")
        # L'état change entre le dry-run et l'apply : un signalement arrive.
        self.sql(
            """
            INSERT INTO ob_events (
                event_key, obligation, action, day, performed_by,
                declared_by, source, source_ref, created_at
            )
            VALUES ('need:bins:r1', 'bins', 'need', '2026-12-09', NULL,
                    'Bruno', 'private', 'r1', '2026-12-09T21:00:00+01:00')
            """
        )
        before = fingerprint(self.db)
        self.refused(
            "seed", "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "seed-1", "--reason", "essai",
            fragment="Jeton de confirmation différent",
        )
        self.assertEqual(fingerprint(self.db), before)
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM ob_admin_ops")[0]["n"], 0
        )

        # Un nouveau dry-run donne un nouveau jeton, accepté.
        result = self.seed("seed-1")
        self.assertEqual(result["changes_logged"], 10)

    def test_apply_ecrit_les_dix_passages(self):
        result = self.seed()
        self.assertEqual(result["changes_logged"], 10)
        self.assertEqual(result["messages_sent"], 0)

        rows = self.sql("SELECT * FROM ob_events ORDER BY id")
        self.assertEqual(len(rows), 10)
        self.assertTrue(all(r["source"] == "seed" for r in rows))
        self.assertTrue(all(r["action"] == "done" for r in rows))
        self.assertTrue(all(r["operation_key"] == "seed-2026-12-09" for r in rows))
        self.assertEqual(
            [r["event_key"] for r in rows][:3],
            [
                "seed:bins:2026-11-29:Alex",
                "seed:dishwasher:2026-11-29:Alex",
                "seed:bins:2026-12-01:Bruno",
            ],
        )

        bins = [r for r in rows if r["obligation"] == "bins"]
        self.assertEqual(
            [(r["day"], r["performed_by"]) for r in bins],
            [("2026-11-29", "Alex"), ("2026-12-01", "Bruno"),
             ("2026-12-04", "Chris"), ("2026-12-08", "Alex")],
        )
        dish = [r for r in rows if r["obligation"] == "dishwasher"]
        self.assertEqual(
            [(r["day"], r["performed_by"]) for r in dish],
            [("2026-11-29", "Alex"), ("2026-12-01", "Bruno"),
             ("2026-12-02", "Chris"), ("2026-12-03", "Alex"),
             ("2026-12-04", "Bruno"), ("2026-12-05", "Chris")],
        )

        ops = self.sql("SELECT * FROM ob_admin_ops")
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0]["kind"], "seed")
        self.assertEqual(ops[0]["reason"], "Amorçage des tours")
        self.assertEqual(
            self.sql("SELECT COUNT(*) AS n FROM ob_admin_changes")[0]["n"], 10
        )
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_switches")[0]["n"], 0)

    def test_critere_de_fin_status_du_14_12(self):
        self.seed()
        result = self.status("2026-12-14")
        self.assertEqual(
            result["resume"],
            [
                "volets Chris",
                "poubelles Bruno",
                "lave-vaisselle Alex",
                "aspirateur d'entretien Alex",
                "textiles Bruno",
            ],
        )
        obligations = result["obligations"]
        self.assertEqual(obligations["shutters"]["titulaire"], "Chris")
        self.assertEqual(obligations["bins"]["prochain"], "Bruno")
        self.assertEqual(
            obligations["bins"]["faits"], {"Alex": 2, "Bruno": 1, "Chris": 1}
        )
        self.assertEqual(obligations["bins"]["dernier"], "Alex")
        self.assertEqual(obligations["dishwasher"]["prochain"], "Alex")
        self.assertEqual(obligations["vacuum_regular"]["prochain"], "Alex")
        self.assertEqual(obligations["laundry"]["prochain"], "Bruno")

    def test_rejeu_deja_appliquee(self):
        self.seed()
        before = fingerprint(self.db)
        again = self.j(
            "seed", "--apply", "--confirm", "n'importe", "--operation-key",
            "seed-2026-12-09", "--reason", "Amorçage des tours",
        )
        self.assertTrue(again["already_applied"])
        self.assertIn("déjà appliquée", again["message"])
        self.assertEqual(fingerprint(self.db), before)

        # Le dry-run de la même clé le dit aussi, sans jeton.
        dry = self.j("seed", "--operation-key", "seed-2026-12-09")
        self.assertTrue(dry["already_applied"])
        self.assertTrue(dry["dry_run"])

    def test_meme_cle_autre_contenu_refusee(self):
        self.seed()
        other = self.seed_file(
            lambda d: d["events"].append(
                {"obligation": "bins", "day": "2026-12-09", "member": "Bruno"}
            ) or d["controle"]["bins"].update(
                faits={"Alex": 2, "Bruno": 2, "Chris": 1},
                dernier="Bruno", prochain="Chris",
            )
        )
        before = fingerprint(self.db)
        self.refused(
            "seed", "--file", str(other), "--apply", "--confirm", "x",
            "--operation-key", "seed-2026-12-09", "--reason", "Amorçage des tours",
            fragment="déjà utilisée pour une autre opération",
        )
        self.assertEqual(fingerprint(self.db), before)

    def test_meme_cle_autre_motif_refusee(self):
        self.seed()
        self.refused(
            "seed", "--apply", "--confirm", "x", "--operation-key",
            "seed-2026-12-09", "--reason", "Autre motif",
            fragment="déjà utilisée pour une autre opération",
        )

    def test_nouvelle_cle_apres_amorcage_ne_fait_rien(self):
        self.seed()
        before = fingerprint(self.db)
        dry = self.j("seed")
        self.assertTrue(dry["preview"]["nothing_to_do"])
        result = self.j(
            "seed", "--apply", "--confirm", dry["confirm_token"],
            "--operation-key", "seed-bis", "--reason", "Encore",
        )
        self.assertTrue(result["nothing_to_do"])
        self.assertEqual(fingerprint(self.db), before)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_admin_ops")[0]["n"], 1)

    def test_controle_en_echec_refuse_meme_en_dry_run(self):
        bad = self.seed_file(
            lambda d: d["controle"]["bins"].update(prochain="Chris")
        )
        before = fingerprint(self.db)
        result = self.refused("seed", "--file", str(bad), fragment="Contrôle intégré")
        self.assertIn('"ok": false', result.stdout)
        self.refused(
            "seed", "--file", str(bad), "--apply", "--confirm", "x",
            "--operation-key", "k", "--reason", "essai",
            fragment="Contrôle intégré",
        )
        self.assertEqual(fingerprint(self.db), before)
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 0)

    def test_amorcage_qui_ne_donne_pas_bruno_est_refuse(self):
        # Un amorçage dont le contrôle attend Bruno mais dont les passages
        # donneraient un autre prochain est refusé.
        bad = self.seed_file(lambda d: d["events"].pop())
        self.refused("seed", "--file", str(bad), fragment="Contrôle intégré")

    def test_fichier_invalide(self):
        self.refused("seed", "--file", str(self.dir / "absent.json"), fragment="introuvable")
        bad = self.seed_file(lambda d: d["events"][0].update(member="Zoé"))
        self.refused("seed", "--file", str(bad), fragment="inconnu")
        bad = self.seed_file(lambda d: d["events"][0].update(day="30/11/2026"))
        self.refused("seed", "--file", str(bad), fragment="Jour invalide")
        bad = self.seed_file(lambda d: d["events"].append(dict(d["events"][0])))
        self.refused("seed", "--file", str(bad), fragment="double")
        bad = self.seed_file(lambda d: d["events"][0].update(obligation="shutters"))
        self.refused("seed", "--file", str(bad), fragment="inconnue ou non")
        bad = self.seed_file(lambda d: d["controle"].pop("laundry"))
        self.refused("seed", "--file", str(bad), fragment="contrôle intégré")
        bad = self.seed_file(lambda d: d.update(_format="autre"))
        self.refused("seed", "--file", str(bad), fragment="_format")

    def test_refuse_si_des_passages_reels_existent(self):
        self.add_done("bins", "Bruno", "2026-12-09")
        before = fingerprint(self.db)
        self.refused("seed", fragment="passages réels")
        self.assertEqual(fingerprint(self.db), before)

    def test_refuse_un_amorcage_partiel(self):
        self.seed()
        self.sql("DELETE FROM ob_events WHERE event_key = 'seed:bins:2026-12-08:Alex'")
        self.refused("seed", fragment="partiel")

    def test_refuse_sans_tables(self):
        # Base sans tables ob_* : le seed refuse et indique migrate.
        bare = self.dir / "bare.sqlite"
        sqlite3.connect(bare).close()
        before = fingerprint(bare)
        self.refused("seed", db=bare, fragment="migrate")
        self.refused(
            "seed", "--apply", "--confirm", "x", "--operation-key", "k",
            "--reason", "essai", db=bare, fragment="migrate",
        )
        self.assertEqual(fingerprint(bare), before)

    def test_revert_supprime_les_lignes_d_amorcage(self):
        self.seed()
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 10)

        dry = self.j("revert", "--operation-key", "seed-2026-12-09")
        self.assertEqual(len(dry["preview"]["rows_to_restore"]), 10)
        before = fingerprint(self.db)
        self.assertEqual(fingerprint(self.db), before)

        result = self.apply(
            "revert", "--operation-key", "seed-2026-12-09",
            reason="Annulation de l'amorçage",
        )
        self.assertEqual(result["operation_key"], "revert:seed-2026-12-09")
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 0)

        ops = {r["operation_key"]: r for r in self.sql("SELECT * FROM ob_admin_ops")}
        self.assertEqual(ops["seed-2026-12-09"]["reverted_by"], "revert:seed-2026-12-09")
        self.assertEqual(ops["revert:seed-2026-12-09"]["kind"], "revert")

        # Plus d'amorçage : tout repart de Alex.
        resume = self.status()["resume"]
        self.assertEqual(resume[1], "poubelles Alex")

        # Rejeu : déjà appliquée, aucune écriture.
        frozen = fingerprint(self.db)
        again = self.j(
            "revert", "--operation-key", "seed-2026-12-09", "--apply",
            "--confirm", "x", "--reason", "Annulation de l'amorçage",
        )
        self.assertTrue(again["already_applied"])
        self.assertEqual(fingerprint(self.db), frozen)

        # Une opération annulée ne s'annule pas deux fois, ni ne se rejoue.
        self.refused(
            "seed", "--apply", "--confirm", "x",
            "--operation-key", "seed-2026-12-09",
            "--reason", "Amorçage des tours", fragment="annulée",
        )
        self.refused("revert", "--operation-key", "revert:seed-2026-12-09",
                     fragment="Une annulation ne s'annule pas")
        # Même demande d'annulation : « déjà appliquée », sans écriture.
        replay = self.j("revert", "--operation-key", "seed-2026-12-09")
        self.assertTrue(replay["already_applied"])
        self.assertEqual(fingerprint(self.db), frozen)

        # Un nouvel amorçage, avec une nouvelle clé, est possible.
        self.seed("seed-2026-12-10")
        self.assertEqual(self.status()["resume"][1], "poubelles Bruno")

    def test_revert_refuse_si_l_etat_a_evolue(self):
        self.seed()
        self.sql("UPDATE ob_events SET day = '2026-12-07' WHERE event_key = "
                 "'seed:bins:2026-12-08:Alex'")
        before = fingerprint(self.db)
        self.refused("revert", "--operation-key", "seed-2026-12-09",
                     fragment="L'état a évolué")
        self.assertEqual(fingerprint(self.db), before)

    def test_revert_refuse_si_une_annulation_en_depend(self):
        self.seed()
        event_id = self.event_id("seed:bins:2026-12-08:Alex")
        self.apply("void", "--event-id", str(event_id), key="void-1")
        self.refused("revert", "--operation-key", "seed-2026-12-09",
                     fragment="annulation de l'événement")
        # Après avoir annulé l'annulation, le revert de l'amorçage passe.
        self.apply("revert", "--operation-key", "void-1", reason="retour")
        self.apply("revert", "--operation-key", "seed-2026-12-09", reason="retour")
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 0)

    def test_revert_refuse_si_une_remise_a_zero_en_depend(self):
        self.seed()
        self.apply("baseline", "--obligation", "bins", key="base-1")
        self.refused("revert", "--operation-key", "seed-2026-12-09",
                     fragment="remise à zéro")

    def test_revert_avertit_des_passages_posterieurs(self):
        self.seed()
        self.add_done("bins", "Bruno", "2026-12-09")
        dry = self.j("revert", "--operation-key", "seed-2026-12-09")
        self.assertIn("avertissement", dry["preview"])

    def test_aucune_autre_table_touchee(self):
        members = self.sql("SELECT * FROM members")
        self.seed()
        self.assertEqual(self.sql("SELECT * FROM members"), members)


# ============================================================
# SWITCH
# ============================================================

class SwitchTests(Base):

    def test_allumer_eteindre_et_annuler(self):
        self.assertFalse(self.status()["interrupteurs"]["bins.tools"])

        dry = self.j("switch", "--name", "bins.tools", "--on")
        self.assertEqual(dry["preview"]["avant"], "éteint")
        self.assertEqual(dry["preview"]["apres"], "allumé")
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_switches")[0]["n"], 0)

        self.apply("switch", "--name", "bins.tools", "--on", key="sw-1")
        self.assertTrue(self.status()["interrupteurs"]["bins.tools"])
        row = self.sql("SELECT * FROM ob_switches")[0]
        self.assertEqual((row["name"], row["enabled"], row["operation_key"]),
                         ("bins.tools", 1, "sw-1"))

        again = self.j(
            "switch", "--name", "bins.tools", "--on", "--apply", "--confirm", "x",
            "--operation-key", "sw-1", "--reason", "essai",
        )
        self.assertTrue(again["already_applied"])

        self.apply("switch", "--name", "bins.tools", "--off", key="sw-2")
        self.assertFalse(self.status()["interrupteurs"]["bins.tools"])

        # sw-1 ne peut pas être annulé tant que sw-2 est actif.
        self.refused("revert", "--operation-key", "sw-1", fragment="L'état a évolué")
        self.apply("revert", "--operation-key", "sw-2", reason="retour")
        self.assertTrue(self.status()["interrupteurs"]["bins.tools"])
        self.apply("revert", "--operation-key", "sw-1", reason="retour")
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_switches")[0]["n"], 0)
        self.assertFalse(self.status()["interrupteurs"]["bins.tools"])

    def test_deja_dans_l_etat_ne_fait_rien(self):
        dry = self.j("switch", "--name", "reactions", "--off")
        self.assertTrue(dry["preview"]["nothing_to_do"])
        before = fingerprint(self.db)
        result = self.j(
            "switch", "--name", "reactions", "--off", "--apply", "--confirm",
            dry["confirm_token"], "--operation-key", "sw-x", "--reason", "essai",
        )
        self.assertTrue(result["nothing_to_do"])
        self.assertEqual(fingerprint(self.db), before)

    def test_jeton_perime(self):
        dry = self.j("switch", "--name", "memory", "--on")
        self.apply("switch", "--name", "memory", "--on", key="sw-1")
        self.refused(
            "switch", "--name", "memory", "--off", "--apply", "--confirm",
            dry["confirm_token"], "--operation-key", "sw-2", "--reason", "essai",
            fragment="Jeton de confirmation différent",
        )

    def test_noms_et_options_invalides(self):
        self.refused("switch", "--name", "inconnu", "--on", fragment="Interrupteur inconnu")
        self.refused("switch", "--name", "bins.autre", "--on", fragment="Interrupteur inconnu")
        self.assertEqual(self.run_admin("switch", "--name", "bins.tools").returncode, 2)
        self.assertEqual(
            self.run_admin("switch", "--name", "bins.tools", "--on", "--off").returncode, 2
        )

    def test_textiles_n_exigent_plus_de_checklist(self):
        # Un simple rappel du samedi, ni règle
        # ni checklist. L'interrupteur s'allume sans checklist désignée.
        self.assertIsNone(CONFIG["obligations"]["laundry"]["checklist_ref"])
        dry = self.j("switch", "--name", "laundry.reminders", "--on")
        self.assertTrue(dry["dry_run"])
        self.assertEqual(dry["preview"]["apres"], "allumé")
        self.apply("switch", "--name", "laundry.reminders", "--on", key="sw-r")
        self.assertTrue(self.status()["interrupteurs"]["laundry.reminders"])
        self.apply("switch", "--name", "laundry.tools", "--on", key="sw-l")
        self.assertTrue(self.status()["interrupteurs"]["laundry.tools"])

    def test_apply_exige_les_trois_arguments(self):
        dry = self.j("switch", "--name", "bins.tools", "--on")
        self.refused("switch", "--name", "bins.tools", "--on", "--apply",
                     fragment="--confirm")
        self.refused("switch", "--name", "bins.tools", "--on", "--apply",
                     "--confirm", dry["confirm_token"], fragment="--operation-key")
        self.refused("switch", "--name", "bins.tools", "--on", "--apply",
                     "--confirm", dry["confirm_token"], "--operation-key", "k",
                     fragment="--reason")


# ============================================================
# OVERRIDE
# ============================================================

class OverrideTests(Base):

    def holder(self, day):
        return self.status(day)["obligations"]["shutters"]

    def test_remplacement_sans_decalage(self):
        self.assertEqual(self.holder("2026-12-15")["titulaire"], "Alex")

        dry = self.j("override", "add", "--day", "2026-12-15", "--member", "Chris")
        self.assertEqual(dry["preview"]["prevu"], "Alex")
        self.assertEqual(
            dry["preview"]["jours_suivants_inchanges"],
            {"2026-12-16": "Bruno", "2026-12-17": "Chris", "2026-12-18": "Alex"},
        )

        self.apply(
            "override", "add", "--day", "2026-12-15", "--member", "Chris",
            key="ov-1",
        )

        replaced = self.holder("2026-12-15")
        self.assertEqual(replaced["titulaire"], "Chris")
        self.assertEqual(replaced["prevu"], "Alex")
        self.assertTrue(replaced["remplace"])

        for day, who in (("2026-12-14", "Chris"), ("2026-12-16", "Bruno"),
                         ("2026-12-17", "Chris"), ("2026-12-18", "Alex")):
            self.assertEqual(self.holder(day)["titulaire"], who, day)
            self.assertFalse(self.holder(day)["remplace"])

        row = self.sql("SELECT * FROM ob_calendar_overrides")[0]
        self.assertEqual(row["origin"], "admin")
        self.assertEqual(row["operation_key"], "ov-1")
        self.assertIsNone(row["revoked_at"])

    def test_refus(self):
        self.apply("override", "add", "--day", "2026-12-15", "--member", "Chris", key="ov-1")
        self.refused("override", "add", "--day", "2026-12-15", "--member", "Bruno",
                     fragment="remplacement actif existe déjà")
        self.refused("override", "add", "--day", "2026-12-16", "--member", "Bruno",
                     fragment="déjà le titulaire")
        self.refused("override", "add", "--day", "2026-12-16", "--member", "Zoé",
                     fragment="Membre inconnu")
        self.refused("override", "add", "--day", "16/12/2026", "--member", "Alex",
                     fragment="Jour invalide")
        self.refused("override", "add", "--obligation", "bins", "--day", "2026-12-16",
                     "--member", "Alex", fragment="pas une obligation calendaire")
        self.refused("override", "add", "--obligation", "inconnue", "--day",
                     "2026-12-16", "--member", "Alex", fragment="inconnue")
        self.refused("override", "revoke", "--day", "2026-12-20",
                     fragment="Aucun remplacement actif")

    def test_revoquer_puis_remplacer_a_nouveau(self):
        self.apply("override", "add", "--day", "2026-12-15", "--member", "Chris", key="ov-1")
        self.apply("override", "revoke", "--day", "2026-12-15", key="ov-2")
        self.assertEqual(self.holder("2026-12-15")["titulaire"], "Alex")

        rows = self.sql("SELECT * FROM ob_calendar_overrides")
        self.assertEqual(len(rows), 1)
        self.assertIsNotNone(rows[0]["revoked_at"])

        # Un nouveau remplacement le même jour est possible : l'ancien est révoqué.
        self.apply("override", "add", "--day", "2026-12-15", "--member", "Bruno", key="ov-3")
        self.assertEqual(self.holder("2026-12-15")["titulaire"], "Bruno")
        self.assertEqual(len(self.sql("SELECT * FROM ob_calendar_overrides")), 2)

    def test_revert_de_l_ajout_supprime_la_ligne(self):
        self.apply("override", "add", "--day", "2026-12-15", "--member", "Chris", key="ov-1")
        self.apply("revert", "--operation-key", "ov-1", reason="retour")
        self.assertEqual(self.sql("SELECT * FROM ob_calendar_overrides"), [])
        self.assertEqual(self.holder("2026-12-15")["titulaire"], "Alex")

    def test_revert_de_la_revocation_restaure(self):
        self.apply("override", "add", "--day", "2026-12-15", "--member", "Chris", key="ov-1")
        self.apply("override", "revoke", "--day", "2026-12-15", key="ov-2")

        self.refused("revert", "--operation-key", "ov-1", fragment="L'état a évolué")

        self.apply("revert", "--operation-key", "ov-2", reason="retour")
        self.assertEqual(self.holder("2026-12-15")["titulaire"], "Chris")
        row = self.sql("SELECT * FROM ob_calendar_overrides")[0]
        self.assertIsNone(row["revoked_at"])


# ============================================================
# BASELINE
# ============================================================

class BaselineTests(Base):

    def setUp(self):
        super().setUp()
        self.seed()

    def bins(self):
        return self.status()["obligations"]["bins"]

    def test_remise_a_zero(self):
        dry = self.j("baseline", "--obligation", "bins")
        self.assertEqual(dry["preview"]["avant"]["faits"],
                         {"Alex": 2, "Bruno": 1, "Chris": 1})
        self.assertEqual(dry["preview"]["apres"]["faits"], {m: 0 for m in ORDER})
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_baselines")[0]["n"], 0)

        self.apply("baseline", "--obligation", "bins", key="base-1")
        result = self.bins()
        self.assertEqual(result["faits"], {m: 0 for m in ORDER})
        self.assertEqual(result["retard"], {m: 0 for m in ORDER})
        self.assertEqual(result["prochain"], "Bruno")
        # Le lave-vaisselle n'est pas touché.
        dish = self.status()["obligations"]["dishwasher"]
        self.assertEqual(dish["faits"], {"Alex": 2, "Bruno": 2, "Chris": 2})

        row = self.sql("SELECT * FROM ob_baselines")[0]
        self.assertEqual(row["obligation"], "bins")
        self.assertEqual(row["after_event_id"], self.event_id("seed:bins:2026-12-08:Alex"))

        # Ensuite seuls les nouveaux passages comptent.
        self.add_done("bins", "Bruno", "2026-12-09")
        counted = self.bins()
        self.assertEqual(counted["faits"], {"Alex": 0, "Bruno": 1, "Chris": 0})
        self.assertEqual(counted["prochain"], "Chris")

    def test_deja_a_zero_ne_fait_rien(self):
        self.apply("baseline", "--obligation", "bins", key="base-1")
        dry = self.j("baseline", "--obligation", "bins")
        self.assertTrue(dry["preview"]["nothing_to_do"])
        before = fingerprint(self.db)
        result = self.j(
            "baseline", "--obligation", "bins", "--apply", "--confirm",
            dry["confirm_token"], "--operation-key", "base-2", "--reason", "essai",
        )
        self.assertTrue(result["nothing_to_do"])
        self.assertEqual(fingerprint(self.db), before)

    def test_aucun_evenement_ne_fait_rien(self):
        dry = self.j("baseline", "--obligation", "vacuum_regular")
        self.assertTrue(dry["preview"]["nothing_to_do"])
        self.assertIn("Aucun événement", dry["preview"]["message"])

    def test_obligations_refusees(self):
        self.refused("baseline", "--obligation", "shutters",
                     fragment="pas une obligation au tour par tour")
        self.refused("baseline", "--obligation", "inconnue", fragment="inconnue")

    def test_revert_restaure_les_tours(self):
        self.apply("baseline", "--obligation", "bins", key="base-1")
        self.apply("revert", "--operation-key", "base-1", reason="retour")
        self.assertEqual(self.sql("SELECT * FROM ob_baselines"), [])
        self.assertEqual(self.bins()["faits"], {"Alex": 2, "Bruno": 1, "Chris": 1})

    def test_jeton_perime_si_un_evenement_arrive(self):
        dry = self.j("baseline", "--obligation", "bins")
        self.add_done("bins", "Bruno", "2026-12-09")
        self.refused(
            "baseline", "--obligation", "bins", "--apply", "--confirm",
            dry["confirm_token"], "--operation-key", "base-1", "--reason", "essai",
            fragment="Jeton de confirmation différent",
        )


# ============================================================
# VOID
# ============================================================

class VoidTests(Base):

    def setUp(self):
        super().setUp()
        self.seed()
        self.last_bins = self.event_id("seed:bins:2026-12-08:Alex")

    def bins(self):
        return self.status()["obligations"]["bins"]

    def test_annulation_recalcule_et_revert_restaure(self):
        self.assertEqual(self.bins()["prochain"], "Bruno")

        dry = self.j("void", "--event-id", str(self.last_bins))
        self.assertEqual(dry["preview"]["avant"]["prochain"], "Bruno")
        self.assertEqual(dry["preview"]["apres"]["prochain"], "Alex")
        self.assertEqual(
            dry["preview"]["apres"]["faits"], {"Alex": 1, "Bruno": 1, "Chris": 1}
        )
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_event_voids")[0]["n"], 0)

        self.apply("void", "--event-id", str(self.last_bins), key="void-1")
        after = self.bins()
        self.assertEqual(after["prochain"], "Alex")
        self.assertEqual(after["dernier"], "Chris")

        row = self.sql("SELECT * FROM ob_event_voids")[0]
        self.assertEqual((row["event_id"], row["role"], row["voided_by"],
                          row["operation_key"]),
                         (self.last_bins, "admin", "Alex", "void-1"))
        # L'événement lui-même n'est pas supprimé.
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM ob_events")[0]["n"], 10)

        self.apply("revert", "--operation-key", "void-1", reason="retour")
        self.assertEqual(self.sql("SELECT * FROM ob_event_voids"), [])
        self.assertEqual(self.bins()["prochain"], "Bruno")

    def test_refus(self):
        self.apply("void", "--event-id", str(self.last_bins), key="void-1")
        self.refused("void", "--event-id", str(self.last_bins), fragment="déjà annulé")
        self.refused("void", "--event-id", "9999", fragment="Événement inconnu")
        self.assertEqual(self.run_admin("void").returncode, 2)

    def test_annuler_un_signalement(self):
        self.sql(
            """
            INSERT INTO ob_events (event_key, obligation, action, day,
                declared_by, source, source_ref, created_at)
            VALUES ('need:bins:r1', 'bins', 'need', '2026-12-09', 'Bruno',
                    'private', 'r1', '2026-12-09T21:00:00+01:00')
            """
        )
        need_id = self.event_id("need:bins:r1")
        dry = self.j("void", "--event-id", str(need_id))
        self.assertNotIn("avant", dry["preview"])
        self.apply("void", "--event-id", str(need_id), key="void-n")
        self.assertEqual(self.bins()["prochain"], "Bruno")


# ============================================================
# SIMULATIONS SUR PLUSIEURS CYCLES
# ============================================================

class SimulationTests(Base):

    def test_poubelles_sur_plusieurs_cycles(self):
        self.seed()
        # Chaque jour, le prochain titulaire sort la poubelle.
        expected = ["Bruno", "Chris", "Alex", "Bruno", "Chris", "Alex"]

        for i, who in enumerate(expected):
            day = f"2026-12-{9 + i:02d}"
            bins = self.status(day)["obligations"]["bins"]
            self.assertEqual(bins["prochain"], who, day)
            self.add_done("bins", who, day)

        final = self.status("2026-12-15")["obligations"]["bins"]
        self.assertEqual(final["faits"], {"Alex": 4, "Bruno": 3, "Chris": 3})
        self.assertEqual(final["prochain"], "Bruno")
        self.assertEqual(final["dernier_jour"], "2026-12-14")

    def test_trois_vidages_d_alex_donnent_un_retard_de_trois(self):
        self.seed()

        for day in ("2026-12-09", "2026-12-10", "2026-12-11"):
            self.add_done("dishwasher", "Alex", day)

        result = self.status("2026-12-11")["obligations"]["dishwasher"]
        self.assertEqual(result["faits"], {"Alex": 5, "Bruno": 2, "Chris": 2})
        self.assertEqual(result["retard"], {"Alex": 0, "Bruno": 3, "Chris": 3})
        self.assertEqual(
            result["alertes_retard"],
            [{"membre": "Bruno", "retard": 3}, {"membre": "Chris", "retard": 3}],
        )
        self.assertEqual(result["prochain"], "Bruno")

        # Deux vidages seulement : aucune alerte.
        early = self.status("2026-12-10")["obligations"]["dishwasher"]
        self.assertEqual(early["retard"], {"Alex": 0, "Bruno": 2, "Chris": 2})
        self.assertEqual(early["alertes_retard"], [])

        # Bruno rattrape : son retard baisse, celui de Chris reste.
        self.add_done("dishwasher", "Bruno", "2026-12-12")
        caught = self.status("2026-12-12")["obligations"]["dishwasher"]
        self.assertEqual(caught["retard"], {"Alex": 0, "Bruno": 2, "Chris": 3})
        self.assertEqual(caught["alertes_retard"], [{"membre": "Chris", "retard": 3}])

    def test_volets_sur_les_cycles_du_grand_menage(self):
        # 13/12, 27/12 et 10/01 (dimanches de grand ménage) : rotation continue.
        expected = {
            "2026-12-13": "Bruno",
            "2026-12-27": "Alex",
            "2027-01-10": "Chris",
            "2027-01-11": "Alex",
            "2027-03-28": "Bruno",
        }

        for day, who in expected.items():
            self.assertEqual(
                self.status(day)["obligations"]["shutters"]["titulaire"], who, day
            )

    def test_annulation_puis_reprise_au_milieu_d_un_cycle(self):
        self.seed()
        self.add_done("bins", "Bruno", "2026-12-09")
        bruno_id = self.event_id("done:bins:bins-Bruno-2026-12-09")
        self.assertEqual(self.status("2026-12-10")["obligations"]["bins"]["prochain"], "Chris")

        self.apply("void", "--event-id", str(bruno_id), key="void-p")
        self.assertEqual(self.status("2026-12-10")["obligations"]["bins"]["prochain"], "Bruno")

        self.add_done("bins", "Bruno", "2026-12-10", ref="second")
        self.assertEqual(self.status("2026-12-11")["obligations"]["bins"]["prochain"], "Chris")


# ============================================================
# VRAIE BASE : COPIE SEULEMENT
# ============================================================

@unittest.skipUnless(REAL_DB.is_file(), "base réelle absente")
class RealCopyTests(unittest.TestCase):

    @staticmethod
    def real_schema():
        # La production écrit en continu : on compare le schéma, pas les
        # octets. Aucune table ob_* ne doit apparaître dans la vraie base.
        conn = sqlite3.connect(REAL_DB.as_uri() + "?mode=ro", uri=True)

        try:
            return sorted(conn.execute(
                "SELECT type, name, sql FROM sqlite_master ORDER BY name"
            ).fetchall())
        finally:
            conn.close()

    def test_parcours_complet_sur_copie_sans_toucher_la_vraie_base(self):
        real_before = self.real_schema()

        with tempfile.TemporaryDirectory() as tmp:
            copy = snapshot_real_db(tmp)

            def run(*args, db=copy):
                result = subprocess.run(
                    [sys.executable, "-B", str(ADMIN), "--db", str(db), *args],
                    cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=60,
                )
                self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
                return json.loads(result.stdout)

            def apply(*cmd, key=None, reason="essai"):
                dry = run(*cmd)
                args = [*cmd, "--apply", "--confirm", dry["confirm_token"],
                        "--reason", reason]

                if key:
                    args += ["--operation-key", key]

                return run(*args)

            # La vraie base : status en lecture seule, réponse propre.
            live = run("status", "--on", "2026-12-14", db=REAL_DB)
            self.assertEqual(live["messages_sent"], 0)

            if "tables_absentes" not in run("status", "--on", "2026-12-14"):
                self.skipTest("la copie contient déjà les tables d'obligations")

            self.assertIn("migrate", run("status", "--on", "2026-12-14")["message"])

            conn = sqlite3.connect(copy)
            members_before = conn.execute("SELECT * FROM members ORDER BY id").fetchall()
            tables_before = {
                r[0] for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            conn.close()

            run("migrate", "--apply")
            apply("seed", key="seed-test", reason="Amorçage de test")
            result = run("status", "--on", "2026-12-14")
            self.assertEqual(
                result["resume"],
                [
                    "volets Chris",
                    "poubelles Bruno",
                    "lave-vaisselle Alex",
                    "aspirateur d'entretien Alex",
                    "textiles Bruno",
                ],
            )

            conn = sqlite3.connect(copy)
            self.assertEqual(
                conn.execute("SELECT * FROM members ORDER BY id").fetchall(),
                members_before,
            )
            tables_after = {
                r[0] for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            conn.close()
            self.assertEqual(
                tables_after - tables_before - {"sqlite_sequence"}, OB_TABLES
            )

            apply("revert", "--operation-key", "seed-test")

        self.assertEqual(self.real_schema(), real_before)


# ============================================================
# INERTIE
# ============================================================

class InertTests(unittest.TestCase):

    def test_aucun_fichier_existant_n_importe_les_nouveaux_modules(self):
        needles = re.compile(
            r"obligation_rules|obligations_admin|obligations(_seed)?\.json"
        )
        own = {
            ENGINE / "obligation_rules.py",
            ENGINE / "obligations_admin.py",
            # E2 : lecture seule des tables ob_* et de config/obligations.json
            # côté agent, voulue par le plan (étape E2).
            ROOT / "app" / "src" / "obligations.js",
            # E05 story 5.2 (règles écrites une seule fois) : ces deux modules recouvrent config/obligations.json des
            # règles du foyer, fonction regles_source_unique allumée seulement ; aucun n'importe les nouveaux modules.
            ENGINE / "regles_foyer.py",
            ROOT / "app" / "src" / "reglesFoyer.js",
            # E3 : écritures privées des obligations et réaction, voulues
            # par le plan (étape E3).
            ROOT / "app" / "src" / "obligationFlow.js",
            ROOT / "app" / "src" / "reactionSender.js",
            # E4 : ces deux fichiers ne citent obligations_admin.py que dans
            # un message qui indique la commande migrate à lancer ; aucun import.
            ROOT / "app" / "src" / "groupIdentity.js",
            ROOT / "scripts" / "hk_etat.py",
            # E04 T1 : script d'essai sur une copie, il lance obligations_admin.py
            # (aperçu des messages) par sous-processus ; aucun import.
            ROOT / "scripts" / "essai_absences.sh",
            # E03 lot 1 : même principe, script d'essai sur une copie (aperçu des messages
            # par sous-processus, aucun import).
            ROOT / "scripts" / "essai_lot1.sh",
            # E06 6.3 : l'installateur lance obligations_admin.py par sous-processus ; aucun import.
            ROOT / "scripts" / "installer_foyer.py",
            # E02 story 2.6 : même principe, script d'essai du regroupement sur une copie
            # (préparation des messages d'obligations par sous-processus, aucun import).
            ROOT / "scripts" / "essai_regroupement.sh",
            # E02 story 2.7 : même principe, script d'essai de l'aspirateur le jour même sur une copie
            # (préparation des messages d'obligations par sous-processus, aucun import).
            ROOT / "scripts" / "essai_aspirateur_jour_meme.sh",
            # E04 T5 : même principe, script d'essai des vacances sur une copie (aperçu des messages par
            # sous-processus, aucun import).
            ROOT / "scripts" / "essai_vacances.sh",
            # P12 : l'agent prend l'empreinte des fichiers de règles de
            # config/ (journal d'audit) ; lecture seule, aucun import.
            ROOT / "app" / "src" / "auditState.js",
            # E6 et E8 : préparation et textes des messages d'obligations,
            # étape protégée du scheduler (appel par sous-processus de
            # obligations_admin.py, jamais un import), voulus par le plan.
            # E17 et E18 : mémoire conversationnelle. conversation_memory_admin.py
            # importe obligations_admin (schéma et journal communs) ; le runtime
            # JS ne cite la commande migrate que dans un commentaire.
            ENGINE / "conversation_memory_admin.py",
            ROOT / "app" / "src" / "conversationMemory.js",
            # F6 : decisions_admin.py ne cite obligations_admin.py que dans un
            # message de refus (revert d'une opération de décisions) ; aucun import.
            ENGINE / "decisions_admin.py",
            # E01 story 1.2 : scripts/ancien_plan.py relit l'ancien plan (lecture
            # seule, copie de la base) pour le comparer au nouveau calcul des
            # tours ; il importe obligation_rules et lit config/obligations.json,
            # voulu par le plan. Il refuse la vraie base.
            ROOT / "scripts" / "ancien_plan.py",
            # F7a et F8a : agreements_admin.py ne cite obligations_admin.py que
            # dans des messages (migration préalable, refus d'une opération
            # d'accords) ; initiative_prepare.py n'y fait qu'une référence de
            # texte. Aucun import.
            ENGINE / "agreements_admin.py",
            ENGINE / "initiative_prepare.py",
            ENGINE / "obligations_prepare.py",
            ENGINE / "obligation_texts.py",
            ENGINE / "scheduler_daemon.py",
        }
        roots = [ENGINE, ROOT / "app" / "src", ROOT / "scripts"]
        files = [ROOT / n for n in (
            "compose.yaml", "compose.scheduler.yaml", "compose.backup.yaml",
            "compose.laya.yaml", "compose.observation-test.yaml",
            "test_engine.py",
        )]

        for base in roots:
            if base.is_dir():
                files += [
                    p for p in base.rglob("*")
                    if p.is_file() and p.suffix in (".py", ".js", ".sh", ".yaml", ".json")
                    and "__pycache__" not in p.parts
                ]

        offenders = []

        for path in files:
            if path in own or not path.is_file():
                continue

            if needles.search(path.read_text(encoding="utf-8", errors="ignore")):
                offenders.append(str(path.relative_to(ROOT)))

        self.assertEqual(offenders, [])

    def test_le_module_n_ecrit_pas_sur_la_vraie_base_par_defaut(self):
        # Les tests passent toujours --db ; le défaut reste la vraie base,
        # jamais utilisée ici. Vérification de la constante seulement.
        self.assertEqual(admin.DEFAULT_DB, ROOT / "data" / "housekeeper.sqlite")

    def test_pas_d_envoi_whatsapp_dans_le_code(self):
        source = (ENGINE / "obligations_admin.py").read_text(encoding="utf-8")
        source += (ENGINE / "obligation_rules.py").read_text(encoding="utf-8")

        for forbidden in ("sendMessage", "baileys", "socket", "requests", "urllib"):
            self.assertNotIn(forbidden, source)


if __name__ == "__main__":
    unittest.main()
