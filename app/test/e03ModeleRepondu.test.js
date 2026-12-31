// E03, T1 : le dernier modèle Gemini qui a répondu passe en premier.
//
// 1. orderModels, fonction pure.
// 2. Le runtime avec un faux Gemini dont chaque modèle répond ou échoue selon
//    un scénario : 503 puis bascule, premier appel suivant sur le bon modèle,
//    retour à l'autre quand le premier est de nouveau le seul à répondre.
//
// Aucun réseau, aucun envoi réel, numéros fictifs, base temporaire.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, orderModels } from '../src/agentRuntime.js';
import { OB_SCHEMA, addOperation, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-26T10:00:00+01:00';
const A = 'gemini-4-hydrogen';
const B = 'gemini-3.8-flash';
const C = 'gemini-3.5-flash-lite';

// ============================================================
// 1. orderModels
// ============================================================

describe('E03 : orderModels', () => {
  const models = [A, B, C];
  const cooling = (entries) => new Map(entries);

  test('sans dernier modèle ni pause : l\'ordre de la liste', () => {
    assert.deepEqual(orderModels(models, { lastGood: null, cooling: cooling([]), nowMs: 1000 }), [A, B, C]);
  });

  test('le dernier modèle qui a répondu passe en premier, une seule fois', () => {
    assert.deepEqual(orderModels(models, { lastGood: B, cooling: cooling([]), nowMs: 1000 }), [B, A, C]);
    assert.deepEqual(orderModels(models, { lastGood: C, cooling: cooling([]), nowMs: 1000 }), [C, A, B]);
    assert.deepEqual(orderModels(models, { lastGood: A, cooling: cooling([]), nowMs: 1000 }), [A, B, C]);
  });

  test('un dernier modèle en pause ne passe pas en premier', () => {
    const result = orderModels(models, { lastGood: B, cooling: cooling([[B, 2000]]), nowMs: 1000 });

    assert.deepEqual(result, [A, C, B]);
  });

  test('les modèles en pause passent en dernier, dans l\'ordre de la liste', () => {
    const result = orderModels(models, {
      lastGood: C, cooling: cooling([[A, 5000], [C, 5000]]), nowMs: 1000
    });

    assert.deepEqual(result, [B, A, C]);
  });

  test('pause finie (fin égale ou avant l\'instant) : le modèle n\'est plus en pause', () => {
    assert.deepEqual(
      orderModels(models, { lastGood: B, cooling: cooling([[B, 1000], [A, 999]]), nowMs: 1000 }),
      [B, A, C]
    );
  });

  test('dernier modèle absent de la liste, ou valeur étrangère : ignoré', () => {
    for (const lastGood of ['gemini-inconnu', 'recovery', 'report', undefined, null, '']) {
      assert.deepEqual(orderModels(models, { lastGood, cooling: cooling([]), nowMs: 1 }), [A, B, C]);
    }
  });

  test('liste vide, options absentes ou sans Map : aucune erreur, aucun doublon', () => {
    assert.deepEqual(orderModels([], { lastGood: A, cooling: cooling([]), nowMs: 1 }), []);
    assert.deepEqual(orderModels(models), [A, B, C]);
    assert.deepEqual(orderModels(models, { lastGood: B }), [B, A, C]);
    assert.deepEqual(orderModels(models, { lastGood: B, cooling: null, nowMs: 5 }), [B, A, C]);

    const all = orderModels(models, { lastGood: B, cooling: cooling([[A, 9], [B, 9], [C, 9]]), nowMs: 1 });

    assert.deepEqual(all, [A, B, C]);
    assert.equal(new Set(all).size, 3);
  });

  test('la liste d\'origine n\'est pas modifiée', () => {
    const original = [A, B, C];

    orderModels(original, { lastGood: C, cooling: cooling([[A, 9]]), nowMs: 1 });
    assert.deepEqual(original, [A, B, C]);
  });
});

// ============================================================
// 2. Le runtime
// ============================================================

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

describe('E03 : le runtime essaie d\'abord le dernier modèle qui a répondu', () => {
  let dir;
  let dbFile;
  let counter = 0;
  let advance = () => {};
  const saved = {};
  const realConsole = {};

  // health[modèle] : 'ok' ou le code HTTP de l'échec ; modifiable en cours de test.
  function makeRuntime(health, { visible = [A, B, C] } = {}) {
    const calls = { models: [], sent: [], listings: 0 };

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        calls.listings += 1;

        return {
          ok: true,
          json: async () => ({
            models: visible.map((name) => ({
              name: `models/${name}`, supportedGenerationMethods: ['generateContent']
            }))
          })
        };
      }

      const model = decodeURIComponent(url.match(/models\/([^:]+):generateContent/)[1]);

      calls.models.push(model);
      JSON.parse(init.body);

      if (health[model] !== 'ok') {
        return { ok: false, status: health[model], json: async () => ({}) };
      }

      return {
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: `Réponse de ${model}.` }] } }]
        })
      };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => { calls.sent.push({ jid, text: content.text }); },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  async function ask(runtime, text = 'Bonjour') {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: `E03M${counter}` },
      message: { conversation: text }
    }, text);
  }

  // Modèles appelés par un seul message.
  async function modelsFor(runtime, calls) {
    const before = calls.models.length;

    await ask(runtime);

    return calls.models.slice(before);
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    advance = (ms) => t.mock.timers.tick(ms);
    dir = await mkdtemp(join(tmpdir(), 'hk-e03m-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (1, 'verified', 0, 'x'), (2, 'verified', 0, 'x')`);
    addOperation(db);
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

  test('premier modèle en 503 : le deuxième répond, la réponse part', async () => {
    const { runtime, calls } = makeRuntime({ [A]: 503, [B]: 'ok', [C]: 'ok' });

    assert.deepEqual(await modelsFor(runtime, calls), [A, B]);
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: `Réponse de ${B}.` }]);
  });

  test('message suivant, pause finie : le premier appel va au modèle qui avait répondu', async () => {
    const health = { [A]: 503, [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    assert.deepEqual(await modelsFor(runtime, calls), [A, B]);

    // Pause de 5 minutes finie : l'ancien ordre aurait essayé A en premier.
    advance(5 * 60 * 1000 + 1);
    health[A] = 503;
    assert.deepEqual(await modelsFor(runtime, calls), [B]);
    assert.deepEqual(await modelsFor(runtime, calls), [B]);
    assert.equal(calls.sent.length, 3);
  });

  test('même sans erreur, le modèle qui a répondu reste le premier', async () => {
    const health = { [A]: 503, [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    await modelsFor(runtime, calls);
    advance(10 * 60 * 1000);
    health[A] = 'ok';

    // A répond de nouveau, mais B est le dernier à avoir répondu : pas d'appel perdu sur A.
    assert.deepEqual(await modelsFor(runtime, calls), [B]);
  });

  test('retour à l\'autre : le modèle en cours tombe en 503, l\'autre prend la suite et devient le premier', async () => {
    const health = { [A]: 503, [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    await modelsFor(runtime, calls); // A échoue, B répond
    advance(10 * 60 * 1000);
    health[A] = 'ok';
    health[B] = 503;

    // B, dernier modèle bon, échoue : l'ordre normal reprend (A, puis C), A répond.
    assert.deepEqual(await modelsFor(runtime, calls), [B, A]);

    // A est maintenant le dernier modèle bon, B est en pause.
    assert.deepEqual(await modelsFor(runtime, calls), [A]);

    // Pause de B finie et B de nouveau sain : A reste le premier.
    advance(10 * 60 * 1000);
    health[B] = 'ok';
    assert.deepEqual(await modelsFor(runtime, calls), [A]);
  });

  test('un modèle en pause passe après les autres, même s\'il était le dernier bon', async () => {
    const health = { [A]: 'ok', [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    assert.deepEqual(await modelsFor(runtime, calls), [A]);

    health[A] = 503;
    assert.deepEqual(await modelsFor(runtime, calls), [A, B]);

    // A est en pause (503 à l'instant) : B passe d'abord et reste le premier ensuite.
    assert.deepEqual(await modelsFor(runtime, calls), [B]);
  });

  test('tous les modèles en panne : aucun envoi, et le dernier bon connu n\'est pas oublié', async () => {
    const health = { [A]: 'ok', [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    await modelsFor(runtime, calls); // A répond
    health[A] = 503;
    health[B] = 503;
    health[C] = 503;

    const failed = calls.sent.length;

    assert.deepEqual(await modelsFor(runtime, calls), [A, B, C]);
    assert.equal(calls.sent.length, failed);

    // Rétablissement : le dernier bon connu (A) est encore sous pause, les autres aussi.
    advance(5 * 60 * 1000 + 1);
    health[A] = 'ok';
    assert.deepEqual(await modelsFor(runtime, calls), [A]);
  });

  test('erreur sans pause (403) : l\'ordre ne change pas pour le modèle bon', async () => {
    const health = { [A]: 403, [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health);

    assert.deepEqual(await modelsFor(runtime, calls), [A, B]);
    // B est le dernier bon : il passe en premier, sans repasser par A.
    assert.deepEqual(await modelsFor(runtime, calls), [B]);
  });

  test('deux modèles seulement : le modèle en pause sert de dernier recours puis devient le premier', async () => {
    const health = { [A]: 503, [B]: 'ok', [C]: 'ok' };
    const { runtime, calls } = makeRuntime(health, { visible: [A, B] });

    await modelsFor(runtime, calls);
    health[B] = 503;
    health[A] = 'ok';

    // B est le dernier bon mais tombe ; A, en pause depuis le premier message, est encore essayé
    // (dernier recours) et répond : la pause est comptée avec l'horloge simulée.
    assert.deepEqual(await modelsFor(runtime, calls), [B, A]);
    assert.deepEqual(await modelsFor(runtime, calls), [A]);
  });
});

test('après une heure de repli, le premier modèle de la liste est essayé de nouveau', async () => {
  const { createChoixModeles, DUREE_REPLI_MS } = await import('../src/noyau/gemini.js');
  let maintenant = Date.parse('2026-12-31T10:00:00Z');
  const choix = createChoixModeles({ fetchImpl: null, key: 'x', clock: () => new Date(maintenant) });
  const liste = ['grand', 'petit'];

  choix.echoue('grand', Object.assign(new Error('muet'), { name: 'AbortError' }));
  choix.reussi('petit');
  maintenant += DUREE_REPLI_MS - 1000;
  choix.reussi('petit');
  assert.equal(choix.ordre(liste)[0], 'petit');

  maintenant += 1000;
  assert.equal(choix.ordre(liste)[0], 'grand');

  choix.reussi('petit');
  assert.equal(choix.ordre(liste)[0], 'petit');
});

