// E01 story 1.2 : tours du quotidien (volets, textiles, aspirateur, poubelles, lave-vaisselle).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  prochainTitulaire, releverAbsences, retards, titulaireRotationSamedi, toursPrevus
} from '../src/tours/comptes.js';
import { ETAT, GENRE, ORIGINE } from '../src/tours/etats.js';
import { cyclesJusqua } from '../src/tours/jours.js';
import { rejouerAspirateur } from '../src/tours/rates.js';
import { MEMBRES, reglesDepot } from './toursHelpers.js';

// A7 (E02) : config/regles-foyer.yaml porte maintenant la liste messages.silence (24/12, 25/12, 31/12, 01/01).
// Ces essais mesurent le rejeu sans silence, donc sans cette section ; le silence a ses essais dans e02Fetes.test.js.
const { messages: _silenceDuDepot, ...regles } = reglesDepot().regles;
const SEMAINES = cyclesJusqua(regles, '2027-06-30').map((cycle) => ({ dimanche: cycle.dimanche }));

function fait(tache, jour, auteur, rang = 1) {
  return {
    cle: `q:${tache}:${jour}:${rang}`, tache, genre: GENRE.QUOTIDIEN, jour, titulaire: auteur,
    auteur, etat: ETAT.FAIT, origine: ORIGINE.IMPORT
  };
}

test('volets : rotation au calendrier, le premier membre le jour de l ancre', () => {
  const titulaire = (jour) => prochainTitulaire({ regles, tache: 'volets', jour, membres: MEMBRES, le: jour }).titulaire;

  assert.equal(titulaire('2026-11-30'), 'M1');
  assert.equal(titulaire('2026-12-01'), 'M2');
  assert.equal(titulaire('2026-12-02'), 'M3');
  assert.equal(titulaire('2026-12-03'), 'M1');
  assert.equal(titulaire('2027-02-01'), MEMBRES[((Date.UTC(2027, 1, 1) - Date.UTC(2026, 10, 30)) / 86_400_000) % 3]);
});

test('volets : un remplacement ou un oubli ne décale rien, la rotation ne lit aucun événement', () => {
  const sans = prochainTitulaire({ regles, tache: 'volets', jour: '2026-12-10', membres: MEMBRES, le: '2026-12-10' });
  const avec = prochainTitulaire({
    regles, tache: 'volets', jour: '2026-12-10', membres: MEMBRES, le: '2026-12-10',
    tours: [fait('volets', '2026-12-09', 'M3'), fait('volets', '2026-12-10', 'M1')]
  });

  assert.equal(sans.titulaire, avec.titulaire);
});

test('textiles : samedis hors semaine de grand ménage, le premier membre le 12/12', () => {
  const tour = (jour) => prochainTitulaire({
    regles, tache: 'textiles', jour, membres: MEMBRES, le: jour, cycles: SEMAINES
  });

  assert.deepEqual([tour('2026-12-12').eligible, tour('2026-12-12').titulaire], [true, 'M1']);
  assert.equal(tour('2026-12-19').eligible, false);
  assert.equal(tour('2026-12-19').raison, 'semaine de grand ménage');
  assert.deepEqual([tour('2026-12-26').eligible, tour('2026-12-26').titulaire], [true, 'M2']);
  assert.equal(tour('2027-01-02').eligible, false);
  assert.equal(tour('2027-01-09').titulaire, 'M3');
  assert.equal(tour('2026-12-23').eligible, false);
  assert.equal(tour('2026-12-23').raison, 'pas un samedi');
  assert.equal(titulaireRotationSamedi(regles, 'textiles', '2026-11-28', MEMBRES, SEMAINES).raison, 'avant le début');
});

test('textiles : les tours prévus ne comptent que les samedis éligibles', () => {
  const prevus = toursPrevus({
    regles, tache: 'textiles', depuis: '2026-12-21', jours: 60, membres: MEMBRES, cycles: SEMAINES
  });

  assert.deepEqual(prevus.map((tour) => tour.jour), ['2026-12-26', '2027-01-09', '2027-01-23', '2027-02-06']);
  assert.deepEqual(prevus.map((tour) => tour.titulaire), ['M2', 'M3', 'M1', 'M2']);
});

test('aspirateur : trois jours après le dernier passage, au membre qui en a fait le moins', () => {
  const rejeu = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES, tours: [fait('aspirateur', '2026-12-19', 'M1')], jour: '2026-12-21'
  });

  assert.equal(rejeu.prochain.jour, '2026-12-22');
  assert.equal(rejeu.prochain.titulaire, 'M2');
  assert.deepEqual(rejeu.prochain.fenetre, { debut: '2026-12-22', fin: '2026-12-23' });
  assert.deepEqual(rejeu.rates, []);
});

test('aspirateur : sans passage, aucun titulaire n est inventé', () => {
  const rejeu = rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours: [], jour: '2026-12-21' });

  assert.equal(rejeu.prochain, null);
});

test('aspirateur : un tour manqué n est pas compté, le suivant est prévenu, le manqué reprend la priorité', () => {
  const tours = [fait('aspirateur', '2026-12-19', 'M1')];
  const avant = rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-23' });

  assert.equal(avant.prochain.titulaire, 'M2');
  assert.equal(avant.rates.length, 0);

  const apres = rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-24' });

  assert.deepEqual(apres.rates.map((rate) => [rate.jour, rate.titulaire, rate.rateLe]), [['2026-12-22', 'M2', '2026-12-24']]);
  assert.equal(apres.prochain.titulaire, 'M3');
  assert.equal(apres.prochain.jour, '2026-12-24');
  assert.equal(apres.comptes.M2, 0);

  const suite = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES,
    tours: [...tours, fait('aspirateur', '2026-12-24', 'M3')], jour: '2026-12-25'
  });

  assert.equal(suite.prochain.titulaire, 'M2');
  assert.equal(suite.prochain.jour, '2026-12-27');
});

test('aspirateur : un passage fait par un autre membre dans la marge compte à son auteur', () => {
  const rejeu = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES,
    tours: [fait('aspirateur', '2026-12-19', 'M1'), fait('aspirateur', '2026-12-23', 'M3')], jour: '2026-12-24'
  });

  assert.equal(rejeu.comptes.M3, 1);
  assert.deepEqual(rejeu.rates, []);
});

test('poubelles : le plus petit compte, à égalité le suivant après le dernier, aucun tour prévu', () => {
  const tours = [
    fait('poubelles', '2026-12-01', 'M1'), fait('poubelles', '2026-12-02', 'M2'), fait('poubelles', '2026-12-03', 'M3', 3),
    fait('poubelles', '2026-12-04', 'M1', 4)
  ];
  const tour = prochainTitulaire({ regles, tache: 'poubelles', jour: '2026-12-05', membres: MEMBRES, tours, le: '2026-12-05' });

  assert.equal(tour.titulaire, 'M2');
  assert.deepEqual(tour.comptes, { M1: 2, M2: 1, M3: 1 });
  assert.deepEqual(toursPrevus({ regles, tache: 'poubelles', depuis: '2026-12-05', jours: 10, membres: MEMBRES, tours }), []);
});

test('poubelles : un membre à trois tours de retard ou plus est signalé, pas avant', () => {
  const faits = (membre, nombre) => Array.from({ length: nombre }, (_, i) => fait('poubelles', `2026-12-${String(i + 1).padStart(2, '0')}`, membre, i + 1));
  const deux = prochainTitulaire({
    regles, tache: 'poubelles', jour: '2026-12-20', membres: MEMBRES, le: '2026-12-20',
    tours: [...faits('M1', 4), ...faits('M2', 2), ...faits('M3', 2)].map((tour, rang) => ({ ...tour, cle: `c${rang}` }))
  });
  const trois = prochainTitulaire({
    regles, tache: 'poubelles', jour: '2026-12-20', membres: MEMBRES, le: '2026-12-20',
    tours: [...faits('M1', 4), ...faits('M2', 1), ...faits('M3', 3)].map((tour, rang) => ({ ...tour, cle: `c${rang}` }))
  });

  assert.deepEqual(deux.retards, []);
  assert.deepEqual(trois.retards, [{ membre: 'M2', retard: 3 }]);
});

test('retards : du plus grand au plus petit, à égalité dans l ordre des membres', () => {
  assert.deepEqual(
    retards({ M1: 6, M2: 3, M3: 3 }, 3, MEMBRES),
    [{ membre: 'M2', retard: 3 }, { membre: 'M3', retard: 3 }]
  );
  assert.deepEqual(retards({ M1: 2, M2: 2, M3: 2 }, 3, MEMBRES), []);
});

test('un membre absent revenu repart au plus petit compte des présents, jamais en dessous du sien', () => {
  const absences = [{ membre: 'M3', debut: '2026-12-10', fin: '2026-12-14' }];
  const releve = releverAbsences({ M1: 5, M2: 4, M3: 1 }, { membres: MEMBRES, absences, jour: '2026-12-20' });

  assert.deepEqual(releve, { M1: 5, M2: 4, M3: 4 });
  assert.deepEqual(
    releverAbsences({ M1: 5, M2: 4, M3: 6 }, { membres: MEMBRES, absences, jour: '2026-12-20' }),
    { M1: 5, M2: 4, M3: 6 }
  );
  // Encore absent : rien ne change.
  assert.deepEqual(
    releverAbsences({ M1: 5, M2: 4, M3: 1 }, {
      membres: MEMBRES, absences: [{ membre: 'M3', debut: '2026-12-10', fin: null }], jour: '2026-12-20'
    }),
    { M1: 5, M2: 4, M3: 1 }
  );
});

test('un mode inconnu est refusé', () => {
  assert.throws(
    () => prochainTitulaire({
      regles: { ...regles, tours_quotidien: { x: { mode: { valeur: 'hasard', depuis: '2026-01-01', pourquoi: 'x' } } } },
      tache: 'x', jour: '2026-12-21', membres: MEMBRES, le: '2026-12-21'
    }),
    /Mode de tour inconnu/
  );
});
