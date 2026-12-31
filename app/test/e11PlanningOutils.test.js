// E11 planning appris, stories 11.2 et 11.3 : outils privés (dire, voir, annuler son planning) et questions de l'agent.
// Base en mémoire, numéros fictifs, aucun réseau, aucun envoi.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parisTimestamp } from '../src/completionFlow.js';
import { planningFeatures, planningLignes, planningPourLaPersonne, planningTool, planningToolDeclarations } from '../src/planningOutils.js';
import { planningMessageProblem, poserLesQuestions } from '../src/planningQuestions.js';
import { declarerAbsence } from '../src/tours/absences.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { entretenir } from '../src/tours/entretien.js';
import { jourSemaine } from '../src/tours/jours.js';
import { reglesDepot } from './toursHelpers.js';
import { baseDeTest } from './toursService.test.js';
import { OB_SCHEMA } from './obligationsHelpers.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00') => entretenir(db, { regles, jour, maintenant: `${jour}T${heure}+01:00` });
const parisDay = (date) => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(date);
const aides = {
  executeWrite(db, name, args, context, travail) {
    db.exec('BEGIN IMMEDIATE');

    try {
      const resultat = travail();

      db.exec('COMMIT');

      return resultat;
    } catch (erreur) {
      db.exec('ROLLBACK');
      throw erreur;
    }
  },
  toolNow: (context) => context.now,
  parisTimestamp,
  parisDay
};

function interrupteur(db, nom, allumee) {
  db.prepare(`
    INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
    ON CONFLICT (nom) DO UPDATE SET allumee = excluded.allumee
  `).run(nom, allumee ? 1 : 0);
}

function base({ planning = true, questions = false, demandes = false } = {}) {
  const db = baseDeTest();

  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);

  for (const instruction of OB_SCHEMA.split(/;\s*\n/).map((texte) => texte.trim()).filter(Boolean)) {
    try {
      db.exec(instruction);
    } catch (erreur) {
      if (!/views may not be indexed/.test(String(erreur.message))) throw erreur;
    }
  }

  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')`)
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');
  interrupteur(db, 'absences', true);
  interrupteur(db, 'planning_appris', planning);
  interrupteur(db, 'planning_questions', questions);

  if (demandes) interrupteur(db, 'demandes', true);

  return db;
}

let compteur = 0;
const contexte = (memberName, jour = '2027-01-04', extra = {}) => {
  compteur += 1;

  return { memberName, messageKey: `chat:E11${compteur}`, isGroup: false, now: new Date(`${jour}T11:00:00+01:00`), ...extra };
};
const outil = (db, nom, args, ctx) => planningTool(db, nom, args, ctx, aides);
const sansDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));
const volets = (db, membre) => lignes(db, `
  SELECT t.jour FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE t.tache = 'volets' AND t.etat = 'prévu' AND m.name = ? ORDER BY t.jour
`, membre).map((l) => l.jour);
const habitudes = (db) => lignes(db, 'SELECT member_id AS m, jour_semaine AS j, jusqua, source, annulee_le AS x FROM fo_habitudes ORDER BY id');
const questions = (db) => lignes(db, 'SELECT member_id AS m, jour_semaine AS j, posee_le AS le, reponse FROM fo_planning_questions ORDER BY id');
const envois = (db) => lignes(db, "SELECT member_id AS m, delivery_day AS jour, status, body, state_ref AS ref, delivery_key AS cle, obligation, kind FROM ob_delivery WHERE kind = 'planning_question' ORDER BY delivery_key");
const partir = (db) => db.prepare("UPDATE ob_delivery SET status = 'sent', sent_at = 'x' WHERE kind = 'planning_question' AND status = 'planned'").run();
const questionner = (db, jour, heure = '18:05:00') => poserLesQuestions(db, { regles, stamp: `${jour}T${heure}+01:00` });

// ============================================================
// Outils
// ============================================================

test('fonction éteinte : outils absents et refusés, rien n est écrit', () => {
  const db = base({ planning: false });

  assert.equal(planningFeatures(db), null);
  assert.ok(outil(db, 'declare_usual_unavailability', { days: ['mardi'] }, contexte('Bruno')).error);
  assert.deepEqual(habitudes(db), []);
  assert.deepEqual(planningLignes(db, '2027-01-04'), []);
  assert.equal(planningPourLaPersonne(db, contexte('Bruno')), null);
});

test('dire, voir et annuler son planning : tours remis en ordre, chacun ne voit que le sien, textes sans deux-points', () => {
  const db = base();

  assert.deepEqual(planningFeatures(db), { questions: false });
  assert.deepEqual(planningToolDeclarations(false).map((d) => d.name), [
    'declare_usual_unavailability', 'list_my_usual_unavailability', 'cancel_usual_unavailability'
  ]);
  passer(db, '2027-01-04');

  const avant = volets(db, 'Bruno');
  const mercredis = avant.filter((jour) => jourSemaine(jour) === 3);

  assert.ok(mercredis.length);

  const dit = outil(db, 'declare_usual_unavailability', { days: ['mercredi'] }, contexte('Bruno'));

  assert.equal(dit.saved, true, JSON.stringify(dit));
  sansDeuxPoints(dit.message);
  console.log(dit.message);
  assert.deepEqual(volets(db, 'Bruno').filter((jour) => jourSemaine(jour) === 3), []);
  assert.equal(dettesOuvertes(db).length, mercredis.length);

  // Rejouer n ajoute rien.
  const encore = outil(db, 'declare_usual_unavailability', { days: ['mercredi'] }, contexte('Bruno'));

  assert.match(encore.message, /^C'était déjà noté/);
  assert.equal(habitudes(db).length, 1);
  assert.equal(dettesOuvertes(db).length, mercredis.length);

  const vu = outil(db, 'list_my_usual_unavailability', {}, contexte('Bruno'));

  sansDeuxPoints(vu.message);
  assert.equal(vu.message, "Tu m'as dit ne pas être là le mercredi.");
  assert.equal(outil(db, 'list_my_usual_unavailability', {}, contexte('Chris')).message, "Je n'ai aucun jour habituel noté pour toi.");
  assert.deepEqual(planningPourLaPersonne(db, contexte('Chris')), null);
  assert.deepEqual(planningLignes(db, '2027-01-04'), ['Plannings connus, 1.']);

  // En groupe, rien.
  assert.equal(outil(db, 'list_my_usual_unavailability', {}, contexte('Bruno', '2027-01-04', { isGroup: true })).refusal, 'not_member');
  // Toute la semaine : refusé.
  const tout = outil(db, 'declare_usual_unavailability', {
    days: ['lundi', 'mardi', 'jeudi', 'vendredi', 'samedi', 'dimanche']
  }, contexte('Bruno'));

  assert.equal(tout.refusal, 'semaine_entiere');
  assert.equal(habitudes(db).length, 1);
  // Date de fin passée, paramètres inconnus.
  assert.ok(outil(db, 'declare_usual_unavailability', { days: ['jeudi'], until: '2027-01-01' }, contexte('Bruno')).error);
  assert.ok(outil(db, 'declare_usual_unavailability', { days: ['mardy'] }, contexte('Bruno')).error);
  assert.ok(outil(db, 'declare_usual_unavailability', { days: ['jeudi'], member: 'Chris' }, contexte('Bruno')).error);

  const annule = outil(db, 'cancel_usual_unavailability', { days: ['mercredi'] }, contexte('Bruno'));

  assert.equal(annule.cancelled, true);
  sansDeuxPoints(annule.message);
  assert.deepEqual(volets(db, 'Bruno'), avant);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.ok(habitudes(db)[0].x);
  assert.equal(outil(db, 'cancel_usual_unavailability', { days: ['mercredi'] }, contexte('Bruno')).cancelled, false);
});

// ============================================================
// Questions
// ============================================================

test('questions éteintes : rien n est posé', () => {
  const db = base({ questions: false });

  assert.deepEqual(questionner(db, '2027-01-04').posees, []);
  assert.deepEqual(questions(db), []);
});

test('question générale : une par personne, une seule fois, dans la fenêtre, jamais un jour de fête ni pendant une pause', () => {
  const db = base({ questions: true, demandes: true });

  // Fête, trop tôt, trop tard.
  assert.deepEqual(questionner(db, '2027-01-01').posees, []);
  assert.deepEqual(questionner(db, '2027-01-04', '09:00:00').posees, []);
  assert.deepEqual(questionner(db, '2027-01-04', '20:45:00').posees, []);
  // Pause de Chris, absence de Bruno.
  db.prepare(`
    INSERT INTO ag_demandes (cle, type, member_id, le, jusqua, cree_le) VALUES ('p', 'pause', 3, '2027-01-03', '2027-01-08', 'x')
  `).run();
  declarerAbsence(db, { membreId: 2, debut: '2027-01-04', fin: '2027-01-05', cle: 'a', stamp: 'x', aujourdhui: '2027-01-04' });

  assert.deepEqual(questionner(db, '2027-01-04').posees, [{ membre: 'Alex', rang: null }]);
  assert.deepEqual(questionner(db, '2027-01-04', '18:10:00').posees, []);

  const [envoi] = envois(db);

  assert.equal(envoi.obligation, 'planning');
  assert.match(envoi.body, /^Y a-t-il des jours/);
  sansDeuxPoints(envoi.body);
  console.log(envoi.body);
  assert.equal(planningMessageProblem(db, { state_ref: envoi.ref, delivery_key: envoi.cle, member_id: 1, delivery_day: '2027-01-04' }), null);

  // Plus jamais la question générale à qui l'a reçue ; les deux autres l'ont quand ils sont disponibles.
  partir(db);
  assert.deepEqual(questionner(db, '2027-01-11').posees.map((q) => q.membre), ['Bruno', 'Chris']);
  partir(db);
  assert.deepEqual(questionner(db, '2027-02-20').posees, []);
});

test('proposition après trois empêchements le même jour : rien sans oui, un non n est pas redemandé', () => {
  const db = base({ questions: true });

  for (const [membre, jour] of [[2, '2027-01-05'], [2, '2027-01-12'], [2, '2027-01-19'], [3, '2027-01-07'], [3, '2027-01-14'], [3, '2027-01-21']]) {
    declarerAbsence(db, {
      membreId: membre, debut: jour, fin: jour, cle: `a${membre}${jour}`, stamp: 'x', aujourdhui: '2027-01-04'
    });
  }

  assert.deepEqual(questionner(db, '2027-01-22').posees, [
    { membre: 'Alex', rang: null }, { membre: 'Bruno', rang: 2 }, { membre: 'Chris', rang: 4 }
  ]);
  assert.deepEqual(habitudes(db), []);
  console.log(envois(db)[1].body);
  sansDeuxPoints(envois(db)[1].body);
  assert.match(envois(db)[1].body, /trois mardis/);

  // Pas encore partie : une réponse ne porte sur rien.
  assert.equal(outil(db, 'answer_planning_question', { answer: 'oui' }, contexte('Bruno', '2027-01-22')).refusal, 'aucune_question');
  partir(db);

  const non = outil(db, 'answer_planning_question', { answer: 'non' }, contexte('Chris', '2027-01-22'));

  assert.equal(non.saved, true);
  sansDeuxPoints(non.message);
  assert.deepEqual(habitudes(db), []);

  const oui = outil(db, 'answer_planning_question', { answer: 'oui' }, contexte('Bruno', '2027-01-22'));

  assert.equal(oui.saved, true);
  sansDeuxPoints(oui.message);
  assert.deepEqual(habitudes(db), [{ m: 2, j: 2, jusqua: null, source: 'propose', x: null }]);
  assert.equal(outil(db, 'answer_planning_question', { answer: 'oui' }, contexte('Bruno', '2027-01-22')).refusal, 'aucune_question');

  // Six semaines plus tard, avec de nouveaux empêchements le jeudi, Chris n'est pas redemandé.
  for (const jour of ['2027-02-04', '2027-02-11', '2027-02-18']) {
    declarerAbsence(db, { membreId: 3, debut: jour, fin: jour, cle: `b${jour}`, stamp: 'x', aujourdhui: '2027-01-22' });
  }

  assert.deepEqual(questionner(db, '2027-02-24').posees, []);
});

test('une seule question par personne sur trente jours, et rien au delà de quatre messages sur sept jours', () => {
  const db = base({ questions: true });

  for (let i = 0; i < 4; i += 1) {
    db.prepare(`
      INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, state_ref, body, created_by,
        status, created_at, updated_at)
      VALUES (?, 'volets', 'calendar_reminder', 'member', 1, ?, 'x', 'x', 'scheduler', 'sent', 'x', 'x')
    `).run(`ob:essai:${i}`, `2027-01-0${i + 4}`);
  }

  assert.deepEqual(questionner(db, '2027-01-08').posees.map((q) => q.membre), ['Bruno', 'Chris']);
  partir(db);

  for (const jour of ['2027-01-05', '2027-01-12', '2027-01-19']) {
    declarerAbsence(db, { membreId: 2, debut: jour, fin: jour, cle: `c${jour}`, stamp: 'x', aujourdhui: '2027-01-04' });
  }

  // Bruno vient d'être interrogé : la proposition attend trente jours.
  assert.deepEqual(questionner(db, '2027-01-20').posees.filter((q) => q.membre === 'Bruno'), []);
  assert.deepEqual(questionner(db, '2027-02-07').posees.filter((q) => q.membre === 'Bruno'), [{ membre: 'Bruno', rang: 2 }]);
});

test('décision A : en semaine à partir de 18 h, le week-end à partir de 10 h, comme les rappels', () => {
  const semaine = base({ questions: true });

  // Lundi 4 janvier 2027.
  for (const heure of ['10:00:00', '11:00:00', '17:55:00']) {
    assert.deepEqual(questionner(semaine, '2027-01-04', heure).posees, [], heure);
  }

  assert.deepEqual(questions(semaine), []);
  assert.equal(questionner(semaine, '2027-01-04', '18:00:00').posees.length, 3);

  // Samedi 9 janvier 2027.
  const weekEnd = base({ questions: true });

  assert.deepEqual(questionner(weekEnd, '2027-01-09', '09:55:00').posees, []);
  assert.equal(questionner(weekEnd, '2027-01-09', '10:00:00').posees.length, 3);
});
