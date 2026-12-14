// Client du service de classification local (réseau Docker interne).
//
// Toute anomalie (service injoignable, délai dépassé, statut HTTP, réponse mal formée ou
// inattendue) renvoie { ok: false, error } : l'appelant s'abstient.

export const DECISIONS = Object.freeze(['RELEVANT', 'IRRELEVANT', 'UNCERTAIN']);
export const CLIENT_ERRORS = Object.freeze(['timeout', 'unavailable', 'http_error', 'malformed']);

const MAX_RESPONSE_BYTES = 16384;

function fail(error) {
  return Object.freeze({ ok: false, error });
}

export function parseClassification(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('malformed');
  if (body.api_version !== 1) return fail('malformed');
  if (!DECISIONS.includes(body.decision)) return fail('malformed');
  const { confidence } = body;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return fail('malformed');
  }
  // Le service est en observation : toute autre valeur est une anomalie, donc abstention.
  if (body.forward_to_gemini !== false) return fail('malformed');
  const latency = body.latency_ms;
  if (latency !== null && latency !== undefined && (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0)) {
    return fail('malformed');
  }
  return Object.freeze({
    ok: true,
    decision: body.decision,
    confidence,
    route: typeof body.route === 'string' ? body.route : null,
    modelLatencyMs: typeof latency === 'number' ? latency : null
  });
}

async function readJsonLimited(res) {
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('response too large');
  return JSON.parse(text);
}

export function createClassifierClient({ baseUrl, timeoutMs, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const classifyUrl = new URL('/v1/classify', baseUrl);
  const healthUrl = new URL('/healthz', baseUrl);

  async function call(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
      } catch {
        return { error: controller.signal.aborted ? 'timeout' : 'unavailable' };
      }
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* ignoré */ }
        return { error: res.status === 503 ? 'unavailable' : 'http_error', status: res.status };
      }
      try {
        return { body: await readJsonLimited(res) };
      } catch {
        return { error: controller.signal.aborted ? 'timeout' : 'malformed' };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function classify(text) {
    if (typeof text !== 'string' || text.trim() === '') return fail('malformed');
    const started = performance.now();
    const r = await call(classifyUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Contexte : aucun (le bot n'envoie pas encore de rappels) — jamais d'historique.
      body: JSON.stringify({ text, context: null })
    });
    if (r.error) return fail(r.error);
    const parsed = parseClassification(r.body);
    if (!parsed.ok) return parsed;
    return Object.freeze({ ...parsed, totalLatencyMs: Math.round(performance.now() - started) });
  }

  async function health() {
    const r = await call(healthUrl, { method: 'GET' });
    if (r.error) return { ok: false, error: r.error };
    const ok = r.body?.status === 'ok' && r.body?.model_loaded === true && r.body?.forwarding_enabled === false;
    return { ok, status: r.body?.status ?? null, strategy: r.body?.strategy ?? null };
  }

  return Object.freeze({ classify, health });
}
