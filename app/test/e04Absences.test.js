// E04 tranche T1 : absences. Fonctions pures (retour d'absence compté une fois, aspirateur, tours au compte,
// rotation entre les présents), écritures (déclarer, modifier, annuler, rejouer), remise en ordre des tours par
// l'entretien (volets lus par les anciens lecteurs, rappel déjà parti, échange, annulation), interrupteur de la
// fonction et outils privés. Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { absencesActives, absencesPourCalcul } from '../src/absencesFonction.js';
import { absenceToolDeclarations, jourEnLettres } from '../src/absencesOutils.js';
import { executeHouseholdTool, initializeHouseholdTools, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import {
  calendarHolder, loadObligationConfig, loadOverrides, retardAlerts, retardPosition, stateOn, turnState
} from '../src/obligations.js';
import {
  RefusAbsence, absencesDuMembre, annulerAbsence, declarerAbsence, effacerAbsencesDuMembre
} from '../src/tours/absences.js';
import { comptes, prochainTitulaire, releverAbsences, toursPrevus } from '../src/tours/comptes.js';
import { lireAbsences } from '../src/tours/donnees.js';
import { entretenir } from '../src/tours/entretien.js';
import { ETAT, GENRE, ORIGINE } from '../src/tours/etats.js';
import { absentLe, bonusDeRetour, membresDuJour, presentsLe } from '../src/tours/presences.js';
import { rejouerAspirateur } from '../src/tours/rates.js';
import { echangerVolets, marquerFaitQuotidien, revoquerEchangeVolets } from '../src/tours/service.js';
import { MEMBRES, lireJson, reglesDepot } from './toursHelpers.js';
import { baseDeTest, FICHIER_LECTURE } from './toursService.test.js';
import { debrancher, rebrancher } from '../src/tours/lecture.js';
import { OB_SCHEMA } from './obligationsHelpers.js';
import { eveText, laundryText } from '../src/obligationTexts.js';
import { handleErasure, initializeDataErasure, ERASE_TEXTS } from '../src/dataErasure.js';
import { retour } from '../src/tours/importBascule.js';
import { reconcileShutters } from '../src/shuttersReconcile.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00') => entretenir(db, { regles, jour, maintenant: `${jour}T${heure}+01:00` });
const JID = { Alex: '33600000001@s.whatsapp.net', Bruno: '33600000002@s.whatsapp.net', Chris: '33600000003@s.whatsapp.net' };

// Base des tours avec la bascule active, les règles en instantané, la table des outils et celle des envois.
function base({ fonction = true } = {}) {
  const db = baseDeTest();

  initializeHouseholdTools(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);
  // Tables des obligations (envois compris) : celles de la production, comme la fixture partagée.
  // (les tables déjà branchées sur le moteur des tours, comme ob_calendar_overrides, sont des vues : leur index est ignoré)
  for (const instruction of OB_SCHEMA.split(/;\s*\n/).map((texte) => texte.trim()).filter(Boolean)) {
    try {
      db.exec(instruction);
    } catch (erreur) {
      if (!/views may not be indexed/.test(String(erreur.message))) throw erreur;
    }
  }

  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')`)
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  if (fonction !== null) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('absences', ?, 'essai', 'x')")
      .run(fonction ? 1 : 0);
  }

  return db;
}

let compteur = 0;
const contexte = (nom, jour = '2026-12-28', extra = {}) => {
  compteur += 1;

  return {
    memberName: nom, ownerJid: JID[nom], messageKey: `chat:E04${compteur}`, isGroup: false, writeEnabled: true,
    now: new Date(`${jour}T10:00:00+01:00`), ...extra
  };
};
const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);
const titulairesVolets = (db) => Object.fromEntries(lignes(db, `
  SELECT t.jour, m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.tache = 'volets' ORDER BY t.jour
`).map((l) => [l.jour, l.name]));
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

// Une livraison préparée (comme le moteur Python à 9 h 45) : statut planned par défaut.
function livraison(db, { cle, obligation, kind, membre, jour, statut = 'planned', corps = 'Message prépare.', etat = 'x', depuis = '18:00' }) {
  db.prepare(`
    INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
      preference_scope, priority, created_by, status, created_at, updated_at)
    VALUES (?, ?, ?, 'member', ?, ?, ?, ?, ?, ?, 0, 'scheduler', ?, 'x', 'x')
  `).run(cle, obligation, kind, membre, jour, depuis, etat, corps, obligation, statut);
}
const livraisons = (db) => lignes(db, 'SELECT delivery_key AS cle, status, status_reason AS raison, member_id AS membre, body FROM ob_delivery ORDER BY delivery_key');
const IDENTIFIANT = { Alex: 1, Bruno: 2, Chris: 3 };
// Fonctions « volets » et « textiles » allumées : messages de la veille, répartition du dimanche et rappel du samedi.
const allumerMessages = (db) => {
  for (const nom of ['volets', 'textiles']) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x')").run(nom);
  }
};

// ============================================================
// Fonctions pures
// ============================================================

test('présences : bornes incluses, fin vide sans fin connue, liste inchangée sans absence', () => {
  const absences = [{ membre: 'M2', debut: '2027-01-02', fin: '2027-01-05' }, { membre: 'M3', debut: '2027-01-10', fin: null }];

  assert.equal(absentLe(absences, 'M2', '2027-01-01'), false);
  assert.equal(absentLe(absences, 'M2', '2027-01-02'), true);
  assert.equal(absentLe(absences, 'M2', '2027-01-05'), true);
  assert.equal(absentLe(absences, 'M2', '2027-01-06'), false);
  assert.equal(absentLe(absences, 'M3', '2030-01-01'), true);
  assert.deepEqual(presentsLe(MEMBRES, absences, '2027-01-03'), ['M1', 'M3']);
  assert.equal(membresDuJour(MEMBRES, [], '2027-01-03'), MEMBRES);
  assert.deepEqual(membresDuJour(MEMBRES, absences, '2027-01-03'), ['M1', 'M3']);
  // Tout le monde absent : tout le monde tourne (rien ne se perd).
  assert.deepEqual(
    membresDuJour(MEMBRES, MEMBRES.map((membre) => ({ membre, debut: '2027-01-01', fin: '2027-01-09' })), '2027-01-03'),
    MEMBRES
  );
});

test('retour d absence : le compte est relevé UNE fois, ensuite les tours comptent normalement', () => {
  const absences = [{ membre: 'M3', debut: '2026-12-10', fin: '2026-12-14' }];
  const fait = (membre, jour) => ({ cle: `${membre}${jour}`, tache: 'poubelles', genre: GENRE.QUOTIDIEN, jour, titulaire: membre, auteur: membre, etat: ETAT.FAIT, origine: ORIGINE.IMPORT });
  const tours = [
    ...['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'].map((jour) => fait('M1', jour)),
    ...['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'].map((jour) => fait('M2', jour)),
    fait('M3', '2026-12-01')
  ];
  const lire = (jusqua, liste = tours) => comptes({ tours: liste, membres: MEMBRES, taches: ['poubelles'], genre: GENRE.QUOTIDIEN, jusqua, absences }).poubelles;

  // Pendant l'absence, rien n'est relevé.
  assert.deepEqual(lire('2026-12-12'), { M1: 5, M2: 4, M3: 1 });
  // Au retour : porté au plus petit des présents (4).
  assert.deepEqual(lire('2026-12-20'), { M1: 5, M2: 4, M3: 4 });
  // Lire plus tard ne relève pas une seconde fois.
  assert.deepEqual(lire('2027-02-20'), { M1: 5, M2: 4, M3: 4 });
  // Après son retour M3 fait un tour : il compte 5, pas un relevé au plus petit des autres.
  const apres = [...tours, fait('M3', '2026-12-21')];

  assert.deepEqual(lire('2026-12-22', apres), { M1: 5, M2: 4, M3: 5 });
  assert.deepEqual(lire('2027-02-20', apres), { M1: 5, M2: 4, M3: 5 });
  // Un retour au-dessus du plus petit n'est jamais baissé.
  assert.deepEqual(releverAbsences({ M1: 5, M2: 4, M3: 6 }, { membres: MEMBRES, absences, jour: '2026-12-20' }), { M1: 5, M2: 4, M3: 6 });
});

test('retour d absence : deux absences se relèvent chacune à sa fin, dans l ordre des fins', () => {
  const absences = [
    { membre: 'M1', debut: '2026-12-01', fin: '2026-12-05' },
    { membre: 'M2', debut: '2026-12-03', fin: '2026-12-08' }
  ];
  const bonus = bonusDeRetour({
    membres: MEMBRES, absences, jour: '2026-12-20',
    comptesAu: (fin) => (fin === '2026-12-05' ? { M1: 0, M2: 2, M3: 3 } : { M1: 0, M2: 4, M3: 6 })
  });

  // M1 revient le 05, jour où M2 est encore absent : seul M3 est présent (3) -> M1 passe de 0 à 3.
  // M2 revient le 08 : présents M1 (0+3) et M3 (6) -> 3, M2 est à 4, déjà au-dessus, rien n'est ajouté.
  assert.deepEqual(bonus, { M1: 3, M2: 0, M3: 0 });
});

test('mode au compte : un absent du jour ne reçoit pas le tour, sans absence le choix est celui d avant', () => {
  const sans = prochainTitulaire({ regles, tache: 'poubelles', jour: '2026-12-28', membres: MEMBRES, tours: [], le: '2026-12-28' });
  const avec = prochainTitulaire({
    regles, tache: 'poubelles', jour: '2026-12-28', membres: MEMBRES, tours: [], le: '2026-12-28',
    absences: [{ membre: sans.titulaire, debut: '2026-12-27', fin: '2026-12-30' }]
  });

  assert.notEqual(avec.titulaire, sans.titulaire);
  assert.deepEqual(
    prochainTitulaire({ regles, tache: 'poubelles', jour: '2026-12-28', membres: MEMBRES, tours: [], le: '2026-12-28', absences: [] }),
    sans
  );
});

test('aspirateur : l absent est écarté du tour, puis reprend sa place à son retour', () => {
  const fait = (membre, jour) => ({ cle: `a${jour}`, tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour, titulaire: membre, auteur: membre, etat: ETAT.FAIT, origine: ORIGINE.IMPORT });
  const tours = [fait('M1', '2026-12-14')];
  const sans = rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-20' });
  const absent = sans.prochain.titulaire;
  const avec = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-20',
    absences: [{ membre: absent, debut: '2026-12-01', fin: '2027-02-01' }]
  });

  assert.notEqual(avec.prochain.titulaire, absent);
  assert.equal(avec.prochain.jour, sans.prochain.jour);
  // Absence finie bien avant le tour : rien ne change.
  assert.deepEqual(
    rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-20', absences: [{ membre: absent, debut: '2026-11-01', fin: '2026-11-05' }] }).prochain,
    sans.prochain
  );
});

test('aspirateur : un tour dû dans le passé est posé aujourd hui, l absence se juge aujourd hui, pas le jour du départ', () => {
  const fait = (membre, jour) => ({ cle: `a${jour}`, tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour, titulaire: membre, auteur: membre, etat: ETAT.FAIT, origine: ORIGINE.IMPORT });
  const tours = [fait('M1', '2026-12-14')];
  const sans = rejouerAspirateur({ regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: '2026-12-18' });
  const depart = sans.prochain.jour;
  const lendemain = '2026-12-18';

  assert.ok(depart < lendemain, `le départ ${depart} devrait être passé`);

  // Absent seulement le jour d'aujourd'hui (le tour est posé aujourd'hui) : un autre le prend.
  const absentAujourdhui = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: lendemain,
    absences: [{ membre: sans.prochain.titulaire, debut: lendemain, fin: lendemain }]
  });

  assert.notEqual(absentAujourdhui.prochain.titulaire, sans.prochain.titulaire);

  // Absent seulement le jour du départ, déjà passé : le tour posé aujourd'hui lui revient.
  const absentAvant = rejouerAspirateur({
    regles, tache: 'aspirateur', membres: MEMBRES, tours, jour: lendemain,
    absences: [{ membre: sans.prochain.titulaire, debut: depart, fin: depart }]
  });

  assert.equal(absentAvant.prochain.titulaire, sans.prochain.titulaire);
});

test('rotation entre les présents : volets sur huit jours, samedis des textiles, puis retour à la rotation normale', () => {
  const absences = [{ membre: 'M2', debut: '2026-12-29', fin: '2027-01-01' }];
  const normal = toursPrevus({ regles, tache: 'volets', depuis: '2026-12-28', jours: 8, membres: MEMBRES });
  const avec = toursPrevus({ regles, tache: 'volets', depuis: '2026-12-28', jours: 8, membres: MEMBRES, absences });

  for (const jour of avec) {
    const dedans = jour.jour >= '2026-12-29' && jour.jour <= '2027-01-01';

    if (dedans) assert.notEqual(jour.titulaire, 'M2', jour.jour);
    else assert.equal(jour.titulaire, normal.find((n) => n.jour === jour.jour).titulaire, jour.jour);
  }

  const samedis = (absents) => ['2027-01-09', '2027-01-16', '2027-01-23'].map((jour) => prochainTitulaire({
    regles, tache: 'textiles', jour, membres: MEMBRES, absences: absents, le: jour
  }));
  const sansAbsence = samedis([]);
  const avecAbsence = samedis([{ membre: 'M3', debut: '2027-01-08', fin: '2027-01-17' }]);

  assert.equal(avecAbsence[0].titulaire !== 'M3' || !avecAbsence[0].eligible, true);
  assert.equal(avecAbsence[1].titulaire !== 'M3' || !avecAbsence[1].eligible, true);
  // Le 23 le M3 est revenu : même résultat que sans absence.
  assert.deepEqual(avecAbsence[2], sansAbsence[2]);
});

// ============================================================
// Écritures : déclarer, modifier, annuler, rejouer
// ============================================================

test('déclarer : validations, chevauchement, durée, rejeu à clé égale, modification, annulation', () => {
  const db = base();
  const dec = (extra) => declarerAbsence(db, {
    membreId: 2, debut: '2027-01-02', fin: '2027-01-05', cle: 'k1', stamp: '2026-12-28T10:00:00+01:00',
    aujourdhui: '2026-12-28', dureeMax: 31, ...extra
  });
  const code = (travail) => { try { travail(); } catch (e) { assert.ok(e instanceof RefusAbsence); return e.code; } return null; };

  assert.equal(code(() => dec({ fin: null, cle: 'a' })), 'fin_requise');
  assert.equal(code(() => dec({ debut: '2027-02-30', cle: 'b' })), 'date_invalide');
  assert.equal(code(() => dec({ debut: '2027-01-05', fin: '2027-01-02', cle: 'c' })), 'fin_avant_debut');
  assert.equal(code(() => dec({ debut: '2026-12-27', fin: '2026-12-29', cle: 'd' })), 'debut_passe');
  assert.equal(code(() => dec({ fin: '2027-03-01', cle: 'e' })), 'trop_longue');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 0);

  const premiere = dec({});
  const rejeu = dec({});

  assert.deepEqual([premiere.doublon, rejeu.doublon, rejeu.absenceId], [false, true, premiere.absenceId]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 1);
  assert.equal(code(() => dec({ debut: '2027-01-04', fin: '2027-01-08', cle: 'f' })), 'chevauchement');
  assert.equal(code(() => dec({ debut: '2026-12-30', fin: '2027-01-02', cle: 'g' })), 'chevauchement');

  // Modification : l'ancienne est marquée annulée et remplacée, la nouvelle compte.
  const modifiee = dec({ debut: '2027-01-02', fin: '2027-01-07', cle: 'h', remplaceId: premiere.absenceId });
  const suivi = lignes(db, 'SELECT absence_id, annulee_le, remplacee_par FROM fo_absences_suivi ORDER BY absence_id');

  assert.equal(suivi[0].remplacee_par, modifiee.absenceId);
  assert.ok(suivi[0].annulee_le);
  assert.equal(lireAbsences(db).length, 1);
  assert.equal(lireAbsences(db)[0].fin, '2027-01-07');

  // Annulation : ni suppression ni modification de fo_absences, un horodatage dans le suivi.
  const annulee = annulerAbsence(db, { membreId: 2, stamp: '2026-12-29T09:00:00+01:00', aujourdhui: '2026-12-29' });

  assert.equal(annulee.absence.id, modifiee.absenceId);
  assert.deepEqual(lireAbsences(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 2);
  assert.throws(() => annulerAbsence(db, { membreId: 2, stamp: 'x', aujourdhui: '2026-12-29' }), RefusAbsence);
  assert.throws(() => db.exec('DELETE FROM fo_absences_suivi'), /ne se supprime pas/);
  assert.equal(absencesDuMembre(db, 2).length, 0);
});

// ============================================================
// Interrupteur de la fonction
// ============================================================

test('la fonction éteinte, sans ligne ou sans bascule : les absences ne comptent pas, même si la table en contient', () => {
  for (const [fonction, attendu] of [[true, true], [false, false], [null, false]]) {
    const db = base({ fonction });

    declarerAbsence(db, { membreId: 2, debut: '2027-01-02', fin: '2027-01-05', cle: 'k', stamp: 'x', aujourdhui: '2026-12-28', dureeMax: 31 });

    assert.equal(absencesActives(db), attendu, `fonction ${fonction}`);
    assert.equal(absencesPourCalcul(db).length, attendu ? 1 : 0);
    assert.equal(lireAbsences(db).length, 1);
  }

  const sansBascule = baseDeTest({ bascule: false });

  assert.equal(absencesActives(sansBascule), false);
  assert.deepEqual(absencesPourCalcul(sansBascule), []);
});

test('outils absents tant que la fonction est éteinte, l objet des fonctions reste inchangé', () => {
  const eteinte = base({ fonction: false });
  const allumee = base({ fonction: true });

  assert.equal(obligationFeatures(eteinte).absences, undefined);
  assert.equal(obligationFeatures(allumee).absences, true);

  const noms = (db) => obligationToolDeclarations(obligationFeatures(db)).map((declaration) => declaration.name);

  assert.deepEqual(noms(eteinte).filter((nom) => /absence/.test(nom)), []);
  assert.deepEqual(noms(allumee).filter((nom) => /absence/.test(nom)), ['declare_absence', 'cancel_absence', 'list_my_absences']);
  assert.deepEqual(noms(eteinte), noms(base({ fonction: null })));
  assert.deepEqual(outil(eteinte, 'declare_absence', { debut: '2027-01-02', fin: '2027-01-05' }, contexte('Bruno')), { error: 'Cet outil n’est pas disponible pour le moment.' });
});

// ============================================================
// Outils privés et tours
// ============================================================

test('declare_absence : tour de volets passé à un présent, vu par les anciens lecteurs, rejeu, annulation, texte sans deux-points', () => {
  const db = base();

  passer(db, '2026-12-28');
  assert.deepEqual(titulairesVolets(db)['2026-12-28'], 'Bruno');

  const ctx = contexte('Bruno');
  const resultat = outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-30' }, ctx);

  assert.equal(resultat.saved, true, JSON.stringify(resultat));
  aucunDeuxPoints(resultat.message);
  assert.match(resultat.message, /lundi 28 décembre au mercredi 30 décembre inclus/);
  assert.match(resultat.message, /tu reprends le jeudi 31 décembre/);
  assert.match(resultat.message, /Ton grand ménage de la semaine du dimanche 27 décembre ne change pas pour l'instant\./);

  const titulaires = titulairesVolets(db);

  assert.notEqual(titulaires['2026-12-28'], 'Bruno');
  assert.equal(titulaires['2026-12-31'], 'Bruno');

  // Les anciens lecteurs voient le même titulaire pour le jour.
  rebrancher(db, FICHIER_LECTURE);
  const config = loadObligationConfig();
  const lu = calendarHolder(config, 'shutters', '2026-12-28', loadOverrides(db));

  assert.equal(lu.holder, titulaires['2026-12-28']);
  assert.equal(lu.replaced, true);

  // Un message rejoué n'écrit rien de plus.
  const compteAvant = db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n;
  const rejeu = outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-30' }, ctx);

  assert.deepEqual(rejeu, resultat);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n, compteAvant);

  // L'entretien lancé deux fois n'ajoute aucun événement.
  passer(db, '2026-12-28', '10:05:00');
  passer(db, '2026-12-28', '10:10:00');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n, compteAvant);

  // Annulation : le tour revient, l'annulation doublée n'écrit qu'un événement.
  const annulation = outil(db, 'cancel_absence', {}, contexte('Bruno'));

  assert.equal(annulation.cancelled, true, JSON.stringify(annulation));
  aucunDeuxPoints(annulation.message);
  assert.equal(titulairesVolets(db)['2026-12-28'], 'Bruno');
  assert.equal(rebrancher(db, FICHIER_LECTURE), true);
  assert.equal(calendarHolder(config, 'shutters', '2026-12-28', loadOverrides(db)).holder, 'Bruno');
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").length, 1);

  passer(db, '2026-12-28', '11:00:00');
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").length, 1);
  assert.equal(titulairesVolets(db)['2026-12-28'], 'Bruno');
});

test('un rappel déjà parti : le tour reste à l absent et le texte propose un échange', () => {
  const db = base();

  passer(db, '2026-12-28');
  livraison(db, {
    cle: 'ob:shutters:eve:2026-12-28:m2', obligation: 'shutters', kind: 'calendar_reminder', membre: 2, jour: '2026-12-27', statut: 'sent'
  });

  const resultat = outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-30' }, contexte('Bruno'));

  assert.equal(resultat.saved, true);
  assert.match(resultat.message, /Les volets du lundi 28 décembre restent à toi, le rappel est déjà parti\. Si tu ne peux pas, propose un échange\./);
  aucunDeuxPoints(resultat.message);
  assert.equal(titulairesVolets(db)['2026-12-28'], 'Bruno');
});

test('refus rendus avec un texte fixe sans deux-points, rien n est écrit', () => {
  const db = base();
  const essais = [
    [{ debut: '2026-12-28' }, 'fin_requise'],
    [{ debut: '2026-12-20', fin: '2026-12-29' }, 'debut_passe'],
    [{ debut: '2026-12-30', fin: '2026-12-29' }, 'fin_avant_debut'],
    [{ debut: '2026-12-29', fin: '2027-03-01' }, 'trop_longue'],
    [{ debut: '2026-13-01', fin: '2026-13-02' }, 'date_invalide']
  ];

  for (const [args, refus] of essais) {
    const resultat = outil(db, 'declare_absence', args, contexte('Bruno'));

    assert.equal(resultat.refusal, refus, JSON.stringify(resultat));
    assert.equal(resultat.saved, false);
    aucunDeuxPoints(resultat.message);
  }

  // « Quand reprends-tu ? » donnerait le jour de retour, pas le dernier jour d'absence : la question porte sur le dernier jour.
  const sansFin = outil(db, 'declare_absence', { debut: '2026-12-28' }, contexte('Bruno'));

  assert.doesNotMatch(sansFin.message, /reprends/);
  assert.match(sansFin.message, /Quel est-il \?/);
  assert.match(absenceToolDeclarations(31)[0].description, /jour de son retour, le dernier jour d’absence est la veille de ce retour/);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 0);
  assert.deepEqual(outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30', auteur: 'Chris' }, contexte('Bruno')), { error: 'Paramètres invalides.' });
  // Pas dans le groupe, pas sans identité.
  assert.deepEqual(outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30' }, contexte('Bruno', '2026-12-28', { isGroup: true })), { error: 'Outil non autorisé.' });
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30' }, contexte('Bruno', '2026-12-28', { memberName: null })).refusal, 'not_member');
});

test('list_my_absences, modification par replaces_id, une personne ne touche que sa propre absence', () => {
  const db = base();
  const premiere = outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-31' }, contexte('Bruno'));
  const liste = outil(db, 'list_my_absences', {}, contexte('Bruno'));

  assert.deepEqual(liste.absences, [{ numero: premiere.absence_id, du: 'mardi 29 décembre', au: 'jeudi 31 décembre' }]);
  assert.deepEqual(outil(db, 'list_my_absences', {}, contexte('Chris')).absences, []);

  const modifiee = outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2027-01-03', replaces_id: premiere.absence_id }, contexte('Bruno'));

  assert.equal(modifiee.saved, true, JSON.stringify(modifiee));
  assert.match(modifiee.message, /au dimanche 3 janvier 2027 inclus/);
  assert.equal(lireAbsences(db).length, 1);

  const intrus = outil(db, 'cancel_absence', { absence_id: modifiee.absence_id }, contexte('Chris'));

  assert.equal(intrus.cancelled, false);
  assert.equal(lireAbsences(db).length, 1);
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30', replaces_id: modifiee.absence_id }, contexte('Chris')).refusal, 'absence_inconnue');
});

test('échange puis absence, absence puis échange sur le même jour de volets : un seul remplacement actif', () => {
  // Absence puis échange : l'échange retire la réattribution d'absence ; révoqué, la réattribution revient.
  const db = base();

  passer(db, '2026-12-28');
  outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-30' }, contexte('Bruno'));
  const reattribue = titulairesVolets(db)['2026-12-28'];
  const autre = ['Alex', 'Chris'].find((nom) => nom !== reattribue);

  echangerVolets(db, { accordId: 7, jour: '2026-12-28', versNom: autre, stamp: '2026-12-28T11:00:00+01:00', acteur: reattribue });
  rebrancher(db, FICHIER_LECTURE);

  const actifs = (jour) => loadOverrides(db).filter((o) => o.day === jour && !o.revoked_at);

  assert.equal(actifs('2026-12-28').length, 1);
  assert.equal(actifs('2026-12-28')[0].member, autre);
  assert.equal(titulairesVolets(db)['2026-12-28'], autre);

  revoquerEchangeVolets(db, { accordId: 7, jour: '2026-12-28', stamp: '2026-12-28T12:00:00+01:00', acteur: reattribue });
  rebrancher(db, FICHIER_LECTURE);
  assert.equal(actifs('2026-12-28').length, 1);
  assert.equal(actifs('2026-12-28')[0].member, reattribue);
  assert.equal(titulairesVolets(db)['2026-12-28'], reattribue);

  // Échange puis absence : le tour porte déjà un échange, il n'est pas touché (un seul remplacement actif).
  const db2 = base();

  passer(db2, '2026-12-29');
  const titulaire = titulairesVolets(db2)['2026-12-29'];
  const vers = ['Alex', 'Bruno', 'Chris'].find((nom) => nom !== titulaire);

  echangerVolets(db2, { accordId: 9, jour: '2026-12-29', versNom: vers, stamp: '2026-12-28T11:00:00+01:00', acteur: titulaire });
  const dit = outil(db2, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30' }, contexte(vers, '2026-12-28'));

  rebrancher(db2, FICHIER_LECTURE);
  assert.equal(loadOverrides(db2).filter((o) => o.day === '2026-12-29' && !o.revoked_at).length, 1);
  // Le tour pris par échange et couvert par l'absence est ignoré, et la personne en est prévenue.
  assert.match(dit.message, /Les volets du mardi 29 décembre restent à toi, tu les as pris par un échange\. Si tu ne peux pas, propose un autre échange\./);
  aucunDeuxPoints(dit.message);
});

test('aucune absence : l entretien d un mois reste identique, fonction allumée ou non', () => {
  const trace = (fonction) => {
    const db = base({ fonction });
    const sortie = [];

    for (let jour = 28; jour <= 31; jour += 1) sortie.push(JSON.stringify(passer(db, `2026-12-${jour}`)));
    for (let jour = 1; jour <= 20; jour += 1) sortie.push(JSON.stringify(passer(db, `2027-01-${String(jour).padStart(2, '0')}`)));

    return [sortie, JSON.stringify(lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle')),
      JSON.stringify(lignes(db, 'SELECT cle, action FROM tr_evenements ORDER BY cle'))];
  };

  assert.deepEqual(trace(true), trace(false));
  assert.deepEqual(trace(true), trace(null));
});

test('poubelles : l état tient compte des absents et des revenus, jumeau Python vérifié par les fixtures', () => {
  const config = loadObligationConfig();
  const nom = Object.keys(config.obligations).find((cle) => config.obligations[cle].kind === 'turns' && !config.obligations[cle].cadence && !config.obligations[cle].saturday_rotation);
  const [premier, deuxieme] = config.order;
  const evenement = (id, jour, par) => ({ id, obligation: nom, action: 'done', day: jour, performed_by: par });
  const events = [evenement(1, '2026-12-01', premier), evenement(2, '2026-12-02', premier), evenement(3, '2026-12-03', premier), evenement(4, '2026-12-04', deuxieme)];
  const sans = turnState(config, nom, events, [], 0, '2026-12-20');
  const avec = turnState(config, nom, events, [], 0, '2026-12-20', [{ membre: sans.prochain, debut: '2026-12-19', fin: '2026-12-22' }]);

  assert.notEqual(avec.prochain, sans.prochain);
  assert.deepEqual(avec.absents, [sans.prochain]);
  assert.equal(sans.absents, undefined);
  assert.deepEqual(turnState(config, nom, events, [], 0, '2026-12-20', []), sans);
  assert.deepEqual(stateOn(config, '2026-12-20', events, [], [], [], [], null, [])[nom], stateOn(config, '2026-12-20', events, [])[nom]);
});

test('texte d une date en toutes lettres, sans deux-points', () => {
  assert.equal(jourEnLettres('2027-01-02', '2026-12-28'), 'samedi 2 janvier 2027');
  assert.equal(jourEnLettres('2026-12-31', '2026-12-28'), 'jeudi 31 décembre');
  for (const declaration of absenceToolDeclarations(31)) aucunDeuxPoints(declaration.description);
});

// ============================================================
// Parité avec Python (tests/fixtures/absences_cases.json, générée par tests/make_absences_fixtures.py)
// ============================================================

test('parité Python et Node : présences, membres du jour, retour d absence', () => {
  const cas = lireJson('absences_cases.json');

  for (const c of cas.presences) {
    assert.deepEqual(cas.membres.filter((m) => absentLe(c.absences, m, c.jour)), c.absents);
    assert.deepEqual(presentsLe(cas.membres, c.absences, c.jour), c.presents);
    assert.deepEqual(membresDuJour(cas.membres, c.absences, c.jour), c.membres_du_jour);
  }

  for (const c of cas.retour) {
    const comptesAu = (fin) => Object.fromEntries(cas.membres.map((m) => [
      m, c.evenements.filter((e) => e.membre === m && e.jour <= fin).length
    ]));

    assert.deepEqual(bonusDeRetour({ membres: cas.membres, absences: c.absences, jour: c.jour, comptesAu }), c.bonus);
  }
});

test('parité Python et Node : état des poubelles et du lave-vaisselle, alertes, position de retard', () => {
  const cas = lireJson('absences_cases.json');
  const config = loadObligationConfig();

  assert.deepEqual(config.order, cas.membres);

  for (const c of cas.etats) {
    const etat = turnState(config, c.obligation, c.evenements, [], 0, c.jour, c.absences);

    assert.deepEqual(etat.faits, c.faits);
    assert.deepEqual(etat.retard, c.retard);
    assert.equal(etat.prochain, c.prochain);
    assert.deepEqual(etat.absents ?? null, c.absents);
    assert.deepEqual(retardAlerts(config, etat).map(([membre, retard]) => ({ membre, retard })), c.alertes);
  }

  for (const p of cas.positions) {
    const c = cas.etats[p.etat];
    const position = retardPosition(config, c.obligation, p.membre, c.evenements, [], [], c.jour, c.absences);

    assert.equal(position.level, p.niveau);
    assert.equal(position.faits, p.faits);
    assert.equal(position.top, p.top);
    assert.equal(position.stateRef, p.empreinte);
    assert.equal(position.absent === true, p.absent);
  }
});

// ============================================================
// Aspirateur, textiles, outil d'administration, page d'état
// ============================================================

const passage = (db, jour, performer, cle) => marquerFaitQuotidien(db, {
  obligation: 'vacuum_regular', jour, performer, declarant: performer, cle, stamp: `${jour}T09:00:00+01:00`
});
const aspirateurs = (db) => lignes(db, `
  SELECT t.cle, t.jour, t.etat, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE t.tache = 'aspirateur' AND t.origine = 'moteur' ORDER BY t.id`);

test('aspirateur : le tour prévu d un absent est annulé puis rouvert pour un présent, rejouer n écrit rien', () => {
  const db = base();

  passage(db, '2026-12-26', 'Chris', 'essai:passage');
  passer(db, '2026-12-28');

  const avant = aspirateurs(db).find((tour) => tour.etat === 'prévu');

  assert.ok(avant, JSON.stringify(aspirateurs(db)));

  const absent = avant.titulaire;
  const resultat = outil(db, 'declare_absence', { debut: avant.jour, fin: '2027-01-01' }, contexte(absent, '2026-12-28'));

  assert.equal(resultat.saved, true, JSON.stringify(resultat));
  passer(db, '2026-12-28', '10:30:00');

  const ouverts = aspirateurs(db).filter((tour) => tour.etat === 'prévu');

  assert.equal(ouverts.length, 1, JSON.stringify(aspirateurs(db)));
  assert.notEqual(ouverts[0].titulaire, absent);
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'perime:%' AND motif LIKE '%absent%'").length, 1);

  const compteAvant = db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n;

  passer(db, '2026-12-28', '10:40:00');
  passer(db, '2026-12-28', '22:00:00');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_evenements').get().n, compteAvant);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_dettes").get().n, 0);
});

test('textiles : le tour du samedi d un absent passe à un présent, comme celui des volets', () => {
  const db = base();

  passer(db, '2027-01-04');

  const textile = lignes(db, `
    SELECT t.cle, t.jour, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'textiles' AND t.etat = 'prévu' ORDER BY t.jour LIMIT 1`)[0];

  assert.ok(textile, 'aucun tour de textiles posé');

  const resultat = outil(db, 'declare_absence', { debut: textile.jour, fin: textile.jour }, contexte(textile.titulaire, '2027-01-04'));

  assert.equal(resultat.saved, true, JSON.stringify(resultat));

  const apres = lignes(db, 'SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = ?', textile.cle)[0];

  assert.notEqual(apres.titulaire, textile.titulaire);
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'absence:%'").length >= 1, true);

  outil(db, 'cancel_absence', {}, contexte(textile.titulaire, '2027-01-04'));
  assert.equal(lignes(db, 'SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = ?', textile.cle)[0].titulaire, textile.titulaire);
});

test('outil absencesAdmin : aperçu en lecture seule, retour en simulation puis appliqué, un seul événement annule', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { executer } = await import('../tools/absencesAdmin.js');
  const db = base();

  passer(db, '2026-12-28');
  outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-30' }, contexte('Bruno'));

  const dossier = mkdtempSync(join(tmpdir(), 'hk-abs-'));
  const copie = join(dossier, 'copie.sqlite');

  try {
    db.exec(`VACUUM INTO '${copie}'`);

    const lecture = executer(['apercu', '--db', copie]);

    assert.equal(lecture.ecrit, false);
    assert.equal(lecture.fonction_allumee, true);
    assert.equal(lecture.absences.length, 1);
    assert.equal(lecture.absences[0].reprise, '2026-12-31');
    assert.ok(lecture.tours_reattribues.length >= 1);
    assert.throws(() => executer(['apercu', '--db', copie, '--appliquer']), /refusé/);

    const simulation = executer(['retour', '--db', copie]);

    assert.equal(simulation.simulation, true);
    assert.ok(simulation.rendus.length >= 1);
    assert.equal(executer(['apercu', '--db', copie]).tours_reattribues.length, lecture.tours_reattribues.length);

    const applique = executer(['retour', '--db', copie, '--appliquer']);

    assert.equal(applique.ecrit, true);
    assert.equal(executer(['apercu', '--db', copie]).tours_reattribues.length, 0);
    assert.deepEqual(executer(['retour', '--db', copie, '--appliquer']).rendus, []);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('page d état : partie Absences seulement quand la fonction est allumée, prénom et dates en toutes lettres', async () => {
  const { statusReport } = await import('../src/systemReport.js');
  const allumee = base();
  const eteinte = base({ fonction: false });
  const maintenant = new Date('2026-12-28T10:00:00+01:00');
  const rapport = (db) => statusReport(db, { now: maintenant, env: {}, surveillanceFile: '/inexistant' });

  assert.doesNotMatch(rapport(eteinte), /Absence/);
  assert.match(rapport(allumee), /Absences déclarées, aucune\./);

  outil(allumee, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-31' }, contexte('Bruno'));
  outil(eteinte, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-31' }, contexte('Bruno'));

  const texte = rapport(allumee);

  assert.match(texte, /Absences déclarées, 1\./);
  assert.match(texte, /Absence de Bruno, du mardi 29 décembre au jeudi 31 décembre inclus\./);
  assert.doesNotMatch(rapport(eteinte), /Absence/);
});

test('outil absencesAdmin : declarer, entretien et annuler sur une copie, refus sans horloge ni prénom, jamais sans la fonction', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { executer } = await import('../tools/absencesAdmin.js');
  const db = base();

  passer(db, '2026-12-28');

  const dossier = mkdtempSync(join(tmpdir(), 'hk-abs-'));
  const copie = join(dossier, 'copie.sqlite');

  try {
    db.exec(`VACUUM INTO '${copie}'`);

    assert.throws(() => executer(['declarer', '--db', copie, '--par', 'Bruno', '--debut', '2026-12-29', '--fin', '2026-12-30']), /--le est obligatoire/);
    assert.throws(() => executer(['declarer', '--db', copie, '--debut', '2026-12-29', '--le', '2026-12-28']), /--par est obligatoire/);
    assert.throws(() => executer(['declarer', '--db', copie, '--par', 'Bruno', '--debut', '2026-12-29', '--le', '2026-12-28', '--vraie-base']), /réservé/);

    const faite = executer(['declarer', '--db', copie, '--par', 'Bruno', '--debut', '2026-12-29', '--fin', '2026-12-30', '--le', '2026-12-28']);

    assert.equal(faite.resultat.saved, true, JSON.stringify(faite));
    assert.match(faite.resultat.message, /du mardi 29 décembre au mercredi 30 décembre inclus/);

    const sansFin = executer(['declarer', '--db', copie, '--par', 'Chris', '--debut', '2026-12-30', '--le', '2026-12-28']);

    assert.equal(sansFin.resultat.refusal, 'fin_requise');
    assert.equal(executer(['entretien', '--db', copie, '--le', '2026-12-28']).resultat.erreurs.length, 0);
    assert.equal(executer(['apercu', '--db', copie]).absences.length, 1);

    const annulee = executer(['annuler', '--db', copie, '--par', 'Bruno', '--le', '2026-12-28']);

    assert.equal(annulee.resultat.cancelled, true, JSON.stringify(annulee));
    assert.equal(executer(['apercu', '--db', copie]).absences.length, 0);
    assert.equal(executer(['apercu', '--db', copie]).tours_reattribues.length, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// ============================================================
// Corrections
// ============================================================

const cleVeille = (jour, nom) => `ob:shutters:eve:${jour}:m${IDENTIFIANT[nom]}`;
const cleRappelTextiles = (jour, nom) => `ob:laundry:nudge:${jour}:m${IDENTIFIANT[nom]}`;

test('retour de la bascule, voie B : une absence annulée redevient active, une absence en vigueur est rejouée une seule fois', () => {
  // Absence annulée : les remplacements de volets rejoués dans l'ancien système sont révoqués.
  const db = base();

  passer(db, '2026-12-28');
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2027-01-01' }, contexte('Bruno')).saved, true);
  assert.ok(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'absence:%'").length >= 2);
  assert.equal(outil(db, 'cancel_absence', {}, contexte('Bruno')).cancelled, true);
  assert.ok(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").length >= 2);

  debrancher(db);

  const rapport = retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T12:00:00+01:00' });
  const overrides = lignes(db, 'SELECT day, member, revoked_at FROM ob_calendar_overrides ORDER BY id');

  assert.ok(overrides.length >= 2, JSON.stringify(rapport.rejoues));
  assert.ok(overrides.every((ligne) => ligne.revoked_at), JSON.stringify(overrides));
  assert.equal(retour(db, { jour: '2026-12-29', maintenant: '2026-12-29T12:05:00+01:00' }).rejoues.ob_calendar_overrides, 0);

  // Absence en vigueur : les remplacements sont rejoués, actifs, sans doublon.
  const db2 = base();

  passer(db2, '2026-12-28');
  assert.equal(outil(db2, 'declare_absence', { debut: '2026-12-28', fin: '2027-01-01' }, contexte('Bruno')).saved, true);
  debrancher(db2);
  retour(db2, { jour: '2026-12-29', maintenant: '2026-12-29T12:00:00+01:00' });

  const actifs = lignes(db2, 'SELECT day, member, revoked_at FROM ob_calendar_overrides ORDER BY id');

  assert.ok(actifs.length >= 2);
  assert.ok(actifs.every((ligne) => !ligne.revoked_at && ligne.member !== 'Bruno'));
  assert.equal(retour(db2, { jour: '2026-12-29', maintenant: '2026-12-29T12:05:00+01:00' }).rejoues.ob_calendar_overrides, 0);

  // Absence modifiée : l'ancienne est révoquée, un seul remplacement actif par jour.
  const db3 = base();

  passer(db3, '2026-12-28');
  const premiere = outil(db3, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-29' }, contexte('Bruno'));

  const seconde = outil(db3, 'declare_absence', { debut: '2026-12-28', fin: '2027-01-01', replaces_id: premiere.absence_id },
    contexte('Bruno', '2026-12-28', { now: new Date('2026-12-28T11:00:00+01:00') }));

  assert.equal(seconde.saved, true, JSON.stringify(seconde));
  debrancher(db3);
  retour(db3, { jour: '2026-12-29', maintenant: '2026-12-29T12:00:00+01:00' });

  const parJour = new Map();

  for (const ligne of lignes(db3, 'SELECT day, revoked_at FROM ob_calendar_overrides WHERE revoked_at IS NULL')) {
    parJour.set(ligne.day, (parJour.get(ligne.day) ?? 0) + 1);
  }

  assert.ok(parJour.size >= 2, JSON.stringify([lignes(db3, 'SELECT day, member, revoked_at FROM ob_calendar_overrides'), lignes(db3, 'SELECT cle, action FROM tr_evenements')]));
  assert.ok([...parJour.values()].every((n) => n === 1), JSON.stringify([...parJour]));
});

test('absence déclarée après la préparation de 9 h 45 : le remplaçant des volets est prévenu, l ancien écarté, annuler remet tout', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2026-12-28');

  const absent = titulairesVolets(db)['2026-12-29'];

  // Le moteur Python avait préparé la veille du 29 pour celui qui ouvre demain.
  livraison(db, {
    cle: cleVeille('2026-12-29', absent), obligation: 'shutters', kind: 'calendar_reminder', membre: IDENTIFIANT[absent],
    jour: '2026-12-28', corps: eveText(absent, '2026-12-29'), etat: `${absent}|${absent}`
  });

  const resultat = outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-29' }, contexte(absent, '2026-12-28'));

  assert.equal(resultat.saved, true, JSON.stringify(resultat));

  const remplacant = titulairesVolets(db)['2026-12-29'];
  const apres = livraisons(db);
  const ancienne = apres.find((ligne) => ligne.cle === cleVeille('2026-12-29', absent));
  const nouvelle = apres.find((ligne) => ligne.cle === cleVeille('2026-12-29', remplacant));

  assert.notEqual(remplacant, absent);
  assert.deepEqual([ancienne.status, ancienne.raison], ['skipped', 'replaced']);
  assert.equal(nouvelle.status, 'planned');
  assert.equal(nouvelle.body, eveText(remplacant, '2026-12-29', absent));
  assert.match(nouvelle.body, /à la place de/);

  // Rejouer le message, passer l'entretien : aucune livraison de plus ni de changée.
  const avant = JSON.stringify(livraisons(db));

  outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-29' }, { ...contexte(absent, '2026-12-28'), messageKey: 'chat:E04rejeu' });
  passer(db, '2026-12-28', '10:10:00');
  assert.equal(JSON.stringify(livraisons(db)), avant);

  // Annulation : la veille revient à l'absent (rétablie), celle du remplaçant est écartée.
  const annulation = outil(db, 'cancel_absence', {}, contexte(absent, '2026-12-28'));

  assert.equal(annulation.cancelled, true, JSON.stringify(annulation));

  const fin = livraisons(db);

  assert.equal(fin.find((ligne) => ligne.cle === cleVeille('2026-12-29', absent)).status, 'planned');
  assert.deepEqual(
    [fin.find((ligne) => ligne.cle === cleVeille('2026-12-29', remplacant)).status, fin.find((ligne) => ligne.cle === cleVeille('2026-12-29', remplacant)).raison],
    ['skipped', 'replaced']
  );
});

test('absence déclarée le dimanche après la préparation : la répartition de la semaine montre les noms changés', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2027-01-03');

  const absent = titulairesVolets(db)['2027-01-04'];

  // Préparation du matin, sans absence : la veille du lundi et la répartition de la semaine.
  reconcileShutters(db, { now: new Date('2027-01-03T08:45:00Z'), today: '2027-01-03' });

  const cleSemaine = 'ob:shutters:week:2027-01-04';
  const avant = livraisons(db).find((ligne) => ligne.cle === cleSemaine);

  assert.match(avant.body, new RegExp(`Lundi ${absent}`));

  const resultat = outil(db, 'declare_absence', { debut: '2027-01-04', fin: '2027-01-04' }, contexte(absent, '2027-01-03'));

  assert.equal(resultat.saved, true, JSON.stringify(resultat));

  const apres = livraisons(db).find((ligne) => ligne.cle === cleSemaine);

  assert.equal(apres.status, 'planned');
  assert.notEqual(apres.body, avant.body);
  assert.doesNotMatch(apres.body, new RegExp(`Lundi ${absent}`));
  assert.match(apres.body, new RegExp(`Lundi ${titulairesVolets(db)['2027-01-04']}`));
});

test('absence déclarée par l entretien seul (sans l outil) : même remise à jour des messages, jamais deux fois', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2026-12-28');

  const absent = titulairesVolets(db)['2026-12-29'];

  livraison(db, {
    cle: cleVeille('2026-12-29', absent), obligation: 'shutters', kind: 'calendar_reminder', membre: IDENTIFIANT[absent],
    jour: '2026-12-28', corps: eveText(absent, '2026-12-29'), etat: `${absent}|${absent}`
  });
  declarerAbsence(db, {
    membreId: IDENTIFIANT[absent], debut: '2026-12-29', fin: '2026-12-29', cle: 'essai:entretien', stamp: '2026-12-28T10:05:00+01:00',
    aujourdhui: '2026-12-28', dureeMax: 31
  });

  const resume = passer(db, '2026-12-28', '10:10:00');

  assert.deepEqual(resume.erreurs, []);
  assert.equal(resume.absences.reattribues, 1);
  assert.equal(resume.absences.messages.volets.actions.length >= 1, true, JSON.stringify(resume.absences));

  const remplacant = titulairesVolets(db)['2026-12-29'];
  const apres = livraisons(db);

  assert.equal(apres.find((ligne) => ligne.cle === cleVeille('2026-12-29', remplacant)).status, 'planned');
  assert.equal(apres.find((ligne) => ligne.cle === cleVeille('2026-12-29', absent)).raison, 'replaced');

  const avant = JSON.stringify(apres);

  passer(db, '2026-12-28', '10:15:00');
  assert.equal(JSON.stringify(livraisons(db)), avant);
});

test('textiles un samedi : l absent déclaré après la préparation, le remplaçant reçoit le rappel, annuler remet tout', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2027-01-04');

  const textile = lignes(db, `
    SELECT t.cle, t.jour, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'textiles' AND t.etat = 'prévu' ORDER BY t.jour LIMIT 1`)[0];
  const { jour, titulaire } = textile;

  assert.equal(new Date(`${jour}T12:00:00Z`).getUTCDay(), 6);
  livraison(db, {
    cle: cleRappelTextiles(jour, titulaire), obligation: 'laundry', kind: 'turn_nudge', membre: IDENTIFIANT[titulaire],
    jour, corps: laundryText(titulaire), etat: `${titulaire}|${jour}`, depuis: '10:00'
  });

  const resultat = outil(db, 'declare_absence', { debut: jour, fin: jour }, contexte(titulaire, jour));

  assert.equal(resultat.saved, true, JSON.stringify(resultat));

  const remplacant = lignes(db, 'SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = ?', textile.cle)[0].titulaire;

  assert.notEqual(remplacant, titulaire);

  const apres = livraisons(db);
  const ancien = apres.find((ligne) => ligne.cle === cleRappelTextiles(jour, titulaire));
  const nouveau = apres.find((ligne) => ligne.cle === cleRappelTextiles(jour, remplacant));

  assert.deepEqual([ancien.status, ancien.raison], ['skipped', 'no_longer_needed']);
  assert.equal(nouveau.status, 'planned');
  assert.equal(nouveau.body, laundryText(remplacant));
  assert.equal(nouveau.membre, IDENTIFIANT[remplacant]);

  // Annulation : le rappel de l'absent est rétabli, celui du remplaçant écarté.
  assert.equal(outil(db, 'cancel_absence', {}, contexte(titulaire, jour)).cancelled, true);

  const fin = livraisons(db);

  assert.equal(fin.find((ligne) => ligne.cle === cleRappelTextiles(jour, titulaire)).status, 'planned');
  assert.equal(fin.find((ligne) => ligne.cle === cleRappelTextiles(jour, remplacant)).status, 'skipped');
});

test('textiles : un rappel déjà parti reste à l absent, le texte dit les textiles, accorde le verbe et ne propose pas d échange', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2027-01-04');

  const { jour, titulaire } = lignes(db, `
    SELECT t.jour, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'textiles' AND t.etat = 'prévu' ORDER BY t.jour LIMIT 1`)[0];

  livraison(db, {
    cle: cleRappelTextiles(jour, titulaire), obligation: 'laundry', kind: 'turn_nudge', membre: IDENTIFIANT[titulaire],
    jour, statut: 'sent', corps: laundryText(titulaire), etat: `${titulaire}|${jour}`, depuis: '10:00'
  });

  const resultat = outil(db, 'declare_absence', { debut: jour, fin: jour }, contexte(titulaire, jour));

  assert.equal(resultat.saved, true);
  assert.match(resultat.message, /Les textiles du samedi \d+ janvier restent à toi, le rappel est déjà parti\./);
  // E03 : les accords ne couvrent que les volets et le grand ménage, aucune proposition d'échange pour les textiles.
  assert.ok(!/échange/.test(resultat.message), resultat.message);
  aucunDeuxPoints(resultat.message);
  assert.equal(laundryText('Bruno'), 'Bruno, cette semaine c\'est à toi de laver les textiles de la maison, à faire aujourd\'hui au plus tard.');
});

test('annuler une absence déjà commencée la raccourcit jusqu à la veille, une absence qui commence aujourd hui est annulée entièrement', () => {
  const db = base();

  passer(db, '2026-12-28');

  const declaree = outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-31' }, contexte('Bruno', '2026-12-28'));

  assert.equal(declaree.saved, true);

  // Le 30, l'absence est en cours : elle est raccourcie jusqu'au 29, les jours passés restent.
  const raccourcie = outil(db, 'cancel_absence', {}, contexte('Bruno', '2026-12-30'));

  assert.equal(raccourcie.cancelled, true, JSON.stringify(raccourcie));
  assert.equal(raccourcie.shortened, true);
  assert.match(raccourcie.message, /ton absence du lundi 28 décembre au jeudi 31 décembre est raccourcie, elle s'arrête le mardi 29 décembre inclus et tu es de retour aujourd'hui/);
  assert.match(raccourcie.message, /Les jours déjà passés restent comptés comme des jours d'absence/);
  aucunDeuxPoints(raccourcie.message);

  const absences = lireAbsences(db);

  assert.deepEqual(absences.map((a) => [a.debut, a.fin]), [['2026-12-28', '2026-12-29']]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 2);

  const suivi = lignes(db, 'SELECT absence_id, annulee_le, remplacee_par FROM fo_absences_suivi ORDER BY absence_id');

  assert.ok(suivi[0].annulee_le);
  assert.equal(suivi[0].remplacee_par, suivi[1].absence_id);
  assert.equal(suivi[1].annulee_le, null);

  // Rien de plus à annuler : l'absence raccourcie est finie.
  const encore = outil(db, 'cancel_absence', {}, contexte('Bruno', '2026-12-30'));

  assert.equal(encore.cancelled, false);
  assert.equal(encore.refusal, 'absence_inconnue');

  // Le retour est relevé à la fin raccourcie : le 29 est le dernier jour d'absence.
  assert.equal(absentLe(absences, 'Bruno', '2026-12-29'), true);
  assert.equal(absentLe(absences, 'Bruno', '2026-12-30'), false);

  // Qui commence aujourd'hui : annulée entièrement, aucune nouvelle ligne.
  const db2 = base();
  const du = outil(db2, 'declare_absence', { debut: '2026-12-30', fin: '2027-01-02' }, contexte('Chris', '2026-12-30'));
  const entiere = outil(db2, 'cancel_absence', {}, contexte('Chris', '2026-12-30'));

  assert.equal(du.saved, true);
  assert.equal(entiere.cancelled, true);
  assert.equal(entiere.shortened, undefined);
  assert.match(entiere.message, /C'est annulé, je ne compte plus ton absence du mercredi 30 décembre au samedi 2 janvier 2027/);
  assert.deepEqual(lireAbsences(db2), []);
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 1);

  // La description de l'outil le dit.
  const description = absenceToolDeclarations(31).find((declaration) => declaration.name === 'cancel_absence').description;

  assert.match(description, /raccourcie jusqu’à la veille d’aujourd’hui/);
  assert.match(description, /les jours déjà passés restent des jours d’absence/);
});

test('une absence déjà terminée ne se modifie plus, une absence en cours se modifie en gardant son début', () => {
  const db = base();
  const dec = (extra) => declarerAbsence(db, {
    membreId: 2, debut: '2027-01-02', fin: '2027-01-05', cle: 'k1', stamp: '2026-12-28T10:00:00+01:00',
    aujourdhui: '2026-12-28', dureeMax: 31, ...extra
  });
  const premiere = dec({});

  // Après la fin (le 10 janvier) : refus, même avec le même début.
  assert.throws(
    () => dec({ debut: '2027-01-02', fin: '2027-01-12', cle: 'k2', aujourdhui: '2027-01-10', remplaceId: premiere.absenceId }),
    (erreur) => erreur instanceof RefusAbsence && erreur.code === 'absence_terminee'
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 1);
  assert.equal(lireAbsences(db)[0].fin, '2027-01-05');

  // En cours (le 3 janvier) : permis avec le même début.
  const modifiee = dec({ debut: '2027-01-02', fin: '2027-01-08', cle: 'k3', aujourdhui: '2027-01-03', remplaceId: premiere.absenceId });

  assert.notEqual(modifiee.absenceId, premiere.absenceId);
  assert.equal(lireAbsences(db)[0].fin, '2027-01-08');

  // Par l'outil, le refus a un texte fixe.
  const db2 = base();
  const faite = outil(db2, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-30' }, contexte('Bruno', '2026-12-28'));
  const refus = outil(db2, 'declare_absence', { debut: '2026-12-29', fin: '2027-01-05', replaces_id: faite.absence_id }, contexte('Bruno', '2027-01-02'));

  assert.equal(refus.saved, false);
  assert.equal(refus.refusal, 'absence_terminee');
  assert.equal(refus.message, 'Cette absence est déjà terminée, je ne peux plus la modifier.');
});

test('un tour déjà rappelé au remplaçant lui reste quand l absence est annulée ou raccourcie, les autres reviennent', () => {
  const db = base();

  passer(db, '2026-12-28');
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2027-01-01' }, contexte('Bruno', '2026-12-28')).saved, true);

  const reattribues = lignes(db, `
    SELECT t.id, t.cle, t.jour, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'volets' AND EXISTS (SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND e.cle LIKE 'absence:%')
    ORDER BY t.jour`);

  assert.ok(reattribues.length >= 2, JSON.stringify(reattribues));

  const dernier = reattribues[reattribues.length - 1];
  const premier = reattribues[0];

  // Le rappel du dernier est déjà parti à celui qui l'a repris.
  livraison(db, {
    cle: cleVeille(dernier.jour, dernier.titulaire), obligation: 'shutters', kind: 'calendar_reminder',
    membre: IDENTIFIANT[dernier.titulaire], jour: '2026-12-28', statut: 'sent'
  });

  assert.equal(outil(db, 'cancel_absence', {}, contexte('Bruno', '2026-12-28')).cancelled, true);

  const titulaires = titulairesVolets(db);

  assert.equal(titulaires[premier.jour], 'Bruno');
  assert.equal(titulaires[dernier.jour], dernier.titulaire);
  // La réattribution du dernier n'est pas révoquée : aucun événement d'annulation pour lui.
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE tour_id = ? AND cle LIKE 'annule:absence:%'", dernier.id).length, 0);
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE tour_id = ? AND cle LIKE 'annule:absence:%'", premier.id).length, 1);

  // L'entretien suivant ne change rien non plus.
  const avant = JSON.stringify(lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle'));

  passer(db, '2026-12-28', '10:30:00');
  assert.equal(JSON.stringify(lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle')), avant);
});

test('fonction éteinte : l entretien ne touche à aucun tour déjà passé à un présent, ni aux messages', () => {
  const db = base();

  allumerMessages(db);
  passer(db, '2026-12-28');
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2027-01-01' }, contexte('Bruno', '2026-12-28')).saved, true);

  const photo = () => JSON.stringify([
    lignes(db, 'SELECT cle, titulaire_id, etat FROM tr_tours ORDER BY cle'),
    lignes(db, 'SELECT cle, action FROM tr_evenements ORDER BY id'),
    livraisons(db)
  ]);
  const allumee = photo();

  db.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'absences'").run();

  const resume = passer(db, '2026-12-28', '12:00:00');

  assert.equal(resume.absences, undefined);
  assert.deepEqual(resume.erreurs, []);
  assert.equal(photo(), allumee);
  assert.equal(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").length, 0);

  // Rallumée, l'absence en vigueur est toujours respectée, sans rien défaire.
  db.prepare("UPDATE sw_fonctions SET allumee = 1 WHERE nom = 'absences'").run();
  passer(db, '2026-12-28', '12:10:00');
  assert.equal(photo(), allumee);
});

test('efface mes données : les dates d absence sont effacées sans supprimer de ligne, le texte l annonce, rien ne change sans absence', () => {
  const db = base();

  initializeDataErasure(db);
  passer(db, '2026-12-28');
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-29', fin: '2026-12-31' }, contexte('Bruno')).saved, true);
  const reattribuesAvant = lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'absence:%'").length;

  assert.ok(reattribuesAvant >= 1);
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-30', fin: '2026-12-31' }, contexte('Chris')).saved, true);
  assert.match(lignes(db, "SELECT result_json FROM hk_tool_actions WHERE tool_name = 'declare_absence' AND owner_jid = ?", JID.Bruno)[0].result_json, /29 décembre/);

  const maintenant = new Date('2026-12-28T10:00:00Z');
  const demande = handleErasure(db, { text: 'efface mes données', memberId: 2, chatKeys: [JID.Bruno], now: maintenant });

  assert.equal(demande.reply, ERASE_TEXTS.confirmAbsences);
  aucunDeuxPoints(ERASE_TEXTS.confirmAbsences);
  aucunDeuxPoints(ERASE_TEXTS.doneAbsences);

  const fait = handleErasure(db, { text: 'oui efface', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + 60_000) });

  assert.equal(fait.erased, true);
  assert.equal(fait.reply, ERASE_TEXTS.doneAbsences);
  assert.equal(fait.counts.absences, 1);

  // L'absence effacée ne compte plus : à l'entretien suivant, les tours qu'elle avait déplacés (pas encore rappelés) reviennent.
  passer(db, '2026-12-28', '10:30:00');
  assert.ok(lignes(db, "SELECT * FROM tr_evenements WHERE cle LIKE 'annule:absence:%'").length >= 1);

  // Aucune ligne supprimée ; les dates de Bruno sont neutres et l'absence ne compte plus ; celle de Chris est intacte.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 2);
  assert.deepEqual(
    lignes(db, 'SELECT member_id, debut, fin, source FROM fo_absences ORDER BY id'),
    [{ member_id: 2, debut: '0001-01-01', fin: '0001-01-01', source: 'effacée' },
      { member_id: 3, debut: '2026-12-30', fin: '2026-12-31', source: 'déclaration' }]
  );
  assert.deepEqual(lireAbsences(db).map((a) => a.membre), ['Chris']);
  assert.ok(lignes(db, 'SELECT annulee_le FROM fo_absences_suivi WHERE absence_id = 1')[0].annulee_le);
  assert.equal(lignes(db, "SELECT result_json FROM hk_tool_actions WHERE tool_name = 'declare_absence' AND owner_jid = ?", JID.Bruno)[0].result_json, '{}');
  assert.match(lignes(db, "SELECT result_json FROM hk_tool_actions WHERE tool_name = 'declare_absence' AND owner_jid = ?", JID.Chris)[0].result_json, /30 décembre/);
  assert.deepEqual(lignes(db, 'SELECT member_id, absences FROM hk_erasure_log'), [{ member_id: 2, absences: 1 }]);

  // Rejouer n'efface plus rien et reprend le texte d'avant ; une personne sans absence aussi.
  const encore = handleErasure(db, { text: 'efface mes données', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + 120_000) });

  assert.equal(encore.reply, ERASE_TEXTS.confirm);

  const rejoue = handleErasure(db, { text: 'oui efface', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + 180_000) });

  assert.equal(rejoue.reply, ERASE_TEXTS.done);
  assert.equal(rejoue.counts.absences, undefined);
  assert.equal(handleErasure(db, { text: 'efface mes données', memberId: 1, chatKeys: [JID.Alex], now: maintenant }).reply, ERASE_TEXTS.confirm);
});

// ------------------------------------------------------------
// Effacement des clés du suivi (INV-11) : conversation WhatsApp, empreinte des dates, jour du retour
// ------------------------------------------------------------

const SANS_TRACE = (cle) => !/3360000|raccourcie|2026-12|2027-01|absence:|[0-9a-f]{16}/.test(cle);
const suivi = (db) => lignes(db, 'SELECT absence_id, cle, annulee_le, annulee_par FROM fo_absences_suivi ORDER BY absence_id');

function absencesDeTrois(db) {
  const cle = (nom, id) => ({ messageKey: `${JID[nom]}:${id}` });

  passer(db, '2026-12-28');
  // Bruno : une absence commencée (raccourcie le lendemain) et une absence à venir ; Chris : une absence.
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-28', fin: '2026-12-31' }, contexte('Bruno', '2026-12-28', cle('Bruno', 'AAA1'))).saved, true);
  assert.equal(outil(db, 'declare_absence', { debut: '2027-01-04', fin: '2027-01-06' }, contexte('Bruno', '2026-12-28', cle('Bruno', 'AAA2'))).saved, true);
  assert.equal(outil(db, 'declare_absence', { debut: '2026-12-30', fin: '2026-12-31' }, contexte('Chris', '2026-12-28', cle('Chris', 'BBB1'))).saved, true);

  const annulee = outil(db, 'cancel_absence', { absence_id: 1 }, contexte('Bruno', '2026-12-29', cle('Bruno', 'AAA3')));

  assert.equal(annulee.shortened, true, JSON.stringify(annulee));
}

test('efface mes données : les clés du suivi ne gardent ni la conversation, ni les dates, ni le jour du retour', () => {
  const db = base();

  initializeDataErasure(db);
  absencesDeTrois(db);

  // Avant : les clés de Bruno portent bien son identifiant de conversation, une empreinte et le jour du retour.
  const avant = suivi(db);
  const autresColonnes = lignes(db, 'SELECT declaree_par, cree_le, remplacee_par FROM fo_absences_suivi ORDER BY absence_id');

  assert.equal(avant.length, 4);
  assert.ok(avant.some((ligne) => ligne.cle.includes('33600000002')), 'conversation');
  assert.ok(avant.some((ligne) => ligne.cle.startsWith('raccourcie:') && ligne.cle.endsWith(':2026-12-29')), 'jour du retour');

  const maintenant = new Date('2026-12-29T10:00:00Z');

  handleErasure(db, { text: 'efface mes données', memberId: 2, chatKeys: [JID.Bruno], now: maintenant });

  const fait = handleErasure(db, { text: 'oui efface', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + 60_000) });

  assert.equal(fait.erased, true);
  assert.equal(fait.counts.absences, 3);

  const apres = suivi(db);
  const bruno = apres.filter((ligne) => ligne.absence_id !== 3);
  const chris = apres.find((ligne) => ligne.absence_id === 3);

  // Bruno : valeur neutre et unique pour chaque ligne (anciennes, raccourcie, à venir), rien qui rappelle l'ancienne clé.
  assert.equal(bruno.length, 3);
  assert.deepEqual(bruno.map((ligne) => ligne.cle), bruno.map((ligne) => `efface-${ligne.absence_id}`));
  assert.equal(new Set(apres.map((ligne) => ligne.cle)).size, apres.length, 'toutes les clés restent uniques');
  assert.ok(bruno.every((ligne) => SANS_TRACE(ligne.cle) && ligne.annulee_le), 'neutres et annulées');

  // Chris : intact.
  assert.deepEqual(chris, avant.find((ligne) => ligne.absence_id === 3));
  assert.ok(chris.cle.includes('33600000003'));

  // Les autres colonnes ne changent pas (déclarant, création, remplacement) et aucune ligne n'est supprimée.
  assert.deepEqual(
    lignes(db, 'SELECT absence_id, declaree_par, cree_le, remplacee_par FROM fo_absences_suivi ORDER BY absence_id'),
    avant.map((ligne, rang) => ({ absence_id: ligne.absence_id, ...autresColonnes[rang] }))
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences_suivi').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fo_absences').get().n, 4);

  // Aucune trace dans toute la table pour Bruno, y compris ce qui en a été dérivé.
  const tout = JSON.stringify(lignes(db, 'SELECT * FROM fo_absences_suivi WHERE declaree_par = 2'));

  assert.ok(!tout.includes('33600000002') && !tout.includes('AAA'), tout);
});

test('efface mes données : rejouer ne change rien, ni les clés, ni le journal d\'effacement des absences', () => {
  const db = base();

  initializeDataErasure(db);
  absencesDeTrois(db);

  const maintenant = new Date('2026-12-29T10:00:00Z');
  const efface = (decalage) => {
    handleErasure(db, { text: 'efface mes données', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + decalage) });

    return handleErasure(db, { text: 'oui efface', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + decalage + 1000) });
  };

  efface(0);

  const photo = () => JSON.stringify([suivi(db), lignes(db, 'SELECT * FROM fo_absences ORDER BY id')]);
  const apres = photo();
  const encore = efface(60_000);

  assert.equal(encore.erased, true);
  assert.equal(encore.counts.absences, undefined, 'rien de plus à effacer');
  assert.equal(photo(), apres);
  assert.deepEqual(lignes(db, 'SELECT member_id, absences FROM hk_erasure_log ORDER BY id'), [
    { member_id: 2, absences: 3 }, { member_id: 2, absences: 0 }
  ]);
});

test('efface mes données : une personne sans absence ne touche à aucune clé', () => {
  const db = base();

  initializeDataErasure(db);
  absencesDeTrois(db);

  const avant = suivi(db);
  const maintenant = new Date('2026-12-29T10:00:00Z');

  handleErasure(db, { text: 'efface mes données', memberId: 1, chatKeys: [JID.Alex], now: maintenant });
  assert.equal(handleErasure(db, { text: 'oui efface', memberId: 1, chatKeys: [JID.Alex], now: new Date(maintenant.getTime() + 1000) }).erased, true);
  assert.deepEqual(suivi(db), avant);
});

test('effacerAbsencesDuMembre : les clés d\'un effacement d\'avant ce code sont rendues neutres au prochain effacement', () => {
  const db = base();

  absencesDeTrois(db);

  // État laissé par l'ancien code : dates et source effacées, absence annulée, mais clé gardée.
  db.prepare("UPDATE fo_absences SET debut = '0001-01-01', fin = '0001-01-01', source = 'effacée' WHERE member_id = 2").run();
  db.prepare("UPDATE fo_absences_suivi SET annulee_le = 'x', annulee_par = 2 WHERE absence_id != 3 AND annulee_le IS NULL").run();
  assert.ok(suivi(db).some((ligne) => ligne.cle.includes('33600000002')));

  // Aucune absence à effacer (toutes le sont déjà) : le nombre est 0, les clés sont tout de même rendues neutres.
  assert.equal(effacerAbsencesDuMembre(db, { membreId: 2, stamp: '2026-12-29T10:00:00Z' }), 0);
  assert.ok(suivi(db).filter((ligne) => ligne.absence_id !== 3).every((ligne) => ligne.cle === `efface-${ligne.absence_id}`));
  assert.ok(suivi(db).find((ligne) => ligne.absence_id === 3).cle.includes('33600000003'));

  // Rejouer ne change rien.
  const photo = JSON.stringify(suivi(db));

  assert.equal(effacerAbsencesDuMembre(db, { membreId: 2, stamp: '2026-12-29T11:00:00Z' }), 0);
  assert.equal(JSON.stringify(suivi(db)), photo);
});

test('effacerAbsencesDuMembre : sans table de suivi, sans table d\'absences ou sans absence, rien ne bouge', () => {
  const db = base();

  assert.equal(effacerAbsencesDuMembre(db, { membreId: 2, stamp: 'x' }), 0);

  db.exec('DROP TRIGGER IF EXISTS fo_absences_suivi_pas_de_suppression; DROP TABLE fo_absences_suivi');
  assert.equal(effacerAbsencesDuMembre(db, { membreId: 2, stamp: 'x' }), 0);
});

test('efface mes données : aucun changement de schéma pendant l\'effacement (la colonne vient de la migration)', () => {
  const db = base();

  initializeDataErasure(db);
  absencesDeTrois(db);

  const schema = () => JSON.stringify(lignes(db, "SELECT name, sql FROM sqlite_master WHERE name LIKE 'hk_erasure%' ORDER BY name"));
  const avant = schema();
  const maintenant = new Date('2026-12-29T10:00:00Z');

  handleErasure(db, { text: 'efface mes données', memberId: 2, chatKeys: [JID.Bruno], now: maintenant });
  assert.equal(handleErasure(db, { text: 'oui efface', memberId: 2, chatKeys: [JID.Bruno], now: new Date(maintenant.getTime() + 1000) }).counts.absences, 3);
  assert.equal(schema(), avant);
  assert.deepEqual(lignes(db, 'SELECT member_id, absences FROM hk_erasure_log'), [{ member_id: 2, absences: 3 }]);
});
