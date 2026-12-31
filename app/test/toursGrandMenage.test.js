// E01 story 1.2 : répartition du grand ménage, comptes, ratés et calcul complet.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { comptes } from '../src/tours/comptes.js';
import { GENRE, ORIGINE } from '../src/tours/etats.js';
import { calculerTours } from '../src/tours/gel.js';
import { enumererRepartitions, repartirCycle, tachesDuCycle, toursDeRepartition } from '../src/tours/grandMenage.js';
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

test('un seul membre ou sept membres : aucun calcul, l administratrice est prévenue', () => {
  const { regles } = reglesDepot();
  const cycle = descriptionCycle(regles, '2027-01-24');
  const peu = repartirCycle({ regles, cycle, membres: ['M1'], tours: [], le: LE, bascule: LE });
  const trop = repartirCycle({
    regles, cycle, membres: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7'], tours: [], le: LE, bascule: LE
  });

  assert.equal(peu.ok, false);
  assert.equal(peu.alerte, true);
  assert.match(peu.raison, /trop peu/);
  assert.equal(trop.ok, false);
  assert.match(trop.raison, /trop de membres/);
  assert.deepEqual(trop.detail, { presents: 7, maximum: 6 });
});

// Enchaîne des cycles, chaque répartition retenue devenant l'historique (faite par son titulaire).
function enchainer(membres, nombre, entree = () => ({})) {
  const { regles } = reglesDepot();
  const tours = [];
  const cycles = [];

  for (let rang = 0; rang < nombre; rang += 1) {
    const dimanche = new Date(Date.UTC(2027, 0, 10) + rang * 14 * 86_400_000).toISOString().slice(0, 10);
    const cycle = descriptionCycle(regles, dimanche);
    const options = { regles, cycle, membres, tours, le: cycle.gel, bascule: LE, ...entree(rang) };
    const resultat = repartirCycle(options);

    assert.equal(resultat.ok, true, `${membres.length} membres, cycle ${dimanche}`);
    cycles.push({ cycle, resultat });
    tours.push(...toursDeRepartition({ cycle, repartition: resultat.repartition })
      .map((tour) => ({ ...tour, etat: 'fait', auteur: tour.titulaire })));
  }

  return { cycles, tours, regles };
}

const charges = (resultat, membres) => membres
  .map((membre) => Object.values(resultat.repartition).filter((titulaire) => titulaire === membre).length);

test('quatre à six membres, vingt-six cycles : partage au plus juste, jamais la même tâche deux cycles de suite', () => {
  for (const [nombre, attendu] of [[4, [1, 1, 2, 2]], [5, [1, 1, 1, 1, 2]], [6, [1, 1, 1, 1, 1, 1]]]) {
    const membres = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'].slice(0, nombre);
    const { cycles, tours } = enchainer(membres, 26);
    let precedent = {};

    for (const { cycle, resultat } of cycles) {
      assert.equal(resultat.restantes.length, 0, `${nombre} ${cycle.dimanche}`);
      assert.deepEqual(charges(resultat, membres).sort(), attendu, `${nombre} ${cycle.dimanche}`);

      for (const [code, titulaire] of Object.entries(resultat.repartition)) {
        assert.notEqual(precedent[code], titulaire, `${nombre} ${cycle.dimanche} ${code}`);
      }

      precedent = resultat.repartition;
    }

    const totaux = membres.map((membre) => tours.filter((tour) => tour.titulaire === membre).length);

    // Les deux tâches tournent : les totaux ne s écartent jamais de plus d une tâche.
    assert.ok(Math.max(...totaux) - Math.min(...totaux) <= 1, `${nombre} totaux ${totaux}`);

    for (const code of Object.keys(cycles[0].resultat.repartition)) {
      const parTache = membres.map((membre) => tours.filter((tour) => tour.tache === code && tour.titulaire === membre).length);

      assert.ok(Math.max(...parTache) - Math.min(...parTache) <= 1, `${nombre} ${code} ${parTache}`);
    }
  }
});

test('quatre membres : une dette est rendue, la charge reste partagée', () => {
  const membres = ['M1', 'M2', 'M3', 'M4'];
  const { cycles } = enchainer(membres, 8, (rang) => (rang === 5 ? { dettes: [{ membre: 'M4', tache: 'kitchen' }] } : {}));
  const avant = cycles[4].resultat.repartition;
  const resultat = cycles[5].resultat;

  // Rendue si M4 n'avait pas la cuisine au cycle d'avant ; sinon la règle de non répétition l'emporte.
  if (avant.kitchen !== 'M4') assert.equal(resultat.repartition.kitchen, 'M4');

  assert.deepEqual(charges(resultat, membres).sort(), [1, 1, 2, 2]);
});

test('deux et trois membres : les critères et le classement ne portent pas la charge', () => {
  for (const membres of [['M1', 'M2'], ['M1', 'M2', 'M3']]) {
    const { cycles } = enchainer(membres, 4);

    for (const { resultat } of cycles) {
      assert.deepEqual(Object.keys(resultat.criteres), ['dettes', 'ecart', 'reprises', 'couples']);
      assert.deepEqual(Object.keys(resultat.classement[0].criteres), ['dettes', 'ecart', 'reprises', 'couples']);
    }
  }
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
