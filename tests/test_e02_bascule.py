#!/usr/bin/env python3
"""
Housekeeper — E02 stories 2.2 et 2.3 avec la bascule 1.3 ACTIVE.

Après la bascule (tr_bascule active), chaque connexion du moteur Python lit les
tours dans tr_cycles, tr_tours et tr_evenements, écrits par l'agent Node, au
travers de vues qui masquent les anciennes tables (config/tours_lecture.sql,
engine/tours_lecture.py ; le même mécanisme que la base fabriquée par
tests/make_tours_lecture_fixture.py). Les essais de test_e02_fetes.py et
test_e02_relance_retard.py passent par les anciennes tables ; ceux-ci rejouent
les mêmes cas avec la bascule active, y compris les tours que l'agent écrit
(grand ménage à échéance avancée, tours d'aspirateur d'avance qui sautent les
jours de silence, tâches déclarées faites puis rouvertes).

- 27/12 au 03/01, silence allumé : rien de spontané les 31/12 et 01/01, la
  demande d'échange reste prévue, les rappels du grand ménage les 28 et 30/12,
  l'aspirateur suit les tours écrits par l'agent (Chris 27 et 28, Alex 29 et
  30, Bruno 02 et 03/01) ;
- silence éteint : identique à la même base sans la fonction ;
- une journée rejouée deux fois : rien de nouveau ;
- relance de retard du 03/01 : une ligne par personne, les tâches déclarées
  faites par l'agent n'y figurent plus, une tâche rouverte y revient ;
- les connexions voient bien les tours de l'agent (garde-fou) : sans lui,
  l'ancienne table n'aurait aucune tâche ouverte.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune lecture de la
vraie base.
    python3 -B -m unittest discover -s tests -p 'test_e02_bascule.py' -v
"""

import sqlite3
import sys

from datetime import date

from test_e02_fetes import JOURS, ON, SILENCE, FetesBase
from test_e6_obligation_messages import STAMP, set_switches
from test_initiative_prepare import BOTH_ON
from test_production_prepare import ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import initiative_prepare as ini  # noqa: E402
import obligation_texts as texts  # noqa: E402
import tours_lecture  # noqa: E402

MEMBRES = {"Alex": 1, "Bruno": 2, "Chris": 3}
TACHES = (
    ("bathroom", "Alex"), ("toilets", "Alex"),
    ("kitchen", "Bruno"), ("vacuum_deep", "Bruno"),
    ("common", "Chris"), ("mop", "Chris"),
)
DONE = "2027-01-03T08:30:00+01:00"
AVANT = "2027-01-03T09:50:00+01:00"


class BasculeBase(FetesBase):
    """Cycle du 27/12 (échéance avancée au 31/12) écrit par le nouveau moteur
    dans tr_*. Aucune ligne dans l'ancienne table tm_tasks pour ce cycle."""

    def setUp(self):
        super().setUp()
        set_switches(self.db, **{**ON, **BOTH_ON})

    def activer(self, aspirateur=True, silence=True, liste=SILENCE):
        """Fonctions et règles d'abord (après la bascule la table des
        fonctions existe toujours et fait foi), puis les tours de l'agent.
        silence : position de silence_fetes ; liste : jours de messages.silence
        dans le dernier instantané (None : section absente)."""

        self.fonctions_et_regles(silence, liste=liste)
        conn = sqlite3.connect(self.db)
        conn.executescript((ROOT / "schema" / "e01.sql").read_text(encoding="utf-8"))
        conn.execute(
            "INSERT INTO tr_cycles (id, foyer_id, dimanche, echeance, etat,"
            " fige_le) VALUES (1, 1, '2026-12-27', '2026-12-31', 'en cours',"
            " '2026-12-20T10:00:00+01:00')"
        )

        for code, nom in TACHES:
            conn.execute(
                "INSERT INTO tr_tours (cle, foyer_id, tache, genre, cycle_id,"
                " jour, titulaire_id, etat, origine) VALUES (?, 1, ?,"
                " 'grand ménage', 1, '2026-12-27', ?, 'prévu', 'moteur')",
                (f"gm:2026-12-27:{code}", code, MEMBRES[nom]),
            )

        if aspirateur:
            # Dernier passage fait le 24/12 par Bruno, puis le tour de Chris
            # que l'agent a posé pour le 27/12.
            self.tour_aspirateur(conn, "2026-12-24", "Bruno", "fait")
            conn.execute(
                "INSERT INTO tr_evenements (foyer_id, tour_id, action,"
                " acteur_id, le, source, cle) VALUES (1, (SELECT id FROM"
                " tr_tours WHERE cle = 'q:aspirateur:2026-12-24'), 'fait', 2,"
                " '2026-12-24T19:00:00+01:00', 'private',"
                " 'done:vacuum_regular:wa-24')"
            )
            self.tour_aspirateur(conn, "2026-12-27", "Chris", "prévu")

        conn.execute(
            "INSERT INTO tr_bascule (foyer_id, jour, faite_le, active)"
            " VALUES (1, '2026-12-24', '2026-12-23T17:00:00+01:00', 1)"
        )
        conn.commit()
        conn.close()

    @staticmethod
    def tour_aspirateur(conn, jour, nom, etat):
        conn.execute(
            "INSERT INTO tr_tours (cle, foyer_id, tache, genre, jour,"
            " titulaire_id, etat, origine) VALUES (?, 1, 'aspirateur',"
            " 'quotidien', ?, ?, ?, 'moteur')",
            (f"q:aspirateur:{jour}", jour, MEMBRES[nom], etat),
        )

    def agent(self, *instructions):
        """Ce que fait l'agent Node entre deux passages du scheduler."""

        conn = sqlite3.connect(self.db)

        for instruction in instructions:
            instruction(conn)

        conn.commit()
        conn.close()

    @classmethod
    def rate(cls, jour):
        return lambda c: c.execute(
            "UPDATE tr_tours SET etat = 'raté' WHERE cle = ?",
            (f"q:aspirateur:{jour}",),
        )

    @classmethod
    def pose(cls, jour, nom):
        return lambda c: cls.tour_aspirateur(c, jour, nom, "prévu")

    @staticmethod
    def declare(code, nom, le=DONE):
        def faire(c):
            c.execute(
                "UPDATE tr_tours SET etat = 'fait' WHERE cle = ?",
                (f"gm:2026-12-27:{code}",),
            )
            c.execute(
                "INSERT INTO tr_evenements (foyer_id, tour_id, action,"
                " acteur_id, le, source, cle) VALUES (1, (SELECT id FROM"
                " tr_tours WHERE cle = ?), 'fait', ?, ?, 'private', ?)",
                (f"gm:2026-12-27:{code}", MEMBRES[nom], le,
                 f"declare:cleaning:2026-12-27:{code}"),
            )

        return faire

    @staticmethod
    def rouvre(code, nom, le=DONE):
        def defaire(c):
            c.execute(
                "UPDATE tr_tours SET etat = 'prévu' WHERE cle = ?",
                (f"gm:2026-12-27:{code}",),
            )
            c.execute(
                "INSERT INTO tr_evenements (foyer_id, tour_id, action,"
                " acteur_id, le, source, motif, cle) VALUES (1, (SELECT id"
                " FROM tr_tours WHERE cle = ?), 'annulé', ?, ?, 'private',"
                " 'declarant', ?)",
                (f"gm:2026-12-27:{code}", MEMBRES[nom], le,
                 f"annule:declare:cleaning:2026-12-27:{code}"),
            )

        return defaire

    def relances(self):
        return {
            r["member_id"]: r for r in self.rows(
                "SELECT * FROM ob_delivery WHERE kind = 'initiative'"
                " ORDER BY delivery_key"
            )
        }

    def passer(self, jour):
        """Les tours que l'agent écrit avant le passage du jour (les tours
        d'aspirateur d'avance sautent les jours de silence)."""

        if jour == "2026-12-29":
            self.agent(self.rate("2026-12-27"), self.pose("2026-12-29", "Alex"))
        elif jour == "2027-01-02":
            self.agent(self.rate("2026-12-29"), self.pose("2027-01-02", "Bruno"))

        return self.jour(jour)

    def deroule_agent(self):
        for jour in JOURS:
            self.passer(jour)


class T00Garde(BasculeBase):

    def test_les_connexions_voient_les_tours_de_l_agent(self):
        self.activer(silence=False)
        db = ini.connect_read(self.db)

        try:
            self.assertTrue(tours_lecture.bascule_active(db))
            taches = [
                r["id"] for r in db.execute(
                    "SELECT id FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-27:%'"
                    " AND status = 'pending'"
                )
            ]
        finally:
            db.close()

        self.assertEqual(len(taches), 6)
        # L'ancienne table ne connaît rien de ce cycle.
        self.assertEqual(
            self.rows("SELECT id FROM tm_tasks WHERE id LIKE 'cleaning:2026-12-27:%'"),
            [],
        )


class T01SansLeSilence(BasculeBase):

    def test_fonction_eteinte_la_liste_ne_change_rien(self):
        # Même base de départ : fonction éteinte sans liste dans les règles,
        # puis fonction éteinte avec la liste : identique, ligne pour ligne.
        import shutil
        import tempfile
        from pathlib import Path

        depart = Path(tempfile.mkdtemp()) / "depart.sqlite"
        self.addCleanup(shutil.rmtree, depart.parent, True)
        shutil.copy(self.db, depart)

        self.activer(silence=False, liste=None)
        self.deroule_agent()
        avant = self.resume()

        shutil.copy(depart, self.db)
        self.activer(silence=False)
        self.deroule_agent()

        self.assertEqual(self.resume(), avant)
        self.assertIn("2026-12-31", {r["delivery_day"] for r in self.nm_jours()})

    def test_fonction_allumee_sans_liste_comme_avant(self):
        self.activer(liste=None)
        rapport_nm, _ = self.passer("2026-12-27")

        self.assertTrue(any("messages.silence" in w for w in rapport_nm["warnings"]))
        self.deroule_agent()
        self.assertIn("2026-12-31", {r["delivery_day"] for r in self.nm_jours()})


class T02Silence(BasculeBase):

    def setUp(self):
        super().setUp()
        self.activer()

    def test_rappels_du_grand_menage_les_28_et_30_rien_les_31_et_1er(self):
        self.deroule_agent()
        jours = sorted({
            (r["delivery_day"], r["status_reason"]) for r in self.nm_jours("calendar_reminder")
        } | {
            (r["delivery_day"], r["status_reason"]) for r in self.nm_jours()
            if r["kind"] != "calendar_reminder"
        })
        jours_de_rappel = sorted({
            r["delivery_day"] for r in self.nm_jours() if r["status"] == "sent"
        })

        self.assertNotIn("2026-12-31", jours_de_rappel)
        self.assertNotIn("2027-01-01", jours_de_rappel)
        self.assertIn("2026-12-28", jours_de_rappel)
        self.assertIn("2026-12-30", jours_de_rappel)
        # Rien de planifié ni d'envoyé un jour de silence, jamais rattrapé.
        for r in self.nm_jours():
            if r["delivery_day"] in ("2026-12-31", "2027-01-01"):
                self.assertEqual(r["status"], "skipped", r)
        self.assertTrue(jours)

    def test_rien_de_spontane_en_obligations_les_jours_de_silence(self):
        self.echange("2026-12-31")
        self.echange("2027-01-01")
        self.deroule_agent()

        for r in self.ob():
            self.assertNotIn(r["delivery_day"], ("2026-12-31", "2027-01-01"), r)

        echanges = self.rows(
            "SELECT status FROM ob_delivery WHERE kind = 'agreement_request'"
        )

        self.assertEqual([e["status"] for e in echanges], ["planned", "planned"])

    def test_aspirateur_suit_les_tours_ecrits_par_l_agent(self):
        self.deroule_agent()
        vacuum = [
            (r["delivery_day"], r["member_id"]) for r in self.ob()
            if r["obligation"] == "vacuum_regular"
        ]

        self.assertEqual(vacuum, [
            ("2026-12-27", 3), ("2026-12-28", 3),
            ("2026-12-29", 1), ("2026-12-30", 1),
            ("2027-01-02", 2), ("2027-01-03", 2),
        ])

    def test_tour_pose_le_30_marge_jusqu_au_premier_jour_parlant(self):
        # Tour de Chris posé par l'agent le 30/12 : premier rappel le 30/12,
        # marge qui saute le 31/12 et le 01/01, dernier rappel le 02/01.
        import obligation_rules as rules

        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM tr_tours WHERE cle = 'q:aspirateur:2026-12-27'")
        self.tour_aspirateur(conn, "2026-12-30", "Chris", "prévu")
        conn.commit()
        conn.close()

        db = ini.connect_read(self.db)

        try:
            events = [dict(r) for r in db.execute("SELECT * FROM ob_events")]
            moteur = tours_lecture.tours_du_moteur(db)
        finally:
            db.close()

        silence = frozenset(
            date.fromisoformat(x) for x in ("2026-12-31", "2027-01-01")
        )
        config = rules.load_config()

        def etat(jour, nudges, avec=True):
            return rules.cadence_replay(
                config, "vacuum_regular", events, (), 0, date.fromisoformat(jour),
                nudges, None, moteur, silence if avec else None,
            )

        rappel = [{"obligation": "vacuum_regular", "member": "Chris", "day": "2026-12-30"}]

        self.assertEqual(etat("2026-12-30", [])["stage"], "first")
        self.assertEqual(etat("2026-12-30", [])["deadline"], "2027-01-02")
        self.assertEqual(etat("2026-12-31", rappel)["stage"], None)
        self.assertEqual(etat("2027-01-01", rappel)["stage"], None)
        self.assertEqual(etat("2027-01-02", rappel)["stage"], "final")
        # Sans silence, l'échéance serait le 31/12.
        self.assertEqual(etat("2026-12-30", [], avec=False)["deadline"], "2026-12-31")

    def test_une_journee_rejouee_deux_fois_ne_change_rien(self):
        for jour in JOURS:
            self.passer(jour)
            avant = self.tout()
            self.jour(jour, envoyer=False)
            self.assertEqual(self.tout(), avant, jour)


class T03RelanceDeRetard(BasculeBase):
    """Cycle du 27/12, échéance 31/12, dimanche 03/01 : la relance unique,
    avec les déclarations et les réouvertures que l'agent écrit."""

    def setUp(self):
        super().setUp()
        self.activer(aspirateur=False, silence=False)

    def test_une_ligne_par_personne_citant_toutes_ses_taches(self):
        report = self.ob_prepare("2027-01-03", today="2027-01-03")
        lignes = self.relances()

        self.assertEqual(report["warnings"], [])
        self.assertEqual(sorted(lignes), [1, 2, 3])
        self.assertEqual(
            lignes[1]["delivery_key"], "ob:initiative:overdue_task:2026-12-27:m1"
        )
        self.assertEqual(
            lignes[1]["body"],
            texts.overdue_text("Alex", ["bathroom", "toilets"], "2026-12-31"),
        )
        self.assertEqual(
            lignes[1]["state_ref"],
            "overdue_task|2026-12-27|bathroom|Alex|2026-12-31",
        )
        self.assertNotIn(":", lignes[1]["body"])

    def test_tache_declaree_faite_par_l_agent_retiree_du_texte(self):
        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.agent(self.declare("toilets", "Alex"))
        self.ob_prepare("2027-01-03", today="2027-01-03")
        lignes = self.relances()

        self.assertEqual(len(lignes), 3)
        self.assertEqual(lignes[1]["status"], "planned")
        self.assertEqual(
            lignes[1]["body"], texts.overdue_text("Alex", "bathroom", "2026-12-31")
        )

    def test_premiere_tache_declaree_la_reference_suit_la_suivante(self):
        self.agent(self.declare("bathroom", "Alex"))
        self.ob_prepare("2027-01-03", today="2027-01-03")
        alex = self.relances()[1]

        self.assertEqual(
            alex["state_ref"], "overdue_task|2026-12-27|toilets|Alex|2026-12-31"
        )
        self.assertEqual(
            alex["body"], texts.overdue_text("Alex", "toilets", "2026-12-31")
        )

    def test_tout_declare_la_relance_est_ecartee_puis_rouverte_la_meme_ligne_revient(self):
        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.agent(self.declare("bathroom", "Alex"), self.declare("toilets", "Alex"))
        self.ob_prepare("2027-01-03", today="2027-01-03")
        alex = self.relances()[1]

        self.assertEqual(alex["status"], "skipped")

        # Réouverture : la même ligne (jamais partie) est remise à planned,
        # comme pour toute ligne écartée parce qu'elle n'était plus utile
        # (règle d'avant), avec la seule tâche rouverte, sans ligne de plus.
        self.agent(self.rouvre("bathroom", "Alex"))
        self.ob_prepare("2027-01-03", today="2027-01-03")
        alex = self.relances()[1]

        self.assertEqual(alex["status"], "planned")
        self.assertEqual(
            alex["body"], texts.overdue_text("Alex", "bathroom", "2026-12-31")
        )
        self.assertEqual(len(self.relances()), 3)

    def test_un_message_deja_parti_n_est_jamais_modifie(self):
        self.ob_prepare("2027-01-03", today="2027-01-03")
        self.execute(
            "UPDATE ob_delivery SET status = 'sent', sent_at = ?"
            " WHERE kind = 'initiative' AND member_id = 1", (STAMP,),
        )
        avant = self.relances()[1]
        self.agent(self.declare("bathroom", "Alex"))
        self.ob_prepare("2027-01-03", today="2027-01-03")

        self.assertEqual(self.relances()[1], avant)

    def test_deux_passages_rien_de_neuf(self):
        self.ob_prepare("2027-01-03", today="2027-01-03")
        avant = self.tout()
        self.ob_prepare("2027-01-03", today="2027-01-03")

        self.assertEqual(self.tout(), avant)


class T04DimancheDeSilence(BasculeBase):
    """Même cycle, mais le dimanche 03/01 est un jour de silence."""

    def setUp(self):
        BasculeBase.setUp(self)
        self.activer(aspirateur=False, silence=True, liste=["2027-01-03"])

    def test_un_dimanche_de_silence_aucune_relance(self):
        report = self.ob_prepare("2027-01-03", today="2027-01-03")

        self.assertEqual(report["skipped"], "jour_de_fete")
        self.assertEqual(self.relances(), {})

        # Le lendemain la relance n'est pas rattrapée : un seul dimanche.
        self.ob_prepare("2027-01-04", today="2027-01-04")
        self.assertEqual(self.relances(), {})


if __name__ == "__main__":
    import unittest

    unittest.main()
