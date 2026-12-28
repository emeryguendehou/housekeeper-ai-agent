#!/usr/bin/env python3
"""
Housekeeper — tests de scripts/hk_temps_reponse.py (E03, story T3).

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest tests.test_temps_reponse -v

Toutes les bases sont créées par le test dans un dossier temporaire, avec la
table hk_trace définie comme dans app/src/trace.js. Aucune base réelle n'est
ouverte, aucun envoi WhatsApp.

Ce que le test prouve :
- médiane, 90e centile (rang le plus proche), part avec erreur Gemini, médiane
  sans erreur, vocaux à part, silences privés, messages du groupe sans réponse
  sur messages envoyés à Gemini : valeurs calculées à la main ;
- les réactions reçues ne comptent jamais ;
- semaine du lundi, heure de Paris : minuit à Paris tombe dans la bonne semaine ;
- --depuis, --format json, table absente, base vide, base absente ;
- le relevé ne change pas la base (empreinte du fichier et du WAL ; seul
  l'index -shm peut bouger) et ouvre la base en lecture seule ;
- E03 lot 2 : messages du groupe envoyés à Gemini répartis par motif du filtre,
  utile = réponse (texte ou ✅) ou écriture sans réponse, inutile sinon ; sans les
  colonnes filtre_motif et ecritures, le relevé est identique à celui d'avant ;
- la sortie ne contient ni texte, ni numéro, ni identifiant de suivi, et un
  résultat étranger au vocabulaire du suivi est remplacé par « autre ».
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
from unittest import mock

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import hk_temps_reponse as hk_tr  # noqa: E402

SCHEMA = """
CREATE TABLE hk_trace (
  trace_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('private','group')),
  kind TEXT NOT NULL CHECK(kind IN ('text','voice','reaction')),
  outcome TEXT NOT NULL,
  reply_ms INTEGER,
  total_ms INTEGER NOT NULL,
  gemini_calls INTEGER NOT NULL,
  gemini_errors INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL
);
CREATE INDEX hk_trace_received ON hk_trace(received_at);
"""

SEMAINE_1 = "2026-12-14T10:00:00.000Z"   # lundi 14/12 (Paris)
SEMAINE_2 = "2026-12-22T10:00:00.000Z"   # mardi 22/12
SECRET = "Texte-secret-du-message"


def empreinte(chemin):
    """Empreinte du fichier de base et de son WAL (le -shm n'en fait pas partie)."""
    digest = hashlib.sha256()
    for suffixe in ("", "-wal"):
        fichier = Path(str(chemin) + suffixe)
        if fichier.exists():
            digest.update(suffixe.encode())
            digest.update(fichier.read_bytes())
    return digest.hexdigest()


class Base:
    def __init__(self, dossier, wal=False, avec_table=True):
        self.chemin = Path(dossier) / "test.sqlite"
        self.db = sqlite3.connect(self.chemin)
        if wal:
            self.db.execute("PRAGMA journal_mode = WAL")
        if avec_table:
            self.db.executescript(SCHEMA)
        self.n = 0

    def trace(self, recu, channel, kind, outcome, reply_ms, calls=1, errors=0, jetons=10):
        self.n += 1
        self.db.execute(
            "INSERT INTO hk_trace VALUES (?, ?, ?, ?, ?, ?, 1000, ?, ?, ?, 10)",
            (f"abcdef{self.n:06d}", recu, channel, kind, outcome, reply_ms, calls, errors, jetons),
        )
        self.db.commit()

    def fermer(self):
        self.db.close()


def remplir(base):
    # Semaine 1, privé écrit : 2, 4, 6 s sans erreur ; 30 s et 40 s avec erreur.
    for (reply, erreurs), jetons in zip(
        [(4000, 0), (2000, 0), (6000, 0), (30000, 1), (40000, 2)], [1000, 2000, 3000, 4000, 5000]
    ):
        base.trace(SEMAINE_1, "private", "text", "replied", reply, calls=2, errors=erreurs, jetons=jetons)
    # Privé vocal : 10 s sans erreur, 20 s avec erreur.
    base.trace(SEMAINE_1, "private", "voice", "replied", 10000, errors=0, jetons=6000)
    base.trace(SEMAINE_1, "private", "voice", "replied", 20000, errors=1, jetons=7000)
    # Deux silences privés.
    base.trace(SEMAINE_1, "private", "text", "no_reply", None)
    base.trace(SEMAINE_1, "private", "text", "no_reply", None)
    # Une réaction reçue : jamais comptée.
    base.trace(SEMAINE_1, "private", "reaction", "replied", 99999)
    base.trace(SEMAINE_1, "group", "reaction", "no_reply", None, calls=1)
    # Groupe : 4 messages envoyés à Gemini, 3 sans réponse ; 3 filtrés avant Gemini.
    base.trace(SEMAINE_1, "group", "text", "no_reply", None, jetons=100)
    base.trace(SEMAINE_1, "group", "text", "no_reply", None, jetons=200)
    base.trace(SEMAINE_1, "group", "text", "failed", None, jetons=300)
    base.trace(SEMAINE_1, "group", "text", "replied", 3000, jetons=400)
    for _ in range(3):
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, calls=0)
    # Semaine 2 : un écrit sans erreur de 5 s, un silence.
    base.trace(SEMAINE_2, "private", "text", "replied", 5000, jetons=9000)
    base.trace(SEMAINE_2, "private", "text", "no_reply", None)


def lancer(*args):
    sortie, erreur = io.StringIO(), io.StringIO()
    with redirect_stdout(sortie), redirect_stderr(erreur):
        code = hk_tr.main(list(args))
    return code, sortie.getvalue(), erreur.getvalue()


class Fabrique(unittest.TestCase):
    def preparer(self, wal=False, remplissage=True, avec_table=True):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name, wal=wal, avec_table=avec_table)
        if remplissage:
            remplir(base)
        if wal:
            self.garde = base.db
            self.addCleanup(self.garde.close)
        else:
            base.fermer()
        return base.chemin

    def donnees(self, chemin, *extra):
        code, sortie, erreur = lancer("--db", str(chemin), "--format", "json",
                                      "--aujourdhui", "2026-12-23", *extra)
        self.assertEqual(code, 0, erreur)
        return json.loads(sortie)


class Calculs(Fabrique):
    def test_prive_ecrits_et_vocaux_valeurs_a_la_main(self):
        donnees = self.donnees(self.preparer())
        self.assertEqual([s["debut"] for s in donnees["semaines"]], ["2026-12-14", "2026-12-21"])
        s1 = donnees["semaines"][0]
        prive = s1["prive"]

        # Écrits : 2, 4, 6, 30, 40 s.
        ecrits = prive["ecrits"]
        self.assertEqual(ecrits["nombre"], 5)
        self.assertEqual(ecrits["mediane_ms"], 6000)
        self.assertEqual(ecrits["centile_90_ms"], 40000)
        self.assertEqual(ecrits["avec_erreur_gemini"], 2)
        self.assertEqual(ecrits["part_avec_erreur_gemini_pct"], 40.0)
        self.assertEqual(ecrits["mediane_sans_erreur_ms"], 4000)
        self.assertEqual(ecrits["mediane_avec_erreur_ms"], 35000)

        # Vocaux à part : 10 et 20 s.
        vocaux = prive["vocaux"]
        self.assertEqual(vocaux["nombre"], 2)
        self.assertEqual(vocaux["mediane_ms"], 15000)
        self.assertEqual(vocaux["centile_90_ms"], 20000)
        self.assertEqual(vocaux["part_avec_erreur_gemini_pct"], 50.0)
        self.assertEqual(vocaux["mediane_sans_erreur_ms"], 10000)

        # Ensemble : 2, 4, 6, 10, 20, 30, 40 s.
        ensemble = prive["ensemble"]
        self.assertEqual(ensemble["nombre"], 7)
        self.assertEqual(ensemble["mediane_ms"], 10000)
        self.assertEqual(ensemble["centile_90_ms"], 40000)
        self.assertEqual(ensemble["part_avec_erreur_gemini_pct"], 42.9)
        self.assertEqual(ensemble["mediane_sans_erreur_ms"], 5000)

        self.assertEqual(prive["silences"], 2)
        self.assertEqual(prive["messages"], 9)
        self.assertEqual(prive["avec_reponse"], 7)

    def test_groupe_sans_reponse_sur_envoyes_a_gemini(self):
        s1 = self.donnees(self.preparer())["semaines"][0]
        groupe = s1["groupe"]
        self.assertEqual(groupe["envoyes_a_gemini"], 4)
        self.assertEqual(groupe["sans_reponse"], 3)
        self.assertEqual(groupe["part_sans_reponse_pct"], 75.0)
        self.assertEqual(groupe["sans_reponse_par_resultat"], {"failed": 1, "no_reply": 2})

    def test_les_reactions_ne_comptent_jamais(self):
        donnees = self.donnees(self.preparer())
        s1 = donnees["semaines"][0]
        # La réaction privée de 99,999 s n'est ni dans les délais ni dans le nombre.
        self.assertEqual(s1["prive"]["ensemble"]["nombre"], 7)
        self.assertLess(s1["prive"]["ensemble"]["centile_90_ms"], 99999)
        # La réaction du groupe envoyée à Gemini n'est pas comptée.
        self.assertEqual(s1["groupe"]["envoyes_a_gemini"], 4)

    def test_mediane_des_jetons_du_prompt_en_prive_et_dans_le_groupe(self):
        donnees = self.donnees(self.preparer())
        s1, s2 = donnees["semaines"]

        # Privé, semaine 1 : 9 messages envoyés à Gemini (les réactions ne comptent pas) :
        # 10, 10, 1000, 2000, 3000, 4000, 5000, 6000, 7000 -> médiane 3000.
        self.assertEqual(s1["prive"]["jetons_prompt"], {"nombre": 9, "mediane": 3000})
        # Groupe : 4 messages envoyés à Gemini (les 3 filtrés avant Gemini ne comptent pas) : 100, 200, 300, 400.
        self.assertEqual(s1["groupe"]["jetons_prompt"], {"nombre": 4, "mediane": 250})
        # Semaine 2 : 9000 et 10 en privé, aucun message du groupe.
        self.assertEqual(s2["prive"]["jetons_prompt"], {"nombre": 2, "mediane": 4505})
        self.assertEqual(s2["groupe"]["jetons_prompt"], {"nombre": 0, "mediane": None})
        # Ensemble de la période.
        self.assertEqual(donnees["total"]["prive"]["jetons_prompt"], {"nombre": 11, "mediane": 3000})
        self.assertEqual(donnees["total"]["groupe"]["jetons_prompt"], {"nombre": 4, "mediane": 250})

    def test_les_jetons_sont_affiches_en_texte(self):
        code, sortie, _ = lancer("--db", str(self.preparer()), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0)
        self.assertIn("Jetons du prompt, médiane : privé 3 000 (9 message(s)) ; groupe 250 (4 message(s))", sortie)
        self.assertIn("Jetons du prompt, médiane : privé 4 505 (2 message(s)) ; groupe aucun message envoyé à Gemini", sortie)

    def test_total_de_la_periode(self):
        total = self.donnees(self.preparer())["total"]
        # 7 + 1 messages privés avec réponse : 2, 4, 5, 6, 10, 20, 30, 40 s.
        self.assertEqual(total["prive"]["ensemble"]["nombre"], 8)
        self.assertEqual(total["prive"]["ensemble"]["mediane_ms"], 8000)
        self.assertEqual(total["prive"]["silences"], 3)
        self.assertEqual(total["groupe"]["sans_reponse"], 3)

    def test_semaine_2_sans_erreur(self):
        s2 = self.donnees(self.preparer())["semaines"][1]
        self.assertEqual(s2["prive"]["ensemble"]["nombre"], 1)
        self.assertEqual(s2["prive"]["ensemble"]["part_avec_erreur_gemini_pct"], 0.0)
        self.assertEqual(s2["prive"]["ensemble"]["mediane_sans_erreur_ms"], 5000)
        self.assertEqual(s2["prive"]["silences"], 1)
        self.assertEqual(s2["groupe"]["envoyes_a_gemini"], 0)
        self.assertIsNone(s2["groupe"]["part_sans_reponse_pct"])
        self.assertTrue(s2["en_cours"])
        self.assertFalse(self.donnees(self.preparer())["semaines"][0]["en_cours"])

    def test_semaine_sans_message_avec_reponse(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name)
        base.trace(SEMAINE_1, "private", "text", "no_reply", None)
        base.fermer()
        prive = self.donnees(base.chemin)["semaines"][0]["prive"]
        self.assertEqual(prive["ensemble"]["nombre"], 0)
        self.assertIsNone(prive["ensemble"]["mediane_ms"])
        self.assertIsNone(prive["ensemble"]["centile_90_ms"])
        self.assertEqual(prive["silences"], 1)
        code, sortie, _ = lancer("--db", str(base.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0)
        self.assertIn("aucun message avec réponse", sortie)

    def test_centile_et_mediane(self):
        self.assertIsNone(hk_tr.centile([], 0.9))
        self.assertEqual(hk_tr.centile([5], 0.9), 5)
        self.assertEqual(hk_tr.centile(list(range(1, 11)), 0.9), 9)
        self.assertEqual(hk_tr.centile(list(range(1, 12)), 0.9), 10)
        self.assertEqual(hk_tr.centile([3, 1, 2], 0.9), 3)
        self.assertEqual(hk_tr.mediane([1, 2, 3, 4]), 2)
        self.assertEqual(hk_tr.mediane([1, 2, 4]), 2)
        self.assertIsNone(hk_tr.mediane([]))


class Semaines(Fabrique):
    def test_minuit_a_paris(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name)
        # Dimanche 20/12 à 23:30 Paris = 22:30 UTC ; lundi 21/12 à 00:30 Paris = 23:30 UTC.
        base.trace("2026-12-20T22:30:00.000Z", "private", "text", "replied", 1000)
        base.trace("2026-12-20T23:30:00.000Z", "private", "text", "replied", 2000)
        # Été : lundi 12/07/2027 à 00:30 Paris = dimanche 11/07 22:30 UTC.
        base.trace("2027-07-11T22:30:00.000Z", "private", "text", "replied", 3000)
        base.fermer()
        semaines = self.donnees(base.chemin)["semaines"]
        self.assertEqual([s["debut"] for s in semaines], ["2026-12-14", "2026-12-21", "2027-07-12"])
        self.assertEqual([s["prive"]["ensemble"]["nombre"] for s in semaines], [1, 1, 1])

    def test_depuis(self):
        chemin = self.preparer()
        donnees = self.donnees(chemin, "--depuis", "2026-12-21")
        self.assertEqual([s["debut"] for s in donnees["semaines"]], ["2026-12-21"])
        self.assertEqual(donnees["periode"]["depuis"], "2026-12-21")
        self.assertEqual(donnees["total"]["prive"]["ensemble"]["nombre"], 1)
        # Un jour au milieu d'une semaine ne garde que les lignes à partir de ce jour.
        milieu = self.donnees(chemin, "--depuis", "2026-12-15")
        self.assertEqual([s["debut"] for s in milieu["semaines"]], ["2026-12-21"])
        tout = self.donnees(chemin, "--depuis", "2026-12-14")
        self.assertEqual([s["debut"] for s in tout["semaines"]], ["2026-12-14", "2026-12-21"])

    def test_depuis_invalide(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as erreur:
            lancer("--depuis", "demain")
        self.assertEqual(erreur.exception.code, 2)

    def test_horodatage_illisible_ignore(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name)
        base.trace("pas une date", "private", "text", "replied", 1000)
        base.trace(SEMAINE_1, "private", "text", "replied", 2000)
        base.fermer()
        donnees = self.donnees(base.chemin)
        self.assertEqual(donnees["total"]["prive"]["ensemble"]["nombre"], 1)


class CasLimites(Fabrique):
    def test_table_absente(self):
        chemin = self.preparer(avec_table=False, remplissage=False)
        code, sortie, _ = lancer("--db", str(chemin))
        self.assertEqual(code, 0)
        self.assertIn("n'existe pas", sortie)
        donnees = self.donnees(chemin)
        self.assertFalse(donnees["table_presente"])
        self.assertEqual(donnees["semaines"], [])

    def test_table_vide(self):
        chemin = self.preparer(remplissage=False)
        code, sortie, _ = lancer("--db", str(chemin))
        self.assertEqual(code, 0)
        self.assertIn("Aucun message suivi", sortie)

    def test_base_absente(self):
        with tempfile.TemporaryDirectory() as dossier:
            code, sortie, erreur = lancer("--db", str(Path(dossier) / "absente.sqlite"))
        self.assertEqual(code, 2)
        self.assertEqual(sortie, "")
        self.assertIn("introuvable", erreur)

    def test_fichier_qui_n_est_pas_une_base(self):
        with tempfile.TemporaryDirectory() as dossier:
            fichier = Path(dossier) / "faux.sqlite"
            fichier.write_bytes(b"ceci n'est pas une base SQLite" * 20)
            code, _, erreur = lancer("--db", str(fichier))
        self.assertEqual(code, 2)
        self.assertIn("Lecture impossible", erreur)

    def test_sortie_texte(self):
        code, sortie, _ = lancer("--db", str(self.preparer()), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0)
        self.assertIn("Semaine du lundi 14 décembre 2026", sortie)
        self.assertIn("Semaine du lundi 21 décembre 2026 (en cours)", sortie)
        self.assertIn("médiane 6,0 s, 90e centile 40,0 s", sortie)
        self.assertIn("erreur Gemini 40,0 %", sortie)
        self.assertIn("3 sans réponse sur 4 envoyés à Gemini (75,0 %)", sortie)
        self.assertIn("2 silence(s)", sortie)
        self.assertIn("Ensemble de la période", sortie)


class LectureSeule(Fabrique):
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
        chemin = self.preparer()
        arguments = ("--db", str(chemin), "--format", "json", "--aujourdhui", "2026-12-23")
        self.assertEqual(lancer(*arguments), lancer(*arguments))

    def test_la_base_est_ouverte_en_lecture_seule(self):
        chemin = self.preparer()
        uris = []
        reel = sqlite3.connect

        def espion(cible, *args, **kwargs):
            uris.append(str(cible))
            return reel(cible, *args, **kwargs)

        with mock.patch.object(hk_tr.sqlite3, "connect", espion):
            code, _, erreur = lancer("--db", str(chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertEqual(len(uris), 1)
        self.assertTrue(uris[0].startswith("file:"))
        self.assertTrue(uris[0].endswith("?mode=ro"))

    def test_la_connexion_du_releve_refuse_d_ecrire(self):
        chemin = self.preparer()
        db = sqlite3.connect(chemin.resolve().as_uri() + "?mode=ro", uri=True)
        db.execute("PRAGMA query_only = ON")
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("DELETE FROM hk_trace")
        db.close()

    def test_aucune_ecriture_dans_le_script(self):
        source = (ROOT / "scripts" / "hk_temps_reponse.py").read_text(encoding="utf-8")
        for mot in ("INSERT", "UPDATE", "DELETE", "DROP", "CREATE", "ALTER", ".commit("):
            self.assertNotIn(mot, source.replace("CREATE TABLE", ""), mot)


class Confidentialite(Fabrique):
    def test_aucun_texte_numero_ni_identifiant(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        base = Base(dossier.name)
        remplir(base)
        # Un résultat étranger au vocabulaire du suivi (texte, numéro) devient « autre ».
        base.trace(SEMAINE_1, "group", "text", f"{SECRET} 33600000001@s.whatsapp.net", None)
        base.fermer()
        for format_ in ("texte", "json"):
            code, sortie, erreur = lancer("--db", str(base.chemin), "--format", format_,
                                          "--aujourdhui", "2026-12-23")
            self.assertEqual(code, 0, erreur)
            self.assertNotIn(SECRET, sortie)
            self.assertNotIn("@", sortie)
            self.assertNotIn("abcdef", sortie)
            self.assertIsNone(re.search(r"\d{7,}", sortie))
            self.assertNotIn(str(base.chemin), sortie + erreur)
        donnees = json.loads(lancer("--db", str(base.chemin), "--format", "json")[1])
        self.assertEqual(
            donnees["semaines"][0]["groupe"]["sans_reponse_par_resultat"],
            {"autre": 1, "failed": 1, "no_reply": 2},
        )

    def test_erreur_sans_chemin_complet(self):
        with tempfile.TemporaryDirectory() as dossier:
            code, _, erreur = lancer("--db", str(Path(dossier) / "absente.sqlite"))
        self.assertEqual(code, 2)
        self.assertNotIn(dossier, erreur)


SCHEMA_MESURES = SCHEMA.replace(
    "  output_tokens INTEGER NOT NULL\n);",
    "  output_tokens INTEGER NOT NULL,\n  filtre_motif TEXT,\n  ecritures INTEGER\n);",
)


class BaseMesures(Base):
    """Table hk_trace après la migration de E03 lot 2 (deux colonnes de plus)."""

    def __init__(self, dossier):
        super().__init__(dossier, avec_table=False)
        self.db.executescript(SCHEMA_MESURES)

    def trace(self, recu, channel, kind, outcome, reply_ms, calls=1, errors=0, jetons=10,
              motif=None, ecritures=None):
        self.n += 1
        self.db.execute(
            "INSERT INTO hk_trace (trace_id, received_at, channel, kind, outcome, reply_ms, total_ms, "
            "gemini_calls, gemini_errors, prompt_tokens, output_tokens, filtre_motif, ecritures) "
            "VALUES (?, ?, ?, ?, ?, ?, 1000, ?, ?, ?, 10, ?, ?)",
            (f"abcdef{self.n:06d}", recu, channel, kind, outcome, reply_ms, calls, errors, jetons,
             motif, ecritures),
        )
        self.db.commit()


class Motifs(Fabrique):
    def base(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        return BaseMesures(dossier.name)

    def remplir_motifs(self, base):
        # c1_lexicon : 5 envoyés, 2 réponses (une est un ✅), 1 écriture sans réponse, 2 inutiles.
        base.trace(SEMAINE_1, "group", "text", "replied", 3000, motif="c1_lexicon", ecritures=0)
        base.trace(SEMAINE_1, "group", "text", "reacted", 1500, motif="c1_lexicon", ecritures=1)
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, motif="c1_lexicon", ecritures=1)
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, motif="c1_lexicon", ecritures=0)
        base.trace(SEMAINE_1, "group", "text", "failed", None, motif="c1_lexicon", ecritures=0)
        # d_followup : 3 envoyés, aucun utile.
        for _ in range(3):
            base.trace(SEMAINE_1, "group", "text", "no_reply", None, motif="d_followup", ecritures=0)
        # c2_completion : 1 envoyé, 1 écriture sans réponse.
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, motif="c2_completion", ecritures=2)
        # Envoyé à Gemini avant l'allumage de la fonction : aucun motif.
        base.trace(SEMAINE_1, "group", "text", "no_reply", None)
        # Filtré avant Gemini (aucun appel) : jamais compté, même avec un motif.
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, calls=0, motif="c1_lexicon", ecritures=0)
        # Réaction reçue : jamais comptée.
        base.trace(SEMAINE_1, "group", "reaction", "no_reply", None, motif="c1_lexicon", ecritures=0)
        # Privé : sans effet sur le groupe.
        base.trace(SEMAINE_1, "private", "text", "replied", 2000, motif="c1_lexicon", ecritures=1)

    def test_repartition_par_motif_valeurs_a_la_main(self):
        base = self.base()
        self.remplir_motifs(base)
        base.fermer()
        groupe = self.donnees(base.chemin)["semaines"][0]["groupe"]

        self.assertEqual(groupe["envoyes_a_gemini"], 10)
        self.assertEqual(groupe["sans_motif"], 1)
        self.assertEqual(list(groupe["par_motif"]), ["c1_lexicon", "c2_completion", "d_followup"])
        self.assertEqual(groupe["par_motif"]["c1_lexicon"], {
            "envoyes": 5, "avec_reponse": 2, "ecriture_sans_reponse": 1, "utiles": 3,
            "inutiles": 2, "part_inutile_pct": 40.0,
        })
        self.assertEqual(groupe["par_motif"]["d_followup"], {
            "envoyes": 3, "avec_reponse": 0, "ecriture_sans_reponse": 0, "utiles": 0,
            "inutiles": 3, "part_inutile_pct": 100.0,
        })
        self.assertEqual(groupe["par_motif"]["c2_completion"], {
            "envoyes": 1, "avec_reponse": 0, "ecriture_sans_reponse": 1, "utiles": 1,
            "inutiles": 0, "part_inutile_pct": 0.0,
        })

    def test_total_de_la_periode_et_sortie_texte(self):
        base = self.base()
        self.remplir_motifs(base)
        base.fermer()
        total = self.donnees(base.chemin)["total"]["groupe"]
        self.assertEqual(sum(m["envoyes"] for m in total["par_motif"].values()) + total["sans_motif"],
                         total["envoyes_a_gemini"])

        code, sortie, erreur = lancer("--db", str(base.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertIn("Groupe par motif du filtre", sortie)
        self.assertIn("c1_lexicon 5 envoyé(s), 3 utile(s) (dont 1 écriture(s) sans réponse), 2 inutile(s), 40,0 %", sortie)
        self.assertIn("d_followup 3 envoyé(s), 0 utile(s)", sortie)
        self.assertIn("sans motif enregistré 1 envoyé(s)", sortie)

    def test_colonnes_vides_ou_absentes_le_releve_d_avant_est_inchange(self):
        # Sans colonnes (schéma d'avant) : mêmes chiffres qu'avant, aucun motif.
        avant = self.donnees(self.preparer())
        groupe = avant["semaines"][0]["groupe"]
        self.assertEqual(groupe["par_motif"], {})
        self.assertEqual(groupe["sans_motif"], 4)  # tous les envoyés à Gemini, aucun motif enregistré
        self.assertEqual(groupe["envoyes_a_gemini"], 4)
        self.assertEqual(groupe["sans_reponse"], 3)

        # Colonnes présentes mais vides (fonction éteinte) : mêmes chiffres, tout « sans motif ».
        base = self.base()
        for outcome, reply in (("replied", 3000), ("no_reply", None), ("no_reply", None), ("failed", None)):
            base.trace(SEMAINE_1, "group", "text", outcome, reply)
        base.fermer()
        groupe = self.donnees(base.chemin)["semaines"][0]["groupe"]
        self.assertEqual((groupe["envoyes_a_gemini"], groupe["sans_reponse"]), (4, 3))
        self.assertEqual((groupe["par_motif"], groupe["sans_motif"]), ({}, 4))
        code, sortie, erreur = lancer("--db", str(base.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertNotIn("par motif", sortie)

    def test_texte_sans_motif_identique_a_l_ancien(self):
        chemin = self.preparer()
        code, sortie, erreur = lancer("--db", str(chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertNotIn("par motif", sortie)

    def stats(self, base, lignes):
        base.db.execute(
            "CREATE TABLE hk_group_gate_stats (day TEXT NOT NULL, mode TEXT NOT NULL, outcome TEXT NOT NULL, "
            "reason TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, mode, outcome, reason))"
        )
        for jour, outcome, motif, nombre in lignes:
            base.db.execute(
                "INSERT INTO hk_group_gate_stats VALUES (?, 'live', ?, ?, ?)", (jour, outcome, motif, nombre)
            )
        base.db.commit()

    def test_compteurs_du_tri_affiches_en_lecture_seule(self):
        base = self.base()
        base.trace(SEMAINE_1, "group", "text", "replied", 3000, motif="c1_lexicon", ecritures=0)
        self.stats(base, [
            ("2026-12-15", "variante_ignore", "c2_completion", 4),
            ("2026-12-16", "variante_ignore", "d_followup", 2),
            ("2026-12-15", "variante_retient", "g5_default", 3),
            ("2026-12-15", "ignore_verbe_fin", "g5_default", 1),
            ("2026-12-15", "retained", "c1_lexicon", 99),  # autre résultat : jamais repris
        ])
        base.fermer()
        avant = Path(base.chemin).read_bytes()
        tri = self.donnees(base.chemin)["total"]["groupe"]["mesures_tri"]
        self.assertEqual(tri["variante_ignore"], {"total": 6, "par_motif": {"c2_completion": 4, "d_followup": 2}})
        self.assertEqual(tri["variante_retient"]["total"], 3)
        self.assertEqual(tri["ignore_verbe_fin"]["total"], 1)

        code, sortie, erreur = lancer("--db", str(base.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertIn("mesures_tri", sortie)
        self.assertIn("retenus que la variante aurait ignorés 6 (c2_completion 4, d_followup 2)", sortie)
        self.assertIn("ignorés que la variante aurait retenus 3", sortie)
        self.assertIn("ignorés avec un verbe de fin 1", sortie)
        self.assertEqual(Path(base.chemin).read_bytes(), avant)

    def test_compteurs_du_tri_absents_rien_n_est_affiche(self):
        base = self.base()
        base.trace(SEMAINE_1, "group", "text", "replied", 3000, motif="c1_lexicon", ecritures=0)
        base.fermer()
        # Sans la table : rien, sans erreur.
        code, sortie, erreur = lancer("--db", str(base.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertNotIn("mesures_tri", sortie)
        # Avec la table mais sans ces résultats : rien non plus.
        base2 = self.base()
        base2.trace(SEMAINE_1, "group", "text", "replied", 3000, motif="c1_lexicon", ecritures=0)
        self.stats(base2, [("2026-12-15", "retained", "c1_lexicon", 5)])
        base2.fermer()
        code, sortie, erreur = lancer("--db", str(base2.chemin), "--aujourdhui", "2026-12-23")
        self.assertEqual(code, 0, erreur)
        self.assertNotIn("mesures_tri", sortie)

    def test_motif_etranger_au_vocabulaire_remplace_par_autre(self):
        base = self.base()
        base.trace(SEMAINE_1, "group", "text", "no_reply", None, motif=f"{SECRET} 33600000001@s.whatsapp.net",
                   ecritures=0)
        base.fermer()
        for format_ in ("texte", "json"):
            code, sortie, erreur = lancer("--db", str(base.chemin), "--format", format_)
            self.assertEqual(code, 0, erreur)
            self.assertNotIn(SECRET, sortie)
            self.assertNotIn("@", sortie)
        groupe = json.loads(lancer("--db", str(base.chemin), "--format", "json")[1])["semaines"][0]["groupe"]
        self.assertEqual(list(groupe["par_motif"]), ["autre"])

    def test_base_inchangee_et_deux_executions_identiques(self):
        base = self.base()
        self.remplir_motifs(base)
        base.fermer()
        avant = empreinte(base.chemin)
        premiere = lancer("--db", str(base.chemin), "--format", "json", "--aujourdhui", "2026-12-23")
        seconde = lancer("--db", str(base.chemin), "--format", "json", "--aujourdhui", "2026-12-23")
        self.assertEqual(premiere, seconde)
        self.assertEqual(avant, empreinte(base.chemin))


if __name__ == "__main__":
    unittest.main()
