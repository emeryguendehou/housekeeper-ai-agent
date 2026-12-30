// Agent proactif : garde-fous (noyau/gardeFous.js) et budget (noyau/budget.js).
// Aucun réseau, aucune vraie base.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import {
  MOTIFS, extraire, faitsPerimes, problemeBudget, problemeEcart, problemeFaits, problemeFenetre, problemeGroupe,
  problemeSujets, problemeTexte, verifierDecision
} from '../src/noyau/gardeFous.js';
import { budgetPour, compterBudget, debutDeFenetre, estPremierAvis, messagesPrives } from '../src/noyau/budget.js';

const PRENOMS = ['Alex', 'Bruno', 'Chris'];
const JEUDI = '2026-12-31';
const FAITS = [
  { id: 'F1', texte: 'Chris a les espaces communs, à faire d\'ici le samedi 2 janvier.' },
  { id: 'F2', texte: 'Aspirateur d\'entretien, tour de Chris, 1 passage en 3 jours.' },
  { id: 'F3', texte: 'Bruno ouvre les volets vendredi 1er janvier.' }
];
const options = { prenoms: PRENOMS, destinataire: 'Chris', aujourdhui: JEUDI };

describe('garde-fous : moment, budget, texte', () => {
  test('fenêtre de 10 h à 21 h', () => {
    assert.equal(problemeFenetre('09:59'), MOTIFS.HORS_FENETRE);
    assert.equal(problemeFenetre('10:00'), null);
    assert.equal(problemeFenetre('20:59'), null);
    assert.equal(problemeFenetre('21:00'), MOTIFS.HORS_FENETRE);
    assert.equal(problemeFenetre(undefined), MOTIFS.HORS_FENETRE);
  });

  test('écart de dix minutes, heure illisible fermée', () => {
    assert.equal(problemeEcart(null, 1000), null);
    assert.equal(problemeEcart(0, 9 * 60_000), MOTIFS.ECART);
    assert.equal(problemeEcart(0, 10 * 60_000), null);
    assert.equal(problemeEcart(Number.NaN, 1), MOTIFS.ECART);
  });

  test('budget : plafond 6, la cible ne refuse rien, un premier avis de tour part au plafond', () => {
    assert.equal(problemeBudget({ compte: 4 }), null);
    assert.equal(problemeBudget({ compte: 5 }), null);
    assert.equal(problemeBudget({ compte: 6 }), MOTIFS.BUDGET);
    assert.equal(problemeBudget({ compte: 9, premierAvis: true }), null);
    assert.equal(problemeBudget({ compte: undefined }), MOTIFS.BUDGET);
  });

  test('sujet déjà traité, texte vide, long, avec deux-points, demandant d\'ignorer', () => {
    assert.equal(problemeSujets(['a'], ['a', 'b']), null);
    assert.equal(problemeSujets(['a', 'c'], ['a']), MOTIFS.SUJET_TRAITE);
    assert.equal(problemeTexte('  '), MOTIFS.TEXTE_VIDE);
    assert.equal(problemeTexte('a'.repeat(1501)), MOTIFS.TEXTE_LONG);
    assert.equal(problemeTexte('a'.repeat(1500)), null);
    assert.equal(problemeTexte('Voici : la liste'), MOTIFS.DEUX_POINTS);
    assert.equal(problemeTexte('Si c\'est fait, ignore ce message.'), MOTIFS.IGNORE);
    assert.equal(problemeTexte('Vous pouvez ignorer le rappel.'), MOTIFS.IGNORE);
  });
});

describe('garde-fous : prénoms, dates et nombres tenus par les faits cités', () => {
  test('lecture des dates, jours, relatifs et nombres', () => {
    const lu = extraire('Demain jeudi 1er janvier à 18 h, puis le 2026-01-03, deux fois.');

    assert.deepEqual(lu.dates.map((d) => [d.jour, d.mois, d.annee]), [[1, 1, null], [3, 1, 2026]]);
    assert.deepEqual(lu.relatifs, [1]);
    assert.deepEqual(lu.semaine, [4]);
    assert.deepEqual(lu.nombres, [18, 2]);
  });

  test('texte juste accepté, prénom, date ou nombre absent refusés', () => {
    assert.equal(problemeFaits('Chris, les espaces communs sont à faire d\'ici samedi 2 janvier.', [FAITS[0]], options), null);
    assert.equal(problemeFaits('Bruno a les espaces communs.', [FAITS[0]], options), MOTIFS.PRENOM);
    assert.equal(problemeFaits('À faire d\'ici le 3 janvier.', [FAITS[0]], options), MOTIFS.DATE);
    assert.equal(problemeFaits('À faire d\'ici lundi.', [FAITS[0]], options), MOTIFS.DATE);
    assert.equal(problemeFaits('À faire d\'ici jeudi 2 janvier.', [FAITS[0], { id: 'x', texte: 'Un jeudi.' }], options), MOTIFS.DATE);
    assert.equal(problemeFaits('Il reste 4 jours.', [FAITS[0]], options), MOTIFS.NOMBRE);
    assert.equal(problemeFaits('1 passage en 3 jours.', [FAITS[1]], options), null);
    assert.equal(problemeFaits('Bruno ouvre les volets demain.', [FAITS[2]], options), null);
    assert.equal(problemeFaits('Bruno ouvre les volets aujourd\'hui.', [FAITS[2]], options), MOTIFS.DATE);
  });

  test('fait devenu faux entre-temps', () => {
    assert.equal(faitsPerimes([FAITS[0]], [{ id: 'F9', texte: FAITS[0].texte }]), null);
    assert.equal(faitsPerimes([FAITS[0]], [{ id: 'F1', texte: 'Chris a fait les espaces communs.' }]), MOTIFS.FAIT_PERIME);
  });

  test('groupe : aucun retard, aucun élément privé', () => {
    assert.equal(problemeGroupe('Bruno a fait la cuisine.'), null);

    for (const texte of ['Bruno est en retard.', 'La cuisine n\'a pas été faite.', 'La cuisine n\'est pas encore faite.',
      'Chris a oublié les volets.', 'Un tour manqué.']) {
      assert.equal(problemeGroupe(texte), MOTIFS.RETARD_GROUPE, texte);
    }

    assert.equal(problemeGroupe('Bruno ne peut pas.', [{ id: 'F1', prive: true }]), MOTIFS.PRIVE_GROUPE);
    assert.equal(problemeGroupe('Cuisine.', [{ id: 'F1', retard: true }]), MOTIFS.RETARD_GROUPE);
  });

  test('une décision entière : rien à redire, puis tous les motifs', () => {
    const contexte = {
      audience: 'prive', faitsDecision: FAITS, faitsActuels: FAITS, prenoms: PRENOMS, destinataire: 'Chris',
      aujourdhui: JEUDI, heure: '10:30', silencieux: false, enPause: false, absent: false, sansTour: false,
      dernierEnvoiMs: null, maintenantMs: 0, sujetsOuverts: ['ob:x'], compte: 2, premierAvis: false
    };
    const decision = {
      decision: 'envoyer', sujets: ['ob:x'], faits: ['F1'], texte: 'Chris, les espaces communs, d\'ici samedi 2 janvier.'
    };

    assert.deepEqual(verifierDecision(decision, contexte), []);
    assert.deepEqual(verifierDecision({ decision: 'se_taire' }, { heure: '03:00' }), []);

    const refus = verifierDecision(
      { decision: 'envoyer', sujets: ['ob:y'], faits: ['F1', 'F8'], texte: 'Bruno : 7 jours.' },
      { ...contexte, heure: '22:00', silencieux: true, enPause: true, compte: 6, faitsActuels: [] }
    );

    assert.deepEqual(refus, [
      MOTIFS.FAIT_INCONNU, MOTIFS.HORS_FENETRE, MOTIFS.JOUR_DE_FETE, MOTIFS.PAUSE, MOTIFS.BUDGET, MOTIFS.SUJET_TRAITE,
      MOTIFS.DEUX_POINTS, MOTIFS.PRENOM, MOTIFS.FAIT_PERIME
    ]);
  });
});

// ============================================================
// BUDGET
// ============================================================

function baseEnvois() {
  const db = new DatabaseSync(':memory:');
  const colonnes = 'delivery_key TEXT, kind TEXT, audience TEXT, member_id INTEGER, delivery_day TEXT, status TEXT, message_id TEXT';

  db.exec(`CREATE TABLE nm_delivery (${colonnes}); CREATE TABLE ob_delivery (${colonnes});`);

  return db;
}

function ligne(db, table, cle, kind, jour, { membre = 2, statut = 'sent', message = null, audience = 'member' } = {}) {
  db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(cle, kind, audience, audience === 'group' ? null : membre, jour, statut, message);
}

describe('budget : 7 jours glissants', () => {
  test('un message regroupé compte pour un, accords, remplacements, groupe et autres membres exclus', () => {
    const db = baseEnvois();

    ligne(db, 'nm_delivery', 'prod:a', 'cleaning_reminder', '2026-12-31', { message: 'm1' });
    ligne(db, 'ob_delivery', 'ob:b', 'calendar_reminder', '2026-12-31', { message: 'm1' });
    ligne(db, 'ob_delivery', 'ob:c', 'turn_relance', '2026-12-25', { message: 'm2' });
    ligne(db, 'ob_delivery', 'ob:d', 'turn_nudge', '2026-12-24', { message: 'trop vieux' });
    ligne(db, 'ob_delivery', 'ob:e', 'agreement_request', '2026-12-31');
    ligne(db, 'ob_delivery', 'ob:f', 'replacement_result', '2026-12-31');
    ligne(db, 'ob_delivery', 'ob:g', 'weekly_planning', '2026-12-31', { audience: 'group' });
    ligne(db, 'ob_delivery', 'ob:h', 'retard_alert', '2026-12-30', { membre: 3 });
    ligne(db, 'ob_delivery', 'ob:i', 'retard_alert', '2026-12-30', { statut: 'skipped' });
    ligne(db, 'ob_delivery', 'ob:j', 'agent_message', '2026-12-29', { statut: 'ambiguous' });

    assert.equal(debutDeFenetre('2026-12-31'), '2026-12-25');

    const budget = compterBudget(db, 2, '2026-12-31');

    assert.equal(budget.compte, 3);
    assert.equal(budget.reste, 3);
    assert.equal(budget.au_dessus_de_la_cible, false);
    // Comme le relevé : envois partis seulement, accords et remplacements compris.
    assert.equal(messagesPrives(db, 2, { depuis: '2026-12-25', jusqua: '2026-12-31', statuts: ['sent'], horsBudget: [] }).length, 4);
  });

  test('au plafond : refus, sauf un premier avis de tour', () => {
    const db = baseEnvois();

    for (let n = 0; n < 6; n += 1) ligne(db, 'ob_delivery', `ob:${n}`, 'turn_nudge', '2026-12-30');

    assert.deepEqual([budgetPour(db, 2, '2026-12-31').autorise, budgetPour(db, 2, '2026-12-31').motif], [false, 'budget_atteint']);
    assert.equal(budgetPour(db, 2, '2026-12-31', { premierAvis: true }).autorise, true);
    // Huit jours plus tard, la fenêtre est vide.
    assert.equal(budgetPour(db, 2, '2027-01-06').compte, 0);
  });

  test('premier avis : répartition, veille, textiles, premier rappel d\'aspirateur', () => {
    assert.equal(estPremierAvis('nm_delivery', { kind: 'cleaning_assignment' }), true);
    assert.equal(estPremierAvis('nm_delivery', { kind: 'cleaning_reminder' }), false);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'calendar_reminder' }), true);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'turn_nudge', obligation: 'laundry', state_ref: 'Bruno|2026-12-19' }), true);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'turn_nudge', obligation: 'vacuum_regular', state_ref: 'P|r|first|passage' }), true);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'turn_nudge', obligation: 'vacuum_regular', state_ref: 'P|r|final|passage' }), false);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'turn_relance' }), false);
    assert.equal(estPremierAvis('ob_delivery', { kind: 'retard_alert' }), false);
  });
});
