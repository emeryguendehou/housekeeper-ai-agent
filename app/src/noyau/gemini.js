// Appels à Gemini, partagés par la conversation (agentRuntime.js) et la boucle proactive (reflexion.js).
//
// Liste des modèles, ordre
// d'essai, pause des modèles saturés, délai par appel, lecture de la réponse, erreurs après lesquelles on essaie le
// modèle suivant. Aucune clé n'est journalisée, aucun contenu non plus.

import { readFileSync } from 'node:fs';

import { currentTrace } from '../trace.js';

export const API =
  'https://generativelanguage.googleapis.com/v1beta';

export const MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];

// Les réponses réussies prennent 1 à 15 s ; au-delà on passe au modèle suivant.
export const REQUEST_TIMEOUT_MS = 25000;

// Un modèle saturé ou muet passe en dernier pendant ce délai.
export const MODEL_COOLDOWN_MS = 5 * 60 * 1000;

// Durée pendant laquelle un modèle de repli reste essayé en premier. Ensuite l'ordre de la liste reprend, sinon une
// panne passagère du premier modèle laissait l'agent sur le petit modèle jusqu'à son redémarrage.
export const DUREE_REPLI_MS = 60 * 60 * 1000;

// Délai par appel de génération, réglable dans config/conversation.json (clé gemini_timeout_ms,
// entier de 1 000 à 60 000). Fichier ou valeur absente ou invalide : 25 000 ms, comme avant. Relu à chaque appel.
export function conversationFile() {
  return process.env.HOUSEKEEPER_CONVERSATION_FILE || '/app/config/conversation.json';
}

export function delaiParAppel(file = conversationFile()) {
  try {
    const valeur = JSON.parse(readFileSync(file, 'utf8'))?.gemini_timeout_ms;

    return Number.isInteger(valeur) && valeur >= 1000 && valeur <= 60000 ? valeur : REQUEST_TIMEOUT_MS;
  } catch {
    return REQUEST_TIMEOUT_MS;
  }
}

// Ordre d'essai des modèles. Le dernier modèle qui a répondu passe en
// premier s'il est dans la liste et pas en pause ; viennent ensuite les autres
// sans pause, dans l'ordre de la liste, puis ceux en pause. cooling est une
// Map nom vers instant de fin de pause (ms), nowMs l'instant courant (ms).
export function orderModels(models, { lastGood = null, cooling = null, nowMs = 0 } = {}) {
  const list = Array.isArray(models) ? models : [];
  const paused = (name) => Number(cooling?.get?.(name)) > nowMs;
  const first = lastGood !== null && list.includes(lastGood) && !paused(lastGood)
    ? [lastGood]
    : [];

  return [
    ...first,
    ...list.filter((name) => !first.includes(name) && !paused(name)),
    ...list.filter((name) => paused(name) && !first.includes(name))
  ];
}

export class GeminiError extends Error {
  constructor(status, reason = 'API_ERROR') {
    super(`Gemini HTTP ${status}`);
    this.status = status;
    this.reason = reason;
  }
}

export async function apiRequest(
  fetchImpl,
  key,
  path,
  init = {},
  timeoutMs = REQUEST_TIMEOUT_MS
) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetchImpl(
      `${API}${path}`,
      {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key
        },
        signal: controller.signal
      }
    );

    if (!response.ok) {
      throw new GeminiError(response.status);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function availableModels(fetchImpl, key) {
  const visible = new Set();
  let pageToken = '';

  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({
      pageSize: '100'
    });

    if (pageToken) {
      query.set('pageToken', pageToken);
    }

    const response = await apiRequest(
      fetchImpl,
      key,
      `/models?${query}`
    );

    for (const model of response.models || []) {
      if (
        (model.supportedGenerationMethods || [])
          .includes('generateContent')
      ) {
        visible.add(
          model.name.replace(/^models\//, '')
        );
      }
    }

    pageToken = response.nextPageToken || '';

    if (!pageToken) break;
  }

  return MODELS.filter(
    (name) => visible.has(name)
  );
}

export function interpretResponse(response) {
  const candidate = response.candidates?.[0];

  const reason =
    candidate?.finishReason || 'NO_CANDIDATE';

  if (reason === 'MAX_TOKENS') {
    throw new GeminiError(0, 'MAX_TOKENS');
  }

  if (
    [
      'SAFETY',
      'PROHIBITED_CONTENT',
      'SPII',
      'BLOCKLIST'
    ].includes(reason)
  ) {
    throw new Error(
      `Réponse refusée par Gemini (${reason}).`
    );
  }

  const parts = candidate?.content?.parts || [];

  const calls = parts
    .filter((part) => part.functionCall)
    .map((part) => part.functionCall);

  const text = parts
    .filter(
      (part) =>
        !part.thought &&
        typeof part.text === 'string'
    )
    .map((part) => part.text)
    .join('')
    .trim();

  if (!calls.length && !text) {
    throw new GeminiError(0, reason);
  }

  return { parts, calls, text };
}

// Appel de génération, compté dans le suivi du message (durée, code HTTP et
// jetons annoncés par l'API ; jamais le contenu).
export async function generate(fetchImpl, key, model, body) {
  const trace = currentTrace();
  const startedMs = trace?.clockMs();

  try {
    const response = await apiRequest(
      fetchImpl,
      key,
      `/models/${encodeURIComponent(model)}:generateContent`,
      { method: 'POST', body },
      delaiParAppel()
    );

    // body et response : simples références pour l'export Langfuse (éteint par défaut), jamais copiées ici.
    trace?.gemini({
      model,
      ms: trace.clockMs() - startedMs,
      status: 200,
      usage: response.usageMetadata,
      body,
      response,
      startMs: startedMs
    });

    return response;
  } catch (error) {
    trace?.gemini({
      model, ms: trace.clockMs() - startedMs, status: error?.status ?? 0, body, startMs: startedMs
    });
    throw error;
  }
}

// Erreur après laquelle le modèle suivant est essayé.
export function estRecuperable(error) {
  return (
    error instanceof GeminiError &&
    (
      [
        403, 404, 429,
        500, 502, 503, 504
      ].includes(error.status) ||
      error.reason === 'MAX_TOKENS' ||
      error.reason === 'NO_CANDIDATE'
    )
  ) || error.name === 'AbortError';
}

// Erreur après laquelle le modèle passe en dernier pendant MODEL_COOLDOWN_MS.
export function metEnPause(error) {
  return [429, 500, 502, 503, 504].includes(error.status) || error.name === 'AbortError';
}

// Liste des modèles autorisés (gardée une heure), dernier modèle qui a répondu et modèles en pause. Chaque appelant
// a sa propre instance : la boucle proactive ne change jamais l'ordre d'essai de la conversation.
export function createChoixModeles({ fetchImpl, key, clock = () => new Date() }) {
  let cache = null;
  let cacheUntil = 0;
  let lastGood = null;
  let depuis = 0;
  const cooling = new Map();

  async function liste() {
    if (
      cache &&
      Date.now() < cacheUntil
    ) {
      return cache;
    }

    const models = await availableModels(
      fetchImpl,
      key
    );

    if (!models.length) {
      throw new Error(
        'Aucun modèle Gemini autorisé disponible.'
      );
    }

    cache = models;
    cacheUntil =
      Date.now() + 60 * 60 * 1000;

    return models;
  }

  return Object.freeze({
    liste,

    ordre(models) {
      const nowMs = clock().getTime();

      if (lastGood !== null && lastGood !== models[0] && nowMs - depuis >= DUREE_REPLI_MS) lastGood = null;

      return orderModels(models, { lastGood, cooling, nowMs });
    },

    reussi(model) {
      // L'heure du repli n'est pas repoussée par les réponses suivantes du même modèle.
      if (model !== lastGood) depuis = clock().getTime();

      lastGood = model;
    },

    echoue(model, error) {
      if (metEnPause(error)) cooling.set(model, clock().getTime() + MODEL_COOLDOWN_MS);
    }
  });
}
