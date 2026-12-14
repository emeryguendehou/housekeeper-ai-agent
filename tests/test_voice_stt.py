#!/usr/bin/env python3
"""
Housekeeper — tests du conteneur de transcription vocale (stt/server.py).

unittest uniquement. Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -p 'test_voice_stt.py'

Aucun whisper, aucun ffmpeg, aucun modèle, aucun réseau hors boucle locale : le
serveur est lancé dans un fil avec de FAUX exécutables (scripts Python écrits
dans un répertoire temporaire). La vraie chaîne (ffmpeg, whisper-cli, modèle,
détection de voix) est vérifiée à part, dans le conteneur construit (voir
docs/GUIDE-TESTS.md et tests/voice_eval/).
"""

import contextlib
import http.client
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest

from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
STT = ROOT / "stt"
EVAL = ROOT / "tests" / "voice_eval"
CORPUS = ROOT / "tests" / "fixtures" / "voice" / "corpus"

spec = importlib.util.spec_from_file_location("hk_stt_server", STT / "server.py")
stt_server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stt_server)

spec_score = importlib.util.spec_from_file_location("hk_voice_score", EVAL / "score.py")
voice_score = importlib.util.module_from_spec(spec_score)
spec_score.loader.exec_module(voice_score)

# Premier appel : décodage de l'audio reçu. Second appel (« -af » dans les
# arguments) : nettoyage du PCM, dont on garde les arguments.
FAKE_FFMPEG = r'''#!/usr/bin/env python3
import json, os, sys
data = sys.stdin.buffer.read()
if "-af" in sys.argv:
    record = os.environ.get("FAKE_FFREC")
    if record:
        with open(record, "a") as f:
            f.write(json.dumps(sys.argv[1:]) + "\n")
    if os.environ.get("FAKE_FILTER_FAIL"):
        sys.exit(1)
    if os.environ.get("FAKE_FILTER_EMPTY"):
        sys.exit(0)
    sys.stdout.buffer.write(data[: int(float(os.environ.get("FAKE_FILTER_KEEP", "1")) * len(data)) // 2 * 2])
    sys.exit(0)
if data.startswith(b"BAD"):
    sys.exit(1)
if data.startswith(b"LONG"):
    seconds = 70
elif data.startswith(b"SHORT"):
    seconds = 0.1
elif data.startswith(b"FIVE"):
    seconds = 5
else:
    seconds = 3
sys.stdout.buffer.write(b"\x00\x00" * int(16000 * seconds))
'''

# Imite le JSON complet de « whisper-cli -ojf -of - » : un segment, des jetons de
# texte avec leur probabilité (FAKE_P) et des jetons spéciaux à ignorer.
FAKE_WHISPER = r'''#!/usr/bin/env python3
import io, json, os, sys, time, wave
start = time.time()
record = os.environ.get("FAKE_RECORD")
wav = wave.open(io.BytesIO(sys.stdin.buffer.read()))
info = {"args": sys.argv[1:], "channels": wav.getnchannels(), "rate": wav.getframerate(),
        "width": wav.getsampwidth(), "frames": wav.getnframes(), "start": start}
time.sleep(float(os.environ.get("FAKE_SLEEP", "0")))
info["end"] = time.time()
if record:
    with open(record, "a") as f:
        f.write(json.dumps(info) + "\n")
raw = os.environ.get("FAKE_RAW")
if raw is not None:
    sys.stdout.write(raw)
    sys.exit(0)
text = os.environ.get("FAKE_TEXT", " Bonjour [BLANK_AUDIO] le (rires) monde")
p = float(os.environ.get("FAKE_P", "0.9"))
tokens = [{"text": "[_BEG_]", "id": 50364, "p": 0.99}]
for piece in text.split(" "):
    if piece:
        tokens.append({"text": " " + piece, "id": 100, "p": p})
tokens.append({"text": "<|endoftext|>", "id": 50257, "p": 0.1})
sys.stdout.write(json.dumps({"transcription": [{"text": text, "tokens": tokens}]}))
'''


def write_exe(directory, name, content):
    path = Path(directory) / name
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


class ServerCase(unittest.TestCase):
    ENV = {}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bin = Path(self.tmp.name) / "bin"
        self.work = Path(self.tmp.name) / "tmp"
        self.bin.mkdir()
        self.work.mkdir()
        self.record = Path(self.tmp.name) / "record.jsonl"
        self.ffrec = Path(self.tmp.name) / "ffrec.jsonl"
        self.vad = Path(self.tmp.name) / "vad.bin"
        self.vad.write_bytes(b"vad")

        self.fake_keys = ("FAKE_RECORD", "FAKE_FFREC", "FAKE_SLEEP", "FAKE_TEXT", "FAKE_P",
                          "FAKE_RAW", "FAKE_FILTER_FAIL", "FAKE_FILTER_EMPTY",
                          "FAKE_FILTER_KEEP", "TMPDIR")
        self.saved_env = {k: os.environ.get(k) for k in self.fake_keys}
        os.environ["FAKE_RECORD"] = str(self.record)
        os.environ["FAKE_FFREC"] = str(self.ffrec)
        # TMPDIR : si le serveur ou un sous-processus écrivait un fichier, il le
        # ferait ici ; le répertoire doit rester vide (l'audio ne touche pas le disque).
        os.environ["TMPDIR"] = str(self.work)

        for key in self.fake_keys[2:-1]:
            os.environ.pop(key, None)

        tempfile.tempdir = None

        env = {
            "STT_MODEL": "/modele/inexistant.bin",
            "FFMPEG_BIN": write_exe(self.bin, "ffmpeg", FAKE_FFMPEG),
            "WHISPER_BIN": write_exe(self.bin, "whisper-cli", FAKE_WHISPER),
            "STT_VAD_MODEL": str(self.vad),
            "STT_THREADS": "3",
            "STT_MAX_QUEUE": "1",
            "STT_MAX_SECONDS": "65",
            "STT_MAX_BYTES": "1000",
            "STT_WHISPER_TIMEOUT": "5",
            "STT_SOCKET_TIMEOUT": "3",
        }
        env.update(self.ENV)
        self.cfg = stt_server.Config(env)
        self.server = stt_server.make_server(self.cfg, host="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

        for key, value in self.saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

        tempfile.tempdir = None
        self.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)

        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, json.loads(response.read().decode("utf-8"))
        finally:
            connection.close()

    def post(self, audio, **kwargs):
        return self.request("POST", "/transcribe", body=audio, **kwargs)

    def records(self):
        if not self.record.exists():
            return []
        return [json.loads(line) for line in self.record.read_text().splitlines()]

    def ffmpeg_filter_calls(self):
        if not self.ffrec.exists():
            return []
        return [json.loads(line) for line in self.ffrec.read_text().splitlines()]


class TranscriptionTests(ServerCase):
    ENV = {"STT_AUDIO_CTX": "full"}

    def test_vocal_normal(self):
        status, body = self.post(b"OGG-audio")

        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        # Annotations de sons retirées, espaces nettoyés.
        self.assertEqual(body["text"], "Bonjour le monde")
        self.assertEqual(body["audio_ms"], 3000)
        self.assertEqual(body["speech_ms"], 3000)
        self.assertIn("took_ms", body)
        self.assertIsNone(body["rejected"])
        # Jetons spéciaux ignorés : moyenne des seuls jetons de texte.
        self.assertEqual(body["confidence"], 0.9)
        self.assertNotIn("raw_text", body)

    def test_whisper_recoit_du_wav_16k_mono_et_les_bons_arguments(self):
        self.post(b"OGG-audio")
        (info,) = self.records()

        self.assertEqual((info["channels"], info["rate"], info["width"]), (1, 16000, 2))
        self.assertEqual(info["frames"], 3 * 16000)

        args = info["args"]

        self.assertEqual(args[args.index("-l") + 1], "fr")           # français forcé
        self.assertEqual(args[args.index("-f") + 1], "-")            # lu sur l'entrée standard, pas de fichier
        self.assertEqual(args[args.index("-t") + 1], "3")
        self.assertEqual(args[args.index("-m") + 1], "/modele/inexistant.bin")
        self.assertIn("-nt", args)
        self.assertIn("-np", args)
        self.assertIn("-sns", args)        # jetons non vocaux supprimés
        self.assertIn("-ojf", args)        # JSON complet : probabilité de chaque jeton
        self.assertEqual(args[args.index("-of") + 1], "-")   # sur la sortie standard, aucun fichier
        self.assertNotIn("-otxt", args)
        self.assertNotIn("-ac", args)      # contexte complet demandé par ce test

    def test_arguments_contre_les_hallucinations(self):
        self.post(b"OGG-audio")
        (info,) = self.records()
        args = info["args"]

        self.assertEqual(args[args.index("-tp") + 1], "0")           # température de départ fixe
        self.assertNotIn("-nf", args)                                # reprise seulement si le décodage échoue
        self.assertEqual(args[args.index("-nth") + 1], "0.5")        # seuil de non-parole
        self.assertIn("--prompt", args)
        self.assertEqual(args[args.index("--prompt") + 1], stt_server.DEFAULT_PROMPT)
        self.assertIn("--carry-initial-prompt", args)
        # « -mc 0 » supprimerait aussi l'amorce : budget juste au-dessus du vocabulaire.
        self.assertEqual(int(args[args.index("-mc") + 1]), len(stt_server.DEFAULT_PROMPT) // 2 + 3)
        # Détection de voix Silero.
        self.assertIn("--vad", args)
        self.assertEqual(args[args.index("-vm") + 1], str(self.vad))
        self.assertEqual(args[args.index("-vt") + 1], "0.5")

    def test_amorce_ne_finit_pas_par_c_est_fait(self):
        # Mesuré : placé en fin d'amorce, « c'est fait » est supprimé au début du vocal.
        self.assertTrue(stt_server.DEFAULT_PROMPT.startswith("c'est fait"))
        self.assertFalse(stt_server.DEFAULT_PROMPT.rstrip(" .").endswith("c'est fait"))

    def test_prompt_contient_le_vocabulaire_du_foyer(self):
        for word in ("poubelles", "lave-vaisselle", "volets", "aspirateur", "serpillière",
                     "grand ménage", "salle de bain", "cuisine", "salon", "toilettes",
                     "textiles", "Alex", "Bruno", "Chris", "c'est fait"):
            self.assertIn(word, stt_server.DEFAULT_PROMPT)

        self.assertNotIn(":", stt_server.DEFAULT_PROMPT)

    def test_pretraitement_ffmpeg_demande(self):
        self.post(b"OGG-audio")
        (call,) = self.ffmpeg_filter_calls()
        chain = call[call.index("-af") + 1]

        self.assertIn("highpass", chain)            # filtre passe-haut
        self.assertEqual(chain.count("silenceremove"), 2)   # début et fin
        self.assertIn("areverse", chain)
        self.assertIn("dynaudnorm", chain)          # volume normalisé
        self.assertEqual(call[call.index("-ar") + 1], "16000")
        self.assertEqual(call[call.index("-ac") + 1], "1")

    def test_contexte_audio_auto(self):
        self.assertEqual(stt_server.audio_context(2.8), 256)
        self.assertEqual(stt_server.audio_context(9), 550)
        self.assertEqual(stt_server.audio_context(29), 1500)
        self.assertEqual(stt_server.audio_context(60), 1500)
        # Défaut : auto (contexte réduit à la durée du vocal).
        self.assertEqual(stt_server.Config({}).audio_ctx, "auto")
        self.assertEqual(stt_server.Config({"STT_AUDIO_CTX": "n'importe quoi"}).audio_ctx, "auto")
        self.assertEqual(stt_server.Config({"STT_AUDIO_CTX": "full"}).audio_ctx, "full")


class AutoContextTests(ServerCase):
    ENV = {"STT_AUDIO_CTX": "auto"}

    def test_ac_transmis_en_mode_auto(self):
        self.post(b"OGG-audio")
        (info,) = self.records()

        self.assertEqual(info["args"][info["args"].index("-ac") + 1], "256")  # 3 s : 150 + 100, au moins 256

    def test_ac_suit_la_duree_nettoyee(self):
        os.environ["FAKE_FILTER_KEEP"] = "0.5"        # silences retirés : 2,5 s de voix sur 5 s
        status, body = self.post(b"FIVE-audio")
        (info,) = self.records()

        self.assertEqual((status, body["audio_ms"], body["speech_ms"]), (200, 5000, 2500))
        self.assertEqual(info["args"][info["args"].index("-ac") + 1], "256")

    def test_aucune_ecriture_sur_le_disque(self):
        for audio in (b"OGG-audio", b"BAD", b"LONG", b"SHORT"):
            self.post(audio)

        self.assertEqual(list(self.work.iterdir()), [])

    def test_vocal_trop_long(self):
        status, body = self.post(b"LONG-audio")

        self.assertEqual((status, body), (413, {"ok": False, "reason": "too_long"}))
        self.assertEqual(self.records(), [])

    def test_audio_illisible(self):
        status, body = self.post(b"BAD-audio")

        self.assertEqual((status, body), (400, {"ok": False, "reason": "invalid_audio"}))
        self.assertEqual(self.records(), [])

    def test_vocal_presque_vide_pas_de_transcription(self):
        status, body = self.post(b"SHORT-audio")

        self.assertEqual(status, 200)
        self.assertEqual(body["text"], "")
        self.assertEqual(body["rejected"], "empty")
        self.assertEqual(self.records(), [])

    def test_blank_audio_seul_donne_un_texte_vide_rejete(self):
        os.environ["FAKE_TEXT"] = " [BLANK_AUDIO]\n"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"]), (200, "", "empty"))

    def test_silence_apres_nettoyage_whisper_pas_lance(self):
        os.environ["FAKE_FILTER_EMPTY"] = "1"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"], body["speech_ms"]),
                         (200, "", "empty", 0))
        self.assertEqual(self.records(), [])

    def test_nettoyage_en_panne_repli_sur_l_audio_d_origine(self):
        os.environ["FAKE_FILTER_FAIL"] = "1"
        status, body = self.post(b"OGG-audio")
        (info,) = self.records()

        self.assertEqual((status, body["text"], body["rejected"]), (200, "Bonjour le monde", None))
        self.assertEqual(info["frames"], 3 * 16000)

    def test_sortie_de_whisper_illisible(self):
        os.environ["FAKE_RAW"] = "ceci n'est pas du JSON"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["reason"]), (500, "bad_output"))

    def test_requetes_invalides(self):
        self.assertEqual(self.request("GET", "/health")[0], 200)
        self.assertEqual(self.request("GET", "/autre")[0], 404)
        self.assertEqual(self.request("POST", "/autre", body=b"x")[0], 404)
        # Corps trop gros (limite 1000 octets du test).
        status, body = self.post(b"x" * 1001)
        self.assertEqual((status, body["reason"]), (413, "too_big"))
        # Corps vide.
        status, body = self.post(b"")
        self.assertEqual((status, body["reason"]), (400, "invalid_audio"))
        self.assertEqual(self.records(), [])

    def test_sans_content_length(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)

        try:
            connection.putrequest("POST", "/transcribe")
            connection.endheaders()
            response = connection.getresponse()
            self.assertEqual(response.status, 411)
        finally:
            connection.close()

    def test_le_journal_ne_contient_ni_texte_ni_audio(self):
        buffer = io.StringIO()

        with contextlib.redirect_stdout(buffer):
            self.post(b"OGG-audio-SECRET")
            self.post(b"BAD-audio-SECRET")
            os.environ["FAKE_TEXT"] = "Sous-titres réalisés par la communauté d'Amara.org"
            self.post(b"OGG-audio-SECRET")

        output = buffer.getvalue()

        self.assertIn("stt ok", output)
        self.assertIn("stt error", output)
        self.assertIn("confidence=0.9", output)
        self.assertIn("rejected=hallucination", output)
        for forbidden in ("Bonjour", "monde", "SECRET", "127.0.0.1", "Amara", "titres"):
            self.assertNotIn(forbidden, output)


class PostFilterServerTests(ServerCase):
    ENV = {"STT_AUDIO_CTX": "auto"}

    def test_hallucination_rejetee_texte_jamais_renvoye(self):
        for text in ("Sous-titres réalisés para la communauté d'Amara.org",
                     "Merci d'avoir regardé cette vidéo.",
                     "N'oubliez pas de vous abonner !",
                     "Abonnez-vous à la chaîne"):
            os.environ["FAKE_TEXT"] = text
            status, body = self.post(b"OGG-audio")

            self.assertEqual((status, body["text"], body["rejected"]), (200, "", "hallucination"), text)
            self.assertNotIn("raw_text", body)
            self.assertNotIn(text, json.dumps(body, ensure_ascii=False))

    def test_repetition_rejetee(self):
        os.environ["FAKE_TEXT"] = "oui oui oui oui oui"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"]), (200, "", "repetition"))

    def test_debit_invraisemblable_rejete(self):
        os.environ["FAKE_TEXT"] = "bonjour " * 1 + "x" * 150      # 158 caractères pour 3 secondes
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"]), (200, "", "rate_high"))

    def test_debit_trop_faible_rejete_sur_un_vocal_long(self):
        os.environ["FAKE_TEXT"] = "merci"                          # 5 caractères pour 5 secondes
        status, body = self.post(b"FIVE-audio")

        self.assertEqual((status, body["text"], body["rejected"]), (200, "", "rate_low"))

    def test_confiance_exposee(self):
        os.environ["FAKE_P"] = "0.42"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["confidence"]), (200, "Bonjour le monde", 0.42))

    def test_vocal_clair_non_rejete(self):
        os.environ["FAKE_TEXT"] = "c'est fait j'ai sorti les poubelles"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"]),
                         (200, "c'est fait j'ai sorti les poubelles", None))


class ExposeRawTests(ServerCase):
    ENV = {"STT_EXPOSE_RAW": "1"}

    def test_texte_brut_seulement_en_conteneur_d_essai(self):
        os.environ["FAKE_TEXT"] = "Sous-titrage Société Radio-Canada"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["text"], body["rejected"]), (200, "", "hallucination"))
        self.assertEqual(body["raw_text"], "Sous-titrage Société Radio-Canada")


class WhisperCommandTests(unittest.TestCase):
    def test_vad_seulement_si_le_modele_existe(self):
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "vad.bin"
            cfg = stt_server.Config({"STT_VAD_MODEL": str(model)})

            self.assertNotIn("--vad", stt_server.whisper_command(cfg))   # fichier absent : pas de VAD

            model.write_bytes(b"x")

            self.assertIn("--vad", stt_server.whisper_command(cfg))
            self.assertNotIn("--vad", stt_server.whisper_command(
                stt_server.Config({"STT_VAD_MODEL": str(model), "STT_VAD": "0"})))

    def test_temperature_fixe_sans_reprise_si_demande(self):
        self.assertIn("-nf", stt_server.whisper_command(stt_server.Config({"STT_FALLBACK": "0"})))
        self.assertNotIn("-nf", stt_server.whisper_command(stt_server.Config({})))

    def test_plancher_du_contexte_audio(self):
        self.assertEqual(stt_server.audio_context(3, minimum=768), 768)
        self.assertEqual(stt_server.audio_context(20, minimum=768), 1100)
        command = stt_server.whisper_command(stt_server.Config({"STT_AUDIO_CTX_MIN": "512"}), 3)

        self.assertEqual(command[command.index("-ac") + 1], "512")

    def test_sans_amorce_pas_de_contexte(self):
        command = stt_server.whisper_command(stt_server.Config({"STT_PROMPT": ""}))

        self.assertNotIn("--prompt", command)
        self.assertEqual(command[command.index("-mc") + 1], "0")

    def test_amorce_et_budget_de_contexte(self):
        prompt = "a" * 40
        command = stt_server.whisper_command(stt_server.Config({"STT_PROMPT": prompt}))

        self.assertEqual(command[command.index("--prompt") + 1], prompt)
        self.assertEqual(command[command.index("-mc") + 1], str(len(prompt) // 2 + 3))

    def test_parametres_de_la_detection_de_voix(self):
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "vad.bin"
            model.write_bytes(b"x")
            command = stt_server.whisper_command(stt_server.Config({
                "STT_VAD_MODEL": str(model), "STT_VAD_THRESHOLD": "0.6",
                "STT_VAD_MIN_SPEECH_MS": "300", "STT_VAD_MIN_SILENCE_MS": "400",
                "STT_VAD_PAD_MS": "100",
            }))

        self.assertEqual(command[command.index("-vt") + 1], "0.6")
        self.assertEqual(command[command.index("-vspd") + 1], "300")
        self.assertEqual(command[command.index("-vsd") + 1], "400")
        self.assertEqual(command[command.index("-vp") + 1], "100")


class ParseTests(unittest.TestCase):
    def test_json_complet_confiance_moyenne_des_jetons_de_texte(self):
        output = json.dumps({"transcription": [
            {"text": " Bonjour", "tokens": [
                {"text": "[_BEG_]", "p": 0.01}, {"text": " Bon", "p": 0.8},
                {"text": "jour", "p": 0.6}, {"text": "<|endoftext|>", "p": 0.9}]},
            {"text": " tout le monde", "tokens": [{"text": " tout", "p": 1.0}]},
        ]})
        text, confidence = stt_server.parse_whisper_json(output)

        self.assertEqual(text, "Bonjour tout le monde")
        self.assertEqual(confidence, round((0.8 + 0.6 + 1.0) / 3, 3))

    def test_sans_jeton_pas_de_confiance(self):
        text, confidence = stt_server.parse_whisper_json(json.dumps({"transcription": []}))

        self.assertEqual((text, confidence), ("", None))

    def test_sortie_invalide(self):
        for bad in ("", "pas du json", "{}", '{"transcription": 3}'):
            with self.assertRaises(stt_server.TranscriptionError):
                stt_server.parse_whisper_json(bad)

    def test_caracteres_de_controle_toleres(self):
        text, _ = stt_server.parse_whisper_json('{"transcription":[{"text":"a\nb","tokens":[]}]}')

        self.assertEqual(text, "a b")


class JudgeTests(unittest.TestCase):
    cfg = stt_server.Config({})

    def judge(self, text, seconds=4.0):
        return stt_server.judge(text, seconds, self.cfg)

    def test_phrases_du_foyer_jamais_rejetees(self):
        phrases = json.loads((EVAL / "phrases.json").read_text(encoding="utf-8"))["phrases"]

        self.assertGreaterEqual(len(phrases), 15)

        for phrase in phrases:
            words = len(phrase["text"].split())
            seconds = max(1.0, words * 0.45)            # débit naturel d'environ 130 mots par minute
            self.assertIsNone(self.judge(phrase["text"], seconds), phrase["text"])

    def test_mots_courts_legitimes(self):
        for text in ("Oui", "Merci", "c'est fait", "non non", "oui oui oui", "d'accord merci"):
            self.assertIsNone(self.judge(text, 1.0), text)

    def test_hallucinations_connues(self):
        for text in (
            "Sous-titres", "Sous-titrage ST' 501", "Sous-titres réalisés par la communauté d'Amara.org",
            "Sous-titrage Société Radio-Canada", "Merci d'avoir regardé", "Merci d'avoir regardé cette vidéo !",
            "Abonnez-vous", "Abonne-toi à la chaîne", "N'oubliez pas de vous abonner", "Merci à tous",
            "Au revoir.", "À bientôt", "À la prochaine", "Likez et partagez", "Traduction et sous-titrage",
        ):
            self.assertEqual(self.judge(text, 3.0), "hallucination", text)

    def test_texte_vide(self):
        for text in ("", "   ", "...", "!?"):
            self.assertEqual(self.judge(text), "empty", repr(text))

    def test_repetitions(self):
        for text in (
            "non non non non", "oui oui oui oui oui oui",
            "à la maison à la maison à la maison", "je ne sais pas je ne sais pas je ne sais pas",
            "la la la la la",
            "poubelles cuisine poubelles cuisine poubelles cuisine",
        ):
            self.assertEqual(self.judge(text, 6.0), "repetition", text)

    def test_pas_de_fausse_repetition(self):
        for text in ("oui oui", "non non non", "c'est bon c'est fait", "j'ai fait la cuisine et la cuisine du salon"):
            self.assertIsNone(self.judge(text, 3.0), text)

    def test_debit_en_caracteres_par_seconde(self):
        self.assertEqual(self.judge("a" * 200 + " mot", 3.0), "rate_high")
        self.assertIsNone(self.judge("j'ai sorti les poubelles ce soir", 2.0))       # 16 car/s
        # Vocal long et presque muet : texte trop maigre.
        self.assertEqual(self.judge("merci", 6.0), "rate_low")
        # Court : pas de borne basse.
        self.assertIsNone(self.judge("merci", 1.0))

    def test_recopie_du_vocabulaire_d_amorce(self):
        echo = "poubelles lave-vaisselle volets aspirateur serpillière grand ménage"
        self.assertEqual(self.judge(echo, 6.0), "prompt_echo")
        self.assertIsNone(self.judge("j'ai fait la salle de bain et la cuisine", 4.0))

    def test_normalisation_des_mots(self):
        self.assertEqual(stt_server.normalized_words("C'est l'été, Éric-Émile !"),
                         ["c", "est", "l", "ete", "eric", "emile"])


LEXICON_ENV = {"STT_LEXICON": str(STT / "lexicon_fr.txt"),
               "STT_LEXICON_EXTRA": str(STT / "lexicon_extra.txt")}


class LexicalTests(unittest.TestCase):
    """Filtre de plausibilité lexicale, avec le vrai dictionnaire du dépôt."""

    @classmethod
    def setUpClass(cls):
        cls.cfg = stt_server.Config(dict(LEXICON_ENV))
        cls.lexicon = cls.cfg.lexicon()

    def implausible(self, text):
        return stt_server.lexically_implausible(text, self.lexicon)

    def test_dictionnaire_charge(self):
        self.assertGreater(len(self.lexicon), 300000)
        self.assertIn("confirmes", self.lexicon)
        self.assertNotIn("makitzukesse", self.lexicon)

    def test_charabia_rejete(self):
        for text in ("NON SEU MAKITZUKESSE", "makitzukesse", "zorglub", "kessekonfé",
                     "Zorglub bidulac truchemof", "ta kitsu maremba", "Seu makitzu"):
            with self.subTest(text=text):
                self.assertTrue(self.implausible(text))
                self.assertEqual(stt_server.judge(text, 1.6, self.cfg), "lexical")

    def test_signes_et_caracteres_illisibles_rejetes(self):
        for text in ("� . . . . . . d' r", ". . . . . de . . . .", "bonjour �"):
            with self.subTest(text=text):
                self.assertEqual(stt_server.judge(text, 3.0, self.cfg), "lexical")

        for text in ("oui.", "Oui, oui... d'accord !", "18 h 30 ?"):
            with self.subTest(text=text):
                self.assertIsNone(stt_server.judge(text, 3.0, self.cfg))

    def test_francais_accepte_y_compris_les_phrases_courtes(self):
        for text in (
            "Je veux que tu me confirmes quelque chose",
            "Je veux ce que tu me confieras quelque chose si tu comprends ce que je dis",
            "c'est fait", "C'est fait.", "oui", "non", "ok", "ouais", "merci", "euh ben",
            "pas encore", "fini", "Salut Jérôme", "bonjour Alex",
            "J'ai fait la vaisselle à 18h", "je l'ai pas fait", "pas de souci",
            "qu'est-ce que j'ai à faire aujourd'hui", "est-ce que Bruno a sorti les poubelles",
            "Chris a vidé le lave-vaisselle", "demain matin je passe l'aspirateur",
            "Jusqu'à samedi, d'accord", "J'ai nettoyé l'évier et les œufs sont au frigo",
            "Rendez-vous à 9h30 le 13/12",
        ):
            with self.subTest(text=text):
                self.assertFalse(self.implausible(text),
                                 stt_server.unknown_words(text, self.lexicon)[0])

    def test_phrases_du_foyer_jamais_rejetees_par_le_lexique(self):
        phrases = json.loads((EVAL / "phrases.json").read_text(encoding="utf-8"))
        items = phrases if isinstance(phrases, list) else phrases["phrases"]

        for item in items:
            text = item["text"] if isinstance(item, dict) else item
            with self.subTest(text=text):
                self.assertFalse(self.implausible(text))

    def test_seuils(self):
        # Un mot : rejeté s'il est inconnu. Deux : les deux doivent l'être.
        self.assertTrue(self.implausible("blorptz"))
        self.assertFalse(self.implausible("salut blorptz"))
        self.assertTrue(self.implausible("vrouk blorptz"))
        # Trois et plus : 40 % de mots inconnus suffisent, pas un sur trois.
        self.assertFalse(self.implausible("merci beaucoup blorptz"))
        self.assertTrue(self.implausible("merci vrouk blorptz"))
        self.assertFalse(self.implausible("j'ai appelé Vroukine hier soir pour les clés"))
        # Les nombres ne comptent pas.
        self.assertFalse(self.implausible("12 13 14"))
        self.assertFalse(self.implausible(""))

    def test_sans_liste_de_mots_le_filtre_est_eteint(self):
        cfg = stt_server.Config({"STT_LEXICON": "/absent", "STT_LEXICON_EXTRA": "/absent"})

        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertIsNone(cfg.lexicon())

        self.assertIn("lexicon_missing", out.getvalue())
        self.assertIsNone(stt_server.judge("NON SEU MAKITZUKESSE", 1.6, cfg))

    def test_filtre_desactivable(self):
        cfg = stt_server.Config(dict(LEXICON_ENV, STT_LEXICAL="0"))

        self.assertIsNone(stt_server.judge("NON SEU MAKITZUKESSE", 1.6, cfg))


class LexicalServerTests(ServerCase):
    ENV = dict(LEXICON_ENV, STT_AUDIO_CTX="auto")

    def test_charabia_rejete_sans_texte_renvoye(self):
        os.environ["FAKE_TEXT"] = " NON SEU MAKITZUKESSE"
        os.environ["FAKE_P"] = "0.81"
        status, body = self.post(b"OGG")

        self.assertEqual(status, 200)
        self.assertEqual(body["rejected"], "lexical")
        self.assertEqual(body["text"], "")
        self.assertNotIn("raw_text", body)

    def test_phrase_francaise_acceptee(self):
        os.environ["FAKE_TEXT"] = " Je veux que tu me confirmes quelque chose"
        status, body = self.post(b"OGG")

        self.assertEqual(status, 200)
        self.assertIsNone(body["rejected"])
        self.assertEqual(body["text"], "Je veux que tu me confirmes quelque chose")


class DeadlineTests(ServerCase):
    ENV = {"STT_AUDIO_CTX": "auto", "STT_DEADLINE_BASE": "1", "STT_DEADLINE_PER_SECOND": "0.1"}

    def test_plafond_depasse_rejet_motive_et_non_une_panne(self):
        os.environ["FAKE_SLEEP"] = "4"
        started = time.monotonic()
        status, body = self.post(b"OGG")

        self.assertLess(time.monotonic() - started, 3.5)
        self.assertEqual(status, 200)
        self.assertEqual((body["ok"], body["rejected"], body["text"]), (True, "timeout", ""))

        # Le service reste disponible pour le vocal suivant.
        os.environ["FAKE_SLEEP"] = "0"
        status, body = self.post(b"OGG")
        self.assertEqual((status, body["rejected"]), (200, None))

    def test_calcul_du_plafond(self):
        cfg = stt_server.Config({})

        self.assertEqual(cfg.whisper_deadline(1.6), 6.0 + 2.0 * 1.6)
        self.assertEqual(cfg.whisper_deadline(1000), cfg.whisper_timeout)

    def test_reprise_bornee(self):
        command = stt_server.whisper_command(stt_server.Config({}))

        self.assertEqual(command[command.index("-bo") + 1], "1")
        self.assertEqual(command[command.index("-tpi") + 1], "0.4")

        without = stt_server.whisper_command(stt_server.Config({"STT_FALLBACK": "0"}))

        self.assertNotIn("-bo", without)
        self.assertNotIn("-tpi", without)


class QueueTests(ServerCase):
    ENV = {"STT_MAX_QUEUE": "1"}

    def test_un_seul_a_la_fois_file_bornee(self):
        os.environ["FAKE_SLEEP"] = "0.6"
        results = []

        def call():
            results.append(self.post(b"OGG-audio"))

        threads = [threading.Thread(target=call) for _ in range(4)]

        for thread in threads:
            thread.start()
            time.sleep(0.05)

        for thread in threads:
            thread.join(timeout=30)

        statuses = sorted(status for status, _ in results)

        # 1 en cours + 1 en attente acceptés ; les deux autres refusés tout de suite.
        self.assertEqual(statuses, [200, 200, 503, 503])
        self.assertTrue(all(body["reason"] == "busy" for status, body in results if status == 503))

        # Jamais deux transcriptions en même temps.
        runs = sorted(self.records(), key=lambda r: r["start"])

        self.assertEqual(len(runs), 2)
        self.assertGreaterEqual(runs[1]["start"], runs[0]["end"])

        # La file se vide : le service redevient disponible.
        self.assertEqual(self.post(b"OGG-audio")[0], 200)
        self.assertEqual(self.request("GET", "/health")[1]["pending"], 0)


class FailureTests(ServerCase):
    ENV = {"STT_WHISPER_TIMEOUT": "1"}

    def test_delai_depasse(self):
        os.environ["FAKE_SLEEP"] = "3"
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["reason"]), (504, "transcribe_timeout"))
        # Le service reste disponible.
        os.environ["FAKE_SLEEP"] = "0"
        self.assertEqual(self.post(b"OGG-audio")[0], 200)

    def test_whisper_absent(self):
        os.remove(self.cfg.whisper)
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["reason"]), (500, "whisper_unavailable"))

    def test_ffmpeg_absent(self):
        os.remove(self.cfg.ffmpeg)
        status, body = self.post(b"OGG-audio")

        self.assertEqual((status, body["reason"]), (500, "ffmpeg_unavailable"))


class CorpusTests(unittest.TestCase):
    """Le corpus de vocaux de synthèse et le calcul du WER."""

    def test_corpus_complet_et_sans_voix_reelle(self):
        manifest = json.loads((CORPUS / "corpus.json").read_text(encoding="utf-8"))["files"]
        speech = [m for m in manifest if m["kind"] == "speech"]
        noise = [m for m in manifest if m["kind"] == "noise"]

        self.assertGreaterEqual(len({m["reference"] for m in speech}), 15)
        self.assertGreaterEqual(len(noise), 8)
        self.assertTrue(all(m["reference"] == "" for m in noise))
        self.assertTrue(all(m["source"] in ("windows-hortense", "espeak-ng", "synthetic-noise")
                            for m in manifest))

        if not any(CORPUS.glob("*.ogg")):
            self.skipTest("fichiers audio de synthèse non publiés")

        for item in manifest:
            self.assertTrue((CORPUS / item["file"]).is_file(), item["file"])

    def test_wer(self):
        self.assertEqual(voice_score.wer("c'est fait", "c'est fait"), (0, 3))
        self.assertEqual(voice_score.wer("j'ai vidé le lave-vaisselle", "j'ai vide le lave vaisselle"), (1, 6))
        self.assertEqual(voice_score.wer("a b c d", ""), (4, 4))
        self.assertEqual(voice_score.wer("a b", "a x b"), (1, 2))


class FilesTests(unittest.TestCase):
    """Garde-fous du conteneur : épinglage, réseau, mémoire, aucune sortie."""

    def test_dockerfile_epingle_les_sources_et_les_modeles(self):
        text = (STT / "Dockerfile").read_text(encoding="utf-8")

        self.assertRegex(text, r"WHISPER_VERSION=v\d+\.\d+\.\d+")
        self.assertRegex(text, r"WHISPER_SHA256=[0-9a-f]{64}")
        self.assertRegex(text, r"MODEL_REVISION=[0-9a-f]{40}")
        self.assertRegex(text, r"MODEL_SMALL_SHA256=[0-9a-f]{64}")
        self.assertRegex(text, r"MODEL_MEDIUM_SHA256=[0-9a-f]{64}")
        self.assertRegex(text, r"VAD_REVISION=[0-9a-f]{40}")
        self.assertRegex(text, r"VAD_SHA256=[0-9a-f]{64}")
        self.assertEqual(text.count("sha256sum -c"), 3)       # sources, modèle, détection de voix
        self.assertIn("ggml-silero-v6.2.0.bin", text)
        self.assertIn("COPY --from=build /src/lexicon_fr.txt /opt/stt/", text)
        self.assertIn("STT_MODEL_NAME=small-q5_1", text)
        self.assertIn("medium-q5_0", text)
        self.assertIn("ffmpeg", text)
        self.assertIn("STT_LANGUAGE=fr", text)
        self.assertIn("USER stt", text)
        self.assertNotIn("CUDA=ON", text)

    def test_compose_stt_sans_reseau_sortant_memoire_plafonnee(self):
        try:
            import yaml
        except ImportError:  # pragma: no cover
            self.skipTest("PyYAML absent")

        compose = yaml.safe_load((ROOT / "compose.yaml").read_text(encoding="utf-8"))
        service = compose["services"]["stt"]

        # Réseau interne seulement : jamais le réseau par défaut, aucun port publié.
        self.assertEqual(service["networks"], ["laya_internal"])
        self.assertTrue(compose["networks"]["laya_internal"]["internal"])
        self.assertNotIn("ports", service)
        self.assertEqual(service["container_name"], "housekeeper-stt")
        self.assertEqual(service["mem_limit"], service["memswap_limit"])
        self.assertEqual(service["mem_limit"], "1536m")           # small q5_1 (pic mesuré 530 Mo)
        config = stt_server.Config(service["environment"])
        # Plafond de durée : moins de 15 s pour un vocal très court, et sous le
        # délai de l'agent (120 s) pour le vocal le plus long.
        self.assertLessEqual(config.whisper_deadline(1.6), 15)
        self.assertLess(config.whisper_deadline(60), config.whisper_timeout)
        self.assertEqual((config.beam_size, config.audio_ctx_min), (5, 512))
        self.assertTrue(service["read_only"])
        self.assertEqual(service["cap_drop"], ["ALL"])
        self.assertNotIn("env_file", service)
        self.assertNotIn("volumes", service)
        self.assertEqual(service["environment"]["STT_AUDIO_CTX"], "auto")

        # Les autres services ne connaissent pas le conteneur de transcription.
        self.assertNotIn("stt", json.dumps(compose["services"]["ai-agent"]))

        self.assertEqual(set(compose["services"]), {"ai-agent", "stt"})

    def test_dockerignore_et_image_agent_inchanges(self):
        # Le code du conteneur n'est pas dans le contexte de l'image de l'agent.
        self.assertFalse((ROOT / "app" / "stt").exists())
        agent_dockerfile = (ROOT / "app" / "Dockerfile").read_text(encoding="utf-8")
        self.assertNotIn("ffmpeg", agent_dockerfile)
        self.assertNotIn("whisper", agent_dockerfile)

    def test_interrupteur_voice_transcribe(self):
        sys.path.insert(0, str(ROOT / "engine"))
        import obligation_rules as rules

        config = rules.load_config()

        self.assertIn("voice.transcribe", rules.switch_names(config))
        self.assertIn("voice.transcribe", config["global_switches"])

    def test_voice_json_prudent(self):
        data = json.loads((ROOT / "config" / "voice.json").read_text(encoding="utf-8"))

        self.assertEqual(data["group_scope"], "direct_only")
        self.assertEqual(data["max_seconds"], 60)
        self.assertEqual(data["stt_url"], "http://stt:8080")
        # Seuil de confiance en dessous duquel l'agent demande confirmation.
        self.assertTrue(0 < data["min_confidence"] <= 1)
        self.assertGreaterEqual(data["unclear_replies_per_hour"], 1)
        # Capture locale : seulement Alex, 48 h au plus (l'interrupteur
        # « enabled » peut être allumé pour un essai, il n'est pas vérifié ici).
        self.assertEqual(data["capture"]["member_names"], ["Alex"])
        self.assertTrue(0 < data["capture"]["retention_hours"] <= 48)
        self.assertIsInstance(data["capture"]["enabled"], bool)


if __name__ == "__main__":
    unittest.main()
