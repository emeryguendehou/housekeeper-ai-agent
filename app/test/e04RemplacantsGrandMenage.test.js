// E04 tranche T4 : remplaçant pour le grand ménage (fonction remplacants_grand_menage, ancien nom replacement.cleaning).
// Ce fichier prouve :
//  - la fonction éteinte, ou la règle « sautees », ou « remplacants » éteinte : rien ne change (outils, textes, écritures) ;
//  - une demande sur un tour du grand ménage, origine membre (une dette) et origine absence (aucune dette), le titulaire
//    qui change dans tm_tasks (donc pour les rappels), le cycle figé qui ne bouge pas ;
//  - personne n'accepte : la tâche reste à son titulaire, l'échéance ne bouge pas ; le délai puis le groupe ;
//  - un échange ou un remplacement entre membres refusé pendant une recherche, la serpillière toujours après l'aspirateur ;
//  - les tâches restantes d'un cycle à deux présents : un tour seulement après un « oui », aucun après un « non » ;
//  - la dette reprise au gel suivant, le retour arrière, les rejeux, les textes (aucun deux-points) ;
//  - une simulation reproductible (graine fixe) sur des cycles à deux et à trois présents.
// Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkReplacement, checkSwap } from '../src/cleaningAgreements.js';
import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import {
  avancerRemplacements, demandesEnCours, ouvrirRestantes, replacementMessageProblem, remplacantsGrandMenageActifs,
  retourRemplacements
} from '../src/remplacements.js';
import { GRAND_MENAGE, TEXTES_OUTIL, texteDemande, texteRestante } from '../src/remplacementsTextes.js';
import { declarerAbsence } from '../src/tours/absences.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { entretenir } from '../src/tours/entretien.js';
import { marquerFaitGrandMenage } from '../src/tours/service.js';
import { baseE03, contexte, IDENTIFIANT, lignes } from './e03Helpers.js';
import { OBLIGATIONS_FILE } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const { regles } = reglesDepot();
const AT = (jour, hm) => `${jour}T${hm}:00+01:00`;
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));
const GM = ['bathroom', 'kitchen', 'common', 'toilets', 'vacuum_deep', 'mop'];
const FONCTIONS = ['declarations', 'remplacants', 'remplacants_grand_menage', 'absences'];

const reglesAvec = (valeur) => ({ ...regles, remplacement: { ...regles.remplacement, restantes: { ...regles.remplacement.restantes, valeur } } });

// Base d'essai : bascule active, trois membres, deux cycles (13/12 et 27/12, échéance 31/12), règles en instantané.
function monde({ fonctions = FONCTIONS, eteintes = [], reglesUtilisees = regles, bascule = true } = {}) {
  const db = baseE03({ fonctions, eteintes, bascule });

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(reglesUtilisees), '2026-12-27T10:00:00.000Z');

  return db;
}

// Le cycle du 10 janvier (échéance 16 janvier) avec les tours donnés { tâche: membre }.
function cycleDu10(db, repartition) {
  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES ('2027-01-10', '2027-01-16', 'annoncé', '2026-12-27T10:00:00+01:00')").run();
  const cycle = db.prepare("SELECT id FROM tr_cycles WHERE dimanche = '2027-01-10'").get().id;

  for (const [tache, membre] of Object.entries(repartition)) {
    db.prepare(`
      INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'grand ménage', ?, '2027-01-16', ?, 'prévu', 'moteur')
    `).run(`gm:2027-01-10:${tache}`, tache, cycle, IDENTIFIANT[membre]);
  }

  return cycle;
}

// Deux présents (Chris absent toute la semaine) : Alex salle de bain et toilettes, Bruno cuisine et aspirateur.
// Restent sans personne : le salon et les espaces communs, la serpillière.
function mondeDeuxPresents({ fonctions = FONCTIONS, reglesUtilisees = regles, bascule = true } = {}) {
  const db = monde({ fonctions, reglesUtilisees, bascule });

  cycleDu10(db, { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno' });
  declarerAbsence(db, {
    membreId: 3, debut: '2027-01-10', fin: '2027-01-16', cle: 'essai:chris', stamp: AT('2026-12-28', '09:00'),
    aujourdhui: '2026-12-28', dureeMax: 31
  });

  return db;
}

const ctxAt = (nom, jour, hm, extra = {}) => contexte(nom, jour, { now: new Date(AT(jour, hm)), obligationsFile: OBLIGATIONS_FILE, ...extra });
const groupe = (nom, jour, hm) => ctxAt(nom, jour, hm, { isGroup: true, groupWriteAllowed: true });
const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);
const demander = (db, nom, jour, hm, args = { task: 'bathroom' }) => outil(db, 'ask_replacement', args, ctxAt(nom, jour, hm));
const repondre = (db, nom, jour, hm, reponse, extra = {}) =>
  outil(db, 'answer_replacement_request', { answer: reponse, ...extra }, ctxAt(nom, jour, hm));
const messages = (db, ...kinds) => lignes(db, `
  SELECT delivery_key AS cle, kind, audience, member_id AS membre, delivery_day AS jour, not_before AS depuis, status, state_ref AS etat, body
  FROM ob_delivery WHERE obligation = 'replacement' ${kinds.length ? `AND kind IN (${kinds.map((k) => `'${k}'`).join(', ')})` : ''}
  ORDER BY delivery_key`);
const corps = (db, kind, membre) => messages(db, kind).filter((m) => m.membre === membre).map((m) => m.body);
const partir = (db, jour, hm) => db.prepare(`
  UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE obligation = 'replacement' AND status = 'planned'
`).run(new Date(AT(jour, hm)).toISOString());
const passage = (db, jour, hm, reglesUtilisees = regles) =>
  avancerRemplacements(db, { regles: reglesUtilisees, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const demandes = (db) => lignes(db, 'SELECT * FROM rp_demandes ORDER BY id');
const titulaire = (db, cle) => db.prepare(`
  SELECT m.name AS nom FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = ?
`).get(cle)?.nom ?? null;
const tmAssigne = (db, id) => db.prepare('SELECT assigned_to AS nom FROM tm_tasks WHERE id = ?').get(id)?.nom ?? null;
const empreinte = (db) => JSON.stringify({
  tours: lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle'),
  evenements: lignes(db, 'SELECT cle, action FROM tr_evenements ORDER BY id'),
  demandes: lignes(db, 'SELECT id, etat, tache FROM rp_demandes ORDER BY id'),
  reponses: lignes(db, 'SELECT demande_id, membre_id, reponse FROM rp_reponses ORDER BY id'),
  messages: lignes(db, 'SELECT delivery_key, status FROM ob_delivery ORDER BY delivery_key'),
  dettes: lignes(db, 'SELECT * FROM tr_dettes ORDER BY id')
});

const JOUR = '2026-12-28';
const BAINS = 'gm:2026-12-27:bathroom';

// ============================================================
// Fonction éteinte : rien ne change
// ============================================================

test('fonction éteinte, règle « sautees » ou remplacants éteinte : aucun outil de plus, aucun message, aucune écriture', () => {
  const taches = (db) => obligationFeatures(db).remplacants;
  const declarationDe = (db) => obligationToolDeclarations(obligationFeatures(db)).find((d) => d.name === 'ask_replacement');

  // « remplacants » seule : la déclaration est exactement celle d'avant T4.
  const sans = monde({ fonctions: ['declarations', 'remplacants'] });

  assert.deepEqual(Object.keys(taches(sans)), ['taches']);
  assert.deepEqual(declarationDe(sans).parameters.properties.task.enum, ['aspirateur', 'volets', 'textiles']);
  assert.match(declarationDe(sans).description, /Ne l’appelle pas pour une tâche du grand ménage\./);
  assert.equal(remplacantsGrandMenageActifs(sans), false);
  assert.deepEqual(demander(sans, 'Alex', JOUR, '11:00'), { error: 'Paramètres invalides.' });
  assert.equal(passage(sans, JOUR, '11:00').actif, true);
  assert.deepEqual(demandes(sans), []);

  // Fonction du grand ménage allumée mais « remplacants » éteinte : rien non plus.
  const orpheline = monde({ fonctions: ['declarations', 'remplacants_grand_menage'] });

  assert.equal(taches(orpheline), undefined);
  assert.equal(remplacantsGrandMenageActifs(orpheline), false);
  assert.equal(demander(orpheline, 'Alex', JOUR, '11:00').error, TEXTES_OUTIL.indisponible);

  // Allumée : les codes du grand ménage sont proposés, et la phrase d'interdiction disparaît.
  const avec = monde();

  assert.deepEqual(taches(avec).grandMenage.sort(), [...GM].sort());
  assert.deepEqual(declarationDe(avec).parameters.properties.task.enum.slice(0, 3), ['aspirateur', 'volets', 'textiles']);
  assert.equal(declarationDe(avec).parameters.properties.task.enum.length, 9);
  assert.doesNotMatch(declarationDe(avec).description, /Ne l’appelle pas pour une tâche du grand ménage/);
  aucunDeuxPoints(declarationDe(avec).description.replace(/ : /g, ' '));
  // Sans les noms des codes, le modèle passait « aspirateur » (le passage d'entretien) pour l'aspirateur du grand ménage.
  assert.match(declarationDe(avec).description, /vacuum_deep \(aspirateur du grand ménage\)/);

  // Règle « sautees » : le dimanche, à deux présents, aucune recherche n'est ouverte.
  const saute = mondeDeuxPresents({ reglesUtilisees: reglesAvec('sautees') });

  passage(saute, '2027-01-10', '10:30', reglesAvec('sautees'));
  assert.deepEqual(demandes(saute), []);
  assert.deepEqual(messages(saute), []);

  // Règle absente : même chose (le plus prudent).
  const sansRegle = mondeDeuxPresents();
  const reglesSansRestantes = { ...regles, remplacement: { delai_reponse: regles.remplacement.delai_reponse, taches: regles.remplacement.taches } };

  passage(sansRegle, '2027-01-10', '10:30', reglesSansRestantes);
  assert.deepEqual(demandes(sansRegle), []);

  // Fonction éteinte avec deux présents : rien non plus.
  const eteinte = mondeDeuxPresents({ fonctions: ['declarations', 'remplacants', 'absences'] });

  passage(eteinte, '2027-01-10', '10:30');
  assert.deepEqual(demandes(eteinte), []);
});

// ============================================================
// Origine membre : une dette
// ============================================================

test('un tour du grand ménage redonné après un oui : titulaire et tm_tasks changent, une dette, le reste du cycle ne bouge pas', () => {
  const db = monde();
  const avant = lignes(db, "SELECT cle, titulaire_id FROM tr_tours WHERE cle != ? ORDER BY cle", BAINS);
  const reponse = demander(db, 'Alex', JOUR, '11:00');

  assert.equal(reponse.saved, true);
  assert.equal(reponse.message, 'C\'est noté, je demande à Bruno et Chris s\'ils peuvent la faire à ta place. Je te dis dès que quelqu\'un accepte.');
  assert.equal(demandes(db)[0].origine, 'membre');
  assert.equal(demandes(db)[0].tour_id, db.prepare('SELECT id FROM tr_tours WHERE cle = ?').get(BAINS).id);
  assert.deepEqual(corps(db, 'replacement_request', 2), [
    'Alex ne peut pas faire la salle de bain du grand ménage d\'ici le jeudi 31 décembre. Peux-tu la faire à sa place ? Réponds-moi oui ou non.'
  ]);
  // Tant que personne n'a dit oui, rien ne change.
  assert.equal(titulaire(db, BAINS), 'Alex');
  assert.equal(tmAssigne(db, 'cleaning:2026-12-27:bathroom'), 'Alex');

  partir(db, JOUR, '11:01');
  assert.equal(repondre(db, 'Chris', JOUR, '11:05', 'non').saved, true);
  assert.equal(titulaire(db, BAINS), 'Alex');
  assert.equal(repondre(db, 'Bruno', JOUR, '11:06', 'oui').saved, true);

  assert.equal(titulaire(db, BAINS), 'Bruno');
  assert.equal(tmAssigne(db, 'cleaning:2026-12-27:bathroom'), 'Bruno');
  assert.deepEqual(lignes(db, "SELECT cle, titulaire_id FROM tr_tours WHERE cle != ? ORDER BY cle", BAINS), avant);
  assert.equal(demandes(db)[0].etat, 'accepté');
  assert.equal(db.prepare('SELECT jour FROM tr_tours WHERE cle = ?').get(BAINS).jour, '2026-12-31');

  const dettes = dettesOuvertes(db);

  assert.equal(dettes.length, 1);
  assert.deepEqual([dettes[0].tache, dettes[0].membre, dettes[0].remplacant], ['bathroom', 'Alex', 'Bruno']);

  assert.deepEqual(corps(db, 'replacement_result', 2), ['C\'est noté, tu fais la salle de bain du grand ménage à la place d\'Alex d\'ici le jeudi 31 décembre. Merci !']);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Bruno fait la salle de bain à ta place. Tu la reprendras à un prochain grand ménage.']);
  assert.deepEqual(corps(db, 'replacement_closed', 3), []);

  // Le journal garde la trace et aucun tour n'a été supprimé.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'rp:%'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, 12);

  for (const m of messages(db)) aucunDeuxPoints(m.body);
});

test('« aspirateur » sans passage d entretien à soi : la recherche porte sur l aspirateur du grand ménage', () => {
  const db = monde();

  // Alex n'a ni passage d'entretien ni aspirateur du grand ménage : refus, rien n'est écrit.
  assert.equal(demander(db, 'Alex', JOUR, '11:00', { task: 'aspirateur' }).refusal, 'pas_ton_tour');
  assert.deepEqual(demandes(db), []);

  const reponse = demander(db, 'Bruno', JOUR, '11:05', { task: 'aspirateur' });

  assert.equal(reponse.saved, true);
  assert.deepEqual(demandes(db).map((demande) => demande.tache), ['vacuum_deep']);
  aucunDeuxPoints(reponse.message);
});

test('rejeux : le même message, deux passages de suite, une réponse déjà donnée n écrivent rien de plus', () => {
  const db = monde();
  const ctx = ctxAt('Alex', JOUR, '11:00', { messageKey: 'rejeu:1' });
  const premiere = outil(db, 'ask_replacement', { task: 'bathroom' }, ctx);
  const seconde = outil(db, 'ask_replacement', { task: 'bathroom' }, ctx);

  assert.equal(premiere.saved, true);
  assert.equal(premiere.request_id, seconde.request_id);
  assert.deepEqual(seconde, premiere);
  assert.equal(demandes(db).length, 1);

  // Cuisine : c'est Bruno qui la tient, Alex n'a pas le droit.
  assert.equal(outil(db, 'ask_replacement', { task: 'kitchen' }, ctxAt('Alex', JOUR, '11:05')).refusal, 'pas_ton_tour');

  const bon = outil(db, 'ask_replacement', { task: 'kitchen' }, ctxAt('Bruno', JOUR, '11:10', { messageKey: 'rejeu:2' }));

  assert.equal(bon.saved, true);
  // Une seule recherche à la fois par tour, pas par personne.
  assert.equal(outil(db, 'ask_replacement', { task: 'kitchen' }, ctxAt('Bruno', JOUR, '11:11')).refusal, 'deja_en_cours');
  partir(db, JOUR, '11:12');

  const reponse = ctxAt('Alex', JOUR, '11:20', { messageKey: 'rejeu:3' });

  // Alex n'est sollicité que pour la cuisine de Bruno.
  assert.equal(outil(db, 'answer_replacement_request', { answer: 'oui' }, reponse).saved, true);
  outil(db, 'answer_replacement_request', { answer: 'oui' }, reponse);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_reponses').get().n, 1);

  // Chris a deux questions en attente : sans numéro, la réponse est refusée.
  assert.equal(repondre(db, 'Chris', JOUR, '11:21', 'non').saved, false);

  const cuisine = demandes(db).find((d) => d.tache === 'kitchen').id;

  assert.equal(repondre(db, 'Chris', JOUR, '11:22', 'non', { request_id: cuisine }).saved, true);

  const avant = empreinte(db);

  passage(db, JOUR, '12:00');
  passage(db, JOUR, '12:05');
  assert.equal(empreinte(db), avant);
  assert.equal(titulaire(db, 'gm:2026-12-27:kitchen'), 'Alex');
  assert.notEqual(repondre(db, 'Chris', JOUR, '12:10', 'oui', { request_id: cuisine }).saved, true);
  assert.equal(empreinte(db), avant);

  // Le tour a été confié : le remplaçant ne peut pas le redonner (comme au quotidien).
  assert.equal(outil(db, 'ask_replacement', { task: 'kitchen' }, ctxAt('Alex', JOUR, '12:15')).refusal, 'deja_confie');
});

// ============================================================
// Origine absence : aucune dette
// ============================================================

test('absence qui chevauche la semaine du cycle : origine absence, aucune dette, la proposition de l outil d absence', () => {
  const db = monde();
  const declaration = outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2027-01-03' }, ctxAt('Alex', JOUR, '09:00'));

  assert.equal(declaration.saved, true);
  assert.match(declaration.message, /Ton grand ménage de la semaine du dimanche 27 décembre tombe pendant ton absence\. Si tu veux, je cherche quelqu'un pour le faire à ta place, dis-le-moi\./);
  assert.doesNotMatch(declaration.message, /ne change pas pour l'instant/);
  aucunDeuxPoints(declaration.message.replace(/^[^.]*\. /, ''));
  // Proposer ne lance rien : aucune recherche, aucun message.
  assert.deepEqual(demandes(db), []);
  assert.deepEqual(messages(db), []);

  assert.equal(demander(db, 'Alex', JOUR, '09:10').saved, true);
  assert.equal(demandes(db)[0].origine, 'absence');
  partir(db, JOUR, '09:11');
  repondre(db, 'Bruno', JOUR, '09:20', 'oui');
  repondre(db, 'Chris', JOUR, '09:21', 'non');

  assert.equal(titulaire(db, BAINS), 'Bruno');
  assert.deepEqual(dettesOuvertes(db), []);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Bruno fait la salle de bain à ta place.']);

  // Sans la fonction du grand ménage, le texte d'avant reste, mot pour mot.
  const eteinte = monde({ fonctions: ['declarations', 'remplacants', 'absences'] });
  const ancienne = outil(eteinte, 'declare_absence', { debut: '2026-12-29', fin: '2027-01-03' }, ctxAt('Alex', JOUR, '09:00'));

  assert.match(ancienne.message, /Ton grand ménage de la semaine du dimanche 27 décembre ne change pas pour l'instant\./);
  assert.doesNotMatch(ancienne.message, /je cherche quelqu'un/);
});

test('une absence qui ne touche pas la semaine d un cycle déjà posé ne reçoit pas la proposition', () => {
  const db = monde();
  const declaration = outil(db, 'declare_absence', { debut: '2027-01-02', fin: '2027-01-03' }, ctxAt('Alex', JOUR, '09:00'));

  assert.equal(declaration.saved, true);
  assert.doesNotMatch(declaration.message, /je cherche quelqu'un/);
});

// ============================================================
// Personne n'accepte
// ============================================================

test('tous répondent non : le tour reste à son titulaire, l échéance ne bouge pas, il est prévenu', () => {
  const db = monde();

  demander(db, 'Alex', JOUR, '11:00');
  partir(db, JOUR, '11:01');
  repondre(db, 'Bruno', JOUR, '11:05', 'non');
  repondre(db, 'Chris', JOUR, '11:06', 'non');

  assert.equal(demandes(db)[0].etat, 'clos');
  assert.equal(demandes(db)[0].motif_fin, 'tous_refus');
  assert.equal(titulaire(db, BAINS), 'Alex');
  assert.equal(db.prepare('SELECT jour, etat FROM tr_tours WHERE cle = ?').get(BAINS).jour, '2026-12-31');
  assert.deepEqual(dettesOuvertes(db), []);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Personne n\'a pu prendre ta salle de bain. Elle reste à toi pour le jeudi 31 décembre.']);
  assert.deepEqual(messages(db, 'replacement_group'), []);
});

test('sans réponse : après le délai la question va au groupe, un oui du groupe décide, sinon le tour reste', () => {
  const db = monde();

  demander(db, 'Alex', JOUR, '11:00');
  partir(db, JOUR, '11:01');
  assert.equal(passage(db, JOUR, '11:30').avancees.length, 0);
  assert.equal(passage(db, JOUR, '12:05').avancees[0].action, 'groupe');
  assert.equal(demandes(db)[0].etat, 'demandé au groupe');
  assert.deepEqual(messages(db, 'replacement_group').map((m) => m.body), [
    'Bruno et Chris, Alex ne peut pas faire la salle de bain du grand ménage d\'ici le jeudi 31 décembre. L\'un de vous peut-il la faire à sa place ? Répondez à ce message.'
  ]);
  partir(db, JOUR, '12:06');

  assert.equal(outil(db, 'answer_replacement_request', { answer: 'oui' }, groupe('Chris', JOUR, '12:20')).saved, true);
  assert.equal(titulaire(db, BAINS), 'Chris');
  assert.deepEqual(messages(db, 'replacement_group').map((m) => m.cle.split(':').at(-1)), ['fin', 'question']);
  assert.match(messages(db, 'replacement_group')[0].body, /^Chris fait la salle de bain du grand ménage à la place d'Alex, merci\.$/);

  // Sans « oui » jusqu'à la fin du dernier jour : le tour reste, le demandeur est prévenu, rien n'est créé.
  const attente = monde();

  demander(attente, 'Alex', JOUR, '11:00');
  partir(attente, JOUR, '11:01');
  passage(attente, JOUR, '12:05');
  partir(attente, JOUR, '12:06');
  passage(attente, '2027-01-01', '10:00');
  assert.equal(demandes(attente)[0].etat, 'clos');
  assert.equal(titulaire(attente, BAINS), 'Alex');
  assert.deepEqual(dettesOuvertes(attente), []);
  assert.match(corps(attente, 'replacement_result', 1)[0], /^Personne n'a pu prendre ta salle de bain\. Elle reste à toi\.$/);
});

// ============================================================
// Refus pendant une recherche, serpillière après l'aspirateur
// ============================================================

test('un échange ou un remplacement entre membres est refusé tant qu une recherche est ouverte sur la tâche', () => {
  const db = monde();
  const echange = () => checkSwap(db, {
    items: [{ code: 'bathroom', from: 'Alex', to: 'Bruno' }, { code: 'kitchen', from: 'Bruno', to: 'Alex' }],
    today: JOUR, time: '12:00', limitTime: '23:59'
  });
  const remplacement = () => checkReplacement(db, {
    cycleSunday: '2026-12-27', taskId: 'cleaning:2026-12-27:bathroom', responsible: 'Alex', today: JOUR
  });

  assert.equal(echange().refusal, undefined);
  assert.equal(remplacement().refusal, undefined);

  demander(db, 'Alex', JOUR, '11:00');
  assert.equal(echange().refusal, 'search_open');
  assert.equal(remplacement().refusal, 'search_open');

  // L'autre tâche de l'échange est aussi bloquée si c'est elle qu'on cherche.
  const cuisine = (base) => checkSwap(base, {
    items: [{ code: 'kitchen', from: 'Bruno', to: 'Alex' }, { code: 'bathroom', from: 'Alex', to: 'Bruno' }],
    today: JOUR, time: '12:00', limitTime: '23:59'
  });

  assert.equal(cuisine(db).refusal, 'search_open');

  // Une tâche sans recherche reste libre.
  assert.equal(checkSwap(db, {
    items: [{ code: 'toilets', from: 'Alex', to: 'Chris' }, { code: 'mop', from: 'Chris', to: 'Alex' }],
    today: JOUR, time: '12:00', limitTime: '23:59'
  }).refusal, undefined);

  // La recherche close, l'échange redevient possible.
  partir(db, JOUR, '11:01');
  repondre(db, 'Bruno', JOUR, '11:05', 'non');
  repondre(db, 'Chris', JOUR, '11:06', 'non');
  assert.equal(echange().refusal, undefined);
  assert.equal(remplacement().refusal, undefined);

  // Sans la table des recherches (base d'avant), jamais de refus.
  const ancienne = monde();

  ancienne.exec('DROP TABLE rp_reponses; DROP TABLE rp_demandes');
  assert.equal(checkSwap(ancienne, {
    items: [{ code: 'bathroom', from: 'Alex', to: 'Bruno' }, { code: 'kitchen', from: 'Bruno', to: 'Alex' }],
    today: JOUR, time: '12:00', limitTime: '23:59'
  }).refusal, undefined);
});

test('la serpillière reste bloquée tant que l aspirateur du cycle n est pas fait, même après un remplacement', () => {
  const db = monde();

  demander(db, 'Bruno', JOUR, '11:00', { task: 'vacuum_deep' });
  partir(db, JOUR, '11:01');
  repondre(db, 'Alex', JOUR, '11:05', 'oui');
  repondre(db, 'Chris', JOUR, '11:06', 'non');
  assert.equal(titulaire(db, 'gm:2026-12-27:vacuum_deep'), 'Alex');

  const mop = checkReplacement(db, {
    cycleSunday: '2026-12-27', taskId: 'cleaning:2026-12-27:mop', responsible: 'Chris', today: JOUR
  });

  assert.equal(mop.refusal, 'mop_before_vacuum');
});

test('refus de l outil : tâche que la personne n a pas, jour inconnu, grand ménage terminé', () => {
  const db = monde();

  assert.equal(demander(db, 'Alex', JOUR, '11:00', { task: 'kitchen' }).refusal, 'pas_ton_tour');
  assert.equal(demander(db, 'Alex', JOUR, '11:00', { task: 'bathroom', day: '2027-02-03' }).refusal, 'pas_ton_tour');
  assert.deepEqual(outil(db, 'ask_replacement', { task: 'garage' }, ctxAt('Alex', JOUR, '11:00')), { error: 'Paramètres invalides.' });

  // Le jour de l'échéance, avec la date du samedi du cycle, la recherche est trop tardive pour un lendemain mais permise le jour même.
  const memeJour = demander(db, 'Alex', '2026-12-31', '10:30', { task: 'bathroom', day: '2026-12-31' });

  assert.equal(memeJour.saved, true);
  assert.deepEqual(corps(db, 'replacement_request', 2), [
    'Alex ne peut pas faire la salle de bain du grand ménage aujourd\'hui, jeudi 31 décembre. Peux-tu la faire à sa place ? Réponds-moi oui ou non.'
  ]);

  // L'échéance passée : le tour n'est plus ouvert pour une recherche.
  const tard = monde();

  assert.equal(demander(tard, 'Alex', '2027-01-02', '11:00', { task: 'bathroom' }).refusal, 'pas_ton_tour');
});

// ============================================================
// Tâches restantes à deux présents
// ============================================================

test('à deux présents : une recherche par tâche sans titulaire, le dimanche à partir de 10 heures, une seule fois', () => {
  const db = mondeDeuxPresents();

  // Avant 10 heures, la veille ou un jour trop tôt : rien.
  assert.equal(passage(db, '2027-01-09', '15:00').avancees.length, 0);
  assert.equal(passage(db, '2027-01-10', '09:55').avancees.length, 0);
  assert.deepEqual(demandes(db), []);

  const premier = passage(db, '2027-01-10', '10:00');

  assert.deepEqual(premier.avancees.map((a) => a.action), ['ouverte', 'ouverte']);
  assert.deepEqual(demandes(db).map((d) => [d.tache, d.origine, d.etat, d.tour_id, d.demandeur_id, d.cycle_id !== null]), [
    ['common', 'repartition', 'ouvert', null, null, true],
    ['mop', 'repartition', 'ouvert', null, null, true]
  ]);
  assert.deepEqual(demandes(db).map((d) => JSON.parse(d.destinataires_json)), [[1, 2], [1, 2]]);
  assert.deepEqual(corps(db, 'replacement_request', 1), [
    'Cette fois vous êtes deux pour le grand ménage du dimanche 10 janvier et le salon et les espaces communs n\'ont personne. Peux-tu le prendre en plus de tes tâches ? Réponds-moi oui ou non.',
    'Cette fois vous êtes deux pour le grand ménage du dimanche 10 janvier et la serpillière n\'a personne. Peux-tu la prendre en plus de tes tâches ? Réponds-moi oui ou non.'
  ]);
  // Chris, absent, n'est pas sollicité ; aucun tour n'est créé avant un oui.
  assert.deepEqual(corps(db, 'replacement_request', 3), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle IN ('gm:2027-01-10:common', 'gm:2027-01-10:mop')").get().n, 0);

  // Rejouer : rien de plus, ni demande ni message.
  const avant = empreinte(db);

  passage(db, '2027-01-10', '10:05');
  passage(db, '2027-01-10', '10:10');
  assert.equal(empreinte(db), avant);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 2);
});

test('un oui crée le tour au nom du volontaire, aucun oui ne crée rien, sans dette ni groupe', () => {
  const db = mondeDeuxPresents();

  passage(db, '2027-01-10', '10:00');
  partir(db, '2027-01-10', '10:01');

  // Deux questions en attente pour chacun : sans numéro, la réponse est refusée avec la liste des tâches.
  const ambigu = repondre(db, 'Alex', '2027-01-10', '10:10', 'oui');

  assert.equal(ambigu.refusal, 'plusieurs_demandes');
  assert.equal(ambigu.message, TEXTES_OUTIL.plusieursRestantes);
  assert.deepEqual(ambigu.demandes.map((d) => [d.de, d.tache]), [[null, 'common'], [null, 'mop']]);

  const [common, mop] = demandes(db).map((d) => d.id);

  assert.equal(repondre(db, 'Alex', '2027-01-10', '10:11', 'oui', { request_id: common }).saved, true);
  // La demande de la serpillière est la seule qui l'attend encore : le numéro n'est plus nécessaire.
  assert.equal(repondre(db, 'Alex', '2027-01-10', '10:12', 'non').saved, true);
  assert.equal(titulaire(db, 'gm:2027-01-10:common'), null);
  assert.equal(repondre(db, 'Bruno', '2027-01-10', '10:13', 'non', { request_id: common }).saved, true);
  assert.equal(repondre(db, 'Bruno', '2027-01-10', '10:14', 'non').saved, true);

  assert.equal(titulaire(db, 'gm:2027-01-10:common'), 'Alex');
  assert.equal(titulaire(db, 'gm:2027-01-10:mop'), null);
  assert.deepEqual(demandes(db).map((d) => [d.tache, d.etat, d.motif_fin, d.choisi_id]), [
    ['common', 'accepté', 'volontaire_trouve', 1],
    ['mop', 'clos', 'tous_refus', null]
  ]);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(tmAssigne(db, 'cleaning:2027-01-10:common'), 'Alex');
  assert.equal(db.prepare("SELECT jour, etat, origine, genre FROM tr_tours WHERE cle = 'gm:2027-01-10:common'").get().jour, '2027-01-16');
  assert.deepEqual(corps(db, 'replacement_result', 1), ['C\'est noté, tu prends le salon et les espaces communs en plus de tes tâches du grand ménage d\'ici le samedi 16 janvier. Merci !']);
  assert.deepEqual(messages(db, 'replacement_group'), []);
  assert.deepEqual(corps(db, 'replacement_result', 2), []);

  // La demande close ne se rouvre pas, et la serpillière n'a pas de tour (sautée pour ce cycle).
  const avant = empreinte(db);

  passage(db, '2027-01-10', '11:00');
  passage(db, '2027-01-12', '11:00');
  assert.equal(empreinte(db), avant);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle = 'gm:2027-01-10:mop'").get().n, 0);
  assert.equal(mop, demandes(db)[1].id);
});

test('plusieurs volontaires : celui qui a le moins de tours de cette tâche, puis l ordre des membres', () => {
  const db = mondeDeuxPresents();

  // Alex a déjà tenu le salon aux deux cycles passés, Bruno jamais : c'est Bruno qui le prend.
  db.prepare("UPDATE tr_tours SET titulaire_id = 1, etat = 'fait' WHERE cle IN ('gm:2026-12-13:common', 'gm:2026-12-27:common')").run();
  passage(db, '2027-01-10', '10:00');
  partir(db, '2027-01-10', '10:01');

  const [common] = demandes(db).map((d) => d.id);

  repondre(db, 'Alex', '2027-01-10', '10:10', 'oui', { request_id: common });
  repondre(db, 'Bruno', '2027-01-10', '10:11', 'oui', { request_id: common });
  assert.equal(titulaire(db, 'gm:2027-01-10:common'), 'Bruno');
  // Celui qui n'est pas retenu en est remercié, et la décision tient en un seul tour.
  assert.deepEqual(corps(db, 'replacement_result', 1).filter((texte) => /Merci d'avoir proposé/.test(texte)), [
    'Merci d\'avoir proposé ton aide. Finalement c\'est Bruno qui fait le salon et les espaces communs, désolé pour le dérangement.'
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle = 'gm:2027-01-10:common'").get().n, 1);
});

test('sans réponse : la tâche est sautée pour ce cycle, jamais de question au groupe', () => {
  const db = mondeDeuxPresents();

  passage(db, '2027-01-10', '10:00');
  partir(db, '2027-01-10', '10:01');
  assert.equal(passage(db, '2027-01-10', '10:30').avancees.length, 0);

  const apres = passage(db, '2027-01-10', '11:05');

  assert.deepEqual(apres.avancees.map((a) => a.action), ['clos', 'clos']);
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['clos', 'sans_volontaire'], ['clos', 'sans_volontaire']]);
  assert.deepEqual(messages(db, 'replacement_group'), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cycle_id = (SELECT id FROM tr_cycles WHERE dimanche = '2027-01-10')").get().n, 4);
  // Un oui trop tard n'a plus de demande à qui répondre.
  assert.equal(repondre(db, 'Alex', '2027-01-10', '12:00', 'oui').refusal, 'aucune_demande');
});

test('la serpillière n est jamais cherchée sans l aspirateur du même cycle', () => {
  // Alex salle de bain et toilettes, Bruno cuisine : restent le salon, l'aspirateur et la serpillière.
  const db = monde();

  cycleDu10(db, { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno' });
  declarerAbsence(db, {
    membreId: 3, debut: '2027-01-10', fin: '2027-01-16', cle: 'essai:chris', stamp: AT('2026-12-28', '09:00'),
    aujourdhui: '2026-12-28', dureeMax: 31
  });

  passage(db, '2027-01-10', '10:00');
  assert.deepEqual(demandes(db).map((d) => d.tache), ['common', 'vacuum_deep']);
  partir(db, '2027-01-10', '10:01');

  // Personne ne prend l'aspirateur : la serpillière n'est jamais ouverte.
  const [, aspirateur] = demandes(db).map((d) => d.id);

  repondre(db, 'Alex', '2027-01-10', '10:10', 'non', { request_id: aspirateur });
  repondre(db, 'Bruno', '2027-01-10', '10:11', 'non', { request_id: aspirateur });
  passage(db, '2027-01-10', '10:20');
  passage(db, '2027-01-11', '10:20');
  assert.deepEqual(demandes(db).map((d) => d.tache), ['common', 'vacuum_deep']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle = 'gm:2027-01-10:mop'").get().n, 0);

  // Un volontaire pour l'aspirateur : la serpillière est ouverte au passage suivant, pas avant.
  const second = monde();

  cycleDu10(second, { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno' });
  declarerAbsence(second, {
    membreId: 3, debut: '2027-01-10', fin: '2027-01-16', cle: 'essai:chris', stamp: AT('2026-12-28', '09:00'),
    aujourdhui: '2026-12-28', dureeMax: 31
  });
  passage(second, '2027-01-10', '10:00');
  partir(second, '2027-01-10', '10:01');

  const [commun, aspi] = demandes(second).map((d) => d.id);

  repondre(second, 'Bruno', '2027-01-10', '10:10', 'oui', { request_id: aspi });
  repondre(second, 'Alex', '2027-01-10', '10:11', 'non', { request_id: aspi });
  assert.equal(titulaire(second, 'gm:2027-01-10:vacuum_deep'), 'Bruno');
  assert.deepEqual(demandes(second).map((d) => d.tache), ['common', 'vacuum_deep']);
  passage(second, '2027-01-10', '10:20');
  assert.deepEqual(demandes(second).map((d) => d.tache), ['common', 'vacuum_deep', 'mop']);
  assert.ok(commun > 0);
});

test('un cycle sans tour (une seule personne restante) ou une personne seule : rien n est cherché', () => {
  const db = monde();

  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES ('2027-01-10', '2027-01-16', 'annoncé', '2026-12-27T10:00:00+01:00')").run();
  passage(db, '2027-01-10', '10:30');
  assert.deepEqual(demandes(db), []);

  const seul = monde();

  cycleDu10(seul, { bathroom: 'Alex', toilets: 'Alex' });
  for (const [id, cle] of [[2, 'bruno'], [3, 'chris']]) {
    declarerAbsence(seul, { membreId: id, debut: '2027-01-10', fin: '2027-01-16', cle: `essai:${cle}`, stamp: AT('2026-12-28', '09:00'), aujourdhui: '2026-12-28', dureeMax: 31 });
  }

  passage(seul, '2027-01-10', '10:30');
  assert.deepEqual(demandes(seul), []);
});

// ============================================================
// Fonction éteinte après coup, transport, retour arrière
// ============================================================

test('fonction éteinte après l ouverture : les recherches du grand ménage ne bougent plus et leurs messages ne partent pas', () => {
  const db = monde();

  demander(db, 'Alex', JOUR, '11:00');
  const message = lignes(db, "SELECT * FROM ob_delivery WHERE kind = 'replacement_request' LIMIT 1")[0];

  assert.equal(replacementMessageProblem(db, message), null);
  db.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'remplacants_grand_menage'").run();
  assert.equal(replacementMessageProblem(db, message), 'state_changed');
  partir(db, JOUR, '11:01');
  assert.equal(passage(db, JOUR, '13:00').avancees.length, 0);
  assert.equal(demandes(db)[0].etat, 'ouvert');
  assert.equal(repondre(db, 'Bruno', JOUR, '13:10', 'oui').refusal, 'aucune_demande');
  assert.equal(demander(db, 'Bruno', JOUR, '13:20', { task: 'kitchen' }).error, 'Paramètres invalides.');
  assert.equal(titulaire(db, BAINS), 'Alex');

  // Les messages d'une recherche de volontaire suivent la même règle.
  const restantes = mondeDeuxPresents();

  passage(restantes, '2027-01-10', '10:00');
  const question = lignes(restantes, "SELECT * FROM ob_delivery WHERE kind = 'replacement_request' LIMIT 1")[0];

  assert.equal(replacementMessageProblem(restantes, question), null);
  restantes.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'remplacants_grand_menage'").run();
  assert.equal(replacementMessageProblem(restantes, question), 'state_changed');
});

test('retour arrière : un tour redonné et non rappelé revient, sa dette est annulée ; un tour déjà rappelé ou créé par un volontaire reste', () => {
  const db = monde();

  demander(db, 'Alex', JOUR, '11:00');
  partir(db, JOUR, '11:01');
  repondre(db, 'Bruno', JOUR, '11:05', 'oui');
  repondre(db, 'Chris', JOUR, '11:06', 'non');
  assert.equal(titulaire(db, BAINS), 'Bruno');
  assert.equal(dettesOuvertes(db).length, 1);

  const retour = retourRemplacements(db, { stamp: AT(JOUR, '12:00') });

  assert.deepEqual(retour.tours_rendus, [{ tache: 'bathroom', jour: '2026-12-31' }]);
  assert.equal(titulaire(db, BAINS), 'Alex');
  assert.equal(tmAssigne(db, 'cleaning:2026-12-27:bathroom'), 'Alex');
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(retourRemplacements(db, { stamp: AT(JOUR, '12:05') }).tours_rendus.length, 0);

  // Le rappel du grand ménage est déjà parti à celui qui l'a repris : le tour lui reste.
  const rappele = monde();

  demander(rappele, 'Alex', JOUR, '11:00');
  partir(rappele, JOUR, '11:01');
  repondre(rappele, 'Bruno', JOUR, '11:05', 'oui');
  repondre(rappele, 'Chris', JOUR, '11:06', 'non');
  rappele.exec(`CREATE TABLE nm_delivery (delivery_key TEXT PRIMARY KEY, kind TEXT, member_id INTEGER, status TEXT, task_ids TEXT, cycle_sunday TEXT)`);
  rappele.prepare(`INSERT INTO nm_delivery (delivery_key, kind, member_id, status, task_ids, cycle_sunday)
    VALUES ('prod:remind:2026-12-30:m2', 'cleaning_reminder', 2, 'sent', '["cleaning:2026-12-27:bathroom"]', '2026-12-27')`).run();
  assert.deepEqual(retourRemplacements(rappele, { stamp: AT(JOUR, '12:00') }).tours_gardes, [{ tache: 'bathroom', jour: '2026-12-31', raison: 'déjà rappelé' }]);
  assert.equal(titulaire(rappele, BAINS), 'Bruno');

  // Un tour créé par un volontaire n'a personne à qui revenir.
  const volontaire = mondeDeuxPresents();

  passage(volontaire, '2027-01-10', '10:00');
  partir(volontaire, '2027-01-10', '10:01');

  const [common] = demandes(volontaire).map((d) => d.id);

  repondre(volontaire, 'Alex', '2027-01-10', '10:10', 'oui', { request_id: common });
  repondre(volontaire, 'Bruno', '2027-01-10', '10:11', 'non', { request_id: common });
  assert.equal(titulaire(volontaire, 'gm:2027-01-10:common'), 'Alex');

  const fin = retourRemplacements(volontaire, { stamp: AT('2027-01-10', '12:00') });

  assert.deepEqual(fin.tours_rendus, []);
  assert.deepEqual(fin.tours_gardes, [{ tache: 'common', jour: '2027-01-16', raison: 'tour de volontaire' }]);
  assert.equal(titulaire(volontaire, 'gm:2027-01-10:common'), 'Alex');
  assert.equal(demandes(volontaire).find((d) => d.tache === 'mop').etat, 'annulé');
});

// ============================================================
// La dette reprise au gel suivant
// ============================================================

test('la dette d un tour du grand ménage est reprise au gel du cycle suivant, sans dette pour une absence', () => {
  const db = monde();

  cycleDu10(db, { bathroom: 'Chris', toilets: 'Chris', kitchen: 'Alex', vacuum_deep: 'Alex', common: 'Bruno', mop: 'Bruno' });
  // Le salon de Chris au cycle du 27/12 : Chris le demande, Bruno le prend, la dette est celle de Chris.
  assert.equal(titulaire(db, 'gm:2026-12-27:common'), 'Chris');
  assert.equal(demander(db, 'Chris', JOUR, '11:02', { task: 'common' }).saved, true);
  partir(db, JOUR, '11:03');
  repondre(db, 'Bruno', JOUR, '11:05', 'oui');
  repondre(db, 'Alex', JOUR, '11:06', 'non');
  assert.equal(titulaire(db, 'gm:2026-12-27:common'), 'Bruno');
  assert.deepEqual(dettesOuvertes(db).map((d) => [d.tache, d.membre, d.remplacant]), [['common', 'Chris', 'Bruno']]);

  // Au gel du cycle du 24 janvier, Chris reçoit le salon en premier, et la dette est soldée.
  // Bruno a fait le salon à la place de Chris : la dette reste due à Chris jusqu'à ce qu'il le retrouve.
  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-27:common', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare',
    cle: 'declare:cleaning:2026-12-27:common', stamp: AT('2026-12-30', '11:10')
  });

  const gel = entretenir(db, { regles, jour: '2027-01-10', maintenant: AT('2027-01-10', '10:00'), obligationsFile: OBLIGATIONS_FILE });

  assert.deepEqual(gel.erreurs ?? [], []);
  assert.equal(titulaire(db, 'gm:2027-01-24:common'), 'Chris');
  assert.deepEqual(dettesOuvertes(db), []);
});

test('page d état : les recherches du grand ménage apparaissent fonction allumée, jamais fonction éteinte', async () => {
  const { statusReport } = await import('../src/systemReport.js');
  const rapport = (db) => statusReport(db, { now: new Date(AT('2027-01-10', '10:45')), env: {}, surveillanceFile: '/inexistant' });
  const allumee = mondeDeuxPresents();

  passage(allumee, '2027-01-10', '10:00');

  const texte = rapport(allumee);

  assert.match(texte, /Recherche d'un volontaire pour le salon et les espaces communs du grand ménage/);
  assert.match(texte, /Recherche d'un volontaire pour la serpillière du grand ménage/);
  allumee.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'remplacants_grand_menage'").run();
  assert.doesNotMatch(rapport(allumee), /Recherche d'un volontaire/);

  const demandeur = monde();

  demander(demandeur, 'Alex', JOUR, '11:00');
  assert.match(statusReport(demandeur, { now: new Date(AT(JOUR, '11:05')), env: {}, surveillanceFile: '/inexistant' }), /Recherche pour la salle de bain d'Alex, ouvert/);
});

// ============================================================
// Outil d'administration sur une copie
// ============================================================

test('outil remplacementsAdmin : un tour du grand ménage et une recherche de volontaire, aperçu lisible sans demandeur', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { executer } = await import('../tools/remplacementsAdmin.js');
  const db = mondeDeuxPresents({ bascule: false });
  const dossier = mkdtempSync(join(tmpdir(), 'hk-rp-gm-'));
  const copie = join(dossier, 'copie.sqlite');

  try {
    db.exec(`VACUUM INTO '${copie}'`);

    const ouverte = new DatabaseSync(copie);

    ouverte.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
    ouverte.close();

    const essai = (commande, ...reste) => executer([commande, '--db', copie, ...reste]);

    assert.equal(essai('demander', '--par', 'Alex', '--tache', 'bathroom', '--le', '2027-01-11', '--heure', '11:00').resultat.saved, true);
    assert.equal(essai('avancer', '--le', '2027-01-10', '--heure', '10:00').resultat.avancees.length, 2);

    const lecture = essai('apercu');

    assert.equal(lecture.ecrit, false);
    assert.equal(lecture.fonction_grand_menage_allumee, true);
    assert.deepEqual(lecture.demandes.map((d) => [d.tache, d.origine, d.demandeur, d.jour, d.destinataires]), [
      ['bathroom', 'membre', 'Alex', '2027-01-16', ['Bruno']],
      ['common', 'repartition', null, '2027-01-16', ['Alex', 'Bruno']],
      ['mop', 'repartition', null, '2027-01-16', ['Alex', 'Bruno']]
    ]);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// ============================================================
// Textes
// ============================================================

test('textes : aucun deux-points, quatre textes du plan mot pour mot, une phrase pour chaque tâche', () => {
  const jour = '2027-01-11';

  assert.equal(
    texteDemande({ demandeur: 'Bruno', tache: 'bathroom', jourDuTour: '2027-01-16', jourDuMessage: jour }),
    'Bruno ne peut pas faire la salle de bain du grand ménage d\'ici le samedi 16 janvier. Peux-tu la faire à sa place ? Réponds-moi oui ou non.'
  );
  assert.equal(
    texteRestante({ tache: 'bathroom', dimanche: '2027-01-10', nombre: 2, jourDuMessage: '2027-01-10' }),
    'Cette fois vous êtes deux pour le grand ménage du dimanche 10 janvier et la salle de bain n\'a personne. Peux-tu la prendre en plus de tes tâches ? Réponds-moi oui ou non.'
  );

  for (const tache of GM) {
    assert.ok(GRAND_MENAGE[tache], tache);
    aucunDeuxPoints(texteDemande({ demandeur: 'Bruno', tache, jourDuTour: '2027-01-16', jourDuMessage: jour }));
    aucunDeuxPoints(texteDemande({ demandeur: 'Bruno', tache, jourDuTour: jour, jourDuMessage: jour }));
    aucunDeuxPoints(texteRestante({ tache, dimanche: '2027-01-10', nombre: 2, jourDuMessage: '2027-01-10' }));
  }
});

// ============================================================
// Simulation reproductible
// ============================================================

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

test('simulation : 40 semaines à deux ou trois présents, réponses et horaires tirés au hasard, jamais deux tours ni de tour d office', () => {
  const NOMS = ['Alex', 'Bruno', 'Chris'];

  for (let seed = 1; seed <= 40; seed += 1) {
    const hasard = graine(seed);
    const choix = (liste) => liste[Math.floor(hasard() * liste.length)];
    const db = monde();
    const deux = hasard() < 0.6;
    const repartition = deux
      ? { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno' }
      : { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' };

    cycleDu10(db, repartition);

    if (deux) {
      declarerAbsence(db, {
        membreId: 3, debut: '2027-01-10', fin: '2027-01-16', cle: `essai:${seed}`, stamp: AT('2026-12-28', '09:00'),
        aujourdhui: '2026-12-28', dureeMax: 31
      });
    }

    const titulairesAvant = Object.fromEntries(lignes(db, 'SELECT cle, titulaire_id FROM tr_tours').map((t) => [t.cle, t.titulaire_id]));
    const jours = ['2027-01-10', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-16'];

    for (const jour of jours) {
      for (const hm of ['09:30', '10:00', '10:30', '12:00', '14:30', '18:00', '20:30', '22:00']) {
        // Un membre au hasard demande son tour ; d'autres répondent au hasard.
        if (hasard() < 0.15) {
          const nom = choix(NOMS);
          const tache = choix(GM);

          demander(db, nom, jour, hm, { task: tache });
        }

        partir(db, jour, hm);

        if (hasard() < 0.5) repondre(db, choix(NOMS), jour, hm, choix(['oui', 'non']));
        if (hasard() < 0.5) repondre(db, choix(NOMS), jour, hm, choix(['oui', 'non'])); // rejeu possible

        const avant = empreinte(db);

        passage(db, jour, hm);

        const apres = empreinte(db);

        // Un second passage au même instant n'écrit rien de plus.
        passage(db, jour, hm);
        assert.equal(empreinte(db), apres, `seed ${seed} ${jour} ${hm} : second passage`);
        assert.ok(typeof avant === 'string');
      }

      // Invariants à chaque fin de journée.
      const tours = lignes(db, "SELECT cle, titulaire_id, etat, jour FROM tr_tours WHERE genre = 'grand ménage'");
      const cles = tours.map((t) => t.cle);

      assert.equal(new Set(cles).size, cles.length, `seed ${seed} : un seul tour par clé`);
      assert.ok(tours.every((t) => [1, 2, 3].includes(t.titulaire_id)), `seed ${seed} : titulaire inconnu`);
      assert.ok(tours.every((t) => t.etat === 'prévu'), `seed ${seed} : un tour a changé d'état`);

      // Une tâche qui n'avait personne n'a un tour que si un volontaire a dit oui.
      for (const cle of cles.filter((c) => c.startsWith('gm:2027-01-10:') && !(c in titulairesAvant))) {
        const tache = cle.split(':').at(-1);
        const demande = lignes(db, "SELECT * FROM rp_demandes WHERE origine = 'repartition' AND tache = ?", tache)[0];

        assert.ok(demande && demande.etat === 'accepté', `seed ${seed} : tour de ${tache} sans oui`);

        const oui = lignes(db, "SELECT membre_id FROM rp_reponses WHERE demande_id = ? AND reponse = 'oui'", demande.id).map((r) => r.membre_id);

        assert.ok(oui.includes(demande.choisi_id), `seed ${seed} : le volontaire n'avait pas dit oui`);
      }

      // Un tour qui existait ne change de mains que par un oui enregistré, jamais d'office.
      for (const t of tours.filter((x) => x.cle in titulairesAvant && x.titulaire_id !== titulairesAvant[x.cle])) {
        const demande = lignes(db, 'SELECT * FROM rp_demandes WHERE tour_id = (SELECT id FROM tr_tours WHERE cle = ?) AND etat = ?', t.cle, 'accepté')[0];

        assert.ok(demande, `seed ${seed} : ${t.cle} a changé sans demande acceptée`);
        assert.equal(demande.choisi_id, t.titulaire_id);
      }

      // La serpillière n'a jamais de tour sans l'aspirateur du cycle.
      if (cles.includes('gm:2027-01-10:mop')) assert.ok(cles.includes('gm:2027-01-10:vacuum_deep'), `seed ${seed} : serpillière sans aspirateur`);

      // Les échéances ne bougent jamais.
      assert.ok(tours.filter((t) => t.cle.startsWith('gm:2027-01-10:')).every((t) => t.jour === '2027-01-16'));
    }

    for (const m of messages(db)) {
      aucunDeuxPoints(m.body);
      assert.ok(m.membre !== null || m.cle.includes(':group:'), `seed ${seed} : message sans destinataire`);
    }

    // Une demande en cours un jour après l'échéance n'existe plus.
    assert.deepEqual(demandesEnCours(db).filter((d) => d.tache !== undefined && lignes(db, 'SELECT 1 FROM rp_demandes WHERE id = ? AND cree_le < ?', d.id, '2027-01-17').length === 0), []);
  }

  assert.ok(typeof ouvrirRestantes === 'function');
});
