// E03 étape B : « mes prochains rappels » (fonction prochains_rappels, ancien nom reminders.upcoming, éteinte par
// défaut). Ce fichier prouve :
//  1. la parité avec le moteur Python (fixture tests/fixtures/prochains_rappels_cases.json : mêmes jours, mêmes
//     sujets, mêmes heures de départ que les aperçus du moteur) ;
//  2. aucun rappel d'une autre personne, une seule veille de volets par jour ;
//  3. le jour même : les livraisons déjà envoyées ou écartées ne sont plus « à venir » ;
//  4. préférences, tâches faites, textes sans deux-points ;
//  5. l'outil : privé seulement, fonction éteinte ou sans ligne = outil absent et refusé ;
//  6. inertie : tout éteint, objet des fonctions et déclarations d'avant.
// Aucun réseau, numéros fictifs, bases en mémoire.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import {
  JOURS_REGARDES, UPCOMING_TOOL, heureEnLettres, lireProchainsRappels, prochainsRappelsAllumes, texteDesRappels
} from '../src/prochainsRappels.js';
import { FIXTURES } from './obligationsHelpers.js';
import { baseE03, contexte, lignes, tourAspirateur } from './e03Helpers.js';

const SCENARIOS = JSON.parse(readFileSync(join(FIXTURES, 'prochains_rappels_cases.json'), 'utf8')).scenarios;
const CAS = SCENARIOS.find((s) => s.nom === 'fin_decembre');
const MAINTENANT = new Date(CAS.maintenant);
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

// Base de la fixture (grand ménage du 27/12, volets, textiles), avec la fonction allumée ou non.
function baseFixture({ allumee = true, scenario = CAS } = {}) {
  const db = new DatabaseSync(':memory:');

  // Le dump range les tables par nom : les références entre tables ne sont vérifiées qu'une fois tout chargé.
  db.exec('PRAGMA foreign_keys = OFF');

  for (const instruction of scenario.setup) db.exec(instruction);

  if (allumee) {
    db.prepare(`INSERT OR REPLACE INTO ob_switches (name, enabled, operation_key, updated_at)
      VALUES ('reminders.upcoming', 1, 'op-test', 'x')`).run();
  }

  return db;
}

const lire = (db, membre, now = MAINTENANT) => lireProchainsRappels(db, { memberName: membre, now });
const forme = (rappels) => rappels.map((r) => [r.jour, r.sujet, r.heure]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// ------------------------------------------------------------
// 1. Parité avec le moteur Python
// ------------------------------------------------------------

test('la fixture couvre huit jours, trois membres et trois sujets', () => {
  assert.equal(CAS.jours, JOURS_REGARDES + 1);
  assert.deepEqual(Object.keys(CAS.attendu).sort(), ['Alex', 'Bruno', 'Chris']);

  const sujets = new Set(Object.values(CAS.attendu).flat().map(([, sujet]) => sujet));

  assert.ok(sujets.has('grand_menage') && sujets.has('volets'));
});

for (const scenario of SCENARIOS) {
  for (const membre of ['Alex', 'Bruno', 'Chris']) {
    test(`parité avec les aperçus du moteur, scénario ${scenario.nom}, pour ${membre}`, () => {
      const db = baseFixture({ scenario });
      const lu = lire(db, membre, new Date(scenario.maintenant));

      assert.deepEqual(forme(lu.rappels), scenario.attendu[membre].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    });
  }
}

test('le scénario de janvier contient un samedi des textiles', () => {
  const janvier = SCENARIOS.find((s) => s.nom === 'janvier');

  assert.ok(Object.values(janvier.attendu).flat().some(([, sujet]) => sujet === 'textiles'));
});

test('chaque jour de la fenêtre a exactement un titulaire de volets', () => {
  const db = baseFixture();
  const parJour = new Map();

  for (const membre of ['Alex', 'Bruno', 'Chris']) {
    for (const rappel of lire(db, membre).rappels.filter((r) => r.sujet === 'volets')) {
      parJour.set(rappel.jour, [...(parJour.get(rappel.jour) ?? []), membre]);
    }
  }

  assert.equal(parJour.size, JOURS_REGARDES + 1);

  for (const [jour, membres] of parJour) assert.equal(membres.length, 1, `${jour} ${membres}`);
});

test('le remplacement du 31/12 : Bruno est prévenu la veille, le titulaire d origine ne l est pas', () => {
  const db = baseFixture();
  const bruno = lire(db, 'Bruno').rappels.filter((r) => r.sujet === 'volets').map((r) => r.jour);

  assert.ok(bruno.includes('2026-12-30'));

  for (const autre of ['Alex', 'Chris']) {
    assert.ok(!lire(db, autre).rappels.some((r) => r.sujet === 'volets' && r.jour === '2026-12-30'), autre);
  }
});

// ------------------------------------------------------------
// 2. Texte
// ------------------------------------------------------------

test('texte : dates en toutes lettres, heures de départ, aucun deux-points, aucun prénom', () => {
  const db = baseFixture();

  for (const membre of ['Alex', 'Bruno', 'Chris']) {
    const { message } = lire(db, membre);

    aucunDeuxPoints(message);
    assert.ok(message.startsWith('Tes prochains rappels, '), message);
    assert.ok(message.endsWith('Rien d\'autre d\'ici lundi 4 janvier.'), message);
    assert.ok(!message.includes(membre), message);
    assert.ok(/\d{4}-\d{2}-\d{2}/.test(message) === false, message);
    assert.ok(message.includes('à partir de 18 h'), message);
  }
});

test('texte : aucun rappel, une phrase simple', () => {
  assert.equal(texteDesRappels([], '2027-01-04'), 'Tu n\'as aucun rappel prévu d\'ici lundi 4 janvier.');
  assert.equal(heureEnLettres('18:00'), '18 h');
  assert.equal(heureEnLettres('10:05'), '10 h 05');
});

// ------------------------------------------------------------
// 3. Le jour même
// ------------------------------------------------------------

function livraison(db, { cle, obligation, kind, membre, jour, statut, depuis = '18:00' }) {
  db.prepare(`
    INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
      preference_scope, priority, created_by, status, created_at, updated_at)
    VALUES (?, ?, ?, 'member', ?, ?, ?, 'x', 'Message prépare.', ?, 0, 'scheduler', ?, 'x', 'x')
  `).run(cle, obligation, kind, membre, jour, depuis, obligation, statut);
}

test('le jour même : un message déjà envoyé n est plus à venir, un message planned l est', () => {
  const db = baseFixture();
  const soir = new Date('2026-12-28T20:00:00Z'); // 21 h 00 à Paris : plus rien de calculé pour aujourd'hui

  // Chris est titulaire des volets du lendemain (29/12 est le jour visé du 28/12), avec livraison déjà envoyée.
  livraison(db, { cle: 'ob:shutters:eve:2026-12-29:m3', obligation: 'shutters', kind: 'calendar_reminder', membre: 3, jour: '2026-12-28', statut: 'sent' });
  assert.ok(!lire(db, 'Chris', soir).rappels.some((r) => r.jour === '2026-12-28' && r.sujet === 'volets'));

  const db2 = baseFixture();

  livraison(db2, { cle: 'ob:shutters:eve:2026-12-29:m3', obligation: 'shutters', kind: 'calendar_reminder', membre: 3, jour: '2026-12-28', statut: 'planned' });
  assert.ok(lire(db2, 'Chris', soir).rappels.some((r) => r.jour === '2026-12-28' && r.sujet === 'volets'));

  const db3 = baseFixture();

  livraison(db3, { cle: 'ob:shutters:eve:2026-12-29:m3', obligation: 'shutters', kind: 'calendar_reminder', membre: 3, jour: '2026-12-28', statut: 'skipped' });
  assert.ok(!lire(db3, 'Chris', soir).rappels.some((r) => r.jour === '2026-12-28' && r.sujet === 'volets'));
});

test('le jour même sans livraison : compté tant que l heure de départ n est pas passée, plus après', () => {
  const db = baseFixture();
  const midi = new Date('2026-12-28T11:00:00Z'); // 12 h à Paris
  const nuit = new Date('2026-12-28T19:30:00Z'); // 20 h 30 à Paris

  assert.ok(lire(db, 'Alex', midi).rappels.some((r) => r.jour === '2026-12-28' && r.sujet === 'grand_menage'));
  assert.ok(!lire(db, 'Alex', nuit).rappels.some((r) => r.jour === '2026-12-28' && r.sujet === 'grand_menage'));
});

// ------------------------------------------------------------
// 4. Tâches faites, préférences
// ------------------------------------------------------------

test('plus aucune tâche ouverte : plus de rappel du grand ménage pour cette personne', () => {
  const db = baseFixture();

  db.prepare("UPDATE tm_tasks SET status = 'completed', completed_at = 'x', completed_by = 'Alex' WHERE assigned_to = 'Alex'").run();
  assert.ok(!lire(db, 'Alex').rappels.some((r) => r.sujet === 'grand_menage'));
  assert.ok(lire(db, 'Bruno').rappels.some((r) => r.sujet === 'grand_menage'));
});

test('préférence « pas de rappel » ce jour-là : le rappel du grand ménage disparaît de la liste', () => {
  const db = baseFixture();
  const jid = db.prepare("SELECT whatsapp_id FROM members WHERE name = 'Alex'").get().whatsapp_id;

  db.prepare(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, start_date, end_date, source_message_key, created_at)
    VALUES (?, 'mute', 'single_date', '2026-12-30', '2026-12-30', 'k1', 'x')`).run(jid);
  const jours = lire(db, 'Alex').rappels.filter((r) => r.sujet === 'grand_menage').map((r) => r.jour);

  assert.ok(!jours.includes('2026-12-30'));
  assert.ok(jours.includes('2026-12-28'));
});

test('une personne inconnue ou inactive : aucun rappel, pas d erreur', () => {
  const db = baseFixture();

  assert.deepEqual(lire(db, 'Inconnu').rappels, []);
  assert.deepEqual(lire(db, undefined).rappels, []);
});

// ------------------------------------------------------------
// 5. L'outil
// ------------------------------------------------------------

const outil = (db, contextOverrides = {}, args = {}, membre = 'Alex') =>
  executeHouseholdTool(db, UPCOMING_TOOL, args, { ...contexte(membre, '2026-12-28'), now: MAINTENANT, ...contextOverrides });

test('outil : privé, rend les rappels de l auteur et un message sans deux-points', () => {
  const db = baseFixture();
  const resultat = outil(db);

  assert.equal(resultat.error, undefined, JSON.stringify(resultat));
  assert.ok(resultat.rappels.length >= 4);
  assert.deepEqual(resultat.rappels.map((r) => r.sujet).filter((s) => !['grand_menage', 'volets', 'textiles', 'aspirateur'].includes(s)), []);
  aucunDeuxPoints(resultat.message);
  assert.equal(resultat.message, lire(db, 'Alex').message);
});

test('outil : refusé dans le groupe, refusé sans membre identifié, refusé avec des paramètres', () => {
  const db = baseFixture();

  assert.equal(outil(db, { isGroup: true }).error, 'Outil non autorisé.');
  assert.ok(outil(db, { memberName: undefined }).error);
  assert.ok(outil(db, {}, { membre: 'Bruno' }).error);
});

test('outil : fonction éteinte ou sans ligne, refusé', () => {
  const db = baseFixture({ allumee: false });

  assert.equal(prochainsRappelsAllumes(db), false);
  assert.ok(outil(db).error);
});

test('outil : l identité vient du contexte, jamais des arguments', () => {
  const db = baseFixture();
  const bruno = outil(db, {}, {}, 'Bruno');
  const alex = outil(db, {}, {}, 'Alex');

  assert.notEqual(bruno.message, alex.message);
});

// ------------------------------------------------------------
// 6. Inertie
// ------------------------------------------------------------

test('fonction éteinte : l outil n est pas déclaré, l objet des fonctions n a pas la clé', () => {
  const eteinte = baseE03();
  const features = obligationFeatures(eteinte);

  assert.equal('prochainsRappels' in features, false);
  assert.equal(obligationToolDeclarations(features).some((d) => d.name === UPCOMING_TOOL), false);

  const allumee = baseE03({ fonctions: ['declarations', 'prochains_rappels'] });
  const avec = obligationFeatures(allumee);

  assert.equal(avec.prochainsRappels, true);
  assert.equal(obligationToolDeclarations(avec).filter((d) => d.name === UPCOMING_TOOL).length, 1);

  // Les autres déclarations sont inchangées.
  const sansLui = obligationToolDeclarations(avec).filter((d) => d.name !== UPCOMING_TOOL);

  assert.equal(JSON.stringify(sansLui), JSON.stringify(obligationToolDeclarations(features)));
});

test('la description de l outil n a aucun deux-points, la déclaration est en lecture seule', () => {
  const avec = obligationFeatures(baseE03({ fonctions: ['declarations', 'prochains_rappels'] }));
  const declaration = obligationToolDeclarations(avec).find((d) => d.name === UPCOMING_TOOL);

  aucunDeuxPoints(declaration.description);
  assert.deepEqual(declaration.parameters.properties, {});
});

test('lecture seule : aucune ligne écrite en appelant l outil', () => {
  const db = baseFixture();
  const avant = JSON.stringify(db.prepare("SELECT name, (SELECT COUNT(*) FROM pragma_table_info(name)) AS c FROM sqlite_master WHERE type = 'table' ORDER BY name").all());
  const comptes = (base) => base.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map(({ name }) => [name, base.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]);
  const lignesAvant = comptes(db);

  outil(db);
  outil(db, {}, {}, 'Bruno');
  assert.deepEqual(comptes(db), lignesAvant);
  assert.equal(JSON.stringify(db.prepare("SELECT name, (SELECT COUNT(*) FROM pragma_table_info(name)) AS c FROM sqlite_master WHERE type = 'table' ORDER BY name").all()), avant);
});

// ------------------------------------------------------------
// 7. Aspirateur d'entretien : les mêmes jours que le moteur (second rappel, tour de la veille, silence)
// ------------------------------------------------------------

function baseAspirateur({ silence = [] } = {}) {
  const db = baseE03({ fonctions: ['declarations', 'prochains_rappels', 'aspirateur_entretien', ...(silence.length ? ['silence_fetes'] : [])] });

  // Le grand ménage ne compte pas ici : ses tours sont fermés pour ne voir que l'aspirateur.
  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE genre = 'grand ménage'").run();
  if (silence.length) {
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, 'x', '{}')`)
      .run(JSON.stringify({ messages: { silence: [{ depuis: '2026-01-01', valeur: silence }] } }));
  }

  return db;
}

const aspi = (db, membre, maintenant) => lire(db, membre, new Date(maintenant)).rappels
  .filter((r) => r.sujet === 'aspirateur').map((r) => [r.jour, r.etape]);
const nudge = (db, { jour, membre, statut }) => livraison(db, {
  cle: `ob:vacuum_regular:nudge:${jour}:m${membre}`, obligation: 'vacuum_regular', kind: 'turn_nudge', membre, jour, statut, depuis: '10:00'
});

test('aspirateur : le tour du jour annonce le premier rappel aujourd hui et le rappel final demain', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-28');
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T08:00:00+01:00'), [['2026-12-28', 'first'], ['2026-12-29', 'final']]);
  assert.deepEqual(aspi(db, 'Alex', '2026-12-28T08:00:00+01:00'), []);
  assert.deepEqual(aspi(db, 'Bruno', '2026-12-28T08:00:00+01:00'), []);
});

test('aspirateur : le tour de la veille, premier rappel parti, annonce le rappel final d aujourd hui même avant 9 h 45', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-27');
  nudge(db, { jour: '2026-12-27', membre: 3, statut: 'sent' });
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T08:00:00+01:00'), [['2026-12-28', 'final']]);
  // Le jour d'après, l'échéance est passée : plus rien.
  assert.deepEqual(aspi(db, 'Chris', '2026-12-29T08:00:00+01:00'), []);
});

test('aspirateur : le rappel final du jour déjà envoyé n est plus à venir, un rappel planned l est', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-27');
  nudge(db, { jour: '2026-12-27', membre: 3, statut: 'sent' });
  nudge(db, { jour: '2026-12-28', membre: 3, statut: 'planned' });
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T11:00:00+01:00'), [['2026-12-28', 'final']]);
  db.prepare("UPDATE ob_delivery SET status = 'sent' WHERE delivery_key LIKE '%2026-12-28%'").run();
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T20:00:00+01:00'), []);
});

test('aspirateur : premier rappel envoyé aujourd hui, il reste le rappel final de demain', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-28');
  nudge(db, { jour: '2026-12-28', membre: 3, statut: 'sent' });
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T20:00:00+01:00'), [['2026-12-29', 'final']]);
});

test('aspirateur : le tour de la veille dont le premier rappel n est pas parti reçoit encore un premier rappel', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-27');
  nudge(db, { jour: '2026-12-27', membre: 3, statut: 'skipped' });
  // Échéance le 28 : rien n'est parti, le rappel du jour est donc un premier rappel, sans rappel final derrière.
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T08:00:00+01:00'), [['2026-12-28', 'first']]);
});

test('aspirateur : un jour de silence est sauté et repousse l échéance au jour parlant suivant', () => {
  const db = baseAspirateur({ silence: ['2026-12-29'] });

  tourAspirateur(db, 'Chris', '2026-12-28');
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T08:00:00+01:00'), [['2026-12-28', 'first'], ['2026-12-30', 'final']]);

  const veille = baseAspirateur({ silence: ['2026-12-28'] });

  tourAspirateur(veille, 'Chris', '2026-12-27');
  nudge(veille, { jour: '2026-12-27', membre: 3, statut: 'sent' });
  // Le 28 est en silence : rien ce jour-là, l'échéance est le 29.
  assert.deepEqual(aspi(veille, 'Chris', '2026-12-28T08:00:00+01:00'), [['2026-12-29', 'final']]);
});

test('aspirateur : seul le premier tour ouvert fait foi, un tour fait ou annulé ne rappelle rien', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-26');
  tourAspirateur(db, 'Bruno', '2026-12-28');
  // Le tour de Chris est le premier ouvert : Bruno n'est pas rappelé avant lui.
  assert.deepEqual(aspi(db, 'Bruno', '2026-12-28T08:00:00+01:00'), []);

  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE titulaire_id = 3 AND tache = 'aspirateur'").run();
  assert.deepEqual(aspi(db, 'Bruno', '2026-12-28T08:00:00+01:00'), [['2026-12-28', 'first'], ['2026-12-29', 'final']]);
  assert.deepEqual(aspi(db, 'Chris', '2026-12-28T08:00:00+01:00'), []);
});

test('aspirateur : texte du dernier rappel, dates en toutes lettres, aucun deux-points', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-27');
  nudge(db, { jour: '2026-12-27', membre: 3, statut: 'sent' });

  const { message, rappels } = lire(db, 'Chris', new Date('2026-12-28T08:00:00+01:00'));

  aucunDeuxPoints(message);
  assert.ok(message.includes('lundi 28 décembre pour le dernier rappel de ton tour d\'aspirateur d\'entretien'), message);
  assert.deepEqual(rappels.filter((r) => r.sujet === 'aspirateur'), [{ jour: '2026-12-28', heure: null, sujet: 'aspirateur', etape: 'final' }]);
});

test('aspirateur : fonction éteinte ou bascule absente, aucun rappel et rien d écrit', () => {
  const eteinte = baseAspirateur();

  tourAspirateur(eteinte, 'Chris', '2026-12-28');
  eteinte.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'aspirateur_entretien'").run();
  assert.deepEqual(aspi(eteinte, 'Chris', '2026-12-28T08:00:00+01:00'), []);

  const avantBascule = baseE03({ bascule: false, fonctions: ['declarations', 'prochains_rappels', 'aspirateur_entretien'] });
  assert.deepEqual(aspi(avantBascule, 'Chris', '2026-12-28T08:00:00+01:00'), []);
});

test('aspirateur : lecture seule, aucune ligne écrite', () => {
  const db = baseAspirateur();

  tourAspirateur(db, 'Chris', '2026-12-27');
  nudge(db, { jour: '2026-12-27', membre: 3, statut: 'sent' });

  const comptes = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]));
  const avant = comptes();

  aspi(db, 'Chris', '2026-12-28T08:00:00+01:00');
  assert.equal(comptes(), avant);
  assert.equal(lignes(db, 'SELECT COUNT(*) AS n FROM ob_delivery')[0].n, 1);
});
