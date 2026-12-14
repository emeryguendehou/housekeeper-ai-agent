// Annulation d'un « c'est fait » du grand ménage (étape E3) : reopenTask via
// cancel_done_declaration, clés d'événement par génération (défaut UNIQUE
// reproduit puis corrigé), pièce jointe d'attestation copiée puis supprimée,
// dépendance serpillière / aspirateur, délai, droits.
// Schéma : production (fixture) + tables ob_* et E3 (fixture de migration).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import {
  CANCEL_TOO_LATE_TEXT,
  MOP_DEPENDS_TEXT,
  nextGeneration
} from '../src/completionFlow.js';
import { OB_SCHEMA, addOperation, setSwitch } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const TARGET = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};
const KITCHEN = 'cleaning:2026-12-13:kitchen';
const VACUUM = 'cleaning:2026-12-13:vacuum_deep';
const MOP = 'cleaning:2026-12-13:mop';
const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;

let db;
let counter = 0;

function ctx(name, extra = {}) {
  counter += 1;

  return {
    memberName: name, ownerJid: JID[name] ?? null, messageKey: `chat:CL${counter}`,
    isGroup: false, writeEnabled: true, ...extra
  };
}

function call(name, args, context) {
  return executeHouseholdTool(db, name, args, context);
}

function task(id) {
  return db.prepare('SELECT * FROM tm_tasks WHERE id = ?').get(id);
}

function eventKeys() {
  return db.prepare('SELECT event_key FROM tm_events ORDER BY id').all().map((r) => r.event_key);
}

function reversals() {
  return db.prepare('SELECT * FROM hk_completion_reversals ORDER BY id').all().map((r) => ({ ...r }));
}

function at(t, iso) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

function cancelOn() {
  setSwitch(db, 'cleaning.cancel', true);
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${JID.Alex}', 1), (2, 'Bruno', '${JID.Bruno}', 1),
    (3, 'Chris', '${JID.Chris}', 1)`);
  initializeHouseholdTools(db);

  for (const [code, name] of Object.entries(TARGET)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
      created_at, updated_at) VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')`)
      .run(`cleaning:2026-12-13:${code}`, code, name);
  }

  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
});

afterEach(() => {
  db.close();

  if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;
});

describe('éteint par défaut', () => {
  test('cleaning.cancel éteint : l\'annulation est indisponible, le « c\'est fait » est inchangé', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    const done = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));

    // Mêmes champs qu'avant E3, aucun champ interne.
    assert.deepEqual(Object.keys(done).filter((k) => k.startsWith('_')), []);
    assert.equal(done.done, true);
    assert.equal(done.cycle, 'en_cours');
    assert.equal(task(KITCHEN).status, 'completed');

    const cancel = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno'));
    assert.deepEqual(cancel, { error: 'Cet outil n’est pas disponible pour le moment.' });
    assert.equal(task(KITCHEN).status, 'completed');
    assert.deepEqual(reversals(), []);
  });

  test('« c\'est fait » : mêmes clés d\'événement qu\'avant, génération 0', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    call('attest_cleaning_task_done', { task_code: 'bathroom', responsible_name: 'Alex' }, ctx('Bruno'));
    call('attest_cleaning_task_done', { task_code: 'common', responsible_name: 'Chris' }, ctx('Alex'));

    assert.deepEqual(eventKeys(), [
      `declare:${KITCHEN}`,
      'attest:cleaning:2026-12-13:bathroom',
      'attest:cleaning:2026-12-13:common'
    ]);
  });
});

describe('annulation du grand ménage', () => {
  test('parcours : déclaré, annulé, redéclaré, annulé, redéclaré (le défaut UNIQUE est corrigé)', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');

    const c1 = ctx('Bruno');
    const first = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, c1);
    assert.equal(first.done, true);
    assert.deepEqual(c1.doneCovers, [`cleaning:${KITCHEN}:g0`]);

    const c2 = ctx('Bruno');
    const cancelled = call('cancel_done_declaration', { subject: 'kitchen' }, c2);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.message, "C'est noté comme pas encore fait pour la cuisine.");
    assert.equal(cancelled.task_code, 'kitchen');
    assert.ok(Object.keys(cancelled).every((k) => !k.startsWith('_')));
    assert.deepEqual(c2.cancelCovers, [`cleaning:${KITCHEN}:g0`]);

    const row = task(KITCHEN);
    assert.equal(row.status, 'pending');
    assert.equal(row.completed_at, null);
    assert.equal(row.completed_by, null);
    assert.equal(nextGeneration(db, KITCHEN), 1);

    // Redéclaration : avant la correction, tm_events.event_key UNIQUE refusait.
    const c3 = ctx('Bruno');
    const again = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, c3);
    assert.equal(again.done, true);
    assert.deepEqual(c3.doneCovers, [`cleaning:${KITCHEN}:g1`]);
    assert.equal(task(KITCHEN).status, 'completed');

    assert.equal(call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno')).cancelled, true);
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno')).done, true);

    // Rien n'est supprimé : tm_events garde chaque génération.
    assert.deepEqual(eventKeys(), [
      `declare:${KITCHEN}`, `declare:${KITCHEN}:g1`, `declare:${KITCHEN}:g2`
    ]);
    assert.deepEqual(reversals().map((r) => [r.generation, r.role, r.reversed_by, r.original_event_key]), [
      [0, 'declarant', 'Bruno', `declare:${KITCHEN}`],
      [1, 'declarant', 'Bruno', `declare:${KITCHEN}:g1`]
    ]);
    assert.ok(reversals().every((r) => /^[0-9a-f]{32}$/.test(r.source_ref) && r.operation_key === null));
  });

  test('même message rejoué : une seule annulation', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    const context = ctx('Bruno');
    const first = call('cancel_done_declaration', { subject: 'kitchen' }, context);
    const replay = call('cancel_done_declaration', { subject: 'kitchen' }, { ...context });

    assert.deepEqual(replay, first);
    assert.equal(reversals().length, 1);
  });

  test('témoignage : le témoin ou la personne concernée annulent, un tiers non ; pièce jointe copiée', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');

    const c0 = ctx('Alex');
    assert.equal(call('attest_cleaning_task_done',
      { task_code: 'kitchen', responsible_name: 'Bruno' }, c0).done, true);
    assert.deepEqual(c0.doneCovers, [`cleaning:${KITCHEN}:g0`]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hk_task_attestations').get().n, 1);

    const stranger = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Chris'));
    assert.equal(stranger.cancelled, false);
    assert.equal(stranger.refusal, 'not_allowed');
    assert.equal(task(KITCHEN).status, 'completed');

    // La personne concernée annule (role responsible).
    const concerned = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno'));
    assert.equal(concerned.cancelled, true);
    assert.equal(task(KITCHEN).status, 'pending');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hk_task_attestations').get().n, 0);

    const [reversal] = reversals();
    assert.equal(reversal.role, 'responsible');
    assert.equal(reversal.original_event_key, `attest:${KITCHEN}`);
    assert.equal(JSON.parse(reversal.attestation_json).witness, 'Alex');
    assert.equal(JSON.parse(reversal.before_json).status, 'completed');

    // Nouvelle attestation : l'ancienne UNIQUE(task_id) ne bloque plus.
    assert.equal(call('attest_cleaning_task_done',
      { task_code: 'kitchen', responsible_name: 'Bruno' }, ctx('Chris')).done, true);

    // Le témoin (Chris) annule la sienne.
    const witness = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Chris'));
    assert.equal(witness.cancelled, true);
    assert.deepEqual(reversals().map((r) => [r.generation, r.role]),
      [[0, 'responsible'], [1, 'witness']]);
    assert.deepEqual(eventKeys(), [`attest:${KITCHEN}`, `attest:${KITCHEN}:g1`]);
  });

  test('délai : jusqu\'au lendemain 23:59, puis texte fixe', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));

    at(t, '2026-12-16T00:00:00+01:00');
    const late = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno'));
    assert.equal(late.cancelled, false);
    assert.equal(late.refusal, 'cancel_window_passed');
    assert.equal(late.message, CANCEL_TOO_LATE_TEXT);
    assert.equal(task(KITCHEN).status, 'completed');
    assert.deepEqual(reversals(), []);

    at(t, '2026-12-15T23:59:00+01:00');
    assert.equal(call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno')).cancelled, true);
  });

  test('l\'aspirateur ne s\'annule pas si la serpillière du même cycle est faite', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'vacuum_deep' }, ctx('Bruno'));
    call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris'));

    const refused = call('cancel_done_declaration', { subject: 'vacuum_deep' }, ctx('Bruno'));
    assert.equal(refused.cancelled, false);
    assert.equal(refused.refusal, 'mop_depends_on_vacuum');
    assert.equal(refused.message, MOP_DEPENDS_TEXT);
    assert.equal(task(VACUUM).status, 'completed');
    assert.deepEqual(reversals(), []);

    // Serpillière annulée d'abord, puis l'aspirateur.
    assert.equal(call('cancel_done_declaration', { subject: 'mop' }, ctx('Chris')).cancelled, true);
    assert.equal(task(MOP).status, 'pending');
    assert.equal(call('cancel_done_declaration', { subject: 'vacuum_deep' }, ctx('Bruno')).cancelled, true);
    assert.equal(task(VACUUM).status, 'pending');

    // Après annulation de l'aspirateur, la serpillière redevient refusée.
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris')).refusal,
      'mop_before_vacuum');
  });

  test('rien à annuler, tâche d\'un autre non déclarée, membre inconnu, paramètres libres', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');

    assert.equal(call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno')).refusal,
      'nothing_to_cancel');
    assert.equal(call('cancel_done_declaration', { subject: 'kitchen' }, ctx(null)).refusal, 'not_member');
    assert.equal(call('cancel_done_declaration', { subject: 'kitchen', cycle: 'x' }, ctx('Bruno')).error,
      'Paramètres invalides.');

    // La tâche d'Alex déclarée par Alex : Bruno ne peut pas l'annuler.
    call('declare_my_cleaning_task_done', { task_code: 'bathroom' }, ctx('Alex'));
    assert.equal(call('cancel_done_declaration', { subject: 'bathroom' }, ctx('Bruno')).refusal,
      'not_allowed');
    assert.equal(task('cleaning:2026-12-13:bathroom').status, 'completed');
  });

  test('la table E3 absente : annulation fermée, rien ne change', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    db.exec('DROP TABLE hk_completion_reversals');

    assert.deepEqual(call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno')),
      { error: 'Cet outil n’est pas disponible pour le moment.' });
    assert.equal(task(KITCHEN).status, 'completed');
    // Et un « c'est fait » reste possible sur une autre tâche.
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'bathroom' }, ctx('Alex')).done, true);
  });

  test('tentative d\'annulation en groupe : refusée', (t) => {
    cancelOn();
    at(t, '2026-12-14T10:00:00+01:00');
    call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    assert.match(call('cancel_done_declaration', { subject: 'kitchen' },
      ctx('Bruno', { isGroup: true })).error, /privée/);
    assert.equal(task(KITCHEN).status, 'completed');
  });
});
