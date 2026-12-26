// P19 : boutons « c'est fait ». Base SQLite temporaire, faux Gemini, faux envoi
// WhatsApp. Aucun réseau, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { proto } from '@whiskeysockets/baileys';

import { createAgentRuntime, BUTTON_TEXTS } from '../src/agentRuntime.js';
import {
  TEST_REQUEST,
  TEST_RESULT,
  bizNodes,
  buttonMessage,
  createButtonTestRunner,
  createButtonTransport,
  extractButtonTap,
  withDoneButtons
} from '../src/doneButtons.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeReactionContext } from '../src/reactionContext.js';
import { createProductionOutboxSender, taskFingerprint } from '../src/productionOutboxSender.js';
import { OB_SCHEMA, addDone, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const BRUNO_LID = '100000000000002@lid';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-14T19:00:00+01:00';
const BATH = 'cleaning:2026-12-13:bathroom';
const TOILETS = 'cleaning:2026-12-13:toilets';
const VACUUM = 'cleaning:2026-12-13:vacuum_deep';
const MOP = 'cleaning:2026-12-13:mop';

const ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('P19 : envoi et lecture des boutons', () => {
  const BUTTONS = [{ id: 'hk:done:bathroom', label: 'Salle de bain faite' }];

  function fake() {
    const calls = { send: [], relay: [] };
    const send = createButtonTransport({
      sendMessage: async (...args) => { calls.send.push(args); return { key: { id: 'S' } }; },
      relayMessage: async (...args) => { calls.relay.push(args); }
    });

    return { calls, send };
  }

  test('message sans bouton : sendMessage, inchangé', async () => {
    const { calls, send } = fake();

    await send(ALEX, { text: 'Bonjour.' }, { messageId: 'A' });
    assert.deepEqual(calls.send, [[ALEX, { text: 'Bonjour.' }, { messageId: 'A' }]]);
    assert.equal(calls.relay.length, 0);
  });

  test('message à boutons : relayMessage, nœud biz, encodable et relisible', async () => {
    const { calls, send } = fake();

    const sent = await send(ALEX, { text: 'Rappel.', doneButtons: BUTTONS }, { messageId: 'ABC' });

    assert.equal(calls.send.length, 0);
    assert.equal(sent.key.id, 'ABC');

    const [jid, message, options] = calls.relay[0];

    assert.equal(jid, ALEX);
    assert.equal(options.messageId, 'ABC');
    assert.deepEqual(options.additionalNodes, bizNodes());
    assert.equal(options.additionalNodes[0].content[0].content[0].attrs.name, 'quick_reply');

    const decoded = proto.Message.decode(proto.Message.encode(message).finish());
    const flow = decoded.interactiveMessage.nativeFlowMessage;

    assert.equal(decoded.interactiveMessage.body.text, 'Rappel.');
    assert.equal(flow.messageVersion, 1);
    assert.equal(flow.buttons[0].name, 'quick_reply');
    assert.deepEqual(JSON.parse(flow.buttons[0].buttonParamsJson),
      { display_text: 'Salle de bain faite', id: 'hk:done:bathroom' });
    assert.equal(decoded.messageContextInfo.messageSecret.length, 32);
  });

  test('jamais de bouton dans le groupe ; une erreur ne renvoie pas en texte', async () => {
    const { calls, send } = fake();

    await send(GROUP, { text: 'T', doneButtons: BUTTONS });
    assert.deepEqual(calls.send, [[GROUP, { text: 'T' }, undefined]]);
    assert.equal(calls.relay.length, 0);

    let plain = 0;
    const failing = createButtonTransport({
      sendMessage: async () => { plain += 1; },
      relayMessage: async () => { throw new Error('refus'); }
    });

    await assert.rejects(failing(ALEX, { text: 'T', doneButtons: BUTTONS }));
    assert.equal(plain, 0);
  });

  test('les trois formes de réponse sont lues ; le reste est ignoré', () => {
    const contextInfo = { stanzaId: 'M1' };
    const forms = [
      { templateButtonReplyMessage: { selectedId: 'hk:done:mop', contextInfo } },
      { interactiveResponseMessage: {
        nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{"id":"hk:done:mop"}' },
        contextInfo
      } },
      { buttonsResponseMessage: { selectedButtonId: 'hk:done:mop', contextInfo } },
      { ephemeralMessage: { message: {
        templateButtonReplyMessage: { selectedId: 'hk:done:mop', contextInfo } } } }
    ];

    for (const form of forms) {
      const tap = extractButtonTap(form);

      assert.equal(tap.id, 'hk:done:mop');
      assert.equal(tap.targetId, 'M1');
    }

    assert.equal(extractButtonTap({ conversation: 'hk:done:mop' }), null);
    assert.equal(extractButtonTap({ templateButtonReplyMessage: { selectedId: 'autre' } }), null);
    assert.equal(extractButtonTap({ interactiveResponseMessage: {
      nativeFlowResponseMessage: { paramsJson: 'x' } } }), null);
    assert.equal(extractButtonTap(undefined), null);
  });
});

describe('P19 : appui sur un bouton et rappels', () => {
  let dir;
  let dbFile;
  let mockTimers;
  let counter = 0;
  let logs;
  const saved = {};

  function withDb(fn) {
    const handle = new DatabaseSync(dbFile);
    try { return fn(handle); } finally { handle.close(); }
  }

  const query = (sql, ...args) => withDb((db) => db.prepare(sql).all(...args).map((r) => ({ ...r })));
  const run = (sql, ...args) => withDb((db) => db.prepare(sql).run(...args));
  const switchTo = (name, on) => withDb((db) => setSwitch(db, name, on));
  const status = (id) => query('SELECT status FROM tm_tasks WHERE id = ?', id)[0].status;
  const declarations = () => query(
    'SELECT member_id, status, reason, cover FROM hk_reaction_declarations ORDER BY id'
  );
  const complete = (id) => run(
    "UPDATE tm_tasks SET status = 'completed', completed_at = 'x', completed_by = 'Alex' WHERE id = ?",
    id);
  const obDone = () => query(`SELECT obligation, performed_by FROM ob_events
    WHERE action = 'done' AND source != 'seed'
      AND id NOT IN (SELECT event_id FROM ob_event_voids)`);

  function addTask(code, name, state = 'pending', sunday = '2026-12-13', saturday = '2026-12-19') {
    const id = `cleaning:${sunday}:${code}`;

    run(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
      created_at, updated_at, completed_at, completed_by)
      VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`,
      id, code, name, `${saturday}T12:00:00+01:00`, state,
      state === 'completed' ? 'x' : null, state === 'completed' ? name : null);

    return id;
  }

  function nm(messageId, {
    kind = 'cleaning_reminder', member = 1, tasks = [], state = 'sent', day = '2026-12-14'
  } = {}) {
    const rows = tasks.map((id) => query(
      'SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

    run(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday,
      delivery_day, task_ids, fingerprint, body, preference_applies, status, message_id,
      created_at, updated_at)
      VALUES (?, ?, 'member', ?, '2026-12-13', ?, ?, ?, 'Rappel de test.', ?, ?, ?, 'x', 'x')`,
      `prod:test:${messageId ?? member}`, kind, member, day, JSON.stringify(tasks),
      taskFingerprint(rows), kind === 'cleaning_reminder' ? 1 : 0, state, messageId);
  }

  function ob(messageId, {
    obligation, kind, member = 1, day = '2026-12-14', stateRef,
    key = `ob:test:${messageId}`
  }) {
    run(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,
      delivery_day, not_before, state_ref, body, created_by, status, message_id,
      created_at, updated_at)
      VALUES (?, ?, ?, 'member', ?, ?, '10:00', ?, 'corps', 'scheduler', 'sent', ?, 'x', 'x')`,
      key, obligation, kind, member, day, stateRef, messageId);
  }

  const buttonsOf = (table, messageId) => withDb((db) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE message_id = ?`).get(messageId);
    const content = withDoneButtons(db, row, table, { text: 'T' }, { env: ENV, now: new Date() });

    return (content.doneButtons ?? []).map((b) => b.id.replace('hk:done:', ''));
  });

  function makeRuntime() {
    const calls = { generate: 0, sent: [] };

    async function fetchImpl(url) {
      if (!url.includes('/models?')) calls.generate += 1;

      return { ok: true, json: async () => ({ models: [] }) };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        calls.sent.push({ jid, content });
        return { key: { id: `BOT${calls.sent.length}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      groupParticipants: async () => [{ id: ALEX }, { id: BRUNO }, { id: CHRIS }],
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  function tapMessage(target, code, { from = ALEX, id, key = {}, prefix = 'hk:done:' } = {}) {
    counter += 1;

    return {
      key: { remoteJid: from, fromMe: false, id: id || `T${counter}`, ...key },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { templateButtonReplyMessage: {
        selectedId: `${prefix}${code}`,
        contextInfo: { stanzaId: target }
      } }
    };
  }

  const tap = (runtime, ...args) => runtime.handleButton(tapMessage(...args), { type: 'notify' });
  const texts = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string' && !s.content.react)
    .map((s) => s.content.text);
  const reacts = (calls) => calls.sent.filter((s) => s.content.react);
  const said = (text) => `Bonjour Alex.\n${text}`;

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    mockTimers = t.mock.timers;
    logs = [];
    for (const method of ['log', 'warn', 'error']) {
      t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
    }
    dir = await mkdtemp(join(tmpdir(), 'hk-p19-'));
    dbFile = join(dir, 'housekeeper.sqlite');

    const db = new DatabaseSync(dbFile);
    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled,
      lid_jid, updated_at)
      VALUES (1, 'verified', 1, NULL, 'x'), (2, 'verified', 1, '${BRUNO_LID}', 'x'),
        (3, 'verified', 1, NULL, 'x')`);
    addOperation(db);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    initializeReactionDone(db);
    initializeReactionContext(db);

    for (const name of ['buttons.done', 'reactions.done', 'reactions', 'cleaning.cancel',
      'laundry.tools', 'vacuum_regular.tools', 'bins.tools', 'dishwasher.tools']) {
      setSwitch(db, name, true);
    }

    db.close();

    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    // Aucun numéro ni identifiant dans les journaux.
    assert.ok(!/\d{9,}|@s\.whatsapp|\d@lid|@g\.us/.test(logs.join('\n')), 'journal sans numéro');
    await rm(dir, { recursive: true, force: true });
  });

  test('boutons joints : tâches encore ouvertes du rappel, et rien d\'autre', () => {
    addTask('bathroom', 'Alex');
    addTask('toilets', 'Alex', 'completed');
    nm('M1', { tasks: [BATH, TOILETS] });
    assert.deepEqual(buttonsOf('nm_delivery', 'M1'), ['bathroom']);

    switchTo('buttons.done', false);
    assert.deepEqual(buttonsOf('nm_delivery', 'M1'), []);
    switchTo('buttons.done', true);

    complete(BATH);
    assert.deepEqual(buttonsOf('nm_delivery', 'M1'), []);
  });

  test('répartition du dimanche et groupe : aucun bouton', () => {
    addTask('bathroom', 'Alex');
    nm('A1', { kind: 'cleaning_assignment', tasks: [BATH] });
    assert.deepEqual(buttonsOf('nm_delivery', 'A1'), []);

    withDb((db) => {
      const content = withDoneButtons(db, { audience: 'group' }, 'nm_delivery', { text: 'T' },
        { env: ENV });

      assert.equal(content.doneButtons, undefined);
    });
  });

  test('boutons des rappels de tour, des retards et des initiatives', () => {
    addTask('bathroom', 'Alex', 'pending', '2026-11-29', '2026-12-05');
    ob('V', { obligation: 'vacuum_regular', kind: 'turn_nudge', stateRef: 'Alex|x' });
    ob('L', { obligation: 'laundry', kind: 'turn_nudge', stateRef: 'Alex|2026-12-14' });
    ob('B', { obligation: 'bins', kind: 'retard_alert', stateRef: 'Alex|1|4|0' });
    ob('D', { obligation: 'dishwasher', kind: 'retard_alert', stateRef: 'Alex|1|4|0' });
    ob('I', {
      obligation: 'initiative', kind: 'initiative',
      key: 'ob:initiative:overdue_task:2026-11-29_bathroom:m1',
      stateRef: 'overdue_task|2026-11-29|bathroom|Alex|2026-12-05'
    });

    assert.deepEqual(buttonsOf('ob_delivery', 'V'), ['vacuum_regular']);
    assert.deepEqual(buttonsOf('ob_delivery', 'L'), ['laundry']);
    assert.deepEqual(buttonsOf('ob_delivery', 'B'), ['bins']);
    assert.deepEqual(buttonsOf('ob_delivery', 'D'), ['dishwasher']);
    assert.deepEqual(buttonsOf('ob_delivery', 'I'), ['bathroom']);
  });

  test('un appui déclare la tâche touchée seulement ; double appui sans double déclaration', async () => {
    addTask('bathroom', 'Alex');
    addTask('toilets', 'Alex');
    nm('M1', { tasks: [BATH, TOILETS] });
    const { runtime, calls } = makeRuntime();
    const first = tapMessage('M1', 'bathroom', { id: 'SAME' });

    await runtime.handleButton(first, { type: 'notify' });
    assert.equal(status(BATH), 'completed');
    assert.equal(status(TOILETS), 'pending');
    assert.equal(reacts(calls).length, 1);
    assert.deepEqual(texts(calls), []);

    // Même message rejoué par WhatsApp : rien.
    await runtime.handleButton(first, { type: 'notify' });
    assert.equal(calls.sent.length, 1);

    // Nouvel appui sur le même bouton : refusé, dit une seule fois.
    await tap(runtime, 'M1', 'bathroom');
    await tap(runtime, 'M1', 'bathroom');
    assert.deepEqual(texts(calls), [said(BUTTON_TEXTS.already)]);
    assert.equal(declarations().length, 1);
    assert.equal(query('SELECT * FROM tm_events').length, 1);

    // Le second bouton du même message déclare la seconde tâche.
    await tap(runtime, 'M1', 'toilets');
    assert.equal(status(TOILETS), 'completed');
    assert.deepEqual(declarations().map((d) => [d.status, d.reason]),
      [['declared', 'button'], ['declared', 'button']]);
    assert.equal(calls.generate, 0);
  });

  test('retirer une réaction n\'annule pas une déclaration faite par bouton', async () => {
    addTask('bathroom', 'Alex');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();
    const reaction = (emoji, id) => ({
      key: { remoteJid: ALEX, fromMe: false, id },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { reactionMessage: { key: { remoteJid: ALEX, id: 'M1', fromMe: true }, text: emoji } }
    });

    await tap(runtime, 'M1', 'bathroom');
    const before = calls.sent.length;

    await runtime.handleReaction(reaction('✅', 'R1'), { type: 'notify' });
    await runtime.handleReaction(reaction('', 'R2'), { type: 'notify' });
    await runtime.handleReaction(reaction('👍', 'R3'), { type: 'notify' });
    await runtime.handleReaction(reaction('', 'R4'), { type: 'notify' });

    assert.equal(status(BATH), 'completed');
    assert.equal(calls.sent.length, before);
  });

  test('après un bouton, ✅ déclare la seule tâche restante', async () => {
    addTask('bathroom', 'Alex');
    addTask('toilets', 'Alex');
    nm('M1', { tasks: [BATH, TOILETS] });
    const { runtime } = makeRuntime();

    await tap(runtime, 'M1', 'bathroom');
    await runtime.handleReaction({
      key: { remoteJid: ALEX, fromMe: false, id: 'R9' },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { reactionMessage: { key: { remoteJid: ALEX, id: 'M1', fromMe: true }, text: '✅' } }
    }, { type: 'notify' });

    assert.equal(status(TOILETS), 'completed');
  });

  test('refus : autre personne, message inconnu, bouton ancien, tâche faite par écrit', async () => {
    addTask('bathroom', 'Alex');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await tap(runtime, 'M1', 'bathroom', { from: CHRIS });
    assert.equal(status(BATH), 'pending');

    await tap(runtime, 'INCONNU', 'bathroom');
    await tap(runtime, 'M1', 'kitchen');
    assert.equal(status(BATH), 'pending');

    complete(BATH);
    await tap(runtime, 'M1', 'bathroom');

    // Deux grands ménages plus tard, le cycle n'est plus déclarable (même
    // règle que pour un « c'est fait » écrit : cycle en cours et précédent).
    run("UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE id = ?",
      BATH);
    addTask('bathroom', 'Alex', 'completed', '2026-12-27', '2027-01-02');
    mockTimers.setTime(Date.parse('2027-01-20T10:00:00+01:00'));
    await tap(runtime, 'M1', 'bathroom');

    assert.equal(status(BATH), 'pending');
    assert.equal(query('SELECT * FROM tm_events').length, 0);
    assert.deepEqual(texts(calls).filter((t) => t.startsWith('Bonjour Alex')), [
      said(BUTTON_TEXTS.stale), said(BUTTON_TEXTS.stale),
      said(BUTTON_TEXTS.already), said(BUTTON_TEXTS.stale)
    ]);
    assert.equal(reacts(calls).length, 0);
  });

  test('interrupteur éteint après l\'envoi : appui refusé, rien n\'est déclaré', async () => {
    addTask('bathroom', 'Alex');
    nm('M1', { tasks: [BATH] });
    switchTo('buttons.done', false);
    const { runtime, calls } = makeRuntime();

    await tap(runtime, 'M1', 'bathroom');

    assert.equal(status(BATH), 'pending');
    assert.deepEqual(texts(calls), [said(BUTTON_TEXTS.off)]);
  });

  test('message sans numéro (@lid) : membre reconnu comme pour un texte', async () => {
    addTask('kitchen', 'Bruno');
    nm('P1', { member: 2, tasks: ['cleaning:2026-12-13:kitchen'] });
    const { runtime } = makeRuntime();

    await tap(runtime, 'P1', 'kitchen', { from: BRUNO_LID });

    assert.equal(status('cleaning:2026-12-13:kitchen'), 'completed');
  });

  test('appui venu du groupe ou de soi-même : ignoré sans rien', async () => {
    addTask('bathroom', 'Alex');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await tap(runtime, 'M1', 'bathroom', { from: GROUP, key: { participant: ALEX } });
    await tap(runtime, 'M1', 'bathroom', { key: { fromMe: true } });
    await runtime.handleButton({ key: { remoteJid: ALEX, id: 'X' }, message: { conversation: 'x' } });

    assert.equal(status(BATH), 'pending');
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(query('SELECT * FROM wa_entree'), []);
  });

  test('serpillière avant aspirateur : même refus que ✅', async () => {
    addTask('vacuum_deep', 'Bruno');
    addTask('mop', 'Chris');
    nm('T1', { member: 3, tasks: [MOP] });
    const { runtime, calls } = makeRuntime();

    await tap(runtime, 'T1', 'mop', { from: CHRIS });

    assert.equal(status(MOP), 'pending');
    assert.equal(status(VACUUM), 'pending');
    assert.equal(texts(calls).length, 1);
    assert.match(texts(calls)[0], /aspirateur/);
  });

  test('poubelles : un tour déclaré une seule fois ; le tour d\'un autre ne compte pas', async () => {
    ob('B', { obligation: 'bins', kind: 'retard_alert', stateRef: 'Alex|1|4|0' });
    withDb((db) => addDone(db, 'bins', 'Bruno', '2026-12-14'));
    const before = obDone().length;
    const { runtime, calls } = makeRuntime();

    await tap(runtime, 'B', 'bins');
    mockTimers.setTime(Date.parse('2026-12-14T22:00:00+01:00'));
    await tap(runtime, 'B', 'bins');

    assert.deepEqual(obDone().slice(before), [{ obligation: 'bins', performed_by: 'Alex' }]);
    assert.equal(reacts(calls).length, 1);
    assert.deepEqual(texts(calls), [said(BUTTON_TEXTS.already)]);
  });

  test('plusieurs cycles : un rappel, son appui, le passage suivant sans bouton', async () => {
    addTask('bathroom', 'Alex');
    addTask('toilets', 'Alex');
    nm(null, { tasks: [BATH, TOILETS], state: 'planned' });

    const relayed = [];
    const plain = [];
    const send = createButtonTransport({
      sendMessage: async (jid, content) => { plain.push({ jid, content }); },
      relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); }
    });
    const sender = createProductionOutboxSender({
      sendMessage: send,
      isConnected: () => true,
      groupJid: GROUP,
      dbFile,
      env: {
        ...ENV,
        HOUSEKEEPER_DELIVERY_MODE: 'live',
        HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
        HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true'
      },
      clock: () => new Date(),
      sleep: async () => {},
      logger: { log: () => {} }
    });

    await sender.tick();
    await sender.tick();

    assert.equal(relayed.length, 1);
    assert.equal(plain.length, 0);

    const messageId = relayed[0].options.messageId;

    assert.deepEqual(query('SELECT status, message_id FROM nm_delivery'),
      [{ status: 'sent', message_id: messageId }]);

    const buttons = relayed[0].message.interactiveMessage.nativeFlowMessage.buttons
      .map((b) => JSON.parse(b.buttonParamsJson).id);

    assert.deepEqual(buttons, ['hk:done:bathroom', 'hk:done:toilets']);
    assert.match(relayed[0].message.interactiveMessage.body.text, /^Bonjour Alex/);

    const { runtime } = makeRuntime();

    await tap(runtime, messageId, 'bathroom');
    await tap(runtime, messageId, 'toilets');
    assert.equal(status(BATH), 'completed');
    assert.equal(status(TOILETS), 'completed');
    assert.deepEqual(buttonsOf('nm_delivery', messageId), []);
  });

  describe('essai réel', () => {
    function runner({ connected = true, fail = false } = {}) {
      const sent = [];
      const state = { connected };
      const instance = createButtonTestRunner({
        dir,
        send: async (jid, content) => {
          if (fail) throw new TypeError('x');
          sent.push({ jid, content });
        },
        isConnected: () => state.connected,
        logger: console
      });

      return { instance, sent, state };
    }

    const ask = (at = new Date().toISOString()) =>
      writeFile(join(dir, TEST_REQUEST), JSON.stringify({ requested_at: at }));
    const result = async () => JSON.parse(await readFile(join(dir, TEST_RESULT), 'utf8')).status;

    test('sans demande : rien ; une demande : un seul envoi, à Alex seulement', async () => {
      const { instance, sent, state } = runner({ connected: false });

      assert.equal(await instance.check(), null);
      await ask();
      assert.equal(await instance.check(), null);
      assert.equal(existsSync(join(dir, TEST_REQUEST)), true);

      state.connected = true;
      assert.equal(await instance.check(), 'sent');
      assert.equal(await instance.check(), null);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].jid, ALEX);
      assert.equal(sent[0].content.doneButtons.length, 2);
      assert.equal(await result(), 'sent');
    });

    test('demande ancienne, identité non vérifiée ou envoi en échec : aucun renvoi', async () => {
      const first = runner();

      await ask('2026-12-14T10:00:00+01:00');
      assert.equal(await first.instance.check(), 'refused_stale');

      run("UPDATE hk_member_identity SET status = 'configured' WHERE member_id = 1");
      await ask();
      assert.equal(await first.instance.check(), 'refused_identity');
      assert.equal(first.sent.length, 0);

      run("UPDATE hk_member_identity SET status = 'verified' WHERE member_id = 1");
      const second = runner({ fail: true });

      await ask();
      assert.equal(await second.instance.check(), 'error');
      assert.equal(await second.instance.check(), null);
    });

    test('appui sur le message d\'essai : répondu, rien n\'est déclaré, interrupteur éteint', async () => {
      addTask('bathroom', 'Alex');
      switchTo('buttons.done', false);
      const { runtime, calls } = makeRuntime();

      await tap(runtime, 'ESSAI', 'un', { prefix: 'hk:test:' });

      assert.deepEqual(texts(calls), [said(BUTTON_TEXTS.test)]);
      assert.equal(status(BATH), 'pending');
      assert.equal(query('SELECT * FROM tm_events').length, 0);
      assert.ok(logs.some((line) => line.includes('templateButtonReplyMessage')));
    });
  });
});
