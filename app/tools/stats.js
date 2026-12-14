// Statistiques du journal d'observation : totaux uniquement, aucun texte affiché.
//
//   node tools/stats.js <dossier> [--json]
//
// Compare « modèle seul » (RELEVANT = transmis) et « modèle + filtre mots ménagers » (RELEVANT et
// mot ménager) sur les messages étiquetés t/n (les « incertain » et non étiquetés sont exclus).
// Affiche aussi les totaux des réactions (reactions.jsonl, s'il existe) : aucun texte, émojis agrégés.

import { join } from 'node:path';

import { readJsonl } from '../src/observation/journal.js';

// Étiquettes (labels.jsonl) : T = tâche, N = pas une tâche, U = incertain ; la dernière d'un message l'emporte.
export function latestLabels(rows) {
  const labels = new Map();
  for (const r of rows) if (typeof r?.id === 'string' && ['T', 'N', 'U'].includes(r.label)) labels.set(r.id, r.label);
  return labels;
}

export function wilsonLower(k, n, z = 1.96) {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const r = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return (c - r) / d;
}

export function computeStats(allMessages, labelRows) {
  const labels = latestLabels(labelRows);
  // Lignes marquées `duplicate_of` (même message enregistré deux fois avant le correctif) : ignorées.
  const messages = allMessages.filter((m) => !m?.duplicate_of);
  const outcomes = { RELEVANT: 0, IRRELEVANT: 0, UNCERTAIN: 0, erreur: 0, ignoré: 0 };
  for (const m of messages) {
    const o = m?.model ?? {};
    if (o.decision in outcomes) outcomes[o.decision] += 1;
    else if (o.error) outcomes.erreur += 1;
    else outcomes.ignoré += 1;
  }
  const labelled = messages.filter((m) => ['T', 'N'].includes(labels.get(m?.id)));
  const positives = labelled.filter((m) => labels.get(m.id) === 'T').length;
  const configs = {
    'modèle seul': (m) => m.model?.decision === 'RELEVANT',
    'modèle + filtre': (m) => m.model?.decision === 'RELEVANT' && m.keyword === true
  };
  const results = {};
  for (const [name, forwards] of Object.entries(configs)) {
    const fwd = labelled.filter(forwards);
    const tp = fwd.filter((m) => labels.get(m.id) === 'T').length;
    results[name] = {
      transmis: fwd.length,
      vrais: tp,
      fausses_alertes: fwd.length - tp,
      précision: fwd.length ? tp / fwd.length : null,
      précision_wilson_bas: wilsonLower(tp, fwd.length),
      rappel: positives ? tp / positives : null
    };
  }
  const labelCounts = { T: 0, N: 0, U: 0 };
  for (const m of messages) if (labels.has(m?.id)) labelCounts[labels.get(m.id)] += 1;
  const times = messages.map((m) => m?.message_time).filter(Boolean).sort();
  return {
    messages: messages.length,
    doublons_ignorés: allMessages.length - messages.length,
    période: times.length ? { début: times[0].slice(0, 10), fin: times.at(-1).slice(0, 10) } : null,
    avec_mot_ménager: messages.filter((m) => m?.keyword === true).length,
    décisions: outcomes,
    étiquetés: { tâche: labelCounts.T, pas_une_tâche: labelCounts.N, incertain: labelCounts.U },
    non_étiquetés: messages.length - labelCounts.T - labelCounts.N - labelCounts.U,
    résultats: results
  };
}

// Réactions (reactions.jsonl) : événements dédoublonnés par `ref` (une réaction relivrée n'est comptée
// qu'une fois ; une ligne sans ref est gardée), puis, pour chaque couple (auteur, cible), le dernier
// événement l'emporte (ordre de reaction_time, à égalité l'ordre du fichier). Un retrait final, ou un
// dernier événement invalide (texte qui n'est pas un émoji), ne laisse aucune réaction active.
function uniqueReactionEvents(rows) {
  const seen = new Set();
  const events = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.ref === 'string' && r.ref !== '') {
      if (seen.has(r.ref)) continue;
      seen.add(r.ref);
    }
    events.push(r);
  }
  return events;
}

export function currentReactions(rows) {
  const last = new Map();
  let n = 0;
  for (const r of uniqueReactionEvents(rows)) {
    n += 1;
    const grouped = typeof r.author === 'string' && typeof r.target_ref === 'string';
    const key = grouped ? `${r.author}|${r.target_ref}` : `#${n}`;
    const prev = last.get(key);
    const older = prev && typeof prev.reaction_time === 'string' && typeof r.reaction_time === 'string' &&
      r.reaction_time < prev.reaction_time;
    if (!older) last.set(key, r);
  }
  return [...last.values()].filter((r) => r.removed !== true && r.invalid !== true);
}

export function computeReactionStats(reactionRows, messageRows) {
  const events = uniqueReactionEvents(reactionRows);
  const active = currentReactions(reactionRows);
  const knownRefs = new Set();
  for (const m of messageRows) if (!m?.duplicate_of && typeof m?.msg_ref === 'string') knownRefs.add(m.msg_ref);
  const byEmoji = {};
  for (const r of active) if (typeof r.emoji === 'string') byEmoji[r.emoji] = (byEmoji[r.emoji] ?? 0) + 1;
  const times = events.map((r) => r.reaction_time).filter((t) => typeof t === 'string').sort();
  return {
    // Événements (hors doublons de ref) : retirées, invalides, sur message du bot / humain, reliées.
    événements: events.length,
    doublons_ignorés: reactionRows.length - events.length,
    période: times.length ? { début: times[0].slice(0, 10), fin: times.at(-1).slice(0, 10) } : null,
    retirées: events.filter((r) => r.removed === true).length,
    invalides: events.filter((r) => r.invalid === true).length,
    sur_message_du_bot: events.filter((r) => r.target_from_bot === true).length,
    sur_message_humain: events.filter((r) => r.target_from_bot !== true).length,
    reliées_à_un_message_du_journal: events.filter((r) => typeof r.target_ref === 'string' && knownRefs.has(r.target_ref)).length,
    // État courant (dernier événement par auteur et cible) et sa répartition par émoji.
    actives: active.length,
    par_émoji: byEmoji
  };
}

const pct = (v) => (v === null ? '—' : `${(100 * v).toFixed(1)} %`);

async function main() {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage : node tools/stats.js <dossier> [--json]');
    process.exit(2);
  }
  const { rows: messages, invalid } = await readJsonl(join(dir, 'messages.jsonl'));
  const { rows: labelRows } = await readJsonl(join(dir, 'labels.jsonl'));
  const s = computeStats(messages, labelRows);
  const { rows: reactionRows, invalid: reactionsInvalid } = await readJsonl(join(dir, 'reactions.jsonl'));
  const rx = computeReactionStats(reactionRows, messages);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ...s, lignes_invalides: invalid, réactions: { ...rx, lignes_invalides: reactionsInvalid } }, null, 1));
    return;
  }
  console.log(`Journal : ${s.messages} messages` +
    (s.période ? ` (${s.période.début} → ${s.période.fin})` : '') +
    `, dont ${s.avec_mot_ménager} avec un mot ménager${invalid ? `, ${invalid} ligne(s) invalide(s)` : ''}.`);
  const d = s.décisions;
  console.log(`Décisions : ${d.RELEVANT} pertinents · ${d.IRRELEVANT} hors sujet · ${d.UNCERTAIN} incertains · ` +
    `${d.erreur} erreurs · ${d.ignoré} ignorés`);
  const e = s.étiquetés;
  console.log(`Étiquettes : ${e.tâche} tâches · ${e.pas_une_tâche} non · ${e.incertain} incertains · ` +
    `${s.non_étiquetés} à étiqueter`);
  const emojis = Object.entries(rx.par_émoji).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');
  console.log(`Réactions : ${rx.événements} événements (${rx.actives} actives, ${rx.retirées} retirées, ` +
    `${rx.invalides} invalides) · ${rx.sur_message_du_bot} sur un message du bot, ${rx.sur_message_humain} sur un message humain, ` +
    `${rx.reliées_à_un_message_du_journal} reliées à une ligne du journal` +
    `${emojis ? ` · actives par émoji : ${emojis}` : ''}${reactionsInvalid ? ` · ${reactionsInvalid} ligne(s) invalide(s)` : ''}\n`);
  console.log('Configuration       Transmis  Vrais  Fausses alertes  Précision  (borne basse)  Rappel');
  for (const [name, r] of Object.entries(s.résultats)) {
    console.log(`${name.padEnd(20)}${String(r.transmis).padStart(8)}${String(r.vrais).padStart(7)}` +
      `${String(r.fausses_alertes).padStart(17)}${pct(r.précision).padStart(11)}` +
      `${pct(r.précision_wilson_bas).padStart(15)}${pct(r.rappel).padStart(8)}`);
  }
  console.log('\nObjectif : précision ≥ 95 % ; la borne basse (Wilson 95 %) doit aussi s\'en approcher.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Erreur : ${error.code ?? error.message}`);
    process.exit(1);
  });
}
