// Corrections de E04 T5 (vacances). Un groupe d'essais par point corrigé :
//  1  grand ménage dont l'échéance tombe un jour sans tour : les tours ouverts des absents ce jour-là sont annulés
//     (réversible), jamais ratés, un tour fait n'est jamais touché ;
//  2  la veille des volets n'est pas envoyée à une personne absente le jour visé ;
//  3  aspirateur au retour : le filtre des jours sans tour teste le jour de pose réel, pas le jour d'origine du passage ;
//  7  prochain titulaire : aucun « prochain aspirateur » ni « prochain volets » un jour sans tour ; la page d'état garde
//     les lignes des jours quand la table des cycles sautés manque.
// Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { problemeVacances } from '../src/vacancesEnvoi.js';
import { annulerAbsence, declarerAbsence } from '../src/tours/absences.js';
import { prochainTitulaire, toursPrevus } from '../src/tours/comptes.js';
import { ETAT, GENRE, ORIGINE } from '../src/tours/etats.js';
import { calculerTours } from '../src/tours/gel.js';
import { entretenir } from '../src/tours/entretien.js';
import { marquerFaitQuotidien } from '../src/tours/service.js';
import { statusReport } from '../src/systemReport.js';
import { MEMBRES, reglesDepot } from './toursHelpers.js';
import { baseDeTest } from './toursService.test.js';
import { OB_SCHEMA } from './obligationsHelpers.js';
import { initializeHouseholdTools } from '../src/householdTools.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00') => entretenir(db, { regles, jour, maintenant: `${jour}T${heure}+01:00` });
const ID = { Alex: 1, Bruno: 2, Chris: 3 };

function base({ vacances = true } = {}) {
  const db = baseDeTest();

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

  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')`)
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('absences', 1, 'essai', 'x')").run();
  db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('vacances', ?, 'essai', 'x')").run(vacances ? 1 : 0);

  return db;
}

const absenter = (db, nom, debut, fin, aujourdhui) => declarerAbsence(db, {
  membreId: ID[nom], debut, fin, cle: `essai:${nom}:${debut}`, stamp: `${aujourdhui}T09:00:00+01:00`, aujourdhui, dureeMax: 31
});
const retour = (db, nom, aujourdhui) => annulerAbsence(db, { membreId: ID[nom], stamp: `${aujourdhui}T08:00:00+01:00`, aujourdhui });

function cycleFige(db, dimanche = '2027-01-10', echeance = '2027-01-16') {
  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'annoncé', ?)")
    .run(dimanche, echeance, `${dimanche}T00:00:00+01:00`);

  const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;
  const repartition = { bathroom: 1, toilets: 1, kitchen: 2, vacuum_deep: 2, common: 3, mop: 3 };

  for (const [tache, titulaire] of Object.entries(repartition)) {
    db.prepare(`
      INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'moteur')
    `).run(`gm:${dimanche}:${tache}`, tache, cycle, echeance, titulaire);
  }

  return cycle;
}

const etatsGM = (db, dimanche = '2027-01-10') => Object.fromEntries(lignes(db, 'SELECT cle, etat FROM tr_tours WHERE cle LIKE ? ORDER BY cle', `gm:${dimanche}:%`)
  .map((ligne) => [ligne.cle.split(':')[2], ligne.etat]));
const instantane = (db) => JSON.stringify({
  tours: lignes(db, 'SELECT * FROM tr_tours ORDER BY id'),
  evenements: lignes(db, 'SELECT * FROM tr_evenements ORDER BY id')
});

// ============================================================
// 1. Échéance sans tour
// ============================================================

test('1 : tout le monde part avant le samedi, les tours restent annulés (jamais ratés), réversible, rejouable', () => {
  const db = base();

  cycleFige(db);

  for (const nom of Object.keys(ID)) absenter(db, nom, '2027-01-14', '2027-01-18', '2027-01-11');

  const resume = passer(db, '2027-01-12');

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(etatsGM(db), {
    bathroom: 'annulé', common: 'annulé', kitchen: 'annulé', mop: 'annulé', toilets: 'annulé', vacuum_deep: 'annulé'
  });
  assert.deepEqual(resume.vacances.cycles.echeance, [{ dimanche: '2027-01-10', tours: 6 }]);
  // Le cycle n'est pas sauté : aucune ligne dans la table des cycles sautés.
  assert.equal(lignes(db, 'SELECT COUNT(*) AS n FROM tr_cycles_sautes')[0].n, 0);

  const motif = JSON.parse(lignes(db, "SELECT motif FROM tr_evenements WHERE cle = 'vacances:gm:2027-01-10:kitchen'")[0].motif);

  assert.deepEqual(motif, { vacances: true, etat: 'prévu', echeance: true });

  const apres = instantane(db);

  passer(db, '2027-01-12', '10:05:00');
  assert.equal(instantane(db), apres, 'idempotent');

  // Les jours passent, l'échéance aussi : aucun raté.
  for (const jour of ['2027-01-14', '2027-01-16', '2027-01-18']) assert.deepEqual(passer(db, jour).erreurs, []);

  assert.ok(Object.values(etatsGM(db)).every((etat) => etat === 'annulé'), JSON.stringify(etatsGM(db)));
});

test('1 : l absence annulée avant l échéance rouvre les tours, à l état d avant ; un retour partiel rouvre les siens seulement', () => {
  const tous = base();

  cycleFige(tous);

  for (const nom of Object.keys(ID)) absenter(tous, nom, '2027-01-14', '2027-01-18', '2027-01-11');

  passer(tous, '2027-01-12');

  for (const nom of Object.keys(ID)) retour(tous, nom, '2027-01-13');

  const resume = passer(tous, '2027-01-13');

  assert.deepEqual(resume.erreurs, []);
  assert.ok(Object.values(etatsGM(tous)).every((etat) => etat === 'prévu'), JSON.stringify(etatsGM(tous)));
  assert.deepEqual(resume.vacances.cycles.rouverts, [{ dimanche: '2027-01-10', tours: 6 }]);

  const apres = instantane(tous);

  passer(tous, '2027-01-13', '10:05:00');
  assert.equal(instantane(tous), apres, 'idempotent');

  // Bruno seul revient : il est seul présent le samedi (règle libre), ses deux tours reviennent, ceux des autres non.
  const partiel = base();

  cycleFige(partiel);

  for (const nom of Object.keys(ID)) absenter(partiel, nom, '2027-01-14', '2027-01-18', '2027-01-11');

  passer(partiel, '2027-01-12');
  retour(partiel, 'Bruno', '2027-01-13');
  passer(partiel, '2027-01-13');
  assert.deepEqual(etatsGM(partiel), {
    bathroom: 'annulé', common: 'annulé', kitchen: 'prévu', mop: 'annulé', toilets: 'annulé', vacuum_deep: 'prévu'
  });
});

test('1 : une seule personne présente le samedi (règle libre) : seuls les tours des absents sont annulés, un tour fait reste fait', () => {
  const db = base();

  cycleFige(db);
  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE cle = 'gm:2027-01-10:kitchen'").run();
  absenter(db, 'Bruno', '2027-01-14', '2027-01-18', '2027-01-11');
  absenter(db, 'Chris', '2027-01-14', '2027-01-18', '2027-01-11');

  const resume = passer(db, '2027-01-12');

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(etatsGM(db), {
    bathroom: 'prévu', common: 'annulé', kitchen: 'fait', mop: 'annulé', toilets: 'prévu', vacuum_deep: 'annulé'
  });
});

test('1 : deux présents le samedi, ou fonction éteinte : aucun tour annulé', () => {
  const db = base();

  cycleFige(db);
  absenter(db, 'Chris', '2027-01-14', '2027-01-18', '2027-01-11');
  passer(db, '2027-01-12');
  assert.ok(Object.values(etatsGM(db)).every((etat) => etat === 'prévu'), JSON.stringify(etatsGM(db)));

  const eteinte = base({ vacances: false });

  cycleFige(eteinte);

  for (const nom of Object.keys(ID)) absenter(eteinte, nom, '2027-01-14', '2027-01-18', '2027-01-11');

  passer(eteinte, '2027-01-12');
  assert.ok(Object.values(etatsGM(eteinte)).every((etat) => etat === 'prévu'), JSON.stringify(etatsGM(eteinte)));
});

// ============================================================
// 2. La veille des volets n'est pas envoyée à une personne absente le jour visé
// ============================================================

test('2 : présente le jour J mais absente le lendemain, la personne ne reçoit pas la veille ; les autres messages et les autres personnes sont inchangés', () => {
  const db = base();
  const spontanes = ['calendar_reminder', 'turn_nudge', 'retard_alert', 'initiative'];
  const options = { veille: 'calendar_reminder', spontanes };

  absenter(db, 'Bruno', '2026-12-29', '2026-12-30', '2026-12-28');

  assert.equal(problemeVacances(db, { kind: 'calendar_reminder', delivery_day: '2026-12-28' }, 'Bruno', '2026-12-28', options), 'absent');
  // Un autre type, le même jour : pas concerné par le lendemain.
  assert.equal(problemeVacances(db, { kind: 'turn_nudge', delivery_day: '2026-12-28' }, 'Bruno', '2026-12-28', options), null);
  // Une autre personne, présente le lendemain : la veille part.
  assert.equal(problemeVacances(db, { kind: 'calendar_reminder', delivery_day: '2026-12-28' }, 'Alex', '2026-12-28', options), null);
  // Le dernier jour d'absence, la veille du retour : la personne la reçoit (elle est présente le lendemain).
  assert.equal(problemeVacances(db, { kind: 'calendar_reminder', delivery_day: '2026-12-30' }, 'Bruno', '2026-12-30', options), 'absent');
  assert.equal(problemeVacances(db, { kind: 'calendar_reminder', delivery_day: '2026-12-31' }, 'Bruno', '2026-12-31', options), null);

  // Fonction éteinte : aucun contrôle.
  const eteinte = base({ vacances: false });

  absenter(eteinte, 'Bruno', '2026-12-29', '2026-12-30', '2026-12-28');
  assert.equal(problemeVacances(eteinte, { kind: 'calendar_reminder', delivery_day: '2026-12-28' }, 'Bruno', '2026-12-28', options), null);
});

// ============================================================
// 3. Aspirateur au retour
// ============================================================

const passage = (db, jour, performer, cle) => marquerFaitQuotidien(db, {
  obligation: 'vacuum_regular', jour, performer, declarant: performer, cle, stamp: `${jour}T09:00:00+01:00`
});
const aspirateursOuverts = (db) => lignes(db, "SELECT jour, etat FROM tr_tours WHERE tache = 'aspirateur' AND origine = 'moteur' AND etat = 'prévu' ORDER BY jour");

test('3 : le prochain passage dû pendant les vacances est posé dès le premier jour de retour, pas un jour plus tard', () => {
  const db = base();

  // Passage le 27/12, rythme de trois jours : dû le 30/12, dans l'absence de tout le monde (30/12 au 01/01).
  passage(db, '2026-12-27', 'Chris', 'essai:passage');
  passer(db, '2026-12-27');

  for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-30', '2027-01-01', '2026-12-27');

  for (const jour of ['2026-12-30', '2026-12-31']) {
    passer(db, jour);
    assert.deepEqual(aspirateursOuverts(db), [], jour);
  }

  const resume = passer(db, '2027-01-02');

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(aspirateursOuverts(db), [{ jour: '2027-01-02', etat: 'prévu' }]);

  const apres = instantane(db);

  passer(db, '2027-01-02', '10:05:00');
  assert.equal(instantane(db), apres, 'idempotent');
});

test('3 : toursPrevus et prochainTitulaire testent le jour de pose (aujourd hui au plus tôt), pas le jour d origine du passage', () => {
  const faits = [{
    cle: 'a1', tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour: '2026-12-27', titulaire: 'Chris', auteur: 'Chris',
    etat: ETAT.FAIT, origine: ORIGINE.IMPORT
  }];
  const absences = MEMBRES.map((membre) => ({ membre, debut: '2026-12-30', fin: '2027-01-01' }));
  const commun = { regles, tache: 'aspirateur', membres: MEMBRES, tours: faits, absences, vacances: { seulPresent: 'libre' } };

  // Dû le 30/12 (jour sans tour). Le 31/12, jour sans tour aussi : rien. Le 02/01, retour : le passage est conservé
  // (l'entretien le pose le 02/01, jour de pose), alors qu'avant il était écarté à cause de son jour d'origine, le 30/12.
  assert.deepEqual(toursPrevus({ ...commun, depuis: '2026-12-31', jours: 6 }), []);
  assert.deepEqual(toursPrevus({ ...commun, depuis: '2027-01-02', jours: 6 }).map((tour) => tour.jour), ['2026-12-30']);
  // Sans contexte : comme avant.
  assert.deepEqual(toursPrevus({ ...commun, vacances: null, depuis: '2026-12-31', jours: 6 }).map((tour) => tour.jour), ['2026-12-30']);
});

// ============================================================
// 7. Prochain titulaire pendant les vacances, page d'état
// ============================================================

test('7 : un jour sans tour, aucun prochain aspirateur ni prochain volets ; sans contexte, comme avant', () => {
  const faits = [{
    cle: 'a1', tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour: '2026-12-27', titulaire: 'Chris', auteur: 'Chris',
    etat: ETAT.FAIT, origine: ORIGINE.IMPORT
  }];
  const absences = MEMBRES.map((membre) => ({ membre, debut: '2026-12-29', fin: '2027-01-03' }));
  const commun = { regles, membres: MEMBRES, tours: faits, absences, jour: '2027-01-01', le: '2027-01-01' };
  const vacances = { seulPresent: 'libre' };

  for (const tache of ['aspirateur', 'volets']) {
    assert.equal(prochainTitulaire({ ...commun, tache, vacances }).titulaire, null, tache);
    assert.notEqual(prochainTitulaire({ ...commun, tache }).titulaire, null, `${tache} sans contexte`);
  }

  // Un jour avec tour (retour le 04/01) : un titulaire.
  assert.notEqual(prochainTitulaire({ ...commun, tache: 'aspirateur', jour: '2027-01-04', le: '2027-01-04', vacances }).titulaire, null);
});

test('7 : calculerTours transmet le contexte des vacances aux prochains tours', () => {
  const absences = MEMBRES.map((membre) => ({ membre, debut: '2026-12-01', fin: '2027-02-28' }));
  const commun = { regles, membres: MEMBRES, tours: [], le: '2027-01-12', bascule: '2026-12-24', avenir: 2, absences, absencesGrandMenage: absences };
  const avant = calculerTours(commun);
  const apres = calculerTours({ ...commun, vacances: { seulPresent: 'libre', cycleSaute: true, absences } });

  assert.notEqual(avant.quotidien.volets.prochain.titulaire, null, 'sans contexte, comme avant');
  assert.equal(apres.quotidien.volets.prochain.titulaire, null);
  assert.deepEqual(apres.quotidien.volets.prevus, []);
  assert.equal(apres.quotidien.aspirateur.prochain.titulaire ?? null, null);
});

test('7 : page d état, la ligne des jours sans tour reste quand la table des cycles sautés manque', () => {
  const db = base();

  for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-29', '2026-12-30', '2026-12-28');

  const rapport = () => statusReport(db, { now: new Date('2026-12-28T10:00:00+01:00'), env: {}, surveillanceFile: '/inexistant' });

  assert.match(rapport(), /Vacances, 2 jours sans tour dans les quatorze prochains jours/);

  db.exec('DROP TABLE tr_cycles_sautes');
  assert.match(rapport(), /Vacances, 2 jours sans tour dans les quatorze prochains jours/);
  assert.ok(!rapport().includes('sauté'), 'aucune ligne de cycle sauté');
});
