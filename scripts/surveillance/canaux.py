#!/usr/bin/env python3
"""
Surveillance Housekeeper : canaux d'alerte.

- email : courriel par smtplib, SSL direct (port 465) ou STARTTLS (port 587),
  contexte ssl.create_default_context() (certificat et nom de serveur vérifiés) ;
- autre_numero : message WhatsApp envoyé par CallMeBot (HTTPS) vers un numéro
  qui n'est pas celui de l'agent, pour qu'il arrive même si l'agent est bloqué ;
- relais : signal de vie vers une adresse HTTPS (type healthchecks.io), qui
  prévient d'elle-même si les signaux cessent, PC éteint compris. HTTP simple
  refusé (INV-16) ;
- poste : fenêtre Windows par msg.exe, via WSL, au mieux.

Les trois premiers sont facultatifs et se configurent dans
secrets/surveillance.env. Aucune valeur secrète n'apparaît dans une erreur :
seuls le nom du canal et la classe de l'erreur sont gardés.
"""

import smtplib
import ssl
import subprocess
import urllib.parse
import urllib.request
from email.message import EmailMessage
from pathlib import Path

URL_CALLMEBOT = "https://api.callmebot.com/whatsapp.php"
PORTS_SMTP = (465, 587)
DELAI = 20

CANAUX_DISTANTS = ("email", "autre_numero")
TOUS_CANAUX = ("email", "autre_numero", "relais", "poste")


class ErreurCanal(Exception):
    """Erreur d'un canal, message sans valeur secrète."""


# ----------------------------------------------------------------------
# Configuration
# ----------------------------------------------------------------------

def email_configure(secrets):
    return all(
        secrets.get(cle)
        for cle in (
            "HK_SMTP_HOTE", "HK_SMTP_PORT", "HK_SMTP_UTILISATEUR",
            "HK_SMTP_MOT_DE_PASSE", "HK_SMTP_DESTINATAIRE",
        )
    )


def autre_numero_configure(secrets):
    return bool(secrets.get("HK_CALLMEBOT_TELEPHONE") and secrets.get("HK_CALLMEBOT_CLE"))


def relais_configure(secrets):
    return bool(secrets.get("HK_RELAIS_URL"))


def configures(secrets, poste=True):
    return {
        "email": email_configure(secrets),
        "autre_numero": autre_numero_configure(secrets),
        "relais": relais_configure(secrets),
        "poste": bool(poste),
    }


def verifier_https(adresse):
    analyse = urllib.parse.urlparse(adresse)
    if analyse.scheme != "https" or not analyse.hostname:
        raise ErreurCanal("Adresse refusée, HTTPS obligatoire.")
    return analyse


# ----------------------------------------------------------------------
# Courriel
# ----------------------------------------------------------------------

def envoyer_email(secrets, sujet, corps, smtp_ssl=None, smtp=None, contexte=None):
    if not email_configure(secrets):
        raise ErreurCanal("Courriel non configuré.")

    try:
        port = int(secrets["HK_SMTP_PORT"])
    except ValueError:
        raise ErreurCanal("Port SMTP illisible.") from None

    if port not in PORTS_SMTP:
        raise ErreurCanal("Port SMTP refusé, 465 (SSL) ou 587 (STARTTLS) seulement.")

    smtp_ssl = smtp_ssl or smtplib.SMTP_SSL
    smtp = smtp or smtplib.SMTP
    contexte = contexte or ssl.create_default_context()

    utilisateur = secrets["HK_SMTP_UTILISATEUR"]
    message = EmailMessage()
    message["Subject"] = sujet
    message["From"] = secrets.get("HK_SMTP_EXPEDITEUR") or utilisateur
    message["To"] = secrets["HK_SMTP_DESTINATAIRE"]
    message.set_content(corps)

    hote = secrets["HK_SMTP_HOTE"]

    if port == 465:
        with smtp_ssl(hote, port, context=contexte, timeout=DELAI) as serveur:
            serveur.login(utilisateur, secrets["HK_SMTP_MOT_DE_PASSE"])
            serveur.send_message(message)
    else:
        with smtp(hote, port, timeout=DELAI) as serveur:
            serveur.ehlo()
            serveur.starttls(context=contexte)
            serveur.ehlo()
            serveur.login(utilisateur, secrets["HK_SMTP_MOT_DE_PASSE"])
            serveur.send_message(message)


# ----------------------------------------------------------------------
# Autre numéro (CallMeBot)
# ----------------------------------------------------------------------

def envoyer_autre_numero(secrets, texte, ouvrir=None, contexte=None):
    if not autre_numero_configure(secrets):
        raise ErreurCanal("Autre numéro non configuré.")

    ouvrir = ouvrir or urllib.request.urlopen
    contexte = contexte or ssl.create_default_context()

    verifier_https(URL_CALLMEBOT)
    adresse = URL_CALLMEBOT + "?" + urllib.parse.urlencode({
        "phone": secrets["HK_CALLMEBOT_TELEPHONE"],
        "text": texte,
        "apikey": secrets["HK_CALLMEBOT_CLE"],
    })

    requete = urllib.request.Request(adresse, method="GET")
    with ouvrir(requete, timeout=DELAI, context=contexte) as reponse:
        code = getattr(reponse, "status", None) or reponse.getcode()
        if not 200 <= int(code) < 300:
            raise ErreurCanal("Réponse refusée par le service.")


# ----------------------------------------------------------------------
# Relais : signal de vie
# ----------------------------------------------------------------------

def signal_relais(secrets, echec=False, ouvrir=None, contexte=None):
    if not relais_configure(secrets):
        raise ErreurCanal("Relais non configuré.")

    adresse = secrets["HK_RELAIS_URL"]
    verifier_https(adresse)

    if echec:
        adresse = adresse.rstrip("/") + "/fail"

    ouvrir = ouvrir or urllib.request.urlopen
    contexte = contexte or ssl.create_default_context()
    requete = urllib.request.Request(adresse, method="GET")

    with ouvrir(requete, timeout=DELAI, context=contexte) as reponse:
        code = getattr(reponse, "status", None) or reponse.getcode()
        if not 200 <= int(code) < 300:
            raise ErreurCanal("Réponse refusée par le relais.")


# ----------------------------------------------------------------------
# Fenêtre Windows (au mieux)
# ----------------------------------------------------------------------

CHEMINS_MSG = ("/mnt/c/Windows/System32/msg.exe",)


def afficher_poste(texte, lancer=None, chemins=CHEMINS_MSG, secondes=900):
    lancer = lancer or subprocess.run

    for chemin in chemins:
        if Path(chemin).exists() or lancer is not subprocess.run:
            resultat = lancer(
                [str(chemin), "*", f"/TIME:{int(secondes)}", texte[:250]],
                capture_output=True, timeout=15,
            )
            if resultat.returncode != 0:
                raise ErreurCanal("La fenêtre Windows n'a pas pu s'ouvrir.")
            return

    raise ErreurCanal("msg.exe introuvable.")


# ----------------------------------------------------------------------
# Façade utilisée par le moteur
# ----------------------------------------------------------------------

class Canaux:
    """Envoie un texte sur tous les canaux configurés.

    envoyer() rend {canal: "ok" | "echec" | "absent"} ; en cas d'échec, seule
    la classe de l'erreur est gardée à part (jamais son message)."""

    def __init__(self, secrets, poste=True, injections=None, secondes_poste=900):
        self.secrets = dict(secrets or {})
        self.poste = bool(poste)
        self.secondes_poste = secondes_poste
        self.injections = injections or {}
        self.erreurs = {}

    def configures(self):
        return configures(self.secrets, self.poste)

    def distants_configures(self):
        actifs = self.configures()
        return [canal for canal in CANAUX_DISTANTS if actifs[canal]]

    def envoyer(self, sujet, corps, ignorer=(), avec_poste=True):
        resultats = {}
        actifs = self.configures()
        self.erreurs = {}

        for canal in CANAUX_DISTANTS:
            if not actifs[canal]:
                resultats[canal] = "absent"
                continue
            if canal in ignorer:
                resultats[canal] = "ok"
                continue

            try:
                if canal == "email":
                    envoyer_email(
                        self.secrets, sujet, corps,
                        smtp_ssl=self.injections.get("smtp_ssl"),
                        smtp=self.injections.get("smtp"),
                        contexte=self.injections.get("contexte"),
                    )
                else:
                    envoyer_autre_numero(
                        self.secrets, corps,
                        ouvrir=self.injections.get("ouvrir"),
                        contexte=self.injections.get("contexte"),
                    )
                resultats[canal] = "ok"
            except Exception as exception:
                resultats[canal] = "echec"
                self.erreurs[canal] = type(exception).__name__

        if actifs["poste"] and avec_poste:
            try:
                afficher_poste(
                    corps, lancer=self.injections.get("lancer"),
                    secondes=self.secondes_poste,
                )
                resultats["poste"] = "ok"
            except Exception as exception:
                resultats["poste"] = "echec"
                self.erreurs["poste"] = type(exception).__name__

        return resultats

    def signal_vie(self, echec=False):
        if not relais_configure(self.secrets):
            return "absent"
        try:
            signal_relais(
                self.secrets, echec=echec,
                ouvrir=self.injections.get("ouvrir"),
                contexte=self.injections.get("contexte"),
            )
            return "ok"
        except Exception as exception:
            self.erreurs["relais"] = type(exception).__name__
            return "echec"


class CanauxBlanc:
    """Canaux pour un passage à blanc : rien n'est envoyé, rien n'est écrit."""

    def __init__(self, secrets=None, poste=True):
        self.secrets = dict(secrets or {})
        self.poste = bool(poste)
        self.erreurs = {}
        self.envois = []

    def configures(self):
        return configures(self.secrets, self.poste)

    def distants_configures(self):
        actifs = self.configures()
        return [canal for canal in CANAUX_DISTANTS if actifs[canal]]

    def envoyer(self, sujet, corps, ignorer=(), avec_poste=True):
        self.envois.append((sujet, corps))
        resultats = {}
        actifs = self.configures()
        for canal in CANAUX_DISTANTS:
            resultats[canal] = "a_blanc" if actifs[canal] else "absent"
        if actifs["poste"] and avec_poste:
            resultats["poste"] = "a_blanc"
        return resultats

    def signal_vie(self, echec=False):
        return "a_blanc" if relais_configure(self.secrets) else "absent"
