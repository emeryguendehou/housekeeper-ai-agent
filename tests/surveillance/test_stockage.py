#!/usr/bin/env python3
"""Stockage de la surveillance : écriture atomique, droits, journal 90 jours, secrets."""

import json
import os
import stat
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import ROOT

import stockage

MAINTENANT = datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)


class StockageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hk-surv-stockage-"))

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def mode(self, chemin):
        return stat.S_IMODE(os.stat(chemin).st_mode)

    def test_ecriture_atomique_600_et_pas_de_temporaire(self):
        chemin = self.tmp / "d" / "etat.json"
        stockage.ecrire_atomique(chemin, '{"a": 1}')
        self.assertEqual(self.mode(chemin), 0o600)
        self.assertEqual(self.mode(chemin.parent), 0o700)
        self.assertEqual(json.loads(chemin.read_text()), {"a": 1})
        self.assertEqual([p.name for p in chemin.parent.iterdir()], ["etat.json"])

    def test_arret_pendant_l_ecriture_garde_l_ancien_contenu(self):
        chemin = self.tmp / "etat.json"
        stockage.ecrire_atomique(chemin, "ancien")

        with mock.patch("stockage.os.replace", side_effect=OSError("coupure")):
            with self.assertRaises(OSError):
                stockage.ecrire_atomique(chemin, "nouveau")

        self.assertEqual(chemin.read_text(), "ancien")
        self.assertEqual([p.name for p in self.tmp.iterdir()], ["etat.json"])

    def test_etat_illisible_est_range_a_cote_jamais_supprime(self):
        chemin = self.tmp / "etat.json"
        chemin.write_text("{ceci n'est pas du json", encoding="utf-8")

        etat, reinitialise = stockage.charger_etat(chemin, MAINTENANT)

        self.assertTrue(reinitialise)
        self.assertEqual(etat["passages"], 0)
        rangés = [p.name for p in self.tmp.iterdir()]
        self.assertEqual(len(rangés), 1)
        self.assertTrue(rangés[0].startswith("etat.json.illisible-"))

    def test_chargement_a_blanc_ne_range_rien(self):
        chemin = self.tmp / "etat.json"
        chemin.write_text("pas du json", encoding="utf-8")
        _etat, reinitialise = stockage.charger_etat(chemin, MAINTENANT, ranger=False)
        self.assertTrue(reinitialise)
        self.assertEqual([p.name for p in self.tmp.iterdir()], ["etat.json"])

    def test_dates_neuf_chiffres_et_z(self):
        moment = stockage.lire_iso("2026-12-22T22:15:09.848652234Z")
        self.assertEqual(moment, datetime(2026, 12, 22, 22, 15, 9, 848652, tzinfo=timezone.utc))
        self.assertEqual(stockage.lire_iso("2026-12-22T22:15:09Z").second, 9)
        self.assertEqual(stockage.vers_iso(MAINTENANT), "2026-12-23T10:00:00.000000Z")
        self.assertEqual(stockage.compact(MAINTENANT), "20261223T100000Z")
        self.assertIsNone(stockage.lire_iso(None))

    def test_journal_600_une_ligne_json_par_evenement(self):
        stockage.ecrire_journal(self.tmp, MAINTENANT, {"type": "essai"})
        stockage.ecrire_journal(self.tmp, MAINTENANT, {"type": "envoi"})
        chemin = self.tmp / "journal-2026-12.jsonl"
        self.assertEqual(self.mode(chemin), 0o600)
        lignes = chemin.read_text().splitlines()
        self.assertEqual([json.loads(ligne)["type"] for ligne in lignes], ["essai", "envoi"])

    def test_purge_a_90_jours_seulement_les_mois_entierement_anciens(self):
        for nom in ("journal-2026-08.jsonl", "journal-2026-09.jsonl", "journal-2026-12.jsonl"):
            (self.tmp / nom).write_text("x\n")
        (self.tmp / "etat.json").write_text("{}")
        (self.tmp / "journal-autre.txt").write_text("x")

        efface = stockage.purger_journaux(self.tmp, MAINTENANT, jours=90)

        # 23/12 moins 90 jours donne le 24/09 : août (fini le 31/08) part, septembre (fini le 30/09) reste.
        self.assertEqual(efface, ["journal-2026-08.jsonl"])
        restant = sorted(p.name for p in self.tmp.iterdir())
        self.assertEqual(restant, [
            "etat.json", "journal-2026-09.jsonl", "journal-2026-12.jsonl", "journal-autre.txt",
        ])

    def test_secrets_ecrits_en_600_et_relus(self):
        chemin = self.tmp / "secrets" / "surveillance.env"
        stockage.ecrire_secrets(chemin, {"HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465"})
        self.assertEqual(self.mode(chemin), 0o600)
        self.assertEqual(
            stockage.lire_secrets(chemin),
            {"HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465"},
        )

    def test_secrets_lisibles_par_d_autres_sont_refuses(self):
        chemin = self.tmp / "surveillance.env"
        chemin.write_text("HK_SMTP_HOTE=x\n")
        os.chmod(chemin, 0o644)
        with self.assertRaises(stockage.ErreurSecrets):
            stockage.lire_secrets(chemin)

    def test_secrets_absents_donnent_un_dictionnaire_vide(self):
        self.assertEqual(stockage.lire_secrets(self.tmp / "absent.env"), {})

    def test_nettoyage_des_secrets_numeros_et_identifiants(self):
        propre = stockage.nettoyer(
            {"a": "mot de passe MOTDEPASSE-SECRET ici", "b": ["33612345678", "0612345678",
             "+33 6 12 34 56 78", "12345@s.whatsapp.net", "2026-12-23T10:00:00.000000Z"]},
            valeurs_secretes=["MOTDEPASSE-SECRET"],
        )
        texte = json.dumps(propre)
        self.assertNotIn("MOTDEPASSE-SECRET", texte)
        self.assertNotIn("33612345678", texte)
        self.assertNotIn("0612345678", texte)
        self.assertNotIn("whatsapp.net", texte)
        self.assertIn("2026-12-23T10:00:00.000000Z", texte)  # les dates restent lisibles

    def test_le_fichier_exemple_n_a_aucune_valeur(self):
        exemple = (ROOT / "scripts" / "surveillance" / "surveillance.env.exemple").read_text(encoding="utf-8")
        for ligne in exemple.splitlines():
            if ligne.strip() and not ligne.lstrip().startswith("#"):
                cle, _, valeur = ligne.partition("=")
                self.assertIn(cle.strip(), stockage.CLES_SECRETS)
                self.assertEqual(valeur.strip(), "", cle)

    def test_toutes_les_cles_secretes_sont_dans_l_exemple(self):
        exemple = (ROOT / "scripts" / "surveillance" / "surveillance.env.exemple").read_text(encoding="utf-8")
        for cle in stockage.CLES_SECRETS:
            self.assertIn(cle + "=", exemple)

    def test_moins_de_90_jours_les_dates_restent(self):
        # Contrôle de bon sens sur l'arithmétique des mois.
        limite = MAINTENANT - timedelta(days=90)
        self.assertEqual((limite.month, limite.day), (9, 24))


if __name__ == "__main__":
    unittest.main()
