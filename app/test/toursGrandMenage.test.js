// E01 story 1.2 : répartition du grand ménage, comptes, ratés et calcul complet.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { comptes } from '../src/tours/comptes.js';
import { GENRE, ORIGINE } from '../src/tours/etats.js';
import { calculerTours } from '../src/tours/gel.js';
import { enumererRepartitions, repartirCycle, tachesDuCycle } from '../src/tours/grandMenage.js';
import { descriptionCycle } from '../src/tours/jours.js';
import { MEMBRES, ancienDeParite, reglesDepot, toursDeParite } from './toursHelpers.js';

const LE = '2026-12-21';

function calcul(options = {}) {
  const { regles } = reglesDepot();

  return calculerTours({
    regles, membres: MEMBRES, tours: toursDeParite(options.etats), le: LE, bascule: LE, avenir: 6, ...options
  });
}

test('trente-six répartitions sont énumérées pour trois membres, dans l ordre de l ancien moteur', () => {
  const { regles } = reglesDepot();
  const taches = tachesDuCycle(regles, '2027-01-30');
  const toutes = enumererRepartitions(taches, MEMBRES);

  assert.deepEqual(taches.grosses, ['bathroom', 'kitchen', 'common']);
  assert.deepEqual(taches.petites, ['toilets', 'vacuum_deep', 'mop']);
  assert.equal(toutes.length, 36);
  assert.deepEqual(toutes[0], {
    bathroom: 'M1', kitchen: 'M2', common: 'M3', toilets: 'M1', vacuum_deep: 'M2', mop: 'M3'
  });
});

test('les six cycles suivants sont identiques à ceux de l ancien générateur', () => {
  const { parite } = ancienDeParite();
  const resultat = calcul();
  const proposes = resultat.cycles.filter((cycle) => !cycle.importe);

  assert.equal(resultat.cycles.filter((cycle) => cycle.importe).length, 3);
  assert.equal(proposes.length, 6);
  assert.deepEqual(resultat.lacunes, []);

  for (const [rang, reference] of parite.cycles_generes.entries()) {
    assert.equal(proposes[rang].dimanche, reference.dimanche);
    assert.deepEqual(proposes[rang].repartition, reference.repartition, `cycle ${reference.dimanche}`);
  }
});

test('chaque membre a une grosse et une petite tâche, jamais la même qu au cycle précédent', () => {
  const { regles } = reglesDepot();
  const resultat = calcul({ avenir: 12 });
  const taches = tachesDuCycle(regles, '2027-03-01');
  let precedent = null;

  for (const cycle of resultat.cycles) {
    for (const membre of MEMBRES) {
      const siennes = Object.entries(cycle.repartition).filter(([, titulaire]) => titulaire === membre).map(([code]) => code);

      assert.equal(siennes.filter((code) => taches.grosses.includes(code)).length, 1, `${cycle.dimanche} ${membre}`);
      assert.equal(siennes.filter((code) => taches.petites.includes(code)).length, 1, `${cycle.dimanche} ${membre}`);
    }

    if (precedent) {
      for (const code of Object.keys(cycle.repartition)) {
        assert.notEqual(cycle.repartition[code], precedent[code], `${cycle.dimanche} ${code}`);
      }
    }

    precedent = cycle.repartition;
  }
});

test('l écart des comptes est mesuré au jour du calcul, prévus non échus crédités à leur titulaire', () => {
  const resultat = calcul({ avenir: 12 });
  const cycles = resultat.cycles.length;

  assert.equal(cycles, 15);

  for (const [code, info] of Object.entries(resultat.ecarts)) {
    const valeurs = Object.values(info.comptes);
    const attendu = resultat.cycles.reduce((n, cycle) => n + (cycle.repartition[code] ? 1 : 0), 0);

    // Chaque cycle, posé ou proposé, est compté une fois pour son titulaire : le total
    // est le nombre de cycles, jamais zéro, et l'écart se déduit de ces comptes.
    assert.equal(valeurs.reduce((a, b) => a + b, 0), attendu, `${code} total`);
    assert.equal(attendu, cycles, `${code} cycles`);
    assert.equal(info.ecart, Math.max(...valeurs) - Math.min(...valeurs), `${code} écart`);
    assert.ok(info.ecart <= 1, `${code} ${JSON.stringify(info)}`);
    assert.ok(valeurs.every((n) => n > 0), `${code} ${JSON.stringify(info)}`);
  }
});

test('deux calculs de suite donnent le même résultat, cent fois', () => {
  const premier = JSON.stringify(calcul());

  for (let i = 0; i < 100; i += 1) assert.equal(JSON.stringify(calcul()), premier);
});

test('idempotence : les cycles proposés, une fois posés, ne changent plus et la suite est la même', () => {
  const { regles } = reglesDepot();
  const premier = calcul({ avenir: 6 });
  const poses = premier.cycles.filter((cycle) => !cycle.importe).slice(0, 3).flatMap((cycle) => cycle.tours);
  const second = calculerTours({
    regles, membres: MEMBRES, tours: [...toursDeParite(), ...poses], le: LE, bascule: LE, avenir: 3
  });

  for (const [rang, cycle] of second.cycles.entries()) {
    assert.deepEqual(cycle.repartition, premier.cycles[rang].repartition, cycle.dimanche);
  }

  assert.ok(second.cycles.slice(3, 6).every((cycle) => cycle.existant));
});

test('un cycle figé sans tours est une lacune, pas une invention', () => {
  const { regles } = reglesDepot();
  const resultat = calculerTours({
    regles, membres: MEMBRES, tours: toursDeParite(), le: '2027-01-12', bascule: LE, avenir: 1
  });

  assert.equal(resultat.lacunes.length, 1);
  assert.equal(resultat.lacunes[0].genre, 'cycle figé sans tours');
  assert.equal(resultat.lacunes[0].dimanche, '2027-01-24');
});

test('avec deux membres, une grosse et une petite tâche restent sans titulaire', () => {
  const { regles } = reglesDepot();
  const cycle = descriptionCycle(regles, '2027-01-24');
  const resultat = repartirCycle({
    regles, cycle, membres: ['M1', 'M2'], tours: [], le: LE, bascule: LE
  });

  assert.equal(resultat.ok, true);
  assert.equal(resultat.restantes.length, 2);
  assert.deepEqual(Object.values(resultat.repartition).filter(Boolean).sort(), ['M1', 'M1', 'M2', 'M2']);
});

test('un seul membre ou quatre membres : aucun calcul, l administratrice est prévenue', () => {
  const { regles } = reglesDepot();
  const cycle = descriptionCycle(regles, '2027-01-24');
  const peu = repartirCycle({ regles, cycle, membres: ['M1'], tours: [], le: LE, bascule: LE });
  const trop = repartirCycle({ regles, cycle, membres: ['M1', 'M2', 'M3', 'M4'], tours: [], le: LE, bascule: LE });

  assert.equal(peu.ok, false);
  assert.equal(peu.alerte, true);
  assert.match(peu.raison, /trop peu/);
  assert.equal(trop.ok, false);
  assert.match(trop.raison, /trop de membres/);
});

test('un tour raté compte seulement si son dimanche de relance suit la bascule', () => {
  const { regles } = reglesDepot();
  const tours = toursDeParite();
  const compte = (bascule) => comptes({
    tours, membres: MEMBRES, taches: ['kitchen'], genre: GENRE.GRAND_MENAGE, mode: 'gel', le: '2026-12-21', bascule
  }).kitchen;
  const tous = Object.values(compte('2026-12-21')).reduce((a, b) => a + b, 0);
  const sansRate = Object.values(compte('2026-12-06')).reduce((a, b) => a + b, 0);

  assert.equal(tous, 3);
  assert.equal(sansRate, 2);
  assert.ok(regles);
});

test('un tour fait compte à son auteur, pas à son titulaire', () => {
  const tours = toursDeParite({ '2026-12-13:kitchen': { etat: 'fait', auteur: 'M3' } });
  const titulaire = tours.find((tour) => tour.cle === 'gm:2026-12-13:kitchen').titulaire;
  const compte = comptes({
    tours, membres: MEMBRES, taches: ['kitchen'], genre: GENRE.GRAND_MENAGE, mode: 'faits'
  }).kitchen;

  assert.notEqual(titulaire, 'M3');
  assert.equal(compte.M3, 1);
  assert.equal(compte[titulaire], 0);
});

test('un raté est rattrapé : la tâche non faite revient à son titulaire au premier cycle proposé', () => {
  const avec = calcul({ bascule: '2026-12-06' });
  const raté = toursDeParite().find((tour) => tour.cle === 'gm:2026-12-13:kitchen').titulaire;
  const premier = avec.cycles.find((cycle) => !cycle.importe);

  assert.equal(premier.repartition.kitchen, raté);
  assert.ok(avec.ecarts.kitchen.ecart <= 1);
});

test('les tours proposés portent une clé unique par cycle et par tâche', () => {
  const resultat = calcul();
  const cles = resultat.cycles.filter((cycle) => !cycle.importe).flatMap((cycle) => cycle.tours.map((tour) => tour.cle));

  assert.equal(new Set(cles).size, cles.length);
  assert.ok(cles.every((cle) => /^gm:\d{4}-\d{2}-\d{2}:[a-z_]+$/.test(cle)));
  assert.ok(resultat.cycles.filter((c) => !c.importe).flatMap((c) => c.tours).every((t) => t.origine === ORIGINE.MOTEUR));
});
