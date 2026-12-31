// Raccords de la vague 2 : les lecteurs suivent les règles du foyer (regles_source_unique) et la personne qui
// administre est lue en base (fo_foyer). Base en mémoire, règles du dépôt.

import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { TEXTE_DEMANDE, appliquerChoix, texteDemande } from '../src/accord.js';
import { sizeOf } from '../src/cleaningAgreements.js';
import { reminderDays, reminderSkipReason, texteAnnulationTropTard, CANCEL_TOO_LATE_TEXT } from '../src/completionFlow.js';
import { lireSilence } from '../src/joursSilence.js';
import { problemeFenetre } from '../src/noyau/gardeFous.js';
import { brancherSourceUnique, fenetreDuJour } from '../src/reglesFoyer.js';
import { comptes } from '../src/tours/comptes.js';
import { lireTours } from '../src/tours/donnees.js';
import { entretenir } from '../src/tours/entretien.js';
import { baseE03, lignes } from './e03Helpers.js';
import { reglesDepot } from './toursHelpers.js';

const REGLES = reglesDepot().regles;
const DIMANCHE = '2027-01-03';
const SAMEDI = '2027-01-09';

// Les règles du dépôt avec une valeur ajoutée ou changée au 31 décembre 2026.
function changees(changements) {
  const regles = structuredClone(REGLES);

  for (const [chemin, valeur] of Object.entries(changements)) {
    const cles = chemin.split('.');
    const derniere = cles.pop();
    const noeud = cles.reduce((n, cle) => (n[cle] ??= {}), regles);

    noeud[derniere] = { valeur, depuis: '2026-12-31', pourquoi: 'Essai de valeur changée.' };
  }

  return regles;
}

function base({ allumee = true, regles = REGLES, fonctions = [] } = {}) {
  const db = baseE03({ fonctions: ['declarations', ...fonctions, ...(allumee ? ['regles_source_unique'] : [])] });

  db.exec('DELETE FROM rg_snapshots; DELETE FROM fo_membres');
  db.prepare('INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, fichiers_json, valide_le) VALUES (1, ?, ?, ?, ?)')
    .run('essai', JSON.stringify(regles), '{}', '2026-12-31T10:00:00+01:00');

  for (const membre of [1, 2, 3]) {
    db.prepare("INSERT INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, 'accepté', ?)").run(membre, membre);
  }

  return db;
}

afterEach(() => brancherSourceUnique(null));

describe('lecteurs branchés sur les règles', () => {
  test('jours des rappels du grand ménage', () => {
    const regles = changees({ 'messages.rappels_jours': ['jeudi'] });

    brancherSourceUnique(base({ allumee: false, regles }));
    assert.deepEqual(reminderDays(DIMANCHE, SAMEDI), ['2027-01-04', '2027-01-06', '2027-01-08', '2027-01-09']);

    brancherSourceUnique(base({ regles }));
    assert.deepEqual(reminderDays(DIMANCHE, SAMEDI), ['2027-01-07', '2027-01-09']);
  });

  test('plafond des rappels', () => {
    for (const [allumee, attendu] of [[false, null], [true, 'cap']]) {
      const db = base({ allumee, regles: changees({ 'messages.rappels_plafond': 2 }) });

      db.exec(`CREATE TABLE IF NOT EXISTS nm_delivery (delivery_key TEXT, kind TEXT, member_id INTEGER,
        cycle_sunday TEXT, status TEXT)`);

      for (const n of [1, 2]) {
        db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, member_id, cycle_sunday, status)
          VALUES (?, 'cleaning_reminder', 2, ?, 'sent')`).run(`essai${n}`, DIMANCHE);
      }

      assert.equal(reminderSkipReason(db, 'Bruno', 2, DIMANCHE, '2027-01-07'), attendu, `allumée ${allumee}`);
    }
  });

  test('fenêtre des messages de l\'agent', () => {
    brancherSourceUnique(base({ regles: changees({ 'messages.envoi_debut': '09:30', 'messages.envoi_fin': '20:00' }) }));

    const fenetre = fenetreDuJour('2027-01-05');

    assert.deepEqual(fenetre, { debut: '09:30', fin: '20:00' });
    assert.equal(problemeFenetre('09:45'), 'hors_fenetre');
    assert.equal(problemeFenetre('09:45', fenetre), null);
    assert.equal(problemeFenetre('20:15', fenetre), 'hors_fenetre');
  });

  test('fêtes annuelles ajoutées aux jours de silence', () => {
    const regles = changees({ fetes_annuelles: ['01-06'], 'messages.silence': ['2027-01-04'] });

    for (const [allumee, attendus] of [[false, ['2027-01-04']], [true, ['2027-01-04', '2027-01-06', '2028-01-06']]]) {
      assert.deepEqual(lireSilence(base({ allumee, regles, fonctions: ['silence_fetes'] }), '2027-01-05'), attendus);
    }
  });

  test('grosses et petites tâches', () => {
    const regles = changees({ 'taches.toilets.taille': 'grosse' });

    brancherSourceUnique(base({ allumee: false, regles }));
    assert.equal(sizeOf('toilets', '2027-01-05'), 'light');

    brancherSourceUnique(base({ regles }));
    assert.equal(sizeOf('toilets', '2027-01-05'), 'heavy');
    assert.equal(sizeOf('kitchen', '2027-01-05'), 'heavy');
    assert.equal(sizeOf('inconnue', '2027-01-05'), null);
  });

  test('un passage partiel que le foyer ne compte pas', () => {
    const regles = changees({ 'tours_quotidien.aspirateur.partiel_compte': false });

    for (const [allumee, attendu] of [[false, 1], [true, 0]]) {
      const db = base({ allumee, regles });

      db.exec(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
        VALUES ('q:partiel', 'aspirateur', 'quotidien', '2027-01-04', 2, 2, 'partiel', 'déclaration')`);

      const total = comptes({
        tours: lireTours(db), membres: ['Alex', 'Bruno', 'Chris'], taches: ['aspirateur']
      });

      assert.equal(total.aspirateur.Bruno, attendu, `allumée ${allumee}`);
    }
  });
});

describe('personne qui administre et foyer neuf', () => {
  function administre(db, id, etat = 'en service') {
    db.prepare(`INSERT OR REPLACE INTO fo_foyer (foyer_id, administratrice_id, etat, cree_le, mis_a_jour)
      VALUES (1, ?, ?, 'x', 'x')`).run(id, etat);
  }

  test('sans ligne fo_foyer, les textes sont les mêmes à l\'octet près', () => {
    const db = base();

    assert.equal(texteDemande(db), TEXTE_DEMANDE);
    assert.equal(texteAnnulationTropTard(db), CANCEL_TOO_LATE_TEXT);
  });

  test('avec une autre personne écrite en base, son prénom est employé', () => {
    const db = base();

    administre(db, 2);
    assert.equal(texteDemande(db), TEXTE_DEMANDE.replace('Alex, qui administre', 'Bruno, qui administre'));
    assert.equal(texteAnnulationTropTard(db), CANCEL_TOO_LATE_TEXT.replace('Alex', 'Bruno'));
  });

  test('tant que l\'accueil dure, aucun cycle n\'est figé', () => {
    const figes = (etat) => {
      const db = base({ allumee: false, fonctions: ['accueil_foyer'] });
      const avant = lignes(db, 'SELECT COUNT(*) AS n FROM tr_cycles')[0].n;

      administre(db, 1, etat);
      assert.deepEqual(entretenir(db, { regles: REGLES, jour: '2027-01-05', maintenant: '2027-01-05T11:00:00+01:00' }).erreurs, []);

      return lignes(db, 'SELECT COUNT(*) AS n FROM tr_cycles')[0].n - avant;
    };

    assert.equal(figes('installation'), 0);
    assert.ok(figes('en service') > 0);
  });

  test('un refus pendant la demande d\'accord garde l\'envoi privé à rétablir', () => {
    const db = base();
    const prive = () => db.prepare('SELECT private_delivery_enabled AS v FROM hk_member_identity WHERE member_id = 2').get().v;

    db.exec(`CREATE TABLE IF NOT EXISTS hk_member_identity (member_id INTEGER PRIMARY KEY, lid_jid TEXT,
      status TEXT NOT NULL, private_delivery_enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
    db.prepare(`INSERT OR REPLACE INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (2, 'configured', 1, 'x')`).run();
    db.exec("UPDATE fo_membres SET etat = 'accord demandé' WHERE member_id = 2");

    appliquerChoix(db, { memberId: 2, choix: 'refuse', cle: 'r', now: new Date('2027-01-05T11:00:00+01:00') });
    assert.equal(prive(), 0);
    appliquerChoix(db, { memberId: 2, choix: 'accepte', cle: 'a', now: new Date('2027-01-05T12:00:00+01:00') });
    assert.equal(prive(), 1);
  });
});
