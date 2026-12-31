#!/usr/bin/env python3
"""E12 story 12.1 : sauvegarde automatique."""

import contextlib
import errno
import io
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from banc_sauvegarde import SENTINELLE, SCRIPTS, Projet, hk_sauvegarde, paris


class CommunTest(unittest.TestCase):
    def setUp(self):
        self.p = Projet()

    def tearDown(self):
        self.p.fermer()


class ContenuTest(CommunTest):
    def test_archive_complete_en_600_et_copiee(self):
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["action"]), (0, "archive"), resultat)
        self.assertEqual(resultat["copies"], {"disque_c": "ecrite"})
        self.assertEqual(self.p.noms(), ["hk-sauvegarde-20261230-040500.tar.gz"])
        self.assertEqual(self.p.noms(self.p.copie), self.p.noms())

        archive = self.p.local / self.p.noms()[0]
        self.assertEqual(stat.S_IMODE(os.stat(archive).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.p.local).st_mode), 0o700)
        self.assertEqual(self.p.restes(), [])
        self.assertEqual(self.p.restes(self.p.copie), [])

        with tarfile.open(archive) as tar:
            noms = set(tar.getnames())
        for attendu in (
            "manifeste.json", "depot.bundle", "data/housekeeper.sqlite", "data/whatsapp-session/creds.json",
            "config/foyer.json", "regles/base.yaml", "schema/x.sql", "compose.yaml",
            "compose.scheduler.yaml", ".env", "secrets/cle", "stt/lexicon_fr.txt",
        ):
            self.assertIn(attendu, noms)
        self.assertFalse([n for n in noms if n.startswith(("backups/", "engine/", ".git/"))])

        controle = hk_sauvegarde.verifier(self.p.racine, self.p.config)
        self.assertTrue(controle["valide"])
        self.assertEqual(controle["session_fichiers"], 2)

    def test_les_fichiers_non_commit_sont_comptes(self):
        (self.p.racine / "engine" / "code.py").write_text("print('modifié')\n", encoding="utf-8")
        resultat, _ = self.p.sauvegarder(paris(30))
        self.assertEqual(resultat["fichiers_non_commit"], 1)


class BaseTest(CommunTest):
    def test_base_en_wal_avec_ecritures_pendant_la_copie(self):
        for n in range(3000):
            self.p.ecrivain.execute("INSERT INTO paires VALUES (?, ?)", (n, "x" * 500))
        self.p.ecrivain.commit()
        arret = threading.Event()
        ecrites = []

        def ecrire():
            connexion = sqlite3.connect(self.p.base, timeout=30)
            while not arret.is_set():
                with connexion:  # toujours deux lignes par transaction
                    connexion.execute("INSERT INTO paires VALUES (-1, 'a')")
                    connexion.execute("INSERT INTO paires VALUES (-1, 'b')")
                ecrites.append(1)
            connexion.close()

        fil = threading.Thread(target=ecrire)
        fil.start()
        try:
            resultat, code = self.p.sauvegarder(paris(30))
        finally:
            arret.set()
            fil.join()
        self.assertEqual(code, 0, resultat)
        self.assertTrue(ecrites, "des écritures ont eu lieu pendant la copie")

        with tempfile.TemporaryDirectory() as dossier:
            hk_sauvegarde.lire_archive(self.p.local / resultat["archive"], vers=dossier)
            copie = sqlite3.connect(Path(dossier) / "data" / "housekeeper.sqlite")
            self.assertEqual(copie.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            total = copie.execute("SELECT COUNT(*) FROM paires").fetchone()[0]
            copie.close()
        self.assertEqual(total % 2, 0, "aucune transaction à moitié copiée")
        self.assertGreaterEqual(total, 3000)

    def test_base_absente_est_un_echec(self):
        self.p.ecrivain.close()
        for chemin in self.p.base.parent.glob("housekeeper.sqlite*"):
            chemin.unlink()
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual(code, 1)
        self.assertEqual(self.p.etat()["dernier_echec"]["code"], "base_absente")
        self.assertEqual(self.p.noms(), [])
        self.assertFalse(self.p.base.exists(), "la sauvegarde ne crée jamais la base")


class SessionTest(CommunTest):
    def test_session_modifiee_pendant_la_copie_est_recopiee(self):
        vraie = hk_sauvegarde._copier_fichier
        fait = []

        def copier(source, cible):
            vraie(source, cible)
            if "session-" in str(source) and not fait:
                fait.append(1)
                Path(source).write_text('{"v": 2222}', encoding="utf-8")

        with mock.patch.object(hk_sauvegarde, "_copier_fichier", copier):
            resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual(code, 0, resultat)
        with tarfile.open(self.p.local / resultat["archive"]) as tar:
            contenu = tar.extractfile(f"data/whatsapp-session/session-{SENTINELLE}.json").read()
        self.assertEqual(json.loads(contenu), {"v": 2222})

    def test_session_qui_bouge_sans_cesse_ne_donne_aucune_archive(self):
        vraie = hk_sauvegarde._copier_fichier
        compteur = []

        def copier(source, cible):
            vraie(source, cible)
            if "session-" in str(source):
                compteur.append(1)
                Path(source).write_text('{"v": %s}' % ("9" * (len(compteur) + 1)), encoding="utf-8")

        with mock.patch.object(hk_sauvegarde, "_copier_fichier", copier):
            resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual(code, 1)
        self.assertEqual(self.p.etat()["dernier_echec"]["code"], "session_instable")
        self.assertEqual(self.p.noms(), [])
        self.assertEqual(self.p.restes(), [])
        self.assertNotIn(SENTINELLE, json.dumps(resultat))

    def test_session_vide_ou_absente_est_un_echec(self):
        shutil.rmtree(self.p.session)
        _resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, self.p.etat()["dernier_echec"]["code"]), (1, "session_absente"))
        self.p.session.mkdir()
        _resultat, code = self.p.sauvegarder(paris(30, 5))
        self.assertEqual((code, self.p.etat()["dernier_echec"]["code"]), (1, "session_vide"))


class CalendrierTest(CommunTest):
    def test_eteinte_rien_n_est_ecrit(self):
        self.p.config["actif"] = False
        resultat, code = self.p.sauvegarder(paris(30), forcer=True)
        self.assertEqual((code, resultat), (0, {"actif": False, "action": "rien"}))
        self.assertFalse(self.p.local.exists())
        self.assertEqual(list(self.p.copie.iterdir()), [])

    def test_avant_4_heures_puis_rattrapage_dans_la_journee(self):
        resultat, _ = self.p.sauvegarder(paris(30, 3, 59))
        self.assertEqual(resultat["raison"], "avant_l_heure")
        self.assertEqual(self.p.noms(), [])
        resultat, _ = self.p.sauvegarder(paris(30, 15, 20))  # PC éteint le matin
        self.assertEqual(resultat["action"], "archive")

    def test_jamais_entre_9h40_et_10h30_meme_forcee(self):
        for heure, minute in ((9, 40), (10, 0), (10, 29)):
            resultat, code = self.p.sauvegarder(paris(30, heure, minute), forcer=True)
            self.assertEqual((code, resultat["raison"]), (0, "fenetre_interdite"), (heure, minute))
        self.assertEqual(self.p.noms(), [])
        resultat, _ = self.p.sauvegarder(paris(30, 10, 30))
        self.assertEqual(resultat["action"], "archive")

    def test_double_passage_une_seule_archive_et_rien_de_neuf(self):
        self.p.sauvegarder(paris(30))
        avant = {p.name: p.stat().st_mtime_ns for d in (self.p.local, self.p.copie) for p in d.glob("hk-*")}
        etat = self.p.etat()
        resultat, code = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual((code, resultat["action"], resultat["raison"]), (0, "rien", "deja_faite"))
        self.assertEqual(resultat["copies"], {"disque_c": "presente"})
        apres = {p.name: p.stat().st_mtime_ns for d in (self.p.local, self.p.copie) for p in d.glob("hk-*")}
        self.assertEqual(avant, apres)
        self.assertEqual(etat, self.p.etat())

    def test_a_blanc_n_ecrit_rien(self):
        self.p.config["actif"] = False
        resultat = hk_sauvegarde.a_blanc(self.p.racine, self.p.config, paris(30))
        self.assertTrue(resultat["creerait_une_archive"])
        self.assertEqual(resultat["session_fichiers"], 2)
        self.assertTrue(resultat["copies"]["disque_c"]["acceptee"])
        self.assertFalse(self.p.local.exists())
        self.assertEqual(list(self.p.copie.iterdir()), [])
        self.assertNotIn(SENTINELLE, json.dumps(resultat))


class RotationTest(CommunTest):
    def test_quatorze_archives_gardees_et_copies_manuelles_intactes(self):
        self.p.local.mkdir(parents=True)
        manuelles = [
            self.p.local / "housekeeper-20261206.sqlite",
            self.p.local / "hk-sauvegarde-manuelle.tar.gz",
            self.p.local.parent / "hk-sauvegarde-20200101-000000.tar.gz",  # hors du dossier
            self.p.copie / "mes-photos.zip",
        ]
        for fichier in manuelles:
            fichier.write_text("à garder", encoding="utf-8")

        for jour in range(1, 17):
            _resultat, code = self.p.sauvegarder(paris(jour))
            self.assertEqual(code, 0)
        for dossier in (self.p.local, self.p.copie):
            noms = self.p.noms(dossier)
            self.assertEqual(len(noms), 14)
            self.assertEqual(noms[0], "hk-sauvegarde-20261216-040500.tar.gz")
            self.assertEqual(noms[-1], "hk-sauvegarde-20261203-040500.tar.gz")
        for fichier in manuelles:
            self.assertEqual(fichier.read_text(encoding="utf-8"), "à garder", fichier.name)

    def test_un_echec_ne_fait_perdre_aucune_archive(self):
        self.p.config["conserver"] = 1
        self.p.sauvegarder(paris(29))
        self.p.ecrivain.close()
        for chemin in self.p.base.parent.glob("housekeeper.sqlite*"):
            chemin.unlink()
        _resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual(code, 1)
        self.assertEqual(self.p.noms(), ["hk-sauvegarde-20261229-040500.tar.gz"])


class PanneTest(CommunTest):
    def plein(self, *_arguments, **_options):
        raise OSError(errno.ENOSPC, "No space left on device", f"/x/session-{SENTINELLE}.json")

    def test_disque_plein_pendant_l_archive(self):
        self.p.sauvegarder(paris(29))
        complete = self.p.etat()["complete"]
        with mock.patch.object(tarfile.TarFile, "add", self.plein):
            resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual(code, 1)
        self.assertEqual(self.p.etat()["dernier_echec"]["code"], "disque_plein")
        self.assertEqual(self.p.etat()["complete"], complete, "la dernière sauvegarde complète ne change pas")
        self.assertEqual(self.p.noms(), ["hk-sauvegarde-20261229-040500.tar.gz"])
        self.assertEqual(self.p.restes(), [])
        self.assertNotIn(SENTINELLE, json.dumps(resultat))

        resultat, code = self.p.sauvegarder(paris(30, 4, 15))  # la place revient
        self.assertEqual((code, resultat["action"]), (0, "archive"))
        self.assertIsNone(self.p.etat()["dernier_echec"])

    def test_disque_plein_sur_la_destination_garde_l_archive_locale(self):
        vraie = shutil.copyfile

        def copier(source, cible):
            if str(cible).startswith(str(self.p.copie)):
                self.plein()
            return vraie(source, cible)

        with mock.patch.object(hk_sauvegarde.shutil, "copyfile", copier):
            resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["copies"]["disque_c"]), (1, "disque_plein"))
        self.assertEqual(len(self.p.noms()), 1)
        self.assertEqual(self.p.noms(self.p.copie), [])
        self.assertEqual(self.p.restes(self.p.copie), [])
        self.assertNotIn(SENTINELLE, json.dumps(resultat))

    def test_destination_absente_echec_visible_puis_rattrapee(self):
        shutil.rmtree(self.p.copie)
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["copies"]["disque_c"]), (1, "destination_absente"))
        self.assertEqual(len(self.p.noms()), 1)
        self.assertFalse(self.p.copie.exists(), "une destination absente n'est jamais créée")
        self.assertNotIn("complete", self.p.etat())
        self.assertEqual(self.p.etat()["derniere"]["archive"], self.p.noms()[0])

        self.p.copie.mkdir()
        resultat, code = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual((code, resultat["action"], resultat["copies"]["disque_c"]), (0, "rien", "ecrite"))
        self.assertEqual(len(self.p.noms()), 1, "pas de seconde archive le même jour")
        self.assertEqual(self.p.etat()["complete"]["cree_le"], "2026-12-30T03:05:00Z")
        self.assertIsNone(self.p.etat()["dernier_echec"])

    def test_restes_d_un_arret_brutal_nettoyes(self):
        self.p.local.mkdir(parents=True)
        (self.p.local / ".travail-abc" / "contenu").mkdir(parents=True)
        (self.p.local / ".partiel-hk-sauvegarde-20261229-040500.tar.gz").write_bytes(b"x")
        self.p.sauvegarder(paris(30))
        self.assertEqual(self.p.restes(), [])


class ChiffrementTest(CommunTest):
    def hors_pc(self, dossier):
        self.p.config["copies"] = [{"nom": "ailleurs", "dossier": str(dossier)}]

    def phrase(self, texte="phrase factice de test"):
        fichier = self.p.tmp / "phrase"
        fichier.write_text(texte + "\n", encoding="utf-8")
        self.p.config["chiffrement"] = {"phrase_fichier": str(fichier)}
        return fichier

    def test_destination_synchronisee_refusee_sans_chiffrement(self):
        nuage = self.p.tmp / "OneDrive" / "x"
        nuage.mkdir(parents=True)
        self.hors_pc(nuage)
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["copies"]["ailleurs"]), (1, "hors_pc_sans_chiffrement"))
        self.assertEqual(list(nuage.iterdir()), [])
        self.assertEqual(len(self.p.noms()), 1)

    @unittest.skipUnless(Path("/dev/shm").is_dir(), "pas de second système de fichiers")
    def test_autre_disque_refuse_sans_chiffrement(self):
        ailleurs = Path(tempfile.mkdtemp(dir="/dev/shm"))
        self.addCleanup(shutil.rmtree, ailleurs, True)
        self.assertFalse(hk_sauvegarde.sur_ce_pc(ailleurs, self.p.racine))
        self.hors_pc(ailleurs)
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["copies"]["ailleurs"]), (1, "hors_pc_sans_chiffrement"))
        self.assertEqual(list(ailleurs.iterdir()), [])

    def test_regle_du_disque_c_et_onedrive(self):
        self.assertTrue(hk_sauvegarde.sur_ce_pc("/mnt/c/Users/quelquun/Sauvegardes", self.p.racine))
        self.assertFalse(hk_sauvegarde.sur_ce_pc("/mnt/c/Users/quelquun/OneDrive/x", self.p.racine))
        self.assertFalse(hk_sauvegarde.sur_ce_pc("/mnt/c/Users/quelquun/OneDrive - Org/x", self.p.racine))

    def test_chiffree_puis_verifiee_et_restaurable(self):
        nuage = self.p.tmp / "OneDrive"
        nuage.mkdir()
        self.hors_pc(nuage)
        self.phrase()
        resultat, code = self.p.sauvegarder(paris(30))
        self.assertEqual((code, resultat["copies"]["ailleurs"]), (0, "ecrite"), resultat)
        copie = next(nuage.glob("hk-sauvegarde-*"))
        self.assertTrue(copie.name.endswith(".tar.gz.gpg"))
        with self.assertRaises(tarfile.TarError):
            tarfile.open(copie)
        self.assertNotIn(b"factice", copie.read_bytes())

        self.assertTrue(hk_sauvegarde.verifier(self.p.racine, self.p.config, copie)["valide"])
        cible = self.p.tmp / "restaure"
        hk_sauvegarde.restaurer(self.p.racine, self.p.config, cible, copie)
        self.assertEqual((cible / ".env").read_text(encoding="utf-8"), "FACTICE=1\n")

        resultat, _ = self.p.sauvegarder(paris(30, 4, 15))
        self.assertEqual(resultat["copies"]["ailleurs"], "presente", "pas de second chiffrement")

        self.phrase("une autre phrase")
        with self.assertRaises(hk_sauvegarde.ErreurSauvegarde) as cas:
            hk_sauvegarde.verifier(self.p.racine, self.p.config, copie)
        self.assertEqual(cas.exception.code, "chiffrement")


class ProgrammeTest(CommunTest):
    def lancer(self, *arguments):
        chemin = self.p.tmp / "sauvegarde.json"
        chemin.write_text(json.dumps(self.p.config), encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "hk_sauvegarde.py"), *arguments,
             "--racine", str(self.p.racine), "--config", str(chemin)],
            capture_output=True, text=True, timeout=120,
        )

    def test_commandes_et_aucun_nom_de_session_dans_les_sorties(self):
        maintenant = "2026-12-30T03:05:00Z"
        sorties = [
            self.lancer("sauvegarder", "--a-blanc", "--maintenant", maintenant),
            self.lancer("sauvegarder", "--maintenant", maintenant),
            self.lancer("sauvegarder", "--maintenant", maintenant),
            self.lancer("etat"),
            self.lancer("verifier"),
            self.lancer("restaurer", "--vers", str(self.p.tmp / "restaure")),
            self.lancer("restaurer", "--vers", str(self.p.tmp / "restaure")),
        ]
        codes = [s.returncode for s in sorties]
        self.assertEqual(codes, [0, 0, 0, 0, 0, 0, 1], [s.stdout + s.stderr for s in sorties])
        self.assertEqual(json.loads(sorties[-1].stdout)["code"], "dossier_non_vide")
        for sortie in sorties:
            texte = sortie.stdout + sortie.stderr
            self.assertNotIn(SENTINELLE, texte)
            self.assertNotIn("FACTICE", texte)
            self.assertNotIn("cle-factice", texte)
            self.assertNotIn("Traceback", texte)

    def test_reglage_invalide(self):
        self.p.config["actif"] = "oui"
        sortie = self.lancer("sauvegarder")
        self.assertEqual((sortie.returncode, json.loads(sortie.stdout)["code"]), (1, "config"))

    def test_reglage_livre_est_eteint_et_valide(self):
        config = hk_sauvegarde.charger_config(SCRIPTS.parents[1] / "config" / "sauvegarde.json")
        self.assertIsInstance(config["actif"], bool)
        self.assertFalse(config["relais"])
        self.assertEqual(config["conserver"], 14)


if __name__ == "__main__":
    unittest.main()
