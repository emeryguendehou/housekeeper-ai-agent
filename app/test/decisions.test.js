// Mémoire des décisions (phase 6c, F6) : plan docs/architecture/phase6c-f6-decisions.md.
//
//  1. Parité Python / JavaScript (configuration, états calculés, accords requis).
//  2. Interrupteurs : éteints, tout est fermé.
//  3. record_decision : validation, limites, champs interdits.
//  4. Règles et accords (Q17 : others, plus admin et affected), expiration.
//  5. Retrait.
//  6. Confidentialité entre colocataires.
//  7. Idempotence et journal sans texte.
//  8. Contexte joint au message et get_household_turns.
//  9. Prompt (identique octet pour octet interrupteurs éteints) et déclarations.
// 10. Parcours de bout en bout (runtime, faux Gemini, faux WhatsApp).
//
// Aucun réseau, aucun envoi réel, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  createAgentRuntime,
  obligationsPromptSection,
  systemPrompt
} from '../src/agentRuntime.js';
import {
  DECISION_TOOL_NAMES,
  DECISION_TEXTS,
  DEFAULTS,
  DecisionsConfigError,
  GROUP_LINE,
  NOTES_SECTION,
  RULES_LINES,
  buildDecisionsContext,
  decisionFeatures,
  decisionToolDeclarations,
  effectiveState,
  readDecisionsConfig,
  requiredApprovers,
  validateDecisionsConfig
} from '../src/decisions.js';
import { GROUP_READ_TOOL_NAMES, GROUP_TOOL_NAMES, GROUP_WRITE_TOOL_NAMES } from '../src/groupGate.js';
import {
  OBLIGATION_TOOL_NAMES,
  executeHouseholdTool,
  initializeHouseholdTools,
  obligationFeatures,
  obligationToolDeclarations
} from '../src/householdTools.js';
import {
  CONFIG_DIR, FIXTURES, OB_SCHEMA, addOperation, makeObligationsDb, setSwitch,
  repliAnciensNoms
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const DECISIONS_SCHEMA = readFileSync(join(FIXTURES, 'decisions_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'decisions_cases.json'), 'utf8'));
const GOLDEN = JSON.parse(readFileSync(join(FIXTURES, 'prompt_golden_before_F6.json'), 'utf8'));
const BASE_CONFIG = JSON.parse(readFileSync(join(CONFIG_DIR, 'decisions.json'), 'utf8'));

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const BOT_LID = '100000000000099@lid';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const JID = { Alex: ALEX, Bruno: BRUNO, Chris: CHRIS };

// Lundi 14/12/2026, 11:00 à Paris.
const T0 = new Date('2026-12-14T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const savedEnv = {
  obligations: process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED,
  file: process.env.HOUSEKEEPER_DECISIONS_FILE
};

let tmp;
let db;
let counter = 0;

function restoreEnv() {
  if (savedEnv.obligations === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv.obligations;

  if (savedEnv.file === undefined) delete process.env.HOUSEKEEPER_DECISIONS_FILE;
  else process.env.HOUSEKEEPER_DECISIONS_FILE = savedEnv.file;
}

// Écrit une configuration de test et la désigne à l'agent.
function useConfig(changes = {}, raw = null) {
  const file = join(tmp, `decisions-${++counter}.json`);

  writeFileSync(file, raw ?? JSON.stringify({ ...BASE_CONFIG, ...changes }));
  process.env.HOUSEKEEPER_DECISIONS_FILE = file;
}

function seedDb(database) {
  database.exec(PRODUCTION_SCHEMA);
  database.exec(DECISIONS_SCHEMA);
  database.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);

  return database;
}

function makeDb(file = ':memory:') {
  const database = new DatabaseSync(file);

  database.exec(OB_SCHEMA);
  addOperation(database);

  return seedDb(database);
}

function ctx(who, extra = {}) {
  counter += 1;

  return {
    memberId: ID[who], memberName: who, ownerJid: JID[who], messageKey: `chat:msg-${counter}`,
    isGroup: false, writeEnabled: true, groupWriteAllowed: false, now: T0, ...extra
  };
}

const grp = (who, extra = {}) => ctx(who, { isGroup: true, groupWriteAllowed: true, ...extra });
const call = (name, args, context, database = db) => executeHouseholdTool(database, name, args, context);
const rows = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }));
const allOn = () => { setSwitch(db, 'decisions.notes', true); setSwitch(db, 'decisions.rules', true); };

const SUMMARY = 'ZEBRE pas le lave-vaisselle cette semaine';
const exception = (extra = {}) => ({
  kind: 'exception', summary: SUMMARY, subject: 'dishwasher',
  start_date: '2026-12-14', end_date: '2026-12-20', ...extra
});
const rule = (extra = {}) => ({
  kind: 'rule', summary: 'Bruno sort les poubelles le lundi', subject: 'bins', weekday: 0, ...extra
});

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'hk-decisions-'));
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
  useConfig();
  db = makeDb();
  initializeHouseholdTools(db);
});

afterEach(async () => {
  db.close();
  restoreEnv();
  await rm(tmp, { recursive: true, force: true });
});

// ============================================================
// 1. PARITÉ AVEC PYTHON
// ============================================================

describe('F6 : parité Python et JavaScript', () => {
  test('validation de la configuration', () => {
    for (const item of CASES.config) {
      let ok = true;

      try {
        validateDecisionsConfig(item.config);
      } catch (error) {
        assert.ok(error instanceof DecisionsConfigError, item.label);
        ok = false;
      }

      assert.equal(ok, item.ok, item.label);
    }
  });

  test('états calculés', () => {
    assert.ok(CASES.states.length >= 15);

    for (const item of CASES.states) {
      assert.equal(effectiveState(item.row, item.today, item.now), item.expected, item.label);
    }
  });

  test('accords requis', () => {
    assert.ok(CASES.approvers.length > 100);

    for (const item of CASES.approvers) {
      assert.deepEqual(
        requiredApprovers(item.mode, item.declarer, item.designated, item.members, item.admin),
        item.expected,
        item.label
      );
    }
  });

  test('config/decisions.json du dépôt est valide et reprend les valeurs retenues', () => {
    const config = validateDecisionsConfig(BASE_CONFIG);

    assert.equal(config.rule_approval, 'others');
    assert.equal(config.rule_channel, 'group');
    assert.equal(config.rule_revocation, 'same_as_creation');
    assert.equal(config.proposal_expiry_hours, 72);
    assert.equal(config.exception_max_days, 31);
    assert.deepEqual(config.effects, []);
    assert.deepEqual(readDecisionsConfig().config, config);
    assert.equal(readDecisionsConfig().rulesAvailable, true);
  });

  test('fichier illisible, absent ou invalide : règles fermées, limites du code', () => {
    for (const raw of ['{pas du json', '[]', JSON.stringify({ rule_approval: 'majority' })]) {
      useConfig({}, raw);

      const { config, rulesAvailable } = readDecisionsConfig();

      assert.equal(rulesAvailable, false, raw);
      assert.deepEqual({ ...config }, { ...DEFAULTS });
    }

    assert.equal(readDecisionsConfig(join(tmp, 'absent.json')).rulesAvailable, false);

    // Exceptions et engagements restent possibles, les règles sont refusées.
    allOn();
    useConfig({}, '{pas du json');
    assert.equal(decisionFeatures(db).notes, true);
    assert.equal(decisionFeatures(db).rules, false);
    assert.equal(call('record_decision', exception(), ctx('Bruno')).enregistre, true);
    assert.equal(call('record_decision', rule(), grp('Bruno')).refusal, 'rules_unavailable');
  });
});

// ============================================================
// 2. INTERRUPTEURS
// ============================================================

describe('F6 : interrupteurs éteints par défaut', () => {
  test('rien n\'est déclaré, aucun outil ne s\'exécute, aucune écriture', () => {
    const before = JSON.stringify(rows('SELECT * FROM hk_decisions'));

    assert.equal(decisionFeatures(db), null);
    assert.equal('decisions' in obligationFeatures(db), false);
    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });
    assert.deepEqual(decisionToolDeclarations(null), []);

    for (const name of DECISION_TOOL_NAMES) {
      const result = call(name, { kind: 'exception' }, ctx('Bruno'));

      assert.equal(result.error, 'Cet outil n’est pas disponible pour le moment.', name);
    }

    assert.equal(JSON.stringify(rows('SELECT * FROM hk_decisions')), before);
    assert.equal(rows('SELECT * FROM hk_tool_actions').length, 0);
  });

  test('decisions.rules seul n\'ouvre rien ; decisions.notes ouvre les exceptions seulement', () => {
    setSwitch(db, 'decisions.rules', true);
    assert.equal(decisionFeatures(db), null);

    setSwitch(db, 'decisions.rules', false);
    setSwitch(db, 'decisions.notes', true);

    const features = decisionFeatures(db);

    assert.equal(features.notes, true);
    assert.equal(features.rules, false);
    assert.deepEqual(
      obligationToolDeclarations({ turns: [], handbook: null, decisions: features }).map((d) => d.name),
      ['record_decision', 'list_decisions', 'revoke_decision']
    );
    assert.equal(call('answer_rule_proposal', { answer: 'accept' }, grp('Alex')).error,
      'Cet outil n’est pas disponible pour le moment.');
    assert.equal(call('record_decision', rule(), grp('Bruno')).refusal, 'rules_unavailable');
  });

  test('plus de variable ; table absente : fermé', () => {
    allOn();
    // L'ancienne variable ne compte plus : la base décide.
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.ok(decisionFeatures(db));
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';

    const bare = new DatabaseSync(':memory:');

    bare.exec(OB_SCHEMA);
    addOperation(bare);
    setSwitch(bare, 'decisions.notes', true);
    assert.equal(decisionFeatures(bare), null);
    bare.close();
  });

  test('éteindre l\'interrupteur coupe l\'outil tout de suite, le registre reste', () => {
    allOn();
    assert.equal(call('record_decision', exception(), ctx('Bruno')).enregistre, true);

    setSwitch(db, 'decisions.notes', false);
    assert.equal(call('list_decisions', {}, ctx('Bruno')).error, 'Cet outil n’est pas disponible pour le moment.');
    assert.equal(rows('SELECT * FROM hk_decisions').length, 1);
  });
});

// ============================================================
// 3. record_decision : VALIDATION
// ============================================================

describe('F6 : record_decision, exceptions et engagements', () => {
  beforeEach(() => allOn());

  test('exception valide : privée en privé, fixée par le code', () => {
    const result = call('record_decision', exception(), ctx('Bruno'));

    assert.equal(result.enregistre, true);
    assert.equal(result.type, 'exception');
    assert.equal(result.du, 'lundi 14 décembre 2026');
    assert.equal(result.au, 'dimanche 20 décembre 2026');
    assert.equal(result.visible_par, 'toi seul');
    assert.equal(result.etat, 'en vigueur');
    assert.equal(result.auteur, 'Bruno');
    assert.equal(result.regle, 'Une décision enregistrée ne change ni les tours calculés ni les rappels.');
    assert.equal('comment_repondre' in result, false);

    const [row] = rows('SELECT * FROM hk_decisions');

    assert.equal(row.visibility, 'private');
    assert.equal(row.owner_member_id, 2);
    assert.equal(row.status, 'active');
    assert.equal(row.approval_mode, 'none');
    assert.equal(row.required_json, '[]');
    assert.equal(row.members_json, '[2]');
    assert.equal(row.source, 'private');
    assert.match(row.source_ref, /^[0-9a-f]{32}$/);
    assert.match(row.decision_key, /^dec:[0-9a-f]{32}:exception:dishwasher$/);
  });

  test('dans le groupe, une exception est visible du foyer', () => {
    const result = call('record_decision', exception(), grp('Bruno'));

    assert.equal(result.visible_par, 'le foyer');
    assert.equal(rows('SELECT visibility, source FROM hk_decisions')[0].visibility, 'household');
    assert.equal(rows('SELECT source FROM hk_decisions')[0].source, 'group');
  });

  test('exception sans date de fin, trop longue, début trop ancien, fin avant début', () => {
    const run = (extra) => call('record_decision', exception(extra), ctx('Bruno'));

    assert.equal(run({ end_date: undefined }).error, 'Il me faut une date de fin pour une exception.');
    assert.equal(run({ end_date: undefined }).refusal, 'end_required');
    assert.equal(run({ end_date: undefined }).enregistre, undefined);

    // 31 jours au plus, début et fin compris.
    assert.equal(run({ end_date: '2027-01-13' }).enregistre, true);
    assert.equal(run({ end_date: '2027-01-14', summary: 'autre' }).refusal, 'too_long');
    assert.equal(
      run({ end_date: '2027-01-14' }).error,
      'Une exception ne peut pas dépasser 31 jours, c’est peut-être une règle du foyer.'
    );

    // Rétrodatage limité à 7 jours.
    assert.equal(run({ start_date: '2026-12-07', end_date: '2026-12-08', subject: 'bins' }).enregistre, true);
    assert.equal(run({ start_date: '2026-12-06', end_date: '2026-12-08', subject: 'laundry' }).refusal, 'start_too_old');
    assert.equal(run({ start_date: '2026-12-20', end_date: '2026-12-19' }).refusal, 'end_before_start');
    assert.equal(rows('SELECT * FROM hk_decisions').length, 2);
  });

  test('limite d\'exception tirée de la configuration', () => {
    useConfig({ exception_max_days: 7 });

    assert.equal(call('record_decision', exception({ end_date: '2026-12-21' }), ctx('Bruno')).refusal, 'too_long');
    assert.equal(
      call('record_decision', exception({ end_date: '2026-12-21' }), ctx('Bruno')).error,
      'Une exception ne peut pas dépasser 7 jours, c’est peut-être une règle du foyer.'
    );
    assert.equal(call('record_decision', exception({ end_date: '2026-12-20' }), ctx('Bruno')).enregistre, true);
  });

  test('engagement : début aujourd\'hui par défaut, fin facultative', () => {
    const result = call('record_decision', {
      kind: 'commitment', summary: 'Je m\'occupe de la gouttière', subject: 'general'
    }, ctx('Chris'));

    assert.equal(result.enregistre, true);
    assert.equal(result.type, 'engagement');
    assert.equal(result.du, 'lundi 14 décembre 2026');

    const [row] = rows('SELECT valid_from, valid_to FROM hk_decisions');

    assert.deepEqual(row, { valid_from: '2026-12-14', valid_to: '2026-12-14' });

    const future = call('record_decision', {
      kind: 'commitment', summary: 'Je passe l\'aspirateur samedi', subject: 'vacuum_regular',
      start_date: '2026-12-19', end_date: '2026-12-19'
    }, ctx('Chris'));

    assert.equal(future.etat, 'à venir');
    assert.equal(call('record_decision', {
      kind: 'commitment', summary: 'trop long', subject: 'general',
      start_date: '2026-12-14', end_date: '2027-02-01'
    }, ctx('Chris')).refusal, 'too_long');
  });

  test('champs interdits, types invalides, sujets inconnus : « Paramètres invalides. »', () => {
    const base = exception();
    const bad = [
      { ...base, visibility: 'household' },
      { ...base, owner: 'Alex' },
      { ...base, status: 'active' },
      { ...base, member_id: 1 },
      { ...base, owner_member_id: 1 },
      { ...base, approval_mode: 'none' },
      { ...base, kind: 'secret' },
      { ...base, kind: 5 },
      { ...base, summary: 12 },
      { ...base, summary: '   ' },
      { ...base, subject: 'garage' },
      { ...base, subject: undefined },
      { ...base, start_date: '14/12/2026' },
      { ...base, end_date: '2026-02-30' },
      { ...base, weekday: 7 },
      { ...base, weekday: -1 },
      { ...base, weekday: 1.5 },
      { ...base, weekday: '1' },
      { ...base, members: 'Alex' },
      null,
      'texte',
      []
    ];

    for (const args of bad) {
      const result = call('record_decision', args, ctx('Bruno'));

      assert.equal(result.error, 'Paramètres invalides.', JSON.stringify(args));
    }

    assert.equal(rows('SELECT * FROM hk_decisions').length, 0);
    assert.equal(rows('SELECT * FROM hk_tool_actions').length, 0);
  });

  test('une exception ne peut désigner personne d\'autre', () => {
    const result = call('record_decision', exception({ members: ['Chris'] }), ctx('Bruno'));

    assert.equal(result.refusal, 'members_not_allowed');
    assert.equal(result.error, 'Une exception ou un engagement ne concerne que la personne qui écrit.');
    assert.equal(rows('SELECT * FROM hk_decisions').length, 0);
  });

  test('résumé nettoyé des numéros et tronqué à 300 caractères', () => {
    const result = call('record_decision', exception({
      summary: `Appelle le 0612345678 ou @33600000009 ${'x'.repeat(400)}`
    }), ctx('Bruno'));
    const [row] = rows('SELECT summary FROM hk_decisions');

    assert.equal(result.enregistre, true);
    assert.ok(row.summary.length <= 300);
    assert.match(row.summary, /\[numéro\]/);
    assert.match(row.summary, /@membre/);
    assert.doesNotMatch(row.summary, /0612345678|33600000009/);
  });

  test('plafond de décisions en cours par membre', () => {
    for (let i = 0; i < 20; i += 1) {
      assert.equal(call('record_decision', exception({ summary: `n${i}` }), ctx('Bruno')).enregistre, true);
    }

    const result = call('record_decision', exception({ summary: 'de trop' }), ctx('Bruno'));

    assert.equal(result.refusal, 'too_many');
    assert.equal(result.error, 'Tu as déjà trop de décisions en cours, retires-en une d’abord.');
    // Un autre membre n'est pas concerné.
    assert.equal(call('record_decision', exception(), ctx('Chris')).enregistre, true);
  });

  test('membre inconnu ou sans identité : refusé', () => {
    const anonymous = { ...ctx('Bruno'), memberId: null, memberName: null };

    for (const name of DECISION_TOOL_NAMES) {
      assert.equal(call(name, {}, anonymous).refusal, 'not_member', name);
    }
  });

  test('écriture désactivée ou groupe fermé : refus d\'executeWrite', () => {
    assert.match(call('record_decision', exception(), { ...ctx('Bruno'), writeEnabled: false }).error, /désactivées/);
    assert.match(
      call('record_decision', exception(), { ...grp('Bruno'), groupWriteAllowed: false }).error,
      /conversation privée authentifiée/
    );
    assert.equal(rows('SELECT * FROM hk_decisions').length, 0);
  });
});

// ============================================================
// 4. RÈGLES ET ACCORDS
// ============================================================

function accept(who, id, extra = {}) {
  return call('answer_rule_proposal', { answer: 'accept', ...(id ? { decision_id: id } : {}) }, grp(who, extra));
}

describe('F6 : règles et accords (rule_approval = others)', () => {
  beforeEach(() => allOn());

  test('Chris propose dans le groupe : proposition, Alex et Bruno attendus, 72 h', () => {
    const result = call('record_decision', rule(), grp('Chris'));

    assert.equal(result.enregistre, true);
    assert.equal(result.type, 'règle');
    assert.equal(result.etat, 'en attente d’accord');
    assert.deepEqual(result.accords_attendus, ['Alex', 'Bruno']);
    assert.equal(result.comment_repondre, 'en répondant au message du bot dans le groupe');
    assert.equal(result.visible_par, 'le foyer');
    assert.equal(result.jour, 'lundi');

    const [row] = rows('SELECT * FROM hk_decisions');

    assert.equal(row.status, 'proposed');
    assert.equal(row.approval_mode, 'others');
    assert.equal(row.required_json, '[1,2]');
    assert.equal(row.visibility, 'household');
    assert.equal(row.expires_at, new Date(T0.getTime() + 72 * HOUR).toISOString());
  });

  test('une règle ne se propose pas en privé', () => {
    const result = call('record_decision', rule(), ctx('Chris'));

    assert.equal(result.refusal, 'rule_in_group');
    assert.equal(result.error, 'Une règle du foyer se propose dans le groupe.');
    assert.equal(rows('SELECT * FROM hk_decisions').length, 0);
  });

  test('Alex puis Bruno répondent : la règle devient active au second accord', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));
    const first = accept('Alex');

    assert.equal(first.accord_enregistre, true);
    assert.equal(first.etat, 'en attente d’accord');
    assert.deepEqual(first.accords_restants, ['Bruno']);
    assert.equal(rows('SELECT status FROM hk_decisions')[0].status, 'proposed');

    const second = accept('Bruno', proposed.id);

    assert.equal(second.etat, 'en vigueur');
    assert.deepEqual(second.accords_restants, []);
    assert.equal(rows('SELECT status FROM hk_decisions')[0].status, 'active');
    assert.deepEqual(rows('SELECT event, actor_member_id FROM hk_decision_log ORDER BY id'), [
      { event: 'created', actor_member_id: 3 },
      { event: 'accepted', actor_member_id: 1 },
      { event: 'accepted', actor_member_id: 2 },
      { event: 'activated', actor_member_id: 2 }
    ]);
    assert.equal(rows('SELECT * FROM hk_decision_votes').length, 2);
  });

  test('un refus rend la règle refusée, plus aucun vote', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));
    const refused = call('answer_rule_proposal', { answer: 'refuse' }, grp('Alex'));

    assert.equal(refused.etat, 'refusée');
    assert.equal(rows('SELECT status, ended_by_member_id FROM hk_decisions')[0].status, 'rejected');
    assert.deepEqual(
      rows('SELECT event FROM hk_decision_log ORDER BY id').map((r) => r.event),
      ['created', 'refused', 'rejected']
    );

    const late = accept('Bruno', proposed.id);

    assert.equal(late.refusal, 'not_proposal');
    assert.equal(late.error, 'Cette proposition n’attend plus de réponse.');
  });

  test('avis déjà noté, déclarant, personne non requise', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    assert.equal(accept('Chris', proposed.id).refusal, 'own_proposal');
    assert.equal(accept('Alex', proposed.id).accord_enregistre, true);

    const again = accept('Alex', proposed.id);

    assert.equal(again.refusal, 'already_voted');
    assert.equal(again.error, 'Ton avis est déjà noté.');
    assert.equal(rows('SELECT * FROM hk_decision_votes').length, 1);

    // Sans decision_id, plus rien n'attend l'avis d'Alex.
    assert.equal(call('answer_rule_proposal', { answer: 'accept' }, grp('Alex')).refusal, 'nothing_waiting');

    // Un accord de Chris sur sa propre proposition ne compte pas, et ne change pas les votes.
    assert.equal(rows('SELECT * FROM hk_decision_votes').length, 1);
  });

  test('sans decision_id : l\'unique proposition, ou refus avec la liste', () => {
    const first = call('record_decision', rule({ subject: 'bins' }), grp('Chris'));

    assert.equal(call('answer_rule_proposal', { answer: 'accept' }, grp('Alex')).id, first.id);

    call('record_decision', rule({ subject: 'dishwasher', summary: 'Alex vide le lave-vaisselle le mardi', weekday: 1 }), grp('Chris'));
    call('record_decision', rule({ subject: 'shutters', summary: 'Bruno ouvre les volets le jeudi', weekday: 3 }), grp('Chris'));

    const several = call('answer_rule_proposal', { answer: 'accept' }, grp('Bruno'));

    assert.equal(several.refusal, 'several_pending');
    assert.equal(several.propositions.length, 3);
    assert.ok(several.propositions.every((p) => Number.isInteger(p.id) && typeof p.resume === 'string'));
    assert.equal(rows('SELECT * FROM hk_decision_votes WHERE member_id = 2').length, 0);
  });

  test('vote en privé refusé quand le canal est le groupe ; paramètres stricts', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    assert.equal(
      call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, ctx('Alex')).refusal,
      'rule_in_group'
    );

    for (const args of [{}, { answer: 'oui' }, { answer: 'accept', member: 'Alex' },
      { answer: 'accept', decision_id: 0 }, { answer: 'accept', decision_id: 'x' }]) {
      assert.equal(call('answer_rule_proposal', args, grp('Alex')).error, 'Paramètres invalides.', JSON.stringify(args));
    }

    assert.equal(call('answer_rule_proposal', { answer: 'accept', decision_id: 999 }, grp('Alex')).refusal, 'not_found');
    assert.equal(rows('SELECT * FROM hk_decision_votes').length, 0);
  });

  test('canal any : accord possible en privé', () => {
    useConfig({ rule_channel: 'any' });

    const proposed = call('record_decision', rule(), ctx('Chris'));

    assert.equal(proposed.etat, 'en attente d’accord');
    assert.equal('comment_repondre' in proposed, false);
    assert.equal(call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, ctx('Alex')).accord_enregistre, true);
  });

  test('proposition expirée : plus de vote, listée comme expirée', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));
    const late = { now: new Date(T0.getTime() + 72 * HOUR) };

    assert.equal(accept('Alex', proposed.id, late).refusal, 'expired');
    assert.equal(accept('Alex', proposed.id, late).error, 'Cette proposition a expiré.');
    assert.equal(call('answer_rule_proposal', { answer: 'accept' }, grp('Alex', late)).refusal, 'nothing_waiting');
    assert.equal(rows('SELECT status FROM hk_decisions')[0].status, 'proposed');

    // Une seconde avant : encore valable.
    assert.equal(
      accept('Alex', proposed.id, { now: new Date(T0.getTime() + 72 * HOUR - 1000) }).accord_enregistre,
      true
    );

    const listed = call('list_decisions', { include_past: true }, grp('Alex', late));

    assert.equal(listed.decisions[0].etat, 'expirée');
    assert.equal(call('list_decisions', {}, grp('Alex', late)).decisions.length, 0);
    // Une règle expirée ne bloque plus une nouvelle proposition.
    assert.equal(call('record_decision', rule(), grp('Bruno', late)).enregistre, true);
  });

  test('un seul accord ne suffit pas : la règle ne s\'applique jamais sans l\'autre', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    accept('Alex', proposed.id);

    const afterExpiry = { now: new Date(T0.getTime() + 100 * HOUR) };
    const listed = call('list_decisions', { include_past: true }, grp('Alex', afterExpiry));

    assert.equal(listed.decisions[0].etat, 'expirée');
    assert.equal(effectiveState(rows('SELECT * FROM hk_decisions')[0], '2026-12-20', afterExpiry.now), 'expired');
  });

  test('règle en conflit : même sujet, même jour ou sans jour', () => {
    assert.equal(call('record_decision', rule(), grp('Chris')).enregistre, true);

    const same = call('record_decision', rule({ summary: 'autre' }), grp('Bruno'));

    assert.equal(same.refusal, 'conflicting_rule');
    assert.equal(same.error, 'Une règle existe déjà sur ce sujet, il faut d’abord la retirer.');
    assert.equal(call('record_decision', rule({ weekday: undefined }), grp('Bruno')).refusal, 'conflicting_rule');
    assert.equal(call('record_decision', rule({ weekday: 2 }), grp('Bruno')).enregistre, true);
    assert.equal(call('record_decision', rule({ weekday: 2, summary: 'encore' }), grp('Alex')).refusal, 'conflicting_rule');
    assert.equal(call('record_decision', rule({ subject: 'dishwasher' }), grp('Bruno')).enregistre, true);
  });

  test('règle : membres validés, début dans le passé refusé, fin facultative', () => {
    assert.equal(call('record_decision', rule({ members: ['Julien'] }), grp('Chris')).refusal, 'unknown_member');
    assert.equal(
      call('record_decision', rule({ members: ['Julien'] }), grp('Chris')).error,
      'Je ne connais pas ce membre du foyer.'
    );
    assert.equal(call('record_decision', rule({ start_date: '2026-12-13' }), grp('Chris')).refusal, 'rule_past_start');
    assert.equal(call('record_decision', rule({ members: ['bruno', 'Bruno', 'ÀLEX'] }), grp('Chris')).enregistre, true);
    assert.equal(rows('SELECT members_json, valid_to FROM hk_decisions')[0].members_json, '[2,1]');
    assert.equal(rows('SELECT valid_to FROM hk_decisions')[0].valid_to, null);
    assert.equal(call('record_decision', rule({ subject: 'laundry', members: ['a', 'b', 'c', 'd'] }), grp('Chris')).error, 'Paramètres invalides.');
  });

  test('required_json reste figé après un changement de configuration', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    useConfig({ rule_approval: 'admin', proposal_expiry_hours: 1 });

    const row = rows('SELECT approval_mode, required_json FROM hk_decisions')[0];

    assert.deepEqual(row, { approval_mode: 'others', required_json: '[1,2]' });
    // Le vote suit les accords figés, pas la nouvelle configuration.
    assert.equal(accept('Bruno', proposed.id).accord_enregistre, true);
    assert.equal(accept('Alex', proposed.id).etat, 'en vigueur');
  });
});

describe('F6 : autres modes d\'accord (admin, affected)', () => {
  beforeEach(() => allOn());

  test('admin : une règle d\'Alex s\'applique tout de suite, celle d\'un colocataire attend Alex', () => {
    useConfig({ rule_approval: 'admin' });

    const own = call('record_decision', rule(), grp('Alex'));

    assert.equal(own.etat, 'en vigueur');
    assert.equal('accords_attendus' in own, false);
    assert.deepEqual(
      rows('SELECT event FROM hk_decision_log ORDER BY id').map((r) => r.event),
      ['created', 'activated']
    );

    const other = call('record_decision', rule({ subject: 'dishwasher', weekday: 1 }), grp('Chris'));

    assert.deepEqual(other.accords_attendus, ['Alex']);
    assert.equal(accept('Bruno', other.id).refusal, 'not_required');
    assert.equal(accept('Alex', other.id).etat, 'en vigueur');
  });

  test('admin : si Alex n\'est pas un membre actif, aucune règle ne peut s\'appliquer', () => {
    useConfig({ rule_approval: 'admin' });
    db.exec('UPDATE members SET active = 0 WHERE id = 1');

    assert.equal(call('record_decision', rule(), grp('Chris')).refusal, 'approvers_unavailable');
    assert.equal(rows('SELECT * FROM hk_decisions').length, 0);
  });

  test('affected : seules les personnes désignées, hors déclarant', () => {
    useConfig({ rule_approval: 'affected' });

    const designated = call('record_decision', rule({ members: ['Bruno'] }), grp('Chris'));

    assert.deepEqual(designated.accords_attendus, ['Bruno']);
    assert.equal(accept('Alex', designated.id).refusal, 'not_required');
    assert.equal(accept('Bruno', designated.id).etat, 'en vigueur');

    // Une règle qui ne désigne que le déclarant s'applique tout de suite.
    const self = call('record_decision', rule({ subject: 'dishwasher', members: ['Chris'] }), grp('Chris'));

    assert.equal(self.etat, 'en vigueur');

    const both = call('record_decision', rule({ subject: 'shutters', members: ['Bruno', 'Alex'] }), grp('Chris'));

    assert.deepEqual(both.accords_attendus, ['Alex', 'Bruno']);
  });

  test('others quand Alex déclare : Bruno et Chris', () => {
    const result = call('record_decision', rule(), grp('Alex'));

    assert.deepEqual(result.accords_attendus, ['Bruno', 'Chris']);
  });

  test('un membre désactivé dont l\'accord est requis : la proposition expire, jamais appliquée', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    db.exec('UPDATE members SET active = 0 WHERE id = 2');
    accept('Alex', proposed.id);

    // Bruno, désactivé, répond quand même : le vote d'un inactif n'est pas exclu
    // par le code, mais sans lui la règle reste en attente et finit par expirer.
    const later = { now: new Date(T0.getTime() + 80 * HOUR) };

    assert.equal(call('list_decisions', { include_past: true }, grp('Alex', later)).decisions[0].etat, 'expirée');
  });
});

describe('F6 : accords simultanés depuis deux connexions', () => {
  test('un seul passage à active, un seul événement activated', () => {
    const file = join(tmp, 'concurrent.sqlite');
    const first = makeDb(file);

    first.exec('PRAGMA journal_mode = WAL');
    initializeHouseholdTools(first);
    setSwitch(first, 'decisions.notes', true);
    setSwitch(first, 'decisions.rules', true);

    const second = new DatabaseSync(file);

    second.exec('PRAGMA busy_timeout = 5000');

    const proposed = call('record_decision', rule(), grp('Chris'), first);

    assert.equal(call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, grp('Alex'), first).accord_enregistre, true);

    // Bruno vote par la seconde connexion ; Alex rejoue son accord par la première.
    const results = [
      call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, grp('Bruno'), second),
      call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, grp('Alex'), first),
      call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, grp('Bruno'), first)
    ];

    assert.equal(results[0].etat, 'en vigueur');
    assert.equal(results[1].refusal, 'not_proposal');
    assert.equal(results[2].refusal, 'not_proposal');

    const events = first.prepare("SELECT event FROM hk_decision_log WHERE event = 'activated'").all();

    assert.equal(events.length, 1);
    assert.equal(first.prepare('SELECT COUNT(*) AS n FROM hk_decision_votes').get().n, 2);

    first.close();
    second.close();
  });

  test('deux avis du même membre par deux connexions : un seul compte', () => {
    const file = join(tmp, 'twice.sqlite');
    const first = makeDb(file);

    first.exec('PRAGMA journal_mode = WAL');
    initializeHouseholdTools(first);
    setSwitch(first, 'decisions.notes', true);
    setSwitch(first, 'decisions.rules', true);

    const second = new DatabaseSync(file);

    second.exec('PRAGMA busy_timeout = 5000');

    const proposed = call('record_decision', rule(), grp('Chris'), first);
    const a = call('answer_rule_proposal', { answer: 'accept', decision_id: proposed.id }, grp('Alex'), first);
    const b = call('answer_rule_proposal', { answer: 'refuse', decision_id: proposed.id }, grp('Alex'), second);

    assert.equal(a.accord_enregistre, true);
    assert.equal(b.refusal, 'already_voted');
    assert.equal(first.prepare('SELECT COUNT(*) AS n FROM hk_decision_votes').get().n, 1);
    assert.equal(first.prepare('SELECT status FROM hk_decisions').get().status, 'proposed');

    first.close();
    second.close();
  });
});

// ============================================================
// 5. RETRAIT
// ============================================================

describe('F6 : revoke_decision', () => {
  beforeEach(() => allOn());

  test('l\'auteur retire son exception ; elle n\'apparaît plus', () => {
    const made = call('record_decision', exception(), ctx('Bruno'));
    const result = call('revoke_decision', { decision_id: made.id }, ctx('Bruno'));

    assert.equal(result.retire, true);
    assert.equal(result.etat, 'retirée');
    assert.equal(rows('SELECT status, ended_by_member_id FROM hk_decisions')[0].status, 'revoked');
    assert.equal(rows('SELECT ended_by_member_id FROM hk_decisions')[0].ended_by_member_id, 2);
    assert.equal(call('list_decisions', {}, ctx('Bruno')).decisions.length, 0);
    assert.equal(call('list_decisions', { include_past: true }, ctx('Bruno')).decisions[0].etat, 'retirée');
    assert.deepEqual(rows('SELECT event FROM hk_decision_log ORDER BY id').map((r) => r.event), ['created', 'revoked']);
    assert.equal(call('revoke_decision', { decision_id: made.id }, ctx('Bruno')).refusal, 'already_over');
  });

  test('exception du foyer d\'un autre : seul l\'auteur peut la retirer', () => {
    const made = call('record_decision', exception(), grp('Bruno'));
    const result = call('revoke_decision', { decision_id: made.id }, grp('Chris'));

    assert.equal(result.refusal, 'not_owner');
    assert.equal(result.error, 'Seule la personne qui l’a enregistrée peut la retirer.');
    assert.equal(rows('SELECT status FROM hk_decisions')[0].status, 'active');
  });

  test('proposition en attente : retirée par son auteur seulement', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    assert.equal(call('revoke_decision', { decision_id: proposed.id }, grp('Alex')).refusal, 'not_owner');

    const result = call('revoke_decision', { decision_id: proposed.id }, grp('Chris'));

    assert.equal(result.retire, true);
    assert.equal(rows('SELECT status FROM hk_decisions')[0].status, 'withdrawn');
    assert.deepEqual(rows('SELECT event FROM hk_decision_log ORDER BY id').map((r) => r.event), ['created', 'withdrawn']);
  });

  function activeRule() {
    const proposed = call('record_decision', rule(), grp('Chris'));

    accept('Alex', proposed.id);
    accept('Bruno', proposed.id);

    return proposed.id;
  }

  test('règle active, same_as_creation : proposition de retrait soumise aux mêmes accords', () => {
    const id = activeRule();
    const result = call('revoke_decision', { decision_id: id }, grp('Bruno'));

    assert.equal(result.retrait_propose, true);
    assert.equal(result.type, 'retrait de règle');
    assert.equal(result.retire_la_regle, id);
    assert.deepEqual(result.accords_attendus, ['Alex', 'Chris']);
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'active');

    // Une deuxième demande ne crée pas un deuxième retrait.
    const again = call('revoke_decision', { decision_id: id }, grp('Alex'));

    assert.equal(again.refusal, 'revocation_pending');
    assert.equal(again.error, 'Un retrait est déjà proposé pour cette règle.');

    assert.equal(accept('Alex', result.id).etat, 'en attente d’accord');
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'active');

    const done = accept('Chris', result.id);

    assert.equal(done.etat, 'retrait appliqué');
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'revoked');
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', result.id)[0].status, 'active');
    assert.equal(call('list_decisions', {}, grp('Alex')).decisions.length, 0);

    // La règle retirée libère le sujet.
    assert.equal(call('record_decision', rule({ summary: 'nouvelle règle' }), grp('Alex')).enregistre, true);
  });

  test('retrait refusé : la règle reste en vigueur', () => {
    const id = activeRule();
    const result = call('revoke_decision', { decision_id: id }, grp('Bruno'));

    call('answer_rule_proposal', { answer: 'refuse', decision_id: result.id }, grp('Alex'));
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'active');
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', result.id)[0].status, 'rejected');
  });

  test('rule_revocation owner : l\'auteur seul, tout de suite', () => {
    useConfig({ rule_revocation: 'owner' });

    const id = activeRule();

    assert.equal(call('revoke_decision', { decision_id: id }, grp('Bruno')).refusal, 'not_owner');
    assert.equal(call('revoke_decision', { decision_id: id }, grp('Chris')).retire, true);
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'revoked');
  });

  test('rule_revocation admin : Alex seul, tout de suite', () => {
    useConfig({ rule_revocation: 'admin' });

    const id = activeRule();
    const refused = call('revoke_decision', { decision_id: id }, grp('Chris'));

    assert.equal(refused.refusal, 'not_admin');
    assert.equal(refused.error, 'Seul Alex peut retirer une règle du foyer.');
    assert.equal(call('revoke_decision', { decision_id: id }, grp('Alex')).retire, true);
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', id)[0].status, 'revoked');
  });

  test('identifiant introuvable ou paramètres invalides', () => {
    assert.equal(call('revoke_decision', { decision_id: 999 }, ctx('Bruno')).error, 'Je ne retrouve pas cette décision.');

    for (const args of [{}, { decision_id: 'a' }, { decision_id: 0 }, { decision_id: 1, owner: 'Alex' }]) {
      assert.equal(call('revoke_decision', args, ctx('Bruno')).error, 'Paramètres invalides.', JSON.stringify(args));
    }
  });
});

// ============================================================
// 6. CONFIDENTIALITÉ ENTRE COLOCATAIRES
// ============================================================

describe('F6 : confidentialité', () => {
  let secretId;

  beforeEach(() => {
    allOn();
    secretId = call('record_decision', exception({ summary: 'SECRET_BRUNO rendez-vous médical' }), ctx('Bruno')).id;
    call('record_decision', exception({ summary: 'PUBLIC_CHRIS déplacement', subject: 'bins' }), grp('Chris'));
  });

  test('la décision privée de Bruno est invisible aux autres, en privé comme dans le groupe', () => {
    const views = [
      call('list_decisions', { include_past: true }, ctx('Chris')),
      call('list_decisions', { include_past: true }, ctx('Alex')),
      call('list_decisions', { include_past: true }, grp('Chris')),
      call('list_decisions', { include_past: true }, grp('Alex')),
      // Même l'auteur ne la voit pas dans le groupe.
      call('list_decisions', { include_past: true }, grp('Bruno'))
    ];

    for (const view of views) {
      assert.doesNotMatch(JSON.stringify(view), /SECRET_BRUNO/);
      assert.ok(view.decisions.some((d) => /PUBLIC_CHRIS/.test(d.resume)));
    }

    const own = call('list_decisions', { include_past: true }, ctx('Bruno'));

    assert.equal(own.decisions.length, 2);
    assert.ok(own.decisions.some((d) => /SECRET_BRUNO/.test(d.resume) && d.visible_par === 'toi seul'));
  });

  test('retirer ou répondre sur l\'id d\'une décision privée d\'un autre : même réponse qu\'un id inexistant', () => {
    for (const who of ['Chris', 'Alex']) {
      const secret = call('revoke_decision', { decision_id: secretId }, ctx(who));
      const missing = call('revoke_decision', { decision_id: 987 }, ctx(who));

      assert.deepEqual(secret, missing);
      assert.equal(secret.error, 'Je ne retrouve pas cette décision.');
    }

    assert.equal(call('answer_rule_proposal', { answer: 'accept', decision_id: secretId }, grp('Alex')).error,
      call('answer_rule_proposal', { answer: 'accept', decision_id: 987 }, grp('Alex')).error);
    assert.equal(rows('SELECT status FROM hk_decisions WHERE id = ?', secretId)[0].status, 'active');
  });

  test('le bloc de contexte n\'expose jamais la décision privée d\'un autre', () => {
    const base = { now: T0, config: readDecisionsConfig().config, rulesOn: true };
    const forChris = buildDecisionsContext(db, { ...base, isGroup: false, memberId: 3 });
    const forAlex = buildDecisionsContext(db, { ...base, isGroup: false, memberId: 1 });
    const forGroup = buildDecisionsContext(db, { ...base, isGroup: true, memberId: 2 });
    const forBruno = buildDecisionsContext(db, { ...base, isGroup: false, memberId: 2 });

    for (const block of [forChris, forAlex, forGroup]) {
      assert.doesNotMatch(JSON.stringify(block), /SECRET_BRUNO/);
    }

    assert.match(forBruno.text, /SECRET_BRUNO/);
    // Dans le groupe, une exception du foyer est visible ; en privé, seules les règles et les siennes.
    assert.match(forGroup.text, /PUBLIC_CHRIS/);
    assert.equal(forAlex, null);
  });

  test('get_household_turns n\'expose ni les exceptions des autres ni rien dans le groupe', (t) => {
    // Les tours se lisent au jour courant : l'horloge est fixée pour que l'exception reste en cours.
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    db.close();
    db = makeObligationsDb();
    db.exec(PRODUCTION_SCHEMA);
    db.exec(DECISIONS_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    initializeHouseholdTools(db);
    setSwitch(db, 'dishwasher.tools', true);
    setSwitch(db, 'bins.tools', true);

    const turns = (context) => call('get_household_turns', {}, context);
    const dishwasher = (result) => result.obligations.find((o) => o.obligation === 'dishwasher');
    const baseline = JSON.stringify(turns(ctx('Bruno')));

    allOn();
    call('record_decision', exception({ summary: 'SECRET_BRUNO dishwasher' }), ctx('Bruno'));

    const mine = turns(ctx('Bruno'));

    assert.equal(dishwasher(mine).mes_exceptions.length, 1);
    assert.equal(dishwasher(mine).mes_exceptions[0].applique_au_calcul, false);
    assert.equal(dishwasher(mine).mes_exceptions[0].resume, 'SECRET_BRUNO dishwasher');

    for (const view of [turns(ctx('Chris')), turns(ctx('Alex')), turns(grp('Bruno')), turns(grp('Chris'))]) {
      assert.doesNotMatch(JSON.stringify(view), /SECRET_BRUNO/);
      assert.equal('mes_exceptions' in dishwasher(view), false);
    }

    // Le tour calculé ne change pas : seules les clés d'information s'ajoutent.
    const stripped = JSON.parse(JSON.stringify(mine));

    for (const entry of stripped.obligations) {
      delete entry.mes_exceptions;
      delete entry.decisions_du_foyer;
    }

    assert.equal(JSON.stringify(stripped), baseline);
  });
});

// ============================================================
// 7. IDEMPOTENCE ET JOURNAL SANS TEXTE
// ============================================================

describe('F6 : idempotence et journal', () => {
  beforeEach(() => allOn());

  test('même message rejoué : une seule décision, une seule ligne de journal, même résultat', () => {
    const context = ctx('Bruno');
    const first = call('record_decision', exception(), context);
    const second = call('record_decision', exception(), context);

    assert.deepEqual(second, first);
    assert.equal(rows('SELECT * FROM hk_decisions').length, 1);
    assert.equal(rows('SELECT * FROM hk_decision_log').length, 1);
  });

  test('même message relu avec d\'autres arguments : toujours une seule décision', () => {
    const context = ctx('Bruno');
    const first = call('record_decision', exception(), context);
    const other = call('record_decision', exception({ end_date: '2026-12-25', summary: 'tout autre texte' }), context);

    assert.equal(other.id, first.id);
    assert.equal(other.deja_enregistre, true);
    assert.equal(other.resume, first.resume);
    assert.equal(rows('SELECT * FROM hk_decisions').length, 1);
    assert.equal(rows('SELECT * FROM hk_decision_log').length, 1);

    // Un autre sujet dans le même message est une autre décision.
    assert.equal(call('record_decision', exception({ subject: 'bins' }), context).id !== first.id, true);
    assert.equal(rows('SELECT * FROM hk_decisions').length, 2);
  });

  test('une règle proposée puis relue ne se double pas ; un vote rejoué non plus', () => {
    const context = grp('Chris');
    const first = call('record_decision', rule(), context);

    assert.equal(call('record_decision', rule({ weekday: 2 }), context).id, first.id);

    const vote = grp('Alex');

    call('answer_rule_proposal', { answer: 'accept', decision_id: first.id }, vote);
    call('answer_rule_proposal', { answer: 'accept', decision_id: first.id }, vote);
    assert.equal(rows('SELECT * FROM hk_decision_votes').length, 1);
    assert.equal(rows("SELECT * FROM hk_decision_log WHERE event = 'accepted'").length, 1);
  });

  test('le journal ne contient aucun texte et aucun identifiant de conversation', () => {
    const made = call('record_decision', rule({ summary: 'ZEBRE_SECRET règle des poubelles' }), grp('Chris'));

    accept('Alex', made.id);
    accept('Bruno', made.id);
    call('record_decision', exception({ summary: 'ZEBRE_SECRET exception' }), ctx('Bruno'));

    assert.deepEqual(
      rows('PRAGMA table_info(hk_decision_log)').map((c) => c.name),
      ['id', 'decision_id', 'event', 'actor_member_id', 'source', 'source_ref', 'operation_key', 'happened_at']
    );
    assert.deepEqual(
      rows('PRAGMA table_info(hk_decision_votes)').map((c) => c.name),
      ['decision_id', 'member_id', 'vote', 'source', 'source_ref', 'voted_at']
    );

    const dumped = JSON.stringify([
      ...rows('SELECT * FROM hk_decision_log'),
      ...rows('SELECT * FROM hk_decision_votes')
    ]);

    assert.doesNotMatch(dumped, /ZEBRE_SECRET|poubelles|exception/);
    assert.ok(rows('SELECT source_ref FROM hk_decision_log').every((r) => /^[0-9a-f]{32}$/.test(r.source_ref)));

    // Aucun JID ni numéro dans les trois tables.
    const everything = JSON.stringify([
      ...rows('SELECT * FROM hk_decisions'),
      ...rows('SELECT * FROM hk_decision_log'),
      ...rows('SELECT * FROM hk_decision_votes')
    ]);

    assert.doesNotMatch(everything, /@s\.whatsapp\.net|@lid|@g\.us|3360000/);
  });

  test('aucune écriture ailleurs que dans les trois tables et hk_tool_actions', () => {
    const watched = ['ob_events', 'ob_switches', 'ob_calendar_overrides', 'ob_baselines', 'ob_delivery',
      'hk_reminder_preferences', 'tm_tasks', 'hk_conversation_log'];
    const snapshot = () => JSON.stringify(watched.map((t) => rows(`SELECT * FROM ${t}`)));
    const before = snapshot();

    const made = call('record_decision', rule(), grp('Chris'));

    accept('Alex', made.id);
    accept('Bruno', made.id);
    call('record_decision', exception(), ctx('Bruno'));
    call('revoke_decision', { decision_id: made.id }, grp('Bruno'));
    call('list_decisions', {}, ctx('Bruno'));

    assert.equal(snapshot(), before);
  });
});

// ============================================================
// 8. CONTEXTE JOINT AU MESSAGE
// ============================================================

describe('F6 : bloc des décisions en vigueur', () => {
  beforeEach(() => allOn());

  const build = (memberId, isGroup = false, extra = {}) => buildDecisionsContext(db, {
    now: T0, config: readDecisionsConfig().config, rulesOn: true, isGroup, memberId, ...extra
  });

  test('rien à montrer : null', () => {
    assert.equal(build(2), null);
  });

  test('règles, propositions et exceptions de la personne, sans deux-points ajoutés par le code', () => {
    const proposed = call('record_decision', rule(), grp('Chris'));

    call('record_decision', exception(), ctx('Bruno'));

    const block = build(2);

    assert.equal(block.count, 2);
    assert.match(block.text, /^Décisions du foyer en vigueur ou en attente/);
    assert.match(block.text, /en attente de l’accord de Alex et Bruno/);
    assert.match(block.text, new RegExp(`n°${proposed.id} règle bins le lundi`));
    assert.match(block.text, /ZEBRE pas le lave-vaisselle/);
    assert.doesNotMatch(block.text, /:/);
  });

  test('plafond de caractères : les plus récentes d\'abord, omissions indiquées', () => {
    useConfig({ context_max_chars: 600 });

    for (let i = 0; i < 6; i += 1) {
      call('record_decision', exception({ summary: `${'mot '.repeat(40)}${i}`, subject: 'general' }), ctx('Bruno'));
    }

    const block = build(2, false, { config: readDecisionsConfig().config });

    assert.ok(block.count < 6);
    assert.equal(block.count + block.omitted, 6);
    assert.match(block.text, new RegExp(`${block.omitted} décisions de plus ne sont pas affichées`));
    assert.ok(block.text.split('\n').slice(2).join('\n').length <= 600);
    assert.match(block.text.split('\n')[2], /mot 5/);
  });

  test('une exception terminée ou une proposition expirée ne figure plus', () => {
    call('record_decision', exception({ end_date: '2026-12-15' }), ctx('Bruno'));
    call('record_decision', rule(), grp('Chris'));

    const later = { now: new Date('2026-12-30T10:00:00.000Z') };

    assert.equal(build(2, false, later), null);
  });

  test('décisions.notes éteint : buildDecisionsContext n\'est pas appelé par le runtime (voir la partie 10)', () => {
    setSwitch(db, 'decisions.notes', false);
    assert.equal(decisionFeatures(db), null);
  });
});

describe('F6 : get_household_turns, information seulement', () => {
  beforeEach(() => {
    db.close();
    db = makeObligationsDb();
    db.exec(PRODUCTION_SCHEMA);
    db.exec(DECISIONS_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    initializeHouseholdTools(db);
    setSwitch(db, 'bins.tools', true);
    setSwitch(db, 'dishwasher.tools', true);
  });

  test('interrupteurs éteints : sortie identique, même avec des décisions en base', () => {
    const before = JSON.stringify(call('get_household_turns', {}, ctx('Bruno')));

    allOn();
    call('record_decision', exception(), ctx('Bruno'));
    call('record_decision', rule(), grp('Chris'));
    setSwitch(db, 'decisions.notes', false);
    setSwitch(db, 'decisions.rules', false);

    assert.equal(JSON.stringify(call('get_household_turns', {}, ctx('Bruno'))), before);
  });

  test('une règle en vigueur est signalée au foyer, le tour calculé ne change pas', () => {
    allOn();

    const proposed = call('record_decision', rule({ summary: 'Bruno sort les poubelles le lundi' }), grp('Chris'));
    const before = call('get_household_turns', { obligation: 'bins' }, ctx('Chris')).obligations[0];

    assert.equal('decisions_du_foyer' in before, false);

    accept('Alex', proposed.id);
    accept('Bruno', proposed.id);

    const after = call('get_household_turns', { obligation: 'bins' }, ctx('Chris')).obligations[0];
    const { decisions_du_foyer: info, ...unchanged } = after;

    assert.deepEqual(unchanged, before);
    assert.equal(info.length, 1);
    assert.equal(info[0].applique_au_calcul, false);
    assert.equal(info[0].jour, 'lundi');
    assert.match(info[0].resume, /Bruno sort les poubelles/);
    assert.ok(after.prochain);
  });
});

// ============================================================
// 9. PROMPT ET DÉCLARATIONS
// ============================================================

const compactLines = (text) => text.split('\n').filter((line) => line.trim() !== '');

describe('F6 : prompt et déclarations d\'outils', () => {
  test('interrupteurs éteints : prompts et déclarations identiques octet pour octet à avant F6', () => {
    for (const [name, golden] of Object.entries(GOLDEN.combos)) {
      const features = golden.features;

      assert.equal(systemPrompt(false, features), golden.private_off, name);
      assert.equal(systemPrompt(true, features), golden.private_live, name);
      assert.equal(systemPrompt(false, features, { group: true }), golden.group, name);
      assert.equal(obligationsPromptSection(features), golden.section, name);
      assert.equal(JSON.stringify(obligationToolDeclarations(features)), JSON.stringify(golden.tools), name);
    }
  });

  test('les features réelles, tout éteint, produisent les mêmes prompts que la référence', () => {
    const features = obligationFeatures(db);

    assert.deepEqual(features, { turns: [], handbook: null });
    assert.equal(systemPrompt(false, features), GOLDEN.combos.vide.private_off);
    assert.equal(systemPrompt(false, features, { group: true }), GOLDEN.combos.vide.group);
  });

  const decisions = (rules) => ({ notes: true, rules, subjects: ['bins', 'dishwasher', 'general'] });

  test('allumé : seulement les lignes prévues, aucun deux-points, aucune consigne de ton', () => {
    for (const [name, golden] of Object.entries(GOLDEN.combos)) {
      for (const [rules, group] of [[false, false], [true, false], [false, true], [true, true]]) {
        const features = { ...golden.features, decisions: decisions(rules) };
        const on = systemPrompt(false, features, { group });
        const off = group ? golden.group : golden.private_off;
        const added = [
          ...NOTES_SECTION.split('\n'),
          ...(rules ? RULES_LINES.split('\n') : []),
          ...(group ? [GROUP_LINE] : [])
        ];
        const onLines = compactLines(on);
        const start = onLines.indexOf(added[0]);

        assert.ok(start >= 0, `${name} ${rules} ${group}`);
        assert.deepEqual(onLines.slice(start, start + added.length), added, `${name} ${rules} ${group}`);
        assert.deepEqual(
          [...onLines.slice(0, start), ...onLines.slice(start + added.length)],
          compactLines(off),
          `${name} ${rules} ${group}`
        );

        for (const line of added) {
          assert.equal(line.includes(':'), false, line);
          assert.doesNotMatch(line, /ton |style|chaleureu|court|concis|humour|longueur/i, line);
        }
      }
    }
  });

  test('sans notes : la section ne s\'ajoute pas, même si rules est vrai', () => {
    const features = { turns: [], handbook: null, decisions: { notes: false, rules: true, subjects: [] } };

    assert.equal(systemPrompt(false, features), GOLDEN.combos.vide.private_off);
  });

  test('déclarations : paramètres stricts, énumérations générées par le code, sans deux-points', () => {
    const base = decisionToolDeclarations(decisions(false));

    assert.deepEqual(base.map((d) => d.name), ['record_decision', 'list_decisions', 'revoke_decision']);
    assert.deepEqual(base[0].parameters.properties.kind.enum, ['exception', 'commitment']);
    assert.deepEqual(base[0].parameters.required, ['kind', 'summary', 'subject']);
    assert.equal('members' in base[0].parameters.properties, false);
    assert.deepEqual(base[0].parameters.properties.subject.enum, ['bins', 'dishwasher', 'general']);

    // Gemini ne peut fournir ni l'auteur, ni la visibilité, ni l'état.
    for (const forbidden of ['visibility', 'owner', 'owner_member_id', 'status', 'member_id', 'author']) {
      assert.equal(forbidden in base[0].parameters.properties, false, forbidden);
    }

    const full = decisionToolDeclarations(decisions(true));

    assert.deepEqual(full.map((d) => d.name), [...DECISION_TOOL_NAMES]);
    assert.deepEqual(full[0].parameters.properties.kind.enum, ['exception', 'commitment', 'rule']);
    assert.equal(full[0].parameters.properties.members.type, 'ARRAY');
    assert.deepEqual(full[3].parameters.required, ['answer']);

    for (const declaration of [...base, ...full]) {
      assert.equal(declaration.description.includes(':'), false, declaration.name);
    }

    assert.deepEqual(decisionToolDeclarations({ notes: false, rules: true }), []);
  });

  test('textes fixes du bot : aucun deux-points', () => {
    for (const [key, text] of Object.entries(DECISION_TEXTS)) {
      assert.equal(text.includes(':'), false, key);
    }
  });

  test('listes blanches du groupe', () => {
    for (const name of ['record_decision', 'revoke_decision', 'answer_rule_proposal']) {
      assert.ok(GROUP_WRITE_TOOL_NAMES.has(name), name);
      assert.ok(GROUP_TOOL_NAMES.has(name), name);
    }

    assert.ok(GROUP_READ_TOOL_NAMES.has('list_decisions'));
    assert.ok(GROUP_TOOL_NAMES.has('list_decisions'));
    assert.deepEqual([...OBLIGATION_TOOL_NAMES], ['get_household_turns', 'get_handbook_text']);
  });
});

// ============================================================
// 10. PARCOURS DE BOUT EN BOUT
// ============================================================

const NOW_ISO = '2026-12-14T10:00:00.000Z';

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: '',
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('F6 : parcours de bout en bout', () => {
  let dir;
  let dbFile;
  const saved = {};
  let messageCounter = 0;

  const withDb = (fn) => {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  };
  const turnOn = (...names) => withDb((handle) => names.forEach((name) => setSwitch(handle, name, true)));
  const sql = (query, ...params) => withDb((handle) => handle.prepare(query).all(...params).map((r) => ({ ...r })));

  function makeRuntime(script = []) {
    const calls = { generate: [], sent: [] };
    const queue = [...script];
    let sentCounter = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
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
      sendMessage: async (jid, content, options) => {
        sentCounter += 1;
        calls.sent.push({ jid, content, options });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids: () => [SOCK_USER.id, SOCK_USER.lid],
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  async function sayPrivate(runtime, jid, text) {
    messageCounter += 1;
    await runtime.handleMessage({
      key: { remoteJid: jid, fromMe: false, id: `PM${messageCounter}` },
      messageTimestamp: nowSeconds(),
      message: { conversation: text }
    }, text);
  }

  async function mentionInGroup(runtime, participant, text) {
    messageCounter += 1;

    const message = {
      key: { remoteJid: GROUP, fromMe: false, id: `GM${messageCounter}`, participant },
      messageTimestamp: nowSeconds(),
      message: {
        extendedTextMessage: {
          text: `@100000000000099 ${text}`,
          contextInfo: { mentionedJid: [BOT_LID] }
        }
      }
    };

    await runtime.handleMessage(message, message.message.extendedTextMessage.text);
  }

  const toolResponses = (request) => request.contents
    .flatMap((content) => content.parts)
    .filter((part) => part.functionResponse)
    .map((part) => part.functionResponse);
  const declared = (request) => request.tools[0].functionDeclarations.map((d) => d.name);
  const userText = (request) => request.contents.at(-1).parts[0].text;

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW_ISO) });

    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});

    dir = await mkdtemp(join(tmpdir(), 'hk-decisions-runtime-'));
    dbFile = join(dir, 'test.sqlite');

    const handle = new DatabaseSync(dbFile);

    handle.exec(PRODUCTION_SCHEMA);
    handle.exec(OB_SCHEMA);
    handle.exec(DECISIONS_SCHEMA);
    handle.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    handle.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '100000000000001@lid', 'verified', 0, 'x'), (2, '100000000000002@lid', 'verified', 0, 'x'),
             (3, '100000000000003@lid', 'verified', 0, 'x')`);
    addOperation(handle);
    setSwitch(handle, 'group.gate', true);
    handle.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    handle.close();

    for (const name of Object.keys(BASE_ENV)) saved[name] = process.env[name];

    Object.assign(process.env, BASE_ENV);
    delete process.env.HOUSEKEEPER_BOT_JIDS;
    useConfig();
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('tout éteint : ni outil, ni section, ni bloc, un appel forcé est refusé', async () => {
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'record_decision', args: exception() }] },
      { text: 'Je ne peux pas.' }
    ]);

    await sayPrivate(runtime, BRUNO, 'Cette semaine je ne peux pas vider le lave-vaisselle');

    for (const request of calls.generate) {
      assert.equal(DECISION_TOOL_NAMES.some((name) => declared(request).includes(name)), false);
      assert.doesNotMatch(JSON.stringify(request.systemInstruction), /DÉCISIONS DU FOYER|record_decision/);
      assert.doesNotMatch(JSON.stringify(request.contents), /Décisions du foyer/);
    }

    assert.equal(toolResponses(calls.generate[1])[0].response.error, 'Cet outil n’est pas disponible pour le moment.');
    assert.equal(sql('SELECT * FROM hk_decisions').length, 0);
  });

  test('privé : exception enregistrée, retrouvée au message suivant, invisible pour les autres', async () => {
    turnOn('decisions.notes');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'record_decision', args: exception() }] },
      { text: 'Noté pour cette semaine.' },
      { text: 'Tu avais dit que tu ne pouvais pas.' },
      { text: 'Rien à signaler.' }
    ]);

    await sayPrivate(runtime, BRUNO, 'Cette semaine je ne peux pas vider le lave-vaisselle');

    assert.ok(declared(calls.generate[0]).includes('record_decision'));
    assert.ok(!declared(calls.generate[0]).includes('answer_rule_proposal'));
    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /DÉCISIONS DU FOYER/);
    assert.doesNotMatch(JSON.stringify(calls.generate[0].systemInstruction), /règle permanente du foyer, appelle/);
    assert.doesNotMatch(userText(calls.generate[0]), /Décisions du foyer/);

    const [response] = toolResponses(calls.generate[1]);

    assert.equal(response.response.enregistre, true);
    assert.equal(response.response.visible_par, 'toi seul');
    assert.equal(sql('SELECT owner_member_id, visibility FROM hk_decisions')[0].visibility, 'private');
    assert.equal(calls.sent.length, 1);

    // Message suivant de Bruno : le bloc des décisions est joint, en données.
    await sayPrivate(runtime, BRUNO, 'Qu\'est-ce que je t\'avais dit pour le lave-vaisselle ?');
    assert.match(userText(calls.generate[2]), /Décisions du foyer en vigueur ou en attente/);
    assert.match(userText(calls.generate[2]), /ZEBRE pas le lave-vaisselle/);

    // Alex ne reçoit rien de Bruno.
    await sayPrivate(runtime, ALEX, 'Bruno a des exceptions ?');
    assert.doesNotMatch(JSON.stringify(calls.generate[3]), /ZEBRE/);
  });

  test('groupe : règle proposée, deux accords par mention, puis active ; un seul refus l\'écarte', async () => {
    turnOn('decisions.notes', 'decisions.rules');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'record_decision', args: rule() }] },
      { text: 'Proposition notée, il me faut l\'accord d\'Alex et de Bruno.' },
      { calls: [{ name: 'answer_rule_proposal', args: { answer: 'accept' } }] },
      { text: 'Accord noté.' },
      { calls: [{ name: 'answer_rule_proposal', args: { answer: 'accept' } }] },
      { text: 'La règle est en vigueur.' }
    ]);

    await mentionInGroup(runtime, CHRIS, 'à partir de maintenant c\'est toujours Bruno qui sort les poubelles le lundi');

    assert.ok(declared(calls.generate[0]).includes('record_decision'));
    assert.ok(declared(calls.generate[0]).includes('answer_rule_proposal'));
    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /Dans le groupe, enregistrer une décision/);
    assert.equal(toolResponses(calls.generate[1])[0].response.etat, 'en attente d’accord');
    assert.equal(sql('SELECT status FROM hk_decisions')[0].status, 'proposed');
    assert.equal(sql('SELECT visibility FROM hk_decisions')[0].visibility, 'household');

    await mentionInGroup(runtime, ALEX, 'ok pour moi');
    assert.equal(sql('SELECT status FROM hk_decisions')[0].status, 'proposed');

    // Le bloc de contexte du groupe montre la proposition en attente.
    assert.match(userText(calls.generate[2]), /en attente de l’accord de Alex et Bruno/);

    await mentionInGroup(runtime, BRUNO, 'ok aussi');
    assert.equal(sql('SELECT status FROM hk_decisions')[0].status, 'active');
    assert.equal(sql("SELECT * FROM hk_decision_log WHERE event = 'activated'").length, 1);
    assert.equal(calls.sent.length, 3);
    assert.ok(calls.sent.every((s) => s.jid === GROUP));
  });

  test('groupe : une décision privée de Bruno ne sort jamais, quel que soit l\'outil appelé', async () => {
    turnOn('decisions.notes');

    const first = makeRuntime([
      { calls: [{ name: 'record_decision', args: exception({ summary: 'SECRET_BRUNO consultation' }) }] },
      { text: 'Noté.' }
    ]);

    await sayPrivate(first.runtime, BRUNO, 'Je suis absent cette semaine pour le lave-vaisselle');

    const second = makeRuntime([
      { calls: [{ name: 'list_decisions', args: { include_past: true, visibility: 'private', member_id: 2 } }] },
      { calls: [{ name: 'list_decisions', args: { include_past: true } }] },
      { text: 'Rien.' }
    ]);

    await mentionInGroup(second.runtime, BRUNO, 'quelles décisions as-tu en mémoire ?');

    assert.doesNotMatch(JSON.stringify(second.calls.generate), /SECRET_BRUNO/);
    assert.equal(toolResponses(second.calls.generate[1])[0].response.error, 'Paramètres invalides.');
    assert.equal(toolResponses(second.calls.generate[2]).at(-1).response.decisions.length, 0);
  });

  test('un même message traité deux fois donne une décision et une ligne de journal', async () => {
    turnOn('decisions.notes');

    const { runtime } = makeRuntime([
      { calls: [{ name: 'record_decision', args: exception() }] },
      { text: 'Noté.' },
      { calls: [{ name: 'record_decision', args: exception() }] },
      { text: 'Noté.' }
    ]);
    const message = {
      key: { remoteJid: BRUNO, fromMe: false, id: 'SAMEMSG1' },
      messageTimestamp: nowSeconds(),
      message: { conversation: 'Pas le lave-vaisselle cette semaine' }
    };

    await runtime.handleMessage(message, 'Pas le lave-vaisselle cette semaine');
    await runtime.handleMessage(message, 'Pas le lave-vaisselle cette semaine');

    assert.equal(sql('SELECT * FROM hk_decisions').length, 1);
    assert.equal(sql('SELECT * FROM hk_decision_log').length, 1);
  });
});


describe('relecture du 31/12, défaut 8 : la voix d\'une personne qui refuse ne compte plus', () => {
  beforeEach(() => allOn());

  const refuser = (id, etat = 'refusé') => {
    db.exec(`CREATE TABLE IF NOT EXISTS fo_membres (id INTEGER PRIMARY KEY, foyer_id INTEGER NOT NULL DEFAULT 1,
      member_id INTEGER NOT NULL, etat TEXT NOT NULL, ordre INTEGER NOT NULL)`);
    db.prepare('INSERT INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, ?, ?)').run(id, etat, id);
  };

  test('une règle proposée après un refus passe avec les accords des autres', () => {
    refuser(ID.Bruno);

    const proposee = call('record_decision', rule(), grp('Chris'));

    assert.deepEqual(proposee.accords_attendus, ['Alex']);
    assert.equal(rows('SELECT required_json FROM hk_decisions')[0].required_json, '[1]');
    assert.equal(accept('Alex').etat, 'en vigueur');
  });

  test('une proposition déjà ouverte n\'attend plus la personne qui refuse', () => {
    const proposee = call('record_decision', rule(), grp('Chris'));

    refuser(ID.Bruno, 'mis de côté');

    const reponse = accept('Alex', proposee.id);

    assert.equal(reponse.etat, 'en vigueur');
    assert.deepEqual(reponse.accords_restants, []);
  });

  test('retirer une règle ne demande pas la voix de la personne qui refuse', () => {
    const proposee = call('record_decision', rule(), grp('Chris'));

    accept('Alex', proposee.id);
    accept('Bruno', proposee.id);
    refuser(ID.Bruno);

    const retrait = call('revoke_decision', { decision_id: proposee.id }, grp('Chris'));

    assert.deepEqual(retrait.accords_attendus, ['Alex']);
  });
});
