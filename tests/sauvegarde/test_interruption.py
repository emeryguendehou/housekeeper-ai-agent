#!/usr/bin/env python3
"""E12 : arrêt brutal (coupure de courant). Une sauvegarde interrompue ne passe
jamais pour valide, et le passage suivant répare.

L'arrêt est joué par un processus fils qui meurt à un endroit choisi avec
os._exit : aucun « finally » ne s'exécute, comme lors d'une coupure."""

import os
import shutil
import sys
import tarfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from banc_sauvegarde import Projet, hk_sauvegarde, paris, relais

MORT = 9


class CommunTest(unittest.TestCase):
    def setUp(self):
        self.p = Projet()

    def tearDown(self):
        self.p.fermer()

    def couper(self, objet, nom, remplacement, maintenant):
        """Lance une sauvegarde dans un fils qui meurt dans `objet.nom`."""
        fils = os.fork()
        if fils == 0:
            try:
                with mock.patch.object(objet, nom, remplacement):
                    self.p.sauvegarder(maintenant)
            finally:
                os._exit(0)
        _pid, statut = os.waitpid(fils, 0)
        self.assertEqual(os.waitstatus_to_exitcode(statut), MORT, "l'arrêt n'a pas eu lieu")

    def valides(self, dossier):
        return [n for n in self.p.noms(dossier)]

    def aucune_completude(self):
        chemin = self.p.local / "etat.json"
        if chemin.exists():
            self.assertNotIn("complete", self.p.etat())

    def reparer(self, maintenant):
        resultat, code = self.p.sauvegarder(maintenant)
        self.assertEqual(code, 0, resultat)
        self.assertEqual(self.p.restes(), [])
        self.assertEqual(self.p.restes(self.p.copie), [])
        dernier = self.p.etat()["complete"]["archive"]
        for dossier in (self.p.local, self.p.copie):
            archive = dossier / dernier
            hk_sauvegarde.lire_archive(archive)  # lève si abîmée
        return resultat


class CoupureTest(CommunTest):
    def test_pendant_l_ecriture_de_l_archive(self):
        vrai = tarfile.TarFile.add
        appels = []

        def add(archive, *args, **options):
            appels.append(1)
            if len(appels) == 3:
                os._exit(MORT)
            return vrai(archive, *args, **options)

        self.couper(tarfile.TarFile, "add", add, paris(30))
        self.assertEqual(self.p.noms(), [], "aucune archive ne porte un nom valide")
        self.assertTrue(self.p.restes(), "des restes sont là, avec des secrets")
        self.aucune_completude()

        resultat = self.reparer(paris(30, 4, 15))
        self.assertEqual(resultat["action"], "archive")
        self.assertGreaterEqual(resultat["restes_nettoyes"], 2)

    def test_apres_le_renommage_avant_la_note(self):
        vrai = hk_sauvegarde.ecrire_json

        def ecrire(chemin, donnees):
            if Path(chemin).name == "etat.json":
                os._exit(MORT)
            vrai(chemin, donnees)

        self.couper(hk_sauvegarde, "ecrire_json", ecrire, paris(30))
        self.assertEqual(len(self.p.noms()), 1)
        self.aucune_completude()

        resultat = self.reparer(paris(30, 4, 15))  # relue, reprise, copiée
        self.assertEqual((resultat["action"], resultat["mises_de_cote"]), ("rien", 0))
        self.assertEqual(resultat["copies"], {"disque_c": "ecrite"})
        self.assertEqual(self.p.etat()["complete"]["cree_le"], "2026-12-30T03:05:00Z")

    def test_pendant_la_copie(self):
        def copier(source, cible):
            Path(cible).write_bytes(Path(source).read_bytes()[:100])
            if str(cible).startswith(str(self.p.copie)):
                os._exit(MORT)

        self.couper(hk_sauvegarde.shutil, "copyfile", copier, paris(30))
        self.assertEqual(self.p.noms(self.p.copie), [], "pas de copie au nom valide")
        self.assertNotIn("complete", self.p.etat())
        self.assertIn("derniere", self.p.etat())

        resultat = self.reparer(paris(30, 4, 15))
        self.assertEqual(resultat["copies"], {"disque_c": "ecrite"})


class FichierAbimeTest(CommunTest):
    """Ce que laisse parfois une coupure : bon nom, contenu à zéro."""

    def zeros(self, chemin):
        chemin.write_bytes(b"\0" * chemin.stat().st_size)

    def test_archive_locale_abimee_est_mise_de_cote_et_refaite(self):
        self.p.sauvegarder(paris(30))
        nom = self.p.noms()[0]
        self.zeros(self.p.local / nom)
        resultat, code = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual((code, resultat["mises_de_cote"], resultat["action"]), (0, 1, "archive"), resultat)
        self.assertTrue((self.p.local / f"{nom}.invalide").is_file())
        self.assertEqual(self.p.noms(), ["hk-sauvegarde-20261230-041500.tar.gz"])
        self.assertEqual(self.p.etat()["complete"]["archive"], self.p.noms()[0])

    def test_archive_non_notee_et_abimee_ne_compte_pas(self):
        self.p.local.mkdir(parents=True)
        faux = self.p.local / "hk-sauvegarde-20261230-040000.tar.gz"
        faux.write_bytes(b"\0" * 500)
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["mises_de_cote"], resultat["action"]), (0, 1, "archive"))

    def test_copie_abimee_de_la_bonne_taille_est_reecrite(self):
        self.p.sauvegarder(paris(30))
        copie = self.p.copie / self.p.noms()[0]
        self.zeros(copie)
        resultat, code = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual((code, resultat["copies"]["disque_c"]), (0, "ecrite"))
        hk_sauvegarde.lire_archive(copie)

    def test_etat_vide_apres_coupure(self):
        self.p.sauvegarder(paris(30))
        (self.p.local / "etat.json").write_bytes(b"")
        resultat, code = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual((code, resultat["action"]), (0, "rien"))
        self.assertEqual(self.p.etat()["complete"]["archive"], self.p.noms()[0])

    def test_identifiants_de_session_abimes(self):
        (self.p.session / "creds.json").write_bytes(b"\0" * 30)
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, self.p.etat()["dernier_echec"]["code"]), (1, "session_abimee"))
        self.assertEqual(self.p.noms(), [])

    def test_reprise_prend_la_derniere_copie_intacte(self):
        self.p.sauvegarder(paris(29))
        self.p.sauvegarder(paris(30))
        self.zeros(self.p.copie / "hk-sauvegarde-20261230-040500.tar.gz")
        seconde = self.p.tmp / "seconde"
        seconde.mkdir()
        config = dict(self.p.config, actif=False, relais=True)
        resultat = relais.reprendre(
            seconde, config, self.p.tmp / "reprise", paris(30, 12), confirmer=lambda: True,
            lancer=lambda *_a, **_o: mock.Mock(returncode=0),
        )
        self.assertEqual(resultat["archive"], "hk-sauvegarde-20261229-040500.tar.gz")


class RestaurationCoupeeTest(CommunTest):
    def test_le_dossier_n_est_jamais_a_moitie_rempli(self):
        self.p.sauvegarder(paris(30))
        cible = self.p.tmp / "restaure"
        fils = os.fork()
        if fils == 0:
            try:
                with mock.patch.object(hk_sauvegarde.shutil, "move", lambda *_a: os._exit(MORT)):
                    hk_sauvegarde.restaurer(self.p.racine, self.p.config, cible)
            finally:
                os._exit(0)
        _pid, statut = os.waitpid(fils, 0)
        self.assertEqual(os.waitstatus_to_exitcode(statut), MORT)
        self.assertFalse(cible.exists())

        reste = next(self.p.tmp.glob(".restauration-*"))
        os.utime(reste, (0, 0))  # ancien : le prochain passage le retire
        self.assertTrue(hk_sauvegarde.restaurer(self.p.racine, self.p.config, cible)["restaure"])
        self.assertEqual(list(self.p.tmp.glob(".restauration-*")), [])


class SondeTailleTest(unittest.TestCase):
    def test_archive_tronquee_ne_compte_pas_pour_la_surveillance(self):
        import sondes
        from simulation import Banc

        projet = Projet()
        self.addCleanup(projet.fermer)
        banc = Banc()
        self.addCleanup(banc.nettoyer)
        projet._ecrire("config/sauvegarde.json", __import__("json").dumps(projet.config))
        projet.sauvegarder(paris(30))
        banc.sauvegarde = projet.racine / "config" / "sauvegarde.json"
        banc.maintenant = paris(30, 12)
        self.assertEqual(sondes.sonde_sauvegarde(banc.contexte(), {})["statut"], "ok")
        archive = projet.local / projet.noms()[0]
        archive.write_bytes(archive.read_bytes()[:50])
        banc.maintenant = paris(31, 18)
        self.assertEqual(sondes.sonde_sauvegarde(banc.contexte(), {})["statut"], "suspect")
        banc.maintenant = paris(30, 12)
        memoire = {"actif_depuis": "2026-12-01T00:00:00Z"}
        self.assertEqual(sondes.sonde_sauvegarde(banc.contexte(), memoire)["statut"], "suspect")


if __name__ == "__main__":
    unittest.main()
