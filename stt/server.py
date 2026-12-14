#!/usr/bin/env python3
"""Service local de transcription des messages vocaux (conteneur housekeeper-stt).

Reçoit un vocal (OGG/Opus tel que livré par WhatsApp) en POST /transcribe, le
convertit en 16 kHz mono avec ffmpeg, le nettoie (filtre passe-haut, retrait du
silence de début et de fin, normalisation du volume), le transcrit avec
whisper.cpp (whisper-cli, français forcé, détection de voix Silero, vocabulaire
du foyer en amorce), puis juge le résultat avec un post-filtre déterministe
(vide, phrase d'hallucination connue, répétition, débit invraisemblable, trop
de mots qui ne sont pas du français) et renvoie le texte, un indicateur de
confiance et le motif d'un éventuel rejet. Un plafond de durée par vocal
(STT_DEADLINE_BASE + STT_DEADLINE_PER_SECOND par seconde de voix) arrête whisper
et rejette le vocal (motif timeout) au lieu de faire attendre.

Garanties :
- l'audio ne touche jamais le disque : il passe par des tubes (stdin et stdout
  de ffmpeg, stdin et stdout de whisper-cli), puis la mémoire est libérée ;
- un seul vocal est traité à la fois ; la file d'attente est bornée
  (STT_MAX_QUEUE vocaux en attente), au-delà la réponse est immédiate (503) ;
- durée bornée (STT_MAX_SECONDS) et taille bornée (STT_MAX_BYTES) ;
- le journal ne contient jamais le texte ni l'audio ni l'adresse de l'appelant,
  seulement des durées, des nombres et des codes ;
- un texte rejeté n'est jamais renvoyé (texte vide et motif), sauf dans un
  conteneur d'essai explicitement lancé avec STT_EXPOSE_RAW=1 ;
- aucune dépendance réseau : le serveur n'appelle personne.

Bibliothèque standard seulement.
"""

import io
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import unicodedata
import wave
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SAMPLE_RATE = 16000
BYTES_PER_SECOND = SAMPLE_RATE * 2  # s16le mono
MAX_TEXT_CHARS = 2000
MIN_AUDIO_SECONDS = 0.3

# Vocabulaire du foyer donné à whisper en amorce du décodage (liste de mots, pas
# une phrase : une phrase entière serait recopiée sur un vocal vide). « c'est
# fait » est EN TÊTE : placé en fin d'amorce, whisper le tient pour déjà dit et
# le supprime au début du vocal (mesuré : voir docs/GUIDE-TESTS.md).
DEFAULT_PROMPT = (
    "c'est fait, Alex, Bruno, Chris, poubelles, lave-vaisselle, volets, "
    "aspirateur, serpillière, grand ménage, salle de bain, cuisine, salon, "
    "toilettes, textiles"
)

# Chaîne ffmpeg appliquée au PCM 16 kHz : passe-haut (ronflements), retrait du
# silence de début puis de fin (200 ms conservées de chaque côté), volume
# normalisé. Un silence total donne une sortie vide : whisper n'est pas lancé.
DEFAULT_AUDIO_FILTER = (
    "highpass=f=100,"
    "silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB"
    ":start_silence=0.2:detection=rms,"
    "areverse,"
    "silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB"
    ":start_silence=0.2:detection=rms,"
    "areverse,"
    "dynaudnorm=f=250:g=5:p=0.95:m=10"
)

# Phrases que whisper invente sur du silence ou du bruit (sous-titres, fins de
# vidéo). Comparées sans accents, sans ponctuation, en minuscules.
HALLUCINATION_MARKERS = (
    "sous titr", "amara", "abonnez vous", "abonne toi", "vous abonner",
    "n oubliez pas de vous", "merci d avoir regarde", "la chaine youtube",
    "likez", "radio canada", "st 501", "traduction et sous",
)
HALLUCINATION_PHRASES = frozenset({
    "merci a tous", "merci de votre attention", "merci pour votre attention",
    "a bientot", "a tres bientot", "a la prochaine", "au revoir", "tchao",
    "ciao", "bonne soiree", "bonne journee", "bon appetit", "musique",
    "applaudissements", "rires", "silence", "fin", "la fin", "bisous",
    "a la prochaine video", "dans la prochaine video",
})


class Config:
    def __init__(self, env=None):
        env = os.environ if env is None else env

        def integer(name, default, minimum=1):
            try:
                value = int(env.get(name, default))
            except (TypeError, ValueError):
                value = default
            return max(minimum, value)

        def number(name, default, minimum=0.0, maximum=None):
            try:
                value = float(env.get(name, default))
            except (TypeError, ValueError):
                value = float(default)
            value = max(minimum, value)
            return value if maximum is None else min(maximum, value)

        def flag(name, default):
            return str(env.get(name, default)).strip().lower() in ("1", "true", "yes", "on")

        self.port = integer("STT_PORT", 8080)
        self.model = env.get("STT_MODEL", "/opt/stt/model.bin")
        self.model_label = env.get("STT_MODEL_LABEL", "inconnu")
        self.whisper = env.get("WHISPER_BIN", "/opt/stt/whisper-cli")
        self.ffmpeg = env.get("FFMPEG_BIN", "/usr/bin/ffmpeg")
        self.threads = integer("STT_THREADS", 4)
        self.language = env.get("STT_LANGUAGE", "fr")
        self.max_seconds = integer("STT_MAX_SECONDS", 65)
        self.max_bytes = integer("STT_MAX_BYTES", 2 * 1024 * 1024)
        self.max_queue = integer("STT_MAX_QUEUE", 2, minimum=0)
        self.ffmpeg_timeout = integer("STT_FFMPEG_TIMEOUT", 20)
        self.whisper_timeout = integer("STT_WHISPER_TIMEOUT", 120)
        self.beam_size = integer("STT_BEAM_SIZE", 1)
        # « auto » (défaut) : contexte de l'encodeur réduit à la durée du vocal,
        # beaucoup plus rapide sur un vocal court ; « full » : contexte complet de
        # 30 secondes, le plus lent.
        self.audio_ctx = env.get("STT_AUDIO_CTX", "auto")
        if self.audio_ctx not in ("full", "auto"):
            self.audio_ctx = "auto"
        # Plancher du contexte réduit (50 par seconde de voix) : plus il est haut,
        # plus la transcription est fidèle et plus elle est lente.
        self.audio_ctx_min = integer("STT_AUDIO_CTX_MIN", 256)
        self.socket_timeout = integer("STT_SOCKET_TIMEOUT", 30)

        # Réglages de décodage contre les hallucinations.
        self.prompt = env.get("STT_PROMPT", DEFAULT_PROMPT).strip()
        self.no_speech_thold = number("STT_NO_SPEECH_THOLD", 0.5, 0.0, 1.0)
        # Température de départ fixe à 0 ; reprise à température plus haute
        # seulement si le décodage échoue (boucle, entropie trop haute). Mesuré :
        # sans reprise, une boucle de répétitions est rejetée par le post-filtre
        # mais la phrase est perdue ; avec reprise, elle est transcrite.
        self.fallback = flag("STT_FALLBACK", "1")
        # Reprise bornée : un seul candidat par température (-bo) et un pas de
        # température de 0,4 (trois essais au plus : 0, 0,4, 0,8). Par défaut,
        # whisper fait six essais de cinq candidats : sur un vocal court qui boucle,
        # cela dépassait 11 secondes pour 1,6 seconde de voix.
        self.best_of = integer("STT_BEST_OF", 1)
        self.temperature_step = number("STT_TEMPERATURE_STEP", 0.4, 0.05, 1.0)
        # Plafond de durée de whisper pour un vocal : base + coefficient par seconde
        # de voix, borné par STT_WHISPER_TIMEOUT. Dépassé : whisper est arrêté et le
        # vocal est rejeté (motif « timeout »), jamais d'attente sans fin.
        self.deadline_base = number("STT_DEADLINE_BASE", 6.0, 1.0)
        self.deadline_per_second = number("STT_DEADLINE_PER_SECOND", 2.0, 0.1)
        self.vad = flag("STT_VAD", "1")
        self.vad_model = env.get("STT_VAD_MODEL", "/opt/stt/vad.bin")
        self.vad_threshold = number("STT_VAD_THRESHOLD", 0.5, 0.05, 0.95)
        self.vad_min_speech_ms = integer("STT_VAD_MIN_SPEECH_MS", 200)
        self.vad_min_silence_ms = integer("STT_VAD_MIN_SILENCE_MS", 250)
        self.vad_pad_ms = integer("STT_VAD_PAD_MS", 150, minimum=0)

        # Prétraitement ffmpeg ; chaîne vide : aucun filtre.
        self.preprocess = flag("STT_PREPROCESS", "1")
        self.audio_filter = env.get("STT_AUDIO_FILTER", DEFAULT_AUDIO_FILTER)

        # Post-filtre : débit (caractères par seconde de voix) invraisemblable.
        self.max_cps = number("STT_MAX_CPS", 30.0, 5.0)
        self.min_cps = number("STT_MIN_CPS", 2.0, 0.0)
        self.min_cps_seconds = number("STT_MIN_CPS_SECONDS", 4.0, 1.0)

        # Filtre de plausibilité lexicale : part de mots qui ne sont pas du français
        # (dictionnaire embarqué + vocabulaire du foyer) à partir de laquelle la
        # transcription est rejetée.
        self.lexical = flag("STT_LEXICAL", "1")
        self.lexicon_file = env.get("STT_LEXICON", "/opt/stt/lexicon_fr.txt")
        self.lexicon_extra_file = env.get("STT_LEXICON_EXTRA", "/opt/stt/lexicon_extra.txt")
        self.lexical_max_unknown = number("STT_LEXICAL_MAX_UNKNOWN", 0.4, 0.1, 1.0)
        self._lexicon = None

        # Conteneur d'essai seulement : renvoyer aussi le texte brut rejeté.
        self.expose_raw = flag("STT_EXPOSE_RAW", "0")

    def vad_active(self):
        return self.vad and os.path.isfile(self.vad_model)

    def whisper_deadline(self, speech_seconds):
        """Durée maximale de whisper pour ce vocal (secondes)."""
        return min(float(self.whisper_timeout),
                   self.deadline_base + self.deadline_per_second * speech_seconds)

    def lexicon(self):
        """Mots connus (ensemble) ou None si le filtre est éteint ou sans liste."""
        if not self.lexical:
            return None

        if self._lexicon is None:
            self._lexicon = load_lexicon(self.lexicon_file, self.lexicon_extra_file)

        return self._lexicon or None


def log(event, **fields):
    """Une ligne par événement, jamais de texte transcrit ni d'identifiant."""
    parts = " ".join(f"{key}={value}" for key, value in fields.items())
    print(f"stt {event} {parts}".rstrip(), flush=True)


class TranscriptionError(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


# Annotations de sons que whisper ajoute parfois : [BLANK_AUDIO], [Musique], (rires)...
_ANNOTATION = re.compile(r"\[[^\]]{0,40}\]|\([^)]{0,40}\)")


def clean_text(raw):
    text = _ANNOTATION.sub(" ", raw or "")
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_TEXT_CHARS]


def normalized_words(text):
    """Mots en minuscules, sans accents ni ponctuation (apostrophes et tirets
    séparent les mots)."""
    decomposed = unicodedata.normalize("NFD", (text or "").lower())
    stripped = "".join(c for c in decomposed if unicodedata.category(c) != "Mn")
    return re.findall(r"[a-z0-9]+", stripped)


# ============================================================
# POST-FILTRE DÉTERMINISTE
# ============================================================

def is_known_hallucination(words):
    joined = " ".join(words)

    if joined in HALLUCINATION_PHRASES:
        return True

    return any(marker in joined for marker in HALLUCINATION_MARKERS)


def has_repetition(words):
    """Un même mot quatre fois de suite, un même groupe de mots trois fois de
    suite, un mot qui domine un texte assez long, ou très peu de mots distincts."""
    n = len(words)

    if n < 3:
        return False

    run = 1

    for i in range(1, n):
        run = run + 1 if words[i] == words[i - 1] else 1

        if run >= 4:
            return True

    for size in range(2, min(8, n // 3) + 1):
        for start in range(0, n - 3 * size + 1):
            chunk = words[start:start + size]

            if words[start + size:start + 2 * size] == chunk and \
                    words[start + 2 * size:start + 3 * size] == chunk:
                return True

    if n >= 8 and Counter(words).most_common(1)[0][1] / n >= 0.5:
        return True

    return n >= 10 and len(set(words)) / n < 0.35


def longest_shared_run(words, reference):
    """Plus longue suite de mots consécutifs commune à deux listes de mots."""
    best = 0
    previous = [0] * (len(reference) + 1)

    for word in words:
        current = [0] * (len(reference) + 1)

        for j, other in enumerate(reference, start=1):
            if word == other:
                current[j] = previous[j - 1] + 1
                best = max(best, current[j])

        previous = current

    return best


# ------------------------------------------------------------
# Plausibilité lexicale : une transcription dont une grande part des mots n'est
# pas du français (charabia phonétique, mots inventés) est rejetée. Listes
# locales, aucun réseau : lexicon_fr.txt (dictionnaire, trois lettres et plus,
# sans accents) et lexicon_extra.txt (foyer, familier, mots d'usage). Les mots
# d'une ou deux lettres viennent de la liste fermée ci-dessous.
# ------------------------------------------------------------

SHORT_WORDS = frozenset(
    "a y an ai as au ca ce de du eh en es et eu ha he il je la le ma me ne ni nu "
    "oh on or os ou pu qu sa se si ta te tu un va vu lu su ok hm mm "
    "h m g l km kg cl".split()
)
ELISIONS = frozenset(
    "c d j l m n s t qu jusqu lorsqu puisqu quoiqu quelqu presqu".split()
)

_UNACCENT_PAIRS = str.maketrans({"œ": "oe", "Œ": "oe", "æ": "ae", "Æ": "ae"})
_LEX_TOKEN = re.compile(r"[a-z]+(?:['’\-][a-z]+)*")


def fold_word(text):
    """Minuscules, « œ » en « oe », sans accents."""
    decomposed = unicodedata.normalize("NFD", (text or "").translate(_UNACCENT_PAIRS).lower())
    return "".join(c for c in decomposed if unicodedata.category(c) != "Mn")


def load_lexicon(*files):
    """Ensemble des mots des fichiers (un par ligne, # = commentaire). Un fichier
    absent ou illisible est ignoré ; sans aucun mot, le filtre est éteint."""
    words = set()

    for path in files:
        try:
            with open(path, encoding="utf-8") as handle:
                for line in handle:
                    word = line.strip()

                    if word and not word.startswith("#"):
                        words.add(fold_word(word))
        except OSError:
            log("lexicon_missing", file=os.path.basename(str(path)))

    return frozenset(words)


def lexical_tokens(text):
    """Mots du texte à contrôler : sans accents, sans les nombres ni les mots
    mêlés de chiffres (heures, quantités)."""
    folded = fold_word(re.sub(r"\S*\d\S*", " ", text or ""))

    return _LEX_TOKEN.findall(folded)


def word_known(token, lexicon):
    """Un mot est connu si chacune de ses parties (séparées par tiret ou
    apostrophe) est un petit mot de la liste fermée, une élision, ou un mot du
    lexique."""
    if token in lexicon:
        return True

    parts = [part for part in re.split(r"['’\-]", token) if part]

    return bool(parts) and all(
        part in lexicon or part in SHORT_WORDS or part in ELISIONS for part in parts
    )


def unknown_words(text, lexicon):
    """(mots inconnus, nombre de mots contrôlés)."""
    tokens = lexical_tokens(text)

    return [t for t in tokens if not word_known(t, lexicon)], len(tokens)


def is_garbled(text):
    """Caractère illisible, ou moins d'une lettre ou d'un chiffre sur deux
    caractères (suite de points et de signes) : ce n'est pas une phrase."""
    if "�" in text:
        return True

    visible = [c for c in text if not c.isspace()]

    return bool(visible) and sum(c.isalnum() for c in visible) / len(visible) < 0.5


def lexically_implausible(text, lexicon, max_unknown=0.4):
    """Vrai si la part de mots inconnus est trop grande pour du français.

    Un seul mot : rejeté s'il est inconnu. Deux mots : rejetés si les deux sont
    inconnus (un prénom inconnu dans « salut Jérôme » ne suffit pas). Trois mots
    et plus : rejetés dès que la part inconnue atteint max_unknown (0,4)."""
    unknown, total = unknown_words(text, lexicon)

    if total == 0:
        return False

    if total == 1:
        return len(unknown) == 1

    if total == 2:
        return len(unknown) == 2

    return len(unknown) / total >= max_unknown


def judge(text, speech_seconds, cfg):
    """Motif de rejet d'une transcription, ou None si elle est acceptable.

    Motifs : empty, hallucination, repetition, prompt_echo, lexical, rate_high,
    rate_low. (Le motif timeout est posé par transcribe, sur dépassement du
    plafond de durée de whisper.)
    """
    words = normalized_words(text)

    if not words:
        return "empty"

    if is_known_hallucination(words):
        return "hallucination"

    if has_repetition(words):
        return "repetition"

    # Recopie du vocabulaire donné en amorce (typique d'un silence ou d'un bruit).
    if cfg.prompt and longest_shared_run(words, normalized_words(cfg.prompt)) >= 5:
        return "prompt_echo"

    lexicon = cfg.lexicon()

    if lexicon and (is_garbled(text) or
                    lexically_implausible(text, lexicon, cfg.lexical_max_unknown)):
        return "lexical"

    chars = len(text)
    cps = chars / max(0.5, speech_seconds)

    if cps > cfg.max_cps:
        return "rate_high"

    if speech_seconds >= cfg.min_cps_seconds and cps < cfg.min_cps:
        return "rate_low"

    return None


# ============================================================
# AUDIO
# ============================================================

def convert_to_pcm(audio, cfg):
    """OGG/Opus (ou autre) -> PCM s16le 16 kHz mono, en mémoire."""
    command = [
        cfg.ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", "pipe:0",
        # Une seconde de plus que la limite : de quoi reconnaître un vocal trop long.
        "-t", str(cfg.max_seconds + 1),
        "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1",
    ]

    try:
        done = subprocess.run(
            command, input=audio, capture_output=True, timeout=cfg.ffmpeg_timeout
        )
    except subprocess.TimeoutExpired:
        raise TranscriptionError(504, "convert_timeout")
    except OSError:
        raise TranscriptionError(500, "ffmpeg_unavailable")

    if done.returncode != 0 or not done.stdout:
        raise TranscriptionError(400, "invalid_audio")

    return done.stdout


def clean_audio(pcm, cfg):
    """Passe-haut, retrait du silence de début et de fin, normalisation.

    Retourne le PCM nettoyé (éventuellement vide : silence total). En cas de
    panne de ffmpeg, le PCM d'origine est conservé : mieux vaut un vocal non
    nettoyé que pas de vocal.
    """
    if not cfg.preprocess or not cfg.audio_filter:
        return pcm

    command = [
        cfg.ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
        "-af", cfg.audio_filter,
        "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1",
    ]

    try:
        done = subprocess.run(
            command, input=pcm, capture_output=True, timeout=cfg.ffmpeg_timeout
        )
    except (subprocess.TimeoutExpired, OSError):
        return pcm

    if done.returncode != 0:
        return pcm

    return done.stdout


def pcm_to_wav(pcm):
    buffer = io.BytesIO()

    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SAMPLE_RATE)
        wav.writeframes(pcm)

    return buffer.getvalue()


def audio_context(seconds, minimum=256):
    """Taille du contexte de l'encodeur pour un vocal de cette durée (50 par seconde,
    marge de 2 secondes, 1500 au plus : le contexte complet de 30 secondes)."""
    return min(1500, max(minimum, int(min(seconds, 30) * 50) + 100))


def prompt_context(prompt):
    """Budget de contexte (-mc) qui garde tout le vocabulaire d'amorce mais laisse
    très peu de place au texte des fenêtres précédentes. Le français fait au moins
    deux caractères par jeton : la moitié de la longueur est un majorant sûr."""
    return len(prompt) // 2 + 3


def whisper_command(cfg, seconds=30):
    # « -ojf -of - » : JSON complet (probabilité de chaque jeton) sur la sortie
    # standard, aucun fichier. Température fixe à 0, sans reprise à température
    # plus haute (« -nf »), qui boucle volontiers sur du bruit.
    command = [
        cfg.whisper, "-m", cfg.model, "-f", "-", "-l", cfg.language,
        "-t", str(cfg.threads), "-bs", str(cfg.beam_size),
        "-nt", "-np", "-sns", "-ojf", "-of", "-",
        "-tp", "0", "-nth", f"{cfg.no_speech_thold:g}",
    ]

    if cfg.fallback:
        command += ["-bo", str(cfg.best_of), "-tpi", f"{cfg.temperature_step:g}"]
    else:
        command.append("-nf")

    if cfg.prompt:
        # L'amorce est rejouée à chaque fenêtre ; le texte des fenêtres précédentes
        # n'est (quasi) pas repris : « -mc 0 » supprimerait aussi l'amorce.
        command += ["--prompt", cfg.prompt, "--carry-initial-prompt",
                    "-mc", str(prompt_context(cfg.prompt))]
    else:
        command += ["-mc", "0"]

    if cfg.vad_active():
        command += [
            "--vad", "-vm", cfg.vad_model, "-vt", f"{cfg.vad_threshold:g}",
            "-vspd", str(cfg.vad_min_speech_ms), "-vsd", str(cfg.vad_min_silence_ms),
            "-vp", str(cfg.vad_pad_ms),
        ]

    if cfg.audio_ctx == "auto":
        command += ["-ac", str(audio_context(seconds, cfg.audio_ctx_min))]

    return command


_SPECIAL_TOKEN = re.compile(r"^(\[_.*_\]|<\|.*\|>)$")


def parse_whisper_json(output):
    """(texte, confiance) depuis le JSON complet de whisper-cli.

    La confiance est la probabilité moyenne des jetons de texte (de 0 à 1), ou
    None s'il n'y en a pas. Lève TranscriptionError si la sortie est illisible.
    """
    try:
        data = json.loads(output, strict=False)
        segments = data["transcription"]

        if not isinstance(segments, list):
            raise TypeError("transcription")
    except (ValueError, KeyError, TypeError):
        raise TranscriptionError(500, "bad_output")

    texts = []
    probabilities = []

    for segment in segments:
        if not isinstance(segment, dict):
            continue

        texts.append(str(segment.get("text", "")))

        for token in segment.get("tokens", []) or []:
            if not isinstance(token, dict):
                continue

            piece = str(token.get("text", ""))
            probability = token.get("p")

            if _SPECIAL_TOKEN.match(piece.strip()) or not isinstance(probability, (int, float)):
                continue

            probabilities.append(float(probability))

    confidence = round(sum(probabilities) / len(probabilities), 3) if probabilities else None

    return clean_text(" ".join(texts)), confidence


class DeadlineExceeded(Exception):
    """whisper a dépassé le plafond de durée de ce vocal (arrêté)."""


def run_whisper(wav, cfg, seconds=30):
    command = whisper_command(cfg, seconds)
    deadline = cfg.whisper_deadline(seconds)

    try:
        done = subprocess.run(
            command, input=wav, capture_output=True, timeout=deadline
        )
    except subprocess.TimeoutExpired:
        # Plafond du vocal atteint : rejet motivé (pas une panne). Le plafond
        # absolu STT_WHISPER_TIMEOUT reste une erreur de service.
        if deadline < cfg.whisper_timeout:
            raise DeadlineExceeded()

        raise TranscriptionError(504, "transcribe_timeout")
    except OSError:
        raise TranscriptionError(500, "whisper_unavailable")

    if done.returncode != 0:
        raise TranscriptionError(500, "transcribe_failed")

    return parse_whisper_json(done.stdout.decode("utf-8", errors="replace"))


def transcribe(audio, cfg):
    """Retourne un dictionnaire : text (vide si rejeté), rejected (motif ou None),
    confidence, audio_ms (durée reçue), speech_ms (durée après nettoyage), raw.
    Lève TranscriptionError."""
    pcm = convert_to_pcm(audio, cfg)
    seconds = len(pcm) / BYTES_PER_SECOND

    if seconds > cfg.max_seconds:
        raise TranscriptionError(413, "too_long")

    audio_ms = int(seconds * 1000)
    result = {"text": "", "rejected": None, "confidence": None,
              "audio_ms": audio_ms, "speech_ms": audio_ms, "raw": None}

    if seconds < MIN_AUDIO_SECONDS:
        result["rejected"] = "empty"
        return result

    pcm = clean_audio(pcm, cfg)
    speech_seconds = len(pcm) / BYTES_PER_SECOND
    result["speech_ms"] = int(speech_seconds * 1000)

    # Rien (silence) une fois nettoyé : inutile de lancer whisper.
    if speech_seconds < MIN_AUDIO_SECONDS:
        result["rejected"] = "empty"
        return result

    try:
        text, confidence = run_whisper(pcm_to_wav(pcm), cfg, speech_seconds)
    except DeadlineExceeded:
        result["rejected"] = "timeout"
        return result

    result["confidence"] = confidence
    result["raw"] = text
    reason = judge(text, speech_seconds, cfg)

    if reason:
        result["rejected"] = reason
    else:
        result["text"] = text

    return result


class Gate:
    """Un seul traitement à la fois, file d'attente bornée."""

    def __init__(self, max_queue):
        self._max_queue = max_queue
        self._mutex = threading.Lock()
        self._processing = threading.Lock()
        self._pending = 0

    def try_enter(self):
        with self._mutex:
            if self._pending >= 1 + self._max_queue:
                return False
            self._pending += 1
            return True

    def leave(self):
        with self._mutex:
            self._pending -= 1

    @property
    def pending(self):
        with self._mutex:
            return self._pending

    def processing(self):
        return self._processing


class Handler(BaseHTTPRequestHandler):
    server_version = "housekeeper-stt"
    sys_version = ""

    def setup(self):
        self.timeout = self.server.cfg.socket_timeout
        super().setup()

    # Aucune ligne d'accès : elle contiendrait l'adresse de l'appelant.
    def log_message(self, *args):
        pass

    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "pending": self.server.gate.pending})
        else:
            self._send(404, {"ok": False, "reason": "not_found"})

    def do_POST(self):
        cfg = self.server.cfg
        gate = self.server.gate

        if self.path != "/transcribe":
            return self._send(404, {"ok": False, "reason": "not_found"})

        # File pleine : réponse immédiate, le corps n'est même pas lu.
        if not gate.try_enter():
            log("busy")
            return self._send(503, {"ok": False, "reason": "busy"})

        try:
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                return self._send(411, {"ok": False, "reason": "length_required"})

            if length <= 0:
                return self._send(400, {"ok": False, "reason": "invalid_audio"})

            if length > cfg.max_bytes:
                return self._send(413, {"ok": False, "reason": "too_big"})

            audio = self.rfile.read(length)

            if len(audio) != length:
                return self._send(400, {"ok": False, "reason": "invalid_audio"})

            with gate.processing():
                started = time.monotonic()

                try:
                    result = transcribe(audio, cfg)
                except TranscriptionError as error:
                    log("error", reason=error.reason, status=error.status)
                    return self._send(error.status, {"ok": False, "reason": error.reason})
                except Exception:
                    log("error", reason="internal", status=500)
                    return self._send(500, {"ok": False, "reason": "internal"})
                finally:
                    audio = None

                took_ms = int((time.monotonic() - started) * 1000)
                text = result["text"]
                log("ok", audio_ms=result["audio_ms"], speech_ms=result["speech_ms"],
                    took_ms=took_ms, chars=len(text),
                    confidence=result["confidence"] if result["confidence"] is not None else "none",
                    rejected=result["rejected"] or "none")
                payload = {
                    "ok": True, "text": text, "audio_ms": result["audio_ms"],
                    "speech_ms": result["speech_ms"], "took_ms": took_ms,
                    "confidence": result["confidence"], "rejected": result["rejected"],
                }

                if cfg.expose_raw:
                    payload["raw_text"] = result["raw"]

                self._send(200, payload)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            gate.leave()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 8

    def __init__(self, address, cfg):
        super().__init__(address, Handler)
        self.cfg = cfg
        self.gate = Gate(cfg.max_queue)


def make_server(cfg=None, host="0.0.0.0", port=None):
    cfg = cfg or Config()
    return Server((host, cfg.port if port is None else port), cfg)


def main():
    cfg = Config()
    lexicon = cfg.lexicon()  # chargé une fois au démarrage
    server = make_server(cfg)

    def stop(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    log("start", port=cfg.port, model=cfg.model_label, threads=cfg.threads,
        queue=cfg.max_queue, max_seconds=cfg.max_seconds, audio_ctx=cfg.audio_ctx,
        vad="on" if cfg.vad_active() else "off",
        preprocess="on" if cfg.preprocess and cfg.audio_filter else "off",
        prompt="on" if cfg.prompt else "off",
        lexical=len(lexicon) if lexicon else "off",
        deadline=f"{cfg.deadline_base:g}+{cfg.deadline_per_second:g}x")

    try:
        server.serve_forever()
    finally:
        server.server_close()
        log("stop")


if __name__ == "__main__":
    sys.exit(main())
