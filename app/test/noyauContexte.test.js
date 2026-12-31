// Cœur d'agent, contexte (fonction contexte_complet) : état du foyer, fil unifié, message cité, ✅ et boutons
// en mémoire, secours qui nomme ce qui est noté. Faux Gemini, faux envoi WhatsApp, base temporaire. Aucun réseau,
// numéros, identifiants et phrases inventés.

import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { RECOVERY_TEXT, createAgentRuntime, texteSecours } from '../src/agentRuntime.js';
import { buildWeekContext, messageRef } from '../src/conversationMemory.js';
import { declarationContext } from '../src/declarationState.js';
import { ETAT_MAX_CHARS, lireEtatFoyer } from '../src/noyau/etatFoyer.js';
import { CONTEXTE_MAX_CHARS, FIL_MAX_CHARS, contexteCitation, extraireCitation, lireFil } from '../src/noyau/fil.js';
import {
  CONFIG_DIR, FIXTURES, OB_SCHEMA, addOperation, semerFonctions
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BOT = '33600000009@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-29T14:05:00+01:00'; // mardi, grand ménage du 27/12 au 02/01
const HIER = '2026-12-28T10:00:00.000Z';

// Phrases témoins placées dans le privé de Bruno : elles ne doivent sortir nulle part ailleurs.
const TEMOINS = ['ZEBRE-MEMOIRE-BRUNO', 'ZEBRE-LIVRAISON-BRUNO', 'ZEBRE-PREFERENCE-BRUNO'];

const ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false',
  HOUSEKEEPER_REACTIONS_FILE: join(CONFIG_DIR, 'reactions.json')
};

let dir;
let dbFile;
let modele;
let counter = 0;
let catalogueAvec;
let catalogueSans;
const saved = {};
const realConsole = {};

function withDb(work) {
  const db = new DatabaseSync(dbFile);
  try { return work(db); } finally { db.close(); }
}

const lignes = (sql, ...args) => withDb((db) => db.prepare(sql).all(...args).map((r) => ({ ...r })));
const run = (sql, ...args) => withDb((db) => db.prepare(sql).run(...args));

function fonction(nom, allumee) {
  run('UPDATE sw_fonctions SET allumee = ? WHERE nom = ?', allumee ? 1 : 0, nom);
}

function tache(dimanche, samedi, code, qui, statut = 'pending') {
  run(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at,
    completed_at, completed_by) VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`,
  `cleaning:${dimanche}:${code}`, code, qui, `${samedi}T12:00:00+01:00`, statut,
  statut === 'completed' ? '2026-12-28T12:00:00+01:00' : null, statut === 'completed' ? qui : null);
}

function livraison(messageId, { membre = 1, taches = [], corps = 'Rappel inventé.', kind = 'cleaning_reminder', le = HIER } = {}) {
  const groupe = kind === 'cleaning_announcement';

  run(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
    fingerprint, body, preference_applies, status, message_id, created_at, updated_at, sent_at)
    VALUES (?, ?, ?, ?, '2026-12-27', '2026-12-28', ?, 'f', ?, ?, 'sent', ?, 'x', 'x', ?)`,
  `prod:test:${messageId}`, kind, groupe ? 'group' : 'member', groupe ? null : membre,
  JSON.stringify(taches.map((code) => `cleaning:2026-12-27:${code}`)), corps,
  kind === 'cleaning_reminder' ? 1 : 0, messageId, le);
}

// Beaucoup d'échanges privés d'Alex, en une seule transaction.
function beaucoup() {
  withDb((db) => {
    const ajout = db.prepare(`INSERT INTO hk_conversation_log (scope, conversation_member_id, author_member_id, msg_ref,
      text, norm_text, created_at) VALUES ('private', 1, 1, ?, ?, 'x', ?)`);

    db.exec('BEGIN');
    for (let i = 0; i < 400; i += 1) ajout.run(`serie${i}`, `ligne ${i} ${'x'.repeat(300)}`, HIER);
    db.exec('COMMIT');
  });
}

function memoire(scope, conversation, auteur, texte, le = HIER) {
  counter += 1;
  run(`INSERT INTO hk_conversation_log (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text,
    created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, scope, conversation, auteur, `essai${counter}`, texte, texte, le);
}

// La base de départ est construite une seule fois (les écritures une à une sont lentes), puis copiée à chaque essai.
before(async () => {
  modele = await mkdtemp(join(tmpdir(), 'hk-noyau-modele-'));
  dbFile = join(modele, 'modele.sqlite');

  const ancien = process.env.HOUSEKEEPER_FONCTIONS_FILE;
  process.env.HOUSEKEEPER_FONCTIONS_FILE = await ecrireCatalogue(join(modele, 'avec.json'), true);
  semer();
  process.env.HOUSEKEEPER_FONCTIONS_FILE = ancien ?? '';
  if (ancien === undefined) delete process.env.HOUSEKEEPER_FONCTIONS_FILE;
});

after(async () => {
  await rm(modele, { recursive: true, force: true });
});

// Le catalogue réel, sans ou avec l'entrée de la fonction (config/fonctions.json n'est pas modifié).
async function ecrireCatalogue(fichier, avec) {
  const reel = JSON.parse(readFileSync(join(CONFIG_DIR, 'fonctions.json'), 'utf8')).fonctions
    .filter((f) => f.nom !== 'contexte_complet');
  const entree = { nom: 'contexte_complet', libelle: 'contexte complet', anciens: ['context.full'], variables: {} };

  await writeFile(fichier, JSON.stringify({ fonctions: avec ? [...reel, entree] : reel }));

  return fichier;
}

function semer() {
  withDb((db) => {
    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    addOperation(db);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, NULL, 'verified', 0, 'x'), (3, NULL, 'verified', 0, 'x')`);
  });
  semerFonctions(dbFile, { eteintes: ['contexte_complet'] });

  // Grand ménage en cours (27/12) et précédent (13/12, une tâche de Bruno jamais faite : un retard privé).
  tache('2026-12-13', '2026-12-19', 'kitchen', 'Bruno');
  tache('2026-12-13', '2026-12-19', 'toilets', 'Alex', 'completed');
  tache('2026-12-27', '2027-01-02', 'kitchen', 'Alex');
  tache('2026-12-27', '2027-01-02', 'toilets', 'Alex');
  tache('2026-12-27', '2027-01-02', 'common', 'Bruno');

  livraison('MSG-RAPPEL', { taches: ['kitchen', 'toilets'], corps: 'Alex, il te reste la cuisine et les toilettes.' });
  livraison('MSG-BRUNO', { membre: 2, taches: ['common'], corps: 'ZEBRE-LIVRAISON-BRUNO pour le salon.' });
  livraison('MSG-ANNONCE', { kind: 'cleaning_announcement', taches: ['kitchen'], corps: 'Annonce inventée du grand ménage.' });

  memoire('private', 2, 2, 'ZEBRE-MEMOIRE-BRUNO je serai absent');
  memoire('private', 1, 1, 'Message privé ancien d\'Alex');
  memoire('group', null, 3, 'Parole de Chris au groupe');
  memoire('group', null, 1, 'Parole d\'Alex au groupe');
  memoire('group', null, null, 'Publication de l\'agent au groupe');
  run(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, reason, source_message_key, created_at)
    VALUES (?, 'mute', 'permanent', 'ZEBRE-PREFERENCE-BRUNO', 'k', 'x')`, BRUNO);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-noyau-'));
  dbFile = join(dir, 'test.sqlite');
  await copyFile(join(modele, 'modele.sqlite'), dbFile);
  catalogueSans = await ecrireCatalogue(join(dir, 'sans.json'), false);
  catalogueAvec = await ecrireCatalogue(join(dir, 'avec.json'), true);

  for (const [key, value] of Object.entries({ ...ENV, HOUSEKEEPER_FONCTIONS_FILE: catalogueAvec })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }

  for (const level of ['log', 'warn', 'error']) {
    realConsole[level] = console[level];
    console[level] = () => {};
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

function makeRuntime(script = [], { failAfter = null } = {}) {
  const calls = { generate: [], brut: [], sent: [] };
  const queue = [...script];

  async function fetchImpl(url, init = {}) {
    if (url.includes('/models?')) {
      return { ok: true, json: async () => ({ models: [{
        name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
    }

    calls.brut.push(init.body);
    calls.generate.push(JSON.parse(init.body));

    if (failAfter !== null && calls.generate.length > failAfter) {
      return { ok: false, status: 503, json: async () => ({}) };
    }

    const turn = queue.shift() || { text: 'Réponse inventée.' };
    const parts = turn.calls
      ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
      : [{ text: turn.text }];

    return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
  }

  const runtime = createAgentRuntime({
    fetchImpl,
    sendMessage: async (jid, content) => {
      counter += 1;
      calls.sent.push({ jid, content, text: content.text });
      return { key: { id: `ENVOI${counter}` } };
    },
    isConnected: () => true,
    groupJid: GROUP,
    botJids: [BOT],
    dbFile,
    clock: () => new Date(NOW)
  });

  return { runtime, calls };
}

const secondes = () => Math.floor(Date.parse(NOW) / 1000);

async function ask(runtime, texte, { jid = ALEX, cite = null, citeTexte = 'texte cité' } = {}) {
  counter += 1;
  await runtime.handleMessage({
    key: { remoteJid: jid, fromMe: false, id: `IN${counter}` },
    messageTimestamp: secondes(),
    message: cite
      ? { extendedTextMessage: { text: texte, contextInfo: { stanzaId: cite, quotedMessage: { conversation: citeTexte } } } }
      : { conversation: texte }
  }, texte);
}

async function askGroup(runtime, texte, { cite = null } = {}) {
  counter += 1;
  await runtime.handleMessage({
    key: { remoteJid: GROUP, fromMe: false, id: `IN${counter}`, participant: ALEX_LID },
    messageTimestamp: secondes(),
    message: {
      extendedTextMessage: {
        text: texte,
        contextInfo: { mentionedJid: [BOT], ...(cite ? { stanzaId: cite, quotedMessage: { conversation: 'cité' } } : {}) }
      }
    }
  }, texte);
}

const dernierTexte = (body) => body.contents.at(-1).parts[0].text;

describe('contexte_complet éteinte : requête inchangée', () => {
  async function corps(catalogue) {
    process.env.HOUSEKEEPER_FONCTIONS_FILE = catalogue;
    const { runtime, calls } = makeRuntime([{ text: 'Bien reçu.' }]);
    await ask(runtime, 'c\'est quoi ça, j\'ai fait la cuisine ?', { cite: 'MSG-RAPPEL' });

    return calls;
  }

  test('contenu identique, octet pour octet, à la construction d\'avant', async () => {
    const texte = 'c\'est quoi ça, j\'ai fait la cuisine ?';
    const attendu = withDb((db) => {
      const semaine = buildWeekContext(db, { isGroup: false, memberId: 1, nowMs: Date.parse(NOW), search: true });
      const etat = declarationContext(db, 'Alex', new Date(NOW));

      return `Conversation privée avec un membre authentifié.\n\n${semaine.text}\n\n${etat}\n\nMessage reçu :\n${texte}`;
    });
    const calls = await corps(catalogueAvec);

    assert.equal(calls.generate[0].contents.length, 1);
    assert.equal(calls.generate[0].contents[0].parts[0].text, attendu);
    assert.ok(!/État du foyer|Fil de cette personne|répond à ce message/.test(calls.brut[0]));
  });

  test('fonction absente du catalogue ou éteinte en base : mêmes octets', async () => {
    const copie = join(dir, 'copie.sqlite');
    withDb((db) => db.exec(`VACUUM INTO '${copie}'`));
    const avec = (await corps(catalogueAvec)).brut[0];
    dbFile = copie;
    const sans = (await corps(catalogueSans)).brut[0];

    assert.equal(avec, sans);
  });

  test('allumée en base mais absente du catalogue : éteinte', async () => {
    fonction('contexte_complet', true);
    const calls = await corps(catalogueSans);

    assert.ok(!calls.brut[0].includes('État du foyer'));
  });

  test('aucun ✅ ni bouton écrit en mémoire, secours d\'avant', async () => {
    const { runtime, calls } = makeRuntime(
      [{ calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] }], { failAfter: 1 }
    );
    await ask(runtime, 'j\'ai fait la cuisine');

    assert.equal(lignes("SELECT * FROM hk_conversation_log WHERE msg_ref LIKE 'ok:%' OR msg_ref LIKE 'btn:%'").length, 0);
    assert.ok(calls.sent.some((s) => s.text === RECOVERY_TEXT));
  });
});

describe('contexte_complet allumée', () => {
  beforeEach(() => fonction('contexte_complet', true));

  test('« oui » : état daté, numéroté, et fil, sans historique en double', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Bien.' }]);
    await ask(runtime, 'oui');

    const texte = dernierTexte(calls.generate[0]);

    assert.equal(calls.generate[0].contents.length, 1);
    assert.match(texte, /État du foyer enregistré par l'application/);
    assert.match(texte, /F1 Nous sommes mardi 29 décembre 2026, il est 14 h 05 à Paris\./);
    assert.match(texte, /F2 La personne qui écrit est Alex\./);
    assert.match(texte, /La cuisine, tour de Alex, à faire, échéance samedi 2 janvier\./);
    assert.match(texte, /Planning des volets sur sept jours/);
    assert.match(texte, /Fil de cette personne/);
    assert.match(texte, /rappel automatique en privé|rappel automatique \|/);
    assert.match(texte, /\[état actuel, la cuisine de Alex \(à faire\)/);
    assert.match(texte, /Publication de l'agent au groupe/);
    assert.match(texte, /Parole d'Alex au groupe/);
    assert.ok(!texte.includes('Parole de Chris au groupe'));
    assert.ok(texte.endsWith('Message reçu :\noui'));
  });

  test('« c\'est quoi ça » en citant un rappel : le message et ses tâches', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Ton rappel.' }]);
    await ask(runtime, 'c\'est quoi ça', { cite: 'MSG-RAPPEL' });

    const texte = dernierTexte(calls.generate[0]);

    assert.match(texte, /Le message reçu répond à ce message déjà envoyé par l'agent/);
    assert.match(texte, /Tâches visées par ce message, état actuel, la cuisine de Alex \(à faire\), les toilettes de Alex \(à faire\)\./);
    // « c'est quoi ça » ne doit pas mener au cahier de ménage.
    assert.match(texte, /Une question sur ce message se répond avec ce texte et l'état du foyer, sans le cahier de ménage/);
  });

  test('« fait » en citant un rappel, dans le groupe aussi pour une annonce', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Vu.' }]);
    await askGroup(runtime, 'fait', { cite: 'MSG-ANNONCE' });

    assert.equal(calls.generate.length, 1);
    assert.match(dernierTexte(calls.generate[0]), /Annonce inventée du grand ménage[\s\S]*la cuisine de Alex \(à faire\)/);
  });

  test('citation inconnue : le texte que WhatsApp joint, sans tâche', () => {
    const bloc = withDb((db) => contexteCitation(db, {
      content: { extendedTextMessage: { text: 'fait', contextInfo: { stanzaId: 'X', quotedMessage: { conversation: 'Vieux message' } } } },
      isGroup: false, memberId: 1, groupJid: GROUP, now: new Date(NOW)
    }));

    assert.match(bloc.text, /répond à ce message « Vieux message »/);
    assert.equal(extraireCitation({ conversation: 'sans citation' }), null);
  });

  test('message d\'un membre cité dans le groupe : joint seulement s\'il a été retenu, ou s\'il est de l\'agent', () => {
    const citer = (id, auteur, { isGroup = true } = {}) => withDb((db) => contexteCitation(db, {
      content: { extendedTextMessage: { text: 'hein', contextInfo: {
        stanzaId: id, participant: auteur, ...(isGroup ? {} : { remoteJid: GROUP }),
        quotedMessage: { conversation: 'PHRASE-DU-GROUPE' } } } },
      isGroup, memberId: 1, groupJid: GROUP, botJids: [BOT], now: new Date(NOW)
    }));

    assert.equal(citer('NON-RETENU', BRUNO), null);
    assert.equal(citer('NON-RETENU', BRUNO, { isGroup: false }), null);
    assert.equal(citer('NON-RETENU', undefined), null);
    run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, 'x', 'traité')", `${GROUP}:RETENU`, GROUP);
    assert.match(citer('RETENU', BRUNO).text, /PHRASE-DU-GROUPE/);
    assert.match(citer('RETENU', BRUNO, { isGroup: false }).text, /PHRASE-DU-GROUPE/);
    assert.match(citer('REPONSE', BOT.replace('@', ':12@')).text, /PHRASE-DU-GROUPE/);
  });

  test('plafond général : accords, décisions, remplacements et préférences passent avant l\'historique', () => {
    run(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, source_message_key, created_at)
      VALUES (?, 'mute', 'permanent', '2026-12-01', 'essai', 'x')`, ALEX);

    withDb((db) => {
      const lire = (maxChars) => lireEtatFoyer(db, {
        memberId: 1, memberName: 'Alex', ownerJid: ALEX, now: new Date(NOW), maxChars
      });
      const entier = lire(ETAT_MAX_CHARS).text;
      const court = lire(700);

      assert.match(entier, /Préférences de cette personne/);
      assert.match(court.text, /Préférences de cette personne/);
      assert.ok(court.text.length <= 700, String(court.text.length));
      assert.ok(!court.text.includes('Grand ménage précédent'), court.text);
      assert.deepEqual(court.faits.map((f) => f.id), court.faits.map((_, i) => `F${i + 1}`));
    });
  });

  test('réponse en privé à un groupe étranger : rien', () => {
    const bloc = withDb((db) => contexteCitation(db, {
      content: { extendedTextMessage: { text: 'hein', contextInfo: {
        stanzaId: 'X', remoteJid: '120363999999999999@g.us', quotedMessage: { conversation: 'Ailleurs' } } } },
      isGroup: false, memberId: 1, groupJid: GROUP, now: new Date(NOW)
    }));

    assert.equal(bloc, null);
  });

  test('confidentialité : rien de Bruno chez Alex ni dans le groupe', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Oui.' }, { text: 'Oui.' }]);
    await ask(runtime, 'qu\'est-ce que Bruno doit faire', { cite: 'MSG-BRUNO', citeTexte: 'ZEBRE-LIVRAISON-BRUNO' });
    await askGroup(runtime, 'qui fait quoi', { cite: 'MSG-BRUNO' });

    assert.equal(calls.generate.length, 2);

    for (const body of calls.brut) {
      for (const temoin of TEMOINS) assert.ok(!body.includes(temoin), temoin);
      // La cuisine de Bruno du cycle précédent est un retard : privé de Bruno.
      assert.ok(!body.includes('La cuisine, tour de Bruno'));
    }

    const groupe = dernierTexte(calls.generate[1]);

    assert.ok(!/Retard|en retard|Préférences|Message privé ancien/.test(groupe));
    assert.ok(!groupe.includes('Grand ménage précédent'));
    assert.match(groupe, /Fil du groupe/);
  });

  test('Bruno voit son propre retard et sa préférence, pas le privé d\'Alex', () => {
    const { etat, fil } = withDb((db) => ({
      etat: lireEtatFoyer(db, { memberId: 2, memberName: 'Bruno', ownerJid: BRUNO, now: new Date(NOW) }),
      fil: lireFil(db, { isGroup: false, memberId: 2, now: new Date(NOW) })
    }));

    assert.match(etat.text, /La cuisine, tour de Bruno, à faire, échéance samedi 19 décembre, en retard\./);
    assert.match(etat.text, /en pause aujourd'hui/);
    assert.match(fil.text, /ZEBRE-MEMOIRE-BRUNO/);
    assert.ok(!(etat.text + fil.text).includes('Message privé ancien'));
  });

  test('après l\'échéance, la tâche ouverte d\'un autre disparaît, la sienne reste', () => {
    const texte = withDb((db) => lireEtatFoyer(db, {
      memberId: 1, memberName: 'Alex', ownerJid: ALEX, now: new Date('2027-01-03T10:00:00+01:00')
    }).text);

    assert.match(texte, /La cuisine, tour de Alex/);
    assert.ok(!texte.includes('Le salon et les espaces communs, tour de Bruno'));
  });

  test('plafonds et lecture seule', () => {
    beaucoup();

    withDb((db) => {
      const avant = db.prepare('SELECT total_changes() AS n').get().n;
      const etat = lireEtatFoyer(db, { memberId: 1, memberName: 'Alex', ownerJid: ALEX, now: new Date(NOW) });
      const fil = lireFil(db, { isGroup: false, memberId: 1, now: new Date(NOW), search: true });

      assert.ok(etat.text.length <= ETAT_MAX_CHARS);
      assert.ok(fil.text.length <= FIL_MAX_CHARS + 500);
      assert.ok(fil.omitted > 0);
      assert.match(fil.text, /search_history/);
      assert.equal(db.prepare('SELECT total_changes() AS n').get().n, avant);
      assert.deepEqual(etat.faits.map((f) => f.id), etat.faits.map((_, i) => `F${i + 1}`));
    });
  });

  test('fil long : la requête reste sous le plafond, l\'état entier est gardé', async () => {
    beaucoup();
    const { runtime, calls } = makeRuntime([{ text: 'Oui.' }]);
    await ask(runtime, 'oui');

    const texte = dernierTexte(calls.generate[0]);

    assert.ok(texte.length <= CONTEXTE_MAX_CHARS + 1000);
    assert.match(texte, /Planning des volets sur sept jours/);
  });

  test('✅ d\'un message écrit gardé en mémoire, puis visible au tour suivant', async () => {
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] },
      { text: 'NO_REPLY' },
      { text: 'Oui.' }
    ]);
    await ask(runtime, 'j\'ai fait la cuisine');
    await ask(runtime, 'oui ?');

    const coches = lignes("SELECT text FROM hk_conversation_log WHERE msg_ref LIKE 'ok:%'");

    assert.deepEqual(coches.map((c) => c.text), ['✅ posé sur le message pour confirmer la cuisine.']);
    assert.match(dernierTexte(calls.generate.at(-1)), /\| ✅ en privé \| ✅ posé sur le message pour confirmer la cuisine/);
  });

  test('réaction ✅ sur un rappel : gardée, sans doublon au rejeu', async () => {
    livraison('MSG-UNE', { taches: ['kitchen'] });
    const { runtime } = makeRuntime();
    const reaction = {
      key: { remoteJid: ALEX, fromMe: false, id: 'REA1' },
      messageTimestamp: secondes(),
      message: { reactionMessage: { key: { id: 'MSG-UNE', fromMe: true, remoteJid: ALEX }, text: '✅' } }
    };
    await runtime.handleReaction(reaction);
    await runtime.handleReaction(reaction);

    assert.equal(lignes("SELECT * FROM hk_conversation_log WHERE msg_ref LIKE 'ok:%'").length, 1);
  });

  test('appui sur un bouton : l\'appui et le ✅ gardés, sans doublon', async () => {
    const { runtime } = makeRuntime();
    const appui = {
      key: { remoteJid: ALEX, fromMe: false, id: 'BTN1' },
      messageTimestamp: secondes(),
      message: { buttonsResponseMessage: { selectedButtonId: 'hk:done:kitchen', contextInfo: { stanzaId: 'MSG-RAPPEL' } } }
    };
    await runtime.handleButton(appui);
    await runtime.handleButton(appui);

    const gardes = lignes(`SELECT author_member_id, text FROM hk_conversation_log
      WHERE msg_ref LIKE 'btn:%' OR msg_ref LIKE 'ok:%' ORDER BY id`);

    assert.deepEqual(gardes, [
      { author_member_id: 1, text: 'Appui sur le bouton « fait » pour la cuisine, noté.' },
      { author_member_id: null, text: '✅ posé sur le message pour confirmer la cuisine.' }
    ]);
  });

  test('secours : il nomme ce qui est noté, sans deux-points', async () => {
    const { runtime, calls } = makeRuntime(
      [{ calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] }], { failAfter: 1 }
    );
    await ask(runtime, 'j\'ai fait la cuisine');

    const textes = calls.sent.map((s) => s.text).filter(Boolean);

    assert.deepEqual(textes, ['C’est noté comme fait pour la cuisine. Je n’ai pas pu terminer ma réponse.']);
    assert.ok(!textes.join('').includes(':'));
  });

  test('secours : préférence, annulation, et rien de nommable', () => {
    assert.equal(texteSecours({ ecrits: ['set_my_reminder_preference'] }),
      'J’ai enregistré ta préférence de rappel. Je n’ai pas pu terminer ma réponse.');
    assert.equal(texteSecours({ cancelCovers: ['cleaning:cleaning:2026-12-27:toilets:g1'], doneFailures: 0 }),
      'L’annulation est notée pour les toilettes. Je n’ai pas pu terminer ma réponse.');
    assert.equal(texteSecours({ ecrits: ['outil_inconnu'] }), RECOVERY_TEXT);
    assert.ok(!RECOVERY_TEXT.includes(':'));
  });

  test('rejeu du même message : une seule requête', async () => {
    const { runtime, calls } = makeRuntime();
    const message = { key: { remoteJid: ALEX, fromMe: false, id: 'MEME' }, messageTimestamp: secondes(),
      message: { conversation: 'oui' } };
    await runtime.handleMessage(message, 'oui');
    await runtime.handleMessage(message, 'oui');

    assert.equal(calls.generate.length, 1);
    assert.equal(lignes('SELECT * FROM hk_conversation_log WHERE msg_ref = ?', messageRef('in', ALEX, 'MEME')).length, 1);
  });
});
