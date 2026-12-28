// E04, corrections : un test par point corrigé. Points 1 à 9 de l'epic E04 :
//  1. un remplacement annulé (tour couvert, périmé, échangé) annule aussi sa dette et prévient le remplaçant ;
//  2. tous refusent, même une fois la question posée au groupe : fin tout de suite ; sans réponse : le demandeur est
//     prévenu le dernier jour accepté à 18 heures ;
//  3. un retard d'aspirateur ne se dit jamais comme tel, et le groupe n'est jamais sollicité pour un tour en retard ;
//  4. grand ménage à deux présents : « vous êtes N » ne compte que ceux qui ont un tour, un revenu sans tour passe avant ;
//  5. le remplaçant devient absent : le remplacement et sa dette sont annulés, le tour revient à celui qui avait demandé ;
//  6. une recherche par tour (pas par personne), l'agent demande laquelle quand plusieurs attendent une réponse ;
//  7. « à un prochain grand ménage » ;
//  8. un message trop près de la fermeture de la fenêtre (écart du transport) part le lendemain ;
//  9. la date « jusqu'à quand » n'est plus gardée, les clés ne portent plus l'identifiant de la conversation, l'effacement
//     des données vide ce qui existe.
// Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleErasure, initializeDataErasure } from '../src/dataErasure.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import { avancerRemplacements } from '../src/remplacements.js';
import { ECART_TRANSPORT_MINUTES, HEURE_PREVENIR_DERNIER_JOUR } from '../src/remplacementsConstantes.js';
import { effacerRemplacementsDuMembre } from '../src/remplacementsEffacement.js';
import { quand, quandCourt, quandDe, texteDemandeurAccepte, texteRestante } from '../src/remplacementsTextes.js';
import { RECIPIENT_GAP_MINUTES } from '../src/productionOutboxSender.js';
import { declarerAbsence, annulerAbsence } from '../src/tours/absences.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { entretenir } from '../src/tours/entretien.js';
import { prochaineEtape, ETAT_DEMANDE } from '../src/tours/remplacements.js';
import { annulerFaitQuotidien, annulerRemplacementDuTour, marquerFaitGrandMenage, marquerFaitQuotidien } from '../src/tours/service.js';
import { baseE03, contexte, IDENTIFIANT, lignes, tourAspirateur } from './e03Helpers.js';
import { OBLIGATIONS_FILE } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const { regles } = reglesDepot();
const AT = (jour, hm) => `${jour}T${hm}:00+01:00`;
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));
const DIMANCHE = '2027-01-10';
const JOUR = '2026-12-28';
const FONCTIONS_GM = ['declarations', 'remplacants', 'remplacants_grand_menage', 'absences'];

function monde({ fonctions = ['declarations', 'remplacants'] } = {}) {
  const db = baseE03({ fonctions, bascule: true });

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  return db;
}

const ctxAt = (nom, jour, hm, extra = {}) => contexte(nom, jour, { now: new Date(AT(jour, hm)), obligationsFile: OBLIGATIONS_FILE, ...extra });
const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);
const demander = (db, nom, jour, hm, args = { task: 'aspirateur' }, extra = {}) =>
  outil(db, 'ask_replacement', args, ctxAt(nom, jour, hm, extra));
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
const passage = (db, jour, hm) => avancerRemplacements(db, { regles, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const entretien = (db, jour, hm) => entretenir(db, { regles, jour, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const demandes = (db) => lignes(db, 'SELECT * FROM rp_demandes ORDER BY id');
const titulaire = (db, jour, tache = 'aspirateur') => db.prepare(`
  SELECT m.name AS nom FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.tache = ? AND t.jour = ? AND t.etat != 'annulé'
`).get(tache, jour)?.nom;
const titulaireGM = (db, cle) => db.prepare(`
  SELECT m.name AS nom FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = ?
`).get(cle)?.nom ?? null;
const empreinte = (db) => JSON.stringify({
  tours: lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle'),
  evenements: lignes(db, 'SELECT cle, action FROM tr_evenements ORDER BY id'),
  demandes: lignes(db, 'SELECT id, etat, motif_fin FROM rp_demandes ORDER BY id'),
  messages: lignes(db, 'SELECT delivery_key, status FROM ob_delivery ORDER BY delivery_key'),
  dettes: lignes(db, 'SELECT * FROM tr_dettes ORDER BY id')
});

// Un tour de volets de la semaine qui suit, avec celui à qui il revient et les deux autres.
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

// ============================================================
// Défaut 1 : un remplacement annulé annule sa dette et prévient le remplaçant
// ============================================================

test('défaut 1 : tour couvert par le grand ménage, la dette du remplacement tombe et le remplaçant est prévenu une seule fois', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', JOUR);
  assert.equal(demander(db, 'Alex', JOUR, '10:30').saved, true);
  partir(db, JOUR, '10:31');
  repondre(db, 'Bruno', JOUR, '10:40', 'non');
  repondre(db, 'Chris', JOUR, '10:45', 'oui');
  assert.equal(titulaire(db, JOUR), 'Chris');
  assert.equal(dettesOuvertes(db).length, 1);
  partir(db, JOUR, '10:46');

  // Bruno fait l'aspirateur du grand ménage : il couvre aussi le tour d'entretien ouvert, celui du remplaçant.
  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-27:vacuum_deep', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare',
    cle: 'declare:cleaning:2026-12-27:vacuum_deep', stamp: AT(JOUR, '15:00')
  });

  // Le tour couvert redevient celui de Alex (comme s'il n'avait jamais été confié) puis est fermé comme couvert.
  assert.deepEqual(lignes(db, "SELECT titulaire_id, etat FROM tr_tours WHERE tache = 'aspirateur' AND jour = ? AND origine = 'moteur'", JOUR),
    [{ titulaire_id: 1, etat: 'annulé' }]);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'annule:rp:%'").get().n, 1);

  // La recherche passe à « annulé » (elle reste en base) et Chris apprend qu'il n'a plus rien à faire.
  assert.deepEqual(passage(db, JOUR, '15:05').avancees, [{ id: 1, action: 'remplacement_annule' }]);
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['annulé', 'remplacement_annule']]);
  assert.deepEqual(corps(db, 'replacement_closed', 3), [
    'Tu n\'as plus rien à faire pour l\'aspirateur à la place d\'Alex, ce tour ne te revient plus. Merci d\'avoir proposé ton aide.'
  ]);
  assert.deepEqual(corps(db, 'replacement_closed', 1), []);
  messages(db).forEach((message) => aucunDeuxPoints(message.body));

  // Rejouer : rien de plus.
  const avant = empreinte(db);

  passage(db, JOUR, '15:10');
  passage(db, JOUR, '15:15');
  assert.equal(empreinte(db), avant);
});

test('défaut 1 : la fonction unique est idempotente, rend le tour au demandeur si demandé, et un échange tait le message', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', JOUR);
  demander(db, 'Alex', JOUR, '10:30');
  partir(db, JOUR, '10:31');
  repondre(db, 'Bruno', JOUR, '10:40', 'oui');
  repondre(db, 'Chris', JOUR, '10:45', 'non');

  const tour = db.prepare("SELECT id FROM tr_tours WHERE tache = 'aspirateur'").get().id;
  const premier = annulerRemplacementDuTour(db, { tourId: tour, stamp: AT(JOUR, '12:00'), raison: 'echange' });

  assert.deepEqual([premier.annule, premier.rendu, premier.de, premier.vers], [true, false, 1, 2]);
  assert.deepEqual(dettesOuvertes(db), []);
  // Seconde fois : plus de remplacement actif, rien n'est écrit.
  assert.equal(annulerRemplacementDuTour(db, { tourId: tour, stamp: AT(JOUR, '12:01'), raison: 'echange' }).annule, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'annule:rp:%'").get().n, 1);

  // Un échange ne prévient personne de plus : le remplaçant n'a pas à être dérangé.
  const avant = messages(db).length;

  passage(db, JOUR, '12:05');
  assert.equal(demandes(db)[0].etat, 'annulé');
  assert.equal(messages(db).length, avant);
});

test('défaut 1 : contestation d un passage, la dette du remplacement actif reste, ou revient si le remplacé l avait soldée', () => {
  const cas = (qui) => {
    const db = monde();

    tourAspirateur(db, 'Alex', JOUR);
    demander(db, 'Alex', JOUR, '10:30');
    partir(db, JOUR, '10:31');
    repondre(db, 'Bruno', JOUR, '10:40', 'oui');
    repondre(db, 'Chris', JOUR, '10:45', 'non');
    assert.equal(dettesOuvertes(db).length, 1);

    const fait = marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: JOUR, performer: qui, declarant: qui, cle: `declare:essai:${qui}`, stamp: AT(JOUR, '14:00')
    });

    return { db, fait };
  };

  // Le remplaçant a fait le tour, on conteste : il le doit toujours, sa dette reste.
  const remplacant = cas('Bruno');

  assert.equal(dettesOuvertes(remplacant.db).length, 1);
  annulerFaitQuotidien(remplacant.db, { evenementVue: remplacant.fait.evenementId, memberName: 'Bruno', role: 'declarant', stamp: AT(JOUR, '14:30') });
  assert.equal(dettesOuvertes(remplacant.db).length, 1);
  assert.equal(titulaire(remplacant.db, JOUR), 'Bruno');

  // Le remplacé a fait son tour lui-même (la dette tombe), on conteste : le remplaçant redoit le tour, la dette revient.
  const remplace = cas('Alex');

  assert.deepEqual(dettesOuvertes(remplace.db), []);
  annulerFaitQuotidien(remplace.db, { evenementVue: remplace.fait.evenementId, memberName: 'Alex', role: 'declarant', stamp: AT(JOUR, '14:30') });
  assert.equal(dettesOuvertes(remplace.db).length, 1);
  assert.equal(dettesOuvertes(remplace.db)[0].remplacant, 'Bruno');

  // Rejouer la contestation n'ajoute rien.
  try {
    annulerFaitQuotidien(remplace.db, { evenementVue: remplace.fait.evenementId, memberName: 'Alex', role: 'declarant', stamp: AT(JOUR, '14:31') });
  } catch {
    // Refusé ou accepté, la dette ne doit pas être comptée deux fois.
  }

  assert.equal(dettesOuvertes(remplace.db).length, 1);
});

// ============================================================
// Défaut 2 : tous refusent, ou aucune réponse
// ============================================================

test('défaut 2 : tous ont dit non, même dans l étape du groupe, la recherche se termine tout de suite', () => {
  const base = { destinataires: ['Bruno', 'Chris'], jour: DIMANCHE, dernierJour: '2027-01-11', maintenant: 1_000_000, delaiMs: 3_600_000 };
  const groupeEtat = { etat: ETAT_DEMANDE.GROUPE, partieLe: 0 };

  assert.deepEqual(
    prochaineEtape({ ...base, demande: groupeEtat, reponses: { Bruno: 'non', Chris: 'non' } }),
    { action: 'personne', motif: 'tous_refus' }
  );
  // Un seul non, l'autre n'a pas répondu : on attend encore.
  assert.deepEqual(prochaineEtape({ ...base, demande: groupeEtat, reponses: { Bruno: 'non' } }), { action: 'attendre' });

  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  passage(db, DIMANCHE, '11:40');
  assert.equal(demandes(db)[0].etat, 'demandé au groupe');
  partir(db, DIMANCHE, '11:41');
  repondre(db, 'Bruno', DIMANCHE, '11:50', 'non');
  repondre(db, 'Chris', DIMANCHE, '11:55', 'non');
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['clos', 'tous_refus']]);
  assert.deepEqual(corps(db, 'replacement_result', 1), [
    'Personne n\'a pu prendre ton tour d\'aspirateur. Il reste à toi, tu peux encore le passer demain, lundi 11 janvier.'
  ]);
});

test('défaut 2 : sans réponse, le demandeur est prévenu le dernier jour accepté à 18 heures, pas le lendemain', () => {
  assert.equal(HEURE_PREVENIR_DERNIER_JOUR, '18:00');

  const base = { destinataires: ['Bruno', 'Chris'], dernierJour: '2027-01-11', delaiMs: 3_600_000, heureLimite: '18:00', demande: { etat: ETAT_DEMANDE.GROUPE, partieLe: 0 }, maintenant: 9_999_999_999 };

  assert.deepEqual(prochaineEtape({ ...base, jour: '2027-01-11', heure: '17:59' }), { action: 'attendre' });
  assert.deepEqual(prochaineEtape({ ...base, jour: '2027-01-11', heure: '18:00' }), { action: 'personne', motif: 'delai' });
  assert.deepEqual(prochaineEtape({ ...base, jour: '2027-01-10', heure: '23:00' }), { action: 'attendre' });

  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  demander(db, 'Alex', DIMANCHE, '10:30');
  partir(db, DIMANCHE, '10:31');
  passage(db, DIMANCHE, '11:40');
  partir(db, DIMANCHE, '11:41');
  assert.deepEqual(passage(db, '2027-01-11', '17:30').avancees, []);
  assert.deepEqual(passage(db, '2027-01-11', '18:00').avancees, [{ id: 1, action: 'clos' }]);
  assert.equal(demandes(db)[0].motif_fin, 'delai');
  assert.deepEqual(messages(db, 'replacement_result').map((m) => [m.membre, m.jour, m.depuis]), [[1, '2027-01-11', '18:00']]);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Personne n\'a pu prendre ton tour d\'aspirateur. Il reste à toi.']);

  // Rejouer : rien de plus.
  const avant = empreinte(db);

  passage(db, '2027-01-11', '18:05');
  passage(db, '2027-01-12', '10:00');
  assert.equal(empreinte(db), avant);
});

// ============================================================
// Défaut 3 : un retard ne se dit pas, le groupe n'en entend pas parler
// ============================================================

test('défaut 3 : un tour dont le jour est passé dit aujourd hui ou d ici le dernier jour accepté, jamais le jour passé', () => {
  assert.equal(quand('2027-01-10', '2027-01-11', '2027-01-11'), 'aujourd\'hui, lundi 11 janvier');
  assert.equal(quand('2027-01-10', '2027-01-11', '2027-01-12'), 'd\'ici le mardi 12 janvier');
  assert.equal(quandCourt('2027-01-10', '2027-01-11', '2027-01-11'), 'aujourd\'hui');
  assert.equal(quandCourt('2027-01-10', '2027-01-11', '2027-01-12'), 'd\'ici le mardi 12 janvier');
  assert.equal(quandDe('2027-01-10', '2027-01-11', '2027-01-11'), 'd\'aujourd\'hui');
  assert.equal(quandDe('2027-01-10', '2027-01-11', '2027-01-12'), 'd\'ici le mardi 12 janvier');
  // Un tour qui n'est pas en retard ne change pas, avec ou sans limite.
  assert.equal(quand('2027-01-10', '2027-01-10', '2027-01-11'), 'aujourd\'hui, dimanche 10 janvier');
  assert.equal(quand('2027-01-12', '2027-01-10', '2027-01-12'), 'mardi 12 janvier');
  assert.equal(quand('2027-01-12', '2027-01-10'), 'mardi 12 janvier');

  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);
  assert.equal(demander(db, 'Alex', '2027-01-11', '10:30').saved, true);
  assert.equal(
    corps(db, 'replacement_request', 2)[0],
    'Alex ne peut pas passer l\'aspirateur aujourd\'hui, lundi 11 janvier. Peux-tu le faire à sa place ? Réponds-moi oui ou non.'
  );
  partir(db, '2027-01-11', '10:31');

  // Après le délai, le groupe n'est pas sollicité pour un tour en retard : la recherche se termine.
  assert.deepEqual(passage(db, '2027-01-11', '11:40').avancees, [{ id: 1, action: 'clos' }]);
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['clos', 'tour_en_retard']]);
  assert.deepEqual(messages(db, 'replacement_group'), []);
  assert.deepEqual(corps(db, 'replacement_result', 1), ['Personne n\'a pu prendre ton tour d\'aspirateur. Il reste à toi.']);
  messages(db).forEach((message) => aucunDeuxPoints(message.body));
});

// ============================================================
// Défaut 4 : grand ménage à deux présents, un membre revenu sans tâche
// ============================================================

function mondeRevenu() {
  const db = monde({ fonctions: FONCTIONS_GM });

  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES ('2027-01-10', '2027-01-16', 'annoncé', '2026-12-27T10:00:00+01:00')").run();

  const cycle = db.prepare("SELECT id FROM tr_cycles WHERE dimanche = '2027-01-10'").get().id;

  for (const [tache, membre] of Object.entries({ bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno' })) {
    db.prepare(`
      INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'grand ménage', ?, '2027-01-16', ?, 'prévu', 'moteur')
    `).run(`gm:2027-01-10:${tache}`, tache, cycle, IDENTIFIANT[membre]);
  }

  // Chris était absent toute la semaine au moment de la répartition, puis son absence est annulée avant le dimanche.
  declarerAbsence(db, {
    membreId: 3, debut: '2027-01-10', fin: '2027-01-16', cle: 'essai:chris', stamp: AT('2026-12-28', '09:00'),
    aujourdhui: '2026-12-28', dureeMax: 31
  });
  annulerAbsence(db, { membreId: 3, stamp: AT('2027-01-09', '09:00'), aujourdhui: '2027-01-09' });

  return db;
}

test('défaut 4 : « vous êtes N » ne compte que ceux qui ont un tour, le revenu reçoit un texte sans « en plus »', () => {
  const db = mondeRevenu();

  passage(db, DIMANCHE, '10:00');
  assert.deepEqual(demandes(db).map((d) => d.tache), ['common', 'mop']);
  assert.deepEqual(corps(db, 'replacement_request', 1)[0],
    'Cette fois vous êtes deux pour le grand ménage du dimanche 10 janvier et le salon et les espaces communs n\'ont personne. Peux-tu le prendre en plus de tes tâches ? Réponds-moi oui ou non.');
  assert.deepEqual(corps(db, 'replacement_request', 3)[0],
    'Le grand ménage du dimanche 10 janvier a été réparti entre deux personnes et le salon et les espaces communs n\'ont personne. Peux-tu le prendre ? Réponds-moi oui ou non.');
  assert.ok(!corps(db, 'replacement_request', 3).some((texte) => /en plus/.test(texte)));
  messages(db).forEach((message) => aucunDeuxPoints(message.body));

  // Le texte pur, sans tour, ne dit jamais « en plus ».
  assert.doesNotMatch(texteRestante({ tache: 'mop', dimanche: DIMANCHE, nombre: 2, jourDuMessage: DIMANCHE, sansTour: true }), /en plus/);

  // Alex (qui a deux tours) et Chris (aucun) disent oui : la priorité va à celui qui n'a rien.
  partir(db, DIMANCHE, '10:01');

  const common = demandes(db)[0].id;

  repondre(db, 'Alex', DIMANCHE, '10:10', 'oui', { request_id: common });
  repondre(db, 'Chris', DIMANCHE, '10:11', 'oui', { request_id: common });
  repondre(db, 'Bruno', DIMANCHE, '10:12', 'non', { request_id: common });
  assert.equal(titulaireGM(db, 'gm:2027-01-10:common'), 'Chris');
});

// ============================================================
// Défaut 5 : le remplaçant devient absent
// ============================================================

test('défaut 5 : le remplaçant déclare une absence, la dette est annulée, le tour revient à celui qui avait demandé et il est prévenu', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences', 'volets'] });
  const { jour, demandeur, autres, veille } = voletsDuLendemain(db);

  outil(db, 'ask_replacement', { task: 'volets', day: jour }, ctxAt(demandeur, veille, '11:00'));
  partir(db, veille, '11:01');
  repondre(db, autres[0], veille, '11:10', 'oui');
  repondre(db, autres[1], veille, '11:20', 'non');
  assert.equal(titulaire(db, jour, 'volets'), autres[0]);
  assert.equal(dettesOuvertes(db).length, 1);
  partir(db, veille, '11:30');

  const absence = outil(db, 'declare_absence', { debut: veille, fin: jour }, ctxAt(autres[0], veille, '12:00'));

  assert.equal(absence.saved, true);
  assert.match(absence.message, /retourne à cette personne, je la préviens/);
  aucunDeuxPoints(absence.message);
  assert.equal(titulaire(db, jour, 'volets'), demandeur);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").get().n, 0);

  assert.deepEqual(passage(db, veille, '12:05').avancees, [{ id: 1, action: 'remplacement_annule' }]);
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['annulé', 'remplacement_annule']]);
  assert.equal(corps(db, 'replacement_result', IDENTIFIANT[demandeur]).length, 2);
  assert.match(corps(db, 'replacement_result', IDENTIFIANT[demandeur]).at(-1),
    new RegExp(`^${autres[0]} n'est plus disponible pour faire les volets .* à ta place\\. Le tour reste à toi\\. Si tu veux que je cherche quelqu'un d'autre, dis-le-moi\\.$`));
  assert.deepEqual(corps(db, 'replacement_result', IDENTIFIANT[autres[0]]).length, 1);
  assert.deepEqual(corps(db, 'replacement_result', IDENTIFIANT[autres[1]]), []);
  messages(db).forEach((message) => aucunDeuxPoints(message.body));

  // Rejouer : l'entretien, le passage, rien de plus.
  entretien(db, veille, '12:10');

  const avant = empreinte(db);

  passage(db, veille, '12:15');
  entretien(db, veille, '12:20');
  passage(db, veille, '12:25');
  assert.equal(empreinte(db), avant);
  assert.equal(titulaire(db, jour, 'volets'), demandeur);
});

test('défaut 5 : demandeur et remplaçant absents, c est le mécanisme des absences qui réattribue, pas le remplaçant', () => {
  const db = monde({ fonctions: ['declarations', 'remplacants', 'absences', 'volets'] });
  const { jour, demandeur, autres, veille } = voletsDuLendemain(db);

  outil(db, 'ask_replacement', { task: 'volets', day: jour }, ctxAt(demandeur, veille, '11:00'));
  partir(db, veille, '11:01');
  repondre(db, autres[0], veille, '11:10', 'oui');
  repondre(db, autres[1], veille, '11:20', 'non');
  outil(db, 'declare_absence', { debut: veille, fin: jour }, ctxAt(demandeur, veille, '11:30'));
  outil(db, 'declare_absence', { debut: veille, fin: jour }, ctxAt(autres[0], veille, '12:00'));
  entretien(db, veille, '12:05');

  // Tout le monde sauf un est absent : le tour va au seul présent, la dette du remplacement n'est plus ouverte.
  assert.equal(titulaire(db, jour, 'volets'), autres[1]);
  assert.deepEqual(dettesOuvertes(db).filter((dette) => dette.tache === 'volets' && dette.remplacant === autres[0]), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'annule:rp:%'").get().n, 1);

  passage(db, veille, '12:10');
  // Le demandeur est absent : il n'est pas prévenu d'un retour qui n'a pas eu lieu.
  assert.deepEqual(corps(db, 'replacement_result', IDENTIFIANT[demandeur]).filter((texte) => /n'est plus disponible/.test(texte)), []);
});

test('défaut 5 : grand ménage, le remplaçant absent jusqu à l échéance, le tour revient à celui qui avait demandé', () => {
  const db = monde({ fonctions: FONCTIONS_GM });

  demander(db, 'Alex', JOUR, '11:00', { task: 'bathroom' });
  partir(db, JOUR, '11:01');
  repondre(db, 'Chris', JOUR, '11:05', 'non');
  repondre(db, 'Bruno', JOUR, '11:06', 'oui');
  assert.equal(titulaireGM(db, 'gm:2026-12-27:bathroom'), 'Bruno');
  partir(db, JOUR, '11:10');

  declarerAbsence(db, {
    membreId: 2, debut: JOUR, fin: '2027-01-02', cle: 'essai:bruno', stamp: AT(JOUR, '12:00'), aujourdhui: JOUR, dureeMax: 31
  });
  entretien(db, JOUR, '12:05');

  assert.equal(titulaireGM(db, 'gm:2026-12-27:bathroom'), 'Alex');
  assert.deepEqual(dettesOuvertes(db), []);

  passage(db, JOUR, '12:10');
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['annulé', 'remplacement_annule']]);
  assert.match(corps(db, 'replacement_result', 1).at(-1),
    /^Bruno n'est plus disponible pour faire la salle de bain du grand ménage à ta place\. Elle reste à toi\./);
  messages(db).forEach((message) => aucunDeuxPoints(message.body));

  const avant = empreinte(db);

  entretien(db, JOUR, '12:15');
  passage(db, JOUR, '12:20');
  assert.equal(empreinte(db), avant);
});

// ============================================================
// Défaut 6 : une recherche par tour, laquelle quand plusieurs attendent
// ============================================================

test('défaut 6 : une personne peut chercher pour deux tours à la fois, l agent demande laquelle quand la réponse est ambiguë', () => {
  const db = monde({ fonctions: FONCTIONS_GM });

  assert.equal(demander(db, 'Bruno', JOUR, '11:00', { task: 'kitchen' }).saved, true);
  assert.equal(demander(db, 'Bruno', JOUR, '11:01', { task: 'vacuum_deep' }).saved, true);
  // Le même tour ne se cherche qu'une fois.
  assert.equal(demander(db, 'Bruno', JOUR, '11:02', { task: 'kitchen' }).refusal, 'deja_en_cours');
  assert.equal(demandes(db).length, 2);
  partir(db, JOUR, '11:03');

  const ambigu = repondre(db, 'Alex', JOUR, '11:10', 'oui');

  assert.equal(ambigu.saved, false);
  assert.equal(ambigu.refusal, 'plusieurs_demandes');
  assert.match(ambigu.message, /pour quelle tâche/);
  assert.deepEqual(ambigu.demandes.map((d) => [d.de, d.tache]), [['Bruno', 'kitchen'], ['Bruno', 'vacuum_deep']]);

  // Arrêter sans préciser : l'agent demande laquelle.
  const annule = outil(db, 'cancel_replacement_request', {}, ctxAt('Bruno', JOUR, '11:20'));

  assert.equal(annule.cancelled, false);
  assert.equal(annule.refusal, 'plusieurs_demandes');
  assert.deepEqual(annule.demandes.map((d) => d.tache), ['kitchen', 'vacuum_deep']);
  assert.equal(demandes(db).every((d) => d.etat === 'ouvert'), true);

  const cuisine = demandes(db)[0].id;

  assert.equal(repondre(db, 'Alex', JOUR, '11:25', 'oui', { request_id: cuisine }).saved, true);
  assert.equal(outil(db, 'cancel_replacement_request', { request_id: demandes(db)[1].id }, ctxAt('Bruno', JOUR, '11:30')).cancelled, true);
});

// ============================================================
// Défaut 7 : « à un prochain grand ménage »
// ============================================================

test('défaut 7 : la dette du grand ménage se reprend à un prochain grand ménage, jamais « au prochain »', () => {
  const texte = texteDemandeurAccepte({ choisi: 'Bruno', tache: 'bathroom', jourDuTour: '2026-12-31', jourDuMessage: JOUR, origine: 'membre' });

  assert.equal(texte, 'Bruno fait la salle de bain à ta place. Tu la reprendras à un prochain grand ménage.');
  assert.doesNotMatch(texte, /au prochain/);
  aucunDeuxPoints(texte);
});

// ============================================================
// Défaut 8 : écart du transport et fin de fenêtre
// ============================================================

test('défaut 8 : un message écrit trop près de la fermeture part le lendemain à l ouverture', () => {
  // La constante du plan doit rester celle du transport.
  assert.equal(ECART_TRANSPORT_MINUTES, RECIPIENT_GAP_MINUTES);

  for (const [heure, jour, depuis] of [
    ['20:49', DIMANCHE, '20:49'],
    ['20:50', DIMANCHE, '20:50'],
    ['20:51', '2027-01-11', '10:00'],
    ['20:55', '2027-01-11', '10:00']
  ]) {
    const db = monde();

    tourAspirateur(db, 'Alex', DIMANCHE);
    assert.equal(demander(db, 'Alex', DIMANCHE, heure).saved, true, heure);
    assert.deepEqual(messages(db, 'replacement_request').map((m) => [m.jour, m.depuis]), [[jour, depuis], [jour, depuis]], heure);
  }
});

// ============================================================
// Défaut 9 : plus de « jusqu à quand » en base, plus d identifiant de conversation dans les clés
// ============================================================

test('défaut 9 : la date jusqu à quand n est pas gardée et les clés ne portent plus l identifiant de la conversation', () => {
  const db = monde();

  tourAspirateur(db, 'Alex', DIMANCHE);

  const conversation = '33600000001@s.whatsapp.net:ABCDEF123';
  const lance = demander(db, 'Alex', DIMANCHE, '10:30', { task: 'aspirateur', until: '2027-01-14' }, { messageKey: conversation });

  assert.equal(lance.saved, true);
  assert.equal(demandes(db)[0].jusqua, null);
  assert.match(demandes(db)[0].cle, /^rp:[0-9a-f]+$/);
  partir(db, DIMANCHE, '10:31');
  outil(db, 'answer_replacement_request', { answer: 'non' }, ctxAt('Bruno', DIMANCHE, '10:40', { messageKey: '33600000002@s.whatsapp.net:QRS' }));
  assert.equal(outil(db, 'answer_replacement_request', { answer: 'non' }, ctxAt('Chris', DIMANCHE, '10:41', { messageKey: '33600000003@s.whatsapp.net:XYZ' })).saved, true);

  for (const ligne of lignes(db, 'SELECT cle FROM rp_reponses')) {
    assert.match(ligne.cle, /^rr:[0-9a-f]+$/);
  }

  // Le même message rejoué ne recrée pas la recherche.
  const rejeu = demander(db, 'Alex', DIMANCHE, '10:50', { task: 'aspirateur', until: '2027-01-14' }, { messageKey: conversation });

  assert.equal(rejeu.request_id, lance.request_id);
  assert.equal(demandes(db).length, 1);
});

test('défaut 9 : l effacement des données vide la date jusqu à quand et les clés anciennes qui gardent un identifiant', () => {
  const db = monde();

  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  initializeDataErasure(db);

  const insere = db.prepare(`
    INSERT INTO rp_demandes (cle, tour_id, tache, demandeur_id, origine, jusqua, destinataires_json, etat, cree_le)
    VALUES (?, NULL, 'volets', ?, 'membre', ?, '[2,3]', 'clos', '2027-01-01T10:00:00.000Z')
  `);

  insere.run('rp:33600000001@s.whatsapp.net:ABC:123', 1, '2027-01-14');
  insere.run('rp:autre', 2, '2027-01-15');

  // Sans table ni rien à effacer : aucun compte, aucune écriture pour un membre sans recherche.
  assert.equal(effacerRemplacementsDuMembre(db, { membreId: 3 }), 0);

  const avant = lignes(db, 'SELECT id, cle, jusqua FROM rp_demandes WHERE demandeur_id = 2');
  const demande = handleErasure(db, { text: 'efface mes données', memberId: 1, chatKeys: ['33600000001@s.whatsapp.net'], now: new Date('2027-01-02T10:00:00+01:00') });

  assert.equal(demande.erased, false);

  const fait = handleErasure(db, { text: 'oui efface', memberId: 1, chatKeys: ['33600000001@s.whatsapp.net'], now: new Date('2027-01-02T10:01:00+01:00') });

  assert.equal(fait.erased, true);
  assert.equal(fait.counts.remplacements, 1);

  const alex = lignes(db, 'SELECT cle, jusqua FROM rp_demandes WHERE demandeur_id = 1');

  assert.deepEqual(alex, [{ cle: 'efface-rp-1', jusqua: null }]);
  // Les recherches des autres ne sont pas touchées, et rien n'est supprimé.
  assert.deepEqual(lignes(db, 'SELECT id, cle, jusqua FROM rp_demandes WHERE demandeur_id = 2'), avant);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rp_demandes').get().n, 2);

  // Rejouer l'effacement ne change plus rien.
  assert.equal(effacerRemplacementsDuMembre(db, { membreId: 1 }), 0);
});
