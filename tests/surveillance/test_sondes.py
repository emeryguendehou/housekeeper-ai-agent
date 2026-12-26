#!/usr/bin/env python3
"""Les cinq contrôles de la surveillance, sur Docker simulé et copie de base."""

import hashlib
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import DEBUT, ROOT, Banc, banc_sain

import sondes
from docker_acces import DockerSimule
from stockage import lire_iso


def sonde(banc, nom, memoire):
    return sondes.SONDES[nom](banc.contexte(), memoire)


class EspionDocker(DockerSimule):
    def __init__(self, dossier):
        super().__init__(dossier)
        self.depuis = []

    def journaux(self, nom, depuis=None):
        self.depuis.append((nom, depuis))
        return super().journaux(nom, depuis)


class AgentConteneurTest(unittest.TestCase):
    def setUp(self):
        self.banc = banc_sain()
        self.nom = self.banc.config["conteneurs"]["agent"]
        self.demarre = DEBUT - timedelta(days=2)

    def tearDown(self):
        self.banc.nettoyer()

    def lancer(self, memoire=None):
        return sonde(self.banc, "agent_conteneur", {} if memoire is None else memoire)

    def test_sain(self):
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_absent(self):
        self.banc.retirer_conteneur(self.nom)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "absent"))

    def test_arrete(self):
        self.banc.conteneur(self.nom, en_marche=False, demarre=self.demarre)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "arrete"))

    def test_en_pause_compte_comme_arrete(self):
        self.banc.conteneur(self.nom, en_pause=True, demarre=self.demarre)
        self.assertEqual(self.lancer()["motif"], "arrete")

    def test_redemarrage(self):
        self.banc.conteneur(self.nom, redemarrage=True, demarre=self.demarre)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "redemarrage"))

    def test_oom_recent_est_suspect_et_ancien_est_ignore(self):
        self.banc.conteneur(self.nom, oom=True, demarre=DEBUT - timedelta(minutes=10))
        self.assertEqual(self.lancer()["motif"], "oom")
        self.banc.conteneur(self.nom, oom=True, demarre=self.demarre)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_trois_redemarrages_en_quinze_minutes(self):
        memoire = {}
        self.banc.conteneur(self.nom, restart=0, demarre=self.demarre)
        self.assertEqual(self.lancer(memoire)["statut"], "ok")

        self.banc.avancer(minutes=5)
        self.banc.conteneur(self.nom, restart=1, demarre=self.demarre)
        self.assertEqual(self.lancer(memoire)["statut"], "ok")

        self.banc.avancer(minutes=5)
        self.banc.conteneur(self.nom, restart=3, demarre=self.demarre)
        resultat = self.lancer(memoire)
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "redemarrages_repetes"))

    def test_deux_redemarrages_ne_suffisent_pas(self):
        memoire = {}
        self.banc.conteneur(self.nom, restart=0, demarre=self.demarre)
        self.lancer(memoire)
        self.banc.avancer(minutes=5)
        self.banc.conteneur(self.nom, restart=2, demarre=self.demarre)
        self.assertEqual(self.lancer(memoire)["statut"], "ok")

    def test_redemarrages_lents_hors_fenetre_sont_ignores(self):
        memoire = {}
        for compte in range(4):
            self.banc.conteneur(self.nom, restart=compte, demarre=self.demarre)
            self.assertEqual(self.lancer(memoire)["statut"], "ok", compte)
            self.banc.avancer(minutes=20)

    def test_compteur_reparti_de_zero_apres_recreation(self):
        memoire = {}
        self.banc.conteneur(self.nom, restart=10, demarre=self.demarre)
        self.lancer(memoire)
        self.banc.avancer(minutes=5)
        self.banc.conteneur(self.nom, restart=0, demarre=self.demarre)
        self.assertEqual(self.lancer(memoire)["statut"], "ok")

    def test_docker_indisponible_est_inconnu(self):
        self.banc.docker_indisponible(self.nom)
        self.assertEqual(self.lancer()["statut"], "inconnu")


class WhatsappTest(unittest.TestCase):
    def setUp(self):
        self.banc = banc_sain()
        self.nom = self.banc.config["conteneurs"]["agent"]
        self.memoire = {}
        # Les lignes de connexion du décor sain sont déjà là (connecté, deux heures avant).

    def tearDown(self):
        self.banc.nettoyer()

    def lancer(self):
        return sonde(self.banc, "whatsapp", self.memoire)

    def test_connecte(self):
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_fermee_depuis_14_minutes_ok_et_15_minutes_suspect(self):
        self.lancer()
        debut = self.banc.maintenant
        self.banc.ligne(self.nom, debut, "⚠️ Connexion WhatsApp fermée. Code : 408")

        self.banc.avancer(minutes=14)
        self.assertEqual(self.lancer()["statut"], "ok")

        self.banc.avancer(minutes=1)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "ferme"))

    def test_une_nouvelle_ligne_fermee_ne_remet_pas_le_compteur_a_zero(self):
        self.lancer()
        debut = self.banc.maintenant
        self.banc.ligne(self.nom, debut, "⚠️ Connexion WhatsApp fermée. Code : 408")
        self.banc.avancer(minutes=10)
        self.banc.ligne(self.nom, self.banc.maintenant, "⚠️ Connexion WhatsApp fermée. Code : 408")
        self.lancer()
        self.banc.avancer(minutes=5)
        self.assertEqual(self.lancer()["statut"], "suspect")

    def test_reconnexion_rapide_reste_ok(self):
        self.lancer()
        debut = self.banc.maintenant
        self.banc.ligne(self.nom, debut, "⚠️ Connexion WhatsApp fermée. Code : 503")
        self.banc.ligne(self.nom, debut + timedelta(seconds=6), "✅ WhatsApp connecté !")
        self.banc.avancer(minutes=30)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_session_deconnectee_est_suspecte_tout_de_suite(self):
        self.lancer()
        self.banc.ligne(self.nom, self.banc.maintenant, "⚠️ Connexion WhatsApp fermée. Code : 401")
        self.banc.ligne(self.nom, self.banc.maintenant + timedelta(seconds=1),
                        "❌ Session déconnectée. Une nouvelle association est nécessaire.")
        self.banc.avancer(minutes=1)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "deconnecte"))

    def test_code_qr_est_suspect_tout_de_suite_puis_connecte_est_ok(self):
        self.lancer()
        # Docker coupe un message à retours à la ligne en une ligne horodatée chacune.
        self.banc.ligne(self.nom, self.banc.maintenant, "")
        self.banc.ligne(self.nom, self.banc.maintenant, "📱 Scanne ce QR code avec WhatsApp :")
        self.banc.avancer(minutes=1)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "qr"))
        self.banc.ligne(self.nom, self.banc.maintenant, "✅ WhatsApp connecté !")
        self.banc.avancer(minutes=1)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_lignes_reelles_de_la_machine(self):
        # Lignes relevées sur docker logs --timestamps (neuf chiffres, Z).
        banc = Banc(debut=datetime(2026, 12, 23, 0, 40, tzinfo=timezone.utc))
        try:
            nom = banc.config["conteneurs"]["agent"]
            banc.conteneur(nom, demarre=datetime(2026, 12, 21, 23, 40, tzinfo=timezone.utc))
            with open(banc.dossier_docker / f"{nom}.logs", "w", encoding="utf-8") as fichier:
                fichier.write(
                    "2026-12-22T22:40:15.751959461Z ⚠️ Connexion WhatsApp fermée. Code : 503\n"
                    "2026-12-22T22:40:21.687673466Z ✅ WhatsApp connecté !\n"
                    "2026-12-23T00:37:26.088344380Z ⚠️ Connexion WhatsApp fermée. Code : 428\n"
                )
            memoire = {}
            # Fermée depuis 00 h 37 min 26 s, il est 00 h 40 : encore dans la reconnexion.
            self.assertEqual(sondes.sonde_whatsapp(banc.contexte(), memoire)["statut"], "ok")
            self.assertEqual(memoire["etat"], "ferme")
            banc.avancer(minutes=14)
            self.assertEqual(sondes.sonde_whatsapp(banc.contexte(), memoire)["statut"], "suspect")
        finally:
            banc.nettoyer()

    def test_relevé_incremental_ne_relit_pas_tout(self):
        banc = self.banc
        banc.docker = EspionDocker(banc.dossier_docker)
        memoire = {}
        sondes.sonde_whatsapp(banc.contexte(), memoire)
        banc.avancer(minutes=5)
        sondes.sonde_whatsapp(banc.contexte(), memoire)

        premiere, seconde = [depuis for _nom, depuis in banc.docker.depuis[:2]]
        self.assertLess(premiere, seconde)
        # Deuxième lecture : un peu avant le relevé précédent, pas depuis le démarrage.
        self.assertEqual(seconde, DEBUT - timedelta(seconds=30))

    def test_redemarrage_de_l_agent_remet_la_connexion_a_zero(self):
        self.lancer()
        self.assertEqual(self.memoire["etat"], "connecte")
        self.banc.avancer(minutes=5)
        # Nouveau démarrage, sans aucune ligne de connexion depuis.
        (self.banc.dossier_docker / f"{self.nom}.logs").write_text("", encoding="utf-8")
        self.banc.conteneur(self.nom, demarre=self.banc.maintenant - timedelta(minutes=1))
        resultat = self.lancer()
        self.assertEqual(resultat["statut"], "inconnu")
        self.assertIsNone(self.memoire.get("etat"))

    def test_agent_arrete_donne_inconnu_pas_suspect(self):
        self.banc.conteneur(self.nom, en_marche=False, demarre=DEBUT - timedelta(days=2))
        self.assertEqual(self.lancer()["statut"], "inconnu")

    def test_docker_indisponible_donne_inconnu(self):
        self.banc.docker_indisponible(self.nom)
        self.assertEqual(self.lancer()["statut"], "inconnu")


class SchedulerTest(unittest.TestCase):
    def setUp(self):
        self.banc = Banc(debut=DEBUT)
        self.noms = self.banc.config["conteneurs"]
        self.banc.conteneur(self.noms["scheduler"], demarre=DEBUT - timedelta(days=5))
        self.memoire = {}

    def tearDown(self):
        self.banc.nettoyer()

    def regler(self, heure_locale):
        local = datetime(2026, 12, 23, *heure_locale, tzinfo=sondes.PARIS)
        self.banc.maintenant = local.astimezone(timezone.utc)

    def journee(self, jour="2026-12-23"):
        self.banc.ligne(self.noms["scheduler"], self.banc.maintenant - timedelta(minutes=1),
                        f"2026-12-23 00:02:13,487 | INFO | Journée {jour} traitée. Mode=apply.")

    def preparation(self, jour="2026-12-23"):
        self.banc.ligne(self.noms["scheduler"], self.banc.maintenant - timedelta(minutes=1),
                        f"2026-12-23 09:47:14,494 | INFO | Messages du {jour} préparés. "
                        "Mode=apply. Aucun envoi.")

    def lancer(self):
        return sonde(self.banc, "scheduler", self.memoire)

    def test_avant_00h30_rien_n_est_attendu(self):
        self.regler((0, 29))
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_apres_00h30_sans_journee_du_jour_suspect(self):
        self.regler((0, 20))
        self.journee("2026-12-22")  # la veille ne compte pas
        self.assertEqual(self.lancer()["statut"], "ok")
        self.regler((0, 30))
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "journee"))

    def test_journee_du_jour_puis_ok(self):
        self.regler((0, 40))
        self.journee()
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_preparation_attendue_a_10h15(self):
        self.regler((9, 50))
        self.journee()
        self.assertEqual(self.lancer()["statut"], "ok")
        self.regler((10, 14))
        self.assertEqual(self.lancer()["statut"], "ok")
        self.regler((10, 15))
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "preparation"))
        self.regler((10, 20))
        self.preparation()
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_conteneur_arrete_ou_absent_est_suspect_et_docker_indisponible_inconnu(self):
        self.regler((11, 0))
        self.banc.conteneur(self.noms["scheduler"], en_marche=False, demarre=DEBUT - timedelta(days=5))
        self.assertEqual(self.lancer()["motif"], "conteneur")
        self.banc.retirer_conteneur(self.noms["scheduler"])
        self.assertEqual(self.lancer()["motif"], "conteneur")
        self.banc.docker_indisponible(self.noms["scheduler"])
        self.assertEqual(self.lancer()["statut"], "inconnu")


class IaTest(unittest.TestCase):
    def setUp(self):
        self.banc = banc_sain()

    def tearDown(self):
        self.banc.nettoyer()

    def lancer(self):
        return sonde(self.banc, "ia", {})

    def echecs_au_debut(self):
        self.banc.trace(DEBUT, 2, 2)
        self.banc.trace(DEBUT + timedelta(minutes=2), 1, 1)

    def test_suspect_a_30_minutes_et_pas_a_29(self):
        self.echecs_au_debut()

        self.banc.maintenant = DEBUT + timedelta(minutes=29)
        self.assertEqual(self.lancer()["statut"], "ok")

        self.banc.maintenant = DEBUT + timedelta(minutes=30)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "echecs"))

    def test_un_seul_echec_ne_suffit_pas(self):
        self.banc.trace(DEBUT, 1, 1)
        self.banc.maintenant = DEBUT + timedelta(hours=2)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_un_appel_reussi_depuis_le_premier_echec_annule_la_serie(self):
        self.echecs_au_debut()
        self.banc.trace(DEBUT + timedelta(minutes=10), 1, 0)  # réussite
        self.banc.maintenant = DEBUT + timedelta(minutes=40)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_echange_mixte_compte_comme_reussi(self):
        self.echecs_au_debut()
        self.banc.trace(DEBUT + timedelta(minutes=10), 3, 2)  # un appel sur trois a réussi
        self.banc.maintenant = DEBUT + timedelta(minutes=40)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_echange_sans_appel_gemini_est_neutre(self):
        self.echecs_au_debut()
        self.banc.trace(DEBUT + timedelta(minutes=10), 0, 0)
        self.banc.maintenant = DEBUT + timedelta(minutes=40)
        self.assertEqual(self.lancer()["statut"], "suspect")

    def test_les_echecs_d_il_y_a_plus_de_24_heures_sont_oublies(self):
        self.echecs_au_debut()
        self.banc.maintenant = DEBUT + timedelta(hours=25)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_table_absente_ou_base_absente_est_inconnu(self):
        connexion = sqlite3.connect(self.banc.base)
        connexion.execute("DROP TABLE hk_trace")
        connexion.commit()
        connexion.close()
        self.assertEqual(self.lancer()["statut"], "inconnu")

        self.banc.base.unlink()
        self.assertEqual(self.lancer()["statut"], "inconnu")


class RegleTest(unittest.TestCase):
    CLE = "regles:invalide:abcdef0123456789:2026-12-23"

    def setUp(self):
        self.banc = banc_sain()

    def tearDown(self):
        self.banc.nettoyer()

    def lancer(self):
        return sonde(self.banc, "regles", {})

    def test_aucune_ligne(self):
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_ligne_non_envoyee_suspecte_apres_15_minutes_seulement(self):
        self.banc.sortie(self.CLE, "prévu", DEBUT)
        self.banc.maintenant = DEBUT + timedelta(minutes=14)
        self.assertEqual(self.lancer()["statut"], "ok")
        self.banc.maintenant = DEBUT + timedelta(minutes=15)
        resultat = self.lancer()
        self.assertEqual((resultat["statut"], resultat["motif"]), ("suspect", "invalide"))

    def test_chaque_etat_non_envoye_est_suspect(self):
        for etat in ("prévu", "en cours", "ambigu", "expiré"):
            with self.subTest(etat=etat):
                self.banc.sortie(self.CLE, etat, DEBUT)
                self.banc.maintenant = DEBUT + timedelta(minutes=20)
                self.assertEqual(self.lancer()["statut"], "suspect")

    def test_ligne_envoyee_est_ok(self):
        self.banc.sortie(self.CLE, "envoyé", DEBUT)
        self.banc.maintenant = DEBUT + timedelta(hours=1)
        self.assertEqual(self.lancer()["statut"], "ok")

    def test_les_autres_cles_et_les_vieilles_lignes_sont_ignorees(self):
        self.banc.sortie("rappel:autre:2026-12-23", "prévu", DEBUT)
        self.banc.sortie("regles:invalide:vieille:2026-12-20", "expiré", DEBUT - timedelta(days=3))
        self.banc.maintenant = DEBUT + timedelta(hours=2)
        self.assertEqual(self.lancer()["statut"], "ok")


class BaseEnLectureSeuleTest(unittest.TestCase):
    def setUp(self):
        self.banc = banc_sain()

    def tearDown(self):
        self.banc.nettoyer()

    def test_la_connexion_de_lecture_refuse_toute_ecriture(self):
        connexion = sondes.ouvrir_base_lecture(self.banc.base)
        try:
            for requete in (
                "INSERT INTO hk_trace (trace_id, received_at, channel, kind, outcome, total_ms, "
                "gemini_calls, gemini_errors, prompt_tokens, output_tokens) "
                "VALUES ('x', 'y', 'private', 'text', 'o', 1, 0, 0, 0, 0)",
                "DELETE FROM wa_sortie",
                "CREATE TABLE intrus (a)",
                "DROP TABLE hk_trace",
            ):
                with self.subTest(requete=requete[:30]):
                    with self.assertRaises(sqlite3.OperationalError):
                        connexion.execute(requete)
        finally:
            connexion.close()

    def test_les_controles_ne_modifient_pas_le_fichier_de_base(self):
        self.banc.trace(DEBUT, 2, 2)
        self.banc.sortie("regles:invalide:abc:2026-12-23", "prévu", DEBUT)

        def empreinte():
            return hashlib.sha256(self.banc.base.read_bytes()).hexdigest()

        avant = empreinte()
        self.banc.maintenant = DEBUT + timedelta(hours=1)
        for _ in range(3):
            sonde(self.banc, "ia", {})
            sonde(self.banc, "regles", {})
        self.banc.passage(5)
        self.assertEqual(avant, empreinte())

    def test_le_code_n_ouvre_la_base_qu_en_mode_ro_ou_sur_une_copie(self):
        from commun import SCRIPTS
        for chemin in SCRIPTS.glob("*.py"):
            if "sqlite3.connect(" in chemin.read_text(encoding="utf-8"):
                self.assertIn(chemin.name, ("sondes.py", "simulation.py"))

        controle = (SCRIPTS / "sondes.py").read_text(encoding="utf-8")
        self.assertIn("?mode=ro", controle)
        self.assertNotIn("mode=rw", controle)
        self.assertIn("PRAGMA query_only = ON", controle)

        # La seule ouverture d'une vraie base par la simulation est la source de la sauvegarde.
        banc = (SCRIPTS / "simulation.py").read_text(encoding="utf-8")
        self.assertIn('?mode=ro", uri=True', banc)

    def test_base_absente(self):
        with self.assertRaises(sqlite3.OperationalError):
            sondes.ouvrir_base_lecture(self.banc.dossier_temp / "nexiste-pas.sqlite")


class ContratsTest(unittest.TestCase):
    """Les textes et colonnes que la surveillance lit existent bien dans le code
    de l'agent, du scheduler et du schéma. Si l'un d'eux change, ces tests
    cassent avant que la surveillance ne devienne aveugle."""

    @classmethod
    def setUpClass(cls):
        cls.banc = Banc()
        cls.motifs = cls.banc.config["motifs_journal"]

    @classmethod
    def tearDownClass(cls):
        cls.banc.nettoyer()

    def source(self, chemin):
        return (ROOT / chemin).read_text(encoding="utf-8")

    def test_textes_du_journal_whatsapp(self):
        index = self.source("app/src/index.js")
        session = self.source("app/src/whatsappSession.js")
        motifs = self.motifs["whatsapp"]
        self.assertIn(motifs["connecte"], index)
        self.assertIn(motifs["qr"], index)
        self.assertIn(motifs["fermee"], session)
        self.assertIn(motifs["deconnectee"], session)

    def test_textes_du_journal_du_scheduler(self):
        source = self.source("engine/scheduler_daemon.py")
        self.assertIn('"Journée %s traitée', source)
        self.assertIn('"Messages du %s préparés', source)

        import re
        motifs = self.motifs["scheduler"]
        jour = "2026-12-23"
        self.assertEqual(re.search(motifs["journee"],
                                   "2026-12-23 00:02:13,487 | INFO | Journée %s traitée. Mode=apply." % jour
                                   ).group(1), jour)
        self.assertEqual(re.search(motifs["preparation"],
                                   "Messages du %s préparés. Mode=apply. Aucun envoi." % jour).group(1), jour)

    def test_heure_de_preparation_par_defaut_du_scheduler(self):
        source = self.source("engine/scheduler_daemon.py")
        defaut = self.banc.config["scheduler"]["heure_preparation"]
        self.assertIn(f'DEFAULT_PREPARE_AT = "{defaut}"', source.replace("'", '"'))

    def test_colonnes_lues_de_hk_trace(self):
        source = self.source("app/src/trace.js")
        for colonne in ("received_at TEXT", "gemini_calls INTEGER", "gemini_errors INTEGER"):
            self.assertIn(colonne, source)

    def test_colonnes_et_etats_lus_de_wa_sortie(self):
        schema = self.source("schema/e01.sql")
        bloc = schema[schema.index("CREATE TABLE IF NOT EXISTS wa_sortie"):]
        bloc = bloc[:bloc.index(");")]
        for colonne in ("cle TEXT PRIMARY KEY", "cree_le TEXT", "etat TEXT"):
            self.assertIn(colonne, bloc)
        self.assertIn("'envoyé'", bloc)

    def test_cle_de_l_alerte_d_invalidite_des_regles(self):
        source = self.source("app/src/tours/instantane.js")
        self.assertIn("`" + self.banc.config["regles"]["prefixe_cle"] + "$", source)

    def test_colonnes_dans_la_vraie_base_copiee_par_l_api_de_sauvegarde(self):
        vraie = ROOT / "data" / "housekeeper.sqlite"
        if not vraie.is_file():
            self.skipTest("pas de base réelle sur cette machine")

        banc = Banc()
        try:
            # Copie par l'API de sauvegarde, source en lecture seule ; on lit les colonnes.
            source = sqlite3.connect(f"file:{vraie}?mode=ro", uri=True, timeout=10)
            copie = sqlite3.connect(banc.base)
            try:
                source.backup(copie)
                colonnes_trace = {ligne[1] for ligne in copie.execute("PRAGMA table_info(hk_trace)")}
                colonnes_sortie = {ligne[1] for ligne in copie.execute("PRAGMA table_info(wa_sortie)")}
            finally:
                copie.close()
                source.close()
            self.assertTrue({"received_at", "gemini_calls", "gemini_errors"} <= colonnes_trace)
            self.assertTrue({"cle", "cree_le", "etat"} <= colonnes_sortie)
        finally:
            banc.nettoyer()


if __name__ == "__main__":
    unittest.main()
