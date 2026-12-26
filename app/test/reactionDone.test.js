// C6 : une réaction d'un colocataire sur un message du bot vaut « c'est fait ».
// Parcours par le runtime (faux Gemini, faux envoi WhatsApp) sur une base
// SQLite temporaire. Aucun réseau, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import {
  initializeReactionDone,
  isDoneEmoji,
  loadDoneEmojis
} from '../src/reactionDone.js';
import { initializeReactionContext } from '../src/reactionContext.js';
import { CONFIG_DIR, OB_SCHEMA, addDone, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const REACTIONS_FILE = join(CONFIG_DIR, 'reactions.json');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const BRUNO_LID = '100000000000002@lid';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-14T19:00:00+01:00'; // lundi, grand ménage du 13 au 19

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
  WA_RECEIVE_DIAGNOSTICS: 'false',
  HOUSEKEEPER_REACTIONS_FILE: REACTIONS_FILE
};

describe('C6 : emojis du fichier de configuration', () => {
  test('✅ et ✔️ comptent, avec ou sans sélecteur de variante ; 👍 ne compte pas', () => {
    const emojis = loadDoneEmojis(REACTIONS_FILE);

    for (const emoji of ['✅', '✔️', '✔']) assert.equal(isDoneEmoji(emoji, emojis), true, emoji);
    for (const emoji of ['👍', '❤️', '', null]) assert.equal(isDoneEmoji(emoji, emojis), false);
  });

  test('fichier absent ou invalide : fermé ; un emoji ajouté compte', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hk-emoji-'));

    try {
      assert.equal(loadDoneEmojis(join(dir, 'absent.json')).size, 0);
      await writeFile(join(dir, 'a.json'), '{"done_emojis": "✅"}');
      assert.equal(loadDoneEmojis(join(dir, 'a.json')).size, 0);
      await writeFile(join(dir, 'b.json'), '{"done_emojis": ["✅", "👍"]}');
      assert.equal(isDoneEmoji('👍', loadDoneEmojis(join(dir, 'b.json'))), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('C6 : réaction « c\'est fait »', () => {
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
  const task = (id) => query('SELECT status, completed_by FROM tm_tasks WHERE id = ?', id)[0];
  const produced = () => query(
    'SELECT member_id, status, reason, cover FROM hk_reaction_declarations ORDER BY id'
  );
  const obDone = () => query(`SELECT obligation, day, performed_by, source FROM ob_events
    WHERE action = 'done' AND source != 'seed'
      AND id NOT IN (SELECT event_id FROM ob_event_voids)`);
  const setTime = (iso) => mockTimers.setTime(Date.parse(iso));

  function addTask(sunday, code, name, saturday, status = 'pending') {
    const id = `cleaning:${sunday}:${code}`;

    run(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
      created_at, updated_at, completed_at, completed_by)
      VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`,
      id, code, name, `${saturday}T12:00:00+01:00`, status,
      status === 'completed' ? 'x' : null, status === 'completed' ? name : null);

    return id;
  }

  function nm(messageId, { kind = 'cleaning_reminder', member = 1, tasks = [], status = 'sent' } = {}) {
    const group = kind === 'cleaning_announcement';

    run(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday,
      delivery_day, task_ids, fingerprint, body, preference_applies, status, message_id,
      created_at, updated_at)
      VALUES (?, ?, ?, ?, '2026-12-13', '2026-12-14', ?, 'f', 'corps', ?, ?, ?, 'x', 'x')`,
      `prod:test:${messageId}`, kind, group ? 'group' : 'member', group ? null : member,
      JSON.stringify(tasks), kind === 'cleaning_reminder' ? 1 : 0, status, messageId);
  }

  function ob(messageId, {
    obligation, kind, member = 1, day = '2026-12-14', stateRef,
    key = `ob:test:${messageId}`, audience = 'member'
  }) {
    run(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,
      delivery_day, not_before, state_ref, body, created_by, status, message_id,
      created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '10:00', ?, 'corps', 'scheduler', 'sent', ?, 'x', 'x')`,
      key, obligation, kind, audience, audience === 'group' ? null : member, day, stateRef,
      messageId);
  }

  function makeRuntime(script = []) {
    const calls = { generate: [], sent: [] };
    const queue = [...script];

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        return { ok: true, json: async () => ({ models: [{
          name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
      }

      calls.generate.push(JSON.parse(init.body));
      const turn = queue.shift() || { text: 'Réponse par défaut.' };
      const parts = turn.calls
        ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ text: turn.text }];

      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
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

  function reaction(target, emoji, { from = ALEX, group = false, id, key = {}, ts } = {}) {
    counter += 1;
    const chat = group ? GROUP : from;

    return {
      key: {
        remoteJid: chat, fromMe: false, id: id || `R${counter}`,
        ...(group ? { participant: from } : {}), ...key
      },
      messageTimestamp: ts ?? Math.floor(Date.now() / 1000),
      message: { reactionMessage: { key: { remoteJid: chat, id: target, fromMe: true }, text: emoji } }
    };
  }

  const react = (runtime, ...args) => runtime.handleReaction(reaction(...args), { type: 'notify' });
  const reacts = (calls) => calls.sent.filter((s) => s.content.react).map((s) => s.content.react);
  const texts = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string');
  const botCheck = (target, chat = ALEX) => ({ text: '✅', key: { remoteJid: chat, id: target, fromMe: true } });
  const botUncheck = (target, chat = ALEX) => ({ text: '', key: { remoteJid: chat, id: target, fromMe: true } });

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    mockTimers = t.mock.timers;
    logs = [];
    for (const method of ['log', 'warn', 'error']) {
      t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
    }
    dir = await mkdtemp(join(tmpdir(), 'hk-c6-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);
    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled,
      lid_jid, updated_at)
      VALUES (1, 'verified', 0, NULL, 'x'), (2, 'verified', 0, '${BRUNO_LID}', 'x'),
        (3, 'verified', 0, NULL, 'x')`);
    addOperation(db);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();

    for (const name of ['reactions.done', 'reactions', 'group.gate', 'cleaning.cancel',
      'shutters.tools', 'laundry.tools', 'vacuum_regular.tools']) {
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
    assert.ok(!/\d{9,}|@s\.whatsapp|@lid|@g\.us/.test(logs.join('\n')), 'journal sans numéro');
    await rm(dir, { recursive: true, force: true });
  });

  const BATH = 'cleaning:2026-12-13:bathroom';
  const TOILETS = 'cleaning:2026-12-13:toilets';

  test('interrupteur éteint : rien n\'est fait, rien n\'est écrit', async () => {
    switchTo('reactions.done', false);
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');

    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(produced(), []);
    assert.deepEqual(query('SELECT * FROM wa_entree'), []);
  });

  test('une tâche : déclarée, ✅ sur le message du bot, puis retirée et annulée ; idempotent', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();
    const first = reaction('M1', '✅', { id: 'R-A' });

    await runtime.handleReaction(first);
    assert.deepEqual({ ...task(BATH) }, { status: 'completed', completed_by: 'Alex' });
    assert.deepEqual(reacts(calls), [botCheck('M1')]);
    assert.deepEqual(texts(calls), []);
    assert.deepEqual(query('SELECT event_key, actor FROM tm_events'),
      [{ event_key: `declare:${BATH}`, actor: 'Alex' }]);
    assert.deepEqual(produced(), [{ member_id: 1, status: 'declared', reason: null, cover: `cleaning:${BATH}:g0` }]);
    assert.equal(calls.generate.length, 0, 'Gemini n\'est jamais appelé');

    // Relivraison du même événement, puis autre emoji valable : rien de plus.
    await runtime.handleReaction(first);
    await react(runtime, 'M1', '✔️');
    assert.equal(produced().length, 1);
    assert.equal(calls.sent.length, 1);

    await react(runtime, 'M1', '');
    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(reacts(calls), [botCheck('M1'), botUncheck('M1')]);
    assert.deepEqual(texts(calls).map((s) => s.content.text),
      ['Bonjour Alex.\nC\'est noté comme pas encore fait pour la salle de bain.']);
    assert.equal(produced()[0].status, 'cancelled');

    // Deuxième retrait : rien. Puis nouvelle réaction : redéclarée (génération 1).
    await react(runtime, 'M1', '');
    assert.equal(calls.sent.length, 3);
    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'completed');
    assert.equal(produced()[1].cover, `cleaning:${BATH}:g1`);
    assert.equal(calls.sent.length, 4);
  });

  test('👍 ne touche jamais aux tâches, ni seul, ni à la place de ✅, ni retiré', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '👍');
    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);

    await react(runtime, 'M1', '✅');
    await react(runtime, 'M1', '👍');
    await react(runtime, 'M1', '❤️');
    await react(runtime, 'M1', '');
    assert.equal(task(BATH).status, 'completed');
    assert.equal(texts(calls).length, 0);
    assert.deepEqual(reacts(calls), [botCheck('M1')]);
  });

  test('✅ remis après un autre emoji : son retrait annule de nouveau', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');
    await react(runtime, 'M1', '👍');
    await react(runtime, 'M1', '✅');
    assert.equal(calls.sent.length, 1, 'aucun second ✅');
    await react(runtime, 'M1', '');
    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(reacts(calls), [botCheck('M1'), botUncheck('M1')]);
  });

  test('deux tâches : une question en une phrase, rien de déclaré, réponse écrite normale', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    addTask('2026-12-13', 'toilets', 'Alex', '2026-12-19');
    nm('M1', { kind: 'cleaning_assignment', tasks: [BATH, TOILETS] });
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] },
      { text: 'NO_REPLY' }
    ]);

    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'pending');
    assert.equal(task(TOILETS).status, 'pending');
    const question = 'Tu as encore la salle de bain et les textiles, les toilettes à faire, ' +
      'laquelle de ces tâches as-tu terminée ?';
    assert.deepEqual(texts(calls).map((s) => [s.jid, s.content.text]),
      [[ALEX, `Bonjour Alex.\n${question}`]]);
    assert.ok(!question.includes(':'));

    // Reposer la réaction ne repose pas la question.
    await react(runtime, 'M1', '✔️');
    await react(runtime, 'M1', '');
    await react(runtime, 'M1', '✅');
    assert.equal(calls.sent.length, 1);

    // La réponse écrite suit le chemin habituel, avec la question en contexte.
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: 'W1' }, message: { conversation: 'la salle de bain' }
    }, 'la salle de bain');
    assert.ok(JSON.stringify(calls.generate[0].contents).includes('laquelle de ces tâches'));
    assert.equal(task(BATH).status, 'completed');

    // Retirer la réaction n'annule pas la déclaration écrite.
    await react(runtime, 'M1', '');
    assert.equal(task(BATH).status, 'completed');

    // Il ne reste qu'une tâche : la réaction suivante la déclare.
    await react(runtime, 'M1', '✅');
    assert.equal(task(TOILETS).status, 'completed');
  });

  test('tâche d\'un autre, message inconnu, mauvaise conversation : rien', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    nm('GA', { kind: 'cleaning_announcement', tasks: [BATH] });
    nm('SK', { kind: 'cleaning_assignment', tasks: [BATH], status: 'skipped' });
    nm('IN', { kind: 'introduction', member: 2, tasks: [] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅', { from: BRUNO });          // message privé d'Alex
    await react(runtime, 'GA', '✅', { from: BRUNO, group: true }); // tâche d'Alex
    await react(runtime, 'INCONNU', '✅');
    await react(runtime, 'GA', '✅');                             // message du groupe, réaction en privé
    await react(runtime, 'M1', '✅', { group: true });
    await react(runtime, 'SK', '✅');
    await react(runtime, 'IN', '✅', { from: BRUNO });
    await react(runtime, 'M1', '✅', { from: '33600000077@s.whatsapp.net' });

    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(produced(), []);
  });

  test('échange : la tâche reprise par un autre n\'est plus à l\'ancien responsable', async () => {
    addTask('2026-12-13', 'bathroom', 'Chris', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);
  });

  test('serpillière sans aspirateur : refusée avec la phrase habituelle, puis acceptée', async () => {
    const mop = addTask('2026-12-13', 'mop', 'Alex', '2026-12-19');
    const vacuum = addTask('2026-12-13', 'vacuum_deep', 'Bruno', '2026-12-19');
    nm('M1', { tasks: [mop] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');
    assert.equal(task(mop).status, 'pending');
    assert.match(texts(calls)[0].content.text, /^Bonjour Alex\.\nLa serpillière se passe après/);

    run("UPDATE tm_tasks SET status='completed', completed_at='x', completed_by='Bruno' WHERE id=?", vacuum);
    await react(runtime, 'M1', '');
    await react(runtime, 'M1', '✅');
    assert.equal(task(mop).status, 'completed');
    assert.equal(reacts(calls).length, 1);
  });

  test('groupe : mention, deux colocataires sur la répartition, le ✅ reste tant qu\'une déclaration tient', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    const kitchen = addTask('2026-12-13', 'kitchen', 'Bruno', '2026-12-19');
    const common = addTask('2026-12-13', 'common', 'Chris', '2026-12-19');
    addTask('2026-12-13', 'mop', 'Chris', '2026-12-19');
    nm('GA', {
      kind: 'cleaning_announcement',
      tasks: [BATH, kitchen, common, 'cleaning:2026-12-13:mop']
    });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'GA', '✅', { group: true });
    await react(runtime, 'GA', '✅', { from: BRUNO_LID, group: true }); // @lid vérifié
    assert.equal(task(BATH).status, 'completed');
    assert.equal(task(kitchen).status, 'completed');
    assert.deepEqual(reacts(calls), [botCheck('GA', GROUP), botCheck('GA', GROUP)]);

    await react(runtime, 'GA', '✅', { from: CHRIS, group: true });
    const [question] = texts(calls);
    assert.equal(question.jid, GROUP);
    assert.equal(question.content.text,
      'Bonjour @33600000003, tu as encore le salon et les espaces communs et la serpillière ' +
      'à faire, laquelle de ces tâches as-tu terminée ?');
    assert.deepEqual(question.content.mentions, [CHRIS]);

    // La réponse courte dans le groupe passe le filtre (suite de la question).
    assert.equal(calls.generate.length, 0);
    await runtime.handleMessage({
      key: { remoteJid: GROUP, fromMe: false, id: 'GW1', participant: CHRIS },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: 'les deux' }
    }, 'les deux');
    assert.equal(calls.generate.length, 1);
    assert.ok(JSON.stringify(calls.generate[0].contents).includes('laquelle de ces tâches'));

    await react(runtime, 'GA', '', { group: true });
    assert.equal(task(BATH).status, 'pending');
    assert.equal(task(kitchen).status, 'completed');
    assert.equal(reacts(calls).filter((r) => r.text === '').length, 0, 'Bruno est encore coché');

    await react(runtime, 'GA', '', { from: BRUNO_LID, group: true });
    assert.equal(task(kitchen).status, 'pending');
    assert.deepEqual(reacts(calls).filter((r) => r.text === ''), [botUncheck('GA', GROUP)]);
  });

  test('groupe fermé ou réaction antérieure au démarrage : rien', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('GA', { kind: 'cleaning_announcement', tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'GA', '✅', { group: true, ts: Math.floor(Date.parse(NOW) / 1000) - 3600 });
    switchTo('group.gate', false);
    await react(runtime, 'GA', '✅', { group: true });

    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);
  });

  test('cycle précédent accepté, cycle plus ancien ignoré', async () => {
    const old = addTask('2026-11-15', 'bathroom', 'Alex', '2026-11-21');
    const previous = addTask('2026-11-29', 'bathroom', 'Alex', '2026-12-05');
    const current = addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('OLD', { tasks: [old] });
    nm('PREV', { tasks: [previous] });
    const { runtime } = makeRuntime();

    await react(runtime, 'OLD', '✅');
    await react(runtime, 'PREV', '✅');

    assert.equal(task(old).status, 'pending');
    assert.equal(task(previous).status, 'completed');
    assert.equal(task(current).status, 'pending');
  });

  test('cycle d\'avant le 13/12 : la salle de bain sans les textiles', async () => {
    switchTo('reactions', false);
    const previous = addTask('2026-11-29', 'bathroom', 'Alex', '2026-12-05');
    nm('PREV', { tasks: [previous] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'PREV', '✅');
    assert.deepEqual(texts(calls).map((s) => s.content.text),
      ['Bonjour Alex.\nC\'est noté pour la salle de bain.']);
  });

  test('délai d\'annulation passé : la déclaration reste, la phrase habituelle', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');
    setTime('2026-12-16T10:00:00+01:00');
    await react(runtime, 'M1', '');

    assert.equal(task(BATH).status, 'completed');
    assert.equal(texts(calls).at(-1).content.text,
      'Bonjour Alex.\nLe délai pour annuler est passé, demande à Alex.');
  });

  test('✅ du bot éteint : courte phrase de confirmation à la place', async () => {
    switchTo('reactions', false);
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'completed');
    assert.deepEqual(reacts(calls), []);
    assert.deepEqual(texts(calls).map((s) => s.content.text),
      ['Bonjour Alex.\nC\'est noté pour la salle de bain et les textiles.']);
  });

  test('volets : rien la veille, déclaré le jour, annulé au retrait', async () => {
    // 15/12 : volets à Alex.
    ob('V1', { obligation: 'shutters', kind: 'calendar_reminder', stateRef: 'Alex|Alex' });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'V1', '✅');
    assert.deepEqual(obDone(), []);
    assert.deepEqual(calls.sent, []);

    setTime('2026-12-15T09:00:00+01:00');
    await react(runtime, 'V1', '✅');
    assert.deepEqual(obDone(),
      [{ obligation: 'shutters', day: '2026-12-15', performed_by: 'Alex', source: 'private' }]);
    assert.deepEqual(reacts(calls), [botCheck('V1')]);

    await react(runtime, 'V1', '');
    assert.deepEqual(obDone(), []);
    assert.deepEqual(reacts(calls), [botCheck('V1'), botUncheck('V1')]);
  });

  test('volets : outil éteint, remplacement du jour ou message trop ancien : rien', async () => {
    ob('V1', { obligation: 'shutters', kind: 'calendar_reminder', stateRef: 'Alex|Alex' });
    const { runtime, calls } = makeRuntime();

    setTime('2026-12-15T09:00:00+01:00');
    switchTo('shutters.tools', false);
    await react(runtime, 'V1', '✅');
    switchTo('shutters.tools', true);
    run(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin, operation_key,
      created_at) VALUES ('shutters', '2026-12-15', 'Bruno', 'admin', 'op-test', 'x')`);
    await react(runtime, 'V1', '✅');
    run("UPDATE ob_calendar_overrides SET revoked_at = 'x'");
    setTime('2026-12-18T09:00:00+01:00');
    await react(runtime, 'V1', '✅');

    assert.deepEqual(obDone(), []);
    assert.deepEqual(calls.sent, []);
  });

  test('aspirateur et textiles : rappel coché, puis rien si c\'est déjà fait ou ancien', async () => {
    ob('A1', {
      obligation: 'vacuum_regular', kind: 'turn_nudge', stateRef: 'Alex|2026-12-10|first|start'
    });
    ob('A0', {
      obligation: 'vacuum_regular', kind: 'turn_nudge', day: '2026-12-01',
      stateRef: 'Alex|2026-11-28|first|start'
    });
    ob('T1', {
      obligation: 'laundry', kind: 'turn_nudge', member: 2, day: '2026-12-26',
      stateRef: 'Bruno|2026-12-26'
    });
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'A0', '✅');
    assert.deepEqual(obDone(), []);
    await react(runtime, 'A1', '✅');
    assert.deepEqual(obDone().map((e) => [e.obligation, e.day, e.performed_by]),
      [['vacuum_regular', '2026-12-14', 'Alex']]);

    setTime('2026-12-26T11:00:00+01:00');
    // Quelqu'un a déjà lavé les textiles le samedi : rien.
    const already = withDb((db) => addDone(db, 'laundry', 'Chris', '2026-12-26'));
    await react(runtime, 'T1', '✅', { from: BRUNO });
    assert.equal(obDone().filter((e) => e.obligation === 'laundry').length, 1);
    run('DELETE FROM ob_events WHERE id = ?', already);
    await react(runtime, 'T1', '✅', { from: BRUNO });
    assert.deepEqual(obDone().filter((e) => e.obligation === 'laundry').map((e) => e.performed_by),
      ['Bruno']);
    assert.equal(reacts(calls).length, 2);
  });

  test('répartition des volets, retard et échange : pas une tâche, rien', async () => {
    ob('W', {
      obligation: 'shutters', kind: 'weekly_planning', audience: 'group', stateRef: 'Alex'
    });
    ob('RT', { obligation: 'dishwasher', kind: 'retard_alert', stateRef: 'Alex|1|4|0' });
    ob('AG', { obligation: 'agreements', kind: 'agreement_request', stateRef: 'x' });
    switchTo('dishwasher.tools', true);
    const { runtime, calls } = makeRuntime();

    await react(runtime, 'W', '✅', { group: true });
    await react(runtime, 'RT', '✅');
    await react(runtime, 'AG', '✅');

    assert.deepEqual(obDone(), []);
    assert.deepEqual(calls.sent, []);
  });

  test('initiatives : tâche en retard et serpillière bloquée désignent une seule tâche', async () => {
    const late = addTask('2026-11-29', 'bathroom', 'Alex', '2026-12-05');
    const vacuum = addTask('2026-12-13', 'vacuum_deep', 'Bruno', '2026-12-19');
    addTask('2026-12-13', 'mop', 'Alex', '2026-12-19');
    ob('I1', {
      obligation: 'initiative', kind: 'initiative',
      key: 'ob:initiative:overdue_task:2026-11-29_bathroom:m1',
      stateRef: 'overdue_task|2026-11-29|bathroom|Alex|2026-12-05'
    });
    ob('I2', {
      obligation: 'initiative', kind: 'initiative', member: 2,
      key: 'ob:initiative:mop_blocked:2026-12-13:m2',
      stateRef: 'mop_blocked|2026-12-13|Bruno|2026-12-19'
    });
    const { runtime } = makeRuntime();

    await react(runtime, 'I1', '✅');
    await react(runtime, 'I2', '✅', { from: BRUNO });

    assert.equal(task(late).status, 'completed');
    assert.equal(task(vacuum).status, 'completed');
  });

  test('déjà annulée par écrit puis réaction retirée : rien de plus', async () => {
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'cancel_done_declaration', args: { subject: 'bathroom' } }] },
      { text: 'C\'est noté comme pas encore fait.' }
    ]);

    await react(runtime, 'M1', '✅');
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: 'W1' }, message: { conversation: 'annule' }
    }, 'annule');
    // Le ✅ posé par la réaction est retiré par l'annulation écrite.
    assert.deepEqual(reacts(calls), [botCheck('M1'), botUncheck('M1')]);
    const sent = calls.sent.length;

    await react(runtime, 'M1', '');
    assert.equal(calls.sent.length, sent);
    assert.equal(task(BATH).status, 'pending');
  });

  test('table additive : création répétable', () => {
    withDb((db) => {
      initializeReactionDone(db);
      initializeReactionDone(db);
      initializeReactionContext(db);
      initializeReactionContext(db);
    });
    assert.deepEqual(produced(), []);
  });

  // ----------------------------------------------------------
  // Contexte : tous les emojis, sans réponse (reactions.context)
  // ----------------------------------------------------------

  const contextOn = () => { switchTo('memory.week', true); switchTo('reactions.context', true); };
  const notes = () => query(`SELECT scope, conversation_member_id AS conv, author_member_id AS author,
    text FROM hk_conversation_log WHERE msg_ref LIKE 'rea:%' ORDER BY id`);
  const RULE = 'réactions emoji posées sur les messages du bot';

  let written = 0;

  // Message écrit ; rend ce que Gemini a reçu (null si aucun appel).
  async function write(runtime, calls, text, { from = ALEX, group = false } = {}) {
    written += 1;
    const before = calls.generate.length;

    await runtime.handleMessage({
      key: {
        remoteJid: group ? GROUP : from, fromMe: false, id: `W${written}`,
        ...(group ? { participant: from } : {})
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: text }
    }, text);

    const call = calls.generate[before];

    return call && {
      contents: call.contents.map((c) => c.parts[0].text).join('\n'),
      prompt: call.systemInstruction.parts[0].text
    };
  }

  const lines = (seen) => seen.contents.split('\n').filter((line) => line.includes('| réaction '));
  const botId = (calls) => `BOT${calls.sent.length}`;

  test('👍 sous une explication du bot : ni réponse ni appel, lue au message suivant, puis mise à jour', async () => {
    contextOn();
    const { runtime, calls } = makeRuntime([{ text: 'La serpillière se passe après l\'aspirateur.' }]);

    await write(runtime, calls, 'explique la serpillière');
    const explanation = botId(calls);
    setTime('2026-12-14T19:05:00+01:00');

    await react(runtime, explanation, '👍', { id: 'RX' });
    await react(runtime, explanation, '👍', { id: 'RX' }); // relivraison
    await react(runtime, explanation, '👍');              // même emoji
    assert.equal(calls.sent.length, 1, 'aucune réponse');
    assert.equal(calls.generate.length, 1, 'aucun appel à Gemini');
    assert.deepEqual(notes(), [{
      scope: 'private', conv: 1, author: 1,
      text: 'réaction 👍 au message du bot envoyé le 14/12 à 19:00 « La serpillière se passe après l\'aspirateur. »'
    }]);

    let seen = await write(runtime, calls, 'et demain ?');
    assert.equal(lines(seen).length, 1);
    assert.match(lines(seen)[0], /^lundi 14\/12\/2026 19:05 \| Alex \| réaction 👍 au message du bot /);
    assert.equal(seen.prompt.split(RULE).length, 2, 'une seule ligne factuelle');

    await react(runtime, explanation, '❤️');
    seen = await write(runtime, calls, 'encore');
    assert.equal(lines(seen).length, 1);
    assert.ok(lines(seen)[0].includes('réaction ❤️'));
    assert.ok(!seen.contents.includes('👍'));

    await react(runtime, explanation, '');
    await react(runtime, explanation, '');
    assert.deepEqual(notes(), []);
    seen = await write(runtime, calls, 'toujours ?');
    assert.deepEqual(lines(seen), []);
  });

  test('cloisonnement : une réaction privée ne sort jamais de sa conversation', async () => {
    contextOn();
    nm('PE', { tasks: ['cleaning:2026-12-13:bathroom'] });
    nm('GA', { kind: 'cleaning_announcement', tasks: [] });
    const { runtime, calls } = makeRuntime();

    await write(runtime, calls, 'bonjour');
    const reply = botId(calls);

    await react(runtime, 'PE', '😂');
    await react(runtime, reply, '🙏');
    await react(runtime, 'GA', '🎉', { group: true });
    await react(runtime, 'GA', '👀', { from: BRUNO_LID, group: true });

    // Le privé d'un autre et le groupe ne peuvent pas désigner ces messages.
    await react(runtime, 'PE', '💣', { from: BRUNO });
    await react(runtime, reply, '💣', { from: BRUNO });
    await react(runtime, reply, '💣', { group: true });
    await react(runtime, 'PE', '💣', { group: true });
    await react(runtime, 'GA', '💣');
    await react(runtime, 'INCONNU', '💣');
    await react(runtime, 'PE', '💣', { from: '33600000077@s.whatsapp.net' });
    await react(runtime, 'PE', '💣', { key: { fromMe: true } });

    assert.deepEqual(notes().map((n) => [n.scope, n.conv, n.author]),
      [['private', 1, 1], ['private', 1, 1], ['group', null, 1], ['group', null, 2]]);
    assert.ok(!JSON.stringify(notes()).includes('💣'));

    setTime('2026-12-14T19:10:00+01:00');
    const alex = await write(runtime, calls, 'quoi de neuf ?');
    assert.ok(alex.contents.includes('😂') && alex.contents.includes('🙏'));
    assert.ok(!alex.contents.includes('🎉') && !alex.contents.includes('👀'));

    const bruno = await write(runtime, calls, 'quoi de neuf ?', { from: BRUNO });
    assert.ok(!/😂|🙏|🎉|👀/.test(bruno.contents));
  });

  test('groupe : réactions sur une annonce et sur une réponse du bot, lues par le groupe', async () => {
    contextOn();
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    addTask('2026-12-13', 'toilets', 'Alex', '2026-12-19');
    nm('GA', { kind: 'cleaning_announcement', tasks: [BATH, TOILETS] });
    const { runtime, calls } = makeRuntime([{ text: 'Bien reçu.' }]);

    // ✅ : question (C6) et réaction notée.
    await react(runtime, 'GA', '✅', { group: true });
    assert.equal(calls.sent.length, 1);

    const answer = await write(runtime, calls, 'les deux', { group: true });
    assert.equal(lines(answer).length, 1);
    assert.ok(answer.contents.indexOf('| réaction ✅') < answer.contents.indexOf('laquelle de ces tâches'));

    const reply = botId(calls);
    await react(runtime, reply, '👍', { from: CHRIS, group: true });
    assert.deepEqual(notes().map((n) => n.scope), ['group', 'group']);
    assert.match(notes()[1].text, /^réaction 👍 au message du bot .*« Bien reçu\. »$/);
    assert.equal(calls.sent.length, 2);
    assert.equal(task(BATH).status, 'pending');

    const { n } = query(`SELECT count(*) AS n FROM wa_entree
      WHERE message_id LIKE 'reaction:%' AND message_id NOT LIKE '%@%'`)[0];
    assert.equal(n, 2);
    const stored = JSON.stringify([notes(), query('SELECT * FROM hk_bot_message_refs'),
      query("SELECT message_id, chat, etat FROM wa_entree WHERE message_id LIKE 'reaction:%'")]);
    assert.ok(!/33600000|120363|@s\.whatsapp|@lid|@g\.us/.test(stored), 'aucun numéro stocké');
  });

  test('✅ garde son effet et est notée ; reactions.done éteint, elle est seulement notée', async () => {
    contextOn();
    addTask('2026-12-13', 'bathroom', 'Alex', '2026-12-19');
    nm('M1', { tasks: [BATH] });
    const { runtime, calls } = makeRuntime();

    switchTo('reactions.done', false);
    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'pending');
    assert.deepEqual(calls.sent, []);
    assert.equal(notes().length, 1);

    switchTo('reactions.done', true);
    await react(runtime, 'M1', '✅');
    assert.equal(task(BATH).status, 'completed');
    assert.equal(notes().length, 1);
    assert.equal(calls.generate.length, 0);
  });

  test('interrupteur reactions.context ou mémoire éteints : rien de gardé, rien au prompt', async () => {
    nm('M1', { tasks: [] });
    const { runtime, calls } = makeRuntime();

    switchTo('reactions.done', false);
    switchTo('memory.week', true);
    await react(runtime, 'M1', '👍');
    assert.deepEqual(notes(), []);
    let seen = await write(runtime, calls, 'bonjour');
    assert.ok(!seen.prompt.includes(RULE));
    assert.deepEqual(query('SELECT * FROM hk_bot_message_refs'), []);

    switchTo('memory.week', false);
    switchTo('reactions.context', true);
    await react(runtime, 'M1', '👍');
    assert.deepEqual(notes(), []);
    seen = await write(runtime, calls, 'bonjour');
    assert.ok(!seen.prompt.includes(RULE));
  });

  test('réaction sur la phrase fixe d\'un vocal non compris : comprise aussi', async () => {
    contextOn();
    switchTo('voice.transcribe', true);
    const sent = [];
    const runtime = createAgentRuntime({
      fetchImpl: async () => { throw new Error('aucun réseau'); },
      sendMessage: async (jid, content) => {
        sent.push(content);
        return { key: { id: `VOIX${sent.length}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile,
      voice: {
        download: async () => Buffer.from('audio'),
        client: { transcribe: async () => ({ ok: false, reason: 'unclear' }) }
      }
    });
    repliAnciensNoms(dbFile);

    await runtime.handleVoice({
      key: { remoteJid: ALEX, fromMe: false, id: 'V1' },
      message: { audioMessage: { ptt: true, seconds: 3, fileLength: 5, mimetype: 'audio/ogg' } }
    }, { type: 'notify' });
    assert.equal(sent.length, 1);

    await react(runtime, 'VOIX1', '🤷');
    assert.equal(sent.length, 1);
    assert.match(notes()[0].text, /^réaction 🤷 au message du bot /);
  });
});
