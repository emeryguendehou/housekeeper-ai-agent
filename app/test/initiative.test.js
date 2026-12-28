// Initiatives du bot (phase 6d, F8a) et transport des échanges (F7a) :
// plan docs/architecture/phase6d-f7-f8-c2-c3.md sections 3 et 4.
//
//  1. Règles pures : cas d'une clé, dimanche suivant, fenêtre glissante.
//  2. Revalidation à l'envoi (initiativeProblem) : tâche encore en retard,
//     mauvais jour, mauvais responsable, rappel de ménage prévu, préférence.
//  3. Transport (faux WhatsApp, horloge injectée) : interrupteurs éteints,
//     un cas allumé seulement, 1 par jour, 3 sur 7 jours glissants, privé
//     seulement, état changé, une seule fois, aucun message sans accord.
//  4. Messages d'échange : plafond propre hors du plafond des obligations,
//     demande expirée ou retirée écartée.
// Aucun réseau, aucun envoi réel, numéros fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { RECIPIENT_GAP_ENV, createProductionOutboxSender } from '../src/productionOutboxSender.js';
import {
  EXTRA_KINDS,
  KIND_OBLIGATIONS,
  PRIVATE_ONLY_KINDS
} from '../src/obligationOutbox.js';
import {
  ALL_CASES,
  INITIATIVE_CASES,
  caseOfKey,
  initiativeCapProblem,
  initiativeProblem,
  nextSundayAfter,
  readInitiativeConfig,
  switchOfCase,
  windowStart
} from '../src/initiative.js';
import { FIXTURES, OB_SCHEMA, OBLIGATIONS_FILE, CONFIG_DIR } from './obligationsHelpers.js';

const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const PARITY = JSON.parse(readFileSync(join(FIXTURES, 'agreements_cases.json'), 'utf8')).initiative_parity;

const GROUP = '120363000000000000@g.us';
const JID = {
  1: '33600000001@s.whatsapp.net',
  2: '33600000002@s.whatsapp.net',
  3: '33600000003@s.whatsapp.net'
};
const MEMBER = { Alex: 1, Bruno: 2, Chris: 3 };
const CONFIG = readInitiativeConfig(join(CONFIG_DIR, 'initiative.json'));

let dir;
let dbFile;

function sql(query, ...params) {
  const db = new DatabaseSync(dbFile);

  try {
    return /^\s*select/i.test(query)
      ? db.prepare(query).all(...params).map((r) => ({ ...r }))
      : db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

function switches(names, enabled = true) {
  sql(`INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json,
         reason, token, applied_at) VALUES ('op-test', 'switch', '{}', 't', 't', 'x')`);

  for (const name of names) {
    sql(`INSERT INTO ob_switches (name, enabled, operation_key, updated_at)
         VALUES (?, ?, 'op-test', 'x')
         ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled`, name, enabled ? 1 : 0);
  }
}

const TRANSPORT = ['obligations.prepare', 'initiative', 'initiative.overdue_task', 'initiative.mop_blocked'];

function addTask(sunday, saturday, code, member, status = 'pending', completedAt = null) {
  sql(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
    created_at, updated_at, completed_at, completed_by) VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`,
  `cleaning:${sunday}:${code}`, code, member, `${saturday}T12:00:00+01:00`, status,
  completedAt, completedAt ? member : null);
}

// Cycle du 13/12 (échéance le samedi 19/12) : Alex n'a pas fait la salle de
// bain, Bruno l'aspirateur ; le reste est fait.
function seedCycle() {
  addTask('2026-12-13', '2026-12-19', 'bathroom', 'Alex');
  addTask('2026-12-13', '2026-12-19', 'toilets', 'Alex', 'completed', '2026-12-19T09:00:00+01:00');
  addTask('2026-12-13', '2026-12-19', 'kitchen', 'Bruno', 'completed', '2026-12-18T20:00:00+01:00');
  addTask('2026-12-13', '2026-12-19', 'vacuum_deep', 'Bruno');
  addTask('2026-12-13', '2026-12-19', 'common', 'Chris', 'completed', '2026-12-19T19:00:00+01:00');
  addTask('2026-12-13', '2026-12-19', 'mop', 'Chris', 'completed', '2026-12-19T19:30:00+01:00');
}

// Cycle du 27/12 avec échéance avancée au mercredi 30/12 (veille mardi 29/12,
// jour sans rappel de ménage) : Alex doit la serpillière, Chris
// l'aspirateur pas encore passé.
function seedMopCycle() {
  sql(`INSERT OR IGNORE INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
       VALUES ('k', 'override', '{}', 'r', 't', 'x')`);
  sql(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
       VALUES ('2026-12-27', '2026-12-30', 'holiday', 'k', 'x')`);

  for (const [code, member] of [
    ['kitchen', 'Alex'], ['mop', 'Alex'], ['common', 'Bruno'], ['toilets', 'Bruno'],
    ['bathroom', 'Chris'], ['vacuum_deep', 'Chris']
  ]) addTask('2026-12-27', '2027-01-02', code, member);
}

const overdueRef = (code, member) => `overdue_task|2026-12-13|${code}|${member}|2026-12-19`;
const overdueKey = (code, member) => `ob:initiative:overdue_task:2026-12-20_${code}:m${MEMBER[member]}`;
const mopRef = (member) => `mop_blocked|2026-12-27|${member}|2026-12-30`;
const mopKey = (member) => `ob:initiative:mop_blocked:2026-12-27:m${MEMBER[member]}`;

function plantRow({
  key, obligation = 'initiative', kind = 'initiative', member, day, notBefore = '10:00',
  stateRef, body = 'Le texte du message.', audience = 'member', priority = 0,
  status = 'planned', sentAt = null, createdBy = 'scheduler'
}) {
  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,
         delivery_day, not_before, state_ref, body, preference_scope, priority,
         created_by, status, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'x', 'x')`,
  key, obligation, kind, audience, audience === 'group' ? null : MEMBER[member], day,
  notBefore, stateRef, body, priority, createdBy, status, sentAt);
}

const plantOverdue = (code, member, day = '2026-12-20', extra = {}) => plantRow({
  key: overdueKey(code, member), member, day, stateRef: overdueRef(code, member),
  body: 'Ta tâche du grand ménage n\'a pas été notée comme faite.', ...extra
});

const statuses = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
    .map((r) => [r.delivery_key, `${r.status}${r.status_reason ? `:${r.status_reason}` : ''}`])
);

function makeSender({ at, overrides = {}, instanceId = 'instance-a' } = {}) {
  const sent = [];
  const clock = { value: new Date(at) };

  const sender = createProductionOutboxSender({
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, text: content.text, messageId: options?.messageId });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: {
      HOUSEKEEPER_DELIVERY_MODE: 'live',
      HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
      HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
      HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
      [RECIPIENT_GAP_ENV]: '0',
      ...overrides
    },
    clock: () => clock.value,
    sleep: async () => {},
    instanceId,
    obligationsFile: OBLIGATIONS_FILE,
    logger: { log: () => {} }
  });

  return { sender, sent, clock };
}

const savedEnv = {
  initiative: process.env.HOUSEKEEPER_INITIATIVE_FILE,
  agreements: process.env.HOUSEKEEPER_AGREEMENTS_FILE
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-initiative-'));
  dbFile = join(dir, 'test.sqlite');
  process.env.HOUSEKEEPER_INITIATIVE_FILE = join(CONFIG_DIR, 'initiative.json');
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');

  const db = new DatabaseSync(dbFile);

  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);
  db.exec(AGREEMENTS_SCHEMA);

  for (const [id, name] of [[1, 'Alex'], [2, 'Bruno'], [3, 'Chris']]) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
      .run(id, name, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status,
      private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  db.close();
  seedCycle();
});

afterEach(async () => {
  for (const [name, value] of [
    ['HOUSEKEEPER_INITIATIVE_FILE', savedEnv.initiative],
    ['HOUSEKEEPER_AGREEMENTS_FILE', savedEnv.agreements]
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  await rm(dir, { recursive: true, force: true });
});

// ============================================================
// 1. RÈGLES PURES
// ============================================================

describe('F8a : règles pures', () => {
  test('cas d\'une clé de livraison', () => {
    assert.equal(caseOfKey('ob:initiative:overdue_task:2026-12-20_bathroom:m1'), 'overdue_task');
    assert.equal(caseOfKey('ob:initiative:mop_blocked:2026-12-27:m3'), 'mop_blocked');
    assert.equal(caseOfKey('ob:initiative:inconnu:2026-12-27:m3'), null);
    assert.equal(caseOfKey('ob:laundry:nudge:2026-12-27:m3'), null);
    assert.equal(caseOfKey('ob:initiative:overdue_task:x'), null);
    assert.deepEqual([...INITIATIVE_CASES], ['overdue_task', 'mop_blocked']);
    assert.equal(ALL_CASES.length, 5);
  });

  test('dimanche suivant et fenêtre de 7 jours', () => {
    assert.equal(nextSundayAfter('2026-12-19'), '2026-12-20');
    assert.equal(nextSundayAfter('2026-12-20'), '2026-12-27');
    assert.equal(nextSundayAfter('2026-12-14'), '2026-12-20');
    assert.equal(nextSundayAfter('2026-12-30'), '2027-01-03');
    assert.equal(windowStart('2026-12-20'), '2026-12-14');
  });

  test('config/initiative.json : valeurs retenues', () => {
    assert.equal(CONFIG.max_per_member_per_day, 1);
    assert.equal(CONFIG.max_per_member_per_7_days, 3);
    assert.deepEqual(CONFIG.preference_blocks, ['overdue_task', 'mop_blocked']);
    assert.equal(CONFIG.mop_blocked.skip_when_cleaning_reminder, true);
    assert.equal(CONFIG.overdue_task.repeat, 'once');
  });

  test('les nouveaux types sont reconnus par le transport', () => {
    assert.deepEqual([...EXTRA_KINDS].sort(), ['agreement_request', 'agreement_result', 'initiative']);
    assert.equal('initiative' in KIND_OBLIGATIONS, false);
    assert.equal(PRIVATE_ONLY_KINDS.includes('initiative'), false);
  });
});

// ============================================================
// 2. REVALIDATION À L'ENVOI
// ============================================================

describe('F8a : revalidation de l\'état à l\'envoi', () => {
  const db = () => new DatabaseSync(dbFile);
  const check = (row, today) => {
    const handle = db();

    try { return initiativeProblem(handle, row, today, CONFIG); } finally { handle.close(); }
  };
  const row = (key, stateRef) => ({ delivery_key: key, state_ref: stateRef, member_id: 1 });

  test('tâche en retard le dimanche suivant : voulu', () => {
    assert.equal(check(row(overdueKey('bathroom', 'Alex'), overdueRef('bathroom', 'Alex')), '2026-12-20'), null);
    assert.equal(check(row(overdueKey('vacuum_deep', 'Bruno'), overdueRef('vacuum_deep', 'Bruno')), '2026-12-20'), null);
  });

  test('autre jour que le dimanche suivant l\'échéance : écarté', () => {
    const alex = row(overdueKey('bathroom', 'Alex'), overdueRef('bathroom', 'Alex'));

    for (const day of ['2026-12-19', '2026-12-21', '2026-12-27']) {
      assert.equal(check(alex, day), 'state_changed', day);
    }
  });

  test('tâche faite, mauvais responsable, échéance modifiée ou état forgé : écarté', () => {
    sql("UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-19T23:00:00+01:00', completed_by = 'Alex' WHERE id = 'cleaning:2026-12-13:bathroom'");

    assert.equal(check(row(overdueKey('bathroom', 'Alex'), overdueRef('bathroom', 'Alex')), '2026-12-20'), 'state_changed');
    assert.equal(check(row(overdueKey('vacuum_deep', 'Bruno'), overdueRef('vacuum_deep', 'Chris')), '2026-12-20'), 'state_changed');
    assert.equal(check(row(overdueKey('vacuum_deep', 'Bruno'), 'overdue_task|2026-12-13|vacuum_deep|Bruno|2026-12-18'), '2026-12-20'), 'state_changed');
    assert.equal(check(row(overdueKey('vacuum_deep', 'Bruno'), 'mop_blocked|2026-12-13|Bruno|2026-12-19'), '2026-12-20'), 'state_changed');
    assert.equal(check(row(overdueKey('vacuum_deep', 'Bruno'), 'n\'importe quoi'), '2026-12-20'), 'state_changed');
    assert.equal(check(row('ob:initiative:inconnu:x:m1', 'x'), '2026-12-20'), 'state_changed');
  });

  test('préférence de rappel coupée : écarté pour les cas listés, jamais pour les autres', () => {
    sql(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date, weekday,
           reason, source_message_key, created_at)
         VALUES (?, 'mute', 'single_date', '2026-12-20', '2026-12-20', NULL, '', 'k1', 'x')`, JID[1]);

    const alex = row(overdueKey('bathroom', 'Alex'), overdueRef('bathroom', 'Alex'));

    assert.equal(check(alex, '2026-12-20'), 'preference_off');
    assert.equal(
      initiativeProblem(db(), alex, '2026-12-20', { ...CONFIG, preference_blocks: [] }),
      null
    );
  });

  test('serpillière en attente de l\'aspirateur la veille de l\'échéance', () => {
    seedMopCycle();

    // Chris doit l'aspirateur, la serpillière d'Alex attend.
    const chris = row(mopKey('Chris'), mopRef('Chris'));

    assert.equal(check(chris, '2026-12-29'), null);
    assert.equal(check(chris, '2026-12-28'), 'state_changed');
    assert.equal(check(chris, '2026-12-30'), 'state_changed');
    assert.equal(check(row(mopKey('Alex'), mopRef('Alex')), '2026-12-29'), 'state_changed');

    // Aspirateur passé : la serpillière n'attend plus.
    sql("UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-29T08:00:00+01:00', completed_by = 'Chris' WHERE id = 'cleaning:2026-12-27:vacuum_deep'");
    assert.equal(check(chris, '2026-12-29'), 'state_changed');
  });

  test('plafonds : 1 par jour, 3 sur 7 jours glissants, hors le message lui-même', () => {
    const sentRow = (day, n) => plantRow({
      key: `ob:initiative:overdue_task:${day}_t${n}:m1`, member: 'Alex', day,
      stateRef: 'x', status: 'sent', sentAt: 'x'
    });
    const handle = db();
    const candidate = { delivery_key: 'ob:initiative:overdue_task:cand:m1', member_id: 1, delivery_day: '2026-12-20' };

    assert.equal(initiativeCapProblem(handle, candidate, CONFIG), null);

    sentRow('2026-12-17', 1);
    sentRow('2026-12-14', 2);
    assert.equal(initiativeCapProblem(handle, candidate, CONFIG), null);

    // 13/12 est hors fenêtre (14 au 20).
    sentRow('2026-12-13', 3);
    assert.equal(initiativeCapProblem(handle, candidate, CONFIG), null);

    sentRow('2026-12-16', 4);
    assert.equal(initiativeCapProblem(handle, candidate, CONFIG), 'initiative_cap_week');

    sentRow('2026-12-20', 5);
    assert.equal(initiativeCapProblem(handle, candidate, CONFIG), 'initiative_cap_day');

    // Une autre personne n'est pas concernée.
    assert.equal(initiativeCapProblem(handle, { ...candidate, member_id: 2 }, CONFIG), null);
    handle.close();
  });
});

// ============================================================
// 3. TRANSPORT
// ============================================================

describe('F8a : transport des initiatives', () => {
  const SUNDAY_10 = '2026-12-20T10:00:00+01:00';

  test('interrupteurs éteints : rien n\'est envoyé, la ligne reste planifiée', async () => {
    plantOverdue('bathroom', 'Alex');

    const none = makeSender({ at: SUNDAY_10 });

    await none.sender.tick();
    assert.deepEqual(none.sent, []);

    // Maître des obligations seul, puis initiative seul : toujours rien.
    switches(['obligations.prepare']);
    await makeSender({ at: SUNDAY_10 }).sender.tick();
    assert.deepEqual(statuses(), { [overdueKey('bathroom', 'Alex')]: 'planned' });

    switches(['obligations.prepare'], false);
    switches(['initiative', 'initiative.overdue_task']);

    const initiativeOnly = makeSender({ at: SUNDAY_10 });

    await initiativeOnly.sender.tick();
    assert.deepEqual(initiativeOnly.sent, []);

    // Maître d'initiative allumé sans aucun cas : rien non plus.
    switches(['obligations.prepare']);
    switches(['initiative.overdue_task'], false);

    const noCase = makeSender({ at: SUNDAY_10 });

    await noCase.sender.tick();
    assert.deepEqual(noCase.sent, []);
    assert.deepEqual(statuses(), { [overdueKey('bathroom', 'Alex')]: 'planned' });
  });

  test('allumé : envoyé en privé à l\'heure, jamais avant 10:00', async () => {
    switches(TRANSPORT);
    plantOverdue('bathroom', 'Alex');

    const early = makeSender({ at: '2026-12-20T09:30:00+01:00' });

    await early.sender.tick();
    assert.deepEqual(early.sent, []);

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[1]);
    assert.equal(sent[0].text.includes(':'), false);
    assert.equal(statuses()[overdueKey('bathroom', 'Alex')], 'sent');

    // Idempotence : un second passage ne renvoie rien.
    await sender.tick();
    assert.equal(sent.length, 1);
  });

  test('un cas éteint reste en attente pendant que l\'autre part', async () => {
    switches(TRANSPORT);
    switches(['initiative.mop_blocked'], false);
    seedMopCycle();
    plantOverdue('bathroom', 'Alex');
    plantRow({
      key: mopKey('Chris'), member: 'Chris', day: '2026-12-29', stateRef: mopRef('Chris'),
      body: 'La serpillière attend.'
    });

    const sunday = makeSender({ at: SUNDAY_10 });

    await sunday.sender.tick();
    assert.equal(sunday.sent.length, 1);

    const tuesday = makeSender({ at: '2026-12-29T10:00:00+01:00' });

    await tuesday.sender.tick();
    assert.equal(tuesday.sent.length, 0);
    assert.equal(statuses()[mopKey('Chris')], 'planned');

    switches(['initiative.mop_blocked']);
    await tuesday.sender.tick();
    assert.equal(tuesday.sent.length, 1);
    assert.equal(tuesday.sent[0].jid, JID[3]);
  });

  test('un seul message par personne et par jour, l\'autre est écarté', async () => {
    switches(TRANSPORT);
    // Alex a deux tâches en retard le même dimanche (cas d'école).
    addTask('2026-12-13', '2026-12-19', 'extra', 'Alex');
    plantOverdue('bathroom', 'Alex');
    plantOverdue('extra', 'Alex');

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    await sender.tick();

    assert.equal(sent.length, 1);

    const state = Object.values(statuses());

    assert.equal(state.filter((s) => s === 'sent').length, 1);
    assert.equal(state.filter((s) => s === 'skipped:state_changed' || s === 'skipped:initiative_cap_day').length, 1);
  });

  test('3 initiatives sur 7 jours : la quatrième est écartée', async () => {
    switches(TRANSPORT);

    for (const [day, n] of [['2026-12-15', 1], ['2026-12-17', 2], ['2026-12-19', 3]]) {
      plantRow({
        key: `ob:initiative:overdue_task:${day}_old${n}:m2`, member: 'Bruno', day,
        stateRef: 'x', status: 'sent', sentAt: 'x'
      });
    }

    plantOverdue('vacuum_deep', 'Bruno');

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[overdueKey('vacuum_deep', 'Bruno')], 'skipped:initiative_cap_week');
  });

  test('tâche faite entre-temps : écartée, rien d\'envoyé', async () => {
    switches(TRANSPORT);
    plantOverdue('bathroom', 'Alex');
    sql("UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-20T09:00:00+01:00', completed_by = 'Alex' WHERE id = 'cleaning:2026-12-13:bathroom'");

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[overdueKey('bathroom', 'Alex')], 'skipped:state_changed');
  });

  test('jamais dans le groupe, jamais sans membre, jamais avec un deux-points', async () => {
    switches(TRANSPORT);
    plantRow({
      key: 'ob:initiative:overdue_task:2026-12-20_group:m0', member: 'Alex', day: '2026-12-20',
      stateRef: overdueRef('bathroom', 'Alex'), audience: 'group'
    });

    // Le schéma refuse déjà un texte avec deux-points.
    assert.throws(() => plantOverdue('bathroom', 'Alex', '2026-12-20', { body: 'Attention : en retard.' }), /CHECK/);

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()['ob:initiative:overdue_task:2026-12-20_group:m0'], 'skipped:invalid_audience');
  });

  test('préférence coupée : écarté', async () => {
    switches(TRANSPORT);
    plantOverdue('bathroom', 'Alex');
    sql(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date, weekday,
           reason, source_message_key, created_at)
         VALUES (?, 'mute', 'single_date', '2026-12-20', '2026-12-20', NULL, '', 'k1', 'x')`, JID[1]);

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[overdueKey('bathroom', 'Alex')], 'skipped:preference_off');
  });

  test('configuration illisible : écarté, rien d\'envoyé', async () => {
    switches(TRANSPORT);
    plantOverdue('bathroom', 'Alex');
    process.env.HOUSEKEEPER_INITIATIVE_FILE = join(dir, 'absent.json');

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[overdueKey('bathroom', 'Alex')], 'skipped:config_error');
  });

  test('un message de rappel du ménage ne compte pas contre un autre type : le plafond de 3 est commun', async () => {
    switches(TRANSPORT);
    switches(['cleaning.reminders']);

    // Trois messages d'obligations déjà partis pour Alex ce dimanche.
    for (const n of [1, 2, 3]) {
      plantRow({
        key: `ob:laundry:nudge:2026-12-20x${n}:m1`, obligation: 'laundry', kind: 'turn_nudge',
        member: 'Alex', day: '2026-12-20', stateRef: 'x', status: 'sent', sentAt: 'x'
      });
    }

    plantOverdue('bathroom', 'Alex');

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[overdueKey('bathroom', 'Alex')], 'skipped:daily_cap');
  });
});

// ============================================================
// 4. MESSAGES D'ÉCHANGE
// ============================================================

describe('E02 2.3 : relance à plusieurs tâches, une ligne par tâche', () => {
  const SUNDAY_10 = '2026-12-20T10:00:00+01:00';
  const KEY = 'ob:initiative:overdue_task:2026-12-13:m1';
  // Même texte que engine/obligation_texts.py (retours à la ligne, aucun deux-points).
  const BODY = 'Alex, ces tâches du grand ménage n\'ont pas été notées comme faites.\n'
    + '- salle de bain et textiles\n- toilettes\nSi c\'est fait, dis-le-moi ici.';

  function plantNew() {
    // Les toilettes aussi sont en retard : la première tâche citée est la salle de bain.
    sql("UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE id = 'cleaning:2026-12-13:toilets'");
    plantRow({
      key: KEY, member: 'Alex', day: '2026-12-20', stateRef: overdueRef('bathroom', 'Alex'), body: BODY
    });
  }

  test('le texte à plusieurs lignes et la clé du nouveau format passent la vérification et partent tels quels', async () => {
    switches(TRANSPORT);
    plantNew();

    const handle = new DatabaseSync(dbFile);

    try {
      assert.equal(initiativeProblem(handle, { delivery_key: KEY, state_ref: overdueRef('bathroom', 'Alex'), member_id: 1 }, '2026-12-20', CONFIG), null);
    } finally {
      handle.close();
    }

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[1]);
    // L'agent remplace le prénom en tête par « Bonjour Alex. » sur une ligne à part, les lignes de la
    // liste passent telles quelles.
    assert.equal(sent[0].text, BODY.replace('Alex, ces', 'Bonjour Alex.\nCes'));
    assert.equal(sent[0].text.includes(':'), false);
    assert.equal(statuses()[KEY], 'sent');

    await sender.tick();
    assert.equal(sent.length, 1);
  });

  test('la première tâche citée déclarée faite avant l\'envoi : toute la relance est écartée (limite connue)', async () => {
    switches(TRANSPORT);
    plantNew();
    sql("UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-20T09:50:00+01:00', completed_by = 'Alex' WHERE id = 'cleaning:2026-12-13:bathroom'");

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[KEY], 'skipped:state_changed');
  });

  test('une autre tâche citée déclarée faite : la relance part quand même', async () => {
    switches(TRANSPORT);
    plantNew();
    sql("UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-20T09:50:00+01:00', completed_by = 'Alex' WHERE id = 'cleaning:2026-12-13:toilets'");

    const { sender, sent } = makeSender({ at: SUNDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(statuses()[KEY], 'sent');
  });
});

describe('F7a : transport des messages d\'échange', () => {
  const TUESDAY_10 = '2026-12-15T10:00:00+01:00';
  const EXCHANGE = ['obligations.prepare', 'agreements', 'agreements.shutters'];

  function plantAgreement({ id = 1, status = 'pending', expires = '2026-12-16T09:00:00.000Z', required = [3], proposer = 2 } = {}) {
    sql(`INSERT INTO hk_agreements (id, agreement_key, kind, proposer_member_id, payload_json,
           targets_json, required_json, approval_mode, status, expires_at, source, source_ref,
           created_at, updated_at)
         VALUES (?, ?, 'shutters_replace', ?, ?, '["shutters:2026-12-19"]', ?, 'counterparty', ?, ?,
           'private', ?, 'x', 'x')`,
    id, `agr:${'a'.repeat(31)}${id}:shutters_replace`, proposer,
    JSON.stringify({ moves: [{ day: '2026-12-19', from: proposer, to: 3 }], counterparty: 3 }),
    JSON.stringify(required), status, expires, `${'b'.repeat(31)}${id}`);
  }

  const plantRequest = (id, member, extra = {}) => plantRow({
    key: `ob:agreements:request:${id}:m${MEMBER[member]}`, obligation: 'agreements',
    kind: 'agreement_request', member, day: '2026-12-15', stateRef: `agreement|${id}|pending`,
    body: 'Bruno te propose de prendre les volets samedi.', createdBy: 'agent', ...extra
  });

  test('éteint : en attente ; allumé : envoyé au votant seulement', async () => {
    plantAgreement();
    plantRequest(1, 'Chris');

    const off = makeSender({ at: TUESDAY_10 });

    await off.sender.tick();
    assert.deepEqual(off.sent, []);

    switches(EXCHANGE);

    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[3]);
    assert.equal(Object.values(statuses())[0], 'sent');
  });

  test('un seul sous-interrupteur allumé : rien', async () => {
    plantAgreement();
    plantRequest(1, 'Chris');
    switches(['obligations.prepare', 'agreements']);

    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    await sender.tick();
    assert.deepEqual(sent, []);
  });

  test('F7b : chaque message suit le sous-interrupteur de sa demande', async () => {
    sql(`INSERT INTO hk_agreements (id, agreement_key, kind, proposer_member_id, payload_json,
           targets_json, required_json, approval_mode, status, expires_at, source, source_ref,
           created_at, updated_at)
         VALUES (7, ?, 'cleaning_swap', 2, '{"counterparty":3}', '[]', '[3]', 'counterparty',
           'pending', '2026-12-16T09:00:00.000Z', 'private', ?, 'x', 'x')`,
    `agr:${'c'.repeat(32)}:cleaning_swap:bathroom`, 'd'.repeat(32));
    plantRequest(7, 'Chris');

    // Volets allumés, grand ménage éteint : le message attend.
    switches(EXCHANGE);
    const off = makeSender({ at: TUESDAY_10 });

    await off.sender.tick();
    assert.deepEqual(off.sent, []);
    assert.equal(Object.values(statuses())[0], 'planned');

    // Grand ménage allumé, volets éteints : il part.
    switches(['agreements.shutters'], false);
    switches(['agreements.cleaning']);
    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[3]);
  });

  test('demande expirée, retirée ou déjà tranchée : écartée, aucun message', async () => {
    switches(EXCHANGE);
    plantAgreement({ id: 1, expires: '2026-12-15T08:00:00.000Z' });
    plantAgreement({ id: 2, status: 'withdrawn' });
    plantAgreement({ id: 3, status: 'applied' });
    plantRequest(1, 'Chris');
    plantRequest(2, 'Chris');
    plantRequest(3, 'Chris');

    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    await sender.tick();
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.deepEqual(Object.values(statuses()).map((s) => s.split(':')[0]), ['skipped', 'skipped', 'skipped']);
  });

  test('message de résultat envoyé tel quel, jamais dans le groupe', async () => {
    switches(EXCHANGE);
    plantAgreement({ status: 'applied' });
    plantRow({
      key: 'ob:agreements:result:1:m2', obligation: 'agreements', kind: 'agreement_result',
      member: 'Bruno', day: '2026-12-15', stateRef: 'agreement|1|applied',
      body: 'C\'est fait, Chris ouvre les volets samedi à ta place.', createdBy: 'agent'
    });
    plantRow({
      key: 'ob:agreements:result:1:m0', obligation: 'agreements', kind: 'agreement_result',
      member: 'Bruno', day: '2026-12-15', stateRef: 'agreement|1|applied',
      body: 'Dans le groupe.', createdBy: 'agent', audience: 'group'
    });

    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[2]);
    assert.equal(statuses()['ob:agreements:result:1:m0'], 'skipped:invalid_audience');
  });

  test('plafond propre des échanges (4 par jour), hors du plafond des obligations', async () => {
    switches(EXCHANGE);

    for (let id = 1; id <= 5; id += 1) {
      plantAgreement({ id, required: [3] });
      plantRequest(id, 'Chris');
    }

    const { sender, sent } = makeSender({ at: TUESDAY_10 });

    for (let i = 0; i < 6; i += 1) await sender.tick();

    assert.equal(sent.length, 4);
    assert.equal(Object.values(statuses()).filter((s) => s === 'skipped:agreement_daily_cap').length, 1);
  });

  test('les échanges ne comptent pas dans le plafond des 3 messages d\'obligations', async () => {
    switches([...EXCHANGE, 'initiative', 'initiative.overdue_task']);

    // Quatre messages d'échange déjà partis pour Alex ce dimanche.
    for (let id = 1; id <= 3; id += 1) {
      plantRow({
        key: `ob:agreements:request:${id}:m1`, obligation: 'agreements', kind: 'agreement_request',
        member: 'Alex', day: '2026-12-20', stateRef: `agreement|${id}|pending`, status: 'sent',
        sentAt: 'x', createdBy: 'agent'
      });
    }

    plantOverdue('bathroom', 'Alex');

    const { sender, sent } = makeSender({ at: '2026-12-20T10:00:00+01:00' });

    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[1]);
  });
});

// ============================================================
// 5. PARITÉ AVEC PYTHON (détection jour par jour)
// ============================================================

describe('F8a : parité avec Python', () => {
  test('mêmes initiatives voulues, jour par jour, que initiative_prepare.py', () => {
    const db = new DatabaseSync(':memory:');

    db.exec(SCHEMA);

    for (const id of [1, 2, 3]) {
      db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
        .run(id, ['Alex', 'Bruno', 'Chris'][id - 1], JID[id]);
    }

    db.exec(`INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
      VALUES ('k', 'override', '{}', 'r', 't', 'x')`);

    for (const o of PARITY.overrides) {
      db.prepare(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
        VALUES (?, ?, ?, 'k', 'x')`).run(o.cycle_sunday, o.deadline_day, o.kind);
    }

    for (const t of PARITY.tasks) {
      db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
        created_at, updated_at, completed_at, completed_by) VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`)
        .run(t.id, t.task_code, t.assigned_to, t.due_at, t.status, t.completed_at, t.completed_by);
    }

    // Candidats : toute tâche en retard possible, toute serpillière en attente.
    const deadlineOf = Object.fromEntries(PARITY.overrides.map((o) => [o.cycle_sunday, o.deadline_day]));
    const candidates = [];

    for (const t of PARITY.tasks) {
      const [, sunday, code] = t.id.split(':');
      const saturday = t.due_at.slice(0, 10);
      const deadline = deadlineOf[sunday] ?? saturday;

      candidates.push({
        key: `ob:initiative:overdue_task:x_${code}:m1`,
        ref: `overdue_task|${sunday}|${code}|${t.assigned_to}|${deadline}`
      });

      if (code === 'vacuum_deep') {
        candidates.push({
          key: 'ob:initiative:mop_blocked:x:m1',
          ref: `mop_blocked|${sunday}|${t.assigned_to}|${deadline}`
        });
      }
    }

    let fired = 0;

    for (const entry of PARITY.days) {
      const valid = candidates
        .filter((c) => initiativeProblem(db, { delivery_key: c.key, state_ref: c.ref, member_id: 1 }, entry.day, CONFIG) === null)
        .map((c) => c.ref)
        .sort();

      assert.deepEqual(valid, entry.refs, entry.day);
      fired += valid.length;
    }

    assert.ok(fired >= 15);
    db.close();
  });
});

describe('F8a : noms de commutateurs', () => {
  test('un interrupteur par cas', () => {
    assert.equal(switchOfCase('overdue_task'), 'initiative.overdue_task');
    assert.equal(switchOfCase('mop_blocked'), 'initiative.mop_blocked');
  });
});
