// E01 story 1.2 : jours de Paris, grille des cycles, échéances, gel et délais de raté.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ajouterJours, cycleAncre, cyclesJusqua, descriptionCycle, dimancheApres, dimancheDe,
  ecartJours, echeanceDe, estFige, estJour, grille, jourParis, jourSemaine, premierJourRate
} from '../src/tours/jours.js';
import { lire, reglesDepot } from './toursHelpers.js';

test('le jour de Paris d un instant suit l heure locale, été comme hiver', () => {
  assert.equal(jourParis(new Date('2026-12-20T23:30:00Z')), '2026-12-21');
  assert.equal(jourParis(new Date('2026-12-20T22:30:00Z')), '2026-12-20');
  assert.equal(jourParis(new Date('2026-06-20T22:30:00Z')), '2026-06-21');
  assert.equal(jourParis(new Date('2026-06-20T21:59:00Z')), '2026-06-20');
});

test('les jours se comptent en jours calendaires, même au changement d heure', () => {
  assert.equal(ecartJours('2027-03-27', '2027-03-29'), 2);
  assert.equal(ecartJours('2026-10-24', '2026-10-26'), 2);
  assert.equal(ajouterJours('2027-03-27', 1), '2027-03-28');
  assert.equal(ajouterJours('2026-12-31', 1), '2027-01-01');
  assert.equal(jourSemaine('2026-11-29'), 0);
  assert.equal(dimancheDe('2026-12-19'), '2026-12-13');
  assert.equal(dimancheApres('2026-12-19'), '2026-12-20');
  assert.equal(dimancheApres('2026-12-20'), '2026-12-27');
});

test('estJour refuse les dates qui n existent pas', () => {
  assert.equal(estJour('2027-02-28'), true);
  assert.equal(estJour('2027-02-29'), false);
  assert.equal(estJour('2028-02-29'), true);
  assert.equal(estJour('2027-13-01'), false);
  assert.equal(estJour('27-01-01'), false);
  assert.equal(estJour(20270101), false);
});

test('la grille depuis l ancre donne 13/12, 27/12, 10/01, 24/01', () => {
  const { regles } = reglesDepot();
  const cycles = grille(regles, 4);

  assert.equal(cycleAncre(regles).dimanche, '2026-11-29');
  assert.deepEqual(cycles.map((cycle) => cycle.dimanche), ['2026-12-13', '2026-12-27', '2027-01-10', '2027-01-24']);
  assert.deepEqual(cycles.map((cycle) => cycle.gel), ['2026-11-29', '2026-12-13', '2026-12-27', '2027-01-10']);
});

test('l échéance est le samedi, avancée à la veille d un jour de fête', () => {
  const { regles } = reglesDepot();

  assert.equal(echeanceDe(regles, '2026-12-13'), '2026-12-19');
  assert.equal(echeanceDe(regles, '2026-12-27'), '2026-12-31');
  assert.equal(echeanceDe(regles, '2027-01-24'), '2027-01-30');
});

test('une fête le lendemain du dimanche ne fait pas passer l échéance avant le dimanche', () => {
  const lecture = lire(`format: regles-v1
fetes: {valeur: [2027-01-11], depuis: 2026-12-08, pourquoi: Fête le lundi qui suit.}
`);

  assert.equal(lecture.ok, true);
  assert.equal(echeanceDe(lecture.regles, '2027-01-10'), '2027-01-10');
});

test('un cycle est figé s il est importé ou quand son jour de gel est atteint', () => {
  const { regles } = reglesDepot();
  const cycle = descriptionCycle(regles, '2027-01-24');

  assert.equal(estFige({ ...cycle, importe: false }, '2027-01-09'), false);
  assert.equal(estFige({ ...cycle, importe: false }, '2027-01-10'), true);
  assert.equal(estFige({ ...cycle, importe: true }, '2026-12-01'), true);
});

test('un raté du grand ménage compte à partir du lendemain du dimanche de relance', () => {
  assert.equal(premierJourRate('2026-12-19'), '2026-12-21');
  assert.equal(premierJourRate('2026-12-31'), '2027-01-04');
  assert.equal(premierJourRate('2027-01-30'), '2027-02-01');
});

test('après un rythme daté, le cycle déjà prévu reste et l espacement change ensuite', () => {
  const lecture = lire(`format: regles-v1
cycle:
  rythme:
    - {valeur: 14, depuis: 2026-11-29, pourquoi: Un grand ménage tous les quatorze jours.}
    - {valeur: 21, depuis: 2027-01-15, pourquoi: Essai d'un rythme plus lent.}
`);

  assert.equal(lecture.ok, true);

  const dimanches = cyclesJusqua(lecture.regles, '2027-03-15').map((cycle) => cycle.dimanche);

  assert.deepEqual(dimanches.slice(0, 4), ['2026-11-29', '2026-12-13', '2026-12-27', '2027-01-10']);
  assert.deepEqual(dimanches.slice(4, 7), ['2027-01-24', '2027-02-14', '2027-03-07']);
  assert.equal(descriptionCycle(lecture.regles, '2027-01-10').rythme, 14);
  assert.equal(descriptionCycle(lecture.regles, '2027-01-24').rythme, 21);
});
