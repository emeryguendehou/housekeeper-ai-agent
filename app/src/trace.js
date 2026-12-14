// P11 : journaux structurés et identifiant de suivi par message, de la
// réception à la réponse.
//
// - interrupteur trace.log (relu à chaque message) ; éteint, rien n'est
//   journalisé ni écrit et le comportement est inchangé ;
// - chaque message traité reçoit un identifiant au hasard (sans lien avec le
//   message WhatsApp) ; chaque étape écrit une ligne JSON avec cet
//   identifiant ; à la fin, une ligne de résumé va dans la table hk_trace ;
// - jamais de texte, de numéro, d'identifiant WhatsApp ni de clé : seuls des
//   champs connus, contenant des nombres ou des mots courts sans espace.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

import { loadSwitches } from './obligations.js';

export const TRACE_SWITCH = 'trace.log';

const FIELDS = Object.freeze([
  'channel', 'kind', 'name', 'model', 'status', 'outcome', 'reason', 'ms',
  'total_ms', 'reply_ms', 'calls', 'errors', 'tokens_in', 'tokens_out',
  'chars', 'confidence'
]);
const SAFE_WORD = /^[A-Za-z0-9_.-]{1,48}$/;
const LONG_DIGITS = /\d{6,}/;

const storage = new AsyncLocalStorage();

// Suivi du message en cours de traitement, ou null.
export function currentTrace() {
  return storage.getStore() ?? null;
}

export function initializeTrace(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_trace (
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

    CREATE INDEX IF NOT EXISTS hk_trace_received ON hk_trace(received_at);
  `);
}

export function safeFields(fields = {}) {
  const result = {};

  for (const [key, value] of Object.entries(fields)) {
    if (!FIELDS.includes(key) || value === undefined || value === null) continue;

    if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = Math.round(value * 1000) / 1000;
    } else if (
      typeof value === 'string' && SAFE_WORD.test(value) && !LONG_DIGITS.test(value)
    ) {
      result[key] = value;
    }
  }

  return result;
}

export function createTracer({ db, clock = () => new Date(), logger = console }) {
  function enabled() {
    try {
      return Boolean(db) && loadSwitches(db)[TRACE_SWITCH] === true;
    } catch {
      return false;
    }
  }

  function start(channel, kind) {
    if (!enabled()) return null;

    const id = randomBytes(6).toString('hex');
    const received = clock();
    const startedMs = received.getTime();
    const totals = { calls: 0, errors: 0, tokensIn: 0, tokensOut: 0 };
    let outcome = 'no_reply';
    let replyMs = null;
    let finished = false;

    const elapsed = () => Math.max(0, clock().getTime() - startedMs);

    function step(event, fields) {
      try {
        logger.log(JSON.stringify({
          log: 'housekeeper',
          trace: id,
          event: SAFE_WORD.test(event) ? event : 'step',
          at_ms: elapsed(),
          ...safeFields(fields)
        }));
      } catch {
        // Le journal ne doit jamais gêner la réponse.
      }
    }

    const trace = {
      id,
      step,
      clockMs: () => clock().getTime(),
      outcome(value) {
        outcome = value;
      },
      // Premier envoi à la personne (texte, ✅ ou question).
      replied(how) {
        if (replyMs === null) replyMs = elapsed();
        step('reply', { kind: how, ms: replyMs });
      },
      gemini({ model, ms, status, usage }) {
        const tokensIn = Number(usage?.promptTokenCount) || 0;
        const tokensOut =
          (Number(usage?.candidatesTokenCount) || 0) +
          (Number(usage?.thoughtsTokenCount) || 0);

        totals.calls += 1;
        if (status !== 200) totals.errors += 1;
        totals.tokensIn += tokensIn;
        totals.tokensOut += tokensOut;
        step('gemini', {
          model, ms, status, tokens_in: tokensIn, tokens_out: tokensOut
        });
      },
      finish() {
        if (finished) return;
        finished = true;

        const total = elapsed();

        step('done', {
          outcome, total_ms: total, reply_ms: replyMs,
          calls: totals.calls, errors: totals.errors
        });

        try {
          db.prepare(`
            INSERT OR IGNORE INTO hk_trace (
              trace_id, received_at, channel, kind, outcome, reply_ms,
              total_ms, gemini_calls, gemini_errors, prompt_tokens, output_tokens
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, received.toISOString(), channel, kind, outcome, replyMs, total,
            totals.calls, totals.errors, totals.tokensIn, totals.tokensOut
          );
        } catch (error) {
          logger.warn(`⚠️ Suivi non enregistré (${error?.name || 'Error'}).`);
        }
      }
    };

    step('received', { channel, kind });

    return trace;
  }

  // Exécute le traitement avec son suivi, et le clôt à la fin.
  function run(trace, work) {
    if (!trace) return work();

    return storage.run(trace, async () => {
      try {
        return await work();
      } catch (error) {
        trace.outcome('failed');
        throw error;
      } finally {
        trace.finish();
      }
    });
  }

  return Object.freeze({ start, run });
}
