// E04 tranche T2 : le grand ménage est réparti entre les présents (fonction absences_grand_menage, ancien nom
// absences.cleaning), et l'administratrice est alertée quand un cycle ne peut pas être réparti. Ce fichier prouve :
//  - la fonction pure presentsDuCycle (les deux valeurs de la règle absences.grand_menage, absence partielle) ;
//  - la répartition à deux présents : une grosse et une petite chacun, la serpillière jamais sans l'aspirateur ;
//  - le gel par l'entretien : fonction éteinte ou sans ligne, rien ne change ; allumée, l'absent n'a aucun tour ;
//    un cycle déjà figé ne bouge pas ; deux passages de suite n'écrivent rien de plus ;
//  - l'alerte à l'administratrice (une fois, sans deux-points, seulement fonction allumée) ;
//  - les textes de l'outil d'absence, la ligne « tâches sans titulaire » de la page d'état ;
//  - une simulation reproductible (graine fixe) sur quatre cycles avec des absences tirées au hasard.
// Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  absencesGrandMenageActives, absencesGrandMenagePourCalcul
} from '../src/absencesFonction.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { chargerFonctions } from '../src/fonctions.js';
import { statusReport } from '../src/systemReport.js';
import { createWaSortie } from '../src/waSortie.js';
import { declarerAbsence } from '../src/tours/absences.js';
import { lireMembres, lireTours } from '../src/tours/donnees.js';
import { entretenir } from '../src/tours/entretien.js';
import { envoyerAlertesGel } from '../src/tours/demarrage.js';
import { calculerTours } from '../src/tours/gel.js';
import { descriptionCycle } from '../src/tours/jours.js';
import { enumererRepartitions, repartirCycle, tachesDuCycle } from '../src/tours/grandMenage.js';
import { presentsDuCycle } from '../src/tours/presences.js';
import { OB_SCHEMA } from './obligationsHelpers.js';
import { MEMBRES, reglesDepot } from './toursHelpers.js';
import { baseDeTest } from './toursService.test.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00', reglesUtilisees = regles) => entretenir(db, {
  regles: reglesUtilisees, jour, maintenant: `${jour}T${heure}+01:00`
});
const NOMS = ['Alex', 'Bruno', 'Chris'];
const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

function allumer(db, ...noms) {
  for (const nom of noms) {
    db.prepare("INSERT OR REPLACE INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x')").run(nom);
  }
}

// Base des tours (bascule active, trois membres) ; `fonctions` : celles qui sont allumées.
function base(fonctions = []) {
  const db = baseDeTest();

  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);
  allumer(db, ...fonctions);

  return db;
}

// Même base, avec les tables des obligations, des outils et des envois (outil d'absence, page d'état).
function baseComplete(fonctions = []) {
  const db = base(fonctions);

  initializeHouseholdTools(db);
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

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  return db;
}

const absence = (db, nom, debut, fin, cle = `essai:${nom}:${debut}`, aujourdhui = '2026-12-28') => declarerAbsence(db, {
  membreId: ID[nom], debut, fin, cle, stamp: `${aujourdhui}T09:00:00+01:00`, aujourdhui, dureeMax: 31
});
const toursDuCycle = (db, dimanche) => lignes(db, `
  SELECT t.tache, m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE t.cle LIKE ? ORDER BY t.tache
`, `gm:${dimanche}:%`);
const parMembre = (tours) => Object.fromEntries(NOMS.map((nom) => [nom, tours.filter((t) => t.titulaire === nom).map((t) => t.tache).sort()]));
const GROSSES = ['bathroom', 'kitchen', 'common'];
const PETITES = ['toilets', 'vacuum_deep', 'mop'];

// ============================================================
// Fonction pure : qui est dans la répartition d'un cycle
// ============================================================

test('presentsDuCycle : semaine entière, jour d\'échéance, absence partielle, liste inchangée sans absence', () => {
  const cycle = { dimanche: '2027-01-10', echeance: '2027-01-16' };
  const semaine = [{ membre: 'M2', debut: '2027-01-10', fin: '2027-01-16' }];
  const partielle = [{ membre: 'M2', debut: '2027-01-11', fin: '2027-01-16' }];
  const echeance = [{ membre: 'M2', debut: '2027-01-16', fin: '2027-01-20' }];

  assert.equal(presentsDuCycle(MEMBRES, [], cycle, 'semaine_entiere'), MEMBRES);
  assert.deepEqual(presentsDuCycle(MEMBRES, semaine, cycle, 'semaine_entiere'), ['M1', 'M3']);
  // Absent du lundi au samedi seulement : présent le dimanche, donc dans la répartition (Q-GM1).
  assert.deepEqual(presentsDuCycle(MEMBRES, partielle, cycle, 'semaine_entiere'), MEMBRES);
  // Les bornes sont incluses : absent jusqu'à la veille de l'échéance, présent le jour de l'échéance.
  assert.deepEqual(presentsDuCycle(MEMBRES, [{ membre: 'M2', debut: '2027-01-08', fin: '2027-01-15' }], cycle, 'semaine_entiere'), MEMBRES);
  assert.deepEqual(presentsDuCycle(MEMBRES, echeance, cycle, 'jour_echeance'), ['M1', 'M3']);
  assert.deepEqual(presentsDuCycle(MEMBRES, semaine, cycle, 'jour_echeance'), ['M1', 'M3']);
  assert.deepEqual(presentsDuCycle(MEMBRES, partielle, cycle, 'jour_echeance'), ['M1', 'M3']);
  assert.deepEqual(presentsDuCycle(MEMBRES, [{ membre: 'M2', debut: '2027-01-10', fin: '2027-01-15' }], cycle, 'jour_echeance'), MEMBRES);
  // Mode inconnu : fermé, tout le monde reste.
  assert.deepEqual(presentsDuCycle(MEMBRES, semaine, cycle, 'autre'), MEMBRES);
  assert.deepEqual(presentsDuCycle(MEMBRES, semaine, cycle, undefined), MEMBRES);
  // Échéance avancée (fête) : la semaine s'arrête à l'échéance du cycle.
  const avance = { dimanche: '2026-12-27', echeance: '2026-12-31' };

  assert.deepEqual(presentsDuCycle(MEMBRES, [{ membre: 'M1', debut: '2026-12-27', fin: '2026-12-31' }], avance, 'semaine_entiere'), ['M2', 'M3']);
});

test('la règle absences.grand_menage est dans le fichier de règles du dépôt', () => {
  assert.equal(regles.absences.grand_menage.valeur, 'semaine_entiere');
  assert.ok(regles.absences.grand_menage.pourquoi.length > 20);
});

// ============================================================
// Répartition à deux présents
// ============================================================

const cycleDu = (dimanche) => descriptionCycle(regles, dimanche);
const verifier = (repartition) => {
  const membres = [...new Set(Object.values(repartition).filter(Boolean))];

  for (const membre of membres) {
    assert.equal(GROSSES.filter((code) => repartition[code] === membre).length, 1, JSON.stringify(repartition));
    assert.equal(PETITES.filter((code) => repartition[code] === membre).length, 1, JSON.stringify(repartition));
  }

  // La serpillière (apres : aspirateur) n'est jamais attribuée sans l'aspirateur.
  if (repartition.mop !== null) assert.notEqual(repartition.vacuum_deep, null, JSON.stringify(repartition));
};

test('deux présents : 36 répartitions possibles dont certaines laissent la serpillière sans aspirateur, le contrôle les écarte toutes', () => {
  const taches = tachesDuCycle(regles, '2027-01-16');
  const toutes = enumererRepartitions(taches, ['A', 'B']);
  const sansAspirateur = toutes.filter((r) => r.mop !== null && r.vacuum_deep === null);

  assert.equal(toutes.length, 36);
  assert.ok(sansAspirateur.length > 0, 'le cas existe dans l\'énumération');

  // Sans le contrôle (comportement d'avant), la répartition retenue reste libre de ce défaut ; avec lui, jamais.
  // Parcours : 40 historiques différents (cycles précédents tirés avec les trois paires de présents).
  const paires = [['Alex', 'Bruno'], ['Alex', 'Chris'], ['Bruno', 'Chris']];
  let tours = [];
  let retenues = 0;

  for (let rang = 0; rang < 40; rang += 1) {
    const dimanche = new Date(Date.UTC(2027, 0, 10) + rang * 14 * 86_400_000).toISOString().slice(0, 10);
    const cycle = cycleDu(dimanche);
    const membres = paires[(rang * 7 + (rang >> 1)) % paires.length];
    const resultat = repartirCycle({
      regles, cycle, membres, tours, le: cycle.gel, bascule: '2026-12-24', exigerApres: true
    });

    assert.equal(resultat.ok, true, `cycle ${dimanche}`);
    assert.equal(resultat.restantes.length, 2);
    verifier(resultat.repartition);
    retenues += 1;
    tours = [...tours, ...Object.entries(resultat.repartition).filter(([, m]) => m).map(([tache, titulaire]) => ({
      cle: `gm:${dimanche}:${tache}`, tache, genre: 'grand ménage', dimanche, jour: cycle.echeance, titulaire, auteur: null, etat: 'fait', origine: 'moteur'
    }))];
  }

  assert.equal(retenues, 40);
});

test('exigerApres éteint (défaut) : la répartition est celle d\'avant, à trois membres comme à deux', () => {
  const cycle = cycleDu('2027-01-10');
  const entree = { regles, cycle, tours: [], le: cycle.gel, bascule: '2026-12-24' };
  const sans = repartirCycle({ ...entree, membres: NOMS });
  const avec = repartirCycle({ ...entree, membres: NOMS, exigerApres: true });

  assert.deepEqual(avec, sans);
  assert.equal(sans.restantes.length, 0);
});

// ============================================================
// Le calcul complet (gel.js)
// ============================================================

test('calculerTours : sans liste d\'absences du grand ménage ou avec une liste vide, même résultat qu\'avant', () => {
  const db = base();
  const tours = lireTours(db);
  const entree = { regles, membres: NOMS, tours, le: '2026-12-28', bascule: '2026-12-24' };
  const avant = calculerTours(entree);
  const vide = calculerTours({ ...entree, absencesGrandMenage: [] });
  const sansRegle = calculerTours({
    ...entree,
    regles: { ...regles, absences: { duree_max: regles.absences.duree_max } },
    absencesGrandMenage: [{ membre: 'Chris', debut: '2027-01-10', fin: '2027-01-16' }]
  });
  const repartitions = (calcul) => JSON.stringify(calcul.cycles.map((c) => [c.dimanche, c.repartition ?? null, c.ok ?? null]));

  assert.equal(repartitions(vide), repartitions(avant));
  // Règle absente : fermé, tout le monde est réparti.
  assert.equal(repartitions(sansRegle), repartitions(avant));
  assert.equal(JSON.stringify(avant.lacunes), JSON.stringify(vide.lacunes));
});

test('calculerTours : l\'absent de la semaine n\'est pas réparti, les cycles d\'avant et déjà posés ne bougent pas', () => {
  const db = base();
  const tours = lireTours(db);
  const calcul = calculerTours({
    regles, membres: NOMS, tours, le: '2026-12-28', bascule: '2026-12-24',
    absencesGrandMenage: [{ membre: 'Chris', debut: '2027-01-10', fin: '2027-01-16' }]
  });
  const cycle = calcul.cycles.find((c) => c.dimanche === '2027-01-10');

  assert.equal(cycle.ok, true);
  assert.deepEqual(Object.values(cycle.repartition).filter(Boolean).length, 4);
  assert.ok(!Object.values(cycle.repartition).includes('Chris'));
  assert.equal(cycle.restantes.length, 2);
  // Le cycle du 27/12 existe déjà (importé) : son résultat est celui des tours posés.
  assert.equal(calcul.cycles.find((c) => c.dimanche === '2026-12-27')?.existant ?? true, true);
});

// ============================================================
// Gel par l'entretien
// ============================================================

test('fonction sans ligne ou éteinte : un absent de la semaine reste dans la répartition (6 tours, comme avant)', () => {
  for (const fonctions of [[], ['absences']]) {
    const db = base(fonctions);

    absence(db, 'Chris', '2027-01-10', '2027-01-16');

    const resume = passer(db, '2026-12-28');

    assert.deepEqual(resume.erreurs, []);
    assert.deepEqual(resume.cycles_ecrits.map((c) => c.dimanche), ['2027-01-10']);
    assert.equal(toursDuCycle(db, '2027-01-10').length, 6);
    assert.ok(toursDuCycle(db, '2027-01-10').some((t) => t.titulaire === 'Chris'));
  }
});

test('fonction allumée : l\'absent toute la semaine n\'a aucun tour, les deux autres ont une grosse et une petite', () => {
  const db = base(['absences', 'absences_grand_menage']);

  absence(db, 'Chris', '2027-01-10', '2027-01-16');
  assert.equal(absencesGrandMenageActives(db), true);

  const resume = passer(db, '2026-12-28');
  const tours = toursDuCycle(db, '2027-01-10');
  const par = parMembre(tours);

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(resume.alertes, []);
  assert.equal(tours.length, 4);
  assert.deepEqual(par.Chris, []);

  for (const nom of ['Alex', 'Bruno']) {
    assert.equal(par[nom].filter((t) => GROSSES.includes(t)).length, 1, nom);
    assert.equal(par[nom].filter((t) => PETITES.includes(t)).length, 1, nom);
  }

  const cles = tours.map((t) => t.tache);

  // Les tâches restantes n'ont pas de tour : ni prévues, ni ratées, ni comptées.
  assert.ok(!(cles.includes('mop') && !cles.includes('vacuum_deep')));
  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_tours WHERE cle LIKE 'gm:2027-01-10:%' AND etat != 'prévu'")[0].n, 0);

  // Deux passages de plus : rien n'est écrit.
  const avant = JSON.stringify(lignes(db, 'SELECT * FROM tr_tours ORDER BY id'));
  const evenements = lignes(db, 'SELECT COUNT(*) AS n FROM tr_evenements')[0].n;

  assert.deepEqual(passer(db, '2026-12-28', '10:05:00').cycles_ecrits, []);
  assert.deepEqual(passer(db, '2026-12-28', '10:10:00').cycles_ecrits, []);
  assert.equal(JSON.stringify(lignes(db, 'SELECT * FROM tr_tours ORDER BY id')), avant);
  assert.equal(lignes(db, 'SELECT COUNT(*) AS n FROM tr_evenements')[0].n, evenements);
});

test('fonction allumée, absence partielle : le membre reste dans la répartition (6 tours)', () => {
  const db = base(['absences', 'absences_grand_menage']);

  absence(db, 'Chris', '2027-01-11', '2027-01-16');
  passer(db, '2026-12-28');
  assert.equal(toursDuCycle(db, '2027-01-10').length, 6);
});

test('fonction allumée mais sans absence : la répartition est celle d\'aujourd\'hui, octet pour octet', () => {
  const sans = base(['absences']);
  const avec = base(['absences', 'absences_grand_menage']);

  for (const jour of ['2026-12-28', '2027-01-11', '2027-01-25']) {
    passer(sans, jour);
    passer(avec, jour);
  }

  const etat = (db) => JSON.stringify(lignes(db, 'SELECT cle, tache, jour, titulaire_id, etat, origine FROM tr_tours ORDER BY cle'));

  assert.equal(etat(avec), etat(sans));
  assert.ok(toursDuCycle(avec, '2027-01-24').length === 6);
});

test('le jour d\'échéance : la valeur jour_echeance retire l\'absent ce seul jour', () => {
  const autre = structuredClone(regles);

  autre.absences.grand_menage.valeur = 'jour_echeance';

  const db = base(['absences', 'absences_grand_menage']);

  absence(db, 'Bruno', '2027-01-16', '2027-01-17');
  passer(db, '2026-12-28', '10:00:00', autre);
  assert.deepEqual(parMembre(toursDuCycle(db, '2027-01-10')).Bruno, []);
  assert.equal(toursDuCycle(db, '2027-01-10').length, 4);
});

test('une absence déclarée après le gel n\'a aucun effet sur un cycle déjà figé', () => {
  const db = base(['absences', 'absences_grand_menage']);

  passer(db, '2026-12-28');
  assert.equal(toursDuCycle(db, '2027-01-10').length, 6);
  absence(db, 'Chris', '2027-01-10', '2027-01-16', 'essai:tard', '2026-12-29');
  passer(db, '2026-12-29');
  assert.equal(toursDuCycle(db, '2027-01-10').length, 6);
  assert.ok(toursDuCycle(db, '2027-01-10').some((t) => t.titulaire === 'Chris'));
});

test('deux absents de la semaine : un seul présent, le cycle n\'est pas réparti et ce n\'est pas une alerte', () => {
  const db = base(['absences', 'absences_grand_menage']);

  absence(db, 'Chris', '2027-01-10', '2027-01-16');
  absence(db, 'Bruno', '2027-01-08', '2027-01-20');

  const resume = passer(db, '2026-12-28');

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(resume.alertes, []);
  assert.deepEqual(resume.cycles_ecrits, []);
  assert.equal(toursDuCycle(db, '2027-01-10').length, 0);
  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_cycles WHERE dimanche = '2027-01-10'")[0].n, 0);
});

// ============================================================
// Alerte à l'administratrice
// ============================================================

function foyerReduit(fonctions) {
  const db = base(fonctions);

  db.exec('ALTER TABLE members ADD COLUMN whatsapp_id TEXT');
  db.exec("UPDATE members SET whatsapp_id = '33600000001@s.whatsapp.net' WHERE id = 1");
  db.exec('UPDATE members SET active = 0 WHERE id > 1');

  return db;
}

const faussePasserelle = () => {
  const envois = [];

  return {
    envois,
    sortie: { envoyer: async (message) => { envois.push(message); return { etat: 'envoyé' }; } }
  };
};

test('trop peu de membres dans le foyer : une alerte, un seul message privé, sans deux-points', async () => {
  const db = foyerReduit(['absences', 'absences_grand_menage']);
  const resume = passer(db, '2026-12-28');
  const { envois, sortie } = faussePasserelle();

  assert.equal(resume.alertes.length, 1);
  assert.deepEqual(resume.alertes[0], { dimanche: '2027-01-10', raison: 'trop peu de membres présents' });

  const premier = await envoyerAlertesGel({ db, sortie, adminNom: 'Alex', resume, jour: '2026-12-28' });

  assert.equal(envois.length, 1);
  assert.equal(envois[0].cle, 'alerte-gel:2027-01-10:trop_peu_de_membres_presents');
  assert.equal(envois[0].chat, '33600000001@s.whatsapp.net');
  assert.equal(
    envois[0].content.text,
    'Bonjour Alex, le grand ménage du dimanche 10 janvier 2027 n\'a pas pu être réparti, il y a trop peu de membres présents. Rien n\'a été annoncé.'
  );
  aucunDeuxPoints(envois[0].content.text);
  assert.equal(premier[0].etat, 'envoyé');
});

test('l\'alerte passe par la file durable : repassée toutes les cinq minutes, elle ne part qu\'une fois', async () => {
  const db = foyerReduit(['absences', 'absences_grand_menage']);

  db.exec(`CREATE TABLE IF NOT EXISTS wa_sortie (
    cle TEXT PRIMARY KEY, chat TEXT NOT NULL, contenu_json TEXT, cree_le TEXT NOT NULL, etat TEXT NOT NULL, message_id TEXT)`);

  const partis = [];
  const sortie = createWaSortie({ db, sendMessage: async (chat, content) => { partis.push(content.text); return { key: { id: 'x' } }; } });

  for (const heure of ['10:00:00', '10:05:00', '10:10:00']) {
    const resume = passer(db, '2026-12-28', heure);

    await envoyerAlertesGel({ db, sortie, adminNom: 'Alex', resume, jour: '2026-12-28' });
  }

  assert.equal(partis.length, 1);
  assert.equal(lignes(db, 'SELECT COUNT(*) AS n FROM wa_sortie')[0].n, 1);
});

test('fonction éteinte : le même foyer réduit rend la même alerte au résumé, mais rien ne part (comme avant)', async () => {
  for (const fonctions of [[], ['absences']]) {
    const db = foyerReduit(fonctions);
    const resume = passer(db, '2026-12-28');
    const { envois, sortie } = faussePasserelle();

    assert.equal(resume.alertes.length, 1);
    assert.deepEqual(await envoyerAlertesGel({ db, sortie, adminNom: 'Alex', resume, jour: '2026-12-28' }), []);
    assert.equal(envois.length, 0);
  }
});

test('alerte : sans administratrice, sans passerelle ou sans numéro valide, rien ne part et rien ne plante', async () => {
  const db = foyerReduit(['absences', 'absences_grand_menage']);
  const resume = passer(db, '2026-12-28');
  const { envois, sortie } = faussePasserelle();

  assert.deepEqual(await envoyerAlertesGel({ db, sortie: null, adminNom: 'Alex', resume, jour: '2026-12-28' }), []);
  assert.deepEqual(await envoyerAlertesGel({ db, sortie, adminNom: null, resume, jour: '2026-12-28' }), []);
  assert.deepEqual(await envoyerAlertesGel({ db, sortie, adminNom: 'Inconnu', resume, jour: '2026-12-28' }), []);
  assert.deepEqual(await envoyerAlertesGel({ db, sortie, adminNom: 'Alex', resume: null, jour: '2026-12-28' }), []);
  assert.equal(envois.length, 0);
});

// ============================================================
// Interrupteur
// ============================================================

test('la fonction est dans la liste, éteinte sans ligne, et ne joue que si les absences et la bascule sont actives', () => {
  const liste = chargerFonctions();
  const entree = liste.find((f) => f.nom === 'absences_grand_menage');

  assert.deepEqual(entree.anciens, ['absences.cleaning']);

  const sansLigne = base(['absences']);
  const seule = base(['absences_grand_menage']);
  const les2 = base(['absences', 'absences_grand_menage']);
  const sansBascule = baseDeTest({ bascule: false });

  sansBascule.exec(`CREATE TABLE IF NOT EXISTS hk_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
    domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
    name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`);
  allumer(sansBascule, 'absences', 'absences_grand_menage');
  absence(les2, 'Chris', '2027-01-10', '2027-01-16');

  assert.equal(absencesGrandMenageActives(sansLigne), false);
  assert.equal(absencesGrandMenageActives(seule), false);
  assert.equal(absencesGrandMenageActives(sansBascule), false);
  assert.equal(absencesGrandMenageActives(les2), true);
  assert.deepEqual(absencesGrandMenagePourCalcul(sansLigne), []);
  assert.equal(absencesGrandMenagePourCalcul(les2).length, 1);
  assert.deepEqual(absencesGrandMenagePourCalcul({ prepare() { throw new Error('x'); } }), []);
  assert.equal(lireMembres(les2).membres.length, 3);
});

// ============================================================
// Textes de l'outil d'absence
// ============================================================

let compteur = 0;
const contexte = (nom, jour = '2026-12-28') => {
  compteur += 1;

  return {
    memberName: nom, ownerJid: `3360000000${ID[nom]}@s.whatsapp.net`, messageKey: `chat:T2${compteur}`, isGroup: false,
    writeEnabled: true, now: new Date(`${jour}T10:00:00+01:00`)
  };
};
const declarer = (db, nom, debut, fin) => executeHouseholdTool(db, 'declare_absence', { debut, fin }, contexte(nom));

test('outil d\'absence, fonction allumée : « tu ne seras pas dans la répartition » pour un cycle pas encore figé', () => {
  const db = baseComplete(['absences', 'absences_grand_menage']);
  const resultat = declarer(db, 'Chris', '2027-01-24', '2027-01-30');

  assert.equal(resultat.saved, true, JSON.stringify(resultat));
  assert.match(resultat.message, /Tu ne seras pas dans la répartition du grand ménage du dimanche 24 janvier 2027\./);
  assert.doesNotMatch(resultat.message, /ne change pas pour l'instant/);
  aucunDeuxPoints(resultat.message);
});

test('outil d\'absence : cycle déjà figé, absence partielle ou fonction éteinte gardent le texte d\'avant', () => {
  const db = baseComplete(['absences', 'absences_grand_menage']);

  passer(db, '2026-12-28');

  // Cycle du 10/01 déjà écrit.
  const fige = declarer(db, 'Chris', '2027-01-10', '2027-01-16');

  assert.match(fige.message, /Ton grand ménage de la semaine du dimanche 10 janvier 2027 ne change pas pour l'instant\./);
  assert.doesNotMatch(fige.message, /répartition/);

  // Absence qui ne couvre pas toute la semaine du 24/01.
  const partielle = declarer(db, 'Bruno', '2027-01-25', '2027-01-30');

  assert.match(partielle.message, /Ton grand ménage de la semaine du dimanche 24 janvier 2027 ne change pas pour l'instant\./);

  const eteinte = baseComplete(['absences']);
  const texte = declarer(eteinte, 'Chris', '2027-01-24', '2027-01-30');

  assert.match(texte.message, /Ton grand ménage de la semaine du dimanche 24 janvier 2027 ne change pas pour l'instant\./);
  assert.doesNotMatch(texte.message, /répartition/);
});

test('outil d\'absence sur deux cycles : le figé garde le texte d\'avant, le suivant dit la répartition', () => {
  const db = baseComplete(['absences', 'absences_grand_menage']);

  passer(db, '2026-12-28');

  const resultat = declarer(db, 'Chris', '2027-01-10', '2027-01-30');

  assert.match(resultat.message, /Ton grand ménage de la semaine du dimanche 10 janvier 2027 ne change pas pour l'instant\./);
  assert.match(resultat.message, /Tu ne seras pas dans la répartition du grand ménage du dimanche 24 janvier 2027\./);
});

// ============================================================
// Page d'état
// ============================================================

test('page d\'état : une ligne par cycle avec des tâches sans titulaire, seulement fonction allumée', () => {
  const db = baseComplete(['absences', 'absences_grand_menage']);

  absence(db, 'Chris', '2027-01-10', '2027-01-16');
  passer(db, '2026-12-28');

  const texte = statusReport(db, { now: new Date('2026-12-28T11:00:00+01:00'), env: {}, surveillanceFile: '/inexistant' });

  assert.match(texte, /Grand ménage du dimanche 10 janvier, 2 tâches sans titulaire, /);
  assert.doesNotMatch(texte, /Grand ménage du dimanche 27 décembre, \d tâches? sans titulaire/);
  assert.ok(!/Chris/.test(texte.split('\n').filter((l) => l.startsWith('Grand ménage')).join('\n')));
  texte.split('\n').filter((l) => l.startsWith('Grand ménage')).forEach(aucunDeuxPoints);

  const eteinte = baseComplete(['absences']);

  absence(eteinte, 'Chris', '2027-01-10', '2027-01-16');
  passer(eteinte, '2026-12-28');
  assert.doesNotMatch(statusReport(eteinte, { now: new Date('2026-12-28T11:00:00+01:00'), env: {}, surveillanceFile: '/inexistant' }), /sans titulaire/);
});

test('page d\'état : un cycle dont le gel est passé sans répartition écrite est signalé', () => {
  const db = baseComplete(['absences', 'absences_grand_menage']);

  absence(db, 'Chris', '2027-01-10', '2027-01-16');
  absence(db, 'Bruno', '2027-01-10', '2027-01-16');
  passer(db, '2026-12-28');

  const texte = statusReport(db, { now: new Date('2026-12-28T11:00:00+01:00'), env: {}, surveillanceFile: '/inexistant' });

  assert.match(texte, /Grand ménage du dimanche 10 janvier, aucune répartition écrite, aucune tâche n'a de titulaire\./);
});

// ============================================================
// Simulation reproductible : quatre cycles, absences tirées au hasard
// ============================================================

function prng(graine) {
  let a = graine >>> 0;

  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);

    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const jourPlus = (jour, n) => new Date(Date.parse(`${jour}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function simuler(numero) {
  const hasard = prng(numero * 7919);
  const entier = (max) => Math.floor(hasard() * max);
  const db = base(['absences', 'absences_grand_menage']);
  const declarees = [];
  const evenements = [];
  const violations = [];
  const vus = new Set(lignes(db, 'SELECT dimanche FROM tr_cycles').map((c) => c.dimanche));
  const nombre = entier(6);

  for (let i = 0; i < nombre; i += 1) {
    const jourDeclaration = jourPlus('2026-12-28', entier(45));

    evenements.push({
      jourDeclaration, nom: NOMS[entier(3)], debut: jourPlus(jourDeclaration, entier(15)), duree: 1 + entier(14)
    });
  }

  for (let rang = 0; rang <= 55; rang += 1) {
    const jour = jourPlus('2026-12-28', rang);

    for (const evenement of evenements.filter((e) => e.jourDeclaration === jour)) {
      const fin = jourPlus(evenement.debut, evenement.duree - 1);

      try {
        absence(db, evenement.nom, evenement.debut, fin, `sim:${numero}:${evenement.nom}:${evenement.debut}`, jour);
        declarees.push({ membre: evenement.nom, debut: evenement.debut, fin });
      } catch {
        // Chevauchement avec une autre absence de la même personne : refusé, comme dans l'agent.
      }
    }

    const resume = passer(db, jour);

    if (resume.erreurs.length) violations.push({ numero, jour, regle: 'erreur', detail: resume.erreurs });
    if (resume.alertes.length) violations.push({ numero, jour, regle: 'alerte', detail: resume.alertes });

    for (const cycle of lignes(db, 'SELECT dimanche, echeance FROM tr_cycles ORDER BY dimanche')) {
      const tours = toursDuCycle(db, cycle.dimanche);
      const present = (nom) => {
        for (let d = cycle.dimanche; d <= cycle.echeance; d = jourPlus(d, 1)) {
          if (!declarees.some((a) => a.membre === nom && a.debut <= d && a.fin >= d)) return true;
        }

        return false;
      };

      if (vus.has(cycle.dimanche)) continue;

      vus.add(cycle.dimanche);

      const presents = NOMS.filter(present);

      if (presents.length < 2) violations.push({ numero, jour, regle: 'cycle écrit sans assez de présents', cycle: cycle.dimanche });

      for (const tour of tours) {
        if (!presents.includes(tour.titulaire)) {
          violations.push({ numero, jour, regle: 'tour donné à un absent', cycle: cycle.dimanche, tour });
        }
      }

      const par = parMembre(tours);

      for (const nom of presents) {
        if (par[nom].filter((t) => GROSSES.includes(t)).length !== 1 || par[nom].filter((t) => PETITES.includes(t)).length !== 1) {
          violations.push({ numero, jour, regle: 'une grosse et une petite', cycle: cycle.dimanche, nom });
        }
      }

      const codes = tours.map((t) => t.tache);

      if (codes.includes('mop') && !codes.includes('vacuum_deep')) {
        violations.push({ numero, jour, regle: 'serpillière sans aspirateur', cycle: cycle.dimanche });
      }
    }

    // Un cycle dont le gel est atteint est écrit s'il y a au moins deux présents, sinon il ne l'est pas.
    for (const dimanche of ['2027-01-10', '2027-01-24', '2027-02-07', '2027-02-21']) {
      if (jourPlus(dimanche, -14) > jour) continue;

      const ecrit = lignes(db, 'SELECT 1 FROM tr_cycles WHERE dimanche = ?', dimanche).length === 1;
      const cycle = descriptionCycle(regles, dimanche);
      const presents = NOMS.filter((nom) => {
        for (let d = cycle.dimanche; d <= cycle.echeance; d = jourPlus(d, 1)) {
          if (!declarees.some((a) => a.membre === nom && a.debut <= d && a.fin >= d)) return true;
        }

        return false;
      });

      if (!ecrit && presents.length >= 2) violations.push({ numero, jour, regle: 'cycle non écrit alors que possible', cycle: dimanche });
    }

    // Idempotence : un second passage le même jour n'écrit rien.
    const avant = JSON.stringify(lignes(db, 'SELECT * FROM tr_tours ORDER BY id'));

    if (passer(db, jour, '10:05:00').cycles_ecrits.length) violations.push({ numero, jour, regle: 'second passage écrit' });
    if (JSON.stringify(lignes(db, 'SELECT * FROM tr_tours ORDER BY id')) !== avant) {
      violations.push({ numero, jour, regle: 'second passage modifie les tours' });
    }
  }

  return { violations, absences: declarees.length, ecrits: vus.size };
}

test(`simulation : ${process.env.HK_SIM_N || 40} scénarios de 56 jours, quatre cycles, absences au hasard, aucun invariant violé`, () => {
  const nombre = Number(process.env.HK_SIM_N || 40);
  const debut = Number(process.env.HK_SIM_DEBUT || 1);
  const violations = [];
  let absences = 0;

  for (let numero = debut; numero < debut + nombre; numero += 1) {
    const resultat = simuler(numero);

    violations.push(...resultat.violations);
    absences += resultat.absences;
  }

  assert.deepEqual(violations.slice(0, 5), [], `violations ${violations.length}`);
  // La simulation exerce vraiment le cas : des absences déclarées.
  assert.ok(absences > nombre, `absences déclarées ${absences}`);
});
