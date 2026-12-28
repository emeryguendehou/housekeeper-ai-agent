// E03 lot 1 : base d'essai commune (bascule active, trois membres, deux cycles du grand ménage, tables des outils
// et des envois). Les tables des obligations viennent de la fixture partagée. Aucune vraie base, aucun réseau.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { basculeActive } from '../src/tours/lecture.js';
import { OB_SCHEMA } from './obligationsHelpers.js';
import { REGLES_DIR } from './toursHelpers.js';

export const FICHIER_LECTURE = process.env.HOUSEKEEPER_TOURS_LECTURE ||
  join(REGLES_DIR, '..', 'config', 'tours_lecture.sql');

const ANCIENNES = `
  CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT UNIQUE, active INTEGER DEFAULT 1, whatsapp_id TEXT);
  CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT, assigned_to TEXT, due_at TEXT, status TEXT,
    cleaning INTEGER, created_at TEXT, updated_at TEXT, completed_at TEXT, completed_by TEXT);
  CREATE TABLE tm_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, task_id TEXT, action TEXT, actor TEXT, happened_at TEXT);
  CREATE TABLE ob_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, obligation TEXT, action TEXT,
    day TEXT, performed_by TEXT, declared_by TEXT, holder_before TEXT, source TEXT, source_ref TEXT, operation_key TEXT, created_at TEXT);
  CREATE TABLE ob_event_voids (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER, voided_by TEXT, role TEXT,
    source_ref TEXT, operation_key TEXT, voided_at TEXT);
  CREATE TABLE ob_calendar_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, obligation TEXT, day TEXT, member TEXT,
    origin TEXT, agreement_id INTEGER, operation_key TEXT, created_at TEXT, revoked_at TEXT);
  CREATE TABLE hk_completion_reversals (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, generation INTEGER,
    original_event_key TEXT, before_json TEXT, attestation_json TEXT, reversed_by TEXT, role TEXT, source_ref TEXT,
    operation_key TEXT, reversed_at TEXT);
  CREATE TABLE hk_task_attestations (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL UNIQUE, cycle_sunday TEXT NOT NULL,
    witness TEXT NOT NULL, responsible TEXT NOT NULL, source_message_key TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE tg_cycle_overrides (cycle_sunday TEXT, deadline_day TEXT, kind TEXT, operation_key TEXT, created_at TEXT);
`;

export const JID = { Alex: '33600000001@s.whatsapp.net', Bruno: '33600000002@s.whatsapp.net', Chris: '33600000003@s.whatsapp.net' };
export const IDENTIFIANT = { Alex: 1, Bruno: 2, Chris: 3 };

export const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));

// Trois membres, deux cycles du grand ménage (13/12 et 27/12), répartition fixe : Alex salle de bain et toilettes,
// Bruno cuisine et aspirateur du grand ménage, Chris salon et serpillière. Fonctions allumées : celles de la liste.
export function baseE03({ bascule = true, fonctions = ['declarations'], eteintes = [] } = {}) {
  const db = new DatabaseSync(':memory:');

  db.exec(ANCIENNES);
  appliquerSchema(db, schemaFile());
  initializeHouseholdTools(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);

  for (const instruction of OB_SCHEMA.split(/;\s*\n/).map((texte) => texte.trim()).filter(Boolean)) {
    try {
      db.exec(instruction);
    } catch (erreur) {
      if (!/views may not be indexed/.test(String(erreur.message))) throw erreur;
    }
  }

  db.exec("INSERT INTO members (id, name, whatsapp_id) VALUES (1, 'Alex', '33600000001@s.whatsapp.net'), (2, 'Bruno', '33600000002@s.whatsapp.net'), (3, 'Chris', '33600000003@s.whatsapp.net')");

  const repartition = { bathroom: 1, toilets: 1, kitchen: 2, vacuum_deep: 2, common: 3, mop: 3 };

  for (const [dimanche, echeance] of [['2026-12-13', '2026-12-19'], ['2026-12-27', '2026-12-31']]) {
    db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'en cours', ?)")
      .run(dimanche, echeance, `${dimanche}T00:00:00+01:00`);
    const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;

    for (const [tache, titulaire] of Object.entries(repartition)) {
      db.prepare(`
        INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
        VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'import')
      `).run(`gm:${dimanche}:${tache}`, tache, cycle, echeance, titulaire);
    }
  }

  if (bascule) {
    db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
    assert.equal(basculeActive(db, FICHIER_LECTURE), true);
  }

  for (const nom of fonctions) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x')").run(nom);
  }

  for (const nom of eteintes) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 0, 'essai', 'x')").run(nom);
  }

  return db;
}

// Un tour d'aspirateur d'entretien ouvert (après la bascule).
export function tourAspirateur(db, membre, jour, etat = 'prévu') {
  db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES (?, 'aspirateur', 'quotidien', ?, ?, ?, 'moteur')
  `).run(`q:aspirateur:${jour}:${membre}`, jour, IDENTIFIANT[membre], etat);
}

let compteur = 0;

export function contexte(nom, jour = '2026-12-28', extra = {}) {
  compteur += 1;

  return {
    memberName: nom, ownerJid: JID[nom], messageKey: `chat:E03${compteur}`, isGroup: false, writeEnabled: true,
    now: new Date(`${jour}T10:00:00+01:00`), ...extra
  };
}
