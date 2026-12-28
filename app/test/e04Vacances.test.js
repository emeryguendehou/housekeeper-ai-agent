// E04 tranche T5 : vacances et une seule personne restante. Fonctions pures (jour sans tour, cycle sauté), entretien
// (tours annulés puis rouverts, aucun raté, rejouer ne change rien), grand ménage figé sauté puis rouvert, contrôles à
// l'envoi (absent, jour sans tour, planning sans les jours vides), page d'état, outil vacancesAdmin et fonction éteinte
// (aucune différence). Aucun réseau, aucun envoi, numéros fictifs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { vacancesAllumees, vacancesPourCalcul } from '../src/absencesFonction.js';
import { expectedState, weekStateRef } from '../src/obligationOutbox.js';
import { loadObligationConfig } from '../src/obligations.js';
import { planningText } from '../src/obligationTexts.js';
import { desiredShutters } from '../src/shuttersReconcile.js';
import { problemeVacances, vacancesPourEnvoi } from '../src/vacancesEnvoi.js';
import { RefusAbsence, annulerAbsence, declarerAbsence } from '../src/tours/absences.js';
import { absentLe, membresDuJour, raisonCycleSaute, raisonDuCycle, sansTourLe } from '../src/tours/presences.js';
import { toursPrevus } from '../src/tours/comptes.js';
import { calculerTours } from '../src/tours/gel.js';
import { entretenir } from '../src/tours/entretien.js';
import { lireAbsences, lireMembres, lireTours } from '../src/tours/donnees.js';
import { rouvrirToutesLesVacances } from '../src/tours/vacances.js';
import { executer as vacancesAdmin } from '../tools/vacancesAdmin.js';
import { MEMBRES, lireJson, reglesDepot } from './toursHelpers.js';
import { baseDeTest } from './toursService.test.js';
import { OB_SCHEMA } from './obligationsHelpers.js';
import { initializeHouseholdTools } from '../src/householdTools.js';

const { regles } = reglesDepot();
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00', reglesDuJour = regles) => entretenir(db, {
  regles: reglesDuJour, jour, maintenant: `${jour}T${heure}+01:00`
});
const ID = { Alex: 1, Bruno: 2, Chris: 3 };

// Base des tours, bascule active, règles en instantané ; fonctions « absences » et « vacances » selon les paramètres.
function base({ absences = true, vacances = true } = {}) {
  const db = baseDeTest();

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

  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')`)
    .run(JSON.stringify(regles), '2026-12-27T10:00:00.000Z');

  const fonction = (nom, allumee) => {
    if (allumee !== null) {
      db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')")
        .run(nom, allumee ? 1 : 0);
    }
  };

  fonction('absences', absences);
  fonction('vacances', vacances);

  return db;
}

const absenter = (db, nom, debut, fin, aujourdhui = '2026-12-28') => declarerAbsence(db, {
  membreId: ID[nom], debut, fin, cle: `essai:${nom}:${debut}`, stamp: `${aujourdhui}T09:00:00+01:00`, aujourdhui, dureeMax: 31
});
const toursQuotidiens = (db, tache) => lignes(db, `
  SELECT cle, jour, etat, titulaire_id FROM tr_tours WHERE genre = 'quotidien' AND tache = ? ORDER BY jour, id`, tache);
const etatDuJour = (db, tache, jour) => toursQuotidiens(db, tache).find((tour) => tour.jour === jour)?.etat ?? null;
const evenements = (db, motif) => lignes(db, "SELECT cle, action FROM tr_evenements WHERE cle LIKE ? ORDER BY id", motif);
const instantane = (db) => JSON.stringify({
  tours: lignes(db, 'SELECT * FROM tr_tours ORDER BY id'),
  evenements: lignes(db, 'SELECT * FROM tr_evenements ORDER BY id')
});

// ============================================================
// Fonctions pures
// ============================================================

test('jour sans tour : personne, ou un seul présent et la règle libre ; sans absence rien ne change', () => {
  const absences = [
    { membre: 'M1', debut: '2027-01-05', fin: '2027-01-08' },
    { membre: 'M2', debut: '2027-01-06', fin: '2027-01-07' },
    { membre: 'M3', debut: '2027-01-07', fin: '2027-01-07' }
  ];

  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-04', 'libre'), false);
  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-05', 'libre'), false);
  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-06', 'libre'), true);
  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-06', 'rotation'), false);
  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-07', 'rotation'), true);
  assert.equal(sansTourLe(MEMBRES, absences, '2027-01-07', null), true);
  assert.equal(sansTourLe(MEMBRES, [], '2027-01-07', 'libre'), false);
  // membresDuJour : sans contexte, comme avant ; avec contexte, liste vide un jour sans tour.
  assert.deepEqual(membresDuJour(MEMBRES, absences, '2027-01-06'), ['M3']);
  assert.deepEqual(membresDuJour(MEMBRES, absences, '2027-01-06', { seulPresent: 'libre' }), []);
  assert.deepEqual(membresDuJour(MEMBRES, absences, '2027-01-06', { seulPresent: 'rotation' }), ['M3']);
  assert.deepEqual(membresDuJour(MEMBRES, absences, '2027-01-07', { seulPresent: 'rotation' }), []);
});

test('cycle sauté : personne la semaine entière, ou un seul présent sous le minimum et la règle libre', () => {
  const cycle = { dimanche: '2027-01-10', echeance: '2027-01-16' };
  const tous = MEMBRES.map((membre) => ({ membre, debut: '2027-01-10', fin: '2027-01-16' }));
  const deux = tous.slice(0, 2);
  const options = { mode: 'semaine_entiere', membresMin: 2, seulPresent: 'libre' };

  assert.equal(raisonCycleSaute(MEMBRES, tous, cycle, options), 'vacances');
  assert.equal(raisonCycleSaute(MEMBRES, deux, cycle, options), 'seul_present');
  assert.equal(raisonCycleSaute(MEMBRES, deux, cycle, { ...options, seulPresent: 'rotation' }), null);
  assert.equal(raisonCycleSaute(MEMBRES, deux, cycle, { ...options, membresMin: 1 }), null);
  assert.equal(raisonCycleSaute(MEMBRES, [], cycle, options), null);
  // Absent une partie seulement de la semaine : présent ce cycle (mode semaine_entiere).
  assert.equal(raisonCycleSaute(MEMBRES, tous.map((a) => ({ ...a, fin: '2027-01-14' })), cycle, options), null);
  assert.equal(raisonDuCycle(regles, MEMBRES, tous, cycle, { cycleSaute: false, seulPresent: 'libre' }), null);
  assert.equal(raisonDuCycle(regles, MEMBRES, tous, cycle, { cycleSaute: true, seulPresent: 'libre' }), 'vacances');
});

test('planning de la semaine : les jours sans titulaire sont omis, le premier jour gardé prend la majuscule', () => {
  assert.equal(planningText(['A', 'B', 'C', 'D', 'E', 'F', 'G']), planningText(['A', 'B', 'C', 'D', 'E', 'F', 'G'], { omitEmpty: true }));
  assert.throws(() => planningText(['A', '', 'C', 'D', 'E', 'F', 'G']), /Prénom obligatoire/);

  const texte = planningText(['', 'Bruno', 'Alex', '', '', '', 'Chris'], { omitEmpty: true });

  assert.match(texte, /Mardi Bruno, mercredi Alex, dimanche Chris/);
  assert.ok(!texte.includes(':'), texte);
  assert.throws(() => planningText(['', '', '', '', '', '', ''], { omitEmpty: true }), /Prénom obligatoire/);
});

// Parité avec Python (tests/fixtures/vacances_cases.json, générée par tests/make_vacances_fixtures.py).
test('parité Python : jours sans tour et membres du jour', () => {
  const cas = lireJson('vacances_cases.json');

  assert.ok(cas.sans_tour.length >= 100);

  for (const c of cas.sans_tour) {
    assert.equal(sansTourLe(cas.membres, c.absences, c.jour, c.seul_present), c.sans_tour, JSON.stringify(c));
    assert.deepEqual(
      membresDuJour(cas.membres, c.absences, c.jour, { seulPresent: c.seul_present }), c.membres_du_jour, JSON.stringify(c)
    );
  }
});

test('parité Python : texte du planning sans les jours vides', () => {
  for (const c of lireJson('vacances_cases.json').planning) {
    assert.equal(planningText(c.titulaires, { omitEmpty: true }), c.texte);
  }
});

// ============================================================
// Interrupteur et règles
// ============================================================

test('fonction vacances : éteinte sans ligne, allumée mais sans absence ou sans la fonction absences : aucun effet', () => {
  assert.equal(vacancesAllumees(base({ vacances: null })), false);
  assert.equal(vacancesAllumees(base({ vacances: false })), false);

  const db = base();

  assert.equal(vacancesAllumees(db), true);
  assert.equal(vacancesPourCalcul(db, regles, '2026-12-28'), null, 'sans absence');
  assert.deepEqual(vacancesPourCalcul(db, regles, '2026-12-28', { memeSansAbsence: true }), { seulPresent: 'libre', cycleSaute: true });
  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  assert.deepEqual(vacancesPourCalcul(db, regles, '2026-12-28'), { seulPresent: 'libre', cycleSaute: true });
  // Règle absente : la personne seule garde ses tours (rotation).
  assert.deepEqual(vacancesPourCalcul(db, {}, '2026-12-28'), { seulPresent: 'rotation', cycleSaute: false });

  const sansAbsences = base({ absences: false });

  absenter(sansAbsences, 'Bruno', '2026-12-29', '2026-12-30');
  assert.equal(vacancesPourCalcul(sansAbsences, regles, '2026-12-28'), null, 'fonction absences éteinte');
});

// ============================================================
// Entretien : quotidien
// ============================================================

test('tout le monde absent : les tours de ces jours sont annulés, ni ratés ni comptés ; rejouer ne change rien', () => {
  const db = base();

  passer(db, '2026-12-28');
  assert.equal(etatDuJour(db, 'volets', '2026-12-30'), 'prévu');

  for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-29', '2026-12-31');

  const resume = passer(db, '2026-12-28', '10:05:00');

  assert.deepEqual(resume.erreurs, []);
  assert.ok(resume.vacances.annules >= 3, JSON.stringify(resume.vacances));

  for (const jour of ['2026-12-29', '2026-12-30', '2026-12-31']) assert.equal(etatDuJour(db, 'volets', jour), 'annulé', jour);

  assert.equal(etatDuJour(db, 'volets', '2026-12-28'), 'prévu');
  assert.equal(etatDuJour(db, 'volets', '2027-01-01'), 'prévu');

  const motif = JSON.parse(lignes(db, "SELECT motif FROM tr_evenements WHERE cle = 'vacances:p:volets:2026-12-30'")[0].motif);

  assert.deepEqual(motif, { vacances: true, etat: 'prévu' });

  const apres = instantane(db);

  passer(db, '2026-12-28', '10:10:00');
  assert.equal(instantane(db), apres, 'idempotent');

  // Les jours passent : aucun raté, aucun tour annulé ne devient autre chose.
  for (const jour of ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']) {
    assert.deepEqual(passer(db, jour).erreurs, []);
  }

  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_tours WHERE etat = 'raté' AND jour BETWEEN '2026-12-29' AND '2026-12-31'")[0].n, 0);
  assert.equal(etatDuJour(db, 'volets', '2026-12-30'), 'annulé');
  // Aucun tour d'avance posé pendant les jours sans tour.
  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_tours WHERE tache = 'volets' AND jour = '2026-12-31' AND etat != 'annulé'")[0].n, 0);
});

test('absence annulée avant le jour : les tours annulés pour les vacances reviennent, à l état d avant', () => {
  const db = base();

  passer(db, '2026-12-28');

  for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-29', '2026-12-31');

  passer(db, '2026-12-28', '10:05:00');
  assert.equal(etatDuJour(db, 'volets', '2026-12-30'), 'annulé');

  const avant = lignes(db, "SELECT titulaire_id FROM tr_tours WHERE cle = 'p:volets:2026-12-30'")[0].titulaire_id;

  // Bruno et Chris reviennent (Alex reste absent) : deux présents, le jour a de nouveau un tour.
  for (const id of [2, 3]) annulerAbsence(db, { membreId: id, stamp: '2026-12-28T11:00:00+01:00', aujourdhui: '2026-12-28' });

  const resume = passer(db, '2026-12-28', '11:05:00');

  assert.deepEqual(resume.erreurs, []);
  assert.equal(etatDuJour(db, 'volets', '2026-12-30'), 'prévu');
  assert.equal(lignes(db, "SELECT titulaire_id FROM tr_tours WHERE cle = 'p:volets:2026-12-30'")[0].titulaire_id, avant);
  assert.equal(evenements(db, 'vacances-retour:p:volets:2026-12-30:%').length, 1);

  const apres = instantane(db);

  passer(db, '2026-12-28', '11:10:00');
  assert.equal(instantane(db), apres, 'idempotent');
});

test('un seul présent et la règle libre : les tours des jours où il est seul sont annulés ; règle rotation : rien ne change', () => {
  const db = base();

  passer(db, '2026-12-28');
  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  absenter(db, 'Chris', '2026-12-29', '2026-12-30');

  const resume = passer(db, '2026-12-28', '10:05:00');

  assert.ok(resume.vacances.annules >= 2, JSON.stringify(resume.vacances));
  assert.equal(etatDuJour(db, 'volets', '2026-12-29'), 'annulé');
  assert.equal(etatDuJour(db, 'volets', '2026-12-30'), 'annulé');
  assert.notEqual(etatDuJour(db, 'volets', '2026-12-31'), 'annulé');

  // Règle « rotation » : la personne seule garde ses tours (le contexte de vacances n'annule rien).
  const rotation = base();
  const reglesRotation = JSON.parse(JSON.stringify(regles));

  reglesRotation.absences.seul_present = { ...reglesRotation.absences.seul_present, valeur: 'rotation' };
  passer(rotation, '2026-12-28', '10:00:00', reglesRotation);
  absenter(rotation, 'Bruno', '2026-12-29', '2026-12-30');
  absenter(rotation, 'Chris', '2026-12-29', '2026-12-30');
  assert.deepEqual(passer(rotation, '2026-12-28', '10:05:00', reglesRotation).erreurs, []);
  assert.notEqual(etatDuJour(rotation, 'volets', '2026-12-29'), 'annulé');
});

test('un passage déclaré par la personne seule n est jamais annulé (il est compté)', () => {
  const db = base();

  passer(db, '2026-12-28');
  db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, origine)
    VALUES ('decl:volets:2026-12-29', 'volets', 'quotidien', NULL, '2026-12-29', 1, 1, 'fait', 'déclaration')
  `).run();
  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  absenter(db, 'Chris', '2026-12-29', '2026-12-30');
  passer(db, '2026-12-28', '10:05:00');
  assert.equal(lignes(db, "SELECT etat FROM tr_tours WHERE cle = 'decl:volets:2026-12-29'")[0].etat, 'fait');
});

test('fonction éteinte : tout le monde absent, aucune différence avec une base sans la fonction', () => {
  const eteinte = base({ vacances: false });
  const sansLigne = base({ vacances: null });

  for (const db of [eteinte, sansLigne]) {
    passer(db, '2026-12-28');

    for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-29', '2026-12-31');

    for (const jour of ['2026-12-28', '2026-12-29', '2026-12-30']) assert.deepEqual(passer(db, jour).erreurs, []);

    assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'vacances%'")[0].n, 0);
    assert.notEqual(etatDuJour(db, 'volets', '2026-12-30'), 'annulé');
  }

  assert.equal(instantane(eteinte), instantane(sansLigne));
});

test('toursPrevus : un jour sans tour n est pas prévu, sans contexte la liste est celle d avant', () => {
  const absences = ['Alex', 'Bruno', 'Chris'].map((membre) => ({ membre, debut: '2026-12-30', fin: '2026-12-31' }));
  const commun = { regles, tache: 'volets', depuis: '2026-12-28', jours: 6, membres: ['Alex', 'Bruno', 'Chris'], absences };
  const avant = toursPrevus(commun);
  const avec = toursPrevus({ ...commun, vacances: { seulPresent: 'libre' } });

  assert.equal(avant.length, 6);
  assert.deepEqual(avec.map((tour) => tour.jour), ['2026-12-28', '2026-12-29', '2027-01-01', '2027-01-02']);
});

// ============================================================
// Grand ménage
// ============================================================

function cycleFige(db, dimanche = '2027-01-10', echeance = '2027-01-16') {
  db.prepare(`INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'annoncé', ?)`)
    .run(dimanche, echeance, `${dimanche}T00:00:00+01:00`);

  const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;
  const repartition = { bathroom: 1, toilets: 1, kitchen: 2, vacuum_deep: 2, common: 3, mop: 3 };

  for (const [tache, titulaire] of Object.entries(repartition)) {
    db.prepare(`
      INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'moteur')
    `).run(`gm:${dimanche}:${tache}`, tache, cycle, echeance, titulaire);
  }

  return cycle;
}
const etatsGM = (db, dimanche) => lignes(db, `
  SELECT etat FROM tr_tours WHERE cle LIKE ? ORDER BY cle`, `gm:${dimanche}:%`).map((ligne) => ligne.etat);

test('grand ménage figé : personne toute la semaine, les tours ouverts sont annulés et le cycle noté ; absence annulée, tout revient', () => {
  const db = base();

  cycleFige(db);

  for (const nom of Object.keys(ID)) absenter(db, nom, '2027-01-08', '2027-01-17', '2027-01-05');

  const resume = passer(db, '2027-01-06');

  assert.deepEqual(resume.erreurs, []);
  assert.deepEqual(resume.vacances.cycles.sautes, [{ dimanche: '2027-01-10', raison: 'vacances', tours: 6 }]);
  assert.deepEqual(etatsGM(db, '2027-01-10'), Array(6).fill('annulé'));

  const ligne = lignes(db, 'SELECT raison, cle, annule_le FROM tr_cycles_sautes')[0];

  assert.deepEqual(ligne, { raison: 'vacances', cle: 'saute:2027-01-10', annule_le: null });

  const apres = instantane(db);

  passer(db, '2027-01-06', '10:05:00');
  assert.equal(instantane(db), apres, 'idempotent');

  // Le grand ménage n'est pas raté à l'échéance.
  passer(db, '2027-01-18');
  assert.equal(etatsGM(db, '2027-01-10').includes('raté'), false);

  // Une absence annulée avant l'échéance : les tours reviennent.
  const autre = base();

  cycleFige(autre);

  for (const nom of Object.keys(ID)) absenter(autre, nom, '2027-01-08', '2027-01-17', '2027-01-05');

  passer(autre, '2027-01-06');
  assert.deepEqual(etatsGM(autre, '2027-01-10'), Array(6).fill('annulé'));

  for (const id of [1, 2, 3]) annulerAbsence(autre, { membreId: id, stamp: '2027-01-07T08:00:00+01:00', aujourdhui: '2027-01-07' });

  const retour = passer(autre, '2027-01-07');

  assert.deepEqual(retour.erreurs, []);
  assert.deepEqual(etatsGM(autre, '2027-01-10'), Array(6).fill('prévu'));
  assert.notEqual(lignes(autre, 'SELECT annule_le FROM tr_cycles_sautes')[0].annule_le, null);
  assert.deepEqual(retour.vacances.cycles.rouverts, [{ dimanche: '2027-01-10', tours: 6 }]);

  // Pas de suppression possible.
  assert.throws(() => autre.exec('DELETE FROM tr_cycles_sautes'), /ne se supprime pas/);
});

test('grand ménage : une seule personne présente toute la semaine, minimum deux, règle libre : sauté (seul_present)', () => {
  const db = base();

  cycleFige(db);
  absenter(db, 'Bruno', '2027-01-08', '2027-01-17', '2027-01-05');
  absenter(db, 'Chris', '2027-01-08', '2027-01-17', '2027-01-05');

  const resume = passer(db, '2027-01-06');

  assert.deepEqual(resume.vacances.cycles.sautes.map((c) => c.raison), ['seul_present']);
  assert.equal(lignes(db, 'SELECT raison FROM tr_cycles_sautes')[0].raison, 'seul_present');
});

test('grand ménage : deux présents sur trois, le cycle n est pas sauté', () => {
  const db = base();

  cycleFige(db);
  absenter(db, 'Bruno', '2027-01-08', '2027-01-17', '2027-01-05');

  const resume = passer(db, '2027-01-06');

  assert.equal(resume.vacances, undefined);
  assert.deepEqual(etatsGM(db, '2027-01-10'), Array(6).fill('prévu'));
});

test('calculerTours : un cycle sauté n est ni une lacune ni une alerte, sans contexte rien ne change', () => {
  const membres = ['Alex', 'Bruno', 'Chris'];
  const absences = membres.map((membre) => ({ membre, debut: '2026-12-01', fin: '2027-02-28' }));
  const commun = { regles, membres, tours: [], le: '2027-01-10', bascule: '2026-12-24', avenir: 2, absences, absencesGrandMenage: absences };
  const avant = calculerTours(commun);
  const apres = calculerTours({ ...commun, vacances: { seulPresent: 'libre', cycleSaute: true, absences } });

  assert.ok(avant.lacunes.length > 0, 'sans contexte, le cycle est une lacune (comportement d avant)');
  assert.equal(apres.lacunes.length, 0, JSON.stringify(apres.lacunes));
  assert.ok(apres.cycles.some((cycle) => cycle.saute === 'vacances'));
  assert.ok(apres.cycles.every((cycle) => !cycle.saute || cycle.ok === false));
});

// ============================================================
// Envoi
// ============================================================

test('envoi : une personne absente ne reçoit aucun message privé, un jour sans tour aucun message spontané', () => {
  const db = base();
  const spontanes = ['calendar_reminder', 'turn_nudge', 'retard_alert', 'initiative'];

  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  absenter(db, 'Chris', '2026-12-29', '2026-12-30');

  // Bruno absent : tous les types sont écartés, quel que soit le type.
  for (const kind of [...spontanes, 'agreement_request', 'replacement_request', 'cleaning_reminder']) {
    assert.equal(problemeVacances(db, { kind, delivery_day: '2026-12-29' }, 'Bruno', '2026-12-29', { veille: 'calendar_reminder', spontanes }), 'absent', kind);
  }

  // Alex seul présent le 29 (jour sans tour) : ses rappels se taisent, pas ses échanges ni son grand ménage.
  assert.equal(problemeVacances(db, { kind: 'turn_nudge', delivery_day: '2026-12-29' }, 'Alex', '2026-12-29', { spontanes }), 'vacances');
  assert.equal(problemeVacances(db, { kind: 'agreement_request', delivery_day: '2026-12-29' }, 'Alex', '2026-12-29', { spontanes }), null);
  // La veille d'un jour sans tour : le 28, jour avec tours, mais le lendemain est sans tour.
  assert.equal(problemeVacances(db, { kind: 'calendar_reminder', delivery_day: '2026-12-28' }, 'Alex', '2026-12-28', { veille: 'calendar_reminder', spontanes }), 'vacances');
  assert.equal(problemeVacances(db, { kind: 'turn_nudge', delivery_day: '2026-12-28' }, 'Alex', '2026-12-28', { veille: 'calendar_reminder', spontanes }), null);
  // Un autre jour, personne n'est écarté.
  assert.equal(problemeVacances(db, { kind: 'turn_nudge', delivery_day: '2026-12-31' }, 'Bruno', '2026-12-31', { spontanes }), null);
});

test('envoi : fonction éteinte, aucun contrôle', () => {
  const db = base({ vacances: false });

  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  assert.equal(vacancesPourEnvoi(db, '2026-12-29'), null);
  assert.equal(problemeVacances(db, { kind: 'turn_nudge', delivery_day: '2026-12-29' }, 'Bruno', '2026-12-29', { spontanes: ['turn_nudge'] }), null);
});

test('planning du dimanche : état attendu sans les jours sans titulaire, comme le moteur Python', () => {
  const config = loadObligationConfig();
  const db = base();

  absenter(db, 'Alex', '2026-12-29', '2026-12-30');
  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');
  absenter(db, 'Chris', '2026-12-29', '2026-12-30');

  const contexte = { overrides: [], vacances: vacancesPourEnvoi(db, '2026-12-27') };
  const ligne = { kind: 'weekly_planning', obligation: 'shutters', delivery_day: '2026-12-27' };
  const attendu = expectedState(config, ligne, contexte);
  const noms = attendu.stateRef.split(',');

  assert.equal(noms.length, 7);
  assert.deepEqual(noms.map((nom) => nom === ''), [false, true, true, false, false, false, false]);
  assert.equal(weekStateRef(noms), attendu.stateRef);
  // Sans contexte de vacances : sept noms, comme avant.
  assert.ok(expectedState(config, ligne, { overrides: [] }).stateRef.split(',').every(Boolean));
});

test('préparation volets (jumeau de Node) : veille d un jour sans tour non voulue, planning omis, absent écarté', () => {
  const config = loadObligationConfig();
  const db = base();

  absenter(db, 'Bruno', '2027-01-04', '2027-01-06');
  absenter(db, 'Chris', '2027-01-04', '2027-01-06');

  const membres = { Alex: { id: 1, name: 'Alex' }, Bruno: { id: 2, name: 'Bruno' }, Chris: { id: 3, name: 'Chris' } };
  const sans = desiredShutters(config, '2027-01-03', membres, [], new Set());
  const avec = desiredShutters(config, '2027-01-03', membres, [], new Set(), vacancesPourEnvoi(db, '2027-01-03'));
  const plan = avec.deliveries.find((livraison) => livraison.kind === 'weekly_planning');

  assert.ok(sans.deliveries.some((livraison) => livraison.kind === 'calendar_reminder'));
  assert.ok(avec.notes.some((note) => note.reason === 'vacances'), JSON.stringify(avec.notes));
  assert.ok(!avec.deliveries.some((livraison) => livraison.kind === 'calendar_reminder'));
  assert.ok(plan.state_ref.split(',').filter((nom) => nom === '').length >= 1);
  assert.ok(!plan.body.includes(':'));

  // Bruno ne reçoit rien un jour où il est absent.
  const absent = desiredShutters(config, '2027-01-04', membres, [], new Set(), vacancesPourEnvoi(db, '2027-01-04'));

  assert.ok(!absent.deliveries.some((livraison) => livraison.member === 'Bruno' || livraison.member === 'Chris'));
});

// ============================================================
// Outil et retour arrière
// ============================================================

test('retour de niveau 1 : les tours annulés pour les vacances reviennent, rejouer ne change rien', () => {
  const db = base();

  passer(db, '2026-12-28');

  for (const nom of Object.keys(ID)) absenter(db, nom, '2026-12-29', '2026-12-31');

  passer(db, '2026-12-28', '10:05:00');

  const annules = lignes(db, "SELECT COUNT(*) AS n FROM tr_tours WHERE etat = 'annulé' AND tache = 'volets'")[0].n;

  assert.ok(annules >= 3);

  const resultat = rouvrirToutesLesVacances(db, { jour: '2026-12-28', maintenant: '2026-12-28T11:00:00+01:00' });

  assert.equal(resultat.rouverts, annules);
  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_tours WHERE etat = 'annulé' AND tache = 'volets'")[0].n, 0);

  const apres = instantane(db);

  assert.equal(rouvrirToutesLesVacances(db, { jour: '2026-12-28', maintenant: '2026-12-28T11:05:00+01:00' }).rouverts, 0);
  assert.equal(instantane(db), apres);
});

test('outil vacancesAdmin : refuse la vraie base sans option, valide ses arguments', async () => {
  await assert.rejects(() => vacancesAdmin(['apercu']), /--db est obligatoire/);
  await assert.rejects(() => vacancesAdmin(['inconnue', '--db', 'x']), /Commande attendue/);
  await assert.rejects(() => vacancesAdmin(['entretien', '--db', 'x']), /--le est obligatoire/);
  await assert.rejects(() => vacancesAdmin(['apercu', '--db', 'x', '--appliquer']), /n'écrit rien/);
  await assert.rejects(() => vacancesAdmin(['entretien', '--db', 'x', '--le', '2026-12-28', '--vraie-base']), /réservé/);
  await assert.rejects(() => vacancesAdmin(['instantane', '--db', 'x', '--vraie-base']), /réservé/);
  await assert.rejects(() => vacancesAdmin(['instantane', '--db', 'x', '--appliquer']), /écrit toujours dans la copie/);
});

test('lecture des membres et absences pour le contexte d envoi', () => {
  const db = base();

  absenter(db, 'Bruno', '2026-12-29', '2026-12-30');

  const contexte = vacancesPourEnvoi(db, '2026-12-29');

  assert.deepEqual(contexte.membres, lireMembres(db).membres);
  assert.equal(contexte.absences.length, lireAbsences(db).length);
  assert.ok(Array.isArray(lireTours(db)));
});

// ============================================================
// Simulation multi-cycles (28/12 au 28/02), absences et annulations au hasard, fonction allumée
// ============================================================

// Générateur reproductible (aucun Math.random : graine fixe par scénario).
function hasard(graine) {
  let etat = graine >>> 0;

  return () => {
    etat = (Math.imul(etat, 1664525) + 1013904223) >>> 0;

    return etat / 4294967296;
  };
}
const entier = (alea, minimum, maximum) => minimum + Math.floor(alea() * (maximum - minimum + 1));

function jourPlus(jour, n) {
  const date = new Date(`${jour}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() + n);

  return date.toISOString().slice(0, 10);
}

const NOMBRE_VACANCES = Number(process.env.HK_SIM_VACANCES || 10);

test(`simulation vacances : ${NOMBRE_VACANCES} scénarios de deux mois, aucun invariant violé, chaque passage rejoué ne change rien`, () => {
  const totaux = { declarations: 0, annulations: 0, annules: 0, rouverts: 0, cyclesSautes: 0, cyclesRouverts: 0 };
  const violations = [];

  for (let scenario = 1; scenario <= NOMBRE_VACANCES; scenario += 1) {
    const alea = hasard(20261228 + scenario);
    const db = base();
    let cle = 0;
    const regle = { tous: scenario % 2 === 0 };

    for (let i = 0; i < 62; i += 1) {
      const jour = jourPlus('2026-12-28', i);
      const maintenant = `${jour}T10:00:00+01:00`;

      // Déclarations et annulations du jour, au hasard (jamais dans le passé).
      if (alea() < 0.22) {
        const membres = regle.tous && alea() < 0.5 ? ['Alex', 'Bruno', 'Chris'] : [['Alex', 'Bruno', 'Chris'][entier(alea, 0, 2)]];
        const debut = jourPlus(jour, entier(alea, 0, 6));
        const fin = jourPlus(debut, entier(alea, 0, 10));

        for (const nom of membres) {
          cle += 1;

          try {
            declarerAbsence(db, {
              membreId: ID[nom], debut, fin, cle: `sim:${scenario}:${cle}`, stamp: maintenant, aujourdhui: jour, dureeMax: 31
            });
            totaux.declarations += 1;
          } catch (erreur) {
            if (!(erreur instanceof RefusAbsence)) throw erreur;
          }
        }
      }

      if (alea() < 0.12) {
        try {
          annulerAbsence(db, { membreId: entier(alea, 1, 3), stamp: maintenant, aujourdhui: jour });
          totaux.annulations += 1;
        } catch (erreur) {
          if (!(erreur instanceof RefusAbsence)) throw erreur;
        }
      }

      const premier = passer(db, jour);

      if (premier.erreurs.length) violations.push({ scenario, jour, regle: 'erreur', detail: JSON.stringify(premier.erreurs) });

      if (premier.vacances) {
        totaux.annules += premier.vacances.annules;
        totaux.rouverts += premier.vacances.rouverts;
        totaux.cyclesSautes += premier.vacances.cycles.sautes.length;
        totaux.cyclesRouverts += premier.vacances.cycles.rouverts.length;
      }

      // Rejouer ne change rien (deuxième passage au même instant, puis cinq minutes plus tard).
      const apres = instantane(db);

      passer(db, jour, '10:00:00');
      passer(db, jour, '10:05:00');

      if (instantane(db) !== apres) {
        violations.push({ scenario, jour, regle: 'idempotence' });
      }

      // Invariants de l'état du jour.
      const absences = lireAbsences(db);
      const membres = lireMembres(db).membres;
      const contexte = vacancesPourCalcul(db, regles, jour, { memeSansAbsence: true });

      for (const tour of lignes(db, `
        SELECT cle, tache, jour, etat, origine FROM tr_tours WHERE genre = 'quotidien' AND origine = 'moteur'
          AND etat IN ('prévu', 'rappelé') AND tache IN ('volets', 'textiles') AND jour >= ?`, jour)) {
        if (sansTourLe(membres, absences, tour.jour, contexte.seulPresent)) {
          violations.push({ scenario, jour, regle: 'tour ouvert un jour sans tour', detail: tour.cle });
        }
      }

      for (const tour of lignes(db, `
        SELECT cle, jour FROM tr_tours WHERE genre = 'quotidien' AND origine = 'moteur' AND etat = 'raté'
          AND tache IN ('volets', 'textiles')`)) {
        if (sansTourLe(membres, absences, tour.jour, contexte.seulPresent) && tour.jour >= jourPlus('2026-12-28', 0)) {
          // Un jour devenu sans tour après coup (absence déclarée pour un jour déjà passé) ne se produit pas ici.
          violations.push({ scenario, jour, regle: 'raté un jour sans tour', detail: tour.cle });
        }
      }

      for (const cycle of lignes(db, 'SELECT id, dimanche, echeance FROM tr_cycles WHERE echeance >= ?', jour)) {
        const raison = raisonDuCycle(regles, membres, absences, cycle, contexte);
        const etats = lignes(db, "SELECT etat FROM tr_tours WHERE cycle_id = ? AND origine = 'moteur'", cycle.id).map((l) => l.etat);

        if (raison && etats.some((etatTour) => ['prévu', 'rappelé'].includes(etatTour))) {
          violations.push({ scenario, jour, regle: 'cycle sauté avec des tours ouverts', detail: cycle.dimanche });
        }

        // Un cycle plus sauté n'a plus de tour annulé pour les vacances, sauf ceux dont le titulaire
        // est absent un jour d'échéance sans tour, annulés avec le motif « echeance ».
        const echeanceSansTour = sansTourLe(membres, absences, cycle.echeance, contexte.seulPresent);

        if (!raison) {
          for (const annule of lignes(db, `
            SELECT t.cle, m.name AS titulaire, (
              SELECT e.motif FROM tr_evenements e WHERE e.tour_id = t.id AND e.cle LIKE 'vacances:%' ORDER BY e.id DESC LIMIT 1
            ) AS motif
            FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
            WHERE t.cycle_id = ? AND t.etat = 'annulé' AND EXISTS (
              SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND e.cle LIKE 'vacances:%')
              AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.tour_id = t.id AND r.cle LIKE 'vacances-retour:%')`, cycle.id)) {
            const permis = echeanceSansTour && absentLe(absences, annule.titulaire, cycle.echeance)
              && JSON.parse(annule.motif ?? '{}').echeance === true;

            if (!permis) violations.push({ scenario, jour, regle: 'cycle plus sauté mais tours annulés', detail: cycle.dimanche });
          }

          // Et un jour d'échéance sans tour, aucun tour ouvert d'un absent de ce jour-là.
          if (echeanceSansTour && lignes(db, `
            SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
            WHERE t.cycle_id = ? AND t.origine = 'moteur' AND t.etat IN ('prévu', 'rappelé')`, cycle.id)
            .some((ouvert) => absentLe(absences, ouvert.titulaire, cycle.echeance))) {
            violations.push({ scenario, jour, regle: 'tour ouvert d un absent un jour d échéance sans tour', detail: cycle.dimanche });
          }
        }
      }

      if (lignes(db, "SELECT 1 FROM tr_tours WHERE genre = 'grand ménage' AND origine = 'moteur' AND etat = 'raté' AND cycle_id IN (SELECT cycle_id FROM tr_cycles_sautes WHERE annule_le IS NULL)").length) {
        violations.push({ scenario, jour, regle: 'raté dans un cycle sauté' });
      }
    }
  }

  assert.deepEqual(violations.slice(0, 5), [], JSON.stringify(totaux));
  // La simulation exerce vraiment les cas.
  if (NOMBRE_VACANCES >= 10) assert.ok(totaux.declarations > 20 && totaux.annules > 5, JSON.stringify(totaux));
});
