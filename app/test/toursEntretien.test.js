// E01 story 1.3, lot 4 : l'entretien des tours (ratés, tours d'avance, gel tardif, dettes, écart mensuel).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { join } from 'node:path';

import { entretenir } from '../src/tours/entretien.js';
import { cadenceReminder, loadEvents, loadObligationConfig, loadVoidIds } from '../src/obligations.js';
import { toursDuMoteur } from '../src/tours/lecture.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { ETAT, GENRE, ORIGINE } from '../src/tours/etats.js';
import { rejouerAspirateur } from '../src/tours/rates.js';
import {
  annulerFaitQuotidien, marquerFaitGrandMenage, marquerFaitQuotidien, marquerRate, rouvrirGrandMenage
} from '../src/tours/service.js';
import { baseDeTest } from './toursService.test.js';
import { MEMBRES, REGLES_DIR, reglesDepot } from './toursHelpers.js';

const { regles } = reglesDepot();
const OBLIGATIONS = join(REGLES_DIR, '..', 'config', 'obligations.json');
const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const passer = (db, jour, heure = '10:00:00') => entretenir(db, {
  regles, jour, maintenant: `${jour}T${heure}+01:00`
});

function ajouterCycle(db, dimanche, echeance, repartition) {
  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'en cours', ?)")
    .run(dimanche, echeance, `${dimanche}T00:00:00+01:00`);
  const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;

  for (const [tache, titulaire] of Object.entries(repartition)) {
    db.prepare(`INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'import')`).run(`gm:${dimanche}:${tache}`, tache, cycle, echeance, titulaire);
  }
}

test('sans bascule active, l entretien ne fait rien', () => {
  const db = baseDeTest({ bascule: false });
  const resume = passer(db, '2026-12-28');

  assert.equal(resume.actif, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, 12);
});

test('tours d avance : volets sur 8 jours, aucun pour les poubelles, relancé deux fois rien de plus', () => {
  const db = baseDeTest();
  const premier = passer(db, '2026-12-28');
  const volets = lignes(db, "SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' ORDER BY jour");

  assert.deepEqual(premier.erreurs, []);
  assert.equal(volets.length, 8);
  assert.deepEqual(volets[0], { jour: '2026-12-28', titulaire_id: 2 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE tache IN ('poubelles', 'lave_vaisselle')").get().n, 0);

  const avant = db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n;
  const second = passer(db, '2026-12-28', '10:05:00');

  assert.equal(second.tours_crees, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, avant);
});

test('ratés : après la bascule un tour passé devient raté, un partiel jamais, un cycle d avant la bascule reste tel quel', () => {
  const db = baseDeTest();

  // Le cycle du 27/12 (après la bascule) : cuisine partielle, salle de bain laissée.
  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-27:kitchen', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare',
    cle: 'declare:cleaning:2026-12-27:kitchen', stamp: '2026-12-28T10:00:00+01:00', partiel: true
  });

  // 10/01 : un dimanche de relance 10/01 plus un jour, le 27/12 est raté au 04/01 (échéance 31/12, relance dimanche 03/01).
  passer(db, '2027-01-04');

  const etat = (cle) => db.prepare('SELECT etat FROM tr_tours WHERE cle = ?').get(cle).etat;

  assert.equal(etat('gm:2026-12-27:bathroom'), 'raté');
  assert.equal(etat('gm:2026-12-27:kitchen'), 'partiel');
  // Cycle du 13/12, échéance 19/12, dimanche de relance 20/12 avant la bascule du 24/12 : gardé tel quel.
  assert.equal(etat('gm:2026-12-13:bathroom'), 'prévu');
  assert.equal(db.prepare("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-27:bathroom'").get().status, 'pending');
});

test('gel tardif : un cycle figé sans tours est écrit en retard, une seule fois', () => {
  const db = baseDeTest();
  const premier = passer(db, '2026-12-28');

  assert.deepEqual(premier.cycles_ecrits.map((c) => c.dimanche), ['2027-01-10']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle LIKE 'gm:2027-01-10:%'").get().n, 6);
  assert.equal(db.prepare("SELECT fige_le FROM tr_cycles WHERE dimanche = '2027-01-10'").get().fige_le, '2026-12-28T10:00:00+01:00');
  assert.deepEqual(passer(db, '2026-12-28', '10:10:00').cycles_ecrits, []);
});

function remplacementDeChris(db) {
  // Bruno fait le salon de Chris (13/12) : dette de Chris sur « common ».
  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-13:common', responsable: 'Chris', acteur: 'Bruno', genre: 'replace',
    cle: 'replace:cleaning:2026-12-13:common', stamp: '2026-12-16T10:00:00+01:00', accordId: 3
  });
  assert.equal(dettesOuvertes(db).length, 1);
}

const commun = (db, dimanche) => db.prepare(`
  SELECT m.name FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id JOIN members m ON m.id = t.titulaire_id
  WHERE c.dimanche = ? AND t.tache = 'common'
`).get(dimanche)?.name;

test('dette du grand ménage : le remplacé reçoit sa tâche au premier cycle non figé qui peut la lui rendre', () => {
  const db = baseDeTest();

  // Au cycle du 27/12, le salon est à Alex : Chris peut le recevoir au 10/01.
  db.prepare("UPDATE tr_tours SET titulaire_id = CASE tache WHEN 'common' THEN 1 WHEN 'mop' THEN 1 WHEN 'bathroom' THEN 3 WHEN 'toilets' THEN 3 ELSE titulaire_id END WHERE cle LIKE 'gm:2026-12-27:%'").run();
  remplacementDeChris(db);

  const resume = passer(db, '2027-01-11');

  assert.ok(resume.cycles_ecrits.length >= 1);
  assert.equal(commun(db, '2027-01-10'), 'Chris');
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_dettes WHERE soldee_par_tour_id IS NOT NULL').get().n, 1);
});

test('dette du grand ménage : la tâche du cycle précédent n est jamais redonnée, la dette glisse d un cycle', () => {
  const db = baseDeTest();

  // Chris avait déjà le salon au 27/12 : le 10/01 ne peut pas le lui rendre, le 24/01 si.
  remplacementDeChris(db);
  passer(db, '2027-01-11');

  assert.notEqual(commun(db, '2027-01-10'), 'Chris');
  assert.equal(commun(db, '2027-01-24'), 'Chris');
  assert.deepEqual(dettesOuvertes(db), []);
});

test('dette en volets : le remplacé reçoit le prochain tour de son remplaçant, au plus tôt le lundi suivant', () => {
  const db = baseDeTest();

  passer(db, '2026-12-28');

  // Tour de volets du 29/12 (mardi) : Chris le fait à la place de son titulaire.
  const prevu = db.prepare("SELECT titulaire_id FROM tr_tours WHERE tache = 'volets' AND jour = '2026-12-29'").get().titulaire_id;
  const fautif = prevu === 3 ? 2 : 3;
  const nomFautif = fautif === 3 ? 'Chris' : 'Bruno';

  marquerFaitQuotidien(db, {
    obligation: 'shutters', jour: '2026-12-29', performer: nomFautif, declarant: nomFautif,
    cle: 'done:shutters:x', stamp: '2026-12-29T20:00:00+01:00'
  });

  const dette = dettesOuvertes(db);

  assert.equal(dette.length, 1);

  passer(db, '2026-12-30');

  // Lundi 04/01 est le premier jour possible : le prochain tour du remplaçant, à partir de là, passe au remplacé.
  const rattrape = lignes(db, `
    SELECT jour FROM tr_tours WHERE tache = 'volets' AND jour >= '2027-01-04'
      AND id IN (SELECT tour_id FROM tr_evenements WHERE cle LIKE 'dette:%')
  `);

  assert.ok(rattrape.length === 0 || rattrape[0].jour >= '2027-01-04');
  assert.ok(dettesOuvertes(db).length <= 1);

  // Plus tard, quand les tours du 04/01 au 11/01 existent, la dette est rendue sur le prochain tour du remplaçant.
  passer(db, '2027-01-04');
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'dette:%'").get().n, 1);
});

test('écart mensuel : une ligne par tâche le 1er, relancé deux fois rien de plus, rien le 10', () => {
  const db = baseDeTest();
  const un = passer(db, '2027-01-01');

  assert.equal(un.ecarts, 11);
  assert.equal(passer(db, '2027-01-01', '11:00:00').ecarts, 0);
  assert.equal(passer(db, '2027-01-10').ecarts, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_ecarts WHERE mois = '2027-01'").get().n, 11);

  const volets = JSON.parse(db.prepare("SELECT detail_json FROM tr_ecarts WHERE tache = 'volets'").get().detail_json);

  assert.ok('peu_declare' in volets);
});

test('aspirateur : le remplacé n avance pas avant le lundi, un autre prend le tour, ses ratés écrits font foi', () => {
  const base = { regles, tache: 'aspirateur', membres: MEMBRES };
  const fait = (jour, auteur) => ({
    cle: `q:aspirateur:${jour}`, tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour, titulaire: auteur, auteur,
    etat: ETAT.FAIT, origine: ORIGINE.IMPORT
  });
  const tours = [fait('2026-12-10', 'M1'), fait('2026-12-13', 'M2')];

  // Sans interdit, c'est à M3 (compte le plus bas, dans l'ordre).
  assert.equal(rejouerAspirateur({ ...base, tours, jour: '2026-12-16' }).prochain.titulaire, 'M3');
  // M3 doit un rattrapage au plus tôt le lundi 21/12 : le tour du 16/12 va à un autre.
  const interdit = rejouerAspirateur({
    ...base, tours, jour: '2026-12-16', interdits: [{ membre: 'M3', jourMin: '2026-12-21' }]
  });

  assert.notEqual(interdit.prochain.titulaire, 'M3');

  // Un raté écrit fait foi même si le rythme d'aujourd'hui ne l'aurait pas encore compté.
  const ecrit = {
    cle: 'p:aspirateur:2026-12-16', tache: 'aspirateur', genre: GENRE.QUOTIDIEN, jour: '2026-12-16', titulaire: 'M1',
    auteur: null, etat: ETAT.RATE, origine: ORIGINE.MOTEUR
  };
  const avecEcrit = rejouerAspirateur({ ...base, tours: [...tours, ecrit], jour: '2026-12-17' });

  assert.equal(avecEcrit.rates.length, 1);
  assert.equal(avecEcrit.rates[0].titulaire, 'M1');
  assert.equal(avecEcrit.rates[0].ecrit, true);
});

test('un raté déclaré plus tard devient fait et compte', () => {
  const db = baseDeTest();
  const tour = db.prepare("SELECT id FROM tr_tours WHERE cle = 'gm:2026-12-27:common'").get().id;

  marquerRate(db, { tourId: tour, stamp: '2027-01-04T00:10:00+01:00' });
  marquerFaitGrandMenage(db, {
    taskId: 'cleaning:2026-12-27:common', responsable: 'Chris', acteur: 'Chris', genre: 'declare',
    cle: 'declare:cleaning:2026-12-27:common', stamp: '2027-01-05T10:00:00+01:00'
  });
  assert.equal(db.prepare('SELECT etat FROM tr_tours WHERE id = ?').get(tour).etat, 'fait');
});

test('la minuterie : entretenirTours ne lève jamais, sans règles ou sans bascule il ne fait rien, avec les deux il entretient', async () => {
  const { entretenirTours } = await import('../src/tours/demarrage.js');
  const horloge = () => new Date('2026-12-28T09:00:00Z');

  assert.equal(entretenirTours({ db: baseDeTest(), regles: null, clock: horloge }), null);
  assert.equal(entretenirTours({ db: baseDeTest({ bascule: false }), regles, clock: horloge }).actif, false);

  const db = baseDeTest();
  const resume = entretenirTours({ db, regles, clock: horloge });

  assert.equal(resume.actif, true);
  assert.deepEqual(resume.erreurs, []);
  assert.equal(resume.tours_crees, 8);
  assert.equal(entretenirTours({ db: {}, regles, clock: horloge }), null);
});

test('B1 : un vieux raté et un tour prévu, déclaration le lendemain du prévu : le prévu est soldé, aucune dette, jour lu = jour déclaré, relance 3 jours après', () => {
  const db = baseDeTest();
  const poser = (jour, titulaire, etat) => db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
    VALUES (?, 'aspirateur', 'quotidien', NULL, ?, ?, ?, 'moteur')
  `).run(`p:aspirateur:${jour}`, jour, titulaire, etat);

  poser('2026-12-24', 3, 'raté');
  poser('2026-12-26', 2, 'prévu');

  const resultat = marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-27', performer: 'Bruno', declarant: 'Bruno',
    cle: 'declare:vacuum_regular:2026-12-27', stamp: '2026-12-27T10:00:00+01:00'
  });
  const etat = (jour) => db.prepare("SELECT etat, auteur_id FROM tr_tours WHERE cle = ?").get(`p:aspirateur:${jour}`);

  assert.equal(etat('2026-12-26').etat, 'fait');
  assert.equal(etat('2026-12-26').auteur_id, 2);
  assert.equal(etat('2026-12-24').etat, 'raté');
  assert.equal(resultat.detteId, null);
  assert.deepEqual(dettesOuvertes(db), []);

  // Les vues lisent le jour déclaré, pas le jour du tour prévu.
  assert.equal(db.prepare("SELECT day FROM ob_events WHERE obligation = 'vacuum_regular'").get().day, '2026-12-27');
  // L'import garde ses lignes : un fait sans motif garde le jour du tour (journal en ajout seul,
  // la ligne sans motif est donc posée sur un autre tour).
  db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('q:ancien', 'aspirateur', 'quotidien', '2026-12-20', 1, 'fait', 'import')`).run();
  const ancien = db.prepare("SELECT id FROM tr_tours WHERE cle = 'q:ancien'").get().id;

  db.prepare(`INSERT INTO tr_evenements (foyer_id, tour_id, action, acteur_id, le, source, cle)
    VALUES (1, ?, 'fait', 1, '2026-12-20T10:00:00+01:00', 'import', 'declare:vacuum_regular:2026-12-20')`).run(ancien);
  assert.equal(db.prepare("SELECT day FROM ob_events WHERE event_key = 'declare:vacuum_regular:2026-12-20'").get().day, '2026-12-20');

  // Le rythme repart du jour déclaré : le prochain passage est trois jours après.
  passer(db, '2026-12-27');
  const suivant = db.prepare("SELECT jour FROM tr_tours WHERE tache = 'aspirateur' AND etat = 'prévu' ORDER BY jour").all();

  assert.deepEqual(suivant.map((ligne) => ligne.jour), ['2026-12-30']);
  assert.equal(passer(db, '2026-12-27').tours_crees, 0);
});

// Le passage d'aspirateur du grand ménage solde le tour d'entretien ouvert,
// et le rappel (premier puis final), l'échéance et les tours manqués suivent le tour écrit.
function simulerRappels(db, config, depuis, jours, { avant = {} } = {}) {
  const rappels = [];
  const journal = [];

  for (let i = 0; i < jours; i += 1) {
    const jour = ajouterJoursTest(depuis, i);

    avant[jour]?.();
    passer(db, jour);

    const rappel = cadenceReminder(
      config, 'vacuum_regular', loadEvents(db), loadVoidIds(db), 0, jour, rappels, null, toursDuMoteur(db)
    );

    if (rappel) {
      rappels.push({ obligation: 'vacuum_regular', member: rappel.holder, day: jour });
      journal.push({ jour, membre: rappel.holder, etape: rappel.stage, echeance: rappel.deadline });
    }
  }

  return { rappels, journal };
}

const ajouterJoursTest = (jour, n) => new Date(Date.parse(`${jour}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

test('aspirateur du grand ménage puis 7 jours de relances, chacun a un premier rappel avant le final et avant d être compté raté', () => {
  const db = baseDeTest();
  const config = loadObligationConfig(OBLIGATIONS);

  db.exec('BEGIN');
  marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-24', performer: 'Bruno', declarant: 'Bruno',
    cle: 'done:vacuum_regular:2026-12-24', stamp: '2026-12-24T09:00:00+01:00'
  });
  db.exec('COMMIT');
  passer(db, '2026-12-24');

  // Le tour d'entretien du 27/12 est à Chris ; Bruno passe l'aspirateur du grand ménage le 28/12.
  const ouvert = db.prepare("SELECT id, titulaire_id FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-27'").get();

  assert.equal(ouvert.titulaire_id, 3);

  const { journal } = simulerRappels(db, config, '2026-12-27', 9, {
    avant: {
      '2026-12-28': () => {
        db.exec('BEGIN');
        marquerFaitGrandMenage(db, {
          taskId: 'cleaning:2026-12-27:vacuum_deep', responsable: 'Bruno', acteur: 'Bruno', genre: 'declare',
          cle: 'declare:cleaning:2026-12-27:vacuum_deep', stamp: '2026-12-28T10:00:00+01:00'
        });
        db.exec('COMMIT');
      }
    }
  });
  const tour = db.prepare("SELECT etat, auteur_id FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-27'").get();

  // Faire sa tâche du grand ménage n'est pas remplacer. Le tour de Chris est
  // seulement couvert (annulé, ni raté ni relancé), aucune dette, et le passage compte pour Bruno.
  assert.equal(tour.etat, 'annulé');
  assert.equal(tour.auteur_id, null);
  assert.deepEqual(dettesOuvertes(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE cle = 'couvert:declare:cleaning:2026-12-27:vacuum_deep:aspirateur'").get().n, 1);

  const lie = db.prepare("SELECT etat, titulaire_id, auteur_id FROM tr_tours WHERE cle LIKE 'q:%:aspirateur'").get();

  assert.deepEqual({ ...lie }, { etat: 'fait', titulaire_id: 2, auteur_id: 2 });
  assert.equal(db.prepare("SELECT performed_by FROM ob_events WHERE event_key = 'declare:cleaning:2026-12-27:vacuum_deep:aspirateur'").get().performed_by, 'Bruno');
  // Aucune relance à Chris pour ce tour couvert après le 28/12.
  assert.ok(!journal.some((x) => x.membre === 'Chris' && x.jour > '2026-12-28' && x.jour <= '2026-12-30'));

  // Chaque rappel final est précédé d'un premier rappel au même membre, le jour du tour au plus tôt.
  const tours = lignes(db, `SELECT t.jour, t.etat, m.name AS membre FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'aspirateur' AND t.origine = 'moteur' ORDER BY t.jour`);

  for (const ligne of journal.filter((x) => x.etape === 'final')) {
    const premier = journal.find((x) => x.membre === ligne.membre && x.etape === 'first' && x.jour < ligne.jour);

    assert.ok(premier, `rappel final de ${ligne.membre} le ${ligne.jour} sans premier rappel`);
    assert.equal(ligne.echeance, ligne.jour);
  }

  // Aucun tour compté raté sans qu'un premier rappel soit parti ce jour-là ou avant, et chaque
  // échéance est le jour du tour plus la marge.
  const rates = tours.filter((ligne) => ligne.etat === 'raté');

  assert.ok(rates.length >= 2, `ratés ${JSON.stringify(lignes(db, "SELECT jour, etat, titulaire_id, origine, cle FROM tr_tours WHERE tache = 'aspirateur' ORDER BY jour"))} ${JSON.stringify(journal)}`);

  for (const rate of rates) {
    assert.ok(journal.some((x) => x.membre === rate.membre && x.etape === 'first' && x.jour >= rate.jour),
      `raté de ${rate.membre} le ${rate.jour} sans premier rappel`);
    assert.ok(journal.some((x) => x.membre === rate.membre && x.etape === 'final' && x.jour === ajouterJoursTest(rate.jour, 1)),
      `raté de ${rate.membre} le ${rate.jour} sans rappel final`);
  }

  // Celui qui vient de passer n'a pas reçu un rappel dans les trois jours qui suivent son passage.
  assert.ok(!journal.some((x) => x.membre === 'Bruno' && x.jour > '2026-12-28' && x.jour <= '2026-12-31'));
  // Relancé deux fois : rien de plus.
  assert.equal(passer(db, '2027-01-04', '10:05:00').tours_crees, 0);
});

test('un tour d avance prévu jamais rappelé est remplacé quand le dernier passage change, un tour rappelé reste', () => {
  const db = baseDeTest();

  db.exec(`CREATE TABLE ob_delivery (delivery_key TEXT, obligation TEXT, kind TEXT, member_id INTEGER, delivery_day TEXT, status TEXT)`);
  db.exec('BEGIN');
  marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-24', performer: 'Bruno', declarant: 'Bruno',
    cle: 'done:vacuum_regular:2026-12-24', stamp: '2026-12-24T09:00:00+01:00'
  });
  db.exec('COMMIT');
  passer(db, '2026-12-24');

  const ouverts = () => lignes(db, `SELECT t.cle, t.jour, t.etat, m.name AS membre FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'aspirateur' AND t.origine = 'moteur' ORDER BY t.jour, t.id`);

  assert.deepEqual(ouverts().map((t) => [t.jour, t.etat]), [['2026-12-27', 'prévu']]);

  // Alex passe le 25/12 : il solde le tour du 27/12 (Chris, dette) ; le tour suivant est écrit.
  db.exec('BEGIN');
  const faite = marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-25', performer: 'Alex', declarant: 'Alex',
    cle: 'done:vacuum_regular:2026-12-25', stamp: '2026-12-25T09:00:00+01:00'
  });
  db.exec('COMMIT');
  passer(db, '2026-12-25');
  assert.deepEqual(ouverts().map((t) => [t.jour, t.etat]), [['2026-12-27', 'fait'], ['2026-12-28', 'prévu']]);

  // Le passage est annulé : le tour du 27/12 redevient prévu, le tour du 28/12 (jamais rappelé) est annulé.
  db.exec('BEGIN');
  annulerFaitQuotidien(db, { evenementVue: faite.evenementId, memberName: 'Alex', role: 'declarant', stamp: '2026-12-25T10:00:00+01:00' });
  db.exec('COMMIT');
  passer(db, '2026-12-25', '10:05:00');
  assert.deepEqual(ouverts().map((t) => [t.jour, t.etat]), [['2026-12-27', 'prévu'], ['2026-12-28', 'annulé']]);
  assert.equal(passer(db, '2026-12-25', '10:10:00').tours_crees, 0);

  // Le passage est refait : le tour du 28/12 est rouvert, il n'est pas dupliqué.
  db.exec('BEGIN');
  const refaite = marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-25', performer: 'Alex', declarant: 'Alex',
    cle: 'done:vacuum_regular:2026-12-25-bis', stamp: '2026-12-25T11:00:00+01:00'
  });
  db.exec('COMMIT');
  passer(db, '2026-12-25', '11:05:00');
  assert.deepEqual(ouverts().map((t) => [t.jour, t.etat]), [['2026-12-27', 'fait'], ['2026-12-28', 'prévu']]);
  assert.equal(passer(db, '2026-12-25', '11:10:00').tours_crees, 0);

  // Un tour dont le rappel est parti garde sa place, même si le passage change.
  const prochain = ouverts().find((t) => t.etat === 'prévu');

  db.prepare(`INSERT INTO ob_delivery VALUES ('ob:test', 'vacuum_regular', 'turn_nudge', (SELECT id FROM members WHERE name = ?), ?, 'sent')`)
    .run(prochain.membre, prochain.jour);
  db.exec('BEGIN');
  annulerFaitQuotidien(db, { evenementVue: refaite.evenementId, memberName: 'Alex', role: 'declarant', stamp: '2026-12-25T12:00:00+01:00' });
  db.exec('COMMIT');
  passer(db, '2026-12-25', '12:05:00');
  assert.deepEqual(ouverts().filter((t) => t.etat !== 'annulé').map((t) => [t.jour, t.etat]), [['2026-12-27', 'prévu'], ['2026-12-28', 'prévu']]);
});

test('un ✅ ou une déclaration tardive solde d abord le tour du déclarant, pas celui d un autre daté du jour', () => {
  const db = baseDeTest();

  const poser = (jour, titulaire, etat) => db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
    VALUES (?, 'aspirateur', 'quotidien', NULL, ?, ?, ?, 'moteur')
  `).run(`p:aspirateur:${jour}`, jour, titulaire, etat);

  // 30/12 : le tour de Chris du 28/12 est raté, celui de Bruno du 30/12 est prévu.
  poser('2026-12-28', 3, 'raté');
  poser('2026-12-30', 2, 'prévu');

  const fait = marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour: '2026-12-30', performer: 'Chris', declarant: 'Chris',
    cle: 'done:vacuum_regular:rappel-29', stamp: '2026-12-30T09:00:00+01:00', source: 'private'
  });
  const etat = (jour) => db.prepare('SELECT etat, auteur_id FROM tr_tours WHERE cle = ?').get(`p:aspirateur:${jour}`);

  assert.equal(etat('2026-12-28').etat, 'fait');
  assert.equal(etat('2026-12-28').auteur_id, 3);
  assert.equal(etat('2026-12-30').etat, 'prévu');
  assert.equal(fait.detteId, null);
  assert.deepEqual(dettesOuvertes(db), []);

  // Un témoin qui déclare pour Chris : c'est le performeur qui compte.
  const db2 = baseDeTest();

  db2.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('p:aspirateur:2026-12-28', 'aspirateur', 'quotidien', '2026-12-28', 3, 'rappelé', 'moteur')`).run();
  db2.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('p:aspirateur:2026-12-30', 'aspirateur', 'quotidien', '2026-12-30', 2, 'prévu', 'moteur')`).run();
  marquerFaitQuotidien(db2, {
    obligation: 'vacuum_regular', jour: '2026-12-30', performer: 'Chris', declarant: 'Alex',
    cle: 'attest:vacuum_regular:t1', stamp: '2026-12-30T09:00:00+01:00'
  });
  assert.equal(db2.prepare("SELECT etat FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-28'").get().etat, 'fait');
  assert.equal(db2.prepare("SELECT etat FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-30'").get().etat, 'prévu');

  // Sans tour propre, le remplacement d'un autre reste : dette, comme avant.
  const db3 = baseDeTest();

  db3.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('p:aspirateur:2026-12-30', 'aspirateur', 'quotidien', '2026-12-30', 2, 'prévu', 'moteur')`).run();

  const remplace = marquerFaitQuotidien(db3, {
    obligation: 'vacuum_regular', jour: '2026-12-30', performer: 'Chris', declarant: 'Chris',
    cle: 'done:vacuum_regular:r1', stamp: '2026-12-30T09:00:00+01:00'
  });

  assert.ok(remplace.detteId);
  assert.equal(db3.prepare("SELECT etat FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-30'").get().etat, 'fait');
});

test('aspirateur du grand ménage : tour du déclarant soldé fait, tour d un autre couvert, annuler le grand ménage rouvre le tour', () => {
  const declarer = (db, qui, cle) => {
    db.exec('BEGIN');
    const r = marquerFaitGrandMenage(db, {
      taskId: 'cleaning:2026-12-27:vacuum_deep', responsable: 'Bruno', acteur: qui, genre: qui === 'Bruno' ? 'declare' : 'attest',
      cle, stamp: '2026-12-28T10:00:00+01:00'
    });

    db.exec('COMMIT');

    return r;
  };
  const poser = (db, jour, titulaire, etat) => db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
    VALUES (?, 'aspirateur', 'quotidien', NULL, ?, ?, ?, 'moteur')
  `).run(`p:aspirateur:${jour}`, jour, titulaire, etat);
  const etat = (db, jour) => db.prepare('SELECT etat, auteur_id, lie_a_tour_id FROM tr_tours WHERE cle = ?').get(`p:aspirateur:${jour}`);

  // Le tour ouvert est celui de Bruno : soldé fait, lié au grand ménage, sans second tour.
  const db = baseDeTest();

  poser(db, '2026-12-27', 2, 'prévu');

  const premier = declarer(db, 'Bruno', 'declare:cleaning:2026-12-27:vacuum_deep');

  assert.equal(etat(db, '2026-12-27').etat, 'fait');
  assert.equal(etat(db, '2026-12-27').auteur_id, 2);
  assert.equal(premier.lieTourId, db.prepare("SELECT id FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-27'").get().id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE cle LIKE 'q:%:aspirateur'").get().n, 0);
  assert.deepEqual(dettesOuvertes(db), []);

  // Annuler le grand ménage rouvre le tour du déclarant.
  db.exec('BEGIN');
  rouvrirGrandMenage(db, {
    taskId: 'cleaning:2026-12-27:vacuum_deep', eventKey: 'declare:cleaning:2026-12-27:vacuum_deep', memberName: 'Bruno',
    role: 'declarant', stamp: '2026-12-28T11:00:00+01:00'
  });
  db.exec('COMMIT');
  assert.equal(etat(db, '2026-12-27').etat, 'prévu');

  // Le tour ouvert est celui de Chris : couvert, puis rouvert à l'annulation, jamais raté entre-temps.
  const db2 = baseDeTest();

  poser(db2, '2026-12-27', 3, 'prévu');
  declarer(db2, 'Bruno', 'declare:cleaning:2026-12-27:vacuum_deep');
  assert.equal(etat(db2, '2026-12-27').etat, 'annulé');
  assert.equal(passer(db2, '2026-12-30').rates, 0);
  assert.equal(etat(db2, '2026-12-27').etat, 'annulé');
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n, 0);
  db2.exec('BEGIN');
  rouvrirGrandMenage(db2, {
    taskId: 'cleaning:2026-12-27:vacuum_deep', eventKey: 'declare:cleaning:2026-12-27:vacuum_deep', memberName: 'Bruno',
    role: 'declarant', stamp: '2026-12-28T11:00:00+01:00'
  });
  db2.exec('COMMIT');
  assert.equal(etat(db2, '2026-12-27').etat, 'prévu');
  assert.equal(db2.prepare("SELECT etat FROM tr_tours WHERE cle LIKE 'q:%:aspirateur'").get().etat, 'annulé');

  // Un raté d'un autre est déjà compté : il n'est pas couvert.
  const db3 = baseDeTest();

  poser(db3, '2026-12-25', 3, 'raté');
  declarer(db3, 'Bruno', 'declare:cleaning:2026-12-27:vacuum_deep');
  assert.equal(etat(db3, '2026-12-25').etat, 'raté');
});
