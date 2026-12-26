// Mémoire conversationnelle (phase 6b, étape E17) : écriture sans numéro,
// contexte des 7 derniers jours, plafond de volume, interrupteurs éteints,
// repli sur l'historique de 16 messages, confidentialité entre deux colocataires,
// groupe contre privé.
//
// 1. Fonctions pures et base en mémoire (texte, écriture, contexte, plafond).
// 2. Parcours de bout en bout par le runtime, faux Gemini, faux WhatsApp.
//
// Aucun réseau, aucun envoi réel, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, obligationsPromptSection, systemPrompt } from '../src/agentRuntime.js';
import {
  CONTEXT_LINE_MAX_CHARS,
  CONTEXT_MAX_CHARS,
  MAX_STORED_CHARS,
  buildWeekContext,
  createConversationMemory,
  memoryFeatures,
  memorySwitches,
  messageRef,
  normalizeForSearch,
  recordMessage,
  scrubForMemory
} from '../src/conversationMemory.js';
import { obligationToolDeclarations } from '../src/householdTools.js';
import { FIXTURES, OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'conversation_memory_cases.json'), 'utf8'));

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

function makeDb({ withMemoryTable = true } = {}) {
  const db = new DatabaseSync(':memory:');

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);

  if (!withMemoryTable) db.exec('DROP TABLE hk_conversation_log');

  return db;
}

let refCounter = 0;

function addLog(db, { scope = 'private', owner = null, author = null, text, at, ref }) {
  refCounter += 1;

  db.prepare(`INSERT INTO hk_conversation_log
    (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(scope, owner, author, ref ?? `t${refCounter}`, text, normalizeForSearch(text), new Date(at).toISOString());
}

const count = (db, where = '1=1') =>
  db.prepare(`SELECT COUNT(*) AS n FROM hk_conversation_log WHERE ${where}`).get().n;

// ============================================================
// 1. TEXTE : AUCUN NUMÉRO, PARITÉ AVEC PYTHON
// ============================================================

describe('E17 : texte sans numéro (parité avec engine/conversation_memory_admin.py)', () => {
  test('fixture partagée : scrubForMemory', () => {
    for (const { in: input, out } of CASES.scrub) {
      assert.equal(scrubForMemory(input), out, input);
    }
  });

  test('fixture partagée : normalizeForSearch', () => {
    for (const { in: input, out } of CASES.fold) {
      assert.equal(normalizeForSearch(input), out, input);
    }
  });

  test('la référence d\'idempotence est un hachage de 32 caractères, jamais le JID', () => {
    const ref = messageRef('in', ALEX, 'ABC123');

    assert.match(ref, /^[0-9a-f]{32}$/);
    assert.equal(ref, messageRef('in', ALEX, 'ABC123'));
    assert.notEqual(ref, messageRef('bot', ALEX, 'ABC123'));
    assert.notEqual(ref, messageRef('in', BRUNO, 'ABC123'));
    assert.doesNotMatch(ref, /3360/);
  });
});

// ============================================================
// 2. INTERRUPTEURS ET ÉCRITURE
// ============================================================

describe('E17 : interrupteurs éteints par défaut, table absente', () => {
  test('aucun interrupteur : rien n\'est actif, rien n\'est écrit', () => {
    const db = makeDb();

    assert.deepEqual(memorySwitches(db), { week: false, search: false });
    assert.equal(memoryFeatures(db), null);

    const memory = createConversationMemory({ db, clock: () => new Date(NOW) });

    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'A', text: 'bonjour' }), false);
    assert.equal(memory.recordGroup({ authorMemberId: 1, chatJid: GROUP, messageId: 'B', text: 'salut' }), false);
    assert.equal(count(db), 0);
    assert.equal(memory.weekContext({ isGroup: false, memberId: 1, chatJid: ALEX, messageId: 'C' }), null);
    db.close();
  });

  test('chaque interrupteur seul ouvre l\'écriture ; le contexte exige memory.week', () => {
    const db = makeDb();
    const memory = createConversationMemory({ db, clock: () => new Date(NOW) });

    setSwitch(db, 'memory.search', true);
    assert.deepEqual(memoryFeatures(db), { week: false, search: true });
    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'A', text: 'un' }), true);
    assert.equal(memory.weekContext({ isGroup: false, memberId: 1, chatJid: ALEX, messageId: 'Z' }), null);

    setSwitch(db, 'memory.search', false);
    setSwitch(db, 'memory.week', true);
    assert.deepEqual(memoryFeatures(db), { week: true, search: false });
    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'B', text: 'deux' }), true);
    assert.notEqual(memory.weekContext({ isGroup: false, memberId: 1, chatJid: ALEX, messageId: 'Z' }), null);

    setSwitch(db, 'memory.week', false);
    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'C', text: 'trois' }), false);
    assert.equal(count(db), 2);
    db.close();
  });

  test('table absente : tout est fermé, aucune exception', () => {
    const db = makeDb({ withMemoryTable: false });

    setSwitch(db, 'memory.week', true);
    setSwitch(db, 'memory.search', true);
    assert.equal(memoryFeatures(db), null);

    const memory = createConversationMemory({ db, clock: () => new Date(NOW) });

    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'A', text: 'x' }), false);
    assert.equal(memory.weekContext({ isGroup: true, memberId: null, chatJid: GROUP, messageId: 'B' }), null);
    db.close();
  });

  test('table d\'interrupteurs absente : fermé', () => {
    const db = new DatabaseSync(':memory:');

    assert.deepEqual(memorySwitches(db), { week: false, search: false });
    assert.equal(memoryFeatures(db), null);
    db.close();
  });
});

describe('E17 : écriture sans numéro, idempotente', () => {
  let db;
  const now = new Date(NOW);

  beforeEach(() => {
    db = makeDb();
    setSwitch(db, 'memory.week', true);
  });

  afterEach(() => db.close());

  test('aucun numéro, aucun JID : mentions et suites de chiffres masquées avant l\'écriture', () => {
    const memory = createConversationMemory({ db, clock: () => now });

    memory.recordPrivate({
      memberId: 1, role: 'user', chatJid: ALEX, messageId: 'M1',
      text: `Appelle @33600000002 ou le 06 12 34 56 78, ${BRUNO}, rdv le 12/12/2026`
    });
    memory.recordGroup({
      authorMemberId: 2, chatJid: GROUP, messageId: 'M2', text: 'ma ligne +33 6 99 88 77 66 et @100000000000001'
    });

    const rows = db.prepare('SELECT * FROM hk_conversation_log ORDER BY id').all();

    assert.equal(rows.length, 2);
    assert.equal(rows[0].text, 'Appelle @membre ou le [numéro], [numéro]@s.whatsapp.net, rdv le 12/12/2026');
    assert.equal(rows[1].text, 'ma ligne [numéro] et @membre');

    // Le texte et sa version de recherche ne contiennent aucune suite de 6 chiffres ni identifiant.
    const dump = JSON.stringify(rows.map((r) => [r.text, r.norm_text]));

    assert.doesNotMatch(dump, /\d{6,}/);
    assert.doesNotMatch(dump, /@lid|@g\.us/);
    // La référence d'idempotence est un hachage : ni l'identifiant du message ni le JID.
    assert.doesNotMatch(JSON.stringify(rows.map((r) => r.msg_ref)), /M1|M2|3360|whatsapp/);
  });

  test('idempotent : un message rejoué donne une seule ligne', () => {
    const memory = createConversationMemory({ db, clock: () => now });
    const entry = { memberId: 1, role: 'user', chatJid: ALEX, messageId: 'DUP', text: 'bonjour' };

    assert.equal(memory.recordPrivate(entry), true);
    assert.equal(memory.recordPrivate(entry), false);
    assert.equal(memory.recordGroup({ authorMemberId: 1, chatJid: GROUP, messageId: 'G', text: 'a' }), true);
    assert.equal(memory.recordGroup({ authorMemberId: 1, chatJid: GROUP, messageId: 'G', text: 'a' }), false);
    assert.equal(count(db), 2);
  });

  test('portée et auteur : privé = propriétaire de la conversation, groupe sans propriétaire, bot sans auteur', () => {
    const memory = createConversationMemory({ db, clock: () => now });

    memory.recordPrivate({ memberId: 2, role: 'user', chatJid: BRUNO, messageId: 'U', text: 'question' });
    memory.recordPrivate({ memberId: 2, role: 'bot', chatJid: BRUNO, messageId: 'U', text: 'réponse', suffix: '#0' });
    memory.recordGroup({ authorMemberId: null, chatJid: GROUP, messageId: 'U2', text: 'réponse groupe', suffix: '#0' });

    const rows = db.prepare(
      'SELECT scope, conversation_member_id AS owner, author_member_id AS author, text FROM hk_conversation_log ORDER BY id'
    ).all().map((r) => ({ ...r }));

    assert.deepEqual(rows, [
      { scope: 'private', owner: 2, author: 2, text: 'question' },
      { scope: 'private', owner: 2, author: null, text: 'réponse' },
      { scope: 'group', owner: null, author: null, text: 'réponse groupe' }
    ]);
  });

  test('refus silencieux : membre inconnu, texte vide, portée inconnue ; texte long tronqué', () => {
    assert.equal(recordMessage(db, { scope: 'private', conversationMemberId: null, text: 'x', now }), false);
    assert.equal(recordMessage(db, { scope: 'autre', text: 'x', now }), false);
    assert.equal(recordMessage(db, { scope: 'group', text: '   ', now }), false);
    assert.equal(count(db), 0);

    assert.equal(recordMessage(db, { scope: 'group', text: 'a'.repeat(9000), msgRef: 'long', now }), true);
    assert.equal(db.prepare('SELECT length(text) AS n FROM hk_conversation_log').get().n, MAX_STORED_CHARS);
  });

  test('base en erreur : aucune exception (repli)', () => {
    const memory = createConversationMemory({ db, clock: () => now });

    db.exec('DROP TABLE hk_conversation_log');

    assert.equal(memory.recordPrivate({ memberId: 1, role: 'user', chatJid: ALEX, messageId: 'A', text: 'x' }), false);
    assert.equal(memory.weekContext({ isGroup: false, memberId: 1, chatJid: ALEX, messageId: 'B' }), null);
  });
});

// ============================================================
// 3. CONTEXTE DES 7 DERNIERS JOURS
// ============================================================

describe('E17 : contexte des 7 derniers jours', () => {
  let db;

  beforeEach(() => {
    db = makeDb();
    setSwitch(db, 'memory.week', true);
  });

  afterEach(() => db.close());

  function seed() {
    // Alex en privé
    addLog(db, { owner: 1, author: 1, text: 'ALEX_PRIVE_RECENT la chaudière fuit', at: NOW - 2 * DAY });
    addLog(db, { owner: 1, author: null, text: 'ALEX_BOT_REPONSE je note la chaudière', at: NOW - 2 * DAY + 1000 });
    addLog(db, { owner: 1, author: 1, text: 'ALEX_PRIVE_ANCIEN vieux sujet', at: NOW - 9 * DAY });
    // Bruno en privé
    addLog(db, { owner: 2, author: 2, text: 'BRUNO_PRIVE_SECRET mon cadeau pour Alex', at: NOW - 1 * DAY });
    // Groupe
    addLog(db, { scope: 'group', author: 3, text: 'GROUPE_RECENT qui sort les poubelles', at: NOW - 3 * DAY });
    addLog(db, { scope: 'group', author: null, text: 'GROUPE_BOT à Chris', at: NOW - 3 * DAY + 1000 });
    addLog(db, { scope: 'group', author: 1, text: 'GROUPE_ANCIEN vieux message du groupe', at: NOW - 10 * DAY });
  }

  test('privé : seulement la conversation de la personne des 7 derniers jours, jamais le groupe ni un autre colocataire', () => {
    seed();

    const alex = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });

    assert.match(alex.text, /ALEX_PRIVE_RECENT/);
    assert.match(alex.text, /ALEX_BOT_REPONSE/);
    assert.doesNotMatch(alex.text, /ALEX_PRIVE_ANCIEN/);
    assert.doesNotMatch(alex.text, /BRUNO_PRIVE_SECRET/);
    assert.doesNotMatch(alex.text, /GROUPE_/);
    assert.equal(alex.count, 2);

    const bruno = buildWeekContext(db, { isGroup: false, memberId: 2, nowMs: NOW });

    assert.match(bruno.text, /BRUNO_PRIVE_SECRET/);
    assert.doesNotMatch(bruno.text, /ALEX_/);
    assert.doesNotMatch(bruno.text, /GROUPE_/);

    // Un colocataire sans échange : pas de contexte (repli).
    assert.equal(buildWeekContext(db, { isGroup: false, memberId: 3, nowMs: NOW }), null);
  });

  test('groupe : seulement le groupe des 7 derniers jours, jamais une conversation privée', () => {
    seed();

    const group = buildWeekContext(db, { isGroup: true, memberId: 1, nowMs: NOW });

    assert.match(group.text, /GROUPE_RECENT/);
    assert.match(group.text, /GROUPE_BOT/);
    assert.doesNotMatch(group.text, /GROUPE_ANCIEN/);
    assert.doesNotMatch(group.text, /ALEX_|BRUNO_/);
    // Dans le groupe, le membre n'a aucune incidence sur la portée.
    assert.equal(
      buildWeekContext(db, { isGroup: true, memberId: 2, nowMs: NOW }).text,
      group.text
    );
    assert.match(group.text, /^Messages du groupe des 7 derniers jours/);
    assert.match(buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW }).text,
      /^Échanges de cette conversation privée/);
  });

  test('ordre chronologique, prénoms, bot, heure de Paris, aucun numéro', () => {
    addLog(db, { owner: 1, author: 1, text: 'premier', at: Date.parse('2026-12-07T17:32:00Z') });
    addLog(db, { owner: 1, author: null, text: 'deuxième', at: Date.parse('2026-12-07T17:33:00Z') });
    addLog(db, { owner: 1, author: 1, text: 'troisième', at: Date.parse('2026-12-08T08:00:00Z') });

    const { text } = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });
    const lines = text.split('\n').slice(1);

    assert.deepEqual(lines, [
      'lundi 07/12/2026 18:32 | Alex | premier',
      'lundi 07/12/2026 18:33 | le bot | deuxième',
      'mardi 08/12/2026 09:00 | Alex | troisième'
    ]);
    assert.doesNotMatch(text, /\d{6,}/);
  });

  test('le message en cours est exclu par sa référence', () => {
    addLog(db, { owner: 1, author: 1, text: 'déjà dit', at: NOW - DAY, ref: messageRef('in', ALEX, 'OLD') });
    addLog(db, { owner: 1, author: 1, text: 'message en cours', at: NOW - 1, ref: messageRef('in', ALEX, 'CUR') });

    const memory = createConversationMemory({ db, clock: () => new Date(NOW) });
    const context = memory.weekContext({ isGroup: false, memberId: 1, chatJid: ALEX, messageId: 'CUR' });

    assert.match(context.text, /déjà dit/);
    assert.doesNotMatch(context.text, /message en cours/);
  });

  test('envois programmés : ceux adressés au colocataire (privé) ou au groupe (groupe), déjà envoyés, de la semaine', () => {
    const insert = (key, kind, audience, member, body, status, sentAt) => db.prepare(`
      INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, delivery_day, task_ids,
        fingerprint, body, preference_applies, status, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, '2026-12-08', '[]', 'f', ?, 0, ?, ?, 'x', 'x')`)
      .run(key, kind, audience, member, body, status, sentAt);

    insert('prod:1', 'cleaning_assignment', 'member', 1, 'ASSIGN_ALEX tes tâches', 'sent', '2026-12-08T09:00:00+01:00');
    insert('prod:2', 'cleaning_assignment', 'member', 2, 'ASSIGN_BRUNO tes tâches', 'sent', '2026-12-08T09:00:00+01:00');
    insert('prod:3', 'cleaning_announcement', 'group', null, 'ANNONCE_GROUPE grand ménage', 'sent', '2026-12-08T09:00:00+01:00');
    insert('prod:4', 'cleaning_assignment', 'member', 1, 'NON_ENVOYE', 'planned', null);
    insert('prod:5', 'cleaning_assignment', 'member', 1, 'ANCIEN_ENVOI', 'sent', '2026-11-20T09:00:00+01:00');
    db.prepare(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day,
      state_ref, body, created_by, status, sent_at, created_at, updated_at)
      VALUES ('ob:1', 'bins', 'turn_message', 'member', 1, '2026-12-09', 'r', 'OBLIGATION_ALEX ton tour', 'scheduler',
      'sent', '2026-12-09T18:00:00+01:00', 'x', 'x')`).run();

    const alex = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });

    assert.match(alex.text, /ASSIGN_ALEX/);
    assert.match(alex.text, /OBLIGATION_ALEX/);
    assert.doesNotMatch(alex.text, /ASSIGN_BRUNO|ANNONCE_GROUPE|NON_ENVOYE|ANCIEN_ENVOI/);
    assert.match(alex.text, /\| le bot \| ASSIGN_ALEX/);

    const group = buildWeekContext(db, { isGroup: true, memberId: null, nowMs: NOW });

    assert.match(group.text, /ANNONCE_GROUPE/);
    assert.doesNotMatch(group.text, /ASSIGN_|OBLIGATION_ALEX/);
  });
});

// ============================================================
// 4. PLAFOND DE VOLUME
// ============================================================

describe('E17 : plafond de volume', () => {
  let db;

  beforeEach(() => {
    db = makeDb();
    setSwitch(db, 'memory.week', true);
  });

  afterEach(() => db.close());

  test('plafond de 40 000 caractères : les plus récents sont gardés, le nombre d\'omis est indiqué', () => {
    assert.equal(CONTEXT_MAX_CHARS, 40000);

    // 100 messages de 1 000 caractères sur 6 jours (100 000 caractères).
    for (let i = 0; i < 100; i += 1) {
      addLog(db, {
        owner: 1, author: 1,
        text: `M${String(i).padStart(3, '0')} ${'x'.repeat(1000)}`,
        at: NOW - 6 * DAY + i * 60 * 1000
      });
    }

    const context = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });
    const body = context.text.split('\n').slice(2);

    assert.ok(context.omitted > 0);
    assert.equal(context.count + context.omitted, 100);
    assert.ok(context.text.length <= CONTEXT_MAX_CHARS + 300, `taille ${context.text.length}`);
    assert.ok(body.join('\n').length <= CONTEXT_MAX_CHARS);
    assert.match(context.text, new RegExp(`Les ${context.omitted} échanges les plus anciens ne sont pas inclus`));

    // Le plus récent est là, le plus ancien non ; l'ordre reste chronologique.
    assert.match(context.text, /M099/);
    assert.doesNotMatch(context.text, /M000/);
    const ids = [...context.text.matchAll(/\| (M\d{3}) /g)].map((m) => m[1]);

    assert.deepEqual(ids, [...ids].sort());
    assert.equal(ids.at(-1), 'M099');
    assert.equal(ids.length, context.count);

    // Déterministe : mêmes données, même contexte.
    assert.equal(buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW }).text, context.text);

    // floorMs = date du plus ancien échange fourni (borne de départ de search_history).
    assert.equal(context.floorMs, NOW - 6 * DAY + (100 - context.count) * 60 * 1000);
  });

  test('le renvoi vers search_history n\'apparaît que si l\'outil est allumé', () => {
    for (let i = 0; i < 50; i += 1) {
      addLog(db, { owner: 1, author: 1, text: `ligne ${i} ${'y'.repeat(1400)}`, at: NOW - DAY + i * 1000 });
    }

    const without = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });
    const withTool = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW, search: true });

    assert.ok(without.omitted > 0);
    assert.doesNotMatch(without.text, /search_history/);
    assert.match(withTool.text, /Utilise search_history pour les retrouver\./);
  });

  test('un échange très long est tronqué dans le contexte, pas dans la base', () => {
    addLog(db, { owner: 1, author: 1, text: `DEBUT ${'z'.repeat(3500)} FIN`, at: NOW - DAY });

    const { text } = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW });
    const line = text.split('\n')[1];

    assert.match(line, /DEBUT/);
    assert.doesNotMatch(line, /FIN/);
    assert.ok(line.endsWith('…'));
    assert.ok(line.length <= CONTEXT_LINE_MAX_CHARS + 60);
    assert.ok(db.prepare('SELECT length(text) AS n FROM hk_conversation_log').get().n > 3500);
  });

  test('aucun échange récent : pas de contexte (repli sur l\'historique actuel)', () => {
    addLog(db, { owner: 1, author: 1, text: 'trop vieux', at: NOW - 8 * DAY });

    assert.equal(buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: NOW }), null);
    assert.equal(buildWeekContext(db, { isGroup: true, memberId: null, nowMs: NOW }), null);
    // Portée inconnue : jamais de contexte.
    assert.equal(buildWeekContext(db, { isGroup: false, memberId: null, nowMs: NOW }), null);
  });
});

// ============================================================
// 5. PROMPT ET OUTILS : RIEN QUAND TOUT EST ÉTEINT
// ============================================================

describe('E17 et E18 : prompt et déclarations', () => {
  const OFF = { turns: [], handbook: null };

  test('tout éteint : prompt strictement identique à celui d\'avant (privé et groupe)', () => {
    for (const options of [{}, { group: true }]) {
      assert.equal(systemPrompt(false, OFF, options), systemPrompt(false, null, options));
      assert.doesNotMatch(systemPrompt(false, OFF, options), /search_history|HISTORIQUE DES ÉCHANGES|7 derniers jours/);
    }

    assert.equal(obligationsPromptSection(OFF), '');
    assert.deepEqual(obligationToolDeclarations(OFF).map((d) => d.name), []);
  });

  test('memory.week seul : une règle fonctionnelle, aucun outil', () => {
    const features = { ...OFF, memory: { week: true, search: false } };
    const section = obligationsPromptSection(features);

    assert.equal(section, 'HISTORIQUE DES ÉCHANGES\nLes échanges des 7 derniers jours sont fournis avec le message.');
    assert.doesNotMatch(section, /search_history/);
    assert.deepEqual(obligationToolDeclarations(features).map((d) => d.name), []);
  });

  test('week et search : la règle de recherche et l\'outil, aucune consigne de ton, aucun deux-points', () => {
    const features = { ...OFF, memory: { week: true, search: true } };
    const section = obligationsPromptSection(features);

    assert.equal(
      section,
      'HISTORIQUE DES ÉCHANGES\nLes échanges des 7 derniers jours sont fournis avec le message.\n' +
      'Pour une information plus ancienne, utilise search_history.'
    );
    assert.doesNotMatch(section, /:/);
    assert.deepEqual(obligationToolDeclarations(features).map((d) => d.name), ['search_history']);

    for (const group of [false, true]) {
      assert.ok(systemPrompt(false, features, { group }).includes(section));
    }

    // search seul : une seule phrase, sans parler des 7 jours.
    const searchOnly = obligationsPromptSection({ ...OFF, memory: { week: false, search: true } });

    assert.equal(searchOnly, 'HISTORIQUE DES ÉCHANGES\nPour retrouver un échange passé, utilise search_history.');
  });

  test('la déclaration de search_history : requête obligatoire, période en liste fermée, pas de portée', () => {
    const [tool] = obligationToolDeclarations({ ...OFF, memory: { week: false, search: true } });

    assert.deepEqual(tool.parameters.required, ['query']);
    assert.deepEqual(Object.keys(tool.parameters.properties), ['query', 'period']);
    assert.deepEqual(tool.parameters.properties.period.enum, ['30_jours', '90_jours', '1_an', 'tout']);
    assert.doesNotMatch(tool.description, /:/);
  });
});

// ============================================================
// 6. PARCOURS DE BOUT EN BOUT (runtime, faux Gemini, faux WhatsApp)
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

describe('E17 : parcours de bout en bout', () => {
  let dir;
  let dbFile;
  let advance = () => {};
  let logs = [];
  const saved = {};
  let counter = 0;

  const withDb = (fn) => {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  };
  const sqlAll = (query, ...params) => withDb((handle) => handle.prepare(query).all(...params).map((r) => ({ ...r })));
  const turnCount = () => sqlAll('SELECT COUNT(*) AS n FROM agent_turns')[0].n;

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

  function privateMessage(jid, text, { alt } = {}) {
    counter += 1;

    return {
      message: { key: { remoteJid: jid, fromMe: false, id: `PM${counter}`, ...(alt ? { remoteJidAlt: alt } : {}) },
        messageTimestamp: nowSeconds(), message: { conversation: text } },
      text
    };
  }

  function groupMessage(participant, text, { mention = false } = {}) {
    counter += 1;

    const content = mention
      ? { extendedTextMessage: { text: `@100000000000099 ${text}`, contextInfo: { mentionedJid: [BOT_LID] } } }
      : { conversation: text };

    return {
      key: { remoteJid: GROUP, fromMe: false, id: `GM${counter}`, participant },
      messageTimestamp: nowSeconds(),
      message: content
    };
  }

  const sayPrivate = async (runtime, jid, text) => {
    const { message } = privateMessage(jid, text);

    await runtime.handleMessage(message, text);
  };

  const sayGroup = async (runtime, participant, text, options) => {
    const message = groupMessage(participant, text, options);

    await runtime.handleMessage(message, message.message.conversation ?? message.message.extendedTextMessage.text);
  };

  const requestText = (call) => JSON.stringify(call.contents);

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW_ISO) });
    advance = (ms) => t.mock.timers.tick(ms);
    logs = [];

    for (const level of ['log', 'warn', 'error']) {
      t.mock.method(console, level, (...args) => { logs.push(args.map(String).join(' ')); });
    }

    dir = await mkdtemp(join(tmpdir(), 'hk-mem-'));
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

  const turnOn = (...names) => withDb((db) => names.forEach((name) => setSwitch(db, name, true)));

  test('interrupteurs éteints : strictement le comportement d\'avant (16 messages, aucune écriture)', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Réponse 1' }, { text: 'Réponse 2' }]);

    await sayPrivate(runtime, ALEX, 'Mon numéro est le 06 12 34 56 78');
    advance(60 * 1000);
    await sayPrivate(runtime, ALEX, 'Deuxième message');

    // Historique historique : 2 tours + le message en cours, aucun bloc de mémoire.
    assert.equal(calls.generate[1].contents.length, 3);
    assert.doesNotMatch(requestText(calls.generate[1]), /Échanges de cette conversation|7 derniers jours/);
    assert.doesNotMatch(JSON.stringify(calls.generate[1].systemInstruction), /search_history|HISTORIQUE DES ÉCHANGES/);
    assert.equal(calls.generate[1].tools[0].functionDeclarations.some((d) => d.name === 'search_history'), false);

    // Aucune écriture dans la mémoire.
    assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 0);
    assert.equal(turnCount(), 4);
  });

  test('privé : chaque échange est écrit sans numéro, puis fourni sur 7 jours à la place des 16 messages', async () => {
    turnOn('memory.week');

    const { runtime, calls } = makeRuntime([
      { text: 'Je note ton numéro.' }, { text: 'Voilà.' }
    ]);

    await sayPrivate(runtime, ALEX, 'Mon numéro est le 06 12 34 56 78, rappelle la chaudière');

    // Écrit avant tout : message puis réponse, sans numéro.
    assert.deepEqual(
      sqlAll('SELECT scope, conversation_member_id AS c, author_member_id AS a, text FROM hk_conversation_log ORDER BY id'),
      [
        { scope: 'private', c: 1, a: 1, text: 'Mon numéro est le [numéro], rappelle la chaudière' },
        { scope: 'private', c: 1, a: null, text: 'Je note ton numéro.' }
      ]
    );

    advance(5 * 60 * 1000);
    await sayPrivate(runtime, ALEX, 'On en était où ?');

    const second = calls.generate[1];

    // Les 16 messages historiques ne sont plus envoyés : un seul message, avec le bloc des 7 jours.
    assert.equal(second.contents.length, 1);

    const text = second.contents[0].parts[0].text;

    assert.match(text, /Échanges de cette conversation privée sur les 7 derniers jours/);
    assert.match(text, /\| Alex \| Mon numéro est le \[numéro\], rappelle la chaudière/);
    assert.match(text, /\| le bot \| Je note ton numéro\./);
    assert.match(text, /Message reçu :\nOn en était où \?$/);
    // Le message en cours n'est pas dupliqué dans le bloc.
    assert.equal(text.split('On en était où ?').length - 1, 1);
    // Le numéro n'est ni dans le bloc ni dans la mémoire.
    assert.doesNotMatch(text, /06 12 34 56 78/);

    // Le message en cours et la réponse sont écrits à leur tour ; les tours historiques restent écrits.
    assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 4);
    assert.equal(turnCount(), 4);
  });

  test('privé : rejouer le même message WhatsApp n\'écrit qu\'une seule fois', async () => {
    turnOn('memory.week');

    const { runtime } = makeRuntime([{ text: 'Réponse' }]);
    const { message, text } = privateMessage(ALEX, 'Une seule fois');

    await runtime.handleMessage(message, text);
    await runtime.handleMessage(message, text);

    assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 2);
  });

  test('confidentialité : la conversation privée d\'un colocataire n\'est jamais dans le contexte d\'un autre', async () => {
    turnOn('memory.week');

    const { runtime, calls } = makeRuntime([
      { text: 'ok Alex' }, { text: 'ok Bruno' }, { text: 'ok Alex 2' }, { text: 'ok Bruno 2' }
    ]);

    await sayPrivate(runtime, ALEX, 'SECRET_ALEX une surprise pour Bruno');
    advance(60 * 1000);
    await sayPrivate(runtime, BRUNO, 'SECRET_BRUNO un cadeau pour Alex');
    advance(60 * 1000);
    await sayPrivate(runtime, ALEX, 'Rappelle-moi de quoi on a parlé');
    advance(60 * 1000);
    await sayPrivate(runtime, BRUNO, 'Et moi ?');

    const alexRequest = requestText(calls.generate[2]);
    const brunoRequest = requestText(calls.generate[3]);

    assert.match(alexRequest, /SECRET_ALEX/);
    assert.doesNotMatch(alexRequest, /SECRET_BRUNO|ok Bruno/);
    assert.match(brunoRequest, /SECRET_BRUNO/);
    assert.doesNotMatch(brunoRequest, /SECRET_ALEX|ok Alex/);
  });

  test('groupe : tout texte reconnu est gardé, même non retenu ; le contexte est le groupe, jamais le privé', async () => {
    turnOn('memory.week');

    const { runtime, calls } = makeRuntime([
      { text: 'Réponse privée à Alex' }, { text: 'Réponse dans le groupe' }
    ]);

    // Conversation privée d'Alex, à ne jamais voir dans le groupe.
    await sayPrivate(runtime, ALEX, 'PRIVE_ALEX ne le dis à personne');
    advance(60 * 1000);

    // Message ordinaire de Bruno dans le groupe : non retenu (pas de Gemini), mais gardé.
    await sayGroup(runtime, BRUNO, 'GROUPE_BRUNO on mange quoi ce soir');
    advance(60 * 1000);
    assert.equal(calls.generate.length, 1);

    // Alex mentionne le bot : le contexte est celui du groupe.
    await sayGroup(runtime, ALEX, 'tu peux résumer ?', { mention: true });

    assert.equal(calls.generate.length, 2);

    const groupRequest = calls.generate[1];
    const text = groupRequest.contents.at(-1).parts[0].text;

    assert.equal(groupRequest.contents.length, 1);
    assert.match(text, /Messages du groupe des 7 derniers jours/);
    assert.match(text, /\| Bruno \| GROUPE_BRUNO on mange quoi ce soir/);
    assert.doesNotMatch(requestText(groupRequest), /PRIVE_ALEX|Réponse privée/);
    // Le message en cours (mention) n'est que dans « Message reçu », jamais dans le bloc.
    assert.equal(text.split('tu peux résumer').length - 1, 1);
    assert.match(text, /L'auteur identifié par l'application est Alex\./);

    // Mémoire du groupe : le message de Bruno, la mention d'Alex, la réponse du bot.
    assert.deepEqual(
      sqlAll(`SELECT scope, conversation_member_id AS c, author_member_id AS a, text
              FROM hk_conversation_log WHERE scope = 'group' ORDER BY id`),
      [
        { scope: 'group', c: null, a: 2, text: 'GROUPE_BRUNO on mange quoi ce soir' },
        { scope: 'group', c: null, a: 1, text: '@membre tu peux résumer ?' },
        { scope: 'group', c: null, a: null, text: 'Réponse dans le groupe' }
      ]
    );
  });

  test('groupe : mémoire éteinte, rien n\'est gardé et le contexte reste celui des 10 dernières minutes', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Réponse dans le groupe' }]);

    await sayGroup(runtime, BRUNO, 'GROUPE_BRUNO on mange quoi ce soir');
    await sayGroup(runtime, ALEX, 'tu peux résumer ?', { mention: true });

    assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 0);
    assert.doesNotMatch(requestText(calls.generate[0]), /GROUPE_BRUNO|7 derniers jours/);
  });

  test('groupe : un message non reconnu, hors G3 ou transféré n\'est jamais gardé', async () => {
    turnOn('memory.week');

    const { runtime } = makeRuntime([]);

    await sayGroup(runtime, '33699999999@s.whatsapp.net', 'INCONNU auteur non reconnu');
    await sayGroup(runtime, BRUNO, `LIEN voir https://exemple.test/page`);
    await sayGroup(runtime, BRUNO, `LONG ${'a'.repeat(600)}`);
    await sayGroup(runtime, BRUNO, 'GARDE message ordinaire');

    assert.deepEqual(
      sqlAll('SELECT text FROM hk_conversation_log ORDER BY id').map((r) => r.text),
      ['GARDE message ordinaire']
    );
  });

  test('table absente : repli sur les 16 messages, aucune erreur', async () => {
    turnOn('memory.week', 'memory.search');
    withDb((db) => db.exec('DROP TABLE hk_conversation_log'));

    const { runtime, calls } = makeRuntime([{ text: 'Un' }, { text: 'Deux' }]);

    await sayPrivate(runtime, ALEX, 'Premier');
    advance(60 * 1000);
    await sayPrivate(runtime, ALEX, 'Second');

    assert.equal(calls.generate[1].contents.length, 3);
    assert.doesNotMatch(requestText(calls.generate[1]), /7 derniers jours/);
    assert.doesNotMatch(JSON.stringify(calls.generate[1].systemInstruction), /search_history/);
    assert.equal(calls.sent.length, 2);
  });

  test('privé sans membre en base (numéro de l\'environnement seul) : repli sur les 16 messages', async () => {
    turnOn('memory.week');
    withDb((db) => db.exec('UPDATE members SET whatsapp_id = NULL WHERE id = 1'));
    process.env.GEMINI_AGENT_PRIVATE_JIDS = ALEX;

    const { runtime, calls } = makeRuntime([{ text: 'Un' }, { text: 'Deux' }]);

    await sayPrivate(runtime, ALEX, 'Premier');
    advance(60 * 1000);
    await sayPrivate(runtime, ALEX, 'Second');

    assert.equal(calls.generate[1].contents.length, 3);
    assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 0);
  });

  test('aucun numéro dans la base, dans ce qui part chez Google (hors message en cours) ni dans les journaux', async () => {
    turnOn('memory.week');

    const { runtime, calls } = makeRuntime([{ text: 'Je rappelle le 06 12 34 56 78' }, { text: 'Voilà' }, { text: 'NO_REPLY' }]);

    await sayPrivate(runtime, ALEX, 'Appelle @33600000002 ou le +33 6 12 34 56 78');
    advance(60 * 1000);
    await sayPrivate(runtime, ALEX, 'Merci');
    advance(60 * 1000);
    await sayGroup(runtime, BRUNO, 'Contacte @33600000001 sur 06 98 76 54 32');
    advance(60 * 1000);
    // Une mention du bot dans le groupe : le bloc des 7 jours du groupe part chez Google.
    await sayGroup(runtime, ALEX, 'résume', { mention: true });

    const groupBlock = calls.generate[2].contents.at(-1).parts[0].text;

    assert.match(groupBlock, /\| Bruno \| Contacte @membre sur \[numéro\]/);
    assert.doesNotMatch(JSON.stringify(calls.generate[2]), /\d{6,}|06 98|\+33/);

    const stored = JSON.stringify(sqlAll('SELECT text, norm_text FROM hk_conversation_log'));

    assert.doesNotMatch(stored, /\d{6,}/);
    assert.doesNotMatch(stored, /06 12 34 56 78|06 98 76 54 32|\+33/);
    assert.doesNotMatch(stored, /whatsapp\.net|@lid|@g\.us/);

    // Deuxième requête : le bloc de mémoire ne contient aucun numéro.
    const block = calls.generate[1].contents[0].parts[0].text.split('Message reçu')[0];

    assert.doesNotMatch(block, /\d{6,}|06 12 34|\+33/);

    // Journaux : aucun numéro ni identifiant.
    assert.doesNotMatch(logs.join('\n'), /3360000|1000000000|06 12 34|whatsapp\.net/);
  });
});
