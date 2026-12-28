#!/usr/bin/env python3
"""Moteur de la surveillance : alertes, rappels, rétabli, interruption, ambigu."""

import hashlib
import json
import os
import stat
import unittest
from datetime import timedelta

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import (
    DEBUT, RE_NUMERO, Banc, FauxCanaux, banc_sain, envois, moteur, passer,
    scheduler_a_jour, simulation, toute_la_sortie,
)

import canaux as modcanaux
from simulation import SimulationPlantage


class BaseDeScenario(unittest.TestCase):
    def setUp(self):
        self.banc = banc_sain()
        self.agent = self.banc.config["conteneurs"]["agent"]
        self.demarre = DEBUT - timedelta(days=2)

    def tearDown(self):
        self.banc.nettoyer()

    def arreter(self):
        self.banc.conteneur(self.agent, en_marche=False, demarre=self.demarre)

    def relancer(self):
        self.banc.conteneur(self.agent, demarre=self.demarre)

    def passes(self, nombre, minutes=5):
        return [passer(self.banc, minutes) for _ in range(nombre)]

    def genres(self):
        """Genres des envois partis, dans l'ordre, d'après l'état enregistré."""
        etat = self.banc.etat()
        liste = []
        for controle in etat["controles"].values():
            if controle.get("incident"):
                liste += list(controle["incident"]["envois"].values())
        for incident in etat["incidents_clos"]:
            liste += list(incident["envois"].values())
        liste += list(etat["evenements"].values())
        return [e["type"] for e in sorted(liste, key=lambda e: e["cree_le"]) if e["etat"] == "envoyee"]


class AlerteAgentTest(BaseDeScenario):
    def test_agent_arrete_alerte_en_15_minutes_au_plus_une_seule_puis_un_retabli(self):
        passer(self.banc, 0)
        passer(self.banc, 5)
        self.assertEqual(envois(self.banc), [])

        self.banc.avancer(minutes=1)
        arret = self.banc.maintenant
        self.arreter()

        passer(self.banc, 4)  # premier contrôle suspect
        self.assertEqual(envois(self.banc), [])

        passer(self.banc, 5)  # deuxième contrôle suspect
        self.assertEqual(len(envois(self.banc)), 1)
        self.assertLessEqual(self.banc.maintenant - arret, timedelta(minutes=15))
        premier = envois(self.banc)[0]
        self.assertIn("agent arrêté", premier["sujet"])
        self.assertIn("arrêté depuis", premier["corps"])

        self.passes(8)
        self.assertEqual(len(envois(self.banc)), 1, "une seule alerte tant que la panne dure")

        self.relancer()
        passer(self.banc, 5)
        self.assertEqual(len(envois(self.banc)), 2)
        self.assertIn("rétabli", envois(self.banc)[1]["sujet"])

        self.passes(5)
        self.assertEqual(len(envois(self.banc)), 2, "un seul rétabli")

    def test_idempotence_dix_passages_un_seul_envoi(self):
        self.arreter()
        self.passes(10)
        self.assertEqual(len(envois(self.banc)), 1)
        self.assertEqual(self.genres(), ["alerte"])

    def test_un_passage_en_suspect_puis_ok_ne_donne_aucune_alerte(self):
        passer(self.banc, 0)
        self.arreter()
        passer(self.banc, 5)
        self.relancer()
        self.passes(3)
        self.assertEqual(envois(self.banc), [])

    def test_douze_passages_avec_rappel_a_6_heures_puis_par_jour_et_retabli(self):
        # Passages espacés à dessein : on neutralise la détection d'interruption.
        self.banc.config = dict(self.banc.config, interruption_minutes=10 ** 6)

        passer(self.banc, 0)                 # 1
        passer(self.banc, 5)                 # 2
        self.banc.avancer(minutes=1)
        self.arreter()
        passer(self.banc, 4)                 # 3, suspect
        passer(self.banc, 5)                 # 4, alerte
        alerte_a = self.banc.maintenant
        passer(self.banc, 5)                 # 5
        self.assertEqual(self.genres(), ["alerte"])

        passer(self.banc, 6 * 60 - 5)        # 6, six heures après l'alerte : rappel 1
        self.assertEqual(self.banc.maintenant - alerte_a, timedelta(hours=6))
        self.assertEqual(self.genres(), ["alerte", "rappel"])
        passer(self.banc, 5)                 # 7
        self.assertEqual(self.genres(), ["alerte", "rappel"])

        passer(self.banc, 24 * 60 - 5)       # 8, un jour après le rappel : rappel 2
        self.assertEqual(self.genres(), ["alerte", "rappel", "rappel"])
        passer(self.banc, 5)                 # 9
        self.assertEqual(self.genres(), ["alerte", "rappel", "rappel"])

        self.relancer()
        passer(self.banc, 5)                 # 10, rétabli
        self.assertEqual(self.genres(), ["alerte", "rappel", "rappel", "retabli"])
        passer(self.banc, 5)                 # 11
        passer(self.banc, 5)                 # 12
        self.assertEqual(self.genres(), ["alerte", "rappel", "rappel", "retabli"])
        self.assertEqual(len(envois(self.banc)), 4)

        incident = self.banc.etat()["incidents_clos"][-1]
        cle = incident["cle"]
        self.assertEqual(sorted(incident["envois"]),
                         [cle, cle + ":rappel1", cle + ":rappel2", cle + ":retabli"])
        self.assertTrue(all(e["etat"] == "envoyee" for e in incident["envois"].values()))
        self.assertIn("rappel", envois(self.banc)[1]["corps"])

    def test_passages_reels_toutes_les_5_minutes_pendant_7_heures(self):
        self.arreter()
        self.passes(7 * 12)
        self.assertEqual(self.genres(), ["alerte", "rappel"])

    def test_panne_qui_revient_donne_une_nouvelle_alerte_avec_une_nouvelle_cle(self):
        self.arreter()
        self.passes(3)
        self.relancer()
        self.passes(2)
        self.arreter()
        self.passes(3)

        self.assertEqual(self.genres(), ["alerte", "retabli", "alerte"])
        etat = self.banc.etat()
        premiere = etat["incidents_clos"][-1]["cle"]
        seconde = etat["controles"]["agent_conteneur"]["incident"]["cle"]
        self.assertNotEqual(premiere, seconde)
        self.assertTrue(premiere.startswith("agent_conteneur:"))

    def test_inconnu_ne_ferme_pas_l_incident_et_n_en_ouvre_pas_un_autre(self):
        self.arreter()
        self.passes(3)
        self.banc.docker_indisponible(self.agent)
        self.passes(4)
        self.assertEqual(self.genres(), ["alerte"])

        self.banc.docker_indisponible(self.agent, oui=False)
        self.passes(3)  # toujours arrêté : même incident, pas de nouvelle alerte
        self.assertEqual(self.genres(), ["alerte"])

        self.relancer()
        self.passes(2)
        self.assertEqual(self.genres(), ["alerte", "retabli"])

    def test_alerte_jamais_partie_puis_ok_ne_donne_pas_de_retabli(self):
        self.banc.canaux.panne = True
        self.arreter()
        self.passes(2)  # alerte en échec
        self.relancer()
        self.passes(3)
        self.banc.canaux.panne = False
        self.passes(3)
        self.assertEqual(envois(self.banc), [])


class EchecEtAmbiguTest(BaseDeScenario):
    def test_envoi_en_echec_reessaye_au_passage_suivant_sans_doublon(self):
        self.banc.canaux.panne = True
        self.arreter()
        self.passes(2)
        alerte = next(iter(self.banc.etat()["controles"]["agent_conteneur"]["incident"]["envois"].values()))
        self.assertEqual((alerte["etat"], alerte["tentatives"]), ("echec", 1))
        self.assertEqual(envois(self.banc), [])

        self.banc.canaux.panne = False
        self.passes(1)
        self.assertEqual(len(envois(self.banc)), 1)
        self.passes(5)
        self.assertEqual(len(envois(self.banc)), 1)

    def test_abandon_apres_six_tentatives(self):
        self.banc.canaux.panne = True
        self.arreter()
        self.passes(12)
        alerte = next(iter(self.banc.etat()["controles"]["agent_conteneur"]["incident"]["envois"].values()))
        self.assertEqual((alerte["etat"], alerte["tentatives"]), ("abandon", 6))

    def test_arret_brutal_entre_reservation_et_envoi_donne_ambigu_jamais_renvoye(self):
        self.arreter()
        passer(self.banc, 5)  # suspect 1

        self.banc.canaux.plantage_avant_envoi = True
        with self.assertRaises(SimulationPlantage):
            passer(self.banc, 5)  # suspect 2, réservation écrite, puis arrêt brutal
        incident = self.banc.etat()["controles"]["agent_conteneur"]["incident"]
        self.assertEqual(incident["envois"][incident["cle"]]["etat"], "reserve")
        self.assertEqual(envois(self.banc), [])

        self.banc.canaux.plantage_avant_envoi = False
        self.passes(6)
        incident = self.banc.etat()["controles"]["agent_conteneur"]["incident"]
        self.assertEqual(incident["envois"][incident["cle"]]["etat"], "ambigu")
        self.assertEqual(envois(self.banc), [], "une alerte ambiguë n'est jamais renvoyée")

        journal = (self.banc.donnees / next(
            p.name for p in self.banc.donnees.glob("journal-*.jsonl"))).read_text(encoding="utf-8")
        self.assertIn('"type": "ambigu"', journal)

    def test_apres_un_ambigu_le_rappel_et_le_retabli_partent_quand_meme(self):
        self.banc.config = dict(self.banc.config, interruption_minutes=10 ** 6)
        self.arreter()
        passer(self.banc, 5)
        self.banc.canaux.plantage_avant_envoi = True
        with self.assertRaises(SimulationPlantage):
            passer(self.banc, 5)
        self.banc.canaux.plantage_avant_envoi = False

        passer(self.banc, 5)
        passer(self.banc, 6 * 60)
        self.assertEqual(self.genres(), ["rappel"])
        self.relancer()
        passer(self.banc, 5)
        self.assertEqual(self.genres(), ["rappel", "retabli"])

    def test_etat_enregistre_avant_l_envoi_en_cas_de_plantage_du_canal(self):
        self.arreter()
        passer(self.banc, 5)
        self.banc.canaux.plantage_avant_envoi = True
        with self.assertRaises(SimulationPlantage):
            passer(self.banc, 5)
        etat = self.banc.etat()  # lisible : jamais à moitié écrit
        self.assertEqual(etat["controles"]["agent_conteneur"]["suspects"], 2)


class InterruptionTest(BaseDeScenario):
    def test_interruption_de_deux_heures_un_seul_message_au_retour(self):
        self.passes(2)
        passer(self.banc, 120)
        self.assertEqual(len(envois(self.banc)), 1)
        message = envois(self.banc)[0]
        self.assertIn("surveillance interrompue", message["sujet"])
        self.assertIn("2 heures", message["corps"])
        self.assertIn("s'est arrêtée", message["corps"])

        self.passes(6)
        self.assertEqual(len(envois(self.banc)), 1)

    def test_vingt_minutes_ou_moins_ne_sont_pas_une_interruption(self):
        self.passes(2)
        passer(self.banc, 20)
        passer(self.banc, 20)
        self.assertEqual(envois(self.banc), [])
        passer(self.banc, 21)
        self.assertEqual(len(envois(self.banc)), 1)

    def test_pendant_une_maintenance_aucun_message_d_interruption(self):
        self.passes(2)
        ctx = self.banc.contexte()
        moteur.demarrer_maintenance(ctx, 300)
        passer(self.banc, 120)   # PC éteint deux heures, au milieu de la maintenance
        self.assertEqual(envois(self.banc), [])
        self.passes(40)          # passages réguliers jusqu'à la fin de la maintenance
        passer(self.banc, 5)
        self.assertEqual(envois(self.banc), [], "l'interruption passée pendant la maintenance est oubliée")


class MaintenanceTest(BaseDeScenario):
    def test_rien_pendant_la_maintenance_puis_les_alertes_reprennent(self):
        self.passes(1)
        moteur.demarrer_maintenance(self.banc.contexte(), 60)
        self.arreter()

        for _ in range(11):   # de +5 à +55 minutes
            resultat = passer(self.banc, 5)
            self.assertTrue(resultat["maintenance"])
        self.assertEqual(envois(self.banc), [])
        self.assertEqual(self.banc.etat()["controles"]["agent_conteneur"]["suspects"], 0)

        resultat = passer(self.banc, 5)    # +60 : fin de la maintenance, premier contrôle suspect
        self.assertFalse(resultat["maintenance"])
        self.assertEqual(envois(self.banc), [])
        passer(self.banc, 5)
        self.assertEqual(len(envois(self.banc)), 1)

    def test_fin_anticipee_de_la_maintenance(self):
        self.passes(1)
        moteur.demarrer_maintenance(self.banc.contexte(), 600)
        self.arreter()
        self.passes(3)
        self.assertEqual(envois(self.banc), [])

        en_cours = moteur.terminer_maintenance(self.banc.contexte())
        self.assertIsNotNone(en_cours)
        self.passes(2)
        self.assertEqual(len(envois(self.banc)), 1)

    def test_retabli_pendant_la_maintenance_attend_la_fin(self):
        self.arreter()
        self.passes(3)
        self.assertEqual(self.genres(), ["alerte"])

        moteur.demarrer_maintenance(self.banc.contexte(), 30)
        self.relancer()
        self.passes(4)  # +20 minutes, dans la maintenance
        self.assertEqual(self.genres(), ["alerte"])
        self.passes(3)  # la maintenance est finie
        self.assertEqual(self.genres(), ["alerte", "retabli"])

    def test_duree_de_maintenance_bornee(self):
        for minutes in (0, -5, 1441):
            with self.assertRaises(ValueError):
                moteur.demarrer_maintenance(self.banc.contexte(), minutes)


class PassageABlancTest(BaseDeScenario):
    def test_a_blanc_montre_l_alerte_sans_rien_envoyer_ni_ecrire(self):
        self.arreter()
        passer(self.banc, 5)  # un vrai passage : première série suspecte
        chemin = self.banc.donnees / "etat.json"
        avant = hashlib.sha256(chemin.read_bytes()).hexdigest()
        fichiers_avant = sorted(p.name for p in self.banc.donnees.iterdir())

        self.banc.avancer(minutes=5)
        scheduler_a_jour(self.banc)
        resultat = moteur.passage_a_blanc(self.banc.contexte())

        genres = [a["genre"] for a in resultat["actions"] if a["action"] == "envoi"]
        self.assertEqual(genres, ["alerte"])
        self.assertEqual(envois(self.banc), [], "aucun canal réel n'est appelé")
        self.assertEqual(hashlib.sha256(chemin.read_bytes()).hexdigest(), avant)
        self.assertEqual(sorted(p.name for p in self.banc.donnees.iterdir()), fichiers_avant)

    def test_a_blanc_sans_etat_n_ecrit_aucun_dossier(self):
        banc = Banc(debut=DEBUT)
        try:
            simulation._preparer_commun(banc)
            banc.creer_base()
            moteur.passage_a_blanc(banc.contexte())
            self.assertFalse(banc.donnees.exists())
        finally:
            banc.nettoyer()


class FichiersEtSecretsTest(BaseDeScenario):
    def test_etat_et_journal_en_600_dans_un_dossier_700(self):
        self.arreter()
        self.passes(3)
        self.assertEqual(stat.S_IMODE(os.stat(self.banc.donnees).st_mode), 0o700)
        for chemin in self.banc.donnees.iterdir():
            self.assertEqual(stat.S_IMODE(os.stat(chemin).st_mode), 0o600, chemin.name)
        self.assertTrue((self.banc.donnees / "etat.json").is_file())
        self.assertTrue(list(self.banc.donnees.glob("journal-2026-12.jsonl")))

    def test_aucun_secret_ni_numero_dans_l_etat_et_le_journal(self):
        secrets = {
            "HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465",
            "HK_SMTP_UTILISATEUR": "UTILISATEUR-SECRET-17", "HK_SMTP_MOT_DE_PASSE": "MOTDEPASSE-SECRET-42",
            "HK_SMTP_EXPEDITEUR": "agent-secret@exemple.test",
            "HK_SMTP_DESTINATAIRE": "destinataire-secret@exemple.test",
            "HK_CALLMEBOT_TELEPHONE": "33699912345", "HK_CALLMEBOT_CLE": "CLE-CALLMEBOT-SECRETE",
            "HK_RELAIS_URL": "https://hc-ping.example.test/UUID-SECRET-0123456789",
        }

        class SMTP:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def login(self, *args):
                pass

            def send_message(self, message):
                pass

        class Reponse:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def ouvrir(requete, timeout=None, context=None):
            return Reponse()

        self.banc.secrets = secrets
        self.banc.canaux = modcanaux.Canaux(
            secrets, poste=False, injections={"smtp_ssl": SMTP, "ouvrir": ouvrir}
        )

        self.arreter()
        self.passes(3)
        self.relancer()
        self.passes(2)

        self.assertEqual(self.genres(), ["alerte", "retabli"])
        sortie = toute_la_sortie(self.banc.donnees)
        for valeur in secrets.values():
            self.assertNotIn(valeur, sortie)
        for fragment in ("MOTDEPASSE", "CLE-CALLMEBOT", "UUID-SECRET", "33699912345"):
            self.assertNotIn(fragment, sortie)
        self.assertIsNone(RE_NUMERO.search(sortie))

    def test_le_journal_garde_les_envois_sans_texte_de_message(self):
        self.arreter()
        self.passes(3)
        journal = "\n".join(
            p.read_text(encoding="utf-8") for p in self.banc.donnees.glob("journal-*.jsonl")
        )
        lignes = [json.loads(ligne) for ligne in journal.splitlines()]
        envoi = [ligne for ligne in lignes if ligne["type"] == "envoi"]
        self.assertEqual(len(envoi), 1)
        self.assertNotIn("Bonjour", journal)


class CanauxDansEtatTest(BaseDeScenario):
    """Story 8.3 : l'état dit quels canaux d'alerte sont configurés, en oui ou non seulement."""

    def test_canaux_ecrits_en_booleens_et_rien_d_autre(self):
        passer(self.banc, 0)
        etat = self.banc.etat()
        self.assertEqual(
            etat["canaux"],
            {"autre_numero": False, "email": True, "poste": True, "relais": False},
        )
        self.assertTrue(all(isinstance(valeur, bool) for valeur in etat["canaux"].values()))

    def test_aucun_canal_distant(self):
        self.banc.canaux = FauxCanaux(distants=())
        passer(self.banc, 0)
        self.assertEqual(
            self.banc.etat()["canaux"],
            {"autre_numero": False, "email": False, "poste": True, "relais": False},
        )

    def test_vrais_canaux_configures_aucune_valeur_secrete_dans_l_etat(self):
        secrets = {
            "HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465",
            "HK_SMTP_UTILISATEUR": "UTILISATEUR-SECRET-17", "HK_SMTP_MOT_DE_PASSE": "MOTDEPASSE-SECRET-42",
            "HK_SMTP_DESTINATAIRE": "destinataire-secret@exemple.test",
            "HK_CALLMEBOT_TELEPHONE": "33699912345", "HK_CALLMEBOT_CLE": "CLE-CALLMEBOT-SECRETE",
            "HK_RELAIS_URL": "https://hc-ping.example.test/UUID-SECRET-0123456789",
        }
        self.banc.secrets = secrets
        self.banc.canaux = modcanaux.Canaux(secrets, poste=False)
        passer(self.banc, 0)

        etat = self.banc.etat()
        self.assertEqual(
            etat["canaux"],
            {"autre_numero": True, "email": True, "poste": False, "relais": True},
        )
        sortie = toute_la_sortie(self.banc.donnees)
        for valeur in secrets.values():
            self.assertNotIn(valeur, sortie)
        self.assertIsNone(RE_NUMERO.search(sortie))

    def test_etat_ancien_sans_canaux_se_charge_et_garde_le_reste(self):
        passer(self.banc, 0)
        chemin = self.banc.donnees / "etat.json"
        ancien = json.loads(chemin.read_text(encoding="utf-8"))
        del ancien["canaux"]
        chemin.write_text(json.dumps(ancien), encoding="utf-8")

        passer(self.banc, 5)
        etat = self.banc.etat()
        self.assertEqual(etat["version"], 1)
        self.assertEqual(etat["passages"], 2)
        self.assertIn("canaux", etat)
        self.assertEqual(sorted(etat["controles"]), sorted(ancien["controles"]))

    def test_canaux_qui_ne_savent_pas_se_decrire_ne_cassent_pas_le_passage(self):
        class Muet:
            erreurs = {}

            def distants_configures(self):
                return []

            def envoyer(self, sujet, corps, ignorer=(), avec_poste=True):
                return {}

            def signal_vie(self, echec=False):
                return "absent"

        self.banc.canaux = Muet()
        passer(self.banc, 0)
        self.assertNotIn("canaux", self.banc.etat())

    def test_passage_a_blanc_n_ecrit_pas_les_canaux(self):
        passer(self.banc, 0)
        avant = (self.banc.donnees / "etat.json").read_bytes()
        moteur.passage_a_blanc(self.banc.contexte())
        self.assertEqual((self.banc.donnees / "etat.json").read_bytes(), avant)


class ScenariosDeSimulationTest(unittest.TestCase):
    def jouer(self, nom):
        lignes = []
        banc, passages = simulation.jouer(nom, lignes.append)
        self.addCleanup(banc.nettoyer)
        return banc, passages, lignes

    def test_chaque_scenario_donne_une_alerte_puis_un_retabli_et_dit_simulation(self):
        for nom in simulation.SCENARIOS:
            with self.subTest(scenario=nom):
                banc, _passages, lignes = self.jouer(nom)
                sujets = [e["sujet"] for e in banc.canaux.envois]
                self.assertEqual(len(sujets), 2, sujets)
                self.assertIn("rétabli", sujets[1])
                for envoi in banc.canaux.envois:
                    self.assertIn("ceci est une simulation", envoi["corps"])
                    self.assertNotIn(":", envoi["corps"])
                    self.assertNotIn(":", envoi["sujet"])
                self.assertTrue(any("Simulation du scénario" in ligne for ligne in lignes))

    def test_simuler_ia_declenche_a_30_minutes_et_pas_a_29(self):
        _banc, passages, _lignes = self.jouer("ia")
        par_minute = {minutes: resultat["controles"]["ia"] for minutes, resultat in passages}
        self.assertEqual(par_minute[25], "ok")
        self.assertEqual(par_minute[29], "ok")
        self.assertEqual(par_minute[30], "suspect")

    def test_alerte_ia_au_controle_suivant_le_passage_en_suspect(self):
        banc, passages, _ = self.jouer("ia")
        alertes = [m for m, r in passages
                   if any(a["action"] == "envoi" and a["genre"] == "alerte" for a in r["actions"])]
        self.assertEqual(alertes, [35])

    def test_simuler_agent_alerte_dans_les_15_minutes(self):
        banc, passages, _ = self.jouer("agent")
        # L'agent s'arrête à la minute 7 ; l'alerte part à la minute 15 au plus tard.
        alertes = [m for m, r in passages
                   if any(a["action"] == "envoi" and a["genre"] == "alerte" for a in r["actions"])]
        self.assertEqual(alertes, [15])
        self.assertLessEqual(alertes[0] - 7, 15)

    def test_la_simulation_n_ecrit_que_dans_un_dossier_temporaire(self):
        banc, _passages, _ = self.jouer("agent")
        self.assertTrue(str(banc.donnees).startswith("/tmp/") or "hk-surveillance-banc" in str(banc.donnees))
        self.assertNotIn("housekeeper-ai-agent/data", str(banc.donnees))

    def test_la_copie_de_la_vraie_base_passe_par_l_api_de_sauvegarde(self):
        vraie = simulation.RACINE / "data" / "housekeeper.sqlite"
        if not vraie.is_file():
            self.skipTest("pas de base réelle sur cette machine")
        lignes = []
        banc, passages = simulation.jouer("regles", lignes.append, copie_de=vraie)
        self.addCleanup(banc.nettoyer)
        self.assertEqual(len([e for e in banc.canaux.envois]), 2)
        self.assertNotEqual(banc.base, vraie)


if __name__ == "__main__":
    unittest.main()
