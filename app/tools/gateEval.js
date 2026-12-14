// Évaluation du filtre du groupe sur le journal local d'observation (étape E5).
//
//   node tools/gateEval.js <dossier du journal> [--json] [--config <group_gate.json>]
//
// Le journal (data/observation) appartient à root : l'outil se lance dans le
// conteneur de l'agent (voir docs/GUIDE-TESTS.md, section « Étape E5 »).
//
// Il applique les règles G2 à G4 c1 de groupGate.js (texte saisi, 1 à 500
// caractères, aucune URL, lexique de config/group_gate.json) à chaque message
// de messages.jsonl, puis compare aux étiquettes de labels.jsonl (T = tâche,
// N = pas une tâche, U = incertain ; la dernière étiquette d'un message
// l'emporte). Seuls des TOTAUX sont affichés : jamais un texte, un auteur ou une
// référence de message.
//
// Ce que le journal ne permet pas d'évaluer, et que cet outil ignore donc :
// G0 et G1 (pas d'horodatage de démarrage, auteurs pseudonymisés), les messages
// transférés (non journalisés), la mention du bot (a), la réponse à un message
// du bot (b), c2 et d (faits de base et suite d'un message retenu), G5.
//
// Seuil proposé (à valider par Alex) : au moins 90 % des messages retenus
// étiquetés sont T ou U, et au moins 80 % des T sont retenus. La borne basse de
// Wilson (95 %) est donnée à titre d'information.

import { join } from 'node:path';

import { evaluateGate, loadGateConfig } from '../src/groupGate.js';
import { readJsonl } from '../src/observation/journal.js';
import { latestLabels, wilsonLower } from './stats.js';

export const PRECISION_THRESHOLD = 0.9;
export const RECALL_THRESHOLD = 0.8;

const AUTHOR = { ok: true, member: { member_id: 0, name: '-' }, via: 'phone' };

// Décision de G2 à G4 c1 pour le texte d'une ligne du journal (null si le
// message n'est pas du texte saisi).
export function decideRow(text, config) {
  const content = typeof text === 'string'
    ? { kind: 'text', text, forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null }
    : { kind: 'not_text' };

  return evaluateGate({
    type: 'notify', fromMe: false, timestampSeconds: null, startedAtMs: null, duplicate: false,
    author: AUTHOR, content, mentionsBot: false, repliesToBot: false, repliesToRetained: false,
    followup: false, facts: null, counts: { author: 0, group: 0 }
  }, config);
}

export function evaluateJournal(allMessages, labelRows, config) {
  const labels = latestLabels(labelRows);
  // Lignes marquées `duplicate_of` : ignorées, comme dans stats.js.
  const messages = allMessages.filter((m) => !m?.duplicate_of);

  const retainedCounts = { T: 0, N: 0, U: 0, sans_étiquette: 0 };
  const totalCounts = { T: 0, N: 0, U: 0, sans_étiquette: 0 };
  const rejections = {};
  let retained = 0;

  for (const message of messages) {
    const label = labels.get(message?.id) ?? 'sans_étiquette';
    const result = decideRow(message?.text, config);

    totalCounts[label] += 1;

    if (result.retained) {
      retained += 1;
      retainedCounts[label] += 1;
    } else {
      rejections[result.reason] = (rejections[result.reason] ?? 0) + 1;
    }
  }

  const labelledRetained = retainedCounts.T + retainedCounts.N + retainedCounts.U;
  const good = retainedCounts.T + retainedCounts.U;
  const precision = labelledRetained ? good / labelledRetained : null;
  const recall = totalCounts.T ? retainedCounts.T / totalCounts.T : null;

  return {
    messages: messages.length,
    doublons_ignorés: allMessages.length - messages.length,
    retenus: retained,
    retenus_par_étiquette: {
      T: retainedCounts.T, N: retainedCounts.N, U: retainedCounts.U,
      sans_étiquette: retainedCounts.sans_étiquette
    },
    étiquetés_au_total: { T: totalCounts.T, N: totalCounts.N, U: totalCounts.U },
    non_étiquetés: totalCounts.sans_étiquette,
    ignorés_par_motif: Object.fromEntries(Object.entries(rejections).sort()),
    précision: precision,
    précision_wilson_bas: wilsonLower(good, labelledRetained),
    rappel: recall,
    rappel_wilson_bas: wilsonLower(retainedCounts.T, totalCounts.T),
    seuils: {
      précision_minimale: PRECISION_THRESHOLD,
      rappel_minimal: RECALL_THRESHOLD,
      précision_atteinte: precision === null ? null : precision >= PRECISION_THRESHOLD,
      rappel_atteint: recall === null ? null : recall >= RECALL_THRESHOLD
    }
  };
}

const pct = (v) => (v === null ? '—' : `${(100 * v).toFixed(1)} %`);
const yesNo = (v) => (v === null ? 'non évaluable' : v ? 'oui' : 'non');

async function main() {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--config');
  const configIndex = args.indexOf('--config');

  if (!dir) {
    console.error('usage : node tools/gateEval.js <dossier du journal> [--json] [--config <group_gate.json>]');
    process.exit(2);
  }

  const config = configIndex >= 0 ? loadGateConfig(args[configIndex + 1]) : loadGateConfig();
  const { rows: messages, invalid } = await readJsonl(join(dir, 'messages.jsonl'));
  const { rows: labelRows } = await readJsonl(join(dir, 'labels.jsonl'));
  const result = evaluateJournal(messages, labelRows, config);

  if (args.includes('--json')) {
    console.log(JSON.stringify({ ...result, lignes_invalides: invalid }, null, 1));
    return;
  }

  const r = result.retenus_par_étiquette;
  const total = result.étiquetés_au_total;

  console.log(`Journal : ${result.messages} messages${invalid ? `, ${invalid} ligne(s) invalide(s)` : ''}, ` +
    `${result.non_étiquetés} non étiquetés. Règles appliquées : G2, G3, G4 c1 (lexique de group_gate.json).`);
  console.log(`Retenus : ${result.retenus} (T ${r.T}, N ${r.N}, U ${r.U}, sans étiquette ${r.sans_étiquette}).`);
  console.log(`Étiquetés au total : T ${total.T}, N ${total.N}, U ${total.U}.`);
  console.log(`Précision (retenus T ou U sur retenus étiquetés) : ${pct(result.précision)}, ` +
    `borne basse ${pct(result.précision_wilson_bas)}. Seuil ${pct(PRECISION_THRESHOLD)} atteint : ${yesNo(result.seuils.précision_atteinte)}.`);
  console.log(`Rappel (T retenus sur T) : ${pct(result.rappel)}, borne basse ${pct(result.rappel_wilson_bas)}. ` +
    `Seuil ${pct(RECALL_THRESHOLD)} atteint : ${yesNo(result.seuils.rappel_atteint)}.`);
  console.log(`Ignorés par motif : ${Object.entries(result.ignorés_par_motif).map(([k, v]) => `${k} ${v}`).join(', ') || 'aucun'}.`);
  console.log('Non évalué ici : G0, G1, G5, transférés, mention, réponse au bot, c2, d. Seuil proposé, à valider par Alex.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Erreur : ${error.code ?? error.message}`);
    process.exit(1);
  });
}
