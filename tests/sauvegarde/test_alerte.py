#!/usr/bin/env python3
"""E12 story 12.3 : alerte quand la sauvegarde manque."""

import json
import sys
import unittest
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from banc_sauvegarde import Projet, hk_sauvegarde, paris

import simulation
import sondes
from simulation import Banc


class SondeTest(unittest.TestCase):
    def setUp(self):
        self.banc = Banc()
        simulation._preparer_commun(self.banc)
        self.banc.creer_base()
        self.debut = self.banc.maintenant
        self.memoire = {}

    def tearDown(self):
        self.banc.nettoyer()

    def sonde(self):
        return sondes.sonde_sauvegarde(self.banc.contexte(), self.memoire)

    def a(self, **duree):
        """Avance par pas de cinq minutes, comme le cron, et rend le dernier contrôle."""
        cible = self.debut + timedelta(**duree)
        resultat = self.sonde()
        while self.banc.maintenant < cible:
            self.banc.maintenant = min(cible, self.banc.maintenant + timedelta(minutes=5))
            resultat = self.sonde()
        return resultat

    def test_muette_sans_reglage_ou_eteinte(self):
        self.assertIsNone(self.sonde())
        self.banc.regler_sauvegarde(actif=False)
        self.banc.sauvegarde_faite(self.debut - timedelta(days=30))
        self.assertIsNone(self.sonde())
        self.assertIsNone(self.a(hours=50))

    def test_alerte_apres_36_heures_et_pas_avant(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.debut)
        self.assertEqual(self.a(hours=36)["statut"], "ok")
        resultat = self.a(hours=36, minutes=5)
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "absente"))

    def test_premiere_activation_36_heures_de_delai(self):
        self.banc.regler_sauvegarde()
        self.assertEqual(self.a(hours=36)["statut"], "ok")
        self.assertEqual(self.a(hours=36, minutes=5)["motif"], "absente")

    def test_copie_manquante_distinguee(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.debut - timedelta(hours=40))
        self.banc.sauvegarde_faite(self.debut - timedelta(hours=1), copie=False)
        resultat = self.sonde()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "copie"))

    def test_archive_disparue_ne_compte_pas(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.debut)
        for archive in (self.banc.dossier_temp / "backups" / "auto").glob("hk-*"):
            archive.unlink()
        self.assertEqual(self.sonde()["statut"], "suspect")

    def test_reglage_illisible_est_suspect(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde.write_text("{", encoding="utf-8")
        self.assertEqual(self.sonde()["motif"], "illisible")
        self.banc.sauvegarde.write_text('{"actif": "oui", "dossier_local": "x"}', encoding="utf-8")
        self.assertEqual(self.sonde()["motif"], "illisible")

    def test_retour_d_un_pc_eteint_laisse_30_minutes_au_rattrapage(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.debut)
        self.sonde()
        self.banc.maintenant = self.debut + timedelta(days=3)  # PC éteint trois jours
        self.assertEqual(self.sonde()["statut"], "inconnu")
        self.banc.sauvegarde_faite(self.banc.maintenant)
        self.assertEqual(self.sonde()["statut"], "ok")

    def test_lit_l_etat_ecrit_par_le_vrai_programme(self):
        projet = Projet()
        self.addCleanup(projet.fermer)
        projet._ecrire("config/sauvegarde.json", json.dumps(projet.config))
        projet.sauvegarder(paris(30))
        self.banc.sauvegarde = projet.racine / "config" / "sauvegarde.json"
        self.banc.maintenant = paris(30, 12)
        self.assertEqual(self.sonde()["detail"], "La sauvegarde est à jour.")
        self.banc.maintenant = paris(31, 16, 10)
        self.memoire.clear()
        self.assertEqual(self.sonde()["motif"], "absente")


class AlerteTest(unittest.TestCase):
    """Par le moteur complet : une alerte, un rétabli, rien quand c'est éteint."""

    def setUp(self):
        self.banc = Banc()
        simulation._preparer_commun(self.banc)
        self.banc.creer_base()

    def tearDown(self):
        self.banc.nettoyer()

    def passer(self, fois):
        for _ in range(fois):
            self.banc.avancer(minutes=5)
            self.banc.passage()

    def sujets(self):
        return [e["sujet"] for e in self.banc.canaux.envois]

    def test_eteinte_absente_de_l_etat_et_des_resultats(self):
        self.banc.regler_sauvegarde(actif=False)
        self.passer(3)
        self.assertNotIn("sauvegarde", self.banc.etat()["controles"])
        self.assertNotIn("sauvegarde", self.banc.derniere["controles"])
        self.assertEqual(self.sujets(), [])

    def test_une_alerte_puis_un_retabli(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.banc.maintenant - timedelta(hours=40))
        self.passer(6)
        self.assertEqual(self.sujets(), ["Housekeeper, sauvegarde en retard"])
        corps = self.banc.canaux.envois[0]["corps"]
        self.assertNotIn(":", corps)
        self.assertTrue(corps.startswith("Bonjour Alex"))
        self.banc.sauvegarde_faite(self.banc.maintenant)
        self.passer(2)
        self.assertEqual(self.sujets()[1:], ["Housekeeper, rétabli, sauvegarde en retard"])

    def test_eteindre_pendant_un_incident_retire_le_controle_sans_message(self):
        self.banc.regler_sauvegarde()
        self.banc.sauvegarde_faite(self.banc.maintenant - timedelta(hours=40))
        self.passer(3)
        self.banc.regler_sauvegarde(actif=False)
        self.passer(3)
        self.assertEqual(len(self.sujets()), 1)
        self.assertNotIn("sauvegarde", self.banc.etat()["controles"])
        self.assertEqual(self.banc.derniere["incidents_ouverts"], [])

    def test_scenario_de_simulation(self):
        lignes = []
        banc, _passages = simulation.jouer("sauvegarde", lignes.append)
        self.addCleanup(banc.nettoyer)
        self.assertEqual(len(banc.canaux.envois), 2, "\n".join(lignes))
        self.assertIn("sauvegarde automatique", banc.canaux.envois[0]["corps"])
        self.assertIn("rétabli", banc.canaux.envois[1]["sujet"])


if __name__ == "__main__":
    unittest.main()
