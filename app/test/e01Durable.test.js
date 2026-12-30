// E01 story 1.1 : agent créé une fois, entrées et sorties durables (wa_entree,
// wa_sortie), interrupteur par fonction (sw_fonctions). Base temporaire, faux
// Gemini, faux WhatsApp, aucun réseau, numéros fictifs.
//
// Toutes les anciennes variables d'interrupteur sont mises à « false » : la
// base seule décide.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import { chargerFonctions, deduire } from '../src/fonctions.js';
import { healthReport, statusReport } from '../src/systemReport.js';
import { withDoneButtons } from '../src/doneButtons.js';
import { executeHouseholdTool, obligationFeatures } from '../src/householdTools.js';
import { SendRateError } from '../src/sendLimiter.js';
import { createWaSortie, TransportIndisponibleError, DELAI_MS } from '../src/waSortie.js';
import { createWhatsAppSession } from '../src/whatsappSession.js';
import { FONCTIONS_NEUVES, OB_SCHEMA, addOperation, semerFonctions } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'fonctions_cases.json'), 'utf8')).cases;

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const SATURDAY_NIGHT = '2026-12-19T23:55:00+01:00';
const SUNDAY = '2026-12-20T00:10:00+01:00';
const BATH = 'cleaning:2026-12-13:bathroom';

const ENV = {
  GEMINI_AGENT_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_ENABLED: 'false',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  HOUSEKEEPER_GROUP_GATE_MODE: 'off',
  HOUSEKEEPER_MEMORY_WRITES: 'false',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

const seconds = (iso) => Math.floor(Date.parse(iso) / 1000);

async function until(condition) {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.ok(condition(), 'attente dépassée');
}

const settle = async () => {
  for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe('E01 : agent durable et interrupteurs par fonction', () => {
  let dir;
  let dbFile;
  let now;
  const saved = {};
  let counter = 0;

  function withDb(fn) {
    const db = new DatabaseSync(dbFile);
    try { return fn(db); } finally { db.close(); }
  }

  const query = (sql, ...args) =>
    withDb((db) => db.prepare(sql).all(...args).map((r) => ({ ...r })));
  const inputs = () => query('SELECT message_id, etat FROM wa_entree ORDER BY rowid');
  const outputs = () => query('SELECT cle, etat, contenu_json FROM wa_sortie ORDER BY rowid');
  const at = (iso) => { now = new Date(iso); };
  const later = (minutes) => { now = new Date(now.getTime() + minutes * 60_000); };

  function makeRuntime(script = [], { eteintes = [], voice = null } = {}) {
    const calls = { generate: [], sent: [] };
    const state = { connected: true, offline: false, sendError: null, dropAfterGemini: false };
    const queue = [...script];

    const runtime = createAgentRuntime({
      fetchImpl: async (url, init = {}) => {
        if (state.offline) {
          throw new TypeError('fetch failed', { cause: new Error('réseau') });
        }

        if (url.includes('/models?')) {
          return { ok: true, json: async () => ({ models: [{
            name: 'models/gemini-3.8-flash',
            supportedGenerationMethods: ['generateContent'] }] }) };
        }

        calls.generate.push(JSON.parse(init.body));
        const turn = queue.shift() || { text: 'Réponse.' };
        const parts = turn.calls
          ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
          : [{ text: turn.text }];

        if (state.dropAfterGemini) {
          state.connected = false;
          runtime.coupure();
        }

        return { ok: true, json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
      },
      sendMessage: async (jid, content, options) => {
        if (state.sendError) throw state.sendError;
        calls.sent.push({ jid, content, options });
        return { key: { id: `BOT${calls.sent.length}` } };
      },
      isConnected: () => state.connected,
      groupJid: GROUP,
      groupParticipants: async () => [{ id: ALEX }, { id: BRUNO }],
      dbFile,
      clock: () => now,
      voice
    });
    semerFonctions(dbFile, { eteintes });

    const cut = () => { state.connected = false; runtime.coupure(); };
    const back = async () => {
      state.connected = true;
      state.offline = false;
      await runtime.reconnexion();
      await settle();
    };

    return { runtime, calls, state, cut, back };
  }

  function message(text, { jid = ALEX, participant, ts = now.toISOString(), id } = {}) {
    counter += 1;

    return {
      key: {
        remoteJid: jid, fromMe: false, id: id || `M${counter}`,
        ...(participant ? { participant } : {})
      },
      messageTimestamp: ts === null ? undefined : seconds(ts),
      message: { conversation: text }
    };
  }

  const send = (runtime, m, type = 'notify') =>
    runtime.handleMessage(m, m.message.conversation, { type });
  const group = (text, extra = {}) =>
    message(text, { jid: GROUP, participant: BRUNO, ...extra });
  const texts = (calls) =>
    calls.sent.filter((s) => s.content.text).map((s) => [s.jid, s.content.text]);

  beforeEach(async (t) => {
    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
    dir = await mkdtemp(join(tmpdir(), 'hk-e01-'));
    dbFile = join(dir, 'test.sqlite');
    at('2026-12-19T12:00:00+01:00');

    withDb((db) => {
      db.exec(PRODUCTION_SCHEMA);
      db.exec(OB_SCHEMA);
      db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
        (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
      db.exec(`INSERT INTO hk_member_identity (member_id, status, updated_at) VALUES
        (1, 'configured', 'x'), (2, 'configured', 'x')`);
      db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
        created_at, updated_at) VALUES (?, 'bathroom', 'Alex', '2026-12-19T12:00:00+01:00',
        'pending', 1, 'x', 'x')`).run(BATH);
      addOperation(db);
    });

    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  afterEach(async () => {
    for (const name of Object.keys(ENV)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('coupure de 3 minutes : message du groupe remis en « append », une seule réponse', async () => {
    const { runtime, calls, cut, back } = makeRuntime();

    cut();
    later(3);
    const m = group('la poubelle est pleine', { ts: '2026-12-19T12:01:00+01:00' });
    await back();
    await send(runtime, m, 'append');
    await send(runtime, m, 'notify');

    assert.deepEqual(texts(calls), [[GROUP, 'Réponse.']]);
    assert.equal(calls.sent[0].options.quoted.key.id, m.key.id);
    assert.deepEqual(inputs().map((r) => r.etat), ['traité']);
  });

  test('doublon : le même message en « notify » puis « append », un seul traitement', async () => {
    const { runtime, calls } = makeRuntime();
    const m = message('Bonjour');

    await Promise.all([send(runtime, m, 'notify'), send(runtime, m, 'append')]);
    await send(runtime, m, 'append');

    assert.equal(calls.generate.length, 1);
    assert.equal(calls.sent.length, 1);
    assert.equal(inputs().length, 1);
  });

  test('historique privé antérieur au démarrage, remis en « append » : ignoré', async () => {
    const { runtime, calls } = makeRuntime();

    await send(runtime, message('vieux', { ts: '2026-12-19T11:00:00+01:00' }), 'append');

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(inputs(), []);
  });

  test('traitement interrompu par la coupure : repris une fois à la reconnexion', async () => {
    const { runtime, calls, state, cut, back } = makeRuntime();

    // Gemini injoignable alors que WhatsApp n'a pas encore vu la coupure.
    state.offline = true;
    await send(runtime, message('Bonjour'));
    assert.equal(calls.sent.length, 0);
    assert.deepEqual(inputs().map((r) => r.etat), ['écarté']);

    later(1);
    cut();
    later(3);
    await back();
    await until(() => inputs()[0].etat === 'traité');

    assert.deepEqual(texts(calls), [[ALEX, 'Réponse.']]);
    await back();
    assert.equal(calls.sent.length, 1);
  });

  test('message reçu connexion fermée : attend la reconnexion', async () => {
    const { runtime, calls, state, back } = makeRuntime();

    state.connected = false;
    await send(runtime, message('Bonjour'));
    assert.deepEqual(inputs().map((r) => r.etat), ['reçu']);
    assert.equal(calls.generate.length, 0);

    await back();
    await until(() => inputs()[0].etat === 'traité');
    assert.equal(calls.sent.length, 1);
  });

  test('vocal reçu pendant une coupure : téléchargé et traité à la reconnexion', async () => {
    let downloads = 0;
    const { runtime, calls, state, back } = makeRuntime([], {
      voice: {
        download: async () => { downloads += 1; return Buffer.from('OggS'); },
        client: { transcribe: async () => ({ ok: true, text: 'Bonjour', confidence: null }) }
      }
    });
    const audio = message('');

    audio.message = { audioMessage: { ptt: true, seconds: 3, mimetype: 'audio/ogg' } };
    state.connected = false;
    await runtime.handleVoice(audio, { type: 'notify' });
    assert.equal(downloads, 0);

    await back();
    await until(() => inputs()[0].etat === 'traité');
    assert.equal(downloads, 1);
    assert.equal(calls.sent.length, 1);
  });

  test('connexion perdue pendant la réponse de Gemini : envoyée à la reconnexion', async () => {
    const { runtime, calls, state, back } = makeRuntime();

    state.dropAfterGemini = true;
    await send(runtime, message('Bonjour'));
    assert.equal(calls.sent.length, 0);
    assert.deepEqual(outputs().map((r) => r.etat), ['prévu']);

    state.dropAfterGemini = false;
    later(10);
    await back();

    assert.deepEqual(texts(calls), [[ALEX, 'Réponse.']]);
    assert.deepEqual(outputs().map((r) => [r.etat, r.contenu_json]), [['envoyé', null]]);
  });

  test('15 minutes : réponse en attente 10 min envoyée, 20 min expirée et gardée', async () => {
    const sent = [];
    let connected = false;
    makeRuntime(); // tables
    const db = new DatabaseSync(dbFile);
    const queue = createWaSortie({
      db,
      sendMessage: async (jid, content) => { sent.push(content.text); return { key: { id: 'X' } }; },
      isConnected: () => connected,
      clock: () => now
    });

    await queue.envoyer({ cle: 'a', chat: ALEX, content: { text: 'a' } });
    later(10);
    connected = true;
    await queue.reprendre();
    connected = false;
    await queue.envoyer({ cle: 'b', chat: ALEX, content: { text: 'b' } });
    later(20);
    connected = true;
    const result = await queue.reprendre();
    db.close();

    assert.equal(DELAI_MS, 15 * 60 * 1000);
    assert.deepEqual(sent, ['a']);
    assert.deepEqual(result, { envoyes: 0, expires: 1, ambigus: 0 });
    assert.deepEqual(outputs().map((r) => [r.cle, r.etat, r.contenu_json]),
      [['a', 'envoyé', null], ['b', 'expiré', null]]);
  });

  test('envoi douteux : ambigu, jamais renvoyé, visible dans le bilan de santé', async () => {
    const { runtime, calls, state, back, cut } = makeRuntime();

    state.sendError = new Error('coupé pendant l\'envoi');
    await send(runtime, message('Bonjour'));
    assert.deepEqual(outputs().map((r) => [r.etat, r.contenu_json]), [['ambigu', null]]);

    state.sendError = null;
    cut();
    await back();
    assert.equal(calls.sent.length, 0);
    assert.match(withDb((db) => healthReport(db, { now })),
      /Messages reçus traités, 1, 0 échec, 1 réponse non confirmée\./);
  });

  test('plafond de rythme : rien n\'est parti, « expiré » et jamais « ambigu »', async () => {
    const { runtime, calls, state, back } = makeRuntime();

    state.sendError = new SendRateError();
    await send(runtime, message('Bonjour'));
    assert.deepEqual(outputs().map((r) => [r.etat, r.contenu_json]), [['expiré', null]]);

    // Même refus pendant la reprise après coupure.
    state.sendError = null;
    state.connected = false;
    const db = new DatabaseSync(dbFile);
    let connected = false;
    const queue = createWaSortie({
      db,
      sendMessage: async () => { throw new SendRateError(); },
      isConnected: () => connected,
      clock: () => now
    });

    await queue.envoyer({ cle: 'r', chat: ALEX, content: { text: 'r' } });
    connected = true;
    const result = await queue.reprendre();
    db.close();

    assert.deepEqual(result, { envoyes: 0, expires: 1, ambigus: 0 });
    assert.deepEqual(outputs().map((r) => r.etat), ['expiré', 'expiré']);

    state.connected = true;
    await back();
    assert.equal(calls.sent.length, 0);
  });

  test('aucune connexion au moment d\'écrire : la réponse reste prévue', async () => {
    const { runtime, calls, state, back } = makeRuntime();

    state.sendError = new TransportIndisponibleError();
    await send(runtime, message('Bonjour'));
    assert.deepEqual(outputs().map((r) => r.etat), ['prévu']);

    state.sendError = null;
    await back();
    assert.equal(calls.sent.length, 1);
  });

  test('redémarrage : sortie « en cours » ambiguë, entrée « en cours » écartée', () => {
    makeRuntime();
    withDb((db) => {
      db.exec(`INSERT INTO wa_sortie (cle, chat, contenu_json, cree_le, etat)
        VALUES ('k', 'c', '{}', '${now.toISOString()}', 'en cours')`);
      db.exec(`INSERT INTO wa_entree (message_id, chat, recu_le, etat)
        VALUES ('m', 'c', '${now.toISOString()}', 'en cours')`);
      db.exec('DROP TABLE sw_fonctions');
    });
    makeRuntime();

    assert.deepEqual(outputs().map((r) => [r.etat, r.contenu_json]), [['ambigu', null]]);
    assert.deepEqual(inputs().map((r) => r.etat), ['écarté']);
  });

  test('cinq coupures : aucune minuterie ni agent en plus', async (t) => {
    const { cut, back } = makeRuntime();
    const interval = t.mock.method(globalThis, 'setInterval');

    for (let i = 0; i < 5; i += 1) {
      cut();
      await back();
    }

    assert.equal(interval.mock.callCount(), 0);

    const source = readFileSync(join(here, '..', 'src', 'index.js'), 'utf8');
    assert.equal(source.match(/createAgentRuntime\(\{/g).length, 1);
    assert.equal(source.match(/createProductionOutboxSender\(\{/g).length, 1);
    assert.doesNotMatch(
      source.slice(source.indexOf('async function creerSocket'), source.indexOf('function onMessages')),
      /createAgentRuntime|createProductionOutboxSender|setInterval/
    );
  });

  test('conversation éteinte pendant la coupure : le message en attente n\'est pas repris', async () => {
    const { runtime, calls, state, back } = makeRuntime();

    state.connected = false;
    await send(runtime, message('Bonjour'));
    semerFonctions(dbFile, { eteintes: ['conversation_privee'] });
    await back();

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(inputs().map((r) => r.etat), ['écarté']);
  });

  const declare = { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] };
  const completed = () => query('SELECT status, completed_at FROM tm_tasks WHERE id = ?', BATH)[0];

  test('date : « c\'est fait » envoyé samedi 23 h 55, traité dimanche, daté de samedi', async () => {
    at(SUNDAY);
    const { runtime } = makeRuntime([declare, { text: 'Noté.' }]);

    await send(runtime, message('j\'ai fait la salle de bain', { ts: SATURDAY_NIGHT }));

    assert.equal(completed().status, 'completed');
    assert.match(completed().completed_at, /^2026-12-19T23:55/);
  });

  test('date : horodatage futur ou absent, heure courante', async () => {
    at(SUNDAY);
    const { runtime } = makeRuntime([declare, { text: 'Noté.' }]);

    await send(runtime, message('j\'ai fait la salle de bain',
      { ts: '2026-12-25T10:00:00+01:00' }));

    assert.match(completed().completed_at, /^2026-12-20T00:10/);
  });

  test('date : réaction ✅ envoyée samedi 23 h 55, traitée dimanche', async () => {
    at(SUNDAY);
    withDb((db) => db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id,
      cycle_sunday, delivery_day, task_ids, fingerprint, body, preference_applies, status,
      message_id, created_at, updated_at) VALUES ('prod:test:N1', 'cleaning_reminder', 'member',
      1, '2026-12-13', '2026-12-14', ?, 'f', 'corps', 1, 'sent', 'N1', 'x', 'x')`)
      .run(JSON.stringify([BATH])));
    const { runtime } = makeRuntime();

    await runtime.handleReaction({
      key: { remoteJid: ALEX, fromMe: false, id: 'R1' },
      messageTimestamp: seconds(SATURDAY_NIGHT),
      message: { reactionMessage: { key: { remoteJid: ALEX, id: 'N1', fromMe: true }, text: '✅' } }
    }, { type: 'notify' });

    assert.match(completed().completed_at, /^2026-12-19T23:55/);
  });

  test('fonction « declarations » éteinte : outil non proposé et refusé', async () => {
    at(SUNDAY);
    const { runtime, calls } = makeRuntime([declare, { text: 'Impossible.' }],
      { eteintes: ['declarations'] });

    await send(runtime, message('j\'ai fait la salle de bain'));

    const offered = calls.generate[0].tools[0].functionDeclarations.map((d) => d.name);
    assert.ok(!offered.includes('declare_my_cleaning_task_done'));
    assert.equal(completed().status, 'pending');
  });

  const reminder = () => withDb((db) => db.prepare(`INSERT INTO nm_delivery (delivery_key,
    kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint, body,
    preference_applies, status, message_id, created_at, updated_at)
    VALUES ('prod:test:N1', 'cleaning_reminder', 'member', 1, '2026-12-13', '2026-12-14', ?,
    'f', 'corps', 1, 'sent', 'N1', 'x', 'x')`).run(JSON.stringify([BATH])));

  test('fonction « declarations » éteinte : ni ✅ ni bouton ne note rien', async () => {
    reminder();
    const { runtime } = makeRuntime([], { eteintes: ['declarations'] });
    const envelope = { remoteJid: ALEX, fromMe: false };

    await runtime.handleReaction({
      key: { ...envelope, id: 'R1' },
      messageTimestamp: seconds(now.toISOString()),
      message: { reactionMessage: { key: { remoteJid: ALEX, id: 'N1', fromMe: true }, text: '✅' } }
    }, { type: 'notify' });
    await runtime.handleButton({
      key: { ...envelope, id: 'T1' },
      messageTimestamp: seconds(now.toISOString()),
      message: { templateButtonReplyMessage: {
        selectedId: 'hk:done:bathroom', contextInfo: { stanzaId: 'N1' } } }
    }, { type: 'notify' });

    assert.equal(completed().status, 'pending');
    assert.deepEqual(query('SELECT * FROM hk_reaction_declarations'), []);
    assert.deepEqual(inputs().map((r) => r.etat), ['traité', 'traité']);
    assert.deepEqual(query('SELECT DISTINCT chat FROM wa_entree'), [{ chat: '' }]);

    const content = { text: 'corps' };
    const row = { audience: 'member', member_id: 1, kind: 'cleaning_reminder',
      task_ids: JSON.stringify([BATH]) };
    withDb((db) => assert.equal(withDoneButtons(db, row, 'nm_delivery', content, { now }), content));
  });

  test('fonction « declarations » éteinte : tours et « fait pour un autre » fermés', async () => {
    const turn = { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] };
    const { runtime, calls } = makeRuntime([turn, { text: 'Impossible.' }],
      { eteintes: ['declarations'] });

    await send(runtime, message('j\'ai vidé le lave-vaisselle'));

    const offered = calls.generate[0].tools[0].functionDeclarations.map((d) => d.name);
    for (const name of ['declare_turn_done', 'declare_my_cleaning_task_done',
      'attest_cleaning_task_done', 'declare_cleaning_done_for_other']) {
      assert.ok(!offered.includes(name), name);
    }
    assert.deepEqual(query("SELECT * FROM ob_events WHERE action = 'done' AND source != 'seed'"), []);

    withDb((db) => {
      const context = { memberId: 1, memberName: 'Alex', writeEnabled: true, messageKey: 'k', now };
      for (const [name, args] of [
        ['declare_turn_done', { obligation: 'dishwasher' }],
        ['declare_cleaning_done_for_other', { member: 'Bruno', task_code: 'bathroom' }]
      ]) {
        assert.match(executeHouseholdTool(db, name, args, context).error, /pas disponible/, name);
      }
      assert.equal(obligationFeatures(db).agreements?.replacement, undefined);
      assert.deepEqual(obligationFeatures(db).write?.declare ?? [], []);
    });
  });

  test('get_current_datetime : le jour du message, pas celui du traitement', async () => {
    at(SUNDAY);
    const { runtime, calls } = makeRuntime(
      [{ calls: [{ name: 'get_current_datetime' }] }, { text: 'Noté.' }]);

    await send(runtime, message('quel jour ?', { ts: SATURDAY_NIGHT }));

    const sent = JSON.stringify(calls.generate[1].contents);
    assert.ok(sent.includes('"date_iso":"2026-12-19"'), 'jour du message');
    assert.ok(sent.includes('"heure_actuelle":"23h55"'), 'heure du message');
  });

  test('conversation privée ou de groupe éteinte : silence', async () => {
    const { runtime, calls } = makeRuntime([],
      { eteintes: ['conversation_privee', 'conversation_groupe'] });

    await send(runtime, message('Bonjour'));
    await send(runtime, group('la poubelle est pleine'));

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(inputs(), []);
  });

  test('état : chaque fonction « allumée » ou « éteinte », absente de la base : éteinte', () => {
    makeRuntime([], { eteintes: ['volets'] });
    withDb((db) => db.exec("DELETE FROM sw_fonctions WHERE nom = 'bilans'"));

    const text = withDb((db) => statusReport(db, { now, env: {} }));
    const list = chargerFonctions();

    // E02 stories 2.6 et 2.7 : « regroupement » et « aspirateur_jour_meme » restent éteintes tant qu'on ne les allume
    // pas ; la liste ajoute « vacances », ici allumée comme les autres par makeRuntime. Les fonctions de l'agent
    // proactif, une fois dans la liste, sont éteintes elles aussi.
    const attendues = ['volets', 'bilans', 'regroupement', 'aspirateur_jour_meme', ...FONCTIONS_NEUVES];
    const eteintes = list.filter(({ nom }) => attendues.includes(nom)).length;

    assert.ok(text.includes(`Fonctions, ${list.length - eteintes} allumées, ${eteintes} éteintes.`));
    for (const { nom, libelle } of list) {
      const position = attendues.includes(nom) ? 'éteinte' : 'allumée';
      assert.ok(text.includes(`Fonction ${libelle}, ${position}.`), nom);
    }
    assert.ok(!text.includes(':'));
  });
});

describe('E01 : parité Node et Python des interrupteurs', () => {
  const list = chargerFonctions();

  for (const { name, eteintes, absentes, anciens_eteints: expected } of CASES) {
    test(name, () => {
      const on = Object.fromEntries(list
        .filter(({ nom }) => !absentes.includes(nom))
        .map(({ nom }) => [nom, !eteintes.includes(nom)]));
      const off = Object.entries(deduire(list, on))
        .filter(([, value]) => !value)
        .map(([key]) => key);

      assert.deepEqual(off.sort(), expected);
    });
  }
});

describe('E01 : session WhatsApp', () => {
  function harness({ failures = [] } = {}) {
    const sockets = [];
    const timers = [];
    const events = { open: 0, close: [], messages: 0 };
    let attempts = 0;

    const session = createWhatsAppSession({
      creerSocket: async () => {
        attempts += 1;
        if (failures.includes(attempts)) throw new Error('réseau');

        const handlers = {};
        const socket = {
          ev: { on: (name, handler) => { handlers[name] = handler; } },
          emit: (name, value) => handlers[name](value)
        };
        const connection = { socket, send: async () => ({ via: sockets.indexOf(socket) }) };

        sockets.push(socket);

        return connection;
      },
      codeDeconnecte: 401,
      onOpen: () => { events.open += 1; },
      onClose: (code) => { events.close.push(code); },
      onMessages: () => { events.messages += 1; },
      setTimer: (callback, ms) => { timers.push({ callback, ms }); return timers.length; },
      delai: (n) => n * 1000,
      logger: { log: () => {}, error: () => {} }
    });

    const socket = () => sockets.at(-1);
    const open = () => socket().emit('connection.update', { connection: 'open' });
    const close = (statusCode, target = socket()) => target.emit('connection.update', {
      connection: 'close', lastDisconnect: { error: { output: { statusCode } } }
    });

    return { session, sockets, timers, events, socket, open, close };
  }

  test('cinq coupures : une minuterie à la fois, anciennes connexions ignorées', async () => {
    const { session, sockets, timers, events, open, close, socket } = harness();

    await session.demarrer();

    for (let i = 0; i < 5; i += 1) {
      open();
      assert.equal(session.ouvert(), true);
      const old = socket();

      close(428);
      close(428, old); // fermeture répétée de l'ancienne connexion
      assert.equal(session.ouvert(), false);
      assert.throws(() => session.envoyer('j', {}), TransportIndisponibleError);
      assert.equal(timers.length, i + 1);

      timers[i].callback();
      await settle();
      old.emit('messages.upsert', { type: 'notify', messages: [] });
    }

    open();
    assert.equal(sockets.length, 6);
    assert.equal(events.open, 6);
    assert.equal(events.messages, 0);
    assert.deepEqual(timers.map((t) => t.ms), [1000, 1000, 1000, 1000, 1000]);
    assert.deepEqual(await session.envoyer('j', {}), { via: 5 });
  });

  test('connexion impossible : une nouvelle minuterie, délai croissant', async () => {
    const { session, timers, open, close } = harness({ failures: [2] });

    await session.demarrer();
    open();
    close(428);
    timers[0].callback();
    await settle();

    assert.deepEqual(timers.map((t) => t.ms), [1000, 2000]);
  });

  test('appareil déconnecté : session arrêtée, aucune boucle', async () => {
    const { session, timers, events, open, close } = harness();

    await session.demarrer();
    open();
    close(401);
    await session.demarrer();

    assert.equal(session.arretee(), true);
    assert.equal(session.ouvert(), false);
    assert.equal(session.socket(), null);
    assert.equal(timers.length, 0);
    assert.deepEqual(events.close, [401]);

    // index.js garde alors le processus en vie (pas de relance par Docker).
    const source = readFileSync(join(here, '..', 'src', 'index.js'), 'utf8');
    assert.match(source, /statusCode === DisconnectReason\.loggedOut\) \{\s*setInterval\(/);
  });
});
