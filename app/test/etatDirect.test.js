// R6 (interrupteur report.direct) : « Fais-moi un état » sans Gemini. Aucun réseau, numéros fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, demandeEtatExacte } from '../src/agentRuntime.js';
import { OB_SCHEMA, addOperation, repliAnciensNoms, setSwitch } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: `${ALEX},${BRUNO}`,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

test('la demande exacte, et elle seule', () => {
  for (const texte of ['Fais-moi un état', 'fais moi un etat.', 'FAIS-MOI UN ÉTAT !', ' Fais-moi un état ? ']) {
    assert.equal(demandeEtatExacte(texte), true, texte);
  }

  for (const texte of ['fais-moi un état stp', 'fais-moi un état des règles', 'tu me fais un état', 'état', '']) {
    assert.equal(demandeEtatExacte(texte), false, texte);
  }
});

describe('R6 dans la conversation', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};
  const realConsole = {};

  function reglerInterrupteur(nom, etat) {
    const db = new DatabaseSync(dbFile);

    try { setSwitch(db, nom, etat); } finally { db.close(); }
  }

  function makeRuntime() {
    const calls = { sent: [], modele: 0, liste: 0 };

    async function fetchImpl(url) {
      if (url.includes('/models?')) {
        calls.liste += 1;

        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }]
          })
        };
      }

      calls.modele += 1;

      return {
        ok: true,
        json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Réponse du modèle.' }] } }] })
      };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        calls.sent.push({ jid, content });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${calls.sent.length}` } };
      },
      isConnected: () => true,
      groupJid: '120363000000000000@g.us',
      botJids: () => [],
      dbFile
    });

    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-30T12:00:00+01:00') });
    dir = await mkdtemp(join(tmpdir(), 'hk-r6-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES (1, 'Alex', '${ALEX}', 1),
      (2, 'Bruno', '${BRUNO}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (1, 'configured', 1, 'x'), (2, 'configured', 1, 'x')`);
    addOperation(db);
    setSwitch(db, 'health.report', true);
    db.close();

    for (const [name, value] of Object.entries(BASE_ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    for (const level of ['log', 'warn', 'error']) {
      realConsole[level] = console[level];
      console[level] = () => {};
    }
  });

  afterEach(async () => {
    for (const [level, real] of Object.entries(realConsole)) console[level] = real;

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  async function ecrire(runtime, jid, text, id) {
    counter += 1;

    await runtime.handleMessage(
      { key: { remoteJid: jid, fromMe: false, id: id ?? `R6-${counter}` }, message: { conversation: text } }, text
    );
  }

  test('éteint : le chemin habituel, par Gemini', async () => {
    const { runtime, calls } = makeRuntime();

    await ecrire(runtime, ALEX, 'Fais-moi un état');
    assert.equal(calls.modele, 1);
    assert.equal(calls.sent.at(-1).content.text, 'Réponse du modèle.');
  });

  test('allumé : le rapport part sans aucun appel à Gemini, une seule fois par message', async () => {
    const { runtime, calls } = makeRuntime();

    reglerInterrupteur('report.direct', true);
    await ecrire(runtime, ALEX, 'Fais-moi un état', 'ETAT1');

    const envois = calls.sent.length;

    assert.ok(envois >= 1);
    assert.equal(calls.modele, 0);
    assert.equal(calls.liste, 0);
    assert.ok(calls.sent.every((s) => s.jid === ALEX && !s.content.text.includes(':')));
    assert.ok(!calls.sent[0].content.text.includes('Réponse du modèle'));

    await ecrire(runtime, ALEX, 'Fais-moi un état', 'ETAT1');
    assert.equal(calls.sent.length, envois);

    await ecrire(runtime, ALEX, 'fais-moi un état stp');
    assert.equal(calls.modele, 1);
  });

  test('un autre membre passe par Gemini, sans rapport', async () => {
    const { runtime, calls } = makeRuntime();

    reglerInterrupteur('report.direct', true);
    await ecrire(runtime, BRUNO, 'Fais-moi un état');
    assert.equal(calls.modele, 1);
    assert.equal(calls.sent.at(-1).content.text, 'Réponse du modèle.');
  });
});
