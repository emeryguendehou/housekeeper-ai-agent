// E01 story 1.3 : simulation aléatoire reproductible des relances (voir toursSimulation.js).
// Version rapide dans la suite (HK_SIM_N scénarios, 25 par défaut) ; une grande passe se lance avec
// HK_SIM_N=400 et, pour la rejouer en Python, HK_SIM_TRACE=<fichier>. HK_SIM_DEBUT décale le premier numéro.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { simulerScenario } from './toursSimulation.js';
import { FIXTURES } from './toursHelpers.js';

const NOMBRE = Number(process.env.HK_SIM_N || 25);
const DEBUT = Number(process.env.HK_SIM_DEBUT || 1);
const FIXTURE = join(FIXTURES, 'simulation_relances.json');
// Les scénarios dont la trace est gardée comme jeu de référence pour le jumeau Python.
const REFERENCE = [1, 2, 3, 4, 5, 6];

// Scénarios écrits à la main, joués aussi par le jumeau Python (numéros 9001 et suivants).
const ECRITS = {
  // Agent arrêté les 26 et 27 (jour du tour et échéance) : les rappels partent quand même, le raté n'est écrit que le 28.
  soirDuTour: {
    numero: 9001,
    options: { jours: 12, passageInitial: 'Bruno', scenario: {}, arrets: { '2026-12-26': 'tout', '2026-12-27': 'tout' } }
  },
  // Un passage déclaré le 29 pour le 27, pendant le tour d'un autre.
  antidate: {
    numero: 9002,
    options: { jours: 14, passageInitial: 'Bruno', scenario: { '2026-12-29': [{ t: 'decl', qui: 'Alex', jourDecl: '2026-12-27' }] } }
  },
  // Chris solde son tour du 26, annule le 27 : le tour rouvert a son échéance le jour même, premier rappel ce jour-là.
  rouvert: {
    numero: 9003,
    options: {
      jours: 8,
      passageInitial: 'Bruno',
      scenario: { '2026-12-26': [{ t: 'decl', qui: 'Chris' }], '2026-12-27': [{ t: 'annuler' }] }
    }
  }
};

test('simulation : journal détaillé d un scénario (HK_SIM_DEBUG)', { skip: !process.env.HK_SIM_DEBUG }, () => {
  const debug = [];
  const r = simulerScenario(Number(process.env.HK_SIM_DEBUG), { debug });

  writeFileSync('/work/debug.txt', `${debug.join('\n')}\n${JSON.stringify(r.violations, null, 1)}`);
});

test(`simulation : ${NOMBRE} scénarios de 30 jours, aucun invariant de relance violé`, () => {
  const violations = [];
  const totaux = { declarations: 0, antidatees: 0, annulations: 0, grandMenage: 0, ratesAspirateur: 0, rappels: 0, arrets: 0 };
  const traces = [];

  for (let numero = DEBUT; numero < DEBUT + NOMBRE; numero += 1) {
    const resultat = simulerScenario(numero);

    violations.push(...resultat.violations);
    for (const cle of Object.keys(totaux)) totaux[cle] += resultat.stats[cle];
    if (process.env.HK_SIM_TRACE) traces.push(...resultat.trace);
  }

  if (process.env.HK_SIM_TRACE) writeFileSync(process.env.HK_SIM_TRACE, JSON.stringify(traces));
  if (process.env.HK_SIM_RAPPORT) writeFileSync(process.env.HK_SIM_RAPPORT, JSON.stringify({ totaux, violations }, null, 1));

  const parRegle = {};

  for (const v of violations) parRegle[v.regle] = (parRegle[v.regle] ?? 0) + 1;

  assert.deepEqual(violations.slice(0, 5), [], `violations par règle ${JSON.stringify(parRegle)} ; totaux ${JSON.stringify(totaux)}`);
  // La simulation exerce vraiment les cas : déclarations antidatées, grand ménage, annulations, ratés, rappels.
  if (NOMBRE >= 25) {
    assert.ok(totaux.antidatees > 20 && totaux.grandMenage > 5 && totaux.annulations >= 2 && totaux.ratesAspirateur > 5 && totaux.rappels > 50,
      JSON.stringify(totaux));
  }
});

test('simulation : la trace de référence des scénarios fixes est celle que le jumeau Python rejoue', { skip: !existsSync(FIXTURE) && process.env.HK_SIM_ECRIRE_REFERENCE === undefined }, () => {
  const trace = [];

  for (const numero of REFERENCE) trace.push(...simulerScenario(numero).trace);
  for (const { numero, options } of Object.values(ECRITS)) trace.push(...simulerScenario(numero, options).trace);

  if (process.env.HK_SIM_ECRIRE_REFERENCE) {
    writeFileSync(process.env.HK_SIM_ECRIRE_REFERENCE, JSON.stringify(trace));

    return;
  }

  assert.deepEqual(JSON.parse(JSON.stringify(trace)), JSON.parse(readFileSync(FIXTURE, 'utf8')));
});

test('agent arrêté le jour du tour et celui de l échéance : les rappels sont partis, le raté n est écrit qu à la reprise, aucun tour dans le passé', () => {
  const { numero, options } = ECRITS.soirDuTour;
  const { violations, journal, db } = simulerScenario(numero, options);

  assert.deepEqual(violations, []);

  const tours = db.prepare("SELECT jour, etat FROM tr_tours WHERE tache = 'aspirateur' AND origine = 'moteur' ORDER BY jour").all();

  assert.deepEqual({ ...tours[0] }, { jour: '2026-12-26', etat: 'raté' });
  assert.deepEqual(
    journal.slice(0, 3).map((r) => [r.jour, r.membre, r.etape]),
    [['2026-12-26', 'Chris', 'first'], ['2026-12-27', 'Chris', 'final'], ['2026-12-28', 'Alex', 'first']]
  );
});

test('déclaration à J-2 pendant le tour d un autre : pas de tour posé dans le passé, un seul tour ouvert, aucun raté doublé', () => {
  const { numero, options } = ECRITS.antidate;
  const { violations, db } = simulerScenario(numero, options);

  assert.deepEqual(violations, []);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE tache = 'aspirateur' AND etat IN ('prévu', 'rappelé')").get().n <= 1);
});

test('premier rappel le jour de l échéance (tour rouvert) : étape premier, échéance le jour même, sans erreur', () => {
  const { numero, options } = ECRITS.rouvert;
  const { violations, journal } = simulerScenario(numero, options);

  assert.deepEqual(violations, []);
  assert.ok(journal.some((r) => r.jour === '2026-12-27' && r.etape === 'first' && r.echeance === '2026-12-27'), JSON.stringify(journal));
});
