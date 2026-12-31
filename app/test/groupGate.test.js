// Filtre déterministe du groupe et Gemini derrière ce filtre (étape E5).
//
// 1. Fonctions pures de groupGate.js (normalisation, lexique, verbes, URL,
//    nettoyage G6, lecture du message, état en mémoire, ouverture du live,
//    configuration).
// 2. Les 20 cas du plan §5.3, joués par createGroupFlow sur une vraie base
//    SQLite temporaire (faits de la règle c2, compteurs, aucun texte).
// 3. Parcours de bout en bout par le runtime de l'agent, avec un faux Gemini et
//    un faux envoi WhatsApp : le ✅ dans le groupe, la liste blanche d'outils,
//    les trois conditions du live, l'historique de 10 minutes, le plafond de
//    réponses texte, la confidentialité de ce qui part.
//
// Aucun réseau, aucun envoi réel, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, systemPrompt } from '../src/agentRuntime.js';
import {
  GROUP_READ_TOOL_NAMES,
  GROUP_TOOL_NAMES,
  GROUP_WRITE_TOOL_NAMES,
  GateConfigError,
  containsUrl,
  FOLLOWUP_SCOPES,
  createGateState,
  evaluateGate,
  followupScope,
  foldText,
  groupLiveState,
  loadGateConfig,
  matchesCompletionVerb,
  matchesLexicon,
  readGroupMessage,
  sanitizeForGemini,
  validateGateConfig,
  withVariantScope
} from '../src/groupGate.js';
import { createGroupFlow, hasOpenCleaningTask, hasOpenNeed, hasOpenTurnToday } from '../src/groupFlow.js';
import { baseE03, tourAspirateur } from './e03Helpers.js';
import { createGroupGateObserver } from '../src/groupIdentity.js';
import { TOOL_DECLARATIONS, executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { sourceRef } from '../src/completionFlow.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const CONFIG_DIR = process.env.HK_CONFIG_DIR || '/app/config';
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const LIVREE = loadGateConfig(join(CONFIG_DIR, 'group_gate.json'));
// Depuis E07 story 7.2 la configuration livrée demande le tri strict. Les essais du filtre d'avant retirent la clé.
const { followup_scope: PORTEE_LIVREE, ...G4_AVANT } = LIVREE.g4;
const CONFIG = { ...LIVREE, g4: G4_AVANT };

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BRUNO_LID = '100000000000002@lid';
const CHRIS_LID = '100000000000003@lid';
const BOT = '33600000099@s.whatsapp.net';
const BOT_LID = '100000000000099@lid';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-14T10:00:00+01:00';
const DAY = '2026-12-14';

const MEMBERS = [
  { member_id: 1, name: 'Alex', whatsapp_id: ALEX, status: 'verified', lid_jid: ALEX_LID },
  { member_id: 2, name: 'Bruno', whatsapp_id: BRUNO, status: 'verified', lid_jid: BRUNO_LID },
  { member_id: 3, name: 'Chris', whatsapp_id: CHRIS, status: 'configured', lid_jid: null }
];

// ============================================================
// 1. FONCTIONS PURES
// ============================================================

describe('configuration du filtre (proposition à valider)', () => {
  test('fichier présent, valide, marqué « proposition à valider »', () => {
    const raw = JSON.parse(readFileSync(join(CONFIG_DIR, 'group_gate.json'), 'utf8'));

    assert.equal(raw.statut, 'proposition à valider');
    assert.equal(CONFIG.g3.max_chars, 500);
    assert.equal(CONFIG.g3.block_urls, true);
    assert.equal(CONFIG.g5.per_author_per_hour, 20);
    assert.equal(CONFIG.g5.per_group_per_hour, 60);
    assert.equal(CONFIG.g6.history_minutes, 10);
    assert.equal(CONFIG.g6.text_replies_per_hour, 6);
    assert.equal(CONFIG.g4.followup_minutes, 10);
    assert.equal(CONFIG.g4.need_open_hours, 12);
    assert.equal(CONFIG.g0.history_grace_seconds, 120);
  });

  test('lexique du plan §5.1 c1, sans « cuisine », sans store ni machine ni four', () => {
    const folded = CONFIG.g4.lexicon.map(foldText);

    for (const term of [
      'poubelle', 'poubelles', 'volet', 'volets', 'lave vaisselle', 'vaisselle', 'aspirateur', 'aspi',
      'serpilliere', 'salle de bain', 'toilettes', 'wc', 'linge', 'textile', 'textiles', 'torchon',
      'torchons', 'serviette', 'serviettes', 'menage', 'salon', 'a qui le tour', 'ton tour', 'mon tour'
    ]) {
      assert.ok(folded.includes(term), term);
    }

    for (const removed of ['cuisine', 'store', 'machine', 'four', 'tri', 'drap', 'planning', 'frigo']) {
      assert.ok(!folded.includes(removed), removed);
    }

    assert.deepEqual(CONFIG.g4.completion_verbs,
      ['fait', 'fini', 'terminé', 'sorti', 'vidé', 'passé', 'ouvert', 'lavé', 'nettoyé']);
  });

  test('la configuration invalide est refusée', () => {
    assert.throws(() => validateGateConfig(null), GateConfigError);
    assert.throws(() => validateGateConfig({}), GateConfigError);

    for (const [path, value] of [
      [['g3', 'max_chars'], 0], [['g4', 'lexicon'], []], [['g5', 'per_author_per_hour'], -1],
      [['g6', 'history_minutes'], 'dix'], [['g0', 'history_grace_seconds'], 1.5]
    ]) {
      const broken = structuredClone(CONFIG);

      broken[path[0]][path[1]] = value;
      assert.throws(() => validateGateConfig(broken), GateConfigError, path.join('.'));
    }
  });

  test('aucune phrase de déclaration codée en dur dans groupGate.js ni groupFlow.js', () => {
    for (const file of ['groupGate.js', 'groupFlow.js']) {
      const source = readFileSync(join(here, '..', 'src', file), 'utf8');
      const code = source.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

      for (const phrase of ["c'est fait", 'j’ai sorti', "j'ai sorti", 'poubelle', 'lave-vaisselle']) {
        assert.ok(!code.includes(phrase), `${file} : ${phrase}`);
      }
    }
  });
});

describe('mots du lexique, verbes, URL, nettoyage', () => {
  test('foldText : casse, accents, apostrophes et tirets', () => {
    assert.equal(foldText('  Lave-Vaisselle ÉTÉ  À qui le tour '), 'lave vaisselle ete a qui le tour');
    assert.equal(foldText('l’aspi'), "l'aspi");
  });

  test('lexique : mots entiers, sans tenir compte de la casse ni des accents', () => {
    for (const text of [
      'La POUBELLE est pleine', 'il faut sortir les poubelles', 'qui fait le lave vaisselle ?',
      'LAVE-VAISSELLE', 'je repasse l\'aspi', 'MENAGE de dimanche', 'ménage', 'serpilliere', 'à qui le tour ?',
      'a qui le tour', 'c\'est ton tour', 'les wc', 'la salle de bain'
    ]) {
      assert.equal(matchesLexicon(text, CONFIG), true, text);
    }

    for (const text of [
      'la cuisine', 'je passe au store ce soir', 'tu viens manger dimanche ?', 'le ménagement',
      'la poubellerie', 'un aspirateurs', 'mon tourniquet', 'toilette', 'serviettesx', ''
    ]) {
      assert.equal(matchesLexicon(text, CONFIG), false, text);
    }
  });

  test('verbes de fin : mots entiers, accents respectés', () => {
    for (const text of ['c\'est fait', 'J\'AI FINI', 'terminé !', 'c\'est sorti', 'vidé', 'passé', 'ouvert', 'lavé', 'nettoyé']) {
      assert.equal(matchesCompletionVerb(text, CONFIG), true, text);
    }

    for (const text of ['je passe au store ce soir', 'je termine', 'refait', 'faites', 'fini2', 'vide', '']) {
      assert.equal(matchesCompletionVerb(text, CONFIG), false, text);
    }
  });

  test('URL : schéma, www ou domaine nu ; le texte ordinaire passe', () => {
    for (const text of [
      'regarde https://exemple.test/x le ménage', 'www.exemple.fr', 'va sur exemple.com', 'http://a.b', 'sur lien.io/page'
    ]) {
      assert.equal(containsUrl(text, CONFIG), true, text);
    }

    for (const text of ['c\'est fait.', 'la poubelle. merci', 'a.m. et p.m.', 'ok...', '12.12.2026', 'prochain lundi, 10h.']) {
      assert.equal(containsUrl(text, CONFIG), false, text);
    }
  });

  test('G6 : mentions remplacées par @membre, numéros par [numéro], texte ordinaire intact', () => {
    assert.equal(sanitizeForGemini('@33600000001 tu peux m\'aider ?'), '@membre tu peux m\'aider ?');
    assert.equal(sanitizeForGemini('@100000000000002 et @+33600000003'), '@membre et @membre');
    assert.equal(sanitizeForGemini('appelle le 0612345678 ou +33600000002'), 'appelle le [numéro] ou [numéro]');
    assert.equal(sanitizeForGemini('  la poubelle de 2026-12-14  '), 'la poubelle de 2026-12-14');
  });
});

describe('lecture du message', () => {
  const key = { remoteJid: GROUP, id: 'X1', fromMe: false, participant: BRUNO };

  test('texte simple, texte étendu, enveloppe éphémère', () => {
    assert.deepEqual(readGroupMessage({ key, message: { conversation: 'a' } }),
      { kind: 'text', text: 'a', forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null });
    assert.equal(readGroupMessage({ key, message: { extendedTextMessage: { text: 'b' } } }).text, 'b');
    assert.equal(readGroupMessage({ key, message: { ephemeralMessage: { message: { conversation: 'c' } } } }).text, 'c');
  });

  test('légende, vocal, vidéo, sticker : pas du texte saisi ; réaction : à part', () => {
    for (const message of [
      { imageMessage: { caption: 'volets ouverts' } }, { videoMessage: { caption: 'x' } },
      { audioMessage: {} }, { stickerMessage: {} }, { documentMessage: { caption: 'x' } }, null, undefined
    ]) {
      assert.equal(readGroupMessage({ key, message }).kind, 'not_text');
    }

    assert.equal(readGroupMessage({ key, message: { reactionMessage: { text: '👍' } } }).kind, 'reaction');
  });

  test('transféré, mentions normalisées, message cité', () => {
    const read = readGroupMessage({
      key,
      message: { extendedTextMessage: {
        text: 'x',
        contextInfo: {
          isForwarded: true,
          mentionedJid: ['33600000099:12@s.whatsapp.net', 7],
          stanzaId: 'BOT1',
          participant: '100000000000099:3@lid'
        }
      } }
    });

    assert.equal(read.forwarded, true);
    assert.deepEqual(read.mentioned, [BOT]);
    assert.equal(read.quotedId, 'BOT1');
    assert.equal(read.quotedParticipant, BOT_LID);

    assert.equal(readGroupMessage({ key, message: { extendedTextMessage: {
      text: 'x', contextInfo: { forwardingScore: 3 } } } }).forwarded, true);
  });
});

describe('état en mémoire et ouverture du live', () => {
  test('relivraison, suite d\'un message retenu, limites horaires, plafond de réponses', () => {
    const state = createGateState(CONFIG);
    const t0 = Date.parse(NOW);
    const minute = 60 * 1000;

    assert.equal(state.markSeen('A'), false);
    assert.equal(state.markSeen('A'), true);
    assert.equal(state.markSeen(undefined), false);
    assert.equal(state.markSeen(undefined), false);

    assert.equal(state.followupActive('m1', t0), false);
    state.noteRetained('m1', 'R1', t0);
    assert.equal(state.followupActive('m1', t0 + 9 * minute), true);
    assert.equal(state.followupActive('m1', t0 + 10 * minute), false);
    assert.equal(state.followupActive('m2', t0 + minute), false);
    assert.equal(state.isRetainedId('R1'), true);
    assert.equal(state.isRetainedId('R2'), false);

    for (let i = 0; i < 5; i += 1) state.noteRetained('m2', `Q${i}`, t0 + i);
    assert.deepEqual(state.counts('m2', t0 + 10), { author: 5, group: 6 });
    assert.deepEqual(state.counts('m2', t0 + 60 * minute + 2), { author: 2, group: 2 });
    assert.deepEqual(state.counts('m2', t0 + 61 * minute), { author: 0, group: 0 });

    for (let i = 0; i < 6; i += 1) {
      assert.equal(state.canReply(t0 + i), true);
      state.noteReply(t0 + i);
    }

    assert.equal(state.canReply(t0 + 10), false);
    assert.equal(state.canReply(t0 + 61 * minute), true);
  });

  test('live : trois conditions, sinon rien ne part', () => {
    const cases = [
      [{ mode: 'live', groupEnabled: true, switchOn: true }, { live: true, closedReason: null }],
      [{ mode: 'live', groupEnabled: true, switchOn: false }, { live: false, closedReason: 'switch_off' }],
      [{ mode: 'live', groupEnabled: true, switchOn: undefined }, { live: false, closedReason: 'switch_off' }],
      [{ mode: 'live', groupEnabled: false, switchOn: true }, { live: false, closedReason: 'group_env_off' }],
      [{ mode: 'live', groupEnabled: undefined, switchOn: true }, { live: false, closedReason: 'group_env_off' }],
      [{ mode: 'shadow', groupEnabled: true, switchOn: true }, { live: false, closedReason: null }],
      [{ mode: 'off', groupEnabled: true, switchOn: true }, { live: false, closedReason: null }]
    ];

    for (const [input, expected] of cases) assert.deepEqual(groupLiveState(input), expected, JSON.stringify(input));
  });

  test('liste blanche des outils du groupe', () => {
    assert.deepEqual([...GROUP_WRITE_TOOL_NAMES].sort(), [
      'answer_exchange', 'answer_replacement_request', 'answer_rule_proposal', 'attest_cleaning_task_done',
      'cancel_done_declaration', 'cancel_exchange', 'contest_cleaning_attestation',
      'declare_cleaning_done_for_other',
      'declare_my_cleaning_task_done', 'declare_turn_done', 'propose_exchange',
      'record_decision', 'revoke_decision', 'signal_turn_needed'
    ]);

    for (const forbidden of [
      'set_my_reminder_preference', 'cancel_my_reminder_preference', 'get_my_reminder_preferences'
    ]) {
      assert.ok(!GROUP_TOOL_NAMES.has(forbidden), forbidden);
    }

    assert.ok(GROUP_READ_TOOL_NAMES.has('get_household_turns'));
    assert.ok(GROUP_READ_TOOL_NAMES.has('list_decisions'));
    assert.ok(GROUP_READ_TOOL_NAMES.has('list_my_exchanges'));
  });
});

describe('evaluateGate : ordre des règles', () => {
  const base = () => ({
    type: 'notify', fromMe: false, timestampSeconds: Date.parse(NOW) / 1000, startedAtMs: Date.parse(NOW),
    duplicate: false, author: { ok: true, member: MEMBERS[1], via: 'phone' },
    content: { kind: 'text', text: 'la poubelle', forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null },
    mentionsBot: false, repliesToBot: false, repliesToRetained: false, followup: false,
    facts: { openNeed: () => false, openCleaningTask: () => false },
    counts: { author: 0, group: 0 }
  });

  test('retenu : raison et texte nettoyé', () => {
    assert.deepEqual(evaluateGate(base(), CONFIG), { retained: true, reason: 'c1_lexicon', text: 'la poubelle' });
  });

  test('G0 avant tout, puis G1, G2, G3, G4, G5', () => {
    const run = (patch) => evaluateGate({ ...base(), ...patch }, CONFIG).reason;
    const text = (t, extra = {}) => ({ content: { ...base().content, text: t, ...extra } });

    assert.equal(run({ fromMe: true, author: { ok: false, reason: 'unknown' } }), 'g0_from_me');
    // « append » : message arrivé pendant une coupure, traité comme « notify ».
    assert.equal(run({ type: 'append' }), 'c1_lexicon');
    assert.equal(run({ type: 'history' }), 'g0_not_notify');
    assert.equal(run({ timestampSeconds: Date.parse(NOW) / 1000 - 121 }), 'g0_history');
    assert.equal(run({ timestampSeconds: Date.parse(NOW) / 1000 - 119 }), 'c1_lexicon');
    assert.equal(run({ duplicate: true }), 'g0_duplicate');
    assert.equal(run({ author: { ok: false, reason: 'conflict' }, duplicate: false }), 'g1_conflict');
    assert.equal(run({ author: { ok: false, reason: 'n_importe_quoi' } }), 'g1_unknown');
    assert.equal(run({ content: { kind: 'reaction' } }), 'g2_reaction');
    assert.equal(run({ content: { kind: 'not_text' } }), 'g2_not_text');
    assert.equal(run(text('la poubelle', { forwarded: true })), 'g2_forwarded');
    assert.equal(run(text('   ')), 'g3_empty');
    assert.equal(run(text('ménage '.repeat(100))), 'g3_too_long');
    assert.equal(run(text('regarde https://exemple.test le ménage')), 'g3_url');
    assert.equal(run(text('bonjour')), 'g4_no_match');
    assert.equal(run({ counts: { author: 20, group: 0 } }), 'g5_rate_author');
    assert.equal(run({ counts: { author: 0, group: 60 } }), 'g5_rate_group');
    assert.equal(run({ counts: { author: 19, group: 59 } }), 'c1_lexicon');
  });

  test('G4 : a, b, c1, c2, d dans cet ordre ; c2 demande un fait ouvert', () => {
    const run = (patch, t = 'bonjour') => evaluateGate(
      { ...base(), content: { ...base().content, text: t }, ...patch }, CONFIG
    ).reason;

    assert.equal(run({ mentionsBot: true, repliesToBot: true }, 'la poubelle'), 'a_mention');
    assert.equal(run({ repliesToBot: true }, 'la poubelle'), 'b_reply_bot');
    assert.equal(run({}, 'la poubelle'), 'c1_lexicon');
    assert.equal(run({}, 'c\'est fait'), 'g4_no_match');
    assert.equal(run({ facts: { openNeed: () => true, openCleaningTask: () => false } }, 'c\'est fait'), 'c2_completion');
    assert.equal(run({ facts: { openNeed: () => false, openCleaningTask: () => true } }, 'c\'est fait'), 'c2_completion');
    assert.equal(run({ facts: { openNeed: () => true, openCleaningTask: () => true } }, 'bonjour'), 'g4_no_match');
    assert.equal(run({ followup: true, facts: { openNeed: () => true } }, 'bonjour'), 'd_followup');
    assert.equal(run({ repliesToRetained: true }, 'bonjour'), 'd_followup');
  });

  test('un fait n\'est cherché en base que si un verbe de fin est présent', () => {
    let calls = 0;
    const facts = { openNeed: () => { calls += 1; return true; }, openCleaningTask: () => { calls += 1; return true; } };
    const input = { ...base(), facts, content: { ...base().content, text: 'bonjour' } };

    evaluateGate(input, CONFIG);
    evaluateGate({ ...input, content: { ...input.content, text: 'la poubelle' } }, CONFIG);
    assert.equal(calls, 0);
    evaluateGate({ ...input, content: { ...input.content, text: 'c\'est fait' } }, CONFIG);
    assert.ok(calls > 0);
  });
});

// ============================================================
// OUTILS DE BASE
// ============================================================

function makeFlowDb({ tasks = [], needs = [] } = {}) {
  const db = new DatabaseSync(':memory:');

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);

  for (const [code, name, status] of tasks) {
    const done = status === 'completed';

    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
      created_at, updated_at, completed_at, completed_by)
      VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', ?, 1, 'x', 'x', ?, ?)`)
      .run(`cleaning:2026-12-13:${code}`, code, name, status || 'pending',
        done ? 'x' : null, done ? name : null);
  }

  needs.forEach(([obligation, by], index) => {
    db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by,
      source, source_ref, created_at) VALUES (?, ?, 'need', ?, NULL, ?, 'private', ?, ?)`)
      .run(`need:${obligation}:t${index}`, obligation, DAY, by, `n${index}`, NOW);
  });

  return db;
}

let counter = 0;

// Message du groupe : participant, texte, contenu et clé libres.
function groupMessage({ participant = BRUNO, alt, text = 'bonjour', id, content, key = {}, ts = Math.floor(Date.parse(NOW) / 1000) } = {}) {
  counter += 1;

  const message = {
    key: { remoteJid: GROUP, fromMe: false, id: id || `GM${counter}`, participant, ...key },
    messageTimestamp: ts,
    message: content ?? { conversation: text }
  };

  if (alt) message.key.participantAlt = alt;

  return message;
}

function statsRows(db, filter = '') {
  return db.prepare(`SELECT day, mode, outcome, reason, count FROM hk_group_gate_stats
    ${filter} ORDER BY mode, outcome, reason`).all().map((r) => ({ ...r }));
}

const decisionCounts = (db) => Object.fromEntries(
  statsRows(db, "WHERE outcome IN ('retained', 'ignored')")
    .map((r) => [`${r.outcome}/${r.reason}`, r.count])
);

// ============================================================
// 2. LES 20 CAS DU PLAN §5.3
// ============================================================

describe('les 20 cas du plan §5.3 (createGroupFlow, base SQLite)', () => {
  let db;
  let now;
  let flow;
  const botIds = [BOT, BOT_LID];

  function make({ mode = 'shadow', groupEnabled = false, ...setup } = {}) {
    db = makeFlowDb(setup);
    now = new Date(NOW);

    const observer = createGroupGateObserver({ db, mode, loadMembers: () => MEMBERS, clock: () => now });

    flow = createGroupFlow({
      db, mode, groupEnabled, groupJid: GROUP, loadMembers: () => MEMBERS, observer,
      clock: () => now, startedAtMs: now.getTime(), botJids: botIds, config: CONFIG
    });
  }

  afterEach(() => db?.close());

  const decide = (spec, options) => flow.decide(groupMessage(spec), options);
  const reasonOf = (spec, options) => decide(spec, options).reason;

  test('1 à 3 : « J\'ai sorti les poubelles », « la poubelle est pleine », « c\'est à qui le lave-vaisselle ? » : retenus (c1)', () => {
    make();

    assert.equal(reasonOf({ text: 'J\'ai sorti les poubelles' }), 'c1_lexicon');
    assert.equal(reasonOf({ text: 'la poubelle est pleine' }), 'c1_lexicon');
    assert.equal(reasonOf({ text: 'c\'est à qui le lave-vaisselle ?' }), 'c1_lexicon');
    assert.deepEqual(decisionCounts(db), { 'retained/c1_lexicon': 3 });
  });

  test('4 : « c\'est fait » de Chris, tâche du grand ménage ouverte : retenu (c2)', () => {
    make({ tasks: [['common', 'Chris']] });

    const result = decide({ participant: CHRIS, text: 'c\'est fait' });

    assert.equal(result.retained, true);
    assert.equal(result.reason, 'c2_completion');
    assert.equal(result.member.name, 'Chris');
  });

  test('4 bis : c2 aussi pour un signal ouvert, et pas pour un signal déjà suivi d\'un fait, ni trop ancien', () => {
    make({ needs: [['bins', 'Chris']] });
    assert.equal(reasonOf({ text: 'c\'est fait' }), 'c2_completion');

    // Un « fait » non annulé de la même obligation après le signal le ferme.
    db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by,
      source, source_ref, created_at) VALUES ('done:bins:z', 'bins', 'done', ?, 'Bruno', 'Bruno',
      'group', 'z', ?)`).run(DAY, NOW);
    assert.equal(hasOpenNeed(db, now.getTime(), 12), false);

    // Annulé : le signal redevient ouvert.
    db.prepare(`INSERT INTO ob_event_voids (event_id, voided_by, role, source_ref, voided_at)
      VALUES ((SELECT id FROM ob_events WHERE event_key = 'done:bins:z'), 'Bruno', 'declarant', 'z', ?)`).run(NOW);
    assert.equal(hasOpenNeed(db, now.getTime(), 12), true);

    // Plus de 12 h après.
    assert.equal(hasOpenNeed(db, now.getTime() + 13 * 3600 * 1000, 12), false);
  });

  test('4 ter : tâche du grand ménage ouverte seulement si elle est dans le cycle en cours et non terminée', () => {
    make({ tasks: [['kitchen', 'Bruno', 'completed'], ['common', 'Chris', 'cancelled'], ['bathroom', 'Alex']] });

    assert.equal(hasOpenCleaningTask(db, 'Bruno', DAY), false);
    assert.equal(hasOpenCleaningTask(db, 'Chris', DAY), false);
    assert.equal(hasOpenCleaningTask(db, 'Alex', DAY), true);
    assert.equal(hasOpenCleaningTask(db, 'Alex', '2026-12-12'), false);
    assert.equal(hasOpenCleaningTask(db, 'Alex', '2026-12-13'), true);
    assert.equal(hasOpenCleaningTask(db, 'Alex', '2026-12-19'), true);
    assert.equal(hasOpenCleaningTask(db, 'Alex', '2026-12-20'), false);
    assert.equal(hasOpenCleaningTask(db, null, DAY), false);
  });

  test('5 : « c\'est fait » sans tâche ouverte ni signal : ignoré', () => {
    make();

    const result = decide({ text: 'c\'est fait' });

    assert.equal(result.retained, false);
    assert.equal(result.reason, 'g4_no_match');
  });

  test('6 et 7 : « la cuisine » 3 min après le n°4 : retenu (d) pour le même auteur, ignoré pour un autre', () => {
    make({ tasks: [['common', 'Chris']] });

    assert.equal(reasonOf({ participant: CHRIS, text: 'c\'est fait' }), 'c2_completion');
    now = new Date(now.getTime() + 3 * 60 * 1000);

    assert.equal(reasonOf({ participant: CHRIS, text: 'la cuisine' }), 'd_followup');
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'g4_no_match');
    assert.equal(reasonOf({ participant: ALEX, text: 'la cuisine' }), 'g4_no_match');

    // Passé 10 minutes sans nouveau message retenu : plus de suite.
    now = new Date(now.getTime() + 20 * 60 * 1000);
    assert.equal(reasonOf({ participant: CHRIS, text: 'la cuisine' }), 'g4_no_match');
  });

  test('6 bis : la suite se prolonge de message retenu en message retenu', () => {
    make();

    assert.equal(reasonOf({ text: 'la poubelle' }), 'c1_lexicon');

    for (let i = 0; i < 3; i += 1) {
      now = new Date(now.getTime() + 8 * 60 * 1000);
      assert.equal(reasonOf({ text: 'ok merci' }), 'd_followup');
    }
  });

  test('8 et 9 : « je passe au store ce soir » et « tu viens manger dimanche ? » : ignorés, même avec une tâche ouverte', () => {
    make({ tasks: [['common', 'Chris']], needs: [['bins', 'Alex']] });

    assert.equal(reasonOf({ participant: CHRIS, text: 'je passe au store ce soir' }), 'g4_no_match');
    assert.equal(reasonOf({ participant: CHRIS, text: 'tu viens manger dimanche ?' }), 'g4_no_match');
  });

  test('10 : message transféré contenant « poubelle » : ignoré (G2)', () => {
    make();

    assert.equal(reasonOf({ content: { extendedTextMessage: {
      text: 'la poubelle', contextInfo: { isForwarded: true, forwardingScore: 1 } } } }), 'g2_forwarded');
  });

  test('11 : photo avec la légende « volets ouverts » : ignorée (G2)', () => {
    make();

    assert.equal(reasonOf({ content: { imageMessage: { caption: 'volets ouverts' } } }), 'g2_not_text');
    assert.equal(reasonOf({ content: { videoMessage: { caption: 'volets ouverts' } } }), 'g2_not_text');
    assert.equal(reasonOf({ content: { reactionMessage: { text: '✅' } } }), 'g2_reaction');
  });

  test('12 : réponse citant un message du bot, « ok » : retenue (b), par l\'auteur du message cité, l\'identifiant ou une livraison du groupe', () => {
    make();

    const reply = (contextInfo) => ({ content: { extendedTextMessage: { text: 'ok', contextInfo } } });

    // Par l'identifiant du bot (numéro ou @lid, appareil ignoré).
    assert.equal(reasonOf(reply({ stanzaId: 'Q1', participant: '33600000099:5@s.whatsapp.net' })), 'b_reply_bot');
    assert.equal(reasonOf(reply({ stanzaId: 'Q2', participant: BOT_LID })), 'b_reply_bot');

    // Par un message que le runtime vient d'envoyer.
    flow.rememberBotMessage('SENT1');
    assert.equal(reasonOf(reply({ stanzaId: 'SENT1', participant: 'inconnu' })), 'b_reply_bot');

    // Par une livraison du groupe (annonce du dimanche).
    db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, delivery_day, task_ids,
      fingerprint, body, preference_applies, status, message_id, created_at, updated_at)
      VALUES ('prod:t', 'cleaning_announcement', 'group', NULL, ?, '[]', 'f', 'Annonce', 0, 'sent', 'ANN1', 'x', 'x')`)
      .run(DAY);
    assert.equal(reasonOf(reply({ stanzaId: 'ANN1' })), 'b_reply_bot');

    // Réponse à un message d'un colocataire : pas (b).
    assert.equal(decide({ participant: CHRIS, content: { extendedTextMessage: {
      text: 'ok', contextInfo: { stanzaId: 'AUTRE', participant: ALEX } } } }).reason, 'g4_no_match');
  });

  test('13 : « @Housekeeper tu peux m\'aider ? » avec le bot mentionné : retenu (a), texte sans numéro', () => {
    make();

    const result = decide({ content: { extendedTextMessage: {
      text: '@33600000099 tu peux m\'aider ?',
      contextInfo: { mentionedJid: [BOT] }
    } } });

    assert.equal(result.reason, 'a_mention');
    assert.equal(result.text, '@membre tu peux m\'aider ?');

    // Mention d'un colocataire seulement : pas (a).
    assert.equal(reasonOf({ participant: ALEX, content: { extendedTextMessage: {
      text: '@33600000001 tu peux m\'aider ?', contextInfo: { mentionedJid: [ALEX] } } } }), 'g4_no_match');
  });

  test('14 : auteur @lid sans participantAlt, non vérifié : ignoré (lid_unmapped)', () => {
    make();

    assert.equal(reasonOf({ participant: CHRIS_LID, text: 'la poubelle' }), 'g1_lid_unmapped');
    assert.equal(reasonOf({ participant: '100000000000077@lid', text: 'la poubelle' }), 'g1_lid_unmapped');
  });

  test('15 : numéro d\'Alex et @lid vérifié de Bruno : ignoré (conflict)', () => {
    make();

    assert.equal(reasonOf({ participant: ALEX, alt: BRUNO_LID, text: 'la poubelle' }), 'g1_conflict');
    assert.equal(reasonOf({ participant: '33600000042@s.whatsapp.net', text: 'la poubelle' }), 'g1_unknown');
  });

  test('16 : le 21e message retenu dans l\'heure, même auteur : ignoré (rate) ; libéré une heure après', () => {
    make();

    for (let i = 0; i < 20; i += 1) assert.equal(reasonOf({ text: 'la poubelle' }), 'c1_lexicon', `message ${i + 1}`);

    assert.equal(reasonOf({ text: 'la poubelle' }), 'g5_rate_author');
    // Un autre auteur n'est pas touché.
    assert.equal(reasonOf({ participant: ALEX, text: 'la poubelle' }), 'c1_lexicon');

    now = new Date(now.getTime() + 61 * 60 * 1000);
    assert.equal(reasonOf({ text: 'la poubelle' }), 'c1_lexicon');
  });

  test('17 : 600 caractères avec « ménage » : ignoré (G3) ; 500 passent, vide refusé', () => {
    make();

    assert.equal(reasonOf({ text: `ménage ${'x'.repeat(593)}` }), 'g3_too_long');
    assert.equal(reasonOf({ text: `ménage ${'x'.repeat(493)}` }), 'c1_lexicon');
    assert.equal(reasonOf({ text: '   ' }), 'g3_empty');
  });

  test('18 : fromMe, historique et relivraison : ignorés (G0)', () => {
    make();
    const startedAtMs = now.getTime();

    assert.equal(reasonOf({ text: 'la poubelle', key: { fromMe: true } }), 'g0_from_me');
    assert.equal(reasonOf({ text: 'la poubelle' }, { type: 'history' }), 'g0_not_notify');
    assert.equal(reasonOf({ text: 'la poubelle', ts: startedAtMs / 1000 - 300 }), 'g0_history');
    assert.equal(reasonOf({ text: 'la poubelle', ts: startedAtMs / 1000 - 100 }), 'c1_lexicon');
    // Sans horodatage : jamais traité comme historique.
    assert.equal(reasonOf({ text: 'la poubelle', ts: null }), 'c1_lexicon');

    const message = groupMessage({ text: 'la poubelle', id: 'DUP1' });

    assert.equal(flow.decide(message).retained, true);
    assert.equal(flow.decide(structuredClone(message)).reason, 'g0_duplicate');

    // Déjà traité par le runtime (agent_processed) : relivraison même après redémarrage.
    db.exec(`CREATE TABLE IF NOT EXISTS agent_processed (message_key TEXT PRIMARY KEY, status TEXT, created_at TEXT, updated_at TEXT)`);
    db.prepare("INSERT INTO agent_processed VALUES (?, 'completed', 'x', 'x')").run(`${GROUP}:DUP2`);
    assert.equal(reasonOf({ text: 'la poubelle', id: 'DUP2' }), 'g0_duplicate');
  });

  test('19 : « regarde https://… le ménage » : ignoré (URL)', () => {
    make();

    assert.equal(reasonOf({ text: 'regarde https://exemple.test/x le ménage' }), 'g3_url');
  });

  test('shadow : jamais de texte à Gemini, décisions et auteurs comptés, aucun texte ni numéro en base', () => {
    make({ mode: 'shadow', groupEnabled: true });

    const result = decide({ text: 'la poubelle est pleine @33600000001 0612345678' });

    assert.equal(result.retained, true);
    assert.equal(result.live, false);

    const raw = JSON.stringify(statsRows(db));

    assert.doesNotMatch(raw, /poubelle|pleine|\d{6,}|@/);
    assert.deepEqual(statsRows(db).map((r) => `${r.mode}/${r.outcome}/${r.reason}`), [
      'shadow/recognized/m2_phone', 'shadow/retained/c1_lexicon'
    ]);
  });

  test('mode off : aucune décision, aucun compteur', () => {
    make({ mode: 'off', groupEnabled: true });

    assert.equal(decide({ text: 'la poubelle' }), null);
    assert.deepEqual(statsRows(db), []);
  });

  test('live à moitié ouvert : décision comptée comme shadow, motif de fermeture compté, live faux', () => {
    make({ mode: 'live', groupEnabled: true });

    const noSwitch = decide({ text: 'la poubelle' });

    assert.equal(noSwitch.retained, true);
    assert.equal(noSwitch.live, false);

    make({ mode: 'live', groupEnabled: false });
    setSwitch(db, 'group.gate', true);
    assert.equal(decide({ text: 'la poubelle' }).live, false);
    assert.deepEqual(statsRows(db, "WHERE outcome = 'closed'").map((r) => r.reason), ['group_env_off']);

    make({ mode: 'live', groupEnabled: true });
    setSwitch(db, 'group.gate', true);
    assert.equal(decide({ text: 'la poubelle' }).live, true);
    assert.deepEqual(statsRows(db, "WHERE outcome = 'closed'"), []);
    assert.deepEqual(statsRows(db, "WHERE outcome = 'retained'").map((r) => r.mode), ['live']);

    // Interrupteur éteint : arrêt immédiat.
    setSwitch(db, 'group.gate', false);
    assert.equal(decide({ text: 'la poubelle' }).live, false);
  });

  test('configuration illisible : filtre inactif, aucune exception', (t) => {
    t.mock.method(console, 'error', () => {});
    db = makeFlowDb();

    const observer = createGroupGateObserver({ db, mode: 'live', loadMembers: () => MEMBERS });
    const broken = createGroupFlow({
      db, mode: 'live', groupEnabled: true, groupJid: GROUP, loadMembers: () => MEMBERS, observer,
      config: { invalide: true }
    });

    assert.equal(broken.decide(groupMessage({ text: 'la poubelle' })), null);
    assert.equal(broken.canReply(), false);
    assert.deepEqual(statsRows(db), []);
  });
});

// ============================================================
// 3. PARCOURS DE BOUT EN BOUT (runtime, faux Gemini, faux WhatsApp)
// ============================================================

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_BOT_JIDS: `${BOT},${BOT_LID}`,
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('parcours de bout en bout dans le groupe', () => {
  let dir;
  let dbFile;
  let advance = () => {};
  const saved = {};

  const withDb = (fn) => {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  };
  const open = (...names) => withDb((handle) => names.forEach((name) => setSwitch(handle, name, true)));
  const sqlAll = (query, ...params) => withDb((handle) => handle.prepare(query).all(...params).map((r) => ({ ...r })));

  function makeRuntime(script = [], { botJids } = {}) {
    const calls = { generate: [], sent: [], models: 0 };
    const queue = [...script];
    let sentCounter = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        calls.models += 1;

        return { ok: true, json: async () => ({ models: [{
          name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
      }

      calls.generate.push(JSON.parse(init.body));

      const turn = queue.shift() || { text: 'NO_REPLY' };
      const parts = turn.calls
        ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ text: turn.text }];

      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        sentCounter += 1;
        calls.sent.push({ jid, content });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids,
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  const reactSends = (calls) => calls.sent.filter((s) => s.content.react);
  const textSends = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string');

  async function say(runtime, spec) {
    const message = groupMessage({ ts: Math.floor(Date.now() / 1000), ...spec });

    await runtime.handleMessage(message, spec.text ?? 'bonjour');

    return message;
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    advance = (ms) => t.mock.timers.tick(ms);
    dir = await mkdtemp(join(tmpdir(), 'hk-gate-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, '${BRUNO_LID}', 'verified', 0, 'x'),
             (3, NULL, 'configured', 0, 'x')`);
    addOperation(db);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();

    for (const [code, name] of Object.entries({ kitchen: 'Bruno', bathroom: 'Alex', common: 'Chris' })) {
      db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
        created_at, updated_at) VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')`)
        .run(`cleaning:2026-12-13:${code}`, code, name);
    }

    db.close();

    for (const [name, value] of Object.entries(BASE_ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('« c\'est fait la cuisine » dans le groupe : tâche close, ✅ sur le message tel que reçu, aucun texte', async () => {
    open('group.gate', 'reactions');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] },
      { text: 'NO_REPLY' }
    ]);

    // Bruno écrit en mode @lid : participant @lid, numéro dans participantAlt.
    const message = await say(runtime, {
      participant: BRUNO_LID, alt: BRUNO, text: 'c\'est fait la cuisine', id: 'MSG1'
    });

    assert.equal(calls.generate.length, 2);
    assert.equal(sqlAll("SELECT status, completed_by FROM tm_tasks WHERE task_code = 'kitchen'")[0].status, 'completed');
    assert.equal(sqlAll("SELECT status FROM tm_tasks WHERE task_code = 'bathroom'")[0].status, 'pending');

    // ✅ sur la clé reçue : participant @lid conservé, jamais participantAlt.
    assert.deepEqual(reactSends(calls).map((s) => [s.jid, s.content.react]), [
      [GROUP, { text: '✅', key: { remoteJid: GROUP, id: 'MSG1', participant: BRUNO_LID, fromMe: false } }]
    ]);
    assert.ok(!JSON.stringify(reactSends(calls)).includes('participantAlt'));
    assert.deepEqual(textSends(calls), []);

    const [row] = sqlAll('SELECT * FROM hk_reactions');

    assert.equal(row.chat_kind, 'group');
    assert.equal(row.status, 'sent');
    assert.equal(row.reaction_key, `react:${sourceRef(`${GROUP}:${message.key.id}`)}`);

    // Compteurs : auteur reconnu, retenu (c2), réponse texte absente.
    assert.deepEqual(sqlAll("SELECT mode, outcome, reason, count FROM hk_group_gate_stats ORDER BY outcome, reason")
      .map((r) => `${r.mode}/${r.outcome}/${r.reason}/${r.count}`), [
      'live/recognized/m2_phone/1', 'live/retained/c2_completion/1'
    ]);

    // L'identité vient du code : l'auteur est Bruno, ce que voit Gemini.
    const first = calls.generate[0];

    assert.match(JSON.stringify(first.contents), /L'auteur identifié par l'application est Bruno/);
    assert.match(first.systemInstruction.parts[0].text, /RÈGLE DU GROUPE/);
    assert.match(first.systemInstruction.parts[0].text, /NO_REPLY/);
  });

  test('« j\'ai vidé le lave-vaisselle » dans le groupe : événement « group », ✅, puis « annule » retire le ✅', async () => {
    open('group.gate', 'reactions', 'dishwasher.tools');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'NO_REPLY' },
      { calls: [{ name: 'cancel_done_declaration', args: { subject: 'dishwasher' } }] },
      { text: 'NO_REPLY' }
    ]);

    await say(runtime, { participant: ALEX, text: 'j\'ai vidé le lave-vaisselle', id: 'DW1' });

    const events = sqlAll("SELECT obligation, action, performed_by, declared_by, source FROM ob_events WHERE source = 'group'");

    assert.deepEqual(events, [
      { obligation: 'dishwasher', action: 'done', performed_by: 'Alex', declared_by: 'Alex', source: 'group' }
    ]);
    assert.equal(reactSends(calls).length, 1);
    assert.deepEqual(textSends(calls), []);

    // « annule, je me suis trompé » : aucun mot du lexique, retenu comme suite (d).
    advance(60 * 1000);
    await say(runtime, { participant: ALEX, text: 'annule, je me suis trompé', id: 'DW2' });

    assert.equal(sqlAll('SELECT * FROM ob_event_voids').length, 1);
    assert.deepEqual(reactSends(calls).map((s) => s.content.react.text), ['✅', '']);
    assert.deepEqual(textSends(calls), []);
    assert.ok(sqlAll("SELECT reason FROM hk_group_gate_stats WHERE outcome = 'retained'")
      .some((r) => r.reason === 'd_followup'));

    // Pas d'historique d'un autre auteur : celui de Bruno ne contient rien d'Alex.
    assert.deepEqual(sqlAll("SELECT DISTINCT chat_key FROM agent_turns"), [{ chat_key: 'group:m1' }]);
  });

  test('message hors ménage : aucun appel Gemini, aucune réponse', async () => {
    open('group.gate', 'reactions');

    const { runtime, calls } = makeRuntime();

    for (const text of ['tu viens manger dimanche ?', 'je passe au store ce soir', 'mdr', 'c\'est fait']) {
      await say(runtime, { participant: ALEX_LID, text });
    }

    // « c'est fait » : Alex a pourtant une tâche ouverte, donc retenu (c2) ; les trois autres non.
    assert.equal(calls.generate.length, 1);

    const ignoredOnly = makeRuntime();

    withDb((handle) => handle.exec(
      "UPDATE tm_tasks SET status = 'completed', completed_at = 'x', completed_by = assigned_to"));

    for (const text of ['tu viens manger dimanche ?', 'je passe au store ce soir', 'mdr', 'c\'est fait']) {
      await say(ignoredOnly.runtime, { participant: BRUNO, text });
    }

    assert.equal(ignoredOnly.calls.generate.length, 0);
    assert.deepEqual(ignoredOnly.calls.sent, []);
    assert.equal(ignoredOnly.calls.models, 0);
  });

  test('interrupteur group.gate éteint : rien ne part chez Gemini ; allumé : un appel', async () => {
    const text = 'la poubelle est pleine';
    const attempt = async (on) => {
      withDb((handle) => setSwitch(handle, 'group.gate', on));

      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }]);

      await say(runtime, { participant: BRUNO, text });

      return calls;
    };

    const closed = await attempt(false);

    assert.equal(closed.generate.length, 0);
    assert.deepEqual(closed.sent, []);
    assert.equal(closed.models, 0);
    assert.equal(withDb((handle) => handle.prepare('SELECT COUNT(*) AS n FROM agent_turns').get().n), 0);

    assert.equal((await attempt(true)).generate.length, 1);
  });

  test('stats : live à moitié ouvert compté comme shadow avec le motif de fermeture', async () => {
    process.env.HOUSEKEEPER_GROUP_GATE_MODE = 'live';
    const { runtime, calls } = makeRuntime();

    await say(runtime, { participant: BRUNO, text: 'la poubelle est pleine' });
    await say(runtime, { participant: ALEX, text: 'bonjour tout le monde' });

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(sqlAll('SELECT mode, outcome, reason, count FROM hk_group_gate_stats ORDER BY outcome, reason')
      .map((r) => `${r.mode}/${r.outcome}/${r.reason}/${r.count}`), [
      'shadow/closed/switch_off/1', 'shadow/ignored/g4_no_match/1', 'shadow/recognized/m1_phone/1',
      'shadow/recognized/m2_phone/1', 'shadow/retained/c1_lexicon/1'
    ]);
  });

  test('outils du groupe : liste blanche seulement, aucune préférence ni mémoire, refus à l\'exécution', async () => {
    open('group.gate', 'reactions', 'dishwasher.tools', 'bins.tools', 'handbook.read');

    const { runtime, calls } = makeRuntime([
      { calls: [
        { name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } },
        { name: 'get_my_reminder_preferences', args: {} },
        { name: 'cancel_my_reminder_preference', args: { preference_id: 1 } }
      ] },
      { text: 'Ça se fait en privé.' }
    ]);

    await say(runtime, { participant: BRUNO, text: 'coupe mes rappels de la poubelle', id: 'PREF1' });

    const declared = calls.generate[0].tools[0].functionDeclarations.map((d) => d.name);

    for (const name of declared) assert.ok(GROUP_TOOL_NAMES.has(name), name);
    for (const name of ['set_my_reminder_preference', 'get_my_reminder_preferences', 'cancel_my_reminder_preference']) {
      assert.ok(!declared.includes(name), name);
      assert.ok(TOOL_DECLARATIONS.some((d) => d.name === name));
    }

    for (const name of ['declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration',
      'declare_my_cleaning_task_done', 'attest_cleaning_task_done', 'get_household_turns', 'get_current_datetime']) {
      assert.ok(declared.includes(name), name);
    }

    // Même si Gemini les appelle : refusés, rien d'écrit.
    const answers = calls.generate[1].contents.at(-1).parts.map((p) => p.functionResponse.response);

    assert.deepEqual(answers, [{ error: 'Outil non autorisé.' }, { error: 'Outil non autorisé.' }, { error: 'Outil non autorisé.' }]);
    assert.equal(sqlAll('SELECT * FROM hk_reminder_preferences').length, 0);

    // Réponse texte utile envoyée au groupe, sans ✅.
    assert.deepEqual(textSends(calls).map((s) => [s.jid, s.content.text]), [[GROUP, 'Ça se fait en privé.']]);
    assert.deepEqual(reactSends(calls), []);
  });

  test('exécution directe : écriture du groupe refusée sans le drapeau du code, acceptée avec, jamais pour une préférence', () => {
    const db = new DatabaseSync(dbFile);

    try {
      initializeHouseholdTools(db);
      setSwitch(db, 'dishwasher.tools', true);

      const ctx = (extra = {}) => ({
        ownerJid: BRUNO, memberId: 2, memberName: 'Bruno', messageKey: `${GROUP}:EX${Math.random()}`,
        isGroup: true, writeEnabled: true, now: new Date(NOW), ...extra
      });
      const run = (name, args, context) => executeHouseholdTool(db, name, args, context);

      // Sans le drapeau : comme avant l'étape E5.
      assert.match(run('declare_turn_done', { obligation: 'dishwasher' }, ctx()).error, /privée/);
      assert.match(run('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx()).error, /privée/);

      // Avec le drapeau : seulement la liste blanche.
      const ok = run('declare_turn_done', { obligation: 'dishwasher' }, ctx({ groupWriteAllowed: true }));

      assert.equal(ok.done, true);
      assert.equal(db.prepare("SELECT source FROM ob_events WHERE obligation = 'dishwasher' AND action = 'done'").get().source, 'group');

      for (const name of ['set_my_reminder_preference', 'cancel_my_reminder_preference', 'get_my_reminder_preferences']) {
        assert.deepEqual(run(name, { mode: 'mute', scope: 'permanent', preference_id: 1 }, ctx({ groupWriteAllowed: true })),
          { error: 'Outil non autorisé.' });
      }

      // Privé : inchangé, le drapeau n'a aucun effet.
      assert.equal(run('declare_turn_done', { obligation: 'dishwasher', day: '2026-12-13' },
        ctx({ isGroup: false })).done, true);
    } finally {
      db.close();
    }
  });

  test('refus dans le groupe : pas de ✅, la réponse texte part ; question « c\'est qui ? » : texte, aucun ✅', async () => {
    open('group.gate', 'reactions', 'dishwasher.tools');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-30' } }] },
      { text: 'Je ne peux pas déclarer un jour dans le futur.' },
      { calls: [{ name: 'get_household_turns', args: { obligation: 'dishwasher' } }] },
      { text: 'Le prochain lave-vaisselle, c\'est Alex.' }
    ]);

    await say(runtime, { participant: BRUNO, text: 'j\'ai vidé le lave-vaisselle', id: 'REF1' });
    await say(runtime, { participant: CHRIS, text: 'c\'est qui pour le lave-vaisselle ?', id: 'REF2' });

    assert.deepEqual(reactSends(calls), []);
    assert.equal(textSends(calls).length, 2);
    assert.deepEqual(sqlAll("SELECT * FROM ob_events WHERE source = 'group'"), []);

    const turns = calls.generate[3].contents.at(-1).parts[0].functionResponse.response;

    assert.equal(turns.obligations[0].prochain, 'Alex');
    assert.ok(!('retard_du_demandeur' in turns.obligations[0]));
  });

  test('plafond de réponses texte : 6 par heure, le ✅ n\'est jamais concerné', async () => {
    open('group.gate', 'reactions');

    const script = [];

    for (let i = 0; i < 7; i += 1) script.push({ text: `Réponse ${i + 1}.` });

    const { runtime, calls } = makeRuntime(script);

    for (let i = 0; i < 7; i += 1) {
      await say(runtime, { participant: i % 2 ? BRUNO : ALEX, text: 'la poubelle est pleine ?', id: `CAP${i}` });
    }

    assert.equal(calls.generate.length, 7);
    assert.equal(textSends(calls).length, 6);
    assert.deepEqual(
      sqlAll("SELECT reason, count FROM hk_group_gate_stats WHERE outcome = 'reply' ORDER BY reason")
        .map((r) => `${r.reason}/${r.count}`),
      ['text_capped/1', 'text_sent/6']
    );

    // Une heure plus tard : de nouveau possible.
    advance(61 * 60 * 1000);
    const later = makeRuntime([{ text: 'Réponse tardive.' }]);

    await say(later.runtime, { participant: BRUNO, text: 'la poubelle est pleine ?', id: 'CAP9' });
    assert.equal(textSends(later.calls).length, 1);
  });

  test('NO_REPLY (même suivi d\'un point) ne part jamais dans le groupe', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY.' }, { text: 'NO_REPLY' }]);

    await say(runtime, { participant: BRUNO, text: 'la poubelle de la voisine', id: 'NR1' });
    await say(runtime, { participant: ALEX, text: 'la poubelle du voisin', id: 'NR2' });

    assert.equal(calls.generate.length, 2);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(sqlAll("SELECT role FROM agent_turns WHERE role = 'model'"), []);
  });

  test('historique envoyé à Gemini : seulement le même auteur, des 10 dernières minutes', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime([
      { text: 'NO_REPLY' }, { text: 'NO_REPLY' }, { text: 'NO_REPLY' }, { text: 'NO_REPLY' }
    ]);

    await say(runtime, { participant: BRUNO, text: 'PREMIER la poubelle', id: 'H1' });
    await say(runtime, { participant: ALEX, text: 'AUTRE auteur la poubelle', id: 'H2' });

    advance(5 * 60 * 1000);
    await say(runtime, { participant: BRUNO, text: 'SECOND la poubelle', id: 'H3' });

    const second = JSON.stringify(calls.generate[2].contents);

    assert.match(second, /PREMIER/);
    assert.match(second, /SECOND/);
    assert.doesNotMatch(second, /AUTRE auteur/);

    advance(11 * 60 * 1000);
    await say(runtime, { participant: BRUNO, text: 'TROISIEME la poubelle', id: 'H4' });

    const third = JSON.stringify(calls.generate[3].contents);

    assert.match(third, /TROISIEME/);
    assert.doesNotMatch(third, /PREMIER|SECOND|AUTRE/);
    assert.deepEqual(sqlAll("SELECT DISTINCT chat_key FROM agent_turns ORDER BY chat_key"),
      [{ chat_key: 'group:m1' }, { chat_key: 'group:m2' }]);
  });

  test('confidentialité : ni numéro, ni identifiant, ni mention ne part chez Google ; journaux sans identifiant', async (t) => {
    open('group.gate');

    const logs = ['log', 'warn', 'error'].map((name) => t.mock.method(console, name, () => {}));
    const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }]);

    await say(runtime, {
      participant: BRUNO_LID, alt: BRUNO, id: 'PRIV1',
      content: { extendedTextMessage: {
        text: '@33600000001 @100000000000003 la poubelle, appelle le 0612345678 ou +33600000002',
        contextInfo: { mentionedJid: [ALEX, CHRIS_LID] }
      } }
    });

    const body = JSON.stringify(calls.generate[0]);

    assert.match(body, /@membre @membre la poubelle, appelle le \[numéro\] ou \[numéro\]/);
    assert.doesNotMatch(body, /\d{9,}/);
    assert.doesNotMatch(body, /@s\.whatsapp\.net|@lid|@g\.us|PRIV1/);

    for (const spy of logs) {
      for (const call of spy.mock.calls) {
        assert.doesNotMatch(call.arguments.join(' '), /\d{4,}|@s\.whatsapp|@lid|@g\.us/);
      }
    }
  });

  test('relivraison : un message livré deux fois ne part qu\'une fois chez Gemini', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }, { text: 'NO_REPLY' }]);
    const message = groupMessage({ participant: BRUNO, text: 'la poubelle', id: 'RE1' });

    await runtime.handleMessage(message, 'la poubelle');
    await runtime.handleMessage(structuredClone(message), 'la poubelle');

    assert.equal(calls.generate.length, 1);
  });

  test('historique du démarrage : un vieux message livré au démarrage n\'est pas traité', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime();
    const old = Math.floor(Date.parse(NOW) / 1000) - 3600;

    await say(runtime, { participant: BRUNO, text: 'la poubelle', ts: old, id: 'OLD1' });

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(sqlAll("SELECT reason FROM hk_group_gate_stats WHERE outcome = 'ignored'"), [{ reason: 'g0_history' }]);
  });

  test('mention du bot et réponse à un message du bot : retenues, sans mot du lexique', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }, { text: 'NO_REPLY' }]);

    await say(runtime, { participant: BRUNO, id: 'MEN1', content: { extendedTextMessage: {
      text: '@33600000099 tu peux m\'aider ?', contextInfo: { mentionedJid: [BOT] } } } });
    await say(runtime, { participant: ALEX, id: 'REP1', content: { extendedTextMessage: {
      text: 'ok', contextInfo: { stanzaId: 'ANN1', participant: BOT_LID } } } });

    // Un message adressé au bot qui reçoit NO_REPLY est relancé une fois : 2 messages, 4 appels.
    assert.equal(calls.generate.length, 4);
    assert.deepEqual(sqlAll("SELECT reason FROM hk_group_gate_stats WHERE outcome = 'retained' ORDER BY reason"),
      [{ reason: 'a_mention' }, { reason: 'b_reply_bot' }]);
  });

  test('membre inconnu ou @lid non vérifié dans le groupe : rien ne part', async () => {
    open('group.gate');

    const { runtime, calls } = makeRuntime();

    await say(runtime, { participant: '33600000042@s.whatsapp.net', text: 'la poubelle' });
    await say(runtime, { participant: CHRIS_LID, text: 'la poubelle' });
    await say(runtime, { participant: ALEX, alt: BRUNO_LID, text: 'la poubelle' });

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(sqlAll("SELECT reason FROM hk_group_gate_stats WHERE outcome = 'ignored' ORDER BY reason"),
      [{ reason: 'g1_conflict' }, { reason: 'g1_lid_unmapped' }, { reason: 'g1_unknown' }]);
  });

  test('prompt du groupe : pas de préférences ni de mémoire, aucun deux-points ; le prompt privé est inchangé', () => {
    const group = systemPrompt(false, null, { group: true });

    assert.match(group, /RÈGLE DU GROUPE/);
    assert.doesNotMatch(group, /préférences individuelles|set_my_reminder|__[A-Z_]+__/);
    assert.ok(!group.includes('\n\n\n'));
    assert.ok(systemPrompt(false).includes('MÉMOIRE'));
    assert.equal(systemPrompt(false), systemPrompt(false, null, {}));
    assert.ok(!systemPrompt(false).includes('RÈGLE DU GROUPE'));

    // Sans ✅ possible, le groupe confirme en une phrase ; avec ✅, NO_REPLY.
    assert.match(group, /confirme en une courte phrase/);
    assert.doesNotMatch(systemPrompt(false, { turns: [], handbook: null, reactions: true }, { group: true }),
      /confirme en une courte phrase/);
  });
});

// ============================================================
// E03 LOT 2 (B1 ET B2) : VARIANTE DE LA SUITE D'UN MESSAGE ET COMPTEURS DE MESURE
// ============================================================

describe('E03 lot 2 B2 : portée de la suite (g4.followup_scope)', () => {
  // E07 story 7.2 : le tri plus strict ne doit perdre aucune déclaration.
  test('variante : une déclaration reste retenue sans question ni suite, dès qu\'un fait est ouvert', () => {
    const declarations = [
      'c\'est fait', 'fini', 'j\'ai terminé', 'j\'ai fait la cuisine', 'la poubelle est sortie',
      'j\'ai vidé le lave-vaisselle', 'les volets c\'est ouvert', 'j\'ai passé l\'aspirateur', 'salon nettoyé'
    ];

    for (const fait of ['openNeed', 'openCleaningTask', 'openTurnToday']) {
      for (const text of declarations) {
        const decision = evaluateGate({
          type: 'notify', fromMe: false, timestampSeconds: Date.parse(NOW) / 1000, startedAtMs: Date.parse(NOW),
          duplicate: false, author: { ok: true, member: MEMBERS[1], via: 'phone' },
          content: { kind: 'text', text, forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null },
          mentionsBot: false, repliesToBot: false, repliesToRetained: false, followup: false, asked: false,
          facts: { [fait]: () => true }, counts: { author: 0, group: 0 }
        }, withVariantScope(CONFIG));

        assert.equal(decision.retained, true, `${text} (${fait})`);
      }
    }
  });

  test('la configuration livrée demande le tri strict qui garde « annule » ; sans la clé, comportement d\'avant', () => {
    assert.equal(PORTEE_LIVREE, 'question_ou_citation_et_annule');
    assert.equal(followupScope(LIVREE), 'question_ou_citation');
    assert.equal(followupScope(CONFIG), 'tout_retenu');
    assert.equal(followupScope(null), 'tout_retenu');
    assert.equal(followupScope({ g4: {} }), 'tout_retenu');
    assert.deepEqual(FOLLOWUP_SCOPES, ['tout_retenu', 'question_ou_citation', 'question_ou_citation_et_annule']);
  });

  test('variante : « annule » juste après un message retenu (donc après un ✅) reste retenu', () => {
    const annuler = (text, followup = true) => evaluateGate({
      type: 'notify', fromMe: false, timestampSeconds: Date.parse(NOW) / 1000, startedAtMs: Date.parse(NOW),
      duplicate: false, author: { ok: true, member: MEMBERS[1], via: 'phone' },
      content: { kind: 'text', text, forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null },
      mentionsBot: false, repliesToBot: false, repliesToRetained: false, followup, asked: false,
      facts: { openNeed: () => false, openCleaningTask: () => false, openTurnToday: () => false },
      counts: { author: 0, group: 0 }
    }, withVariantScope(CONFIG)).reason;

    for (const text of ['annule', 'Annule', 'annulé', 'annule stp', 'non annuler', 'annulation']) {
      assert.equal(annuler(text), 'd_followup', text);
      assert.equal(annuler(text, false), 'g4_no_match', `${text} sans message retenu avant`);
    }

    assert.equal(annuler('ok merci'), 'g4_no_match');
    assert.equal(annuler('annulaire'), 'g4_no_match');
  });

  test('la clé est validée : trois valeurs permises, toute autre valeur retombe sur tout_retenu avec un avertissement', () => {
    for (const value of ['tout_retenu', 'question_ou_citation', 'question_ou_citation_et_annule', undefined]) {
      const config = structuredClone(CONFIG);

      if (value !== undefined) config.g4.followup_scope = value;
      assert.doesNotThrow(() => validateGateConfig(config), String(value));
    }

    // Une valeur inconnue ne rend pas le filtre inactif : avertissement, comportement d'avant.
    const avertissements = [];
    const avant = console.warn;

    console.warn = (texte) => avertissements.push(String(texte));

    try {
      for (const value of ['autre', '', 3, true, null]) {
        const config = structuredClone(CONFIG);

        config.g4.followup_scope = value;
        assert.doesNotThrow(() => validateGateConfig(config), String(value));
        assert.equal(followupScope(config), 'tout_retenu', String(value));
      }
    } finally {
      console.warn = avant;
    }

    assert.equal(avertissements.length, 5);
    assert.ok(avertissements.every((texte) => texte.includes('g4.followup_scope')));

    assert.equal(followupScope({ g4: { followup_scope: 'autre' } }), 'tout_retenu');
    assert.equal(followupScope(withVariantScope(CONFIG)), 'question_ou_citation');
    assert.equal(CONFIG.g4.followup_scope, undefined, 'la configuration d\'origine n\'est pas modifiée');
  });

  test('evaluateGate : suite d\'un message retenu valable avant, plus dans la variante', () => {
    const base = {
      type: 'notify', fromMe: false, timestampSeconds: Date.parse(NOW) / 1000, startedAtMs: Date.parse(NOW),
      duplicate: false, author: { ok: true, member: MEMBERS[1], via: 'phone' },
      content: { kind: 'text', text: 'la cuisine', forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null },
      mentionsBot: false, repliesToBot: false, repliesToRetained: false, followup: true, asked: false,
      facts: { openNeed: () => false, openCleaningTask: () => false, openTurnToday: () => false },
      counts: { author: 0, group: 0 }
    };
    const variant = withVariantScope(CONFIG);

    assert.equal(evaluateGate(base, CONFIG).reason, 'd_followup');
    assert.equal(evaluateGate(base, variant).reason, 'g4_no_match');
    assert.equal(evaluateGate({ ...base, asked: true }, variant).reason, 'd_followup');
    assert.equal(evaluateGate({ ...base, repliesToRetained: true }, variant).reason, 'd_followup');
    // Sans suite ni question, le comportement d'avant est celui de la configuration livrée.
    assert.equal(evaluateGate({ ...base, followup: false }, CONFIG).reason, 'g4_no_match');
  });

  test('evaluateGate : « c\'est fait » avec un tour du jour ouvert, seulement dans la variante', () => {
    const input = (openTurn) => ({
      type: 'notify', fromMe: false, timestampSeconds: Date.parse(NOW) / 1000, startedAtMs: Date.parse(NOW),
      duplicate: false, author: { ok: true, member: MEMBERS[1], via: 'phone' },
      content: { kind: 'text', text: 'c\'est fait', forwarded: false, mentioned: [], quotedId: null, quotedParticipant: null },
      mentionsBot: false, repliesToBot: false, repliesToRetained: false, followup: false,
      facts: { openNeed: () => false, openCleaningTask: () => false, openTurnToday: () => openTurn },
      counts: { author: 0, group: 0 }
    });
    const variant = withVariantScope(CONFIG);

    assert.equal(evaluateGate(input(true), variant).reason, 'c2_completion');
    assert.equal(evaluateGate(input(false), variant).reason, 'g4_no_match');
    assert.equal(evaluateGate(input(true), CONFIG).reason, 'g4_no_match', 'jamais avec la configuration livrée');
  });

  test('createGateState : la question de l\'agent dure followup_minutes, par auteur', () => {
    const state = createGateState(CONFIG);
    const t0 = Date.parse(NOW);
    const minute = 60 * 1000;

    assert.equal(state.askedActive('m1', t0), false);
    state.noteRetained('m1', 'R1', t0);
    assert.equal(state.askedActive('m1', t0 + minute), false, 'un message retenu n\'est pas une question');
    state.noteFollowup('m2', t0);
    assert.equal(state.askedActive('m2', t0 + 9 * minute), true);
    assert.equal(state.askedActive('m2', t0 + 10 * minute), false);
    assert.equal(state.askedActive('m1', t0 + minute), false);
    // La règle d'avant continue de voir la question comme une suite.
    assert.equal(state.followupActive('m2', t0 + minute), true);
  });
});

describe('E03 lot 2 B2 : variante dans createGroupFlow', () => {
  let db;
  let now;
  let flow;

  function make({ config = CONFIG, base = null, day = NOW } = {}) {
    db = base ?? makeFlowDb();
    now = new Date(day);

    const observer = createGroupGateObserver({ db, mode: 'shadow', loadMembers: () => MEMBERS, clock: () => now });

    flow = createGroupFlow({
      db, mode: 'shadow', groupEnabled: false, groupJid: GROUP, loadMembers: () => MEMBERS, observer,
      clock: () => now, startedAtMs: now.getTime(), botJids: [BOT, BOT_LID], config
    });
  }

  afterEach(() => { try { db?.close(); } catch { /* déjà fermée */ } db = null; });

  const reasonOf = (spec) => flow.decide(groupMessage({ ts: Math.floor(now.getTime() / 1000), ...spec })).reason;
  const later = (minutes) => { now = new Date(now.getTime() + minutes * 60 * 1000); };

  test('« la cuisine » 3 minutes après un message retenu : retenu avant, ignoré dans la variante', () => {
    make();
    assert.equal(reasonOf({ participant: BRUNO, text: 'la poubelle' }), 'c1_lexicon');
    later(3);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'd_followup');
    db.close();

    make({ config: withVariantScope(CONFIG) });
    assert.equal(reasonOf({ participant: BRUNO, text: 'la poubelle' }), 'c1_lexicon');
    later(3);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'g4_no_match');
  });

  test('variante : retenu après une question de l\'agent à cet auteur, pas pour un autre', () => {
    make({ config: withVariantScope(CONFIG) });
    assert.equal(reasonOf({ participant: BRUNO, text: 'la poubelle' }), 'c1_lexicon');
    flow.expectAnswer(2);
    later(3);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'd_followup');
    assert.equal(reasonOf({ participant: ALEX, text: 'la cuisine' }), 'g4_no_match');
    later(20);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'g4_no_match');
  });

  test('variante : noteQuestion retient « la cuisine » et « oui », même sans message retenu avant, pour cet auteur seul', () => {
    make({ config: withVariantScope(CONFIG) });
    flow.noteQuestion(2);
    later(2);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'd_followup');
    assert.equal(reasonOf({ participant: ALEX, text: 'la cuisine' }), 'g4_no_match');
    flow.noteQuestion(2);
    assert.equal(reasonOf({ participant: BRUNO, text: 'oui' }), 'd_followup');
    later(20);
    assert.equal(reasonOf({ participant: BRUNO, text: 'oui' }), 'g4_no_match', 'la question est trop ancienne');
  });

  test('configuration livrée : noteQuestion ne change rien au filtre d\'avant', () => {
    make({ config: CONFIG });
    flow.noteQuestion(2);
    later(2);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'g4_no_match');
  });

  test('followup_scope inconnu : le filtre reste actif et se comporte comme avant', () => {
    const avertissements = [];
    const avant = console.warn;

    console.warn = (texte) => avertissements.push(String(texte));

    try {
      const config = structuredClone(CONFIG);

      config.g4.followup_scope = 'inconnu';
      make({ config });
    } finally {
      console.warn = avant;
    }

    assert.ok(avertissements.some((texte) => texte.includes('g4.followup_scope')));
    assert.equal(reasonOf({ participant: BRUNO, text: 'la poubelle' }), 'c1_lexicon', 'le filtre est actif');
    later(3);
    assert.equal(reasonOf({ participant: BRUNO, text: 'la cuisine' }), 'd_followup', 'comme tout_retenu, donc comme avant');
    assert.equal(reasonOf({ participant: ALEX, text: 'bonjour tout le monde' }), 'g4_no_match');
  });

  test('variante : retenu quand le message en cite un retenu, ignoré s\'il en cite un autre', () => {
    make({ config: withVariantScope(CONFIG) });
    assert.equal(reasonOf({ participant: BRUNO, text: 'la poubelle', id: 'RETENU1' }), 'c1_lexicon');
    later(1);

    const cite = (stanzaId) => ({
      participant: ALEX,
      content: { extendedTextMessage: { text: 'la cuisine', contextInfo: { stanzaId, participant: BRUNO } } }
    });

    assert.equal(reasonOf(cite('RETENU1')), 'd_followup');
    assert.equal(reasonOf(cite('AUTRE9')), 'g4_no_match');
  });

  test('hasOpenTurnToday : tour du jour de ce membre, ouvert, après la bascule seulement', () => {
    const avec = baseE03();

    tourAspirateur(avec, 'Bruno', '2026-12-28', 'prévu');
    tourAspirateur(avec, 'Chris', '2026-12-28', 'fait');
    tourAspirateur(avec, 'Alex', '2026-12-29', 'prévu');

    assert.equal(hasOpenTurnToday(avec, 'Bruno', '2026-12-28'), true);
    assert.equal(hasOpenTurnToday(avec, 'Chris', '2026-12-28'), false, 'tour déjà fait');
    assert.equal(hasOpenTurnToday(avec, 'Alex', '2026-12-28'), false, 'tour d\'un autre jour');
    assert.equal(hasOpenTurnToday(avec, 'Bruno', '2026-12-29'), true, 'encore ouvert le lendemain (3 jours de marge)');
    assert.equal(hasOpenTurnToday(avec, 'Bruno', '2026-12-31'), true, 'trois jours plus tard, dernier jour');
    assert.equal(hasOpenTurnToday(avec, 'Bruno', '2027-01-01'), false, 'quatre jours plus tard, fermé');
    assert.equal(hasOpenTurnToday(avec, null, '2026-12-28'), false);
    assert.equal(hasOpenTurnToday(avec, 'Inconnu', '2026-12-28'), false);
    avec.close();

    // Sans la bascule, ou sans les tables : faux, sans erreur.
    const sans = baseE03({ bascule: false });

    tourAspirateur(sans, 'Bruno', '2026-12-28', 'prévu');
    assert.equal(hasOpenTurnToday(sans, 'Bruno', '2026-12-28'), false);
    sans.close();
    assert.equal(hasOpenTurnToday(makeFlowDb(), 'Bruno', '2026-12-28'), false);
  });

  test('hasOpenTurnToday : un tour encore ouvert des 3 jours précédents compte, pas au-delà ni dans le futur', () => {
    const db3 = baseE03();

    tourAspirateur(db3, 'Bruno', '2026-12-25', 'rappelé'); // 3 jours avant le 28 : compte
    tourAspirateur(db3, 'Alex', '2026-12-24', 'prévu'); // 4 jours avant : ne compte plus
    tourAspirateur(db3, 'Chris', '2026-12-26', 'fait'); // fait : ne compte pas
    tourAspirateur(db3, 'Chris', '2026-12-29', 'prévu'); // demain : ne compte pas

    assert.equal(hasOpenTurnToday(db3, 'Bruno', '2026-12-28'), true);
    assert.equal(hasOpenTurnToday(db3, 'Alex', '2026-12-28'), false);
    assert.equal(hasOpenTurnToday(db3, 'Chris', '2026-12-28'), false);
    assert.equal(hasOpenTurnToday(db3, 'Alex', '2026-12-27'), true, 'le même tour, vu du 27 : 3 jours');
    db3.close();
  });

  test('variante : « c\'est fait » pour un tour resté ouvert de la veille, retenu', () => {
    const base = baseE03();

    tourAspirateur(base, 'Bruno', '2026-12-18', 'prévu'); // le 18 : jour de l'essai moins 2
    make({ config: withVariantScope(CONFIG), base, day: '2026-12-20T10:00:00+01:00' });
    assert.equal(reasonOf({ participant: BRUNO, text: 'c\'est fait' }), 'c2_completion');
    db.close();

    const loin = baseE03();

    tourAspirateur(loin, 'Bruno', '2026-12-15', 'prévu'); // 5 jours avant : fermé
    make({ config: withVariantScope(CONFIG), base: loin, day: '2026-12-20T10:00:00+01:00' });
    assert.equal(reasonOf({ participant: BRUNO, text: 'c\'est fait' }), 'g4_no_match');
  });

  test('variante : « c\'est fait » retenu avec un tour du jour ouvert, ignoré sans', () => {
    // 20/12 : entre deux cycles du grand ménage, aucune tâche du grand ménage ouverte.
    const jour = '2026-12-20T10:00:00+01:00';
    const base = baseE03();

    tourAspirateur(base, 'Bruno', '2026-12-20', 'prévu');
    make({ config: withVariantScope(CONFIG), base, day: jour });

    assert.equal(reasonOf({ participant: BRUNO, text: 'c\'est fait' }), 'c2_completion');
    assert.equal(reasonOf({ participant: ALEX, text: 'c\'est fait' }), 'g4_no_match', 'pas de tour ouvert pour Alex');
    db.close();

    // Même situation avec la configuration livrée : rien ne change.
    const base2 = baseE03();

    tourAspirateur(base2, 'Bruno', '2026-12-20', 'prévu');
    make({ config: CONFIG, base: base2, day: jour });
    assert.equal(reasonOf({ participant: BRUNO, text: 'c\'est fait' }), 'g4_no_match');
  });
});

describe('E03 lot 2 B1 : compteurs de mesure du tri (gate.measure)', () => {
  let db;
  let now;
  let flow;

  function make({ config = CONFIG, mesure = false, base = null, day = NOW, enveloppe = null } = {}) {
    db = base ?? makeFlowDb();
    now = new Date(day);

    if (mesure) setSwitch(db, 'gate.measure', true);

    const reel = createGroupGateObserver({ db, mode: 'shadow', loadMembers: () => MEMBERS, clock: () => now });
    const observer = enveloppe ? enveloppe(reel) : reel;

    flow = createGroupFlow({
      db, mode: 'shadow', groupEnabled: false, groupJid: GROUP, loadMembers: () => MEMBERS, observer,
      clock: () => now, startedAtMs: now.getTime(), botJids: [BOT, BOT_LID], config
    });
  }

  afterEach(() => { try { db?.close(); } catch { /* déjà fermée */ } db = null; });

  const say = (spec) => flow.decide(groupMessage(spec));
  const later = (minutes) => { now = new Date(now.getTime() + minutes * 60 * 1000); };
  const mesures = () => statsRows(db, "WHERE outcome IN ('variante_ignore', 'variante_retient', 'ignore_verbe_fin')")
    .map((r) => `${r.outcome}/${r.reason}=${r.count}`);

  function scenario() {
    say({ participant: BRUNO, text: 'la poubelle' });
    later(3);
    say({ participant: BRUNO, text: 'la cuisine' });
    say({ participant: ALEX, text: 'bonjour tout le monde' });
    say({ participant: ALEX, text: 'j\'ai tout lavé' });
  }

  test('fonction éteinte ou absente : aucun compteur de mesure, décisions inchangées', () => {
    make();
    scenario();
    assert.deepEqual(mesures(), []);
    assert.deepEqual(decisionCounts(db), { 'retained/c1_lexicon': 1, 'retained/d_followup': 1, 'ignored/g4_no_match': 2 });
  });

  test('allumée : le message que la variante ignorerait, et le verbe de fin ignoré', () => {
    make({ mesure: true });
    scenario();
    assert.deepEqual(mesures(), ['ignore_verbe_fin/g4_no_match=1', 'variante_ignore/d_followup=1']);
    // Les décisions réelles sont les mêmes qu'éteinte.
    assert.deepEqual(decisionCounts(db), { 'retained/c1_lexicon': 1, 'retained/d_followup': 1, 'ignored/g4_no_match': 2 });
  });

  test('allumée : le message que la variante retiendrait (tour du jour ouvert) est compté', () => {
    const base = baseE03();

    tourAspirateur(base, 'Bruno', '2026-12-20', 'prévu');
    addOperation(base);
    // Pas de table ob_switches avec sw_fonctions : on la crée pour l'ancien chemin.
    base.exec('DROP TABLE sw_fonctions');
    make({ mesure: true, base, day: '2026-12-20T10:00:00+01:00' });

    const result = say({ participant: BRUNO, text: 'c\'est fait', ts: Math.floor(now.getTime() / 1000) });

    assert.equal(result.retained, false);
    assert.deepEqual(mesures(), ['ignore_verbe_fin/g4_no_match=1', 'variante_retient/c2_completion=1']);
  });

  test('variante déjà en service : pas de comparaison, les deux compteurs de variante restent à zéro', () => {
    make({ mesure: true, config: withVariantScope(CONFIG) });
    scenario();
    assert.deepEqual(mesures().filter((l) => l.startsWith('variante_')), []);
  });

  test('une erreur de mesure ne fait perdre aucun message : la décision est rendue comme éteinte', () => {
    const erreurs = [];
    const lance = (reel) => ({
      ...reel,
      count: (mode, outcome, reason) => {
        if (['variante_ignore', 'variante_retient', 'ignore_verbe_fin'].includes(outcome)) {
          erreurs.push(outcome);
          throw new Error('mesure en panne');
        }

        return reel.count(mode, outcome, reason);
      }
    });

    make({ mesure: true, enveloppe: lance });

    const premier = say({ participant: BRUNO, text: 'la poubelle' });

    later(3);

    const suite = say({ participant: BRUNO, text: 'la cuisine' });
    const verbe = say({ participant: ALEX, text: 'j\'ai tout lavé' });

    assert.equal(erreurs.length >= 2, true, 'les erreurs de mesure ont bien eu lieu');
    assert.deepEqual([premier.retained, premier.reason], [true, 'c1_lexicon']);
    assert.deepEqual([suite.retained, suite.reason], [true, 'd_followup']);
    assert.deepEqual([verbe.retained, verbe.reason], [false, 'g4_no_match']);
    assert.deepEqual(decisionCounts(db), { 'retained/c1_lexicon': 1, 'retained/d_followup': 1, 'ignored/g4_no_match': 1 });
  });

  test('aucun texte ni identifiant dans les compteurs', () => {
    make({ mesure: true });
    scenario();

    const raw = JSON.stringify(statsRows(db));

    for (const interdit of ['cuisine', 'poubelle', 'lavé', '33600', '@']) assert.ok(!raw.includes(interdit), interdit);
  });

  test('un message écarté avant G4 (url, vide, réaction) n\'est jamais compté', () => {
    make({ mesure: true });
    say({ participant: BRUNO, text: 'regarde https://exemple.test c\'est fait' });
    say({ participant: BRUNO, text: '  ' });
    say({ participant: BRUNO, content: { reactionMessage: { text: '✅' } } });
    assert.deepEqual(mesures(), []);
  });
});
