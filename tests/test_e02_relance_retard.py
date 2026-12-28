#!/usr/bin/env python3
"""
Housekeeper — E02 story 2.3 (S2), une seule relance de retard par personne et
par cycle.

- deux tâches en retard : une seule ligne, qui cite les deux, sans deux-points ;
- une seule tâche : le texte d'avant, à l'identique ;
- une personne à jour ne reçoit rien ;
- interrupteur éteint ou préférence « plus de rappels » : rien ;
- une ancienne clé par tâche déjà envoyée exclut cette tâche ;
- deux passages, puis un passage après réouverture : rien de neuf ;
- clé et référence d'état lisibles par l'agent en service (5 parties, première
  tâche, format revérifié à l'envoi par app/src/initiative.js) ;
- le cycle du 27/12 (échéance avancée au 31/12) est relancé le 03/01 ;
- un dimanche de silence : aucune relance.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune lecture de la
vraie base.
    python3 -B -m unittest discover -s tests -p 'test_e02_relance_retard.py' -v
"""

import sys
import unittest

from test_e02_fetes import FetesBase
from test_e6_obligation_messages import STAMP, set_switches
from test_initiative_prepare import BOTH_ON, SUNDAY, InitBase, dump
from test_production_prepare import ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import initiative_prepare as ini  # noqa: E402
import obligation_texts as texts  # noqa: E402

DEADLINE = "2026-12-19"
CYCLE = "2026-12-13"
DONE = "2026-12-20T08:00:00+01:00"


def note(base, member):
    return [r for r in base.init_rows() if r["member_id"] == member]


class T01UneSeuleLigne(InitBase):

    def setUp(self):
        super().setUp()
        set_switches(self.db, **BOTH_ON)

    def test_deux_taches_ouvertes_une_seule_ligne_qui_cite_les_deux(self):
        report = self.run_prepare(SUNDAY)
        alex = note(self, 1)

        self.assertEqual(report["warnings"], [])
        self.assertEqual(len(alex), 1)
        self.assertEqual(
            alex[0]["body"],
            texts.overdue_text("Alex", ["bathroom", "toilets"], DEADLINE),
        )
        self.assertIn("ces tâches", alex[0]["body"])
        self.assertEqual(
            alex[0]["body"].split("\n")[1:3],
            ["- salle de bain et textiles", "- toilettes"],
        )
        self.assertNotIn(":", alex[0]["body"])
        # Les retours à la ligne passent le contrôle de texte.
        self.assertEqual(texts.check_body(alex[0]["body"]), alex[0]["body"])

        # Une seule ligne par personne.
        self.assertEqual(sorted(r["member_id"] for r in self.init_rows()), [1, 2, 3])

    def test_les_textiles_restent_dans_la_salle_de_bain(self):
        body = texts.overdue_text("Alex", ["bathroom", "toilets"], DEADLINE)

        self.assertEqual(
            body,
            "Alex, ces tâches du grand ménage n'ont pas été notées comme "
            "faites.\n- salle de bain et textiles\n- toilettes\n"
            "Si c'est fait, dis-le-moi ici.",
        )
        # Avant le 13/12 la salle de bain ne comprenait pas les textiles.
        self.assertEqual(
            texts.overdue_text("Alex", ["bathroom", "toilets"], "2026-12-05"),
            "Alex, ces tâches du grand ménage n'ont pas été notées comme "
            "faites.\n- salle de bain\n- toilettes\n"
            "Si c'est fait, dis-le-moi ici.",
        )

    def test_une_seule_tache_le_texte_d_avant_a_l_identique(self):
        self.finish(CYCLE, "toilets", DONE)
        self.run_prepare(SUNDAY)
        alex = note(self, 1)

        self.assertEqual(len(alex), 1)
        self.assertEqual(
            alex[0]["body"],
            "Alex, la tâche salle de bain et textiles du grand ménage n'a pas "
            "été notée comme faite. Si c'est fait, dis-le-moi ici.",
        )
        self.assertEqual(
            alex[0]["body"], texts.overdue_text("Alex", "bathroom", DEADLINE)
        )
        # Chaîne ou liste d'une tâche : même texte.
        self.assertEqual(
            texts.overdue_text("Alex", ["bathroom"], DEADLINE),
            texts.overdue_text("Alex", "bathroom", DEADLINE),
        )

    def test_trois_taches_et_ordre(self):
        self.assertEqual(
            texts.overdue_text("Alex", ["kitchen", "toilets", "mop"], DEADLINE),
            "Alex, ces tâches du grand ménage n'ont pas été notées comme "
            "faites.\n- cuisine\n- toilettes\n- serpillière\n"
            "Si c'est fait, dis-le-moi ici.",
        )

        with self.assertRaises(ValueError):
            texts.overdue_text("Alex", [], DEADLINE)

        with self.assertRaises(ValueError):
            texts.overdue_text("Alex", ["bathroom", "inconnue"], DEADLINE)

    def test_une_personne_a_jour_ne_recoit_rien(self):
        self.finish(CYCLE, "bathroom", DONE)
        self.finish(CYCLE, "toilets", DONE)
        self.run_prepare(SUNDAY)

        self.assertEqual(note(self, 1), [])
        self.assertEqual(sorted(r["member_id"] for r in self.init_rows()), [2, 3])

    def test_interrupteur_eteint_rien(self):
        set_switches(self.db, initiative__overdue_task=False)
        self.run_prepare(SUNDAY)

        self.assertEqual(self.init_rows(), [])

    def test_preference_plus_de_rappels_rien(self):
        self.execute(
            "INSERT INTO hk_reminder_preferences (owner_jid, mode, scope,"
            " start_date, end_date, weekday, reason, source_message_key,"
            " created_at) VALUES ('33600000001@s.whatsapp.net', 'mute',"
            " 'single_date', ?, ?, NULL, '', 'k1', 'x')", (SUNDAY, SUNDAY),
        )
        report = self.run_prepare(SUNDAY)

        self.assertEqual(note(self, 1), [])
        self.assertEqual(len(self.init_rows()), 2)
        self.assertIn(
            ("Alex", "preference_off"),
            [(n["member"], n["reason"]) for n in report["notes"] if n.get("member")],
        )


class T02AncienneCle(InitBase):

    def envoye(self, task, member_id, member, day="2026-12-18"):
        self.execute(
            "INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,"
            " member_id, delivery_day, not_before, state_ref, body,"
            " preference_scope, priority, created_by, status, sent_at,"
            " created_at, updated_at) VALUES (?, 'initiative', 'initiative',"
            " 'member', ?, ?, '10:00', ?, 'Texte.', 'initiative', 3,"
            " 'scheduler', 'sent', ?, 'x', 'x')",
            (f"ob:initiative:overdue_task:{CYCLE}_{task}:m{member_id}",
             member_id, day,
             f"overdue_task|{CYCLE}|{task}|{member}|{DEADLINE}", STAMP),
        )

    def setUp(self):
        super().setUp()
        set_switches(self.db, **BOTH_ON)

    def test_une_tache_deja_relancee_n_est_pas_citee(self):
        self.envoye("kitchen", 2, "Bruno")
        self.run_prepare(SUNDAY)
        bruno = [r for r in note(self, 2) if r["status"] == "planned"]

        self.assertEqual(len(bruno), 1)
        self.assertEqual(
            bruno[0]["body"], texts.overdue_text("Bruno", "vacuum_deep", DEADLINE)
        )
        self.assertEqual(
            bruno[0]["state_ref"], f"overdue_task|{CYCLE}|vacuum_deep|Bruno|{DEADLINE}"
        )

    def test_toutes_les_taches_deja_relancees_rien_de_neuf(self):
        self.envoye("kitchen", 2, "Bruno")
        self.envoye("vacuum_deep", 2, "Bruno")
        self.run_prepare(SUNDAY)

        self.assertEqual([r for r in note(self, 2) if r["status"] == "planned"], [])
        self.assertEqual(len(note(self, 2)), 2)

    def test_une_ligne_non_envoyee_ne_compte_pas(self):
        self.envoye("kitchen", 2, "Bruno")
        self.execute(
            "UPDATE ob_delivery SET status = 'skipped', sent_at = NULL,"
            " status_reason = 'state_changed' WHERE member_id = 2"
        )
        self.run_prepare(SUNDAY)
        bruno = [r for r in note(self, 2) if r["status"] == "planned"]

        self.assertEqual(len(bruno), 1)
        self.assertEqual(
            bruno[0]["body"],
            texts.overdue_text("Bruno", ["kitchen", "vacuum_deep"], DEADLINE),
        )

    def test_chargement_des_anciennes_relances(self):
        self.envoye("kitchen", 2, "Bruno")
        self.envoye("common", 3, "Chris")
        db = ini.connect_read(self.db)

        try:
            self.assertEqual(
                ini.load_sent_overdue(db),
                frozenset({(CYCLE, "kitchen", "Bruno"), (CYCLE, "common", "Chris")}),
            )
        finally:
            db.close()


class T03Idempotence(InitBase):

    def setUp(self):
        super().setUp()
        set_switches(self.db, **BOTH_ON)

    def test_deux_passages_puis_reouverture_rien_de_neuf(self):
        self.run_prepare(SUNDAY)
        premier = dump(self.db)
        self.run_prepare(SUNDAY)

        self.assertEqual(dump(self.db), premier)

        # Une tâche d'Alex est déclarée faite puis rouverte : le message
        # (même clé) est rafraîchi, jamais doublé.
        self.finish(CYCLE, "bathroom", DONE)
        self.run_prepare(SUNDAY)
        self.execute(
            "UPDATE tm_tasks SET status = 'pending', completed_at = NULL,"
            " completed_by = NULL WHERE id = ?", (f"cleaning:{CYCLE}:bathroom",),
        )
        self.run_prepare(SUNDAY)
        alex = note(self, 1)

        self.assertEqual(len(alex), 1)
        self.assertEqual(alex[0]["status"], "planned")
        self.assertEqual(
            alex[0]["body"],
            texts.overdue_text("Alex", ["bathroom", "toilets"], DEADLINE),
        )
        self.assertEqual(len(self.init_rows()), 3)

    def test_message_parti_jamais_renvoye_apres_reouverture(self):
        self.run_prepare(SUNDAY)
        self.execute(
            "UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE kind ="
            " 'initiative' AND member_id = 1", (STAMP,),
        )
        self.finish(CYCLE, "bathroom", DONE)
        self.run_prepare(SUNDAY)
        self.execute(
            "UPDATE tm_tasks SET status = 'pending', completed_at = NULL,"
            " completed_by = NULL WHERE id = ?", (f"cleaning:{CYCLE}:bathroom",),
        )
        self.run_prepare(SUNDAY)
        alex = note(self, 1)

        self.assertEqual([(r["status"], r["status_reason"]) for r in alex], [("sent", None)])

    def test_cle_et_reference_d_etat_lisibles_par_l_agent_en_service(self):
        self.run_prepare(SUNDAY)

        for row in self.init_rows():
            # app/src/initiative.js : caseOfKey (5 parties) puis référence
            # d'état à 5 parties, première tâche, membre, échéance.
            self.assertEqual(ini.case_of_key(row["delivery_key"]), "overdue_task")
            self.assertEqual(len(row["delivery_key"].split(":")), 5)
            self.assertEqual(
                row["delivery_key"],
                ini.delivery_key("overdue_task", CYCLE, row["member_id"]),
            )
            parts = row["state_ref"].split("|")
            self.assertEqual(len(parts), 5)
            self.assertEqual(parts[0], "overdue_task")
            self.assertEqual(parts[1], CYCLE)
            self.assertEqual(parts[4], DEADLINE)

        premiere = {1: "bathroom", 2: "kitchen", 3: "common"}

        for row in self.init_rows():
            self.assertEqual(row["state_ref"].split("|")[2], premiere[row["member_id"]])

    def test_un_message_par_personne_et_par_jour_comme_avant(self):
        self.run_prepare(SUNDAY)
        jours = [(r["member_id"], r["delivery_day"]) for r in self.init_rows()]

        self.assertEqual(len(jours), len(set(jours)))


class T04TroisJanvier(InitBase):
    """Le cycle du 27/12 (échéance avancée au 31/12) est relancé le dimanche
    03/01, une ligne par personne."""

    def setUp(self):
        super().setUp()
        set_switches(self.db, **BOTH_ON)
        self.add_cycle("2026-12-27", {
            "bathroom": "Alex", "toilets": "Alex",
            "kitchen": "Bruno", "vacuum_deep": "Bruno",
            "common": "Chris", "mop": "Chris",
        })
        self.move_deadline("2026-12-27", "2026-12-31")

    def test_relance_unique_par_membre(self):
        report = self.ob_prepare("2027-01-03", today="2027-01-03")
        rows = self.init_rows("delivery_day = '2027-01-03'")

        self.assertEqual(report["warnings"], [])
        self.assertEqual(
            [r["delivery_key"] for r in rows],
            [f"ob:initiative:overdue_task:2026-12-27:m{i}" for i in (1, 2, 3)],
        )

        for row in rows:
            self.assertEqual(row["not_before"], "10:00")
            self.assertNotIn(":", row["body"])
            self.assertEqual(row["state_ref"].split("|")[4], "2026-12-31")

        # Idempotence.
        avant = dump(self.db)
        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.assertEqual(dump(self.db), avant)


class T05DimancheDeSilence(FetesBase):

    def test_un_dimanche_de_silence_aucune_relance(self):
        set_switches(self.db, **BOTH_ON)
        self.cycle("2026-12-27", "2027-01-02", deadline="2026-12-31")
        self.fonctions_et_regles(True, liste=["2027-01-03"])
        report = self.ob_prepare("2027-01-03", today="2027-01-03")

        self.assertEqual(report["skipped"], "jour_de_fete")
        self.assertEqual(self.ob(("initiative",)), [])

        # Même jour, silence éteint : les relances partent.
        self.execute(
            "UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'silence_fetes'"
        )
        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.assertEqual(len(self.ob(("initiative",))), 3)

    def execute(self, sql, params=()):
        import sqlite3

        conn = sqlite3.connect(self.db)
        conn.execute(sql, params)
        conn.commit()
        conn.close()


if __name__ == "__main__":
    unittest.main()
