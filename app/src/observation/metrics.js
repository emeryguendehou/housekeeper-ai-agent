// Métriques anonymisées du mode observation.
//
// Uniquement des compteurs agrégés et cumulés depuis `since` : aucune donnée par message, aucun texte,
// aucun identifiant WhatsApp (JID, numéro, identifiant de message), aucun horodatage de message.
// Les autres discussions (groupes non autorisés, conversations privées) ne sont pas comptées.

import { mkdir, open, rename, chmod, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const SKIP_REASONS = Object.freeze(['from_me', 'history', 'duplicate', 'non_text', 'empty', 'too_long', 'backlog']);
// Compteurs ajoutés après coup : absents d'un ancien fichier, ils repartent de 0 sans invalider le reste.
const ADDED_KEYS = new Set(['duplicate']);
// added : réaction posée ou modifiée · removed : retrait · invalid : texte qui n'est pas un émoji ·
// on_bot_message : réactions (posées, modifiées ou retirées) dont la cible est un message du bot.
export const REACTION_KEYS = Object.freeze(['added', 'removed', 'invalid', 'on_bot_message']);
export const DECISION_KEYS =Object.freeze(['RELEVANT', 'IRRELEVANT', 'UNCERTAIN']);
export const ERROR_KEYS = Object.freeze(['timeout', 'unavailable', 'http_error', 'malformed', 'internal']);
export const LATENCY_BUCKETS = Object.freeze([
  ['lt_1s', 1000],
  ['lt_2_5s', 2500],
  ['lt_5s', 5000],
  ['lt_10s', 10000],
  ['ge_10s', Infinity]
]);

function zeros(keys) {
  return Object.fromEntries(keys.map((k) => [k, 0]));
}

export function emptyCounters(sinceIso) {
  return {
    schema: 'housekeeper-observation-metrics/1',
    since: sinceIso,
    group_messages_seen: 0,
    skipped: zeros(SKIP_REASONS),
    classified: 0,
    decisions: zeros(DECISION_KEYS),
    abstentions: zeros(ERROR_KEYS),
    latency_ms: zeros(LATENCY_BUCKETS.map(([k]) => k)),
    // Réactions WhatsApp (2026-12-08) : compteurs seulement, ni émoji ni cible. Elles ne sont pas des
    // messages : exclues de group_messages_seen et de skipped.non_text.
    reactions: zeros(REACTION_KEYS),
    actions_taken: 0
  };
}

function bump(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) throw new Error(`clé de métrique inconnue : ${key}`);
  obj[key] += 1;
}

export function createMetrics({ file = null, now = () => new Date(), log = console.log } = {}) {
  let counters = emptyCounters(now().toISOString());
  let dirty = false;
  let lastLogged = '';

  const api = {
    groupMessage() { counters.group_messages_seen += 1; dirty = true; },
    skipped(reason) { bump(counters.skipped, reason); dirty = true; },
    abstained(error) { bump(counters.abstentions, ERROR_KEYS.includes(error) ? error : 'internal'); dirty = true; },
    decision(decision, latencyMs) {
      bump(counters.decisions, decision);
      counters.classified += 1;
      if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
        const [bucket] = LATENCY_BUCKETS.find(([, max]) => latencyMs < max);
        counters.latency_ms[bucket] += 1;
      }
      dirty = true;
    },
    // Une réaction est comptée dans UNE catégorie : retirée, invalide ou posée ; on_bot_message s'y ajoute.
    reaction({ removed = false, invalid = false, targetFromBot = false } = {}) {
      bump(counters.reactions, removed ? 'removed' : invalid ? 'invalid' : 'added');
      if (targetFromBot) bump(counters.reactions, 'on_bot_message');
      dirty = true;
    },
    snapshot() { return structuredClone(counters); },

    summaryLine() {
      const c = counters;
      const d = c.decisions;
      const ab = Object.values(c.abstentions).reduce((a, b) => a + b, 0);
      const sk = Object.values(c.skipped).reduce((a, b) => a + b, 0);
      return `📊 Observation (cumul depuis ${c.since}) : ${c.classified} classés ` +
        `[pertinents ${d.RELEVANT} · hors sujet ${d.IRRELEVANT} · incertains ${d.UNCERTAIN}], ` +
        `${ab} abstentions sur erreur, ${sk} ignorés, ${c.actions_taken} action(s)` +
        ` · ${c.reactions.added + c.reactions.removed + c.reactions.invalid} réactions.`;
    },

    logSummary() {
      const line = api.summaryLine();
      if (line !== lastLogged) {
        log(line);
        lastLogged = line;
      }
    },

    // Écriture atomique : fichier temporaire (0600) puis renommage.
    async flush() {
      if (!file || !dirty) return false;
      const data = JSON.stringify(counters, null, 2) + '\n';
      dirty = false;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp-${process.pid}`;
        const fh = await open(tmp, 'w', 0o600);
        try {
          await fh.writeFile(data, 'utf8');
          await fh.sync();
        } finally {
          await fh.close();
        }
        await chmod(tmp, 0o600);
        await rename(tmp, file);
        return true;
      } catch (error) {
        dirty = true;
        log(`⚠️ Écriture des métriques impossible (${error.code ?? error.name}).`);
        return false;
      }
    },

    // Reprend les compteurs cumulés d'un fichier précédent (structure vérifiée, sinon ignoré).
    async load() {
      if (!file) return false;
      try {
        const prev = JSON.parse(await readFile(file, 'utf8'));
        const fresh = emptyCounters(String(prev.since));
        if (prev.schema !== fresh.schema || Number.isNaN(Date.parse(prev.since))) return false;
        for (const key of ['group_messages_seen', 'classified', 'actions_taken']) {
          if (!Number.isInteger(prev[key]) || prev[key] < 0) return false;
          fresh[key] = prev[key];
        }
        for (const group of ['skipped', 'decisions', 'abstentions', 'latency_ms']) {
          for (const k of Object.keys(fresh[group])) {
            const v = prev[group]?.[k] ?? (ADDED_KEYS.has(k) ? 0 : undefined);
            if (!Number.isInteger(v) || v < 0) return false;
            fresh[group][k] = v;
          }
        }
        // Groupe ajouté le 2026-12-08 : absent d'un ancien fichier => zéros ; présent => doit être valide.
        if (prev.reactions !== undefined) {
          for (const k of REACTION_KEYS) {
            const v = prev.reactions?.[k];
            if (!Number.isInteger(v) || v < 0) return false;
            fresh.reactions[k] = v;
          }
        }
        counters = fresh;
        return true;
      } catch {
        return false;
      }
    },

    reset(sinceIso = now().toISOString()) {
      counters = emptyCounters(sinceIso);
      dirty = true;
    }
  };
  return Object.freeze(api);
}
