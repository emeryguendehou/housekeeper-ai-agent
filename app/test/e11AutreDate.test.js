// UJ-4 étape 5 (R5) : personne n'a pu, la personne ne peut toujours pas, on demande à tous une autre date. Fonction
// « remplacants_autre_date ». Base en mémoire, numéros fictifs, horloge simulée, aucun réseau, aucun envoi.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { executeHouseholdTool, obligationFeatures } from '../src/householdTools.js';
import { avancerRemplacements, replacementMessageProblem } from '../src/remplacements.js';
import { remplacementToolDeclarations } from '../src/remplacementsOutils.js';
import { declarerAbsence } from '../src/tours/absences.js';
import { entretenir } from '../src/tours/entretien.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import {
  marquerFaitQuotidien, reattribuerPourRemplacement, remplacementActifDuTour, rendreApresRemplacement
} from '../src/tours/service.js';
import { baseE03, contexte, IDENTIFIANT, lignes } from './e03Helpers.js';
import { OBLIGATIONS_FILE } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const { regles } = reglesDepot();
const AT = (jour, hm) => `${jour}T${hm}:00+01:00`;
const sansDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

function monde({ autreDate = true, pose = '2027-01-10' } = {}) {
  const db = baseE03({ fonctions: ['declarations', 'remplacants', 'absences'] });

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  if (autreDate) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('remplacants_autre_date', 1, 'essai', 'x')").run();
  }

  // Un passage le jeudi 7, le suivant tombe le dimanche 10.
  db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
    VALUES ('q:essai', 'aspirateur', 'quotidien', '2027-01-07', 3, 3, 'fait', 'moteur')
  `).run();
  entretien(db, pose, '08:00');

  return db;
}

const ctxAt = (nom, jour, hm) => contexte(nom, jour, { now: new Date(AT(jour, hm)), obligationsFile: OBLIGATIONS_FILE });
const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);
const demander = (db, nom, jour, hm) => outil(db, 'ask_replacement', { task: 'aspirateur' }, ctxAt(nom, jour, hm));
const repondre = (db, nom, jour, hm, answer, extra = {}) =>
  outil(db, 'answer_replacement_request', { answer, ...extra }, ctxAt(nom, jour, hm));
const entretien = (db, jour, hm = '09:00') => entretenir(db, { regles, jour, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const passage = (db, jour, hm) => avancerRemplacements(db, { regles, maintenant: AT(jour, hm), obligationsFile: OBLIGATIONS_FILE });
const partir = (db, jour, hm) => db.prepare(`
  UPDATE ob_delivery SET status = 'sent', sent_at = ? WHERE obligation = 'replacement' AND status = 'planned'
`).run(new Date(AT(jour, hm)).toISOString());
const corps = (db, motif) => lignes(db, `SELECT member_id AS m, body FROM ob_delivery WHERE obligation = 'replacement' AND delivery_key LIKE ? ORDER BY delivery_key`, motif);
const demandes = (db) => lignes(db, 'SELECT id, cle, etat, motif_fin FROM rp_demandes ORDER BY id');
const aspirateurs = (db) => lignes(db, `
  SELECT jour, titulaire_id AS t, etat FROM tr_tours WHERE tache = 'aspirateur' AND cle != 'q:essai' AND etat != 'annulé' ORDER BY id
`);
const vider = (db) => ['tr_tours', 'tr_evenements', 'tr_dettes', 'rp_demandes', 'ob_delivery']
  .map((table) => JSON.stringify(lignes(db, `SELECT * FROM ${table}`)));

// Alex ne peut pas le 10, personne ne peut ; le 11, toujours pas.
function jusquALaSecondeDemande(db) {
  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-10', t: IDENTIFIANT.Alex, etat: 'prévu' }]);
  assert.equal(demander(db, 'Alex', '2027-01-10', '10:30').saved, true);
  partir(db, '2027-01-10', '10:31');
  repondre(db, 'Bruno', '2027-01-10', '10:40', 'non');
  repondre(db, 'Chris', '2027-01-10', '10:41', 'non');
  assert.deepEqual(demandes(db).map((d) => [d.etat, d.motif_fin]), [['clos', 'tous_refus']]);
  partir(db, '2027-01-10', '10:42');

  return demander(db, 'Alex', '2027-01-11', '10:30');
}

test('déclarations : day n existe que fonction allumée', () => {
  const day = (liste) => liste.find((d) => d.name === 'answer_replacement_request').parameters.properties.day;

  assert.equal(day(remplacementToolDeclarations(['aspirateur'])), undefined);
  assert.ok(day(remplacementToolDeclarations(['aspirateur'], null, true)));
  assert.equal(obligationFeatures(monde({ autreDate: false }), AT('2027-01-10', '10:00').slice(0, 10)).remplacants.autreDate, undefined);
  assert.equal(obligationFeatures(monde(), '2027-01-10').remplacants.autreDate, true);
});

test('fonction éteinte : la seconde demande est une recherche ordinaire, day refusé', () => {
  const db = monde({ autreDate: false });
  const lance = jusquALaSecondeDemande(db);

  assert.match(lance.message, /à ta place/);
  assert.ok(demandes(db)[1].cle.startsWith('rp:'));
  assert.ok(repondre(db, 'Bruno', '2027-01-11', '10:40', 'oui', { day: '2027-01-13' }).error);
});

test('autre date : question à tous, date exigée et bornée, le tour passe au jour donné, le moteur le garde', () => {
  const db = monde();
  const lance = jusquALaSecondeDemande(db);

  assert.equal(lance.message, "C'est noté, je demande à Bruno et Chris s'ils peuvent le faire à une autre date.");
  assert.ok(demandes(db)[1].cle.startsWith('rpd:'));
  assert.equal(corps(db, `ob:replacement:request:${demandes(db)[1].id}:%`)[0].body,
    "Alex ne peut toujours pas passer l'aspirateur. Peux-tu le faire à une autre date ? Réponds-moi oui avec la date, ou non.");
  partir(db, '2027-01-11', '10:31');

  const sansDate = repondre(db, 'Bruno', '2027-01-11', '10:40', 'oui');
  const trop = repondre(db, 'Bruno', '2027-01-11', '10:41', 'oui', { day: '2027-01-25' });

  assert.equal(sansDate.refusal, 'date_requise');
  assert.equal(trop.refusal, 'date_hors_bornes');
  sansDeuxPoints(trop.message);
  console.log(sansDate.message, '|', trop.message);
  declarerAbsence(db, { membreId: 2, debut: '2027-01-12', fin: '2027-01-12', cle: 'a', stamp: AT('2027-01-11', '10:42'), aujourdhui: '2027-01-11' });
  assert.equal(repondre(db, 'Bruno', '2027-01-11', '10:43', 'oui', { day: '2027-01-12' }).refusal, 'absent_ce_jour');
  assert.equal(repondre(db, 'Bruno', '2027-01-11', '10:44', 'oui', { day: '2027-01-13' }).saved, true);
  assert.equal(repondre(db, 'Chris', '2027-01-11', '10:45', 'non').saved, true);

  assert.equal(demandes(db)[1].etat, 'accepté');
  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-13', t: IDENTIFIANT.Bruno, etat: 'prévu' }]);
  assert.deepEqual(dettesOuvertes(db).map((d) => [d.tache, d.membre, d.remplacant]), [['aspirateur', 'Alex', 'Bruno']]);

  const resultats = corps(db, `ob:replacement:result:${demandes(db)[1].id}:%`);

  resultats.forEach((r) => { sansDeuxPoints(r.body); console.log(r.body); });
  assert.match(resultats.find((r) => r.m === 1).body, /^Bruno passera l'aspirateur à ta place mercredi 13 janvier\./);
  assert.match(resultats.find((r) => r.m === 2).body, /mercredi 13 janvier/);
  assert.equal(replacementMessageProblem(db, { state_ref: `replacement|${demandes(db)[1].id}|accepte`, kind: 'replacement_result' }), null);

  // Le moteur garde le tour à sa nouvelle date, jour après jour, sans compter l'ancienne période ratée.
  for (const jour of ['2027-01-11', '2027-01-12', '2027-01-13']) {
    entretien(db, jour, '11:00');
    passage(db, jour, '11:05');

    const avant = vider(db);

    entretien(db, jour, '11:10');
    passage(db, jour, '11:15');
    assert.deepEqual(vider(db), avant, `rejoué le ${jour}`);
    assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-13', t: IDENTIFIANT.Bruno, etat: 'prévu' }], jour);
  }

  marquerFaitQuotidien(db, { obligation: 'vacuum_regular', jour: '2027-01-13', performer: 'Bruno', declarant: 'Bruno', cle: 'f', stamp: AT('2027-01-13', '18:00') });

  for (const jour of ['2027-01-14', '2027-01-15', '2027-01-16']) entretien(db, jour);

  const apres = aspirateurs(db);

  console.log(JSON.stringify(apres));
  assert.equal(apres.filter((t) => t.etat === 'raté').length, 0);
  assert.deepEqual(apres.map((t) => t.jour), ['2027-01-13', '2027-01-16']);
});

test('autre date : non fait à la nouvelle date, raté après la marge de cette date seulement', () => {
  const db = monde();

  jusquALaSecondeDemande(db);
  partir(db, '2027-01-11', '10:31');
  repondre(db, 'Bruno', '2027-01-11', '10:44', 'oui', { day: '2027-01-13' });
  repondre(db, 'Chris', '2027-01-11', '10:45', 'non');

  for (const jour of ['2027-01-12', '2027-01-13', '2027-01-14']) {
    entretien(db, jour);
    assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-13', t: IDENTIFIANT.Bruno, etat: 'prévu' }], jour);
  }

  entretien(db, '2027-01-15');
  entretien(db, '2027-01-15', '09:05');
  assert.deepEqual(aspirateurs(db).map((t) => [t.jour, t.etat]), [['2027-01-13', 'raté'], ['2027-01-15', 'prévu']]);
});

test('autre date : retour arrière, le tour reprend son jour et son titulaire', () => {
  const db = monde();

  jusquALaSecondeDemande(db);
  partir(db, '2027-01-11', '10:31');
  repondre(db, 'Bruno', '2027-01-11', '10:44', 'oui', { day: '2027-01-13' });
  repondre(db, 'Chris', '2027-01-11', '10:45', 'non');

  const tour = db.prepare("SELECT id FROM tr_tours WHERE tache = 'aspirateur' AND jour = '2027-01-13'").get().id;

  assert.equal(remplacementActifDuTour(db, tour).jourAvant, '2027-01-10');
  assert.equal(rendreApresRemplacement(db, { tourId: tour, stamp: AT('2027-01-11', '11:00') }), true);
  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-10', t: IDENTIFIANT.Alex, etat: 'prévu' }]);
  assert.deepEqual(dettesOuvertes(db), []);
});

test('autre date : personne ne donne de date, rien ne va au groupe et la personne est prévenue', () => {
  const db = monde();

  jusquALaSecondeDemande(db);
  partir(db, '2027-01-11', '10:31');
  passage(db, '2027-01-11', '11:45');

  const seconde = demandes(db)[1];

  assert.deepEqual([seconde.etat, seconde.motif_fin], ['clos', 'sans_autre_date']);
  assert.deepEqual(corps(db, `ob:replacement:group:${seconde.id}:%`), []);
  assert.equal(corps(db, `ob:replacement:result:${seconde.id}:%`)[0].body,
    "Personne n'a pu prendre ton tour d'aspirateur à une autre date. Il reste à toi.");
  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-10', t: IDENTIFIANT.Alex, etat: 'prévu' }]);
});

// Bruno doit passer le 13 le tour qu'Alex devait faire le 10, puis se déclare absent le 13 (déclaré le 12).
function remplacantAbsentApresCoup() {
  const db = monde();

  jusquALaSecondeDemande(db);
  partir(db, '2027-01-11', '10:31');
  repondre(db, 'Bruno', '2027-01-11', '10:44', 'oui', { day: '2027-01-13' });
  repondre(db, 'Chris', '2027-01-11', '10:45', 'non');
  partir(db, '2027-01-11', '10:46');

  const tourId = db.prepare("SELECT id FROM tr_tours WHERE tache = 'aspirateur' AND jour = '2027-01-13'").get().id;

  declarerAbsence(db, {
    membreId: 2, debut: '2027-01-13', fin: '2027-01-13', cle: 'abs', stamp: AT('2027-01-12', '09:00'), aujourdhui: '2027-01-12'
  });

  return { db, tourId };
}

test('relecture 4 : jour d origine passé, le tour revient aujourd hui, y reste et la personne est prévenue', () => {
  const { db, tourId } = remplacantAbsentApresCoup();
  const attendu = [{ jour: '2027-01-12', t: IDENTIFIANT.Alex, etat: 'prévu' }];

  entretien(db, '2027-01-12', '09:05');
  assert.deepEqual(aspirateurs(db), attendu, 'premier passage');
  passage(db, '2027-01-12', '10:10');
  entretien(db, '2027-01-12', '10:15');
  passage(db, '2027-01-12', '10:20');
  assert.deepEqual(aspirateurs(db), attendu, 'second passage');
  assert.equal(db.prepare("SELECT id FROM tr_tours WHERE tache = 'aspirateur' AND jour = '2027-01-12' AND etat = 'prévu'").get().id, tourId);

  const prevenu = corps(db, 'ob:replacement:unavailable:%');

  assert.deepEqual(prevenu.map((ligne) => ligne.m), [IDENTIFIANT.Alex]);
  sansDeuxPoints(prevenu[0].body);
  console.log(prevenu[0].body);

  const avant = vider(db);

  entretien(db, '2027-01-12', '11:00');
  passage(db, '2027-01-12', '11:05');
  assert.deepEqual(vider(db), avant, 'rejoué');

  // La marge part du nouveau jour : toujours à faire le 13, raté le 14 seulement.
  entretien(db, '2027-01-13');
  assert.deepEqual(aspirateurs(db), attendu);
  entretien(db, '2027-01-14');
  entretien(db, '2027-01-14', '09:05');
  assert.deepEqual(aspirateurs(db).map((t) => [t.jour, t.etat]), [['2027-01-12', 'raté'], ['2027-01-14', 'prévu']]);
});

test('relecture 4 : un tour revenu et redonné sans changer de jour garde sa période', () => {
  const { db, tourId } = remplacantAbsentApresCoup();

  entretien(db, '2027-01-12', '09:05');
  assert.equal(reattribuerPourRemplacement(db, {
    demandeId: 99, tourId, versId: IDENTIFIANT.Chris, stamp: AT('2027-01-12', '12:00')
  }).fait, true);

  for (const hm of ['12:05', '12:10']) entretien(db, '2027-01-12', hm);

  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-12', t: IDENTIFIANT.Chris, etat: 'prévu' }]);
  assert.equal(rendreApresRemplacement(db, { tourId, stamp: AT('2027-01-12', '13:00') }), true);
  entretien(db, '2027-01-12', '13:05');
  assert.deepEqual(aspirateurs(db), [{ jour: '2027-01-12', t: IDENTIFIANT.Alex, etat: 'prévu' }]);
});

test('relecture 4 : jour d origine pas encore passé, le tour y retourne sans être recréé', () => {
  // Posé le 8 pour le 10, confié à Bruno pour le 13, qui se déclare absent ce jour-là.
  const db = monde({ pose: '2027-01-08' });

  const tourId = db.prepare("SELECT id FROM tr_tours WHERE tache = 'aspirateur' AND jour = '2027-01-10'").get().id;

  reattribuerPourRemplacement(db, {
    demandeId: 98, tourId, versId: IDENTIFIANT.Bruno, stamp: AT('2027-01-08', '10:00'), jour: '2027-01-13'
  });
  declarerAbsence(db, {
    membreId: 2, debut: '2027-01-13', fin: '2027-01-13', cle: 'abs2', stamp: AT('2027-01-08', '11:00'), aujourdhui: '2027-01-08'
  });
  entretien(db, '2027-01-08', '11:05');

  assert.deepEqual(
    lignes(db, "SELECT id, jour, titulaire_id AS t FROM tr_tours WHERE tache = 'aspirateur' AND etat = 'prévu'"),
    [{ id: tourId, jour: '2027-01-10', t: IDENTIFIANT.Alex }]
  );
});
