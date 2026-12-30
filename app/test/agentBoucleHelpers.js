// Aides des essais de la boucle proactive et des rafales. Pas un fichier de test. Faux Gemini, faux envoi WhatsApp,
// base temporaire. Aucun réseau, numéros, identifiants et phrases inventés.
//
// HK_BOUCLE_SRC : dossier « src » d'un autre arbre, pour comparer les requêtes avant et après (agentBoucleInertie).

import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { CONFIG_DIR, FIXTURES, OB_SCHEMA, addOperation, semerFonctions } from './obligationsHelpers.js';

const { createAgentRuntime } = await import(process.env.HK_BOUCLE_SRC
  ? pathToFileURL(join(process.env.HK_BOUCLE_SRC, 'agentRuntime.js')).href
  : '../src/agentRuntime.js');

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

export const ALEX = '33600000001@s.whatsapp.net';
export const BRUNO = '33600000002@s.whatsapp.net';
export const CHRIS = '33600000003@s.whatsapp.net';
export const ALEX_LID = '100000000000001@lid';
export const BOT = '33600000009@s.whatsapp.net';
export const GROUP = '120363000000000000@g.us';
export const NOW = '2026-12-29T09:50:00+01:00'; // mardi, grand ménage du 27/12 au 02/01
export const HIER = '2026-12-28T10:00:00.000Z';

export const ENTREES = Object.freeze({
  agent_proactif: { nom: 'agent_proactif', libelle: 'agent proactif', anciens: ['agent.proactive'], variables: {} },
  rafales: {
    nom: 'rafales', libelle: 'une seule réponse à plusieurs messages rapprochés', anciens: ['messages.burst'],
    variables: {}
  },
  demandes: { nom: 'demandes', libelle: 'demandes', anciens: ['requests.keep'], variables: {} },
  comptes_justes: { nom: 'comptes_justes', libelle: 'comptes justes', anciens: ['comptes.justes'], variables: {} }
});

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
  HOUSEKEEPER_REACTIONS_FILE: join(CONFIG_DIR, 'reactions.json'),
  HOUSEKEEPER_CONVERSATION_FILE: '/nexiste-pas.json'
};

// Catalogue réel sans les deux fonctions essayées ici, plus celles demandées (config/fonctions.json n'est pas modifié).
async function ecrireCatalogue(fichier, avec) {
  const reel = JSON.parse(readFileSync(join(CONFIG_DIR, 'fonctions.json'), 'utf8')).fonctions
    .filter((f) => !(f.nom in ENTREES));

  await writeFile(fichier, JSON.stringify({ fonctions: [...reel, ...avec.map((nom) => ENTREES[nom])] }));
}

// Environnement d'un essai : base neuve, catalogue, variables, console muette.
export async function preparer({ catalogue = [], allumees = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hk-boucle-'));
  const dbFile = join(dir, 'test.sqlite');
  const fichier = join(dir, 'fonctions.json');
  const saved = {};
  const realConsole = {};

  await ecrireCatalogue(fichier, catalogue);

  for (const [key, value] of Object.entries({ ...ENV, HOUSEKEEPER_FONCTIONS_FILE: fichier })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }

  for (const level of ['log', 'warn', 'error']) {
    realConsole[level] = console[level];
    console[level] = () => {};
  }

  function withDb(work) {
    const db = new DatabaseSync(dbFile);

    try { return work(db); } finally { db.close(); }
  }

  const lignes = (sql, ...args) => withDb((db) => db.prepare(sql).all(...args).map((r) => ({ ...r })));
  const run = (sql, ...args) => withDb((db) => db.prepare(sql).run(...args));

  withDb((db) => {
    // Une seule transaction : les écritures une à une sont lentes.
    db.exec('PRAGMA synchronous = OFF');
    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    addOperation(db);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, NULL, 'verified', 0, 'x'), (3, NULL, 'verified', 0, 'x')`);
  });
  // Ces fonctions sont éteintes par défaut dans les essais : « allumees » les allume.
  semerFonctions(dbFile, { eteintes: Object.keys(ENTREES).filter((nom) => !allumees.includes(nom)), allumees });

  for (const [code, qui] of [['kitchen', 'Alex'], ['toilets', 'Alex'], ['common', 'Bruno'], ['mop', 'Chris']]) {
    run(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2027-01-02T12:00:00+01:00', 'pending', 1, 'x', 'x')`, `cleaning:2026-12-27:${code}`, code, qui);
  }

  return {
    dir, dbFile, withDb, lignes, run,
    async fermer() {
      for (const [level, real] of Object.entries(realConsole)) console[level] = real;

      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await rm(dir, { recursive: true, force: true });
    },
    copier: (vers) => copyFile(dbFile, vers)
  };
}

// Minuteries commandées à la main.
export function fausseMinuterie() {
  const posees = new Map();
  let id = 0;

  return {
    poser(fn, ms) {
      id += 1;
      posees.set(id, { fn, ms });
      return id;
    },
    annuler(handle) { posees.delete(handle); },
    delais: () => [...posees.values()].map((p) => p.ms),
    sonner() {
      for (const [handle, p] of [...posees]) {
        posees.delete(handle);
        p.fn();
      }
    }
  };
}

// script : réponses de Gemini dans l'ordre ({ text }, { calls }, { decision }, { status }, ou une fonction de la
// requête). Vide : « Réponse inventée ».
export function agent(env, script = [], {
  horloge = { t: new Date(NOW) }, connecte = () => true, minuteries = fausseMinuterie(),
  modeles = ['gemini-4-hydrogen', 'gemini-3.8-flash']
} = {}) {
  const calls = { urls: [], generate: [], sent: [] };
  const queue = [...script];
  let envois = 0;

  async function fetchImpl(url, init = {}) {
    calls.urls.push(url.replace(/^.*\/v1beta/, ''));

    if (url.includes('/models?')) {
      return { ok: true, json: async () => ({
        models: modeles.map((m) => ({ name: `models/${m}`, supportedGenerationMethods: ['generateContent'] }))
      }) };
    }

    calls.generate.push(JSON.parse(init.body));

    let turn = queue.shift() || { text: 'Réponse inventée.' };

    // Une fonction peut rendre une promesse : un appel Gemini qui dure.
    if (typeof turn === 'function') turn = await turn(calls.generate.at(-1));

    if (turn.status) return { ok: false, status: turn.status, json: async () => ({}) };
    if (turn.avant) turn.avant();

    const parts = turn.calls
      ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
      : [{ text: turn.decision ? JSON.stringify(turn.decision) : turn.text }];

    return { ok: true, json: async () => ({
      candidates: [{ finishReason: 'STOP', content: { parts } }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 }
    }) };
  }

  const runtime = createAgentRuntime({
    fetchImpl,
    sendMessage: async (jid, content) => {
      envois += 1;
      calls.sent.push({ jid, text: content.text, react: content.react?.text });
      return { key: { id: `ENVOI${envois}` } };
    },
    isConnected: connecte,
    groupJid: GROUP,
    botJids: [BOT],
    dbFile: env.dbFile,
    clock: () => new Date(horloge.t),
    minuteries
  });

  return { runtime, calls, horloge, minuteries, queue };
}

export const secondes = () => Math.floor(Date.parse(NOW) / 1000);

export function prive(id, texte, jid = ALEX) {
  return {
    key: { remoteJid: jid, fromMe: false, id },
    messageTimestamp: secondes(),
    message: { conversation: texte }
  };
}

export function groupe(id, texte) {
  return {
    key: { remoteJid: GROUP, fromMe: false, id, participant: ALEX_LID },
    messageTimestamp: secondes(),
    message: { extendedTextMessage: { text: texte, contextInfo: { mentionedJid: [BOT] } } }
  };
}

export const dernierTexte = (requete) => requete.contents.at(-1).parts[0].text;
