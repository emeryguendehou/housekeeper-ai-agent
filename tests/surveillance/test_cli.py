#!/usr/bin/env python3
"""Programme hk_surveillance.py : sous-commandes, verrou, flock, droits, secrets."""

import argparse
import contextlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import timedelta
from pathlib import Path

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import DEBUT, RE_NUMERO, ROOT, SCRIPTS, Banc, FauxCanaux

import hk_surveillance
import simulation
import stockage
from stockage import vers_iso

PROGRAMME = SCRIPTS / "hk_surveillance.py"

SECRETS_DE_TEST = {
    "HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465",
    "HK_SMTP_UTILISATEUR": "UTILISATEUR-SECRET-17", "HK_SMTP_MOT_DE_PASSE": "MOTDEPASSE-SECRET-42",
    "HK_SMTP_DESTINATAIRE": "destinataire-secret@exemple.test",
    "HK_CALLMEBOT_TELEPHONE": "33699912345", "HK_CALLMEBOT_CLE": "CLE-CALLMEBOT-SECRETE",
    "HK_RELAIS_URL": "https://hc-ping.example.test/UUID-SECRET-0123456789",
}


class CommunCli(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hk-surv-cli-"))
        self.racine = self.tmp / "racine"
        (self.racine / "config").mkdir(parents=True)
        config = json.loads((ROOT / "config" / "surveillance.json").read_text(encoding="utf-8"))
        config["poste"] = False  # aucun msg.exe dans les essais
        (self.racine / "config" / "surveillance.json").write_text(
            json.dumps(config, ensure_ascii=False), encoding="utf-8"
        )

        self.banc = Banc(debut=DEBUT, dossier=self.tmp / "banc")
        simulation._preparer_commun(self.banc)
        self.banc.creer_base()

        self.donnees = self.tmp / "donnees"
        self.secrets = self.tmp / "secrets" / "surveillance.env"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def options(self, avec_docker=True, avec_maintenant=True):
        liste = [
            "--racine", str(self.racine), "--donnees", str(self.donnees),
            "--secrets", str(self.secrets), "--db", str(self.banc.base),
        ]
        if avec_maintenant:
            liste += ["--maintenant", vers_iso(self.banc.maintenant)]
        return liste

    def lancer(self, *arguments, stdin=subprocess.DEVNULL):
        return subprocess.run(
            [sys.executable, "-B", str(PROGRAMME), *arguments],
            capture_output=True, text=True, encoding="utf-8", timeout=120, stdin=stdin,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )

    def verifier(self, *plus):
        return self.lancer(
            "verifier", *self.options(), "--docker-simule", str(self.banc.dossier_docker), *plus
        )

    def ecrire_secrets(self, mode=0o600):
        stockage.ecrire_secrets(self.secrets, SECRETS_DE_TEST)
        os.chmod(self.secrets, mode)


class VerifierTest(CommunCli):
    def test_verifier_affiche_un_json_et_ecrit_l_etat_en_600(self):
        resultat = self.verifier()
        self.assertEqual(resultat.returncode, 0, resultat.stderr)
        sortie = json.loads(resultat.stdout)
        self.assertEqual(sortie["controles"], {
            "agent_conteneur": "ok", "ia": "ok", "regles": "ok", "scheduler": "ok", "whatsapp": "ok",
        })
        self.assertFalse(sortie["a_blanc"])

        etat = self.donnees / "etat.json"
        self.assertEqual(stat.S_IMODE(os.stat(etat).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.donnees).st_mode), 0o700)

    def test_deux_executions_successives_sans_envoi_ni_changement(self):
        self.verifier()
        self.banc.avancer(minutes=5)
        deuxieme = self.verifier()
        self.assertEqual(deuxieme.returncode, 0, deuxieme.stderr)
        self.assertEqual(json.loads(deuxieme.stdout)["actions"], [])

    def test_a_blanc_n_ecrit_rien(self):
        resultat = self.verifier("--a-blanc")
        self.assertEqual(resultat.returncode, 0, resultat.stderr)
        self.assertTrue(json.loads(resultat.stdout)["a_blanc"])
        self.assertFalse(self.donnees.exists())

    def test_agent_arrete_via_le_programme_alerte_une_fois_sans_texte_dans_la_sortie(self):
        agent = self.banc.config["conteneurs"]["agent"]
        self.banc.conteneur(agent, en_marche=False, demarre=DEBUT - timedelta(days=2))
        sorties = []
        for _ in range(4):
            self.banc.avancer(minutes=5)
            sorties.append(json.loads(self.verifier().stdout))

        genres = [a["genre"] for s in sorties for a in s["actions"] if a["action"] == "envoi"]
        self.assertEqual(genres, ["alerte"])
        brut = json.dumps(sorties)
        self.assertNotIn("Bonjour", brut, "le texte envoyé ne passe pas dans la sortie de cron")
        self.assertIsNone(RE_NUMERO.search(brut))

    def test_verrou_du_programme_deja_pris_donne_le_code_3(self):
        with hk_surveillance.verrou(self.donnees / ".verrou-programme"):
            resultat = self.verifier()
        self.assertEqual(resultat.returncode, hk_surveillance.CODE_OCCUPE)
        self.assertIn("déjà en cours", resultat.stdout)
        self.assertFalse((self.donnees / "etat.json").exists())

        # Verrou relâché : le passage a lieu.
        self.assertEqual(self.verifier().returncode, 0)

    def test_verrou_se_libere_meme_apres_une_erreur(self):
        chemin = self.donnees / ".verrou-programme"
        with self.assertRaises(RuntimeError):
            with hk_surveillance.verrou(chemin):
                raise RuntimeError("panne")
        with hk_surveillance.verrou(chemin):
            pass

    @unittest.skipUnless(shutil.which("flock"), "flock(1) absent")
    def test_flock_du_cron_une_seule_instance_a_la_fois(self):
        self.donnees.mkdir(mode=0o700)
        verrou_cron = self.donnees / ".verrou"
        commande = [
            "flock", "-n", str(verrou_cron), sys.executable, "-B", str(PROGRAMME),
            "verifier", *self.options(), "--docker-simule", str(self.banc.dossier_docker),
        ]

        # Une première instance tient le verrou du cron : la seconde ne fait rien et sort.
        detenteur = subprocess.Popen(["flock", str(verrou_cron), "sleep", "4"])
        try:
            time.sleep(0.5)
            seconde = subprocess.run(commande, capture_output=True, text=True, timeout=30)
            self.assertEqual(seconde.returncode, 1)
            self.assertEqual(seconde.stdout, "")
            self.assertFalse((self.donnees / "etat.json").exists())
        finally:
            detenteur.wait(timeout=30)

        libre = subprocess.run(commande, capture_output=True, text=True, timeout=60)
        self.assertEqual(libre.returncode, 0, libre.stderr)
        self.assertTrue((self.donnees / "etat.json").exists())

    def test_secrets_trop_larges_sont_ignores_avec_un_avertissement_sans_valeur(self):
        self.ecrire_secrets(mode=0o644)
        resultat = self.verifier()
        self.assertEqual(resultat.returncode, 0)
        self.assertIn("doit être en 600", resultat.stderr)
        for valeur in SECRETS_DE_TEST.values():
            self.assertNotIn(valeur, resultat.stdout + resultat.stderr)


class EtatTest(CommunCli):
    def test_etat_sans_passage(self):
        resultat = self.lancer("etat", *self.options(avec_maintenant=False))
        self.assertEqual(resultat.returncode, 0, resultat.stderr)
        self.assertIn("Dernier passage, aucun", resultat.stdout)
        self.assertIn("poste non configuré", resultat.stdout)  # poste désactivé dans cette config d'essai
        self.assertFalse(self.donnees.exists(), "etat ne crée rien")

    def test_etat_apres_un_passage_et_en_json(self):
        self.verifier()
        humain = self.lancer("etat", *self.options(avec_maintenant=False))
        self.assertIn("agent_conteneur ok", humain.stdout)
        self.assertIn("Maintenance, aucune", humain.stdout)

        brut = self.lancer("etat", "--json", *self.options(avec_maintenant=False))
        donnees = json.loads(brut.stdout)
        self.assertEqual(donnees["passages"], 1)
        self.assertEqual(donnees["controles"]["whatsapp"]["statut"], "ok")

    def test_etat_n_affiche_aucune_valeur_secrete(self):
        self.verifier()          # d'abord sans secrets : aucun appel réseau dans ce test
        self.ecrire_secrets()
        for arguments in (("etat",), ("etat", "--json")):
            resultat = self.lancer(*arguments, *self.options(avec_maintenant=False))
            self.assertIn("email configuré", resultat.stdout) if "--json" not in arguments else None
            brut = resultat.stdout + resultat.stderr
            for valeur in SECRETS_DE_TEST.values():
                self.assertNotIn(valeur, brut)
            self.assertNotIn("MOTDEPASSE", brut)
            self.assertIsNone(RE_NUMERO.search(brut))

    def test_etat_signale_un_passage_trop_ancien(self):
        self.verifier()  # passage daté de 2026, donc très ancien
        humain = self.lancer("etat", *self.options(avec_maintenant=False))
        self.assertIn("sans passage", humain.stdout)


class MaintenanceCliTest(CommunCli):
    def test_maintenance_et_fin(self):
        debut = self.lancer("maintenance", "30", *self.options())
        self.assertEqual(debut.returncode, 0, debut.stderr)
        self.assertIn("Maintenance de 30 minutes", debut.stdout)
        self.assertIsNotNone(json.loads((self.donnees / "etat.json").read_text())["maintenance"])

        fin = self.lancer("fin-maintenance", *self.options())
        self.assertIn("Maintenance terminée", fin.stdout)
        self.assertIsNone(json.loads((self.donnees / "etat.json").read_text())["maintenance"])

        encore = self.lancer("fin-maintenance", *self.options())
        self.assertIn("Aucune maintenance", encore.stdout)

    def test_duree_refusee(self):
        for duree in ("0", "-3", "100000"):
            resultat = self.lancer("maintenance", duree, *self.options())
            self.assertEqual(resultat.returncode, 2, duree)
            self.assertIn("1 à 1440", resultat.stdout)


class SimulerCliTest(CommunCli):
    def test_simuler_agent_ne_touche_pas_au_dossier_de_donnees_et_n_envoie_rien(self):
        resultat = self.lancer("simuler", "agent", *self.options(avec_maintenant=False))
        self.assertEqual(resultat.returncode, 0, resultat.stderr)
        self.assertIn("Simulation du scénario agent", resultat.stdout)
        self.assertIn("Envoi alerte", resultat.stdout)
        self.assertIn("Envoi retabli", resultat.stdout)
        self.assertIn("ceci est une simulation", resultat.stdout)
        self.assertFalse(self.donnees.exists())
        self.assertIsNone(RE_NUMERO.search(resultat.stdout))

    def test_simuler_refuse_un_scenario_inconnu(self):
        resultat = self.lancer("simuler", "inconnu", *self.options(avec_maintenant=False))
        self.assertEqual(resultat.returncode, 2)


class ConfigurerEtEssaiTest(CommunCli):
    def args(self, **plus):
        base = dict(
            racine=str(self.racine), donnees=str(self.donnees), secrets=str(self.secrets),
            db=str(self.banc.base), maintenant=None, canal="tous",
        )
        base.update(plus)
        return argparse.Namespace(**base)

    def saisies(self, reponses):
        reponses = list(reponses)

        def lire(_question):
            return reponses.pop(0)
        return lire

    def test_configurer_refuse_hors_terminal(self):
        resultat = self.lancer("configurer", *self.options(avec_maintenant=False))
        self.assertEqual(resultat.returncode, 2)
        self.assertIn("dans un terminal", resultat.stdout)
        self.assertFalse(self.secrets.exists())

    def test_configurer_ecrit_en_600_et_n_affiche_aucun_secret(self):
        saisies = self.saisies(["smtp.exemple.test", "465"])
        secrets = self.saisies([
            "UTILISATEUR-SECRET-17", "MOTDEPASSE-SECRET-42", "", "destinataire-secret@exemple.test",
            "33699912345", "CLE-CALLMEBOT-SECRETE",
            "https://hc-ping.example.test/UUID-SECRET-0123456789",
        ])

        # « Autre numéro » : la question du numéro est secrète aussi ; ordre des questions respecté.
        sortie = io.StringIO()
        with contextlib.redirect_stdout(sortie):
            code = hk_surveillance.commande_configurer(
                self.args(), saisir=saisies, saisir_secret=secrets, est_terminal=True
            )

        self.assertEqual(code, 0)
        self.assertEqual(stat.S_IMODE(os.stat(self.secrets).st_mode), 0o600)
        ecrits = stockage.lire_secrets(self.secrets)
        self.assertEqual(ecrits["HK_SMTP_MOT_DE_PASSE"], "MOTDEPASSE-SECRET-42")
        self.assertEqual(ecrits["HK_RELAIS_URL"], "https://hc-ping.example.test/UUID-SECRET-0123456789")

        for valeur in ecrits.values():
            if valeur not in ("smtp.exemple.test", "465"):
                self.assertNotIn(valeur, sortie.getvalue())
        self.assertIn("email configuré", sortie.getvalue())
        self.assertIn("autre_numero configuré", sortie.getvalue())

    def test_configurer_refuse_un_port_non_chiffre_et_un_relais_http(self):
        saisies = self.saisies(["smtp.exemple.test", "25"])
        secrets = self.saisies(["u", "p", "", "d@exemple.test", "", "http://hc-ping.example.test/abc"])
        sortie = io.StringIO()
        with contextlib.redirect_stdout(sortie):
            hk_surveillance.commande_configurer(
                self.args(), saisir=saisies, saisir_secret=secrets, est_terminal=True
            )
        ecrits = stockage.lire_secrets(self.secrets)
        self.assertNotIn("HK_SMTP_PORT", ecrits)
        self.assertNotIn("HK_RELAIS_URL", ecrits)
        self.assertIn("Port refusé", sortie.getvalue())
        self.assertIn("HTTPS obligatoire", sortie.getvalue())

    def test_configurer_garde_l_existant_avec_entree_et_efface_avec_un_tiret(self):
        self.ecrire_secrets()
        saisies = self.saisies(["", ""])                        # hôte et port gardés
        # Questions secrètes dans l'ordre : utilisateur, mot de passe, expéditeur, destinataire, numéro
        # (effacé par le tiret), relais. La clé CallMeBot n'est plus demandée sans numéro.
        secrets = self.saisies(["", "", "", "", "-", ""])
        with contextlib.redirect_stdout(io.StringIO()):
            hk_surveillance.commande_configurer(
                self.args(), saisir=saisies, saisir_secret=secrets, est_terminal=True
            )
        ecrits = stockage.lire_secrets(self.secrets)
        self.assertEqual(ecrits["HK_SMTP_MOT_DE_PASSE"], "MOTDEPASSE-SECRET-42")
        self.assertNotIn("HK_CALLMEBOT_TELEPHONE", ecrits)

    def test_essai_alerte_sur_un_canal_non_configure_ne_part_pas(self):
        faux = FauxCanaux(distants=())
        sortie = io.StringIO()
        with contextlib.redirect_stdout(sortie):
            code = hk_surveillance.commande_essai_alerte(self.args(canal="email"), canaux=faux)
        self.assertEqual(code, 2)
        self.assertEqual(faux.envois, [])
        self.assertIn("n'est pas configuré", sortie.getvalue())

    def test_essai_alerte_tous_canaux_sur_faux_canaux(self):
        self.ecrire_secrets()
        faux = FauxCanaux(distants=("email", "autre_numero"))
        sortie = io.StringIO()
        with contextlib.redirect_stdout(sortie):
            code = hk_surveillance.commande_essai_alerte(self.args(), canaux=faux)
        self.assertEqual(code, 0)
        self.assertEqual(sorted(e["canal"] for e in faux.envois), ["autre_numero", "email"])
        self.assertIn("Bonjour Alex", faux.envois[0]["corps"])
        self.assertNotIn(":", faux.envois[0]["corps"])
        for valeur in SECRETS_DE_TEST.values():
            self.assertNotIn(valeur, sortie.getvalue())
        self.assertTrue(list(self.donnees.glob("journal-*.jsonl")))


class IsolationTest(unittest.TestCase):
    """Garde-fous du dépôt : secrets hors conteneurs, hors Git, rien dans les fichiers de l'autre développement."""

    def test_aucun_fichier_compose_ne_monte_les_secrets_de_surveillance(self):
        for compose in ROOT.glob("compose*.yaml"):
            texte = compose.read_text(encoding="utf-8")
            self.assertNotIn("surveillance", texte.lower(), compose.name)
            self.assertNotIn("./secrets:", texte.replace(" ", ""), compose.name)

    def test_fichiers_a_ne_pas_versionner_sont_ignores_par_git(self):
        gitignore = (ROOT / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("/secrets/", gitignore)
        self.assertIn("/data/", gitignore)

    def test_git_confirme_les_exclusions_et_le_modele_vide_versionne(self):
        if not shutil.which("git"):
            self.skipTest("git absent")
        sonde = subprocess.run(
            ["git", "-C", str(ROOT), "rev-parse", "--is-inside-work-tree"],
            capture_output=True, text=True,
        )
        if sonde.returncode != 0:
            self.skipTest("dépôt Git illisible depuis cet utilisateur")

        def ignore(chemin):
            return subprocess.run(
                ["git", "-C", str(ROOT), "check-ignore", "-q", chemin]
            ).returncode == 0

        self.assertTrue(ignore("secrets/surveillance.env"))
        self.assertTrue(ignore("data/surveillance/etat.json"))
        self.assertTrue(ignore("data/surveillance/journal-2026-12.jsonl"))
        self.assertFalse(ignore("scripts/surveillance/surveillance.env.exemple"))
        self.assertFalse(ignore("config/surveillance.json"))

    def test_le_programme_ne_nomme_ni_env_ni_config_env(self):
        for chemin in SCRIPTS.glob("*.py"):
            source = chemin.read_text(encoding="utf-8")
            self.assertNotIn("Config.Env", source, chemin.name)
            self.assertNotIn(".env\"", source.replace("surveillance.env", ""), chemin.name)

    def test_la_config_ne_contient_aucun_secret(self):
        texte = (ROOT / "config" / "surveillance.json").read_text(encoding="utf-8")
        for mot in ("password", "mot_de_passe", "apikey", "token", "@"):
            self.assertNotIn(mot, texte.lower())
        self.assertIsNone(RE_NUMERO.search(texte))


if __name__ == "__main__":
    unittest.main()
