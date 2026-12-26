// E01 story 1.3, lot 4 et 5 : import complet, vérification des vues, retour arrière, tracer bullet.
// L'ancien système est reconstruit ici (tables et contraintes de l'ancien schéma, données
// synthétiques qui ont la forme de la vraie base : mêmes cycles, mêmes annulations, mêmes
// compteurs). Chaque phase ouvre sa propre connexion : les vues de lecture sont par connexion.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  appliquer, construirePlan, horodatageParis, retour, verifierLecture
} from '../src/tours/importBascule.js';
import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import {
  cadenceReminder, loadEvents, loadObligationConfig, loadVoidIds, statesNow
} from '../src/obligations.js';
import { basculeActive, etatBascule, toursDuMoteur } from '../src/tours/lecture.js';
import { entretenir } from '../src/tours/entretien.js';
import { ajouterJours } from '../src/tours/jours.js';
import { marquerFaitGrandMenage, marquerFaitQuotidien } from '../src/tours/service.js';
import { REGLES_DIR, reglesDepot } from './toursHelpers.js';

const OBLIGATIONS = join(REGLES_DIR, '..', 'config', 'obligations.json');

const ANCIEN_SCHEMA = `
  CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE tm_tasks (
    id TEXT PRIMARY KEY, task_code TEXT NOT NULL, assigned_to TEXT, due_at TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed','cancelled')),
    cleaning INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, completed_by TEXT,
    CHECK (status != 'completed' OR (completed_at IS NOT NULL AND completed_by IS NOT NULL)));
  CREATE TABLE tm_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tm_tasks(id),
    action TEXT NOT NULL CHECK(action IN ('created','started','completed','cancelled')), actor TEXT, happened_at TEXT NOT NULL);
  CREATE TABLE ob_admin_ops (
    operation_key TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, reason TEXT NOT NULL CHECK(reason != ''),
    token TEXT NOT NULL, applied_at TEXT NOT NULL, reverted_by TEXT);
  CREATE TABLE ob_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, obligation TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('done','need')), day TEXT NOT NULL, performed_by TEXT, declared_by TEXT NOT NULL,
    holder_before TEXT, source TEXT NOT NULL CHECK(source IN ('seed','private','group','admin')), source_ref TEXT,
    operation_key TEXT REFERENCES ob_admin_ops(operation_key), created_at TEXT NOT NULL,
    CHECK((action = 'done') = (performed_by IS NOT NULL)), CHECK((source IN ('seed','admin')) = (operation_key IS NOT NULL)));
  CREATE TABLE ob_event_voids (
    event_id INTEGER PRIMARY KEY REFERENCES ob_events(id), voided_by TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('declarant','performer','admin')), source_ref TEXT, operation_key TEXT, voided_at TEXT NOT NULL);
  CREATE TABLE ob_calendar_overrides (
    id INTEGER PRIMARY KEY AUTOINCREMENT, obligation TEXT NOT NULL, day TEXT NOT NULL, member TEXT NOT NULL,
    origin TEXT NOT NULL CHECK(origin IN ('admin','agreement')), agreement_id INTEGER, operation_key TEXT,
    created_at TEXT NOT NULL, revoked_at TEXT);
  CREATE TABLE ob_baselines (id INTEGER PRIMARY KEY AUTOINCREMENT, obligation TEXT NOT NULL, after_event_id INTEGER NOT NULL,
    operation_key TEXT, created_at TEXT NOT NULL);
  CREATE TABLE ob_switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
  CREATE TABLE hk_completion_reversals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tm_tasks(id), generation INTEGER NOT NULL,
    original_event_key TEXT NOT NULL, before_json TEXT NOT NULL, attestation_json TEXT, reversed_by TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('declarant','witness','responsible','admin')), source_ref TEXT, operation_key TEXT,
    reversed_at TEXT NOT NULL, UNIQUE(task_id, generation), CHECK((role = 'admin') = (operation_key IS NOT NULL)));
  CREATE TABLE hk_task_attestations (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL UNIQUE, cycle_sunday TEXT NOT NULL,
    witness TEXT NOT NULL, responsible TEXT NOT NULL, source_message_key TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE hk_task_replacements (task_id TEXT NOT NULL, generation INTEGER NOT NULL, performer TEXT NOT NULL, responsible TEXT NOT NULL,
    agreement_id INTEGER NOT NULL, event_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, PRIMARY KEY (task_id, generation));
  CREATE TABLE hk_agreements (id INTEGER PRIMARY KEY AUTOINCREMENT);
  CREATE TABLE tg_cycle_overrides (cycle_sunday TEXT PRIMARY KEY, deadline_day TEXT NOT NULL, kind TEXT NOT NULL, operation_key TEXT, created_at TEXT NOT NULL);
  CREATE TABLE nm_delivery (delivery_key TEXT PRIMARY KEY, status TEXT NOT NULL);
  CREATE TABLE ob_delivery (delivery_key TEXT PRIMARY KEY, obligation TEXT, kind TEXT, member_id INTEGER, delivery_day TEXT, status TEXT NOT NULL);
`;

const SEED = 'seed:20261209';
const TACHES = ['bathroom', 'kitchen', 'common', 'toilets', 'vacuum_deep', 'mop'];

function cycleAncien(dimanche, echeance, repartition, etats = {}) {
  return {
    dimanche, echeance,
    taches: Object.fromEntries(TACHES.map((t) => [t, { titulaire: repartition[t], etat: etats[t] ?? 'prévu', auteur: etats[t] ? repartition[t] : null }]))
  };
}

// Ancien monde : cycles 13/12 (3 faits dont deux déclarés, annulés puis redéclarés), 27/12 (échéance
// avancée au 31/12) et 10/01 ; poubelles 3/2/2 dont un doublon annulé ; lave-vaisselle 6/4/4 dont
// un annulé ; volets et aspirateur d'entretien.
export function ancienMonde(dossier) {
  const fichier = join(dossier, 'ancien.sqlite');
  const db = new DatabaseSync(fichier);

  db.exec(ANCIEN_SCHEMA);
  db.exec("INSERT INTO members (id, name) VALUES (1, 'Alex'), (2, 'Bruno'), (3, 'Chris')");
  db.exec(`INSERT INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at) VALUES
    ('${SEED}', 'seed', '{}', 'amorçage', 't', '2026-12-09T20:32:25+01:00'),
    ('reopen-bathroom-20261214', 'reopen', '{}', 'essai', 't', '2026-12-14T18:16:39+01:00'),
    ('void-doublon-bins', 'void', '{}', 'doublon', 't', '2026-12-22T00:41:26+01:00')`);

  const r13 = { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' };
  const faits13 = { bathroom: ['2026-12-19T19:55:19+01:00', 'Alex'], toilets: ['2026-12-19T19:55:18+01:00', 'Alex'], common: ['2026-12-22T10:57:10+01:00', 'Chris'] };

  for (const [tache, titulaire] of Object.entries(r13)) {
    const fait = faits13[tache];

    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at, completed_at, completed_by)
      VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', ?, 1, '2026-12-13T00:02:42+01:00', '2026-12-13T00:02:42+01:00', ?, ?)`)
      .run(`cleaning:2026-12-13:${tache}`, tache, titulaire, fait ? 'completed' : 'pending', fait?.[0] ?? null, fait?.[1] ?? null);
    // Un cycle annulé du 06/12 (hors plan) : ne doit jamais être importé.
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2026-12-12T12:00:00+01:00', 'cancelled', 1, '2026-12-07T23:45:35+01:00', '2026-12-07T23:45:35+01:00')`)
      .run(`cleaning:2026-12-06:${tache}`, tache, titulaire);
  }

  const evt = (cle, tache, acteur, le) => db.prepare(`INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) VALUES (?, ?, 'completed', ?, ?)`)
    .run(cle, `cleaning:2026-12-13:${tache}`, acteur, le);

  evt('declare:cleaning:2026-12-13:bathroom', 'bathroom', 'Alex', '2026-12-14T18:03:43+01:00');
  evt('declare:cleaning:2026-12-13:toilets', 'toilets', 'Alex', '2026-12-14T18:04:25+01:00');
  evt('declare:cleaning:2026-12-13:toilets:g1', 'toilets', 'Alex', '2026-12-19T19:55:18+01:00');
  evt('declare:cleaning:2026-12-13:bathroom:g1', 'bathroom', 'Alex', '2026-12-19T19:55:19+01:00');
  evt('declare:cleaning:2026-12-13:common', 'common', 'Chris', '2026-12-22T10:57:10+01:00');
  db.prepare(`INSERT INTO hk_completion_reversals (task_id, generation, original_event_key, before_json, reversed_by, role, source_ref, operation_key, reversed_at)
    VALUES ('cleaning:2026-12-13:toilets', 0, 'declare:cleaning:2026-12-13:toilets', '{}', 'Alex', 'declarant', 'ref', NULL, '2026-12-14T18:04:25+01:00')`).run();
  db.prepare(`INSERT INTO hk_completion_reversals (task_id, generation, original_event_key, before_json, reversed_by, role, source_ref, operation_key, reversed_at)
    VALUES ('cleaning:2026-12-13:bathroom', 0, 'declare:cleaning:2026-12-13:bathroom', '{}', 'Alex', 'admin', NULL, 'reopen-bathroom-20261214', '2026-12-14T18:16:39+01:00')`).run();
  db.prepare(`INSERT INTO tg_cycle_overrides VALUES ('2026-12-27', '2026-12-31', 'holiday', 'set-deadline', '2026-12-08T21:07:25+01:00')`).run();

  let rang = 0;
  const seed = (obligation, jour, qui) => db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, holder_before, source, source_ref, operation_key, created_at)
    VALUES (?, ?, 'done', ?, ?, 'seed', NULL, 'seed', NULL, ?, '2026-12-09T20:32:25+01:00')`).run(`seed:${obligation}:${jour}:${qui}`, obligation, jour, qui, SEED);
  const declare = (obligation, jour, qui, par, source, le) => {
    rang += 1;
    return Number(db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, holder_before, source, source_ref, operation_key, created_at)
      VALUES (?, ?, 'done', ?, ?, ?, ?, ?, ?, NULL, ?)`).run(`done:${obligation}:r${rang}`, obligation, jour, qui, par, qui, source, `r${rang}`, le).lastInsertRowid);
  };

  seed('bins', '2026-11-30', 'Alex'); seed('bins', '2026-12-02', 'Bruno'); seed('bins', '2026-12-05', 'Chris'); seed('bins', '2026-12-08', 'Alex');
  seed('dishwasher', '2026-11-30', 'Alex'); seed('dishwasher', '2026-12-02', 'Bruno'); seed('dishwasher', '2026-12-03', 'Chris'); seed('dishwasher', '2026-12-05', 'Bruno'); seed('dishwasher', '2026-12-06', 'Chris');
  const premier = declare('dishwasher', '2026-12-09', 'Alex', 'Alex', 'private', '2026-12-09T21:53:39+01:00');

  declare('bins', '2026-12-14', 'Bruno', 'Bruno', 'private', '2026-12-14T08:47:29+01:00');
  declare('dishwasher', '2026-12-11', 'Chris', 'Chris', 'group', '2026-12-11T18:59:39+01:00');
  declare('dishwasher', '2026-12-13', 'Alex', 'Alex', 'private', '2026-12-13T11:24:28+01:00');
  declare('dishwasher', '2026-12-14', 'Alex', 'Alex', 'group', '2026-12-14T21:50:13+01:00');
  declare('shutters', '2026-12-17', 'Chris', 'Chris', 'private', '2026-12-17T12:43:50+01:00');
  declare('dishwasher', '2026-12-17', 'Bruno', 'Bruno', 'private', '2026-12-17T13:50:56+01:00');
  declare('bins', '2026-12-17', 'Chris', 'Chris', 'private', '2026-12-17T21:03:23+01:00');
  declare('dishwasher', '2026-12-19', 'Chris', 'Chris', 'group', '2026-12-19T13:38:55+01:00');
  declare('vacuum_regular', '2026-12-19', 'Alex', 'Alex', 'private', '2026-12-19T19:55:21+01:00');
  declare('bins', '2026-12-19', 'Alex', 'Alex', 'private', '2026-12-19T23:27:36+01:00');
  declare('shutters', '2026-12-20', 'Chris', 'Chris', 'private', '2026-12-20T11:43:22+01:00');
  // Doublon de poubelles, annulé par l'administration : 3/2/2 sans lui.
  const doublon = declare('bins', '2026-12-19', 'Alex', 'Alex', 'private', '2026-12-20T11:55:13+01:00');
  // Témoignage : fait par Alex, déclaré par Bruno.
  rang += 1;
  db.prepare(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, holder_before, source, source_ref, operation_key, created_at)
    VALUES (?, 'dishwasher', 'done', '2026-12-20', 'Alex', 'Bruno', 'Bruno', 'private', 'tem', NULL, '2026-12-20T11:55:57+01:00')`).run('done:dishwasher:tem');
  declare('dishwasher', '2026-12-21', 'Bruno', 'Bruno', 'private', '2026-12-21T22:40:55+01:00');
  declare('dishwasher', '2026-12-23', 'Alex', 'Alex', 'private', '2026-12-23T12:35:50+01:00');
  db.prepare(`INSERT INTO ob_event_voids (event_id, voided_by, role, source_ref, operation_key, voided_at) VALUES (?, 'Alex', 'admin', NULL, 'void-doublon-bins', '2026-12-22T00:41:26+01:00')`).run(doublon);
  db.prepare(`INSERT INTO ob_event_voids (event_id, voided_by, role, source_ref, operation_key, voided_at) VALUES (?, 'Alex', 'admin', NULL, 'void-doublon-bins', '2026-12-10T11:58:00+01:00')`).run(premier);
  db.exec(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, holder_before, source, source_ref, operation_key, created_at)
    VALUES ('need:bins:b1', 'bins', 'need', '2026-12-22', NULL, 'Bruno', 'Bruno', 'private', 'b1', NULL, '2026-12-22T08:00:00+01:00')`);
  db.close();

  const ancien = {
    membres: ['Alex', 'Bruno', 'Chris'],
    cycles: [
      cycleAncien('2026-12-13', '2026-12-19', r13, { bathroom: 'fait', toilets: 'fait', common: 'fait' }),
      cycleAncien('2026-12-27', '2026-12-31', { bathroom: 'Chris', common: 'Bruno', kitchen: 'Alex', mop: 'Alex', toilets: 'Bruno', vacuum_deep: 'Chris' }),
      cycleAncien('2027-01-10', '2027-01-16', { bathroom: 'Bruno', common: 'Alex', kitchen: 'Chris', mop: 'Bruno', toilets: 'Chris', vacuum_deep: 'Alex' })
    ]
  };

  return { fichier, ancien };
}

const gelDe = (dimanche) => new Date(Date.parse(`${dimanche}T12:00:00Z`) - 14 * 86_400_000).toISOString().slice(0, 10);
const ORDRE_VOLETS = { order: ['Alex', 'Bruno', 'Chris'], anchor: { day: '2026-11-30', member: 'Alex' } };

function nouvelEssai() {
  const dossier = mkdtempSync(join(tmpdir(), 'hk-bascule-'));
  const { fichier, ancien } = ancienMonde(dossier);

  return { dossier, fichier, ancien, nettoyer: () => rmSync(dossier, { recursive: true, force: true }) };
}

function ouvrir(fichier) {
  return new DatabaseSync(fichier);
}

function appliquerSurFichier(essai, options = {}) {
  const db = ouvrir(essai.fichier);

  try {
    const plan = construirePlan(db, { ancien: essai.ancien, gelDe, ordreVolets: ORDRE_VOLETS });

    return appliquer(db, plan, { jour: '2026-12-24', faiteLe: '2026-12-24T10:45:00+01:00', schema: true, ...options });
  } finally {
    db.close();
  }
}

const lignes = (db, sql, ...p) => db.prepare(sql).all(...p).map((l) => ({ ...l }));

test('E01-REQ-03 import : cycles 13/12, 27/12 et 10/01 identiques, 06/12 non importé, échéance du 27/12 gardée', () => {
  const essai = nouvelEssai();

  try {
    const resultat = appliquerSurFichier(essai);

    assert.deepEqual(resultat.ajoutes.tr_cycles, 3);
    assert.deepEqual(resultat.ecarts, []);

    const db = ouvrir(essai.fichier);

    assert.deepEqual(lignes(db, 'SELECT dimanche, echeance FROM tr_cycles ORDER BY dimanche'), [
      { dimanche: '2026-12-13', echeance: '2026-12-19' },
      { dimanche: '2026-12-27', echeance: '2026-12-31' },
      { dimanche: '2027-01-10', echeance: '2027-01-16' }
    ]);

    const tours = lignes(db, `SELECT c.dimanche, t.tache, m.name AS titulaire, t.etat FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
      JOIN members m ON m.id = t.titulaire_id WHERE t.genre = 'grand ménage' ORDER BY c.dimanche, t.tache`);

    assert.equal(tours.length, 18);
    assert.deepEqual(tours.filter((t) => t.dimanche === '2026-12-13').map((t) => `${t.tache}=${t.titulaire}:${t.etat}`), [
      'bathroom=Alex:fait', 'common=Chris:fait', 'kitchen=Bruno:prévu', 'mop=Chris:prévu', 'toilets=Alex:fait', 'vacuum_deep=Bruno:prévu'
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle LIKE 'gm:2026-12-06:%'").get().n, 0);

    // Les vues rendent l'état de l'ancienne table, y compris les cycles annulés puis redéclarés.
    basculeActive(db);
    assert.deepEqual(verifierLecture(db), []);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-03 import : poubelles 3/2/2 (doublon annulé) et lave-vaisselle 6/4/4 (annulé retiré), besoins restés', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    const db = ouvrir(essai.fichier);

    basculeActive(db);

    const vivants = (obligation) => Object.fromEntries(lignes(db, `
      SELECT performed_by AS membre, COUNT(*) AS n FROM ob_events e
      WHERE action = 'done' AND obligation = ? AND e.id NOT IN (SELECT event_id FROM ob_event_voids) GROUP BY performed_by`, obligation)
      .map((l) => [l.membre, l.n]));

    assert.deepEqual(vivants('bins'), { Alex: 3, Bruno: 2, Chris: 2 });
    assert.deepEqual(vivants('dishwasher'), { Alex: 5, Bruno: 4, Chris: 4 });
    // Les identifiants des faits sont décalés, celui du besoin ne l'est pas.
    assert.ok(db.prepare("SELECT id FROM ob_events WHERE event_key = 'need:bins:b1'").get().id < 1_000_000);
    assert.ok(db.prepare("SELECT MIN(id) AS m FROM ob_events WHERE action = 'done'").get().m >= 1_000_000);
    // Heure et auteur d'origine, témoignage compris.
    assert.deepEqual({ ...db.prepare("SELECT performed_by, declared_by, created_at FROM ob_events WHERE event_key = 'done:dishwasher:tem'").get() },
      { performed_by: 'Alex', declared_by: 'Bruno', created_at: '2026-12-20T11:55:57+01:00' });
    assert.equal(db.prepare("SELECT declared_by FROM ob_events WHERE event_key LIKE 'seed:bins:2026-11-30%'").get().declared_by, 'seed');
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-03 import : panne en cours, rien n est écrit ; relance sans doublon', () => {
  const essai = nouvelEssai();

  try {
    assert.throws(() => appliquerSurFichier(essai, { apresImport: () => { throw new Error('Panne simulée.'); } }), /Panne simulée/);

    const db = ouvrir(essai.fichier);
    // Le schéma neuf est lui aussi dans la transaction annulée : aucune table, donc aucune ligne.
    for (const table of ['fo_membres', 'tr_cycles', 'tr_tours', 'tr_evenements', 'tr_bascule']) {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?').get(table).n, 0, table);
    }

    assert.equal(etatBascule(db).actif, false);
    db.close();

    const premier = appliquerSurFichier(essai);

    assert.equal(premier.ajoutes.tr_bascule, 1);
    assert.throws(() => appliquerSurFichier(essai), /déjà active/);

    const relance = appliquerSurFichier(essai, { relancer: true });

    assert.deepEqual(relance.ajoutes, { fo_membres: 0, tr_cycles: 0, tr_tours: 0, tr_evenements: 0, tr_bascule: 0 });
    assert.equal(relance.relance, true);
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-21 lecteurs : une différence entre vue et ancienne table bloque l application, rien n est écrit', () => {
  const essai = nouvelEssai();

  try {
    // Un événement du grand ménage d'une forme inconnue : bloquant dès le plan.
    const db = ouvrir(essai.fichier);

    db.prepare("INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) VALUES ('mystere:x', 'cleaning:2026-12-13:kitchen', 'completed', 'Bruno', '2026-12-20T10:00:00+01:00')").run();

    const plan = construirePlan(db, { ancien: essai.ancien, gelDe, ordreVolets: ORDRE_VOLETS });

    assert.ok(plan.anomalies.some((a) => a.bloquante && /forme inconnue/.test(a.texte)));
    assert.throws(() => appliquer(db, plan, { jour: '2026-12-24', faiteLe: '2026-12-24T10:45:00+01:00' }), /Application refusée/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'tr_tours'").get().n, 0);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-21 obstacles : livraison réservée ou message non traité, application refusée', () => {
  const essai = nouvelEssai();

  try {
    const db = ouvrir(essai.fichier);

    appliquerSchema(db, schemaFile());
    db.exec("INSERT INTO nm_delivery VALUES ('prod:1', 'reserved')");

    const plan = construirePlan(db, { ancien: essai.ancien, gelDe, ordreVolets: ORDRE_VOLETS });

    assert.throws(() => appliquer(db, plan, { jour: '2026-12-24', faiteLe: 'x' }), /livraison\(s\) réservée\(s\) dans nm_delivery/);
    db.exec('DELETE FROM nm_delivery');
    db.exec("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES ('m1', 'c', '2026-12-24T10:00:00+01:00', 'reçu')");
    assert.throws(() => appliquer(db, plan, { jour: '2026-12-24', faiteLe: 'x' }), /wa_entree/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_bascule').get().n, 0);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-21 retour arrière : trois déclarations rejouées avec clé et heure, rejeu deux fois sans doublon', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    let db = ouvrir(essai.fichier);

    db.exec('BEGIN IMMEDIATE');
    marquerFaitQuotidien(db, { obligation: 'bins', jour: '2026-12-24', performer: 'Bruno', declarant: 'Bruno', holderBefore: 'Bruno', cle: 'done:bins:p1', stamp: '2026-12-24T11:05:00+01:00', source: 'private' });
    marquerFaitQuotidien(db, { obligation: 'shutters', jour: '2026-12-24', performer: 'Alex', declarant: 'Alex', holderBefore: 'Alex', cle: 'done:shutters:p2', stamp: '2026-12-24T19:30:00+01:00', source: 'group' });
    marquerFaitGrandMenage(db, { taskId: 'cleaning:2026-12-13:kitchen', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare', cle: 'declare:cleaning:2026-12-13:kitchen', stamp: '2026-12-24T11:10:00+01:00' });
    // Un partiel : perdu au retour, et signalé comme tel.
    marquerFaitGrandMenage(db, { taskId: 'cleaning:2026-12-13:vacuum_deep', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare', cle: 'declare:cleaning:2026-12-13:vacuum_deep', stamp: '2026-12-24T11:20:00+01:00', partiel: true });
    db.exec('COMMIT');
    db.close();

    db = ouvrir(essai.fichier);

    const premier = retour(db, { jour: '2026-12-24', maintenant: '2026-12-24T12:00:00+01:00' });

    assert.equal(premier.desactivee, true);
    assert.deepEqual(premier.perdus.partiels, ['declare:cleaning:2026-12-13:vacuum_deep']);
    assert.equal(premier.rejoues.ob_events, 2);
    assert.equal(premier.rejoues.tm_events, 2);
    assert.equal(db.prepare('SELECT active FROM tr_bascule').get().active, 0);

    const photo = () => ({
      ob: lignes(db, "SELECT event_key, obligation, day, performed_by, declared_by, source, source_ref, created_at FROM ob_events WHERE event_key IN ('done:bins:p1', 'done:shutters:p2') ORDER BY id"),
      tm: lignes(db, "SELECT event_key, task_id, actor, happened_at FROM tm_events WHERE event_key LIKE 'declare:%kitchen' OR event_key LIKE '%vacuum_deep'"),
      cuisine: { ...db.prepare("SELECT status, completed_at, completed_by FROM tm_tasks WHERE id = 'cleaning:2026-12-13:kitchen'").get() },
      comptes: [db.prepare('SELECT COUNT(*) AS n FROM ob_events').get().n, db.prepare('SELECT COUNT(*) AS n FROM tm_events').get().n]
    });
    const apres1 = photo();

    assert.deepEqual(apres1.ob, [
      { event_key: 'done:bins:p1', obligation: 'bins', day: '2026-12-24', performed_by: 'Bruno', declared_by: 'Bruno', source: 'private', source_ref: 'p1', created_at: '2026-12-24T11:05:00+01:00' },
      { event_key: 'done:shutters:p2', obligation: 'shutters', day: '2026-12-24', performed_by: 'Alex', declared_by: 'Alex', source: 'group', source_ref: 'p2', created_at: '2026-12-24T19:30:00+01:00' }
    ]);
    assert.deepEqual(apres1.cuisine, { status: 'completed', completed_at: '2026-12-24T11:10:00+01:00', completed_by: 'Bruno' });

    const second = retour(db, { jour: '2026-12-24', maintenant: '2026-12-24T12:05:00+01:00' });

    assert.deepEqual(Object.values(second.rejoues).reduce((a, b) => a + b, 0), 0);
    assert.deepEqual(photo(), apres1);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('retour arrière : un passage déclaré le 27/12 sur un tour du 26/12 est rejoué au 27/12, jamais à la date du tour', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    let db = ouvrir(essai.fichier);

    db.prepare(`INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES ('p:aspirateur:2026-12-26', 'aspirateur', 'quotidien', NULL, '2026-12-26', 2, 'prévu', 'moteur')`).run();
    db.exec('BEGIN IMMEDIATE');
    marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: '2026-12-27', performer: 'Bruno', declarant: 'Bruno',
      cle: 'done:vacuum_regular:r2', stamp: '2026-12-27T10:00:00+01:00', source: 'private'
    });
    db.exec('COMMIT');
    // La vue lit le jour déclaré.
    basculeActive(db);
    assert.equal(db.prepare("SELECT day FROM ob_events WHERE event_key = 'done:vacuum_regular:r2'").get().day, '2026-12-27');
    db.close();

    db = ouvrir(essai.fichier);

    const premier = retour(db, { jour: '2026-12-27', maintenant: '2026-12-27T12:00:00+01:00' });
    const rejoue = () => lignes(db, "SELECT day, performed_by, created_at FROM ob_events WHERE event_key = 'done:vacuum_regular:r2'");

    assert.ok(premier.rejoues.ob_events >= 1);
    assert.deepEqual(rejoue(), [{ day: '2026-12-27', performed_by: 'Bruno', created_at: '2026-12-27T10:00:00+01:00' }]);

    const second = retour(db, { jour: '2026-12-27', maintenant: '2026-12-27T12:05:00+01:00' });

    assert.equal(Object.values(second.rejoues).reduce((a, b) => a + b, 0), 0);
    assert.equal(rejoue().length, 1);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-21 retour puis réapplication : la ligne est réactivée sans doublon', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    let db = ouvrir(essai.fichier);

    retour(db, { jour: '2026-12-24' });
    db.close();

    const reappliquee = appliquerSurFichier(essai);

    assert.deepEqual(reappliquee.ajoutes, { fo_membres: 0, tr_cycles: 0, tr_tours: 0, tr_evenements: 0, tr_bascule: 0 });
    db = ouvrir(essai.fichier);
    assert.equal(etatBascule(db).actif, true);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('E01-REQ-03 à cheval : déclaration datée avant la bascule mais traitée après, rejouée à son heure', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    const db = ouvrir(essai.fichier);

    db.exec('BEGIN IMMEDIATE');
    marquerFaitQuotidien(db, { obligation: 'dishwasher', jour: '2026-12-24', performer: 'Chris', declarant: 'Chris', holderBefore: 'Chris', cle: 'done:dishwasher:cheval', stamp: '2026-12-24T10:44:50+01:00', source: 'private' });
    db.exec('COMMIT');
    assert.equal(db.prepare("SELECT le FROM tr_evenements WHERE cle = 'done:dishwasher:cheval'").get().le, '2026-12-24T10:44:50+01:00');
    retour(db, { jour: '2026-12-24' });
    assert.equal(db.prepare("SELECT created_at FROM ob_events WHERE event_key = 'done:dishwasher:cheval'").get().created_at, '2026-12-24T10:44:50+01:00');
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('tracer bullet : bascule sur copie, poubelles déclarées, un tour fait, relu par la logique d état existante', () => {
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    const db = ouvrir(essai.fichier);
    const config = loadObligationConfig(OBLIGATIONS);

    assert.equal(basculeActive(db), true);

    const avant = statesNow(db, config, '2026-12-24').bins;

    assert.deepEqual(avant.faits, { Alex: 3, Bruno: 2, Chris: 2 });

    db.exec('BEGIN IMMEDIATE');

    const fait = marquerFaitQuotidien(db, {
      obligation: 'bins', jour: '2026-12-24', performer: avant.prochain, declarant: avant.prochain, holderBefore: avant.prochain,
      cle: 'done:bins:tracer', stamp: '2026-12-24T12:00:00+01:00', source: 'private'
    });

    db.exec('COMMIT');
    assert.ok(fait.evenementId >= 1_000_000);
    assert.equal(db.prepare("SELECT etat FROM tr_tours WHERE cle = 'q:done:bins:tracer'").get().etat, 'fait');

    const apres = statesNow(db, config, '2026-12-24').bins;

    assert.equal(apres.faits[avant.prochain], avant.faits[avant.prochain] + 1);
    assert.notEqual(apres.prochain, avant.prochain);
    assert.equal(apres.dernier, avant.prochain);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('horodatageParis : forme des anciennes tables', () => {
  assert.equal(horodatageParis(new Date('2026-12-24T09:45:00Z')), '2026-12-24T10:45:00+01:00');
  assert.equal(horodatageParis(new Date('2027-07-01T09:45:00Z')), '2027-07-01T11:45:00+02:00');
});

test('E01-REQ-21 lecteurs : une ligne de l ancienne table que la vue ne rend pas à l identique annule tout', () => {
  const essai = nouvelEssai();

  try {
    const db = ouvrir(essai.fichier);

    // Tâche « en cours » dans l'ancien système : la vue la rendrait « à faire » ; l'import le voit et s'arrête.
    db.prepare("UPDATE tm_tasks SET status = 'in_progress' WHERE id = 'cleaning:2026-12-13:kitchen'").run();

    const plan = construirePlan(db, { ancien: essai.ancien, gelDe, ordreVolets: ORDRE_VOLETS });

    assert.throws(
      () => appliquer(db, plan, { jour: '2026-12-24', faiteLe: '2026-12-24T10:45:00+01:00' }),
      /Les vues ne rendent pas les anciennes lignes, rien n'est écrit/
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'tr_tours'").get().n, 0);
    db.close();
  } finally {
    essai.nettoyer();
  }
});

test('toursAdmin : annuler un tour fait et signaler, simulation par défaut, base réelle refusée', async () => {
  const { executer } = await import('../tools/toursAdmin.js');
  const essai = nouvelEssai();

  try {
    appliquerSurFichier(essai);

    let db = ouvrir(essai.fichier);

    db.exec('BEGIN IMMEDIATE');
    marquerFaitQuotidien(db, { obligation: 'bins', jour: '2026-12-24', performer: 'Bruno', declarant: 'Bruno', holderBefore: 'Bruno', cle: 'done:bins:adm1', stamp: '2026-12-24T11:05:00+01:00' });
    db.exec('COMMIT');
    db.close();

    const maintenant = new Date('2026-12-24T12:00:00Z');
    const simulation = executer(['annuler', '--db', essai.fichier, '--cle', 'done:bins:adm1', '--par', 'Alex'], maintenant);

    assert.equal(simulation.simulation, true);
    assert.equal(simulation.ecrit, false);

    db = ouvrir(essai.fichier);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle = 'annule:done:bins:adm1'").get().n, 0);
    db.close();

    assert.equal(executer(['annuler', '--db', essai.fichier, '--cle', 'done:bins:adm1', '--par', 'Alex', '--appliquer'], maintenant).annule, true);
    assert.equal(executer(['annuler', '--db', essai.fichier, '--cle', 'done:bins:adm1', '--par', 'Alex', '--appliquer'], maintenant).raison, 'déjà annulé');

    db = ouvrir(essai.fichier);
    assert.deepEqual({ ...db.prepare("SELECT acteur_id, motif, le FROM tr_evenements WHERE cle = 'annule:done:bins:adm1'").get() },
      { acteur_id: 1, motif: 'admin', le: '2026-12-24T13:00:00+01:00' });
    assert.equal(db.prepare("SELECT etat FROM tr_tours WHERE cle = 'q:done:bins:adm1'").get().etat, 'annulé');
    db.close();

    const signalement = executer(['signaler', '--db', essai.fichier, '--par', 'Bruno', '--jour', '2026-12-15', '--tache', 'cleaning:2026-12-13:common', '--motif', 'pas à moi', '--appliquer'], maintenant);

    assert.equal(signalement.signale, true);
    assert.equal(signalement.cycleId, 1);
    assert.throws(() => executer(['annuler', '--db', '/data/housekeeper.sqlite', '--cle', 'x', '--par', 'Alex']), /Base introuvable|vraie base/);
  } finally {
    essai.nettoyer();
  }
});

// A1 : après la bascule, les lecteurs désignent le titulaire du tour que le moteur a écrit
// (aspirateur d'entretien, textiles), jour après jour, avec ou sans déclaration.
function accordLecteursMoteur({ declarer }) {
  const essai = nouvelEssai();
  const { regles } = reglesDepot();

  try {
    appliquerSurFichier(essai);

    const db = ouvrir(essai.fichier);
    const config = loadObligationConfig(OBLIGATIONS);
    const desaccords = [];
    let verifies = 0;
    let rappels = 0;

    for (let i = 0; i < 14; i += 1) {
      const jour = ajouterJours('2026-12-24', i);

      basculeActive(db);

      if (declarer && jour === '2026-12-28') {
        const ouvert = db.prepare(`
          SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
          WHERE t.tache = 'aspirateur' AND t.etat IN ('prévu', 'rappelé') ORDER BY t.jour LIMIT 1
        `).get();

        db.exec('BEGIN IMMEDIATE');
        marquerFaitQuotidien(db, {
          obligation: 'vacuum_regular', jour, performer: ouvert?.titulaire ?? 'Alex', declarant: ouvert?.titulaire ?? 'Alex',
          holderBefore: ouvert?.titulaire ?? 'Alex', cle: `done:vacuum_regular:${jour}`, stamp: `${jour}T09:00:00+01:00`
        });
        db.exec('COMMIT');
      }

      entretenir(db, { regles, jour, maintenant: `${jour}T10:00:00+01:00` });

      const etats = statesNow(db, config, jour);
      const ouvert = db.prepare(`
        SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
        WHERE t.tache = 'aspirateur' AND t.etat IN ('prévu', 'rappelé') AND t.origine IN ('moteur', 'import')
        ORDER BY t.jour, t.id LIMIT 1
      `).get();

      if (ouvert) {
        verifies += 1;

        if (etats.vacuum_regular.prochain !== ouvert.titulaire) {
          desaccords.push({ jour, lecteur: etats.vacuum_regular.prochain, moteur: ouvert.titulaire });
        }

        const rappel = cadenceReminder(
          config, 'vacuum_regular', loadEvents(db), loadVoidIds(db), 0, jour, [], null, toursDuMoteur(db)
        );

        if (rappel) {
          rappels += 1;

          if (rappel.holder !== ouvert.titulaire) desaccords.push({ jour, rappel: rappel.holder, moteur: ouvert.titulaire });
        }
      }

      const samedi = etats.laundry.prochain_samedi;
      const ecrit = db.prepare(`
        SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
        WHERE t.tache = 'textiles' AND t.jour = ? AND t.etat != 'annulé'
      `).get(samedi);

      if (ecrit && etats.laundry.prochain !== ecrit.titulaire) {
        desaccords.push({ jour, textiles: etats.laundry.prochain, moteur: ecrit.titulaire });
      }
    }

    const rates = db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE tache = 'aspirateur' AND etat = 'raté'").get().n;

    db.close();

    return { desaccords, verifies, rappels, rates };
  } finally {
    essai.nettoyer();
  }
}

test('A1 : sans aucune déclaration, les lecteurs et le moteur désignent le même titulaire de l aspirateur et des textiles sur 14 jours', () => {
  const resultat = accordLecteursMoteur({ declarer: false });

  assert.deepEqual(resultat.desaccords, []);
  assert.ok(resultat.verifies >= 10, `jours vérifiés ${resultat.verifies}`);
  assert.ok(resultat.rates >= 1, 'au moins un raté écrit par le moteur');
  assert.ok(resultat.rappels >= 1, 'au moins un rappel dû');
});

test('A1 : avec une déclaration au milieu, même accord sur 14 jours', () => {
  const resultat = accordLecteursMoteur({ declarer: true });

  assert.deepEqual(resultat.desaccords, []);
  assert.ok(resultat.verifies >= 10, `jours vérifiés ${resultat.verifies}`);
});

// A2 et A3 : après la bascule, un cycle figé à l'avance (27/12, 10/01) n'apparaît pas plus tôt qu'avant
// dans get_cleaning_tasks et get_task_counts ; il apparaît le dimanche où l'ancien générateur l'aurait créé.
test('A2 A3 : get_cleaning_tasks et get_task_counts montrent la même chose avant et après la bascule jusqu au dimanche du cycle suivant', (t) => {
  const essai = nouvelEssai();

  try {
    const lire = (fichier, jour) => {
      const db = ouvrir(fichier);

      try {
        t.mock.timers.reset();
        t.mock.timers.enable({ apis: ['Date'], now: new Date(`${jour}T10:00:00+01:00`) });
        basculeActive(db);

        const contexte = { memberName: 'Alex', ownerJid: null, messageKey: `m-${jour}`, isGroup: false };

        return {
          taches: executeHouseholdTool(db, 'get_cleaning_tasks', {}, contexte),
          comptes: executeHouseholdTool(db, 'get_task_counts', {}, contexte)
        };
      } finally {
        db.close();
        t.mock.timers.reset();
      }
    };
    const jours = ['2026-12-24', '2026-12-26'];
    const avant = Object.fromEntries(jours.map((jour) => [jour, lire(essai.fichier, jour)]));
    const total = (lecture) => lecture.comptes.counts.reduce((somme, ligne) => somme + ligne.nombre, 0);

    appliquerSurFichier(essai);

    // Avant le dimanche du cycle figé : exactement ce que montrait l'ancien système.
    for (const jour of jours) {
      const apres = lire(essai.fichier, jour);

      assert.deepEqual(apres.comptes, avant[jour].comptes, `compte du ${jour}`);
      assert.deepEqual(apres.taches.cycle, avant[jour].taches.cycle, `cycle du ${jour}`);
      assert.deepEqual(apres.taches.taches.map((tache) => tache.tache ?? tache.task_code),
        avant[jour].taches.taches.map((tache) => tache.tache ?? tache.task_code));
    }

    // Le dimanche 27/12 le cycle figé apparaît (12 tâches), le cycle du 10/01 reste caché jusqu'à son dimanche.
    const dimanche = lire(essai.fichier, '2026-12-27');
    const avantLe10 = lire(essai.fichier, '2027-01-09');
    const le10 = lire(essai.fichier, '2027-01-10');

    assert.ok(JSON.stringify(dimanche.taches.cycle).includes('dimanche 27 décembre 2026'));
    assert.equal(total(dimanche), 12);
    assert.ok(JSON.stringify(avantLe10.taches.cycle).includes('dimanche 27 décembre 2026'));
    assert.equal(total(avantLe10), 12);
    assert.ok(JSON.stringify(le10.taches.cycle).includes('dimanche 10 janvier 2027'));
    assert.equal(total(le10), 18);
  } finally {
    essai.nettoyer();
  }
});
