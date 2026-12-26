#!/usr/bin/env python3
"""Canaux d'alerte : faux SMTP, HTTPS obligatoire, aucune fuite de secret."""

import ssl
import unittest
import urllib.parse

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

import commun  # noqa: F401  (chemin des modules de surveillance)

import canaux

SECRETS_EMAIL_465 = {
    "HK_SMTP_HOTE": "smtp.exemple.test", "HK_SMTP_PORT": "465",
    "HK_SMTP_UTILISATEUR": "utilisateur-test", "HK_SMTP_MOT_DE_PASSE": "MOTDEPASSE-TEST-9Zq",
    "HK_SMTP_EXPEDITEUR": "agent@exemple.test", "HK_SMTP_DESTINATAIRE": "alex@exemple.test",
}
SECRETS_CALLMEBOT = {
    "HK_CALLMEBOT_TELEPHONE": "33600000000", "HK_CALLMEBOT_CLE": "CLE-CALLMEBOT-TEST",
}


class FauxSMTP:
    instances = []

    def __init__(self, hote, port, context=None, timeout=None):
        self.hote, self.port, self.context, self.timeout = hote, port, context, timeout
        self.appels = []
        self.messages = []
        FauxSMTP.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def ehlo(self):
        self.appels.append("ehlo")

    def starttls(self, context=None):
        self.appels.append("starttls")
        self.contexte_starttls = context

    def login(self, utilisateur, mot_de_passe):
        self.appels.append("login")
        self.identifiants = (utilisateur, mot_de_passe)

    def send_message(self, message):
        self.appels.append("send")
        self.messages.append(message)


class FausseReponse:
    def __init__(self, status=200):
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def getcode(self):
        return self.status


class Ouvreur:
    def __init__(self, status=200, erreur=None):
        self.requetes = []
        self.status, self.erreur = status, erreur

    def __call__(self, requete, timeout=None, context=None):
        self.requetes.append((requete, timeout, context))
        if self.erreur:
            raise self.erreur
        return FausseReponse(self.status)


class CourrielTest(unittest.TestCase):
    def setUp(self):
        FauxSMTP.instances = []

    def test_ssl_direct_sur_465_avec_contexte_verifie(self):
        canaux.envoyer_email(
            SECRETS_EMAIL_465, "Housekeeper, essai", "Bonjour Alex, essai.",
            smtp_ssl=FauxSMTP, smtp=None,
        )
        serveur = FauxSMTP.instances[0]
        self.assertEqual((serveur.hote, serveur.port), ("smtp.exemple.test", 465))
        self.assertIsInstance(serveur.context, ssl.SSLContext)
        self.assertEqual(serveur.context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(serveur.context.check_hostname)
        self.assertEqual(serveur.appels, ["login", "send"])

        message = serveur.messages[0]
        self.assertEqual(message["Subject"], "Housekeeper, essai")
        self.assertEqual(message["To"], "alex@exemple.test")
        self.assertEqual(message["From"], "agent@exemple.test")
        self.assertNotIn("MOTDEPASSE-TEST-9Zq", message.as_string())

    def test_starttls_sur_587_avant_l_identification(self):
        secrets = dict(SECRETS_EMAIL_465, HK_SMTP_PORT="587")
        canaux.envoyer_email(secrets, "Sujet", "Corps", smtp_ssl=None, smtp=FauxSMTP)
        serveur = FauxSMTP.instances[0]
        self.assertEqual(serveur.port, 587)
        self.assertEqual(serveur.appels, ["ehlo", "starttls", "ehlo", "login", "send"])
        self.assertEqual(serveur.contexte_starttls.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(serveur.contexte_starttls.check_hostname)

    def test_ports_non_chiffres_refuses(self):
        for port in ("25", "2525", "80", "abc"):
            with self.subTest(port=port):
                with self.assertRaises(canaux.ErreurCanal):
                    canaux.envoyer_email(
                        dict(SECRETS_EMAIL_465, HK_SMTP_PORT=port), "s", "c",
                        smtp_ssl=FauxSMTP, smtp=FauxSMTP,
                    )
        self.assertEqual(FauxSMTP.instances, [])

    def test_non_configure(self):
        with self.assertRaises(canaux.ErreurCanal):
            canaux.envoyer_email({}, "s", "c", smtp_ssl=FauxSMTP, smtp=FauxSMTP)


class HttpsTest(unittest.TestCase):
    def test_http_simple_refuse(self):
        for adresse in ("http://hc-ping.com/abc", "ftp://x/y", "hc-ping.com/abc", "https://"):
            with self.subTest(adresse=adresse):
                with self.assertRaises(canaux.ErreurCanal):
                    canaux.verifier_https(adresse)

    def test_relais_refuse_http_sans_rien_envoyer(self):
        ouvreur = Ouvreur()
        with self.assertRaises(canaux.ErreurCanal):
            canaux.signal_relais({"HK_RELAIS_URL": "http://hc-ping.com/abc"}, ouvrir=ouvreur)
        self.assertEqual(ouvreur.requetes, [])

    def test_relais_https_signal_de_vie_et_echec(self):
        ouvreur = Ouvreur()
        secrets = {"HK_RELAIS_URL": "https://hc-ping.example.test/abc-123"}
        canaux.signal_relais(secrets, ouvrir=ouvreur)
        canaux.signal_relais(secrets, echec=True, ouvrir=ouvreur)
        self.assertEqual(ouvreur.requetes[0][0].full_url, "https://hc-ping.example.test/abc-123")
        self.assertEqual(ouvreur.requetes[1][0].full_url, "https://hc-ping.example.test/abc-123/fail")
        self.assertIsInstance(ouvreur.requetes[0][2], ssl.SSLContext)

    def test_callmebot_en_https_avec_les_bons_parametres(self):
        ouvreur = Ouvreur()
        canaux.envoyer_autre_numero(SECRETS_CALLMEBOT, "Bonjour Alex, essai.", ouvrir=ouvreur)
        requete = ouvreur.requetes[0][0]
        analyse = urllib.parse.urlparse(requete.full_url)
        self.assertEqual(analyse.scheme, "https")
        self.assertEqual(analyse.hostname, "api.callmebot.com")
        parametres = urllib.parse.parse_qs(analyse.query)
        self.assertEqual(parametres["text"], ["Bonjour Alex, essai."])
        self.assertEqual(parametres["apikey"], ["CLE-CALLMEBOT-TEST"])
        self.assertTrue(canaux.URL_CALLMEBOT.startswith("https://"))

    def test_callmebot_reponse_en_erreur(self):
        with self.assertRaises(canaux.ErreurCanal):
            canaux.envoyer_autre_numero(SECRETS_CALLMEBOT, "x", ouvrir=Ouvreur(status=403))


class PosteTest(unittest.TestCase):
    def test_msg_exe_appele_avec_etoile_et_delai(self):
        appels = []

        def lanceur(arguments, **options):
            appels.append(arguments)

            class Resultat:
                returncode = 0
            return Resultat()

        canaux.afficher_poste("Bonjour Alex, essai.", lancer=lanceur, chemins=("/faux/msg.exe",),
                              secondes=600)
        self.assertEqual(appels[0][1:3], ["*", "/TIME:600"])
        self.assertEqual(appels[0][3], "Bonjour Alex, essai.")

    def test_msg_exe_en_echec(self):
        def lanceur(arguments, **options):
            class Resultat:
                returncode = 1
            return Resultat()

        with self.assertRaises(canaux.ErreurCanal):
            canaux.afficher_poste("x", lancer=lanceur, chemins=("/faux/msg.exe",))


class FacadeTest(unittest.TestCase):
    def test_sans_aucun_canal_distant_seul_le_poste_est_essaye(self):
        lances = []

        def lanceur(arguments, **options):
            lances.append(arguments)

            class Resultat:
                returncode = 0
            return Resultat()

        faux = canaux.Canaux({}, poste=True, injections={"lancer": lanceur})
        self.assertEqual(faux.distants_configures(), [])
        resultats = faux.envoyer("s", "c")  # le lanceur injecté remplace msg.exe
        self.assertEqual(resultats, {"email": "absent", "autre_numero": "absent", "poste": "ok"})
        self.assertEqual(len(lances), 1)

    def test_un_echec_ne_garde_que_la_classe_de_l_erreur(self):
        class SMTPCasse(FauxSMTP):
            def login(self, utilisateur, mot_de_passe):
                raise RuntimeError("mot de passe MOTDEPASSE-TEST-9Zq refusé")

        faux = canaux.Canaux(
            dict(SECRETS_EMAIL_465, **SECRETS_CALLMEBOT), poste=False,
            injections={"smtp_ssl": SMTPCasse, "ouvrir": Ouvreur()},
        )
        resultats = faux.envoyer("s", "c")
        self.assertEqual(resultats["email"], "echec")
        self.assertEqual(resultats["autre_numero"], "ok")
        self.assertEqual(faux.erreurs, {"email": "RuntimeError"})
        self.assertNotIn("MOTDEPASSE", str(faux.erreurs))

    def test_un_canal_deja_livre_n_est_pas_renvoye(self):
        FauxSMTP.instances = []
        ouvreur = Ouvreur()
        faux = canaux.Canaux(
            dict(SECRETS_EMAIL_465, **SECRETS_CALLMEBOT), poste=False,
            injections={"smtp_ssl": FauxSMTP, "ouvrir": ouvreur},
        )
        resultats = faux.envoyer("s", "c", ignorer={"email"})
        self.assertEqual(resultats["email"], "ok")
        self.assertEqual(FauxSMTP.instances, [])
        self.assertEqual(len(ouvreur.requetes), 1)

    def test_configures(self):
        actifs = canaux.configures(dict(SECRETS_EMAIL_465, HK_RELAIS_URL="https://x.test/a"), poste=True)
        self.assertEqual(actifs, {
            "email": True, "autre_numero": False, "relais": True, "poste": True,
        })

    def test_a_blanc_n_envoie_rien(self):
        blanc = canaux.CanauxBlanc(dict(SECRETS_EMAIL_465, **SECRETS_CALLMEBOT), poste=True)
        resultats = blanc.envoyer("s", "c")
        self.assertEqual(resultats, {"email": "a_blanc", "autre_numero": "a_blanc", "poste": "a_blanc"})
        self.assertEqual(blanc.signal_vie(), "absent")


if __name__ == "__main__":
    unittest.main()
