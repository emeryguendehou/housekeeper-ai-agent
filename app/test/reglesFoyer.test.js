// E02 story 2.9 et E05 story 5.2 (fonction regles_source_unique). Base en mémoire, règles du dépôt.

import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  OBLIGATIONS_FILE, loadObligationConfig, retardAlerts, saturdayTurn, validateConfig
} from '../src/obligations.js';
import {
  appliquerObligations, avecFetesAnnuelles, brancherSourceUnique, delaisAnnonce, fetesAnnuelles, heuresEnvoi,
  joursDeRappel, partielCompte, plafondRappels, reglesEnService, tachesParTaille
} from '../src/reglesFoyer.js';
import { ajouterJours, echeanceDe } from '../src/tours/jours.js';
import { valeurAu } from '../src/tours/valeurs.js';
import { baseE03 } from './e03Helpers.js';
import { reglesDepot } from './toursHelpers.js';

const REGLES = reglesDepot().regles;
const JOUR = '2027-01-05';
const DEFAUTS = { debut: '10:00', fin: '21:00', semaine: '18:00', week_end: '10:00' };
const fichier = () => validateConfig(JSON.parse(readFileSync(OBLIGATIONS_FILE, 'utf8')));

function base({ allumee = true, regles = REGLES } = {}) {
  const db = baseE03({ fonctions: ['declarations', ...(allumee ? ['regles_source_unique'] : [])] });

  db.exec('DELETE FROM rg_snapshots; DELETE FROM fo_membres');
  db.prepare('INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, fichiers_json, valide_le) VALUES (1, ?, ?, ?, ?)')
    .run('essai', JSON.stringify(regles), '{}', '2026-12-31T10:00:00+01:00');

  for (const [membre, ordre] of [[1, 1], [2, 2], [3, 3]]) {
    db.prepare("INSERT INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, 'accepté', ?)").run(membre, ordre);
  }

  return db;
}

// Les règles du dépôt avec une valeur ajoutée ou changée au 1er janvier 2027.
function changees(changements) {
  const regles = structuredClone(REGLES);

  for (const [chemin, valeur] of Object.entries(changements)) {
    const cles = chemin.split('.');
    const derniere = cles.pop();
    const noeud = cles.reduce((n, cle) => (n[cle] ??= {}), regles);

    noeud[derniere] = { valeur, depuis: '2027-01-01', pourquoi: 'Essai de valeur changée.' };
  }

  return regles;
}

afterEach(() => brancherSourceUnique(null));

describe('fonction éteinte', () => {
  test('rien ne change', () => {
    const db = base({ allumee: false, regles: changees({ 'messages.rappels_plafond': 9, 'messages.rappel_heure_semaine': '19:00' }) });

    brancherSourceUnique(db);
    assert.equal(reglesEnService(db), null);
    assert.deepEqual(loadObligationConfig(), fichier());
    assert.deepEqual(heuresEnvoi(JOUR, DEFAUTS), DEFAUTS);
    assert.equal(plafondRappels(JOUR, 4), 4);
    assert.equal(joursDeRappel(false, JOUR), null);
    assert.equal(delaisAnnonce(JOUR), null);
    assert.equal(partielCompte(JOUR), true);
    assert.equal(tachesParTaille(JOUR), null);
    assert.equal(avecFetesAnnuelles(db, REGLES, JOUR), REGLES);
  });

  test('sans base branchée, le fichier seul', () => {
    assert.deepEqual(loadObligationConfig(), fichier());
  });
});

describe('fonction allumée, règles du dépôt', () => {
  test('les obligations donnent les mêmes valeurs et les mêmes tours à venir', () => {
    brancherSourceUnique(base());

    const avant = fichier();
    const apres = loadObligationConfig();

    for (const cle of ['order', 'send_windows']) assert.deepEqual(apres[cle], avant[cle], cle);
    assert.equal(apres.grand_menage.anchor, avant.grand_menage.anchor);
    assert.equal(apres.grand_menage.interval_days, avant.grand_menage.interval_days);
    assert.deepEqual(apres.obligations.shutters.anchor, avant.obligations.shutters.anchor);
    assert.deepEqual(apres.obligations.vacuum_regular.cadence, avant.obligations.vacuum_regular.cadence);
    assert.deepEqual(apres.retard.thresholds, { bins: avant.retard.threshold, dishwasher: avant.retard.threshold });
    assert.deepEqual(apres.retard.since_by, { bins: avant.retard.since, dishwasher: avant.retard.since });

    for (let jour = '2026-12-31'; jour <= '2027-06-30'; jour = ajouterJours(jour, 1)) {
      assert.deepEqual(saturdayTurn(apres, 'laundry', jour), saturdayTurn(avant, 'laundry', jour), jour);
    }
  });

  test('messages, listes et passage partiel égaux aux valeurs du code', () => {
    const db = base();

    assert.deepEqual(heuresEnvoi(JOUR, DEFAUTS, db), DEFAUTS);
    assert.deepEqual(joursDeRappel(false, JOUR, db), [0, 2, 4, 5]);
    assert.deepEqual(joursDeRappel(true, JOUR, db), [2, 4]);
    assert.equal(plafondRappels(JOUR, 0, db), 4);
    assert.deepEqual(delaisAnnonce(JOUR, db), { quietMinutes: 30, maxWaitMinutes: 60 });
    assert.equal(partielCompte(JOUR, db), true);
    assert.deepEqual(tachesParTaille(JOUR, db), {
      grosses: ['bathroom', 'kitchen', 'common'], petites: ['toilets', 'vacuum_deep', 'mop']
    });
  });
});

describe('une valeur changée dans le fichier change le résultat', () => {
  test('heures, jours, plafond, délais, seuil, passage partiel', () => {
    const db = base({
      regles: changees({
        'messages.rappel_heure_semaine': '19:00',
        'messages.rappels_avancement_jours': ['mardi', 'jeudi'],
        'messages.rappels_plafond': 2,
        'messages.annonce_attente_minutes': 10,
        'tours_quotidien.poubelles.seuil': 1,
        'tours_quotidien.aspirateur.partiel_compte': false
      })
    });

    brancherSourceUnique(db);
    assert.equal(heuresEnvoi(JOUR, DEFAUTS).semaine, '19:00');
    assert.equal(heuresEnvoi('2026-12-31', DEFAUTS).semaine, '18:00');
    assert.deepEqual(joursDeRappel(true, JOUR), [1, 3]);
    assert.equal(plafondRappels(JOUR, 4), 2);
    assert.deepEqual(delaisAnnonce(JOUR), { quietMinutes: 10, maxWaitMinutes: 60 });
    assert.equal(partielCompte(JOUR), false);

    const config = appliquerObligations(fichier(), { valider: validateConfig, db, jour: JOUR });

    assert.equal(config.send_windows.reminder_hours.weekday, '19:00');

    const etat = { obligation: 'bins', retard: { Alex: 0, Bruno: 1, Chris: 0 } };

    assert.deepEqual(retardAlerts(config, etat), [['Bruno', 1]]);
    assert.deepEqual(retardAlerts(fichier(), etat), []);
  });

  test('des heures qui ne tiennent pas ensemble gardent celles du code', () => {
    const db = base({ regles: changees({ 'messages.envoi_fin': '09:00' }) });

    assert.deepEqual(heuresEnvoi(JOUR, DEFAUTS, db), DEFAUTS);
  });
});

describe('fêtes répétées chaque année', () => {
  const db = base();
  const regles = avecFetesAnnuelles(db, REGLES, '2027-12-01');

  test('les dates à partir de la date d\'effet seulement', () => {
    assert.deepEqual(fetesAnnuelles(REGLES, '2027-06-01').slice(0, 3), ['2027-12-24', '2027-12-25', '2027-12-31']);
    assert.ok(!fetesAnnuelles(REGLES, '2027-06-01').includes('2027-01-01'));
    assert.deepEqual(fetesAnnuelles(REGLES, '2026-12-01'), []);
  });

  test('l\'échéance avance la veille de la fête, le passé ne change pas', () => {
    assert.equal(echeanceDe(regles, '2027-12-19'), '2027-12-23');
    assert.equal(echeanceDe(REGLES, '2027-12-19'), '2027-12-25');

    for (const dimanche of ['2026-12-13', '2026-12-27', '2027-01-10']) {
      assert.equal(echeanceDe(regles, dimanche), echeanceDe(REGLES, dimanche), dimanche);
    }
  });

  test('les jours de silence aussi', () => {
    const silence = valeurAu(regles.messages.silence, '2027-12-24');

    assert.ok(silence.includes('2027-12-24'));
    assert.deepEqual(valeurAu(regles.messages.silence, '2026-12-31'), valeurAu(REGLES.messages.silence, '2026-12-31'));
  });
});
