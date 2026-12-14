// Grand ménage entre colocataires (F7b et C3, plan docs/architecture/
// phase6e-f7b-c3.md) : échange d'une tâche, remplacement, contestation.
//
//  1. Parité Python / JavaScript (textes, portée d'un échange).
//  2. Interrupteurs : déclarations, prompt, demandes inertes.
//  3. Échange : proposition, contrôles, application, échec, annulation.
//  4. Remplacement : accord du responsable, annulation par celui qui l'a fait.
//  5. Contestation d'un témoignage : délai, accord du témoin.
//
// Aucun réseau, aucun envoi réel, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : agreements.js chargé en premier tomberait sur le cycle
// d'imports préexistant avec obligationOutbox.js.
import { MOP_BEFORE_VACUUM_TEXT, MOP_DEPENDS_TEXT, attestDone, declareDone } from '../src/completionFlow.js';
import {
  AGREEMENT_TEXTS,
  AGREEMENT_TOOL_NAMES,
  CLAIM_TOOL_NAMES,
  CONTEST_LINE,
  EXCHANGES_SECTION,
  REPLACEMENT_LINE,
  agreementFeatures,
  agreementMessageSwitch,
  agreementToolDeclarations,
  agreementsPromptSection,
  buildAgreementsContext
} from '../src/agreements.js';
import { swapAppliesUntil } from '../src/cleaningAgreements.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import * as texts from '../src/obligationTexts.js';
import {
  CONFIG_DIR, FIXTURES, OB_SCHEMA, addOperation, setSwitch
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'agreements_cases.json'), 'utf8'));

const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};

// Grand ménage du 13/12 (répartition du plan), échéance samedi 19/12.
const CYCLE = '2026-12-13';
const SATURDAY = '2026-12-19';
const PLAN = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const at = (stamp) => new Date(stamp);
const TUE = at('2026-12-15T11:00:00+01:00');
const WED = at('2026-12-16T11:00:00+01:00');
const THU = at('2026-12-17T11:00:00+01:00');
const taskId = (code) => `cleaning:${CYCLE}:${code}`;

const savedEnv = {
  obligations: process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED,
  file: process.env.HOUSEKEEPER_AGREEMENTS_FILE
};

let tmp;
let db;
let counter = 0;

function seed(database) {
  database.exec(OB_SCHEMA);
  addOperation(database);
  database.exec(PRODUCTION_SCHEMA);
  database.exec(AGREEMENTS_SCHEMA);
  initializeHouseholdTools(database);

  for (const [name, id] of Object.entries(ID)) {
    database.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
      .run(id, name, JID[name]);
  }

  for (const [code, member] of Object.entries(PLAN)) {
    database.prepare(`
      INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')
    `).run(taskId(code), code, member, `${SATURDAY}T12:00:00+01:00`);
  }

  return database;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'hk-cleaning-agr-'));
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
  db = seed(new DatabaseSync(join(tmp, 'test.sqlite')));
});

afterEach(async () => {
  db.close();

  for (const [name, value] of [
    ['HOUSEKEEPER_OBLIGATIONS_ENABLED', savedEnv.obligations],
    ['HOUSEKEEPER_AGREEMENTS_FILE', savedEnv.file]
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  await rm(tmp, { recursive: true, force: true });
});

function on(...names) {
  for (const name of names) setSwitch(db, name, true);
}

const allOn = () => on(
  'agreements', 'agreements.cleaning', 'cleaning.replacement', 'cleaning.contest', 'cleaning.cancel'
);

function ctx(who, now = TUE, extra = {}) {
  counter += 1;

  return {
    memberId: ID[who], memberName: who, ownerJid: JID[who], messageKey: `chat:msg-${counter}`,
    isGroup: false, writeEnabled: true, groupWriteAllowed: false, now, ...extra
  };
}

const call = (name, args, context, database = db) => executeHouseholdTool(database, name, args, context);
const rows = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }));
const owners = () => Object.fromEntries(
  rows('SELECT task_code, assigned_to FROM tm_tasks').map((r) => [r.task_code, r.assigned_to])
);
const task = (code) => rows('SELECT * FROM tm_tasks WHERE id = ?', taskId(code))[0];
const agreement = (id) => rows('SELECT * FROM hk_agreements WHERE id = ?', id)[0];
const bodiesFor = (who, kind) => rows(
  'SELECT body FROM ob_delivery WHERE member_id = ? AND kind = ? ORDER BY rowid', ID[who], kind
).map((r) => r.body);
const swapArgs = (myTask = 'bathroom', theirTask = 'kitchen', withMember = 'Bruno') =>
  ({ kind: 'cleaning_swap', with_member: withMember, my_task: myTask, their_task: theirTask });
const accept = (who, now = TUE, extra = {}) => call('answer_exchange', { answer: 'accept', ...extra }, ctx(who, now));

// Alex propose sa salle de bain contre la cuisine de Bruno, qui accepte.
function swapDone() {
  const proposed = call('propose_exchange', swapArgs(), ctx('Alex'));
  const answered = accept('Bruno');

  assert.equal(answered.etat, 'appliqué', JSON.stringify({ proposed, answered }));

  return proposed.id;
}

// ============================================================
// 1. PARITÉ
// ============================================================

describe('F7b, C3 : parité Python', () => {
  test('textes, avec et sans textiles, jamais de deux-points', () => {
    assert.ok(CASES.cleaning_texts.length > 90);

    for (const entry of CASES.cleaning_texts) {
      const body = texts[entry.fn](...entry.args);

      assert.equal(body, entry.expected, `${entry.fn} ${JSON.stringify(entry.args)}`);
      assert.ok(!body.includes(':') || entry.fn.startsWith('task'), body);
    }
  });

  test('portée d\'un échange selon les gels', () => {
    for (const entry of CASES.swap_applies_until) {
      db.exec('DELETE FROM tg_cycle_allocations');
      db.exec('PRAGMA foreign_keys = OFF');

      for (const sunday of entry.frozen) {
        db.prepare(`INSERT INTO tg_cycle_allocations
          (cycle_sunday, member_name, heavy_code, light_code, generator_version, operation_key, frozen_at)
          VALUES (?, 'Alex', 'kitchen', 'mop', 'v', 'k', 'x')`).run(sunday);
      }

      assert.equal(swapAppliesUntil(db), entry.expected, entry.label);
    }
  });
});

// ============================================================
// 2. INTERRUPTEURS
// ============================================================

describe('F7b, C3 : interrupteurs', () => {
  test('rien sans sous-interrupteur ; chacun ouvre seulement ses outils', () => {
    on('agreements');
    assert.equal(agreementFeatures(db), null);

    on('agreements.cleaning');
    assert.deepEqual(agreementFeatures(db), { shutters: false, group: false, cleaning: true });

    const declarations = agreementToolDeclarations(agreementFeatures(db));

    assert.deepEqual(declarations.map((d) => d.name), [...AGREEMENT_TOOL_NAMES]);
    assert.deepEqual(declarations[0].parameters.properties.kind.enum, ['cleaning_swap']);
    assert.equal(declarations[0].parameters.properties.day, undefined);
    assert.deepEqual(declarations[0].parameters.required, ['kind', 'with_member']);
  });

  test('volets seuls : déclaration et section inchangées', () => {
    on('agreements', 'agreements.shutters');

    const features = agreementFeatures(db);
    const [propose] = agreementToolDeclarations(features);

    assert.deepEqual(features, { shutters: true, group: false });
    assert.deepEqual(propose.parameters.properties.kind.enum, ['shutters_replace', 'shutters_swap']);
    assert.deepEqual(propose.parameters.required, ['kind', 'with_member', 'day']);
    assert.equal(propose.parameters.properties.my_task, undefined);
    assert.equal(agreementsPromptSection(features), EXCHANGES_SECTION);
  });

  test('tout allumé : les deux types, les deux outils et les deux lignes', () => {
    on('agreements.shutters');
    allOn();

    const features = agreementFeatures(db);
    const declarations = agreementToolDeclarations(features);
    const section = agreementsPromptSection(features);

    assert.deepEqual(declarations.map((d) => d.name), [...AGREEMENT_TOOL_NAMES, ...CLAIM_TOOL_NAMES]);
    assert.deepEqual(declarations[0].parameters.properties.kind.enum,
      ['shutters_replace', 'shutters_swap', 'cleaning_swap']);
    assert.ok(section.includes('un jour de volets ou une tâche du grand ménage'));
    assert.ok(section.includes(REPLACEMENT_LINE) && section.includes(CONTEST_LINE));
  });

  test('interrupteur éteint : outil refusé, demande en attente inerte', () => {
    assert.equal(call('propose_exchange', swapArgs(), ctx('Alex')).error !== undefined, true);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);

    allOn();
    const proposed = call('propose_exchange', swapArgs(), ctx('Alex'));

    setSwitch(db, 'agreements.cleaning', false);
    on('agreements.shutters');

    const context = { ...ctx('Bruno'), features: agreementFeatures(db), config: { cleaning_limit_time: '20:00' } };

    assert.equal(buildAgreementsContext(db, context), null);
    assert.equal(accept('Bruno').refusal, 'nothing_waiting');
    assert.equal(accept('Bruno', TUE, { exchange_id: proposed.id }).refusal, 'unavailable');
    assert.equal(agreement(proposed.id).status, 'pending');
    assert.deepEqual(owners(), PLAN);

    const [request] = rows("SELECT * FROM ob_delivery WHERE kind = 'agreement_request'");

    assert.equal(agreementMessageSwitch(db, request), 'agreements.cleaning');
  });

  test('dans le groupe : seulement avec agreements.group', () => {
    allOn();
    const group = () => ctx('Bruno', TUE, { isGroup: true, groupWriteAllowed: true });
    const args = { member: 'Alex', task_code: 'bathroom' };

    assert.ok(call('declare_cleaning_done_for_other', args, group()).error);

    on('agreements.group');
    assert.equal(call('declare_cleaning_done_for_other', args, group()).demande_envoyee, true);
  });
});

// ============================================================
// 3. ÉCHANGE D'UNE TÂCHE
// ============================================================

describe('F7b : échange d\'une tâche', () => {
  beforeEach(allOn);

  test('proposition, accord, réaffectation, journal et messages', () => {
    const proposed = call('propose_exchange', swapArgs(), ctx('Alex'));

    assert.equal(proposed.demande_envoyee, true, JSON.stringify(proposed));
    assert.deepEqual(owners(), PLAN);

    const row = agreement(proposed.id);

    assert.equal(row.kind, 'cleaning_swap');
    assert.equal(row.approval_mode, 'counterparty');
    // 24 h après la proposition (avant la limite du samedi 20:00).
    assert.equal(row.expires_at, '2026-12-16T10:00:00.000Z');
    assert.deepEqual(bodiesFor('Bruno', 'agreement_request'), [
      texts.cleaningSwapRequestText('Alex', texts.limitText(row.expires_at), 'kitchen', 'bathroom', SATURDAY)
    ]);
    assert.ok(bodiesFor('Bruno', 'agreement_request')[0].includes(
      'ta tâche de la cuisine contre sa tâche de la salle de bain et des textiles'));

    const answered = accept('Bruno');

    assert.equal(answered.etat, 'appliqué');
    assert.equal(answered.ta_nouvelle_tache, 'la salle de bain et les textiles');
    assert.deepEqual(owners(), { ...PLAN, bathroom: 'Bruno', kitchen: 'Alex' });
    assert.deepEqual(
      rows('SELECT task_id, from_member, to_member, agreement_id, reverted_at FROM hk_task_reassignments'),
      [
        { task_id: taskId('bathroom'), from_member: 'Alex', to_member: 'Bruno', agreement_id: proposed.id, reverted_at: null },
        { task_id: taskId('kitchen'), from_member: 'Bruno', to_member: 'Alex', agreement_id: proposed.id, reverted_at: null }
      ]
    );
    assert.deepEqual(
      rows('SELECT agreement_id, origin_sunday, applies_until, size, member_a, member_b, reverted_at FROM hk_cycle_swaps'),
      [{ agreement_id: proposed.id, origin_sunday: CYCLE, applies_until: '2027-01-10', size: 'heavy', member_a: 'Alex', member_b: 'Bruno', reverted_at: null }]
    );
    assert.deepEqual(bodiesFor('Alex', 'agreement_result'),
      [texts.cleaningSwapResultText('kitchen', SATURDAY)]);
    assert.equal(bodiesFor('Bruno', 'agreement_result').length, 0);
  });

  test('refus des cas impossibles, rien n\'est écrit', () => {
    const refusal = (args, who = 'Alex', now = TUE) => call('propose_exchange', args, ctx(who, now));

    assert.equal(refusal(swapArgs('bathroom', 'vacuum_deep')).error, AGREEMENT_TEXTS.sizeMismatch);
    assert.equal(refusal(swapArgs('kitchen', 'bathroom')).error, AGREEMENT_TEXTS.notYourTask);
    assert.equal(refusal(swapArgs('bathroom', 'common')).error, AGREEMENT_TEXTS.notTheirTask);
    assert.equal(refusal(swapArgs('bathroom', 'kitchen', 'Alex')).refusal, 'same_member');
    assert.equal(refusal(swapArgs(), 'Alex', at('2026-12-19T20:00:00+01:00')).refusal, 'too_late');
    assert.equal(refusal(swapArgs(), 'Alex', at('2026-12-22T11:00:00+01:00')).refusal, 'no_cycle');
    assert.ok(refusal({ ...swapArgs(), day: SATURDAY }).error);

    declareDone(db, { memberName: 'Bruno', taskCode: 'kitchen', now: TUE });
    assert.equal(refusal(swapArgs()).error, AGREEMENT_TEXTS.taskDone);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
  });

  test('suite déjà préparée : refusé', () => {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES ('cleaning:2026-12-27:mop', 'mop', 'Alex', '2027-01-02T12:00:00+01:00', 'pending', 1, 'x', 'x')`).run();

    assert.equal(call('propose_exchange', swapArgs(), ctx('Alex')).refusal, 'later_cycle_ready');
  });

  test('la veille au soir : expiration au samedi 20:00', () => {
    const proposed = call('propose_exchange', swapArgs(), ctx('Alex', at('2026-12-19T10:00:00+01:00')));

    assert.equal(agreement(proposed.id).expires_at, '2026-12-19T19:00:00.000Z');
    assert.equal(accept('Bruno', at('2026-12-19T20:01:00+01:00')).refusal, 'nothing_waiting');
    assert.deepEqual(owners(), PLAN);
  });

  test('même message rejoué : une seule demande ; tâche déjà en attente : refusé', () => {
    const context = ctx('Alex');
    const first = call('propose_exchange', swapArgs(), context);
    const again = call('propose_exchange', swapArgs(), { ...context });

    assert.equal(again.id, first.id);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 1);
    assert.equal(call('propose_exchange', swapArgs('bathroom', 'common', 'Chris'), ctx('Alex')).refusal,
      'target_pending');
  });

  test('état changé avant le vote : échec, rien n\'est modifié', () => {
    const proposed = call('propose_exchange', swapArgs(), ctx('Alex'));

    declareDone(db, { memberName: 'Alex', taskCode: 'bathroom', now: TUE });

    const answered = accept('Bruno');

    assert.equal(answered.etat, 'échoué');
    assert.equal(agreement(proposed.id).failure_reason, 'task_done');
    assert.deepEqual(owners(), PLAN);
    assert.equal(rows('SELECT * FROM hk_cycle_swaps').length, 0);
    assert.deepEqual(bodiesFor('Alex', 'agreement_result'), [texts.resultFailedText()]);
  });

  test('deux accords depuis deux connexions : une seule application', () => {
    const file = join(tmp, 'agreements-others.json');
    const base = JSON.parse(readFileSync(join(CONFIG_DIR, 'agreements.json'), 'utf8'));

    process.env.HOUSEKEEPER_AGREEMENTS_FILE = file;
    writeFileSync(file, JSON.stringify({ ...base, approval: 'others' }));

    const proposed = call('propose_exchange', swapArgs(), ctx('Alex'));
    const other = new DatabaseSync(join(tmp, 'test.sqlite'));

    try {
      assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Bruno'), db).etat, 'en attente');
      assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Chris'), other).etat, 'appliqué');
      assert.equal(call('answer_exchange', { answer: 'accept', exchange_id: proposed.id }, ctx('Bruno'), other).refusal,
        'not_pending');
    } finally {
      other.close();
    }

    assert.equal(rows('SELECT * FROM hk_cycle_swaps').length, 1);
    assert.deepEqual(owners(), { ...PLAN, bathroom: 'Bruno', kitchen: 'Alex' });
  });

  test('refus : rien ne change, le proposant est prévenu', () => {
    call('propose_exchange', swapArgs(), ctx('Alex'));

    assert.equal(call('answer_exchange', { answer: 'refuse' }, ctx('Bruno')).etat, 'refusé');
    assert.deepEqual(owners(), PLAN);
    assert.deepEqual(bodiesFor('Alex', 'agreement_result'), [texts.resultRefusedText('Bruno')]);
  });

  test('annulation avec les mêmes accords : tâches rendues, échange inactif', () => {
    const id = swapDone();
    const asked = call('cancel_exchange', { exchange_id: id }, ctx('Bruno', WED));

    assert.equal(asked.demande_envoyee, true, JSON.stringify(asked));
    assert.equal(bodiesFor('Alex', 'agreement_request').length, 1);
    assert.ok(bodiesFor('Alex', 'agreement_request')[0].startsWith("Bruno te propose d'annuler l'échange du grand ménage."));
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Alex', WED)).refusal, 'revert_exists');

    assert.equal(accept('Alex', WED).etat, 'appliqué');
    assert.deepEqual(owners(), PLAN);
    assert.equal(agreement(id).status, 'reverted');
    assert.equal(rows('SELECT * FROM hk_cycle_swaps WHERE reverted_at IS NULL').length, 0);
    assert.equal(rows('SELECT * FROM hk_task_reassignments WHERE reverted_at IS NULL').length, 0);
    assert.equal(bodiesFor('Bruno', 'agreement_result').at(-1), texts.cleaningRevertedText());
  });

  test('annulation refusée si une tâche a été faite ou un échange plus récent existe', () => {
    const id = swapDone();

    call('propose_exchange', swapArgs('kitchen', 'common', 'Chris'), ctx('Alex'));
    accept('Chris');
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Alex', WED)).error,
      AGREEMENT_TEXTS.swapRevertBlocked);

    declareDone(db, { memberName: 'Bruno', taskCode: 'bathroom', now: WED });
    assert.equal(call('cancel_exchange', { exchange_id: id }, ctx('Bruno', WED)).refusal, 'state_changed');
    assert.equal(agreement(id).status, 'applied');
  });
});

// ============================================================
// 4. REMPLACEMENT
// ============================================================

describe('C3 : « j\'ai fait la tâche d\'un autre »', () => {
  beforeEach(allOn);

  const declare = (who, member, code, now = TUE) =>
    call('declare_cleaning_done_for_other', { member, task_code: code }, ctx(who, now));

  test('accord du responsable : tâche faite, événement et ligne de remplacement', () => {
    const asked = declare('Bruno', 'Alex', 'bathroom');

    assert.equal(asked.demande_envoyee, true, JSON.stringify(asked));
    assert.equal(task('bathroom').status, 'pending');
    assert.equal(agreement(asked.id).approval_mode, 'responsible');
    assert.deepEqual(bodiesFor('Alex', 'agreement_request'), [
      texts.replacementRequestText('Bruno', texts.limitText(agreement(asked.id).expires_at), 'bathroom', SATURDAY)
    ]);

    assert.equal(accept('Alex').etat, 'appliqué');
    assert.equal(task('bathroom').status, 'completed');
    assert.equal(task('bathroom').completed_by, 'Alex');
    assert.deepEqual(
      rows("SELECT event_key, actor FROM tm_events WHERE action = 'completed'"),
      [{ event_key: `replace:${taskId('bathroom')}`, actor: 'Bruno' }]
    );
    assert.deepEqual(
      rows('SELECT performer, responsible, agreement_id FROM hk_task_replacements'),
      [{ performer: 'Bruno', responsible: 'Alex', agreement_id: asked.id }]
    );
    assert.deepEqual(bodiesFor('Bruno', 'agreement_result'),
      [texts.replacementDoneText('bathroom', SATURDAY)]);
    assert.deepEqual(owners(), PLAN);
    assert.equal(call('cancel_exchange', { exchange_id: asked.id }, ctx('Bruno')).refusal, 'not_active');
    assert.equal(call('list_my_exchanges', {}, ctx('Bruno')).echanges.length, 0);
  });

  test('celui qui l\'a fait peut l\'annuler jusqu\'au lendemain, pas le responsable', () => {
    declare('Bruno', 'Alex', 'bathroom');
    accept('Alex');

    const cancel = (who, now) => call('cancel_done_declaration', { subject: 'bathroom' }, ctx(who, now));

    assert.equal(cancel('Alex', WED).refusal, 'not_allowed');
    assert.equal(cancel('Bruno', THU).refusal, 'cancel_window_passed');
    assert.equal(cancel('Bruno', WED).cancelled, true);
    assert.equal(task('bathroom').status, 'pending');
    assert.equal(rows('SELECT role FROM hk_completion_reversals')[0].role, 'declarant');

    declare('Bruno', 'Alex', 'bathroom', WED);
    assert.equal(accept('Alex', WED).etat, 'appliqué');
    assert.equal(rows('SELECT generation FROM hk_task_replacements ORDER BY generation').at(-1).generation, 1);
  });

  test('serpillière après l\'aspirateur, à la demande et à l\'accord', () => {
    assert.equal(declare('Alex', 'Chris', 'mop').error, MOP_BEFORE_VACUUM_TEXT);

    declareDone(db, { memberName: 'Bruno', taskCode: 'vacuum_deep', now: TUE });
    const asked = declare('Alex', 'Chris', 'mop');

    assert.equal(asked.demande_envoyee, true);
    call('cancel_done_declaration', { subject: 'vacuum_deep' }, ctx('Bruno'));
    assert.equal(accept('Chris').etat, 'échoué');
    assert.equal(agreement(asked.id).failure_reason, 'mop_before_vacuum');
    assert.equal(task('mop').status, 'pending');
  });

  test('refus des cas impossibles et refus du responsable', () => {
    assert.equal(declare('Alex', 'Alex', 'bathroom').refusal, 'same_member');
    assert.equal(declare('Bruno', 'Chris', 'bathroom').refusal, 'not_assigned');

    const asked = declare('Bruno', 'Alex', 'bathroom');

    assert.equal(call('answer_exchange', { answer: 'refuse' }, ctx('Alex')).etat, 'refusé');
    assert.equal(task('bathroom').status, 'pending');
    assert.deepEqual(bodiesFor('Bruno', 'agreement_result'), [texts.replacementRefusedText('Alex')]);
    assert.equal(agreement(asked.id).status, 'rejected');

    declareDone(db, { memberName: 'Alex', taskCode: 'bathroom', now: TUE });
    assert.equal(declare('Bruno', 'Alex', 'bathroom').error, AGREEMENT_TEXTS.taskDone);
  });
});

// ============================================================
// 5. CONTESTATION D'UN TÉMOIGNAGE
// ============================================================

describe('C3 : contestation d\'un témoignage', () => {
  beforeEach(() => {
    allOn();
    attestDone(db, {
      witnessName: 'Bruno', responsibleName: 'Alex', taskCode: 'bathroom',
      messageKey: 'chat:attest', now: TUE
    });
  });

  const contest = (who, now = THU, code = 'bathroom') =>
    call('contest_cleaning_attestation', { task_code: code }, ctx(who, now));

  test('dans le délai : annulation habituelle, aucune demande', () => {
    assert.equal(contest('Alex', WED).error, AGREEMENT_TEXTS.cancelInstead);
    assert.equal(rows('SELECT * FROM hk_agreements').length, 0);
    assert.equal(call('cancel_done_declaration', { subject: 'bathroom' }, ctx('Alex', WED)).cancelled, true);
  });

  test('après le délai : l\'accord du témoin rouvre la tâche', () => {
    const asked = contest('Alex');

    assert.equal(asked.demande_envoyee, true, JSON.stringify(asked));
    assert.equal(agreement(asked.id).approval_mode, 'witness');
    assert.equal(bodiesFor('Bruno', 'agreement_request').length, 1);
    assert.equal(accept('Bruno', THU).etat, 'appliqué');
    assert.equal(task('bathroom').status, 'pending');
    assert.equal(rows('SELECT * FROM hk_task_attestations').length, 0);
    assert.deepEqual(
      rows('SELECT reversed_by, role FROM hk_completion_reversals'),
      [{ reversed_by: 'Alex', role: 'responsible' }]
    );
    assert.deepEqual(bodiesFor('Alex', 'agreement_result'), [texts.contestDoneText('bathroom', SATURDAY)]);
  });

  test('refus du témoin : rien ne change', () => {
    contest('Alex');

    assert.equal(call('answer_exchange', { answer: 'refuse' }, ctx('Bruno', THU)).etat, 'refusé');
    assert.equal(task('bathroom').status, 'completed');
    assert.deepEqual(bodiesFor('Alex', 'agreement_result'), [texts.contestRefusedText('Bruno')]);
  });

  test('réservée au responsable d\'une tâche attestée ; serpillière faite bloque l\'aspirateur', () => {
    assert.equal(contest('Chris').error, AGREEMENT_TEXTS.notAttested);
    declareDone(db, { memberName: 'Chris', taskCode: 'common', now: TUE });
    assert.equal(contest('Chris', THU, 'common').error, AGREEMENT_TEXTS.notAttested);

    attestDone(db, {
      witnessName: 'Alex', responsibleName: 'Bruno', taskCode: 'vacuum_deep',
      messageKey: 'chat:attest-2', now: TUE
    });
    declareDone(db, { memberName: 'Chris', taskCode: 'mop', now: TUE });
    assert.equal(contest('Bruno', THU, 'vacuum_deep').error, MOP_DEPENDS_TEXT);
  });
});
