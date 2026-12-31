#!/usr/bin/env python3
"""Installe l'agent pour un nouveau foyer (E06 story 6.3).

Pose les questions, écrit les fichiers du foyer (config/, .env), crée une base neuve et la fait partir
directement sur le nouveau moteur de tours. Aucun fichier de code n'est modifié. Refuse de rien faire si une
base existe déjà.

    python3 scripts/installer_foyer.py
    python3 scripts/installer_foyer.py --a-blanc                    pose les questions, n'écrit rien
    python3 scripts/installer_foyer.py --reponses reponses.json     sans questions, pour rejouer une installation

Options : --racine (dossier du dépôt), --image (image déjà construite de l'agent, sinon elle est construite),
--sans-docker (le départ sur le nouveau moteur est laissé à faire, la commande est affichée).
"""

import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

PARIS = ZoneInfo("Europe/Paris")

MIN_MEMBRES = 2
MAX_MEMBRES = 6          # six tâches par grand ménage : un septième membre n'en aurait aucune
CYCLE_JOURS = 14

FICHIERS_REQUIS = (
    "config/members.json",
    "config/obligations.json",
    "config/regles-foyer.yaml",
    "regles/base.yaml",
    "schema/e06.sql",
    "engine/schema.sql",
    "engine/init_db.py",
    "engine/comms_admin.py",
    "engine/fonctions_admin.py",
    "app/tools/bascule.js",
)

BASE = "data/housekeeper.sqlite"

MOTIF_PRENOM = re.compile(r"[^\W\d_](?:[^\W\d_]|[ '\-](?=[^\W\d_])){0,29}")
MOTIF_NUMERO = re.compile(r"[1-9][0-9]{7,14}")
JOURS_SEMAINE = ("lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche")

AVERTISSEMENT = (
    "La connexion à WhatsApp passe par Baileys, une bibliothèque non officielle. WhatsApp peut bloquer le "
    "numéro utilisé. Prenez un numéro dédié à l'agent."
)

ECRIT_A_L_INSTALLATION = "Écrit à l'installation."


class Refus(Exception):
    pass


# ============================================================
# QUESTIONS
# ============================================================

class Questions:
    """Pose les questions au clavier, ou lit les réponses d'un fichier (aucune question alors)."""

    def __init__(self, reponses=None):
        self.reponses = reponses

    def dire(self, texte):
        print(texte, file=sys.stderr, flush=True)

    def demander(self, cle, texte, valider, defaut=None):
        """valider(réponse brute) rend la valeur retenue ou lève Refus."""

        if self.reponses is not None:
            if cle not in self.reponses:
                if defaut is None:
                    raise Refus(f"Réponse absente dans le fichier : {cle}.")
                return valider(defaut)
            return valider(self.reponses[cle])

        while True:
            print(f"{texte}{f' [{defaut}]' if defaut else ''} > ", end="", file=sys.stderr, flush=True)
            saisie = sys.stdin.readline()

            if not saisie:
                raise Refus("Saisie interrompue, rien n'a été modifié.")

            saisie = saisie.strip()

            try:
                return valider(saisie or defaut or "")
            except Refus as erreur:
                self.dire(str(erreur))


def valider_nombre(valeur):
    try:
        nombre = int(str(valeur).strip())
    except ValueError:
        raise Refus("Un nombre est attendu.")

    if nombre < MIN_MEMBRES:
        raise Refus(f"Il faut au moins {MIN_MEMBRES} personnes.")

    if nombre > MAX_MEMBRES:
        raise Refus(
            f"{MAX_MEMBRES} personnes au plus : un grand ménage a six tâches, une septième personne n'en aurait "
            "aucune."
        )

    return nombre


def valider_prenom(deja):
    def valider(valeur):
        nom = str(valeur).strip()

        if not MOTIF_PRENOM.fullmatch(nom):
            raise Refus("Prénom attendu, des lettres seulement (espace, tiret et apostrophe admis), 30 au plus.")

        if nom.casefold() in {autre.casefold() for autre in deja}:
            raise Refus("Ce prénom est déjà pris, ajoutez une initiale.")

        return nom

    return valider


def valider_numero(deja):
    def valider(valeur):
        numero = re.sub(r"[ .\-]", "", str(valeur).strip()).removeprefix("+")

        if numero.startswith("0"):
            raise Refus("Numéro au format international attendu, avec l'indicatif du pays (33... pour la France).")

        if not MOTIF_NUMERO.fullmatch(numero):
            raise Refus("Numéro invalide, 8 à 15 chiffres avec l'indicatif du pays.")

        if numero in deja:
            raise Refus("Ce numéro est déjà donné à une autre personne.")

        return numero

    return valider


def valider_choix(noms):
    def valider(valeur):
        for nom in noms:
            if str(valeur).strip().casefold() == nom.casefold():
                return nom

        raise Refus(f"Réponse attendue parmi : {', '.join(noms)}.")

    return valider


def valider_oui_non(valeur):
    texte = str(valeur).strip().casefold()

    if valeur is True or texte == "oui":
        return True

    if valeur is False or texte == "non":
        return False

    raise Refus("Répondez oui ou non.")


def valider_jour(minimum, dimanche=False):
    def valider(valeur):
        try:
            jour = date.fromisoformat(str(valeur).strip())
        except ValueError:
            raise Refus("Date attendue au format AAAA-MM-JJ.")

        if jour < minimum:
            raise Refus(f"La date ne peut pas précéder le {minimum.isoformat()}.")

        if dimanche and jour.weekday() != 6:
            raise Refus("Un dimanche est attendu, un grand ménage va du dimanche au samedi.")

        return jour

    return valider


def valider_jours_fixes(valeur):
    if valeur in (None, "", "non"):
        return []

    morceaux = valeur if isinstance(valeur, list) else re.split(r"[,;\s]+|\bet\b", str(valeur).casefold())
    jours = [m.strip().casefold() for m in morceaux if str(m).strip()]

    if any(j not in JOURS_SEMAINE for j in jours):
        raise Refus("Écrivez des jours de la semaine (par exemple mardi, vendredi), ou laissez vide.")

    return [j for j in JOURS_SEMAINE if j in jours]


def prochain_jour(jour, semaine):
    """Premier jour de la semaine voulu (0 lundi) à partir de `jour` compris."""

    return jour + timedelta(days=(semaine - jour.weekday()) % 7)


def interroger(questions, aujourdhui):
    questions.dire("Installation de l'agent ménager. Rien n'est écrit avant la fin des questions.")
    questions.dire(AVERTISSEMENT)

    donnes = questions.reponses.get("membres") if questions.reponses is not None else None

    if questions.reponses is not None:
        if not isinstance(donnes, list) or not all(isinstance(m, dict) for m in donnes):
            raise Refus("Réponse absente dans le fichier : membres (liste de {nom, numero}).")
        nombre = valider_nombre(len(donnes))
    else:
        nombre = questions.demander("nombre", "Combien de personnes partagent le ménage", valider_nombre)

    noms, numeros = [], []

    for rang in range(nombre):
        if donnes is not None:
            noms.append(valider_prenom(noms)(donnes[rang].get("nom", "")))
            numeros.append(valider_numero(numeros)(donnes[rang].get("numero", "")))
            continue

        noms.append(questions.demander("nom", f"Prénom de la personne {rang + 1}", valider_prenom(noms)))
        numeros.append(questions.demander(
            "numero", f"Numéro WhatsApp de {noms[-1]}, avec l'indicatif du pays", valider_numero(numeros)
        ))

    admin = questions.demander("administratrice", "Qui administre l'agent (un des prénoms)", valider_choix(noms))
    dedie = questions.demander(
        "numero_agent_dedie",
        "Le numéro de l'agent est-il un numéro à part, qui n'est le numéro personnel de personne (oui ou non)",
        valider_oui_non
    )

    if not dedie:
        questions.dire("Attention. " + AVERTISSEMENT + " Un blocage couperait le WhatsApp personnel de son titulaire.")
        confirme = questions.demander(
            "blocage_confirme", "Continuer avec un numéro personnel (oui ou non)", valider_oui_non
        )

        if not confirme:
            raise Refus("Installation arrêtée, rien n'a été modifié. Prenez un numéro dédié puis relancez.")

    questions.dire("Les tours du quotidien commencent dès le démarrage de l'agent.")
    premier = questions.demander(
        "premier_grand_menage", "Premier dimanche de grand ménage (AAAA-MM-JJ)",
        valider_jour(aujourdhui, dimanche=True), prochain_jour(aujourdhui, 6).isoformat()
    )
    jours_fixes = {
        tache: questions.demander(
            f"jours_fixes_{tache}", f"Jours fixes pour {libelle} (vide si aucun)", valider_jours_fixes, "non"
        )
        for tache, libelle in (("poubelles", "les poubelles"), ("lave_vaisselle", "le lave-vaisselle"))
    }
    depart = questions.demander(
        "donnees_au_depart", "Quand une personne quitte le foyer, ses données sont-elles effacées ou gardées",
        valider_choix(["effacées", "gardées"]), "effacées"
    )

    return {
        "noms": noms, "numeros": numeros, "admin": admin, "numero_agent_dedie": dedie,
        "debut": aujourdhui, "premier": premier, "jours_fixes": jours_fixes, "donnees_au_depart": depart
    }


# ============================================================
# FICHIERS DU FOYER
# ============================================================

def lire_json(chemin):
    try:
        return json.loads(chemin.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise Refus(f"Fichier illisible : {chemin.name}.")


def texte_json(document):
    return json.dumps(document, ensure_ascii=False, indent=2) + "\n"


def sans_histoire(valeur):
    """Les notes « _... » des fichiers d'exemple parlent d'un autre foyer : remplacées."""

    if isinstance(valeur, dict):
        return {
            cle: (ECRIT_A_L_INSTALLATION if cle.startswith("_") and cle != "_format" and isinstance(v, str)
                  else sans_histoire(v))
            for cle, v in valeur.items()
        }

    if isinstance(valeur, list):
        return [sans_histoire(v) for v in valeur]

    return valeur


def samedi_de_textiles(debut, premier):
    """Premier samedi à partir du début hors semaine de grand ménage (les textiles y vont avec la salle de bain)."""

    samedi = prochain_jour(debut, 5)

    while True:
        dimanche = samedi - timedelta(days=6)

        # La semaine de l'ancre (quatorze jours avant le premier) compte aussi, comme dans le moteur.
        if dimanche < premier - timedelta(days=CYCLE_JOURS) or (dimanche - premier).days % CYCLE_JOURS:
            return samedi

        samedi += timedelta(days=7)


def obligations_du_foyer(document, foyer):
    document = sans_histoire(document)
    debut, premier, chef = foyer["debut"], foyer["premier"], foyer["noms"][0]

    try:
        document["order"] = list(foyer["noms"])
        document["grand_menage"]["anchor"] = (premier - timedelta(days=CYCLE_JOURS)).isoformat()
        taches = document["obligations"]
        taches["shutters"]["anchor"] = {"day": debut.isoformat(), "member": chef}
        taches["vacuum_regular"]["cadence"]["start"] = debut.isoformat()
        taches["laundry"]["saturday_rotation"]["anchor"] = {
            "day": samedi_de_textiles(debut, premier).isoformat(), "member": chef
        }
        document["retard"]["since"] = debut.isoformat()
    except (KeyError, TypeError):
        raise Refus("config/obligations.json n'a pas la forme attendue.")

    return document


def section_messages(texte):
    """Bloc « messages » du fichier de règles du foyer, sans les jours de silence de ce foyer-là."""

    lignes = texte.splitlines()

    if "messages:" not in lignes:
        return []

    blocs, attente = [], []

    for ligne in lignes[lignes.index("messages:") + 1:]:
        if ligne and not ligne.startswith((" ", "#")):
            break

        if re.match(r"  #", ligne):
            attente.append(ligne)
        elif re.match(r"  [a-z_]+:\s*$", ligne):
            blocs.append((ligne.strip().rstrip(":"), attente + [ligne]))
            attente = []
        elif blocs and ligne.startswith("    "):
            blocs[-1][1].append(ligne)

    return [ligne for nom, bloc in blocs if nom != "silence" for ligne in bloc]


def regle(indentation, nom, valeur, depuis, pourquoi):
    marge = " " * indentation

    return [
        f"{marge}{nom}:",
        f"{marge}  valeur: {valeur}",
        f"{marge}  depuis: {depuis}",
        f"{marge}  pourquoi: {json.dumps(pourquoi, ensure_ascii=False)}"
    ]


def regles_du_foyer(texte_actuel, foyer, aujourdhui):
    """Seules les dates de départ diffèrent des règles de base ; les réglages des messages sont repris."""

    le, premier = aujourdhui.isoformat(), foyer["premier"]
    ancre = (premier - timedelta(days=CYCLE_JOURS)).isoformat()
    textiles = samedi_de_textiles(aujourdhui, premier).isoformat()

    lignes = [
        "# Règles propres à ce foyer (format regles-v1), écrites à l'installation.",
        "# Une règle absente d'ici prend sa valeur de regles/base.yaml. L'agent lit ce fichier, il ne l'écrit jamais.",
        "# Aucun prénom, aucun numéro, aucun ordre de membres et aucun interrupteur ici.",
        "",
        "format: regles-v1",
        "",
        "cycle:",
        *regle(2, "ancre", ancre, le, "Les grands ménages se comptent à partir de ce dimanche, le premier a lieu "
                                      "quatorze jours après."),
        "",
        "tours_quotidien:",
    ]

    for tache, depart in (("volets", le), ("textiles", textiles)):
        lignes.append(f"  {tache}:")
        lignes += regle(4, "ancre", depart, le, "Premier tour de la rotation, au premier membre de l'ordre.")

    for tache in ("poubelles", "lave_vaisselle"):
        lignes.append(f"  {tache}:")
        lignes += regle(4, "comptes_depuis", le, le, "Le décompte part du jour de l'installation.")

    messages = section_messages(texte_actuel)

    if messages:
        lignes += ["", "messages:", *messages]

    return "\n".join(lignes) + "\n"


def controler_prenoms(noms, textes):
    """Les règles refusent un prénom écrit dans leurs textes : le dire avant d'écrire quoi que ce soit."""

    valeurs = "\n".join(
        ligne for texte in textes for ligne in texte.splitlines() if not ligne.lstrip().startswith("#")
    )

    for nom in noms:
        if re.search(rf"(?<![^\W\d_]){re.escape(nom)}(?![^\W\d_])", valeurs, re.IGNORECASE):
            raise Refus(
                f"Le prénom « {nom} » est aussi un mot des règles, qui n'admettent aucun prénom. "
                "Ajoutez une initiale ou un surnom."
            )


def fichiers_du_foyer(racine, foyer, aujourdhui):
    """{chemin relatif: contenu} de tout ce que l'installation écrit dans config/."""

    config = racine / "config"
    fichiers = {}

    membres = sans_histoire(lire_json(config / "members.json"))
    membres["members"] = [
        {"id": rang, "name": nom, "active": True} for rang, nom in enumerate(foyer["noms"], 1)
    ]
    fichiers["config/members.json"] = texte_json(membres)
    fichiers["config/identities.local.json"] = texte_json({
        "_format": "Numéros au format international, chiffres seulement. Fichier privé, jamais publié.",
        "members": [{"name": n, "phone": p} for n, p in zip(foyer["noms"], foyer["numeros"])]
    })
    fichiers["config/obligations.json"] = texte_json(
        obligations_du_foyer(lire_json(config / "obligations.json"), foyer)
    )

    taches = json.loads(fichiers["config/obligations.json"])["obligations"]
    tours = [nom for nom, spec in taches.items() if spec.get("kind") == "turns"]
    fichiers["config/obligations_seed.json"] = texte_json({
        "_format": "obligations_seed_v1",
        "source": "Installation neuve, aucun historique",
        "events": [],
        "controle": {
            nom: {"faits": {m: 0 for m in foyer["noms"]}, "dernier": None, "prochain": foyer["noms"][0]}
            for nom in tours
        }
    })

    for nom in ("agreements.json", "decisions.json"):
        if (config / nom).is_file():
            document = lire_json(config / nom)

            if "admin_member" in document:
                document["admin_member"] = foyer["admin"]
                fichiers[f"config/{nom}"] = texte_json(document)

    if (config / "voice.json").is_file():
        voix = lire_json(config / "voice.json")

        if isinstance(voix.get("capture"), dict):
            voix["capture"]["enabled"] = False
            voix["capture"]["member_names"] = []

            if "capture_note" in voix:
                voix["capture_note"] = "Capture éteinte à l'installation. Voir docs/GUIDE-TESTS.md, section Messages vocaux."

            fichiers["config/voice.json"] = texte_json(voix)

    # Date de renouvellement de la clé Gemini : même durée que dans le fichier livré, comptée d'aujourd'hui.
    if (config / "gemini_key.json").is_file():
        cle = lire_json(config / "gemini_key.json")

        try:
            duree = date.fromisoformat(cle["renew_before"]) - date.fromisoformat(cle["recorded_on"])
        except (KeyError, TypeError, ValueError):
            duree = None

        if duree is not None:
            cle = sans_histoire(cle)
            cle["recorded_on"] = aujourdhui.isoformat()
            cle["renew_before"] = (aujourdhui + duree).isoformat()
            fichiers["config/gemini_key.json"] = texte_json(cle)

    actuel = (config / "regles-foyer.yaml").read_text(encoding="utf-8")
    fichiers["config/regles-foyer.yaml"] = regles_du_foyer(actuel, foyer, aujourdhui)
    controler_prenoms(foyer["noms"], [
        (racine / "regles/base.yaml").read_text(encoding="utf-8"), fichiers["config/regles-foyer.yaml"]
    ])

    return fichiers


def texte_env(foyer):
    jids = ",".join(f"{numero}@s.whatsapp.net" for numero in foyer["numeros"])

    return "\n".join([
        "# Écrit à l'installation. Droits 600. La clé Gemini va dans secrets/gemini_api_key, pas ici.",
        "TZ=Europe/Paris",
        f"HOST_UID={os.getuid()}",
        f"HOST_GID={os.getgid()}",
        "# Identifiant du groupe du foyer, affiché par : docker compose run --rm ai-agent node src/listGroups.js",
        "WHATSAPP_GROUP_ID=",
        f"GEMINI_AGENT_PRIVATE_JIDS={jids}",
        "HOUSEKEEPER_DELIVERY_MODE=off",
        "HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED=false",
        "HOUSEKEEPER_DELIVERY_GROUP_ENABLED=false",
        "SCHEDULER_APPLY=false",
        "OBSERVATION_ENABLED=false",
        "OBSERVATION_STORE_MESSAGES=false",
    ]) + "\n"


def ecrire(chemin, contenu, mode=None):
    """Écriture complète ou rien."""

    chemin.parent.mkdir(parents=True, exist_ok=True)
    temporaire = chemin.with_name(f".{chemin.name}.installation.tmp")
    descripteur = os.open(temporaire, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode or 0o644)

    with os.fdopen(descripteur, "w", encoding="utf-8") as sortie:
        sortie.write(contenu)

    if mode:
        os.chmod(temporaire, mode)

    os.replace(temporaire, chemin)


# ============================================================
# BASE ET DÉPART
# ============================================================

def refuser_si_base(racine):
    for suffixe in ("", "-wal", "-shm", "-journal"):
        if os.path.lexists(racine / (BASE + suffixe)):
            raise Refus(
                f"Une base existe déjà ({BASE}{suffixe}) : cette installation est pour un foyer neuf, rien n'a "
                "été modifié."
            )


def lancer(commande, racine, libelle):
    environnement = {k: v for k, v in os.environ.items() if k != "GEMINI_AGENT_PRIVATE_JIDS"}
    resultat = subprocess.run(
        commande, cwd=racine, env=environnement, capture_output=True, text=True, timeout=900
    )

    if resultat.returncode != 0:
        detail = (resultat.stderr or resultat.stdout).strip().splitlines()[-6:]
        raise Refus(f"Étape « {libelle} » en échec.\n" + "\n".join(detail))

    return resultat.stdout


def creer_base(racine, foyer, instant):
    base = racine / BASE
    base.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    python = sys.executable

    # Création exclusive : une base apparue entre-temps n'est jamais ouverte.
    os.close(os.open(base, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))

    db = sqlite3.connect(base)

    try:
        db.executescript((racine / "engine/schema.sql").read_text(encoding="utf-8"))

        with db:
            db.executemany(
                "INSERT INTO members (id, name, active) VALUES (?, ?, 1)",
                list(enumerate(foyer["noms"], 1))
            )
            db.executemany(
                "INSERT INTO hk_settings (name, value) VALUES (?, ?)",
                [("laundry_enabled", "false"), ("delivery_paused", "false")]
            )
    finally:
        db.close()

    lancer([python, "-B", "engine/init_db.py"], racine, "liste des tâches")
    lancer([python, "-B", "engine/fonctions_admin.py", "migrate", "--apply"], racine, "tables des fonctions")

    db = sqlite3.connect(base)

    try:
        db.executescript((racine / "schema/e06.sql").read_text(encoding="utf-8"))
        identifiant = db.execute("SELECT id FROM members WHERE name = ?", (foyer["admin"],)).fetchone()[0]

        with db:
            db.execute(
                "INSERT INTO fo_foyer (foyer_id, administratrice_id, etat, debut_le, donnees_au_depart, cree_le, "
                "mis_a_jour) VALUES (1, ?, 'installation', ?, ?, ?, ?)",
                (identifiant, foyer["premier"].isoformat(), foyer["donnees_au_depart"], instant, instant)
            )
    finally:
        db.close()

    # Numéros : par l'outil d'administration, essai à blanc puis application avec son jeton.
    commande = [python, "-B", "engine/comms_admin.py", "identity-import"]
    sortie = lancer(commande, racine, "numéros (essai)")

    try:
        jeton = json.loads(sortie)["confirm_token"]
    except (json.JSONDecodeError, KeyError, TypeError):
        raise Refus("Étape « numéros » : réponse inattendue de engine/comms_admin.py.")

    lancer(
        commande + ["--apply", "--confirm", jeton, "--reason", "installation",
                    "--operation-key", "installation-identites"],
        racine, "numéros"
    )


def commande_bascule(racine, image, jour):
    montages = [("data", "/app/data", ""), ("config", "/app/config", ":ro"), ("regles", "/app/regles", ":ro"),
                ("schema", "/app/schema", ":ro"), ("app/tools", "/app/tools", ":ro")]
    commande = [
        "docker", "run", "--rm", "--pull", "never", "--network", "none",
        "--name", f"housekeeper-installation-{os.getpid()}", "--user", f"{os.getuid()}:{os.getgid()}",
        "-e", "TZ=Europe/Paris", "-e", "HOUSEKEEPER_REGLES_DIR=/app/regles",
        "-e", "HOUSEKEEPER_REGLES_FOYER=/app/config/regles-foyer.yaml",
        "-e", "HOUSEKEEPER_OBLIGATIONS_FILE=/app/config/obligations.json",
    ]

    for source, cible, droits in montages:
        commande += ["-v", f"{racine / source}:{cible}{droits}"]

    # --vraie-base : la base neuve que l'installation vient de créer, rien ne tourne encore dessus.
    return commande + [
        "-w", "/app", image, "node", "tools/bascule.js", "appliquer", "--db", "/app/data/housekeeper.sqlite",
        "--ancien", "/app/data/installation-ancien.json", "--jour", jour.isoformat(), "--vraie-base"
    ]


def image_de_l_agent(racine):
    lancer(["docker", "compose", "build", "ai-agent"], racine, "construction de l'image")
    images = lancer(["docker", "compose", "config", "--images", "ai-agent"], racine, "nom de l'image").split()

    if not images:
        raise Refus("Étape « nom de l'image » : image introuvable.")

    return images[0]


# ============================================================
# INSTALLATION
# ============================================================

def installer(racine, foyer, fichiers, aujourdhui, *, image=None, sans_docker=False):
    instant = datetime.now(PARIS).isoformat(timespec="seconds")
    repere = datetime.now(PARIS).strftime("%Y%m%d-%H%M%S")
    donnees = racine / "data"
    avant = donnees / "avant-installation" / repere
    existants, neufs = [], []

    donnees.mkdir(mode=0o700, exist_ok=True)

    try:
        # Les fichiers remplacés sont gardés.
        for relatif, contenu in fichiers.items():
            chemin = racine / relatif

            if chemin.exists():
                (avant / relatif).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                shutil.copy2(chemin, avant / relatif)
                existants.append(relatif)
            else:
                neufs.append(relatif)

            ecrire(chemin, contenu, 0o600 if relatif.endswith("identities.local.json") else None)

        env_garde = (racine / ".env").exists()

        if not env_garde:
            ecrire(racine / ".env", texte_env(foyer), 0o600)
            neufs.append(".env")

        (racine / "secrets").mkdir(mode=0o700, exist_ok=True)
        ecrire(donnees / "installation.json", texte_json({
            "installee_le": instant,
            "administratrice": foyer["admin"],
            "premier_grand_menage": foyer["premier"].isoformat(),
            "numero_agent_dedie": foyer["numero_agent_dedie"],
            "jours_fixes": foyer["jours_fixes"],
            "jours_fixes_appliques": False
        }), 0o600)
        ecrire(donnees / "installation-ancien.json",
               texte_json({"membres": foyer["noms"], "cycles": [], "evenements": []}), 0o600)

        creer_base(racine, foyer, instant)

        bascule = None

        if not sans_docker:
            bascule = commande_bascule(racine, image or image_de_l_agent(racine), aujourdhui)
            lancer(bascule, racine, "départ sur le nouveau moteur")
    except BaseException:
        annuler(racine, avant, existants, neufs, repere)
        raise

    return {
        "env_garde": env_garde,
        "bascule_a_faire": commande_bascule(racine, image or "IMAGE_DE_L_AGENT", aujourdhui) if sans_docker else None,
        "avant": avant if existants else None
    }


def annuler(racine, avant, existants, neufs, repere):
    """Remet les fichiers remplacés ; la base incomplète et les fichiers neufs sont mis de côté, jamais effacés."""

    rebut = racine / "data" / "installation-echouee" / repere

    for relatif in existants:
        shutil.copy2(avant / relatif, racine / relatif)

    for relatif in neufs + [BASE + s for s in ("", "-wal", "-shm", "-journal")]:
        chemin = racine / relatif

        if os.path.lexists(chemin):
            (rebut / relatif).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.replace(chemin, rebut / relatif)


def suite(foyer, resultat, racine):
    lignes = [
        "Installation terminée.",
        f"{len(foyer['noms'])} personnes, premier grand ménage la semaine du {foyer['premier'].isoformat()}. Les tours "
        "du quotidien commencent dès le démarrage.",
    ]

    if any(foyer["jours_fixes"].values()):
        lignes.append(
            "Jours fixes notés dans data/installation.json. Ils ne sont pas encore pris en compte : le tour des "
            "poubelles et du lave-vaisselle revient à la personne qui en a fait le moins."
        )

    if resultat["env_garde"]:
        lignes.append(
            "Le fichier .env existait, il n'a pas été touché. Vérifiez GEMINI_AGENT_PRIVATE_JIDS et "
            "WHATSAPP_GROUP_ID."
        )

    lignes += ["", "Reste à faire, dans l'ordre."]
    etapes = []

    if resultat["bascule_a_faire"]:
        etapes.append("Faire partir la base sur le nouveau moteur (image de l'agent construite) :\n     "
                      + " ".join(resultat["bascule_a_faire"]))

    etapes += [
        "Écrire la clé Gemini dans secrets/gemini_api_key, puis chmod 600 secrets/gemini_api_key.",
        "Relier WhatsApp : docker compose run --rm ai-agent node src/listGroups.js, puis recopier l'identifiant "
        "du groupe dans WHATSAPP_GROUP_ID (.env).",
        "Démarrer : docker compose up -d --build, puis docker compose -f compose.scheduler.yaml up -d --build.",
        "Essayer avec HOUSEKEEPER_DELIVERY_MODE=simulate, puis passer à live avec SCHEDULER_APPLY=true.",
    ]
    lignes += [f"  {rang}. {etape}" for rang, etape in enumerate(etapes, 1)]
    lignes.append("Toutes les fonctions sont éteintes, voir docs/INSTALLATION.md.")

    return "\n".join(lignes)


def analyser(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--racine", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--reponses", type=Path, default=None)
    parser.add_argument("--image", default=None)
    parser.add_argument("--sans-docker", action="store_true")
    parser.add_argument("--a-blanc", action="store_true")
    parser.add_argument("--jour", type=date.fromisoformat, default=None, help="jour de l'installation (essais)")

    return parser.parse_args(argv)


def main(argv=None):
    args = analyser(argv)

    try:
        racine = args.racine.expanduser().resolve()
        refuser_si_base(racine)
        absents = [f for f in FICHIERS_REQUIS if not (racine / f).is_file()]

        if absents:
            raise Refus(f"Dépôt incomplet, fichiers absents : {', '.join(absents)}.")

        reponses = lire_json(args.reponses) if args.reponses else None
        questions = Questions(reponses)
        aujourdhui = args.jour or datetime.now(PARIS).date()
        foyer = interroger(questions, aujourdhui)
        fichiers = fichiers_du_foyer(racine, foyer, aujourdhui)

        if args.a_blanc:
            print("Essai à blanc, rien n'a été écrit. Seraient écrits : " + ", ".join(sorted(fichiers))
                  + f", .env (s'il est absent) et {BASE}.")
            return 0

        if reponses is None and not questions.demander("installer", "Installer maintenant (oui ou non)",
                                                       valider_oui_non):
            raise Refus("Installation arrêtée, rien n'a été modifié.")

        refuser_si_base(racine)
        resultat = installer(
            racine, foyer, fichiers, aujourdhui, image=args.image, sans_docker=args.sans_docker
        )
    except Refus as erreur:
        print(f"Refus : {erreur}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Refus : saisie interrompue.", file=sys.stderr)
        return 1

    print(suite(foyer, resultat, racine))

    return 0


if __name__ == "__main__":
    sys.exit(main())
