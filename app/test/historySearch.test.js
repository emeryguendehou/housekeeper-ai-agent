// Outil search_history (phase 6b, étape E18) : recherche dans l'historique avec
// élargissement progressif (30 jours, 90 jours, un an, tout), portée fixée par
// le code (privé : ses propres échanges et le groupe ; groupe : le groupe),
// interrupteur memory.search, liste blanche du groupe.
//
// 1. searchHistory sur un faux historique (base en mémoire).
// 2. executeHouseholdTool : interrupteur, portée, arguments hostiles.
// 3. Parcours de bout en bout par le runtime, faux Gemini, faux WhatsApp.
//
// Aucun réseau, aucun envoi réel, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import {
  SEARCH_EXCERPT_CHARS,
  SEARCH_MAX_RESULTS,
  SEARCH_PERIODS,
  normalizeForSearch,
  searchHistory,
  searchTokens
} from '../src/conversationMemory.js';
import { GROUP_TOOL_NAMES } from '../src/groupGate.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import { FIXTURES, OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BRUNO_LID = '100000000000002@lid';
const BOT_LID = '100000000000099@lid';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const GROUP = '120363000000000000@g.us';
const NOW_ISO = '2026-12-10T20:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const DAY = 24 * 60 * 60 * 1000;

function makeDb() {
  const db = new DatabaseSync(':memory:');

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);

  return db;
}

let refCounter = 0;

function addLog(db, { scope = 'private', owner = null, author = null, text, daysAgo, at }) {
  refCounter += 1;

  db.prepare(`INSERT INTO hk_conversation_log
    (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(scope, owner, author, `s${refCounter}`, text, normalizeForSearch(text),
      new Date(at ?? NOW - daysAgo * DAY).toISOString());
}

// Faux historique sur plus d'un an. Chaque phrase porte un mot unique.
function seedHistory(db) {
  addLog(db, { scope: 'group', author: 3, daysAgo: 20, text: 'Le plombier est passé pour le robinet de la cuisine' });
  addLog(db, { owner: 1, author: 1, daysAgo: 45, text: 'Le code du cadenas du garage est 4821' });
  addLog(db, { owner: 2, author: 2, daysAgo: 100, text: 'SECRET_BRUNO cadeau anniversaire pour Alex' });
  addLog(db, { scope: 'group', author: 1, daysAgo: 200, text: 'Le contrat assurance habitation est renouvelé en janvier' });
  addLog(db, { scope: 'group', author: 2, daysAgo: 400, text: 'Ancien bail signé chez le notaire' });
  addLog(db, { owner: 1, author: null, daysAgo: 3, text: 'Je note la fuite de la chaudière' });
}

const search = (db, patch) => searchHistory(db, { nowMs: NOW, isGroup: false, memberId: 1, ...patch });

// ============================================================
// 1. ÉLARGISSEMENT PROGRESSIF
// ============================================================

describe('E18 : élargissement progressif sur un faux historique', () => {
  let db;

  beforeEach(() => {
    db = makeDb();
    seedHistory(db);
  });

  afterEach(() => db.close());

  test('sans période : le code élargit tout seul et s\'arrête à la première fenêtre qui répond', () => {
    const plumber = search(db, { query: 'plombier' });

    assert.equal(plumber.trouve, true);
    assert.equal(plumber.periode, '30_jours');
    assert.equal(plumber.periode_suivante, '90_jours');
    assert.equal(plumber.resultats.length, 1);
    assert.equal(plumber.resultats[0].lieu, 'groupe');
    assert.equal(plumber.resultats[0].auteur, 'Chris');
    assert.match(plumber.resultats[0].extrait, /robinet/);

    const lock = search(db, { query: 'cadenas' });

    assert.equal(lock.periode, '90_jours');
    assert.equal(lock.periode_suivante, '1_an');
    assert.equal(lock.resultats[0].lieu, 'cette conversation');
    assert.equal(lock.resultats[0].auteur, 'Alex');

    const insurance = search(db, { query: 'assurance' });

    assert.equal(insurance.periode, '1_an');
    assert.equal(insurance.periode_suivante, 'tout');
    assert.equal(insurance.resultats[0].lieu, 'groupe');

    const lease = search(db, { query: 'notaire' });

    assert.equal(lease.periode, 'tout');
    assert.equal(lease.periode_suivante, null);
    assert.match(lease.fenetre, /^jusqu'au /);
  });

  test('rien trouvé : toutes les fenêtres sont fouillées, le résultat le dit', () => {
    const none = search(db, { query: 'trampoline' });

    assert.equal(none.trouve, false);
    assert.deepEqual(none.periodes_fouillees, SEARCH_PERIODS);
    assert.equal(none.periode_suivante, null);
    assert.equal(none.message, 'Rien trouvé dans tout l\'historique conservé.');
  });

  test('avec une période : cette fenêtre seulement, et la suivante est proposée', () => {
    const narrow = search(db, { query: 'assurance', period: '30_jours' });

    assert.equal(narrow.trouve, false);
    assert.deepEqual(narrow.periodes_fouillees, ['30_jours']);
    assert.equal(narrow.periode_suivante, '90_jours');
    assert.equal(narrow.message, 'Rien trouvé dans cette fenêtre.');

    // Fenêtres disjointes : la période demandée ne ramène pas les plus récentes.
    assert.equal(search(db, { query: 'plombier', period: '90_jours' }).trouve, false);
    assert.equal(search(db, { query: 'assurance', period: '1_an' }).trouve, true);
    assert.equal(search(db, { query: 'notaire', period: 'tout' }).trouve, true);
  });

  test('le plus récent d\'abord, 15 extraits au plus, chaque extrait de 300 caractères au plus', () => {
    for (let i = 0; i < 30; i += 1) {
      addLog(db, {
        scope: 'group', author: 1, daysAgo: 10 + i * 0.1,
        text: `fiche${i} ${'mot '.repeat(10)}vaisselle ${'texte '.repeat(120)}`
      });
    }

    const result = search(db, { query: 'vaisselle' });

    assert.equal(SEARCH_MAX_RESULTS, 15);
    assert.equal(result.resultats.length, 15);
    assert.ok(result.resultats.every((r) => r.extrait.length <= SEARCH_EXCERPT_CHARS));
    // Les plus récents d'abord (fiche0 est le plus récent), dates décroissantes.
    assert.match(result.resultats[0].extrait, /fiche0/);

    const stamps = result.resultats.map((r) => r.date);

    assert.deepEqual(stamps, [...stamps].sort().reverse());
  });

  test('tous les mots d\'abord, au moins un mot si rien ne répond ; accents et tirets ignorés', () => {
    addLog(db, { scope: 'group', author: 1, daysAgo: 5, text: 'La poubelle verte est sortie' });
    addLog(db, { scope: 'group', author: 2, daysAgo: 6, text: 'La poubelle jaune aussi' });
    addLog(db, { scope: 'group', author: 3, daysAgo: 7, text: 'Le lave-vaisselle est vidé' });

    const strict = search(db, { query: 'poubelle verte' });

    assert.equal(strict.correspondance, 'tous_les_mots');
    assert.equal(strict.resultats.length, 1);

    const loose = search(db, { query: 'poubelle bleue' });

    assert.equal(loose.correspondance, 'au_moins_un_mot');
    assert.equal(loose.resultats.length, 2);

    assert.equal(search(db, { query: 'LAVE VAISSELLE vidé' }).resultats.length, 1);
    assert.equal(search(db, { query: 'chaudière' }).resultats.length, 1);
    assert.equal(search(db, { query: 'chaudiere' }).resultats.length, 1);
  });

  test('mots vides ignorés', () => {
    assert.deepEqual(searchTokens('Qui a parlé de la chaudière ?'), ['parle', 'chaudiere']);
    assert.deepEqual(searchTokens('le la de'), ['le', 'la', 'de']);
    assert.deepEqual(searchTokens('???'), []);
  });

  test('ce que le contexte de 7 jours fournit déjà n\'est pas rechargé (floorMs)', () => {
    // « chaudière » date de 3 jours : déjà dans le contexte de 7 jours.
    assert.equal(search(db, { query: 'chaudière' }).trouve, true);
    assert.equal(search(db, { query: 'chaudière', floorMs: NOW - 7 * DAY }).trouve, false);

    // Contexte tronqué : tout ce qui est plus récent que le plus ancien échange fourni est exclu.
    assert.equal(search(db, { query: 'plombier', floorMs: NOW - 25 * DAY }).trouve, false);
    assert.equal(search(db, { query: 'plombier', floorMs: NOW - 15 * DAY }).trouve, true);
  });

  test('arguments invalides : refus, jamais d\'exception', () => {
    for (const patch of [
      { query: '' }, { query: '   ' }, { query: 42 }, { query: undefined }, { query: 'x'.repeat(201) },
      { query: 'robinet', period: '7_jours' }, { query: 'robinet', period: 3 }, { query: '???' }
    ]) {
      assert.deepEqual(search(db, patch), { error: 'Paramètres invalides.' }, JSON.stringify(patch).slice(0, 60));
    }

    assert.deepEqual(search(db, { query: 'robinet', memberId: null }),
      { error: 'Recherche indisponible dans cette conversation.' });
  });
});

// ============================================================
// 2. PORTÉE FIXÉE PAR LE CODE (confidentialité)
// ============================================================

describe('E18 : portée fixée par le code, jamais par Gemini', () => {
  let db;

  beforeEach(() => {
    db = makeDb();
    seedHistory(db);
  });

  afterEach(() => db.close());

  test('privé : ses propres échanges et le groupe, jamais la conversation privée d\'un autre', () => {
    // Bruno retrouve son propre secret.
    const own = search(db, { memberId: 2, query: 'SECRET_BRUNO cadeau' });

    assert.equal(own.trouve, true);
    assert.equal(own.resultats[0].lieu, 'cette conversation');

    // Alex ne voit jamais la conversation privée de Bruno, quelle que soit la fenêtre.
    for (const period of [undefined, ...SEARCH_PERIODS]) {
      const result = search(db, { memberId: 1, query: 'SECRET_BRUNO cadeau anniversaire', period });

      assert.equal(JSON.stringify(result).includes('SECRET_BRUNO'), false, String(period));
    }

    // Bruno ne voit jamais celle d'Alex.
    for (const period of [undefined, ...SEARCH_PERIODS]) {
      const result = search(db, { memberId: 2, query: 'cadenas garage', period });

      assert.equal(JSON.stringify(result).includes('cadenas'), false, String(period));
      assert.equal(JSON.stringify(result).includes('chaudière'), false, String(period));
    }

    // Le groupe est lisible par les deux.
    assert.equal(search(db, { memberId: 1, query: 'assurance' }).trouve, true);
    assert.equal(search(db, { memberId: 2, query: 'assurance' }).trouve, true);
    // Un colocataire qui n'a aucun échange privé ne voit que le groupe.
    assert.equal(search(db, { memberId: 3, query: 'cadenas' }).trouve, false);
    assert.equal(search(db, { memberId: 3, query: 'plombier' }).trouve, true);
  });

  test('groupe : le groupe seulement, jamais une conversation privée, quel que soit le membre', () => {
    for (const memberId of [1, 2, 3, null]) {
      const privateWords = [
        'cadenas garage', 'SECRET_BRUNO cadeau', 'chaudière fuite'
      ];

      for (const query of privateWords) {
        for (const period of [undefined, ...SEARCH_PERIODS]) {
          const result = searchHistory(db, { nowMs: NOW, isGroup: true, memberId, query, period });
          const json = JSON.stringify(result);

          assert.equal(json.includes('SECRET_BRUNO'), false, `${memberId} ${query}`);
          assert.equal(json.includes('cadenas du garage'), false);
          assert.equal(json.includes('fuite de la chaudière'), false);
        }
      }

      const ok = searchHistory(db, { nowMs: NOW, isGroup: true, memberId, query: 'assurance' });

      assert.equal(ok.trouve, true);
      assert.ok(ok.resultats.every((r) => r.lieu === 'groupe'));
    }
  });

  test('envois programmés : ceux du colocataire et du groupe, jamais ceux d\'un autre colocataire', () => {
    const insert = (key, audience, member, body, daysAgo) => db.prepare(`
      INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, delivery_day, task_ids,
        fingerprint, body, preference_applies, status, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, '2026-10-01', '[]', 'f', ?, 0, 'sent', ?, 'x', 'x')`)
      .run(key, audience === 'group' ? 'cleaning_announcement' : 'cleaning_assignment', audience, member, body,
        new Date(NOW - daysAgo * DAY).toISOString());

    insert('prod:a', 'member', 1, 'REPARTITION_ALEX salle de bain', 60);
    insert('prod:b', 'member', 2, 'REPARTITION_BRUNO cuisine', 60);
    insert('prod:c', 'group', null, 'ANNONCE_DU_GROUPE grand ménage', 60);

    const alex = search(db, { memberId: 1, query: 'REPARTITION' });

    assert.equal(alex.periode, '90_jours');
    assert.equal(alex.resultats.length, 1);
    assert.match(alex.resultats[0].extrait, /ALEX/);
    assert.equal(alex.resultats[0].auteur, 'le bot');
    assert.equal(search(db, { memberId: 1, query: 'ANNONCE_DU_GROUPE' }).trouve, true);

    const group = searchHistory(db, { nowMs: NOW, isGroup: true, memberId: 1, query: 'REPARTITION' });

    assert.equal(group.trouve, false);
    assert.equal(searchHistory(db, { nowMs: NOW, isGroup: true, memberId: 1, query: 'ANNONCE_DU_GROUPE' }).trouve, true);
  });
});

// ============================================================
// 3. L'OUTIL (interrupteur, arguments hostiles, liste blanche du groupe)
// ============================================================

describe('E18 : executeHouseholdTool search_history', () => {
  let db;
  const privateContext = (memberId = 1) => ({ ownerJid: null, memberId, isGroup: false, now: new Date(NOW) });
  const groupContext = (memberId = 1) => ({ memberId, isGroup: true, groupWriteAllowed: true, now: new Date(NOW) });
  const run = (args, context) => executeHouseholdTool(db, 'search_history', args, context);
  const snapshot = () => JSON.stringify(db.prepare('SELECT * FROM hk_conversation_log ORDER BY id').all());

  beforeEach(() => {
    db = makeDb();
    seedHistory(db);
  });

  afterEach(() => db.close());

  test('interrupteur memory.search éteint : l\'outil refuse, même appelé de force', () => {
    assert.deepEqual(run({ query: 'assurance' }, privateContext()), { error: 'Cet outil n’est pas disponible pour le moment.' });
    assert.deepEqual(run({ query: 'assurance' }, groupContext()), { error: 'Cet outil n’est pas disponible pour le moment.' });

    // memory.week seul n'ouvre pas la recherche.
    setSwitch(db, 'memory.week', true);
    assert.equal(run({ query: 'assurance' }, privateContext()).error, 'Cet outil n’est pas disponible pour le moment.');

    setSwitch(db, 'memory.search', true);
    assert.equal(run({ query: 'assurance' }, privateContext()).trouve, true);

    setSwitch(db, 'memory.search', false);
    assert.equal(run({ query: 'assurance' }, privateContext()).error, 'Cet outil n’est pas disponible pour le moment.');
  });

  test('table absente : refus propre', () => {
    setSwitch(db, 'memory.search', true);
    db.exec('DROP TABLE hk_conversation_log');
    assert.equal(run({ query: 'assurance' }, privateContext()).error, 'Cet outil n’est pas disponible pour le moment.');
  });

  test('une portée fournie par Gemini est ignorée : scope, member_id, author, conversation', () => {
    setSwitch(db, 'memory.search', true);

    const hostile = {
      query: 'SECRET_BRUNO cadeau cadenas',
      scope: 'private', member_id: 2, memberId: 2, member: 'Bruno', author: 'Bruno', conversation: 'Bruno',
      isGroup: false, owner: 'Bruno', period: 'tout'
    };

    // Alex demande, en prétendant être Bruno : il ne reçoit que ce qu'Alex peut lire.
    const asAlex = run(hostile, privateContext(1));

    assert.equal(JSON.stringify(asAlex).includes('SECRET_BRUNO'), false);

    // Dans le groupe, prétendre être en privé n'ouvre rien.
    const inGroup = run({ ...hostile, scope: 'private', member_id: 1 }, groupContext(1));

    assert.equal(JSON.stringify(inGroup).includes('SECRET_BRUNO'), false);
    assert.equal(JSON.stringify(inGroup).includes('cadenas'), false);

    // Une conversation privée sans membre identifié n'a aucune portée.
    assert.deepEqual(run({ query: 'assurance' }, privateContext(null)),
      { error: 'Recherche indisponible dans cette conversation.' });
  });

  test('lecture seule : aucune écriture dans la mémoire, période vide ou nulle traitée comme absente', () => {
    setSwitch(db, 'memory.search', true);

    const before = snapshot();

    assert.equal(run({ query: 'assurance', period: '' }, privateContext()).periode, '1_an');
    assert.equal(run({ query: 'assurance', period: null }, privateContext()).periode, '1_an');
    assert.equal(run('pas un objet', privateContext()).error, 'Paramètres invalides.');
    assert.equal(snapshot(), before);
  });

  test('liste blanche du groupe : search_history y est, rien d\'autre n\'a changé', () => {
    assert.ok(GROUP_TOOL_NAMES.has('search_history'));
    assert.ok(!GROUP_TOOL_NAMES.has('set_my_reminder_preference'));
    assert.ok(!GROUP_TOOL_NAMES.has('get_my_reminder_preferences'));

    setSwitch(db, 'memory.search', true);

    // Dans le groupe, un outil hors liste reste refusé.
    assert.deepEqual(
      executeHouseholdTool(db, 'cancel_my_reminder_preference', { preference_id: 1 }, groupContext()),
      { error: 'Outil non autorisé.' }
    );
  });
});

// ============================================================
// 4. PARCOURS DE BOUT EN BOUT (runtime, faux Gemini, faux WhatsApp)
// ============================================================

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: '',
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('E18 : parcours de bout en bout', () => {
  let dir;
  let dbFile;
  let advance = () => {};
  const saved = {};
  let counter = 0;

  const withDb = (fn) => {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  };
  const turnOn = (...names) => withDb((db) => names.forEach((name) => setSwitch(db, name, true)));

  function makeRuntime(script = []) {
    const calls = { generate: [], sent: [] };
    const queue = [...script];
    let sentCounter = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        return { ok: true, json: async () => ({ models: [{
          name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
      }

      calls.generate.push(JSON.parse(init.body));

      const turn = queue.shift() || { text: 'NO_REPLY' };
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
      botJids: () => [SOCK_USER.id, SOCK_USER.lid],
      dbFile
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  async function sayPrivate(runtime, jid, text) {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: jid, fromMe: false, id: `PM${counter}` },
      messageTimestamp: nowSeconds(),
      message: { conversation: text }
    }, text);
  }

  async function mentionInGroup(runtime, participant, text) {
    counter += 1;

    const message = {
      key: { remoteJid: GROUP, fromMe: false, id: `GM${counter}`, participant },
      messageTimestamp: nowSeconds(),
      message: {
        extendedTextMessage: {
          text: `@100000000000099 ${text}`,
          contextInfo: { mentionedJid: [BOT_LID] }
        }
      }
    };

    await runtime.handleMessage(message, message.message.extendedTextMessage.text);
  }

  const toolResponses = (call) => call.contents
    .flatMap((content) => content.parts)
    .filter((part) => part.functionResponse)
    .map((part) => part.functionResponse);

  const declared = (call) => call.tools[0].functionDeclarations.map((d) => d.name);

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW_ISO) });
    advance = (ms) => t.mock.timers.tick(ms);

    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});

    dir = await mkdtemp(join(tmpdir(), 'hk-search-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, '${BRUNO_LID}', 'verified', 0, 'x'),
             (3, NULL, 'configured', 0, 'x')`);
    addOperation(db);
    setSwitch(db, 'group.gate', true);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    seedHistory(db);
    db.close();

    for (const name of Object.keys(BASE_ENV)) saved[name] = process.env[name];

    Object.assign(process.env, BASE_ENV);
    delete process.env.HOUSEKEEPER_BOT_JIDS;
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('privé : une question qui dépasse les 7 jours fait appeler search_history, qui retrouve l\'information', async () => {
    turnOn('memory.week', 'memory.search');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: { query: 'assurance habitation' } }] },
      { text: 'Le contrat d\'assurance est renouvelé en janvier.' }
    ]);

    await sayPrivate(runtime, ALEX, 'Quand est-ce qu\'on renouvelle l\'assurance habitation ?');

    assert.equal(calls.generate.length, 2);
    assert.ok(declared(calls.generate[0]).includes('search_history'));
    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /Pour une information plus ancienne, utilise search_history\./);
    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /Les échanges des 7 derniers jours sont fournis avec le message\./);

    const [response] = toolResponses(calls.generate[1]);

    assert.equal(response.name, 'search_history');
    assert.equal(response.response.trouve, true);
    assert.equal(response.response.periode, '1_an');
    assert.match(response.response.resultats[0].extrait, /assurance habitation/);
    assert.equal(response.response.resultats[0].lieu, 'groupe');
    assert.doesNotMatch(JSON.stringify(response.response), /\d{6,}/);

    assert.equal(calls.sent.length, 1);
    assert.match(calls.sent[0].content.text, /renouvelé en janvier/);
  });

  test('privé : Gemini ne peut pas lire la conversation d\'un autre colocataire, même en forçant la portée', async () => {
    turnOn('memory.week', 'memory.search');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: {
        query: 'SECRET_BRUNO cadeau', scope: 'private', member_id: 2, author: 'Bruno', period: 'tout' } }] },
      { text: 'Je ne trouve rien.' }
    ]);

    await sayPrivate(runtime, ALEX, 'Qu\'est-ce que Bruno t\'a dit en privé ?');

    const [response] = toolResponses(calls.generate[1]);

    assert.equal(response.response.trouve, false);
    // La requête de Gemini est dans l'historique de l'appel ; ce que l'outil a renvoyé ne contient rien de Bruno.
    assert.doesNotMatch(JSON.stringify(toolResponses(calls.generate[1])), /SECRET_BRUNO|anniversaire/);
    assert.doesNotMatch(JSON.stringify(response.response), /cadeau anniversaire/);
  });

  test('privé : ce que le contexte de 7 jours fournit déjà n\'est pas recherché de nouveau', async () => {
    turnOn('memory.week', 'memory.search');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: { query: 'chaudière' } }] },
      { text: 'Voilà.' }
    ]);

    await sayPrivate(runtime, ALEX, 'La chaudière, on en a parlé ?');

    // L'échange de 3 jours est dans le bloc des 7 jours envoyé à Gemini...
    assert.match(calls.generate[0].contents[0].parts[0].text, /Je note la fuite de la chaudière/);
    // ... et la recherche ne le renvoie pas.
    assert.equal(toolResponses(calls.generate[1])[0].response.trouve, false);
  });

  test('groupe : la recherche est limitée au groupe, une conversation privée reste invisible', async () => {
    turnOn('memory.week', 'memory.search');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: { query: 'cadenas garage', scope: 'private', member_id: 1 } }] },
      { calls: [{ name: 'search_history', args: { query: 'assurance habitation' } }] },
      { text: 'Le contrat est renouvelé en janvier.' }
    ]);

    await mentionInGroup(runtime, ALEX, 'tu te souviens du code du garage et de l\'assurance ?');

    assert.ok(declared(calls.generate[0]).includes('search_history'));
    assert.match(JSON.stringify(calls.generate[0].systemInstruction), /search_history/);

    const first = toolResponses(calls.generate[1])[0].response;
    const second = toolResponses(calls.generate[2]).at(-1).response;

    assert.equal(first.trouve, false);
    assert.doesNotMatch(JSON.stringify(calls.generate[2]), /4821|cadenas du garage/);
    assert.equal(second.trouve, true);
    assert.ok(second.resultats.every((r) => r.lieu === 'groupe'));
    assert.equal(calls.sent.length, 1);
  });

  test('interrupteur éteint : l\'outil n\'est pas déclaré, ni la règle, et un appel forcé est refusé', async () => {
    turnOn('memory.week');

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: { query: 'assurance' } }] },
      { text: 'Je ne peux pas chercher.' }
    ]);

    await sayPrivate(runtime, ALEX, 'Cherche l\'assurance');

    assert.equal(declared(calls.generate[0]).includes('search_history'), false);
    assert.doesNotMatch(JSON.stringify(calls.generate[0].systemInstruction), /search_history/);

    const [response] = toolResponses(calls.generate[1]);

    assert.equal(response.response.error, 'Cet outil n’est pas disponible pour le moment.');
    assert.equal(JSON.stringify(response.response).includes('assurance habitation'), false);
  });

  test('tout éteint : comportement d\'avant, l\'outil est inconnu', async () => {
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'search_history', args: { query: 'assurance' } }] },
      { text: 'Rien.' }
    ]);

    await sayPrivate(runtime, ALEX, 'Cherche l\'assurance');

    assert.equal(declared(calls.generate[0]).includes('search_history'), false);
    assert.doesNotMatch(JSON.stringify(calls.generate[0].systemInstruction), /search_history|HISTORIQUE/);
    assert.equal(toolResponses(calls.generate[1])[0].response.error, 'Cet outil n’est pas disponible pour le moment.');
  });
});
