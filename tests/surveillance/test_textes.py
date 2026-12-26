#!/usr/bin/env python3
"""Textes d'alerte de la surveillance : règles des textes du bot."""

import json
import re
import unittest
from datetime import datetime, timedelta, timezone

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import DEBUT, RE_NUMERO, ROOT

import textes


def noms_des_membres():
    membres = json.loads((ROOT / "config" / "members.json").read_text(encoding="utf-8"))
    noms = []
    for membre in membres.get("members", []):
        nom = str(membre.get("name", "")).strip()
        if len(nom) >= 3 and nom.lower() != "alex":
            noms.append(nom)
    return noms


class TextesTest(unittest.TestCase):
    def setUp(self):
        self.tous = textes.tous_les_textes(DEBUT)

    def test_il_y_a_des_textes_a_verifier(self):
        self.assertGreater(len(self.tous), 40)

    def test_aucun_deux_points(self):
        for sujet, corps in self.tous:
            self.assertNotIn(":", sujet)
            self.assertNotIn(":", corps)

    def test_bonjour_alex_au_debut_du_corps(self):
        for _sujet, corps in self.tous:
            self.assertTrue(corps.startswith("Bonjour Alex"), corps[:40])

    def test_aucun_prenom_de_membre(self):
        noms = noms_des_membres()
        self.assertTrue(noms, "la liste des membres ne doit pas être vide dans ce test")
        for sujet, corps in self.tous:
            for nom in noms:
                motif = re.compile(rf"\b{re.escape(nom)}\b", re.IGNORECASE)
                self.assertIsNone(motif.search(sujet + " " + corps), nom)

    def test_aucun_numero_ni_identifiant_ni_contenu_de_message(self):
        for sujet, corps in self.tous:
            self.assertIsNone(RE_NUMERO.search(sujet + " " + corps))
            self.assertNotIn("@", sujet + corps)

    def test_dates_en_toutes_lettres_sans_format_numerique(self):
        for sujet, corps in self.tous:
            self.assertIsNone(re.search(r"\b\d{1,2}/\d{1,2}(/\d{2,4})?\b", corps), corps)
            self.assertIsNone(re.search(r"\b\d{4}-\d{2}-\d{2}\b", corps), corps)

    def test_jour_long_et_heure(self):
        moment = datetime(2026, 12, 22, 20, 30, tzinfo=timezone.utc)  # 21 h 30 à Paris
        self.assertEqual(textes.moment_long(moment), "mardi 22 décembre à 21 h 30")
        self.assertEqual(
            textes.moment_long(datetime(2027, 1, 1, 11, 0, tzinfo=timezone.utc)),
            "vendredi 1er janvier à 12 h",
        )

    def test_la_date_utilise_l_heure_de_paris(self):
        # 23 h 30 UTC le 31 décembre, c'est déjà le 1er janvier à Paris.
        moment = datetime(2026, 12, 31, 23, 30, tzinfo=timezone.utc)
        self.assertEqual(textes.moment_long(moment), "vendredi 1er janvier à 0 h 30")

    def test_duree(self):
        self.assertEqual(textes.duree_texte(timedelta(minutes=1)), "1 minute")
        self.assertEqual(textes.duree_texte(timedelta(minutes=125)), "2 heures et 5 minutes")
        self.assertEqual(textes.duree_texte(timedelta(hours=26, minutes=3)),
                         "1 jour, 2 heures et 3 minutes")

    def test_interruption_meme_jour_et_jours_differents(self):
        meme = textes.interruption(DEBUT, DEBUT + timedelta(hours=2))[1]
        self.assertIn("de 11 h à 13 h", meme)
        self.assertIn("2 heures", meme)
        autre = textes.interruption(DEBUT, DEBUT + timedelta(days=2))[1]
        self.assertIn("du mercredi 23 décembre à 11 h au vendredi 25 décembre à 11 h", autre)

    def test_simulation_est_annoncee(self):
        _sujet, corps = textes.alerte("agent_conteneur", "arrete", DEBUT, simulation=True)
        self.assertIn("ceci est une simulation", corps)
        _sujet, corps = textes.alerte("agent_conteneur", "arrete", DEBUT)
        self.assertNotIn("simulation", corps)

    def test_un_texte_avec_deux_points_est_refuse_par_le_code(self):
        with self.assertRaises(ValueError):
            textes._verifier("sujet", "corps : avec deux-points")


if __name__ == "__main__":
    unittest.main()
