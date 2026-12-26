// P11, P12, P14 et P15 dans le runtime de l'agent : suivi par message, relevé
// des réglages, tableau de santé et page d'état. Faux Gemini, faux envoi
// WhatsApp, faux service de transcription local, base temporaire. Aucun réseau
// extérieur, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, systemPrompt } from '../src/agentRuntime.js';
import { TOOL_DECLARATIONS } from '../src/householdTools.js';
import { loadVoiceConfig } from '../src/voice.js';
import { AUDITED_ENV, recordRuntimeState } from '../src/auditState.js';
import { safeFields } from '../src/trace.js';
import { healthReport, statusReport } from '../src/systemReport.js';
import { CONFIG_DIR, OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const SECRET = 'phrase secrète que personne ne doit retrouver';
const REPORT = 'get_system_report';

const SCHEMA = `
  CREATE TABLE members (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)));
  CREATE TABLE hk_member_identity (
    member_id INTEGER PRIMARY KEY REFERENCES members(id),
    lid_jid TEXT UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('configured', 'verified', 'revoked')),
    verified_at TEXT, intro_sent_at TEXT,
    private_delivery_enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL);
`;

// Tables du journal d'audit, comme engine/audit_log.py migrate (sans les
// déclencheurs, testés en Python).
const AUDIT_SCHEMA = `
  CREATE TABLE hk_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL,
    name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL,
    ref TEXT, reason TEXT);
  CREATE TABLE hk_audit_state (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
`;

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: `${ALEX},${BRUNO}`,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  WA_RECEIVE_DIAGNOSTICS: 'false',
  HOUSEKEEPER_DELIVERY_MODE: 'off'
};

let dir;
let dbFile;
let counter = 0;
let logs;
const saved = {};
const realConsole = {};

function rows(query, ...params) {
  const db = new DatabaseSync(dbFile);
  try {
    return db.prepare(query).all(...params).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function withDb(work) {
  const db = new DatabaseSync(dbFile);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const switchTo = (name, enabled) => withDb((db) => setSwitch(db, name, enabled));
const allLogs = () => logs.join('\n');
const traceLines = () => logs.filter((line) => line.startsWith('{"log":"housekeeper"'))
  .map((line) => JSON.parse(line));

function makeRuntime(script = [], { voice = null, failAfter = null } = {}) {
  const calls = { generate: [], sent: [] };
  const queue = [...script];

  async function fetchImpl(url, init = {}) {
    if (url.includes('/models?')) {
      return {
        ok: true,
        json: async () => ({
          models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }]
        })
      };
    }

    calls.generate.push(JSON.parse(init.body));

    if (failAfter !== null && calls.generate.length > failAfter) {
      return { ok: false, status: 503, json: async () => ({}) };
    }

    const turn = queue.shift() || { text: 'Réponse par défaut.' };
    const parts = turn.calls
      ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
      : [{ text: turn.text }];

    return {
      ok: true,
      json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts } }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 40, thoughtsTokenCount: 10 }
      })
    };
  }

  const runtime = createAgentRuntime({
    fetchImpl,
    sendMessage: async (jid, content) => { calls.sent.push({ jid, text: content.text }); },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    ...(voice ? { voice } : {})
  });
  repliAnciensNoms(dbFile);

  return { runtime, calls };
}

async function ask(runtime, jid = ALEX, text = SECRET) {
  counter += 1;
  await runtime.handleMessage({
    key: { remoteJid: jid, fromMe: false, id: `L4${counter}` },
    message: { conversation: text }
  }, text);
}

const toolNames = (body) => body.tools[0].functionDeclarations.map((d) => d.name);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-lot4-'));
  dbFile = join(dir, 'test.sqlite');

  withDb((db) => {
    db.exec(SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (1, 'verified', 0, 'x'), (2, 'verified', 0, 'x')`);
    addOperation(db);
  });

  for (const [key, value] of Object.entries(BASE_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }

  logs = [];

  for (const level of ['log', 'warn', 'error']) {
    realConsole[level] = console[level];
    console[level] = (...args) => logs.push(args.join(' '));
  }
});

afterEach(async () => {
  for (const [level, real] of Object.entries(realConsole)) console[level] = real;

  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  await rm(dir, { recursive: true, force: true });
});

describe('P14 et P15 : rapport réservé à Alex', () => {
  test('interrupteur éteint : outils et prompt inchangés', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Bonjour.' }]);
    await ask(runtime);

    assert.deepEqual(toolNames(calls.generate[0]), TOOL_DECLARATIONS.map((t) => t.name));
    assert.equal(calls.generate[0].systemInstruction.parts[0].text, systemPrompt(false));
  });

  test('déclaré pour Alex seulement, prompt inchangé', async () => {
    switchTo('health.report', true);
    const { runtime, calls } = makeRuntime([{ text: 'Bonjour.' }, { text: 'Salut.' }]);

    await ask(runtime, ALEX);
    await ask(runtime, BRUNO);

    assert.equal(toolNames(calls.generate[0]).at(-1), REPORT);
    assert.ok(!toolNames(calls.generate[1]).includes(REPORT));
    assert.equal(calls.generate[0].systemInstruction.parts[0].text, systemPrompt(false));
  });

  test('le texte du code part tel quel, Gemini ne le reçoit pas, rien n\'est gardé', async () => {
    switchTo('health.report', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: REPORT, args: { view: 'sante' } }] },
      { text: 'Voici des chiffres inventés, 99 envois.' }
    ]);

    await ask(runtime);

    assert.equal(calls.sent.length, 1);
    assert.match(calls.sent[0].text, /^Santé du bot, du /);
    assert.ok(!calls.sent[0].text.includes('inventés'));
    assert.ok(!calls.sent[0].text.includes(':'));

    const sentBack = JSON.stringify(calls.generate[1].contents);
    assert.ok(!sentBack.includes('Santé du bot'));

    const turns = rows('SELECT role, content FROM agent_turns ORDER BY id');
    assert.ok(!JSON.stringify(turns).includes('Santé du bot'));
    assert.equal(turns.at(-1).content, '[rapport de l\'application envoyé]');
    assert.ok(!allLogs().includes('Santé du bot'));
  });

  test('appelé par un autre membre : refusé, aucun chiffre', async () => {
    switchTo('health.report', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: REPORT, args: { view: 'etat' } }] },
      { text: 'Je ne peux pas.' }
    ]);

    await ask(runtime, BRUNO);

    assert.deepEqual(calls.sent, [{ jid: BRUNO, text: 'Je ne peux pas.' }]);
    assert.ok(!JSON.stringify(calls.generate[1].contents).includes('État du bot'));
  });

  test('Gemini en panne après l\'outil : le rapport part quand même', async () => {
    switchTo('health.report', true);
    const { runtime, calls } = makeRuntime(
      [{ calls: [{ name: REPORT, args: { view: 'etat' } }] }], { failAfter: 1 }
    );

    await ask(runtime);

    assert.equal(calls.sent.length, 1);
    assert.match(calls.sent[0].text, /^État du bot, /);
  });

  test('paramètres refusés', async () => {
    switchTo('health.report', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: REPORT, args: { view: 'tout', member: 'Bruno' } }] },
      { text: 'Quel tableau ?' }
    ]);

    await ask(runtime);

    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Quel tableau ?' }]);
  });
});

describe('P11 : suivi par message', () => {
  test('interrupteur éteint : ni journal structuré ni ligne en base', async () => {
    const { runtime } = makeRuntime([{ text: 'Bonjour.' }]);
    await ask(runtime);

    assert.equal(traceLines().length, 0);
    assert.equal(rows('SELECT * FROM hk_trace').length, 0);
  });

  test('un identifiant de la réception à la réponse, sans texte ni numéro', async () => {
    switchTo('trace.log', true);
    const { runtime } = makeRuntime([
      { calls: [{ name: 'get_current_datetime', args: {} }] },
      { text: 'Il est tard.' }
    ]);

    await ask(runtime);

    const lines = traceLines();
    assert.deepEqual(lines.map((l) => l.event), [
      'received', 'gemini', 'tool', 'gemini', 'reply', 'done'
    ]);
    assert.equal(new Set(lines.map((l) => l.trace)).size, 1);
    assert.match(lines[0].trace, /^[0-9a-f]{12}$/);

    const row = rows('SELECT * FROM hk_trace')[0];
    assert.equal(row.outcome, 'replied');
    assert.equal(row.channel, 'private');
    assert.equal(row.kind, 'text');
    assert.equal(row.gemini_calls, 2);
    assert.equal(row.gemini_errors, 0);
    assert.equal(row.prompt_tokens, 2000);
    assert.equal(row.output_tokens, 100);
    assert.ok(Number.isInteger(row.reply_ms));

    const dump = JSON.stringify(lines) + JSON.stringify(row);
    assert.ok(!dump.includes('secrète') && !dump.includes('tard'));
    assert.ok(!/33600000|@s\.whatsapp|@g\.us|cle-de-test/.test(allLogs() + dump));
  });

  test('échec Gemini : erreurs comptées, résultat failed', async () => {
    switchTo('trace.log', true);
    const { runtime, calls } = makeRuntime([], { failAfter: 0 });

    await ask(runtime);

    const row = rows('SELECT * FROM hk_trace')[0];
    assert.equal(calls.sent.length, 0);
    assert.equal(row.outcome, 'failed');
    assert.equal(row.reply_ms, null);
    assert.ok(row.gemini_errors >= 1);
    assert.equal(row.gemini_errors, row.gemini_calls);
  });

  test('vocal non compris : compté comme rejeté dans le tableau de santé', async () => {
    switchTo('trace.log', true);
    switchTo('voice.transcribe', true);

    const server = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unclear' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const config = loadVoiceConfig(join(CONFIG_DIR, 'voice.json'));
    const { runtime } = makeRuntime([], {
      voice: {
        download: async () => Buffer.from('OggS-fake-opus'),
        loadConfig: () => ({
          ...config,
          capture: { ...config.capture, enabled: false },
          stt_url: `http://127.0.0.1:${server.address().port}`
        }),
        captureDir: join(dir, 'capture')
      }
    });

    try {
      counter += 1;
      await runtime.handleVoice({
        key: { remoteJid: ALEX, fromMe: false, id: `VL4${counter}` },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { audioMessage: { url: 'https://mmg.whatsapp.net/x', ptt: true, seconds: 5, fileLength: 2000 } }
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }

    const row = rows('SELECT * FROM hk_trace')[0];
    assert.equal(row.kind, 'voice');
    assert.match(row.outcome, /^voice_(unclear|ignored)$/);
    assert.match(
      withDb((db) => healthReport(db, {})),
      /Vocaux, 1 reçu, 1 rejeté \((non compris|service indisponible) 1\)\./
    );
  });

  test('champs filtrés : jamais de texte libre ni de long nombre', () => {
    assert.deepEqual(safeFields({
      outcome: 'replied', name: 'deux mots', model: '33600000001', reason: 'a@g.us',
      ms: 12.3456, text: 'secret', status: 200
    }), { outcome: 'replied', ms: 12.346, status: 200 });
  });
});

describe('P12 : relevé des réglages de l\'agent', () => {
  test('sans la table : rien', () => {
    assert.equal(withDb((db) => recordRuntimeState(db, { env: {} })), 0);
  });

  test('état de départ silencieux, puis chaque changement une seule fois', async () => {
    const configDir = join(dir, 'config');
    await cp(CONFIG_DIR, configDir, { recursive: true });
    withDb((db) => db.exec(AUDIT_SCHEMA));

    const env = { HOUSEKEEPER_DELIVERY_MODE: 'live', OBSERVATION_ENABLED: 'true' };
    const record = () => withDb((db) => recordRuntimeState(db, { env, configDir }));
    const entries = () => rows(
      'SELECT domain, name, before_value, after_value FROM hk_audit_log ORDER BY id'
    );

    assert.equal(record(), 0);
    assert.equal(record(), 0);
    assert.deepEqual(entries(), []);

    env.HOUSEKEEPER_DELIVERY_MODE = 'off';
    env.FORWARDING_ENABLED = 'false';
    await writeFile(
      join(configDir, 'digest.json'),
      readFileSync(join(configDir, 'digest.json'), 'utf8').replace('10:30', '10:45')
    );

    assert.equal(record(), 3);
    assert.equal(record(), 0);
    assert.deepEqual(entries().map((e) => [e.domain, e.name]), [
      ['env', 'HOUSEKEEPER_DELIVERY_MODE'],
      ['env', 'FORWARDING_ENABLED'],
      ['config', 'digest.json']
    ]);
  });

  test('aucune clé, aucun numéro, aucune valeur libre', () => {
    withDb((db) => db.exec(AUDIT_SCHEMA));
    withDb((db) => recordRuntimeState(db, {
      env: {
        GEMINI_AGENT_ENABLED: 'AIzaSECRET', GEMINI_API_KEY: 'AIzaSECRET',
        WHATSAPP_TEST_GROUP_ID: GROUP, HOUSEKEEPER_DELIVERY_MODE: ALEX
      }
    }));

    const dump = JSON.stringify(rows('SELECT * FROM hk_audit_state'));
    assert.ok(!/AIza|33600000|@g\.us|@s\.whatsapp/.test(dump));
    assert.ok(!AUDITED_ENV.some((name) => /KEY|JID|TOKEN|GROUP_ID|SECRET/.test(name)));
  });
});

describe('P15 : page d\'état', () => {
  test('réglages, reste du jour et derniers changements, sans deux-points', () => {
    switchTo('bins.tools', true);
    switchTo('digest.weekly', false);
    withDb((db) => {
      db.exec(AUDIT_SCHEMA);
      db.prepare(`INSERT INTO hk_audit_log
        (happened_at, domain, name, after_value, origin, reason)
        VALUES ('2026-12-13T12:00:00.000Z', 'switch', 'bins.tools', 'allumé', 'x', 'raison secrète')`).run();
    });

    const text = withDb((db) => statusReport(db, {
      now: new Date('2026-12-13T15:45:00+01:00'),
      env: { HOUSEKEEPER_DELIVERY_MODE: 'live', HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true' }
    }));

    realConsole.log(`\n--- page d'état ---\n${text}\n`);

    assert.match(text, /^État du bot, dimanche 13 décembre à 15h45\./);
    assert.match(text, /Envois réels, privé non, groupe oui, pause générale non\./);
    assert.match(text, /Fonctions, \d+ allumées?, \d+ éteintes?\./);
    assert.match(text, /Fonction bilans, éteinte\./);
    assert.match(text, /Le dimanche 13 décembre à 13h00, bins\.tools allumé\./);
    assert.ok(!text.includes(':') && !text.includes('secrète'));
  });
});

describe('bilan de santé, tour d\'aspirateur bloqué (P25)', () => {
  const nudge = (db, day, status, reason) => db.prepare(`
    INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day,
      state_ref, body, created_by, status, status_reason, created_at, updated_at)
    VALUES (?, 'vacuum_regular', 'turn_nudge', 'member', 2, ?, 's', 'Bonjour', 'scheduler', ?, ?, ?, ?)
  `).run(`ob:test:${day}`, day, status, reason, `${day}T18:00:00`, `${day}T18:00:00`);

  test('signalé quand le rappel ne peut pas partir, plus signalé après un envoi', () => {
    const now = new Date('2026-12-14T12:00:00+01:00');
    withDb((db) => nudge(db, '2026-12-12', 'skipped', 'private_delivery_disabled'));
    assert.match(withDb((db) => healthReport(db, { now })), /Tour d'aspirateur bloqué sur Bruno/);
    withDb((db) => nudge(db, '2026-12-13', 'sent', null));
    assert.doesNotMatch(withDb((db) => healthReport(db, { now })), /bloqué sur/);
  });
});
