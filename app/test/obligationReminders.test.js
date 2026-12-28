// Rappels des tours (phase 6, étapes E7, E9 et E10 ; décisions d'Alex du
// 10/12) : textiles du samedi, aspirateur d'entretien (3 à 4 jours),
// déséquilibre des poubelles et du lave-vaisselle.
//
// 1. Parité avec Python : la fixture tests/fixtures/obligation_reminder_cases.json
//    est générée par les règles Python ; ici on rejoue les mêmes cas avec les
//    règles JS (heures, semaines de grand ménage, samedis, cadence, écart).
// 2. Transport : faux sendMessage, horloge injectée, base temporaire au schéma
//    de production + tables ob_*. Interrupteurs éteints par défaut, envois
//    ambigus jamais renvoyés, plafond de 3 messages, espacement, rien dans
//    le groupe, message écarté si l'état a changé (tour pris, remise à zéro).
// Aucun réseau, aucun envoi réel, aucun numéro réel.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  RECIPIENT_GAP_ENV,
  createProductionOutboxSender
} from '../src/productionOutboxSender.js';
import {
  KIND_OBLIGATIONS,
  PRIVATE_ONLY_KINDS,
  expectedState,
  switchOf
} from '../src/obligationOutbox.js';
import {
  ConfigError,
  cadenceReminder,
  isGrandMenageWeek,
  latestBaseline,
  loadObligationConfig,
  parseRetardStateRef,
  reminderNotBefore,
  retardPosition,
  retardStateRef,
  saturdayTurn,
  stateOn,
  validateConfig
} from '../src/obligations.js';
import { FIXTURES, OB_SCHEMA, OBLIGATIONS_FILE } from './obligationsHelpers.js';

const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const REM = JSON.parse(
  readFileSync(join(FIXTURES, 'obligation_reminder_cases.json'), 'utf8')
);
const CONFIG = loadObligationConfig(OBLIGATIONS_FILE);

const GROUP = '120363000000000000@g.us';
const JID = {
  1: '33600000001@s.whatsapp.net',
  2: '33600000002@s.whatsapp.net',
  3: '33600000003@s.whatsapp.net'
};
const MEMBER = { Alex: 1, Bruno: 2, Chris: 3 };
const ALL_ON = [
  'obligations.prepare', 'laundry.reminders', 'vacuum_regular.reminders',
  'bins.retard', 'dishwasher.retard'
];

let dir;
let dbFile;

function sql(query, ...params) {
  const db = new DatabaseSync(dbFile);

  try {
    return /^\s*select/i.test(query)
      ? db.prepare(query).all(...params)
      : db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

function switchesOn(names = ALL_ON) {
  sql(`INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json,
         reason, token, applied_at) VALUES ('op-test', 'switch', '{}', 't', 't', 'x')`);

  for (const name of names) {
    sql(`INSERT INTO ob_switches (name, enabled, operation_key, updated_at)
         VALUES (?, 1, 'op-test', 'x')
         ON CONFLICT(name) DO UPDATE SET enabled = 1`, name);
  }
}

function switchOff(name) {
  sql('UPDATE ob_switches SET enabled = 0 WHERE name = ?', name);
}

// Événements du grand livre (id imposé : la fixture Python les numérote).
function plantEvents(events) {
  sql(`INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json,
         reason, token, applied_at) VALUES ('op-test', 'switch', '{}', 't', 't', 'x')`);

  for (const e of events) {
    sql(`INSERT OR IGNORE INTO ob_events (id, event_key, obligation, action, day,
           performed_by, declared_by, source, source_ref, created_at)
         VALUES (?, ?, ?, 'done', ?, ?, ?, 'private', ?, ?)`,
    e.id, `done:${e.obligation}:fx${e.id}`, e.obligation, e.day, e.performed_by,
    e.declared_by ?? e.performed_by, `fx${e.id}`, `${e.day}T09:00:00+01:00`);
  }
}

function voidEvent(id) {
  sql(`INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at)
       VALUES (?, 'Alex', 'admin', 'x')`, id);
}

let nextEventId = 1000;

function addEvent(obligation, member, day) {
  nextEventId += 1;
  plantEvents([{ id: nextEventId, obligation, performed_by: member, day }]);

  return nextEventId;
}

function plantRow({
  key, obligation, kind, member, day, notBefore, stateRef, body = 'Texte du rappel.',
  audience = 'member', priority = 0, status = 'planned', sentAt = null
}) {
  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,
         delivery_day, not_before, state_ref, body, preference_scope, priority,
         created_by, status, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduler', ?, ?, 'x', 'x')`,
  key, obligation, kind, audience, audience === 'group' ? null : MEMBER[member], day,
  notBefore, stateRef, body, obligation, priority, status, sentAt);
}

function statuses() {
  return Object.fromEntries(
    sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
      .map((r) => [r.delivery_key, `${r.status}${r.status_reason ? `:${r.status_reason}` : ''}`])
  );
}

const nudgeKey = (obligation, day, member) => `ob:${obligation}:nudge:${day}:m${MEMBER[member]}`;
const retardKey = (obligation, day, member) => `ob:${obligation}:retard:${day}:m${MEMBER[member]}`;

function env(overrides = {}) {
  return {
    HOUSEKEEPER_DELIVERY_MODE: 'live',
    HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
    HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
    HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
    [RECIPIENT_GAP_ENV]: '0',
    ...overrides
  };
}

function makeSender({
  at, overrides = {}, failOn = null, instanceId = 'instance-a'
} = {}) {
  const sent = [];
  const lines = [];
  const clock = { value: new Date(at) };

  const sender = createProductionOutboxSender({
    sendMessage: async (jid, content, options) => {
      if (failOn && failOn(jid, content)) {
        const error = new Error('échec simulé 3360000000123');
        error.name = 'TimeoutError';
        throw error;
      }

      sent.push({ jid, text: content.text, messageId: options?.messageId });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: env(overrides),
    clock: () => clock.value,
    sleep: async () => {},
    instanceId,
    obligationsFile: OBLIGATIONS_FILE,
    logger: { log: (...args) => lines.push(args.join(' ')) }
  });

  return { sender, sent, lines, clock };
}

const scenario = (list, name) => list.find((s) => s.name.startsWith(name));

// Trois tours d'Alex au lave-vaisselle : Bruno et Chris à 3 (fixture Python).
function plantThreeTurns() {
  const found = scenario(REM.retard, 'trois tours d\'Alex');
  plantEvents(found.events);

  return found;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-obreminders-'));
  dbFile = join(dir, 'test.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);

  for (const [id, name] of [[1, 'Alex'], [2, 'Bruno'], [3, 'Chris']]) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
      .run(id, name, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status,
      private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  db.close();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ============================================================
// PARITÉ PYTHON / JS
// ============================================================

describe('parité avec les règles Python (fixture partagée)', () => {
  test('heure de départ : 18:00 du lundi au vendredi, 10:00 le week-end', () => {
    for (const entry of REM.hours) {
      assert.equal(reminderNotBefore(CONFIG, entry.day), entry.not_before, entry.day);
    }

    assert.equal(reminderNotBefore(CONFIG, '2026-12-11'), '18:00'); // vendredi
    assert.equal(reminderNotBefore(CONFIG, '2026-12-12'), '10:00'); // samedi
    assert.equal(reminderNotBefore(CONFIG, '2026-12-13'), '10:00'); // dimanche
    assert.equal(reminderNotBefore(CONFIG, '2026-12-14'), '18:00'); // lundi
  });

  test('semaines de grand ménage (grille de 14 jours depuis le 29/11)', () => {
    for (const entry of REM.weeks) {
      assert.equal(isGrandMenageWeek(CONFIG, entry.day), entry.grand_menage_week, entry.day);
    }

    for (const day of ['2026-12-13', '2026-12-19', '2026-12-27', '2027-01-02', '2027-01-10']) {
      assert.equal(isGrandMenageWeek(CONFIG, day), true, day);
    }

    for (const day of ['2026-12-12', '2026-12-20', '2026-12-26', '2027-01-03', '2027-01-09']) {
      assert.equal(isGrandMenageWeek(CONFIG, day), false, day);
    }
  });

  test('textiles : mêmes samedis éligibles et même rotation', () => {
    for (const entry of REM.saturdays) {
      assert.deepEqual(saturdayTurn(CONFIG, 'laundry', entry.day), entry, entry.day);
    }

    const eligible = REM.saturdays.filter((e) => e.eligible).slice(0, 6);
    assert.deepEqual(eligible.map((e) => `${e.day} ${e.holder}`), [
      '2026-12-26 Bruno', '2027-01-09 Chris', '2027-01-23 Alex',
      '2027-02-06 Bruno', '2027-02-20 Chris', '2027-03-06 Alex'
    ]);
  });

  test('aspirateur d\'entretien : même rappel chaque jour de chaque scénario', () => {
    let checked = 0;

    for (const found of REM.cadence) {
      const { after, since } = latestBaseline(found.baselines, 'vacuum_regular');

      for (const entry of found.days) {
        assert.deepEqual(
          cadenceReminder(
            CONFIG, 'vacuum_regular', found.events, found.voided, after, entry.day,
            found.reminders, since
          ),
          entry.due, `${found.name} ${entry.day}`
        );
        checked += 1;
      }
    }

    assert.ok(checked > 50);
  });

  test('« prochain » : aspirateur et textiles comme côté Python', () => {
    for (const found of REM.states) {
      const state = stateOn(
        CONFIG, found.day, found.events, found.voided, [], [], found.reminders
      );

      assert.equal(state.vacuum_regular.prochain, found.vacuum, found.name);
      assert.equal(state.laundry.prochain, found.laundry, found.name);
      assert.equal(state.laundry.prochain_samedi, found.laundry_saturday, found.name);
    }

    assert.ok(REM.states.length >= 5);
  });

  test('déséquilibre : même position, même empreinte d\'état et même niveau', () => {
    for (const found of REM.retard) {
      for (const [member, position] of Object.entries(found.positions)) {
        const got = retardPosition(
          CONFIG, found.obligation, member, found.events, found.voided,
          found.baselines, found.day
        );

        assert.equal(got.level, position.level, `${found.name} ${member}`);
        assert.equal(got.stateRef, position.state_ref, `${found.name} ${member}`);
      }

      for (const candidate of found.candidates) {
        assert.equal(
          retardPosition(
            CONFIG, found.obligation, candidate.member, found.events, found.voided,
            found.baselines, found.day
          ).stateRef,
          candidate.state_ref, `${found.name} ${candidate.member}`
        );
        assert.ok(candidate.level >= CONFIG.retard.threshold);
      }
    }

    assert.equal(retardStateRef('Bruno', 0, 3, 0), 'Bruno|0|3|0');
    assert.deepEqual(parseRetardStateRef('Bruno|1|4|11'),
      { member: 'Bruno', faits: 1, top: 4, epoch: 11 });
    assert.equal(parseRetardStateRef('Bruno|x|4|0'), null);
    assert.equal(parseRetardStateRef('a|b'), null);
  });

  test('configuration : réglages des rappels validés comme côté Python', () => {
    assert.equal(CONFIG.retard.threshold, 3);
    assert.equal(CONFIG.retard.min_days_between_alerts, 3);
    assert.deepEqual(CONFIG.obligations.vacuum_regular.cadence,
      { first_day: 3, final_day: 4, start: '2026-12-10' });

    const refuse = (mutate) => {
      const copy = structuredClone(CONFIG);
      mutate(copy);
      assert.throws(() => validateConfig(copy), ConfigError);
    };

    refuse((c) => { c.send_windows.reminder_hours = { weekday: '09:00', weekend: '10:00' }; });
    refuse((c) => { c.send_windows.reminder_hours = { weekday: '18:00' }; });
    refuse((c) => { c.retard.min_days_between_alerts = 0; });
    refuse((c) => { c.retard.since = '30/11/2026'; });
    refuse((c) => { c.grand_menage.anchor = '2026-11-30'; });
    refuse((c) => { c.grand_menage.interval_days = 10; });
    refuse((c) => { c.obligations.laundry.saturday_rotation.anchor.day = '2026-12-27'; });
    refuse((c) => { c.obligations.laundry.saturday_rotation.anchor.day = '2027-01-02'; });
    refuse((c) => { delete c.grand_menage; });
    refuse((c) => { c.obligations.vacuum_regular.cadence = { first_day: 4, final_day: 3 }; });
    refuse((c) => { c.obligations.shutters.cadence = { first_day: 3, final_day: 4 }; });
    refuse((c) => { c.obligations.bins.saturday_rotation = { anchor: { day: 'x', member: 'Alex' } }; });
  });

  test('un type de message = un interrupteur, jamais un autre', () => {
    assert.equal(switchOf('laundry', 'turn_nudge'), 'laundry.reminders');
    assert.equal(switchOf('vacuum_regular', 'turn_nudge'), 'vacuum_regular.reminders');
    assert.equal(switchOf('bins', 'retard_alert'), 'bins.retard');
    assert.equal(switchOf('dishwasher', 'retard_alert'), 'dishwasher.retard');
    assert.deepEqual([...KIND_OBLIGATIONS.retard_alert], ['bins', 'dishwasher']);
    // E02 story 2.7 : les relances du jour et les rappels d'un passage partiel de l'aspirateur sont privés aussi.
    assert.deepEqual([...PRIVATE_ONLY_KINDS], ['turn_nudge', 'retard_alert', 'turn_relance', 'turn_partial']);
  });

  test('état attendu côté envoi : samedi inéligible, rien de dû, retard sous le seuil = null', () => {
    const nudge = { obligation: 'laundry', kind: 'turn_nudge' };

    assert.equal(
      expectedState(CONFIG, { ...nudge, delivery_day: '2026-12-26' }, {}).stateRef,
      'Bruno|2026-12-26'
    );
    assert.equal(expectedState(CONFIG, { ...nudge, delivery_day: '2027-01-02' }, {}), null);
    assert.equal(expectedState(CONFIG, { ...nudge, delivery_day: '2026-12-25' }, {}), null);

    const vacuum = { obligation: 'vacuum_regular', kind: 'turn_nudge' };
    assert.equal(expectedState(CONFIG, { ...vacuum, delivery_day: '2026-12-11' }, {
      events: [], voided: [], baselines: []
    }), null);

    const retard = { obligation: 'dishwasher', kind: 'retard_alert', delivery_day: '2026-12-13' };
    assert.equal(expectedState(CONFIG, retard, {
      events: [], voided: [], baselines: [], memberName: 'Bruno'
    }), null);
    assert.equal(expectedState(CONFIG, retard, { events: [] }), null);
  });
});

// ============================================================
// TRANSPORT : FERMÉ PAR DÉFAUT
// ============================================================

// Samedi 26/12 : Bruno a le tour des textiles (rotation du samedi) et Alex
// celui de l'aspirateur (Chris a passé l'aspirateur le 23/12), Bruno est en
// retard au lave-vaisselle et Chris aux poubelles (3 tours d'Alex).
const FOUR_DAY = '2026-12-26';
const FOUR_AT = `${FOUR_DAY}T10:00:00+01:00`;

function plantFour() {
  const three = plantThreeTurns();
  const bruno = three.candidates.find((c) => c.member === 'Bruno');

  plantEvents([1, 2, 3].map((i) => ({
    id: 2000 + i, obligation: 'bins', performed_by: 'Alex', day: `2026-12-1${i}`
  })));
  addEvent('vacuum_regular', 'Chris', '2026-12-23');

  plantRow({
    key: nudgeKey('laundry', FOUR_DAY, 'Bruno'), obligation: 'laundry',
    kind: 'turn_nudge', member: 'Bruno', day: FOUR_DAY, notBefore: '10:00',
    stateRef: 'Bruno|2026-12-26', body: 'Rappel des textiles.'
  });
  plantRow({
    key: nudgeKey('vacuum_regular', FOUR_DAY, 'Alex'), obligation: 'vacuum_regular',
    kind: 'turn_nudge', member: 'Alex', day: FOUR_DAY, notBefore: '10:00',
    stateRef: 'Alex|2026-12-23|first|passage', body: 'Rappel de l\'aspirateur.'
  });
  plantRow({
    key: retardKey('dishwasher', FOUR_DAY, 'Bruno'), obligation: 'dishwasher',
    kind: 'retard_alert', member: 'Bruno', day: FOUR_DAY, notBefore: '10:00',
    stateRef: bruno.state_ref, body: 'Écart de Bruno.', priority: 2
  });
  plantRow({
    key: retardKey('bins', FOUR_DAY, 'Chris'), obligation: 'bins',
    kind: 'retard_alert', member: 'Chris', day: FOUR_DAY, notBefore: '10:00',
    stateRef: 'Chris|0|3|0', body: 'Écart de Chris.', priority: 2
  });
}

describe('fermé par défaut', () => {
  test('sans aucun interrupteur : rien n\'est envoyé, rien n\'est écrit', async () => {
    plantFour();
    const before = JSON.stringify(sql('SELECT * FROM ob_delivery'));
    const { sender, sent } = makeSender({ at: FOUR_AT });

    for (let i = 0; i < 3; i += 1) await sender.tick();

    assert.deepEqual(sent, []);
    assert.equal(JSON.stringify(sql('SELECT * FROM ob_delivery')), before);
    assert.deepEqual(sql('SELECT * FROM ob_delivery_log'), []);
    assert.deepEqual(sql('SELECT * FROM ob_sender_lease'), []);
  });

  test('interrupteur maître éteint, ou chaque rappel éteint : rien', async () => {
    plantFour();
    switchesOn(['laundry.reminders', 'vacuum_regular.reminders', 'bins.retard', 'dishwasher.retard']);
    const first = makeSender({ at: FOUR_AT });
    await first.sender.tick();
    assert.deepEqual(first.sent, []);

    switchesOn(['obligations.prepare']);

    for (const name of ALL_ON.slice(1)) switchOff(name);

    const second = makeSender({ at: FOUR_AT });
    await second.sender.tick();
    assert.deepEqual(second.sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
  });

  test('chaque rappel a son interrupteur : un seul allumé, un seul envoyé', async () => {
    plantFour();
    switchesOn(['obligations.prepare', 'dishwasher.retard']);
    const { sender, sent } = makeSender({ at: FOUR_AT });
    await sender.tick();

    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], 'Bonjour Bruno.\nÉcart de Bruno.']]);
    const state = statuses();
    assert.equal(state[retardKey('dishwasher', FOUR_DAY, 'Bruno')], 'sent');
    assert.equal(state[retardKey('bins', FOUR_DAY, 'Chris')], 'planned');
    assert.equal(state[nudgeKey('vacuum_regular', FOUR_DAY, 'Alex')], 'planned');
    assert.equal(state[nudgeKey('laundry', FOUR_DAY, 'Bruno')], 'planned');
  });

  test('les quatre allumés : les quatre partent, chacun à la bonne personne', async () => {
    plantFour();
    switchesOn();
    const { sender, sent } = makeSender({ at: FOUR_AT });
    await sender.tick();

    assert.deepEqual(
      sent.map((s) => [s.jid, s.text]).sort(),
      [
        [JID[1], 'Bonjour Alex.\nRappel de l\'aspirateur.'], [JID[2], 'Bonjour Bruno.\nRappel des textiles.'],
        [JID[2], 'Bonjour Bruno.\nÉcart de Bruno.'], [JID[3], 'Bonjour Chris.\nÉcart de Chris.']
      ]
    );
    assert.ok(!sent.some((s) => s.jid === GROUP));
  });

  test('sans HOUSEKEEPER_OBLIGATIONS_ENABLED : la base seule décide', async () => {
    plantFour();
    switchesOn();
    const { sender, sent } = makeSender({
      at: FOUR_AT,
      overrides: { HOUSEKEEPER_OBLIGATIONS_ENABLED: undefined }
    });
    await sender.tick();
    assert.ok(sent.length > 0);
  });

  test('mode simulate : journalise sans envoyer ni changer de statut', async () => {
    plantFour();
    switchesOn();
    const { sender, sent } = makeSender({
      at: FOUR_AT,
      overrides: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' }
    });
    await sender.tick();
    await sender.tick();

    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
    const log = sql('SELECT reason FROM ob_delivery_log WHERE event = \'simulated\'');
    assert.equal(log.length, 4);
    assert.ok(log.every((r) => r.reason === 'would_send'));
  });
});

// ============================================================
// TRANSPORT : UN MESSAGE PAR TYPE
// ============================================================

describe('textiles du samedi', () => {
  test('samedi 26/12 à 10:00 : envoyé à Bruno, une seule fois', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('laundry', '2026-12-26', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2026-12-26', notBefore: '10:00',
      stateRef: 'Bruno|2026-12-26', body: 'Rappel des textiles.'
    });
    const early = makeSender({ at: '2026-12-26T09:59:00+01:00' });
    await early.sender.tick();
    assert.deepEqual(early.sent, []);

    const { sender, sent } = makeSender({ at: '2026-12-26T10:00:00+01:00' });
    await sender.tick();
    await sender.tick();
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], 'Bonjour Bruno.\nRappel des textiles.']]);
    assert.equal(statuses()[nudgeKey('laundry', '2026-12-26', 'Bruno')], 'sent');
  });

  test('semaine de grand ménage ou mauvais titulaire : écarté, jamais envoyé', async () => {
    switchesOn();
    // Samedi 02/01 : semaine du grand ménage du 27/12.
    plantRow({
      key: nudgeKey('laundry', '2027-01-02', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2027-01-02', notBefore: '10:00',
      stateRef: 'Bruno|2027-01-02'
    });
    const grand = makeSender({ at: '2027-01-02T10:00:00+01:00' });
    await grand.sender.tick();
    assert.deepEqual(grand.sent, []);
    assert.equal(statuses()[nudgeKey('laundry', '2027-01-02', 'Bruno')], 'skipped:state_changed');

    // Samedi 09/01 : c'est Chris, pas Bruno.
    plantRow({
      key: nudgeKey('laundry', '2027-01-09', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2027-01-09', notBefore: '10:00',
      stateRef: 'Bruno|2027-01-09'
    });
    const wrong = makeSender({ at: '2027-01-09T10:00:00+01:00' });
    await wrong.sender.tick();
    assert.deepEqual(wrong.sent, []);
    assert.equal(statuses()[nudgeKey('laundry', '2027-01-09', 'Bruno')], 'skipped:state_changed');
  });
});

describe('aspirateur d\'entretien', () => {
  test('3e jour : envoyé ; un passage noté entre-temps : écarté', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('vacuum_regular', '2026-12-13', 'Alex'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Alex', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Alex|2026-12-10|first|start', body: 'Rappel de l\'aspirateur.'
    });
    const sentOne = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sentOne.sender.tick();
    assert.equal(sentOne.sent.length, 1);

    // Même état la veille d'un « c'est fait » : Bruno passe l'aspirateur le 14.
    plantRow({
      key: nudgeKey('vacuum_regular', '2026-12-14', 'Alex'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Alex', day: '2026-12-14', notBefore: '18:00',
      stateRef: 'Alex|2026-12-10|final|start'
    });
    addEvent('vacuum_regular', 'Bruno', '2026-12-14');
    const done = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await done.sender.tick();
    assert.deepEqual(done.sent, []);
    assert.equal(
      statuses()[nudgeKey('vacuum_regular', '2026-12-14', 'Alex')], 'skipped:state_changed'
    );
  });

  test('4e jour avec passage noté : ref du passage ; passage annulé : état recalculé', async () => {
    switchesOn();
    const pass = addEvent('vacuum_regular', 'Alex', '2026-12-12');
    plantRow({
      key: nudgeKey('vacuum_regular', '2026-12-16', 'Bruno'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Bruno', day: '2026-12-16', notBefore: '18:00',
      stateRef: 'Bruno|2026-12-12|final|passage'
    });
    // Le passage d'Alex est annulé : plus de passage noté, le décompte
    // repart de cadence.start avec Alex, la ligne de Bruno ne vaut plus.
    voidEvent(pass);
    const { sender, sent } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(
      statuses()[nudgeKey('vacuum_regular', '2026-12-16', 'Bruno')], 'skipped:state_changed'
    );
  });

  test('le jour du grand ménage rien n\'est retenu : l\'aspirateur continue', async () => {
    switchesOn();
    const pass = addEvent('vacuum_regular', 'Chris', '2026-12-24');
    assert.ok(pass > 0);
    // 27/12 est un dimanche de grand ménage, 3 jours après le 24/12 : dû.
    plantRow({
      key: nudgeKey('vacuum_regular', '2026-12-27', 'Alex'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Alex', day: '2026-12-27', notBefore: '10:00',
      stateRef: 'Alex|2026-12-24|first|passage', body: 'Aspirateur du dimanche.'
    });
    assert.equal(isGrandMenageWeek(CONFIG, '2026-12-27'), true);
    const { sender, sent } = makeSender({ at: '2026-12-27T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => s.text), ['Bonjour Alex.\nAspirateur du dimanche.']);
  });
});

describe('aspirateur : tour manqué et personne suivante', () => {
  const rowFor = (day, member, stateRef, notBefore = '18:00') => plantRow({
    key: nudgeKey('vacuum_regular', day, member), obligation: 'vacuum_regular',
    kind: 'turn_nudge', member, day, notBefore, stateRef, body: `Aspirateur ${day}.`
  });
  const at = async (day, hhmm = '18:00') => {
    const run = makeSender({ at: `${day}T${hhmm}:00+01:00` });
    await run.sender.tick();

    return run.sent.map((s) => [s.jid, s.text]);
  };
  const sentOn = (day, member) => plantRow({
    key: nudgeKey('vacuum_regular', day, member), obligation: 'vacuum_regular',
    kind: 'turn_nudge', member, day, notBefore: '10:00', stateRef: 'x',
    status: 'sent', sentAt: `${day}T09:00:00.000Z`
  });

  test('rappel du 13 parti, rien de déclaré : Alex le 14, Bruno le 15', async () => {
    switchesOn();
    sentOn('2026-12-13', 'Alex');
    rowFor('2026-12-14', 'Alex', 'Alex|2026-12-10|final|start');
    assert.deepEqual(await at('2026-12-14'),
      [[JID[1], 'Bonjour Alex.\nAspirateur 2026-12-14.']]);

    rowFor('2026-12-15', 'Bruno', 'Bruno|2026-12-14|first|missed');
    assert.deepEqual(await at('2026-12-15'),
      [[JID[2], 'Bonjour Bruno.\nAspirateur 2026-12-15.']]);
  });

  test('après un tour manqué, une ligne restée au nom de l\'ancien titulaire est écartée', async () => {
    switchesOn();
    sentOn('2026-12-13', 'Alex');
    rowFor('2026-12-15', 'Alex', 'Alex|2026-12-10|first|start');
    assert.deepEqual(await at('2026-12-15'), []);
    assert.equal(
      statuses()[nudgeKey('vacuum_regular', '2026-12-15', 'Alex')], 'skipped:state_changed'
    );
  });

  test('rappel du 13 jamais parti : le tour reste à Alex', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('vacuum_regular', '2026-12-13', 'Alex'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Alex', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Alex|2026-12-10|first|start', status: 'ambiguous'
    });
    rowFor('2026-12-15', 'Bruno', 'Bruno|2026-12-14|first|missed');
    assert.deepEqual(await at('2026-12-15'), []);
    assert.equal(
      statuses()[nudgeKey('vacuum_regular', '2026-12-15', 'Bruno')], 'skipped:state_changed'
    );
  });

  test('déclaration tardive avant 18:00 : le rappel de la personne suivante est écarté', async () => {
    switchesOn();
    sentOn('2026-12-13', 'Alex');
    rowFor('2026-12-15', 'Bruno', 'Bruno|2026-12-14|first|missed');
    addEvent('vacuum_regular', 'Alex', '2026-12-15');
    assert.deepEqual(await at('2026-12-15'), []);
    assert.equal(
      statuses()[nudgeKey('vacuum_regular', '2026-12-15', 'Bruno')], 'skipped:state_changed'
    );
  });
});

describe('déséquilibre poubelles et lave-vaisselle', () => {
  test('envoyé en privé au retardataire, à 10:00 le dimanche', async () => {
    switchesOn();
    const three = plantThreeTurns();
    const bruno = three.candidates.find((c) => c.member === 'Bruno');
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Bruno'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: bruno.state_ref, body: 'Écart de Bruno.', priority: 2
    });
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], 'Bonjour Bruno.\nÉcart de Bruno.']]);
    assert.ok(!sent.some((s) => s.jid === GROUP));
  });

  test('pas avant 18:00 en semaine, puis envoyé à 18:00', async () => {
    switchesOn();
    const three = plantThreeTurns();
    const chris = three.candidates.find((c) => c.member === 'Chris');
    plantRow({
      key: retardKey('dishwasher', '2026-12-14', 'Chris'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Chris', day: '2026-12-14', notBefore: '18:00',
      stateRef: chris.state_ref, body: 'Écart de Chris.', priority: 2
    });
    const early = makeSender({ at: '2026-12-14T17:59:00+01:00' });
    await early.sender.tick();
    assert.deepEqual(early.sent, []);

    const noon = makeSender({ at: '2026-12-14T12:00:00+01:00' });
    await noon.sender.tick();
    assert.deepEqual(noon.sent, []);

    const { sender, sent } = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await sender.tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, JID[3]);

    // Pas après 21:00.
    plantRow({
      key: retardKey('bins', '2026-12-14', 'Bruno'), obligation: 'bins',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-14', notBefore: '18:00',
      stateRef: 'Bruno|0|0|0'
    });
    const late = makeSender({ at: '2026-12-14T21:00:00+01:00' });
    await late.sender.tick();
    assert.equal(late.sent.length, 0);
  });

  test('il a déjà pris un tour depuis : écarté, même si l\'écart reste au seuil', async () => {
    switchesOn();
    // Alex 4 tours, Bruno et Chris 0 : écart 4.
    const four = scenario(REM.retard, 'poubelles : quatre tours');
    plantEvents(four.events.map((e) => ({ ...e, obligation: 'dishwasher' })));
    const bruno = four.candidates.find((c) => c.member === 'Bruno');
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Bruno'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: bruno.state_ref, body: 'Écart de Bruno.', priority: 2
    });
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Chris'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Chris', day: '2026-12-13', notBefore: '10:00',
      stateRef: four.candidates.find((c) => c.member === 'Chris').state_ref,
      body: 'Écart de Chris.', priority: 2
    });
    // Bruno prend un tour : 1 fait, Alex 4, écart 3, toujours au seuil, mais
    // le message qui lui était destiné est retiré.
    addEvent('dishwasher', 'Bruno', '2026-12-13');
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    const state = statuses();

    assert.equal(state[retardKey('dishwasher', '2026-12-13', 'Bruno')], 'skipped:state_changed');
    assert.equal(state[retardKey('dishwasher', '2026-12-13', 'Chris')], 'sent');
    assert.deepEqual(sent.map((s) => s.jid), [JID[3]]);
  });

  test('retard sous le seuil ou remis à zéro : écarté', async () => {
    switchesOn();
    const three = plantThreeTurns();
    const bruno = three.candidates.find((c) => c.member === 'Bruno');
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Bruno'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: bruno.state_ref, priority: 2
    });
    // Remise à zéro manuelle par Alex après le dernier tour.
    sql(`INSERT INTO ob_baselines (obligation, after_event_id, operation_key, created_at)
         VALUES ('dishwasher', ?, 'op-test', '2026-12-13T09:00:00+01:00')`,
    Math.max(...three.events.map((e) => e.id)));
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(
      statuses()[retardKey('dishwasher', '2026-12-13', 'Bruno')], 'skipped:state_changed'
    );
  });

  test('jamais dans le groupe, même si une ligne le demandait', async () => {
    switchesOn();
    const three = plantThreeTurns();
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Bruno'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: three.candidates[0].state_ref, audience: 'group', priority: 2
    });
    plantRow({
      key: nudgeKey('laundry', '2026-12-26', 'Alex'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Alex', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Alex|2026-12-26', audience: 'group'
    });
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(statuses()[retardKey('dishwasher', '2026-12-13', 'Bruno')], 'skipped:invalid_audience');
    assert.equal(statuses()[nudgeKey('laundry', '2026-12-26', 'Alex')], 'skipped:invalid_audience');
  });

  test('un seul message de déséquilibre par personne et par jour', async () => {
    switchesOn();
    // Alex 3 poubelles et 4 lave-vaisselle : Bruno est en retard des deux.
    plantEvents([
      { id: 1, obligation: 'bins', performed_by: 'Alex', day: '2026-12-10' },
      { id: 2, obligation: 'bins', performed_by: 'Alex', day: '2026-12-11' },
      { id: 3, obligation: 'bins', performed_by: 'Alex', day: '2026-12-12' }
    ]);
    plantRow({
      key: retardKey('bins', '2026-12-13', 'Bruno'), obligation: 'bins',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Bruno|0|3|0', body: 'Écart poubelles.', priority: 2
    });
    plantEvents([
      { id: 11, obligation: 'dishwasher', performed_by: 'Alex', day: '2026-12-09' },
      { id: 12, obligation: 'dishwasher', performed_by: 'Alex', day: '2026-12-10' },
      { id: 13, obligation: 'dishwasher', performed_by: 'Alex', day: '2026-12-11' },
      { id: 14, obligation: 'dishwasher', performed_by: 'Alex', day: '2026-12-12' }
    ]);
    plantRow({
      key: retardKey('dishwasher', '2026-12-13', 'Bruno'), obligation: 'dishwasher',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Bruno|0|4|0', body: 'Écart lave-vaisselle.', priority: 2
    });
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    await sender.tick();

    assert.equal(sent.length, 1);
    const state = statuses();
    const done = Object.values(state).filter((s) => s === 'sent').length;
    assert.equal(done, 1);
    assert.ok(Object.values(state).includes('skipped:retard_once_per_day'));
  });
});

// ============================================================
// TRANSPORT : PLAFOND, ESPACEMENT, ENVOIS AMBIGUS
// ============================================================

describe('plafond, espacement, envois ambigus', () => {
  test('plafond de 3 messages d\'obligations par personne et par jour', async () => {
    switchesOn();
    const day = '2026-12-26';

    for (const [index, key] of ['a', 'b', 'c'].entries()) {
      plantRow({
        key: `ob:shutters:eve:${key}:m2`, obligation: 'shutters', kind: 'calendar_reminder',
        member: 'Bruno', day, notBefore: '18:00', stateRef: 'x', status: 'sent',
        sentAt: `${day}T0${7 + index}:00:00.000Z`
      });
    }

    plantRow({
      key: nudgeKey('laundry', day, 'Bruno'), obligation: 'laundry', kind: 'turn_nudge',
      member: 'Bruno', day, notBefore: '10:00', stateRef: 'Bruno|2026-12-26'
    });
    const { sender, sent } = makeSender({ at: `${day}T10:00:00+01:00` });
    await sender.tick();

    assert.deepEqual(sent, []);
    assert.equal(statuses()[nudgeKey('laundry', day, 'Bruno')], 'skipped:daily_cap');
  });

  test('deux messages à la même personne : 10 minutes entre les deux', async () => {
    switchesOn();
    const day = '2026-12-26';
    // Alex a passé l'aspirateur le 23/12 : Bruno est le prochain, et c'est
    // aussi son samedi des textiles.
    addEvent('vacuum_regular', 'Alex', '2026-12-23');
    plantRow({
      key: nudgeKey('laundry', day, 'Bruno'), obligation: 'laundry', kind: 'turn_nudge',
      member: 'Bruno', day, notBefore: '10:00', stateRef: 'Bruno|2026-12-26',
      body: 'Textiles.'
    });
    plantRow({
      key: nudgeKey('vacuum_regular', day, 'Bruno'), obligation: 'vacuum_regular',
      kind: 'turn_nudge', member: 'Bruno', day, notBefore: '10:00',
      stateRef: 'Bruno|2026-12-23|first|passage', body: 'Aspirateur.'
    });
    const options = { overrides: { [RECIPIENT_GAP_ENV]: '10' } };
    const first = makeSender({ at: `${day}T10:00:00+01:00`, ...options });
    await first.sender.tick();
    assert.deepEqual(first.sent.map((s) => s.text), ['Bonjour Bruno.\nTextiles.']);

    const wait = makeSender({ at: `${day}T10:05:00+01:00`, ...options });
    await wait.sender.tick();
    assert.deepEqual(wait.sent, []);

    const second = makeSender({ at: `${day}T10:10:00+01:00`, ...options });
    await second.sender.tick();
    assert.deepEqual(second.sent.map((s) => s.text), ['Bonjour Bruno.\nAspirateur.']);
  });

  test('envoi ambigu : jamais renvoyé, même après redémarrage', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('laundry', '2026-12-26', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2026-12-26', notBefore: '10:00',
      stateRef: 'Bruno|2026-12-26'
    });
    let calls = 0;
    const failing = makeSender({
      at: '2026-12-26T10:00:00+01:00',
      failOn: () => { calls += 1; return true; }
    });
    await failing.sender.tick();
    assert.equal(calls, 1);
    assert.equal(statuses()[nudgeKey('laundry', '2026-12-26', 'Bruno')].split(':')[0], 'ambiguous');

    for (let i = 0; i < 3; i += 1) await failing.sender.tick();

    const restarted = makeSender({ at: '2026-12-26T10:30:00+01:00', instanceId: 'instance-b' });
    await restarted.sender.tick();
    assert.equal(calls, 1);
    assert.deepEqual(restarted.sent, []);
    assert.ok(!failing.lines.join('\n').includes('3360000000123'));
  });

  test('au redémarrage, un envoi réservé devient ambigu et n\'est pas renvoyé', async () => {
    switchesOn();
    plantRow({
      key: retardKey('bins', '2026-12-13', 'Bruno'), obligation: 'bins',
      kind: 'retard_alert', member: 'Bruno', day: '2026-12-13', notBefore: '10:00',
      stateRef: 'Bruno|0|3|0', status: 'reserved'
    });
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    await sender.tick();

    assert.deepEqual(sent, []);
    assert.equal(statuses()[retardKey('bins', '2026-12-13', 'Bruno')], 'ambiguous:interrupted');
  });

  test('un message envoyé n\'est jamais renvoyé par un second passage ni une autre instance', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('laundry', '2026-12-26', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2026-12-26', notBefore: '10:00',
      stateRef: 'Bruno|2026-12-26'
    });
    const first = makeSender({ at: '2026-12-26T10:00:00+01:00' });
    await first.sender.tick();
    const second = makeSender({ at: '2026-12-26T10:05:00+01:00', instanceId: 'instance-b' });
    await second.sender.tick();

    assert.equal(first.sent.length + second.sent.length, 1);
  });

  test('journal sans texte ni numéro', async () => {
    switchesOn();
    plantRow({
      key: nudgeKey('laundry', '2026-12-26', 'Bruno'), obligation: 'laundry',
      kind: 'turn_nudge', member: 'Bruno', day: '2026-12-26', notBefore: '10:00',
      stateRef: 'Bruno|2026-12-26', body: 'Texte secret des textiles.'
    });
    const { sender, lines } = makeSender({ at: '2026-12-26T10:00:00+01:00' });
    await sender.tick();
    const text = JSON.stringify(sql('SELECT * FROM ob_delivery_log')) + lines.join('\n');

    assert.ok(!text.includes('Texte secret'));
    assert.ok(!/3360000000\d/.test(text));
  });
});
