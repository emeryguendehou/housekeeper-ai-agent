// E01 story 1.3, lot 1 et lot 5 : les écrivains existants (déclaration, témoin, annulation,
// remplacement, contestation, échange, signalement) passent par le service des tours après la
// bascule, et les lecteurs existants lisent les tours neufs. Une épreuve par ligne de la matrice
// qui concerne les flux. Schémas de production, des obligations et des accords (fixtures), plus
// schema/e01.sql ; la bascule est faite ici par un import minimal des anciennes lignes (l'import
// complet, avec retour arrière, est éprouvé dans toursBascule.test.js).
//
// Aucun réseau, aucun envoi, numéros et identifiants fictifs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  attestDone, declareDone, nextGeneration, parisTimestamp, reopenTask
} from '../src/completionFlow.js';
import { applyContest, applyReplacement, applySwap, applySwapRevert, checkReplacement, checkSwap, checkSwapRevert } from '../src/cleaningAgreements.js';
import { checkContest } from '../src/cleaningAgreements.js';
import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { applyReaction, initializeReactionDone } from '../src/reactionDone.js';
import { retour } from '../src/tours/importBascule.js';
import { TOOL_DECLARATIONS, executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { declareTurnDone } from '../src/obligationFlow.js';
import { coverActive } from '../src/reactionSender.js';
import { comptes } from '../src/tours/comptes.js';
import { lireTours } from '../src/tours/donnees.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { lireEtMettreAJour } from '../src/tours/demarrage.js';
import { basculeActive, debrancher } from '../src/tours/lecture.js';
import { marquerRate } from '../src/tours/service.js';
import { REGLES_DIR, ecrireTemporaire } from './toursHelpers.js';
import { OB_SCHEMA, addOperation } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');

const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};

// Cycle du 13/12 (posé par l'ancien système) et cycle figé du 27/12 (échéance avancée au 31/12).
const PLAN13 = {
  bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris'
};
const PLAN27 = {
  bathroom: 'Bruno', toilets: 'Bruno', kitchen: 'Chris', vacuum_deep: 'Chris', common: 'Alex', mop: 'Alex'
};
const T13 = (code) => `cleaning:2026-12-13:${code}`;
const T27 = (code) => `cleaning:2026-12-27:${code}`;

const LEGACY = [
  'tm_tasks', 'tm_events', 'ob_events', 'ob_event_voids', 'ob_calendar_overrides', 'hk_completion_reversals',
  'tg_cycle_overrides', 'hk_task_attestations', 'hk_task_replacements', 'hk_cycle_swaps', 'hk_task_reassignments'
];

const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;

let db;
let counter = 0;

function ctx(name, extra = {}) {
  counter += 1;

  return {
    memberName: name, ownerJid: JID[name] ?? null, messageKey: `chat:EC${counter}`,
    isGroup: false, writeEnabled: true, ...extra
  };
}

const call = (name, args, context) => executeHouseholdTool(db, name, args, context);

function at(t, iso) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

const rows = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }));
const one = (sql, ...params) => db.prepare(sql).get(...params);

function snapshotLegacy() {
  return JSON.stringify(LEGACY.map((table) => db.prepare(`SELECT * FROM main.${table} ORDER BY rowid`).all()));
}

// Dans une transaction, comme executeWrite.
function transaction(work) {
  db.exec('BEGIN IMMEDIATE');

  try {
    const result = work();

    db.exec('COMMIT');

    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function addDays(day, n) {
  const date = new Date(`${day}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() + n);

  return date.toISOString().slice(0, 10);
}

// Import minimal : les tâches et événements de l'ancien système, les cycles figés 27/12 et 10/01
// (comme l'import réel), puis la ligne de bascule. Les clés d'événements d'origine sont gardées.
function basculer(jour = '2026-12-24') {
  const insertCycle = (dimanche, echeance) => Number(db.prepare(`
    INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'en cours', ?)
  `).run(dimanche, echeance, `${dimanche}T00:00:00+01:00`).lastInsertRowid);
  const insertTour = (cle, tache, cycle, echeance, titulaire, etat, auteur = null, origine = 'import') => Number(db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, origine)
    VALUES (?, ?, 'grand ménage', ?, ?, ?, ?, ?, ?)
  `).run(cle, tache, cycle, echeance, ID[titulaire], auteur === null ? null : ID[auteur], etat, origine).lastInsertRowid);
  const tours = new Map();
  const cycle13 = insertCycle('2026-12-13', '2026-12-19');

  for (const task of db.prepare("SELECT * FROM tm_tasks WHERE cleaning = 1 AND id LIKE 'cleaning:2026-12-13:%' ORDER BY id").all()) {
    const done = task.status === 'completed';

    tours.set(task.id, insertTour(
      `gm:2026-12-13:${task.task_code}`, task.task_code, cycle13, '2026-12-19', task.assigned_to,
      done ? 'fait' : 'prévu', done ? task.completed_by : null
    ));
  }

  const cycle27 = insertCycle('2026-12-27', '2026-12-31');

  for (const [code, name] of Object.entries(PLAN27)) insertTour(`gm:2026-12-27:${code}`, code, cycle27, '2026-12-31', name, 'prévu');

  const cycle10 = insertCycle('2027-01-10', '2027-01-16');

  for (const [code, name] of Object.entries(PLAN13)) insertTour(`gm:2027-01-10:${code}`, code, cycle10, '2027-01-16', name, 'prévu');

  const insertEvent = (tour, cycle, action, actor, le, cle, motif = null) => db.prepare(`
    INSERT INTO tr_evenements (tour_id, cycle_id, action, acteur_id, le, source, motif, cle)
    VALUES (?, ?, ?, ?, ?, 'import', ?, ?)
  `).run(tour, cycle, action, actor === null ? null : ID[actor], le, motif, cle);

  for (const event of db.prepare("SELECT * FROM tm_events WHERE action = 'completed' ORDER BY id").all()) {
    insertEvent(tours.get(event.task_id), cycle13, 'fait', event.actor, event.happened_at, event.event_key);
  }

  const code = { shutters: 'volets', bins: 'poubelles', dishwasher: 'lave_vaisselle', vacuum_regular: 'aspirateur', laundry: 'textiles' };

  for (const event of db.prepare("SELECT * FROM ob_events WHERE action = 'done' ORDER BY id").all()) {
    const tour = Number(db.prepare(`
      INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
      VALUES (?, ?, 'quotidien', ?, ?, ?, 'fait', 'import')
    `).run(`q:${event.event_key}`, code[event.obligation], event.day, ID[event.holder_before ?? event.performed_by],
      ID[event.performed_by]).lastInsertRowid);
    const temoin = event.declared_by !== event.performed_by && ID[event.declared_by] ? ID[event.declared_by] : null;

    db.prepare(`
      INSERT INTO tr_evenements (tour_id, action, acteur_id, temoin_id, le, source, cle)
      VALUES (?, 'fait', ?, ?, ?, ?, ?)
    `).run(tour, ID[event.performed_by], temoin, event.created_at, event.source, event.event_key);
  }

  db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, ?, ?, 1)")
    .run(jour, `${jour}T10:45:00+01:00`);
}

function seed() {
  const database = new DatabaseSync(':memory:');

  database.exec(PRODUCTION_SCHEMA);
  database.exec(OB_SCHEMA);
  database.exec(AGREEMENTS_SCHEMA);
  addOperation(database);
  database.exec(`CREATE TABLE hk_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT, domain TEXT,
    name TEXT, before_value TEXT, after_value TEXT, origin TEXT, ref TEXT, reason TEXT)`);
  appliquerSchema(database, schemaFile());
  initializeHouseholdTools(database);

  // Interrupteurs par fonction, allumés sur cette base de test seulement : sans ligne, une fonction est éteinte.
  for (const nom of ['declarations', 'poubelles', 'lave_vaisselle', 'aspirateur_entretien', 'volets', 'textiles']) {
    database.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'test', 'x')").run(nom);
  }

  for (const [name, id] of Object.entries(ID)) {
    database.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, name, JID[name]);
  }

  for (const [code, name] of Object.entries(PLAN13)) {
    database.prepare(`
      INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')
    `).run(T13(code), code, name);
  }

  return database;
}

beforeEach(() => {
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
  db = seed();
});

afterEach(() => {
  db.close();

  if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;
});

describe('E01-REQ-15 aspirateur en grand ménage', () => {
  test('le titulaire déclare le 28/12 : deux tours faits liés, l annulation retire les deux', (t) => {
    at(t, '2026-12-28T10:00:00+01:00');
    basculer();

    const done = call('declare_my_cleaning_task_done', { task_code: 'vacuum_deep' }, ctx('Chris'));

    assert.equal(done.done, true);
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-27:vacuum_deep'").etat, 'fait');

    const lie = one("SELECT * FROM tr_tours WHERE tache = 'aspirateur'");

    assert.equal(lie.etat, 'fait');
    assert.equal(lie.auteur_id, ID.Chris);
    assert.equal(lie.lie_a_tour_id, one("SELECT id FROM tr_tours WHERE cle = 'gm:2026-12-27:vacuum_deep'").id);
    assert.deepEqual(
      rows("SELECT obligation, performed_by, day FROM ob_events WHERE action = 'done'"),
      [{ obligation: 'vacuum_regular', performed_by: 'Chris', day: '2026-12-28' }]
    );

    const cancelled = call('cancel_done_declaration', { subject: 'vacuum_deep' }, ctx('Chris'));

    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(
      rows("SELECT tache, etat FROM tr_tours WHERE tache IN ('vacuum_deep', 'aspirateur') AND cle LIKE '%2026-12-27%' OR tache = 'aspirateur' ORDER BY tache"),
      [{ tache: 'aspirateur', etat: 'annulé' }, { tache: 'vacuum_deep', etat: 'prévu' }]
    );
    assert.equal(rows('SELECT * FROM ob_event_voids').length, 1);
  });

  test('l aspirateur d un autre : entretien seul, le tour du grand ménage reste ouvert', (t) => {
    at(t, '2026-12-28T10:00:00+01:00');
    basculer();

    const done = call('declare_turn_done', { obligation: 'vacuum_regular' }, ctx('Bruno'));

    assert.equal(done.done, true);
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-27:vacuum_deep'").etat, 'prévu');
    assert.equal(one("SELECT status FROM tm_tasks WHERE id = ?", T27('vacuum_deep')).status, 'pending');
    assert.deepEqual(rows("SELECT tache, auteur_id, lie_a_tour_id FROM tr_tours WHERE tache = 'aspirateur'"),
      [{ tache: 'aspirateur', auteur_id: ID.Bruno, lie_a_tour_id: null }]);
  });
});

describe('E01-REQ-16 partiel', () => {
  test('un partiel est un tour fait dans les vues, au grand ménage comme au quotidien', (t) => {
    at(t, '2026-12-15T10:00:00+01:00');
    basculer();

    const gm = call('declare_my_cleaning_task_done', { task_code: 'kitchen', partiel: true }, ctx('Bruno'));

    assert.equal(gm.done, true);
    assert.equal(gm.partiel, true);
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").etat, 'partiel');
    assert.equal(one('SELECT status FROM tm_tasks WHERE id = ?', T13('kitchen')).status, 'completed');
    assert.equal(one("SELECT action FROM tr_evenements WHERE cle = ?", `declare:${T13('kitchen')}`).action, 'partiel');

    const bins = call('declare_turn_done', { obligation: 'bins', partiel: true }, ctx('Alex'));

    assert.equal(bins.done, true);
    assert.equal(rows("SELECT performed_by FROM ob_events WHERE obligation = 'bins' AND action = 'done'").length, 1);
    assert.equal(one("SELECT etat FROM tr_tours WHERE tache = 'poubelles'").etat, 'partiel');
  });
});

describe('E01-REQ-17 serpillière', () => {
  test('sans aspirateur enregistré, aucun tour et le texte actuel', (t) => {
    at(t, '2026-12-15T10:00:00+01:00');
    basculer();

    const avant = one('SELECT COUNT(*) AS n FROM tr_evenements').n;
    const refus = call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris'));

    assert.equal(refus.done, false);
    assert.equal(refus.refusal, 'mop_before_vacuum');
    assert.equal(refus.aspirateur_attribue_a, 'Bruno');
    assert.ok(refus.message.includes('à Bruno'), refus.message);
    assert.equal(one('SELECT COUNT(*) AS n FROM tr_evenements').n, avant);

    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'vacuum_deep' }, ctx('Bruno')).done, true);
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris')).done, true);
  });
});

describe('E01-REQ-19 et E01-REQ-20 remplaçant et dette', () => {
  function remplacer(stamp = '2026-12-15T11:00:00+01:00') {
    const checked = checkReplacement(db, {
      cycleSunday: '2026-12-13', taskId: T13('kitchen'), responsible: 'Bruno', today: stamp.slice(0, 10)
    });

    assert.equal(checked.refusal, undefined);

    transaction(() => applyReplacement(db, {
      checked, responsible: 'Bruno', performer: 'Chris', agreementId: 7, stamp
    }));
  }

  test('Chris fait la cuisine de Bruno : le compte va à Chris, le tour reste à Bruno', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();
    remplacer();

    const tour = lireTours(db).find((ligne) => ligne.cle === 'gm:2026-12-13:kitchen');

    assert.deepEqual(
      { titulaire: tour.titulaire, auteur: tour.auteur, etat: tour.etat },
      { titulaire: 'Bruno', auteur: 'Chris', etat: 'fait' }
    );
    assert.deepEqual(
      comptes({ tours: lireTours(db), membres: ['Alex', 'Bruno', 'Chris'], taches: ['kitchen'], genre: 'grand ménage' }).kitchen,
      { Alex: 0, Bruno: 0, Chris: 1 }
    );
    assert.equal(one('SELECT completed_by FROM tm_tasks WHERE id = ?', T13('kitchen')).completed_by, 'Bruno');
    assert.equal(one('SELECT actor FROM tm_events WHERE event_key = ?', `replace:${T13('kitchen')}`).actor, 'Chris');
    assert.deepEqual(rows('SELECT * FROM hk_task_replacements'), []);
  });

  test('une dette est créée au remplacement, aucune en poubelles ni lave-vaisselle, une en volets', (t) => {
    at(t, '2026-12-28T20:00:00+01:00');
    basculer();
    remplacer('2026-12-28T11:00:00+01:00');

    assert.deepEqual(
      dettesOuvertes(db).map((d) => [d.membre, d.remplacant, d.tache]),
      [['Bruno', 'Chris', 'kitchen']]
    );

    // Poubelles et lave-vaisselle : chacun déclare, personne ne reçoit de dette.
    for (const [who, obligation] of [['Alex', 'bins'], ['Bruno', 'bins'], ['Chris', 'dishwasher'], ['Bruno', 'dishwasher']]) {
      at(t, `2026-12-28T${String(10 + counter % 9).padStart(2, '0')}:00:00+01:00`);
      assert.equal(call('declare_turn_done', { obligation, day: '2026-12-28' }, ctx(who)).done, true, `${who} ${obligation}`);
    }

    assert.deepEqual(dettesOuvertes(db, { tache: 'poubelles' }), []);
    assert.deepEqual(dettesOuvertes(db, { tache: 'lave_vaisselle' }), []);

    // Volets : un tour prévu pour Alex, Bruno le fait.
    db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
      VALUES ('v:2026-12-28', 'volets', 'quotidien', '2026-12-28', 1, 'prévu', 'moteur')`).run();
    at(t, '2026-12-28T20:30:00+01:00');
    assert.equal(call('declare_turn_done', { obligation: 'shutters', day: '2026-12-28' }, ctx('Bruno')).done, true);
    assert.deepEqual(
      dettesOuvertes(db, { tache: 'volets' }).map((d) => [d.membre, d.remplacant]),
      [['Alex', 'Bruno']]
    );
  });

  test('annuler le tour du remplaçant annule la dette (cas en plus)', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();
    remplacer();
    assert.equal(dettesOuvertes(db).length, 1);

    const cancelled = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Chris'));

    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(dettesOuvertes(db), []);
    assert.equal(rows('SELECT annulee_le FROM tr_dettes').filter((d) => d.annulee_le).length, 1);
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").etat, 'prévu');
  });
});

describe('E01-REQ-03 après le délai, échange, à cheval', () => {
  test('un tour raté déclaré devient fait', (t) => {
    at(t, '2026-12-21T10:00:00+01:00');
    basculer();

    const tour = one("SELECT id FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").id;

    assert.equal(marquerRate(db, { tourId: tour, stamp: '2026-12-21T00:10:00+01:00' }), true);

    const done = call('declare_my_cleaning_task_done', { task_code: 'kitchen', cycle: 'precedent' }, ctx('Bruno'));

    assert.equal(done.done, true);
    assert.equal(one('SELECT etat FROM tr_tours WHERE id = ?', tour).etat, 'fait');
    assert.deepEqual(rows('SELECT action FROM tr_evenements WHERE tour_id = ? ORDER BY id', tour).map((e) => e.action), ['raté', 'fait']);
  });

  test('échange : cycle en cours et cycle figé suivant permutés, le revert restitue', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const items = [
      { code: 'bathroom', from: 'Alex', to: 'Bruno' },
      { code: 'kitchen', from: 'Bruno', to: 'Alex' }
    ];
    const checked = checkSwap(db, { items, cycleSunday: '2026-12-13', today: '2026-12-15', time: '11:00', limitTime: '18:00' });

    assert.equal(checked.refusal, undefined, JSON.stringify(checked));

    transaction(() => applySwap(db, { agreementId: 21, checked, updatedAt: '2026-12-15T11:00:00+01:00', createdAt: '2026-12-15T11:00:00+01:00' }));

    const titulaire = (cle) => one('SELECT titulaire_id AS t FROM tr_tours WHERE cle = ?', cle).t;

    assert.equal(titulaire('gm:2026-12-13:bathroom'), ID.Bruno);
    assert.equal(titulaire('gm:2026-12-13:kitchen'), ID.Alex);
    // Le cycle figé suivant : Alex a le salon (common), Bruno la salle de bain (bathroom), permutés.
    assert.equal(titulaire('gm:2026-12-27:common'), ID.Bruno);
    assert.equal(titulaire('gm:2026-12-27:bathroom'), ID.Alex);
    assert.equal(titulaire('gm:2026-12-27:kitchen'), ID.Chris);
    assert.equal(one("SELECT assigned_to FROM tm_tasks WHERE id = ?", T13('bathroom')).assigned_to, 'Bruno');
    assert.equal(rows("SELECT COUNT(*) AS n FROM tr_evenements WHERE action = 'échangé'")[0].n >= 2, true);

    const revert = checkSwapRevert(db, {
      agreementId: 21, items: checked.items, today: '2026-12-15', time: '12:00', limitTime: '18:00'
    });

    assert.equal(revert.refusal, undefined, JSON.stringify(revert));
    transaction(() => applySwapRevert(db, {
      agreementId: 21, checked: revert, updatedAt: '2026-12-15T12:00:00+01:00', revertedAt: '2026-12-15T12:00:00+01:00'
    }));
    assert.equal(titulaire('gm:2026-12-13:bathroom'), ID.Alex);
    assert.equal(titulaire('gm:2026-12-13:kitchen'), ID.Bruno);
    assert.equal(titulaire('gm:2026-12-27:common'), ID.Alex);
    assert.equal(titulaire('gm:2026-12-27:bathroom'), ID.Bruno);
    assert.equal(rows('SELECT * FROM hk_cycle_swaps').length, 0);
  });

  test('à cheval : déclaration envoyée avant la bascule, traitée après, datée à son heure', (t) => {
    // Avant la bascule : ancien système.
    at(t, '2026-12-23T20:00:00+01:00');
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen', cycle: 'precedent' }, ctx('Bruno')).done, true);
    assert.equal(call('declare_turn_done', { obligation: 'bins' }, ctx('Alex')).done, true);
    assert.equal(rows('SELECT * FROM tm_events').length, 1);

    // Après : bascule le 24/12 à 10 h 45.
    at(t, '2026-12-24T10:50:00+01:00');
    basculer();
    assert.equal(basculeActive(db), true);

    // Un message envoyé à 22 h 30 la veille, traité maintenant.
    const envoye = new Date('2026-12-23T22:30:00+01:00');
    const done = call('declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'precedent' }, ctx('Alex', { now: envoye }));

    assert.equal(done.done, true);
    assert.equal(one('SELECT le FROM tr_evenements WHERE cle = ?', `declare:${T13('bathroom')}`).le, '2026-12-23T22:30:00+01:00');
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-13:bathroom'").etat, 'fait');
  });

  test('à cheval : le ✅ et l annulation d une déclaration d avant la bascule restent valables (cas en plus)', (t) => {
    at(t, '2026-12-23T20:00:00+01:00');
    const kitchen = call('declare_my_cleaning_task_done', { task_code: 'kitchen', cycle: 'precedent' }, ctx('Bruno'));
    const bins = call('declare_turn_done', { obligation: 'bins' }, ctx('Alex'));
    const cover = `ob:${one("SELECT event_key FROM ob_events WHERE obligation = 'bins'").event_key}`;
    const coverKitchen = `cleaning:${T13('kitchen')}:g0`;

    assert.equal(kitchen.done, true);
    assert.equal(bins.done, true);
    assert.equal(coverActive(db, coverKitchen), true);
    assert.equal(coverActive(db, cover), true);

    at(t, '2026-12-24T10:50:00+01:00');
    basculer();

    // Mêmes clés qu'avant la bascule : les couvertures posées sur les anciens messages tiennent.
    assert.equal(coverActive(db, coverKitchen), true);
    assert.equal(coverActive(db, cover), true);

    const retiree = call('cancel_done_declaration', { subject: 'kitchen' }, ctx('Bruno'));

    assert.equal(retiree.cancelled, true);
    assert.equal(coverActive(db, coverKitchen), false);
    assert.equal(nextGeneration(db, T13('kitchen')), 1);
    assert.equal(call('cancel_done_declaration', { subject: 'bins' }, ctx('Alex')).cancelled, true);
    assert.equal(coverActive(db, cover), false);
  });
});

describe('E01-REQ-29 contestation et signalement', () => {
  test('contestation : événement avec le cycle en cours, le tour est rouvert', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();
    assert.equal(call('attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno' }, ctx('Alex')).done, true);
    assert.equal(rows('SELECT * FROM hk_task_attestations').length, 0);

    const eventKey = `attest:${T13('kitchen')}`;
    const checked = checkContest(db, { cycleSunday: '2026-12-13', taskId: T13('kitchen'), responsible: 'Bruno', eventKey, today: '2026-12-15' });

    assert.equal(checked.refusal, undefined, JSON.stringify(checked));
    transaction(() => applyContest(db, { checked, responsible: 'Bruno', messageKey: 'chat:CONTEST', stamp: '2026-12-15T11:30:00+01:00' }));

    const cycle = one("SELECT id FROM tr_cycles WHERE dimanche = '2026-12-13'").id;
    const conteste = one("SELECT tour_id, cycle_id FROM tr_evenements WHERE action = 'contesté'");

    assert.equal(conteste.cycle_id, cycle);
    assert.equal(conteste.tour_id, one("SELECT id FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").id);
    assert.equal(one('SELECT status FROM tm_tasks WHERE id = ?', T13('kitchen')).status, 'pending');
  });

  test('signalement avec et sans tour : deux événements avec le cycle en cours', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const avec = call('report_not_my_turn', { task_code: 'common' }, ctx('Chris'));
    const sans = call('report_not_my_turn', { note: 'ce n etait pas mon tour' }, ctx('Bruno'));

    assert.equal(avec.signaled, true);
    assert.equal(avec.avec_tour, true);
    assert.equal(sans.signaled, true);
    assert.equal(sans.avec_tour, false);
    assert.doesNotMatch(avec.message, /:/);

    const cycle = one("SELECT id FROM tr_cycles WHERE dimanche = '2026-12-13'").id;
    const events = rows("SELECT acteur_id, tour_id IS NULL AS sans_tour, cycle_id FROM tr_evenements WHERE action = 'signalé' ORDER BY id");

    assert.deepEqual(events, [
      { acteur_id: ID.Chris, sans_tour: 0, cycle_id: cycle },
      { acteur_id: ID.Bruno, sans_tour: 1, cycle_id: cycle }
    ]);
  });

  test('l outil de signalement et le paramètre partiel n existent pas avant la bascule', () => {
    assert.equal(basculeActive(db), false);
    assert.deepEqual(call('report_not_my_turn', {}, ctx('Bruno')), { error: 'Cet outil n’est pas disponible pour le moment.' });
  });

  test('le paramètre partiel des outils du grand ménage n est déclaré qu après la bascule, au démarrage de l agent', () => {
    const declare = () => TOOL_DECLARATIONS.filter((d) => ['declare_my_cleaning_task_done', 'attest_cleaning_task_done'].includes(d.name));

    initializeHouseholdTools(db);
    assert.equal(declare().length, 2);
    assert.ok(declare().every((d) => !('partiel' in d.parameters.properties)));

    basculer();
    initializeHouseholdTools(db);
    assert.ok(declare().every((d) => d.parameters.properties.partiel?.type === 'BOOLEAN'));

    debrancher(db);
    db.prepare('UPDATE tr_bascule SET active = 0').run();
    initializeHouseholdTools(db);
    assert.ok(declare().every((d) => !('partiel' in d.parameters.properties)));
  });
});

describe('E01-REQ-21 entrée unique, doublon', () => {
  test('après la bascule, une série de flux ne modifie aucune ancienne table', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const avant = snapshotLegacy();

    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno')).done, true);
    assert.equal(call('attest_cleaning_task_done', { task_code: 'bathroom', responsible_name: 'Alex' }, ctx('Chris')).done, true);
    assert.equal(call('cancel_done_declaration', { subject: 'bathroom' }, ctx('Alex')).cancelled, true);
    assert.equal(call('declare_turn_done', { obligation: 'bins' }, ctx('Alex')).done, true);
    assert.equal(call('declare_turn_done', { obligation: 'dishwasher' }, ctx('Bruno')).done, true);
    assert.equal(call('cancel_done_declaration', { subject: 'bins' }, ctx('Alex')).cancelled, true);
    assert.equal(call('report_not_my_turn', { task_code: 'mop' }, ctx('Chris')).signaled, true);

    const items = [{ code: 'toilets', from: 'Alex', to: 'Chris' }, { code: 'mop', from: 'Chris', to: 'Alex' }];
    const checked = checkSwap(db, { items, cycleSunday: '2026-12-13', today: '2026-12-15', time: '11:00', limitTime: '18:00' });

    assert.equal(checked.refusal, undefined, JSON.stringify(checked));
    transaction(() => applySwap(db, { agreementId: 31, checked, updatedAt: '2026-12-15T11:30:00+01:00', createdAt: '2026-12-15T11:30:00+01:00' }));

    const remplace = checkReplacement(db, { cycleSunday: '2026-12-13', taskId: T13('common'), responsible: 'Chris', today: '2026-12-15' });

    transaction(() => applyReplacement(db, { checked: remplace, responsible: 'Chris', performer: 'Bruno', agreementId: 32, stamp: '2026-12-15T11:40:00+01:00' }));

    assert.equal(snapshotLegacy(), avant);
    assert.equal(rows('SELECT * FROM tr_evenements').length > 5, true);
  });

  test('même message deux fois, ou deux messages rapprochés : un seul tour', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const meme = { memberName: 'Alex', obligation: 'bins', messageKey: 'chat:SAME', now: new Date() };
    const premier = transaction(() => declareTurnDone(db, meme));
    const second = transaction(() => declareTurnDone(db, meme));

    assert.equal(premier.done, true);
    assert.equal(second.deja_enregistre, true);
    assert.equal(second._event_id, premier._event_id);

    // « ✅ puis texte » : deux messages à moins de deux heures, même personne, même tâche.
    const autre = transaction(() => declareTurnDone(db, { ...meme, messageKey: 'chat:OTHER' }));

    assert.equal(autre.deja_enregistre, true);
    assert.equal(rows("SELECT * FROM tr_tours WHERE tache = 'poubelles'").length, 1);
  });

  test('une déclaration lue depuis les tours neufs change le tour suivant (get_household_turns)', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const avant = call('get_household_turns', { obligation: 'bins' }, ctx('Alex'));

    assert.equal(call('declare_turn_done', { obligation: 'bins' }, ctx('Alex')).done, true);

    const apres = call('get_household_turns', { obligation: 'bins' }, ctx('Alex'));

    assert.notDeepEqual(apres, avant);
    assert.equal(rows("SELECT * FROM main.ob_events WHERE action = 'done'").length, 0);
  });
});

describe('INV-14 identité', () => {
  test('un autre auteur fourni par l IA est refusé, celui du code reste', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const refus = call('report_not_my_turn', { author_name: 'Bruno' }, ctx('Chris'));

    assert.equal(refus.signaled, false);
    assert.equal(refus.refusal, 'auteur_different');
    assert.equal(rows("SELECT * FROM tr_evenements WHERE action = 'signalé'").length, 0);

    // Même nom que l'auteur du code : accepté, auteur du code.
    assert.equal(call('report_not_my_turn', { author_name: 'chris' }, ctx('Chris')).signaled, true);
    assert.equal(one("SELECT acteur_id FROM tr_evenements WHERE action = 'signalé'").acteur_id, ID.Chris);

    // Outils de déclaration : aucun paramètre d'auteur n'existe.
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen', member_name: 'Bruno' }, ctx('Chris')).error, 'Paramètres invalides.');

    // Témoignage : l'auteur est le déclarant du code, la personne vue est la personne qui l'a faite.
    assert.equal(call('declare_turn_done', { obligation: 'bins', performed_by_name: 'Bruno' }, ctx('Chris')).done, true);

    const event = one("SELECT acteur_id, temoin_id FROM tr_evenements WHERE cle LIKE 'done:bins:%' ORDER BY id DESC LIMIT 1");

    assert.deepEqual({ ...event }, { acteur_id: ID.Bruno, temoin_id: ID.Chris });
  });
});

describe('règles invalides pendant une déclaration (cas en plus)', () => {
  test('la déclaration passe : elle ne lit aucune règle', async (t) => {
    at(t, '2026-12-15T11:00:00+01:00');
    basculer();

    const invalide = ecrireTemporaire('version: nimporte quoi\n: [\n');
    const sorties = [];
    const lecture = await lireEtMettreAJour({
      db,
      sortie: { envoyer: async (message) => { sorties.push(message); } },
      clock: () => new Date(),
      env: { HOUSEKEEPER_REGLES_DIR: REGLES_DIR, HOUSEKEEPER_REGLES_FOYER: invalide },
      adminNom: null
    });

    assert.notEqual(lecture.etat, 'à jour');

    const done = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));

    assert.equal(done.done, true);
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").etat, 'fait');
  });
});

describe('sans ligne de bascule, comportement d avant', () => {
  test('les anciennes tables sont écrites et les tours neufs restent vides', (t) => {
    at(t, '2026-12-15T11:00:00+01:00');

    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno')).done, true);
    assert.equal(call('declare_turn_done', { obligation: 'bins' }, ctx('Alex')).done, true);
    assert.equal(rows('SELECT * FROM tm_events').length, 1);
    assert.equal(rows("SELECT * FROM ob_events WHERE action = 'done'").length, 1);
    assert.equal(rows('SELECT * FROM tr_tours').length, 0);
    assert.equal(rows('SELECT * FROM tr_evenements').length, 0);
    assert.equal(parisTimestamp(new Date()).slice(0, 10), '2026-12-15');
    assert.equal(typeof attestDone, 'function');
    assert.equal(typeof declareDone, 'function');
    assert.equal(typeof reopenTask, 'function');
  });
});

// ============================================================
// Avant et après la bascule (story 1.3, reportée au 29/12) : ce qui est posé avant la bascule et
// terminé après elle. Le cycle du 27/12 est déjà dans tm_tasks (l'ancien générateur l'a ouvert le
// 27/12 à 00:10) et est importé par la bascule ; les accords et les messages d'avant restent lus.
// ============================================================

describe('avant et après la bascule', () => {
  const ACCORDS = ['declarations', 'reactions', 'echanges_remplacements'];
  const BRUNO_ECHANGE = { kind: 'cleaning_swap', with_member: 'Bruno', my_task: 'common', their_task: 'bathroom' };
  const T = (code) => `cleaning:2026-12-27:${code}`;
  let envAccords;

  function cycle2712() {
    for (const [code, name] of Object.entries(PLAN27)) {
      db.prepare(`
        INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
        VALUES (?, ?, ?, '2027-01-02T12:00:00+01:00', 'pending', 1, 'x', 'x')
      `).run(T(code), code, name);
    }

    // Comme l'ancien générateur : échéance au samedi 02/01, avancée au 31/12 par une exception de fête.
    db.prepare(`INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
      VALUES ('set-deadline:2026-12-27', 'override', '{}', 'fête', 't', '2026-12-08T21:07:25+01:00')`).run();
    db.prepare(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
      VALUES ('2026-12-27', '2026-12-31', 'holiday', 'set-deadline:2026-12-27', '2026-12-08T21:07:25+01:00')`).run();
  }

  function contexte(name, iso) {
    counter += 1;

    return {
      memberId: ID[name], memberName: name, ownerJid: JID[name], messageKey: `chat:AB${counter}`,
      isGroup: false, writeEnabled: true, groupWriteAllowed: false, now: new Date(iso)
    };
  }

  beforeEach(() => {
    envAccords = process.env.HOUSEKEEPER_AGREEMENTS_FILE;
    process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(REGLES_DIR, '..', 'config', 'agreements.json');

    for (const nom of ACCORDS) {
      db.prepare("INSERT OR REPLACE INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'test', 'x')").run(nom);
    }

    initializeReactionDone(db);
    cycle2712();
  });

  afterEach(() => {
    if (envAccords === undefined) delete process.env.HOUSEKEEPER_AGREEMENTS_FILE;
    else process.env.HOUSEKEEPER_AGREEMENTS_FILE = envAccords;
  });

  test('(a) un échange du grand ménage proposé avant la bascule est accepté après : les deux cycles permutés, journal, retour arrière', (t) => {
    at(t, '2026-12-28T15:00:00+01:00');

    const proposition = call('propose_exchange', BRUNO_ECHANGE, contexte('Alex', '2026-12-28T15:00:00+01:00'));

    assert.equal(proposition.demande_envoyee, true, JSON.stringify(proposition));
    assert.equal(one('SELECT status FROM hk_agreements WHERE id = ?', proposition.id).status, 'pending');

    // Bascule le lendemain à 10:45 ; la demande attend toujours (24 h).
    at(t, '2026-12-29T10:45:00+01:00');
    basculer('2026-12-29');
    assert.equal(basculeActive(db), true);

    const reponse = call('answer_exchange', { answer: 'accept' }, contexte('Bruno', '2026-12-29T11:30:00+01:00'));

    assert.equal(reponse.etat, 'appliqué', JSON.stringify(reponse));
    assert.equal(reponse.ta_nouvelle_tache, 'le salon et les espaces communs');
    assert.equal(one('SELECT status FROM hk_agreements WHERE id = ?', proposition.id).status, 'applied');

    // Les tours, lus par les vues : cycle du 27/12 permuté, cycle du 10/01 permuté aussi.
    assert.equal(one("SELECT assigned_to FROM tm_tasks WHERE id = ?", T('common')).assigned_to, 'Bruno');
    assert.equal(one("SELECT assigned_to FROM tm_tasks WHERE id = ?", T('bathroom')).assigned_to, 'Alex');
    assert.deepEqual(
      rows("SELECT t.tache, m.name AS titulaire FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id JOIN members m ON m.id = t.titulaire_id WHERE c.dimanche = '2027-01-10' AND t.tache IN ('bathroom', 'kitchen')"),
      [{ tache: 'bathroom', titulaire: 'Bruno' }, { tache: 'kitchen', titulaire: 'Alex' }]
    );
    assert.equal(rows(`SELECT * FROM tr_evenements WHERE action = 'échangé' AND cle LIKE 'echange:${proposition.id}:%'`).length, 4);
    // Rien n'est écrit dans les anciennes tables de l'échange.
    assert.equal(rows('SELECT * FROM hk_cycle_swaps').length, 0);
    assert.equal(rows('SELECT * FROM hk_task_reassignments').length, 0);

    // Retour arrière voie B : la ligne est désactivée ; le cycle du 27/12, qui existe dans tm_tasks, reprend l'échange.
    debrancher(db);

    const rapport = retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T12:00:00+01:00' });

    assert.equal(basculeActive(db), false);
    assert.equal(one("SELECT assigned_to FROM tm_tasks WHERE id = ?", T('common')).assigned_to, 'Bruno');
    assert.equal(one("SELECT assigned_to FROM tm_tasks WHERE id = ?", T('bathroom')).assigned_to, 'Alex');
    assert.equal(rapport.rejoues.tm_tasks, 2);
    // Le cycle du 10/01 n'existe pas dans l'ancien système : l'échange qui le touche est annoncé comme perdu.
    assert.equal(rapport.perdus.nonRejoues.length, 2, JSON.stringify(rapport.perdus));
    assert.ok(rapport.perdus.nonRejoues.every((ligne) => ligne.includes('cleaning:2027-01-10:') && ligne.includes("n'existe pas")), JSON.stringify(rapport.perdus));
    // Une deuxième exécution ne rejoue plus rien.
    assert.equal(retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T12:05:00+01:00' }).rejoues.tm_tasks, 0);
  });

  test('(b) un ✅ posé après la bascule sur un rappel du grand ménage envoyé avant : tour fait, annulation par retrait du ✅, retour arrière', (t) => {
    at(t, '2026-12-28T10:00:00+01:00');

    // Rappel privé envoyé le 28/12 à Alex, pour sa tâche du 27/12 (common) ; message_id connu du transport.
    db.prepare(`
      INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
        fingerprint, body, preference_applies, status, message_id, created_at, updated_at)
      VALUES ('prod:test:rappel-27', 'cleaning_reminder', 'member', ?, '2026-12-27', '2026-12-28', ?, 'f', 'corps', 1,
        'sent', 'MSG-RAPPEL-27', 'x', 'x')
    `).run(ID.Alex, JSON.stringify([T('common')]));

    at(t, '2026-12-29T10:45:00+01:00');
    basculer('2026-12-29');

    const maintenant = new Date('2026-12-29T14:00:00+01:00');
    const membre = { member_id: ID.Alex, name: 'Alex' };
    const pose = transaction(() => applyReaction(db, {
      targetId: 'MSG-RAPPEL-27', emoji: '✅', member: membre, isGroup: false, messageKey: 'react:ab1', now: maintenant,
      emojis: new Set(['✅'])
    }));

    assert.equal(pose.action, 'declared', JSON.stringify(pose));
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-27:common'").etat, 'fait');
    assert.equal(one('SELECT status FROM tm_tasks WHERE id = ?', T('common')).status, 'completed');
    assert.equal(rows("SELECT * FROM tr_evenements WHERE action = 'fait' AND cle LIKE 'declare:cleaning:2026-12-27:common%'").length, 1);

    // Retour arrière voie B : la tâche est faite dans l'ancien système aussi.
    debrancher(db);

    const rapport = retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T15:00:00+01:00' });

    assert.equal(basculeActive(db), false);
    assert.equal(rapport.rejoues.tm_events, 1);
    assert.equal(one('SELECT status FROM tm_tasks WHERE id = ?', T('common')).status, 'completed');
    assert.equal(retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T15:05:00+01:00' }).rejoues.tm_events, 0);
  });

  test('(b) suite : le ✅ retiré après la bascule annule le tour fait', (t) => {
    at(t, '2026-12-28T10:00:00+01:00');
    db.prepare(`
      INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
        fingerprint, body, preference_applies, status, message_id, created_at, updated_at)
      VALUES ('prod:test:rappel-27', 'cleaning_reminder', 'member', ?, '2026-12-27', '2026-12-28', ?, 'f', 'corps', 1,
        'sent', 'MSG-RAPPEL-27', 'x', 'x')
    `).run(ID.Alex, JSON.stringify([T('common')]));
    at(t, '2026-12-29T10:45:00+01:00');
    basculer('2026-12-29');

    const membre = { member_id: ID.Alex, name: 'Alex' };
    const base = { targetId: 'MSG-RAPPEL-27', member: membre, isGroup: false, emojis: new Set(['✅']) };

    assert.equal(transaction(() => applyReaction(db, { ...base, emoji: '✅', messageKey: 'react:ab2', now: new Date('2026-12-29T14:00:00+01:00') })).action, 'declared');

    const retrait = transaction(() => applyReaction(db, { ...base, emoji: null, removed: true, messageKey: 'react:ab3', now: new Date('2026-12-29T14:10:00+01:00') }));

    assert.equal(retrait.action, 'cancelled', JSON.stringify(retrait));
    assert.equal(one("SELECT etat FROM tr_tours WHERE cle = 'gm:2026-12-27:common'").etat, 'prévu');
    assert.equal(one('SELECT status FROM tm_tasks WHERE id = ?', T('common')).status, 'pending');
  });
});
