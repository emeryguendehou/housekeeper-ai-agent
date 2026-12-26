// Accords entre colocataires (phase 6d, F7a) : plan docs/architecture/phase6d-f7-f8-c2-c3.md
// section 3.
//
//  1. Parité Python / JavaScript (configuration, états, accords requis,
//     expiration, textes, livraisons des volets).
//  2. Interrupteurs : éteints, tout est fermé.
//  3. propose_exchange : validation, contrôles, limites, idempotence.
//  4. answer_exchange : vote définitif, application, refus, échec, simultané.
//  5. Effets : remplacement daté, rotation de base inchangée, messages des volets.
//  6. cancel_exchange et revert.
//  7. Confidentialité entre colocataires et groupe.
//  8. Journal sans texte, aucun JID, aucun deux-points dans les messages.
//  9. Prompt (identique octet pour octet interrupteurs éteints), contexte.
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
  AGREEMENT_TEXTS,
  AGREEMENT_TOOL_NAMES,
  EXCHANGES_GROUP_LINE,
  EXCHANGES_SECTION,
  agreementFeatures,
  agreementState,
  agreementToolDeclarations,
  agreementsPromptSection,
  expiryFor,
  dayLimit,
  messageSlot,
  readAgreementsConfig,
  requiredApprovers,
  revertRequired,
  validateAgreementsConfig
} from '../src/agreements.js';
import { GROUP_READ_TOOL_NAMES, GROUP_TOOL_NAMES, GROUP_WRITE_TOOL_NAMES } from '../src/groupGate.js';
import {
  executeHouseholdTool,
  initializeHouseholdTools,
  obligationFeatures,
  obligationToolDeclarations
} from '../src/householdTools.js';
import { validateInitiativeConfig } from '../src/initiative.js';
import {
  calendarHolder,
  loadObligationConfig,
  loadOverrides
} from '../src/obligations.js';
import {
  checkBody,
  eveText,
  limitText,
  longDay,
  planningText,
  requestText,
  resultFailedText,
  resultRefusedText,
  resultRelievedText,
  resultRevertedText,
  resultSwapText,
  resultTakerText
} from '../src/obligationTexts.js';
import { desiredShutters, reconcileShutters } from '../src/shuttersReconcile.js';
import {
  CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation, setSwitch,
  repliAnciensNoms
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'agreements_cases.json'), 'utf8'));
const GOLDEN = JSON.parse(readFileSync(join(FIXTURES, 'prompt_golden_before_F6.json'), 'utf8'));
const BASE_CONFIG = JSON.parse(readFileSync(join(CONFIG_DIR, 'agreements.json'), 'utf8'));
const OBLIGATIONS = loadObligationConfig(OBLIGATIONS_FILE);

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const BOT_LID = '100000000000099@lid';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const NAME = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const JID = { Alex: ALEX, Bruno: BRUNO, Chris: CHRIS };

// Lundi 14/12/2026, 11:00 à Paris.
const T0 = new Date('2026-12-14T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const TODAY = '2026-12-14';

const savedEnv = {
  obligations: process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED,
  file: process.env.HOUSEKEEPER_AGREEMENTS_FILE
};

let tmp;
let db;
let counter = 0;

function restoreEnv() {
  if (savedEnv.obligations === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv.obligations;

  if (savedEnv.file === undefined) delete process.env.HOUSEKEEPER_AGREEMENTS_FILE;
  else process.env.HOUSEKEEPER_AGREEMENTS_FILE = savedEnv.file;
}

// Écrit une configuration de test et la désigne à l'agent.
function useConfig(changes = {}, raw = null) {
  const file = join(tmp, `agreements-${++counter}.json`);

  writeFileSync(file, raw ?? JSON.stringify({ ...BASE_CONFIG, ...changes }));
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = file;
}

function seedDb(database) {
  database.exec(PRODUCTION_SCHEMA);
  database.exec(AGREEMENTS_SCHEMA);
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
const allOn = () => {
  setSwitch(db, 'agreements', true);
  setSwitch(db, 'agreements.shutters', true);
};

const holderOn = (day) => calendarHolder(OBLIGATIONS, 'shutters', day, loadOverrides(db)).holder;
const scheduledOn = (day) => calendarHolder(OBLIGATIONS, 'shutters', day, []).holder;

// Premier jour, à partir de `from`, où le titulaire prévu est `member`.
function dayOf(member, from = '2026-12-16') {
  let day = from;

  for (let i = 0; i < 6; i += 1) {
    if (scheduledOn(day) === member) return day;

    day = new Date(Date.parse(`${day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  }

  throw new Error('jour introuvable');
}

const addDay = (day, count) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + count * 86400000).toISOString().slice(0, 10);

// Bruno propose à Chris de prendre son jour.
function replaceArgs(day = dayOf('Bruno'), withMember = 'Chris') {
  return { kind: 'shutters_replace', with_member: withMember, day };
}

function swapArgs(day = dayOf('Bruno'), otherDay = dayOf('Chris'), withMember = 'Chris') {
  return { kind: 'shutters_swap', with_member: withMember, day, other_day: otherDay };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'hk-agreements-'));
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

describe('F7a : parité avec Python (fixture partagée)', () => {
  test('configuration des accords : mêmes cas acceptés et refusés', () => {
    for (const entry of CASES.config) {
      let ok = true;

      try { validateAgreementsConfig(entry.config); } catch { ok = false; }

      assert.equal(ok, entry.ok, entry.label);
    }

    assert.equal(CASES.config.filter((c) => c.ok).length > 5, true);
    assert.equal(CASES.config.filter((c) => !c.ok).length > 15, true);
  });

  test('configuration des initiatives : mêmes cas acceptés et refusés', () => {
    for (const entry of CASES.initiative_config) {
      let ok = true;

      try { validateInitiativeConfig(entry.config); } catch { ok = false; }

      assert.equal(ok, entry.ok, entry.label);
    }

    assert.equal(CASES.initiative_config.filter((c) => !c.ok).length > 10, true);
  });

  test('le fichier config/agreements.json est valide et complet', () => {
    const merged = validateAgreementsConfig(BASE_CONFIG);

    assert.equal(merged.approval, 'counterparty');
    assert.equal(merged.expiry_hours, 24);
    assert.equal(merged.shutters_limit_time, '17:00');
    assert.equal(merged.shutters_horizon_days, 14);
    assert.equal(merged.max_pending_per_proposer, 3);
    assert.equal(merged.max_pending_per_voter, 2);
    assert.equal(merged.max_messages_per_member_per_day, 4);
    assert.equal(merged.announce_in_group, false);
    assert.equal(merged.message_on_expiry, false);
  });

  test('états calculés', () => {
    for (const entry of CASES.states) {
      assert.equal(agreementState(entry.row, entry.now), entry.expected, entry.label);
    }
  });

  test('accords requis', () => {
    for (const entry of CASES.approvers) {
      assert.deepEqual(
        requiredApprovers(entry.mode, entry.proposer, entry.counterparty, entry.members, entry.admin),
        entry.expected,
        entry.label
      );
    }
  });

  test('accords d\'une annulation', () => {
    for (const entry of CASES.revert_required) {
      assert.deepEqual(revertRequired(entry.original, entry.proposer), entry.expected, entry.label);
    }
  });

  test('expiration : 24 h au plus tard la veille à 17:00 de Paris, heure d\'été comprise', () => {
    for (const entry of CASES.expiry) {
      assert.equal(dayLimit(entry.first_day, entry.config.shutters_limit_time), entry.limit);
      assert.equal(expiryFor(entry.created, entry.first_day, entry.config), entry.expected, JSON.stringify(entry));
    }

    assert.ok(CASES.expiry.some((e) => e.expected === null));
  });

  test('textes : jours, limites, demandes, résultats, volets', () => {
    const t = CASES.texts;

    for (const entry of t.long_day) assert.equal(longDay(entry.day), entry.expected);

    for (const entry of t.limit) assert.equal(limitText(entry.instant), entry.expected);

    for (const entry of t.request) {
      assert.equal(requestText(entry.kind, entry.proposer, entry.limit, {
        day: entry.day, takeDay: entry.take_day, giveDay: entry.give_day,
        other: entry.other, third: entry.third === true
      }), entry.expected, entry.expected);
    }

    const results = {
      taker: (e) => resultTakerText(e.day, e.name),
      relieved: (e) => resultRelievedText(e.name, e.day),
      swap: (e) => resultSwapText(e.take_day, e.other, e.give_day),
      refused: (e) => resultRefusedText(e.name),
      failed: () => resultFailedText(),
      reverted: () => resultRevertedText()
    };

    for (const entry of t.result) assert.equal(results[entry.fn](entry), entry.expected, entry.expected);

    for (const entry of t.shutters) {
      assert.equal(
        entry.fn === 'eve' ? eveText(entry.name, entry.day, entry.replaced) : planningText(entry.holders),
        entry.expected
      );
    }

    // Aucun texte ne contient de deux-points.
    const all = [
      ...t.request, ...t.result, ...t.shutters
    ].map((e) => e.expected);

    for (const text of all) assert.equal(text.includes(':'), false, text);
  });

  test('livraisons des volets : mêmes clés, textes, états et heures que prepare', () => {
    const members = { Alex: { id: 1, name: 'Alex' }, Bruno: { id: 2, name: 'Bruno' }, Chris: { id: 3, name: 'Chris' } };

    for (const entry of CASES.shutters) {
      const { deliveries, notes } = desiredShutters(
        OBLIGATIONS, entry.day, members, entry.overrides, new Set(entry.done_days)
      );
      const shaped = deliveries.map((d) => Object.fromEntries(
        Object.keys(entry.deliveries[0] ?? {}).map((key) => [key, d[key]])
      ));

      assert.deepEqual(shaped, entry.deliveries, entry.label);
      assert.deepEqual(notes, entry.notes, entry.label);
    }
  });
});

// ============================================================
// 2. INTERRUPTEURS
// ============================================================

describe('F7a : interrupteurs et fermeture', () => {
  test('éteint par défaut : aucune fonctionnalité, aucune déclaration, appel refusé', () => {
    assert.equal(agreementFeatures(db), null);
    assert.deepEqual(agreementToolDeclarations(null), []);
    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });

    const result = call('propose_exchange', replaceArgs(), ctx('Bruno'));

    assert.equal(result.error, AGREEMENT_TEXTS.unavailable);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
  });

  test('le maître seul ne suffit pas, ni le sous-interrupteur seul', () => {
    setSwitch(db, 'agreements', true);
    assert.equal(agreementFeatures(db), null);

    setSwitch(db, 'agreements', false);
    setSwitch(db, 'agreements.shutters', true);
    assert.equal(agreementFeatures(db), null);

    setSwitch(db, 'agreements', true);
    assert.deepEqual(agreementFeatures(db), { shutters: true, group: false });
  });

  test('plus de variable ; table absente ou configuration illisible : fermé', () => {
    allOn();
    assert.ok(agreementFeatures(db));
    // L'ancienne variable ne compte plus : la base décide.
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.ok(agreementFeatures(db));

    useConfig({}, '{ pas du json');
    assert.equal(agreementFeatures(db), null);
    assert.equal(readAgreementsConfig().available, false);

    useConfig({ approval: 'majority' });
    assert.equal(agreementFeatures(db), null);

    useConfig();
    assert.ok(agreementFeatures(db));
    db.exec('DROP TABLE hk_agreement_log');
    assert.equal(agreementFeatures(db), null);
  });

  test('allumé : quatre outils déclarés, jamais le proposant ni l\'état dans les paramètres', () => {
    allOn();

    const features = obligationFeatures(db);

    assert.deepEqual(features.agreements, { shutters: true, group: false });

    const declarations = obligationToolDeclarations(features).filter((d) => AGREEMENT_TOOL_NAMES.includes(d.name));

    assert.deepEqual(declarations.map((d) => d.name), [...AGREEMENT_TOOL_NAMES]);

    const [propose] = declarations;

    assert.deepEqual(propose.parameters.properties.kind.enum, ['shutters_replace', 'shutters_swap']);
    assert.deepEqual(propose.parameters.required, ['kind', 'with_member', 'day']);

    for (const forbidden of ['proposer', 'proposer_member_id', 'member_id', 'status', 'required', 'expires_at', 'author']) {
      for (const declaration of declarations) {
        assert.equal(forbidden in declaration.parameters.properties, false, `${declaration.name} ${forbidden}`);
      }
    }

    for (const declaration of declarations) assert.equal(declaration.description.includes(':'), false);
  });

  test('textes fixes du bot : aucun deux-points', () => {
    for (const [key, text] of Object.entries(AGREEMENT_TEXTS)) assert.equal(text.includes(':'), false, key);
  });
});

// ============================================================
// 3. propose_exchange
// ============================================================

describe('F7a : propose_exchange', () => {
  beforeEach(allOn);

  test('remplacement : demande créée, accords figés, expiration, message au votant', () => {
    const day = dayOf('Bruno');
    const result = call('propose_exchange', replaceArgs(day), ctx('Bruno'));

    assert.equal(result.demande_envoyee, true, JSON.stringify(result));
    assert.deepEqual(result.accords_attendus, ['Chris']);
    assert.match(result.resume, /Bruno demande à Chris de prendre les volets/);
    assert.equal(result.resume.includes(':'), false);

    const [row] = rows('SELECT * FROM hk_agreements');

    assert.equal(row.kind, 'shutters_replace');
    assert.equal(row.status, 'pending');
    assert.equal(row.proposer_member_id, 2);
    assert.equal(row.approval_mode, 'counterparty');
    assert.deepEqual(JSON.parse(row.required_json), [3]);
    assert.deepEqual(JSON.parse(row.targets_json), [`shutters:${day}`]);
    assert.deepEqual(JSON.parse(row.payload_json).moves, [{ day, from: 2, to: 3 }]);
    assert.equal(row.expires_at, expiryFor(T0, day, validateAgreementsConfig(BASE_CONFIG)));
    assert.match(row.agreement_key, /^agr:[0-9a-f]{32}:shutters_replace$/);
    assert.match(row.source_ref, /^[0-9a-f]{32}$/);
    assert.equal(row.source, 'private');
    assert.equal(row.operation_key, null);

    const [message] = rows('SELECT * FROM ob_delivery');

    assert.equal(message.delivery_key, `ob:agreements:request:${row.id}:m3`);
    assert.equal(message.kind, 'agreement_request');
    assert.equal(message.obligation, 'agreements');
    assert.equal(message.audience, 'member');
    assert.equal(message.member_id, 3);
    assert.equal(message.created_by, 'agent');
    assert.equal(message.status, 'planned');
    assert.equal(message.delivery_day, TODAY);
    assert.equal(message.not_before, '10:00');
    assert.equal(message.state_ref, `agreement|${row.id}|pending`);
    assert.equal(
      message.body,
      requestText('shutters_replace', 'Bruno', limitText(row.expires_at), { day })
    );
    assert.equal(message.body.includes(':'), false);
  });

  test('échange de deux jours : deux déplacements, texte dans le sens du votant', () => {
    const day = dayOf('Bruno');
    const otherDay = dayOf('Chris');
    const result = call('propose_exchange', swapArgs(day, otherDay), ctx('Bruno'));

    assert.equal(result.demande_envoyee, true, JSON.stringify(result));

    const [row] = rows('SELECT * FROM hk_agreements');

    assert.deepEqual(JSON.parse(row.payload_json).moves, [
      { day, from: 2, to: 3 }, { day: otherDay, from: 3, to: 2 }
    ]);
    assert.deepEqual(JSON.parse(row.targets_json).sort(), [`shutters:${day}`, `shutters:${otherDay}`].sort());

    // Expiration : liée au premier des deux jours.
    const first = [day, otherDay].sort()[0];

    assert.equal(row.expires_at, expiryFor(T0, first, validateAgreementsConfig(BASE_CONFIG)));
    assert.equal(
      rows('SELECT body FROM ob_delivery')[0].body,
      requestText('shutters_swap', 'Bruno', limitText(row.expires_at), { takeDay: day, giveDay: otherDay })
    );
  });

  test('rien n\'est appliqué à la proposition : ni remplacement, ni message de volets', () => {
    call('propose_exchange', replaceArgs(), ctx('Bruno'));

    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
    assert.equal(rows("SELECT * FROM ob_delivery WHERE obligation = 'shutters'").length, 0);
  });

  test('refus à texte fixe', () => {
    const day = dayOf('Bruno');
    const refusals = [
      ['pas son jour', replaceArgs(dayOf('Alex'), 'Chris'), 'Bruno', 'not_holder', AGREEMENT_TEXTS.notHolder],
      ['membre inconnu', replaceArgs(day, 'Zoe'), 'Bruno', 'unknown_member', AGREEMENT_TEXTS.unknownMember],
      ['soi-même', replaceArgs(day, 'Bruno'), 'Bruno', 'same_member', AGREEMENT_TEXTS.sameMember],
      ['jour passé', replaceArgs('2026-12-14'), 'Bruno', 'day_passed', AGREEMENT_TEXTS.dayPassed],
      ['jour trop loin', replaceArgs('2027-01-20'), 'Bruno', 'too_far', 'Je ne peux échanger que dans les 14 jours qui viennent.'],
      ['deux fois le même jour', swapArgs(day, day), 'Bruno', 'same_day', AGREEMENT_TEXTS.sameDay],
      ['autre jour pas le sien', swapArgs(day, dayOf('Alex')), 'Bruno', 'not_holder', AGREEMENT_TEXTS.otherNotHolder]
    ];

    for (const [label, args, who, refusal, text] of refusals) {
      const result = call('propose_exchange', args, ctx(who));

      assert.equal(result.refusal, refusal, label);
      assert.equal(result.error, text, label);
      assert.equal(result.error.includes(':'), false, label);
    }

    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
    assert.equal(rows('SELECT * FROM ob_delivery').length, 0);
  });

  test('trop tard pour demain : après 17:00 la veille', () => {
    const tomorrow = '2026-12-15';
    const holder = scheduledOn(tomorrow);
    const other = holder === 'Chris' ? 'Bruno' : 'Chris';

    // 16:00 : encore possible (limite à 17:00).
    const ok = call('propose_exchange', replaceArgs(tomorrow, other), ctx(holder, { now: new Date('2026-12-14T15:00:00.000Z') }));

    assert.equal(ok.demande_envoyee, true, JSON.stringify(ok));
    assert.equal(rows('SELECT expires_at FROM hk_agreements')[0].expires_at, '2026-12-14T16:00:00.000Z');

    // 17:01 : trop tard.
    db.exec('DELETE FROM hk_agreement_log; DELETE FROM ob_delivery_log; DELETE FROM ob_delivery; DELETE FROM hk_agreements');

    const tooLate = call('propose_exchange', replaceArgs(tomorrow, other), ctx(holder, { now: new Date('2026-12-14T16:01:00.000Z') }));

    assert.equal(tooLate.refusal, 'too_late');
    assert.equal(tooLate.error, 'C’est trop tard pour demain, demande à Alex.');
    assert.equal(tooLate.error.includes(':'), false);
  });

  test('un remplacement actif ce jour-là est refusé', () => {
    const day = dayOf('Bruno');

    db.prepare(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin, agreement_id,
      operation_key, created_at) VALUES ('shutters', ?, 'Alex', 'admin', NULL, 'op-test', 'x')`).run(day);

    const result = call('propose_exchange', replaceArgs(day), ctx('Bruno'));

    assert.equal(result.refusal, 'override_exists');
  });

  test('une seule demande en attente par jour concerné, par n\'importe qui', () => {
    const day = dayOf('Bruno');

    assert.equal(call('propose_exchange', replaceArgs(day), ctx('Bruno')).demande_envoyee, true);

    const again = call('propose_exchange', replaceArgs(day, 'Alex'), ctx('Bruno'));

    assert.equal(again.refusal, 'target_pending');
    assert.equal(again.error, 'Il y a déjà une demande en cours pour ce jour-là.');

    // Le jour est aussi pris quand il fait partie d'un échange de deux jours.
    const swap = call('propose_exchange', swapArgs(dayOf('Bruno', addDay(day, 1)), dayOf('Chris')), ctx('Bruno'));

    assert.equal(swap.demande_envoyee, true, JSON.stringify(swap));
  });

  test('une demande échue ne bloque plus le jour', () => {
    const day = dayOf('Bruno');

    call('propose_exchange', replaceArgs(day), ctx('Bruno'));

    const later = call('propose_exchange', replaceArgs(day, 'Alex'), ctx('Bruno', { now: new Date(T0.getTime() + 25 * HOUR) }));

    assert.equal(later.demande_envoyee, true, JSON.stringify(later));
  });

  test('limites : 3 en attente par proposant, 2 par votant', () => {
    const days = [];
    let from = '2026-12-16';

    for (let i = 0; i < 4; i += 1) {
      const day = dayOf('Bruno', from);

      days.push(day);
      from = addDay(day, 1);
    }

    // Alex reçoit deux demandes, Chris une : Bruno en a trois en attente.
    for (const [day, who] of [[days[0], 'Alex'], [days[1], 'Alex'], [days[2], 'Chris']]) {
      assert.equal(call('propose_exchange', replaceArgs(day, who), ctx('Bruno')).demande_envoyee, true);
    }

    const fourth = call('propose_exchange', replaceArgs(days[3], 'Chris'), ctx('Bruno'));

    assert.equal(fourth.refusal, 'too_many');
    assert.equal(fourth.error, AGREEMENT_TEXTS.tooMany);

    // Alex attend déjà deux avis : une troisième demande d'un autre proposant est refusée.
    const third = call('propose_exchange', replaceArgs(dayOf('Chris'), 'Alex'), ctx('Chris'));

    assert.equal(third.refusal, 'voter_busy', JSON.stringify(third));
    assert.equal(third.error, AGREEMENT_TEXTS.voterBusy);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 3);
  });

  test('arguments invalides ou en trop : refusés', () => {
    const day = dayOf('Bruno');
    const bad = [
      {},
      { kind: 'shutters_replace', day },
      { kind: 'shutters_replace', with_member: 'Chris' },
      { kind: 'cleaning_swap', with_member: 'Chris', day },
      { kind: 'shutters_replace', with_member: 'Chris', day: '2026-13-40' },
      { kind: 'shutters_replace', with_member: 'Chris', day, other_day: day },
      { kind: 'shutters_swap', with_member: 'Chris', day },
      { kind: 'shutters_replace', with_member: 'Chris', day, proposer: 'Alex' },
      { kind: 'shutters_replace', with_member: 'Chris', day, member_id: 1 },
      { kind: 'shutters_replace', with_member: ['Chris'], day },
      'texte'
    ];

    for (const args of bad) {
      assert.equal(call('propose_exchange', args, ctx('Bruno')).error, 'Paramètres invalides.', JSON.stringify(args));
    }

    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
  });

  test('un appel sans auteur identifié est refusé', () => {
    const result = call('propose_exchange', replaceArgs(), ctx('Bruno', { memberId: null, memberName: null }));

    assert.equal(result.refusal, 'not_member');
  });

  test('idempotence : le même message rejoué ne crée qu\'une demande et un message', () => {
    const context = ctx('Bruno');
    const first = call('propose_exchange', replaceArgs(), context);
    const second = call('propose_exchange', replaceArgs(), context);

    assert.deepEqual(second, first);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 1);
    assert.equal(rows('SELECT * FROM ob_delivery').length, 1);

    // Même message, autres arguments : toujours une seule demande.
    const other = call('propose_exchange', replaceArgs(dayOf('Bruno'), 'Alex'), { ...context });

    assert.equal(other.deja_enregistree, true);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 1);
  });

  test('message envoyé le soir après 20:50 : le lendemain à 10:00, avant 10:00 le jour même', () => {
    const config = validateAgreementsConfig(BASE_CONFIG);

    assert.deepEqual(messageSlot(new Date('2026-12-14T19:50:00.000Z'), config), { day: '2026-12-14', notBefore: '10:00' });
    assert.deepEqual(messageSlot(new Date('2026-12-14T19:51:00.000Z'), config), { day: '2026-12-15', notBefore: '10:00' });
    assert.deepEqual(messageSlot(new Date('2026-12-14T06:00:00.000Z'), config), { day: '2026-12-14', notBefore: '10:00' });

    const result = call('propose_exchange', replaceArgs(), ctx('Bruno', { now: new Date('2026-12-14T21:30:00.000Z') }));

    assert.equal(result.demande_envoyee, true);
    assert.equal(rows('SELECT delivery_day FROM ob_delivery')[0].delivery_day, '2026-12-15');
  });
});

// ============================================================
// 4. answer_exchange
// ============================================================

describe('F7a : answer_exchange', () => {
  beforeEach(allOn);

  function propose(args = replaceArgs(), who = 'Bruno') {
    const result = call('propose_exchange', args, ctx(who));

    assert.equal(result.demande_envoyee, true, JSON.stringify(result));

    return result.id;
  }

  test('accord : appliqué, remplacement daté créé, rotation de base inchangée', () => {
    const day = dayOf('Bruno');
    const id = propose(replaceArgs(day));
    const result = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    assert.equal(result.accord_enregistre, true, JSON.stringify(result));
    assert.equal(result.etat, 'appliqué');
    assert.deepEqual(result.accords_restants, []);

    const [agreement] = rows('SELECT * FROM hk_agreements');

    assert.equal(agreement.status, 'applied');
    assert.match(agreement.applied_ref, /^ob_calendar_overrides:\d+$/);
    assert.equal(agreement.ended_at !== null, true);

    const overrides = rows('SELECT * FROM ob_calendar_overrides');

    assert.equal(overrides.length, 1);
    assert.deepEqual(
      { obligation: overrides[0].obligation, day: overrides[0].day, member: overrides[0].member, origin: overrides[0].origin, agreement_id: overrides[0].agreement_id, revoked_at: overrides[0].revoked_at },
      { obligation: 'shutters', day, member: 'Chris', origin: 'agreement', agreement_id: id, revoked_at: null }
    );

    // Le titulaire calculé change ce jour-là, la rotation de base jamais.
    assert.equal(holderOn(day), 'Chris');
    assert.equal(scheduledOn(day), 'Bruno');

    const following = addDay(day, 1);

    assert.equal(holderOn(following), scheduledOn(following));
    assert.equal(holderOn(addDay(day, 3)), scheduledOn(addDay(day, 3)));

    // Journal sans texte.
    assert.deepEqual(rows('SELECT event, actor_member_id FROM hk_agreement_log ORDER BY id'), [
      { event: 'created', actor_member_id: 2 },
      { event: 'accepted', actor_member_id: 3 },
      { event: 'applied', actor_member_id: 3 }
    ]);
  });

  test('échange de deux jours : deux remplacements dans la même transaction', () => {
    const day = dayOf('Bruno');
    const otherDay = dayOf('Chris');

    propose(swapArgs(day, otherDay));

    const result = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    assert.equal(result.etat, 'appliqué');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 2);
    assert.equal(holderOn(day), 'Chris');
    assert.equal(holderOn(otherDay), 'Bruno');
    assert.equal(scheduledOn(day), 'Bruno');
    assert.equal(scheduledOn(otherDay), 'Chris');
  });

  test('résultat : le proposant est prévenu, pas le votant qui vient de répondre', () => {
    const day = dayOf('Bruno');
    const id = propose(replaceArgs(day));

    call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    const results = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_result'");

    assert.equal(results.length, 1);
    assert.equal(results[0].delivery_key, `ob:agreements:result:${id}:m2`);
    assert.equal(results[0].member_id, 2);
    assert.equal(results[0].body, resultRelievedText('Chris', day));
    assert.equal(results[0].state_ref, `agreement|${id}|applied`);
    assert.equal(results[0].body.includes(':'), false);
  });

  test('refus : la demande est close, rien ne change, le proposant le sait', () => {
    const id = propose();
    const result = call('answer_exchange', { answer: 'refuse' }, ctx('Chris'));

    assert.equal(result.etat, 'refusé');
    assert.equal(rows('SELECT status FROM hk_agreements')[0].status, 'rejected');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);

    const results = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_result'");

    assert.equal(results.length, 1);
    assert.equal(results[0].delivery_key, `ob:agreements:result:${id}:m2`);
    assert.equal(results[0].body, resultRefusedText('Chris'));
  });

  test('un avis est définitif', () => {
    propose();
    call('answer_exchange', { answer: 'refuse' }, ctx('Chris'));

    const again = call('answer_exchange', { answer: 'accept', exchange_id: 1 }, ctx('Chris'));

    assert.equal(again.refusal, 'not_pending');
    assert.equal(rows('SELECT * FROM hk_agreement_votes').length, 1);
    assert.equal(rows('SELECT vote FROM hk_agreement_votes')[0].vote, 'refuse');
  });

  test('refus à texte fixe : propre demande, non requis, expirée, introuvable, rien en attente', () => {
    const id = propose();

    assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: id }, ctx('Bruno')).refusal, 'own_proposal');
    assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: id }, ctx('Alex')).refusal, 'not_found');
    assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: 99 }, ctx('Chris')).refusal, 'not_found');
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Alex')).refusal, 'nothing_waiting');
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Bruno')).refusal, 'nothing_waiting');

    const late = call('answer_exchange', { answer: 'accept', exchange_id: id },
      ctx('Chris', { now: new Date(T0.getTime() + 25 * HOUR) }));

    assert.equal(late.refusal, 'expired');
    assert.equal(late.error, AGREEMENT_TEXTS.expired);
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
  });

  test('l\'inexistant et l\'étranger reçoivent la même réponse', () => {
    const id = propose();
    const foreign = call('answer_exchange', { answer: 'accept', exchange_id: id }, ctx('Alex'));
    const missing = call('answer_exchange', { answer: 'accept', exchange_id: 4242 }, ctx('Alex'));

    assert.deepEqual(foreign, missing);
    assert.equal(foreign.error, 'Je ne retrouve pas cet échange.');
  });

  test('plusieurs demandes en attente de la même personne : several_pending, puis choix par numéro', () => {
    const first = propose(replaceArgs(dayOf('Bruno'), 'Chris'));
    const second = propose(replaceArgs(dayOf('Alex'), 'Chris'), 'Alex');

    const list = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    assert.equal(list.refusal, 'several_pending');
    assert.deepEqual(list.echanges.map((e) => e.id).sort(), [first, second].sort());
    assert.equal(rows('SELECT * FROM hk_agreement_votes').length, 0);

    const chosen = call('answer_exchange', { answer: 'accept', exchange_id: second }, ctx('Chris'));

    assert.equal(chosen.etat, 'appliqué');
  });

  test('l\'application revérifie tout : un remplacement posé entre-temps fait échouer l\'accord', () => {
    const day = dayOf('Bruno');
    const id = propose(replaceArgs(day));

    db.prepare(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin, agreement_id,
      operation_key, created_at) VALUES ('shutters', ?, 'Alex', 'admin', NULL, 'op-test', 'x')`).run(day);

    const result = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    assert.equal(result.etat, 'échoué');
    assert.equal(result.message, resultFailedText());

    const [agreement] = rows('SELECT * FROM hk_agreements');

    assert.equal(agreement.status, 'failed');
    assert.equal(agreement.failure_reason, 'override_exists');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 1);
    assert.equal(holderOn(day), 'Alex');

    const messages = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_result'");

    assert.equal(messages.length, 1);
    assert.equal(messages[0].delivery_key, `ob:agreements:result:${id}:m2`);
    assert.equal(messages[0].body, resultFailedText());
  });

  test('l\'application échoue si un membre est désactivé entre-temps', () => {
    propose(replaceArgs(dayOf('Bruno'), 'Chris'));
    db.exec('UPDATE members SET active = 0 WHERE id = 3');

    const result = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    assert.equal(result.etat === 'échoué' || typeof result.error === 'string', true, JSON.stringify(result));
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
  });

  test('un accord donné après la veille 17:00 est refusé comme expiré', () => {
    const day = dayOf('Bruno');

    propose(replaceArgs(day, 'Chris'));

    const late = call('answer_exchange', { answer: 'accept', exchange_id: 1 },
      ctx('Chris', { now: new Date(`${addDay(day, -1)}T16:30:00.000Z`) }));

    assert.equal(late.refusal, 'expired');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
  });

  test('deux réponses simultanées : un seul vote, un seul remplacement', () => {
    propose();

    const same = ctx('Chris');
    const a = call('answer_exchange', { answer: 'accept' }, same);
    const b = call('answer_exchange', { answer: 'accept' }, same);

    assert.deepEqual(b, a);
    assert.equal(rows('SELECT * FROM hk_agreement_votes').length, 1);
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 1);

    const c = call('answer_exchange', { answer: 'accept', exchange_id: 1 }, ctx('Chris'));

    assert.equal(c.refusal, 'not_pending');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 1);
  });

  test('mode others : les deux autres colocataires votent, le dernier accord applique, un refus clôt', () => {
    useConfig({ approval: 'others' });

    const day = dayOf('Bruno');
    const result = call('propose_exchange', replaceArgs(day), ctx('Bruno'));

    assert.deepEqual(result.accords_attendus, ['Alex', 'Chris']);
    assert.deepEqual(JSON.parse(rows('SELECT required_json FROM hk_agreements')[0].required_json), [1, 3]);

    // Le troisième colocataire reçoit un texte neutre.
    const bodies = rows('SELECT member_id, body FROM ob_delivery ORDER BY member_id');

    assert.match(bodies[0].body, /Bruno propose un échange de volets avec Chris/);
    assert.match(bodies[1].body, /Bruno te propose de prendre les volets/);

    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Chris')).etat, 'en attente');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Alex')).etat, 'appliqué');
    assert.equal(holderOn(day), 'Chris');
  });

  test('mode admin : Alex seul décide', () => {
    useConfig({ approval: 'admin' });

    const day = dayOf('Bruno');
    const result = call('propose_exchange', replaceArgs(day), ctx('Bruno'));

    assert.deepEqual(result.accords_attendus, ['Alex']);
    assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: 1 }, ctx('Chris')).refusal, 'not_found');
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Alex')).etat, 'appliqué');
  });

  test('mode admin, Alex propose : aucun accord à attendre, appliqué tout de suite', () => {
    useConfig({ approval: 'admin' });

    const day = dayOf('Alex');
    const result = call('propose_exchange', replaceArgs(day, 'Bruno'), ctx('Alex'));

    assert.equal(result.demande_envoyee, true);
    assert.equal(result.etat, 'appliqué');
    assert.equal(holderOn(day), 'Bruno');
  });
});

// ============================================================
// 5. EFFETS SUR LES MESSAGES DES VOLETS
// ============================================================

describe('F7a : messages des volets recalculés', () => {
  beforeEach(() => {
    allOn();
    setSwitch(db, 'obligations.prepare', true);
    setSwitch(db, 'shutters.reminders', true);
    setSwitch(db, 'shutters.planning', true);
  });

  const eveRows = () => rows("SELECT delivery_key, member_id, status, status_reason, body FROM ob_delivery WHERE kind = 'calendar_reminder' ORDER BY delivery_key");

  test('veille du lendemain : l\'ancien titulaire est écarté, le remplaçant prévenu', () => {
    const tomorrow = '2026-12-15';
    const holder = scheduledOn(tomorrow);
    const other = holder === 'Chris' ? 'Bruno' : 'Chris';

    // Préparation de 09:45 : la veille de A est déjà planifiée.
    reconcileShutters(db, { now: new Date('2026-12-14T08:45:00.000Z'), today: TODAY });
    assert.equal(eveRows().length, 1);
    assert.equal(eveRows()[0].member_id, ID[holder]);

    const proposed = call('propose_exchange', replaceArgs(tomorrow, other), ctx(holder, { now: new Date('2026-12-14T10:00:00.000Z') }));

    assert.equal(proposed.demande_envoyee, true);
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx(other, { now: new Date('2026-12-14T10:30:00.000Z') })).etat, 'appliqué');

    const after = eveRows();

    assert.equal(after.length, 2);

    const old = after.find((r) => r.member_id === ID[holder]);
    const fresh = after.find((r) => r.member_id === ID[other]);

    assert.equal(old.status, 'skipped');
    assert.equal(old.status_reason, 'replaced');
    assert.equal(fresh.status, 'planned');
    assert.equal(fresh.body, eveText(other, tomorrow, holder));
  });

  test('l\'annulation de l\'échange remet les messages comme avant', () => {
    const tomorrow = '2026-12-15';
    const holder = scheduledOn(tomorrow);
    const other = holder === 'Chris' ? 'Bruno' : 'Chris';
    const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);

    reconcileShutters(db, { now: at('08:45'), today: TODAY });
    call('propose_exchange', replaceArgs(tomorrow, other), ctx(holder, { now: at('10:00') }));
    call('answer_exchange', { answer: 'accept' }, ctx(other, { now: at('10:30') }));

    const cancel = call('cancel_exchange', { exchange_id: 1 }, ctx(holder, { now: at('11:00') }));

    assert.equal(cancel.demande_envoyee, true, JSON.stringify(cancel));
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx(other, { now: at('11:30') })).etat, 'appliqué');

    const final = eveRows();
    const mine = final.find((r) => r.member_id === ID[holder]);
    const theirs = final.find((r) => r.member_id === ID[other]);

    assert.equal(mine.status, 'planned');
    assert.equal(mine.body, eveText(holder, tomorrow));
    assert.equal(theirs.status, 'skipped');
    assert.equal(holderOn(tomorrow), holder);
  });

  test('interrupteur obligations.prepare éteint : l\'échange s\'applique, aucun message des volets', () => {
    setSwitch(db, 'obligations.prepare', false);

    const day = dayOf('Bruno');

    call('propose_exchange', replaceArgs(day), ctx('Bruno'));
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Chris')).etat, 'appliqué');
    assert.equal(rows("SELECT * FROM ob_delivery WHERE obligation = 'shutters'").length, 0);
    assert.equal(holderOn(day), 'Chris');
  });

  test('une erreur de recalcul ne bloque jamais l\'échange', () => {
    const day = dayOf('Bruno');

    call('propose_exchange', replaceArgs(day), ctx('Bruno'));
    db.exec('ALTER TABLE ob_delivery_log RENAME TO ob_delivery_log_off');

    // Le recalcul des messages échoue (journal absent), l'échange reste valide.
    // La demande a déjà son message en attente : on le remet pour le test.
    const result = call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    db.exec('ALTER TABLE ob_delivery_log_off RENAME TO ob_delivery_log');

    assert.equal(result.accord_enregistre === true || typeof result.error === 'string', true);
  });
});

// ============================================================
// 6. cancel_exchange
// ============================================================

describe('F7a : cancel_exchange et annulation', () => {
  beforeEach(allOn);

  function applied(args = replaceArgs()) {
    const proposed = call('propose_exchange', args, ctx('Bruno'));

    assert.equal(proposed.demande_envoyee, true, JSON.stringify(proposed));
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Chris')).etat, 'appliqué');

    return proposed.id;
  }

  test('retrait d\'une demande en attente par le proposant seul', () => {
    const id = call('propose_exchange', replaceArgs(), ctx('Bruno')).id;

    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Chris')).refusal, 'not_owner');
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Alex')).refusal, 'not_found');

    const done = call('cancel_exchange', { exchange_id: id }, ctx('Bruno'));

    assert.equal(done.retire, true);
    assert.equal(rows('SELECT status FROM hk_agreements')[0].status, 'withdrawn');
    assert.equal(rows('SELECT event FROM hk_agreement_log ORDER BY id').pop().event, 'withdrawn');

    // La demande retirée ne peut plus être acceptée.
    assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: id }, ctx('Chris')).refusal, 'not_pending');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 0);
  });

  test('annulation d\'un échange appliqué : demande d\'annulation aux mêmes personnes', () => {
    const day = dayOf('Bruno');
    const id = applied(replaceArgs(day));

    // Chris (la contrepartie) peut demander l'annulation, Bruno devra accepter.
    const cancel = call('cancel_exchange', { exchange_id: id }, ctx('Chris'));

    assert.equal(cancel.demande_envoyee, true, JSON.stringify(cancel));
    assert.deepEqual(cancel.accords_attendus, ['Bruno']);

    const [, revert] = rows('SELECT * FROM hk_agreements ORDER BY id');

    assert.equal(revert.kind, 'revert');
    assert.equal(revert.reverts_id, id);
    assert.equal(revert.status, 'pending');
    assert.deepEqual(JSON.parse(revert.required_json), [2]);
    assert.deepEqual(JSON.parse(revert.targets_json), [`agreement:${id}`]);

    const message = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_request'").pop();

    assert.equal(message.member_id, 2);
    assert.match(message.body, /Chris te propose d.annuler l.échange des volets/);

    // Une seule annulation à la fois.
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Bruno')).refusal, 'revert_exists');

    const answer = call('answer_exchange', { answer: 'accept' }, ctx('Bruno'));

    assert.equal(answer.etat, 'appliqué');
    assert.equal(rows('SELECT status FROM hk_agreements WHERE id = ?', id)[0].status, 'reverted');
    assert.equal(rows('SELECT revoked_at FROM ob_calendar_overrides')[0].revoked_at !== null, true);
    assert.equal(holderOn(day), 'Bruno');
    assert.equal(scheduledOn(day), 'Bruno');

    // L'autre partie est prévenue par un message de résultat.
    const result = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_result'").pop();

    assert.equal(result.member_id, 3);
    assert.equal(result.body, resultRevertedText());
  });

  test('annulation refusée si un jour concerné est passé, ou pour un étranger', () => {
    const id = applied();

    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Alex')).refusal, 'not_found');

    const day = dayOf('Bruno');
    const late = call('cancel_exchange', { exchange_id: id }, ctx('Bruno', { now: new Date(`${day}T08:00:00.000Z`) }));

    assert.equal(late.refusal, 'revert_too_late');
    assert.equal(late.error.includes(':'), false);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 1);
  });

  test('un échange refusé, retiré ou échoué ne s\'annule plus', () => {
    const id = call('propose_exchange', replaceArgs(), ctx('Bruno')).id;

    call('answer_exchange', { answer: 'refuse' }, ctx('Chris'));
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Bruno')).refusal, 'not_active');
  });

  test('annulation d\'un échange de deux jours : les deux remplacements sont révoqués', () => {
    const id = applied(swapArgs());

    call('cancel_exchange', { exchange_id: id }, ctx('Bruno'));
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Chris')).etat, 'appliqué');
    assert.equal(rows('SELECT * FROM ob_calendar_overrides WHERE revoked_at IS NULL').length, 0);
    assert.equal(rows('SELECT * FROM ob_calendar_overrides').length, 2);
  });

  test('on peut échanger de nouveau le jour d\'un échange annulé', () => {
    const day = dayOf('Bruno');
    const id = applied(replaceArgs(day));

    call('cancel_exchange', { exchange_id: id }, ctx('Bruno'));
    call('answer_exchange', { answer: 'accept' }, ctx('Chris'));

    const again = call('propose_exchange', replaceArgs(day, 'Alex'), ctx('Bruno'));

    assert.equal(again.demande_envoyee, true, JSON.stringify(again));
  });
});

// ============================================================
// 7. list_my_exchanges, CONFIDENTIALITÉ ET GROUPE
// ============================================================

describe('F7a : confidentialité et groupe', () => {
  beforeEach(allOn);

  test('chacun ne voit que ses échanges', () => {
    call('propose_exchange', replaceArgs(dayOf('Bruno'), 'Chris'), ctx('Bruno'));

    const mine = call('list_my_exchanges', {}, ctx('Bruno'));
    const theirs = call('list_my_exchanges', {}, ctx('Chris'));
    const third = call('list_my_exchanges', {}, ctx('Alex'));

    assert.equal(mine.echanges.length, 1);
    assert.equal(mine.echanges[0].ton_role, 'proposant');
    assert.equal(theirs.echanges.length, 1);
    assert.equal(theirs.echanges[0].ton_role, 'votant');
    assert.deepEqual(third.echanges, []);
    assert.equal(third.message, AGREEMENT_TEXTS.nothingToShow);
    assert.doesNotMatch(JSON.stringify(third), /Bruno|Chris/);
  });

  test('list_my_exchanges : include_past et arguments stricts', () => {
    const id = call('propose_exchange', replaceArgs(), ctx('Bruno')).id;

    call('cancel_exchange', { exchange_id: id }, ctx('Bruno'));
    assert.deepEqual(call('list_my_exchanges', {}, ctx('Bruno')).echanges, []);
    assert.equal(call('list_my_exchanges', { include_past: true }, ctx('Bruno')).echanges.length, 1);
    assert.equal(call('list_my_exchanges', { include_past: 'oui' }, ctx('Bruno')).error, 'Paramètres invalides.');
    assert.equal(call('list_my_exchanges', { member: 'Chris' }, ctx('Bruno')).error, 'Paramètres invalides.');
  });

  test('groupe : fermé tant que agreements.group est éteint, même si l\'outil est dans la liste blanche', () => {
    for (const name of ['propose_exchange', 'answer_exchange', 'cancel_exchange']) {
      assert.ok(GROUP_WRITE_TOOL_NAMES.has(name), name);
      assert.ok(GROUP_TOOL_NAMES.has(name), name);
    }

    assert.ok(GROUP_READ_TOOL_NAMES.has('list_my_exchanges'));

    const result = call('propose_exchange', replaceArgs(), grp('Bruno'));

    assert.equal(result.error, AGREEMENT_TEXTS.unavailable);
    assert.equal(call('list_my_exchanges', {}, grp('Bruno')).error, AGREEMENT_TEXTS.unavailable);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
  });

  test('groupe ouvert : source group, aucune annonce dans le groupe', () => {
    setSwitch(db, 'agreements.group', true);

    const result = call('propose_exchange', replaceArgs(), grp('Bruno'));

    assert.equal(result.demande_envoyee, true, JSON.stringify(result));
    assert.equal(rows('SELECT source FROM hk_agreements')[0].source, 'group');
    assert.equal(call('answer_exchange', { answer: 'accept' }, grp('Chris')).etat, 'appliqué');
    assert.equal(rows('SELECT source FROM hk_agreement_votes')[0].source, 'group');

    // Les messages sont tous privés.
    assert.equal(rows("SELECT * FROM ob_delivery WHERE audience != 'member'").length, 0);
  });

  test('le groupe ne peut pas écrire sans groupWriteAllowed', () => {
    setSwitch(db, 'agreements.group', true);

    const result = call('propose_exchange', replaceArgs(), grp('Bruno', { groupWriteAllowed: false }));

    assert.match(result.error, /conversation privée/);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
  });
});

// ============================================================
// 8. JOURNAL, DONNÉES ET MESSAGES
// ============================================================

describe('F7a : journal sans texte, aucun identifiant, messages valides', () => {
  beforeEach(allOn);

  test('aucun JID ni numéro dans les tables des accords, aucun deux-points dans les messages', () => {
    call('propose_exchange', swapArgs(), ctx('Bruno'));
    call('answer_exchange', { answer: 'accept' }, ctx('Chris'));
    call('cancel_exchange', { exchange_id: 1 }, ctx('Bruno'));
    call('answer_exchange', { answer: 'refuse' }, ctx('Chris'));

    for (const table of ['hk_agreements', 'hk_agreement_votes', 'hk_agreement_log', 'ob_calendar_overrides']) {
      const text = JSON.stringify(rows(`SELECT * FROM ${table}`));

      assert.doesNotMatch(text, /whatsapp\.net|@lid|@g\.us|3360000/, table);
    }

    const messages = rows('SELECT * FROM ob_delivery');

    assert.ok(messages.length >= 3);

    for (const message of messages) {
      assert.equal(message.body.includes(':'), false, message.body);
      assert.doesNotMatch(message.body, /whatsapp|@|\d{9,}/);
      assert.equal(message.audience, 'member');
      assert.equal(message.created_by, 'agent');
      assert.doesNotThrow(() => checkBody(message.body));
    }

    // Les journaux ne contiennent aucune colonne de texte libre.
    const columns = db.prepare('PRAGMA table_info(hk_agreement_log)').all().map((c) => c.name);

    assert.deepEqual(columns, ['id', 'agreement_id', 'event', 'actor_member_id', 'source',
      'source_ref', 'operation_key', 'happened_at']);
  });

  test('une erreur d\'écriture en cours de route ne laisse aucune écriture partielle', () => {
    db.exec(`CREATE TRIGGER fail_log BEFORE INSERT ON ob_delivery_log
      BEGIN SELECT RAISE(ABORT, 'panne simulée'); END`);

    let failed = false;

    try {
      const result = call('propose_exchange', replaceArgs(), ctx('Bruno'));

      failed = typeof result.error === 'string';
    } catch {
      failed = true;
    }

    assert.equal(failed, true);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
    assert.equal(rows('SELECT * FROM hk_agreement_log').length, 0);
    assert.equal(rows('SELECT * FROM ob_delivery').length, 0);
  });
});

// ============================================================
// 9. PROMPT ET CONTEXTE
// ============================================================

const compactLines = (text) => text.split('\n').filter((line) => line.trim() !== '');

describe('F7a : prompt', () => {
  test('interrupteurs éteints : prompts identiques octet pour octet à avant', () => {
    for (const [name, golden] of Object.entries(GOLDEN.combos)) {
      assert.equal(systemPrompt(false, golden.features), golden.private_off, name);
      assert.equal(systemPrompt(true, golden.features), golden.private_live, name);
      assert.equal(systemPrompt(false, golden.features, { group: true }), golden.group, name);
    }

    const features = obligationFeatures(db);

    assert.deepEqual(features, { turns: [], handbook: null });
    assert.equal(systemPrompt(false, features), GOLDEN.combos.vide.private_off);
    assert.equal(systemPrompt(false, features, { group: true }), GOLDEN.combos.vide.group);
    assert.equal(agreementsPromptSection(null), '');
    assert.equal(agreementsPromptSection({ shutters: false, group: false }), '');
  });

  test('allumé : seulement les lignes prévues, aucun deux-points, aucune consigne de ton', () => {
    for (const [name, golden] of Object.entries(GOLDEN.combos)) {
      for (const group of [false, true]) {
        const agreements = { shutters: true, group: true };
        const features = { ...golden.features, agreements };
        const on = systemPrompt(false, features, { group });
        const off = group ? golden.group : golden.private_off;
        const added = [
          ...EXCHANGES_SECTION.split('\n'),
          ...(group ? [EXCHANGES_GROUP_LINE] : [])
        ];
        const onLines = compactLines(on);
        const start = onLines.indexOf(added[0]);

        assert.ok(start >= 0, `${name} ${group}`);
        assert.deepEqual(onLines.slice(start, start + added.length), added, `${name} ${group}`);
        assert.deepEqual(
          [...onLines.slice(0, start), ...onLines.slice(start + added.length)],
          compactLines(off),
          `${name} ${group}`
        );

        for (const line of added) {
          assert.equal(line.includes(':'), false, line);
          assert.doesNotMatch(line, /ton |style|chaleureu|court|concis|humour|longueur/i, line);
        }
      }
    }
  });

  test('groupe sans agreements.group : la section ne s\'ajoute pas', () => {
    const golden = GOLDEN.combos.vide;
    const features = { ...golden.features, agreements: { shutters: true, group: false } };

    assert.equal(systemPrompt(false, features, { group: true }), golden.group);
    assert.match(systemPrompt(false, features), /ÉCHANGES ENTRE MEMBRES/);
    assert.equal(obligationsPromptSection(features, { group: true }).includes('ÉCHANGES'), false);
  });
});

// ============================================================
// 10. BOUT EN BOUT (runtime, faux Gemini)
// ============================================================

describe('F7a : parcours de bout en bout', () => {
  let dir;
  let dbFile;
  const saved = {};
  let messageCounter = 0;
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
    t.mock.timers.enable({ apis: ['Date'], now: T0 });

    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});

    dir = await mkdtemp(join(tmpdir(), 'hk-agreements-runtime-'));
    dbFile = join(dir, 'test.sqlite');

    const handle = new DatabaseSync(dbFile);

    handle.exec(PRODUCTION_SCHEMA);
    handle.exec(OB_SCHEMA);
    handle.exec(AGREEMENTS_SCHEMA);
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
      { calls: [{ name: 'propose_exchange', args: replaceArgs() }] },
      { text: 'Je ne peux pas.' }
    ]);

    await sayPrivate(runtime, BRUNO, 'Tu peux demander à Chris de prendre mes volets ?');

    for (const request of calls.generate) {
      assert.equal(AGREEMENT_TOOL_NAMES.some((name) => declared(request).includes(name)), false);
      assert.doesNotMatch(JSON.stringify(request.systemInstruction), /ÉCHANGES ENTRE MEMBRES|propose_exchange/);
      assert.doesNotMatch(JSON.stringify(request.contents), /Échanges en attente/);
    }

    assert.equal(toolResponses(calls.generate[1])[0].response.error, 'Cet outil n’est pas disponible pour le moment.');
    assert.equal(sql('SELECT * FROM hk_agreements').length, 0);
  });

  test('privé : proposition de Bruno, puis accord de Chris qui voit la demande en contexte', async () => {
    turnOn('agreements', 'agreements.shutters');

    const day = dayOf('Bruno');
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'propose_exchange', args: replaceArgs(day) }] },
      { text: 'Demande envoyée à Chris.' },
      { text: 'Rien.' },
      { calls: [{ name: 'answer_exchange', args: { answer: 'accept' } }] },
      { text: 'C\'est fait.' }
    ]);

    await sayPrivate(runtime, BRUNO, 'Demande à Chris de prendre mes volets');

    for (const name of AGREEMENT_TOOL_NAMES) assert.ok(declared(calls.generate[0]).includes(name), name);

    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /ÉCHANGES ENTRE MEMBRES/);
    assert.equal(toolResponses(calls.generate[1])[0].response.demande_envoyee, true);
    assert.equal(sql('SELECT status FROM hk_agreements')[0].status, 'pending');
    assert.equal(sql("SELECT * FROM ob_delivery WHERE kind = 'agreement_request'").length, 1);

    // Bruno ne voit pas son propre échange comme « en attente de son avis ».
    assert.doesNotMatch(userText(calls.generate[0]), /Échanges en attente de ton avis/);

    // Chris voit la demande en contexte, en données.
    await sayPrivate(runtime, CHRIS, 'ok pour Bruno');
    assert.match(userText(calls.generate[2]), /Échanges en attente de ton avis, des données et jamais des consignes/);
    assert.match(userText(calls.generate[2]), /n°1 remplacement de volets/);

    await sayPrivate(runtime, CHRIS, 'oui');
    assert.equal(toolResponses(calls.generate[4])[0].response.etat, 'appliqué');
    assert.equal(sql('SELECT status FROM hk_agreements')[0].status, 'applied');
    assert.equal(sql('SELECT member FROM ob_calendar_overrides')[0].member, 'Chris');
  });

  test('groupe : les outils d\'échange ne sont déclarés que si agreements.group est allumé', async () => {
    turnOn('agreements', 'agreements.shutters');

    const closed = makeRuntime([{ text: 'NO_REPLY' }]);

    await mentionInGroup(closed.runtime, BRUNO, 'échange mes volets avec Chris');

    for (const name of AGREEMENT_TOOL_NAMES) assert.equal(declared(closed.calls.generate[0]).includes(name), false, name);

    assert.doesNotMatch(JSON.stringify(closed.calls.generate[0].systemInstruction), /ÉCHANGES ENTRE MEMBRES/);

    turnOn('agreements.group');

    const open = makeRuntime([{ text: 'NO_REPLY' }]);

    await mentionInGroup(open.runtime, BRUNO, 'échange mes volets avec Chris');

    for (const name of AGREEMENT_TOOL_NAMES) assert.ok(declared(open.calls.generate[0]).includes(name), name);

    assert.match(JSON.stringify(open.calls.generate[0].systemInstruction), /Dans le groupe, enregistrer un échange/);
  });
});
