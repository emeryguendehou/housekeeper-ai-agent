// Runtime de l'agent et obligations (étape E2) : outils déclarés seulement si
// variable d'environnement ET interrupteur en base, section de prompt
// conditionnelle, règle « jamais de deux-points », garde de sortie du cahier.
// Aucun réseau : faux Gemini scripté, faux envoi WhatsApp, base temporaire.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, obligationsPromptSection, systemPrompt } from '../src/agentRuntime.js';
import { TOOL_DECLARATIONS } from '../src/householdTools.js';
import { MESSAGE_LIMIT } from '../src/handbook.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';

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

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'false',
  WA_RECEIVE_DIAGNOSTICS: 'false',
  HOUSEKEEPER_DELIVERY_MODE: 'off'
};

let dir;
let dbFile;
let counter = 0;
const saved = {};

function sql(query, ...params) {
  const db = new DatabaseSync(dbFile);
  try {
    return /^\s*select/i.test(query) ? db.prepare(query).all(...params) : db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

function switchTo(name, enabled) {
  const db = new DatabaseSync(dbFile);
  try {
    setSwitch(db, name, enabled);
  } finally {
    db.close();
  }
}

// script : liste de tours Gemini. Un tour = { calls: [{ name, args }] } ou
// { text } (texte, ou fonction de la dernière requête).
function makeRuntime(script) {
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

    const body = JSON.parse(init.body);
    calls.generate.push(body);

    const turn = queue.shift() || { text: 'Réponse par défaut.' };
    const parts = turn.calls
      ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
      : [{ text: typeof turn.text === 'function' ? turn.text(body) : turn.text }];

    return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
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
    key: { remoteJid: ALEX, fromMe: false, id: `OB${counter}` },
    message: { conversation: text }
  }, text);
}

function toolNames(body) {
  return body.tools[0].functionDeclarations.map((d) => d.name);
}

function toolResult(body, name) {
  const parts = body.contents.at(-1).parts;
  return parts.find((p) => p.functionResponse?.name === name)?.functionResponse.response;
}

function lastModelTurn() {
  return sql("SELECT content FROM agent_turns WHERE role = 'model' ORDER BY id DESC LIMIT 1")[0]?.content;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-ob-runtime-'));
  dbFile = join(dir, 'test.sqlite');

  const db = new DatabaseSync(dbFile);
  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
  db.exec(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
    VALUES (1, 'verified', 0, 'x'), (2, 'verified', 0, 'x')`);
  addOperation(db);
  // Amorçage minimal : Alex 2, Bruno 1, Chris 1 aux poubelles, dernier Alex.
  const ins = db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by,
    declared_by, source, operation_key, created_at) VALUES (?, 'bins', 'done', ?, ?, ?, 'seed', 'op-test', 'x')`);
  for (const [day, who] of [['2026-11-30', 'Alex'], ['2026-12-02', 'Bruno'],
    ['2026-12-05', 'Chris'], ['2026-12-08', 'Alex']]) ins.run(`seed:bins:${day}`, day, who, who);
  db.close();

  for (const [key, value] of Object.entries({ ...BASE_ENV, HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true' })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

describe('éteint par défaut : comportement actuel inchangé', () => {
  test('aucun interrupteur : outils et prompt d\'avant', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Bonjour Alex.' }]);
    await ask(runtime);

    assert.deepEqual(toolNames(calls.generate[0]), TOOL_DECLARATIONS.map((t) => t.name));
    assert.equal(calls.generate[0].systemInstruction.parts[0].text, systemPrompt(false));
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Bonjour Alex.' }]);
  });

  test('interrupteurs éteints : outils absents, même demandés par erreur', async () => {
    for (const name of ['bins.tools', 'shutters.tools', 'handbook.read']) switchTo(name, false);

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_household_turns', args: {} }, { name: 'get_handbook_text', args: { topic: 'gestes' } }] },
      { text: 'Je ne peux pas.' }
    ]);
    await ask(runtime, 'c\'est qui les poubelles ?');

    assert.deepEqual(toolNames(calls.generate[0]), TOOL_DECLARATIONS.map((t) => t.name));
    assert.ok(!calls.generate[0].systemInstruction.parts[0].text.includes('TOURS DU FOYER'));
    assert.ok(!calls.generate[0].systemInstruction.parts[0].text.includes('CAHIER DE MÉNAGE'));

    // Même appelés par erreur, les outils refusent : rien ne fuit.
    assert.match(toolResult(calls.generate[1], 'get_household_turns').error, /indisponible/);
    assert.match(toolResult(calls.generate[1], 'get_handbook_text').error, /indisponible/);
    assert.ok(!JSON.stringify(calls.generate[1].contents).includes('Bruno'));
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Je ne peux pas.' }]);
  });

  test('prompt : règle « jamais de deux-points », sans section conditionnelle', () => {
    const prompt = systemPrompt(false);

    assert.match(prompt, /N'utilise jamais de deux-points\./);
    assert.ok(!prompt.includes('si ce n\'est pas nécessaire'));
    assert.ok(!prompt.includes('__'));
    assert.ok(!prompt.includes('\n\n\n'));
    assert.equal(systemPrompt(false, null), prompt);
    assert.equal(systemPrompt(false, { turns: [], handbook: null }), prompt);
    assert.equal(obligationsPromptSection({ turns: [], handbook: [] }), '');
  });
});

describe('interrupteurs allumés', () => {
  test('outils déclarés et section de prompt, seulement pour ce qui est allumé', async () => {
    switchTo('bins.tools', true);

    const first = makeRuntime([{ text: 'Bruno.' }]);
    await ask(first.runtime);
    const names = toolNames(first.calls.generate[0]);
    const prompt = first.calls.generate[0].systemInstruction.parts[0].text;

    // Étape E3 : <obligation>.tools allume aussi déclarer, signaler et annuler.
    assert.deepEqual(names.slice(-4), [
      'get_household_turns', 'declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration'
    ]);
    assert.ok(!names.includes('get_handbook_text'));
    assert.ok(prompt.includes('TOURS DU FOYER'));
    assert.ok(prompt.includes('bins (poubelles)'));
    assert.ok(!prompt.includes('CAHIER DE MÉNAGE'));
    assert.ok(!prompt.includes('shutters'));

    switchTo('handbook.read', true);
    const second = makeRuntime([{ text: 'Voilà.' }]);
    await ask(second.runtime);
    assert.deepEqual(toolNames(second.calls.generate[0]).slice(-5), [
      'get_household_turns', 'get_handbook_text',
      'declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration'
    ]);
    assert.ok(second.calls.generate[0].systemInstruction.parts[0].text.includes('CAHIER DE MÉNAGE'));

    // Éteindre l'interrupteur coupe aussitôt, sans redémarrage.
    switchTo('bins.tools', false);
    switchTo('handbook.read', false);
    const third = makeRuntime([{ text: 'Ok.' }]);
    await ask(third.runtime);
    assert.deepEqual(toolNames(third.calls.generate[0]), TOOL_DECLARATIONS.map((t) => t.name));
  });

  test('« c\'est qui les poubelles ? » : le résultat de l\'outil dit Bruno, le code décide de l\'identité', async () => {
    switchTo('bins.tools', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_household_turns', args: { obligation: 'bins' } }] },
      { text: 'C\'est le tour de Bruno.' }
    ]);

    await ask(runtime, 'c\'est qui les poubelles ?');

    const result = toolResult(calls.generate[1], 'get_household_turns');
    assert.equal(result.demandeur, 'Alex');
    assert.equal(result.obligations[0].prochain, 'Bruno');
    assert.equal(result.obligations[0].retard_du_demandeur, 0);
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'C\'est le tour de Bruno.' }]);
  });

  test('rien n\'est écrit par les outils de consultation', async () => {
    switchTo('bins.tools', true);
    switchTo('handbook.read', true);
    const tables = ['ob_events', 'ob_event_voids', 'ob_switches', 'ob_baselines', 'ob_calendar_overrides',
      'hk_reminder_preferences', 'hk_tool_actions'];
    const count = () => tables.map((t) => sql(`SELECT count(*) AS n FROM ${t}`)[0].n);

    // Le runtime crée ses propres tables au démarrage : on compte après.
    const { runtime } = makeRuntime([
      { calls: [{ name: 'get_household_turns', args: {} }, { name: 'get_handbook_text', args: { topic: 'gestes' } }] },
      { text: 'Fait.' }
    ]);
    const before = count();
    await ask(runtime);

    assert.deepEqual(count(), before);
  });
});

describe('garde de sortie du cahier', () => {
  const TOPIC = 'gestes.salle_de_bain_et_toilettes';

  function citationOf(body) {
    return toolResult(body, 'get_handbook_text').citation;
  }

  test('citation reprise par Gemini : sa réponse est envoyée telle quelle', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_handbook_text', args: { topic: TOPIC } }] },
      { text: (body) => `Voici les gestes.\n\n${citationOf(body)}\n\nBon courage !` }
    ]);

    await ask(runtime, 'rappelle-moi les gestes de la salle de bain');

    assert.equal(calls.sent.length, 1);
    assert.ok(calls.sent[0].text.startsWith('Voici les gestes.'));
    assert.ok(calls.sent[0].text.endsWith('Bon courage !'));
    assert.ok(calls.sent[0].text.includes(citationOf(calls.generate[1])));
    assert.ok(!calls.sent[0].text.includes('Ajout demandé'));
  });

  test('citation reformulée : le texte construit par le code est envoyé à la place', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_handbook_text', args: { topic: TOPIC } }] },
      { text: 'Essuie le lavabo et remets du papier toilette, bref, garde tout propre.' }
    ]);

    await ask(runtime, 'rappelle-moi les gestes de la salle de bain');

    const citation = citationOf(calls.generate[1]);

    assert.deepEqual(calls.sent, [{ jid: ALEX, text: citation }]);
    assert.ok(!citation.includes(':'));
    assert.equal(lastModelTurn(), citation);
    assert.equal(sql('SELECT etat FROM wa_entree')[0].etat, 'traité');
  });

  test('deux-points restés dans la citation, ou coquille corrigée : texte construit', async () => {
    switchTo('handbook.read', true);

    const cases = [
      // Deux-points de la source remis à la place du « — ».
      ['tache.vacuum_deep', (text) => text.replace(
        'Essuyer le boîtier principal — dessus', 'Essuyer le boîtier principal : dessus')],
      // Coquille de la source « corrigée ».
      ['gestes.cuisine_et_vaisselle', (text) => text.replace('Presque', 'presque')]
    ];

    for (const [topic, mutate] of cases) {
      const { runtime, calls } = makeRuntime([
        { calls: [{ name: 'get_handbook_text', args: { topic } }] },
        { text: (body) => mutate(citationOf(body)) }
      ]);

      await ask(runtime, 'les gestes');

      const citation = citationOf(calls.generate[1]);

      assert.notEqual(mutate(citation), citation, topic);
      assert.deepEqual(calls.sent, [{ jid: ALEX, text: citation }], topic);
      assert.ok(!calls.sent[0].text.includes(':'), topic);
    }
  });

  test('plusieurs sujets : tous doivent être repris, sinon tout le texte construit', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([
      { calls: [
        { name: 'get_handbook_text', args: { topic: 'gestes.espaces_communs' } },
        { name: 'get_handbook_text', args: { topic: TOPIC } }
      ] },
      { text: (body) => {
        const parts = body.contents.at(-1).parts.filter((p) => p.functionResponse);
        return parts[0].functionResponse.response.citation; // un seul sujet repris
      } }
    ]);

    await ask(runtime, 'les gestes des espaces communs et de la salle de bain');

    const parts = calls.generate[1].contents.at(-1).parts.map((p) => p.functionResponse.response.citation);
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: parts.join('\n\n') }]);
  });

  test('texte construit trop long : plusieurs messages de 3500 caractères au plus', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([
      { calls: ['gestes', 'tache.bathroom', 'tache.vacuum_deep'].map((topic) => (
        { name: 'get_handbook_text', args: { topic } })) },
      { text: 'Tout est dans le cahier.' }
    ]);

    await ask(runtime, 'donne-moi tout');

    const full = calls.generate[1].contents.at(-1).parts
      .map((p) => p.functionResponse.response.citation).join('\n\n');

    assert.ok(full.length > MESSAGE_LIMIT);
    assert.ok(calls.sent.length >= 2);
    assert.ok(calls.sent.every((m) => m.jid === ALEX && m.text.length <= MESSAGE_LIMIT));
    assert.equal(calls.sent.map((m) => m.text).join('\n'), full);
  });

  test('sujet long : la liste entière part en plusieurs messages à la place de la réponse', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_handbook_text', args: { topic: 'tache.kitchen' } }] },
      { text: 'Voici la liste.' }
    ]);

    await ask(runtime, 'toute la cuisine');

    assert.equal(toolResult(calls.generate[1], 'get_handbook_text').envoi_par_application, true);
    assert.ok(calls.sent.length > 1);
    assert.ok(calls.sent.every((m) => m.jid === ALEX && m.text.length <= 3500));
    assert.match(calls.sent.map((m) => m.text).join('\n'), /Savon et remplissages/);
  });

  test('sans appel de l\'outil : aucune garde, réponse inchangée', async () => {
    switchTo('handbook.read', true);
    const { runtime, calls } = makeRuntime([{ text: 'Salut, ça va ?' }]);

    await ask(runtime, 'salut');
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Salut, ça va ?' }]);
  });
});
