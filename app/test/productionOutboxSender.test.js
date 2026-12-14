// Transport de production (phase 4) : faux sendMessage, horloge et pauses
// injectées, base temporaire au schéma de tests/fixtures/production_schema.sql
// (généré depuis comms_admin migrate). Aucun réseau, aucun envoi réel.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  RECIPIENT_GAP_ENV,
  RECIPIENT_GAP_MINUTES,
  createProductionOutboxSender,
  deliveryOptions,
  inWindow,
  localDueDay,
  notBefore,
  plannedSendTimes,
  recipientGapOptions,
  taskFingerprint
} from '../src/productionOutboxSender.js';
import { declareDone } from '../src/completionFlow.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR ||
  join(here, '..', '..', 'tests', 'fixtures');
const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const EXPECTED = JSON.parse(
  readFileSync(join(FIXTURES, 'notification_texts_expected.json'), 'utf8')
);

const GROUP = '120363000000000000@g.us';
const JID = {
  1: '33600000001@s.whatsapp.net',
  2: '33600000002@s.whatsapp.net',
  3: '33600000003@s.whatsapp.net'
};
const DUE = '2026-12-19T12:00:00+01:00';
const TARGET = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const MEMBER = { Alex: 1, Bruno: 2, Chris: 3 };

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

function taskIds(member) {
  return Object.entries(TARGET)
    .filter(([, name]) => name === member)
    .map(([code]) => `cleaning:2026-12-13:${code}`)
    .sort();
}

function tasksOf(ids) {
  return ids.map((id) => sql(
    'SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id
  )[0]);
}

function plan(key, kind, day, { member = null, ids = null, body = 'Texte de test.' } = {}) {
  const taskList = ids ?? (member ? taskIds(member) : Object.keys(TARGET)
    .map((code) => `cleaning:2026-12-13:${code}`).sort());
  const finalIds = kind === 'introduction' ? [] : taskList;
  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,
         cycle_sunday, delivery_day, task_ids, fingerprint, body,
         preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-12-13', ?, ?, ?, ?, ?, ?, 'planned', 'x', 'x')`,
  key, kind, member ? 'member' : 'group', member ? MEMBER[member] : null,
  day, JSON.stringify(finalIds), taskFingerprint(tasksOf(finalIds)), body,
  kind === 'cleaning_reminder' ? 1 : 0,
  { introduction: 0, cleaning_announcement: 0, cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
}

function sunday() {
  plan('prod:announce:2026-12-13:group', 'cleaning_announcement', '2026-12-13');
  for (const name of ['Alex', 'Bruno', 'Chris']) {
    plan(`prod:assign:2026-12-13:m${MEMBER[name]}`, 'cleaning_assignment', '2026-12-13', { member: name });
  }
  plan('prod:intro:m2', 'introduction', '2026-12-13', { member: 'Bruno' });
  plan('prod:intro:m3', 'introduction', '2026-12-13', { member: 'Chris' });
}

// Les tests historiques (avant la décision du 10/12 sur l'écart entre deux
// messages au même destinataire) vérifient d'autres règles et envoient
// plusieurs messages au même destinataire dans un seul passage : ils tournent
// avec l'écart désactivé (0), ce qui est le comportement d'avant, inchangé.
// Les tests de l'écart repassent à la valeur par défaut (10) avec GAP_ON.
const GAP_ON = { [RECIPIENT_GAP_ENV]: undefined };

function env(overrides = {}) {
  return {
    HOUSEKEEPER_DELIVERY_MODE: 'live',
    HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
    HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
    [RECIPIENT_GAP_ENV]: '0',
    ...overrides
  };
}

function makeSender({
  at, overrides = {}, failOn = null, instanceId = 'instance-a', connected = true,
  advance = false, groupParticipants = null
} = {}) {
  const sent = [];
  const sleeps = [];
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
    isConnected: () => connected,
    groupJid: GROUP,
    dbFile,
    env: env(overrides),
    clock: () => clock.value,
    sleep: async (ms) => {
      sleeps.push(ms);
      // advance : le temps passe pendant la pause, comme dans l'agent réel.
      if (advance) clock.value = new Date(clock.value.getTime() + ms);
    },
    instanceId,
    groupParticipants,
    logger: { log: (...args) => lines.push(args.join(' ')) }
  });

  return { sender, sent, sleeps, lines, clock };
}

function statuses() {
  return Object.fromEntries(
    sql('SELECT delivery_key, status FROM nm_delivery ORDER BY delivery_key')
      .map((row) => [row.delivery_key, row.status])
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-delivery-'));
  dbFile = join(dir, 'test.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec(SCHEMA);
  for (const [id, name] of [[1, 'Alex'], [2, 'Bruno'], [3, 'Chris']]) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
      .run(id, name, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status,
      private_delivery_enabled, updated_at) VALUES (?, 'verified', 1, 'x')`).run(id);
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

describe('configuration', () => {
  test('off par défaut, valeurs strictes', () => {
    assert.deepEqual(deliveryOptions({}), { mode: 'off', privateEnabled: false, groupEnabled: false });
    assert.throws(() => deliveryOptions({ HOUSEKEEPER_DELIVERY_MODE: 'on' }), /off, simulate ou live/);
    assert.throws(() => deliveryOptions({ HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'yes' }), /true ou false/);
  });

  test('mode off : aucune lecture, aucun envoi', async () => {
    sunday();
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00', overrides: { HOUSEKEEPER_DELIVERY_MODE: 'off' } });
    assert.deepEqual(await sender.tick(), { mode: 'off', ran: false });
    assert.equal(sender.start(), false);
    assert.deepEqual(sent, []);
  });

  test('fenêtre 10:00-21:00 heure de Paris', () => {
    assert.equal(inWindow(new Date('2026-12-13T09:59:00+01:00')), false);
    assert.equal(inWindow(new Date('2026-12-13T10:00:00+01:00')), true);
    assert.equal(inWindow(new Date('2026-12-13T20:59:00+01:00')), true);
    assert.equal(inWindow(new Date('2026-12-13T21:00:00+01:00')), false);
    assert.equal(inWindow(new Date('2026-07-01T08:30:00Z')), true); // 10:30 CEST
  });

  test('empreinte identique à Python', () => {
    assert.equal(taskFingerprint(EXPECTED.fingerprint.tasks), EXPECTED.fingerprint.sha256);
    assert.equal(localDueDay('2026-12-19T23:30:00Z'), '2026-12-20');
    assert.throws(() => localDueDay('2026-12-19T12:00:00'), /fuseau/);
  });
});

describe('envoi live', () => {
  test('rien avant 10:00 ; à 10:00 groupe d\'abord, présentation avant la répartition, 3 s entre envois', async () => {
    sunday();
    const { sender, sent, sleeps, clock } = makeSender({ at: '2026-12-13T09:50:00+01:00' });
    const early = await sender.tick();
    assert.equal(early.reason, 'outside_window');
    assert.deepEqual(sent, []);

    clock.value = new Date('2026-12-13T10:00:00+01:00');
    const summary = await sender.tick();
    assert.equal(summary.sent, 6);
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[2], JID[2], JID[3], JID[3]]);
    assert.deepEqual(
      sql(`SELECT delivery_key FROM nm_delivery_log WHERE event = 'sent' ORDER BY id`).map((r) => r.delivery_key),
      ['prod:announce:2026-12-13:group', 'prod:assign:2026-12-13:m1', 'prod:intro:m2',
        'prod:assign:2026-12-13:m2', 'prod:intro:m3', 'prod:assign:2026-12-13:m3']
    );
    assert.deepEqual(sleeps, Array(6).fill(3000));
    assert.ok(sent.every((s) => /^3EB0[0-9A-F]{20}$/.test(s.messageId)));
    const stored = sql(`SELECT message_id FROM nm_delivery WHERE delivery_key = 'prod:intro:m2'`)[0];
    assert.equal(stored.message_id, sent[2].messageId);
    assert.ok(Object.values(statuses()).every((s) => s === 'sent'));
    const intro = sql('SELECT member_id, intro_sent_at FROM hk_member_identity ORDER BY member_id');
    assert.equal(intro[0].intro_sent_at, null);
    assert.ok(intro[1].intro_sent_at && intro[2].intro_sent_at);

    // Idempotence : un second passage n'envoie rien.
    clock.value = new Date('2026-12-13T10:01:00+01:00');
    assert.equal((await sender.tick()).sent, 0);
    assert.equal(sent.length, 6);
  });

  test('jour passé : expiré, jamais envoyé', async () => {
    plan('prod:remind:2026-12-14:m1', 'cleaning_reminder', '2026-12-14', { member: 'Alex' });
    const { sender, sent } = makeSender({ at: '2026-12-15T10:00:00+01:00' });
    const summary = await sender.tick();
    assert.equal(summary.expired, 1);
    assert.deepEqual(sent, []);
    assert.equal(statuses()['prod:remind:2026-12-14:m1'], 'expired');
  });

  test('reserved au démarrage : ambiguous, sans renvoi', async () => {
    plan('prod:assign:2026-12-13:m1', 'cleaning_assignment', '2026-12-13', { member: 'Alex' });
    sql(`UPDATE nm_delivery SET status = 'reserved' WHERE delivery_key = 'prod:assign:2026-12-13:m1'`);
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    const summary = await sender.tick();
    assert.equal(summary.recovered, 1);
    assert.equal(statuses()['prod:assign:2026-12-13:m1'], 'ambiguous');
    await sender.tick();
    assert.deepEqual(sent, []);
  });

  test('exception à l\'envoi : ambiguous, jamais renvoyé, les autres continuent', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      failOn: (jid) => jid === JID[3]
    });
    const summary = await sender.tick();
    assert.equal(summary.ambiguous, 2);
    assert.equal(summary.sent, 4);
    assert.equal(statuses()['prod:intro:m3'], 'ambiguous');
    assert.equal(statuses()['prod:assign:2026-12-13:m3'], 'ambiguous');
    assert.equal(sql('SELECT intro_sent_at FROM hk_member_identity WHERE member_id = 3')[0].intro_sent_at, null);
    clock.value = new Date('2026-12-13T11:00:00+01:00');
    await sender.tick();
    assert.equal(sent.length, 4);
    const reason = sql(`SELECT status_reason FROM nm_delivery WHERE delivery_key = 'prod:intro:m3'`)[0];
    assert.equal(reason.status_reason, 'send_error:TimeoutError');
  });

  test('contrôles : identité, envoi privé, tâches, empreinte, préférences', async () => {
    plan('prod:remind:2026-12-16:m1', 'cleaning_reminder', '2026-12-16', { member: 'Alex' });
    plan('prod:remind:2026-12-16:m2', 'cleaning_reminder', '2026-12-16', { member: 'Bruno' });
    plan('prod:remind:2026-12-16:m3', 'cleaning_reminder', '2026-12-16', { member: 'Chris' });
    // Alex : mute ponctuel le 16 (le plus récent gagne).
    sql(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date,
      weekday, reason, source_message_key, created_at) VALUES
      (?, 'unmute', 'permanent', NULL, NULL, NULL, '', 'k0', 'x'),
      (?, 'mute', 'single_date', '2026-12-16', '2026-12-16', NULL, '', 'k1', 'x')`, JID[1], JID[1]);
    // Chris : tâche terminée depuis la préparation.
    sql(`UPDATE tm_tasks SET status = 'completed', completed_at = 'x', completed_by = 'Chris'
         WHERE id = 'cleaning:2026-12-13:mop'`);
    const { sender, sent } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => s.jid), [JID[2]]);
    const rows = Object.fromEntries(sql('SELECT delivery_key, status, status_reason FROM nm_delivery')
      .map((r) => [r.delivery_key, `${r.status}:${r.status_reason}`]));
    assert.equal(rows['prod:remind:2026-12-16:m1'], 'skipped:muted');
    assert.equal(rows['prod:remind:2026-12-16:m3'], 'skipped:task_not_active');

    plan('prod:remind:2026-12-18:m1', 'cleaning_reminder', '2026-12-18', { member: 'Alex' });
    plan('prod:remind:2026-12-18:m2', 'cleaning_reminder', '2026-12-18', { member: 'Bruno' });
    plan('prod:assign:x:m3', 'cleaning_assignment', '2026-12-18', { member: 'Chris', ids: ['cleaning:2026-12-13:common'] });
    sql(`UPDATE hk_member_identity SET status = 'revoked' WHERE member_id = 1`);
    sql(`UPDATE hk_member_identity SET private_delivery_enabled = 0 WHERE member_id = 2`);
    sql(`UPDATE tm_tasks SET assigned_to = 'Alex' WHERE id = 'cleaning:2026-12-13:common'`);
    const later = makeSender({ at: '2026-12-18T18:00:00+01:00', instanceId: 'instance-a' });
    await later.sender.tick();
    assert.deepEqual(later.sent, []);
    const after = Object.fromEntries(sql('SELECT delivery_key, status_reason FROM nm_delivery')
      .map((r) => [r.delivery_key, r.status_reason]));
    assert.equal(after['prod:remind:2026-12-18:m1'], 'identity_not_usable');
    assert.equal(after['prod:remind:2026-12-18:m2'], 'private_delivery_disabled');
    assert.equal(after['prod:assign:x:m3'], 'tasks_changed');
  });

  test("Housekeeper écrit en premier : identité configured suffit pour l'envoi", async () => {
    sunday();
    sql(`UPDATE hk_member_identity SET status = 'configured'`);
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[2], JID[2], JID[3], JID[3]]);
    assert.equal(sql(`SELECT COUNT(*) AS n FROM nm_delivery WHERE status = 'sent'`)[0].n, 6);
    // La vérification @lid n'est pas faite par le transport.
    assert.deepEqual(sql('SELECT DISTINCT status FROM hk_member_identity').map((r) => r.status),
      ['configured']);
  });

  test('tâche annulée : annonce écartée', async () => {
    plan('prod:announce:2026-12-13:group', 'cleaning_announcement', '2026-12-13');
    sql(`UPDATE tm_tasks SET status = 'cancelled' WHERE id = 'cleaning:2026-12-13:mop'`);
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(sql('SELECT status_reason FROM nm_delivery')[0].status_reason, 'task_cancelled');
  });

  test('arrêt d\'urgence et autorisations groupe / privé', async () => {
    sunday();
    sql(`UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'`);
    const paused = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    assert.equal((await paused.sender.tick()).reason, 'paused');
    assert.deepEqual(paused.sent, []);

    sql(`DELETE FROM hk_settings WHERE name = 'delivery_paused'`);
    const missing = makeSender({ at: '2026-12-13T10:00:00+01:00' });
    assert.equal((await missing.sender.tick()).reason, 'paused');

    sql(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')`);
    const privateOnly = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'false' }
    });
    await privateOnly.sender.tick();
    assert.ok(!privateOnly.sent.some((s) => s.jid === GROUP));
    assert.equal(statuses()['prod:announce:2026-12-13:group'], 'planned');
  });

  test('déconnecté : rien n\'est réservé', async () => {
    sunday();
    const { sender, sent } = makeSender({ at: '2026-12-13T10:00:00+01:00', connected: false });
    assert.equal((await sender.tick()).reason, 'disconnected');
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
  });

  test('une seule instance (bail)', async () => {
    sunday();
    const first = makeSender({ at: '2026-12-13T09:00:00+01:00', instanceId: 'a' });
    await first.sender.tick();
    const second = makeSender({ at: '2026-12-13T09:01:00+01:00', instanceId: 'b' });
    assert.equal((await second.sender.tick()).reason, 'lease_held');
    assert.deepEqual(second.sent, []);
    const later = makeSender({ at: '2026-12-13T10:30:00+01:00', instanceId: 'b' });
    assert.equal((await later.sender.tick()).sent, 6);
  });
});

describe('simulation et journaux', () => {
  test('simulate : aucun envoi, aucun changement d\'état, journal une seule fois', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' },
      connected: false
    });
    const summary = await sender.tick();
    assert.equal(summary.simulated, 6);
    clock.value = new Date('2026-12-13T10:01:00+01:00');
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
    const logs = sql(`SELECT event, reason FROM nm_delivery_log`);
    assert.equal(logs.length, 6);
    assert.ok(logs.every((l) => l.event === 'simulated' && l.reason === 'would_send'));
  });

  test('journaux sans texte ni numéro (aucune suite de 5 chiffres)', async () => {
    sunday();
    plan('prod:remind:2026-12-13:m1', 'cleaning_reminder', '2026-12-12', { member: 'Alex' });
    const { sender, lines } = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      failOn: (jid) => jid === JID[2]
    });
    await sender.tick();
    const logs = sql('SELECT delivery_key, event, reason FROM nm_delivery_log');
    const text = [...lines, ...logs.map((l) => JSON.stringify(l))].join('\n');
    assert.ok(lines.length > 0);
    assert.doesNotMatch(text, /\d{5,}/);
    assert.doesNotMatch(text, /Texte de test/);
    assert.doesNotMatch(text, /whatsapp\.net|g\.us/);
  });

  test('clés test: impossibles dans nm_delivery ; nm_outbox jamais lue', () => {
    assert.throws(() => plan('test:private:001', 'cleaning_assignment', '2026-12-13', { member: 'Alex' }),
      /CHECK/);
    const tables = sql(`SELECT name FROM sqlite_master WHERE name = 'nm_outbox'`);
    assert.deepEqual(tables, []);
  });
});

describe('rappel partiel (tâches déclarées faites après la préparation)', () => {
  const KEY = 'prod:remind:2026-12-16:m2';
  const FULL = EXPECTED['remind_Bruno_2026-12-16'];
  const VARIANTS = EXPECTED['remind_variants_Bruno_2026-12-16'];
  const VACUUM_ONLY = VARIANTS.find((v) => JSON.parse(v.task_ids)[0].endsWith(':vacuum_deep')).body;

  function prepared() {
    plan(KEY, 'cleaning_reminder', '2026-12-16', { member: 'Bruno', body: FULL });
    for (const v of VARIANTS) {
      sql(`INSERT INTO nm_delivery_variant (delivery_key, task_ids, fingerprint, body)
           VALUES (?, ?, ?, ?)`, KEY, v.task_ids, v.fingerprint, v.body);
    }
  }

  function declare(code, at, member = 'Bruno') {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = declareDone(db, { memberName: member, taskCode: code, now: new Date(at) });
      db.exec('COMMIT');
      return result;
    } finally {
      db.close();
    }
  }

  test('textes Python : complet et variantes, sans deux-points', () => {
    assert.match(FULL, /cuisine/);
    assert.equal(VARIANTS.length, 2);
    assert.match(VACUUM_ONLY, /aspirateur/);
    assert.doesNotMatch(VACUUM_ONLY, /cuisine/);
    assert.ok([FULL, ...VARIANTS.map((v) => v.body)].every((t) => !t.includes(':')));
  });

  test('cuisine déclarée à 11:00 : le rappel de 18:00 ne cite que l\'aspirateur', async () => {
    prepared();
    assert.equal(declare('kitchen', '2026-12-16T11:00:00+01:00').done, true);
    const { sender, sent, clock } = makeSender({ at: '2026-12-16T18:00:30+01:00' });
    const summary = await sender.tick();
    assert.equal(summary.sent, 1);
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], `Bonjour Bruno.\n${VACUUM_ONLY}`]]);
    const row = sql('SELECT status, task_ids, fingerprint, body FROM nm_delivery WHERE delivery_key = ?', KEY)[0];
    assert.equal(row.status, 'sent');
    assert.deepEqual(JSON.parse(row.task_ids), ['cleaning:2026-12-13:vacuum_deep']);
    assert.equal(row.fingerprint, taskFingerprint(tasksOf(['cleaning:2026-12-13:vacuum_deep'])));
    assert.equal(row.body, VACUUM_ONLY);
    assert.deepEqual(
      sql('SELECT event, reason FROM nm_delivery_log WHERE delivery_key = ? ORDER BY id', KEY)
        .map((l) => `${l.event}:${l.reason}`),
      ['refreshed:partial_done', 'reserved:null', 'sent:null']
    );
    // Idempotence : la clé est envoyée une seule fois.
    clock.value = new Date('2026-12-16T19:00:00+01:00');
    await sender.tick();
    assert.equal(sent.length, 1);
  });

  test('toutes les tâches faites : pas de rappel', async () => {
    prepared();
    declare('kitchen', '2026-12-16T10:30:00+01:00');
    declare('vacuum_deep', '2026-12-16T10:31:00+01:00');
    const { sender, sent } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(sql('SELECT status_reason FROM nm_delivery WHERE delivery_key = ?', KEY)[0].status_reason,
      'task_not_active');
  });

  test('aucune tâche faite : texte complet', async () => {
    prepared();
    const { sender, sent } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent.map((s) => s.text), [`Bonjour Bruno.\n${FULL}`]);
  });

  test('sans variante valide (absente ou empreinte fausse) : écarté comme avant', async () => {
    prepared();
    sql(`UPDATE nm_delivery_variant SET fingerprint = 'x'`);
    declare('kitchen', '2026-12-16T10:30:00+01:00');
    const { sender, sent } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(sql('SELECT status, status_reason, body FROM nm_delivery WHERE delivery_key = ?', KEY)[0].status_reason,
      'task_not_active');
    assert.equal(sql('SELECT body FROM nm_delivery WHERE delivery_key = ?', KEY)[0].body, FULL);
  });

  test('exception à l\'envoi : ambiguous, jamais relancé', async () => {
    prepared();
    declare('kitchen', '2026-12-16T10:30:00+01:00');
    const { sender, sent, clock } = makeSender({ at: '2026-12-16T18:00:00+01:00', failOn: () => true });
    assert.equal((await sender.tick()).ambiguous, 1);
    clock.value = new Date('2026-12-16T19:00:00+01:00');
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(sql('SELECT status FROM nm_delivery WHERE delivery_key = ?', KEY)[0].status, 'ambiguous');
  });

  test('simulate : journal would_send_partial, aucun changement', async () => {
    prepared();
    declare('kitchen', '2026-12-16T10:30:00+01:00');
    const { sender, sent } = makeSender({
      at: '2026-12-16T18:00:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' }
    });
    await sender.tick();
    assert.deepEqual(sent, []);
    const row = sql('SELECT status, body FROM nm_delivery WHERE delivery_key = ?', KEY)[0];
    assert.deepEqual([row.status, row.body], ['planned', FULL]);
    assert.deepEqual(sql('SELECT event, reason FROM nm_delivery_log').map((l) => `${l.event}:${l.reason}`),
      ['simulated:would_send_partial']);
  });
});

// ============================================================
// HEURE DE DÉPART DES RAPPELS (décision du 10/12)
// Rappels du lundi au vendredi à partir de 18:00 ; samedi, dimanche et tous
// les autres messages à partir de 10:00. Règle (type, jour), aucune colonne.
// ============================================================

describe('heure de départ des rappels', () => {
  const CASES = JSON.parse(
    readFileSync(join(FIXTURES, 'delivery_not_before_cases.json'), 'utf8')
  );

  function remindersOn(day, body = undefined) {
    for (const name of ['Alex', 'Bruno', 'Chris']) {
      plan(`prod:remind:${day}:m${MEMBER[name]}`, 'cleaning_reminder', day, {
        member: name,
        ...(body ? { body } : {})
      });
    }
  }

  function logCount() {
    return sql('SELECT COUNT(*) AS n FROM nm_delivery_log')[0].n;
  }

  test('notBefore : cas partagés avec Python (tests/fixtures/delivery_not_before_cases.json)', () => {
    assert.ok(CASES.length >= 17);
    for (const c of CASES) {
      assert.equal(notBefore(c.kind, c.delivery_day), c.not_before, `${c.kind} ${c.delivery_day}`);
    }
    // Jour illisible : fermé, jamais de départ implicite.
    assert.throws(() => notBefore('cleaning_reminder', '2026-12-14T10:00'), /invalide/);
    assert.throws(() => notBefore('cleaning_reminder', undefined), /invalide/);
    assert.throws(() => notBefore('cleaning_reminder', ''), /invalide/);
  });

  for (const [day, label] of [
    ['2026-12-14', 'lundi'],
    ['2026-12-16', 'mercredi'],
    ['2026-12-18', 'vendredi'],
    ['2026-12-28', 'lundi des fêtes'],
    ['2026-12-30', 'mercredi des fêtes']
  ]) {
    test(`${label} ${day} : rien avant 18:00, même à 10:05 ; à 18:00 les trois rappels partent`, async () => {
      remindersOn(day);
      const { sender, sent, sleeps, clock } = makeSender({ at: `${day}T09:50:00+01:00` });

      for (const time of ['09:50', '10:00', '10:05', '12:30', '17:59']) {
        clock.value = new Date(`${day}T${time}:00+01:00`);
        const summary = await sender.tick();
        assert.equal(summary.sent, 0, time);
        assert.equal(summary.skipped, 0, time);
        assert.equal(summary.ambiguous, 0, time);
      }

      // Rien n'est parti, rien n'est écarté, rien n'est écrit (ni journal ni état).
      assert.deepEqual(sent, []);
      assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
      assert.equal(logCount(), 0);

      clock.value = new Date(`${day}T18:00:00+01:00`);
      const summary = await sender.tick();
      assert.equal(summary.sent, 3);
      assert.deepEqual(sent.map((s) => s.jid), [JID[1], JID[2], JID[3]]);
      assert.deepEqual(sleeps, [3000, 3000, 3000]);
      assert.ok(Object.values(statuses()).every((s) => s === 'sent'));

      // Idempotence : jamais deux fois.
      clock.value = new Date(`${day}T18:05:00+01:00`);
      assert.equal((await sender.tick()).sent, 0);
      assert.equal(sent.length, 3);
    });
  }

  test('samedi 19/12 : rappels à partir de 10:00 comme avant, rien avant', async () => {
    remindersOn('2026-12-19');
    const { sender, sent, clock } = makeSender({ at: '2026-12-19T09:59:00+01:00' });
    assert.equal((await sender.tick()).reason, 'outside_window');
    assert.deepEqual(sent, []);

    clock.value = new Date('2026-12-19T10:00:00+01:00');
    assert.equal((await sender.tick()).sent, 3);
    assert.deepEqual(sent.map((s) => s.jid), [JID[1], JID[2], JID[3]]);
  });

  test('jeudi 31/12 (échéance des fêtes) : à partir de 18:00, texte « au plus tard »', async () => {
    const body = EXPECTED['remind_Bruno_2026-12-31'];
    assert.match(body, /à faire aujourd'hui au plus tard, jeudi 31 décembre\. Si c'est déjà fait/);
    assert.ok(!body.includes(':'));
    plan('prod:remind:2026-12-31:m2', 'cleaning_reminder', '2026-12-31', { member: 'Bruno', body });

    const { sender, sent, clock } = makeSender({ at: '2026-12-31T10:05:00+01:00' });
    assert.equal((await sender.tick()).sent, 0);
    clock.value = new Date('2026-12-31T17:59:00+01:00');
    assert.equal((await sender.tick()).sent, 0);
    assert.deepEqual(sent, []);

    clock.value = new Date('2026-12-31T18:00:00+01:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], `Bonjour Bruno.\n${body}`]]);
  });

  test('texte du jour d\'échéance : Python (fixture) contre le texte des autres jours', () => {
    assert.equal(EXPECTED.remind_templates.today, 'aujourd\'hui au plus tard, {jour}');
    assert.equal(EXPECTED.remind_templates.later, 'd\'ici le {jour}');
    assert.match(EXPECTED['remind_Alex_2026-12-19'], /à faire aujourd'hui au plus tard, samedi 19 décembre\./);
    assert.match(EXPECTED['remind_Chris_2026-12-14'], /à faire d'ici le samedi 19 décembre\./);
    assert.match(EXPECTED['remind_Bruno_2026-12-16'], /à faire d'ici le samedi 19 décembre\./);
  });

  test('simulate : aucune ligne de journal avant l\'heure, « would_send » à 18:00', async () => {
    remindersOn('2026-12-16');
    const { sender, sent, clock } = makeSender({
      at: '2026-12-16T10:05:00+01:00',
      overrides: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' }
    });
    assert.equal((await sender.tick()).simulated, 0);
    assert.equal(logCount(), 0);

    clock.value = new Date('2026-12-16T18:00:00+01:00');
    assert.equal((await sender.tick()).simulated, 3);
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
    assert.deepEqual(
      sql('SELECT event, reason FROM nm_delivery_log').map((l) => `${l.event}:${l.reason}`),
      ['simulated:would_send', 'simulated:would_send', 'simulated:would_send']
    );
  });

  test('delivery_paused toujours prioritaire à 18:00 ; l\'envoi reprend ensuite le même jour', async () => {
    remindersOn('2026-12-16');
    sql(`UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'`);
    const { sender, sent, clock } = makeSender({ at: '2026-12-16T18:00:00+01:00' });
    assert.equal((await sender.tick()).reason, 'paused');
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));

    sql(`UPDATE hk_settings SET value = 'false' WHERE name = 'delivery_paused'`);
    clock.value = new Date('2026-12-16T18:10:00+01:00');
    assert.equal((await sender.tick()).sent, 3);
  });

  test('fin de fenêtre et expiration inchangées : 21:00 rien, lendemain expiré', async () => {
    remindersOn('2026-12-16');
    const { sender, sent, clock } = makeSender({ at: '2026-12-16T21:00:00+01:00' });
    assert.equal((await sender.tick()).reason, 'outside_window');
    assert.deepEqual(sent, []);

    clock.value = new Date('2026-12-17T10:00:00+01:00');
    const summary = await sender.tick();
    assert.equal(summary.expired, 3);
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'expired'));
  });

  test('envoi ambigu à 18:00 : jamais renvoyé ; interrompu (reserved) : ambiguous, jamais renvoyé', async () => {
    remindersOn('2026-12-18');
    sql(`UPDATE nm_delivery SET status = 'reserved' WHERE delivery_key = 'prod:remind:2026-12-18:m1'`);
    const { sender, sent, clock } = makeSender({
      at: '2026-12-18T18:00:00+01:00',
      failOn: (jid) => jid === JID[2]
    });
    const summary = await sender.tick();
    assert.equal(summary.recovered, 1);
    assert.equal(summary.ambiguous, 1);
    assert.equal(summary.sent, 1);
    assert.deepEqual(sent.map((s) => s.jid), [JID[3]]);

    for (const time of ['18:05', '19:30', '20:59']) {
      clock.value = new Date(`2026-12-18T${time}:00+01:00`);
      await sender.tick();
    }
    assert.equal(sent.length, 1);
    assert.equal(statuses()['prod:remind:2026-12-18:m1'], 'ambiguous');
    assert.equal(statuses()['prod:remind:2026-12-18:m2'], 'ambiguous');
    assert.equal(statuses()['prod:remind:2026-12-18:m3'], 'sent');
  });

  test('une présentation rejouée un jour de semaine part à 10:00 ; le rappel du même membre attend 18:00', async () => {
    plan('prod:intro:m2', 'introduction', '2026-12-14', { member: 'Bruno' });
    plan('prod:remind:2026-12-14:m2', 'cleaning_reminder', '2026-12-14', { member: 'Bruno' });
    const { sender, sent, clock } = makeSender({ at: '2026-12-14T10:05:00+01:00' });
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => s.jid), [JID[2]]);
    assert.equal(statuses()['prod:intro:m2'], 'sent');
    assert.equal(statuses()['prod:remind:2026-12-14:m2'], 'planned');

    clock.value = new Date('2026-12-14T18:00:00+01:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(sent.length, 2);
    assert.equal(statuses()['prod:remind:2026-12-14:m2'], 'sent');
  });

  test('un rappel muté reste planned avant 18:00 puis est écarté à 18:00 (préférence évaluée à l\'envoi)', async () => {
    plan('prod:remind:2026-12-16:m1', 'cleaning_reminder', '2026-12-16', { member: 'Alex' });
    sql(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date,
      weekday, reason, source_message_key, created_at) VALUES
      (?, 'mute', 'single_date', '2026-12-16', '2026-12-16', NULL, '', 'k1', 'x')`, JID[1]);
    const { sender, sent, clock } = makeSender({ at: '2026-12-16T10:05:00+01:00' });
    await sender.tick();
    assert.equal(statuses()['prod:remind:2026-12-16:m1'], 'planned');

    clock.value = new Date('2026-12-16T18:00:00+01:00');
    await sender.tick();
    assert.deepEqual(sent, []);
    assert.equal(
      sql(`SELECT status_reason FROM nm_delivery WHERE delivery_key = 'prod:remind:2026-12-16:m1'`)[0].status_reason,
      'muted'
    );
  });

  test('dimanche 13/12 et 27/12 : annonce, présentations et répartitions restent à 10:00', async () => {
    for (const c of CASES.filter((x) => x.kind !== 'cleaning_reminder' && x.weekday === 'dimanche')) {
      assert.equal(notBefore(c.kind, c.delivery_day), '10:00');
    }
    sunday();
    const { sender, sent, clock } = makeSender({ at: '2026-12-13T09:59:00+01:00' });
    assert.equal((await sender.tick()).reason, 'outside_window');
    clock.value = new Date('2026-12-13T10:00:00+01:00');
    assert.equal((await sender.tick()).sent, 6);
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[2], JID[2], JID[3], JID[3]]);
  });

  test('rappel partiel du samedi (échéance) : variante « au plus tard », à partir de 10:00', async () => {
    const KEY = 'prod:remind:2026-12-19:m2';
    const FULL = EXPECTED['remind_Bruno_2026-12-19'];
    const VARIANTS = EXPECTED['remind_variants_Bruno_2026-12-19'];
    const VACUUM_ONLY = VARIANTS.find((v) => JSON.parse(v.task_ids)[0].endsWith(':vacuum_deep')).body;
    assert.match(FULL, /au plus tard, samedi 19 décembre/);
    assert.match(VACUUM_ONLY, /aspirateur.*au plus tard, samedi 19 décembre/);

    plan(KEY, 'cleaning_reminder', '2026-12-19', { member: 'Bruno', body: FULL });
    for (const v of VARIANTS) {
      sql(`INSERT INTO nm_delivery_variant (delivery_key, task_ids, fingerprint, body)
           VALUES (?, ?, ?, ?)`, KEY, v.task_ids, v.fingerprint, v.body);
    }

    const db = new DatabaseSync(dbFile);
    try {
      db.exec('BEGIN IMMEDIATE');
      declareDone(db, { memberName: 'Bruno', taskCode: 'kitchen', now: new Date('2026-12-19T09:00:00+01:00') });
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const { sender, sent } = makeSender({ at: '2026-12-19T10:00:00+01:00' });
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => [s.jid, s.text]), [[JID[2], `Bonjour Bruno.\n${VACUUM_ONLY}`]]);
  });
});

// ============================================================
// ÉCART ENTRE DEUX MESSAGES AU MÊME DESTINATAIRE (décision du 10/12)
// Au moins 10 minutes entre deux messages envoyés à la même conversation
// (membre ou groupe), mesurées sur sent_at ; destinataires différents : 3 s.
// Un message qui attend reste planned, sans écriture. Un envoi ambigu ne
// libère pas le suivant. Aucune colonne ajoutée à nm_delivery.
// ============================================================

describe('écart de 10 minutes entre deux messages au même destinataire', () => {
  const GAP_CASES = JSON.parse(
    readFileSync(join(FIXTURES, 'delivery_recipient_gap_cases.json'), 'utf8')
  );
  const T = (day, time) => new Date(`${day}T${time}+01:00`);
  const SUNDAY = '2026-12-13';
  const TEN_MIN = 10 * 60 * 1000;

  function logCount() {
    return sql('SELECT COUNT(*) AS n FROM nm_delivery_log')[0].n;
  }

  function stamps() {
    return JSON.stringify(sql(
      'SELECT delivery_key, status, updated_at, message_id, sent_at FROM nm_delivery ORDER BY delivery_key'
    ));
  }

  function recipientOf(row) {
    return row.audience === 'group' ? 'groupe' : `m${row.member_id}`;
  }

  // Heures d'envoi réelles (sent_at) par destinataire, dans l'ordre.
  function sentTimes() {
    const by = {};
    for (const row of sql(`SELECT delivery_key, audience, member_id, sent_at FROM nm_delivery
        WHERE status = 'sent' ORDER BY sent_at, delivery_key`)) {
      (by[recipientOf(row)] ??= []).push({ key: row.delivery_key, at: Date.parse(row.sent_at) });
    }
    return by;
  }

  // Jamais deux messages du même destinataire à moins de 10 minutes.
  function assertNeverCloserThan(ms = TEN_MIN) {
    for (const [who, list] of Object.entries(sentTimes())) {
      for (let i = 1; i < list.length; i += 1) {
        assert.ok(
          list[i].at - list[i - 1].at >= ms,
          `${who} : ${list[i - 1].key} puis ${list[i].key}, ${(list[i].at - list[i - 1].at) / 1000} s`
        );
      }
    }
  }

  function planned() {
    return Object.entries(statuses()).filter(([, s]) => s === 'planned').map(([k]) => k);
  }

  test('constante exportée et lecture de la variable : cas partagés avec Python', () => {
    assert.equal(RECIPIENT_GAP_MINUTES, 10);
    assert.equal(RECIPIENT_GAP_ENV, 'HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES');
    assert.deepEqual(recipientGapOptions({}), { minutes: 10, invalid: false });

    for (const c of GAP_CASES.env) {
      const given = c.value === null ? {} : { [RECIPIENT_GAP_ENV]: c.value };
      assert.deepEqual(recipientGapOptions(given), { minutes: c.minutes, invalid: c.invalid }, JSON.stringify(c.value));
    }
  });

  test('heures prévues : cas partagés avec Python (aperçu)', () => {
    assert.ok(GAP_CASES.schedules.length >= 10);
    for (const c of GAP_CASES.schedules) {
      assert.deepEqual(
        plannedSendTimes(c.messages, c.gap_minutes),
        c.expected.map((e) => ({ at: e.at, delayed: e.delayed, inWindow: e.in_window })),
        c.label
      );
    }
  });

  test('l\'agent expose l\'écart configuré ; valeur illisible : 10 minutes, signalé au démarrage', async () => {
    assert.equal(makeSender({ at: '2026-12-13T09:00:00+01:00', overrides: GAP_ON }).sender.recipientGapMinutes, 10);
    assert.equal(makeSender({ at: '2026-12-13T09:00:00+01:00' }).sender.recipientGapMinutes, 0);
    assert.equal(makeSender({ at: '2026-12-13T09:00:00+01:00', overrides: { [RECIPIENT_GAP_ENV]: '25' } }).sender.recipientGapMinutes, 25);

    const bad = makeSender({ at: '2026-12-13T09:00:00+01:00', overrides: { [RECIPIENT_GAP_ENV]: 'dix' } });
    assert.equal(bad.sender.recipientGapMinutes, 10);
    assert.equal(bad.sender.start(), true);
    bad.sender.stop();
    // Laisse finir le premier passage lancé par start() avant de nettoyer.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(bad.lines.some((l) => l.includes('"recipient_gap_minutes":10') && l.includes('"recipient_gap_invalid":true')));
  });

  test('dimanche 13/12 (horloge figée) : 10:00 quatre messages, rien de 10:01 à 10:09, 10:10 les deux répartitions', async () => {
    sunday();
    const { sender, sent, sleeps, clock } = makeSender({ at: `${SUNDAY}T09:59:00+01:00`, overrides: GAP_ON });
    assert.equal((await sender.tick()).reason, 'outside_window');

    clock.value = T(SUNDAY, '10:00:00');
    let summary = await sender.tick();
    assert.equal(summary.sent, 4);
    assert.equal(summary.held, 2);
    // Groupe, Alex, présentation de Bruno, présentation de Chris.
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[2], JID[3]]);
    assert.deepEqual(sleeps, [3000, 3000, 3000, 3000]);
    assert.deepEqual(planned(), ['prod:assign:2026-12-13:m2', 'prod:assign:2026-12-13:m3']);

    // Le message qui attend ne produit aucune écriture : ni état, ni journal.
    const logBefore = logCount();
    const stampBefore = stamps();
    for (const minute of ['01', '02', '05', '09']) {
      clock.value = T(SUNDAY, `10:${minute}:00`);
      summary = await sender.tick();
      assert.equal(summary.sent, 0, minute);
      assert.equal(summary.held, 2, minute);
    }
    clock.value = T(SUNDAY, '10:09:59');
    assert.equal((await sender.tick()).sent, 0);
    assert.equal(sent.length, 4);
    assert.equal(logCount(), logBefore);
    assert.equal(stamps(), stampBefore);

    clock.value = T(SUNDAY, '10:10:00');
    summary = await sender.tick();
    assert.equal(summary.sent, 2);
    assert.deepEqual(sent.slice(4).map((s) => s.jid), [JID[2], JID[3]]);
    assert.deepEqual(sleeps.slice(4), [3000, 3000]);
    assert.ok(Object.values(statuses()).every((s) => s === 'sent'));
    assertNeverCloserThan();

    // Idempotence : rien de plus, jamais deux fois.
    for (const time of ['10:11:00', '10:30:00', '20:59:00']) {
      clock.value = T(SUNDAY, time);
      assert.equal((await sender.tick()).sent, 0, time);
    }
    assert.equal(sent.length, 6);
  });

  test('dimanche 13/12 (le temps passe pendant les pauses de 3 s) : 10:00, 10:01, 10:10 retenu, 10:11 envoyé', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON, advance: true });

    await sender.tick();
    assert.equal(sent.length, 4);
    // Destinataires différents : 3 s entre deux envois consécutifs du même passage.
    const first = sql(`SELECT sent_at FROM nm_delivery WHERE status = 'sent' ORDER BY sent_at`).map((r) => Date.parse(r.sent_at));
    assert.deepEqual(first.slice(1).map((t, i) => t - first[i]), [3000, 3000, 3000]);

    clock.value = T(SUNDAY, '10:01:00');
    assert.equal((await sender.tick()).sent, 0);

    // Les présentations sont parties à 10:00:06 et 10:00:09 : à 10:10:00 il
    // manque encore quelques secondes, l'écart se mesure sur l'heure réelle.
    clock.value = T(SUNDAY, '10:10:00');
    const early = await sender.tick();
    assert.equal(early.sent, 0);
    assert.equal(early.held, 2);

    clock.value = T(SUNDAY, '10:11:00');
    assert.equal((await sender.tick()).sent, 2);
    const second = sql(`SELECT sent_at FROM nm_delivery WHERE status = 'sent' ORDER BY sent_at`)
      .map((r) => Date.parse(r.sent_at)).slice(4);
    assert.equal(second[1] - second[0], 3000);
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[2], JID[3], JID[2], JID[3]]);
    assertNeverCloserThan();
  });

  test('redémarrage de l\'agent entre les deux : l\'écart se lit en base, rien n\'est renvoyé ni avancé', async () => {
    sunday();
    const first = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    assert.equal((await first.sender.tick()).sent, 4);

    // Nouvel agent (autre instance, mémoire vide) une fois le bail expiré.
    const second = makeSender({ at: `${SUNDAY}T10:04:00+01:00`, overrides: GAP_ON, instanceId: 'instance-b' });
    let summary = await second.sender.tick();
    assert.equal(summary.sent, 0);
    assert.equal(summary.held, 2);
    assert.equal(summary.recovered, 0);

    second.clock.value = T(SUNDAY, '10:09:00');
    assert.equal((await second.sender.tick()).sent, 0);
    second.clock.value = T(SUNDAY, '10:10:00');
    summary = await second.sender.tick();
    assert.equal(summary.sent, 2);
    assert.deepEqual(second.sent.map((s) => s.jid), [JID[2], JID[3]]);
    assert.equal(first.sent.length, 4);
    assert.ok(Object.values(statuses()).every((s) => s === 'sent'));
    assertNeverCloserThan();
  });

  test('redémarrage pendant un envoi (reserved) : ambiguous, le suivant du même destinataire attend', async () => {
    sunday();
    sql(`UPDATE nm_delivery SET status = 'reserved', reserved_at = '2026-12-13T09:00:00.000Z'
         WHERE delivery_key = 'prod:intro:m2'`);
    const { sender, sent, clock, lines } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    const summary = await sender.tick();
    assert.equal(summary.recovered, 1);
    assert.equal(statuses()['prod:intro:m2'], 'ambiguous');
    // Les autres destinataires partent ; Bruno ne reçoit rien de plus.
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[3]]);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');

    for (const time of ['10:10:00', '12:00:00', '20:59:00']) {
      clock.value = T(SUNDAY, time);
      await sender.tick();
    }
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[3], JID[3]]);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');
    assert.ok(lines.some((l) => l.includes('envoi différé') && l.includes('previous_unresolved')));
  });

  test('message précédent ambigu (exception à l\'envoi) : le suivant ne part pas, même après des heures', async () => {
    sunday();
    let first = true;
    const { sender, sent, clock, lines } = makeSender({
      at: `${SUNDAY}T10:00:00+01:00`,
      overrides: GAP_ON,
      failOn: (jid) => {
        if (jid !== JID[2] || !first) return false;
        first = false;
        return true;
      }
    });
    const summary = await sender.tick();
    assert.equal(summary.ambiguous, 1);
    assert.equal(summary.sent, 3);
    assert.equal(statuses()['prod:intro:m2'], 'ambiguous');
    assert.equal(sql('SELECT intro_sent_at FROM hk_member_identity WHERE member_id = 2')[0].intro_sent_at, null);

    for (const time of ['10:10:00', '10:11:00', '11:30:00', '20:59:00']) {
      clock.value = T(SUNDAY, time);
      await sender.tick();
    }
    // Chris a reçu ses deux messages, Bruno aucun de plus : jamais de renvoi.
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, JID[1], JID[3], JID[3]]);
    assert.equal(statuses()['prod:intro:m2'], 'ambiguous');
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');
    assert.equal(statuses()['prod:assign:2026-12-13:m3'], 'sent');

    // Le journal et la console ne contiennent ni texte ni numéro.
    assert.ok(lines.some((l) => l.includes('envoi différé')));
    assert.ok(!lines.join('\n').match(/\d{9,}/));

    // Lendemain : tout ce qui n'est pas parti expire, rien ne part.
    clock.value = T('2026-12-14', '10:00:00');
    const next = await sender.tick();
    assert.equal(next.expired, 1);
    assert.equal(sent.length, 4);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'expired');
  });

  test('ambigu résolu « sent » par l\'administrateur : l\'écart repart de l\'heure de résolution', async () => {
    sunday();
    let first = true;
    const { sender, sent, clock } = makeSender({
      at: `${SUNDAY}T10:00:00+01:00`,
      overrides: GAP_ON,
      failOn: (jid) => (jid === JID[2] && first ? !(first = false) : false)
    });
    await sender.tick();
    // 10:10 : Chris reçoit sa répartition, Bruno reste bloqué par l'envoi ambigu.
    clock.value = T(SUNDAY, '10:10:00');
    await sender.tick();
    assert.equal(statuses()['prod:intro:m2'], 'ambiguous');

    // Équivalent de comms_admin delivery-resolve --as sent (sent_at = heure de résolution).
    sql(`UPDATE nm_delivery SET status = 'sent', status_reason = 'resolved_by_admin',
           sent_at = '2026-12-13T11:00:00+01:00', updated_at = '2026-12-13T11:00:00+01:00'
         WHERE delivery_key = 'prod:intro:m2'`);
    clock.value = T(SUNDAY, '11:09:00');
    assert.equal((await sender.tick()).sent, 0);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');
    clock.value = T(SUNDAY, '11:10:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(sent.at(-1).jid, JID[2]);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'sent');
  });

  test('ambigu remis en file (requeue) : la présentation repart d\'abord, la répartition 10 minutes après', async () => {
    sunday();
    let first = true;
    const { sender, sent, clock } = makeSender({
      at: `${SUNDAY}T10:00:00+01:00`,
      overrides: GAP_ON,
      failOn: (jid) => (jid === JID[2] && first ? !(first = false) : false)
    });
    await sender.tick();
    clock.value = T(SUNDAY, '10:10:00');
    await sender.tick();
    sql(`UPDATE nm_delivery SET status = 'planned', status_reason = 'requeued_by_admin',
           message_id = NULL, reserved_at = NULL WHERE delivery_key = 'prod:intro:m2'`);

    clock.value = T(SUNDAY, '10:30:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(sent.at(-1).jid, JID[2]);
    assert.equal(statuses()['prod:intro:m2'], 'sent');
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');
    clock.value = T(SUNDAY, '10:39:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T(SUNDAY, '10:40:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'sent');
    assertNeverCloserThan();
  });

  test('heure d\'envoi illisible sur un message déjà parti : fermé, le suivant attend', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    await sender.tick();
    sql(`UPDATE nm_delivery SET sent_at = '2026-12-13 10:00:00' WHERE delivery_key = 'prod:intro:m2'`);
    clock.value = T(SUNDAY, '12:00:00');
    await sender.tick();
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');
    assert.equal(statuses()['prod:assign:2026-12-13:m3'], 'sent');
    assert.equal(sent.length, 5);
  });

  test('delivery_paused : prioritaire, et l\'écart reste mesuré sur l\'heure d\'envoi réelle', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    assert.equal((await sender.tick()).sent, 4);

    sql(`UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'`);
    clock.value = T(SUNDAY, '10:10:00');
    assert.equal((await sender.tick()).reason, 'paused');
    assert.equal(sent.length, 4);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'planned');

    // Reprise bien après l'écart : les deux répartitions partent aussitôt.
    sql(`UPDATE hk_settings SET value = 'false' WHERE name = 'delivery_paused'`);
    clock.value = T(SUNDAY, '10:35:00');
    assert.equal((await sender.tick()).sent, 2);
    assertNeverCloserThan();
  });

  test('delivery_paused dès 10:00 puis reprise à 10:30 : premiers messages, puis les suivants 10 minutes après', async () => {
    sunday();
    sql(`UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'`);
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    assert.equal((await sender.tick()).reason, 'paused');
    assert.deepEqual(sent, []);

    sql(`UPDATE hk_settings SET value = 'false' WHERE name = 'delivery_paused'`);
    clock.value = T(SUNDAY, '10:30:00');
    assert.equal((await sender.tick()).sent, 4);
    clock.value = T(SUNDAY, '10:39:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T(SUNDAY, '10:40:00');
    assert.equal((await sender.tick()).sent, 2);
    assert.equal(sent.length, 6);
    assertNeverCloserThan();
  });

  test('fin de fenêtre : un message qui ne peut pas partir avant 21:00 reste planned puis expire', async () => {
    sunday();
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T20:55:00+01:00`, overrides: GAP_ON });
    assert.equal((await sender.tick()).sent, 4);

    const logBefore = logCount();
    for (const time of ['20:59:00', '21:00:00', '21:05:00', '23:00:00']) {
      clock.value = T(SUNDAY, time);
      await sender.tick();
    }
    assert.equal(sent.length, 4);
    assert.deepEqual(planned(), ['prod:assign:2026-12-13:m2', 'prod:assign:2026-12-13:m3']);
    assert.equal(logCount(), logBefore);

    clock.value = T('2026-12-14', '10:00:00');
    assert.equal((await sender.tick()).expired, 2);
    assert.equal(sent.length, 4);
    assert.equal(statuses()['prod:assign:2026-12-13:m2'], 'expired');
  });

  test('dernières minutes de la fenêtre : un message prêt part encore à 20:58, à 21:00 plus rien', async () => {
    plan('prod:intro:m2', 'introduction', '2026-12-14', { member: 'Bruno' });
    plan('prod:remind:2026-12-14:m2', 'cleaning_reminder', '2026-12-14', { member: 'Bruno' });
    sql(`UPDATE nm_delivery SET status = 'sent', sent_at = '2026-12-14T19:49:00+01:00'
         WHERE delivery_key = 'prod:intro:m2'`);
    const { sender, sent, clock } = makeSender({ at: '2026-12-14T20:58:00+01:00', overrides: GAP_ON });
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(sent.length, 1);
    clock.value = T('2026-12-14', '21:00:00');
    assert.equal((await sender.tick()).reason, 'outside_window');
  });

  test('rappel de 18:00 : jamais retardé par un message de la matinée', async () => {
    plan('prod:intro:m2', 'introduction', '2026-12-14', { member: 'Bruno' });
    for (const name of ['Alex', 'Bruno', 'Chris']) {
      plan(`prod:remind:2026-12-14:m${MEMBER[name]}`, 'cleaning_reminder', '2026-12-14', { member: name });
    }
    const { sender, sent, clock } = makeSender({ at: '2026-12-14T10:05:00+01:00', overrides: GAP_ON, advance: true });
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => s.jid), [JID[2]]);

    clock.value = T('2026-12-14', '17:59:00');
    assert.equal((await sender.tick()).sent, 0);

    clock.value = T('2026-12-14', '18:00:00');
    const summary = await sender.tick();
    assert.equal(summary.sent, 3);
    assert.equal(summary.held, 0);
    assert.deepEqual(sent.map((s) => s.jid), [JID[2], JID[1], JID[2], JID[3]]);
    // Pas de retard dû au message de la matinée : seulement les 3 s entre
    // destinataires (Alex à 18:00:00, Bruno à 18:00:03).
    const own = sql(`SELECT sent_at FROM nm_delivery WHERE delivery_key = 'prod:remind:2026-12-14:m2'`)[0];
    assert.equal(own.sent_at, '2026-12-14T17:00:03.000Z');
    assertNeverCloserThan();
  });

  test('deux messages à la même personne à 18:00 : le second attend 10 minutes', async () => {
    plan('prod:intro:m2', 'introduction', '2026-12-14', { member: 'Bruno' });
    for (const name of ['Alex', 'Bruno', 'Chris']) {
      plan(`prod:remind:2026-12-14:m${MEMBER[name]}`, 'cleaning_reminder', '2026-12-14', { member: name });
    }
    // L'agent n'a rien envoyé de la journée : tout est prêt à 18:00.
    const { sender, sent, clock } = makeSender({ at: '2026-12-14T18:00:00+01:00', overrides: GAP_ON });
    const summary = await sender.tick();
    assert.equal(summary.sent, 3);
    assert.equal(summary.held, 1);
    assert.deepEqual(sent.map((s) => s.jid), [JID[1], JID[2], JID[3]]);
    assert.equal(statuses()['prod:intro:m2'], 'sent');
    assert.equal(statuses()['prod:remind:2026-12-14:m2'], 'planned');

    clock.value = T('2026-12-14', '18:09:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T('2026-12-14', '18:10:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.equal(sent.at(-1).jid, JID[2]);
    assertNeverCloserThan();
  });

  test('un message envoyé la veille ne retarde pas celui du lendemain', async () => {
    plan('prod:intro:m2', 'introduction', '2026-12-14', { member: 'Bruno' });
    plan('prod:assign:2026-12-13:m2', 'cleaning_assignment', '2026-12-13', { member: 'Bruno' });
    sql(`UPDATE nm_delivery SET status = 'sent', sent_at = '2026-12-13T20:58:00+01:00'
         WHERE delivery_key = 'prod:assign:2026-12-13:m2'`);
    const { sender, sent } = makeSender({ at: '2026-12-14T10:00:00+01:00', overrides: GAP_ON });
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => s.jid), [JID[2]]);
  });

  test('écart désactivé (0) ou réduit : comportement d\'avant, ou écart choisi', async () => {
    sunday();
    const off = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: { [RECIPIENT_GAP_ENV]: '0' } });
    const summary = await off.sender.tick();
    assert.equal(summary.sent, 6);
    assert.equal(summary.held, 0);
    assert.deepEqual(off.sleeps, Array(6).fill(3000));
  });

  test('écart de 5 minutes : les répartitions partent à 10:05', async () => {
    sunday();
    const { sender, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: { [RECIPIENT_GAP_ENV]: '5' } });
    assert.equal((await sender.tick()).sent, 4);
    clock.value = T(SUNDAY, '10:04:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T(SUNDAY, '10:05:00');
    assert.equal((await sender.tick()).sent, 2);
    assertNeverCloserThan(5 * 60 * 1000);
  });

  test('valeur illisible : l\'écart reste de 10 minutes', async () => {
    sunday();
    const { sender, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: { [RECIPIENT_GAP_ENV]: '-3' } });
    assert.equal((await sender.tick()).sent, 4);
    clock.value = T(SUNDAY, '10:09:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T(SUNDAY, '10:10:00');
    assert.equal((await sender.tick()).sent, 2);
  });

  test('le groupe est un destinataire : deux messages au groupe le même jour sont espacés', async () => {
    plan('prod:announce:2026-12-13:group', 'cleaning_announcement', '2026-12-13');
    // Cas limite artificiel (une seule annonce par jour en production) : une
    // deuxième livraison du groupe, pour vérifier la règle sur le groupe.
    sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday,
           delivery_day, task_ids, fingerprint, body, preference_applies, priority,
           status, created_at, updated_at)
         SELECT 'prod:announce:2026-12-13:group2', kind, audience, member_id, cycle_sunday,
           delivery_day, task_ids, fingerprint, body, preference_applies, priority,
           status, created_at, updated_at FROM nm_delivery WHERE delivery_key = 'prod:announce:2026-12-13:group'`);
    const { sender, sent, clock } = makeSender({ at: `${SUNDAY}T10:00:00+01:00`, overrides: GAP_ON });
    assert.equal((await sender.tick()).sent, 1);
    clock.value = T(SUNDAY, '10:09:00');
    assert.equal((await sender.tick()).sent, 0);
    clock.value = T(SUNDAY, '10:10:00');
    assert.equal((await sender.tick()).sent, 1);
    assert.deepEqual(sent.map((s) => s.jid), [GROUP, GROUP]);
  });

  test('textes du 13/12 et du 27/12 : envoyés octet pour octet après la salutation, avec ou sans écart', async () => {
    const BODIES = {
      '2026-12-13': {
        announce: EXPECTED['announce_2026-12-19'],
        intro: EXPECTED.intro_Bruno,
        assign: EXPECTED.assign_Bruno
      },
      '2026-12-27': {
        announce: EXPECTED['announce_holiday_2026-12-31'],
        intro: EXPECTED.intro_Bruno,
        assign: EXPECTED.assign_holiday_Bruno
      }
    };

    for (const [day, bodies] of Object.entries(BODIES)) {
      for (const gap of ['0', undefined]) {
        sql('DELETE FROM nm_delivery_log');
        sql('DELETE FROM nm_delivery');
        sql(`UPDATE hk_member_identity SET intro_sent_at = NULL`);
        plan(`prod:announce:${day}:group`, 'cleaning_announcement', day, { body: bodies.announce });
        plan('prod:intro:m2', 'introduction', day, { member: 'Bruno', body: bodies.intro });
        plan(`prod:assign:${day}:m2`, 'cleaning_assignment', day, { member: 'Bruno', body: bodies.assign });

        const { sender, sent, clock } = makeSender({
          at: `${day}T10:00:00+01:00`,
          overrides: { [RECIPIENT_GAP_ENV]: gap }
        });
        await sender.tick();
        clock.value = T(day, '10:10:00');
        await sender.tick();

        assert.equal(sent.length, 3, `${day} gap=${gap}`);
        assert.deepEqual(
          sent.map((s) => Buffer.from(s.text, 'utf8').toString('hex')),
          [
            `Bonjour à tous.\n${bodies.announce}`,
            bodies.intro.replace(/^Salut /, 'Bonjour '),
            `Bonjour Bruno.\n${bodies.assign.replace('Bruno, pour', 'Pour')}`
          ].map((t) => Buffer.from(t, 'utf8').toString('hex')),
          `${day} gap=${gap}`
        );
      }
    }
  });

  test('simulate : aucun envoi, aucune écriture hors journal « simulated », l\'écart ne s\'applique pas', async () => {
    sunday();
    const { sender, sent } = makeSender({
      at: `${SUNDAY}T10:00:00+01:00`,
      overrides: { ...GAP_ON, HOUSEKEEPER_DELIVERY_MODE: 'simulate' }
    });
    assert.equal((await sender.tick()).simulated, 6);
    assert.deepEqual(sent, []);
    assert.ok(Object.values(statuses()).every((s) => s === 'planned'));
  });
});

// ============================================================
// SALUTATION ET MENTIONS À L'ENVOI (décision du 13/12)
// ============================================================

describe('salutation et mentions à l\'envoi', () => {
  const BODY = '🧹 C\'est parti. Alex s\'occupe des toilettes, Bruno de la cuisine et Chris du salon.';
  const participants = async () => [1, 2, 3].map((id) => ({ id: JID[id] }));

  function announce() {
    plan('prod:announce:2026-12-13:group', 'cleaning_announcement', '2026-12-13', { body: BODY });
  }

  const stored = () => sql('SELECT status, body FROM nm_delivery ORDER BY delivery_key')
    .map((row) => [row.status, row.body]);

  test('annonce du groupe : les trois mentionnés, texte stocké inchangé, journal sans numéro', async () => {
    announce();
    const { sender, sent, lines } = makeSender({
      at: '2026-12-13T10:00:00+01:00', groupParticipants: participants
    });
    await sender.tick();

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].mentions, [JID[1], JID[2], JID[3]]);
    assert.ok(sent[0].text.startsWith('Bonjour à tous.\n'));
    for (const id of [1, 2, 3]) assert.ok(sent[0].text.includes(`@${JID[id].split('@')[0]}`));
    assert.deepEqual(stored(), [['sent', BODY]]);
    assert.ok(lines.some((line) => line.includes('"mentions":3')));
    assert.ok(lines.every((line) => !/\d{7,}|@s\.whatsapp|@lid/.test(line)));
  });

  test('groupe illisible : le message part avec les prénoms, jamais « ambiguous »', async () => {
    announce();
    const { sender, sent } = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      groupParticipants: async () => { throw new Error('indisponible'); }
    });
    const summary = await sender.tick();

    assert.equal(summary.sent, 1);
    assert.equal(summary.ambiguous, 0);
    assert.equal(sent[0].text, `Bonjour à tous.\n${BODY}`);
    assert.equal(sent[0].mentions, undefined);
    assert.deepEqual(stored(), [['sent', BODY]]);
  });

  test('privé : salutation sans mention, groupe jamais lu', async () => {
    let reads = 0;
    plan('prod:assign:2026-12-13:m2', 'cleaning_assignment', '2026-12-13', {
      member: 'Bruno', body: '🧹 Bruno, pour ce grand ménage tu t\'occupes de la cuisine.'
    });
    hkIntroDone();
    const { sender, sent } = makeSender({
      at: '2026-12-13T10:00:00+01:00',
      groupParticipants: async () => { reads += 1; return []; }
    });
    await sender.tick();
    await sender.tick();

    assert.deepEqual(sent.map((s) => [s.jid, s.text, s.mentions]), [
      [JID[2], 'Bonjour Bruno.\n🧹 Pour ce grand ménage tu t\'occupes de la cuisine.', undefined]
    ]);
    assert.equal(reads, 0);
  });
});

function hkIntroDone() {
  sql(`UPDATE hk_member_identity SET intro_sent_at = '2026-12-10T10:00:00.000Z'`);
}
