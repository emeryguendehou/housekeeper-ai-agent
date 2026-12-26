#!/usr/bin/env python3
"""
Housekeeper — tests de engine/tours_lecture.py (E01, story 1.3).

unittest uniquement (Python 3.10+). Depuis la racine du dépôt :
    python3 -B -m unittest tests.test_tours_lecture -v
ou
    python3 -B -m unittest discover -s tests -p 'test_tours_lecture.py' -v

Toutes les bases sont créées par le test, dans un dossier temporaire : schéma
de production + tables ob_* + schema/e01.sql + les lignes tr_* de
tests/fixtures/tours_lecture_cas.json (le même fichier sert au test Node).
Aucune base réelle, aucun envoi WhatsApp.

Ce que le test prouve :
- sans ligne active de tr_bascule : aucune vue, rien ne change, les anciennes
  tables sont lues comme avant ;
- avec une ligne active : les sept vues rendent ce que dit la fixture (échéance
  au samedi du cycle, crédit au titulaire, décalage des identifiants, annulation
  visible), les anciennes tables sont masquées, écrire dans une vue échoue ;
- chaque lecteur Python reçoit les vues dès sa connexion ;
- chaque ancien écrivain de tours refuse d'agir, sans rien écrire, et ce qui
  ne touche pas aux tours reste permis.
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
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
TESTS = ROOT / "tests"
CAS = TESTS / "fixtures" / "tours_lecture_cas.json"
SQL_LECTURE = ROOT / "config" / "tours_lecture.sql"

for path in (ENGINE, TESTS):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import make_tours_lecture_fixture as fabrique  # noqa: E402
import tours_lecture as tl  # noqa: E402

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
ENV.pop("HOUSEKEEPER_TOURS_LECTURE", None)

REFUS = tl.MESSAGE_REFUS


# ============================================================
# OUTILS
# ============================================================

def empreinte(path):
    h = hashlib.sha256()
    h.update(Path(path).read_bytes())
    wal = Path(str(path) + "-wal")

    if wal.exists() and wal.stat().st_size > 0:
        h.update(b"-wal")
        h.update(wal.read_bytes())

    return h.hexdigest()


def creer_base(dossier, bascule=True, active=1):
    """Base fichier : fixture complète ; ligne de tr_bascule si bascule."""

    chemin = Path(dossier) / "test.sqlite"
    db = sqlite3.connect(chemin)
    fabrique.construire(db, ROOT)

    if bascule:
        db.execute(
            "INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, ?, ?, ?)",
            ("2026-12-24", "2026-12-23T17:00:00+01:00", active),
        )

    db.commit()
    db.close()

    return chemin


def vues_temporaires(db):
    return sorted(
        r[0] for r in db.execute("SELECT name FROM sqlite_temp_master WHERE type = 'view'")
    )


def charger_module(nom, chemin):
    spec = importlib.util.spec_from_file_location(nom, chemin)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    return module


def lancer(script, base, *arguments):
    return subprocess.run(
        [sys.executable, "-B", str(script), "--db", str(base), *arguments],
        cwd=ROOT, capture_output=True, text=True, env=ENV, timeout=120,
    )


class Base(unittest.TestCase):

    bascule = True

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.path = creer_base(self.dir, bascule=self.bascule)

    def tearDown(self):
        self.tmp.cleanup()


# ============================================================
# ÉTAT DE LA BASCULE
# ============================================================

class EtatBasculeTests(unittest.TestCase):

    def test_table_absente(self):
        db = sqlite3.connect(":memory:")
        self.assertEqual(tl.etat_bascule(db), {"actif": False, "jour": None, "faite_le": None})
        self.assertFalse(tl.bascule_active(db))
        self.assertFalse(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), [])
        self.assertIsNone(tl.refus_apres_bascule(db, "cleaning_admin.cancel-cycle"))

    def test_table_sans_ligne(self):
        db = sqlite3.connect(":memory:")
        db.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        self.assertFalse(tl.etat_bascule(db)["actif"])
        self.assertFalse(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), [])

    def test_ligne_inactive(self):
        db = sqlite3.connect(":memory:")
        db.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        db.execute("INSERT INTO tr_bascule VALUES (1, '2026-12-24', '2026-12-23T17:00:00+01:00', 0)")
        etat = tl.etat_bascule(db)
        self.assertEqual(etat, {"actif": False, "jour": "2026-12-24", "faite_le": "2026-12-23T17:00:00+01:00"})
        self.assertFalse(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), [])
        self.assertIsNone(tl.refus_apres_bascule(db))

    def test_ligne_active(self):
        db = sqlite3.connect(":memory:")
        db.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        db.execute("INSERT INTO tr_bascule VALUES (1, '2026-12-24', '2026-12-23T17:00:00+01:00', 1)")
        self.assertEqual(
            tl.etat_bascule(db),
            {"actif": True, "jour": "2026-12-24", "faite_le": "2026-12-23T17:00:00+01:00"},
        )
        self.assertTrue(tl.bascule_active(db))
        self.assertEqual(tl.refus_apres_bascule(db, "x"), REFUS)

    def test_autre_foyer_ignore(self):
        db = sqlite3.connect(":memory:")
        db.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        db.execute("INSERT INTO tr_bascule VALUES (2, '2026-12-24', '2026-12-23T17:00:00+01:00', 1)")
        self.assertFalse(tl.etat_bascule(db)["actif"])

    def test_jamais_d_exception(self):
        db = sqlite3.connect(":memory:")
        db.close()
        self.assertEqual(tl.etat_bascule(db), {"actif": False, "jour": None, "faite_le": None})

    def test_row_factory_row(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        db.execute("INSERT INTO tr_bascule VALUES (1, '2026-12-24', '2026-12-23T17:00:00+01:00', 1)")
        self.assertTrue(tl.etat_bascule(db)["actif"])

    def test_message_de_refus(self):
        self.assertTrue(REFUS.startswith("Refusé, la bascule des tours est faite"))
        self.assertIn("app/tools/toursAdmin.js", REFUS)

    def test_fichier_par_defaut_et_variable(self):
        self.assertEqual(tl.fichier_lecture(), SQL_LECTURE)

        try:
            os.environ["HOUSEKEEPER_TOURS_LECTURE"] = "/tmp/autre.sql"
            self.assertEqual(tl.fichier_lecture(), Path("/tmp/autre.sql"))
        finally:
            os.environ.pop("HOUSEKEEPER_TOURS_LECTURE", None)

    def test_decoupe_du_fichier(self):
        instructions = tl.instructions_lecture(SQL_LECTURE.read_text(encoding="utf-8"))
        self.assertEqual(len(instructions), len(tl.VUES))

        for instruction in instructions:
            self.assertIn("CREATE TEMP VIEW IF NOT EXISTS", instruction)

        # Même découpage que lecture.js : le « -- fin » de l'en-tête (dans une
        # phrase) n'est pas un séparateur.
        self.assertEqual(
            len(tl.instructions_lecture("-- fin dans une phrase\nSELECT 1\n-- fin\nSELECT 2")), 2,
        )


# ============================================================
# SANS BASCULE : RIEN NE CHANGE
# ============================================================

class SansBasculeTests(Base):

    bascule = False

    def test_aucune_vue_et_anciennes_tables_lues(self):
        db = sqlite3.connect(self.path)
        self.assertFalse(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), [])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 1)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM ob_events").fetchone()[0], 2)

    def test_ligne_inactive_meme_chose(self):
        db = sqlite3.connect(self.path)
        db.execute("INSERT INTO tr_bascule VALUES (1, '2026-12-24', '2026-12-23T17:00:00+01:00', 0)")
        db.commit()
        self.assertFalse(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), [])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 1)

    def test_chaque_connexion_de_lecteur_est_inchangee(self):
        import admin_ops
        import notification_manager as nm
        import scheduler
        import task_generator
        import task_manager

        avant = empreinte(self.path)
        connexions = [
            admin_ops.connect_read(self.path),
            admin_ops.connect_write(self.path),
            nm.connect_read_only(self.path),
            nm.connect(self.path),
            scheduler.connect(self.path),
            task_generator.connect(self.path),
            task_manager.connect(self.path),
        ]

        for db in connexions:
            self.assertEqual(vues_temporaires(db), [])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 1)
            db.close()

        self.assertEqual(empreinte(self.path), avant)

    def test_scheduler_garde_les_cles_etrangeres(self):
        import scheduler

        db = scheduler.connect(self.path)
        self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        db.close()

    def test_aucun_refus_sans_bascule(self):
        db = sqlite3.connect(self.path)

        for commande in COMMANDES_REFUSEES:
            self.assertIsNone(tl.refus_apres_bascule(db, commande))

        tl.exiger_avant_bascule(self.path, "cleaning_admin.cancel-cycle")

    def test_task_manager_inchange(self):
        import task_manager

        db = task_manager.connect(self.path)
        task_manager.create(
            db, "bathroom", "Alex", "2027-01-02T12:00:00+01:00",
            "cleaning:2027-01-10:bathroom", "create:test-sans-bascule",
        )
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 2)
        db.close()


# ============================================================
# AVEC BASCULE : LES VUES
# ============================================================

class VuesTests(Base):

    def ouvrir(self):
        db = sqlite3.connect(self.path)
        self.assertTrue(tl.rebrancher(db))

        return db

    def test_les_sept_vues_sont_creees(self):
        db = self.ouvrir()
        self.assertEqual(vues_temporaires(db), sorted(tl.VUES))

    def test_resultat_de_la_fixture(self):
        cas = json.loads(CAS.read_text(encoding="utf-8"))
        db = self.ouvrir()

        for vue, attendu in cas["attendu"].items():
            cursor = db.execute(f"SELECT * FROM {vue} ORDER BY {cas['ordre'][vue]}")
            colonnes = [c[0] for c in cursor.description]
            lu = [dict(zip(colonnes, ligne)) for ligne in cursor.fetchall()]
            self.assertEqual(lu, attendu, vue)

    def test_fixture_a_jour(self):
        # La fixture partagée avec Node est celle que produit le SQL de config/.
        self.assertEqual(
            json.loads(CAS.read_text(encoding="utf-8")),
            json.loads(json.dumps(fabrique.document(ROOT), ensure_ascii=False)),
            "régénérer : python3 tests/make_tours_lecture_fixture.py",
        )

    def test_tm_tasks_echeance_credit_et_etat(self):
        db = self.ouvrir()
        lignes = {r[0]: r for r in db.execute(
            "SELECT id, assigned_to, due_at, status, completed_by, completed_at, cleaning FROM tm_tasks"
        )}

        self.assertEqual(len(lignes), 12)

        # Échéance : le samedi du cycle (dimanche + 6 jours), à midi, sans heure limite à retenir.
        self.assertEqual(lignes["cleaning:2026-12-13:bathroom"][2], "2026-12-19T12:00:00+01:00")
        self.assertEqual(lignes["cleaning:2026-12-27:bathroom"][2], "2027-01-02T12:00:00+01:00")

        # Fait : crédité au titulaire, à l'heure du dernier événement fait.
        bathroom = lignes["cleaning:2026-12-13:bathroom"]
        self.assertEqual(bathroom[3:6], ("completed", "Alex", "2026-12-15T10:00:00+01:00"))
        self.assertEqual(bathroom[6], 1)

        # Annulé puis refait (génération 1) : la dernière déclaration compte.
        kitchen = lignes["cleaning:2026-12-13:kitchen"]
        self.assertEqual(kitchen[3:6], ("completed", "Bruno", "2026-12-15T18:00:00+01:00"))

        # Partiel : compte comme fait (E01-REQ-16).
        self.assertEqual(lignes["cleaning:2026-12-13:vacuum_deep"][3], "completed")

        # Annulé : cancelled ; prévu : pending.
        self.assertEqual(lignes["cleaning:2026-12-13:mop"][3], "cancelled")
        self.assertEqual(lignes["cleaning:2026-12-13:toilets"][3], "pending")

        # Le titulaire de l'ancienne table est masqué : la vue ne montre que le nouveau moteur.
        self.assertEqual(
            db.execute("SELECT status FROM main.tm_tasks WHERE id = 'cleaning:2026-12-13:bathroom'").fetchone()[0],
            "cancelled",
        )
        self.assertEqual(
            db.execute("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-13:bathroom'").fetchone()[0],
            "completed",
        )

    def test_tm_events_acteur(self):
        db = self.ouvrir()
        acteurs = {r[0]: r[1] for r in db.execute("SELECT event_key, actor FROM tm_events")}

        self.assertEqual(len(acteurs), 5)
        # Remplacement : l'acteur est le remplaçant.
        self.assertEqual(acteurs["replace:cleaning:2026-12-13:common"], "Alex")
        # Témoignage : l'acteur est celui qui a déclaré (comme avant), pas celui qui a fait.
        self.assertEqual(acteurs["declare:cleaning:2026-12-13:vacuum_deep"], "Chris")
        # L'annulation et le quotidien ne sont pas des événements de tm_events.
        self.assertNotIn("annule:declare:cleaning:2026-12-13:kitchen", acteurs)
        self.assertNotIn("done:shutters:wa-21", acteurs)

    def test_ob_events_identifiants_et_besoins(self):
        db = self.ouvrir()
        lignes = {r[0]: r for r in db.execute(
            "SELECT id, event_key, obligation, action, performed_by, declared_by, source_ref FROM ob_events"
        )}

        # Les besoins gardent leur identifiant ; les faits des tours quotidiens sont décalés de 1 000 000.
        self.assertEqual(lignes[5][3], "need")
        self.assertEqual(lignes[1000007][1:4], ("done:shutters:wa-21", "shutters", "done"))
        self.assertEqual(lignes[1000010][2], "vacuum_regular")
        self.assertEqual(lignes[1000010][6], "wa-abc")
        self.assertEqual(lignes[1000014][5], "seed")
        self.assertTrue(all(i >= 1000000 or lignes[i][3] == "need" for i in lignes))
        # Un fait déclaré par un autre : fait par Chris, déclaré par Alex.
        self.assertEqual(lignes[1000008][4:6], ("Chris", "Alex"))
        # L'ancien fait de la vraie table (id 6) est masqué.
        self.assertNotIn(6, lignes)

    def test_annulation_visible(self):
        db = self.ouvrir()
        annulations = {r[0]: r for r in db.execute("SELECT event_id, voided_by, role FROM ob_event_voids")}

        self.assertEqual(annulations[1000008][1:], ("Chris", "performer"))
        # L'annulation d'un besoin reste lue dans la vraie table.
        self.assertIn(5, annulations)
        # Annuler un échange n'est pas annuler un fait.
        self.assertEqual(sorted(annulations), [5, 1000008])

        inversions = db.execute(
            "SELECT task_id, generation, original_event_key, reversed_by, role FROM hk_completion_reversals"
        ).fetchall()
        self.assertEqual(inversions, [(
            "cleaning:2026-12-13:kitchen", 0, "declare:cleaning:2026-12-13:kitchen", "Bruno", "declarant",
        )])

    def test_echanges_de_volets(self):
        db = self.ouvrir()
        lignes = db.execute(
            "SELECT day, member, origin, agreement_id, revoked_at FROM ob_calendar_overrides ORDER BY id"
        ).fetchall()

        self.assertEqual(lignes, [
            ("2026-12-24", "Chris", "agreement", 7, "2026-12-21T10:00:00+01:00"),
            ("2026-12-25", "Bruno", "admin", None, None),
        ])

    def test_echeance_avancee(self):
        db = self.ouvrir()
        self.assertEqual(
            db.execute("SELECT cycle_sunday, deadline_day, kind FROM tg_cycle_overrides").fetchall(),
            [("2026-12-27", "2026-12-31", "holiday")],
        )

    def test_ecrire_dans_une_ancienne_table_echoue(self):
        db = self.ouvrir()
        ecritures = [
            "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at) "
            "VALUES ('x', 'mop', 'Alex', '2027-01-02T12:00:00+01:00', 'pending', 1, 'a', 'a')",
            "UPDATE tm_tasks SET status = 'cancelled'",
            "DELETE FROM tm_tasks",
            "INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) "
            "VALUES ('k', 'x', 'created', NULL, 'a')",
            "UPDATE tm_events SET actor = 'Alex'",
            "INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, source, created_at) "
            "VALUES ('k', 'shutters', 'done', '2026-12-26', 'Alex', 'Alex', 'group', 'a')",
            "INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at) VALUES (5, 'Alex', 'admin', 'a')",
            "UPDATE ob_calendar_overrides SET revoked_at = 'a'",
            "INSERT INTO hk_completion_reversals (task_id, generation, original_event_key, before_json, "
            "reversed_by, role, reversed_at) VALUES ('x', 0, 'k', '{}', 'Alex', 'declarant', 'a')",
            "DELETE FROM tg_cycle_overrides",
        ]

        for sql in ecritures:
            with self.assertRaises(sqlite3.OperationalError, msg=sql) as ctx:
                db.execute(sql)

            self.assertIn("view", str(ctx.exception), sql)

        # Les anciennes tables sont intactes.
        self.assertEqual(db.execute("SELECT COUNT(*) FROM main.tm_tasks").fetchone()[0], 1)

    def test_rebrancher_deux_fois(self):
        db = self.ouvrir()
        self.assertTrue(tl.rebrancher(db))
        self.assertTrue(tl.rebrancher(db))
        self.assertEqual(vues_temporaires(db), sorted(tl.VUES))
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 12)

    def test_debrancher_puis_rebrancher(self):
        db = self.ouvrir()
        tl.debrancher(db)
        self.assertEqual(vues_temporaires(db), [])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 1)
        self.assertTrue(tl.rebrancher(db))
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 12)

    def test_rebrancher_ne_valide_pas_la_transaction(self):
        db = sqlite3.connect(self.path, isolation_level=None)
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO members (id, name) VALUES (9, 'Test')")
        self.assertTrue(tl.rebrancher(db))
        self.assertTrue(db.in_transaction)
        db.execute("ROLLBACK")
        self.assertEqual(db.execute("SELECT COUNT(*) FROM members WHERE id = 9").fetchone()[0], 0)

    def test_fichier_absent_avec_bascule_active_leve(self):
        db = sqlite3.connect(self.path)

        with self.assertRaises(FileNotFoundError):
            tl.rebrancher(db, self.dir / "absent.sql")

        self.assertEqual(vues_temporaires(db), [])

    def test_lecture_seule(self):
        avant = empreinte(self.path)
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        self.assertTrue(tl.rebrancher(db))
        db.execute("PRAGMA query_only=ON")
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 12)
        db.close()
        self.assertEqual(empreinte(self.path), avant)

    def test_query_only_avant_rebrancher_empeche_les_vues(self):
        # Contrainte d'ordre : rebrancher AVANT PRAGMA query_only (admin_ops.connect_read
        # et notification_manager.connect_read_only le font ainsi).
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        db.execute("PRAGMA query_only=ON")

        with self.assertRaises(sqlite3.OperationalError):
            tl.rebrancher(db)

    def test_fichier_inchange_apres_lectures(self):
        avant = empreinte(self.path)
        db = self.ouvrir()
        db.execute("SELECT * FROM tm_tasks").fetchall()
        db.execute("SELECT * FROM ob_events").fetchall()
        db.close()
        self.assertEqual(empreinte(self.path), avant)


# ============================================================
# LES LECTEURS PYTHON
# ============================================================

class LecteursTests(Base):

    def test_chaque_connexion_est_rebranchee(self):
        import admin_ops
        import notification_manager as nm
        import scheduler
        import task_generator
        import task_manager

        avant = empreinte(self.path)
        connexions = {
            "admin_ops.connect_read": admin_ops.connect_read(self.path),
            "admin_ops.connect_write": admin_ops.connect_write(self.path),
            "notification_manager.connect_read_only": nm.connect_read_only(self.path),
            "notification_manager.connect": nm.connect(self.path),
            "scheduler.connect": scheduler.connect(self.path),
            "task_generator.connect": task_generator.connect(self.path),
            "task_manager.connect": task_manager.connect(self.path),
        }

        for nom, db in connexions.items():
            self.assertEqual(vues_temporaires(db), sorted(tl.VUES), nom)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 12, nom)
            db.close()

        self.assertEqual(empreinte(self.path), avant)

    def test_reminder_policy_connect(self):
        import reminder_policy

        db = sqlite3.connect(self.path)
        db.execute("CREATE TABLE nm_outbox (id INTEGER PRIMARY KEY)")
        db.execute("CREATE TABLE sch_daily_actions (action_key TEXT PRIMARY KEY)")
        db.commit()
        db.close()

        db = reminder_policy.connect(self.path)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tm_tasks").fetchone()[0], 12)
        db.close()

    def test_connexions_en_lecture_seule_refusent_l_ecriture(self):
        import admin_ops
        import notification_manager as nm

        for db in (admin_ops.connect_read(self.path), nm.connect_read_only(self.path)):
            with self.assertRaises(sqlite3.OperationalError):
                db.execute("INSERT INTO members (id, name) VALUES (9, 'Test')")

            db.close()

    def test_scheduler_ecrit_ses_actions_sans_cle_etrangere(self):
        import scheduler

        db = scheduler.connect(self.path)
        self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone()[0], 0)
        scheduler.prepare(db)

        # Dimanche 27/12 : une annonce collective ; lundi 28/12 : six rappels individuels
        # (tâches du cycle 27/12, absentes de l'ancienne table tm_tasks).
        dimanche = scheduler.reconcile(db, date(2026, 12, 27), "every2", True)
        self.assertEqual(dimanche["created"], 1)
        lundi = scheduler.reconcile(db, date(2026, 12, 28), "every2", True)
        self.assertEqual(lundi["created"], 6)

        file = scheduler.queue(db, date(2026, 12, 28))
        self.assertEqual(
            sorted(a["task_id"] for a in file),
            sorted(f"cleaning:2026-12-27:{t}" for t in
                   ("bathroom", "common", "kitchen", "mop", "toilets", "vacuum_deep")),
        )
        self.assertEqual(sorted({a["assigned_to"] for a in file}), ["Alex", "Bruno", "Chris"])
        db.close()

    def test_sans_cle_etrangere_desactivee_l_ecriture_echouerait(self):
        # Preuve que la désactivation est nécessaire : l'ancienne table n'a pas le tour.
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA foreign_keys=ON")
        tl.rebrancher(db)
        import scheduler
        scheduler.prepare(db)

        with self.assertRaises(sqlite3.IntegrityError):
            db.execute(
                "INSERT INTO sch_daily_actions (action_key, task_id, action_kind, action_day, target_day, "
                "created_at, updated_at) VALUES ('k', 'cleaning:2026-12-27:mop', 'cleaning_reminder', "
                "'2026-12-28', '2027-01-02', 'a', 'a')"
            )

    def test_cleaning_outcomes_et_echeance_avancee(self):
        import cleaning_outcomes

        db = sqlite3.connect(self.path)
        tl.rebrancher(db)
        cycles = {c["sunday"]: c for c in cleaning_outcomes.load_cycles(db)}

        self.assertEqual(sorted(cycles), ["2026-12-13", "2026-12-27"])
        # Le cycle du 13/12 ne montre pas la tâche annulée (mop).
        self.assertEqual(len(cycles["2026-12-13"]["tasks"]), 5)
        self.assertEqual(len(cycles["2026-12-27"]["tasks"]), 6)
        self.assertEqual(cycles["2026-12-13"]["deadline"], "2026-12-19")
        # Échéance avancée au jeudi 31/12, lue dans tg_cycle_overrides (vue sur tr_cycles).
        self.assertEqual(cycles["2026-12-27"]["deadline"], "2026-12-31")

    def test_hk_etat_lit_le_nouveau_moteur(self):
        resultat = lancer(ROOT / "scripts" / "hk_etat.py", self.path, "--on", "2026-12-28")
        self.assertEqual(resultat.returncode, 0, resultat.stderr[-500:])
        self.assertIn("Cycle du dimanche 2026-12-27", resultat.stdout)
        self.assertIn("Cycle du dimanche 2026-12-13", resultat.stdout)

    def test_hk_etat_sans_bascule_lit_l_ancien(self):
        dossier = tempfile.TemporaryDirectory()

        try:
            base = creer_base(dossier.name, bascule=False)
            resultat = lancer(ROOT / "scripts" / "hk_etat.py", base, "--on", "2026-12-28")
            self.assertEqual(resultat.returncode, 0, resultat.stderr[-500:])
            self.assertIn("Cycle du dimanche 2026-12-13", resultat.stdout)
            self.assertNotIn("Cycle du dimanche 2026-12-27", resultat.stdout)
        finally:
            dossier.cleanup()


# ============================================================
# LES ANCIENS ÉCRIVAINS REFUSENT APRÈS LA BASCULE
# ============================================================

CLEANING = ENGINE / "cleaning_admin.py"
OBLIGATIONS = ENGINE / "obligations_admin.py"
AGREEMENTS = ENGINE / "agreements_admin.py"
GENERATOR = ENGINE / "task_generator.py"
MANAGER = ENGINE / "task_manager.py"

# (libellé, script, arguments) : chaque commande est lancée en simulation puis,
# quand elle l'accepte, avec --apply ; elle doit refuser les deux fois.
REFUSEES = [
    ("cleaning_admin.cancel-cycle", CLEANING, ["cancel-cycle", "--sunday", "2026-12-27"]),
    ("cleaning_admin.freeze-plan", CLEANING,
     ["freeze-plan", "--base-sunday", "2026-12-27", "--previous-sunday", "2026-12-13", "--previous-source", "x"]),
    ("cleaning_admin.freeze-variants", CLEANING, ["freeze-variants"]),
    ("cleaning_admin.auto-freeze", CLEANING, ["auto-freeze", "--on", "2026-12-27"]),
    ("cleaning_admin.set-deadline", CLEANING,
     ["set-deadline", "--sunday", "2026-12-27", "--deadline", "2026-12-30"]),
    ("cleaning_admin.revert", CLEANING, ["revert", "--operation-key", "x"]),
    ("obligations_admin.seed", OBLIGATIONS, ["seed"]),
    ("obligations_admin.override", OBLIGATIONS,
     ["override", "add", "--day", "2026-12-30", "--member", "Bruno"]),
    ("obligations_admin.baseline", OBLIGATIONS, ["baseline", "--obligation", "shutters"]),
    ("obligations_admin.void", OBLIGATIONS, ["void", "--event-id", "1000007"]),
    ("obligations_admin.reopen-cleaning", OBLIGATIONS,
     ["reopen-cleaning", "--task-id", "cleaning:2026-12-13:kitchen"]),
    ("agreements_admin.revert", AGREEMENTS, ["revert", "--id", "1"]),
    ("task_generator.cleaning", GENERATOR, ["cleaning", "--sunday", "2026-12-27"]),
    ("task_manager.create", MANAGER,
     ["create", "bathroom", "--member", "Alex", "--due-at", "2027-01-09T12:00:00+01:00",
      "--task-id", "cleaning:2027-01-10:bathroom", "--event-key", "create:x"]),
    ("task_manager.start", MANAGER, ["start", "cleaning:2026-12-27:mop", "--by", "Alex", "--event-key", "s:x"]),
    ("task_manager.complete", MANAGER,
     ["complete", "cleaning:2026-12-27:mop", "--by", "Alex", "--event-key", "c:x"]),
    ("task_manager.cancel", MANAGER, ["cancel", "cleaning:2026-12-27:mop", "--by", "Alex", "--event-key", "n:x"]),
]

COMMANDES_REFUSEES = [libelle for libelle, _s, _a in REFUSEES] + [
    "task_generator.cleaning --apply",
    "obligations_admin.revert",
    "agreements_admin.undo",
]


class RefusTests(Base):

    def test_chaque_commande_refuse_sans_rien_ecrire(self):
        for libelle, script, arguments in REFUSEES:
            for supplement in ([], ["--apply"]):
                if supplement and libelle.startswith(("task_manager.", "agreements_admin.revert")):
                    continue

                avant = empreinte(self.path)
                resultat = lancer(script, self.path, *arguments, *supplement)
                self.assertEqual(resultat.returncode, 1, f"{libelle} {supplement} : {resultat.stderr[-300:]}")
                self.assertIn(REFUS, resultat.stderr, libelle)
                self.assertEqual(resultat.stdout.strip(), "", libelle)
                self.assertEqual(empreinte(self.path), avant, f"{libelle} {supplement} a écrit")

    def test_fonctions_de_refus(self):
        db = sqlite3.connect(self.path)

        for libelle in COMMANDES_REFUSEES:
            self.assertEqual(tl.refus_apres_bascule(db, libelle), REFUS, libelle)

        with self.assertRaises(tl.BasculeFaite) as ctx:
            tl.exiger_avant_bascule(self.path, "cleaning_admin.cancel-cycle")

        self.assertEqual(str(ctx.exception), REFUS)
        self.assertIsInstance(ctx.exception, ValueError)

    def test_exiger_base_absente_ne_leve_pas(self):
        tl.exiger_avant_bascule(self.dir / "absente.sqlite", "x")

    def test_task_generator_apply_refuse_aussi_par_la_fonction(self):
        import task_generator

        db = task_generator.connect(self.path)

        with self.assertRaises(tl.BasculeFaite):
            task_generator.generate(db, date(2026, 12, 27), True)

        db.close()

    def test_task_manager_fonctions(self):
        import task_manager

        db = task_manager.connect(self.path)

        with self.assertRaises(tl.BasculeFaite):
            task_manager.create(
                db, "bathroom", "Alex", "2027-01-09T12:00:00+01:00", "cleaning:2027-01-10:bathroom", "create:y",
            )

        with self.assertRaises(tl.BasculeFaite):
            task_manager.transition(db, "cleaning:2026-12-27:mop", "complete", "Alex", "c:y")

        db.close()

    def test_task_manager_lecture_et_init_restent_permis(self):
        avant = empreinte(self.path)
        liste = lancer(MANAGER, self.path, "list")
        self.assertEqual(liste.returncode, 0, liste.stderr[-300:])
        self.assertEqual(len(json.loads(liste.stdout)), 12)
        init = lancer(MANAGER, self.path, "init")
        self.assertEqual(init.returncode, 0, init.stderr[-300:])
        self.assertEqual(empreinte(self.path), avant)

    def test_ce_qui_ne_touche_pas_aux_tours_reste_permis(self):
        # set-holiday-label (libellé des fêtes) : jamais refusé par la bascule.
        resultat = lancer(CLEANING, self.path, "set-holiday-label", "--sunday", "2026-12-27",
                          "--label", "les fêtes de Noël et du Nouvel An")
        self.assertNotIn(REFUS, resultat.stderr)
        self.assertEqual(resultat.returncode, 0, resultat.stderr[-400:])

        # show-plan (lecture), status, delivery-status, revoke : pas de refus de bascule.
        for script, arguments in (
            (CLEANING, ["show-plan", "--count", "1"]),
            (OBLIGATIONS, ["status"]),
            (OBLIGATIONS, ["delivery-status"]),
            (AGREEMENTS, ["revoke", "--id", "1"]),
        ):
            resultat = lancer(script, self.path, *arguments)
            self.assertNotIn(REFUS, resultat.stderr, " ".join(arguments))

    def test_obligations_apres_bascule_migrate_status_et_messages(self):
        # Les commandes gardées lisent les vues et n'ont besoin d'écrire dans aucun tour.
        migrate = lancer(OBLIGATIONS, self.path, "migrate", "--apply")
        self.assertEqual(migrate.returncode, 0, migrate.stderr[-400:])

        status = lancer(OBLIGATIONS, self.path, "status", "--on", "2026-12-28")
        self.assertEqual(status.returncode, 0, status.stderr[-400:])

        # Le fait du 21/12 (volets, Bruno) vient du nouveau moteur : l'état le voit.
        resume = json.loads(status.stdout)
        self.assertIn("shutters", json.dumps(resume, ensure_ascii=False))

        prepare = lancer(OBLIGATIONS, self.path, "prepare-obligation-messages", "--on", "2026-12-28")
        self.assertNotIn(REFUS, prepare.stderr)

    def test_revert_d_obligations_et_undo_d_accords(self):
        # Les migrations restent possibles après la bascule.
        migration = lancer(AGREEMENTS, self.path, "migrate", "--apply")
        self.assertEqual(migration.returncode, 0, migration.stderr[-400:])

        db = sqlite3.connect(self.path)
        db.execute(
            "INSERT INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at, reverted_by) "
            "VALUES ('op-seed', 'seed', '{}', 'test', 't', '2026-12-20T10:00:00+01:00', NULL), "
            "('op-switch', 'switch', '{}', 'test', 't', '2026-12-20T10:00:00+01:00', NULL), "
            "('op-agr', 'agreement_revert', '{}', 'test', 't', '2026-12-20T10:00:00+01:00', NULL), "
            "('op-revoke', 'agreement_revoke', '{}', 'test', 't', '2026-12-20T10:00:00+01:00', NULL)"
        )
        db.commit()
        db.close()

        # Annuler une opération qui a écrit des tours : refusé.
        seed = lancer(OBLIGATIONS, self.path, "revert", "--operation-key", "op-seed")
        self.assertEqual(seed.returncode, 1)
        self.assertIn(REFUS, seed.stderr)

        # Annuler un interrupteur : toujours permis (aucun tour touché).
        interrupteur = lancer(OBLIGATIONS, self.path, "revert", "--operation-key", "op-switch")
        self.assertNotIn(REFUS, interrupteur.stderr)

        # Accords : annuler un échange appliqué est refusé ; rétablir un accord retiré ne l'est pas.
        accord = lancer(AGREEMENTS, self.path, "undo", "--operation-key", "op-agr")
        self.assertNotIn("Opération inconnue", accord.stderr)
        self.assertIn(REFUS, accord.stderr)
        retire = lancer(AGREEMENTS, self.path, "undo", "--operation-key", "op-revoke")
        self.assertNotIn(REFUS, retire.stderr)


# ============================================================
# L'ORCHESTRATEUR
# ============================================================

class OrchestrateurTests(Base):

    def test_apres_bascule_ni_gel_ni_generation_et_scheduler_actif(self):
        orchestrator = ENGINE / "orchestrator.py"
        resultat = lancer(orchestrator, self.path, "run-once", "--on", "2026-12-27")
        self.assertEqual(resultat.returncode, 0, resultat.stderr[-500:])
        bilan = json.loads(resultat.stdout)

        self.assertTrue(bilan["cleaning_week"])
        self.assertEqual(bilan["variants_freeze"]["status"], "skipped")
        self.assertEqual(bilan["generator"]["status"], "skipped")
        self.assertIn("Bascule des tours faite", resultat.stderr)
        # Le scheduler lit le nouveau moteur : une annonce collective ce dimanche.
        self.assertEqual(bilan["scheduler"]["created"], 1)
        self.assertTrue(bilan["scheduler"]["dry_run"])
        self.assertEqual(bilan["messages_sent"], 0)
        # Simulation : aucune ligne n'a changé, hors la création idempotente de sch_daily_actions.
        db = sqlite3.connect(self.path)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM sch_daily_actions").fetchone()[0], 0)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tr_tours").fetchone()[0], 18)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM main.tm_tasks").fetchone()[0], 1)
        db.close()

    def test_apply_apres_bascule_ecrit_seulement_les_actions(self):
        orchestrator = ENGINE / "orchestrator.py"
        resultat = lancer(orchestrator, self.path, "run-once", "--on", "2026-12-28", "--apply")
        self.assertEqual(resultat.returncode, 0, resultat.stderr[-500:])
        bilan = json.loads(resultat.stdout)
        self.assertEqual(bilan["generator"]["status"], "skipped")
        self.assertEqual(bilan["scheduler"]["created"], 6)

        db = sqlite3.connect(self.path)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM sch_daily_actions").fetchone()[0], 6)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM main.tm_tasks").fetchone()[0], 1)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tr_tours").fetchone()[0], 18)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tr_evenements").fetchone()[0], 14)


# ============================================================
# A1 : LES LECTEURS DÉSIGNENT LE TITULAIRE ÉCRIT PAR LE MOTEUR
# ============================================================

class TitulaireDuMoteurTests(Base):

    def poser(self, db, tache, jour, titulaire, etat):
        db.execute(
            "INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine) "
            "VALUES (?, ?, 'quotidien', NULL, ?, (SELECT id FROM members WHERE name = ?), ?, 'moteur')",
            (f"p:{tache}:{jour}", tache, jour, titulaire, etat),
        )

    def test_tours_du_moteur_inactif_sans_bascule(self):
        dossier = tempfile.TemporaryDirectory()

        try:
            base = creer_base(dossier.name, bascule=False)
            db = sqlite3.connect(base)
            self.assertIsNone(tl.tours_du_moteur(db))
            db.close()
        finally:
            dossier.cleanup()

    def test_apres_un_rate_les_lecteurs_suivent_le_tour_ouvert(self):
        import obligation_rules as rules
        import obligations_admin
        import obligations_prepare

        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        # Aspirateur : un raté au nom de Bruno, puis le tour ouvert de Alex.
        self.poser(db, "aspirateur", "2026-12-24", "Bruno", "raté")
        self.poser(db, "aspirateur", "2026-12-26", "Alex", "prévu")
        # Textiles : le samedi 2026-12-26 a un titulaire changé par un rattrapage.
        self.poser(db, "textiles", "2026-12-26", "Chris", "prévu")
        db.commit()
        tl.rebrancher(db)

        moteur = tl.tours_du_moteur(db)
        self.assertEqual([t["titulaire"] for t in moteur["vacuum_regular"]][-2:], ["Bruno", "Alex"])

        config = rules.load_config()
        etats = obligations_admin.states_now(db, config, "2026-12-27")
        self.assertEqual(etats["vacuum_regular"]["prochain"], "Alex")

        rappel = rules.cadence_reminder(
            config, "vacuum_regular", obligations_prepare.load_ledger(db)["events"], (), 0,
            date(2026, 12, 27), (), None, moteur,
        )
        self.assertIsNotNone(rappel)
        self.assertEqual(rappel["holder"], "Alex")

        # Sans le moteur (ancien calcul), le même jour désigne un autre membre : la différence est réelle.
        ancien = rules.cadence_reminder(
            config, "vacuum_regular", obligations_prepare.load_ledger(db)["events"], (), 0,
            date(2026, 12, 27), (), None, None,
        )
        self.assertNotEqual(ancien["holder"], "Alex")

        # Textiles : le titulaire écrit pour ce samedi l'emporte sur la rotation.
        self.assertEqual(rules.saturday_turn(config, "laundry", date(2026, 12, 26), moteur)["holder"], "Chris")
        self.assertEqual(
            rules.next_saturday_turn(config, "laundry", date(2026, 12, 26), moteur)["holder"], "Chris",
        )
        db.close()


    def test_relances_apres_le_passage_lie_du_grand_menage(self):
        """
        Le passage d'aspirateur du grand ménage a soldé le
        tour d'entretien ouvert (27/12, Chris) ; les tours écrits ensuite fixent le
        premier rappel (jour du tour), le rappel final (jour du tour + marge) et les
        tours manqués. Chacun a un premier rappel avant le final et avant d'être
        compté raté ; les rappels suivent les tours, pas l'ancien calcul.
        """

        import obligation_rules as rules
        import obligations_prepare

        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row

        def membre(nom):
            return db.execute("SELECT id FROM members WHERE name = ?", (nom,)).fetchone()[0]

        def passage(cle, jour, nom, titulaire, origine, etat="fait", le=None, jour_declare=None):
            db.execute(
                "INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, origine) "
                "VALUES (?, 'aspirateur', 'quotidien', NULL, ?, ?, ?, ?, ?)",
                (cle, jour, membre(titulaire), membre(nom), etat, origine),
            )
            tour = db.execute("SELECT id FROM tr_tours WHERE cle = ?", (cle,)).fetchone()[0]
            db.execute(
                "INSERT INTO tr_evenements (tour_id, action, acteur_id, le, source, motif, cle) "
                "VALUES (?, 'fait', ?, ?, 'private', ?, ?)",
                (tour, membre(nom), le or f"{jour}T10:00:00+01:00", json.dumps({"jour": jour_declare or jour}), f"done:vacuum_regular:{cle}"),
            )

        # Bruno passe le 24/12 ; Bruno passe l'aspirateur du grand ménage le 28/12 (tour du 27/12 de Chris couvert).
        passage("q:passage-24", "2026-12-24", "Bruno", "Bruno", "déclaration")
        # Le passage du grand ménage ne remplace personne. Le tour d'entretien de
        # Chris est seulement couvert (annulé, donc absent des tours lus) et le passage compte pour
        # Bruno par un tour fait lié.
        passage(
            "q:declare:cleaning:2026-12-27:vacuum_deep:aspirateur", "2026-12-28", "Bruno", "Bruno", "déclaration",
            le="2026-12-28T10:00:00+01:00",
        )
        db.commit()
        tl.rebrancher(db)

        config = rules.load_config()
        marge = timedelta(days=1)

        def tours_au(jour):
            # Tours écrits par le moteur, tels qu'il les avait écrits ce jour-là (écrit le, jour, titulaire, dernier jour utile).
            ecrits = [
                ("2026-12-31", "Alex", "2026-12-28", None),
                ("2027-01-02", "Bruno", "2027-01-02", None),
                ("2027-01-04", "Chris", "2027-01-04", None),
            ]
            resultat = []

            for tour_jour, titulaire, ecrit_le, fixe in ecrits:
                if ecrit_le is not None and jour < ecrit_le:
                    continue

                etat = fixe or (
                    "prévu" if date.fromisoformat(jour) <= date.fromisoformat(tour_jour) + marge else "raté"
                )
                resultat.append({"jour": tour_jour, "titulaire": titulaire, "etat": etat, "origine": "moteur"})

            return {"vacuum_regular": resultat, "laundry": []}

        rappels = []
        journal = []
        ledger = obligations_prepare.load_ledger(db)
        jour = date(2026, 12, 28)

        while jour <= date(2027, 1, 4):
            iso = jour.isoformat()
            rappel = rules.cadence_reminder(
                config, "vacuum_regular", ledger["events"], (), 0, jour, rappels, None, tours_au(iso),
            )

            if rappel is not None:
                rappels.append({"obligation": "vacuum_regular", "member": rappel["holder"], "day": iso})
                journal.append((iso, rappel["holder"], rappel["stage"], rappel["deadline"], rappel["missed_count"]))

            jour += timedelta(days=1)

        self.assertEqual(journal, [
            ("2026-12-31", "Alex", "first", "2027-01-01", 0),
            ("2027-01-01", "Alex", "final", "2027-01-01", 0),
            ("2027-01-02", "Bruno", "first", "2027-01-03", 0),
            ("2027-01-03", "Bruno", "final", "2027-01-03", 0),
            ("2027-01-04", "Chris", "first", "2027-01-05", 0),
        ])

        # Alex, compté raté le 02/01, est annoncé à son prochain premier rappel (aucun rappel parti depuis).
        etat = rules.cadence_replay(
            config, "vacuum_regular", ledger["events"], (), 0, date(2027, 1, 4), rappels, None, tours_au("2027-01-04"),
        )
        self.assertEqual(etat["missed"]["Alex"], 1)
        self.assertEqual(etat["missed"]["Bruno"], 1)
        self.assertEqual(etat["announce"].get("Alex"), 1)
        self.assertEqual(etat["holder"], "Chris")

        # Un rappel final n'est jamais le premier : sans premier rappel parti, le jour de l'échéance
        # c'est encore un premier rappel, et le tour suivant est compté raté quand même (règle écrite).
        sans_premier = rules.cadence_reminder(
            config, "vacuum_regular", ledger["events"], (), 0, date(2027, 1, 1), [], None, tours_au("2027-01-01"),
        )
        self.assertEqual(sans_premier["stage"], "first")
        self.assertEqual(sans_premier["deadline"], "2027-01-01")
        db.close()


if __name__ == "__main__":
    unittest.main()
