// Réaction ✅ et son retrait (étape E3) : reactionSender seul, puis le runtime
// de l'agent avec faux Gemini et faux envoi WhatsApp. Aucun réseau.
// Éteint par défaut : tant que l'interrupteur « reactions » n'est pas allumé,
// le comportement d'avant est inchangé.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, obligationsPromptSection, systemPrompt } from '../src/agentRuntime.js';
import { TOOL_DECLARATIONS, obligationFeatures } from '../src/householdTools.js';
import { sourceRef } from '../src/completionFlow.js';
import {
  createReactionSender,
  deliveryPaused,
  reactionsEnabled,
  targetKey
} from '../src/reactionSender.js';
import { OB_SCHEMA, addOperation, makeObligationsDb, setSwitch } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-10T18:00:00+01:00';
const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;

function openDelivery(db) {
  db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
    ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
}

function reactionRows(db) {
  return db.prepare('SELECT * FROM hk_reactions ORDER BY rowid').all().map((r) => ({ ...r }));
}

describe('reactionSender', () => {
  let db;
  let sent;
  let fail;
  let connected;
  let sender;

  const key = { remoteJid: ALEX, fromMe: false, id: 'ABC1' };
  const ref = sourceRef(`${ALEX}:ABC1`);

  beforeEach(() => {
    db = makeObligationsDb();
    db.exec(PRODUCTION_SCHEMA.match(/CREATE TABLE hk_settings[\s\S]*?\);/)[0]);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
    sent = [];
    fail = false;
    connected = true;
    sender = createReactionSender({
      db,
      sendMessage: async (jid, content) => {
        if (fail) throw new Error('boom');
        sent.push({ jid, content });
      },
      isConnected: () => connected,
      clock: () => new Date(NOW)
    });
  });

  afterEach(() => {
    db.close();

    if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
    else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;
  });

  const react = (extra = {}) => sender.react({
    chatKind: 'private', chatJid: ALEX, messageKey: key, sourceRef: ref,
    covers: ['ob:done:dishwasher:abc'], ...extra
  });

  test('éteint par défaut : rien n\'est envoyé, rien n\'est écrit', async () => {
    openDelivery(db);
    assert.equal(reactionsEnabled(db), false);
    assert.deepEqual(await react(), { status: 'off' });
    assert.deepEqual(await sender.remove({ covers: ['ob:done:dishwasher:abc'] }), { status: 'off', results: [] });
    assert.deepEqual(sent, []);
    assert.deepEqual(reactionRows(db), []);

    // Variable d'environnement fausse : fermé même avec l'interrupteur allumé.
    setSwitch(db, 'reactions', true);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.equal(reactionsEnabled(db), false);
    assert.deepEqual(await react(), { status: 'off' });
  });

  test('delivery_paused (fermé par défaut) bloque la réaction mais l\'enregistrement reste', async () => {
    setSwitch(db, 'reactions', true);
    assert.equal(deliveryPaused(db), true);

    assert.deepEqual(await react(), { status: 'skipped', reason: 'delivery_paused' });
    assert.deepEqual(sent, []);
    const [row] = reactionRows(db);
    assert.equal(row.status, 'skipped');
    assert.equal(row.status_reason, 'delivery_paused');
    assert.equal(row.reaction_key, `react:${ref}`);

    // Même avec une valeur étrangère : toujours fermé.
    db.prepare("INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'peut-être')").run();
    assert.equal(deliveryPaused(db), true);
  });

  test('réaction envoyée tout de suite, clé recopiée telle que reçue, une seule fois', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);

    const lidKey = { remoteJid: GROUP, fromMe: false, id: 'ABC1', participant: '99900000001@lid',
      participantAlt: '33600000001@s.whatsapp.net' };
    const first = await sender.react({
      chatKind: 'group', chatJid: GROUP, messageKey: lidKey, sourceRef: ref, covers: ['c1']
    });

    assert.deepEqual(first, { status: 'sent' });
    assert.deepEqual(sent, [{
      jid: GROUP,
      content: { react: { text: '✅', key: {
        remoteJid: GROUP, id: 'ABC1', participant: '99900000001@lid', fromMe: false
      } } }
    }]);
    assert.ok(!JSON.stringify(sent).includes('participantAlt'));
    assert.deepEqual(targetKey(key), { remoteJid: ALEX, id: 'ABC1' });

    // Idempotent : le même message ne réagit jamais deux fois.
    const replay = await sender.react({
      chatKind: 'group', chatJid: GROUP, messageKey: lidKey, sourceRef: ref, covers: ['c1']
    });
    assert.equal(replay.status, 'sent');
    assert.equal(replay.replay, true);
    assert.equal(sent.length, 1);
    assert.equal(reactionRows(db).length, 1);
    assert.equal(reactionRows(db)[0].emoji, '✅');
  });

  test('exception à l\'envoi : ambiguous, jamais de renvoi', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);
    fail = true;

    assert.deepEqual(await react(), { status: 'ambiguous', reason: 'send_error' });
    fail = false;
    assert.equal((await react()).status, 'ambiguous');
    assert.deepEqual(sent, []);
    assert.equal(reactionRows(db).length, 1);
  });

  test('réservation avant envoi : un envoi interrompu laisse « reserved », sans second envoi', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);
    let during = null;
    const spy = createReactionSender({
      db,
      sendMessage: async () => { during = reactionRows(db).map((r) => r.status); },
      clock: () => new Date(NOW)
    });

    await spy.react({ chatKind: 'private', chatJid: ALEX, messageKey: key, sourceRef: ref, covers: [] });
    assert.deepEqual(during, ['reserved']);
    assert.equal(reactionRows(db)[0].status, 'sent');
  });

  test('déconnecté : ignoré, enregistré, rien d\'envoyé', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);
    connected = false;

    assert.deepEqual(await react(), { status: 'skipped', reason: 'disconnected' });
    assert.deepEqual(sent, []);
  });

  test('paramètres invalides : refus propre', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);

    assert.equal((await react({ sourceRef: null })).status, 'invalid');
    assert.equal((await react({ messageKey: {} })).status, 'invalid');
    assert.deepEqual(sent, []);
  });

  test('retrait : le ✅ est retiré par un emoji vide, une seule fois, sur le bon message', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);
    await react();
    await sender.react({
      chatKind: 'private', chatJid: ALEX, messageKey: { remoteJid: ALEX, fromMe: false, id: 'ZZZ' },
      sourceRef: sourceRef(`${ALEX}:ZZZ`), covers: ['ob:done:bins:other']
    });
    sent.length = 0;

    const removal = await sender.remove({ covers: ['ob:done:dishwasher:abc'] });
    assert.equal(removal.status, 'done');
    assert.equal(removal.results.length, 1);
    assert.deepEqual(sent, [{
      jid: ALEX,
      content: { react: { text: '', key: { remoteJid: ALEX, id: 'ABC1', fromMe: false } } }
    }]);

    const rows = reactionRows(db);
    assert.deepEqual(rows.map((r) => [r.reaction_key.split(':')[0], r.emoji, r.status]),
      [['react', '✅', 'sent'], ['react', '✅', 'sent'], ['unreact', '', 'sent']]);

    // Deuxième retrait : rien de plus.
    const again = await sender.remove({ covers: ['ob:done:dishwasher:abc'] });
    assert.equal(again.results[0].replay, true);
    assert.equal(sent.length, 1);

    // Couverture inconnue : rien.
    assert.deepEqual(await sender.remove({ covers: ['inconnue'] }), { status: 'nothing', results: [] });
  });

  test('pas de retrait pour un ✅ qui n\'a jamais été envoyé', async () => {
    setSwitch(db, 'reactions', true);
    await react(); // delivery_paused : skipped
    openDelivery(db);

    assert.deepEqual(await sender.remove({ covers: ['ob:done:dishwasher:abc'] }), { status: 'nothing', results: [] });
    assert.deepEqual(sent, []);
  });

  test('base sans la table hk_reactions : fermé sans erreur', async () => {
    setSwitch(db, 'reactions', true);
    openDelivery(db);
    db.exec('DROP TABLE hk_reactions');

    assert.equal(reactionsEnabled(db), false);
    assert.deepEqual(await react(), { status: 'off' });
  });
});

// ============================================================
// RUNTIME
// ============================================================

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  WA_RECEIVE_DIAGNOSTICS: 'false',
  HOUSEKEEPER_DELIVERY_MODE: 'off'
};

describe('runtime de l\'agent', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};

  function withDb(fn) {
    const handle = new DatabaseSync(dbFile);
    try { return fn(handle); } finally { handle.close(); }
  }

  const switchTo = (name, enabled) => withDb((handle) => setSwitch(handle, name, enabled));
  const rows = () => withDb(reactionRows);
  const events = () => withDb((handle) => handle.prepare(
    "SELECT event_key, obligation, action, performed_by FROM ob_events WHERE source = 'private' ORDER BY id"
  ).all().map((r) => ({ ...r })));
  const voids = () => withDb((handle) => handle.prepare('SELECT * FROM ob_event_voids').all().length);

  function makeRuntime(script) {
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
      sendMessage: async (jid, content) => { calls.sent.push({ jid, content }); },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile
    });

    return { runtime, calls };
  }

  async function ask(runtime, text, id) {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: id || `RX${counter}` },
      message: { conversation: text }
    }, text);
  }

  const reactSends = (calls) => calls.sent.filter((s) => s.content.react);
  const textSends = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string');

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    dir = await mkdtemp(join(tmpdir(), 'hk-react-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);
    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1),
      (3, 'Chris', '33600000003@s.whatsapp.net', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (1, 'verified', 0, 'x'), (2, 'verified', 0, 'x')`);
    addOperation(db);

    for (const [code, name] of Object.entries({ kitchen: 'Bruno', bathroom: 'Alex' })) {
      db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
        created_at, updated_at) VALUES (?, ?, ?, '2026-12-12T12:00:00+01:00', 'pending', 1, 'x', 'x')`)
        .run(`cleaning:2026-12-06:${code}`, code, name);
    }

    db.close();

    for (const [name, value] of Object.entries({ ...BASE_ENV, HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true' })) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('parcours : « j\'ai vidé le lave-vaisselle » donne un ✅ sans texte, « annule » le retire', async () => {
    switchTo('dishwasher.tools', true);
    switchTo('reactions', true);
    withDb(openDelivery);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'NO_REPLY' },
      { calls: [{ name: 'cancel_done_declaration', args: { subject: 'dishwasher' } }] },
      { text: 'NO_REPLY' }
    ]);

    await ask(runtime, 'j\'ai vidé le lave-vaisselle', 'MSGA');

    // Le prochain est devenu Bruno (résultat de l'outil renvoyé à Gemini).
    const result = calls.generate[1].contents.at(-1).parts[0].functionResponse.response;
    assert.equal(result.done, true);
    assert.equal(result.prochain, 'Bruno');
    assert.ok(!JSON.stringify(result).includes('_covers'));

    assert.deepEqual(textSends(calls), []);
    assert.deepEqual(reactSends(calls).map((s) => s.content.react), [
      { text: '✅', key: { remoteJid: ALEX, id: 'MSGA', fromMe: false } }
    ]);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].status, 'sent');
    assert.equal(rows()[0].chat_kind, 'private');
    assert.equal(rows()[0].reaction_key, `react:${sourceRef(`${ALEX}:MSGA`)}`);

    await ask(runtime, 'annule', 'MSGB');

    const cancel = calls.generate[3].contents.at(-1).parts[0].functionResponse.response;
    assert.equal(cancel.cancelled, true);
    assert.equal(cancel.prochain, 'Alex');
    assert.equal(voids(), 1);
    assert.deepEqual(textSends(calls), []);
    assert.deepEqual(reactSends(calls).map((s) => s.content.react), [
      { text: '✅', key: { remoteJid: ALEX, id: 'MSGA', fromMe: false } },
      { text: '', key: { remoteJid: ALEX, id: 'MSGA', fromMe: false } }
    ]);
    assert.deepEqual(rows().map((r) => [r.emoji, r.status]), [['✅', 'sent'], ['', 'sent']]);
  });

  test('interrupteur « reactions » éteint : aucune réaction, le texte de Gemini part comme avant', async () => {
    switchTo('dishwasher.tools', true);
    withDb(openDelivery);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'C\'est noté, le prochain est Bruno.' }
    ]);

    await ask(runtime, 'j\'ai vidé le lave-vaisselle');

    assert.deepEqual(reactSends(calls), []);
    assert.deepEqual(rows(), []);
    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['C\'est noté, le prochain est Bruno.']);
    assert.equal(events().length, 1);
    assert.ok(!calls.generate[0].systemInstruction.parts[0].text.includes('RÉACTION'));
  });

  test('réactions allumées : texte utile conservé avec le ✅, NO_REPLY supprimé seul', async () => {
    switchTo('dishwasher.tools', true);
    switchTo('reactions', true);
    withDb(openDelivery);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'C\'est noté. Attention, Bruno avait déjà fait le sien hier.' }
    ]);

    await ask(runtime, 'fait');

    assert.equal(reactSends(calls).length, 1);
    assert.deepEqual(textSends(calls).map((s) => s.content.text),
      ['C\'est noté. Attention, Bruno avait déjà fait le sien hier.']);
    // ✅ avant le texte.
    assert.ok(calls.sent[0].content.react);
  });

  test('refus (jour dans le futur) : pas de ✅, le texte part', async () => {
    switchTo('dishwasher.tools', true);
    switchTo('reactions', true);
    withDb(openDelivery);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher', day: '2026-12-20' } }] },
      { text: 'NO_REPLY' }
    ]);

    await ask(runtime, 'je le ferai bientôt');

    assert.deepEqual(reactSends(calls), []);
    assert.deepEqual(events(), []);
    // Réponse non vide envoyée comme avant (privé : NO_REPLY n'est pas filtré ici).
    assert.equal(textSends(calls).length, 1);
  });

  test('delivery_paused : déclaration enregistrée, aucun ✅ envoyé, journal « skipped »', async () => {
    switchTo('dishwasher.tools', true);
    switchTo('reactions', true);
    withDb((handle) => handle.prepare(`INSERT INTO hk_settings (name, value)
      VALUES ('delivery_paused', 'true')
      ON CONFLICT(name) DO UPDATE SET value = 'true'`).run());

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'NO_REPLY' }
    ]);

    await ask(runtime, 'fait');

    assert.equal(events().length, 1);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(rows().map((r) => [r.status, r.status_reason]), [['skipped', 'delivery_paused']]);
  });

  test('message rejoué : un seul ✅', async () => {
    switchTo('dishwasher.tools', true);
    switchTo('reactions', true);
    withDb(openDelivery);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_turn_done', args: { obligation: 'dishwasher' } }] },
      { text: 'NO_REPLY' }
    ]);

    await ask(runtime, 'fait', 'DUP1');
    await ask(runtime, 'fait', 'DUP1');

    assert.equal(reactSends(calls).length, 1);
    assert.equal(events().length, 1);
  });

  test('grand ménage « c\'est fait » : inchangé, réactions éteintes ; ✅ seulement une fois allumées', async () => {
    switchTo('dishwasher.tools', true);
    withDb(openDelivery);

    const off = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] },
      { text: 'C\'est noté pour la salle de bain.' }
    ]);

    await ask(off.runtime, 'j\'ai fait la salle de bain');

    assert.deepEqual(reactSends(off.calls), []);
    assert.deepEqual(rows(), []);
    assert.deepEqual(textSends(off.calls).map((s) => s.content.text), ['C\'est noté pour la salle de bain.']);
    assert.equal(withDb((handle) => handle.prepare(
      "SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-06:bathroom'").get().status), 'completed');

    // Réactions allumées : même flux pour le grand ménage, ✅ sur le message.
    switchTo('reactions', true);
    withDb((handle) => handle.prepare(
      "UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE task_code = 'bathroom'").run());
    withDb((handle) => handle.prepare("DELETE FROM tm_events").run());
    const on = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] },
      { text: 'NO_REPLY' }
    ]);

    await ask(on.runtime, 'fait la salle de bain', 'CL1');
    assert.deepEqual(reactSends(on.calls).map((s) => s.content.react.key.id), ['CL1']);
    assert.deepEqual(textSends(on.calls), []);
  });

  test('prompt : sections E3 seulement pour ce qui est allumé, identique à avant sinon', async () => {
    const base = systemPrompt(false);

    assert.equal(systemPrompt(false, { turns: [], handbook: null }), base);

    const withDb2 = (names) => {
      for (const name of names) switchTo(name, true);
      return withDb((handle) => obligationFeatures(handle));
    };

    const none = await (async () => {
      const { runtime, calls } = makeRuntime([{ text: 'Bonjour.' }]);
      await ask(runtime, 'bonjour');
      return calls.generate[0];
    })();
    assert.equal(none.systemInstruction.parts[0].text, base);
    assert.deepEqual(none.tools[0].functionDeclarations.map((d) => d.name),
      TOOL_DECLARATIONS.map((t) => t.name));

    const declareOnly = obligationsPromptSection(withDb2(['bins.tools']));
    assert.ok(declareOnly.includes('DÉCLARATIONS DES OBLIGATIONS'));
    assert.ok(declareOnly.includes('ANNULATION'));
    assert.ok(!declareOnly.includes('RÉACTION'));
    assert.ok(!declareOnly.includes('__'));

    const withReactions = obligationsPromptSection(withDb2(['reactions']));
    assert.ok(withReactions.includes('RÉACTION ✅'));
    assert.ok(withReactions.includes('NO_REPLY'));
    assert.ok(!systemPrompt(false, withDb((handle) => obligationFeatures(handle))).includes('\n\n\n'));
  });
});
