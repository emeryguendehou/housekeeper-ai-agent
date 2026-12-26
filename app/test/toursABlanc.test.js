// E01 story 1.2 : l outil de calcul à blanc, ses refus et ses écritures sur une copie.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { executer, lireArguments, refuserVraieBase, texte } from '../tools/toursABlanc.js';
import { lireMembres, prenomsDesMembres } from '../src/tours/donnees.js';
import { BASE, FOYER, SCHEMA, ancienDeParite, baseDeTest, dossierTemporaire } from './toursHelpers.js';

const COMMUNS = ['--regles-base', BASE, '--regles-foyer', FOYER, '--schema', SCHEMA];

function preparer({ avecGenerateur = true } = {}) {
  const dossier = dossierTemporaire();
  const copie = join(dossier, 'copie.sqlite');

  baseDeTest(copie).close();

  const { ancien, parite } = ancienDeParite();

  if (avecGenerateur) ancien.generateur = parite.cycles_generes;

  const fichier = join(dossier, 'ancien.json');

  writeFileSync(fichier, JSON.stringify(ancien));

  return { dossier, copie, fichier, parite };
}

const sha = (fichier) => createHash('sha256').update(readFileSync(fichier)).digest('hex');

test('les arguments obligatoires sont vérifiés', () => {
  assert.throws(() => lireArguments(['--le', '2026-12-21']), /--db/);
  assert.throws(() => lireArguments(['--db', 'x']), /--le/);
  assert.throws(() => lireArguments(['--db', 'x', '--le', '2026-02-30']), /--le/);
  assert.throws(() => lireArguments(['--db', 'x', '--le', '2026-12-21', '--inconnue']), /inconnue/);
  assert.throws(() => lireArguments(['--db', 'x', '--le']), /Valeur manquante/);

  const options = lireArguments(['--db', 'x', '--le', '2026-12-21']);

  assert.equal(options.bascule, '2026-12-21');
  assert.equal(options.avenir, 3);
  assert.equal(options.ecrireCopie, false);
});

test('la vraie base est refusée par son nom, même copiée sous un autre dossier', () => {
  const dossier = dossierTemporaire();

  mkdirSync(join(dossier, 'data'));
  writeFileSync(join(dossier, 'data', 'housekeeper.sqlite'), '');
  writeFileSync(join(dossier, 'copie.sqlite'), '');

  assert.throws(() => refuserVraieBase(join(dossier, 'data', 'housekeeper.sqlite')), /vraie base/);
  assert.throws(() => refuserVraieBase(join(dossier, 'data', 'housekeeper.sqlite-wal')), /vraie base|introuvable/);
  assert.throws(() => refuserVraieBase(join(dossier, 'absente.sqlite')), /introuvable/);
  assert.equal(refuserVraieBase(join(dossier, 'copie.sqlite')), join(dossier, 'copie.sqlite'));
});

test('à blanc : cycles identiques à l ancien générateur, code zéro, base inchangée', async () => {
  const { copie, fichier } = preparer();
  const avant = sha(copie);
  const rapport = await executer(['--db', copie, '--le', '2026-12-21', '--ancien', fichier, '--avenir', '6', ...COMMUNS]);

  assert.equal(rapport.code, 0);
  assert.equal(rapport.sourceMembres, 'members');
  assert.equal(rapport.comparaison.generateur.length, 6);
  assert.ok(rapport.comparaison.generateur.every((ligne) => ligne.identique === true));
  assert.deepEqual(rapport.lacunes, []);
  assert.equal(sha(copie), avant, 'la base ne doit pas changer sans --ecrire-copie');
  assert.match(texte(rapport), /Code de sortie 0/);
  assert.doesNotMatch(texte(rapport), /@s\.whatsapp\.net/);

  const lecteur = new DatabaseSync(copie);

  assert.equal(lecteur.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, 0);
  assert.equal(lecteur.prepare('SELECT COUNT(*) AS n FROM rg_snapshots').get().n, 0);
  lecteur.close();
});

test('une différence avec l ancien générateur donne le code trois', async () => {
  const { copie, dossier, parite } = preparer({ avecGenerateur: false });
  const { ancien } = ancienDeParite();
  const faux = structuredClone(parite.cycles_generes);

  [faux[0].repartition.bathroom, faux[0].repartition.kitchen] = [faux[0].repartition.kitchen, faux[0].repartition.bathroom];
  ancien.generateur = faux;

  const fichier = join(dossier, 'ancien-faux.json');

  writeFileSync(fichier, JSON.stringify(ancien));

  const rapport = await executer(['--db', copie, '--le', '2026-12-21', '--ancien', fichier, ...COMMUNS]);

  assert.equal(rapport.code, 3);
  assert.equal(rapport.comparaison.generateur[0].identique, false);
});

test('un cycle figé sans tours donne le code un', async () => {
  const { copie, fichier } = preparer();
  const rapport = await executer(['--db', copie, '--le', '2027-01-12', '--ancien', fichier, '--avenir', '1', ...COMMUNS]);

  assert.equal(rapport.code, 1);
  assert.equal(rapport.lacunes[0].dimanche, '2027-01-24');
});

test('sans cycle posé ni --ancien, l outil refuse au lieu d inventer', async () => {
  const { copie } = preparer();

  await assert.rejects(executer(['--db', copie, '--le', '2026-12-21', ...COMMUNS]), /Aucun cycle posé/);
});

test('--ecrire-copie écrit l import dans la copie, une seule fois, sans rien supprimer', async () => {
  const { copie, fichier } = preparer();
  const argv = ['--db', copie, '--le', '2026-12-21', '--ancien', fichier, '--avenir', '6', '--ecrire-copie', ...COMMUNS];
  const premier = await executer(argv);
  const second = await executer(argv);

  assert.deepEqual(premier.ecriture, { membres: 3, cycles: 3, tours: 18 });
  assert.deepEqual(second.ecriture, { membres: 0, cycles: 0, tours: 0 });
  assert.equal(second.sourceMembres, 'fo_membres');
  assert.equal(second.sourceTours, 'tr_tours');
  assert.equal(JSON.stringify(second.cycles), JSON.stringify(premier.cycles));
  assert.equal(JSON.stringify(second.quotidien), JSON.stringify(premier.quotidien));
  assert.equal(second.code, 0);

  const db = new DatabaseSync(copie);
  const n = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

  assert.equal(n('fo_membres'), 3);
  assert.equal(n('tr_cycles'), 3);
  assert.equal(n('tr_tours'), 18);
  assert.equal(n('rg_snapshots'), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hk_audit_log WHERE domain = 'rule'").get().n, 1);
  assert.equal(n('tr_evenements'), 0);
  assert.equal(db.prepare('SELECT COUNT(DISTINCT cle) AS n FROM tr_tours').get().n, 18);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_tours WHERE origine = 'import'").get().n, 18);
  db.close();
});

test('un membre inactif ne reçoit aucun tour, mais son prénom reste interdit dans les règles', () => {
  const db = baseDeTest();

  db.prepare("INSERT INTO members (id, name, whatsapp_id, active) VALUES (4, 'M4', NULL, 0)").run();
  db.prepare('UPDATE members SET active = 0 WHERE name = ?').run('M2');

  assert.deepEqual(lireMembres(db).membres, ['M1', 'M3']);
  assert.equal(lireMembres(db).source, 'members');
  assert.deepEqual(prenomsDesMembres(db), ['M1', 'M2', 'M3', 'M4']);
  db.close();
});

test('tr_evenements est un journal en ajout seul', () => {
  const db = baseDeTest();

  db.prepare(`
    INSERT INTO tr_evenements (action, le, source, cle) VALUES ('fait', '2026-12-21', 'test', 'e1')
  `).run();

  assert.throws(() => db.prepare("UPDATE tr_evenements SET motif = 'x'").run(), /ajout seul/);
  assert.throws(() => db.prepare('DELETE FROM tr_evenements').run(), /ajout seul/);
  assert.throws(() => db.prepare(`
    INSERT INTO tr_evenements (action, le, source, cle) VALUES ('fait', '2026-12-21', 'test', 'e1')
  `).run(), /UNIQUE/);
  assert.throws(() => db.prepare(`
    INSERT INTO tr_evenements (action, le, source, cle) VALUES ('inconnue', '2026-12-21', 'test', 'e2')
  `).run(), /CHECK/);
  db.close();
});

test('les tables neuves refusent un état inconnu et un tour en double', () => {
  const db = baseDeTest();

  db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat) VALUES ('2026-12-13', '2026-12-19', 'annoncé')").run();

  const insere = (cle, etat = 'prévu') => db.prepare(`
    INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
    VALUES (?, 'mop', 'grand ménage', 1, '2026-12-19', 1, ?, 'moteur')
  `).run(cle, etat);

  insere('gm:2026-12-13:mop');

  assert.throws(() => insere('gm:2026-12-13:mop'), /UNIQUE/);
  assert.throws(() => insere('gm:2026-12-13:autre', 'oublié'), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat) VALUES ('2026-12-13', '2026-12-19', 'clos')").run(), /UNIQUE/);
  db.close();
});

test('le schéma est idempotent : l appliquer deux fois ne change rien', () => {
  const chemin = join(dossierTemporaire(), 'x.sqlite');
  const compte = (db) => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('table', 'trigger', 'index')").get().n;
  const un = baseDeTest(chemin);
  const apres = compte(un);

  un.close();

  const deux = baseDeTest(chemin);

  assert.equal(compte(deux), apres);
  assert.ok(apres >= 12);
  deux.close();
});
