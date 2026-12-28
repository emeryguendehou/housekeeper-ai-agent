#!/usr/bin/env python3
"""
Housekeeper — E02 story 2.6, un seul message par personne et par moment,
côté moteur Python (préparation) et contrôle en lecture seule.

Le regroupement est fait par le transport (app/src/regroupement.js). Côté Python
trois choses sont à prouver :
- la répartition du dimanche (E02-REQ-12) : le message privé d'un membre ne
  contient que ses tâches et le prénom d'aucun autre, avec ou sans la fonction
  regroupement allumée (la préparation n'est pas touchée) ;
- la préparation ne change pas d'un octet avec la fonction regroupement
  allumée, éteinte ou sans ligne, et rejouée deux fois (idempotence) ;
- le contrôle scripts/hk_controle_regroupement.py : lecture seule, détecte un
  message_id partagé par deux destinataires, deux messages regroupés au même
  moment, une ligne regroupable expirée depuis l'allumage.

Bases temporaires, membres fictifs. Aucun envoi WhatsApp, aucune lecture de la
vraie base.
    python3 -B -m unittest discover -s tests -p 'test_e02_regroupement.py' -v
"""

import hashlib
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.dont_write_bytecode = True

from test_e02_fetes import DecembreBase, nm  # noqa: E402
from test_production_prepare import ROOT  # noqa: E402

SCRIPT = ROOT / "scripts" / "hk_controle_regroupement.py"
NOMS = ("Alex", "Bruno", "Chris")


class RegroupementPreparation(DecembreBase):
    """Cycle du 27/12 : la préparation du dimanche, avec et sans fonction."""

    def test_repartition_privee_ne_contient_que_les_taches_du_membre(self):
        self.jour("2026-12-27", envoyer=False)

        privees = self.rows(
            "SELECT member_id, body FROM nm_delivery"
            " WHERE kind = 'cleaning_assignment' ORDER BY member_id"
        )

        self.assertEqual(len(privees), 3)

        prenoms = {
            row["id"]: row["name"]
            for row in self.rows("SELECT id, name FROM members")
        }
        taches = {
            "Alex": ("salle de bain", "toilettes"),
            "Bruno": ("cuisine", "aspirateur"),
            "Chris": ("salon", "serpillière"),
        }

        for ligne in privees:
            proprietaire = prenoms[ligne["member_id"]]
            texte = ligne["body"].lower()

            for autre in NOMS:
                if autre != proprietaire:
                    self.assertNotIn(autre.lower(), texte, f"{proprietaire} lit {autre}")

            for autre_membre, mots in taches.items():
                if autre_membre == proprietaire:
                    self.assertTrue(any(mot in texte for mot in mots), proprietaire)

    def test_annonce_du_groupe_liste_tout_le_monde_et_reste_au_groupe(self):
        self.jour("2026-12-27", envoyer=False)

        annonce = self.rows(
            "SELECT audience, member_id FROM nm_delivery"
            " WHERE kind = 'cleaning_announcement'"
        )

        self.assertEqual(len(annonce), 1)
        self.assertEqual(annonce[0]["audience"], "group")
        self.assertIsNone(annonce[0]["member_id"])

    def _poser(self, regroupement):
        """Fonction regroupement : None (ni table ni ligne), « sans » (table des
        fonctions sans la ligne), 0 (éteinte) ou 1 (allumée)."""

        if regroupement is None:
            return

        self.fonctions_et_regles(False)

        if regroupement == "sans":
            return

        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT OR REPLACE INTO sw_fonctions (nom, allumee, cle_operation,"
            " mis_a_jour) VALUES ('regroupement', ?, 'test', 'x')",
            (regroupement,),
        )
        conn.commit()
        conn.close()

    def test_preparation_identique_avec_ou_sans_la_fonction_et_rejouee(self):
        # La préparation ne lit pas la fonction : mêmes lignes, mêmes textes,
        # mêmes journaux, fonction sans ligne, éteinte ou allumée ; et un second
        # passage de chaque jour ne change rien (idempotence).
        depart = Path(self.config_dir.name) / "depart.sqlite"
        shutil.copy(self.db, depart)
        jours = ("2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30")
        etats = {}

        for regroupement in (None, "sans", 0, 1):
            shutil.copy(depart, self.db)
            self._poser(regroupement)

            for jour in jours:
                self.jour(jour)

            premier = self.resume()

            for jour in jours:
                self.assertIsNotNone(nm.prepare_production(self.db, date.fromisoformat(jour), True))

            self.assertEqual(self.resume(), premier, f"idempotence, regroupement {regroupement}")
            etats[regroupement] = premier

        for regroupement in ("sans", 0, 1):
            self.assertEqual(etats[None], etats[regroupement], str(regroupement))


def base_de_controle():
    """Base minimale du contrôle : tables livraisons et fonctions."""

    dossier = tempfile.mkdtemp()
    chemin = Path(dossier) / "controle.sqlite"
    conn = sqlite3.connect(chemin)
    conn.executescript("""
        CREATE TABLE nm_delivery (delivery_key TEXT PRIMARY KEY, kind TEXT, audience TEXT,
            member_id INTEGER, delivery_day TEXT, status TEXT, status_reason TEXT,
            message_id TEXT, sent_at TEXT, updated_at TEXT);
        CREATE TABLE ob_delivery (delivery_key TEXT PRIMARY KEY, obligation TEXT, kind TEXT,
            audience TEXT, member_id INTEGER, delivery_day TEXT, status TEXT,
            status_reason TEXT, message_id TEXT, sent_at TEXT, updated_at TEXT);
        CREATE TABLE sw_fonctions (nom TEXT PRIMARY KEY, foyer_id INTEGER, allumee INTEGER,
            cle_operation TEXT, mis_a_jour TEXT);
    """)
    conn.commit()
    conn.close()

    return chemin


def ajouter(chemin, table, cle, kind, membre, message_id, jour="2026-12-16",
            envoye="2026-12-16T17:00:00.000Z", statut="sent", raison=None,
            maj="2026-12-16T17:00:00.000Z"):
    conn = sqlite3.connect(chemin)

    if table == "nm_delivery":
        conn.execute(
            "INSERT INTO nm_delivery VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (cle, kind, "member" if membre else "group", membre, jour, statut,
             raison, message_id, envoye, maj),
        )
    else:
        conn.execute(
            "INSERT INTO ob_delivery VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (cle, kind, "member" if membre else "group", membre, jour, statut,
             raison, message_id, envoye, maj),
        )

    conn.commit()
    conn.close()


def lancer(chemin, *args):
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT), "--db", str(chemin), "--format", "json", *args],
        capture_output=True, text=True, check=False,
    )


class ControleRegroupement(unittest.TestCase):

    def setUp(self):
        self.db = base_de_controle()

    def empreinte(self):
        return hashlib.sha256(Path(self.db).read_bytes()).hexdigest()

    def test_base_vide_ou_sans_regroupe_est_conforme(self):
        avant = self.empreinte()
        sortie = lancer(self.db)

        self.assertEqual(sortie.returncode, 0, sortie.stderr)
        donnees = json.loads(sortie.stdout)
        self.assertTrue(donnees["conforme"])
        self.assertEqual(donnees["messages_regroupes"], 0)
        self.assertIsNone(donnees["fonction_allumee"])
        self.assertEqual(self.empreinte(), avant, "lecture seule")

    def test_un_message_regroupe_normal_est_compte(self):
        ajouter(self.db, "nm_delivery", "prod:remind:1", "cleaning_reminder", 3, "M1")
        ajouter(self.db, "ob_delivery", "ob:eve:1", "calendar_reminder", 3, "M1")
        sortie = lancer(self.db)

        self.assertEqual(sortie.returncode, 0)
        donnees = json.loads(sortie.stdout)
        self.assertEqual(donnees["messages_regroupes"], 1)
        self.assertEqual(donnees["lignes_regroupees"], 2)
        self.assertTrue(donnees["conforme"])

    def test_message_id_partage_entre_deux_destinataires(self):
        ajouter(self.db, "nm_delivery", "prod:remind:1", "cleaning_reminder", 3, "M1")
        ajouter(self.db, "ob_delivery", "ob:eve:1", "calendar_reminder", 2, "M1")
        sortie = lancer(self.db)

        self.assertEqual(sortie.returncode, 1)
        donnees = json.loads(sortie.stdout)
        self.assertEqual(len(donnees["message_id_partage_entre_destinataires"]), 1)
        self.assertFalse(donnees["conforme"])

    def test_deux_messages_regroupes_au_meme_moment(self):
        for numero, message in enumerate(("M1", "M2")):
            ajouter(self.db, "nm_delivery", f"prod:remind:{numero}", "cleaning_reminder", 3, message)
            ajouter(self.db, "ob_delivery", f"ob:eve:{numero}", "calendar_reminder", 3, message)

        sortie = lancer(self.db)

        self.assertEqual(sortie.returncode, 1)
        donnees = json.loads(sortie.stdout)
        self.assertEqual(len(donnees["plusieurs_messages_regroupes_au_meme_moment"]), 1)

    def test_deux_messages_regroupes_a_deux_moments_sont_normaux(self):
        # Matin (10 h) et soir (18 h) : deux moments, deux messages possibles.
        ajouter(self.db, "nm_delivery", "prod:a:0", "cleaning_assignment", 3, "M1",
                envoye="2026-12-16T09:05:00.000Z")
        ajouter(self.db, "ob_delivery", "ob:a:0", "initiative", 3, "M1",
                envoye="2026-12-16T09:05:00.000Z")
        ajouter(self.db, "nm_delivery", "prod:b:0", "cleaning_reminder", 3, "M2",
                envoye="2026-12-16T17:05:00.000Z")
        ajouter(self.db, "ob_delivery", "ob:b:0", "calendar_reminder", 3, "M2",
                envoye="2026-12-16T17:05:00.000Z")

        self.assertEqual(lancer(self.db).returncode, 0)

    def test_ligne_expiree_depuis_l_allumage(self):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO sw_fonctions VALUES ('regroupement', 1, 1, 'test', '2026-12-16T08:00:00.000Z')"
        )
        conn.commit()
        conn.close()

        # Avant l'allumage : pas compté. Après : écart.
        ajouter(self.db, "ob_delivery", "ob:old", "calendar_reminder", 3, None, statut="expired",
                raison="day_passed", maj="2026-12-15T23:00:00.000Z", envoye=None)

        self.assertEqual(lancer(self.db).returncode, 0)

        ajouter(self.db, "ob_delivery", "ob:new", "calendar_reminder", 3, None, statut="expired",
                raison="day_passed", maj="2026-12-17T00:10:00.000Z", envoye=None)

        sortie = lancer(self.db)

        self.assertEqual(sortie.returncode, 1)
        donnees = json.loads(sortie.stdout)
        self.assertTrue(donnees["fonction_allumee"])
        self.assertEqual(len(donnees["lignes_expirees_depuis_l_allumage"]), 1)

    def test_fonction_eteinte_une_ligne_expiree_n_est_pas_un_ecart(self):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO sw_fonctions VALUES ('regroupement', 1, 0, 'test', '2026-12-16T08:00:00.000Z')"
        )
        conn.commit()
        conn.close()
        ajouter(self.db, "ob_delivery", "ob:new", "calendar_reminder", 3, None, statut="expired",
                raison="day_passed", maj="2026-12-17T00:10:00.000Z", envoye=None)

        self.assertEqual(lancer(self.db).returncode, 0)

    def test_base_introuvable_et_sortie_texte(self):
        sortie = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--db", str(Path(self.db).parent / "absente.sqlite")],
            capture_output=True, text=True, check=False,
        )

        self.assertEqual(sortie.returncode, 2)

        texte = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--db", str(self.db)],
            capture_output=True, text=True, check=False,
        )

        self.assertEqual(texte.returncode, 0)
        self.assertIn("Fonction regroupement", texte.stdout)
        self.assertIn("Conforme.", texte.stdout)


if __name__ == "__main__":
    unittest.main()
