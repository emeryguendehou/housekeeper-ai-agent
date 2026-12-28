// E04 tranche T3 : recherche d'un remplaçant pour un tour du quotidien. Fonctions pures (choix, étape suivante, dernier
// jour accepté), demandes de bout en bout avec une horloge simulée (un seul oui, deux oui, délai dépassé, passage au
// groupe, personne, annulation, tour déjà fait, envoi tardif, jour de silence), volets lus par les anciens lecteurs,
// absences, dettes, idempotence, refus et fonction éteinte. Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { absencesPourCalcul } from '../src/absencesFonction.js';
import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import { calendarHolder, loadObligationConfig, loadOverrides } from '../src/obligations.js';
import {
  avancerRemplacements, demandesEnCours, replacementMessageProblem, remplacantsActifs, retourRemplacements
} from '../src/remplacements.js';
import { TEXTES_OUTIL } from '../src/remplacementsTextes.js';
import { annulerAbsence, declarerAbsence } from '../src/tours/absences.js';
import { entretenir } from '../src/tours/entretien.js';
import { ajouterJours } from '../src/tours/jours.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import {
  choisir, dernierJourAccepte, destinataires, prochaineEtape, ETAT_DEMANDE
} from '../src/tours/remplacements.js';
import { marquerFaitQuotidien } from '../src/tours/service.js';
import { baseE03, contexte, IDENTIFIANT, lignes, tourAspirateur } from './e03Helpers.js';
import { OBLIGATIONS_FILE } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const { regles } = reglesDepot();
const AT = (jour, hm) => `${jour}T${hm}:00+01:00`;
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

// Base d'essai : bascule active, trois membres, règles en instantané, fonction « remplacants » allumée (sauf demande).
function monde({ fonctions = ['declarations', 'remplacants'], eteintes = [], bascule = true } = {}) {
  const db = baseE03({ fonctions, eteintes, bascule });

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  return db;
}

const ctxAt = (nom, jour, hm, extra = {}) => contexte(nom, jour, { now: new Date(AT(jour, hm)), obligationsFile: OBLIGATIONS_FILE, ...extra });
const groupe = (nom, jour, hm) => ctxAt(nom, jour, hm, { isGroup: true, groupWriteAllowed: true });
const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);
const demander = (db, nom, jour, hm, args = { task: 'aspirateur' }) => outil(db, 'ask_replacement', args, ctxAt(nom, jour, hm));
const repondre = (db, nom, jour, hm, reponse, extra = {}) =>
  outil(db, 'answer_replacement_request', { answer: reponse, ...extra }, ctxAt(nom, jour, hm));
const messages = (db, ...kinds) => lignes(db, `
  SELECT delivery_key AS cle, kind, audience, member_id AS membre, delivery_day AS jour, not_before AS depuis, status, state_ref AS etat, body
  FROM ob_delivery WHERE obligation = 'replacement' ${kinds.length ? `AND kind IN (${kinds.map((k) => `'${k}'`).join(', ')})` : ''}
  ORDER BY delivery_key`);
const corps = (db, kind, membre) => messages(db, kind).filter((m) => m.membre === membre).map((m) => m.body);
// Le transport a envoyé tout ce qui était prévu à cet instant.
const partir = (db, jour, hm) => db.prepare(`
  UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE obligation = 'replacement' AND status = 'planned'
`).run(new Date(AT(jour, hm)).toISOString());
const passage = (db, jour, hm) => avancerRemplacements(db, { regles, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const entretien = (db, jour, hm) => entretenir(db, { regles, jour, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const demande = (db) => lignes(db, 'SELECT * FROM rp_demandes ORDER BY id').at(-1);
const titulaire = (db, jour, tache = 'aspirateur') => db.prepare(`
  SELECT m.name AS nom FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.tache = ? AND t.jour = ? AND t.etat != 'annulé'
`).get(tache, jour)?.nom;
const faits = (db, tache, membre, jours) => jours.forEach((jour, rang) => db.prepare(`
  INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
  VALUES (?, ?, 'quotidien', ?, ?, ?, 'fait', 'moteur')
`).run(`q:essai:${tache}:${membre}:${rang}`, tache, jour, IDENTIFIANT[membre], IDENTIFIANT[membre]));

const DIMANCHE = '2027-01-10';

// Générateur reproductible (le même que celui des autres simulations, recopié pour ne pas importer un fichier de tests).
function graine(seed) {
  let a = seed >>> 0;

  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================
// Fonctions pures
// ============================================================

test('choisir : le moins de tours de la tâche, puis l ordre des membres', () => {
  const ordre = ['Alex', 'Bruno', 'Chris'];

  assert.equal(choisir({ oui: [], comptes: {}, ordre }), null);
  assert.equal(choisir({ oui: ['Chris'], comptes: { Chris: 9 }, ordre }), 'Chris');
  assert.equal(choisir({ oui: ['Bruno', 'Chris'], comptes: { Bruno: 2, Chris: 1 }, ordre }), 'Chris');
  assert.equal(choisir({ oui: ['Chris', 'Bruno'], comptes: { Bruno: 1, Chris: 1 }, ordre }), 'Bruno');
  assert.equal(choisir({ oui: ['Chris', 'Bruno'], comptes: {}, ordre }), 'Bruno');
});

test('destinataires : les autres présents ce jour-là, dans l ordre, jamais le demandeur', () => {
  const absences = [{ membre: 'Bruno', debut: '2027-01-10', fin: '2027-01-12' }];

  assert.deepEqual(destinataires({ membres: ['Alex', 'Bruno', 'Chris'], demandeur: 'Alex', jour: DIMANCHE }), ['Bruno', 'Chris']);
  assert.deepEqual(destinataires({ membres: ['Alex', 'Bruno', 'Chris'], absences, demandeur: 'Alex', jour: DIMANCHE }), ['Chris']);
  assert.deepEqual(destinataires({ membres: ['Alex', 'Bruno', 'Chris'], absences, demandeur: 'Alex', jour: '2027-01-13' }), ['Bruno', 'Chris']);
});

test('dernier jour accepté : le jour du tour, ou la fin de la marge de l aspirateur, sans lire de valeur en dur', () => {
  assert.equal(dernierJourAccepte({ regles, tache: 'volets', jour: DIMANCHE }), DIMANCHE);
  assert.equal(dernierJourAccepte({ regles, tache: 'textiles', jour: '2027-01-09' }), '2027-01-09');
  // Marge d'un jour : le tour du dimanche reste possible le lundi.
  assert.equal(dernierJourAccepte({ regles, tache: 'aspirateur', jour: DIMANCHE }), '2027-01-11');
  // Un jour de silence saute la marge.
  assert.equal(dernierJourAccepte({ regles, tache: 'aspirateur', jour: '2027-01-01', silence: ['2026-12-31', '2027-01-01'] }), '2027-01-02');
});

test('étape suivante : attendre, accepter, groupe, personne', () => {
  const base = { destinataires: ['Bruno', 'Chris'], jour: DIMANCHE, dernierJour: '2027-01-11', maintenant: 1_000_000, delaiMs: 3_600_000 };
  const ouvert = { etat: ETAT_DEMANDE.OUVERT, partieLe: 1_000_000 - 60_000 };

  assert.deepEqual(prochaineEtape({ ...base, demande: ouvert }), { action: 'attendre' });
  assert.deepEqual(prochaineEtape({ ...base, demande: ouvert, reponses: { Bruno: 'oui' } }), { action: 'attendre' });
  assert.deepEqual(prochaineEtape({ ...base, demande: ouvert, reponses: { Bruno: 'oui', Chris: 'non' } }), { action: 'accepter', oui: ['Bruno'] });
  // Délai passé : sans « oui », la question va au groupe, à ceux qui n'ont pas dit non.
  assert.deepEqual(
    prochaineEtape({ ...base, demande: { ...ouvert, partieLe: 1_000_000 - 3_600_000 }, reponses: { Bruno: 'non' } }),
    { action: 'groupe', candidats: ['Chris'] }
  );
  assert.deepEqual(prochaineEtape({ ...base, demande: ouvert, reponses: { Bruno: 'non', Chris: 'non' } }), { action: 'personne', motif: 'tous_refus' });
  // Un message jamais parti compte comme une absence de réponse.
  assert.deepEqual(prochaineEtape({ ...base, demande: ouvert, reponses: { Bruno: 'non' }, mortes: ['Chris'] }), { action: 'groupe', candidats: ['Chris'] });
  // Délai passé après le dernier jour accepté : personne.
  assert.deepEqual(
    prochaineEtape({ ...base, jour: '2027-01-12', demande: { ...ouvert, partieLe: -4_000_000 } }),
    { action: 'personne', motif: 'delai' }
  );
  // Groupe : un « oui » décide au premier passage, sinon on attend la fin du dernier jour.
  const groupeEtat = { etat: ETAT_DEMANDE.GROUPE, partieLe: 0 };

  assert.deepEqual(prochaineEtape({ ...base, demande: groupeEtat }), { action: 'attendre' });
  assert.deepEqual(prochaineEtape({ ...base, demande: groupeEtat, reponses: { Chris: 'oui' } }), { action: 'accepter', oui: ['Chris'] });
  assert.deepEqual(prochaineEtape({ ...base, jour: '2027-01-12', demande: groupeEtat }), { action: 'personne', motif: 'delai' });
});

// ============================================================
// Fonction éteinte : rien ne change
// ============================================================

test('fonction éteinte ou sans ligne : aucun outil, aucun message, aucune écriture', () => {
  for (const [fonctions, eteintes] of [[['declarations'], []], [[], []], [['declarations'], ['remplacants']]]) {
    const db = monde({ fonctions, eteintes });
    // Même base avec la fonction allumée : les outils sont les mêmes, plus les trois de la recherche.
    const sans = { remplacantsAllumes: monde({ fonctions: [...fonctions, 'remplacants'] }) };

    tourAspirateur(db, 'Alex', DIMANCHE);
    assert.equal(remplacantsActifs(db, DIMANCHE), false);
    assert.equal(obligationFeatures(db).remplacants, undefined);
    assert.deepEqual(
      obligationToolDeclarations(obligationFeatures(db)).map((d) => d.name),
      obligationToolDeclarations(obligationFeatures(sans.remplacantsAllumes)).map((d) => d.name).filter((nom) => !/replacement/.test(nom))
    );
    assert.equal(
      obligationToolDeclarations(obligationFeatures(db)).filter((d) => /replacement/.test(d.name)).length, 0
    );

    for (const [nom, args] of [['ask_replacement', { task: 'aspirateur' }], ['answer_replacement_request', { answer: 'oui' }], ['cancel_replacement_request', {}]]) {
      assert.deepEqual(outil(db, nom, args, ctxAt('Alex', DIMANCHE, '10:30')), { error: TEXTES_OUTIL.indisponible });
      assert.deepEqual(outil(db, nom, args, groupe('Alex', DIMANCHE, '10:30')), nom === 'answer_replacement_request'
        ? { error: TEXTES_OUTIL.indisponible } : { error: 'Outil non autorisé.' });
    }

    assert.deepEqual(passage(db, DIMANCHE, '10:30'), { actif: false, avancees: [], erreurs: [] });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ob_delivery WHERE obligation = 'replacement'").get().n, 0);
  }
});

test('fonction allumée : les trois outils sont déclarés avec les tâches des règles, jamais le groupe sauf la réponse', () => {
  const db = monde();
  const noms = (features) => obligationToolDeclarations(features).map((d) => d.name).filter((nom) => /replacement/.test(nom));
  const features = obligationFeatures(db);

  assert.deepEqual(features.remplacants, { taches: ['aspirateur', 'volets', 'textiles'] });
  assert.deepEqual(noms(features), ['ask_replacement', 'answer_replacement_request', 'cancel_replacement_request']);
  assert.deepEqual(
    obligationToolDeclarations(features).find((d) => d.name === 'ask_replacement').parameters.properties.task.enum,
    ['aspirateur', 'volets', 'textiles']
  );

  for (const declaration of obligationToolDeclarations(features).filter((d) => /replacement/.test(d.name))) {
    assert.doesNotMatch(declaration.description, /Alex|Bruno|Chris/);
  }
});

// ============================================================
// Parcours de bout en bout
// ============================================================

test('tous répondent vite, un seul oui : le tour passe à celui-là, la dette est créée, les textes sont ceux du plan', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);

  const lance = demander(db, 'Alex', DIMANCHE, '10:30');

  assert.equal(lance.saved, true);
  assert.equal(lance.message, 'C\'est noté, je demande à Bruno et Chris s\'ils peuvent le faire à ta place. Je te dis dès que quelqu\'un accepte.');

  const demandes = messages(db, 'replacement_request');

  assert.deepEqual(demandes.map((m) => [m.membre, m.jour, m.depuis, m.status]), [[2, DIMANCHE, '10:30', 'planned'], [3, DIMANCHE, '10:30', 'planned']]);
  assert.equal(demandes[0].body, 'Alex ne peut pas passer l\'aspirateur aujourd\'hui, dimanche 10 janvier. Peux-tu le faire à sa place ? Réponds-moi oui ou non.');
  assert.equal(demande(db).etat, 'ouvert');
  partir(db, DIMANCHE, '10:31');

  assert.equal(repondre(db, 'Bruno', DIMANCHE, '10:40', 'oui').message, TEXTES_OUTIL.reponseOui);
  assert.equal(demande(db).etat, 'ouvert');
  assert.equal(titulaire(db, DIMANCHE), 'Alex');

  assert.equal(repondre(db, 'Chris', DIMANCHE, '10:50', 'non').message, TEXTES_OUTIL.reponseNon);
  assert.equal(demande(db).etat, 'accepté');
  assert.equal(titulaire(db, DIMANCHE), 'Bruno');
  assert.deepEqual(
    lignes(db, 'SELECT tache, remplace_id, remplacant_id, annulee_le, soldee_par_tour_id FROM tr_dettes'),
    [{ tache: 'aspirateur', remplace_id: 1, remplacant_id: 2, annulee_le: null, soldee_par_tour_id: null }]
  );
  assert.equal(demande(db).choisi_id, 2);
  assert.ok(demande(db).dette_id);
  assert.deepEqual(corps(db, 'replacement_result', 2), ['C\'est noté, tu passes l\'aspirateur à la place d\'Alex aujourd\'hui, dimanche 10 janvier. Merci !']);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Bruno passe l\'aspirateur à ta place aujourd\'hui. Tu prendras son prochain tour d\'aspirateur.']);
  assert.deepEqual(corps(db, 'replacement_result', 3), []);
  assert.deepEqual(corps(db, 'replacement_closed', 3), []);

  for (const message of messages(db)) aucunDeuxPoints(message.body);

  // Le journal garde la trace du changement, jamais d'une raison.
  assert.deepEqual(lignes(db, "SELECT action FROM tr_evenements WHERE cle LIKE 'rp:%'"), [{ action: 'échangé' }]);
});

test('deux oui : le moins de tours de la tâche, puis l ordre des membres', () => {
  const parComptes = monde();

  tourAspirateur(parComptes, 'Alex', DIMANCHE);
  faits(parComptes, 'aspirateur', 'Bruno', ['2026-12-30', '2027-01-02']);
  faits(parComptes, 'aspirateur', 'Chris', ['2027-01-03']);
  demander(parComptes, 'Alex', DIMANCHE, '10:30');
  partir(parComptes, DIMANCHE, '10:31');
  repondre(parComptes, 'Bruno', DIMANCHE, '10:40', 'oui');
  repondre(parComptes, 'Chris', DIMANCHE, '10:45', 'oui');

  assert.equal(titulaire(parComptes, DIMANCHE), 'Chris');
  assert.deepEqual(corps(parComptes, 'replacement_result', 2), [
    'Merci d\'avoir proposé ton aide. Finalement c\'est Chris qui passe l\'aspirateur, désolé pour le dérangement.'
  ]);

  const parOrdre = monde();

  tourAspirateur(parOrdre, 'Alex', DIMANCHE);
  demander(parOrdre, 'Alex', DIMANCHE, '10:30');
  partir(parOrdre, DIMANCHE, '10:31');
  repondre(parOrdre, 'Chris', DIMANCHE, '10:40', 'oui');
  repondre(parOrdre, 'Bruno', DIMANCHE, '10:45', 'oui');

  assert.equal(titulaire(parOrdre, DIMANCHE), 'Bruno');
  assert.deepEqual(corps(parOrdre, 'replacement_result', 3), [
    'Merci d\'avoir proposé ton aide. Finalement c\'est Bruno qui passe l\'aspirateur, désolé pour le dérangement.'
  ]);
});

test('délai dépassé : la question passe au groupe, un oui dans le groupe décide, ceux sans réponse sont prévenus', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');

  assert.deepEqual(passage(db, DIMANCHE, '11:30').avancees, []);
  assert.equal(demande(db).etat, 'ouvert');
  assert.equal(demande(db).demande_partie_le, new Date(AT(DIMANCHE, '10:31')).toISOString());

  // Soixante minutes après le premier envoi réel : au groupe, à ceux qui n'ont pas dit non.
  assert.deepEqual(passage(db, DIMANCHE, '11:31').avancees, [{ id: 1, action: 'groupe' }]);
  assert.equal(demande(db).etat, 'demandé au groupe');

  const [question] = messages(db, 'replacement_group');

  assert.deepEqual([question.audience, question.membre, question.jour, question.depuis], ['group', null, DIMANCHE, '11:31']);
  assert.equal(question.body, 'Bruno et Chris, Alex ne peut pas passer l\'aspirateur aujourd\'hui, dimanche 10 janvier. L\'un de vous peut-il le faire à sa place ? Répondez à ce message.');
  partir(db, DIMANCHE, '11:35');

  // Pas de « oui » : le passage suivant n'y change rien.
  assert.deepEqual(passage(db, DIMANCHE, '12:00').avancees, []);

  // Une réponse dans le groupe est refusée tant que la demande n'est pas posée au groupe, acceptée ensuite.
  assert.equal(outil(db, 'answer_replacement_request', { answer: 'oui' }, groupe('Chris', DIMANCHE, '12:10')).saved, true);
  assert.equal(demande(db).etat, 'accepté');
  assert.equal(titulaire(db, DIMANCHE), 'Chris');
  assert.deepEqual(corps(db, 'replacement_closed', 2), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Chris s\'en occupe.']);
  assert.deepEqual(corps(db, 'replacement_result', 3), ['C\'est noté, tu passes l\'aspirateur à la place d\'Alex aujourd\'hui, dimanche 10 janvier. Merci !']);
  assert.deepEqual(messages(db, 'replacement_group').filter((m) => m.cle.endsWith(':fin')).map((m) => m.body), [
    'Chris passe l\'aspirateur à la place d\'Alex aujourd\'hui, merci.'
  ]);

  for (const message of messages(db)) aucunDeuxPoints(message.body);
});

test('un oui reçu en privé après le délai est retenu au premier passage, sans question au groupe', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  repondre(db, 'Bruno', DIMANCHE, '10:40', 'oui');
  assert.equal(demande(db).etat, 'ouvert');

  assert.deepEqual(passage(db, DIMANCHE, '11:32').avancees, [{ id: 1, action: 'accepte' }]);
  assert.equal(titulaire(db, DIMANCHE), 'Bruno');
  assert.deepEqual(messages(db, 'replacement_group'), []);
  // Chris n'avait pas répondu : prévenu, avec le prénom de qui s'en occupe.
  assert.deepEqual(corps(db, 'replacement_closed', 3), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Bruno s\'en occupe.']);
});

test('personne : la tâche reste au demandeur, prévenu, et l aspirateur peut encore se faire le lendemain', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  repondre(db, 'Bruno', DIMANCHE, '10:40', 'non');
  repondre(db, 'Chris', DIMANCHE, '10:50', 'non');

  // Tout le monde a dit non : fin tout de suite, le lendemain reste possible.
  assert.equal(demande(db).etat, 'clos');
  assert.equal(demande(db).motif_fin, 'tous_refus');
  assert.equal(titulaire(db, DIMANCHE), 'Alex');
  assert.deepEqual(corps(db, 'replacement_result', 1), [
    'Personne n\'a pu prendre ton tour d\'aspirateur. Il reste à toi, tu peux encore le passer demain, lundi 11 janvier.'
  ]);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.deepEqual(messages(db, 'replacement_closed'), []);

  // Sans une seule réponse, le groupe est sollicité, puis la fin du dernier jour arrive.
  const attente = monde();

  tourAspirateur(attente, 'Alex', DIMANCHE);
  demander(attente, 'Alex', DIMANCHE, '10:30');
  partir(attente, DIMANCHE, '10:31');
  passage(attente, DIMANCHE, '11:40');
  partir(attente, DIMANCHE, '11:41');
  assert.equal(demande(attente).etat, 'demandé au groupe');
  // Le dernier jour accepté, avant 18 h, la recherche continue sans rien dire de plus.
  assert.deepEqual(passage(attente, '2027-01-11', '17:55').avancees, []);

  // À 18 h le dernier jour : la recherche se termine, le demandeur est prévenu (il peut encore faire son tour), tous les
  // autres aussi. L'attente n'est plus poussée jusqu'au lendemain.
  assert.deepEqual(passage(attente, '2027-01-11', '18:00').avancees, [{ id: 1, action: 'clos' }]);
  entretien(attente, '2027-01-12', '00:05');
  assert.equal(demande(attente).etat, 'clos');
  assert.equal(demande(attente).motif_fin, 'delai');
  assert.deepEqual(corps(attente, 'replacement_result', 1), ['Personne n\'a pu prendre ton tour d\'aspirateur. Il reste à toi.']);
  assert.deepEqual(messages(attente, 'replacement_result').map((m) => [m.jour, m.depuis]), [['2027-01-11', '18:00']]);
  assert.deepEqual(corps(attente, 'replacement_closed', 2), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Alex s\'en occupe.']);
  assert.deepEqual(dettesOuvertes(attente), []);
});

test('demande annulée par celui qui l a faite : tout le monde est prévenu, le tour reste à lui', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  repondre(db, 'Bruno', DIMANCHE, '10:40', 'oui');

  const annulee = outil(db, 'cancel_replacement_request', {}, ctxAt('Alex', DIMANCHE, '10:45'));

  assert.deepEqual([annulee.cancelled, annulee.message], [true, 'C\'est noté, j\'arrête de chercher. Ton tour reste à toi.']);
  assert.equal(demande(db).etat, 'annulé');
  assert.equal(demande(db).motif_fin, 'demandeur');
  assert.equal(titulaire(db, DIMANCHE), 'Alex');
  assert.deepEqual(corps(db, 'replacement_closed', 2), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Alex s\'en occupe.']);
  assert.deepEqual(corps(db, 'replacement_closed', 3), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Alex s\'en occupe.']);
  assert.deepEqual(dettesOuvertes(db), []);

  // Plus rien à arrêter, plus rien à répondre.
  assert.equal(outil(db, 'cancel_replacement_request', {}, ctxAt('Alex', DIMANCHE, '10:46')).refusal, 'aucune_annulable');
  assert.equal(repondre(db, 'Chris', DIMANCHE, '10:47', 'oui').refusal, 'aucune_demande');
});

test('tour déclaré fait entre-temps : la demande tombe, les messages en attente sont écartés, les autres préviennent', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  // Seul le message de Bruno est parti.
  db.prepare("UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE delivery_key LIKE 'ob:replacement:request:%:m2'")
    .run(new Date(AT(DIMANCHE, '10:31')).toISOString());

  marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: DIMANCHE, performer: 'Alex', declarant: 'Alex', cle: 'declare:essai', stamp: AT(DIMANCHE, '11:00')
  });
  assert.deepEqual(passage(db, DIMANCHE, '11:05').avancees, [{ id: 1, action: 'annule' }]);
  assert.equal(demande(db).etat, 'annulé');
  assert.equal(demande(db).motif_fin, 'tour_fait');
  assert.deepEqual(messages(db, 'replacement_request').map((m) => [m.membre, m.status]), [[2, 'sent'], [3, 'skipped']]);
  assert.deepEqual(corps(db, 'replacement_closed', 2), ['Tu peux ignorer ma demande pour l\'aspirateur d\'aujourd\'hui, Alex s\'en occupe.']);
  assert.deepEqual(corps(db, 'replacement_closed', 3), []);
});

test('demande tardive : messages le lendemain si le tour le permet, demande reportée sinon', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '20:49');
  assert.deepEqual(messages(db, 'replacement_request').map((m) => [m.jour, m.depuis]), [[DIMANCHE, '20:49'], [DIMANCHE, '20:49']]);

  // Trop près de la fermeture : l'écart de dix minutes du transport ferait expirer le message, il part le lendemain.
  const presque = monde();

  tourAspirateur(presque, 'Alex', DIMANCHE);
  demander(presque, 'Alex', DIMANCHE, '20:55');
  assert.deepEqual(messages(presque, 'replacement_request').map((m) => [m.jour, m.depuis]), [['2027-01-11', '10:00'], ['2027-01-11', '10:00']]);

  const tard = monde();

  tourAspirateur(tard, 'Alex', DIMANCHE);
  demander(tard, 'Alex', DIMANCHE, '21:30');
  assert.deepEqual(messages(tard, 'replacement_request').map((m) => [m.jour, m.depuis]), [['2027-01-11', '10:00'], ['2027-01-11', '10:00']]);
  // Le message part le lendemain, quand le jour du tour est passé : il dit le dernier jour accepté, jamais le jour passé.
  assert.equal(corps(tard, 'replacement_request', 2)[0], 'Alex ne peut pas passer l\'aspirateur aujourd\'hui, lundi 11 janvier. Peux-tu le faire à sa place ? Réponds-moi oui ou non.');
  assert.equal(demande(tard).etat, 'ouvert');

  // Avant l'ouverture de la fenêtre : à l'ouverture du jour même.
  const matin = monde();

  tourAspirateur(matin, 'Alex', DIMANCHE);
  demander(matin, 'Alex', DIMANCHE, '07:30');
  assert.deepEqual(messages(matin, 'replacement_request').map((m) => [m.jour, m.depuis]), [[DIMANCHE, '10:00'], [DIMANCHE, '10:00']]);

  // Volets du dimanche demandés le soir même : plus de jour pour chercher, la demande est reportée et rien ne part.
  const volets = monde();
  const tour = volets.prepare("INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine) VALUES ('p:volets:2027-01-10', 'volets', 'quotidien', ?, 1, 'prévu', 'moteur')").run(DIMANCHE);

  assert.ok(tour.lastInsertRowid);

  const refuse = outil(volets, 'ask_replacement', { task: 'volets' }, ctxAt('Alex', DIMANCHE, '21:30'));

  assert.deepEqual([refuse.saved, refuse.refusal, refuse.message], [false, 'trop_tard', TEXTES_OUTIL.tropTard]);
  assert.equal(demande(volets).etat, 'reporté');
  assert.equal(demande(volets).motif_fin, 'trop_tard');
  assert.deepEqual(messages(volets), []);
  assert.equal(titulaire(volets, DIMANCHE, 'volets'), 'Alex');
});

test('jour de silence des fêtes : les messages partent le premier jour parlant, jamais un jour de silence', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'silence_fetes'] });

  tourAspirateur(db, 'Alex', '2027-01-01');
  assert.equal(outil(db, 'ask_replacement', { task: 'aspirateur' }, ctxAt('Alex', '2027-01-01', '12:00')).saved, true);
  assert.deepEqual(messages(db, 'replacement_request').map((m) => [m.jour, m.depuis]), [['2027-01-02', '10:00'], ['2027-01-02', '10:00']]);
  // Le jour du tour est passé quand le message part : il dit le dernier jour accepté, jamais le jour passé.
  assert.equal(corps(db, 'replacement_request', 2)[0], 'Alex ne peut pas passer l\'aspirateur aujourd\'hui, samedi 2 janvier. Peux-tu le faire à sa place ? Réponds-moi oui ou non.');
});

// ============================================================
// Refus et cas conflictuels
// ============================================================

test('refus : pas son tour, personne d autre, recherche déjà en cours, tour déjà confié, paramètres invalides, groupe', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);

  // Pas son tour (le tour est à Alex) et tâche sans tour ouvert.
  assert.deepEqual(
    demander(db, 'Bruno', DIMANCHE, '10:30'),
    { saved: false, refusal: 'pas_ton_tour', message: TEXTES_OUTIL.pasTonTour }
  );
  assert.equal(demander(db, 'Alex', DIMANCHE, '10:30', { task: 'textiles' }).refusal, 'pas_ton_tour');

  // Paramètres invalides, tâche hors des règles, outil privé demandé dans le groupe.
  assert.deepEqual(demander(db, 'Alex', DIMANCHE, '10:30', { task: 'poubelles' }), { error: 'Paramètres invalides.' });
  assert.deepEqual(demander(db, 'Alex', DIMANCHE, '10:30', { task: 'aspirateur', day: '2027-02-30' }), { error: 'Paramètres invalides.' });
  assert.deepEqual(demander(db, 'Alex', DIMANCHE, '10:30', { task: 'aspirateur', extra: 1 }), { error: 'Paramètres invalides.' });
  assert.deepEqual(outil(db, 'ask_replacement', { task: 'aspirateur' }, groupe('Alex', DIMANCHE, '10:30')), { error: 'Outil non autorisé.' });
  assert.deepEqual(outil(db, 'answer_replacement_request', { answer: 'peut-être' }, ctxAt('Bruno', DIMANCHE, '10:30')), { error: 'Paramètres invalides.' });

  // Une seule recherche à la fois.
  assert.equal(demander(db, 'Alex', DIMANCHE, '10:30').saved, true);
  assert.equal(demander(db, 'Alex', DIMANCHE, '10:31').refusal, 'deja_en_cours');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 1);

  // Le demandeur n'a pas de réponse à donner ; Bruno répond, et ne peut pas répondre deux fois.
  assert.equal(repondre(db, 'Alex', DIMANCHE, '10:35', 'oui').refusal, 'aucune_demande');
  partir(db, DIMANCHE, '10:31');
  assert.equal(repondre(db, 'Bruno', DIMANCHE, '10:36', 'non').saved, true);
  assert.equal(repondre(db, 'Bruno', DIMANCHE, '10:37', 'oui').refusal, 'aucune_annulable'.replace('aucune_annulable', 'deja_repondu'));
  assert.equal(db.prepare("SELECT reponse FROM rp_reponses WHERE membre_id = 2").get().reponse, 'non');

  // Seul le demandeur arrête la recherche.
  assert.equal(outil(db, 'cancel_replacement_request', {}, ctxAt('Bruno', DIMANCHE, '10:40')).refusal, 'aucune_annulable');
  assert.equal(outil(db, 'cancel_replacement_request', { request_id: 1 }, ctxAt('Bruno', DIMANCHE, '10:40')).refusal, 'pas_le_demandeur');

  // Réponse dans le groupe tant que la question n'y est pas posée.
  assert.equal(outil(db, 'answer_replacement_request', { answer: 'oui' }, groupe('Chris', DIMANCHE, '10:45')).refusal, 'pas_la_bonne_etape');
  assert.equal(demande(db).etat, 'ouvert');

  // Tour déjà confié : celui qui l'a reçu ne cherche pas de remplaçant à son tour.
  repondre(db, 'Chris', DIMANCHE, '10:50', 'oui');
  assert.equal(titulaire(db, DIMANCHE), 'Chris');
  assert.deepEqual(
    demander(db, 'Chris', DIMANCHE, '10:55'),
    { saved: false, refusal: 'deja_confie', message: TEXTES_OUTIL.dejaConfie }
  );
});

test('personne d autre présent ce jour-là : refusé sans rien écrire', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences'] });

  tourAspirateur(db, 'Alex', DIMANCHE);

  for (const [nom, membreId] of [['Bruno', 2], ['Chris', 3]]) {
    declarerAbsence(db, { membreId, debut: DIMANCHE, fin: '2027-01-12', cle: `k${membreId}`, stamp: AT(DIMANCHE, '09:00'), aujourdhui: DIMANCHE, dureeMax: 31 });
    assert.ok(nom);
  }

  assert.deepEqual(
    demander(db, 'Alex', DIMANCHE, '10:30'),
    { saved: false, refusal: 'personne_present', message: TEXTES_OUTIL.personnePresent }
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 0);
  assert.equal(absencesPourCalcul(db).length, 2);

  // Un seul absent : la question n'est posée qu'à l'autre.
  annulerAbsence(db, { membreId: 2, stamp: AT(DIMANCHE, '10:20'), aujourdhui: DIMANCHE });
  assert.equal(demander(db, 'Alex', DIMANCHE, '10:35').saved, true);
  assert.deepEqual(messages(db, 'replacement_request').map((m) => m.membre), [2]);
});

test('plusieurs demandes en attente de la même personne : elle doit préciser laquelle', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  db.prepare("INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine) VALUES ('p:volets:2027-01-10', 'volets', 'quotidien', ?, 3, 'prévu', 'moteur')").run(DIMANCHE);

  assert.equal(demander(db, 'Alex', DIMANCHE, '10:30').saved, true);
  assert.equal(demander(db, 'Chris', DIMANCHE, '10:31', { task: 'volets' }).saved, true);

  const flou = repondre(db, 'Bruno', DIMANCHE, '10:40', 'oui');

  assert.deepEqual([flou.saved, flou.refusal], [false, 'plusieurs_demandes']);
  assert.deepEqual(flou.demandes, [
    { request_id: 1, de: 'Alex', tache: 'aspirateur' },
    { request_id: 2, de: 'Chris', tache: 'volets' }
  ]);
  assert.equal(repondre(db, 'Bruno', DIMANCHE, '10:41', 'oui', { request_id: 2 }).saved, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_reponses').get().n, 1);
  assert.equal(repondre(db, 'Bruno', DIMANCHE, '10:42', 'oui', { request_id: 99 }).refusal, 'aucune_demande');
  assert.equal(repondre(db, 'Alex', DIMANCHE, '10:43', 'oui', { request_id: 1 }).refusal, 'pas_destinataire');
});

// ============================================================
// Volets, dettes, absences
// ============================================================

test('volets : l ancien lecteur calendar_holder désigne le remplaçant, la dette est rendue au prochain tour', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'volets'] });
  const config = loadObligationConfig(OBLIGATIONS_FILE);

  entretien(db, '2027-01-05', '09:50');

  const jour = db.prepare("SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' AND jour >= '2027-01-06' ORDER BY jour LIMIT 1").get();
  const avant = calendarHolder(config, 'shutters', jour.jour, loadOverrides(db));

  assert.equal(avant.replaced, false);

  const demandeur = ['Alex', 'Bruno', 'Chris'][jour.titulaire_id - 1];
  const autres = ['Alex', 'Bruno', 'Chris'].filter((nom) => nom !== demandeur);
  const veille = db.prepare('SELECT date(?, \'-1 day\') AS jour').get(jour.jour).jour;

  assert.equal(outil(db, 'ask_replacement', { task: 'volets', day: jour.jour }, ctxAt(demandeur, veille, '11:00')).saved, true);
  partir(db, veille, '11:01');
  repondre(db, autres[0], veille, '11:10', 'oui');
  repondre(db, autres[1], veille, '11:20', 'non');

  const apres = calendarHolder(config, 'shutters', jour.jour, loadOverrides(db));

  assert.deepEqual([apres.holder, apres.replaced, apres.scheduled], [autres[0], true, avant.holder]);
  assert.equal(demande(db).etat, 'accepté');

  // La dette (volets) est rendue au prochain tour du remplaçant, après le lundi qui suit.
  assert.equal(dettesOuvertes(db).length, 1);
  assert.equal(dettesOuvertes(db)[0].membre, demandeur);
  assert.equal(dettesOuvertes(db)[0].remplacant, autres[0]);
});

// Un jour de volets de la semaine qui suit, avec celui à qui il revient et les deux autres.
function voletsDuLendemain(db) {
  entretien(db, '2027-01-05', '09:50');

  const tour = db.prepare("SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' AND jour >= '2027-01-07' ORDER BY jour LIMIT 1").get();
  const noms = ['Alex', 'Bruno', 'Chris'];
  const demandeur = noms[tour.titulaire_id - 1];

  return {
    jour: tour.jour, demandeur, autres: noms.filter((nom) => nom !== demandeur),
    veille: db.prepare("SELECT date(?, '-1 day') AS jour").get(tour.jour).jour
  };
}

test('absence et remplacement le même jour : le remplaçant garde le tour, l absence ne le reprend pas et le dit', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences', 'volets'] });
  const { jour, demandeur, autres, veille } = voletsDuLendemain(db);

  assert.equal(outil(db, 'ask_replacement', { task: 'volets', day: jour }, ctxAt(demandeur, veille, '11:00')).saved, true);
  partir(db, veille, '11:01');
  repondre(db, autres[0], veille, '11:10', 'oui');
  repondre(db, autres[1], veille, '11:20', 'non');
  assert.equal(titulaire(db, jour, 'volets'), autres[0]);

  // Le remplaçant déclare ensuite une absence qui couvre le jour : le remplacement et sa dette sont annulés, le tour
  // revient à celui qui avait demandé (jamais réattribué en silence), et le message le dit.
  const absence = outil(db, 'declare_absence', { debut: veille, fin: jour }, ctxAt(autres[0], veille, '12:00'));

  assert.equal(absence.saved, true);
  assert.match(absence.message, /retourne à cette personne/);
  aucunDeuxPoints(absence.message);
  entretien(db, veille, '12:05');
  assert.equal(titulaire(db, jour, 'volets'), demandeur);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'absence:%'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_dettes WHERE annulee_le IS NULL").get().n, 0);
});

test('absence déclarée avant : le tour réattribué par l absence peut chercher un remplaçant, l absent n est pas sollicité', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences', 'volets'] });
  const { jour, demandeur, veille } = voletsDuLendemain(db);

  assert.equal(outil(db, 'declare_absence', { debut: veille, fin: jour }, ctxAt(demandeur, veille, '09:00')).saved, true);
  entretien(db, veille, '09:05');

  const nouveau = titulaire(db, jour, 'volets');

  assert.notEqual(nouveau, demandeur);

  const autre = ['Alex', 'Bruno', 'Chris'].find((nom) => nom !== nouveau && nom !== demandeur);

  assert.equal(outil(db, 'ask_replacement', { task: 'volets', day: jour }, ctxAt(nouveau, veille, '10:30')).saved, true);
  assert.deepEqual(messages(db, 'replacement_request').map((m) => m.membre), [IDENTIFIANT[autre]]);

  partir(db, veille, '10:31');
  repondre(db, autre, veille, '10:40', 'oui');
  assert.equal(titulaire(db, jour, 'volets'), autre);
  // Une seule réattribution active : celle de l'absence est révoquée.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").get().n, 1);
  assert.deepEqual(calendarHolder(loadObligationConfig(OBLIGATIONS_FILE), 'shutters', jour, loadOverrides(db)).holder, autre);
});

test('dettes : le remplaçant qui rate voit la dette annulée, celui qui fait le tour la garde, le demandeur qui le fait la perd', () => {
  const parti = (db) => {
    tourAspirateur(db, 'Alex', DIMANCHE);
    demander(db, 'Alex', DIMANCHE, '10:30');
    partir(db, DIMANCHE, '10:31');
    repondre(db, 'Bruno', DIMANCHE, '10:40', 'oui');
    repondre(db, 'Chris', DIMANCHE, '10:41', 'non');

    return db;
  };

  // Le remplaçant ne le fait pas : le tour est raté le 12, la dette tombe (annulée, jamais supprimée).
  const rate = parti(monde());

  assert.equal(dettesOuvertes(rate).length, 1);
  entretien(rate, '2027-01-12', '00:05');
  assert.equal(rate.prepare("SELECT etat FROM tr_tours WHERE jour = ? AND tache = 'aspirateur' AND cle LIKE 'q:%'").get(DIMANCHE).etat, 'raté');
  assert.deepEqual(dettesOuvertes(rate), []);
  assert.ok(rate.prepare('SELECT annulee_le FROM tr_dettes').get().annulee_le);
  assert.equal(rate.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 1);

  // Le remplaçant le fait : il n'y a pas de seconde dette, la première reste due.
  const fait = parti(monde());

  marquerFaitQuotidien(fait, { obligation: 'vacuum_regular', jour: DIMANCHE, performer: 'Bruno', declarant: 'Bruno', cle: 'declare:p', stamp: AT(DIMANCHE, '15:00') });
  assert.equal(fait.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 1);
  assert.equal(dettesOuvertes(fait).length, 1);

  // Le demandeur le fait finalement lui-même : plus rien n'est dû.
  const lui = parti(monde());

  marquerFaitQuotidien(lui, { obligation: 'vacuum_regular', jour: DIMANCHE, performer: 'Alex', declarant: 'Alex', cle: 'declare:e', stamp: AT(DIMANCHE, '15:00') });
  assert.equal(lui.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 1);
  assert.deepEqual(dettesOuvertes(lui), []);

  // Un troisième le fait : la dette du demandeur tombe, celle du remplaçant vers celui qui l'a fait est créée.
  const tiers = parti(monde());

  marquerFaitQuotidien(tiers, { obligation: 'vacuum_regular', jour: DIMANCHE, performer: 'Chris', declarant: 'Chris', cle: 'declare:t', stamp: AT(DIMANCHE, '15:00') });
  assert.deepEqual(dettesOuvertes(tiers).map((d) => [d.membre, d.remplacant]), [['Bruno', 'Chris']]);
});

// ============================================================
// Idempotence et vérification à l'envoi
// ============================================================

test('idempotence : deux passages, un outil rejoué, une seconde réponse ne changent rien', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);

  const ctx = ctxAt('Alex', DIMANCHE, '10:30');
  const premiere = outil(db, 'ask_replacement', { task: 'aspirateur' }, ctx);
  const rejeu = outil(db, 'ask_replacement', { task: 'aspirateur' }, ctx);

  assert.deepEqual(rejeu, premiere);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 1);
  assert.equal(messages(db).length, 2);

  partir(db, DIMANCHE, '10:31');

  const reponse = ctxAt('Bruno', DIMANCHE, '10:40');

  outil(db, 'answer_replacement_request', { answer: 'oui' }, reponse);
  outil(db, 'answer_replacement_request', { answer: 'oui' }, reponse);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_reponses').get().n, 1);

  const instantane = () => JSON.stringify([
    lignes(db, 'SELECT * FROM rp_demandes'), lignes(db, 'SELECT * FROM rp_reponses'),
    lignes(db, 'SELECT delivery_key, status, body FROM ob_delivery ORDER BY delivery_key'),
    lignes(db, "SELECT cle, action FROM tr_evenements WHERE cle LIKE 'rp:%' OR cle LIKE 'annule:%' ORDER BY cle"), lignes(db, 'SELECT * FROM tr_dettes')
  ]);

  passage(db, DIMANCHE, '11:32');
  const apres = instantane();

  assert.equal(demande(db).etat, 'accepté');
  assert.deepEqual(passage(db, DIMANCHE, '11:33'), { actif: true, avancees: [], erreurs: [] });
  entretien(db, DIMANCHE, '11:34');
  entretien(db, DIMANCHE, '11:35');
  assert.equal(instantane(), apres);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 1);
});

test('vérification à l envoi : message écarté si la demande n est plus dans l état où il a été écrit', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');

  const [pour2, pour3] = lignes(db, "SELECT * FROM ob_delivery WHERE kind = 'replacement_request' ORDER BY delivery_key");

  assert.equal(replacementMessageProblem(db, pour2), null);

  // Déjà répondu : le message de la question n'a plus de raison de partir.
  partir(db, DIMANCHE, '10:31');
  repondre(db, 'Bruno', DIMANCHE, '10:40', 'non');
  assert.equal(replacementMessageProblem(db, pour2), 'already_answered');
  assert.equal(replacementMessageProblem(db, { ...pour3, member_id: 1 }), 'invalid_audience');
  assert.equal(replacementMessageProblem(db, { ...pour3, state_ref: 'replacement|99|ouvert' }), 'state_changed');
  assert.equal(replacementMessageProblem(db, { ...pour3, state_ref: 'autre' }), 'state_changed');

  // Le tour est fait : plus de question à envoyer.
  marquerFaitQuotidien(db, { obligation: 'vacuum_regular', jour: DIMANCHE, performer: 'Alex', declarant: 'Alex', cle: 'declare:x', stamp: AT(DIMANCHE, '11:00') });
  assert.equal(replacementMessageProblem(db, pour3), 'state_changed');

  // Demande terminée : le message d'avant n'est plus bon.
  passage(db, DIMANCHE, '11:05');
  assert.equal(replacementMessageProblem(db, pour3), 'state_changed');
  assert.equal(demandesEnCours(db).length, 0);
});

test('tous les textes de la recherche : aucun deux-points, aucun message trop long, jamais de numéro', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  passage(db, DIMANCHE, '11:32');
  repondre(db, 'Bruno', DIMANCHE, '12:00', 'non');

  for (const message of messages(db)) {
    aucunDeuxPoints(message.body);
    assert.ok(message.body.length < 400);
    assert.doesNotMatch(message.body, /\d{6,}/);
  }

  for (const texte of Object.values(TEXTES_OUTIL)) aucunDeuxPoints(texte);
});

// ============================================================
// Outil d'administration et page d'état
// ============================================================

test('outil remplacementsAdmin : essais sur copie, aperçu en lecture seule, retour en simulation puis appliqué', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { executer } = await import('../tools/remplacementsAdmin.js');
  // Sans bascule : les vues temporaires de la bascule empêchent de copier la base. La bascule est posée dans la copie.
  const db = monde({ bascule: false });

  tourAspirateur(db, 'Alex', DIMANCHE);

  const dossier = mkdtempSync(join(tmpdir(), 'hk-rp-'));
  const copie = join(dossier, 'copie.sqlite');

  try {
    db.exec(`VACUUM INTO '${copie}'`);

    const ouverte = new DatabaseSync(copie);

    ouverte.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
    ouverte.close();

    const base = ['--db', copie];
    const essai = (commande, ...reste) => executer([commande, ...base, ...reste]);

    assert.equal(essai('demander', '--par', 'Alex', '--tache', 'aspirateur', '--le', DIMANCHE, '--heure', '10:30').resultat.saved, true);
    assert.equal(essai('partir', '--le', DIMANCHE, '--heure', '10:31').messages_marques_envoyes, 2);
    assert.equal(essai('repondre', '--par', 'Bruno', '--reponse', 'oui', '--le', DIMANCHE, '--heure', '10:40').resultat.saved, true);

    const lecture = essai('apercu');

    assert.equal(lecture.ecrit, false);
    assert.deepEqual(
      [lecture.fonction_allumee, lecture.en_cours, lecture.demandes[0].demandeur, lecture.demandes[0].destinataires, lecture.demandes[0].reponses],
      [true, 1, 'Alex', ['Bruno', 'Chris'], [{ membre: 'Bruno', reponse: 'oui', canal: 'private' }]]
    );
    assert.throws(() => essai('apercu', '--appliquer'), /refusé/);
    assert.throws(() => executer(['partir', ...base, '--le', DIMANCHE, '--appliquer']), /n'existe pas/);
    assert.throws(() => executer(['repondre', ...base, '--par', 'Chris', '--le', DIMANCHE]), /--reponse/);

    // Le délai passe : la recherche avance, le oui décide.
    assert.equal(essai('avancer', '--le', DIMANCHE, '--heure', '11:32').resultat.avancees[0].action, 'accepte');
    assert.equal(essai('apercu').demandes[0].etat, 'accepté');
    assert.equal(essai('apercu').demandes[0].titulaire_du_tour, 'Bruno');

    // Retour de niveau 1 : simulation, rien ne bouge.
    const simulation = essai('retour');

    assert.equal(simulation.simulation, true);
    assert.deepEqual(simulation.tours_rendus.length, 1);
    assert.equal(essai('apercu').demandes[0].titulaire_du_tour, 'Bruno');

    const applique = essai('retour', '--appliquer');

    assert.equal(applique.ecrit, true);
    assert.deepEqual(applique.tours_rendus, [{ tache: 'aspirateur', jour: DIMANCHE }]);
    assert.ok(applique.messages_ecartes >= 1);

    const apres = essai('apercu');

    assert.equal(apres.demandes[0].titulaire_du_tour, 'Alex');
    assert.ok(apres.messages.every((m) => m.statut.startsWith('sent') || m.statut.startsWith('skipped')));
    // Rejouer ne fait plus rien, et rien n'a été supprimé.
    assert.deepEqual(essai('retour', '--appliquer'), { ...applique, messages_ecartes: 0, tours_rendus: [], tours_gardes: [], demandes_annulees: [] });
    const finale = new DatabaseSync(copie);

    assert.equal(finale.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 1);
    assert.equal(finale.prepare("SELECT COUNT(*) AS n FROM ob_delivery WHERE obligation = 'replacement'").get().n >= 2, true);
    finale.close();
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('retour de niveau 1 : une recherche en cours est annulée, un tour déjà rappelé reste à son remplaçant, jamais rien de supprimé', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');

  const avant = {
    demandes: db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n,
    messages: db.prepare('SELECT COUNT(*) AS n FROM ob_delivery').get().n
  };
  const resultat = retourRemplacements(db, { stamp: AT(DIMANCHE, '12:00') });

  assert.deepEqual(resultat, { messages_ecartes: 2, demandes_annulees: [1], tours_rendus: [], tours_gardes: [] });
  assert.equal(demande(db).etat, 'annulé');
  assert.equal(demande(db).motif_fin, 'retour_arriere');
  assert.deepEqual(messages(db).map((m) => m.status), ['skipped', 'skipped']);
  assert.deepEqual([db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, db.prepare('SELECT COUNT(*) AS n FROM ob_delivery').get().n], [avant.demandes, avant.messages]);

  // Tour déjà rappelé : il reste à celui qui l'a accepté.
  const rappele = monde();

  tourAspirateur(rappele, 'Alex', DIMANCHE);
  demander(rappele, 'Alex', DIMANCHE, '10:30');
  partir(rappele, DIMANCHE, '10:31');
  repondre(rappele, 'Bruno', DIMANCHE, '10:40', 'oui');
  repondre(rappele, 'Chris', DIMANCHE, '10:41', 'non');
  // Le rappel de l'aspirateur est parti à Bruno, le remplaçant.
  rappele.prepare(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref,
    body, created_by, status, created_at, updated_at)
    VALUES ('ob:vacuum_regular:nudge:essai', 'vacuum_regular', 'turn_nudge', 'member', 2, ?, '10:00', 'x', 'Texte.', 'scheduler', 'sent', 'x', 'x')`).run(DIMANCHE);
  assert.deepEqual(retourRemplacements(rappele, { stamp: AT(DIMANCHE, '12:00') }).tours_rendus, []);
  assert.equal(titulaire(rappele, DIMANCHE), 'Bruno');
});

test('page d état : la partie remplaçants n apparaît que fonction allumée, prénoms permis, aucun deux-points ajouté', async () => {
  const { statusReport } = await import('../src/systemReport.js');
  const maintenant = new Date(AT(DIMANCHE, '10:45'));
  const rapport = (db) => statusReport(db, { now: maintenant, env: {}, surveillanceFile: '/inexistant' });
  const allumee = monde();
  const eteinte = monde({ fonctions: ['declarations'] });

  for (const db of [allumee, eteinte]) tourAspirateur(db, 'Alex', DIMANCHE);

  demander(allumee, 'Alex', DIMANCHE, '10:30');
  db_ecrit(eteinte);

  const texteAllumee = rapport(allumee);
  const texteEteinte = rapport(eteinte);

  assert.match(texteAllumee, /Recherche pour l'aspirateur d'Alex, ouvert, réponse attendue de Bruno et Chris\./);
  assert.doesNotMatch(texteEteinte, /Recherche/);
  assert.doesNotMatch(rapport(monde()), /Recherches de remplaçant en cours/);
});

function db_ecrit(db) {
  // Une demande écrite à la main sur la base fonction éteinte : la page d'état ne la montre pas.
  db.prepare(`INSERT INTO rp_demandes (foyer_id, cle, tour_id, tache, demandeur_id, origine, destinataires_json, etat, cree_le)
    VALUES (1, 'essai', 1, 'aspirateur', 1, 'membre', '[2,3]', 'ouvert', 'x')`).run();
}

// ============================================================
// Simulation reproductible : trente jours, demandes, réponses, absences et déclarations au hasard
// ============================================================

const NOMBRE_SIM = Number(process.env.HK_SIM_N || 25);
const OBLIGATION_DE = { aspirateur: 'vacuum_regular', volets: 'shutters', textiles: 'laundry' };
const NOMS_SIM = ['Alex', 'Bruno', 'Chris'];

function simulerRemplacements(numero) {
  const hasard = graine(7000 + numero);
  const tirer = (liste) => liste[Math.floor(hasard() * liste.length)];
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences', 'volets', 'aspirateur', 'textiles'] });
  const violations = [];
  const violer = (jour, regle, detail) => violations.push({ scenario: numero, jour, regle, detail });
  const stats = { demandes: 0, acceptees: 0, groupe: 0, closes: 0, annulees: 0, absences: 0, refus: 0 };
  let compteurFaits = 0;
  let jour = '2027-01-05';

  for (let rang = 0; rang < 30; rang += 1, jour = ajouterJours(jour, 1)) {
    const at = (hm) => AT(jour, hm);

    entretien(db, jour, '09:50');

    // Une absence au hasard.
    if (hasard() < 0.1) {
      const membre = tirer(NOMS_SIM);
      const resultat = outil(db, 'declare_absence', { debut: jour, fin: ajouterJours(jour, Math.floor(hasard() * 3)) }, ctxAt(membre, jour, '10:00'));

      if (resultat.saved) stats.absences += 1;
    }

    // Des demandes au hasard.
    for (const membre of NOMS_SIM) {
      if (hasard() < 0.25) {
        const tache = tirer(['aspirateur', 'volets', 'textiles']);
        const resultat = outil(db, 'ask_replacement', { task: tache }, ctxAt(membre, jour, tirer(['10:30', '14:00', '20:50', '21:30'])));

        if (resultat.saved) stats.demandes += 1; else stats.refus += 1;
      }
    }

    partir(db, jour, '10:31');

    // Réponses au hasard, en privé ou dans le groupe.
    for (const ligne of lignes(db, "SELECT id, etat FROM rp_demandes WHERE etat IN ('ouvert', 'demandé au groupe') ORDER BY id")) {
      for (const membre of NOMS_SIM) {
        if (hasard() < 0.3) {
          const dansLeGroupe = ligne.etat === 'demandé au groupe' && hasard() < 0.5;
          const reponse = hasard() < 0.5 ? 'oui' : 'non';
          const resultat = dansLeGroupe
            ? outil(db, 'answer_replacement_request', { answer: reponse, request_id: Number(ligne.id) }, groupe(membre, jour, '12:00'))
            : repondre(db, membre, jour, '12:00', reponse, { request_id: Number(ligne.id) });

          if (!resultat.saved) stats.refus += 1;
        }
      }
    }

    // Des déclarations au hasard.
    for (const tour of lignes(db, "SELECT tache, jour, titulaire_id FROM tr_tours WHERE genre = 'quotidien' AND etat IN ('prévu', 'rappelé') AND jour = ?", jour)) {
      if (hasard() < 0.3 && OBLIGATION_DE[tour.tache]) {
        const faiseur = tirer(NOMS_SIM);

        compteurFaits += 1;
        try {
          marquerFaitQuotidien(db, {
            obligation: OBLIGATION_DE[tour.tache], jour, performer: faiseur, declarant: faiseur, cle: `declare:sim${numero}:${compteurFaits}`, stamp: at('15:00')
          });
        } catch { /* refus attendu */ }
      }
    }

    for (const hm of ['11:35', '15:00', '20:30', '21:05']) {
      avancerRemplacements(db, { regles, maintenant: at(hm), obligationsFile: OBLIGATIONS_FILE });
      partir(db, jour, hm);
    }

    entretien(db, jour, '23:50');

    // Rejouer au même instant ne change rien.
    avancerRemplacements(db, { regles, maintenant: at('23:55'), obligationsFile: OBLIGATIONS_FILE });
    avancerRemplacements(db, { regles, maintenant: at('23:55'), obligationsFile: OBLIGATIONS_FILE });

    const entreDeux = JSON.stringify([lignes(db, 'SELECT * FROM rp_demandes'), lignes(db, 'SELECT delivery_key, status FROM ob_delivery ORDER BY delivery_key'), lignes(db, 'SELECT cle FROM tr_evenements ORDER BY id')]);

    avancerRemplacements(db, { regles, maintenant: at('23:55'), obligationsFile: OBLIGATIONS_FILE });
    if (JSON.stringify([lignes(db, 'SELECT * FROM rp_demandes'), lignes(db, 'SELECT delivery_key, status FROM ob_delivery ORDER BY delivery_key'), lignes(db, 'SELECT cle FROM tr_evenements ORDER BY id')]) !== entreDeux) {
      violer(jour, 'idempotence', 'un passage de plus a changé des lignes');
    }

    // Invariants.
    for (const demande of lignes(db, 'SELECT * FROM rp_demandes ORDER BY id')) {
      const destinatairesIds = JSON.parse(demande.destinataires_json).map(Number);

      if (destinatairesIds.includes(Number(demande.demandeur_id))) violer(jour, 'demandeur_destinataire', demande.id);

      if (demande.choisi_id !== null && !destinatairesIds.includes(Number(demande.choisi_id))) violer(jour, 'choisi_hors_destinataires', demande.id);

      if (demande.etat === 'accepté') {
        const tour = db.prepare('SELECT jour, etat, titulaire_id FROM tr_tours WHERE id = ?').get(demande.tour_id);

        if (['prévu', 'rappelé'].includes(tour.etat) && Number(tour.titulaire_id) !== Number(demande.choisi_id) && !lignes(db, "SELECT 1 FROM tr_evenements WHERE cle LIKE ?", `annule:rp:${demande.id}:%`).length) {
          violer(jour, 'tour_pas_au_choisi', JSON.stringify({
            demande, tour, evenements: lignes(db, 'SELECT id, action, cle, motif FROM tr_evenements WHERE tour_id = ? ORDER BY id', demande.tour_id)
          }));
        }
      }


      if (!['ouvert', 'demandé au groupe'].includes(demande.etat)) {
        const restes = lignes(db, `SELECT delivery_key FROM ob_delivery WHERE obligation = 'replacement' AND status = 'planned'
          AND kind IN ('replacement_request', 'replacement_group') AND delivery_key LIKE ?`, `ob:replacement:%:${demande.id}:%`);

        if (restes.length) violer(jour, 'message_apres_fin', JSON.stringify(restes));
      }
    }

    if (lignes(db, "SELECT tache, COALESCE(tour_id, -cycle_id) AS cible, COUNT(*) AS n FROM rp_demandes WHERE etat IN ('ouvert', 'demandé au groupe') GROUP BY 1, 2 HAVING n > 1").length) {
      violer(jour, 'deux_demandes_ouvertes_sur_un_tour', '');
    }

    for (const ligne of lignes(db, "SELECT tour_id, COUNT(*) AS n FROM tr_evenements e WHERE action = 'échangé' AND cle LIKE 'rp:%' AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle) GROUP BY tour_id HAVING n > 1")) {
      violer(jour, 'deux_remplacements_actifs', JSON.stringify(ligne));
    }

    for (const message of lignes(db, "SELECT delivery_key, body, member_id, delivery_day FROM ob_delivery WHERE obligation = 'replacement'")) {
      if (message.body.includes(':')) violer(jour, 'deux_points', message.delivery_key);
    }

    // Aucun message de demande à un absent ce jour-là, ni de tour ouvert à un absent par remplacement.
    for (const message of lignes(db, "SELECT delivery_key, member_id, delivery_day FROM ob_delivery WHERE obligation = 'replacement' AND kind = 'replacement_request'")) {
      const absent = lignes(db, `SELECT 1 FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
        WHERE a.member_id = ? AND s.annulee_le IS NULL AND a.debut <= ? AND (a.fin IS NULL OR a.fin >= ?) AND NOT EXISTS (SELECT 1 FROM fo_absences_suivi x WHERE x.absence_id = a.id AND x.remplacee_par IS NOT NULL)`,
      message.member_id, message.delivery_day, message.delivery_day);

      if (absent.length && absent.length > 0) {
        // L'absence a pu être déclarée après l'envoi du message : seul un message encore prévu compte.
        const encore = db.prepare("SELECT status FROM ob_delivery WHERE delivery_key = ?").get(message.delivery_key).status;

        if (encore === 'planned') violer(jour, 'message_prevu_a_un_absent', message.delivery_key);
      }
    }
  }

  for (const demande of lignes(db, 'SELECT etat FROM rp_demandes')) {
    if (demande.etat === 'accepté') stats.acceptees += 1;
    if (demande.etat === 'demandé au groupe') stats.groupe += 1;
    if (['clos', 'reporté'].includes(demande.etat)) stats.closes += 1;
    if (demande.etat === 'annulé') stats.annulees += 1;
  }

  stats.groupe += lignes(db, "SELECT 1 FROM ob_delivery WHERE kind = 'replacement_group'").length;

  return { violations, stats };
}

test(`simulation : ${NOMBRE_SIM} scénarios de 30 jours avec demandes, réponses, absences et déclarations au hasard, aucun invariant violé`, () => {
  const violations = [];
  const totaux = { demandes: 0, acceptees: 0, groupe: 0, closes: 0, annulees: 0, absences: 0, refus: 0 };

  for (let numero = 1; numero <= NOMBRE_SIM; numero += 1) {
    const resultat = simulerRemplacements(numero);

    violations.push(...resultat.violations);
    for (const cle of Object.keys(totaux)) totaux[cle] += resultat.stats[cle];
  }

  const parRegle = {};

  for (const v of violations) parRegle[v.regle] = (parRegle[v.regle] ?? 0) + 1;

  assert.deepEqual(violations.slice(0, 5), [], `violations par règle ${JSON.stringify(parRegle)} ; totaux ${JSON.stringify(totaux)}`);

  // La simulation exerce vraiment les cas.
  if (NOMBRE_SIM >= 25) assert.ok(totaux.demandes > 40 && totaux.acceptees > 5 && totaux.closes + totaux.annulees > 5, JSON.stringify(totaux));
  if (process.env.HK_SIM_RAPPORT_RP) console.log(`RAPPORT_RP ${JSON.stringify({ scenarios: NOMBRE_SIM, totaux, violations: violations.length })}`);
});
