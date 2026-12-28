#!/usr/bin/env python3
"""
Housekeeper — E02 story 2.5, rappels du grand ménage selon l'avancement, côté
moteur Python (fonction rappels_avancement, éteinte par défaut).

- cas partagés avec l'agent (tests/fixtures/reminder_days_cases.json) : jours
  de rappel selon la cadence, déclaration récente ;
- fonction éteinte, absente ou liste des fonctions illisible : comportement
  d'avant, ligne pour ligne ;
- fonction allumée : mercredi, vendredi et échéance, rappel sauté après une
  déclaration du membre, plafond de 4, jours de fête, idempotence ;
- message « serpillière bloquée » toujours préparé la veille de l'échéance
  (l'agent le garde ou l'écarte à l'envoi d'après le rappel réellement présent).

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune lecture de la
vraie base.
    python3 -B -m unittest discover -s tests -p 'test_e02_avancement.py' -v
"""

import json
import shutil
import sqlite3
import sys

from datetime import date
from pathlib import Path

from test_e02_fetes import (
    DecembreBase, FetesBase, JOURS, ON, SILENCE, nm,
)
from test_e6_obligation_messages import STAMP, set_switches
from test_production_prepare import ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cycle_deadlines  # noqa: E402
import initiative_prepare  # noqa: E402
import unittest  # noqa: E402

CASES = json.loads(
    (ROOT / "tests" / "fixtures" / "reminder_days_cases.json").read_text(encoding="utf-8")
)
FOYER_SYNTHETIQUE = "2027-01-10"
CYCLE_10_01 = ("2027-01-10", "2027-01-16")


def jours_du_cycle(debut, nombre):
    premier = date.fromisoformat(debut)

    return [
        date.fromordinal(premier.toordinal() + k).isoformat()
        for k in range(nombre)
    ]


# ============================================================
# CAS PARTAGÉS AVEC L'AGENT (sans base de production)
# ============================================================

class T01CasPartages(unittest.TestCase):

    def test_jours_de_rappel(self):
        for case in CASES["jours"]:
            with self.subTest(case["name"]):
                silence = frozenset(date.fromisoformat(d) for d in case["silence"])
                days = cycle_deadlines.reminder_days(
                    date.fromisoformat(case["sunday"]),
                    date.fromisoformat(case["deadline"]),
                    case["cadence"], silence or None,
                )

                self.assertEqual([d.isoformat() for d in days], case["expected"])

    def test_declaration_recente(self):
        for case in CASES["declarations"]:
            with self.subTest(case["name"]):
                db = sqlite3.connect(":memory:")
                db.executescript("""
                    CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT,
                        assigned_to TEXT, due_at TEXT, status TEXT, cleaning INTEGER,
                        completed_at TEXT, completed_by TEXT);
                    CREATE TABLE tm_events (id INTEGER PRIMARY KEY AUTOINCREMENT,
                        event_key TEXT UNIQUE, task_id TEXT, action TEXT,
                        actor TEXT, happened_at TEXT);
                """)

                for task in case["tasks"]:
                    db.execute(
                        "INSERT INTO tm_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (task["id"], task["task_code"], task["assigned_to"],
                         task["due_at"], task["status"], task.get("cleaning", 1),
                         task["completed_at"],
                         task["assigned_to"] if task["completed_at"] else None),
                    )

                for event in case["events"]:
                    db.execute(
                        "INSERT INTO tm_events (event_key, task_id, action, actor,"
                        " happened_at) VALUES (?, ?, 'completed', ?, 'x')",
                        (event["event_key"], event["task_id"], event["actor"]),
                    )

                for query in case["queries"]:
                    self.assertEqual(
                        cycle_deadlines.declared_recently(
                            db, query["member"], date.fromisoformat(query["day"]),
                        ),
                        query["expected"], query,
                    )

                db.close()

    def test_tables_absentes_jamais_d_erreur(self):
        db = sqlite3.connect(":memory:")

        self.assertFalse(cycle_deadlines.declared_recently(db, "Bruno", date(2027, 1, 15)))
        self.assertEqual(cycle_deadlines.reminder_cadence(db), "every2")


# ============================================================
# CADENCE SELON LA FONCTION
# ============================================================

class AvancementBase(DecembreBase):
    """Cycle du 27/12 (échéance avancée au 31/12) de DecembreBase, plus de quoi
    allumer ou éteindre rappels_avancement dans la liste des fonctions."""

    def fonctions_avancement(self, allumee, silence_allumee=False, liste=SILENCE,
                             presente=True):
        self.fonctions_et_regles(silence_allumee, liste)

        if not presente:
            return

        data = json.loads(self.config.read_text(encoding="utf-8"))
        data["fonctions"].append({
            "nom": "rappels_avancement",
            "libelle": "rappels du grand ménage selon l'avancement",
            "anciens": ["messages.rappels_avancement"], "variables": {},
        })
        self.config.write_text(json.dumps(data), encoding="utf-8")
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour)"
            " VALUES ('rappels_avancement', ?, 'test', 'x')", (1 if allumee else 0,),
        )
        conn.commit()
        conn.close()

    def ligne_fonction(self, allumee):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE sw_fonctions SET allumee = ? WHERE nom = 'rappels_avancement'",
            (1 if allumee else 0,),
        )
        conn.commit()
        conn.close()

    def lire_cadence(self):
        conn = sqlite3.connect(self.db)

        try:
            return cycle_deadlines.reminder_cadence(conn)
        finally:
            conn.close()

    def rappels(self):
        return [
            (r["delivery_day"], r["member_id"], r["status"])
            for r in self.nm_jours("cleaning_reminder")
        ]

    def jours_de_rappel(self):
        return sorted({day for day, _, _ in self.rappels()})

    def declarer(self, task_code, member, at, cycle="2027-01-10", key="declare"):
        """Déclaration comme l'agent l'écrit : tâche completed et événement."""

        conn = sqlite3.connect(self.db)
        task_id = f"cleaning:{cycle}:{task_code}"
        conn.execute(
            "UPDATE tm_tasks SET status = 'completed', completed_at = ?,"
            " completed_by = assigned_to, updated_at = ? WHERE id = ?",
            (at, at, task_id),
        )
        conn.execute(
            "INSERT INTO tm_events (event_key, task_id, action, actor, happened_at)"
            " VALUES (?, ?, 'completed', ?, ?)",
            (f"{key}:{task_id}", task_id, member, at),
        )
        conn.commit()
        conn.close()

    def cycle_du_10_01(self, deadline=None):
        self.cycle(*CYCLE_10_01, deadline=deadline)

    def deroule_cycle(self, debut="2027-01-10", nombre=7):
        for jour in jours_du_cycle(debut, nombre):
            self.jour(jour)


class T02Cadence(AvancementBase):

    def test_fonction_absente_de_la_liste_donne_l_ancienne_cadence(self):
        self.fonctions_avancement(False, presente=False)
        self.assertEqual(self.lire_cadence(), "every2")

    def test_fonction_eteinte_donne_l_ancienne_cadence(self):
        self.fonctions_avancement(False)
        self.assertEqual(self.lire_cadence(), "every2")

    def test_fonction_allumee_donne_l_avancement(self):
        self.fonctions_avancement(True)
        self.assertEqual(self.lire_cadence(), "avancement")

    def test_liste_illisible_ferme(self):
        self.fonctions_avancement(True)
        self.config.write_text("{", encoding="utf-8")
        self.assertEqual(self.lire_cadence(), "every2")

    def test_fonction_sans_ligne_est_eteinte(self):
        self.fonctions_avancement(True)
        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM sw_fonctions WHERE nom = 'rappels_avancement'")
        conn.commit()
        conn.close()
        self.assertEqual(self.lire_cadence(), "every2")


# ============================================================
# FONCTION ÉTEINTE : RIEN NE CHANGE
# ============================================================

class T03Eteinte(AvancementBase):

    def test_eteinte_identique_a_sans_la_fonction_sur_le_cycle_du_10_01(self):
        self.cycle_du_10_01()
        depart = Path(self.config_dir.name) / "depart.sqlite"
        shutil.copy(self.db, depart)

        # Référence : base sans aucune table de fonctions (anciens interrupteurs).
        self.deroule_cycle()
        avant = self.resume()
        # Cadence d'avant : lundi, mercredi, vendredi, samedi.
        self.assertEqual(
            self.jours_de_rappel(),
            ["2027-01-11", "2027-01-13", "2027-01-15", "2027-01-16"],
        )

        shutil.copy(depart, self.db)
        self.fonctions_avancement(False)
        self.deroule_cycle()
        self.assertEqual(self.resume(), avant)

    def test_eteinte_une_declaration_recente_ne_saute_rien(self):
        depart = Path(self.config_dir.name) / "depart.sqlite"
        shutil.copy(self.db, depart)
        self.deroule()
        sql = (
            "SELECT delivery_key FROM nm_delivery WHERE kind = 'cleaning_reminder'"
            " ORDER BY delivery_key"
        )
        avant = self.rows(sql)

        self.assertTrue(avant)

        shutil.copy(depart, self.db)
        self.fonctions_avancement(False)
        self.declarer(
            "toilets", "Alex", "2026-12-28T09:00:00+01:00", cycle="2026-12-27",
        )
        self.deroule()

        # Mêmes rappels (mêmes clés) que sans déclaration : aucun n'est sauté.
        self.assertEqual(self.rows(sql), avant)


# ============================================================
# FONCTION ALLUMÉE : MERCREDI, VENDREDI, ÉCHÉANCE
# ============================================================

class T04Allumee(AvancementBase):

    def test_cycle_du_10_01_mercredi_vendredi_samedi_sans_declaration(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)
        self.deroule_cycle()

        self.assertEqual(
            self.jours_de_rappel(), ["2027-01-13", "2027-01-15", "2027-01-16"],
        )

        # Un rappel par membre et par jour : 3 membres, 3 jours.
        self.assertEqual(len(self.rappels()), 9)

    def test_cycle_du_27_12_fetes_un_seul_rappel_le_30_12(self):
        self.fonctions_avancement(True, silence_allumee=True)
        self.deroule()

        rappels = self.nm_jours("cleaning_reminder")

        self.assertEqual({r["delivery_day"] for r in rappels}, {"2026-12-30"})
        self.assertEqual(len(rappels), 3)
        self.assertNotIn("2026-12-31", {r["delivery_day"] for r in self.nm_jours()})

    def test_cycle_du_27_12_sans_silence_mercredi_et_jeudi(self):
        self.fonctions_avancement(True, silence_allumee=False)
        self.deroule()

        self.assertEqual(self.jours_de_rappel(), ["2026-12-30", "2026-12-31"])

    def test_echeance_un_mercredi_un_seul_rappel(self):
        self.cycle_du_10_01(deadline="2027-01-13")
        self.fonctions_avancement(True)
        self.deroule_cycle()

        self.assertEqual(self.jours_de_rappel(), ["2027-01-13"])
        self.assertEqual(len(self.rappels()), 3)

    def test_echeance_un_mardi_un_seul_rappel_le_jour_de_l_echeance(self):
        self.cycle_du_10_01(deadline="2027-01-12")
        self.fonctions_avancement(True)
        self.deroule_cycle()

        self.assertEqual(self.jours_de_rappel(), ["2027-01-12"])

    def test_declaration_du_jeudi_supprime_le_rappel_du_vendredi(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for jour in jours_du_cycle("2027-01-10", 4):
            self.jour(jour)

        # Alex déclare les toilettes le jeudi 14/01 à 19 h.
        self.declarer("toilets", "Alex", "2027-01-14T19:00:00+01:00")

        rapport, _ = self.jour("2027-01-15")

        alex = [
            r for r in self.rappels()
            if r[1] == 1 and r[0] == "2027-01-15"
        ]
        autres = [
            r for r in self.rappels()
            if r[1] != 1 and r[0] == "2027-01-15"
        ]

        self.assertEqual(alex, [])
        self.assertEqual(len(autres), 2)
        self.assertTrue(any(
            "déclaration récente de Alex" in w for w in rapport["warnings"]
        ), rapport["warnings"])

        # Le samedi (J-2), une tâche reste ouverte : rappel avec ce qui reste.
        self.jour("2027-01-16")
        samedi = self.rows(
            "SELECT body FROM nm_delivery WHERE delivery_day = '2027-01-16'"
            " AND kind = 'cleaning_reminder' AND member_id = 1"
        )

        self.assertEqual(len(samedi), 1)
        self.assertIn("salle de bain", samedi[0]["body"])
        self.assertNotIn("toilettes", samedi[0]["body"])

    def test_temoignage_ou_remplacement_ne_saute_pas_le_rappel(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for jour in jours_du_cycle("2027-01-10", 5):
            self.jour(jour)

        # Bruno atteste les toilettes d'Alex, Chris remplace la cuisine de Bruno.
        self.declarer("toilets", "Bruno", "2027-01-14T19:00:00+01:00", key="attest")
        self.declarer("kitchen", "Chris", "2027-01-14T20:00:00+01:00", key="replace")

        self.jour("2027-01-15")

        for membre in (1, 2, 3):
            self.assertEqual(
                len([r for r in self.rappels() if r[1] == membre and r[0] == "2027-01-15"]),
                1, membre,
            )

        # Le rappel d'Alex ne cite plus que ce qui reste, la salle de bain.
        corps = self.rows(
            "SELECT body FROM nm_delivery WHERE delivery_day = '2027-01-15'"
            " AND kind = 'cleaning_reminder' AND member_id = 1"
        )[0]["body"]

        self.assertIn("salle de bain", corps)
        self.assertNotIn("toilettes", corps)

    def test_toutes_les_taches_faites_aucun_rappel(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for code, membre in (
            ("bathroom", "Alex"), ("toilets", "Alex"), ("kitchen", "Bruno"),
            ("vacuum_deep", "Bruno"), ("common", "Chris"), ("mop", "Chris"),
        ):
            self.declarer(code, membre, "2027-01-11T09:00:00+01:00")

        self.deroule_cycle()
        self.assertEqual(self.rappels(), [])

    def test_declaration_annulee_ne_compte_pas(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)
        self.declarer("toilets", "Alex", "2027-01-14T19:00:00+01:00")

        # Annulation : la tâche est rouverte, l'événement de déclaration reste.
        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE tm_tasks SET status = 'pending', completed_at = NULL,"
            " completed_by = NULL WHERE id = 'cleaning:2027-01-10:toilets'"
        )
        conn.commit()
        conn.close()

        self.jour("2027-01-15")
        self.assertEqual(
            len([r for r in self.rappels() if r[1] == 1 and r[0] == "2027-01-15"]), 1,
        )

    def test_plafond_de_quatre_rappels_par_membre_et_par_cycle(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        # Quatre rappels d'Alex déjà partis dans ce cycle (jours fictifs).
        conn = sqlite3.connect(self.db)

        for k, day in enumerate(("2027-01-10", "2027-01-11", "2027-01-12", "2027-01-14")):
            conn.execute(
                "INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,"
                " cycle_sunday, delivery_day, task_ids, fingerprint, body,"
                " preference_applies, priority, status, created_at, updated_at,"
                " sent_at) VALUES (?, 'cleaning_reminder', 'member', 1, ?, ?, '[]',"
                " 'f', 'b', 1, 2, 'sent', ?, ?, ?)",
                (f"prod:remind:{day}:m1", "2027-01-10", day, STAMP, STAMP, STAMP),
            )

        conn.commit()
        conn.close()

        rapport, _ = self.jour("2027-01-15")

        self.assertEqual(
            [r for r in self.rappels() if r[1] == 1 and r[0] == "2027-01-15"], [],
        )
        self.assertEqual(
            len([r for r in self.rappels() if r[1] != 1 and r[0] == "2027-01-15"]), 2,
        )
        self.assertTrue(any("4 rappels déjà" in w for w in rapport["warnings"]))

    def test_trois_rappels_deja_partis_le_quatrieme_part(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)
        self.deroule_cycle()

        # 3 jours de rappel : le plafond de 4 n'est jamais atteint par la cadence.
        for membre in (1, 2, 3):
            self.assertEqual(
                len([r for r in self.rappels() if r[1] == membre]), 3,
            )

    def test_idempotence_deux_preparations_le_meme_jour(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for jour in jours_du_cycle("2027-01-10", 7):
            nm.prepare_production(self.db, date.fromisoformat(jour), True)
            seconde = nm.prepare_production(self.db, date.fromisoformat(jour), True)

            self.assertTrue(
                all(d["action"].startswith("unchanged") for d in seconde["deliveries"]),
                (jour, seconde["deliveries"]),
            )

    def test_apercu_sans_ecriture_donne_les_memes_jours(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)
        jours = [
            d["delivery_key"]
            for jour in jours_du_cycle("2027-01-10", 7)
            for d in nm.prepare_production(self.db, date.fromisoformat(jour), False)["deliveries"]
            if d["kind"] == "cleaning_reminder"
        ]

        self.assertEqual(
            sorted({k.split(":")[2] for k in jours}),
            ["2027-01-13", "2027-01-15", "2027-01-16"],
        )
        self.assertEqual(self.rows("SELECT * FROM nm_delivery"), [])


# ============================================================
# « SERPILLIÈRE BLOQUÉE » : TOUJOURS PRÉPARÉE LA VEILLE, JUGÉE À L'ENVOI
# ============================================================

class T05SerpilliereBloquee(AvancementBase):

    def cycle_planned(self, deadline):
        return {"sunday": "2027-01-10", "deadline": deadline}

    def allumer_serpilliere(self):
        # Avant la liste des fonctions : elle reprend les interrupteurs allumés.
        set_switches(self.db, initiative=True, initiative__mop_blocked=True)

    def serpilliere(self):
        return [
            r for r in self.rows(
                "SELECT delivery_key, member_id, delivery_day, not_before, status,"
                " status_reason FROM ob_delivery WHERE kind = 'initiative'"
                " AND delivery_key LIKE 'ob:initiative:mop_blocked:%'"
                " ORDER BY delivery_key"
            )
        ]

    def test_fonction_eteinte_comme_avant(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(False)
        conn = sqlite3.connect(self.db)

        try:
            self.assertTrue(initiative_prepare.cleaning_reminder_planned(
                self.cycle_planned("2027-01-16"), "2027-01-11", None, db=conn, member="Bruno",
            ))
            # Sans db : exactement l'ancien appel.
            self.assertTrue(initiative_prepare.cleaning_reminder_planned(
                self.cycle_planned("2027-01-16"), "2027-01-11",
            ))
        finally:
            conn.close()

    def test_avancement_la_veille_est_toujours_preparee(self):
        self.cycle_du_10_01()
        self.fonctions_avancement(True)
        conn = sqlite3.connect(self.db)

        try:
            planned = initiative_prepare.cleaning_reminder_planned
            cycle = self.cycle_planned("2027-01-16")

            # Jour de rappel (vendredi 15) ou non : « non », le message est préparé.
            for jour in ("2027-01-11", "2027-01-13", "2027-01-14", "2027-01-15"):
                self.assertFalse(planned(cycle, jour, None, db=conn, member="Bruno"), jour)

            # Même après une déclaration du titulaire : jugé à l'envoi, pas à la préparation.
            self.declarer("kitchen", "Bruno", "2027-01-14T19:00:00+01:00")
            self.assertFalse(planned(cycle, "2027-01-15", None, db=conn, member="Bruno"))
            self.assertFalse(planned(cycle, "2027-01-15", None, db=conn, member="Chris"))
        finally:
            conn.close()

    def test_preparation_de_9h45_du_vendredi_avec_rappel_prevu(self):
        self.allumer_serpilliere()
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for jour in jours_du_cycle("2027-01-10", 5):
            self.jour(jour)

        self.jour("2027-01-15", envoyer=False)

        # Le rappel de Bruno est préparé ET la serpillière aussi, à 18:00 comme le rappel.
        rappels = [r for r in self.rappels() if r[0] == "2027-01-15" and r[1] == 2]
        lignes = self.serpilliere()

        self.assertEqual(len(rappels), 1)
        self.assertEqual(
            [(r["delivery_key"], r["member_id"], r["delivery_day"], r["not_before"], r["status"])
             for r in lignes],
            [("ob:initiative:mop_blocked:2027-01-10:m2", 2, "2027-01-15", "18:00", "planned")],
        )
        self.assertEqual(nm.not_before("cleaning_reminder", date(2027, 1, 15)), "18:00")

    def test_declaration_la_veille_la_serpilliere_reste_preparee(self):
        self.allumer_serpilliere()
        self.cycle_du_10_01()
        self.fonctions_avancement(True)

        for jour in jours_du_cycle("2027-01-10", 5):
            self.jour(jour)

        # Bruno déclare la cuisine jeudi soir : son rappel est sauté, la serpillière reste préparée.
        self.declarer("kitchen", "Bruno", "2027-01-14T19:00:00+01:00")
        self.jour("2027-01-15", envoyer=False)

        self.assertEqual(
            [r for r in self.rappels() if r[0] == "2027-01-15" and r[1] == 2], [],
        )
        self.assertEqual(
            [r["delivery_key"] for r in self.serpilliere()],
            ["ob:initiative:mop_blocked:2027-01-10:m2"],
        )

        # Idempotence : une seconde préparation du même jour ne change rien.
        avant = self.resume()
        self.jour("2027-01-15", envoyer=False)
        self.assertEqual(self.resume(), avant)

    def test_fonction_eteinte_la_veille_avec_rappel_prevu_n_est_pas_preparee(self):
        self.allumer_serpilliere()
        self.cycle_du_10_01()
        self.fonctions_avancement(False)

        for jour in jours_du_cycle("2027-01-10", 6):
            self.jour(jour, envoyer=False)

        self.assertEqual(self.serpilliere(), [])

    def test_creneau_du_rappel_et_de_la_serpilliere_identique(self):
        config = initiative_prepare.rules.load_config(None)

        for k in range(14):
            jour = date.fromordinal(date(2027, 1, 10).toordinal() + k)

            self.assertEqual(
                nm.not_before("cleaning_reminder", jour),
                initiative_prepare.rules.reminder_not_before(config, jour),
                jour.isoformat(),
            )


if __name__ == "__main__":
    unittest.main()
