#!/usr/bin/env python3
"""
Housekeeper — E02 story 2.2 (S1, lot A), jours de fête côté moteur Python.

Scénario multi-jours du 27/12 au 03/01 sur une base fictive (cycle du 27/12,
échéance au 31/12), avec et sans la fonction silence_fetes :
- fonction éteinte ou instantané sans liste : aucun changement ;
- fonction allumée : rien de spontané le 31/12 ni le 01/01, les messages
  d'échange (agreement_*) restent planned, le rappel du jour d'échéance recule
  au 30/12 sans doublon ;
- aspirateur : le titulaire non prévenu le 31/12 est prévenu le 02/01, sans
  tour manqué le 31/12 ni le 01/01 (la marge saute les jours de silence) ;
- chaque journée rejouée deux fois : aucune nouvelle ligne, aucune entrée de
  journal ;
- échéance un samedi de silence : le rappel passe au dernier jour parlant,
  avec le texte de ce jour-là ;
- un second cycle après janvier n'est pas touché.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune lecture de la
vraie base.
    python3 -B -m unittest discover -s tests -p 'test_e02_fetes.py' -v
"""

import json
import shutil
import sqlite3
import sys
import tempfile

from datetime import date
from pathlib import Path
from unittest import mock

from test_e6_obligation_messages import STAMP, set_switches
from test_e7_reminders import REMINDERS_ON, RBase
from test_production_prepare import ROOT

sys.dont_write_bytecode = True

ENGINE = ROOT / "engine"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import fonctions  # noqa: E402
import jours_silence  # noqa: E402
import notification_manager as nm  # noqa: E402
import obligation_rules as rules  # noqa: E402

SILENCE = ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"]
ON = {
    **REMINDERS_ON,
    "shutters__reminders": True,
    "shutters__planning": True,
}
JOURS = [
    "2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31",
    "2027-01-01", "2027-01-02", "2027-01-03",
]
SPONTANEOUS = ("calendar_reminder", "weekly_planning", "turn_nudge",
               "retard_alert", "initiative")


def regles(valeur, depuis="2026-12-23"):
    return {"messages": {"silence": {
        "valeur": valeur, "depuis": depuis, "pourquoi": "Jours de fête",
    }}}


class FetesBase(RBase):

    def setUp(self):
        super().setUp()
        self.config_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.config_dir.cleanup)
        self.config = Path(self.config_dir.name) / "fonctions.json"
        patcher = mock.patch.object(fonctions, "CONFIG_PATH", self.config)
        patcher.start()
        self.addCleanup(patcher.stop)

    # --- mise en place ------------------------------------------------

    def cycle(self, sunday, saturday, deadline=None):
        conn = sqlite3.connect(self.db)

        for code, name in (
            ("bathroom", "Alex"), ("toilets", "Alex"),
            ("kitchen", "Bruno"), ("vacuum_deep", "Bruno"),
            ("common", "Chris"), ("mop", "Chris"),
        ):
            conn.execute(
                "INSERT INTO tm_tasks (id, task_code, assigned_to, due_at,"
                " status, cleaning, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)",
                (f"cleaning:{sunday}:{code}", code, name,
                 f"{saturday}T12:00:00+01:00", STAMP, STAMP),
            )

        if deadline:
            conn.execute(
                "INSERT OR IGNORE INTO tg_admin_ops (operation_key, kind,"
                " payload_json, reason, token, applied_at)"
                " VALUES ('k', 'override', '{}', 'r', 't', 'x')"
            )
            conn.execute(
                "INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day,"
                " kind, operation_key, created_at)"
                " VALUES (?, ?, 'holiday', 'k', 'x')", (sunday, deadline),
            )

        conn.commit()
        conn.close()

    def fonctions_et_regles(self, silence_allumee, liste=SILENCE):
        """Une fonction par ancien nom d'interrupteur allumé, plus
        silence_fetes ; instantané des règles avec la liste (None : sans
        clé messages.silence)."""

        conn = sqlite3.connect(self.db)
        noms = [
            row[0] for row in conn.execute(
                "SELECT name FROM ob_switches WHERE enabled = 1"
            )
        ]
        entrees = [
            {"nom": "f_" + n.replace(".", "_"), "libelle": n,
             "anciens": [n], "variables": {}} for n in noms
        ]
        entrees.append({
            "nom": "silence_fetes", "libelle": "Silence des jours de fête",
            "anciens": ["messages.silence_fetes"], "variables": {},
        })
        self.config.write_text(
            json.dumps({"fonctions": entrees}), encoding="utf-8"
        )
        conn.execute(
            "CREATE TABLE sw_fonctions (nom TEXT PRIMARY KEY,"
            " foyer_id INTEGER NOT NULL DEFAULT 1,"
            " allumee INTEGER NOT NULL CHECK (allumee IN (0, 1)),"
            " cle_operation TEXT NOT NULL, mis_a_jour TEXT NOT NULL)"
        )

        for entree in entrees:
            allumee = (
                silence_allumee if entree["nom"] == "silence_fetes" else True
            )
            conn.execute(
                "INSERT INTO sw_fonctions (nom, allumee, cle_operation,"
                " mis_a_jour) VALUES (?, ?, 'test', 'x')",
                (entree["nom"], 1 if allumee else 0),
            )

        conn.execute(
            "CREATE TABLE rg_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " foyer_id INTEGER NOT NULL DEFAULT 1, empreinte TEXT NOT NULL,"
            " regles_json TEXT NOT NULL, valide_le TEXT NOT NULL,"
            " fichiers_json TEXT NOT NULL, UNIQUE (foyer_id, empreinte))"
        )
        contenu = {"fetes": {"valeur": ["2027-01-01"], "depuis": "2026-12-08"}}

        if liste is not None:
            contenu = {**contenu, **regles(liste)}

        conn.execute(
            "INSERT INTO rg_snapshots (empreinte, regles_json, valide_le,"
            " fichiers_json) VALUES ('e1', ?, '2026-12-23T10:00:00.000Z', '{}')",
            (json.dumps(contenu),),
        )
        conn.commit()
        conn.close()

    def echange(self, day):
        """Un message d'échange (réponse à un geste d'un membre) planned ce
        jour-là : il ne doit jamais être écarté."""

        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO ob_delivery (delivery_key, obligation, kind,"
            " audience, member_id, delivery_day, not_before, state_ref, body,"
            " preference_scope, priority, created_by, status, created_at,"
            " updated_at) VALUES (?, 'shutters', 'agreement_request',"
            " 'member', 2, ?, '10:00', 'x', 'Une demande', 'shutters', 1,"
            " 'agent', 'planned', ?, ?)",
            (f"ob:shutters:agreement:{day}:m2", day, STAMP, STAMP),
        )
        conn.commit()
        conn.close()

    # --- déroulé ------------------------------------------------------

    def envoyer(self, day):
        """Ce que ferait le transport : tout ce qui est planned du jour
        part."""

        conn = sqlite3.connect(self.db)
        conn.execute(
            "UPDATE nm_delivery SET status = 'sent', sent_at = ?"
            " WHERE status = 'planned' AND delivery_day = ?", (STAMP, day),
        )
        conn.execute(
            "UPDATE ob_delivery SET status = 'sent', sent_at = ?"
            " WHERE status = 'planned' AND delivery_day = ?"
            " AND kind NOT LIKE 'agreement%'", (STAMP, day),
        )
        conn.commit()
        conn.close()

    def jour(self, day, envoyer=True):
        rapport_nm = nm.prepare_production(
            self.db, date.fromisoformat(day), True
        )
        rapport_ob = self.ob_prepare(day, today=day)

        if envoyer:
            self.envoyer(day)

        return rapport_nm, rapport_ob

    def tout(self):
        return json.dumps({
            table: self.rows(f"SELECT * FROM {table} ORDER BY 1, 2")
            for table in (
                "nm_delivery", "nm_delivery_log", "ob_delivery",
                "ob_delivery_log",
            )
        }, default=str, sort_keys=True)

    def resume(self):
        colonnes = "delivery_key, delivery_day, status, status_reason, body"

        return (
            self.rows(f"SELECT {colonnes} FROM nm_delivery ORDER BY 1"),
            self.rows(f"SELECT {colonnes} FROM ob_delivery ORDER BY 1"),
            self.rows(
                "SELECT delivery_key, event, reason FROM nm_delivery_log"
                " ORDER BY id"
            ),
            self.rows(
                "SELECT delivery_key, event, reason FROM ob_delivery_log"
                " ORDER BY id"
            ),
        )

    def resume(self):
        colonnes = "delivery_key, delivery_day, status, status_reason, body"

        return (
            self.rows(f"SELECT {colonnes} FROM nm_delivery ORDER BY 1"),
            self.rows(f"SELECT {colonnes} FROM ob_delivery ORDER BY 1"),
            self.rows(
                "SELECT delivery_key, event, reason FROM nm_delivery_log"
                " ORDER BY id"
            ),
            self.rows(
                "SELECT delivery_key, event, reason FROM ob_delivery_log"
                " ORDER BY id"
            ),
        )

    def nm_jours(self, kind=None):
        rows = self.rows(
            "SELECT delivery_day, kind, status, status_reason, member_id"
            " FROM nm_delivery ORDER BY delivery_day, delivery_key"
        )

        return [r for r in rows if kind is None or r["kind"] == kind]

    def ob(self, kinds=SPONTANEOUS):
        return [
            r for r in self.rows(
                "SELECT * FROM ob_delivery ORDER BY delivery_day,"
                " delivery_key"
            ) if r["kind"] in kinds
        ]

    def deroule(self):
        for jour in JOURS:
            self.jour(jour)


class DecembreBase(FetesBase):
    """Cycle du 27/12, échéance avancée au 31/12,
    dernier passage de l'aspirateur le 24/12 par Bruno."""

    def setUp(self):
        super().setUp()
        set_switches(self.db, **ON)
        self.cycle("2026-12-27", "2027-01-02", deadline="2026-12-31")
        self.add_event("vacuum_regular", "Bruno", "2026-12-24")


class T01SansLeSilence(DecembreBase):
    """Fonction éteinte ou liste absente : le comportement d'avant."""

    def test_fonction_eteinte_comme_avant(self):
        # Déroulé avec les anciens interrupteurs seuls, puis, sur la même base
        # de départ, avec la table des fonctions (silence_fetes éteinte) et une
        # liste dans les règles : identique, ligne pour ligne.
        depart = Path(self.config_dir.name) / "depart.sqlite"
        shutil.copy(self.db, depart)
        self.deroule()
        avant = self.resume()
        jours_nm = sorted({r["delivery_day"] for r in self.nm_jours()})

        # Le 31/12 le rappel d'échéance part (comportement d'avant).
        self.assertIn("2026-12-31", jours_nm)

        shutil.copy(depart, self.db)
        self.fonctions_et_regles(False)
        self.deroule()
        self.assertEqual(self.resume(), avant)

    def test_fonction_allumee_sans_liste_comme_avant(self):
        self.fonctions_et_regles(True, liste=None)
        rapport_nm, _ = self.jour("2026-12-27")
        self.assertTrue(any(
            "messages.silence" in w for w in rapport_nm["warnings"]
        ))
        self.deroule()
        self.assertIn("2026-12-31", {r["delivery_day"] for r in self.nm_jours()})


class T02Silence(DecembreBase):

    def setUp(self):
        super().setUp()
        self.fonctions_et_regles(True)

    def test_rien_de_spontane_le_31_et_le_1er(self):
        self.echange("2026-12-31")
        self.echange("2027-01-01")

        for jour in JOURS:
            rapport_nm, rapport_ob = self.jour(jour)

            if jour in ("2026-12-31", "2027-01-01"):
                self.assertEqual(rapport_ob["skipped"], "jour_de_fete")
                self.assertEqual(rapport_ob["messages_sent"], 0)
                self.assertEqual(
                    [d for d in rapport_ob["deliveries"]
                     if d["action"].startswith(("create", "refresh"))],
                    [],
                )

        silencieux = ("2026-12-31", "2027-01-01")

        # Aucune livraison nm ni ob spontanée ces deux jours.
        self.assertEqual(
            [r for r in self.nm_jours() if r["delivery_day"] in silencieux],
            [],
        )
        self.assertEqual(
            [r for r in self.ob() if r["delivery_day"] in silencieux], [],
        )

        # Les messages d'échange sont gardés (jamais écartés).
        for r in self.ob(kinds=("agreement_request",)):
            self.assertEqual(r["status"], "planned", r["delivery_key"])

        # Les autres jours parlent encore.
        for jour in ("2026-12-27", "2026-12-28", "2026-12-30"):
            self.assertTrue(
                [r for r in self.nm_jours() if r["delivery_day"] == jour],
                jour,
            )

    def test_le_rappel_du_jour_d_echeance_recule_au_30_sans_doublon(self):
        self.deroule()
        rappels = [r["delivery_day"] for r in self.nm_jours("cleaning_reminder")]

        # 3 membres : un rappel le 28 et un le 30, aucun le 31.
        self.assertEqual(sorted(set(rappels)), ["2026-12-28", "2026-12-30"])
        self.assertEqual(len(rappels), 6)

    def test_lignes_planned_du_jour_ecartees_avec_le_motif(self):
        # Des lignes planned du 31/12 existaient avant (préparées quand la
        # fonction était éteinte) : elles sont écartées, jamais supprimées.
        for jour in JOURS[:4]:
            self.jour(jour)

        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM sw_fonctions WHERE nom = 'silence_fetes'")
        conn.commit()
        conn.close()
        self.jour("2026-12-31", envoyer=False)
        planned = [
            r for r in self.nm_jours() if r["delivery_day"] == "2026-12-31"
        ]
        self.assertTrue(planned)
        self.assertTrue(all(r["status"] == "planned" for r in planned))

        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO sw_fonctions (nom, allumee, cle_operation,"
            " mis_a_jour) VALUES ('silence_fetes', 1, 'test', 'x')"
        )
        conn.commit()
        conn.close()
        # Un aperçu (sans écriture) montre ce qui serait écarté.
        apercu = nm.prepare_production(self.db, date(2026, 12, 31), False)
        self.assertTrue(all(
            d["action"] == "skip:jour_de_fete" for d in apercu["deliveries"]
        ))
        self.assertEqual(
            {r["status"] for r in self.nm_jours()
             if r["delivery_day"] == "2026-12-31"}, {"planned"},
        )

        nm.prepare_production(self.db, date(2026, 12, 31), True)
        apres = [
            r for r in self.nm_jours() if r["delivery_day"] == "2026-12-31"
        ]
        self.assertEqual(len(apres), len(planned))
        self.assertEqual({r["status"] for r in apres}, {"skipped"})
        self.assertEqual({r["status_reason"] for r in apres}, {"jour_de_fete"})
        journal = self.rows(
            "SELECT event, reason FROM nm_delivery_log WHERE event = 'skipped'"
        )
        self.assertEqual(len(journal), len(planned))
        self.assertEqual({j["reason"] for j in journal}, {"jour_de_fete"})

    def test_idempotence_chaque_journee_rejouee(self):
        for jour in JOURS:
            self.jour(jour)
            avant = self.tout()
            self.jour(jour)
            self.assertEqual(self.tout(), avant, jour)

    def test_aspirateur_premier_rappel_le_02_sans_tour_manque(self):
        self.deroule()
        vacuum = [
            (r["delivery_day"], r["member_id"]) for r in self.ob()
            if r["obligation"] == "vacuum_regular"
        ]

        # Chris (3) le 27 et le 28, Alex (1) le 29 et le 30, rien le 31 ni
        # le 1er, Bruno (2) le 2 janvier (premier rappel) et le 3 (dernier).
        self.assertEqual(vacuum, [
            ("2026-12-27", 3), ("2026-12-28", 3),
            ("2026-12-29", 1), ("2026-12-30", 1),
            ("2027-01-02", 2), ("2027-01-03", 2),
        ])

    def test_aspirateur_marge_qui_saute_les_jours_de_silence(self):
        self.deroule()
        config = rules.load_config()
        silence = frozenset(date.fromisoformat(x) for x in SILENCE)
        noms = {1: "Alex", 2: "Bruno", 3: "Chris"}
        db = sqlite3.connect(self.db)
        db.row_factory = sqlite3.Row
        events = [dict(r) for r in db.execute("SELECT * FROM ob_events")]
        nudges = [
            {"obligation": r["obligation"], "member": noms[r["member_id"]],
             "day": r["delivery_day"]}
            for r in db.execute(
                "SELECT obligation, delivery_day, member_id FROM ob_delivery"
                " WHERE kind = 'turn_nudge' AND status = 'sent'"
            )
        ]
        db.close()

        def etat(jour, avec):
            return rules.cadence_replay(
                config, "vacuum_regular", events, (), 0,
                date.fromisoformat(jour), nudges, None, None,
                silence if avec else None,
            )

        # Sans silence, Alex (rappelé le 29 et le 30) serait compté manqué
        # dès le 31.
        self.assertEqual(etat("2026-12-31", False)["missed"]["Alex"], 1)

        # Avec silence : pas de tour manqué le 31 ni le 1er, il l'est le 2.
        for jour in ("2026-12-31", "2027-01-01"):
            self.assertEqual(
                etat(jour, True)["missed"],
                {"Alex": 0, "Bruno": 0, "Chris": 1}, jour,
            )

        self.assertEqual(
            etat("2027-01-02", True)["missed"],
            {"Alex": 1, "Bruno": 0, "Chris": 1},
        )

    def test_les_veilles_de_volets_du_31_et_du_1er_ne_partent_pas(self):
        self.deroule()
        veilles = [r["delivery_day"] for r in self.ob(("calendar_reminder",))]

        self.assertNotIn("2026-12-31", veilles)
        self.assertNotIn("2027-01-01", veilles)
        # La veille du 31/12 part le 30 ; celle du 02/01 ne part pas (le 1er
        # est un jour de silence) : silence seul, sans message de retard.
        self.assertIn("2026-12-30", veilles)
        self.assertFalse([r for r in self.ob(("retard_alert",))
                          if r["obligation"] == "shutters"])

    def test_preview_apercus_le_31_et_le_1er(self):
        sortie = nm.preview_messages(self.db, date(2026, 12, 30), 3)
        self.assertEqual(sortie.count("Jour de fête : aucun message spontané"), 2)
        self.assertNotIn("(prod:remind:2026-12-31", sortie)
        self.assertNotIn("ATTENTION : Jour de fête", sortie)


class T03EcheanceUnSamediDeSilence(FetesBase):

    def test_le_rappel_passe_au_dernier_jour_parlant_avec_son_texte(self):
        set_switches(self.db, **ON)
        # Cycle du 27/12, échéance le samedi 02/01 (sans exception), samedi
        # et vendredi en silence : le rappel du vendredi et celui du samedi
        # passent au jeudi 31/12.
        self.cycle("2026-12-27", "2027-01-02")
        self.fonctions_et_regles(True, liste=["2027-01-01", "2027-01-02"])

        for jour in ("2026-12-28", "2026-12-30", "2026-12-31", "2027-01-01",
                     "2027-01-02"):
            self.jour(jour)

        rappels = self.nm_jours("cleaning_reminder")
        self.assertEqual(
            sorted({r["delivery_day"] for r in rappels}),
            ["2026-12-28", "2026-12-30", "2026-12-31"],
        )
        corps = self.rows(
            "SELECT body FROM nm_delivery WHERE delivery_day = '2026-12-31'"
            " AND kind = 'cleaning_reminder'"
        )
        self.assertTrue(corps)
        self.assertTrue(all("samedi 2 janvier" in c["body"] for c in corps))
        self.assertTrue(all(":" not in c["body"] for c in corps))


class T04SecondCycle(DecembreBase):

    def test_un_cycle_apres_janvier_n_est_pas_touche(self):
        self.fonctions_et_regles(True)
        self.deroule()
        self.cycle("2027-01-10", "2027-01-16")

        for jour in ("2027-01-10", "2027-01-11", "2027-01-13", "2027-01-15",
                     "2027-01-16"):
            self.jour(jour)

        jours = sorted({
            r["delivery_day"] for r in self.nm_jours()
            if r["delivery_day"] >= "2027-01-10"
        })
        self.assertEqual(
            jours,
            ["2027-01-10", "2027-01-11", "2027-01-13", "2027-01-15",
             "2027-01-16"],
        )


class T05Lecture(FetesBase):

    def test_jours_silence_lit_la_meme_chose_que_le_scenario(self):
        set_switches(self.db, **ON)
        self.fonctions_et_regles(True)
        db = sqlite3.connect(self.db)
        db.row_factory = sqlite3.Row
        self.assertTrue(jours_silence.jour_de_silence(db, date(2026, 12, 31)))
        self.assertFalse(jours_silence.jour_de_silence(db, date(2026, 12, 30)))
        db.close()


if __name__ == "__main__":
    import unittest

    unittest.main()
