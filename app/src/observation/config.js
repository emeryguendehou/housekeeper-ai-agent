// Configuration du mode observation.
//
// OBSERVATION_ENABLED=false par défaut : tant que l'interrupteur n'est pas explicitement à "true",
// aucun texte n'est extrait ni envoyé au classificateur.
// La transmission à Gemini n'existe pas dans cette phase : FORWARDING_ENABLED ne peut valoir que false.

const BOOL_TRUE = 'true';
const BOOL_FALSE = 'false';

function parseBool(name, raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (v === BOOL_TRUE) return true;
  if (v === BOOL_FALSE) return false;
  throw new Error(`${name} doit valoir "true" ou "false"`);
}

function parseIntInRange(name, raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} doit être un entier entre ${min} et ${max}`);
  }
  return v;
}

export function loadObservationConfig(env = process.env) {
  const observationEnabled = parseBool('OBSERVATION_ENABLED', env.OBSERVATION_ENABLED, false);

  if (parseBool('FORWARDING_ENABLED', env.FORWARDING_ENABLED, false)) {
    throw new Error('FORWARDING_ENABLED=true refusé : la transmission à Gemini est désactivée dans cette phase');
  }

  const classifierUrl = new URL(env.CLASSIFIER_URL || 'http://laya:8088');
  if (classifierUrl.protocol !== 'http:') {
    throw new Error('CLASSIFIER_URL doit être une URL http:// du réseau Docker interne');
  }
  if (classifierUrl.username || classifierUrl.password || classifierUrl.search || classifierUrl.hash) {
    throw new Error('CLASSIFIER_URL ne doit contenir ni identifiants, ni paramètres');
  }

  return Object.freeze({
    observationEnabled,
    forwardingEnabled: false,
    classifierUrl: classifierUrl.origin,
    classifierTimeoutMs: parseIntInRange('CLASSIFIER_TIMEOUT_MS', env.CLASSIFIER_TIMEOUT_MS, 15000, 500, 120000),
    maxTextChars: parseIntInRange('CLASSIFIER_MAX_TEXT_CHARS', env.CLASSIFIER_MAX_TEXT_CHARS, 1000, 1, 4000),
    // Messages antérieurs au démarrage de plus de N secondes : traités comme historique (rattrapage hors ligne).
    historyGraceSeconds: parseIntInRange('OBSERVATION_HISTORY_GRACE_S', env.OBSERVATION_HISTORY_GRACE_S, 120, 0, 86400),
    maxQueue: parseIntInRange('OBSERVATION_MAX_QUEUE', env.OBSERVATION_MAX_QUEUE, 20, 1, 1000),
    metricsFile: env.OBSERVATION_METRICS_FILE || '/app/data/observation/metrics.json',
    // Journal local des messages texte du groupe (pour étiquetage) : désactivé par défaut.
    storeMessages: parseBool('OBSERVATION_STORE_MESSAGES', env.OBSERVATION_STORE_MESSAGES, false),
    journalDir: env.OBSERVATION_JOURNAL_DIR || '/app/data/observation',
    summaryIntervalMs: parseIntInRange('OBSERVATION_SUMMARY_INTERVAL_MS', env.OBSERVATION_SUMMARY_INTERVAL_MS, 1800000, 1000, 86400000)
  });
}
