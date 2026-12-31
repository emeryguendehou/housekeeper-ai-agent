"""Fonction regles_source_unique : Python et Node donnent les mêmes heures
d'envoi, le même plafond de rappels et les mêmes délais, fonction éteinte puis
allumée.

Les cas et les valeurs calculées par Python sont écrits dans
tests/fixtures/regles_foyer_parite.json, que app/test/reglesFoyerParite.test.js
rejoue côté Node. Ce test échoue si le fichier n'est plus à jour ; pour le
récrire : python3 -B tests/test_parite_regles_foyer.py --ecrire

Base en mémoire, aucune vraie base, aucun envoi."""

import json
import sqlite3
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cycle_deadlines  # noqa: E402
import fonctions_admin  # noqa: E402
import notification_manager as nm  # noqa: E402
import regles_foyer  # noqa: E402

FICHIER = ROOT / "tests" / "fixtures" / "regles_foyer_parite.json"
MARDI = "2027-01-05"
SAMEDI = "2027-01-09"


def messages(depuis="2026-12-31", **valeurs):
    return {"messages": {
        cle: {"valeur": valeur, "depuis": depuis, "pourquoi": "Essai."}
        for cle, valeur in valeurs.items()
    }}


DEPOT = dict(
    rappels_jours=["lundi", "mercredi", "vendredi", "samedi"],
    rappels_avancement_jours=["mercredi", "vendredi"],
    rappels_plafond=4,
    envoi_debut="10:00", envoi_fin="21:00",
    rappel_heure_semaine="18:00", rappel_heure_week_end="10:00",
    annonce_attente_minutes=30, annonce_attente_max_minutes=60,
)
CHANGEES = dict(
    rappels_jours=["jeudi", "mardi"],
    rappels_avancement_jours=["samedi"],
    rappels_plafond=2,
    envoi_debut="09:30", envoi_fin="20:00",
    rappel_heure_semaine="19:00", rappel_heure_week_end="11:00",
    annonce_attente_minutes=10, annonce_attente_max_minutes=20,
)

CAS = [
    ("éteinte, valeurs changées ignorées", False, messages(**CHANGEES)),
    ("allumée, valeurs du dépôt", True, messages(**DEPOT)),
    ("allumée, valeurs changées", True, messages(**CHANGEES)),
    ("allumée, valeurs incohérentes", True, messages(**{
        **CHANGEES, "envoi_debut": "22:00", "rappels_plafond": 0,
        "annonce_attente_minutes": 40, "annonce_attente_max_minutes": 20,
        "rappels_jours": ["funday"],
    })),
    ("allumée, avant la date d'effet", True,
     messages(depuis="2027-02-01", **CHANGEES)),
    ("allumée, sans bloc messages", True, {}),
]


def base(allumee, regles):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    fonctions_admin.apply_schema(db)
    # Les déclencheurs d'audit de sw_fonctions écrivent ce journal.
    db.execute(
        "CREATE TABLE hk_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL, "
        "before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, "
        "reason TEXT)"
    )
    db.execute(
        "INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, "
        "fichiers_json, valide_le) VALUES (1, 'essai', ?, '{}', "
        "'2026-12-31T10:00:00+01:00')",
        (json.dumps(regles, ensure_ascii=False),),
    )

    if allumee:
        db.execute(
            "INSERT INTO sw_fonctions (nom, foyer_id, allumee, cle_operation, "
            "mis_a_jour) VALUES ('regles_source_unique', 1, 1, 'essai', "
            "'2026-12-31T10:00:00+01:00')"
        )

    return db


def calculer(allumee, regles):
    db = base(allumee, regles)
    mardi, samedi = date.fromisoformat(MARDI), date.fromisoformat(SAMEDI)

    try:
        heures = nm.heures_envoi(db, mardi)
        jours = {
            cle: regles_foyer.jours_de_rappel(db, mardi, avancement)
            for cle, avancement in (("rappels", False), ("avancement", True))
        }

        return {
            "heures": heures,
            "plafond": regles_foyer.plafond_rappels(
                db, mardi, cycle_deadlines.REMINDER_CAP),
            "jours_rappel": {
                cle: None if valeur is None else sorted(valeur)
                for cle, valeur in jours.items()
            },
            "delais": regles_foyer.delais_annonce(db, mardi),
            # Heures « pas avant » des livraisons, telles que les deux envois
            # les appliquent.
            "departs": [
                nm.not_before("cleaning_reminder", mardi, heures),
                nm.not_before("cleaning_reminder", samedi,
                              nm.heures_envoi(db, samedi)),
                nm.not_before("introduction", mardi, heures),
            ],
            "trop_tard": [
                ligne["in_window"] for ligne in nm.planned_send_times(
                    [("cleaning_reminder", mardi)] * 3, 45, heures)
            ],
        }
    finally:
        db.close()


def document():
    return {
        "_note": "Généré par tests/test_parite_regles_foyer.py --ecrire.",
        "mardi": MARDI,
        "samedi": SAMEDI,
        "cas": [
            {"nom": nom, "allumee": allumee, "regles": regles,
             "attendu": calculer(allumee, regles)}
            for nom, allumee, regles in CAS
        ],
    }


class Parite(unittest.TestCase):
    def test_fichier_de_parite_a_jour(self):
        self.assertEqual(
            json.loads(FICHIER.read_text(encoding="utf-8")), document())

    def test_eteinte_puis_allumee(self):
        attendus = {nom: calculer(a, r) for nom, a, r in CAS}
        eteinte = attendus["éteinte, valeurs changées ignorées"]
        depot = attendus["allumée, valeurs du dépôt"]
        changees = attendus["allumée, valeurs changées"]

        self.assertEqual(eteinte["heures"], {
            "debut": "10:00", "fin": "21:00",
            "semaine": "18:00", "week_end": "10:00"})
        self.assertEqual((eteinte["plafond"], eteinte["delais"]), (4, None))
        self.assertEqual(depot["heures"], eteinte["heures"])
        self.assertEqual(depot["plafond"], eteinte["plafond"])
        self.assertEqual(depot["delais"], {"attente": 30, "attente_max": 60})
        self.assertEqual(changees["departs"], ["19:00", "11:00", "09:30"])
        self.assertEqual(changees["plafond"], 2)
        self.assertEqual(changees["delais"], {"attente": 10, "attente_max": 20})


if __name__ == "__main__":
    if "--ecrire" in sys.argv:
        FICHIER.write_text(
            json.dumps(document(), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")
        print("écrit", FICHIER.relative_to(ROOT))
    else:
        unittest.main()
