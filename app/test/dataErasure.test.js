// P10 « efface mes données » : reconnaissance, confirmation explicite, portée de
// l'effacement, vocaux gardés, parcours du runtime (privé et groupe) avec un
// faux Gemini et un faux envoi WhatsApp. Bases temporaires, numéros fictifs,
// aucun réseau, aucun envoi réel.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import {
  CONFIRM_TTL_MS,
  ERASE_TEXTS,
  classifyErasure,
  handleErasure,
  initializeDataErasure,
  migrerJournalEffacement
} from '../src/dataErasure.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const GROUP = '120363000000000000@g.us';
const BOT = '33600000099@s.whatsapp.net';
const NOW = new Date('2026-12-14T10:00:00+01:00');
const LATER = (ms) => new Date(NOW.getTime() + ms);

const TABLES = `
  CREATE TABLE IF NOT EXISTS agent_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
    role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS hk_conversation_log (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, conversation_member_id INTEGER,
    author_member_id INTEGER, msg_ref TEXT UNIQUE, text TEXT NOT NULL,
    norm_text TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS hk_bot_message_refs (
    sent_ref TEXT PRIMARY KEY, log_ref TEXT NOT NULL, created_at TEXT NOT NULL);
`;

// Un échange privé de chacun, une ligne du groupe, des tours d'historique.
function seed(db) {
  const at = NOW.toISOString();
  const line = db.prepare(`INSERT INTO hk_conversation_log
    (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
    VALUES (?, ?, ?, ?, 'texte', 'texte', ?)`);

  line.run('private', 1, 1, 'e-in', at);
  line.run('private', 1, null, 'e-bot', at);
  line.run('private', 1, 1, 'rea:e', at);
  line.run('private', 2, 2, 'p-in', at);
  line.run('group', null, 1, 'g-e', at);

  db.prepare('INSERT INTO hk_bot_message_refs VALUES (?, ?, ?)').run('s1', 'e-bot', at);
  db.prepare('INSERT INTO hk_bot_message_refs VALUES (?, ?, ?)').run('s2', 'p-in', at);

  const turn = db.prepare(
    "INSERT INTO agent_turns (chat_key, role, content, created_at) VALUES (?, 'user', 'texte', ?)");

  for (const key of [ALEX, ALEX_LID, BRUNO, 'group:m1']) turn.run(key, at);
}

const column = (db, sql) => db.prepare(sql).all().map((row) => Object.values(row)[0]);
const refs = (db) => column(db, 'SELECT msg_ref FROM hk_conversation_log ORDER BY msg_ref');
const keys = (db) => column(db, 'SELECT chat_key FROM agent_turns ORDER BY chat_key');

describe('reconnaissance de la demande', () => {
  test('demandes, confirmations, refus', () => {
    for (const text of [
      'efface mes données', 'Efface mes données !', 'peux-tu effacer mes données stp',
      'supprime toutes mes données', '@123456789 efface mes données'
    ]) assert.equal(classifyErasure(text), 'request', text);

    for (const text of ['oui efface', 'Oui, efface.', 'oui efface mes données']) {
      assert.equal(classifyErasure(text), 'confirm', text);
    }

    for (const text of ['non', 'Annule', 'stop']) assert.equal(classifyErasure(text), 'refuse', text);

    for (const text of [
      'ne supprime pas mes données', 'efface la tâche', 'oui', 'ok efface', 'mes données',
      'efface mes données '.repeat(8)
    ]) assert.equal(classifyErasure(text), null, text);
  });
});

describe('confirmation explicite et portée', () => {
  let db;
  let voiceCalls;

  const send = (text, extra = {}) => handleErasure(db, {
    text,
    memberId: 1,
    chatKeys: [ALEX, ALEX, ALEX_LID, undefined, 'group:m1'],
    now: NOW,
    eraseVoice: () => { voiceCalls += 1; return 4; },
    ...extra
  });

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(TABLES);
    initializeDataErasure(db);
    seed(db);
    voiceCalls = 0;
  });

  const untouched = () => {
    assert.equal(refs(db).length, 5);
    assert.equal(keys(db).length, 4);
    assert.equal(voiceCalls, 0);
  };

  test('la demande seule n\'efface rien', () => {
    assert.deepEqual(send('efface mes données'), { reply: ERASE_TEXTS.confirm, erased: false });
    untouched();
    assert.ok(!ERASE_TEXTS.confirm.includes(':'));
  });

  test('« oui efface » sans demande n\'est pas traité', () => {
    assert.equal(send('oui efface'), null);
    untouched();
  });

  test('un autre message abandonne la demande', () => {
    send('efface mes données');
    assert.equal(send('qui vide le lave-vaisselle ?'), null);
    assert.equal(send('oui efface'), null);
    untouched();
  });

  test('refus', () => {
    send('efface mes données');
    assert.equal(send('non').reply, ERASE_TEXTS.cancelled);
    assert.equal(send('oui efface'), null);
    untouched();
  });

  test('confirmation trop tardive', () => {
    send('efface mes données');
    assert.equal(send('oui efface', { now: LATER(CONFIRM_TTL_MS + 1000) }), null);
    untouched();
  });

  test('jamais par vocal', () => {
    assert.equal(send('efface mes données', { voice: true }).reply, ERASE_TEXTS.writeRequest);
    assert.equal(send('oui efface'), null);
    send('efface mes données');
    assert.equal(send('oui efface', { voice: true }).reply, ERASE_TEXTS.writeConfirm);
    untouched();
    assert.equal(send('oui efface').erased, true);
  });

  test('la demande d\'un autre membre ne confirme pas', () => {
    send('efface mes données');
    assert.equal(send('oui efface', { memberId: 2, chatKeys: [BRUNO] }), null);
    untouched();
  });

  test('efface ses échanges privés seulement, une seule fois', () => {
    send('efface mes données');
    const result = send('oui efface', { now: LATER(60_000) });

    assert.equal(result.reply, ERASE_TEXTS.done);
    assert.deepEqual(result.counts, { lines: 3, turns: 2, voice: 4 });
    assert.deepEqual(refs(db), ['g-e', 'p-in']);
    assert.deepEqual(keys(db), [BRUNO, 'group:m1'].sort());
    assert.deepEqual(column(db, 'SELECT sent_ref FROM hk_bot_message_refs'), ['s2']);
    assert.deepEqual(
      { ...db.prepare('SELECT member_id, conversation_lines, turns, voice_files FROM hk_erasure_log').get() },
      { member_id: 1, conversation_lines: 3, turns: 2, voice_files: 4 });
    assert.equal(column(db, 'SELECT member_id FROM hk_erase_request').length, 0);
    assert.equal(send('oui efface'), null);
    assert.equal(voiceCalls, 1);
  });
});

describe('migration explicite du journal d\'effacement (colonne absences)', () => {
  const colonnes = (db) => db.prepare('PRAGMA table_info(hk_erasure_log)').all().map((c) => c.name);
  const ANCIENNE = `
    CREATE TABLE hk_erasure_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, happened_at TEXT NOT NULL,
      conversation_lines INTEGER NOT NULL, turns INTEGER NOT NULL, voice_files INTEGER NOT NULL
    );
    INSERT INTO hk_erasure_log (member_id, happened_at, conversation_lines, turns, voice_files)
      VALUES (1, '2026-12-13T16:30:00.000Z', 3, 2, 0);
  `;

  test('base neuve : la colonne est créée avec la table', () => {
    const db = new DatabaseSync(':memory:');

    initializeDataErasure(db);
    assert.deepEqual(colonnes(db), [
      'id', 'member_id', 'happened_at', 'conversation_lines', 'turns', 'voice_files', 'absences'
    ]);
  });

  test('table d\'avant : la colonne est ajoutée au démarrage, les lignes gardées avec 0, rejouer ne change rien', () => {
    const db = new DatabaseSync(':memory:');

    db.exec(ANCIENNE);
    assert.equal(colonnes(db).includes('absences'), false);

    initializeDataErasure(db);

    assert.equal(colonnes(db).includes('absences'), true);
    assert.deepEqual({ ...db.prepare('SELECT member_id, conversation_lines, turns, voice_files, absences FROM hk_erasure_log').get() },
      { member_id: 1, conversation_lines: 3, turns: 2, voice_files: 0, absences: 0 });

    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'hk_erasure_log'").get().sql;

    initializeDataErasure(db);
    migrerJournalEffacement(db);
    assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'hk_erasure_log'").get().sql, schema);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hk_erasure_log').get().n, 1);
  });

  test('un effacement sans absence ne change pas le schéma et note 0 absence', () => {
    const db = new DatabaseSync(':memory:');

    db.exec(TABLES);
    initializeDataErasure(db);
    seed(db);

    const schema = JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r })));

    handleErasure(db, { text: 'efface mes données', memberId: 1, chatKeys: [ALEX], now: NOW });
    assert.equal(handleErasure(db, { text: 'oui efface', memberId: 1, chatKeys: [ALEX], now: LATER(1000) }).erased, true);
    assert.equal(JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r }))), schema);
    assert.deepEqual({ ...db.prepare('SELECT member_id, absences FROM hk_erasure_log').get() }, { member_id: 1, absences: 0 });
  });
});

describe('parcours par le runtime', () => {
  const ENV = {
    GEMINI_AGENT_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_ENABLED: 'true',
    GEMINI_AGENT_GROUP_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_JIDS: `${ALEX},${BRUNO}`,
    GEMINI_API_KEY: 'cle-de-test',
    HOUSEKEEPER_MEMORY_WRITES: 'true',
    HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
    HOUSEKEEPER_GROUP_GATE_MODE: 'live',
    HOUSEKEEPER_DELIVERY_MODE: 'off',
    WA_RECEIVE_DIAGNOSTICS: 'false'
  };
  const saved = {};
  const real = {};
  let dir;
  let dbFile;
  let logs;
  let counter = 0;

  const withDb = (work) => {
    const db = new DatabaseSync(dbFile);

    try { return work(db); } finally { db.close(); }
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hk-erase-'));
    dbFile = join(dir, 'test.sqlite');

    withDb((db) => {
      db.exec(PRODUCTION_SCHEMA);
      db.exec(OB_SCHEMA);
      db.exec(TABLES);
      db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
        (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
      db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
        VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, NULL, 'verified', 0, 'x')`);
      addOperation(db);
      setSwitch(db, 'group.gate', true);
      setSwitch(db, 'memory.week', true);
      seed(db);
    });

    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    logs = [];

    for (const level of ['log', 'warn', 'error']) {
      real[level] = console[level];
      console[level] = (...args) => logs.push(args.join(' '));
    }
  });

  afterEach(async () => {
    for (const [level, fn] of Object.entries(real)) console[level] = fn;

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  function makeRuntime() {
    const calls = { generate: [], sent: [] };
    const runtime = createAgentRuntime({
      fetchImpl: async (url, init = {}) => {
        if (url.includes('/models?')) {
          return { ok: true, json: async () => ({ models: [{
            name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
        }

        calls.generate.push(init.body);

        return { ok: true, json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Réponse.' }] } }] }) };
      },
      sendMessage: async (jid, content) => {
        calls.sent.push({ jid, text: content.text });

        return { key: { id: `BOT${calls.sent.length}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids: () => [BOT],
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  async function ask(runtime, text, jid = ALEX) {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: jid, fromMe: false, id: `ER${counter}` },
      message: { conversation: text }
    }, text);
  }

  const snapshot = () => withDb((db) => ({ refs: refs(db), keys: keys(db) }));

  test('interrupteur éteint : la phrase part chez Gemini comme avant', async () => {
    const { runtime, calls } = makeRuntime();

    await ask(runtime, 'efface mes données');

    assert.equal(calls.generate.length, 1);
    assert.ok(!calls.generate[0].includes('EFFACEMENT DES DONNÉES'));
    assert.equal(withDb((db) => column(db, 'SELECT member_id FROM hk_erase_request').length), 0);
  });

  test('en privé : demande, confirmation, effacement, sans Gemini ni trace du message', async () => {
    withDb((db) => setSwitch(db, 'data.erase', true));
    const { runtime, calls } = makeRuntime();
    const before = snapshot();

    await ask(runtime, 'Efface mes données');

    assert.equal(calls.sent.at(-1).text, ERASE_TEXTS.confirm);
    assert.deepEqual(snapshot(), before);

    await ask(runtime, 'oui efface');

    assert.equal(calls.sent.at(-1).text, ERASE_TEXTS.done);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(snapshot(), { refs: ['g-e', 'p-in'], keys: [BRUNO, 'group:m1'].sort() });
    assert.ok(!logs.join('\n').match(/3360000000|texte|efface mes/));
  });

  test('allumé : un message ordinaire passe par Gemini avec la ligne d\'effacement', async () => {
    withDb((db) => setSwitch(db, 'data.erase', true));
    const { runtime, calls } = makeRuntime();

    await ask(runtime, 'bonjour');

    assert.equal(calls.generate.length, 1);
    assert.ok(calls.generate[0].includes('EFFACEMENT DES DONNÉES'));
  });

  test('dans le groupe : renvoi vers le privé, rien n\'est effacé', async () => {
    withDb((db) => setSwitch(db, 'data.erase', true));
    const { runtime, calls } = makeRuntime();
    const before = snapshot();
    const text = '@33600000099 efface mes données';

    await runtime.handleMessage({
      key: { remoteJid: GROUP, fromMe: false, id: 'ERG1', participant: ALEX },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { extendedTextMessage: { text, contextInfo: { mentionedJid: [BOT] } } }
    }, text);

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent.map((s) => [s.jid, s.text]), [[GROUP, ERASE_TEXTS.group]]);
    assert.deepEqual(snapshot().keys, before.keys);
    assert.ok(before.refs.every((ref) => snapshot().refs.includes(ref)));
  });
});
