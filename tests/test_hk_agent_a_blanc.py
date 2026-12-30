"""Relevé à blanc : les conversations privées des autres membres ne s'affichent pas."""

import importlib.util
import json
import sqlite3
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("hk_agent_a_blanc", ROOT / "scripts" / "hk_agent_a_blanc.py")
a_blanc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a_blanc)

JOUR = date(2026, 12, 29)


def base():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT);
        INSERT INTO members VALUES (1, 'Alex'), (2, 'Bruno');
        CREATE TABLE nm_delivery (delivery_key TEXT, kind TEXT, audience TEXT, member_id INTEGER, message_id TEXT,
          body TEXT, status TEXT, sent_at TEXT, reserved_at TEXT);
        CREATE TABLE ag_decisions (id INTEGER PRIMARY KEY, member_id INTEGER, declencheur TEXT, decision TEXT,
          raison TEXT, texte TEXT, faits_json TEXT, refus TEXT, modele TEXT, duree_ms INTEGER,
          jetons_entree INTEGER, jetons_sortie INTEGER, repli INTEGER, cree_le TEXT);
    """)
    for cle, audience, membre, corps in (
        ("a", "member", 1, "TEXTE-ALEX"), ("b", "member", 2, "PRIVE-BRUNO-PARTI"), ("c", "group", None, "TEXTE-GROUPE"),
    ):
        db.execute(
            "INSERT INTO nm_delivery VALUES (?, 'TYPE-' || ?, ?, ?, ?, ?, 'sent', '2026-12-29T10:00:00Z', NULL)",
            (cle, cle, audience, membre, cle, corps),
        )
    for membre, nom in ((1, "ALEX"), (2, "BRUNO"), (None, "GROUPE")):
        db.execute(
            """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, texte, faits_json, refus, modele,
               repli, cree_le) VALUES (?, ?, 'envoyer', ?, ?, ?, ?, 'm', 0, '2026-12-29T11:00:00Z')""",
            (membre, f"DECLENCHEUR-{nom}", f"RAISON-{nom} [heure 18:30]", f"BROUILLON-{nom}",
             json.dumps([{"texte": f"FAIT-{nom}"}]), f"REFUS-{nom}"),
        )
    db.execute(
        """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, repli, cree_le)
           VALUES (2, 'DECLENCHEUR-BRUNO', NULL, 'filtre:absent', 0, '2026-12-29T12:00:00Z')"""
    )
    return db


class ReleveABlanc(unittest.TestCase):
    def releve(self, personne=None):
        donnees = a_blanc.releve(base(), depuis=JOUR, jusqu_au=JOUR, personne=personne)
        return donnees, json.dumps(donnees, ensure_ascii=False) + a_blanc.en_texte(donnees, 150)

    def test_alex_et_le_groupe_en_entier(self):
        _, sortie = self.releve()

        for temoin in ("TEXTE-ALEX", "TEXTE-GROUPE", "RAISON-ALEX", "BROUILLON-GROUPE", "FAIT-ALEX", "REFUS-GROUPE"):
            self.assertIn(temoin, sortie)

    def test_rien_des_conversations_des_autres(self):
        for personne in (None, "Bruno"):
            donnees, sortie = self.releve(personne)

            for temoin in ("PRIVE-BRUNO", "TYPE-b", "RAISON-BRUNO", "BROUILLON-BRUNO", "FAIT-BRUNO",
                           "REFUS-BRUNO", "DECLENCHEUR-BRUNO", "absent"):
                self.assertNotIn(temoin, sortie)

            bruno = next(p for p in donnees["jours"][0]["personnes"] if p["nom"] == "Bruno")
            self.assertEqual(bruno["parti"], [{"heure": "11 h 00", "incertain": False}])
            self.assertEqual(bruno["agent"], [
                {"heure": "12 h 00", "decision": "envoyer", "heure_voulue": "18:30"},
                {"heure": "13 h 00", "decision": None, "heure_voulue": None},
            ])
            resume = donnees["resume"]["Bruno"]
            self.assertEqual(
                (resume["partis"], resume["decisions_refusees"], resume["appels"], resume["sans_appel"]),
                (1, 1, 1, {"total": 1}),
            )
            self.assertIn("18 h 30", sortie)


def base_agent():
    """Une base où l'agent est actif pour Alex et Bruno : un envoi réel chacun, un silence, un refus à l'envoi."""
    db = base()
    db.executescript("""
        CREATE TABLE ob_delivery (delivery_key TEXT, obligation TEXT, kind TEXT, audience TEXT, member_id INTEGER,
          message_id TEXT, body TEXT, status TEXT, status_reason TEXT, sent_at TEXT, reserved_at TEXT, updated_at TEXT);
        CREATE TABLE ag_pilotage (foyer_id INTEGER DEFAULT 1, cible TEXT, etat TEXT, mis_a_jour TEXT);
        INSERT INTO ag_pilotage (cible, etat, mis_a_jour) VALUES ('m1', 'actif', 'x'), ('m2', 'actif', 'x'),
          ('groupe', 'a_blanc', 'x');
    """)
    db.executescript("""
        ALTER TABLE nm_delivery ADD COLUMN status_reason TEXT;
        ALTER TABLE nm_delivery ADD COLUMN updated_at TEXT;
    """)
    ids = {}
    for membre, nom in ((1, "ALEX"), (2, "BRUNO")):
        db.execute(
            """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, texte, faits_json, modele, repli,
               cree_le) VALUES (?, 'creneau', 'envoyer', ?, ?, '[]', 'm', 0, '2026-12-30T08:50:00Z')""",
            (membre, f"RAISON-AGENT-{nom}", f"TEXTE-AGENT-{nom}"),
        )
        ids[membre] = db.execute("SELECT MAX(id) FROM ag_decisions").fetchone()[0]
        # Le message de l'agent et la ligne fixe qu'il couvrait, même message_id : un seul message parti.
        db.execute(
            "INSERT INTO ob_delivery VALUES (?, 'agent', 'agent_message', 'member', ?, ?, ?, 'sent', NULL, "
            "'2026-12-30T09:55:00Z', '2026-12-30T09:55:00Z', 'x')",
            (f"ob:agent:decision:{ids[membre]}", membre, f"AG{membre}", f"TEXTE-AGENT-{nom}"),
        )
        db.execute(
            "INSERT INTO ob_delivery VALUES (?, 'dishwasher', 'turn_nudge', 'member', ?, ?, ?, 'sent', NULL, "
            "'2026-12-30T09:55:00Z', '2026-12-30T09:55:00Z', 'x')",
            (f"ob:essai:{membre}", membre, f"AG{membre}", f"TEXTE-FIXE-{nom}"),
        )
    # Une ligne tue pour de bon, et un refus au moment d'envoyer.
    db.execute(
        "INSERT INTO ob_delivery VALUES ('ob:essai:9', 'laundry', 'turn_relance', 'member', 2, NULL, 'TEXTE-TU-BRUNO', "
        "'skipped', 'tu_par_agent', NULL, NULL, '2026-12-30T10:10:00Z')"
    )
    db.execute(
        """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, texte, faits_json, refus, modele, repli,
           cree_le) VALUES (1, 'creneau', 'envoyer', 'RAISON-REFUS', 'TEXTE-REFUSE', '[]', 'envoi.faits_perimes', 'm', 1,
           '2026-12-30T16:50:00Z')"""
    )
    return db


class ReleveAgentActif(unittest.TestCase):
    JOUR = date(2026, 12, 30)

    def releve(self, personne=None):
        donnees = a_blanc.releve(base_agent(), depuis=self.JOUR, jusqu_au=self.JOUR, personne=personne)
        return donnees, json.dumps(donnees, ensure_ascii=False) + a_blanc.en_texte(donnees, 150)

    def test_les_envois_de_l_agent_sont_comptes_et_reperes(self):
        donnees, sortie = self.releve()

        self.assertEqual(donnees["envois_par_la_boucle"], 2)
        self.assertEqual(donnees["modes"], {"Alex": "actif", "Bruno": "actif", "groupe": "a_blanc"})
        alex = next(p for p in donnees["jours"][0]["personnes"] if p["nom"] == "Alex")
        # Le message de l'agent et la ligne couverte partagent un message_id : un seul message parti.
        self.assertEqual(len(alex["parti"]), 1)
        self.assertTrue(alex["parti"][0]["par_agent"])
        self.assertEqual(donnees["resume"]["Alex"]["envoyes_par_agent"], 1)
        self.assertEqual(donnees["resume"]["Alex"]["refus_a_l_envoi"], 1)
        self.assertIn("ENVOYÉ PAR L'AGENT", sortie)
        self.assertIn("TEXTE-AGENT-ALEX", sortie)
        self.assertIn("REFUSÉ au moment d'envoyer", sortie)

    def test_rien_du_prive_de_bruno_meme_actif(self):
        for personne in (None, "Bruno"):
            donnees, sortie = self.releve(personne)

            for temoin in ("TEXTE-AGENT-BRUNO", "TEXTE-FIXE-BRUNO", "TEXTE-TU-BRUNO", "RAISON-AGENT-BRUNO", "turn_relance"):
                self.assertNotIn(temoin, sortie)

            bruno = next(p for p in donnees["jours"][0]["personnes"] if p["nom"] == "Bruno")
            self.assertEqual(bruno["parti"], [{"heure": "10 h 55", "incertain": False, "par_agent": True}])
            self.assertEqual(bruno["tu_par_agent"], [{"heure": "11 h 10"}])
            self.assertEqual(donnees["resume"]["Bruno"]["tus_par_agent"], 1)
            self.assertEqual(donnees["resume"]["Bruno"]["envoyes_par_agent"], 1)

    def test_refus_a_l_envoi_et_replis_de_la_boucle_distingues(self):
        db = base_agent()
        # Un repli de la boucle (pas de réponse utilisable) et une décision refusée par les garde-fous de la boucle.
        db.execute(
            """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, repli, cree_le)
               VALUES (1, 'creneau', NULL, 'panne_429', 1, '2026-12-30T07:50:00Z')"""
        )
        db.execute(
            """INSERT INTO ag_decisions (member_id, declencheur, decision, raison, texte, faits_json, refus, modele, repli,
               cree_le) VALUES (1, 'creneau', 'envoyer', 'RAISON-GARDE', 'TEXTE-GARDE', '[]', 'deux_points', 'm', 0,
               '2026-12-30T07:55:00Z')"""
        )
        donnees = a_blanc.releve(db, depuis=self.JOUR, jusqu_au=self.JOUR)
        alex = donnees["resume"]["Alex"]

        # Le refus noté par le transport (envoi.faits_perimes, repli 1) n'est ni un refus de la boucle ni un repli de la boucle.
        self.assertEqual(alex["refus_a_l_envoi"], 1)
        self.assertEqual(alex["replis"], 1)
        self.assertEqual(alex["decisions_refusees"], 1)

        sortie = a_blanc.en_texte(donnees, 150)

        self.assertEqual(sortie.count("REFUSÉ par les garde-fous"), 1)
        self.assertIn("REFUSÉ par les garde-fous, deux_points", sortie)
        self.assertEqual(sortie.count("REFUSÉ au moment d'envoyer"), 1)
        self.assertIn("replis de la boucle 1", sortie)

    def test_aucun_refus_de_boucle_pas_de_ligne_garde_fous_vide(self):
        # Seul un motif envoi.* existe pour Alex : aucune ligne « REFUSÉ par les garde-fous, » vide.
        sortie = a_blanc.en_texte(a_blanc.releve(base_agent(), depuis=self.JOUR, jusqu_au=self.JOUR), 150)

        self.assertNotIn("REFUSÉ par les garde-fous", sortie)
        self.assertIn("REFUSÉ au moment d'envoyer, le texte fixe est parti, faits_perimes", sortie)

    def test_base_sans_agent_inchangee(self):
        donnees = a_blanc.releve(base(), depuis=JOUR, jusqu_au=JOUR)

        self.assertEqual(donnees["envois_par_la_boucle"], 0)
        self.assertEqual(donnees["modes"], {})


if __name__ == "__main__":
    unittest.main()
