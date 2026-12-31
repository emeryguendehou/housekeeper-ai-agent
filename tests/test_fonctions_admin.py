"""
Interrupteurs par fonction (E01-REQ-27 et 28, INV-10) : engine/fonctions.py et
engine/fonctions_admin.py, sur des bases temporaires. Aucune donnée réelle.
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
ENGINE = ROOT / "engine"
CASES = ROOT / "tests" / "fixtures" / "fonctions_cases.json"

sys.path.insert(0, str(ENGINE))

import audit_log  # noqa: E402
import fonctions  # noqa: E402
import obligations_prepare  # noqa: E402

# Fonctions de l'agent proactif : présentes ou non dans la liste.
FONCTIONS_NEUVES = ("contexte_complet", "comptes_justes", "demandes", "agent_proactif", "rafales")
# Socle S0 du plan final (30/12) : fonctions des epics E05 à E11, éteintes par défaut.
FONCTIONS_S0 = (
    "tri_sortie", "mesures_tri", "accord", "garde_consignes", "effacement_complet", "briques",
    "verification", "regles_visibles", "regles_source_unique", "regles_adoptees", "accueil_foyer",
    "arrivees_departs", "planning_appris", "planning_questions",
)
FONCTIONS_NEUVES += FONCTIONS_S0
# Intégration du 31/12 : autre date (E04 R5) et état envoyé sans l'IA (R6), éteintes par défaut.
FONCTIONS_NEUVES += ("remplacants_autre_date", "etat_direct")

CONFIG = fonctions.load_config()
NAMES = [entry["nom"] for entry in CONFIG]
OLD_NAMES = sorted({old for entry in CONFIG for old in entry["anciens"]})
ANCIENS_NEUFS = [old for entry in CONFIG if entry["nom"] in FONCTIONS_NEUVES for old in entry["anciens"]]
VARIABLES = {
    name: value for entry in CONFIG for name, value in entry["variables"].items()
}


def make_db(path, off=(), variables=None, audit=True):
    db = sqlite3.connect(path)
    db.executescript(
        "CREATE TABLE ob_switches (name TEXT PRIMARY KEY, "
        "enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), "
        "operation_key TEXT NOT NULL, updated_at TEXT NOT NULL);"
    )

    for name in OLD_NAMES:
        db.execute(
            "INSERT INTO ob_switches VALUES (?, ?, 'test', 'x')",
            (name, 0 if name in off else 1),
        )

    if audit:
        for sql in audit_log.SCHEMA.values():
            db.execute(sql)

        for name, value in {**VARIABLES, **(variables or {})}.items():
            db.execute(
                "INSERT INTO hk_audit_state VALUES (?, ?, 'x')", (f"env:{name}", value)
            )

    db.commit()
    db.close()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "housekeeper.sqlite"
        self.addCleanup(self.tmp.cleanup)

    def run_admin(self, *args, expected=0):
        process = subprocess.run(
            [sys.executable, "-B", str(ENGINE / "fonctions_admin.py"),
             "--db", str(self.db), *args],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(process.returncode, expected, process.stdout + process.stderr)

        return json.loads(process.stdout) if process.stdout.strip() else process.stderr

    def query(self, sql, *params):
        db = sqlite3.connect(self.db)

        try:
            return db.execute(sql, params).fetchall()
        finally:
            db.close()

    def execute(self, sql, *params):
        db = sqlite3.connect(self.db)

        try:
            db.execute(sql, params)
            db.commit()
        finally:
            db.close()

    def switches(self):
        db = sqlite3.connect(self.db)

        try:
            return fonctions.load_switches(db)
        finally:
            db.close()

    def audit_lines(self):
        return self.query(
            "SELECT name, before_value, after_value, origin FROM hk_audit_log "
            "ORDER BY id"
        )


class ConfigTest(unittest.TestCase):
    def test_vingt_trois_fonctions_et_quarante_trois_anciens_noms(self):
        # E02 story 2.2 : silence_fetes (messages.silence_fetes) s'ajoute aux 21.
        # E02 story 2.5 : rappels_avancement (messages.rappels_avancement) s'ajoute.
        # E04 T1 : absences (absences.declare) s'ajoute.
        # E04 T2 : absences_grand_menage (absences.cleaning) s'ajoute.
        # E04 T3 : remplacants (replacement.search) s'ajoute.
        # E04 T4 : remplacants_grand_menage (replacement.cleaning) s'ajoute.
        # E02 story 2.6 : regroupement (messages.regroupement) s'ajoute ; story 2.7 : aspirateur_jour_meme
        # (messages.aspirateur_jour_meme).
        # E04 T5 : vacances (absences.holiday) s'ajoute.
        # Les fonctions de l'agent proactif s'ajoutent à ces 33 à mesure qu'elles entrent dans la liste.
        self.assertEqual(len([name for name in NAMES if name not in FONCTIONS_NEUVES]), 33)
        self.assertEqual(len(OLD_NAMES), 53 + len(ANCIENS_NEUFS))

    def test_aucun_mode_d_installation_n_est_une_fonction(self):
        forbidden = (
            "HOUSEKEEPER_DELIVERY", "OBSERVATION_", "WHATSAPP_TEST_", "SCHEDULER_APPLY"
        )

        for name in VARIABLES:
            self.assertFalse(name.startswith(forbidden), name)

    def test_cas_partages_avec_l_agent(self):
        for case in json.loads(CASES.read_text(encoding="utf-8"))["cases"]:
            on = {
                name: name not in case["eteintes"]
                for name in NAMES if name not in case["absentes"]
            }
            derived = fonctions.derive(CONFIG, on)

            self.assertEqual(
                sorted(name for name, value in derived.items() if not value),
                case["anciens_eteints"], case["name"],
            )


class SocleS0Test(Base):
    def test_migration_d_une_base_en_service_les_cree_eteintes(self):
        # ob_switches en service ne connaît aucun de leurs noms : migrate ne les allume jamais.
        make_db(self.db)
        for entry in CONFIG:
            if entry["nom"] in FONCTIONS_S0:
                self.assertTrue(entry["anciens"], entry["nom"])
                for old in entry["anciens"]:
                    self.execute("DELETE FROM ob_switches WHERE name = ?", old)

        self.run_admin("migrate", "--apply")

        self.assertEqual(
            sorted(row[0] for row in self.query("SELECT nom FROM sw_fonctions WHERE allumee = 0")),
            sorted(FONCTIONS_S0),
        )

    def test_les_deux_chargeurs_lisent_les_memes_schemas(self):
        import fonctions_admin

        text = (ROOT / "app" / "src" / "fonctions.js").read_text(encoding="utf-8")
        block = text.split("SCHEMAS_SUITE = Object.freeze([", 1)[1].split("]", 1)[0]
        js = [item.strip().strip("'") for item in block.split(",") if item.strip()]

        self.assertEqual(js, list(fonctions_admin.SCHEMAS_SUITE))

        for name in js:
            self.assertTrue((ROOT / "schema" / name).exists(), name)

    def test_tous_les_schemas_s_appliquent_deux_fois(self):
        import fonctions_admin

        make_db(self.db)
        db = sqlite3.connect(self.db, isolation_level=None)

        try:
            fonctions_admin.apply_schema(db)
            first = db.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()
            fonctions_admin.apply_schema(db)
            self.assertEqual(
                db.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall(), first
            )
        finally:
            db.close()

        tables = {name for kind, name, _ in first if kind == "table"}

        for name in ("cf_accord_demandes", "cf_accord_journal", "cf_effacements", "br_journal",
                     "br_mesures", "vf_questions", "fo_foyer", "fo_habitudes"):
            self.assertIn(name, tables)


class MigrateTest(Base):
    def test_avant_migration_ob_switches_est_lue_comme_avant(self):
        make_db(self.db, off=("shutters.tools",))

        switches = self.switches()

        self.assertFalse(switches["shutters.tools"])
        self.assertTrue(switches["shutters.reminders"])

    def test_apercu_sans_ecriture_puis_migration_idempotente_et_verifiee(self):
        make_db(self.db)
        before = self.db.read_bytes()

        preview = self.run_admin("migrate")

        self.assertTrue(preview["dry_run"])
        self.assertEqual(preview["tables_a_creer"], ["sw_fonctions", "wa_entree", "wa_sortie"])
        self.assertEqual(self.db.read_bytes(), before)

        applied = self.run_admin("migrate", "--apply")

        self.assertEqual(applied["lignes_ajoutees"], len(NAMES))
        self.assertEqual(self.query("SELECT COUNT(*) FROM sw_fonctions WHERE allumee = 1"), [(len(NAMES),)])
        self.assertEqual(len(self.audit_lines()), len(NAMES))

        again = self.run_admin("migrate", "--apply")

        self.assertTrue(again["nothing_to_do"])
        self.assertEqual(len(self.audit_lines()), len(NAMES))

        verified = self.run_admin("verifier")

        self.assertEqual(verified["anciens_noms"], 53 + len(ANCIENS_NEUFS))
        self.assertEqual(verified["identiques"], 53 + len(ANCIENS_NEUFS))

    def test_un_ancien_interrupteur_eteint_eteint_sa_fonction(self):
        make_db(self.db, off=("reactions.context",))

        self.run_admin("migrate", "--apply")

        self.assertEqual(
            self.query("SELECT nom FROM sw_fonctions WHERE allumee = 0"), [("reactions",)]
        )

        switches = self.switches()

        self.assertFalse(switches["reactions"])
        self.assertFalse(switches["reactions.done"])
        # La différence est signalée, la sortie est en erreur.
        report = self.run_admin("verifier", expected=1)
        self.assertEqual(
            [gap["nom"] for gap in report["ecarts"]], ["reactions", "reactions.done"]
        )

    def test_variable_d_origine_fausse(self):
        make_db(self.db, variables={"HOUSEKEEPER_GROUP_GATE_MODE": "shadow"})

        self.run_admin("migrate", "--apply")

        self.assertEqual(
            self.query("SELECT nom FROM sw_fonctions WHERE allumee = 0"),
            [("conversation_groupe",)],
        )

    def test_la_base_decide_meme_si_la_variable_dit_le_contraire(self):
        make_db(self.db)
        self.run_admin("migrate", "--apply")
        self.execute(
            "UPDATE hk_audit_state SET value = 'false' "
            "WHERE name = 'env:HOUSEKEEPER_OBLIGATIONS_ENABLED'"
        )

        self.assertTrue(self.switches()["shutters.tools"])
        self.assertEqual(self.run_admin("status")["eteintes"], 0)
        self.assertTrue(self.run_admin("migrate", "--apply")["nothing_to_do"])

    def test_les_lignes_deja_presentes_sont_gardees(self):
        make_db(self.db)
        self.run_admin("migrate", "--apply")
        self.run_admin("set", "volets", "off", "--apply")

        self.run_admin("migrate", "--apply")

        self.assertEqual(
            self.query("SELECT allumee FROM sw_fonctions WHERE nom = 'volets'"), [(0,)]
        )

    def test_sans_journal_d_audit_aucune_ecriture(self):
        make_db(self.db, audit=False)
        before = self.db.read_bytes()

        self.assertIn("Journal d'audit absent", self.run_admin("migrate", "--apply", expected=1))
        self.assertIn("Journal d'audit absent", self.run_admin("set", "volets", "off", "--apply", expected=1))
        self.assertEqual(self.db.read_bytes(), before)

    def test_declencheurs_sans_journal_refusent_l_ecriture(self):
        make_db(self.db, audit=False)
        import fonctions_admin

        db = sqlite3.connect(self.db)
        fonctions_admin.apply_schema(db)

        with self.assertRaises(sqlite3.OperationalError):
            db.execute("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) "
                       "VALUES ('volets', 1, 'k', 'x')")

        db.close()


class SetAndStatusTest(Base):
    def setUp(self):
        super().setUp()
        make_db(self.db)
        self.run_admin("migrate", "--apply")

    def test_eteindre_ecrit_une_seule_ligne_d_audit(self):
        start = len(self.audit_lines())

        preview = self.run_admin("set", "volets", "off")

        self.assertTrue(preview["dry_run"])
        self.assertEqual(len(self.audit_lines()), start)

        self.run_admin("set", "volets", "off", "--apply")

        self.assertEqual(
            self.audit_lines()[start:],
            [("fonction volets", "allumée", "éteinte", "sw_fonctions")],
        )

        again = self.run_admin("set", "volets", "off", "--apply")

        self.assertTrue(again["nothing_to_do"])
        self.assertEqual(len(self.audit_lines()), start + 1)

        switches = self.switches()

        self.assertFalse(switches["shutters.tools"])
        self.assertFalse(switches["shutters.reminders"])
        self.assertTrue(switches["obligations.prepare"])

    def test_etat_montre_chaque_fonction_et_l_absente_est_eteinte(self):
        self.execute("DELETE FROM sw_fonctions WHERE nom = 'bilans'")

        status = self.run_admin("status")

        self.assertEqual(sorted(status["fonctions"]), sorted(NAMES))
        self.assertEqual(status["fonctions"]["bilans"], "éteinte")
        self.assertEqual(status["fonctions"]["volets"], "allumée")
        # Toutes allumées par la migration d'une base dont tous les anciens interrupteurs le sont, sauf « bilans ».
        self.assertEqual((status["allumees"], status["eteintes"]), (len(NAMES) - 1, 1))

    def test_fonction_inconnue_refusee(self):
        self.assertIn(
            "Fonction inconnue", self.run_admin("set", "volet", "off", "--apply", expected=1)
        )

    def test_lecteurs_python_suivent_sw_fonctions(self):
        self.run_admin("set", "volets", "off", "--apply")

        db = sqlite3.connect(self.db)
        db.row_factory = sqlite3.Row
        switches = obligations_prepare.load_switches(db)
        db.close()

        self.assertFalse(switches["shutters.tools"])
        self.assertTrue(switches["laundry.tools"])

    def test_liste_illisible_tout_est_eteint(self):
        db = sqlite3.connect(self.db)

        try:
            self.assertEqual(
                fonctions.load_switches(db, Path(self.tmp.name) / "absent.json"), {}
            )
        finally:
            db.close()

    def test_l_ancienne_commande_renvoie_vers_la_nouvelle(self):
        def obligations(*args):
            return subprocess.run(
                [sys.executable, "-B", str(ENGINE / "obligations_admin.py"),
                 "--db", str(self.db), *args],
                capture_output=True, text=True, check=False,
            )

        migrated = obligations("migrate", "--apply")
        self.assertEqual(migrated.returncode, 0, migrated.stdout + migrated.stderr)

        process = obligations("switch", "--name", "shutters.tools", "--off")

        self.assertNotEqual(process.returncode, 0)
        self.assertIn("fonctions_admin.py set", process.stderr)


if __name__ == "__main__":
    unittest.main()
