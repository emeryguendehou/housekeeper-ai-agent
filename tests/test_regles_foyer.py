"""E02 story 2.9 et E05 story 5.2 : règles écrites une seule fois (fonction
regles_source_unique). Base temporaire, aucune vraie base, aucun envoi."""

import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cycle_deadlines  # noqa: E402
import jours_silence  # noqa: E402
import notification_manager as nm  # noqa: E402
import notification_texts  # noqa: E402
import obligation_rules  # noqa: E402
import regles_foyer  # noqa: E402

CONFIG = ROOT / "config" / "obligations.json"
JOUR = date(2027, 1, 5)
DEFAUTS = {"debut": "10:00", "fin": "21:00", "semaine": "18:00", "week_end": "10:00"}


def datee(valeur, depuis="2026-11-29"):
    return {"valeur": valeur, "depuis": depuis, "pourquoi": "Essai."}


def regles_de_base():
    """Les valeurs de regles/base.yaml utiles ici (Python ne lit pas le YAML)."""

    taches = {
        code: {"taille": datee(taille), "rang": datee(rang)}
        for code, taille, rang in (
            ("bathroom", "grosse", 1), ("kitchen", "grosse", 2), ("common", "grosse", 3),
            ("toilets", "petite", 1), ("vacuum_deep", "petite", 2), ("mop", "petite", 3),
        )
    }
    taches["bathroom"]["inclut"] = [datee(["textiles"], "2026-12-13")]

    return {
        "cycle": {"ancre": datee("2026-11-29"), "rythme": datee(14)},
        "taches": taches,
        "tours_quotidien": {
            "volets": {"ancre": datee("2026-11-30", "2026-11-30")},
            "textiles": {"ancre": datee("2026-12-12", "2026-12-12")},
            "aspirateur": {"mode": datee("equilibre", "2026-12-10"), "rythme": datee(3), "marge": datee(1)},
            "poubelles": {"seuil": datee(3), "comptes_depuis": datee("2026-11-30", "2026-11-30")},
            "lave_vaisselle": {"seuil": datee(3), "comptes_depuis": datee("2026-11-30", "2026-11-30")},
        },
        "equilibre": {"seuil_retard": datee(3)},
        "fetes_annuelles": datee(["12-24", "12-25", "12-31", "01-01"], "2027-01-03"),
        "messages": {
            "silence": datee(["2026-12-31", "2027-01-01"], "2026-12-23"),
            "rappels_jours": datee(["lundi", "mercredi", "vendredi", "samedi"]),
            "rappels_avancement_jours": datee(["mercredi", "vendredi"]),
            "rappels_plafond": datee(4),
            "envoi_debut": datee("10:00"), "envoi_fin": datee("21:00"),
            "rappel_heure_semaine": datee("18:00"), "rappel_heure_week_end": datee("10:00"),
        },
    }


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.chemin = Path(self.tmp.name) / "essai.sqlite"
        self.db = sqlite3.connect(self.chemin)
        self.db.executescript("""
            CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
            CREATE TABLE fo_membres (foyer_id INTEGER, member_id INTEGER, etat TEXT, ordre INTEGER);
            CREATE TABLE rg_snapshots (id INTEGER PRIMARY KEY, foyer_id INTEGER, regles_json TEXT, valide_le TEXT);
            CREATE TABLE sw_fonctions (nom TEXT PRIMARY KEY, allumee INTEGER);
            INSERT INTO members (id, name) VALUES (1, 'Alex'), (2, 'Bruno'), (3, 'Chris');
            INSERT INTO fo_membres VALUES (1, 1, 'accepté', 1), (1, 2, 'accepté', 2), (1, 3, 'accepté', 3);
        """)
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.db.close)
        self.addCleanup(notification_texts.utiliser_listes, None)

    def regler(self, regles=None, allumee=True):
        self.db.execute("DELETE FROM rg_snapshots")
        self.db.execute(
            "INSERT INTO rg_snapshots (foyer_id, regles_json, valide_le) VALUES (1, ?, '2026-12-31T10:00:00')",
            (json.dumps(regles or regles_de_base()),),
        )

        for nom in ("regles_source_unique", "silence_fetes"):
            self.db.execute("INSERT OR REPLACE INTO sw_fonctions VALUES (?, ?)", (nom, int(allumee)))

        self.db.commit()


class Eteinte(Base):
    def test_rien_ne_change(self):
        regles = regles_de_base()
        regles["messages"]["rappels_plafond"] = datee(9)
        self.regler(regles, allumee=False)

        self.assertIsNone(regles_foyer.regles_en_service(self.chemin))
        self.assertEqual(obligation_rules.load_config(CONFIG, db=self.chemin, jour=JOUR),
                         obligation_rules.load_config(CONFIG))
        self.assertEqual(cycle_deadlines.plafond_rappels(self.db, JOUR), 4)
        self.assertIsNone(cycle_deadlines.jours_de_rappel(self.db, JOUR, "every2"))
        self.assertEqual(nm.heures_envoi(self.db, JOUR), DEFAUTS)


class Allumee(Base):
    def test_valeurs_egales_memes_obligations(self):
        self.regler()
        avant = obligation_rules.load_config(CONFIG)
        apres = obligation_rules.load_config(CONFIG, db=self.chemin, jour=JOUR)

        for cle in ("order", "send_windows"):
            self.assertEqual(apres[cle], avant[cle], cle)

        for cle in ("anchor", "interval_days"):
            self.assertEqual(apres["grand_menage"][cle], avant["grand_menage"][cle])

        self.assertEqual(apres["obligations"]["shutters"]["anchor"], avant["obligations"]["shutters"]["anchor"])
        self.assertEqual(apres["obligations"]["vacuum_regular"]["cadence"],
                         avant["obligations"]["vacuum_regular"]["cadence"])
        self.assertEqual(obligation_rules.seuil_de_retard(apres, "bins"), 3)
        self.assertEqual(obligation_rules.retard_since(apres, "bins", []), "2026-11-30")

        jour = date(2026, 12, 31)

        while jour <= date(2027, 6, 30):
            self.assertEqual(
                obligation_rules.saturday_turn(apres, "laundry", jour),
                obligation_rules.saturday_turn(avant, "laundry", jour), jour)
            jour = date.fromordinal(jour.toordinal() + 1)

    def test_valeurs_changees(self):
        regles = regles_de_base()
        regles["messages"]["rappel_heure_semaine"] = [datee("18:00"), datee("19:00", "2027-01-01")]
        regles["messages"]["rappels_jours"] = datee(["mardi", "jeudi"], "2027-01-01")
        regles["messages"]["rappels_plafond"] = datee(2, "2027-01-01")
        regles["tours_quotidien"]["poubelles"]["seuil"] = datee(1)
        self.regler(regles)

        heures = nm.heures_envoi(self.db, JOUR)
        self.assertEqual(nm.not_before("cleaning_reminder", JOUR, heures), "19:00")
        self.assertEqual(nm.not_before("cleaning_announcement", JOUR, heures), "10:00")
        self.assertEqual(nm.not_before("cleaning_reminder", date(2027, 1, 9), heures), "10:00")
        self.assertEqual(cycle_deadlines.plafond_rappels(self.db, JOUR), 2)

        jours = cycle_deadlines.jours_de_rappel(self.db, JOUR, "every2")
        rappels = cycle_deadlines.reminder_days(date(2027, 1, 10), date(2027, 1, 16), jours=jours)
        self.assertEqual(rappels, [date(2027, 1, 12), date(2027, 1, 14), date(2027, 1, 16)])

        config = obligation_rules.load_config(CONFIG, db=self.chemin, jour=JOUR)
        self.assertEqual(config["send_windows"]["reminder_hours"]["weekday"], "19:00")
        etat = {"obligation": "bins", "retard": {"Alex": 0, "Bruno": 1, "Chris": 0}}
        self.assertEqual(obligation_rules.retard_alerts(config, etat), [("Bruno", 1)])
        self.assertEqual(obligation_rules.retard_alerts(obligation_rules.load_config(CONFIG), etat), [])

    def test_heures_incoherentes_gardent_celles_du_code(self):
        regles = regles_de_base()
        regles["messages"]["envoi_fin"] = datee("09:00")
        self.regler(regles)

        self.assertEqual(nm.heures_envoi(self.db, JOUR), DEFAUTS)

    def test_sans_instantane(self):
        self.regler()
        self.db.execute("DELETE FROM rg_snapshots")
        self.db.commit()

        self.assertIsNone(regles_foyer.regles_en_service(self.chemin))

    def test_listes_et_textiles(self):
        self.regler()
        grosses, petites, textiles = regles_foyer.listes_du_grand_menage(self.db, JOUR)

        self.assertEqual(grosses, ("bathroom", "kitchen", "common"))
        self.assertEqual(petites, ("toilets", "vacuum_deep", "mop"))
        self.assertEqual(textiles, date(2026, 12, 13))

        notification_texts.utiliser_listes((grosses, petites, textiles))
        self.assertEqual(notification_texts.ordered(["mop", "bathroom"]), ["bathroom", "mop"])
        self.assertEqual(notification_texts.de_phrase("bathroom", JOUR),
                         notification_texts.TEXTILES_LABELS["de"])

    def test_fetes_annuelles_dans_le_silence(self):
        self.regler()

        self.assertIn(date(2027, 12, 24), jours_silence.lire(self.db, date(2027, 12, 20)))
        self.assertNotIn(date(2027, 12, 24), jours_silence.lire(self.db, date(2027, 1, 2)))
        self.assertIn(date(2027, 1, 1), jours_silence.lire(self.db, date(2027, 1, 1)))


if __name__ == "__main__":
    unittest.main()
