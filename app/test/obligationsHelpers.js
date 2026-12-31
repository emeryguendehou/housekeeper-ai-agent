import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
// Aides de test des obligations (étape E2). Pas un fichier de test : le
// motif « test/**/*.test.js » ne le lance pas.
// Schéma issu de obligations_admin.py migrate (fixture partagée) ; aucune
// donnée réelle, aucun numéro.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));

export const FIXTURES =
  process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');

export const CONFIG_DIR = process.env.HK_CONFIG_DIR || '/app/config';

export const OB_SCHEMA = readFileSync(join(FIXTURES, 'obligations_schema.sql'), 'utf8');

export const OBLIGATIONS_FILE = join(CONFIG_DIR, 'obligations.json');
export const SEED_FILE = join(CONFIG_DIR, 'obligations_seed.json');
export const HANDBOOK_PATH = join(CONFIG_DIR, 'cleaning_handbook.json');

export const CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_cases.json'), 'utf8'));

const STAMP = '2026-12-09T12:00:00+01:00';
let counter = 0;

export function addOperation(db, key = 'op-test', kind = 'seed') {
  db.prepare(`INSERT OR IGNORE INTO ob_admin_ops
    (operation_key, kind, payload_json, reason, token, applied_at)
    VALUES (?, ?, '{}', 'test', 't', ?)`).run(key, kind, STAMP);
}

// Base en mémoire avec les tables ob_* et l'amorçage décidé le 09/12/2026
// (config/obligations_seed.json), comme obligations_admin.py seed.
export function makeObligationsDb({ seed = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(OB_SCHEMA);
  addOperation(db);

  if (seed) {
    const data = JSON.parse(readFileSync(SEED_FILE, 'utf8'));

    for (const event of data.events) {
      counter += 1;
      db.prepare(`INSERT INTO ob_events
        (event_key, obligation, action, day, performed_by, declared_by, source,
         operation_key, created_at)
        VALUES (?, ?, 'done', ?, ?, ?, 'seed', 'op-test', ?)`)
        .run(`seed:${event.obligation}:${event.day}:${event.member}`, event.obligation,
          event.day, event.member, event.member, STAMP);
    }
  }

  return db;
}

export function addDone(db, obligation, member, day, { by = member } = {}) {
  counter += 1;
  db.prepare(`INSERT INTO ob_events
    (event_key, obligation, action, day, performed_by, declared_by, source,
     source_ref, created_at)
    VALUES (?, ?, 'done', ?, ?, ?, 'private', ?, ?)`)
    .run(`done:${obligation}:t${counter}`, obligation, day, member, by, `ref${counter}`, STAMP);

  return Number(db.prepare('SELECT max(id) AS id FROM ob_events').get().id);
}

export function addNeed(db, obligation, day, by) {
  counter += 1;
  db.prepare(`INSERT INTO ob_events
    (event_key, obligation, action, day, performed_by, declared_by, source,
     source_ref, created_at)
    VALUES (?, ?, 'need', ?, NULL, ?, 'private', ?, ?)`)
    .run(`need:${obligation}:t${counter}`, obligation, day, by, `ref${counter}`, STAMP);
}

export function setSwitch(db, name, enabled) {
  db.prepare(`INSERT INTO ob_switches (name, enabled, operation_key, updated_at)
    VALUES (?, ?, 'op-test', ?)
    ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled`)
    .run(name, enabled ? 1 : 0, STAMP);
}

// Contenu des tables ob_* (pour prouver qu'un outil ne modifie rien).
export function obSnapshot(db) {
  return JSON.stringify(
    ['ob_admin_ops', 'ob_admin_changes', 'ob_switches', 'ob_events',
      'ob_event_voids', 'ob_calendar_overrides', 'ob_baselines']
      .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
  );
}

// Ces essais portent sur les anciens noms d'interrupteurs : sans sw_fonctions,
// l'agent les lit dans ob_switches, comme avant la migration (repli).
export function repliAnciensNoms(dbFile) {
  const db = new DatabaseSync(dbFile);

  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('DROP TABLE IF EXISTS sw_fonctions');
  } finally {
    db.close();
  }
}

// Fonctions de l'agent proactif : éteintes par défaut dans les essais, comme en production. « allumees » les allume.
export const FONCTIONS_NEUVES = Object.freeze([
  'contexte_complet', 'comptes_justes', 'demandes', 'agent_proactif', 'rafales',
  // Socle S0 du plan final (30/12) : epics E05 à E11, éteintes par défaut.
  'tri_sortie', 'mesures_tri', 'accord', 'garde_consignes', 'effacement_complet', 'briques', 'verification',
  'regles_visibles', 'regles_source_unique', 'regles_adoptees', 'accueil_foyer', 'arrivees_departs',
  'planning_appris', 'planning_questions'
]);

// Les trois que les aides de la boucle proactive gèrent par « eteintes » : un essai qui en nomme une là les gère
// toutes les trois, comme avant.
const PILOTEES_PAR_ETEINTES = Object.freeze(['demandes', 'agent_proactif', 'rafales']);

// Base migrée : une ligne par fonction de config/fonctions.json, allumée sauf
// celles de « eteintes ». Le journal d'audit est créé au besoin (les
// déclencheurs de sw_fonctions y écrivent). La fonction « regroupement » (E02 story 2.6) reste éteinte, sauf
// demande (« regroupement: true ») : allumée, elle regrouperait les messages de tous les autres essais. De même la
// fonction « aspirateur_jour_meme » (story 2.7, « aspirateurJourMeme: true »).
export function semerFonctions(dbFile, {
  eteintes = [], allumees = [], regroupement = false, aspirateurJourMeme = false
} = {}) {
  const db = new DatabaseSync(dbFile);
  const gerees = eteintes.some((nom) => PILOTEES_PAR_ETEINTES.includes(nom));
  const neuveEteinte = (nom) => FONCTIONS_NEUVES.includes(nom) && !allumees.includes(nom) &&
    !(gerees && PILOTEES_PAR_ETEINTES.includes(nom));

  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      happened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      domain TEXT NOT NULL, name TEXT NOT NULL, before_value TEXT, after_value TEXT,
      origin TEXT NOT NULL, ref TEXT, reason TEXT)`);
    appliquerSchema(db);

    for (const { nom } of chargerFonctions()) {
      db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour)
        VALUES (?, ?, 'essai', 'x')
        ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`)
        .run(nom, eteintes.includes(nom) || neuveEteinte(nom) || (nom === 'regroupement' && !regroupement) ||
          (nom === 'aspirateur_jour_meme' && !aspirateurJourMeme) ? 0 : 1);
    }
  } finally {
    db.close();
  }
}
