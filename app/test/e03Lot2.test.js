// E03 lot 2 : garde des deux-points du cahier (C2), colonnes de mesure de hk_trace (B1), délai par appel de Gemini
// , ligne de l'état des mesures Langfuse .
//
// Tout est éteint par défaut : fonction absente du catalogue = éteinte, sans erreur. Aucun réseau, faux Gemini,
// numéros fictifs, base temporaire.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  INTERRUPTEUR_CAHIER_GARDE,
  cahierGardeAllumee,
  createAgentRuntime,
  delaiParAppel
} from '../src/agentRuntime.js';
import { chargerFonctions, fonctionsFile } from '../src/fonctions.js';
import { ligneMesuresLangfuse, statusReport } from '../src/systemReport.js';
import { createLangfuseExporter } from '../src/langfuse.js';
import { initializeTrace, migrerTrace } from '../src/trace.js';
import { OB_SCHEMA, addOperation, semerFonctions, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const GROUP = '120363000000000000@g.us';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const NOW = '2026-12-10T18:00:00+01:00';
const TOPIC = 'gestes.salle_de_bain_et_toilettes';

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

let dir;
let dbFile;
let counter = 0;
const saved = {};
const realConsole = {};
let avertissements = [];

const withDb = (fn) => {
  const handle = new DatabaseSync(dbFile);

  try { return fn(handle); } finally { handle.close(); }
};
const sqlAll = (query, ...params) => withDb((handle) => handle.prepare(query).all(...params).map((r) => ({ ...r })));
const switchTo = (name, enabled) => withDb((handle) => setSwitch(handle, name, enabled));

function monter(script = [], { ancien = true } = {}) {
  const calls = { generate: [], sent: [] };
  const queue = [...script];
  let envois = 0;

  async function fetchImpl(url, init = {}) {
    if (url.includes('/models?')) {
      return {
        ok: true,
        json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] })
      };
    }

    const body = JSON.parse(init.body);

    calls.generate.push(body);

    const tour = queue.shift() || { text: 'Réponse par défaut.' };

    // Appel muet : ne répond jamais, mais se termine quand l'appelant l'abandonne (comme fetch).
    if (tour.silence) {
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('abandon'), { name: 'AbortError' })));
      });
    }

    const parts = tour.calls
      ? tour.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
      : [{ text: typeof tour.text === 'function' ? tour.text(body) : tour.text }];

    return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
  }

  const runtime = createAgentRuntime({
    fetchImpl,
    sendMessage: async (jid, content) => {
      envois += 1;
      calls.sent.push({ jid, text: content.text });

      return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${envois}` } };
    },
    isConnected: () => true,
    groupJid: GROUP,
    botJids: () => [SOCK_USER.id, SOCK_USER.lid],
    dbFile
  });

  // Sans la table des fonctions, les anciens interrupteurs (ob_switches) font foi, comme dans les autres essais.
  if (ancien) repliAnciensNoms(dbFile);

  return { runtime, calls };
}

async function ecrire(runtime, text = 'Salut, ça va ?') {
  counter += 1;
  await runtime.handleMessage({
    key: { remoteJid: ALEX, fromMe: false, id: `L2P${counter}` },
    message: { conversation: text }
  }, text);
}

async function ecrireGroupe(runtime, text) {
  counter += 1;
  await runtime.handleMessage({
    key: { remoteJid: GROUP, fromMe: false, id: `L2G${counter}`, participant: ALEX_LID, participantAlt: ALEX },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: text }
  }, text);
}

const citationOf = (body) => body.contents.at(-1).parts.find((p) => p.functionResponse?.name === 'get_handbook_text')
  ?.functionResponse.response.citation;

beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
  dir = await mkdtemp(join(tmpdir(), 'hk-l2-'));
  dbFile = join(dir, 'test.sqlite');
  avertissements = [];

  const db = new DatabaseSync(dbFile);

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1)`);
  db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
    VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, '100000000000002@lid', 'verified', 0, 'x')`);
  addOperation(db);
  setSwitch(db, 'group.gate', true);
  setSwitch(db, 'handbook.read', true);
  db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
    ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
  db.close();

  for (const [nom, valeur] of Object.entries(BASE_ENV)) {
    saved[nom] = process.env[nom];
    process.env[nom] = valeur;
  }

  for (const nom of ['HOUSEKEEPER_BOT_JIDS', 'HOUSEKEEPER_FONCTIONS_FILE', 'HOUSEKEEPER_CONVERSATION_FILE']) {
    saved[nom] = process.env[nom];
    delete process.env[nom];
  }

  for (const niveau of ['log', 'warn', 'error']) {
    realConsole[niveau] = console[niveau];
    console[niveau] = niveau === 'warn' ? (...args) => avertissements.push(args.join(' ')) : () => {};
  }
});

afterEach(async () => {
  for (const [niveau, reel] of Object.entries(realConsole)) console[niveau] = reel;

  for (const [nom, valeur] of Object.entries(saved)) {
    if (valeur === undefined) delete process.env[nom];
    else process.env[nom] = valeur;
  }

  await rm(dir, { recursive: true, force: true });
});

// ============================================================
// C2 : GARDE DES DEUX-POINTS
// ============================================================

describe('C2 : garde des deux-points autour de la citation du cahier', () => {
  // Gemini reprend la citation puis ajoute une phrase avec deux-points.
  const reponseAvecDeuxPoints = (body) => `Voici les gestes.\n\n${citationOf(body)}\n\nÀ retenir : bon courage.`;
  const script = () => [
    { calls: [{ name: 'get_handbook_text', args: { topic: TOPIC } }] },
    { text: reponseAvecDeuxPoints }
  ];

  test('nom de l\'ancien interrupteur et fonction absente du catalogue', async () => {
    assert.equal(INTERRUPTEUR_CAHIER_GARDE, 'handbook.colon_guard');
    // Le catalogue livré ne la connaît pas encore : éteinte, sans erreur.
    assert.ok(!chargerFonctions(fonctionsFile()).some((fonction) => fonction.nom === 'cahier_garde'));
    assert.equal(withDb((handle) => cahierGardeAllumee(handle)), false);
  });

  test('éteinte (rien posé) : la réponse de Gemini part telle quelle, comme avant', async () => {
    const { runtime, calls } = monter(script());

    await ecrire(runtime, 'les gestes de la salle de bain');

    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0].text, reponseAvecDeuxPoints(calls.generate[1]));
    assert.ok(calls.sent[0].text.includes('À retenir : bon courage.'));
    assert.ok(!avertissements.some((ligne) => ligne.includes('cahier')));
  });

  test('éteinte explicitement : même résultat', async () => {
    switchTo(INTERRUPTEUR_CAHIER_GARDE, false);

    const { runtime, calls } = monter(script());

    await ecrire(runtime, 'les gestes de la salle de bain');
    assert.equal(calls.sent[0].text, reponseAvecDeuxPoints(calls.generate[1]));
  });

  test('allumée : le texte construit par le code remplace la réponse avec deux-points', async () => {
    switchTo(INTERRUPTEUR_CAHIER_GARDE, true);

    const { runtime, calls } = monter(script());

    await ecrire(runtime, 'les gestes de la salle de bain');

    const citation = citationOf(calls.generate[1]);

    assert.deepEqual(calls.sent, [{ jid: ALEX, text: citation }]);
    assert.ok(!calls.sent[0].text.includes(':'));
    assert.ok(avertissements.some((ligne) => ligne.includes('deux-points')));
    assert.equal(sqlAll("SELECT content FROM agent_turns WHERE role = 'model' ORDER BY id DESC LIMIT 1")[0].content, citation);
  });

  test('allumée : sans deux-points, la citation reprise est envoyée telle quelle', async () => {
    switchTo(INTERRUPTEUR_CAHIER_GARDE, true);

    const { runtime, calls } = monter([
      { calls: [{ name: 'get_handbook_text', args: { topic: TOPIC } }] },
      { text: (body) => `Voici les gestes.\n\n${citationOf(body)}\n\nBon courage !` }
    ]);

    await ecrire(runtime, 'les gestes de la salle de bain');

    assert.ok(calls.sent[0].text.startsWith('Voici les gestes.'));
    assert.ok(calls.sent[0].text.endsWith('Bon courage !'));
    assert.ok(!avertissements.some((ligne) => ligne.includes('deux-points')));
  });

  test('allumée : sans citation du cahier, un deux-points reste permis (aucune garde)', async () => {
    switchTo(INTERRUPTEUR_CAHIER_GARDE, true);

    const { runtime, calls } = monter([{ text: 'Il y a un point à noter : la poubelle.' }]);

    await ecrire(runtime);
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Il y a un point à noter : la poubelle.' }]);
  });

  describe('avec la table des fonctions (catalogue d\'essai)', () => {
    async function catalogue(avecFonction) {
      const fichier = join(dir, 'fonctions.json');
      const donnees = JSON.parse(readFileSync(fonctionsFile(), 'utf8'));

      if (avecFonction) {
        donnees.fonctions.push({
          nom: 'cahier_garde', libelle: 'garde du cahier', anciens: [INTERRUPTEUR_CAHIER_GARDE], variables: {}
        });
      }

      await writeFile(fichier, JSON.stringify(donnees));
      process.env.HOUSEKEEPER_FONCTIONS_FILE = fichier;
    }

    test('fonction absente du catalogue (cas livré) : éteinte, sans erreur', async () => {
      await catalogue(false);

      const { runtime, calls } = monter(script(), { ancien: false });

      semerFonctions(dbFile);

      await ecrire(runtime, 'les gestes de la salle de bain');
      assert.equal(calls.sent[0].text, reponseAvecDeuxPoints(calls.generate[1]));
      assert.equal(withDb((handle) => cahierGardeAllumee(handle)), false);
    });

    test('fonction au catalogue et éteinte : éteinte ; allumée : garde active', async () => {
      await catalogue(true);

      const arret = monter(script(), { ancien: false });

      semerFonctions(dbFile, { eteintes: ['cahier_garde'] });
      assert.equal(withDb((handle) => cahierGardeAllumee(handle)), false);

      await ecrire(arret.runtime, 'les gestes de la salle de bain');
      assert.equal(arret.calls.sent[0].text, reponseAvecDeuxPoints(arret.calls.generate[1]));

      withDb((handle) => handle.prepare("UPDATE sw_fonctions SET allumee = 1 WHERE nom = 'cahier_garde'").run());
      assert.equal(withDb((handle) => cahierGardeAllumee(handle)), true);

      const marche = monter(script(), { ancien: false });

      await ecrire(marche.runtime, 'les gestes de la salle de bain');
      assert.deepEqual(marche.calls.sent, [{ jid: ALEX, text: citationOf(marche.calls.generate[1]) }]);
    });

    test('catalogue illisible : éteinte, la réponse part comme avant', async () => {
      monter([], { ancien: false });
      semerFonctions(dbFile);
      await writeFile(join(dir, 'casse.json'), '{pas du json');
      process.env.HOUSEKEEPER_FONCTIONS_FILE = join(dir, 'casse.json');
      assert.equal(withDb((handle) => cahierGardeAllumee(handle)), false);
    });
  });
});

// ============================================================
// B1 : COLONNES DE MESURE DE hk_trace
// ============================================================

describe('B1 : colonnes filtre_motif et ecritures de hk_trace', () => {
  const lignes = () => sqlAll('SELECT channel, outcome, filtre_motif, ecritures FROM hk_trace ORDER BY rowid');

  test('migration additive, rejouable, sans toucher aux lignes existantes', () => {
    const db = new DatabaseSync(':memory:');

    // Table d'avant, telle qu'en production.
    db.exec(`CREATE TABLE hk_trace (
      trace_id TEXT PRIMARY KEY, received_at TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('private','group')),
      kind TEXT NOT NULL CHECK(kind IN ('text','voice','reaction')), outcome TEXT NOT NULL,
      reply_ms INTEGER, total_ms INTEGER NOT NULL, gemini_calls INTEGER NOT NULL,
      gemini_errors INTEGER NOT NULL, prompt_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL)`);
    db.exec("INSERT INTO hk_trace VALUES ('a', 'x', 'private', 'text', 'replied', 10, 20, 1, 0, 5, 6)");

    initializeTrace(db);
    initializeTrace(db);
    migrerTrace(db);

    const colonnes = db.prepare('PRAGMA table_info(hk_trace)').all().map((c) => c.name);

    assert.equal(colonnes.filter((nom) => nom === 'filtre_motif').length, 1);
    assert.equal(colonnes.filter((nom) => nom === 'ecritures').length, 1);
    assert.deepEqual({ ...db.prepare('SELECT * FROM hk_trace').get() }, {
      trace_id: 'a', received_at: 'x', channel: 'private', kind: 'text', outcome: 'replied', reply_ms: 10,
      total_ms: 20, gemini_calls: 1, gemini_errors: 0, prompt_tokens: 5, output_tokens: 6,
      filtre_motif: null, ecritures: null
    });
    db.close();
  });

  test('mesures_tri éteinte : les deux colonnes restent vides, même après une écriture', async () => {
    switchTo('trace.log', true);

    const { runtime } = monter([
      { calls: [{ name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } }] },
      { text: 'Je ne te rappellerai plus rien.' }
    ]);

    await ecrire(runtime, 'ne me rappelle plus rien');

    assert.equal(sqlAll('SELECT 1 FROM hk_reminder_preferences').length, 1);
    assert.deepEqual(lignes(), [{ channel: 'private', outcome: 'replied', filtre_motif: null, ecritures: null }]);
  });

  test('mesures_tri allumée : nombre d\'écritures réelles du message, zéro sans écriture', async () => {
    switchTo('trace.log', true);
    switchTo('gate.measure', true);

    const { runtime } = monter([
      { calls: [{ name: 'set_my_reminder_preference', args: { mode: 'mute', scope: 'permanent' } }] },
      { text: 'Je ne te rappellerai plus rien.' },
      { text: 'Rien à noter.' }
    ]);

    await ecrire(runtime, 'ne me rappelle plus rien');
    await ecrire(runtime, 'merci');

    assert.deepEqual(lignes(), [
      { channel: 'private', outcome: 'replied', filtre_motif: null, ecritures: 1 },
      { channel: 'private', outcome: 'replied', filtre_motif: null, ecritures: 0 }
    ]);
  });

  test('mesures_tri allumée, groupe : le motif du filtre est gardé (mot technique seulement)', async () => {
    switchTo('trace.log', true);
    switchTo('gate.measure', true);

    const { runtime } = monter([{ text: 'NO_REPLY' }]);

    await ecrireGroupe(runtime, 'la poubelle est pleine');

    const [ligne] = lignes();

    assert.equal(ligne.channel, 'group');
    assert.equal(ligne.filtre_motif, 'c1_lexicon');
    assert.match(ligne.filtre_motif, /^[a-z0-9_]+$/);
    assert.equal(ligne.ecritures, 0);
  });

  test('mesures_tri allumée sans suivi : aucune ligne', async () => {
    switchTo('gate.measure', true);

    const { runtime } = monter([{ text: 'Bonjour.' }]);

    await ecrire(runtime);
    assert.deepEqual(lignes(), []);
  });
});

// ============================================================
// D1 : DÉLAI PAR APPEL
// ============================================================

describe('D1 : délai par appel de Gemini (gemini_timeout_ms)', () => {
  async function fichier(contenu) {
    const chemin = join(dir, `conversation-${counter += 1}.json`);

    await writeFile(chemin, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));

    return chemin;
  }

  test('fichier absent, clé absente ou invalide : 25 000 ms, comme avant', async () => {
    assert.equal(delaiParAppel(join(dir, 'nexiste-pas.json')), 25000);
    assert.equal(delaiParAppel(await fichier({})), 25000);
    assert.equal(delaiParAppel(await fichier('{pas du json')), 25000);

    for (const valeur of [999, 60001, 0, -5, 12.5, '8000', null, true, [8000]]) {
      assert.equal(delaiParAppel(await fichier({ gemini_timeout_ms: valeur })), 25000, JSON.stringify(valeur));
    }
  });

  test('valeur entière de 1 000 à 60 000 : prise en compte', async () => {
    assert.equal(delaiParAppel(await fichier({ gemini_timeout_ms: 1000 })), 1000);
    assert.equal(delaiParAppel(await fichier({ gemini_timeout_ms: 8000 })), 8000);
    assert.equal(delaiParAppel(await fichier({ gemini_timeout_ms: 60000 })), 60000);
  });

  test('aucun fichier livré (config/conversation.json n\'existe pas encore) : 25 000 ms par défaut', () => {
    assert.equal(existsSync(join(process.env.HK_CONFIG_DIR || '/app/config', 'conversation.json')), false);
    assert.equal(delaiParAppel(), 25000);
  });

  test('variable d\'environnement du fichier prise en compte', async () => {
    process.env.HOUSEKEEPER_CONVERSATION_FILE = await fichier({ gemini_timeout_ms: 4000 });
    assert.equal(delaiParAppel(), 4000);
  });
});

// ============================================================
// LIGNE DE L'ÉTAT
// ============================================================

describe('ligne des mesures Langfuse dans l\'état du système', () => {
  const exporteur = (etat) => ({ etat: () => etat });

  test('éteinte, incomplète, active', () => {
    assert.equal(ligneMesuresLangfuse(exporteur({ allumee: false, pret: false }), {}), 'Mesures Langfuse éteintes.');
    assert.equal(ligneMesuresLangfuse(exporteur({ allumee: true, pret: false }), {}),
      'Mesures Langfuse allumées mais inactives, la configuration est incomplète.');
    assert.equal(ligneMesuresLangfuse(exporteur({ allumee: true, pret: true, envoyees: 12, echecs: 1, abandonnees: 0 }), {}),
      'Mesures envoyées 12, échecs 1.');
    assert.equal(ligneMesuresLangfuse(exporteur({ allumee: true, pret: true, envoyees: 2, echecs: 3, abandonnees: 4 }), {}),
      'Mesures envoyées 2, échecs 3, abandonnées 4.');
  });

  test('doute : éteintes, jamais d\'erreur ; aucun deux-points ni clé', () => {
    assert.equal(ligneMesuresLangfuse({ etat: () => { throw new Error('x'); } }, {}), 'Mesures Langfuse éteintes.');
    assert.equal(ligneMesuresLangfuse({}, {}), 'Mesures Langfuse éteintes.');

    for (const etat of [{ allumee: false }, { allumee: true, pret: false }, { allumee: true, pret: true, envoyees: 1, echecs: 0, abandonnees: 2 }]) {
      assert.ok(!ligneMesuresLangfuse(exporteur(etat), {}).includes(':'));
    }
  });
});

describe('B2 : la question écrite par l\'agent dans le groupe ouvre la suite pour la variante', () => {
  const FICHIER = () => join(process.env.HK_CONFIG_DIR || '/app/config', 'group_gate.json');

  async function avecVariante() {
    const config = JSON.parse(readFileSync(FICHIER(), 'utf8'));

    config.g4.followup_scope = 'question_ou_citation';

    const chemin = join(dir, 'group_gate.json');

    await writeFile(chemin, JSON.stringify(config));
    process.env.HOUSEKEEPER_GROUP_GATE_FILE = chemin;
  }

  afterEach(() => { delete process.env.HOUSEKEEPER_GROUP_GATE_FILE; });

  test('réponse du groupe qui se termine par un point d\'interrogation : « la cuisine » puis « oui » sont retenus', async () => {
    await avecVariante();

    const { runtime, calls } = monter([
      { text: 'Tu parles de la cuisine ou de la salle de bain ?' },
      { text: 'NO_REPLY' },
      { text: 'NO_REPLY' }
    ]);

    await ecrireGroupe(runtime, 'la poubelle est pleine');
    assert.equal(calls.generate.length, 1);
    assert.equal(calls.sent.length, 1);

    await ecrireGroupe(runtime, 'la cuisine');
    assert.equal(calls.generate.length, 2, '« la cuisine » après la question est retenu');

    await ecrireGroupe(runtime, 'oui');
    assert.equal(calls.generate.length, 3, '« oui » aussi, la question écrite est toujours attendue');
  });

  test('réponse sans question : la suite n\'est pas retenue dans la variante', async () => {
    await avecVariante();

    const { runtime, calls } = monter([{ text: 'C\'est noté.' }, { text: 'NO_REPLY' }]);

    await ecrireGroupe(runtime, 'la poubelle est pleine');
    assert.equal(calls.generate.length, 1);

    await ecrireGroupe(runtime, 'la cuisine');
    assert.equal(calls.generate.length, 1, 'ni question ni citation : ignoré');
  });

  test('configuration livrée : une question de l\'agent ne change rien au filtre d\'avant', async () => {
    const { runtime, calls } = monter([{ text: 'Laquelle ?' }, { text: 'NO_REPLY' }]);

    await ecrireGroupe(runtime, 'la poubelle est pleine');
    await ecrireGroupe(runtime, 'la cuisine');
    assert.equal(calls.generate.length, 2, 'comme avant, un message retenu ouvre la suite');
  });
});

describe('la page d\'état du runtime', () => {
  test('sans exporteur aucune ligne ; avec un exporteur éteint puis incomplet, la ligne dit où on en est', () => {
    monter([]);

    const exporteur = (lire) => createLangfuseExporter({ env: { LANGFUSE_SECRET_KEY_FILE: '/x' }, lire });
    const etat = (mesures) => withDb((handle) => statusReport(handle, { now: new Date(NOW), env: {}, mesures }));

    const sans = etat(null);

    assert.ok(!sans.includes('Langfuse'));

    // Interrupteur éteint : la page est exactement celle d'avant, avec ou sans exporteur, quel que soit son état.
    assert.equal(etat(exporteur(() => { throw new Error('absent'); })), sans);
    assert.equal(etat(exporteur(() => JSON.stringify({ base_url: 'https://cloud.langfuse.com', project_id: 'p' }))), sans);
    assert.ok(!sans.includes('Mesures'));

    switchTo('langfuse.export', true);
    switchTo('trace.log', true);
    assert.ok(etat(exporteur(() => { throw new Error('absent'); }))
      .includes('Mesures Langfuse allumées mais inactives, la configuration est incomplète.'));

    const complet = exporteur((chemin) => (chemin === '/x' ? 'sk-lf-x' : JSON.stringify({ base_url: 'https://cloud.langfuse.com', project_id: 'p' })));

    assert.ok(etat(complet).includes('Mesures envoyées 0, échecs 0.'));
    assert.ok(!etat(complet).includes('sk-lf-'));
  });
});

// Une réponse sans fin ne bloque pas le message : l'appel est coupé au délai du fichier .
describe('D1 : l\'appel muet est coupé au délai configuré', () => {
  test('1 000 ms, puis une réponse d\'erreur est envoyée sans attendre 25 secondes', async () => {
    const chemin = join(dir, 'conversation.json');

    await writeFile(chemin, JSON.stringify({ gemini_timeout_ms: 1000 }));
    process.env.HOUSEKEEPER_CONVERSATION_FILE = chemin;

    const { runtime, calls } = monter([{ silence: true }, { silence: true }, { silence: true }, { silence: true }]);
    const debut = process.hrtime.bigint();

    await ecrire(runtime);

    assert.ok(Number(process.hrtime.bigint() - debut) / 1e6 < 20000, 'bien en dessous du délai de 25 secondes par appel');
    assert.ok(calls.generate.length >= 1);
    assert.ok(calls.sent.length <= 1);
  });
});
