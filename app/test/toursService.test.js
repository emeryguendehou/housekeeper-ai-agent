// E01 story 1.3, lot 1 : l'entrée unique des écritures (service.js) et la lecture par les vues.
// Base de test construite ici : les anciennes tables sont créées vides et sans contrainte inutile,
// les tables neuves viennent de schema/e01.sql.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { basculeActive, debrancher, rebrancher } from '../src/tours/lecture.js';
import {
  RefusService, annulerFaitQuotidien, consigner, echangerGrandMenage, echangerVolets, marquerFaitGrandMenage,
  marquerFaitQuotidien, marquerRate, revertirEchange, revoquerEchangeVolets, rouvrirGrandMenage
} from '../src/tours/service.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { REGLES_DIR } from './toursHelpers.js';

export const FICHIER_LECTURE = process.env.HOUSEKEEPER_TOURS_LECTURE ||
  join(REGLES_DIR, '..', 'config', 'tours_lecture.sql');

const ANCIENNES = `
  CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT UNIQUE, active INTEGER DEFAULT 1);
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
  CREATE TABLE tg_cycle_overrides (cycle_sunday TEXT, deadline_day TEXT, kind TEXT, operation_key TEXT, created_at TEXT);
`;

// Trois membres (Alex, Bruno, Chris), un cycle du 13/12 et un cycle figé du 27/12, six tours chacun.
export function baseDeTest({ bascule = true } = {}) {
  const db = new DatabaseSync(':memory:');

  db.exec(ANCIENNES);
  appliquerSchema(db, schemaFile());
  db.exec("INSERT INTO members (id, name) VALUES (1, 'Alex'), (2, 'Bruno'), (3, 'Chris')");

  const cycles = [['2026-12-13', '2026-12-19'], ['2026-12-27', '2026-12-31']];
  const repartition = {
    bathroom: 1, toilets: 1, kitchen: 2, vacuum_deep: 2, common: 3, mop: 3
  };

  for (const [dimanche, echeance] of cycles) {
    db.prepare(`INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'en cours', ?)`)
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
    db.prepare(`INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)`).run();
    assert.equal(basculeActive(db, FICHIER_LECTURE), true);
  }

  return db;
}

const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((l) => ({ ...l }));

test('sans ligne de bascule, rien n est rebranché et les anciennes tables restent lues', () => {
  const db = baseDeTest({ bascule: false });

  assert.equal(basculeActive(db, FICHIER_LECTURE), false);
  assert.equal(rebrancher(db, FICHIER_LECTURE), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type = 'view'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tm_tasks').get().n, 0);
});

test('bascule active : tm_tasks lit tr_tours, échéance au samedi du cycle, identifiant d ancien format', () => {
  const db = baseDeTest();
  const taches = lignes(db, 'SELECT id, task_code, assigned_to, status, due_at FROM tm_tasks ORDER BY id');

  assert.equal(taches.length, 12);
  const sdb = taches.find((t) => t.id === 'cleaning:2026-12-13:bathroom');

  assert.deepEqual(sdb, {
    id: 'cleaning:2026-12-13:bathroom', task_code: 'bathroom', assigned_to: 'Alex', status: 'pending',
    due_at: '2026-12-19T12:00:00+01:00'
  });
  assert.equal(taches.find((t) => t.id === 'cleaning:2026-12-27:mop').due_at, '2027-01-02T12:00:00+01:00');
});

test('déclaration, témoin, annulation puis nouvelle déclaration : génération et clés comme avant', () => {
  const db = baseDeTest();
  const id = 'cleaning:2026-12-13:bathroom';

  marquerFaitGrandMenage(db, {
    taskId: id, responsable: 'Alex', acteur: 'Alex', genre: 'declare', cle: `declare:${id}`, stamp: '2026-12-14T10:00:00+01:00'
  });
  assert.equal(db.prepare('SELECT status, completed_by FROM tm_tasks WHERE id = ?').get(id).status, 'completed');
  assert.equal(db.prepare('SELECT actor FROM tm_events WHERE task_id = ?').get(id).actor, 'Alex');

  rouvrirGrandMenage(db, {
    taskId: id, eventKey: `declare:${id}`, memberName: 'Alex', role: 'declarant', stamp: '2026-12-14T11:00:00+01:00'
  });
  assert.equal(db.prepare('SELECT status FROM tm_tasks WHERE id = ?').get(id).status, 'pending');
  assert.deepEqual(
    lignes(db, 'SELECT task_id, generation, original_event_key, reversed_by, role FROM hk_completion_reversals'),
    [{ task_id: id, generation: 0, original_event_key: `declare:${id}`, reversed_by: 'Alex', role: 'declarant' }]
  );

  marquerFaitGrandMenage(db, {
    taskId: id, responsable: 'Alex', acteur: 'Bruno', genre: 'attest', cle: `attest:${id}:g1`, stamp: '2026-12-14T12:00:00+01:00'
  });
  assert.equal(db.prepare('SELECT actor FROM tm_events WHERE event_key = ?').get(`attest:${id}:g1`).actor, 'Bruno');
  assert.equal(db.prepare('SELECT completed_by FROM tm_tasks WHERE id = ?').get(id).completed_by, 'Alex');
});

test('INV-14 : un auteur revendiqué différent est refusé sans écriture', () => {
  const db = baseDeTest();
  const id = 'cleaning:2026-12-13:kitchen';

  assert.throws(() => marquerFaitGrandMenage(db, {
    taskId: id, responsable: 'Bruno', acteur: 'Bruno', genre: 'declare', cle: `declare:${id}`,
    stamp: '2026-12-14T10:00:00+01:00', revendique: 'Chris'
  }), (e) => e instanceof RefusService && e.code === 'auteur_different');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n, 0);
});

test('remplacement : le remplaçant a le compte, dette créée, annuler annule la dette', () => {
  const db = baseDeTest();
  const id = 'cleaning:2026-12-13:common';

  marquerFaitGrandMenage(db, {
    taskId: id, responsable: 'Chris', acteur: 'Bruno', genre: 'replace', cle: `replace:${id}`,
    stamp: '2026-12-15T10:00:00+01:00', accordId: 7
  });

  const tour = db.prepare('SELECT titulaire_id, auteur_id, etat FROM tr_tours WHERE cle = ?').get('gm:2026-12-13:common');

  assert.deepEqual({ ...tour }, { titulaire_id: 3, auteur_id: 2, etat: 'fait' });
  assert.deepEqual(dettesOuvertes(db).map((d) => [d.membre, d.remplacant, d.tache]), [['Chris', 'Bruno', 'common']]);
  assert.equal(db.prepare('SELECT actor FROM tm_events WHERE event_key = ?').get(`replace:${id}`).actor, 'Bruno');

  rouvrirGrandMenage(db, {
    taskId: id, eventKey: `replace:${id}`, memberName: 'Bruno', role: 'declarant', stamp: '2026-12-15T11:00:00+01:00'
  });
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_dettes WHERE annulee_le IS NOT NULL').get().n, 1);
});

test('aspirateur du grand ménage : deux tours faits liés, l annulation retire les deux', () => {
  const db = baseDeTest();
  const id = 'cleaning:2026-12-13:vacuum_deep';
  const evt = { eventKey: `declare:${id}` };

  marquerFaitGrandMenage(db, {
    taskId: id, responsable: 'Bruno', acteur: 'Bruno', genre: 'declare', cle: evt.eventKey, stamp: '2026-12-16T10:00:00+01:00'
  });

  const faits = lignes(db, "SELECT obligation, performed_by, day FROM ob_events WHERE action = 'done'");

  assert.deepEqual(faits, [{ obligation: 'vacuum_regular', performed_by: 'Bruno', day: '2026-12-16' }]);

  rouvrirGrandMenage(db, { taskId: id, eventKey: evt.eventKey, memberName: 'Bruno', role: 'declarant', stamp: '2026-12-16T11:00:00+01:00' });
  assert.equal(db.prepare('SELECT status FROM tm_tasks WHERE id = ?').get(id).status, 'pending');
  assert.equal(lignes(db, 'SELECT id FROM ob_events').length, 1);
  assert.equal(lignes(db, 'SELECT event_id FROM ob_event_voids').length, 1);
});

test('quotidien : fait, doublon sur la même clé, témoin, annulation', () => {
  const db = baseDeTest();
  const base = {
    obligation: 'bins', jour: '2026-12-24', performer: 'Chris', declarant: 'Chris', holderBefore: 'Chris',
    cle: 'done:bins:abc', stamp: '2026-12-24T09:00:00+01:00'
  };
  const premier = marquerFaitQuotidien(db, base);
  const second = marquerFaitQuotidien(db, base);

  assert.equal(second.doublon, true);
  assert.equal(second.evenementId, premier.evenementId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours WHERE tache = ?').get('poubelles').n, 1);

  const vue = db.prepare('SELECT id, performed_by, declared_by, holder_before FROM ob_events WHERE event_key = ?').get('done:bins:abc');

  assert.equal(vue.id, premier.evenementId);
  assert.equal(vue.performed_by, 'Chris');

  marquerFaitQuotidien(db, {
    ...base, performer: 'Alex', declarant: 'Bruno', holderBefore: 'Alex', cle: 'done:dishwasher:xyz', obligation: 'dishwasher'
  });
  const temoin = db.prepare('SELECT performed_by, declared_by FROM ob_events WHERE event_key = ?').get('done:dishwasher:xyz');

  assert.deepEqual({ ...temoin }, { performed_by: 'Alex', declared_by: 'Bruno' });

  annulerFaitQuotidien(db, { evenementVue: premier.evenementId, memberName: 'Chris', role: 'declarant', stamp: '2026-12-24T09:30:00+01:00' });
  assert.deepEqual(lignes(db, 'SELECT event_id FROM ob_event_voids'), [{ event_id: premier.evenementId }]);
});

test('quotidien : pas de dette en poubelles, dette en volets ; un seul tour matché par déclaration', () => {
  const db = baseDeTest();

  db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('v:2026-12-28', 'volets', 'quotidien', '2026-12-28', 1, 'prévu', 'moteur')`).run();

  const r = marquerFaitQuotidien(db, {
    obligation: 'shutters', jour: '2026-12-28', performer: 'Bruno', declarant: 'Bruno', cle: 'done:shutters:s1',
    stamp: '2026-12-28T20:00:00+01:00'
  });

  assert.ok(r.detteId);
  assert.deepEqual(dettesOuvertes(db).map((d) => [d.membre, d.remplacant, d.tache]), [['Alex', 'Bruno', 'volets']]);

  annulerFaitQuotidien(db, { evenementVue: r.evenementId, memberName: 'Bruno', role: 'declarant', stamp: '2026-12-28T20:10:00+01:00' });
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare("SELECT etat FROM tr_tours WHERE cle = 'v:2026-12-28'").get().etat, 'prévu');

  marquerFaitQuotidien(db, {
    obligation: 'bins', jour: '2026-12-28', performer: 'Bruno', declarant: 'Bruno', holderBefore: 'Alex',
    cle: 'done:bins:b1', stamp: '2026-12-28T20:20:00+01:00'
  });
  assert.deepEqual(dettesOuvertes(db), []);
});

test('échange du grand ménage : cycle en cours et cycle figé suivant permutés, revert restitue', () => {
  const db = baseDeTest();

  // Alex (salle de bain) et Bruno (cuisine) échangent des grosses tâches.
  const r = echangerGrandMenage(db, {
    accordId: 5, taille: 'heavy', stamp: '2026-12-14T10:00:00+01:00', acteur: 'Alex',
    items: [
      { taskId: 'cleaning:2026-12-13:bathroom', from: 'Alex', to: 'Bruno' },
      { taskId: 'cleaning:2026-12-13:kitchen', from: 'Bruno', to: 'Alex' }
    ]
  });

  assert.equal(r.tours.length, 4);
  assert.deepEqual(r.cyclesSuivantsPermutes, ['2026-12-27']);

  const titulaire = (cle) => db.prepare('SELECT titulaire_id AS t FROM tr_tours WHERE cle = ?').get(cle).t;

  assert.equal(titulaire('gm:2026-12-13:bathroom'), 2);
  assert.equal(titulaire('gm:2026-12-27:bathroom'), 2);
  assert.equal(titulaire('gm:2026-12-27:kitchen'), 1);
  assert.equal(db.prepare("SELECT assigned_to FROM tm_tasks WHERE id = 'cleaning:2026-12-13:bathroom'").get().assigned_to, 'Bruno');

  revertirEchange(db, { accordId: 5, stamp: '2026-12-14T11:00:00+01:00', acteur: 'Alex' });
  assert.equal(titulaire('gm:2026-12-13:bathroom'), 1);
  assert.equal(titulaire('gm:2026-12-27:kitchen'), 2);
  assert.equal(revertirEchange(db, { accordId: 5, stamp: '2026-12-14T12:00:00+01:00', acteur: 'Alex' }).rendus, 0);
});

test('échange de volets : vue des remplacements de calendrier, puis révocation', () => {
  const db = baseDeTest();

  echangerVolets(db, { accordId: 9, jour: '2026-12-30', prevuId: 3, versNom: 'Bruno', stamp: '2026-12-29T10:00:00+01:00', acteur: 'Bruno' });

  const ligne = db.prepare('SELECT obligation, day, member, origin, agreement_id, revoked_at FROM ob_calendar_overrides').get();

  assert.deepEqual({ ...ligne }, {
    obligation: 'shutters', day: '2026-12-30', member: 'Bruno', origin: 'agreement', agreement_id: 9, revoked_at: null
  });

  revoquerEchangeVolets(db, { accordId: 9, jour: '2026-12-30', stamp: '2026-12-29T11:00:00+01:00', acteur: 'Bruno' });
  assert.equal(db.prepare('SELECT revoked_at FROM ob_calendar_overrides').get().revoked_at, '2026-12-29T11:00:00+01:00');
  assert.equal(db.prepare("SELECT titulaire_id AS t FROM tr_tours WHERE cle = 'v:2026-12-30'").get().t, 3);
});

test('contestation et signalement : avec ou sans tour, avec le cycle en cours', () => {
  const db = baseDeTest();
  const cycle = db.prepare("SELECT id FROM tr_cycles WHERE dimanche = '2026-12-13'").get().id;

  const sans = consigner(db, {
    action: 'signalé', acteur: 'Bruno', jour: '2026-12-15', cle: 'sig:1', stamp: '2026-12-15T08:00:00+01:00', motif: "ce n'était pas à moi"
  });
  const avec = consigner(db, {
    action: 'contesté', acteur: 'Chris', jour: '2026-12-15', taskId: 'cleaning:2026-12-13:common', cle: 'con:1',
    stamp: '2026-12-15T09:00:00+01:00'
  });

  assert.equal(sans.cycleId, cycle);
  assert.deepEqual(
    lignes(db, 'SELECT action, tour_id IS NULL AS sans_tour, cycle_id FROM tr_evenements ORDER BY id'),
    [{ action: 'signalé', sans_tour: 1, cycle_id: cycle }, { action: 'contesté', sans_tour: 0, cycle_id: cycle }]
  );
  assert.equal(avec.doublon, false);
});

test('raté puis déclaré : le raté devient fait', () => {
  const db = baseDeTest();
  const tour = db.prepare("SELECT id FROM tr_tours WHERE cle = 'gm:2026-12-13:kitchen'").get().id;

  assert.equal(marquerRate(db, { tourId: tour, stamp: '2026-12-21T00:10:00+01:00' }), true);
  assert.equal(db.prepare("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-13:kitchen'").get().status, 'pending');

  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-13:kitchen', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare',
    cle: 'declare:cleaning:2026-12-13:kitchen', stamp: '2026-12-22T10:00:00+01:00'
  });
  assert.equal(db.prepare("SELECT etat FROM tr_tours WHERE id = ?").get(tour).etat, 'fait');
});

test('débrancher retire les vues de la connexion', () => {
  const db = baseDeTest();

  debrancher(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tm_tasks').get().n, 0);
});

test('l heure d été de Paris donne +02:00 à l échéance de l été, +01:00 l hiver', () => {
  const db = baseDeTest();

  for (const [dimanche, attendu] of [
    ['2027-03-21', '2027-03-27T12:00:00+01:00'], ['2027-03-28', '2027-04-03T12:00:00+02:00'],
    ['2027-10-24', '2027-10-30T12:00:00+02:00'], ['2027-10-31', '2027-11-06T12:00:00+01:00']
  ]) {
    db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat) VALUES (?, date(?, '+6 days'), 'annoncé')").run(dimanche, dimanche);
    const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;

    db.prepare("INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine) VALUES (?, 'mop', 'grand ménage', ?, ?, 1, 'prévu', 'moteur')")
      .run(`gm:${dimanche}:mop`, cycle, dimanche);
    assert.equal(db.prepare('SELECT due_at FROM tm_tasks WHERE id = ?').get(`cleaning:${dimanche}:mop`).due_at, attendu);
  }
});
