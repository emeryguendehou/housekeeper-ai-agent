#!/usr/bin/env python3
"""E12 story 12.2 : restauration prouvée."""

import io
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tarfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from banc_sauvegarde import SENTINELLE, Projet, hk_sauvegarde, paris


class CommunTest(unittest.TestCase):
    def setUp(self):
        self.p = Projet()
        self.p.ecrivain.execute("INSERT INTO paires VALUES (1, 'dans le WAL')")
        self.p.ecrivain.commit()
        resultat, _ = self.p.sauvegarder(paris(30))
        self.archive = self.p.local / resultat["archive"]
        self.cible = self.p.tmp / "restaure"

    def tearDown(self):
        self.p.fermer()

    def refus(self, vers=None, archive=None):
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde) as cas:
            hk_sauvegarde.restaurer(self.p.racine, self.p.config, vers or self.cible, archive or self.archive)
        self.assertNotIn(SENTINELLE, cas.exception.message)
        return cas.exception.code

    def refaire(self, modifier):
        """Copie de l'archive dont les membres passent par `modifier`."""
        sortie = self.p.tmp / "modifiee.tar.gz"
        with tarfile.open(self.archive) as source, tarfile.open(sortie, "w:gz") as cible:
            for membre in source.getmembers():
                contenu = source.extractfile(membre).read()
                for nom, octets in modifier(membre.name, contenu):
                    info = tarfile.TarInfo(nom)
                    info.size = len(octets)
                    cible.addfile(info, io.BytesIO(octets))
        return sortie


class RestaurationTest(CommunTest):
    def test_tout_revient_a_l_identique(self):
        (self.p.racine / "config" / "foyer.json").write_text("après la sauvegarde", encoding="utf-8")
        resultat = hk_sauvegarde.restaurer(self.p.racine, self.p.config, self.cible)
        self.assertTrue(resultat["restaure"])

        for relatif, attendu in (
            ("config/foyer.json", '{"a": 1}'), (".env", "FACTICE=1\n"), ("secrets/cle", "cle-factice\n"),
            ("engine/code.py", "print('code')\n"), ("stt/lexicon_fr.txt", "mot\n"),
            (f"data/whatsapp-session/session-{SENTINELLE}.json", '{"v": 1}'),
        ):
            self.assertEqual((self.cible / relatif).read_text(encoding="utf-8"), attendu, relatif)

        base = sqlite3.connect(self.cible / "data" / "housekeeper.sqlite")
        self.assertEqual(base.execute("SELECT texte FROM paires").fetchall(), [("dans le WAL",)])
        self.assertEqual(base.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        base.close()

        journal = subprocess.run(
            ["git", "-C", str(self.cible), "log", "--oneline"], capture_output=True, text=True, check=True
        ).stdout
        self.assertIn("projet factice", journal)
        distants = subprocess.run(
            ["git", "-C", str(self.cible), "remote"], capture_output=True, text=True, check=True
        ).stdout
        self.assertEqual(distants, "")

        def mode(relatif):
            return stat.S_IMODE(os.stat(self.cible / relatif).st_mode)

        self.assertEqual(mode("."), 0o700)
        self.assertEqual(mode("data"), 0o700)
        self.assertEqual(mode("secrets"), 0o700)
        self.assertEqual(mode(".env"), 0o600)
        self.assertEqual(mode("data/housekeeper.sqlite"), 0o600)
        self.assertEqual(mode("data/whatsapp-session/creds.json"), 0o600)
        self.assertEqual(mode("config/foyer.json"), 0o644, "lisible par les conteneurs comme avant")
        self.assertEqual(mode("engine/code.py"), 0o644)
        self.assertEqual(sorted(p.name for p in self.p.tmp.glob(".restauration-*")), [])

    def test_dossier_vide_existant_accepte(self):
        self.cible.mkdir()
        self.assertTrue(hk_sauvegarde.restaurer(self.p.racine, self.p.config, self.cible)["restaure"])


class RefusTest(CommunTest):
    def test_dossier_non_vide(self):
        self.cible.mkdir()
        (self.cible / "deja").write_text("x", encoding="utf-8")
        self.assertEqual(self.refus(), "dossier_non_vide")
        self.assertEqual([p.name for p in self.cible.iterdir()], ["deja"])

    def test_jamais_par_dessus_la_production(self):
        vide = self.p.racine / "vide"
        vide.mkdir()
        lien = self.p.tmp / "lien"
        lien.symlink_to(self.p.racine)
        for vers in (self.p.racine, vide, self.p.racine / "data", self.p.tmp, lien, lien / "vide"):
            self.assertEqual(self.refus(vers=vers), "destination_refusee", str(vers))
        self.assertEqual(list(vide.iterdir()), [])

    def test_empreinte_fausse(self):
        def abimer(nom, contenu):
            yield nom, (b"autre" if nom == f"data/whatsapp-session/session-{SENTINELLE}.json" else contenu)

        self.assertEqual(self.refus(archive=self.refaire(abimer)), "empreinte_fausse")
        self.assertFalse(self.cible.exists(), "rien n'est écrit si une empreinte est fausse")

    def test_fichier_ajoute_ou_retire(self):
        def ajouter(nom, contenu):
            yield nom, contenu
            if nom == ".env":
                yield "config/intrus.json", b"{}"

        def retirer(nom, contenu):
            if nom != ".env":
                yield nom, contenu

        for modifier in (ajouter, retirer):
            self.assertEqual(self.refus(archive=self.refaire(modifier)), "manifeste")
        self.assertFalse(self.cible.exists())

    def test_chemin_qui_sort_du_dossier(self):
        def sortir(nom, contenu):
            yield nom, contenu
            if nom == ".env":
                yield "../dehors", b"x"

        self.assertEqual(self.refus(archive=self.refaire(sortir)), "archive_refusee")
        self.assertFalse((self.p.tmp / "dehors").exists())

    def test_archive_tronquee(self):
        tronquee = self.p.tmp / "tronquee.tar.gz"
        octets = self.archive.read_bytes()
        tronquee.write_bytes(octets[: len(octets) // 2])
        self.assertEqual(self.refus(archive=tronquee), "archive_illisible")
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde):
            hk_sauvegarde.verifier(self.p.racine, self.p.config, tronquee)
        self.assertFalse(self.cible.exists())

    def test_archive_absente(self):
        self.assertEqual(self.refus(archive=self.p.tmp / "rien.tar.gz"), "archive_absente")


class ImageSimuleeTest(CommunTest):
    def test_commande_sans_reseau_et_conteneur_jetable(self):
        appels = []

        def lancer(commande, **_options):
            appels.append(commande)
            return subprocess.CompletedProcess(commande, 0, '{"integrite": "ok"}\n', "")

        self.assertEqual(
            hk_sauvegarde.essayer_image(self.p.racine, self.p.config, "/tmp/x", lancer), {"integrite": "ok"}
        )
        commande = appels[0]
        self.assertEqual(commande[:4], ["docker", "run", "--rm", "--network"])
        self.assertEqual(commande[4], "none")
        self.assertIn("/tmp/x/data:/essai", commande)
        self.assertNotIn(".env", " ".join(commande))

    def test_delai_depasse_le_conteneur_d_essai_est_retire(self):
        appels = []

        def lancer(commande, **options):
            appels.append(commande)
            if commande[1] == "run":
                raise subprocess.TimeoutExpired(commande, options["timeout"])
            return subprocess.CompletedProcess(commande, 0, "", "")

        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde):
            hk_sauvegarde.essayer_image(self.p.racine, self.p.config, "/tmp/x", lancer)
        self.assertEqual(appels[1][:3], ["docker", "rm", "-f"])
        self.assertTrue(appels[1][3].startswith("hk-essai-restauration-"))


if __name__ == "__main__":
    unittest.main()
