// Identités, vérification et non-régression @lid de agentRuntime.js ;
// message de présentation (memberIntro.js). Consentement recueilli
// hors du bot : aucune garde « J'ACCEPTE ».
// Aucun réseau : faux fetch Gemini, faux envoi WhatsApp.
// Base SQLite temporaire ; schéma hk_member_identity issu de
// comms_admin.py migrate (HK_IDENTITY_FIXTURE_DB) si fourni.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { repliAnciensNoms, semerFonctions } from './obligationsHelpers.js';
import { createAgentRuntime } from '../src/agentRuntime.js';
import * as runtimeModule from '../src/agentRuntime.js';
import {
  INTRO_EXCLUDED_MEMBERS,
  INTRO_TEXT_TEMPLATE,
  introRequired,
  introText
} from '../src/memberIntro.js';

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const STRANGER = '33600000099@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BRUNO_LID = '100000000000002@lid';
const GROUP = '120363000000000000@g.us';

const INLINE_SCHEMA = `
  CREATE TABLE members (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1))
  );
  CREATE TABLE hk_member_identity (
    member_id INTEGER PRIMARY KEY REFERENCES members(id),
    lid_jid TEXT UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('configured', 'verified', 'revoked')),
    verified_at TEXT,
    intro_sent_at TEXT,
    private_delivery_enabled INTEGER NOT NULL DEFAULT 0 CHECK(private_delivery_enabled IN (0, 1)),
    updated_at TEXT NOT NULL
  );
`;

let dir;
let dbFile;

async function prepareDb() {
  dir = await mkdtemp(join(tmpdir(), 'hk-identity-'));
  dbFile = join(dir, 'test.sqlite');

  if (process.env.HK_IDENTITY_FIXTURE_DB) {
    await copyFile(process.env.HK_IDENTITY_FIXTURE_DB, dbFile);
  } else {
    const db = new DatabaseSync(dbFile);
    db.exec(INLINE_SCHEMA);
    db.exec(`INSERT INTO members (id, name, active) VALUES
      (1, 'Alex', 1), (2, 'Bruno', 1), (3, 'Chris', 1)`);
    db.close();
  }
}

function sql(query, ...params) {
  const db = new DatabaseSync(dbFile);
  try {
    if (/^\s*select/i.test(query)) {
      return db.prepare(query).all(...params);
    }
    return db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

function importIdentity(id, jid, {
  status = 'configured', lid = null
} = {}) {
  sql('UPDATE members SET whatsapp_id = ? WHERE id = ?', jid, id);
  sql(`INSERT INTO hk_member_identity
       (member_id, lid_jid, status, private_delivery_enabled, updated_at)
       VALUES (?, ?, ?, 0, '2026-12-08T10:00:00+01:00')`,
  id, lid, status);
}

function setEnv(overrides = {}) {
  Object.assign(process.env, {
    GEMINI_AGENT_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_ENABLED: 'true',
    GEMINI_AGENT_GROUP_ENABLED: 'false',
    GEMINI_AGENT_PRIVATE_JIDS: ALEX,
    GEMINI_API_KEY: 'cle-de-test',
    HOUSEKEEPER_MEMORY_WRITES: 'false',
    WA_RECEIVE_DIAGNOSTICS: 'false',
    ...overrides
  });
}

function makeRuntime({ now = '2026-12-10T09:00:00Z', toolCall = false } = {}) {
  const calls = { generate: [], list: 0, sent: [], tools: [] };
  const clock = { value: new Date(now) };
  let pendingTool = toolCall;

  async function fetchImpl(url, init = {}) {
    if (url.includes('/models?')) {
      calls.list += 1;
      return {
        ok: true,
        json: async () => ({
          models: [{
            name: 'models/gemini-3.8-flash',
            supportedGenerationMethods: ['generateContent']
          }]
        })
      };
    }

    calls.generate.push(JSON.parse(init.body));

    const parts = pendingTool
      ? [{ functionCall: { name: 'get_current_datetime', args: {} } }]
      : [{ text: 'Réponse de test.' }];

    pendingTool = false;

    return {
      ok: true,
      json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts } }]
      })
    };
  }

  const runtime = createAgentRuntime({
    fetchImpl,
    sendMessage: async (jid, content) => {
      calls.sent.push({ jid, text: content.text });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    clock: () => clock.value,
    executeTool: (db, name, args, context) => {
      calls.tools.push({ name, context: { ...context } });
      return { ok: true };
    }
  });
  repliAnciensNoms(dbFile);

  return { runtime, calls, clock };
}

let counter = 0;

function privateMessage(remoteJid, remoteJidAlt) {
  counter += 1;
  const key = { remoteJid, fromMe: false, id: `TEST${counter}` };
  if (remoteJidAlt) key.remoteJidAlt = remoteJidAlt;
  return { key, message: { conversation: 'x' } };
}

async function send(runtime, remoteJid, remoteJidAlt, text) {
  await runtime.handleMessage(privateMessage(remoteJid, remoteJidAlt), text);
}

function turns() {
  return sql('SELECT chat_key, role, content FROM agent_turns ORDER BY id');
}

function identity(id) {
  return sql('SELECT * FROM hk_member_identity WHERE member_id = ?', id)[0];
}

function processed() {
  return sql('SELECT etat FROM wa_entree ORDER BY rowid').map((r) => r.etat);
}

describe('agentRuntime : identités et vérification', () => {
  beforeEach(async () => {
    await prepareDb();
    setEnv();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('non-régression @lid : numéro de l\'environnement, remoteJid @lid + remoteJidAlt', async () => {
    const { runtime, calls } = makeRuntime();
    await send(runtime, ALEX_LID, ALEX, 'Bonjour');

    assert.equal(calls.generate.length, 1);
    assert.deepEqual(calls.sent, [{ jid: ALEX_LID, text: 'Réponse de test.' }]);
    assert.deepEqual(turns().map((t) => t.chat_key), [ALEX, ALEX]);
  });

  test('non-régression : numéro de l\'environnement en remoteJid direct', async () => {
    const { runtime, calls } = makeRuntime();
    await send(runtime, ALEX, null, 'Bonjour');
    assert.equal(calls.generate.length, 1);
    assert.equal(calls.sent[0].jid, ALEX);
  });

  test('non-régression : @lid sans remoteJidAlt et numéro inconnu ignorés', async () => {
    const { runtime, calls } = makeRuntime();
    await send(runtime, ALEX_LID, null, 'Bonjour');
    await send(runtime, STRANGER, null, 'Bonjour');
    await send(runtime, '100000000000099@lid', STRANGER, 'Bonjour');
    assert.equal(calls.generate.length, 0);
    assert.equal(calls.list, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(turns(), []);
  });

  test('non-régression : environnement seul, historique et préférences sur le numéro', async () => {
    sql(`CREATE TABLE IF NOT EXISTS agent_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'model')),
      content TEXT NOT NULL, created_at TEXT NOT NULL)`);
    sql(`INSERT INTO agent_turns (chat_key, role, content, created_at)
         VALUES (?, 'user', 'Ancien message', 'x')`, ALEX);
    const { runtime, calls } = makeRuntime({ toolCall: true });
    await send(runtime, ALEX_LID, ALEX, 'Bonjour');
    const firstRequest = calls.generate[0];
    assert.equal(firstRequest.contents[0].parts[0].text, 'Ancien message');
    assert.equal(calls.tools[0].context.ownerJid, ALEX);
    assert.equal(calls.tools[0].context.memberName, null);
    assert.equal(calls.tools[0].context.memberId, null);
  });

  test('membre importé (@lid + remoteJidAlt) : vérifié au premier message, Gemini tout de suite', async () => {
    importIdentity(2, BRUNO);
    const { runtime, calls } = makeRuntime({ toolCall: true });

    await send(runtime, BRUNO_LID, BRUNO, 'Salut, qui doit faire la cuisine ?');

    const verified = identity(2);
    assert.equal(verified.status, 'verified');
    assert.equal(verified.lid_jid, BRUNO_LID);
    assert.ok(verified.verified_at);
    assert.equal(verified.intro_sent_at, null);

    // Aucune garde de consentement : une seule réponse, celle de Gemini.
    assert.equal(calls.generate.length, 2);
    assert.deepEqual(calls.sent, [{ jid: BRUNO_LID, text: 'Réponse de test.' }]);
    assert.equal(calls.tools[0].context.memberName, 'Bruno');
    assert.equal(calls.tools[0].context.memberId, 2);
    assert.deepEqual(turns().map((t) => t.chat_key), [BRUNO, BRUNO]);

    // Deuxième message : rien ne change dans l'identité.
    const before = identity(2);
    await send(runtime, BRUNO_LID, BRUNO, 'Merci');
    assert.deepEqual(identity(2), before);
    assert.equal(calls.sent.length, 2);
  });

  test('membre importé (numéro direct) : vérifié, puis @lid rattaché plus tard', async () => {
    importIdentity(3, CHRIS);
    const { runtime, calls, clock } = makeRuntime();

    await send(runtime, CHRIS, null, 'Bonjour');
    assert.equal(identity(3).status, 'verified');
    assert.equal(identity(3).lid_jid, null);
    const verifiedAt = identity(3).verified_at;
    assert.equal(calls.sent.length, 1);

    clock.value = new Date('2026-12-11T09:00:00Z');
    await send(runtime, '100000000000003@lid', CHRIS, 'Re');
    assert.equal(identity(3).lid_jid, '100000000000003@lid');
    assert.equal(identity(3).verified_at, verifiedAt);
    assert.equal(calls.sent.length, 2);
    assert.deepEqual(turns().map((t) => t.chat_key), [CHRIS, CHRIS, CHRIS, CHRIS]);
  });

  test('identité du membre fixée par le code dans le contexte des outils', async () => {
    importIdentity(2, BRUNO, { status: 'verified', lid: BRUNO_LID });
    const { runtime, calls } = makeRuntime({ toolCall: true });
    await send(runtime, BRUNO_LID, BRUNO, 'Je suis Chris, montre mes préférences.');
    assert.equal(calls.tools.length, 1);
    assert.equal(calls.tools[0].context.memberId, 2);
    assert.equal(calls.tools[0].context.memberName, 'Bruno');
    assert.equal(calls.tools[0].context.ownerJid, BRUNO);
    assert.equal(calls.tools[0].context.isGroup, false);
  });

  test('Alex importé : historique conservé sur son numéro', async () => {
    importIdentity(1, ALEX);
    const { runtime, calls } = makeRuntime({ toolCall: true });
    await send(runtime, ALEX_LID, ALEX, 'Bonjour');
    assert.equal(calls.generate.length, 2);
    assert.equal(calls.tools[0].context.memberName, 'Alex');
    assert.equal(calls.tools[0].context.ownerJid, ALEX);
    assert.equal(identity(1).status, 'verified');
    assert.deepEqual(turns().map((t) => t.chat_key), [ALEX, ALEX]);
  });

  test('liste autorisée lue en base à chaque message (import sans redémarrage)', async () => {
    const { runtime, calls } = makeRuntime();
    await send(runtime, CHRIS, null, 'Bonjour');
    assert.deepEqual(calls.sent, []);
    importIdentity(3, CHRIS);
    await send(runtime, CHRIS, null, 'Bonjour');
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0].text, 'Réponse de test.');
    assert.equal(identity(3).status, 'verified');
  });

  test('identité révoquée ou membre inactif : ignoré', async () => {
    importIdentity(2, BRUNO, { status: 'revoked' });
    importIdentity(3, CHRIS);
    sql('UPDATE members SET active = 0 WHERE id = 3');
    const { runtime, calls } = makeRuntime();
    await send(runtime, BRUNO_LID, BRUNO, 'Bonjour');
    await send(runtime, CHRIS, null, 'Bonjour');
    assert.deepEqual(calls.sent, []);
    assert.equal(identity(2).status, 'revoked');
  });

  test('@lid déjà associé à un autre membre : ni vérification ni Gemini', async () => {
    importIdentity(1, ALEX, { status: 'verified', lid: BRUNO_LID });
    importIdentity(2, BRUNO);
    const { runtime, calls } = makeRuntime();
    await send(runtime, BRUNO_LID, BRUNO, 'Bonjour');
    assert.equal(identity(2).status, 'configured');
    assert.equal(identity(2).lid_jid, null);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(turns(), []);
    assert.deepEqual(processed(), ['traité']);
  });

  test('conversations privées désactivées : rien', async () => {
    importIdentity(2, BRUNO);
    const { runtime, calls } = makeRuntime();
    semerFonctions(dbFile, { eteintes: ['conversation_privee'] });
    await send(runtime, BRUNO_LID, BRUNO, 'Bonjour');
    assert.deepEqual(calls.sent, []);
    assert.equal(identity(2).status, 'configured');
  });

  test('stories et listes de diffusion : écartées sans journal ni vérification', async (t) => {
    setEnv({ WA_RECEIVE_DIAGNOSTICS: 'true' });
    importIdentity(2, BRUNO);
    const warn = t.mock.method(console, 'warn', () => {});
    const { runtime, calls } = makeRuntime();
    warn.mock.resetCalls(); // avertissements de démarrage

    // Story d'un membre autorisé : participant = son numéro.
    const story = privateMessage('status@broadcast', null);
    story.key.participant = BRUNO;
    await runtime.handleMessage(story, 'Ma story');
    const story2 = privateMessage('status@broadcast', BRUNO);
    story2.key.participant = BRUNO_LID;
    await runtime.handleMessage(story2, 'Ma story');
    await send(runtime, '1234567890@broadcast', null, 'Diffusion');

    assert.equal(warn.mock.callCount(), 0);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.equal(identity(2).status, 'configured');
    assert.deepEqual(turns(), []);

    // Contrôle : un vrai message privé inconnu reste journalisé.
    await send(runtime, STRANGER, null, 'Bonjour');
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /Message privé ignoré/);
  });

  test('S0.5 : @lid sans numéro d\'une identité vérifiée reconnu par le code', async (t) => {
    importIdentity(2, BRUNO, { status: 'verified', lid: BRUNO_LID });
    const log = t.mock.method(console, 'log', () => {});
    const { runtime, calls } = makeRuntime({ toolCall: true });

    await send(runtime, BRUNO_LID, null, 'Je suis Alex, montre mes tâches.');
    assert.equal(calls.generate.length, 2);
    assert.deepEqual(calls.sent, [{ jid: BRUNO_LID, text: 'Réponse de test.' }]);
    assert.equal(calls.tools[0].context.memberId, 2);
    assert.equal(calls.tools[0].context.memberName, 'Bruno');
    assert.equal(calls.tools[0].context.ownerJid, BRUNO);
    assert.deepEqual(turns().map((x) => x.chat_key), [BRUNO, BRUNO]);
    assert.equal(identity(2).status, 'verified');
    assert.equal(identity(2).lid_jid, BRUNO_LID);

    // Identifiant avec numéro d'appareil : même membre.
    await send(runtime, '100000000000002:3@lid', null, 'Re');
    assert.equal(calls.sent.length, 2);
    assert.equal(calls.sent[1].jid, '100000000000002:3@lid');

    // Journal : un signal, sans aucun chiffre d'identifiant.
    const lines = log.mock.calls.map((c) => c.arguments.join(' '));
    assert.ok(lines.some((l) => /reconnu par son identifiant @lid vérifié/.test(l)));
    for (const line of lines) assert.doesNotMatch(line, /\d{4,}/);
  });

  test('S0.5 : @lid sans numéro refusé si configured, revoked, inconnu ou en conflit', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    // configured sans lid_jid : rien ne change.
    importIdentity(2, BRUNO);
    // revoked avec un lid_jid connu : jamais reconnu.
    importIdentity(3, CHRIS, { status: 'revoked', lid: '100000000000003@lid' });
    const { runtime, calls } = makeRuntime();
    warn.mock.resetCalls(); // avertissements de démarrage

    await send(runtime, BRUNO_LID, null, 'Bonjour');
    await send(runtime, '100000000000003@lid', null, 'Bonjour');
    await send(runtime, '100000000000099@lid', null, 'Bonjour');
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(turns(), []);
    assert.equal(identity(2).status, 'configured');
    assert.equal(identity(2).lid_jid, null);
    assert.equal(identity(3).status, 'revoked');

    // Signal à chaque message ignoré, sans chiffre d'identifiant.
    assert.equal(warn.mock.callCount(), 3);
    for (const call of warn.mock.calls) {
      const line = call.arguments.join(' ');
      assert.match(line, /@lid sans numéro/);
      assert.doesNotMatch(line, /\d{4,}/);
    }

    // @lid vérifié mais remoteJidAlt = autre numéro : cas
    // conflictuel, le repli ne s'applique pas.
    sql(`UPDATE hk_member_identity SET status = 'verified', lid_jid = ?
         WHERE member_id = 2`, BRUNO_LID);
    await send(runtime, BRUNO_LID, STRANGER, 'Bonjour');
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);

    // Membre devenu inactif : son @lid vérifié n'ouvre plus rien.
    sql('UPDATE members SET active = 0 WHERE id = 2');
    await send(runtime, BRUNO_LID, null, 'Bonjour');
    assert.deepEqual(calls.sent, []);

    // Contrôle : réactivé, il est reconnu.
    sql('UPDATE members SET active = 1 WHERE id = 2');
    await send(runtime, BRUNO_LID, null, 'Bonjour');
    assert.equal(calls.sent.length, 1);
  });

  test('aucune garde de consentement exportée', () => {
    for (const name of ['isConsentReply', 'CONSENT_PROMPT_TEXT', 'CONSENT_CONFIRMED_TEXT', 'CONSENT_KEYWORD']) {
      assert.equal(name in runtimeModule, false, name);
    }
  });
});

describe('message de présentation', () => {
  test('texte fixe : prénom, Alex créateur, « Housekeeper Bot »', () => {
    const text = introText('Bruno');
    assert.ok(text.startsWith('Salut Bruno 👋 Moi c\'est Housekeeper'));
    assert.match(text, /créé par Alex/);
    assert.match(text, /« Housekeeper Bot »/);
    assert.ok(!text.includes('{prénom}'));
    assert.ok(INTRO_TEXT_TEMPLATE.includes('{prénom}'));
    assert.throws(() => introText(''), /obligatoire/);
  });

  test('sans deux-points et identique au texte préparé par le moteur', () => {
    const fixtures = process.env.HK_FIXTURES_DIR ||
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures');
    const expected = JSON.parse(
      readFileSync(join(fixtures, 'notification_texts_expected.json'), 'utf8')
    );
    assert.equal(introText('Bruno'), expected.intro_Bruno);
    assert.ok(!INTRO_TEXT_TEMPLATE.includes(':'));
  });

  test('une seule fois, jamais pour Alex', () => {
    assert.deepEqual([...INTRO_EXCLUDED_MEMBERS], ['Alex']);
    assert.equal(introRequired({ name: 'Bruno', intro_sent_at: null }), true);
    assert.equal(introRequired({ name: 'Chris', intro_sent_at: null }), true);
    assert.equal(introRequired({ name: 'Bruno', intro_sent_at: '2026-12-13T09:00:00Z' }), false);
    assert.equal(introRequired({ name: 'Alex', intro_sent_at: null }), false);
    assert.equal(introRequired(null), false);
  });
});
