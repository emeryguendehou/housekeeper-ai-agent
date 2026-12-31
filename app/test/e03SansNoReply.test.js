// E03, T2 et T2b : le mot NO_REPLY ne part jamais, et un refus n'est pas une
// écriture.
//
// 1. isNoReply, cleanAnswer et isRealWrite, fonctions pures.
// 2. Le runtime en privé avec un faux Gemini : NO_REPLY puis texte, deux fois
//    NO_REPLY, variantes, mot collé à du texte, ✅ seul après une déclaration,
//    préférence enregistrée puis NO_REPLY, refus puis NO_REPLY, refus puis
//    panne de Gemini.
// 3. Le runtime dans le groupe : sans et avec adresse directe.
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

import { NOTED_TEXT, cleanAnswer, createAgentRuntime, isNoReply } from '../src/agentRuntime.js';
import { isRealWrite } from '../src/householdTools.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BRUNO_LID = '100000000000002@lid';
const BOT = '33600000099@s.whatsapp.net';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-10T18:00:00+01:00';
const VARIANTS = ['NO_REPLY', 'NO_REPLY.', 'NO_REPLY!', ' NO_REPLY ', 'NO_REPLY...', '\nNO_REPLY\n', 'NO_REPLY . !'];

// ============================================================
// 1. FONCTIONS PURES
// ============================================================

describe('E03 : isNoReply', () => {
  test('le mot seul, avec espaces, points ou points d\'exclamation', () => {
    for (const variant of VARIANTS) assert.equal(isNoReply(variant), true, JSON.stringify(variant));
  });

  test('texte, mot collé à du texte, autre casse, vide : ce n\'est pas un silence', () => {
    for (const text of [
      'Bonjour', 'NO_REPLY Bonjour', 'Bonjour NO_REPLY', 'NO_REPLYS', 'no_reply', 'NO REPLY', '',
      'NO_REPLY, merci', '“NO_REPLY”', null, undefined
    ]) {
      assert.equal(isNoReply(text), false, JSON.stringify(text));
    }
  });
});

describe('E03 : cleanAnswer', () => {
  test('texte sans le mot : inchangé (retouché seulement par trim)', () => {
    assert.equal(cleanAnswer('  Ça va bien.  ', { isGroup: false }), 'Ça va bien.');
    assert.equal(cleanAnswer('Ça va bien.', { isGroup: true, direct: true }), 'Ça va bien.');
    assert.equal(cleanAnswer('Ça va bien.', { isGroup: true, direct: false }), 'Ça va bien.');
    assert.equal(cleanAnswer('', { isGroup: false }), '');
    assert.equal(cleanAnswer(undefined), '');
  });

  test('doubles étoiles converties en gras WhatsApp, le reste inchangé', () => {
    assert.equal(cleanAnswer('- **Chris** : la salle de bain\n- **Alex** (toi) : la cuisine'),
      '- *Chris* : la salle de bain\n- *Alex* (toi) : la cuisine');
    assert.equal(cleanAnswer('**jeudi 31 décembre** et **a**'), '*jeudi 31 décembre* et *a*');

    for (const intact of ['*déjà* en gras', 'numéro ****12 et ****34', '2 ** 3', '* puce\n* puce', '**pas\nfermé**']) {
      assert.equal(cleanAnswer(intact), intact);
    }
  });

  test('toute variante du silence devient exactement NO_REPLY, partout', () => {
    for (const variant of VARIANTS) {
      for (const options of [{ isGroup: false }, { isGroup: true, direct: true }, { isGroup: true, direct: false }]) {
        assert.equal(cleanAnswer(variant, options), 'NO_REPLY', JSON.stringify([variant, options]));
      }
    }
  });

  test('privé : le mot collé à du texte est retiré', () => {
    const options = { isGroup: false };

    assert.equal(cleanAnswer('NO_REPLY Bonjour Alex.', options), 'Bonjour Alex.');
    assert.equal(cleanAnswer('Bonjour Alex. NO_REPLY', options), 'Bonjour Alex.');
    assert.equal(cleanAnswer('Bonjour Alex.NO_REPLY', options), 'Bonjour Alex.');
    assert.equal(cleanAnswer('Bonjour NO_REPLY. Alex', options), 'Bonjour Alex');
    assert.equal(cleanAnswer('Ligne un.\nNO_REPLY\nLigne deux.', options), 'Ligne un.\nLigne deux.');
    assert.equal(cleanAnswer('NO_REPLY NO_REPLY', options), 'NO_REPLY');
  });

  test('groupe avec adresse directe : le mot collé est retiré', () => {
    assert.equal(cleanAnswer('Ça va NO_REPLY', { isGroup: true, direct: true }), 'Ça va');
    assert.equal(cleanAnswer('NO_REPLY. Ça va', { isGroup: true, direct: true }), 'Ça va');
  });

  test('groupe sans adresse directe : le texte collé au mot devient le silence', () => {
    assert.equal(cleanAnswer('Ça va NO_REPLY', { isGroup: true, direct: false }), 'NO_REPLY');
    assert.equal(cleanAnswer('NO_REPLY Ça va', { isGroup: true }), 'NO_REPLY');
  });

  test('aucun texte nettoyé ne contient encore le mot', () => {
    for (const text of ['a NO_REPLY b', 'NO_REPLYNO_REPLY x', 'x NO_REPLY!! y NO_REPLY.']) {
      assert.ok(!cleanAnswer(text, { isGroup: false }).includes('NO_REPLY') || isNoReply(cleanAnswer(text, { isGroup: false })));
    }
  });
});

describe('E03 : isRealWrite', () => {
  test('un refus, une erreur ou un état « non » ne sont pas une écriture', () => {
    for (const result of [
      { done: false, refusal: 'future_day' },
      { done: false },
      { cancelled: false, refusal: 'nothing_to_cancel' },
      { cancelled: false },
      { error: 'Paramètres invalides.' },
      { error: 'x', refusal: 'y' },
      { saved: false, error: 'Écritures de mémoire désactivées.' },
      { refusal: 'unknown_task' },
      null, undefined, 'texte'
    ]) {
      assert.equal(isRealWrite(result), false, JSON.stringify(result));
    }
  });

  test('un succès, même déjà enregistré, est une écriture', () => {
    for (const result of [
      { done: true, prochain: 'Bruno' },
      { done: true, deja_enregistre: true },
      { saved: true, preference_id: 1 },
      { cancelled: true },
      { enregistre: true },
      { demande_envoyee: true },
      { retire: true, id: 3 }
    ]) {
      assert.equal(isRealWrite(result), true, JSON.stringify(result));
    }
  });
});

// ============================================================
// 2 ET 3. LE RUNTIME
// ============================================================

const BASE_ENV = {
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

describe('E03 : le mot NO_REPLY ne part jamais', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};
  const realConsole = {};
  const sock = { user: SOCK_USER };

  function withDb(fn) {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  }

  const sqlAll = (query, ...params) => withDb((handle) => handle.prepare(query).all(...params).map((r) => ({ ...r })));
  const switchTo = (name, enabled) => withDb((handle) => setSwitch(handle, name, enabled));
  const modelTurns = () => sqlAll("SELECT content FROM agent_turns WHERE role = 'model' ORDER BY id").map((r) => r.content);
  const outcomes = () => sqlAll('SELECT outcome, channel FROM hk_trace ORDER BY rowid');

  // script : un tour par appel à Gemini, { text }, { calls: [...] } ou { status } pour un échec.
  // perModel : { modèle: [tours] } pour un scénario par modèle (deux modèles visibles).
  function makeRuntime(script = [], { perModel = null } = {}) {
    const calls = { generate: [], sent: [], models: [] };
    const queue = [...script];
    const queues = perModel
      ? Object.fromEntries(Object.entries(perModel).map(([name, turns]) => [name, [...turns]]))
      : null;
    let sentCounter = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        const names = perModel ? Object.keys(perModel) : ['gemini-3.8-flash'];

        return {
          ok: true,
          json: async () => ({
            models: names.map((name) => ({ name: `models/${name}`, supportedGenerationMethods: ['generateContent'] }))
          })
        };
      }

      const model = decodeURIComponent(url.match(/models\/([^:]+):generateContent/)[1]);

      calls.generate.push(JSON.parse(init.body));
      calls.models.push(model);

      const turn = (queues ? queues[model].shift() : queue.shift()) || { text: 'Réponse par défaut.' };

      if (turn.status) return { ok: false, status: turn.status, json: async () => ({}) };

      const parts = turn.calls
        ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ text: turn.text }];

      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content, options) => {
        sentCounter += 1;
        calls.sent.push({ jid, content, options });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids: () => [sock.user?.id, sock.user?.lid],
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  const textSends = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string');
  const texts = (calls) => textSends(calls).map((s) => s.content.text);
  const reactSends = (calls) => calls.sent.filter((s) => s.content.react);

  async function ask(runtime, text = 'Salut, ça va ?', id) {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: id || `E03N${counter}` },
      message: { conversation: text }
    }, text);
  }

  function groupMessage({ participant = ALEX_LID, alt = ALEX, content, text = 'la poubelle est pleine' } = {}) {
    counter += 1;

    return {
      key: {
        remoteJid: GROUP, fromMe: false, id: `E03G${counter}`, participant, participantAlt: alt
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: content ?? { conversation: text }
    };
  }

  const mention = (text = 'ça va ?') => groupMessage({
    content: {
      extendedTextMessage: {
        text: `@${BOT.split('@')[0]} ${text}`,
        contextInfo: { mentionedJid: [BOT] }
      }
    }
  });

  async function deliver(runtime, message) {
    const spec = message.message;

    await runtime.handleMessage(message, spec.conversation ?? spec.extendedTextMessage?.text);
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    dir = await mkdtemp(join(tmpdir(), 'hk-e03n-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1),
      (3, 'Chris', '33600000003@s.whatsapp.net', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, '${BRUNO_LID}', 'verified', 0, 'x')`);
    addOperation(db);
    setSwitch(db, 'trace.log', true);
    setSwitch(db, 'group.gate', true);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    db.close();

    for (const [name, value] of Object.entries(BASE_ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    saved.HOUSEKEEPER_BOT_JIDS = process.env.HOUSEKEEPER_BOT_JIDS;
    delete process.env.HOUSEKEEPER_BOT_JIDS;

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

  // ----------------------------------------------------------
  // Privé
  // ----------------------------------------------------------

  describe('en privé', () => {
    test('NO_REPLY puis un texte : une relance, le texte part, jamais le mot', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }, { text: 'Ça va bien, merci.' }]);

      await ask(runtime);

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(texts(calls), ['Ça va bien, merci.']);
      assert.deepEqual(modelTurns(), ['Ça va bien, merci.']);
      assert.deepEqual(outcomes(), [{ outcome: 'replied', channel: 'private' }]);

      // La relance montre à Gemini son NO_REPLY et la demande de répondre.
      const last = calls.generate[1].contents.at(-1);
      const before = calls.generate[1].contents.at(-2);

      assert.equal(before.role, 'model');
      assert.equal(before.parts[0].text, 'NO_REPLY');
      assert.match(last.parts[0].text, /sans NO_REPLY/);
    });

    test('deux fois NO_REPLY : silence, une seule relance, rien d\'enregistré comme réponse', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }, { text: 'NO_REPLY' }]);

      await ask(runtime);

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(calls.sent, []);
      assert.deepEqual(modelTurns(), []);
      assert.deepEqual(outcomes(), [{ outcome: 'no_reply', channel: 'private' }]);
      assert.equal(sqlAll("SELECT 1 FROM agent_turns WHERE role = 'user'").length, 1);
    });

    for (const variant of VARIANTS) {
      test(`variante ${JSON.stringify(variant)} deux fois : silence, aucune trace du mot`, async () => {
        const { runtime, calls } = makeRuntime([{ text: variant }, { text: variant }]);

        await ask(runtime);

        assert.deepEqual(calls.sent, []);
        assert.deepEqual(modelTurns(), []);
        assert.ok(!JSON.stringify(sqlAll('SELECT content FROM agent_turns WHERE role = \'model\'')).includes('NO_REPLY'));
        assert.deepEqual(outcomes(), [{ outcome: 'no_reply', channel: 'private' }]);
      });
    }

    test('variante puis texte : la réponse part, le mot n\'est ni envoyé ni gardé', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY.' }, { text: 'Je suis là.' }]);

      await ask(runtime);

      assert.deepEqual(texts(calls), ['Je suis là.']);
      assert.deepEqual(modelTurns(), ['Je suis là.']);
    });

    test('mot collé à du texte : retiré, le texte part sans relance', async () => {
      const { runtime, calls } = makeRuntime([
        { text: 'NO_REPLY Ça va bien.' },
        { text: 'Bonjour Alex. NO_REPLY' },
        { text: 'Oui NO_REPLY.' }
      ]);

      await ask(runtime);
      await ask(runtime, 'Et toi ?');
      await ask(runtime, 'Sûr ?');

      assert.equal(calls.generate.length, 3);
      assert.deepEqual(texts(calls), ['Ça va bien.', 'Bonjour Alex.', 'Oui']);
      assert.ok(!JSON.stringify(calls.sent).includes('NO_REPLY'));
      assert.ok(!JSON.stringify(modelTurns()).includes('NO_REPLY'));
    });

    test('✅ seul après une déclaration : le ✅ part, aucun texte, aucune relance', async () => {
      switchTo('dishwasher.tools', true);
      switchTo('reactions', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
        { text: 'NO_REPLY' }
      ]);

      await ask(runtime, 'j\'ai vidé le lave-vaisselle', 'DONE1');

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(textSends(calls), []);
      assert.deepEqual(reactSends(calls).map((s) => s.content.react.key.id), ['DONE1']);
      assert.deepEqual(modelTurns(), []);
      assert.deepEqual(outcomes(), [{ outcome: 'reacted', channel: 'private' }]);
    });

    test('✅ seul, mot avec un point : même résultat', async () => {
      switchTo('dishwasher.tools', true);
      switchTo('reactions', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
        { text: ' NO_REPLY. ' }
      ]);

      await ask(runtime, 'fait', 'DONE2');

      assert.deepEqual(textSends(calls), []);
      assert.equal(reactSends(calls).length, 1);
    });

    test('déclaration sans ✅ (réactions éteintes) puis NO_REPLY : « C\'est noté. » part', async () => {
      switchTo('dishwasher.tools', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
        { text: 'NO_REPLY' }
      ]);

      await ask(runtime, 'j\'ai vidé le lave-vaisselle');

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(texts(calls), [NOTED_TEXT]);
      assert.equal(sqlAll("SELECT 1 FROM ob_events WHERE source = 'private'").length, 1);
    });

    test('préférence enregistrée puis NO_REPLY : « C\'est noté. », sans relance ni deux-points', async () => {
      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } }] },
        { text: 'NO_REPLY' }
      ]);

      await ask(runtime, 'ne me rappelle plus rien');

      assert.equal(calls.generate.length, 2);
      assert.equal(sqlAll('SELECT 1 FROM hk_reminder_preferences').length, 1);
      assert.deepEqual(texts(calls), ['C\'est noté.']);
      assert.ok(!texts(calls)[0].includes(':'));
      assert.deepEqual(modelTurns(), ['C\'est noté.']);
      assert.deepEqual(outcomes(), [{ outcome: 'replied', channel: 'private' }]);
    });

    test('préférence enregistrée puis texte de Gemini : le texte de Gemini part, pas « C\'est noté. »', async () => {
      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } }] },
        { text: 'Je ne te rappellerai plus rien.' }
      ]);

      await ask(runtime, 'ne me rappelle plus rien');

      assert.deepEqual(texts(calls), ['Je ne te rappellerai plus rien.']);
    });

    test('refus puis NO_REPLY deux fois : silence, jamais « C\'est noté. »', async () => {
      switchTo('dishwasher.tools', true);
      switchTo('reactions', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-20' } }] },
        { text: 'NO_REPLY' },
        { text: 'NO_REPLY' }
      ]);

      await ask(runtime, 'je le ferai bientôt');

      // Le refus n'est pas une écriture : la relance a lieu (3 appels) et le silence reste.
      assert.equal(calls.generate.length, 3);
      assert.deepEqual(calls.sent, []);
      assert.ok(!JSON.stringify(calls.sent).includes('noté'));
      assert.deepEqual(outcomes(), [{ outcome: 'no_reply', channel: 'private' }]);
      assert.equal(sqlAll("SELECT 1 FROM ob_events WHERE source = 'private'").length, 0);
    });

    test('refus puis NO_REPLY puis texte : le texte de la relance part', async () => {
      switchTo('dishwasher.tools', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-20' } }] },
        { text: 'NO_REPLY' },
        { text: 'Cette date est dans le futur, rien n\'a été noté.' }
      ]);

      await ask(runtime, 'je le ferai bientôt');

      assert.equal(calls.generate.length, 3);
      assert.deepEqual(texts(calls), ['Cette date est dans le futur, rien n\'a été noté.']);
    });

    test('refus puis panne de Gemini : jamais « J\'ai enregistré ta demande », le modèle suivant prend la relève', async () => {
      switchTo('dishwasher.tools', true);

      const { runtime, calls } = makeRuntime([], {
        perModel: {
          'gemini-4-hydrogen': [
            { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-20' } }] },
            { status: 503 }
          ],
          'gemini-3.8-flash': [{ text: 'Cette date est dans le futur, rien n\'a été noté.' }]
        }
      });

      await ask(runtime, 'je le ferai bientôt');

      assert.deepEqual(calls.models, ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-3.8-flash']);
      assert.deepEqual(texts(calls), ['Cette date est dans le futur, rien n\'a été noté.']);
      assert.ok(!JSON.stringify(calls.sent).includes('enregistré ta demande'));
    });

    test('refus puis panne de tous les modèles : rien n\'est envoyé comme enregistré', async () => {
      switchTo('dishwasher.tools', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-20' } }] },
        { status: 503 }
      ]);

      await ask(runtime, 'je le ferai bientôt');

      assert.ok(!JSON.stringify(calls.sent).includes('enregistré'));
      assert.equal(sqlAll("SELECT 1 FROM ob_events WHERE source = 'private'").length, 0);
    });

    test('vraie écriture puis panne de Gemini : la réponse de secours part toujours, sans autre modèle', async () => {
      const { runtime, calls } = makeRuntime([], {
        perModel: {
          'gemini-4-hydrogen': [
            { calls: [{ name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } }] },
            { status: 503 }
          ],
          'gemini-3.8-flash': [{ text: 'Ne devrait pas servir.' }]
        }
      });

      await ask(runtime, 'ne me rappelle plus rien');

      assert.deepEqual(calls.models, ['gemini-4-hydrogen', 'gemini-4-hydrogen']);
      assert.equal(texts(calls).length, 1);
      assert.match(texts(calls)[0], /^J’ai enregistré ta demande/);
      assert.equal(sqlAll('SELECT 1 FROM hk_reminder_preferences').length, 1);
    });

    test('texte ordinaire : aucun changement, une seule requête', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'Salut Alex.' }]);

      await ask(runtime);

      assert.equal(calls.generate.length, 1);
      assert.deepEqual(texts(calls), ['Salut Alex.']);
    });
  });

  // ----------------------------------------------------------
  // Groupe
  // ----------------------------------------------------------

  describe('dans le groupe', () => {
    test('sans adresse directe : NO_REPLY et variantes ne partent jamais, aucune relance', async () => {
      const { runtime, calls } = makeRuntime(VARIANTS.map((text) => ({ text })));

      for (const variant of VARIANTS) {
        void variant;
        await deliver(runtime, groupMessage());
      }

      assert.equal(calls.generate.length, VARIANTS.length);
      assert.deepEqual(calls.sent, []);
      assert.deepEqual(modelTurns(), []);
    });

    test('sans adresse directe : texte collé au mot, tout est tu', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'Ça va bien NO_REPLY' }, { text: 'NO_REPLY Ça va bien' }]);

      await deliver(runtime, groupMessage());
      await deliver(runtime, groupMessage());

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(calls.sent, []);
    });

    test('sans adresse directe : un texte sans le mot part comme avant', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'La poubelle est à Bruno.' }]);

      await deliver(runtime, groupMessage());

      assert.deepEqual(texts(calls), ['La poubelle est à Bruno.']);
    });

    test('avec adresse directe : le mot collé est retiré, le texte part cité', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'Ça va bien NO_REPLY' }]);

      await deliver(runtime, mention());

      assert.equal(calls.generate.length, 1);
      assert.deepEqual(texts(calls), ['Ça va bien']);
      assert.ok(calls.sent[0].options?.quoted);
    });

    test('avec adresse directe : NO_REPLY puis texte, une relance et la réponse part', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY.' }, { text: 'Ça va bien.' }]);

      await deliver(runtime, mention());

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(texts(calls), ['Ça va bien.']);
    });

    test('avec adresse directe : deux NO_REPLY, silence', async () => {
      const { runtime, calls } = makeRuntime([{ text: 'NO_REPLY' }, { text: 'NO_REPLY' }]);

      await deliver(runtime, mention());

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(calls.sent, []);
      assert.deepEqual(modelTurns(), []);
    });

    test('vraie écriture sans ✅ puis NO_REPLY : « C\'est noté. » avec adresse directe, silence sans adresse directe', async () => {
      switchTo('dishwasher.tools', true);

      const declaration = { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] };
      const direct = makeRuntime([declaration, { text: 'NO_REPLY' }]);

      await deliver(direct.runtime, mention('j\'ai vidé le lave-vaisselle'));

      assert.equal(direct.calls.generate.length, 2);
      assert.equal(sqlAll("SELECT 1 FROM ob_events WHERE source = 'group'").length, 1);
      assert.deepEqual(texts(direct.calls), [NOTED_TEXT]);
      assert.ok(direct.calls.sent[0].options?.quoted);

      // Même écriture, message du groupe qui ne s'adresse pas à l'agent : silence.
      withDb((handle) => handle.exec("DELETE FROM ob_events WHERE source = 'group'"));

      const passive = makeRuntime([declaration, { text: 'NO_REPLY' }]);

      await deliver(passive.runtime, groupMessage({ text: 'j\'ai vidé le lave-vaisselle' }));

      assert.equal(passive.calls.generate.length, 2);
      assert.equal(sqlAll("SELECT 1 FROM ob_events WHERE source = 'group'").length, 1);
      assert.deepEqual(passive.calls.sent, []);
      assert.deepEqual(outcomes().at(-1), { outcome: 'no_reply', channel: 'group' });
    });

    test('✅ seul dans le groupe après une déclaration : inchangé, le ✅ part sans texte', async () => {
      switchTo('dishwasher.tools', true);
      switchTo('reactions', true);

      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
        { text: 'NO_REPLY' }
      ]);

      await deliver(runtime, mention('j\'ai vidé le lave-vaisselle'));

      assert.equal(calls.generate.length, 2);
      assert.deepEqual(textSends(calls), []);
      assert.equal(reactSends(calls).length, 1);
    });
  });
});
