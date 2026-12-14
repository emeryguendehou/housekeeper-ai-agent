// Messages vocaux WhatsApp : reconnaissance locale (interrupteur voice.transcribe).
//
// Ce module ne fait aucun envoi WhatsApp et ne lit aucune base. Il fournit :
// - la configuration (config/voice.json), validée, fermée en cas de doute ;
// - la lecture des métadonnées d'un vocal (durée, taille, transfert, mentions,
//   message cité), sans rien télécharger ;
// - le client du conteneur housekeeper-stt (POST du vocal en mémoire, réponse
//   JSON), sans journal du texte, avec repli silencieux et disjoncteur ;
// - un petit plafond pour les réponses fixes (« vocal trop long », « vocal non
//   compris », « confirmation demandée »).
//
// L'audio n'est jamais écrit sur disque par l'agent : il reste en mémoire le
// temps de la requête. Le seul hôte accepté est le conteneur local.
//
// Éteint (interrupteur voice.transcribe absent ou éteint), rien de ceci n'est
// appelé : les vocaux restent ignorés et le prompt de Gemini est inchangé.

import { readFileSync } from 'node:fs';

import { normalizeJid } from './groupGate.js';
import { normalizeCaptureConfig } from './voiceCapture.js';

export const VOICE_SWITCH = 'voice.transcribe';

export const VOICE_CONFIG_FILE =
  process.env.HOUSEKEEPER_VOICE_FILE || '/app/config/voice.json';

// Seule ligne ajoutée au contexte de Gemini, et seulement pour un message issu
// d'un vocal (donc seulement interrupteur allumé). Fonctionnelle : aucune
// consigne de ton. Sans deux-points.
export const VOICE_CONTEXT_LINE =
  'Ce message est la transcription automatique d\'un vocal et peut contenir ' +
  'des erreurs. N\'enregistre une déclaration que si elle est claire, ' +
  'sinon demande confirmation en une phrase.';

export const GROUP_SCOPES = Object.freeze(['off', 'direct_only']);

// Aucun service externe : seulement le conteneur local (ou la boucle locale).
const ALLOWED_HOSTS = new Set(['stt', 'localhost', '127.0.0.1']);

export class VoiceConfigError extends Error {}

function ensure(condition, message) {
  if (!condition) throw new VoiceConfigError(message);
}

const positiveInt = (value) => Number.isInteger(value) && value > 0;

export function validateVoiceConfig(config) {
  ensure(config && typeof config === 'object' && !Array.isArray(config),
    'voice.json doit être un objet.');
  ensure(positiveInt(config.max_seconds) && config.max_seconds <= 120, 'max_seconds invalide.');
  ensure(positiveInt(config.max_bytes) && config.max_bytes <= 8 * 1024 * 1024, 'max_bytes invalide.');
  ensure(positiveInt(config.timeout_ms) && config.timeout_ms <= 600000, 'timeout_ms invalide.');
  ensure(positiveInt(config.failure_cooldown_seconds), 'failure_cooldown_seconds invalide.');
  ensure(GROUP_SCOPES.includes(config.group_scope), 'group_scope invalide.');
  ensure(positiveInt(config.too_long_replies_per_hour), 'too_long_replies_per_hour invalide.');
  ensure(positiveInt(config.unclear_replies_per_hour), 'unclear_replies_per_hour invalide.');
  ensure(
    typeof config.min_confidence === 'number' && config.min_confidence >= 0 &&
    config.min_confidence <= 1,
    'min_confidence invalide.'
  );

  // Capture locale des vocaux privés d'un membre nommé : absente = éteinte.
  normalizeCaptureConfig(config.capture, (message) => ensure(false, message));

  let url = null;

  try {
    url = new URL(config.stt_url);
  } catch {
    url = null;
  }

  ensure(
    url && url.protocol === 'http:' && ALLOWED_HOSTS.has(url.hostname) &&
    (url.pathname === '/' || url.pathname === '') && !url.search && !url.username,
    'stt_url invalide : seul le conteneur local est accepté.'
  );

  return config;
}

export function loadVoiceConfig(file = VOICE_CONFIG_FILE) {
  return validateVoiceConfig(JSON.parse(readFileSync(file, 'utf8')));
}

// Réponse en une phrase, sans deux-points, quand le vocal dépasse la limite.
export function tooLongText(config) {
  return `Ton vocal dépasse ${config.max_seconds} secondes et je ne peux pas l'écouter, ` +
    'peux-tu me l\'écrire ou l\'envoyer plus court.';
}

// Réponse en une phrase, sans deux-points, quand le conteneur n'a rien compris
// de fiable (vide, phrase d'hallucination, répétition, débit invraisemblable).
// Texte fixe : jamais d'action, jamais le texte de la transcription.
export const UNCLEAR_TEXT =
  'Je n\'ai pas bien compris ton vocal, peux-tu me l\'écrire ou le redire plus lentement.';

const CONFIRM_QUOTE_MAX = 100;

// Texte entendu, rendu sûr pour être cité : une ligne, sans deux-points ni
// guillemets, au plus CONFIRM_QUOTE_MAX caractères.
export function quotedHeard(text) {
  const clean = String(text ?? '')
    .replace(/[:«»"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...clean];

  return chars.length > CONFIRM_QUOTE_MAX
    ? `${chars.slice(0, CONFIRM_QUOTE_MAX - 1).join('').trimEnd()}…`
    : clean;
}

// Réponse en une phrase, sans deux-points, quand la confiance de la
// transcription est sous le seuil : le bot ne fait rien et demande confirmation
// par écrit.
export function confirmText(text) {
  return `Je ne suis pas certain d'avoir bien compris ton vocal, j'ai entendu « ${quotedHeard(text)} », ` +
    'peux-tu me le confirmer par écrit.';
}

// ============================================================
// MÉTADONNÉES D'UN VOCAL
// ============================================================

// Nombre Baileys : nombre, chaîne ou objet Long. null si illisible.
function toNumber(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    return value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
  }
  if (typeof value !== 'object') return null;
  if (typeof value.toNumber === 'function') {
    const n = value.toNumber();

    return Number.isFinite(n) ? n : null;
  }
  if (typeof value.low === 'number') {
    return typeof value.high === 'number'
      ? value.high * 4294967296 + (value.low >>> 0) : value.low >>> 0;
  }

  return null;
}

function unwrap(content) {
  let current = content;

  for (let i = 0; i < 3; i += 1) {
    const inner = current?.ephemeralMessage?.message;

    if (!inner || typeof inner !== 'object') break;

    current = inner;
  }

  return current;
}

// Un vocal (message audio enregistré dans WhatsApp, ptt vrai), ou null.
// Un fichier audio transféré ou musical (ptt faux) n'est pas un vocal.
// Rien n'est téléchargé : seules les métadonnées sont lues.
export function readVoiceNote(message) {
  const content = unwrap(message?.message);
  const audio = content?.audioMessage;

  if (!audio || typeof audio !== 'object' || audio.ptt !== true) return null;

  const context = audio.contextInfo && typeof audio.contextInfo === 'object'
    ? audio.contextInfo : {};
  const nonEmpty = (value) => (typeof value === 'string' && value !== '' ? value : null);

  return {
    seconds: toNumber(audio.seconds),
    bytes: toNumber(audio.fileLength),
    forwarded: context.isForwarded === true || Number(context.forwardingScore) > 0,
    mentioned: Array.isArray(context.mentionedJid)
      ? context.mentionedJid.filter((jid) => typeof jid === 'string').map(normalizeJid)
      : [],
    quotedId: nonEmpty(context.stanzaId),
    quotedParticipant: normalizeJid(context.participant) || null
  };
}

// Vrai si les métadonnées dépassent déjà les limites (rien à télécharger).
export function voiceTooLong(note, config) {
  return (note.seconds !== null && note.seconds > config.max_seconds) ||
    (note.bytes !== null && note.bytes > config.max_bytes);
}

// ============================================================
// CLIENT DU CONTENEUR DE TRANSCRIPTION
// ============================================================

const FAILURES_BEFORE_COOLDOWN = 3;

// Retourne { ok: true, text, audioMs, tookMs, confidence } (confidence : nombre
// de 0 à 1, ou null si le conteneur ne l'expose pas) ou { ok: false, reason }
// avec reason dans too_long, busy, empty, unclear (le conteneur a rejeté la
// transcription : hallucination, répétition, débit invraisemblable...),
// cooldown, unavailable. Ne lève jamais et ne journalise rien (ni texte, ni
// audio).
export function createVoiceClient({
  config,
  fetchImpl = (...args) => globalThis.fetch(...args),
  clock = () => Date.now()
}) {
  let failures = 0;
  let openUntil = 0;

  function fail() {
    failures += 1;

    if (failures >= FAILURES_BEFORE_COOLDOWN) {
      openUntil = clock() + config.failure_cooldown_seconds * 1000;
      failures = 0;
    }

    return { ok: false, reason: 'unavailable' };
  }

  return Object.freeze({
    async transcribe(audio) {
      if (clock() < openUntil) return { ok: false, reason: 'cooldown' };

      try {
        const response = await fetchImpl(`${config.stt_url}/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: audio,
          signal: AbortSignal.timeout(config.timeout_ms)
        });

        let body = null;

        try {
          body = await response.json();
        } catch {
          body = null;
        }

        if (response.ok && body?.ok === true && typeof body.text === 'string') {
          failures = 0;

          const text = body.text.trim();

          // Rejet motivé par le post-filtre du conteneur : l'agent répond une
          // phrase fixe et n'agit jamais. Un texte vide sans motif (ancien
          // conteneur) reste ignoré en silence, comme avant.
          if (typeof body.rejected === 'string' && body.rejected !== '') {
            return { ok: false, reason: 'unclear', detail: body.rejected };
          }

          const confidence = typeof body.confidence === 'number' &&
            Number.isFinite(body.confidence) ? body.confidence : null;

          return text === ''
            ? { ok: false, reason: 'empty' }
            : {
              ok: true,
              text,
              audioMs: Number(body.audio_ms) || null,
              tookMs: Number(body.took_ms) || null,
              confidence
            };
        }

        // Réponses attendues du conteneur, qui n'indiquent pas une panne.
        if (response.status === 413) return { ok: false, reason: 'too_long' };

        if (response.status === 503 && body?.reason === 'busy') {
          return { ok: false, reason: 'busy' };
        }

        // Audio illisible : rien à transcrire, sans compter comme une panne.
        if (response.status === 400) return { ok: false, reason: 'empty' };

        return fail();
      } catch {
        return fail();
      }
    }
  });
}

// ============================================================
// PLAFOND DES RÉPONSES FIXES (« TROP LONG », « NON COMPRIS », « CONFIRMATION »)
// ============================================================

export function createHourlyLimiter(maxPerHour, clock = () => Date.now()) {
  const HOUR_MS = 60 * 60 * 1000;
  const marks = new Map(); // clé de conversation -> heures (ms)

  return Object.freeze({
    // Vrai (et compté) si la réponse peut partir.
    take(key) {
      const now = clock();
      const recent = (marks.get(key) || []).filter((t) => now - t < HOUR_MS);

      if (recent.length >= maxPerHour) {
        marks.set(key, recent);
        return false;
      }

      marks.set(key, [...recent, now]);
      return true;
    }
  });
}
