#!/usr/bin/env python3
"""E12 story 12.4 : relais par une deuxième machine, sur deux dossiers et un
Docker simulé."""

import json
import subprocess
import sys
import unittest
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from banc_sauvegarde import Projet, hk_sauvegarde, paris, relais


class FauxDocker:
    def __init__(self, echec_sur=None):
        self.appels = []
        self.echec_sur = echec_sur

    def __call__(self, commande, **options):
        self.appels.append((commande, options.get("cwd")))
        code = 1 if self.echec_sur and commande[3].endswith(self.echec_sur) else 0
        return subprocess.CompletedProcess(commande, code)


class RelaisTest(unittest.TestCase):
    def setUp(self):
        self.p = Projet(relais=True)
        self.principale = self.p.config
        # La deuxième machine : mêmes destinations, son propre dossier, actif éteint.
        self.seconde_racine = self.p.tmp / "seconde"
        self.seconde_racine.mkdir()
        self.seconde = dict(self.p.config, actif=False)
        self.debut = paris(30, 11, 0)
        self.p.sauvegarder(self.debut)
        relais.ecrire_battement(self.p.racine, self.principale, self.debut)
        self.alertes = []

    def tearDown(self):
        self.p.fermer()

    def envoyer(self, sujet, corps):
        self.alertes.append((sujet, corps))
        return {"poste": "ok"}

    def surveiller(self, minutes, **options):
        return relais.surveiller(
            self.seconde_racine, self.seconde, self.debut + timedelta(minutes=minutes),
            envoyer=self.envoyer, **options,
        )

    def reprendre(self, minutes, confirmer=lambda: True, docker=None, vers="reprise"):
        docker = docker or FauxDocker()
        return relais.reprendre(
            self.seconde_racine, self.seconde, self.p.tmp / vers, self.debut + timedelta(minutes=minutes),
            confirmer=confirmer, lancer=docker,
        ), docker

    def refus(self, minutes, **options):
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde) as cas:
            self.reprendre(minutes, **options)
        return cas.exception.code

    def test_eteint_aucun_signe_de_vie_ni_commande(self):
        eteint = dict(self.principale, relais=False)
        self.assertEqual(relais.ecrire_battement(self.p.racine, eteint, self.debut), {})
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde) as cas:
            relais.surveiller(self.seconde_racine, dict(self.seconde, relais=False), self.debut)
        self.assertEqual(cas.exception.code, "relais_eteint")

    def test_la_deuxieme_machine_n_ecrit_pas_de_signe_de_vie(self):
        self.assertEqual(relais.ecrire_battement(self.seconde_racine, self.seconde, self.debut), {})

    def test_alerte_a_30_minutes_de_silence_et_une_seule(self):
        self.assertFalse(self.surveiller(29)["alerte"])
        resultat = self.surveiller(30)
        self.assertTrue(resultat["silence"] and resultat["alerte"])
        self.assertFalse(self.surveiller(35)["alerte"])
        self.assertEqual(len(self.alertes), 1)
        sujet, corps = self.alertes[0]
        self.assertNotIn(":", sujet + corps)
        self.assertTrue(corps.startswith("Bonjour Alex"))
        self.assertIn("mercredi 30 décembre à 11 h", corps)

    def test_le_retour_du_signe_de_vie_rearme_l_alerte(self):
        self.surveiller(40)
        relais.ecrire_battement(self.p.racine, self.principale, self.debut + timedelta(minutes=45))
        self.assertFalse(self.surveiller(46)["silence"])
        self.assertTrue(self.surveiller(90)["alerte"])
        self.assertEqual(len(self.alertes), 2)

    def test_envoi_rate_est_retente(self):
        resultat = relais.surveiller(
            self.seconde_racine, self.seconde, self.debut + timedelta(minutes=40),
            envoyer=lambda _s, _c: {"poste": "echec"},
        )
        self.assertTrue(resultat["alerte"])
        self.assertTrue(self.surveiller(45)["alerte"])
        self.assertEqual(len(self.alertes), 1)

    def test_a_blanc_n_envoie_ni_n_ecrit_rien(self):
        resultat = self.surveiller(40, a_blanc=True)
        self.assertIn("Bonjour Alex", resultat["texte"])
        self.assertEqual(self.alertes, [])
        self.assertFalse((self.seconde_racine / "backups").exists())

    def test_reprise_refusee_tant_que_la_principale_vit(self):
        self.assertEqual(self.refus(29), "principale_vivante")
        self.assertFalse((self.p.tmp / "reprise").exists())

    def test_reprise_refusee_sans_confirmation(self):
        self.assertEqual(self.refus(60, confirmer=lambda: False), "non_confirme")
        self.assertFalse((self.p.tmp / "reprise").exists())
        self.assertFalse((self.p.copie / relais.REPRISE).exists())

    def test_reprise_refusee_sur_la_machine_principale(self):
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde) as cas:
            relais.reprendre(
                self.p.racine, self.principale, self.p.tmp / "reprise", self.debut + timedelta(hours=2),
                confirmer=lambda: True, lancer=FauxDocker(),
            )
        self.assertEqual(cas.exception.code, "machine_principale")

    def test_au_clavier_sans_terminal_rien_n_est_confirme(self):
        self.assertFalse(relais._confirmer_au_clavier())

    def test_reprise_restaure_demarre_puis_refuse_une_seconde(self):
        resultat, docker = self.reprendre(45)
        self.assertEqual(resultat["demarres"], ["compose.yaml", "compose.scheduler.yaml"])
        vers = self.p.tmp / "reprise"
        self.assertEqual(docker.appels, [
            (["docker", "compose", "-f", str(vers / f), "up", "-d", "--build"], str(vers))
            for f in ("compose.yaml", "compose.scheduler.yaml")
        ])
        self.assertTrue((vers / "data" / "housekeeper.sqlite").is_file())
        self.assertTrue((self.p.copie / relais.REPRISE).is_file())
        self.assertEqual(self.refus(120, vers="reprise2"), "deja_reprise")
        self.assertFalse(self.surveiller(120)["alerte"])

    def test_docker_en_echec_ne_marque_pas_la_reprise(self):
        self.assertEqual(self.refus(45, docker=FauxDocker(echec_sur="compose.yaml")), "demarrage")
        self.assertFalse((self.p.copie / relais.REPRISE).exists())

    def test_programme_sauvegarder_ecrit_le_signe_de_vie(self):
        chemin = self.p.tmp / "sauvegarde.json"
        chemin.write_text(json.dumps(self.principale), encoding="utf-8")
        sortie = subprocess.run(
            [sys.executable, "-B", str(Path(relais.__file__).with_name("hk_sauvegarde.py")), "sauvegarder",
             "--racine", str(self.p.racine), "--config", str(chemin),
             "--maintenant", "2026-12-30T09:00:00Z"],  # 10 h, fenêtre sans sauvegarde
            capture_output=True, text=True, timeout=120,
        )
        resultat = json.loads(sortie.stdout)
        self.assertEqual(resultat["raison"], "fenetre_interdite")
        self.assertEqual(resultat["battement"], {"disque_c": "ecrit"})
        battement = json.loads((self.p.copie / relais.BATTEMENT).read_text(encoding="utf-8"))
        self.assertEqual(battement, {"le": "2026-12-30T09:00:00Z"})


if __name__ == "__main__":
    unittest.main()
