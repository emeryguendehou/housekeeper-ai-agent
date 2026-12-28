#!/usr/bin/env python3
"""
Housekeeper — tests de scripts/hk_messages_semaine.py (E02, story 2.1).

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest tests.test_messages_semaine -v

Toutes les bases sont créées par le test dans un dossier temporaire, avec les
tables de production utilisées par le relevé (même définition). Aucune base
réelle n'est ouverte, aucun envoi WhatsApp.

Ce que le test prouve :
- une semaine avec privé, groupe, réponses et relances d'aspirateur : le privé
  est compté par personne, le groupe à part, les réponses et les relances
  d'aspirateur du jour sont exclues ;
- un envoi portant deux sujets (même message_id) compte pour 1 ;
- un message ambigu, réservé ou prévu n'est jamais compté ;
- le relevé ne change pas la base (empreinte du fichier et du WAL ; seul l index -shm, rafraîchi par tout lecteur d une base WAL, peut bouger) et
  refuse d'écrire (connexion en lecture seule) ;
- la sortie ne contient ni numéro, ni identifiant WhatsApp, ni texte ;
- semaine du lundi ou du dimanche, heure de Paris à minuit, semaines vides,
  --anonyme, --compter-aspirateur, base absente.
"""

import hashlib
import io
import json
import re
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import hk_messages_semaine as hk_ms  # noqa: E402

SCHEMA = """
CREATE TABLE members (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    whatsapp_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)));
CREATE TABLE nm_delivery (
    delivery_key TEXT PRIMARY KEY CHECK(delivery_key LIKE 'prod:%'),
    kind TEXT NOT NULL CHECK(kind IN ('introduction', 'cleaning_announcement',
        'cleaning_assignment', 'cleaning_reminder', 'attestation_notice',
        'verification_followup')),
    audience TEXT NOT NULL CHECK(audience IN ('group', 'member')),
    member_id INTEGER REFERENCES members(id),
    cycle_sunday TEXT, delivery_day TEXT NOT NULL, task_ids TEXT NOT NULL,
    fingerprint TEXT NOT NULL, body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1500),
    preference_applies INTEGER NOT NULL CHECK(preference_applies IN (0, 1)),
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN
        ('planned', 'reserved', 'sent', 'ambiguous', 'skipped', 'expired')),
    status_reason TEXT, message_id TEXT, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, reserved_at TEXT, sent_at TEXT);
CREATE TABLE ob_delivery (
    delivery_key TEXT PRIMARY KEY CHECK(delivery_key LIKE 'ob:%'),
    obligation TEXT NOT NULL, kind TEXT NOT NULL,
    audience TEXT NOT NULL CHECK(audience IN ('group','member')),
    member_id INTEGER REFERENCES members(id),
    delivery_day TEXT NOT NULL, not_before TEXT NOT NULL DEFAULT '10:00',
    state_ref TEXT NOT NULL, body TEXT NOT NULL, preference_scope TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL CHECK(created_by IN ('scheduler','agent','admin')),
    status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN
        ('planned','reserved','sent','ambiguous','skipped','expired')),
    status_reason TEXT, message_id TEXT, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, reserved_at TEXT, sent_at TEXT);
CREATE TABLE hk_done_announce_batch (
    id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_day TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('reserved','sent','ambiguous')),
    reason TEXT, body TEXT NOT NULL, message_id TEXT NOT NULL,
    reserved_at TEXT NOT NULL, sent_at TEXT, updated_at TEXT NOT NULL);
CREATE TABLE hk_digest (
    delivery_day TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK(status IN ('reserved','sent','ambiguous')),
    reason TEXT, body TEXT NOT NULL, message_id TEXT NOT NULL,
    reserved_at TEXT NOT NULL, sent_at TEXT, updated_at TEXT NOT NULL);
CREATE TABLE wa_sortie (
    cle TEXT PRIMARY KEY, foyer_id INTEGER NOT NULL DEFAULT 1, chat TEXT NOT NULL,
    contenu_json TEXT, cree_le TEXT NOT NULL,
    etat TEXT NOT NULL CHECK (etat IN ('prévu', 'en cours', 'envoyé', 'ambigu', 'expiré')),
    message_id TEXT);
"""

# Valeurs factices, reconnaissables dans la sortie si elles fuyaient.
NUMERO = "33611223344@s.whatsapp.net"
GROUPE_JID = "120363999888777666@g.us"
TEXTE = "Texte-secret-du-message"


def empreinte(chemin):
    """Empreinte du fichier de base et de son WAL.

    Le fichier -shm n'en fait pas partie : c'est l'index en mémoire partagée,
    que tout lecteur d'une base WAL rafraîchit (aucune donnée n'y est écrite).
    """
    digest = hashlib.sha256()
    for suffixe in ("", "-wal"):
        fichier = Path(str(chemin) + suffixe)
        if fichier.exists():
            digest.update(suffixe.encode())
            digest.update(fichier.read_bytes())
    return digest.hexdigest()


class Base:
    """Petite base de test : trois membres, ajout de lignes d'envoi."""

    def __init__(self, dossier, wal=False):
        self.chemin = Path(dossier) / "test.sqlite"
        self.db = sqlite3.connect(self.chemin)
        if wal:
            self.db.execute("PRAGMA journal_mode = WAL")
        self.db.executescript(SCHEMA)
        self.db.executemany(
            "INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)",
            [(1, "Alice", NUMERO), (2, "Bruno", "33600000002@s.whatsapp.net"),
             (3, "Chloé", "33600000003@s.whatsapp.net")],
        )
        self.n = 0

    def nm(self, kind, member, sent_at, status="sent", message_id=None, day="2026-12-14"):
        self.n += 1
        audience = "group" if member is None else "member"
        self.db.execute(
            """INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,
               cycle_sunday, delivery_day, task_ids, fingerprint, body,
               preference_applies, status, message_id, created_at, updated_at, sent_at)
               VALUES (?, ?, ?, ?, '2026-12-13', ?, '[]', 'f', ?, ?, ?, ?, ?, ?, ?)""",
            (f"prod:test:{self.n}", kind, audience, member, day, TEXTE,
             1 if kind == "cleaning_reminder" else 0, status, message_id,
             sent_at or "2026-12-01T00:00:00Z", sent_at or "2026-12-01T00:00:00Z",
             sent_at if status == "sent" else None),
        )
        self.db.commit()

    def ob(self, obligation, kind, member, sent_at, day, status="sent",
           message_id=None, created_by="scheduler"):
        self.n += 1
        audience = "group" if member is None else "member"
        self.db.execute(
            """INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,
               member_id, delivery_day, state_ref, body, created_by, status,
               message_id, created_at, updated_at, sent_at)
               VALUES (?, ?, ?, ?, ?, ?, 'x', ?, ?, ?, ?, ?, ?, ?)""",
            (f"ob:test:{self.n}", obligation, kind, audience, member, day, TEXTE,
             created_by, status, message_id, "2026-12-01T00:00:00Z",
             "2026-12-01T00:00:00Z", sent_at if status == "sent" else None),
        )
        self.db.commit()

    def reponse(self, cree_le, etat="envoyé", prefixe="reply"):
        self.n += 1
        self.db.execute(
            "INSERT INTO wa_sortie (cle, chat, contenu_json, cree_le, etat) VALUES (?, ?, ?, ?, ?)",
            (f"{prefixe}:{self.n}", NUMERO, None, cree_le, etat),
        )
        self.db.commit()

    def lot(self, sent_at, message_id, etat="sent"):
        self.db.execute(
            """INSERT INTO hk_done_announce_batch (delivery_day, status, body,
               message_id, reserved_at, sent_at, updated_at) VALUES ('2026-12-15', ?, ?, ?, ?, ?, ?)""",
            (etat, TEXTE, message_id, sent_at, sent_at if etat == "sent" else None, sent_at),
        )
        self.db.commit()

    def bilan(self, jour, sent_at, message_id):
        self.db.execute(
            """INSERT INTO hk_digest (delivery_day, status, body, message_id,
               reserved_at, sent_at, updated_at) VALUES (?, 'sent', ?, ?, ?, ?, ?)""",
            (jour, TEXTE, message_id, sent_at, sent_at, sent_at),
        )
        self.db.commit()

    def fermer(self):
        self.db.close()


def lancer(*args):
    sortie, erreur = io.StringIO(), io.StringIO()
    with redirect_stdout(sortie), redirect_stderr(erreur):
        code = hk_ms.main(list(args))
    return code, sortie.getvalue(), erreur.getvalue()


def semaine(donnees, debut):
    return next(s for s in donnees["semaines"] if s["du"] == debut)


def personne(sem, nom):
    return next(p for p in sem["prive"] if p["personne"] == nom)


class SemaineMixte(unittest.TestCase):
    """Semaine du lundi 14 au dimanche 20 décembre 2026."""

    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.addCleanup(self.dossier.cleanup)
        self.base = Base(self.dossier.name)
        b = self.base
        # Alice : 2 rappels du grand ménage, 1 volet, 1 initiative.
        b.nm("cleaning_reminder", 1, "2026-12-14T17:00:00.000Z", message_id="a1")
        b.nm("cleaning_reminder", 1, "2026-12-16T17:00:00.000Z", message_id="a2")
        b.ob("shutters", "calendar_reminder", 1, "2026-12-15T17:00:00.000Z", "2026-12-15", message_id="a3")
        b.ob("initiative", "initiative", 1, "2026-12-17T09:00:00.000Z", "2026-12-17",
             message_id="a4", created_by="agent")
        # Bruno : 1 rappel ; 2 relances d'aspirateur du jour (exclues).
        b.nm("cleaning_reminder", 2, "2026-12-14T17:00:03.000Z", message_id="b1")
        b.ob("vacuum_regular", "turn_nudge", 2, "2026-12-15T17:00:00.000Z", "2026-12-15", message_id="b2")
        b.ob("vacuum_regular", "turn_nudge", 2, "2026-12-16T17:00:00.000Z", "2026-12-16", message_id="b3")
        # Chloé : rien.
        # Groupe : annonce, planning des volets, lot d'annonces, bilan.
        b.nm("cleaning_announcement", None, "2026-12-14T08:00:00.000Z", message_id="g1")
        b.ob("shutters", "weekly_planning", None, "2026-12-14T09:00:00.000Z", "2026-12-14", message_id="g2")
        b.lot("2026-12-15T10:00:00.000Z", "g3")
        b.bilan("2026-12-20", "2026-12-20T08:30:00.000Z", "g4")
        # Réponses et réactions : exclues, comptées à part.
        b.reponse("2026-12-15T12:00:00.000Z")
        b.reponse("2026-12-16T12:00:00.000Z")
        b.reponse("2026-12-16T13:00:00.000Z", prefixe="react")
        # Jamais compté : ambigu, réservé, prévu.
        b.nm("cleaning_reminder", 3, None, status="ambiguous", message_id="x1")
        b.nm("cleaning_reminder", 3, None, status="reserved", message_id="x2")
        b.nm("cleaning_reminder", 3, None, status="planned")
        b.ob("laundry", "turn_nudge", 3, None, "2026-12-17", status="ambiguous")
        b.fermer()
        self.chemin = self.base.chemin

    def lire(self, *args):
        code, sortie, erreur = lancer(
            "--db", str(self.chemin), "--format", "json",
            "--aujourdhui", "2026-12-23", *args)
        self.assertEqual(code, 0, erreur)
        return json.loads(sortie)

    def test_prive_par_personne_groupe_a_part(self):
        sem = semaine(self.lire(), "2026-12-14")
        self.assertEqual(personne(sem, "Alice")["compte"], 4)
        self.assertEqual(personne(sem, "Bruno")["compte"], 1)
        self.assertEqual(personne(sem, "Chloé")["compte"], 0)
        self.assertEqual(sem["groupe"]["compte"], 4)
        # Le groupe n'entre dans le compte d'aucune personne.
        self.assertEqual(sum(p["compte"] for p in sem["prive"]), 5)

    def test_relances_d_aspirateur_du_jour_exclues(self):
        sem = semaine(self.lire(), "2026-12-14")
        bruno = personne(sem, "Bruno")
        self.assertEqual(bruno["compte"], 1)
        self.assertEqual(bruno["aspirateur_du_jour_exclu"], 2)

    def test_aspirateur_compte_si_demande(self):
        sem = semaine(self.lire("--compter-aspirateur"), "2026-12-14")
        bruno = personne(sem, "Bruno")
        self.assertEqual(bruno["compte"], 3)
        self.assertEqual(bruno["aspirateur_du_jour_exclu"], 0)

    def test_reponses_exclues_et_denombrees(self):
        sem = semaine(self.lire(), "2026-12-14")
        # deux réponses ; la réaction n'est pas une réponse.
        self.assertEqual(sem["reponses_exclues"], 2)
        total = sum(p["compte"] for p in sem["prive"]) + sem["groupe"]["compte"]
        self.assertEqual(total, 9)

    def test_ambigus_reserves_prevus_jamais_comptes(self):
        sem = semaine(self.lire(), "2026-12-14")
        self.assertEqual(personne(sem, "Chloé")["compte"], 0)
        self.assertEqual(personne(sem, "Chloé")["par_type"], {})

    def test_types_sans_texte(self):
        sem = semaine(self.lire(), "2026-12-14")
        self.assertEqual(
            personne(sem, "Alice")["par_type"],
            {"cleaning_reminder": 2, "initiative/initiative": 1, "shutters/calendar_reminder": 1},
        )

    def test_semaines_vides_listees_et_en_cours(self):
        donnees = self.lire()
        debuts = [s["du"] for s in donnees["semaines"]]
        self.assertEqual(debuts, ["2026-12-14", "2026-12-21"])
        self.assertFalse(semaine(donnees, "2026-12-14")["en_cours"])
        self.assertTrue(semaine(donnees, "2026-12-21")["en_cours"])
        vide = semaine(donnees, "2026-12-21")
        self.assertEqual(sum(p["compte"] for p in vide["prive"]), 0)
        self.assertEqual(vide["groupe"]["compte"], 0)
        # Seules les semaines complètes entrent dans le résumé.
        self.assertEqual(donnees["resume"]["semaines_completes"], 1)
        self.assertEqual(donnees["resume"]["maximum_par_personne"]["Alice"], 4)

    def test_aucun_numero_jid_ni_texte_dans_la_sortie(self):
        for fmt in ("json", "texte"):
            code, sortie, erreur = lancer(
                "--db", str(self.chemin), "--format", fmt, "--aujourdhui", "2026-12-23")
            self.assertEqual(code, 0, erreur)
            self.assertNotIn(TEXTE, sortie)
            self.assertNotIn("33611223344", sortie)
            self.assertNotIn("@s.whatsapp.net", sortie)
            self.assertNotIn("@g.us", sortie)
            self.assertNotIn(GROUPE_JID, sortie)
            self.assertIsNone(re.search(r"\d{9,}", sortie), sortie)

    def test_anonyme(self):
        code, sortie, _ = lancer(
            "--db", str(self.chemin), "--format", "json", "--anonyme",
            "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0)
        for prenom in ("Alice", "Bruno", "Chloé"):
            self.assertNotIn(prenom, sortie)
        sem = semaine(json.loads(sortie), "2026-12-14")
        self.assertEqual(personne(sem, "Membre 1")["compte"], 4)

    def test_texte_lisible(self):
        code, sortie, _ = lancer("--db", str(self.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0)
        self.assertIn("Du lundi 14 décembre 2026 au dimanche 20 décembre 2026", sortie)
        self.assertIn("Groupe (à part)", sortie)
        self.assertIn("Alice", sortie)
        self.assertIn("semaine en cours, incomplète", sortie)

    def test_semaine_du_dimanche(self):
        donnees = self.lire("--debut-semaine", "dimanche")
        debuts = [s["du"] for s in donnees["semaines"]]
        self.assertEqual(debuts[0], "2026-12-13")
        # Le dimanche 20 ouvre une nouvelle semaine : le bilan y est compté.
        self.assertEqual(semaine(donnees, "2026-12-13")["groupe"]["compte"], 3)
        self.assertEqual(semaine(donnees, "2026-12-20")["groupe"]["compte"], 1)

    def test_depuis_et_jusqu_au(self):
        donnees = self.lire("--depuis", "2026-12-15", "--jusqu-au", "2026-12-16")
        sem = semaine(donnees, "2026-12-14")
        # Alice : 15 volet, 16 rappel ; le reste est hors période.
        self.assertEqual(personne(sem, "Alice")["compte"], 2)
        code, _, erreur = lancer("--db", str(self.chemin), "--depuis", "2026-12-20",
                                 "--jusqu-au", "2026-12-15")
        self.assertEqual(code, 2)
        self.assertIn("avant", erreur)

    def test_dates_invalides_et_base_absente(self):
        with self.assertRaises(SystemExit):
            with redirect_stderr(io.StringIO()):
                hk_ms.main(["--db", str(self.chemin), "--depuis", "demain"])
        code, _, erreur = lancer("--db", str(Path(self.dossier.name) / "absente.sqlite"))
        self.assertEqual(code, 2)
        self.assertIn("introuvable", erreur)


class Regroupement(unittest.TestCase):
    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.addCleanup(self.dossier.cleanup)

    def lire(self, base, *args):
        code, sortie, erreur = lancer(
            "--db", str(base.chemin), "--format", "json", "--aujourdhui", "2026-12-30", *args)
        self.assertEqual(code, 0, erreur)
        return json.loads(sortie)

    def test_un_envoi_portant_deux_sujets_compte_pour_un(self):
        base = Base(self.dossier.name)
        # Deux lignes du journal, un seul message WhatsApp, même destinataire.
        base.nm("cleaning_reminder", 1, "2026-12-21T17:00:00.000Z", message_id="m-commun")
        base.ob("shutters", "calendar_reminder", 1, "2026-12-21T17:00:00.000Z", "2026-12-21",
                message_id="m-commun")
        # Un second message distinct le même jour.
        base.nm("cleaning_reminder", 1, "2026-12-23T17:00:00.000Z", message_id="autre")
        base.fermer()
        sem = semaine(self.lire(base), "2026-12-21")
        alice = personne(sem, "Alice")
        self.assertEqual(alice["compte"], 2)
        self.assertEqual(alice["par_type"], {
            "cleaning_reminder": 2, "shutters/calendar_reminder": 1})

    def test_meme_message_id_pour_deux_destinataires_compte_deux(self):
        base = Base(self.dossier.name)
        base.nm("cleaning_reminder", 1, "2026-12-21T17:00:00.000Z", message_id="m")
        base.nm("cleaning_reminder", 2, "2026-12-21T17:00:00.000Z", message_id="m")
        base.fermer()
        sem = semaine(self.lire(base), "2026-12-21")
        self.assertEqual(personne(sem, "Alice")["compte"], 1)
        self.assertEqual(personne(sem, "Bruno")["compte"], 1)

    def test_sans_message_id_chaque_ligne_compte_un(self):
        base = Base(self.dossier.name)
        base.nm("cleaning_reminder", 1, "2026-12-21T17:00:00.000Z")
        base.nm("cleaning_reminder", 1, "2026-12-22T17:00:00.000Z")
        base.fermer()
        self.assertEqual(personne(semaine(self.lire(base), "2026-12-21"), "Alice")["compte"], 2)

    def test_message_melant_aspirateur_et_autre_sujet_compte(self):
        base = Base(self.dossier.name)
        base.ob("vacuum_regular", "turn_nudge", 1, "2026-12-22T17:00:00.000Z", "2026-12-22",
                message_id="mix")
        base.nm("cleaning_reminder", 1, "2026-12-22T17:00:00.000Z", message_id="mix")
        base.fermer()
        alice = personne(semaine(self.lire(base), "2026-12-21"), "Alice")
        self.assertEqual(alice["compte"], 1)
        self.assertEqual(alice["aspirateur_du_jour_exclu"], 0)

    def test_relance_d_aspirateur_envoyee_un_autre_jour_que_prevu_compte(self):
        base = Base(self.dossier.name)
        base.ob("vacuum_regular", "turn_nudge", 1, "2026-12-23T17:00:00.000Z", "2026-12-22",
                message_id="tard")
        base.fermer()
        alice = personne(semaine(self.lire(base), "2026-12-21"), "Alice")
        self.assertEqual(alice["compte"], 1)

    def test_laundry_turn_nudge_n_est_pas_exclu(self):
        base = Base(self.dossier.name)
        base.ob("laundry", "turn_nudge", 1, "2026-12-22T17:00:00.000Z", "2026-12-22", message_id="l")
        base.fermer()
        alice = personne(semaine(self.lire(base), "2026-12-21"), "Alice")
        self.assertEqual(alice["compte"], 1)


class AspirateurJourMeme(unittest.TestCase):
    """E02 story 2.7 : relances du jour (turn_relance) et rappels d'un passage partiel (turn_partial)."""

    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.addCleanup(self.dossier.cleanup)

    def lire(self, base, *args):
        code, sortie, erreur = lancer(
            "--db", str(base.chemin), "--format", "json", "--aujourdhui", "2026-12-30", *args)
        self.assertEqual(code, 0, erreur)
        return json.loads(sortie)

    def test_relances_du_jour_exclues_comme_le_premier_message(self):
        base = Base(self.dossier.name)
        base.ob("vacuum_regular", "turn_nudge", 1, "2026-12-22T17:00:00.000Z", "2026-12-22", message_id="a")
        base.ob("vacuum_regular", "turn_relance", 1, "2026-12-22T18:15:00.000Z", "2026-12-22", message_id="b")
        base.ob("vacuum_regular", "turn_relance", 1, "2026-12-22T19:30:00.000Z", "2026-12-22", message_id="c")
        base.fermer()
        sem = semaine(self.lire(base), "2026-12-21")
        alice = personne(sem, "Alice")
        self.assertEqual(alice["compte"], 0)
        self.assertEqual(alice["aspirateur_du_jour_exclu"], 3)

    def test_relances_comptees_si_demande(self):
        base = Base(self.dossier.name)
        base.ob("vacuum_regular", "turn_nudge", 1, "2026-12-22T17:00:00.000Z", "2026-12-22", message_id="a")
        base.ob("vacuum_regular", "turn_relance", 1, "2026-12-22T18:15:00.000Z", "2026-12-22", message_id="b")
        base.fermer()
        alice = personne(semaine(self.lire(base, "--compter-aspirateur"), "2026-12-21"), "Alice")
        self.assertEqual(alice["compte"], 2)
        self.assertEqual(alice["aspirateur_du_jour_exclu"], 0)

    def test_rappels_d_un_passage_partiel_sont_comptes(self):
        base = Base(self.dossier.name)
        base.ob("vacuum_regular", "turn_partial", 1, "2026-12-22T18:15:00.000Z", "2026-12-22", message_id="p1")
        base.ob("vacuum_regular", "turn_partial", 1, "2026-12-22T19:30:00.000Z", "2026-12-22", message_id="p2")
        base.fermer()
        alice = personne(semaine(self.lire(base), "2026-12-21"), "Alice")
        self.assertEqual(alice["compte"], 2)
        self.assertEqual(alice["aspirateur_du_jour_exclu"], 0)
        self.assertEqual(alice["par_type"], {"vacuum_regular/turn_partial": 2})


class HeureDeParis(unittest.TestCase):
    def test_minuit_utc_et_paris(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name)
        # Dimanche 20/12 à 23:30 UTC = lundi 21/12 à 00:30 à Paris : semaine suivante.
        base.nm("cleaning_reminder", 1, "2026-12-20T23:30:00.000Z", message_id="a")
        # Dimanche 20/12 à 22:30 UTC = 23:30 à Paris : même semaine.
        base.nm("cleaning_reminder", 1, "2026-12-20T22:30:00.000Z", message_id="b")
        base.fermer()
        code, sortie, _ = lancer("--db", str(base.chemin), "--format", "json",
                                 "--aujourdhui", "2026-12-30")
        donnees = json.loads(sortie)
        self.assertEqual(personne(semaine(donnees, "2026-12-14"), "Alice")["compte"], 1)
        self.assertEqual(personne(semaine(donnees, "2026-12-21"), "Alice")["compte"], 1)

    def test_decalage_d_ete(self):
        self.assertEqual(
            hk_ms.parse_instant("2027-07-10T22:30:00.000Z").date(), date(2027, 7, 11))
        self.assertEqual(
            hk_ms.parse_instant("2026-12-07T23:55:25+01:00").date(), date(2026, 12, 7))
        self.assertIsNone(hk_ms.parse_instant("pas une date"))
        self.assertIsNone(hk_ms.parse_instant(None))

    def test_debut_de_semaine(self):
        # Dimanche 20/12/2026.
        self.assertEqual(hk_ms.debut_de_semaine(date(2026, 12, 20), "lundi"), date(2026, 12, 14))
        self.assertEqual(hk_ms.debut_de_semaine(date(2026, 12, 20), "dimanche"), date(2026, 12, 20))
        self.assertEqual(hk_ms.debut_de_semaine(date(2026, 12, 19), "dimanche"), date(2026, 12, 13))
        self.assertEqual(hk_ms.debut_de_semaine(date(2026, 12, 21), "lundi"), date(2026, 12, 21))


class LectureSeule(unittest.TestCase):
    def preparer(self, wal):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name, wal=wal)
        base.nm("cleaning_reminder", 1, "2026-12-14T17:00:00.000Z", message_id="a")
        base.ob("vacuum_regular", "turn_nudge", 2, "2026-12-14T17:00:00.000Z", "2026-12-14", message_id="b")
        base.reponse("2026-12-14T12:00:00.000Z")
        if wal:
            # Une connexion reste ouverte : des pages restent dans le WAL.
            self.garde = base.db
            self.addCleanup(self.garde.close)
        else:
            base.fermer()
        return base.chemin

    def test_empreinte_inchangee_journal_classique(self):
        chemin = self.preparer(wal=False)
        avant = empreinte(chemin)
        for _ in range(2):
            code, _, erreur = lancer("--db", str(chemin), "--aujourdhui", "2026-12-23")
            self.assertEqual(code, 0, erreur)
        self.assertEqual(avant, empreinte(chemin))

    def test_empreinte_inchangee_wal(self):
        chemin = self.preparer(wal=True)
        self.assertTrue(Path(str(chemin) + "-wal").exists())
        avant = empreinte(chemin)
        for _ in range(2):
            code, _, erreur = lancer("--db", str(chemin), "--format", "json",
                                     "--aujourdhui", "2026-12-23")
            self.assertEqual(code, 0, erreur)
        self.assertEqual(avant, empreinte(chemin))

    def test_deux_executions_donnent_le_meme_resultat(self):
        chemin = self.preparer(wal=False)
        premier = lancer("--db", str(chemin), "--format", "json", "--aujourdhui", "2026-12-23")
        second = lancer("--db", str(chemin), "--format", "json", "--aujourdhui", "2026-12-23")
        self.assertEqual(premier, second)

    def test_la_connexion_du_releve_refuse_d_ecrire(self):
        chemin = self.preparer(wal=False)
        uri = chemin.resolve().as_uri() + "?mode=ro"
        db = sqlite3.connect(uri, uri=True)
        db.execute("PRAGMA query_only = ON")
        self.addCleanup(db.close)
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("DELETE FROM nm_delivery")
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("CREATE TABLE intrus (x)")

    def test_le_script_n_ecrit_jamais(self):
        source = (ROOT / "scripts" / "hk_messages_semaine.py").read_text(encoding="utf-8")
        for mot in ("INSERT", "UPDATE", "DELETE", "REPLACE INTO", "DROP", "ALTER", "CREATE TABLE",
                    ".commit(", "executescript", "sendMessage", "subprocess", "requests", "urllib"):
            code = "\n".join(
                ligne for ligne in source.splitlines() if not ligne.lstrip().startswith("#"))
            # Les mots sont admis dans la documentation (chaîne de tête) mais pas dans le code.
            code = code.split('"""', 2)[2]
            self.assertNotIn(mot, code, mot)

    def test_base_vide_ou_sans_tables(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        chemin = Path(dossier.name) / "vide.sqlite"
        sqlite3.connect(chemin).close()
        code, sortie, _ = lancer("--db", str(chemin))
        self.assertEqual(code, 0)
        self.assertIn("Aucun message", sortie)
        code, sortie, _ = lancer("--db", str(chemin), "--format", "json")
        self.assertEqual(json.loads(sortie)["semaines"], [])


if __name__ == "__main__":
    unittest.main()
