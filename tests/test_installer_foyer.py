"""Installation d'un foyer neuf (E06 story 6.3), toujours dans une copie temporaire du dépôt. Sans réseau ni Docker."""

import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import installer_foyer as installer  # noqa: E402

# La structure de base est livrée avec le dépôt public ; dans le dépôt privé elle vient de publication/.
SCHEMAS = [ROOT / "engine" / "schema.sql",
           ROOT / "publication" / "housekeeper-ai-agent" / "engine" / "schema.sql"]
SCHEMA_BASE = next((chemin for chemin in SCHEMAS if chemin.is_file()), None)

NOMS = ["Nadia", "Karim", "Chloé", "Dana"]
REPONSES = {
    "membres": [{"nom": nom, "numero": f"+33 6 00 00 00 0{rang}"} for rang, nom in enumerate(NOMS, 1)],
    "administratrice": "karim",
    "numero_agent_dedie": True,
    "premier_grand_menage": "2027-02-14",
    "jours_fixes_poubelles": "mardi, vendredi",
}
JOUR = "2027-01-20"


def copie_du_depot(dossier):
    racine = Path(dossier) / "depot"

    for nom in ("config", "regles", "schema", "engine", "scripts"):
        shutil.copytree(ROOT / nom, racine / nom,
                        ignore=shutil.ignore_patterns("__pycache__", "identities.local.json", "*.tmp"))

    (racine / "app" / "tools").mkdir(parents=True)
    shutil.copy2(ROOT / "app" / "tools" / "bascule.js", racine / "app" / "tools" / "bascule.js")

    if SCHEMA_BASE:
        shutil.copy2(SCHEMA_BASE, racine / "engine" / "schema.sql")

    return racine


def empreintes(racine):
    return {str(p.relative_to(racine)): p.read_bytes() for p in sorted(racine.rglob("*"))
            if p.is_file() and "__pycache__" not in p.parts}


@unittest.skipUnless(SCHEMA_BASE, "engine/schema.sql absent")
class Installation(unittest.TestCase):
    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.addCleanup(self.dossier.cleanup)
        self.racine = copie_du_depot(self.dossier.name)

    def lancer(self, reponses=REPONSES, *options):
        fichier = Path(self.dossier.name) / "reponses.json"
        fichier.write_text(json.dumps(reponses), encoding="utf-8")
        sortie, erreur = io.StringIO(), io.StringIO()

        with redirect_stdout(sortie), redirect_stderr(erreur):
            code = installer.main(["--racine", str(self.racine), "--reponses", str(fichier), "--jour", JOUR,
                                   *options])

        return code, sortie.getvalue(), erreur.getvalue()

    def refuse(self, motif, **changements):
        avant = empreintes(self.racine)
        code, _, erreur = self.lancer({**REPONSES, **changements}, "--sans-docker")

        self.assertEqual(code, 1, motif)
        self.assertIn(motif, erreur)
        self.assertEqual(empreintes(self.racine), avant)

    def test_installe_un_foyer_de_quatre(self):
        code, sortie, erreur = self.lancer(REPONSES, "--sans-docker")
        self.assertEqual(code, 0, erreur)
        config = self.racine / "config"
        lire = lambda nom: json.loads((config / nom).read_text(encoding="utf-8"))

        self.assertEqual([m["name"] for m in lire("members.json")["members"]], NOMS)
        self.assertEqual(lire("decisions.json")["admin_member"], "Karim")
        self.assertEqual(lire("agreements.json")["admin_member"], "Karim")
        obligations = lire("obligations.json")
        self.assertEqual(obligations["order"], NOMS)
        self.assertEqual(obligations["grand_menage"]["anchor"], "2027-01-31")
        self.assertEqual(obligations["obligations"]["shutters"]["anchor"], {"day": JOUR, "member": "Nadia"})
        self.assertEqual(obligations["obligations"]["laundry"]["saturday_rotation"]["anchor"]["day"], "2027-01-23")

        regles = (config / "regles-foyer.yaml").read_text(encoding="utf-8")
        self.assertIn("valeur: 2027-01-31", regles)
        self.assertIn("aspirateur_relances_week_end:", regles)
        self.assertNotIn("silence:", regles)
        self.assertNotIn("2026-12-31", regles)

        ecrits = "".join((config / nom).read_text(encoding="utf-8") for nom in (
            "members.json", "obligations.json", "obligations_seed.json", "regles-foyer.yaml", "voice.json"))

        for ancien in ("Alex", "Bruno", "Chris"):
            self.assertNotIn(ancien, ecrits)

        base = self.racine / "data" / "housekeeper.sqlite"
        self.assertEqual(os.stat(base).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(config / "identities.local.json").st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(self.racine / ".env").st_mode & 0o777, 0o600)
        db = sqlite3.connect(base)
        self.addCleanup(db.close)
        self.assertEqual([r[0] for r in db.execute("SELECT name FROM members ORDER BY id")], NOMS)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM members WHERE whatsapp_id IS NOT NULL").fetchone()[0], 4)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0], 11)
        self.assertEqual(db.execute("SELECT administratrice_id, etat, debut_le, donnees_au_depart FROM fo_foyer")
                         .fetchone(), (2, "installation", "2027-02-14", "effacées"))
        self.assertEqual(db.execute("SELECT COUNT(*) FROM sw_fonctions WHERE allumee = 1").fetchone()[0], 0)

        # Aucun numéro dans ce qui s'affiche, la marche à suivre nomme l'étape laissée à faire.
        for numero in ("33600000001", "6 00 00 00"):
            self.assertNotIn(numero, sortie + erreur)

        self.assertIn("tools/bascule.js appliquer", sortie)
        self.assertIn("Jours fixes notés", sortie)
        choix = json.loads((self.racine / "data" / "installation.json").read_text(encoding="utf-8"))
        self.assertEqual(choix["jours_fixes"], {"poubelles": ["mardi", "vendredi"], "lave_vaisselle": []})
        self.assertFalse(choix["jours_fixes_appliques"])

        # Les fichiers d'avant sont gardés ; une seconde installation est refusée sans rien changer.
        self.assertTrue(list((self.racine / "data" / "avant-installation").rglob("members.json")))
        avant = empreintes(self.racine)
        code, _, erreur = self.lancer(REPONSES, "--sans-docker")
        self.assertEqual(code, 1)
        self.assertIn("Une base existe déjà", erreur)
        self.assertEqual(empreintes(self.racine), avant)

    def test_base_existante_refus_avant_toute_question(self):
        (self.racine / "data").mkdir()
        (self.racine / "data" / "housekeeper.sqlite-wal").write_bytes(b"")
        self.refuse("Une base existe déjà")

    def test_refus_sans_rien_ecrire(self):
        membres = REPONSES["membres"]
        sept = [{"nom": f"M{lettre}", "numero": f"3360000001{rang}"} for rang, lettre in enumerate("abcdefg")]

        self.refuse("6 personnes au plus", membres=sept)
        self.refuse("au moins 2 personnes", membres=membres[:1])
        self.refuse("déjà pris", membres=[membres[0], {**membres[1], "nom": "NADIA"}])
        self.refuse("déjà donné", membres=[membres[0], {**membres[1], "numero": membres[0]["numero"]}])
        self.refuse("indicatif du pays", membres=[{**membres[0], "numero": "0600000000"}, membres[1]])
        self.refuse("Réponse attendue parmi", administratrice="Zoé")
        self.refuse("Un dimanche est attendu", premier_grand_menage="2027-02-13")
        self.refuse("ne peut pas précéder", premier_grand_menage="2027-01-17")
        self.refuse("aussi un mot des règles", membres=[{**membres[0], "nom": "Dimanche"}, membres[1]],
                    administratrice="Dimanche")

    def test_numero_personnel_a_confirmer(self):
        avant = empreintes(self.racine)
        code, _, erreur = self.lancer({**REPONSES, "numero_agent_dedie": False}, "--sans-docker")
        self.assertEqual(code, 1)
        self.assertIn("blocage_confirme", erreur)
        code, _, erreur = self.lancer({**REPONSES, "numero_agent_dedie": False, "blocage_confirme": False},
                                      "--sans-docker")
        self.assertEqual(code, 1)
        self.assertIn("WhatsApp peut bloquer", erreur)
        self.assertEqual(empreintes(self.racine), avant)
        code, _, erreur = self.lancer({**REPONSES, "numero_agent_dedie": False, "blocage_confirme": True},
                                      "--sans-docker")
        self.assertEqual(code, 0, erreur)

    def test_a_blanc_n_ecrit_rien(self):
        avant = empreintes(self.racine)
        code, sortie, erreur = self.lancer(REPONSES, "--a-blanc")
        self.assertEqual(code, 0, erreur)
        self.assertIn("rien n'a été écrit", sortie)
        self.assertEqual(empreintes(self.racine), avant)

    def test_echec_en_cours_de_route_remet_tout_en_place(self):
        (self.racine / "engine" / "comms_admin.py").write_text("raise SystemExit('panne')\n", encoding="utf-8")
        avant = empreintes(self.racine)
        code, _, erreur = self.lancer(REPONSES, "--sans-docker")

        self.assertEqual(code, 1)
        self.assertIn("panne", erreur)
        apres = {nom: contenu for nom, contenu in empreintes(self.racine).items() if not nom.startswith("data/")}
        self.assertEqual(apres, avant)
        self.assertFalse((self.racine / "data" / "housekeeper.sqlite").exists())
        self.assertTrue(list((self.racine / "data" / "installation-echouee").rglob("housekeeper.sqlite")))

        # La panne réparée, l'installation peut être relancée.
        shutil.copy2(ROOT / "engine" / "comms_admin.py", self.racine / "engine" / "comms_admin.py")
        code, _, erreur = self.lancer(REPONSES, "--sans-docker")
        self.assertEqual(code, 0, erreur)


class Calculs(unittest.TestCase):
    def test_le_samedi_de_textiles_evite_la_semaine_de_grand_menage(self):
        premier = date(2027, 2, 14)

        self.assertEqual(installer.samedi_de_textiles(date(2027, 1, 20), premier), date(2027, 1, 23))
        # La semaine du 31 janvier est celle de l'ancre, les textiles passent à la suivante.
        self.assertEqual(installer.samedi_de_textiles(date(2027, 2, 3), premier), date(2027, 2, 13))
        self.assertEqual(installer.samedi_de_textiles(date(2027, 2, 14), premier), date(2027, 2, 27))

    def test_le_nombre_de_personnes_est_borne(self):
        self.assertEqual(installer.valider_nombre("6"), 6)

        for valeur in ("1", "7", "quatre"):
            with self.assertRaises(installer.Refus):
                installer.valider_nombre(valeur)


if __name__ == "__main__":
    unittest.main()
