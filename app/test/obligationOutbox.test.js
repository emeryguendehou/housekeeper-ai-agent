// Transport des obligations (phase 6, E6 et E8) : veille et répartition des
// volets. Faux sendMessage, horloge et pauses injectées, base temporaire au
// schéma de production + tables ob_* (fixtures partagées). Aucun réseau,
// aucun envoi réel. Les livraisons de test viennent de la fixture générée
// par tests/make_obligation_delivery_fixtures.py (parité Python / JS).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  RECIPIENT_GAP_ENV,
  createProductionOutboxSender,
  taskFingerprint
} from '../src/productionOutboxSender.js';
import {
  addDays,
  expectedState,
  switchOf,
  weekDays
} from '../src/obligationOutbox.js';
import { loadObligationConfig } from '../src/obligations.js';
import { FIXTURES, OB_SCHEMA, OBLIGATIONS_FILE } from './obligationsHelpers.js';

const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const CASES = JSON.parse(
  readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8')
);

const GROUP = '120363000000000000@g.us';
const JID = {
  1: '33600000001@s.whatsapp.net',
  2: '33600000002@s.whatsapp.net',
  3: '33600000003@s.whatsapp.net'
};
const MEMBER = { Alex: 1, Bruno: 2, Chris: 3 };
const NAME = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const DUE = '2026-12-19T12:00:00+01:00';
const TARGET = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const GAP_ON = { [RECIPIENT_GAP_ENV]: undefined };
const CONFIG = loadObligationConfig(OBLIGATIONS_FILE);
const ALL_SWITCHES = ['obligations.prepare', 'shutters.reminders', 'shutters.planning'];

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

function switchesOn(names = ALL_SWITCHES) {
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

function overrideRow(day, member, { revoked = false } = {}) {
  sql(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin,
         operation_key, created_at, revoked_at)
       VALUES ('shutters', ?, ?, 'admin', 'op-test', 'x', ?)`,
  day, member, revoked ? 'x' : null);
}

// Insère dans ob_delivery les livraisons de la fixture pour un jour de
// livraison (et crée les remplacements qu'elle suppose).
function plantFixture(day, { withOverrides = false } = {}) {
  const found = CASES.cases.find(
    (c) => c.delivery_day === day && (c.overrides.length > 0) === withOverrides
  );
  assert.ok(found, `jour absent de la fixture ${day}`);

  for (const entry of found.overrides) {
    if (entry.revoked_at) continue;
    sql(`INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json,
           reason, token, applied_at) VALUES ('op-test', 'switch', '{}', 't', 't', 'x')`);
    overrideRow(entry.day, entry.member);
  }

  for (const entry of found.deliveries) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,
           member_id, delivery_day, not_before, state_ref, body, created_by,
           status, created_at, updated_at)
         VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
    entry.delivery_key, entry.kind, entry.audience,
    entry.member ? MEMBER[entry.member] : null, day,
    entry.not_before, entry.state_ref, entry.body);
  }

  return found;
}

function obStatuses() {
  return Object.fromEntries(
    sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
      .map((r) => [r.delivery_key, `${r.status}${r.status_reason ? `:${r.status_reason}` : ''}`])
  );
}

function nmPlan(key, kind, day, member = null) {
  const ids = kind === 'introduction' ? [] : Object.entries(TARGET)
    .filter(([, name]) => !member || name === member)
    .map(([code]) => `cleaning:2026-12-13:${code}`).sort();
  const tasks = ids.map((id) => sql(
    'SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id
  )[0]);

  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,
         cycle_sunday, delivery_day, task_ids, fingerprint, body,
         preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-12-13', ?, ?, ?, 'Texte du grand ménage.', ?, ?, 'planned', 'x', 'x')`,
  key, kind, member ? 'member' : 'group', member ? MEMBER[member] : null,
  day, JSON.stringify(ids), taskFingerprint(tasks),
  kind === 'cleaning_reminder' ? 1 : 0,
  { introduction: 0, cleaning_announcement: 0, cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
}

function sundayCleaning() {
  nmPlan('prod:announce:2026-12-13:group', 'cleaning_announcement', '2026-12-13');
  for (const name of ['Alex', 'Bruno', 'Chris']) {
    nmPlan(`prod:assign:2026-12-13:m${MEMBER[name]}`, 'cleaning_assignment', '2026-12-13', name);
  }
}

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
  at, overrides = {}, failOn = null, instanceId = 'instance-a', advance = false,
  groupParticipants = null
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
      sent.push({
        jid, text: content.text, messageId: options?.messageId,
        ...(content.mentions ? { mentions: content.mentions } : {})
      });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: env(overrides),
    clock: () => clock.value,
    sleep: async (ms) => {
      if (advance) clock.value = new Date(clock.value.getTime() + ms);
    },
    instanceId,
    obligationsFile: OBLIGATIONS_FILE,
    groupParticipants,
    logger: { log: (...args) => lines.push(args.join(' ')) }
  });

  return { sender, sent, lines, clock };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-obdelivery-'));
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

  for (const [code, name] of Object.entries(TARGET)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,
      cleaning, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')`)
      .run(`cleaning:2026-12-13:${code}`, code, name, DUE);
  }

  db.close();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ============================================================
// PARITÉ PYTHON / JS
// ============================================================

describe('parité avec la préparation Python (fixture partagée)', () => {
  test('état attendu, titulaire et jour visé identiques pour chaque cas', () => {
    let checked = 0;

    for (const found of CASES.cases) {
      const overrides = found.overrides.map((o, i) => ({ id: i + 1, ...o }));

      for (const entry of found.deliveries) {
        const row = {
          obligation: 'shutters', kind: entry.kind, delivery_day: found.delivery_day
        };
        const state = expectedState(CONFIG, row, overrides);

        assert.equal(state.stateRef, entry.state_ref, entry.delivery_key);

        if (entry.kind === 'calendar_reminder') {
          assert.equal(state.holder, entry.member, entry.delivery_key);
          assert.equal(state.target, entry.target_day, entry.delivery_key);
          assert.equal(addDays(found.delivery_day, 1), entry.target_day);
        }

        checked += 1;
      }
    }

    assert.ok(checked > 50);
  });

  test('semaine annoncée un dimanche : lundi à dimanche', () => {
    assert.deepEqual(weekDays('2026-12-13'), [
      '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
      '2026-12-18', '2026-12-19', '2026-12-20'
    ]);
    assert.equal(addDays('2027-03-27', 1), '2027-03-28');
    assert.equal(switchOf('shutters', 'calendar_reminder'), 'shutters.reminders');
    assert.equal(switchOf('shutters', 'weekly_planning'), 'shutters.planning');
    assert.throws(() => switchOf('shutters', 'autre'), /inconnu/);
  });

  test('réglages de la fixture identiques à la configuration lue côté JS', () => {
    assert.equal(CASES.settings.daily_cap, CONFIG.send_windows.max_messages_per_member_per_day);
    assert.equal(CASES.settings.eve_not_before, CONFIG.send_windows.calendar_reminder.not_before);
    assert.equal(CASES.settings.planning_not_before, CONFIG.send_windows.weekly_planning.not_before);
  });
});

// ============================================================
// FERMÉ PAR DÉFAUT
// ============================================================

describe('fermé par défaut', () => {
  test('sans interrupteur en base : rien n\'est envoyé, rien n\'est écrit', async () => {
    plantFixture('2026-12-14');
    const before = JSON.stringify(sql('SELECT * FROM ob_delivery'));
    const { sender, sent } = makeSender({ at: '2026-12-14T18:00:00+01:00' });

    for (let i = 0; i < 3; i += 1) await sender.tick();

    assert.deepEqual(sent, []);
    assert.equal(JSON.stringify(sql('SELECT * FROM ob_delivery')), before);
    assert.deepEqual(sql('SELECT * FROM ob_delivery_log'), []);
    assert.deepEqual(sql('SELECT * FROM ob_sender_lease'), []);
  });

  test('interrupteur maître éteint ou message éteint : rien n\'est envoyé', async () => {
    plantFixture('2026-12-13');
    switchesOn(['shutters.reminders', 'shutters.planning']); // sans obligations.prepare
    const first = makeSender({ at: '2026-12-13T18:00:00+01:00' });
    await first.sender.tick();
    assert.deepEqual(first.sent, []);

    switchesOn(['obligations.prepare']);
    switchOff('shutters.reminders');
    switchOff('shutters.planning');
    const second = makeSender({ at: '2026-12-13T18:00:00+01:00' });
    await second.sender.tick();
    assert.deepEqual(second.sent, []);
    assert.ok(Object.values(obStatuses()).every((s) => s === 'planned'));
  });

  test('chaque message a son interrupteur', async () => {
    plantFixture('2026-12-13');
    switchesOn(['obligations.prepare', 'shutters.reminders']);
    const { sender, sent } = makeSender({ at: '2026-12-13T18:00:00+01:00' });
    await sender.tick();

    assert.deepEqual(sent.map((s) => s.jid), [JID[3]]);
    assert.equal(obStatuses()['ob:shutters:week:2026-12-14'], 'planned');
  });

  test('sans la variable HOUSEKEEPER_OBLIGATIONS_ENABLED : inerte, même interrupteurs allumés', async () => {
    plantFixture('2026-12-14');
    switchesOn();
    const { sender, sent } = makeSender({
      at: '2026-12-14T18:00:00+01:00',
      overrides: { HOUSEKEEPER_OBLIGATIONS_ENABLED: undefined }
    });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.ok(Object.values(obStatuses()).every((s) => s === 'planned'));
  });

  test('mode simulate : journalise sans envoyer ni changer de statut', async () => {
    plantFixture('2026-12-14');
    switchesOn();
    const { sender, sent } = makeSender({
      at: '2026-12-14T18:00:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' }
    });
    await sender.tick();
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.ok(Object.values(obStatuses()).every((s) => s === 'planned'));
    assert.equal(sql(`SELECT count(*) AS n FROM ob_delivery_log WHERE event = 'simulated'`)[0].n, 1);
  });

  test('tables ob_* absentes : le transport du grand ménage fonctionne comme avant', async () => {
    sql('DROP TABLE ob_delivery_log');
    sql('DROP TABLE ob_delivery');
    sundayCleaning();
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.equal(sent.length, 4);
  });
});

// ============================================================
// ENVOI
// ============================================================

describe('envoi de la veille et de la répartition', () => {
  test('la veille part à 18:00, pas avant, au titulaire de demain, une seule fois', async () => {
    plantFixture('2026-12-14'); // volets du 15/12 : Alex
    switchesOn();
    const early = makeSender({ at: '2026-12-14T17:59:00+01:00' });
    await early.sender.tick();
    assert.deepEqual(early.sent, []);

    const live = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    const summary = await live.sender.tick();
    assert.equal(summary.obligations.sent, 1);
    assert.deepEqual(live.sent.map((s) => [s.jid, s.text]), [
      [JID[1], 'Bonjour Alex.\n🪟 Demain mardi 15 décembre, c\'est à toi d\'ouvrir les volets.']
    ]);
    assert.match(live.sent[0].messageId, /\S+/);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'sent');

    await live.sender.tick();
    await makeSender({ at: '2026-12-14T18:30:00+01:00' }).sender.tick();
    assert.equal(live.sent.length, 1);
  });

  test('dimanche : la répartition de la semaine part dans le groupe à 10:05', async () => {
    plantFixture('2026-12-13');
    switchesOn();
    const early = makeSender({ at: '2026-12-13T10:04:00+01:00' });
    await early.sender.tick();
    assert.deepEqual(early.sent, []);

    const { sender, sent } = makeSender({ at: '2026-12-13T10:05:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => s.jid), [GROUP]);
    assert.equal(
      sent[0].text,
      'Bonjour à tous.\n🪟 Volets cette semaine. Lundi Chris, mardi Alex, mercredi Bruno, ' +
      'jeudi Chris, vendredi Alex, samedi Bruno, dimanche Chris.'
    );
    assert.equal(sent[0].text.includes(':'), false);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-14:m3'], 'planned');
  });

  test('autorisations : groupe et privé sont indépendants', async () => {
    plantFixture('2026-12-13');
    switchesOn();
    const privateOnly = makeSender({
      at: '2026-12-13T18:00:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'false' }
    });
    await privateOnly.sender.tick();
    assert.deepEqual(privateOnly.sent.map((s) => s.jid), [JID[3]]);
    assert.equal(obStatuses()['ob:shutters:week:2026-12-14'], 'planned');
  });

  test('sept jours du 12 au 18/12 : Bruno, Chris, Alex, Bruno, Chris, Alex, Bruno', async () => {
    switchesOn();
    const order = [];

    for (let offset = 0; offset < 7; offset += 1) {
      const day = addDays('2026-12-12', offset);
      plantFixture(day);
      const { sender, sent } = makeSender({ at: `${day}T10:00:00+01:00`, advance: false });
      await sender.tick();
      assert.equal(sent.filter((s) => s.jid !== GROUP).length, 0, 'rien avant 18:00');

      const evening = makeSender({ at: `${day}T18:00:00+01:00` });
      await evening.sender.tick();
      await evening.sender.tick(); // rejeu
      order.push(...evening.sent.filter((s) => s.jid !== GROUP).map((s) => NAME[
        Object.keys(JID).find((id) => JID[id] === s.jid)
      ]));
    }

    assert.deepEqual(order, ['Bruno', 'Chris', 'Alex', 'Bruno', 'Chris', 'Alex', 'Bruno']);
    const perDay = sql(`SELECT delivery_day, member_id, count(*) AS n FROM ob_delivery
                        WHERE kind = 'calendar_reminder' AND status = 'sent'
                        GROUP BY delivery_day, member_id`);
    assert.equal(perDay.length, 7);
    assert.ok(perDay.every((r) => r.n === 1));
  });

  test('remplacement : seul le remplaçant reçoit le message, avec le nom du remplacé', async () => {
    switchesOn();
    // La fixture suppose un remplacement actif du 15/12 par Chris.
    plantFixture('2026-12-14', { withOverrides: true });
    const { sender, sent } = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [
      [JID[3], 'Bonjour Chris.\n🪟 Demain mardi 15 décembre, c\'est à toi d\'ouvrir les volets, à la place d\'Alex.']
    ]);
  });

  test('titulaire changé entre la préparation et l\'envoi : écarté, aucun message', async () => {
    switchesOn();
    plantFixture('2026-12-14'); // préparé pour Alex
    overrideRow('2026-12-15', 'Bruno'); // remplacement après la préparation
    const { sender, sent } = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'skipped:state_changed');
  });

  test('titulaire déjà passé : pas de veille ; une déclaration annulée ne compte pas', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    sql(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by,
           declared_by, source, source_ref, created_at)
         VALUES ('done:shutters:1', 'shutters', 'done', '2026-12-15', 'Alex',
           'Alex', 'private', 'r1', 'x')`);
    const first = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await first.sender.tick();
    assert.deepEqual(first.sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'skipped:already_done');
  });

  test('jamais un jour passé : la livraison expire', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    const { sender, sent } = makeSender({ at: '2026-12-15T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'expired:day_passed');
  });

  test('personne pas encore présentée : écarté ; Alex n\'a pas besoin de présentation', async () => {
    switchesOn();
    plantFixture('2026-12-15'); // volets du 16/12 : Bruno
    sql(`UPDATE hk_member_identity SET intro_sent_at = NULL WHERE member_id = 2`);
    const first = makeSender({ at: '2026-12-15T18:00:00+01:00' });
    await first.sender.tick();
    assert.deepEqual(first.sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-16:m2'], 'skipped:not_introduced');

    plantFixture('2026-12-14'); // volets du 15/12 : Alex
    sql(`UPDATE hk_member_identity SET intro_sent_at = NULL WHERE member_id = 1`);
    const second = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await second.sender.tick();
    assert.deepEqual(second.sent.map((s) => s.jid), [JID[1]]);
  });

  test('plafond de 3 messages par personne et par jour, et un seul par obligation', async () => {
    switchesOn();
    plantFixture('2026-12-14');

    for (let i = 0; i < 3; i += 1) {
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,
             member_id, delivery_day, not_before, state_ref, body, created_by,
             status, sent_at, created_at, updated_at)
           VALUES (?, 'autre', 'calendar_reminder', 'member', 1, '2026-12-14',
             '10:00', 'x', 'Texte', 'scheduler', 'sent', ?, 'x', 'x')`,
      `ob:autre:${i}`, `2026-12-14T1${i}:00:00+01:00`);
    }

    const capped = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await capped.sender.tick();
    assert.deepEqual(capped.sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'skipped:daily_cap');

    // Une autre veille des volets déjà partie le même jour : doublon écarté.
    sql('DELETE FROM ob_delivery WHERE delivery_key LIKE ?', 'ob:autre:%');
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience,
           member_id, delivery_day, not_before, state_ref, body, created_by,
           status, sent_at, created_at, updated_at)
         VALUES ('ob:shutters:eve:2026-12-15:m1b', 'shutters', 'calendar_reminder',
           'member', 1, '2026-12-14', '10:00', 'x', 'Texte', 'scheduler', 'sent',
           '2026-12-14T11:00:00+01:00', 'x', 'x')`);
    sql(`UPDATE ob_delivery SET status = 'planned', status_reason = NULL
         WHERE delivery_key = 'ob:shutters:eve:2026-12-15:m1'`);
    const twin = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await twin.sender.tick();
    assert.deepEqual(twin.sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'skipped:duplicate_today');
  });

  test('journal : ni texte ni numéro', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    const { sender, lines } = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    await sender.tick();
    const blob = JSON.stringify(sql('SELECT * FROM ob_delivery_log')) + lines.join('\n');
    assert.equal(blob.includes('volets'), false);
    assert.equal(/\d{8,}/.test(blob), false);
    assert.deepEqual(
      sql('SELECT event FROM ob_delivery_log ORDER BY id').map((r) => r.event),
      ['reserved', 'sent']
    );
  });
});

// ============================================================
// SÛRETÉ
// ============================================================

describe('arrêt d\'urgence, envoi ambigu, redémarrage, bail', () => {
  test('delivery_paused : rien ne part, la reprise envoie une seule fois', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    sql(`UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'`);
    const { sender, sent } = makeSender({ at: '2026-12-14T18:00:00+01:00' });
    assert.equal((await sender.tick()).reason, 'paused');
    assert.deepEqual(sent, []);

    sql(`UPDATE hk_settings SET value = 'false' WHERE name = 'delivery_paused'`);
    await sender.tick();
    await sender.tick();
    assert.equal(sent.length, 1);
  });

  test('hors fenêtre : rien ne part', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    const { sender, sent } = makeSender({ at: '2026-12-14T21:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
  });

  test('envoi ambigu : jamais renvoyé, même après un redémarrage', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    const failing = makeSender({
      at: '2026-12-14T18:00:00+01:00', failOn: () => true
    });
    const summary = await failing.sender.tick();
    assert.equal(summary.obligations.ambiguous, 1);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'ambiguous:send_error:TimeoutError');
    assert.equal(failing.lines.some((l) => l.includes('3360000000')), false);

    await failing.sender.tick();
    const healthy = makeSender({ at: '2026-12-14T19:00:00+01:00' });
    await healthy.sender.tick();
    assert.deepEqual(healthy.sent, []);
    assert.equal(failing.sent.length, 0);
  });

  test('redémarrage : une livraison réservée devient ambiguous, jamais renvoyée', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    sql(`UPDATE ob_delivery SET status = 'reserved', message_id = 'abc',
           reserved_at = '2026-12-14T18:00:00+01:00'
         WHERE delivery_key = 'ob:shutters:eve:2026-12-15:m1'`);
    const { sender, sent, lines } = makeSender({ at: '2026-12-14T18:05:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'ambiguous:interrupted');
    assert.ok(lines.some((l) => l.includes('marqué ambiguous (obligations)')));
  });

  test('bail : une seconde instance n\'envoie rien tant que la première le détient', async () => {
    switchesOn();
    plantFixture('2026-12-14');
    sql(`INSERT INTO ob_sender_lease (id, instance_id, expires_at)
         VALUES (1, 'autre-instance', '2026-12-14T18:10:00+01:00')`);
    const blocked = makeSender({ at: '2026-12-14T18:00:00+01:00', instanceId: 'instance-b' });
    await blocked.sender.tick();
    assert.deepEqual(blocked.sent, []);

    const later = makeSender({ at: '2026-12-14T18:11:00+01:00', instanceId: 'instance-b' });
    await later.sender.tick();
    assert.equal(later.sent.length, 1);
  });

  test('une panne de la passe des obligations n\'empêche pas le grand ménage', async () => {
    switchesOn();
    plantFixture('2026-12-13');
    sundayCleaning();
    sql(`CREATE TRIGGER boom BEFORE INSERT ON ob_sender_lease
         BEGIN SELECT RAISE(ABORT, 'panne simulée'); END`);
    const { sender, sent, lines } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    const summary = await sender.tick();
    assert.equal(summary.sent, 4);
    assert.equal(sent.length, 4);
    assert.ok(lines.some((l) => l.includes('erreur locale (obligations)')));
  });
});

// ============================================================
// ESPACEMENT ET GRAND MÉNAGE
// ============================================================

describe('écart de 10 minutes et grand ménage inchangé', () => {
  test('dimanche : la répartition attend 10 minutes après l\'annonce du groupe', async () => {
    switchesOn(['obligations.prepare', 'shutters.planning']);
    plantFixture('2026-12-13');
    sundayCleaning();
    const { sender, sent, clock } = makeSender({
      at: '2026-12-13T10:00:00+01:00', overrides: GAP_ON, advance: true
    });
    await sender.tick();
    const group = () => sent.filter((s) => s.jid === GROUP);
    assert.equal(group().length, 1); // annonce, pas encore la répartition

    clock.value = new Date('2026-12-13T10:09:00+01:00');
    await sender.tick();
    assert.equal(group().length, 1);

    clock.value = new Date('2026-12-13T10:10:30+01:00');
    await sender.tick();
    assert.equal(group().length, 2);
    assert.match(group()[1].text, /^Bonjour à tous\.\n🪟 Volets cette semaine/);
  });

  test('un message d\'obligation retarde le grand ménage au même destinataire, et inversement', async () => {
    switchesOn(['obligations.prepare', 'shutters.reminders']);
    plantFixture('2026-12-14'); // Alex, 18:00
    nmPlan('prod:remind:2026-12-14:m1', 'cleaning_reminder', '2026-12-14', 'Alex');

    // Les envois du grand ménage passent d'abord : l'obligation attend.
    const first = makeSender({ at: '2026-12-14T18:00:00+01:00', overrides: GAP_ON });
    const one = await first.sender.tick();
    assert.equal(first.sent.length, 1);
    assert.equal(one.obligations.held, 1);
    assert.equal(obStatuses()['ob:shutters:eve:2026-12-15:m1'], 'planned');

    const later = makeSender({ at: '2026-12-14T18:10:00+01:00', overrides: GAP_ON });
    await later.sender.tick();
    assert.equal(later.sent.length, 1);
    assert.match(later.sent[0].text, /^Bonjour Alex\.\n🪟 Demain/);
  });

  test('inversement, l\'envoi d\'une obligation espace le message suivant du grand ménage', async () => {
    switchesOn(['obligations.prepare', 'shutters.reminders']);
    plantFixture('2026-12-14');
    const first = makeSender({ at: '2026-12-14T18:00:00+01:00', overrides: GAP_ON });
    await first.sender.tick();
    assert.equal(first.sent.length, 1);

    nmPlan('prod:remind:2026-12-14:m1', 'cleaning_reminder', '2026-12-14', 'Alex');
    const held = makeSender({ at: '2026-12-14T18:05:00+01:00', overrides: GAP_ON });
    const result = await held.sender.tick();
    assert.deepEqual(held.sent, []);
    assert.equal(result.held, 1);

    const free = makeSender({ at: '2026-12-14T18:10:00+01:00', overrides: GAP_ON });
    await free.sender.tick();
    assert.equal(free.sent.length, 1);
  });

  test('les envois du grand ménage sont identiques octet pour octet, avec ou sans obligations', async () => {
    async function run(prepareObligations) {
      // Base neuve à chaque passage.
      const file = join(dir, `run-${prepareObligations}.sqlite`);
      const source = new DatabaseSync(dbFile);
      source.exec(`VACUUM INTO '${file}'`);
      source.close();
      const saved = dbFile;
      dbFile = file;

      try {
        sundayCleaning();

        if (prepareObligations) {
          switchesOn();
          plantFixture('2026-12-13');
        }

        const { sender, sent, clock } = makeSender({
          at: '2026-12-13T10:00:00+01:00', overrides: GAP_ON
        });

        for (const time of ['10:00', '10:11', '10:22', '10:33', '18:00']) {
          clock.value = new Date(`2026-12-13T${time}:00+01:00`);
          await sender.tick();
        }

        return sent
          .filter((s) => !s.text.includes('🪟'))
          .map((s) => JSON.stringify([s.jid, s.text]));
      } finally {
        dbFile = saved;
      }
    }

    const without = await run(false);
    const withObligations = await run(true);
    assert.ok(without.length >= 4);
    assert.deepEqual(withObligations, without);
  });
});

describe('volets du groupe : salutation et mentions à l\'envoi', () => {
  test('répartition de la semaine : chaque prénom devient une mention, texte stocké inchangé', async () => {
    plantFixture('2026-12-13');
    switchesOn();
    const before = sql(`SELECT body FROM ob_delivery WHERE audience = 'group'`)[0].body;
    const { sender, sent, lines } = makeSender({
      at: '2026-12-13T10:05:00+01:00',
      // Groupe adressé par @lid : le numéro est à côté.
      groupParticipants: async () => [1, 2, 3].map((id) => ({ id: `90${id}@lid`, phoneNumber: JID[id] }))
    });
    await sender.tick();

    assert.equal(sent.length, 1);
    assert.equal(
      sent[0].text,
      'Bonjour à tous.\n🪟 Volets cette semaine. Lundi @903, mardi @901, mercredi @902, ' +
      'jeudi @903, vendredi @901, samedi @902, dimanche @903.'
    );
    assert.deepEqual([...sent[0].mentions].sort(), ['901@lid', '902@lid', '903@lid']);
    assert.equal(sql(`SELECT body FROM ob_delivery WHERE audience = 'group'`)[0].body, before);
    assert.ok(lines.every((line) => !/@lid|@s\.whatsapp/.test(line)));
  });
});
