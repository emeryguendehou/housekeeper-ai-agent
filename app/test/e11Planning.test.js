// E11 planning appris, story 11.1 : un jour habituel d'indisponibilité (fo_habitudes) est respecté par la pose et la
// redistribution des tours du quotidien, sans devenir une absence. Simulations de plusieurs semaines sur une base en
// mémoire, numéros fictifs, aucun réseau, aucun envoi.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { habitudesPourCalcul, planningApprisActif } from '../src/absencesFonction.js';
import { entretenir } from '../src/tours/entretien.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { ajouterJours, jourSemaine } from '../src/tours/jours.js';
import {
  bonusDeRetour, indisponibilitesHabituelles, membresDuJour, presentsDuCycle, sansTourLe
} from '../src/tours/presences.js';
import { marquerFaitQuotidien } from '../src/tours/service.js';
import { reglesDepot } from './toursHelpers.js';
import { baseDeTest } from './toursService.test.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00') => entretenir(db, { regles, jour, maintenant: `${jour}T${heure}+01:00` });
const DEBUT = '2027-01-04';
const AMORCE = '2027-01-03';
const NOMS = ['Alex', 'Bruno', 'Chris'];
const OBLIGATION = { volets: 'shutters', textiles: 'laundry', aspirateur: 'vacuum_regular' };

function interrupteur(db, nom, allumee) {
  db.prepare(`
    INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
    ON CONFLICT (nom) DO UPDATE SET allumee = excluded.allumee
  `).run(nom, allumee ? 1 : 0);
}

function base({ absences = true, planning = true } = {}) {
  const db = baseDeTest();

  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);
  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')`)
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');
  interrupteur(db, 'absences', absences);

  if (planning !== null) interrupteur(db, 'planning_appris', planning);

  // Un premier passage d'aspirateur : le rythme part de lui.
  marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: AMORCE, performer: 'Alex', declarant: 'Alex', cle: 'essai:amorce',
    stamp: `${AMORCE}T12:00:00+01:00`
  });

  return db;
}

let compteur = 0;
function habitude(db, membre, rang, { depuis = DEBUT, jusqua = null } = {}) {
  compteur += 1;
  db.prepare(`
    INSERT INTO fo_habitudes (cle, member_id, jour_semaine, depuis, jusqua, source, cree_le)
    VALUES (?, ?, ?, ?, ?, 'membre', 'x')
  `).run(`essai-${compteur}`, NOMS.indexOf(membre) + 1, rang, depuis, jusqua);
}

const ouverts = (db, tache, jour) => lignes(db, `
  SELECT t.id, t.jour, t.etat, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE t.tache = ? AND t.jour = ? AND t.etat IN ('prévu', 'rappelé') AND t.genre = 'quotidien'
`, tache, jour);

// Une journée : deux passages de l'entretien (le second ne doit plus rien écrire), puis chacun fait le tour du jour.
function journee(db, jour, { declarer = true, verifier = false } = {}) {
  passer(db, jour);
  passer(db, jour, '10:05:00');

  if (verifier) {
    const avant = dump(db);

    passer(db, jour, '10:10:00');
    assert.equal(dump(db), avant, `entretien rejoué le ${jour}`);
  }

  if (!declarer) return;

  for (const [tache, obligation] of Object.entries(OBLIGATION)) {
    for (const tour of ouverts(db, tache, jour)) {
      marquerFaitQuotidien(db, {
        obligation, jour, performer: tour.titulaire, declarant: tour.titulaire,
        cle: `essai:${tache}:${jour}`, stamp: `${jour}T20:00:00+01:00`
      });
    }
  }
}

function simuler(db, jours, options = {}) {
  for (let i = 0; i < jours; i += 1) journee(db, ajouterJours(options.depuis ?? DEBUT, i), options);
}

function dump(db) {
  return JSON.stringify({
    tours: lignes(db, 'SELECT cle, jour, titulaire_id, auteur_id, etat FROM tr_tours ORDER BY cle'),
    evenements: lignes(db, 'SELECT cle, action, motif FROM tr_evenements ORDER BY id'),
    dettes: lignes(db, 'SELECT tache, remplace_id, remplacant_id, tour_origine_id, soldee_par_tour_id, annulee_le FROM tr_dettes ORDER BY id')
  });
}

// Tours faits par membre, du début à la fin comprise.
function faits(db, tache, fin, debut = DEBUT) {
  const comptes = Object.fromEntries(NOMS.map((nom) => [nom, 0]));

  for (const ligne of lignes(db, `
    SELECT m.name AS nom, COUNT(*) AS n FROM tr_tours t JOIN members m ON m.id = COALESCE(t.auteur_id, t.titulaire_id)
    WHERE t.tache = ? AND t.genre = 'quotidien' AND t.etat = 'fait' AND t.jour >= ? AND t.jour <= ? GROUP BY m.name
  `, tache, debut, fin)) comptes[ligne.nom] = ligne.n;

  return comptes;
}

const ecart = (comptes) => Math.max(...Object.values(comptes)) - Math.min(...Object.values(comptes));

// Volets à la fin du jour `fin`, dettes pas encore rendues comprises (le remplacé recevra le tour de son remplaçant).
function voletsAvecDettes(db, fin) {
  const comptes = faits(db, 'volets', fin);

  for (const dette of lignes(db, `
    SELECT r.name AS de, p.name AS vers FROM tr_dettes d
      JOIN members r ON r.id = d.remplace_id JOIN members p ON p.id = d.remplacant_id
      JOIN tr_tours o ON o.id = d.tour_origine_id LEFT JOIN tr_tours s ON s.id = d.soldee_par_tour_id
    WHERE d.tache = 'volets' AND d.annulee_le IS NULL AND o.jour <= ? AND (s.jour IS NULL OR s.jour > ?)
  `, fin, fin)) {
    comptes[dette.de] += 1;
    comptes[dette.vers] -= 1;
  }

  return comptes;
}

// Tours non annulés du quotidien posés sur un jour habituel de la personne.
function poses(db, membre, rang, depuis = DEBUT) {
  return lignes(db, `
    SELECT t.tache, t.jour FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.genre = 'quotidien' AND t.etat != 'annulé' AND t.jour >= ? AND m.name = ?
  `, depuis, membre).filter((tour) => (jourSemaine(tour.jour) || 7) === rang);
}

// ============================================================

test('habitudes : jours couverts, et ni retour d absence, ni grand ménage, ni seul présent ne les comptent', () => {
  const habitudes = [{ id: 4, membre: 'M2', jourSemaine: 2, depuis: '2027-01-05', jusqua: '2027-01-19' }];
  const jours = indisponibilitesHabituelles(habitudes, '2027-01-01', '2027-01-31');

  assert.deepEqual(jours.map((j) => j.debut), ['2027-01-05', '2027-01-12', '2027-01-19']);
  assert.deepEqual(jours[0], { id: -4, membre: 'M2', debut: '2027-01-05', fin: '2027-01-05', habitude: true });

  const membres = ['M1', 'M2', 'M3'];
  const comptesAu = () => ({ M1: 3, M2: 0, M3: 3 });

  assert.deepEqual(bonusDeRetour({ membres, absences: jours, jour: '2027-02-01', comptesAu }), { M1: 0, M2: 0, M3: 0 });
  assert.equal(sansTourLe(membres, jours, '2027-01-05', 'libre'), false);
  assert.equal(presentsDuCycle(membres, jours, { dimanche: '2027-01-05', echeance: '2027-01-05' }, 'jour_echeance').length, 3);
  assert.deepEqual(membresDuJour(membres, jours, '2027-01-05'), ['M1', 'M3']);
  // Plus personne : l'habitude cède devant la vraie absence.
  const absences = ['M1', 'M3'].map((membre) => ({ membre, debut: '2027-01-05', fin: '2027-01-05' }));

  assert.deepEqual(membresDuJour(membres, [...absences, ...jours], '2027-01-05'), ['M2']);
});

test('fonction éteinte, sans ligne, ou absences éteintes : des habitudes en base ne changent rien', () => {
  const temoin = base({ planning: null });

  simuler(temoin, 21);

  for (const options of [{ planning: false }, { planning: null }, { planning: true, absences: false }]) {
    const db = base(options);

    habitude(db, 'Bruno', 2);
    habitude(db, 'Chris', 5);
    assert.equal(planningApprisActif(db), false);
    assert.deepEqual(habitudesPourCalcul(db), []);
    simuler(db, 21);

    if (options.absences !== false) assert.equal(dump(db), dump(temoin));
    else assert.equal(dettesOuvertes(db).length, 0);
  }

  // Allumée sans aucune habitude : identique aussi.
  const sans = base();

  simuler(sans, 21);
  assert.equal(dump(sans), dump(temoin));
});

test('huit semaines, jamais là le mardi : aucun tour ce jour-là, écart d au plus un, entretien rejouable', () => {
  const db = base();

  habitude(db, 'Bruno', 2);
  simuler(db, 56, { verifier: true });

  const fin = ajouterJours(DEBUT, 55);

  assert.deepEqual(poses(db, 'Bruno', 2), []);

  console.log('volets faits', JSON.stringify(faits(db, 'volets', fin)), 'avec dettes', JSON.stringify(voletsAvecDettes(db, fin)));
  console.log('aspirateur', JSON.stringify(faits(db, 'aspirateur', fin, AMORCE)));
  console.log('textiles', JSON.stringify(faits(db, 'textiles', fin)));

  // Écart d au plus un à la fin de chaque semaine : volets (dettes en attente comprises) et aspirateur.
  for (let semaine = 1; semaine <= 8; semaine += 1) {
    const dernier = ajouterJours(DEBUT, semaine * 7 - 1);

    assert.ok(ecart(voletsAvecDettes(db, dernier)) <= 1, `volets semaine ${semaine} ${JSON.stringify(voletsAvecDettes(db, dernier))}`);
    assert.ok(ecart(faits(db, 'aspirateur', dernier, AMORCE)) <= 1, `aspirateur semaine ${semaine}`);
  }

  // Aucune dette ne s accumule.
  assert.ok(dettesOuvertes(db, { tache: 'volets' }).length <= 1, JSON.stringify(dettesOuvertes(db)));
  assert.equal(dettesOuvertes(db, { tache: 'textiles' }).length, 0);
  assert.equal(dettesOuvertes(db, { tache: 'aspirateur' }).length, 0);
});

test('deux personnes ont chacune un jour habituel, dont le samedi : jamais de tour ces jours-là', () => {
  const db = base();

  habitude(db, 'Bruno', 6);
  habitude(db, 'Chris', 4);
  simuler(db, 56);

  assert.deepEqual(poses(db, 'Bruno', 6), []);
  assert.deepEqual(poses(db, 'Chris', 4), []);

  const fin = ajouterJours(DEBUT, 55);

  console.log('volets', JSON.stringify(voletsAvecDettes(db, fin)), 'aspirateur', JSON.stringify(faits(db, 'aspirateur', fin, AMORCE)));

  assert.ok(ecart(voletsAvecDettes(db, fin)) <= 1, JSON.stringify(voletsAvecDettes(db, fin)));
  assert.ok(ecart(faits(db, 'aspirateur', fin, AMORCE)) <= 1, JSON.stringify(faits(db, 'aspirateur', fin, AMORCE)));
  assert.equal(dettesOuvertes(db, { tache: 'textiles' }).length, 0);
});

test('tout le monde a le même jour habituel : les habitudes cèdent, les tours restent posés', () => {
  const db = base();

  for (const nom of NOMS) habitude(db, nom, 2);

  simuler(db, 21);

  const temoin = base({ planning: false });

  simuler(temoin, 21);
  assert.equal(dump(db), dump(temoin));
});

test('fonction éteinte après coup : les volets à venir reviennent à leur titulaire et les dettes tombent', () => {
  const temoin = base({ planning: false });
  const db = base();

  habitude(db, 'Bruno', 3);
  journee(temoin, DEBUT, { declarer: false });
  journee(db, DEBUT, { declarer: false });
  assert.notEqual(dump(db), dump(temoin));
  assert.ok(dettesOuvertes(db).length >= 1);

  interrupteur(db, 'planning_appris', false);
  passer(db, DEBUT, '11:00:00');

  const volets = (base_) => lignes(base_, "SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' AND etat = 'prévu' ORDER BY jour");

  assert.deepEqual(volets(db), volets(temoin));
  assert.deepEqual(dettesOuvertes(db), []);
  // Rallumée : les tours repassent à un autre, une seule dette par tour.
  interrupteur(db, 'planning_appris', true);
  passer(db, DEBUT, '12:00:00');
  passer(db, DEBUT, '12:05:00');
  assert.deepEqual(poses(db, 'Bruno', 3), []);
  assert.equal(dettesOuvertes(db).length, lignes(db, 'SELECT DISTINCT tour_origine_id FROM tr_dettes WHERE annulee_le IS NULL').length);
});

test('habitude annulée avant le jour : le tour revient et la dette tombe', () => {
  const db = base();

  habitude(db, 'Bruno', 3);
  passer(db, DEBUT);
  assert.equal(dettesOuvertes(db).length, 1);

  db.prepare("UPDATE fo_habitudes SET annulee_le = 'x'").run();
  passer(db, DEBUT, '10:05:00');

  const temoin = base({ planning: false });

  passer(temoin, DEBUT);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.deepEqual(
    lignes(db, "SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' ORDER BY jour"),
    lignes(temoin, "SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' ORDER BY jour")
  );
});

test('tour d un jour habituel : raté la dette tombe, déclaré ensuite elle revient, fait par la personne rien n est dû', () => {
  const mercredi = '2027-01-06';
  const preparer = () => {
    const db = base();

    habitude(db, 'Bruno', 3);
    passer(db, DEBUT);

    const [tour] = ouverts(db, 'volets', mercredi);
    const [dette] = dettesOuvertes(db, { tache: 'volets' });

    assert.equal(dette.membre, 'Bruno');
    assert.equal(dette.remplacant, tour.titulaire);

    return { db, preneur: tour.titulaire };
  };

  const rate = preparer();

  passer(rate.db, '2027-01-07');
  assert.deepEqual(dettesOuvertes(rate.db, { tache: 'volets' }).filter((d) => d.creeLe.startsWith(DEBUT)), []);
  marquerFaitQuotidien(rate.db, {
    obligation: 'shutters', jour: mercredi, performer: rate.preneur, declarant: rate.preneur, cle: 'essai:tard',
    stamp: '2027-01-07T12:00:00+01:00'
  });
  assert.equal(dettesOuvertes(rate.db, { tache: 'volets' }).some((d) => d.membre === 'Bruno'), true);

  const lui = preparer();

  marquerFaitQuotidien(lui.db, {
    obligation: 'shutters', jour: mercredi, performer: 'Bruno', declarant: 'Bruno', cle: 'essai:lui',
    stamp: `${mercredi}T12:00:00+01:00`
  });
  assert.deepEqual(dettesOuvertes(lui.db, { tache: 'volets' }), []);
});
