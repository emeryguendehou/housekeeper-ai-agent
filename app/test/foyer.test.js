// E06 stories 6.2, 6.4 et 6.5 : administratrice lue en base, accueil d'un foyer neuf, arrivées et départs.
// Foyer inventé, base en mémoire ou dans un dossier temporaire, envois simulés. Aucune vraie base, aucun réseau.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { avancerAccueil, fixerDebut } from '../src/accueilFoyer.js';
import { texteAnnulationTropTard, CANCEL_TOO_LATE_TEXT } from '../src/completionFlow.js';
import { texteEssai, TEST_TEXT } from '../src/doneButtons.js';
import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { lectureAvecAncres, nomAdministratrice } from '../src/foyer.js';
import { createFoyer } from '../src/foyerAgent.js';
import { envoyerMessages, sortieDuFoyer } from '../src/foyerMessages.js';
import { INTRO_TEXT_TEMPLATE, introText } from '../src/memberIntro.js';
import {
  appliquerArrivee, appliquerDepart, comparerAuGroupe, confirmerArrivee, membresDuFoyer, repondreArrivee,
  repondreMouvement
} from '../src/mouvementsMembres.js';
import { effacerMembre } from '../src/dataErasure.js';
import { reportAllowed } from '../src/systemReport.js';
import { comptes, titulaireRotationJour } from '../src/tours/comptes.js';
import { lireAbsences, lireTours } from '../src/tours/donnees.js';
import { entretenir } from '../src/tours/entretien.js';
import { dernierInstantane } from '../src/tours/instantane.js';
import { appliquerChoix, etatAccord } from '../src/accord.js';
import { executer } from '../tools/foyerAdmin.js';
import { dossierTemporaire, reglesDepot } from './toursHelpers.js';

const NOMS = ['Nadia', 'Karim', 'Chloé'];
const NUMERO = (rang) => `3360000000${rang}@s.whatsapp.net`;
const MARDI = new Date('2027-01-05T11:00:00+01:00');
const ISO = '2027-01-05T11:00:00+01:00';
const ALLUMEES = ['arrivees_departs', 'regles_source_unique', 'absences', 'declarations'];

const lignes = (db, sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));

function allumer(db, noms) {
  for (const nom of noms) {
    db.prepare("INSERT OR REPLACE INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x')").run(nom);
  }
}

// Base d'un foyer inventé, avec les règles du dépôt en instantané et les tours posés par l'entretien.
function baseFoyer({
  chemin = ':memory:', noms = NOMS, fonctions = ALLUMEES, administratrice = 1, etat = 'en service',
  debut = '2027-01-10', depart = 'gardées', tours = true
} = {}) {
  const db = new DatabaseSync(chemin);

  db.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, whatsapp_id TEXT UNIQUE,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)));
    CREATE TABLE hk_member_identity (member_id INTEGER PRIMARY KEY REFERENCES members(id), lid_jid TEXT UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('configured', 'verified', 'revoked')), verified_at TEXT,
      intro_sent_at TEXT, private_delivery_enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
    CREATE TABLE hk_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT);
  `);
  appliquerSchema(db, schemaFile());
  allumer(db, fonctions);

  noms.forEach((nom, i) => {
    db.prepare('INSERT INTO members (id, name, whatsapp_id) VALUES (?, ?, ?)').run(i + 1, nom, NUMERO(i + 1));
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, intro_sent_at, private_delivery_enabled, updated_at)
      VALUES (?, 'configured', ?, ?, 'x')`).run(i + 1, etat === 'en service' ? ISO : null, etat === 'en service' ? 1 : 0);
    db.prepare("INSERT INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, 'accepté', ?)").run(i + 1, i + 1);
  });

  if (administratrice !== null) {
    db.prepare(`INSERT INTO fo_foyer (foyer_id, administratrice_id, etat, debut_le, donnees_au_depart, cree_le, mis_a_jour)
      VALUES (1, ?, ?, ?, ?, 'x', 'x')`).run(administratrice, etat, debut, depart);
  }

  const lecture = reglesDepot();

  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, ?, ?, ?, '{}')")
    .run(lecture.empreinte, JSON.stringify(lecture.regles), ISO);
  db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2027-01-04', '2027-01-04T10:45:00+01:00', 1)").run();

  if (tours) entretien(db);

  return db;
}

const regles = (db) => lectureAvecAncres(db, { ok: true, ...dernierInstantane(db), regles: dernierInstantane(db).regles }).regles;

function entretien(db, now = MARDI) {
  const stamp = now === MARDI ? ISO : now.toISOString();
  const resume = entretenir(db, { regles: regles(db), jour: stamp.slice(0, 10), maintenant: stamp });

  assert.deepEqual(resume.erreurs, []);

  return resume;
}

const participants = (...rangs) => [
  { id: '33699999999@s.whatsapp.net' }, ...rangs.map((rang) => ({ id: `lid${rang}@lid`, phoneNumber: NUMERO(rang) }))
];
const BOT = ['33699999999:4@s.whatsapp.net'];

const ouvertsDe = (db, id) => lignes(db,
  "SELECT * FROM tr_tours WHERE titulaire_id = ? AND etat IN ('prévu', 'rappelé')", id);
const messages = (db) => lignes(db, 'SELECT * FROM fo_messages ORDER BY id');
const sansDeuxPoints = (db) => {
  for (const message of messages(db)) {
    assert.ok(!message.texte.includes(':'), message.texte);
    for (const bouton of JSON.parse(message.boutons_json ?? '[]')) assert.ok(!bouton.label.includes(':'));
  }
};

function photo(db) {
  return JSON.stringify([
    lignes(db, 'SELECT * FROM members ORDER BY id'), lignes(db, 'SELECT * FROM fo_membres ORDER BY id'),
    lignes(db, 'SELECT * FROM tr_tours ORDER BY id'), lignes(db, 'SELECT * FROM tr_evenements ORDER BY id'),
    lignes(db, 'SELECT * FROM fo_absences ORDER BY id'), lignes(db, 'SELECT * FROM fo_ancres ORDER BY id'),
    lignes(db, 'SELECT id, etat, genre, member_id FROM fo_mouvements ORDER BY id'), messages(db)
  ]);
}

function fauxEnvoi() {
  const partis = [];

  return {
    partis,
    send: async (chat, content) => {
      partis.push({ chat, content });

      return { key: { id: `M${partis.length}` } };
    }
  };
}

async function envoyer(db, envoi, now = MARDI) {
  return envoyerMessages(db, { sortie: sortieDuFoyer(db, { sendMessage: envoi.send, isConnected: () => true }), now });
}

describe('6.2 administratrice lue en base', () => {
  test('sans ligne fo_foyer, les textes et les droits sont ceux d\'aujourd\'hui', () => {
    const db = baseFoyer({ noms: ['Alex', 'Bruno', 'Chris'], administratrice: null, tours: false, fonctions: ['suivi'] });

    assert.equal(nomAdministratrice(db), 'Alex');
    assert.equal(texteAnnulationTropTard(db), CANCEL_TOO_LATE_TEXT);
    assert.equal(texteEssai(nomAdministratrice(db)), TEST_TEXT);
    assert.equal(introText('Bruno'), INTRO_TEXT_TEMPLATE.replace('{prénom}', 'Bruno'));
    assert.equal(reportAllowed(db, { isGroup: false, memberName: 'Alex' }), true);
    assert.equal(reportAllowed(db, { isGroup: false, memberName: 'Bruno' }), false);
  });

  test('dans un foyer inventé, aucun prénom réel dans les textes', () => {
    const db = baseFoyer({ administratrice: 2, tours: false, fonctions: ['suivi'] });

    assert.equal(nomAdministratrice(db), 'Karim');
    assert.match(texteAnnulationTropTard(db), /demande à Karim\.$/);
    assert.match(texteEssai(nomAdministratrice(db)), /^Bonjour Karim\./);
    assert.match(introText('Nadia', { administratrice: 'Karim' }), /administré par Karim\./);
    assert.equal(reportAllowed(db, { isGroup: false, memberName: 'Karim' }), true);
    assert.equal(reportAllowed(db, { isGroup: false, memberName: 'Alex' }), false);
  });

  test('sans ancre, la lecture des règles est rendue telle quelle', () => {
    const db = baseFoyer({ tours: false });
    const lecture = reglesDepot();

    assert.equal(lectureAvecAncres(db, lecture), lecture);
  });
});

describe('6.5 détection et question à l\'administratrice', () => {
  test('fonction éteinte, rien n\'est lu, écrit ni envoyé', async () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');

    baseFoyer({ chemin, fonctions: ['declarations', 'absences'] }).close();

    let lectures = 0;
    const envoi = fauxEnvoi();
    const foyer = createFoyer({
      dbFile: chemin, sendMessage: envoi.send, isConnected: () => true, groupId: 'g@g.us', clock: () => MARDI,
      readParticipants: async () => { lectures += 1; return participants(1, 2); }
    });

    await foyer.passage({ groupe: true });
    assert.equal(foyer.intercepter({ key: { remoteJid: NUMERO(1), id: 'A' } }, 'oui c\'est Dana'), false);
    assert.equal(foyer.intercepter({ key: { remoteJid: NUMERO(1), id: 'B' } }, 'bonjour'), false);
    foyer.fermer();

    const db = new DatabaseSync(chemin);

    assert.equal(lectures, 0);
    assert.equal(envoi.partis.length, 0);
    assert.equal(messages(db).length, 0);
  });

  test('départ vu une seule fois, rien ne change sans le oui, un non ne repose pas la question', async () => {
    const db = baseFoyer();
    const avant = lignes(db, 'SELECT * FROM tr_tours ORDER BY id');

    assert.deepEqual(comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI }),
      { nouvelles: 1, caduques: 0 });
    assert.deepEqual(comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI }),
      { nouvelles: 0, caduques: 0 });
    assert.deepEqual(lignes(db, 'SELECT * FROM tr_tours ORDER BY id'), avant);
    assert.equal(membresDuFoyer(db).length, 3);

    const envoi = fauxEnvoi();

    await envoyer(db, envoi);
    await envoyer(db, envoi);
    assert.equal(envoi.partis.length, 1);
    assert.equal(envoi.partis[0].chat, NUMERO(1));
    assert.match(envoi.partis[0].content.text, /^Bonjour Nadia\.\nChloé n'est plus dans le groupe/);

    repondreMouvement(db, { id: 1, oui: false, cle: 'reponse:1', adminId: 1, now: MARDI });
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI }).nouvelles, 0);
    assert.equal(membresDuFoyer(db).length, 3);
    // La personne revient puis repart : la question est reposée.
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2, 3), botJids: BOT, now: MARDI }).caduques, 1);
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI }).nouvelles, 1);
    sansDeuxPoints(db);
  });

  test('la nuit, la question attend ; identité incomplète, aucun départ ; groupe inconnu, rien', async () => {
    const db = baseFoyer();

    assert.equal(comparerAuGroupe(db, {
      participants: [{ id: 'a@lid', phoneNumber: NUMERO(1) }, { id: 'inconnu@lid' }], now: MARDI
    }).nouvelles, 0);
    assert.equal(comparerAuGroupe(db, { participants: [{ id: '33611111111@s.whatsapp.net' }], now: MARDI }).nouvelles, 0);
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI }).nouvelles, 1);

    const envoi = fauxEnvoi();

    await envoyer(db, envoi, new Date('2027-01-05T23:00:00+01:00'));
    assert.equal(envoi.partis.length, 0);
  });
});

describe('6.5 départ', () => {
  test('tours ouverts redistribués avec explication, rotation continue, données gardées, rejeu refusé', () => {
    const db = baseFoyer();
    const volets = lignes(db, "SELECT jour, titulaire_id FROM tr_tours WHERE tache = 'volets' AND jour >= '2027-01-05' ORDER BY jour");
    const resultat = appliquerDepart(db, { memberId: 3, now: MARDI });

    assert.equal(resultat.fait, true, JSON.stringify(resultat));
    assert.equal(resultat.donnees, 'gardées');
    assert.deepEqual(ouvertsDe(db, 3), []);
    assert.deepEqual(lignes(db, 'SELECT name, active, whatsapp_id FROM members WHERE id = 3'),
      [{ name: 'Chloé', active: 0, whatsapp_id: NUMERO(3) }]);
    assert.deepEqual(lignes(db, 'SELECT status, private_delivery_enabled AS p FROM hk_member_identity WHERE member_id = 3'),
      [{ status: 'revoked', p: 0 }]);
    // La personne qui avait le tour du jour le garde (si elle reste).
    if (volets[0].titulaire_id !== 3) {
      assert.equal(lignes(db, "SELECT titulaire_id AS t FROM tr_tours WHERE tache = 'volets' AND jour = '2027-01-05' AND etat = 'prévu'")[0].t,
        volets[0].titulaire_id);
    }
    // Les jours suivants, les deux personnes alternent, comme la rotation des règles avec l'ancre neuve.
    for (const tour of lignes(db, "SELECT t.jour, m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.tache = 'volets' AND t.jour >= '2027-01-05' AND t.etat = 'prévu'")) {
      assert.equal(tour.name, titulaireRotationJour(regles(db), 'volets', tour.jour, ['Nadia', 'Karim']), tour.jour);
    }

    const explications = messages(db).filter((m) => m.cle.includes(':explication:'));

    assert.ok(explications.length >= 1);
    for (const message of explications) assert.match(message.texte, /^Bonjour (Nadia|Karim)\.\nChloé a quitté l'appartement/);
    sansDeuxPoints(db);

    const apres = photo(db);

    assert.equal(appliquerDepart(db, { memberId: 3, now: MARDI }).motif, 'membre_inconnu');
    entretien(db);
    entretien(db);
    assert.deepEqual(ouvertsDe(db, 3), []);
    assert.equal(photo(db).length >= apres.length, true);
  });

  test('cycle du grand ménage déjà réparti : redistribué ou laissé sans personne, jamais deux tâches de même taille', () => {
    const db = baseFoyer({ noms: ['Nadia', 'Karim', 'Chloé', 'Dana'] });

    entretien(db, new Date('2027-01-08T11:00:00+01:00'));

    const cycle = db.prepare("SELECT id, echeance FROM tr_cycles WHERE echeance >= '2027-01-05' ORDER BY dimanche LIMIT 1").get();

    assert.ok(cycle, 'un cycle doit être réparti');
    assert.equal(appliquerDepart(db, { memberId: 4, now: new Date('2027-01-08T12:00:00+01:00') }).fait, true);

    const tailles = { bathroom: 'g', kitchen: 'g', common: 'g', toilets: 'p', vacuum_deep: 'p', mop: 'p' };
    const vus = new Set();

    for (const tour of lignes(db, "SELECT tache, titulaire_id AS t, etat FROM tr_tours WHERE cycle_id = ? AND etat != 'annulé'", cycle.id)) {
      assert.notEqual(tour.t, 4);
      assert.ok(!vus.has(`${tour.t}:${tailles[tour.tache]}`), 'deux tâches de même taille');
      vus.add(`${tour.t}:${tailles[tour.tache]}`);
    }
  });

  test('choix effacées : données effacées, numéro retiré, ligne members gardée', () => {
    const db = baseFoyer({ depart: 'effacées', fonctions: [...ALLUMEES, 'effacement_complet'] });
    const resultat = appliquerDepart(db, { memberId: 2, now: MARDI });

    assert.equal(resultat.donnees, 'effacées', JSON.stringify(resultat));
    assert.deepEqual(lignes(db, 'SELECT name, whatsapp_id FROM members WHERE id = 2'), [{ name: 'Karim', whatsapp_id: null }]);
  });

  test('effacement éteint : données gardées et dit ; administratrice : successeur exigé', () => {
    const db = baseFoyer({ depart: 'effacées' });

    assert.equal(appliquerDepart(db, { memberId: 1, now: MARDI }).motif, 'successeur_requis');

    const resultat = appliquerDepart(db, { memberId: 1, successeurId: 2, now: MARDI });

    assert.equal(resultat.donnees, 'effacement_eteint');
    assert.equal(nomAdministratrice(db), 'Karim');
  });

  test('sans la source unique des règles, rien n\'est écrit', () => {
    const db = baseFoyer({ fonctions: ['arrivees_departs', 'absences', 'declarations'] });
    const avant = photo(db);

    assert.equal(appliquerDepart(db, { memberId: 3, now: MARDI }).motif, 'source_unique');
    assert.equal(appliquerArrivee(db, { prenom: 'Dana', contact: NUMERO(4), now: MARDI }).motif, 'source_unique');
    assert.equal(photo(db), avant);
  });
});

describe('6.5 arrivée', () => {
  test('question, « oui c\'est », tours du quotidien tout de suite, égalité, messages à la nouvelle personne', async () => {
    const db = baseFoyer();

    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI }).nouvelles, 1);
    assert.match(messages(db)[0].texte, /son numéro finit par 0004/);
    await envoyer(db, fauxEnvoi());
    assert.equal(repondreArrivee(db, { texte: 'bonjour', cle: 'reponse:0', adminId: 1, now: MARDI }), null);

    const demande = repondreArrivee(db, { texte: 'Oui c’est dana !', cle: 'reponse:1', adminId: 1, now: MARDI });

    assert.equal(demande.motif, 'confirmation');

    const resultat = confirmerArrivee(db, {
      id: demande.mouvement, prenom: demande.prenom, cle: 'reponse:b', adminId: 1, now: MARDI
    });

    assert.equal(resultat.fait, true, JSON.stringify(resultat));
    assert.equal(resultat.prenom, 'Dana');
    assert.deepEqual(membresDuFoyer(db).map((m) => m.name), ['Nadia', 'Karim', 'Chloé', 'Dana']);
    entretien(db);
    assert.ok(ouvertsDe(db, 4).some((t) => t.tache === 'volets'));

    const jusque = comptes({
      tours: lireTours(db), membres: ['Nadia', 'Karim', 'Chloé', 'Dana'], absences: lireAbsences(db), taches: ['aspirateur'],
      jusqua: '2027-01-05'
    }).aspirateur;

    assert.ok(jusque.Dana >= Math.min(jusque.Nadia, jusque.Karim, jusque.Chloé));

    const envoi = fauxEnvoi();

    await envoyer(db, envoi);
    await envoyer(db, envoi);

    const aDana = envoi.partis.filter((m) => m.chat === NUMERO(4));

    assert.equal(aDana.length, 1, 'la présentation seule, la demande d\'accord est éteinte');
    assert.match(aDana[0].content.text, /^Salut Dana .*administré par Nadia\./);
    assert.ok(db.prepare('SELECT intro_sent_at AS v FROM hk_member_identity WHERE member_id = 4').get().v);
    sansDeuxPoints(db);

    // Rejeu du même message et de la même comparaison : rien de plus.
    const avant = photo(db);

    assert.equal(repondreArrivee(db, { texte: 'oui c\'est Dana', cle: 'reponse:2', adminId: 1, now: MARDI }), null);
    comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI });
    assert.equal(photo(db), avant);
  });

  test('prénom pris refusé, foyer de six au maximum, retour d\'une personne partie', () => {
    const db = baseFoyer();

    assert.equal(appliquerArrivee(db, { prenom: 'karim', contact: NUMERO(4), now: MARDI }).motif, 'prenom_pris');
    assert.equal(appliquerArrivee(db, { prenom: 'Dana', contact: NUMERO(2), now: MARDI }).motif, 'numero_pris');
    assert.equal(appliquerDepart(db, { memberId: 3, now: MARDI }).fait, true);

    const retour = appliquerArrivee(db, { prenom: 'Chloé', contact: NUMERO(3), now: MARDI });

    assert.equal(retour.memberId, 3);

    for (const [prenom, rang] of [['Dana', 4], ['Eli', 5], ['Fanny', 6]]) {
      assert.equal(appliquerArrivee(db, { prenom, contact: NUMERO(rang), now: MARDI }).fait, true);
    }

    assert.equal(appliquerArrivee(db, { prenom: 'Gil', contact: NUMERO(7), now: MARDI }).motif, 'foyer_plein');
  });
});

describe('6.4 accueil', () => {
  const neuf = () => baseFoyer({
    etat: 'installation', fonctions: ['accueil_foyer', 'accord', 'declarations'], tours: false
  });

  test('accords, présentation à ceux qui acceptent, date confirmée, un seul envoi même relancé', async () => {
    const db = neuf();
    const envoi = fauxEnvoi();

    avancerAccueil(db, { now: MARDI });
    avancerAccueil(db, { now: MARDI });
    await envoyer(db, envoi);
    await envoyer(db, envoi);
    assert.deepEqual(envoi.partis.map((m) => m.chat), [NUMERO(2), NUMERO(3)]);
    assert.match(envoi.partis[0].content.text, /^Bonjour Karim\./);
    assert.match(envoi.partis[0].content.text, /Nadia, qui administre/);
    assert.equal(etatAccord(db, 2), 'accord demandé');

    appliquerChoix(db, { memberId: 2, choix: 'accepte', cle: 'a', now: MARDI });
    avancerAccueil(db, { now: MARDI });
    await envoyer(db, envoi);
    assert.equal(envoi.partis.length, 2, 'une réponse manque, rien de plus ne part');

    appliquerChoix(db, { memberId: 3, choix: 'refuse', cle: 'b', now: MARDI });
    avancerAccueil(db, { now: MARDI });
    avancerAccueil(db, { now: MARDI });
    await envoyer(db, envoi);
    await envoyer(db, envoi);

    const suite = envoi.partis.slice(2);

    assert.deepEqual(suite.map((m) => m.chat), [NUMERO(2), NUMERO(1)]);
    assert.match(suite[0].content.text, /^Salut Karim/);
    assert.match(suite[1].content.text, /^Bonjour Nadia\.\nLe premier grand ménage est prévu la semaine du dimanche 10 janvier/);
    assert.ok(!envoi.partis.slice(2).some((m) => m.chat === NUMERO(3)), 'la personne qui a refusé ne reçoit plus rien');
    sansDeuxPoints(db);
  });

  test('foyer en service : jamais d\'accueil, même fonction allumée', () => {
    const db = baseFoyer({ fonctions: ['accueil_foyer', 'accord'], tours: false });

    avancerAccueil(db, { now: MARDI });
    assert.equal(messages(db).length, 0);
  });

  test('autre date : ancre du cycle écrite, date passée ou hors dimanche refusée', () => {
    const db = neuf();

    assert.equal(fixerDebut(db, { jour: '2027-01-12', now: MARDI }).motif, 'date');
    assert.equal(fixerDebut(db, { jour: '2027-01-17', now: MARDI }).fait, true);
    assert.deepEqual(lignes(db, 'SELECT tache, ancre FROM fo_ancres'), [{ tache: 'cycle', ancre: '2027-01-03' }]);
    assert.equal(db.prepare('SELECT debut_le AS d FROM fo_foyer').get().d, '2027-01-17');
  });
});

describe('réponses de l\'administratrice dans l\'agent', () => {
  test('bouton d\'un autre ignoré, message de l\'administratrice appliqué une seule fois', async () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');

    baseFoyer({ chemin }).close();

    const envoi = fauxEnvoi();
    const foyer = createFoyer({
      dbFile: chemin, sendMessage: envoi.send, isConnected: () => true, groupId: 'g@g.us', clock: () => MARDI,
      botJids: () => BOT, readParticipants: async () => participants(1, 2)
    });
    const bouton = (chat, id) => ({
      key: { remoteJid: chat, id }, message: { buttonsResponseMessage: { selectedButtonId: 'hk:foyer:1:oui' } }
    });

    await foyer.passage({ groupe: true });
    assert.equal(envoi.partis.length, 1);
    assert.equal(foyer.intercepter(bouton(NUMERO(2), 'X')), true);
    assert.equal(foyer.intercepter(bouton('g@g.us', 'Y')), true);

    const db = new DatabaseSync(chemin);

    assert.equal(membresDuFoyer(db).length, 3);
    assert.equal(foyer.intercepter(bouton(NUMERO(1), 'Z')), true);
    assert.equal(foyer.intercepter(bouton(NUMERO(1), 'Z')), true);
    assert.equal(membresDuFoyer(db).length, 2);
    await foyer.passage();
    await foyer.passage();
    assert.equal(envoi.partis.filter((m) => m.content.text.startsWith('C\'est noté, Chloé')).length, 1);
    foyer.fermer();
  });

  test('en échec, le bouton reste hors du fil de l\'agent et rien n\'est écrit', async () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');
    const db = baseFoyer({ chemin });
    const foyer = createFoyer({
      dbFile: chemin, sendMessage: fauxEnvoi().send, isConnected: () => false, groupId: 'g@g.us', clock: () => MARDI
    });

    comparerAuGroupe(db, { participants: participants(1, 2), botJids: BOT, now: MARDI });
    db.exec("CREATE TRIGGER panne BEFORE UPDATE ON members BEGIN SELECT RAISE(ABORT, 'panne'); END");

    const avant = photo(db);

    assert.equal(foyer.intercepter({
      key: { remoteJid: NUMERO(1), id: 'P' }, message: { buttonsResponseMessage: { selectedButtonId: 'hk:foyer:1:oui' } }
    }), true);
    assert.equal(photo(db), avant);
    foyer.fermer();
  });
});

describe('outil du PC', () => {
  test('aperçu sans écriture, apply refusé fonction éteinte, numéro jamais affiché', () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');
    const ouvert = baseFoyer({ chemin });
    const avant = photo(ouvert);

    const apercu = executer(['depart', '--db', chemin, '--prenom', 'Chloé'], MARDI);

    assert.equal(apercu.ecrit, false);
    assert.equal(photo(ouvert), avant);
    assert.ok(apercu.tours.length > 0);

    const arrivee = executer(['arrivee', '--db', chemin, '--prenom', 'Dana', '--numero', '+33 6 00 00 00 04'], MARDI);

    assert.ok(!JSON.stringify(arrivee).includes('33600000004'));
    assert.equal(photo(ouvert), avant);

    ouvert.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'arrivees_departs'").run();
    assert.throws(() => executer(['depart', '--db', chemin, '--prenom', 'Chloé', '--apply'], MARDI), /éteinte/);
    allumer(ouvert, ['arrivees_departs']);
    assert.equal(executer(['depart', '--db', chemin, '--prenom', 'Chloé', '--apply'], MARDI).ecrit, true);
    assert.equal(executer(['depart', '--db', chemin, '--prenom', 'Chloé', '--apply'], MARDI).motif, 'membre_inconnu');
    assert.equal(executer(['etat', '--db', chemin]).membres.length, 2);
    assert.throws(() => executer(['etat', '--db', '/app/data/housekeeper.sqlite']), /Refus|introuvable/);
  });
});

describe('relecture du 31/12 : arrivées, personne mise de côté, effacement', () => {
  const PLUS_EFFACEMENT = [...ALLUMEES, 'effacement_complet'];
  const gmOuverts = (db, id) => lignes(db,
    "SELECT * FROM tr_tours WHERE titulaire_id = ? AND genre = 'grand ménage' AND etat IN ('prévu', 'rappelé') AND jour >= '2027-01-05' ORDER BY id", id);
  const tours = (db) => JSON.stringify([
    lignes(db, 'SELECT * FROM tr_tours ORDER BY id'), lignes(db, 'SELECT * FROM tr_evenements ORDER BY id')
  ]);
  const boutons = (message) => JSON.parse(message.boutons_json ?? '[]').map((bouton) => bouton.id);

  test('défaut 1 : « oui c\'est fait » ne crée personne, et aucune réponse n\'est prise avant l\'envoi de la question', async () => {
    const db = baseFoyer();

    comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI });

    const avant = photo(db);

    // La question n'est pas encore partie (nuit, jour de fête) : le message suit son chemin.
    assert.equal(repondreArrivee(db, { texte: 'oui c\'est Dana', cle: 'reponse:0', adminId: 1, now: MARDI }), null);
    assert.equal(photo(db), avant);

    await envoyer(db, fauxEnvoi());

    const partie = photo(db);

    for (const texte of [
      'oui c\'est fait', 'Oui, c’est bon !', 'oui c\'est noté', 'oui c\'est moi', 'oui c\'est ok merci', 'oui c\'est pas grave'
    ]) {
      assert.equal(repondreArrivee(db, { texte, cle: `reponse:${texte}`, adminId: 1, now: MARDI }), null, texte);
    }

    assert.equal(photo(db), partie);
    assert.equal(membresDuFoyer(db).length, 3);
  });

  test('défaut 1 : rien n\'est créé avant le bouton « Ajouter <prénom> ? Oui »', async () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');
    const db = baseFoyer({ chemin });
    const envoi = fauxEnvoi();
    const foyer = createFoyer({
      dbFile: chemin, sendMessage: envoi.send, isConnected: () => true, groupId: 'g@g.us', clock: () => MARDI,
      botJids: () => BOT, readParticipants: async () => participants(1, 2, 3, 4)
    });
    const touche = (idBouton, id) => foyer.intercepter({
      key: { remoteJid: NUMERO(1), id }, message: { buttonsResponseMessage: { selectedButtonId: idBouton } }
    });

    await foyer.passage({ groupe: true });
    assert.equal(foyer.intercepter({ key: { remoteJid: NUMERO(1), id: 'T1' } }, 'oui c\'est dana'), true);
    await foyer.passage();
    assert.equal(membresDuFoyer(db).length, 3);
    assert.equal(lignes(db, 'SELECT * FROM members').length, 3);

    const demande = messages(db).at(-1);

    assert.match(demande.texte, /^Ajouter Dana au foyer \?/);
    assert.deepEqual(boutons(demande), ['hk:foyer:1:ajouter:Dana', 'hk:foyer:1:corriger']);
    assert.ok(envoi.partis.every((m) => m.chat === NUMERO(1)), 'rien vers le numéro inconnu');

    // Non : la question d'arrivée reste ouverte, rien n'est ajouté.
    assert.equal(touche('hk:foyer:1:corriger', 'C1'), true);
    assert.equal(membresDuFoyer(db).length, 3);
    assert.equal(db.prepare('SELECT etat FROM fo_mouvements WHERE id = 1').get().etat, 'à confirmer');

    assert.equal(touche('hk:foyer:1:ajouter:Dana', 'O1'), true);
    assert.equal(touche('hk:foyer:1:ajouter:Dana', 'O1'), true);
    assert.equal(touche('hk:foyer:1:ajouter:Dana', 'O2'), true);
    assert.deepEqual(membresDuFoyer(db).map((m) => m.name), ['Nadia', 'Karim', 'Chloé', 'Dana']);
    assert.equal(messages(db).at(-1).texte, 'C\'est déjà réglé.');
    sansDeuxPoints(db);
    foyer.fermer();
  });

  test('botJids vide : le groupe n\'est pas comparé, le numéro de l\'agent n\'est pas pris pour une arrivée', async () => {
    const dossier = dossierTemporaire();
    const chemin = join(dossier, 'foyer.sqlite');
    const db = baseFoyer({ chemin });
    let identite = [undefined, undefined];
    const envoi = fauxEnvoi();
    const foyer = createFoyer({
      dbFile: chemin, sendMessage: envoi.send, isConnected: () => true, groupId: 'g@g.us', clock: () => MARDI,
      botJids: () => identite, readParticipants: async () => participants(1, 2)
    });

    await foyer.passage({ groupe: true });
    assert.equal(lignes(db, 'SELECT * FROM fo_mouvements').length, 0);
    assert.equal(envoi.partis.length, 0);

    // Identité connue au passage suivant : la comparaison a lieu, sans attendre dix minutes.
    identite = BOT;
    await foyer.passage();
    assert.deepEqual(lignes(db, 'SELECT genre, member_id FROM fo_mouvements'), [{ genre: 'départ', member_id: 3 }]);
    foyer.fermer();
  });

  test('défaut 2 : mis de côté, les tâches non faites d\'un cycle figé passent aux autres, le retour les rend', () => {
    const db = baseFoyer();
    const avant = gmOuverts(db, 3);

    assert.ok(avant.length >= 1, 'un cycle figé donne des tâches à la personne');

    appliquerChoix(db, { memberId: 3, choix: 'cote', cle: 'c1', now: MARDI });

    assert.deepEqual(gmOuverts(db, 3), []);

    const reprises = avant.map((tour) => lignes(db, 'SELECT * FROM tr_tours WHERE id = ?', tour.id)[0]);

    for (const tour of reprises) {
      assert.ok([1, 2].includes(tour.titulaire_id), tour.tache);
      assert.equal(tour.etat, 'prévu');
    }

    if (reprises.length === 2) assert.notEqual(reprises[0].titulaire_id, reprises[1].titulaire_id);

    entretien(db);
    entretien(db);
    assert.deepEqual(gmOuverts(db, 3), []);

    const stable = tours(db);

    entretien(db);
    assert.equal(tours(db), stable);

    appliquerChoix(db, { memberId: 3, choix: 'accepte', cle: 'a1', now: MARDI });
    assert.deepEqual(gmOuverts(db, 3).map((t) => t.id), avant.map((t) => t.id));
    entretien(db);
    assert.deepEqual(gmOuverts(db, 3).map((t) => t.id), avant.map((t) => t.id));
  });

  test('défaut 2 : un cycle figé après la mise de côté ne garde rien à la personne', () => {
    const db = baseFoyer({ tours: false });

    appliquerChoix(db, { memberId: 3, choix: 'cote', cle: 'c1', now: MARDI });
    entretien(db);
    assert.ok(lignes(db, "SELECT * FROM tr_tours WHERE genre = 'grand ménage'").length > 0);
    assert.deepEqual(gmOuverts(db, 3), []);
  });

  test('défaut 2 : une tâche déjà faite reste à la personne', () => {
    const db = baseFoyer();
    const [premier] = gmOuverts(db, 3);

    db.prepare("UPDATE tr_tours SET etat = 'fait', auteur_id = 3 WHERE id = ?").run(premier.id);
    appliquerChoix(db, { memberId: 3, choix: 'cote', cle: 'c1', now: MARDI });
    assert.equal(lignes(db, 'SELECT titulaire_id AS t FROM tr_tours WHERE id = ?', premier.id)[0].t, 3);
  });

  test('défaut 5 : effacer une personne mise de côté ne lui rend pas ses tours', () => {
    const db = baseFoyer({ fonctions: PLUS_EFFACEMENT });
    const ouverts = () => lignes(db,
      "SELECT * FROM tr_tours WHERE titulaire_id = 3 AND etat IN ('prévu', 'rappelé') AND jour >= '2027-01-05'");

    appliquerChoix(db, { memberId: 3, choix: 'cote', cle: 'c1', now: MARDI });
    entretien(db);
    assert.deepEqual(ouverts(), []);

    const efface = effacerMembre(db, { memberId: 3, origine: 'admin', raison: 'essai', now: MARDI });

    assert.equal(efface.fait, true);
    entretien(db);
    entretien(db);
    assert.deepEqual(ouverts(), []);
    assert.equal(etatAccord(db, 3), 'mis de côté');

    const absences = () => lignes(db, `SELECT a.source, a.fin, s.cle, s.annulee_le FROM fo_absences a
      JOIN fo_absences_suivi s ON s.absence_id = a.id WHERE a.member_id = 3 AND a.source = 'accord'`);

    assert.equal(absences().length, 1);
    assert.equal(absences()[0].fin, null);
    assert.equal(absences()[0].annulee_le, null);
    assert.match(absences()[0].cle, /^efface-\d+$/);

    const stable = JSON.stringify(absences());

    const plusTard = new Date(MARDI.getTime() + 60_000);

    assert.equal(effacerMembre(db, { memberId: 3, origine: 'admin', raison: 'essai', now: plusTard }).comptes.absences,
      undefined);
    assert.equal(JSON.stringify(absences()), stable);

    // Le retour ferme toujours cette absence.
    appliquerChoix(db, { memberId: 3, choix: 'accepte', cle: 'a1', now: MARDI });
    assert.equal(lignes(db, `SELECT * FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
      WHERE a.member_id = 3 AND s.annulee_le IS NULL AND a.fin IS NULL`).length, 0);
  });

  test('défaut 12 : effacer l\'administratrice rend la question en attente caduque, puis elle est reposée', () => {
    const db = baseFoyer({ fonctions: PLUS_EFFACEMENT });
    const mouvements = () => lignes(db, 'SELECT etat, contact FROM fo_mouvements ORDER BY id');

    comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI });
    assert.equal(effacerMembre(db, { memberId: 1, origine: 'admin', raison: 'essai', now: MARDI }).fait, true);
    assert.deepEqual(mouvements(), [{ etat: 'caduc', contact: null }]);
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI }).nouvelles, 1);
    assert.equal(comparerAuGroupe(db, { participants: participants(1, 2, 3, 4), botJids: BOT, now: MARDI }).nouvelles, 0);
    assert.equal(messages(db).filter((m) => m.cle.endsWith(':question')).length, 1);
  });
});
