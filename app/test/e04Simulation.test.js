// E04 T1 : simulation aléatoire reproductible avec absences (voir toursSimulation.js). Version rapide dans la
// suite (HK_SIM_N scénarios, 25 par défaut) ; la grande passe se lance avec HK_SIM_N=400, et HK_SIM_TRACE_ABS=<fichier>
// garde la trace pour le jumeau Python. Graine fixe par numéro de scénario.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { simulerScenario } from './toursSimulation.js';
import { FIXTURES } from './toursHelpers.js';

const NOMBRE = Number(process.env.HK_SIM_N || 25);
const DEBUT = Number(process.env.HK_SIM_DEBUT || 1);
const FIXTURE = join(FIXTURES, 'simulation_absences.json');
// Scénarios dont la trace est gardée comme jeu de référence pour le jumeau Python.
const REFERENCE = [1, 2, 3, 4, 5, 6];

const etat = (resultat) => JSON.stringify([
  resultat.db.prepare('SELECT cle, titulaire_id, auteur_id, etat, origine FROM tr_tours ORDER BY cle').all().map((l) => ({ ...l })),
  resultat.db.prepare('SELECT cle, action, motif FROM tr_evenements ORDER BY cle').all().map((l) => ({ ...l })),
  resultat.db.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n
]);

test(`simulation : ${NOMBRE} scénarios, fonction allumée mais aucune absence, tout est identique au cas sans la fonction`, () => {
  for (let numero = DEBUT; numero < DEBUT + NOMBRE; numero += 1) {
    const sans = simulerScenario(numero);
    const avec = simulerScenario(numero, { fonction: true });

    assert.deepEqual(JSON.parse(JSON.stringify(avec.trace)), JSON.parse(JSON.stringify(sans.trace)), `scénario ${numero}`);
    assert.equal(etat(avec), etat(sans), `scénario ${numero}`);
    assert.deepEqual(avec.violations, sans.violations);
  }
});

test(`simulation : ${NOMBRE} scénarios de 30 jours avec des absences au hasard, aucun invariant violé`, () => {
  const violations = [];
  const totaux = { declarations: 0, absences: 0, reattributions: 0, rappels: 0, ratesAspirateur: 0 };
  const traces = [];

  for (let numero = DEBUT; numero < DEBUT + NOMBRE; numero += 1) {
    const resultat = simulerScenario(numero, { absences: true });

    violations.push(...resultat.violations);
    for (const cle of Object.keys(totaux)) totaux[cle] += resultat.stats[cle];
    if (process.env.HK_SIM_TRACE_ABS) traces.push(...resultat.trace);
  }

  if (process.env.HK_SIM_TRACE_ABS) writeFileSync(process.env.HK_SIM_TRACE_ABS, JSON.stringify(traces));
  if (process.env.HK_SIM_RAPPORT_ABS) writeFileSync(process.env.HK_SIM_RAPPORT_ABS, JSON.stringify({ totaux, violations }, null, 1));

  const parRegle = {};

  for (const v of violations) parRegle[v.regle] = (parRegle[v.regle] ?? 0) + 1;

  assert.deepEqual(violations.slice(0, 5), [], `violations par règle ${JSON.stringify(parRegle)} ; totaux ${JSON.stringify(totaux)}`);

  // La simulation exerce vraiment les cas : des absences, des tours réattribués, des rappels.
  if (NOMBRE >= 25) assert.ok(totaux.absences > 30 && totaux.reattributions > 10 && totaux.rappels > 50, JSON.stringify(totaux));
});

test('simulation : la trace de référence des scénarios avec absences est celle que le jumeau Python rejoue', { skip: !existsSync(FIXTURE) && process.env.HK_SIM_ECRIRE_REFERENCE_ABS === undefined }, () => {
  const trace = [];

  for (const numero of REFERENCE) trace.push(...simulerScenario(numero, { absences: true }).trace);

  if (process.env.HK_SIM_ECRIRE_REFERENCE_ABS) {
    writeFileSync(process.env.HK_SIM_ECRIRE_REFERENCE_ABS, JSON.stringify(trace));

    return;
  }

  assert.deepEqual(JSON.parse(JSON.stringify(trace)), JSON.parse(readFileSync(FIXTURE, 'utf8')));
});
