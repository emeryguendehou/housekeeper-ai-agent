// E01 story 1.2 : instantané des règles, alerte privée, démarrage dans l agent.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chatAdministratrice, demarrerRegles, lireEtMettreAJour } from '../src/tours/demarrage.js';
import { dateEnLettres, dernierInstantane, mettreAJourInstantane, texteAlerte } from '../src/tours/instantane.js';
import {
  BASE, PRENOMS, REGLES_DIR, SCHEMA, baseDeTest, ecrireTemporaire
} from './toursHelpers.js';

const VALIDE = 'format: regles-v1\n';
const AUTRE_VALIDE = `format: regles-v1
fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: Fête du foyer.}
`;
const INVALIDE = 'format: regles-v1\nordre: [a, b]\n';

function sortieFausse() {
  return {
    envoyes: [],
    async envoyer(message) {
      this.envoyes.push(message);

      return { etat: 'envoyé' };
    }
  };
}

function lecture(db, foyerTexte, { sortie = null, jour = '2026-12-21', baseFile = BASE } = {}) {
  return mettreAJourInstantane({
    db, baseFile, foyerFile: ecrireTemporaire(foyerTexte), schemaFile: SCHEMA, prenoms: PRENOMS,
    maintenant: new Date(`${jour}T10:00:00Z`), sortie, adminChat: '33600000000@s.whatsapp.net', adminNom: 'M1'
  });
}

const lignes = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('des règles valides écrivent un instantané et une ligne d audit, une seule fois', async () => {
  const db = baseDeTest();
  const premier = await lecture(db, VALIDE);
  const second = await lecture(db, VALIDE);

  assert.equal(premier.etat, 'à jour');
  assert.equal(premier.nouveau, true);
  assert.equal(second.nouveau, false);
  assert.equal(second.snapshotId, premier.snapshotId);
  assert.equal(lignes(db, 'rg_snapshots'), 1);

  const audit = db.prepare("SELECT domain, name, before_value, after_value FROM hk_audit_log WHERE domain = 'rule'").all();

  assert.equal(audit.length, 1);
  assert.equal(audit[0].before_value, null);
  assert.equal(audit[0].after_value, premier.empreinte.slice(0, 12));
  assert.equal(dernierInstantane(db).empreinte, premier.empreinte);
});

test('des règles valides changées ajoutent un deuxième instantané et tracent l ancien', async () => {
  const db = baseDeTest();
  const un = await lecture(db, VALIDE);
  const deux = await lecture(db, AUTRE_VALIDE);

  assert.notEqual(un.empreinte, deux.empreinte);
  assert.equal(lignes(db, 'rg_snapshots'), 2);

  const audit = db.prepare("SELECT before_value, after_value FROM hk_audit_log WHERE domain = 'rule' ORDER BY id").all();

  assert.equal(audit.length, 2);
  assert.equal(audit[1].before_value, un.empreinte.slice(0, 12));
  assert.equal(audit[1].after_value, deux.empreinte.slice(0, 12));
  assert.equal(dernierInstantane(db).empreinte, deux.empreinte);
});

test('un retour à des règles déjà connues redevient le dernier instantané valide (A, B, A, invalide)', async () => {
  const db = baseDeTest();
  const a = await lecture(db, VALIDE);
  const b = await lecture(db, AUTRE_VALIDE);
  const retour = await lecture(db, VALIDE);

  assert.equal(retour.snapshotId, a.snapshotId);
  assert.equal(retour.nouveau, true);
  assert.equal(lignes(db, 'rg_snapshots'), 2);
  assert.equal(dernierInstantane(db).empreinte, a.empreinte);

  const audit = db.prepare("SELECT before_value, after_value FROM hk_audit_log WHERE domain = 'rule' ORDER BY id").all();

  assert.equal(audit.length, 3);
  assert.equal(audit[2].before_value, b.empreinte.slice(0, 12));
  assert.equal(audit[2].after_value, a.empreinte.slice(0, 12));

  const invalide = await lecture(db, INVALIDE);

  assert.equal(invalide.etat, 'ancien instantané');
  assert.equal(invalide.empreinte, a.empreinte);
  assert.equal(dernierInstantane(db).empreinte, a.empreinte);

  // Relire les mêmes règles ne réécrit rien.
  assert.equal((await lecture(db, VALIDE)).nouveau, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hk_audit_log WHERE domain = 'rule'").get().n, 3);
});

test('un fichier invalide garde le dernier instantané et une seule alerte par jour et par contenu', async () => {
  const db = baseDeTest();
  const sortie = sortieFausse();
  const bon = await lecture(db, VALIDE, { sortie });
  const mauvais = await lecture(db, INVALIDE, { sortie });
  const encore = await lecture(db, INVALIDE, { sortie });

  assert.equal(mauvais.etat, 'ancien instantané');
  assert.equal(mauvais.empreinte, bon.empreinte);
  assert.equal(lignes(db, 'rg_snapshots'), 1);
  assert.equal(sortie.envoyes.length, 2);
  assert.equal(sortie.envoyes[0].cle, sortie.envoyes[1].cle);
  assert.equal(encore.alerte.cle, mauvais.alerte.cle);

  const lendemain = await lecture(db, INVALIDE, { sortie, jour: '2026-12-22' });

  assert.notEqual(lendemain.alerte.cle, mauvais.alerte.cle);

  const autreContenu = await lecture(db, `${INVALIDE}interrupteurs: {a: 1}\n`, { sortie });

  assert.notEqual(autreContenu.alerte.cle, mauvais.alerte.cle);
});

test('le texte de l alerte est lisible : Bonjour, une date en toutes lettres, aucun deux-points', async () => {
  const db = baseDeTest();
  const sortie = sortieFausse();

  await lecture(db, INVALIDE, { sortie });

  const { text } = sortie.envoyes[0].content;

  assert.match(text, /^Bonjour M1,/);
  assert.match(text, /lundi 21 décembre 2026/);
  assert.doesNotMatch(text, /:/);
  assert.doesNotMatch(text, /@s\.whatsapp\.net|3360000/);
  assert.match(text, /aucune règle valide/);
  assert.equal(sortie.envoyes[0].chat, '33600000000@s.whatsapp.net');
});

test('sans aucun instantané valide, l état est sans règles et rien n est calculé', async () => {
  const db = baseDeTest();
  const resultat = await lecture(db, INVALIDE, { sortie: sortieFausse() });

  assert.equal(resultat.etat, 'sans règles');
  assert.equal(resultat.regles, null);
  assert.equal(dernierInstantane(db), null);
  assert.equal(lignes(db, 'rg_snapshots'), 0);
});

test('un fichier de base absent ne prévient personne et ne lève rien', async () => {
  const db = baseDeTest();
  const sortie = sortieFausse();
  const resultat = await lecture(db, VALIDE, { sortie, baseFile: '/introuvable/base.yaml' });

  assert.equal(resultat.etat, 'sans règles');
  assert.equal(sortie.envoyes.length, 0);
});

test('une alerte qui échoue à partir ne bloque pas la lecture', async () => {
  const db = baseDeTest();
  const sortie = { async envoyer() { throw new Error('transport coupé'); } };
  const resultat = await lecture(db, INVALIDE, { sortie });

  assert.equal(resultat.alerte.etat, 'échec');
  assert.equal(resultat.etat, 'sans règles');
});

test('dateEnLettres écrit le jour, le mois et l année en toutes lettres', () => {
  assert.equal(dateEnLettres('2026-12-21'), 'lundi 21 décembre 2026');
  assert.equal(dateEnLettres('2027-01-01'), 'vendredi 1 janvier 2027');
});

test('texteAlerte limite le nombre de problèmes cités', () => {
  const erreurs = Array.from({ length: 7 }, (_, i) => ({ fichier: 'foyer', chemin: `a.b${i}`, message: 'valeur invalide' }));
  const texte = texteAlerte({ nom: 'M1', jour: '2026-12-21', erreurs, avecInstantane: true });

  assert.match(texte, /Problème 3/);
  assert.doesNotMatch(texte, /Problème 4/);
  assert.match(texte, /4 autres/);
  assert.match(texte, /dernières règles valides/);
});

test('chatAdministratrice ne rend qu un numéro valide', () => {
  const db = baseDeTest();

  assert.equal(chatAdministratrice(db, 'M1'), '33600000000@s.whatsapp.net');
  assert.equal(chatAdministratrice(db, 'inconnu'), null);

  db.prepare('UPDATE members SET whatsapp_id = ? WHERE name = ?').run('pas-un-numero', 'M2');

  assert.equal(chatAdministratrice(db, 'M2'), null);
});

test('le démarrage lit les règles montées, écrit un instantané et s arrête proprement', async () => {
  const db = baseDeTest();
  const foyer = ecrireTemporaire(VALIDE);
  const env = { HOUSEKEEPER_REGLES_DIR: REGLES_DIR, HOUSEKEEPER_REGLES_FOYER: foyer };
  const sortie = sortieFausse();
  const demarrage = demarrerRegles({
    db, sortie, clock: () => new Date('2026-12-21T10:00:00Z'), env, adminNom: 'M1', intervalle: 3_600_000
  });

  await demarrage.premiere;
  demarrage.arreter();

  assert.equal(demarrage.derniere().etat, 'à jour');
  assert.equal(lignes(db, 'rg_snapshots'), 1);
  assert.equal(sortie.envoyes.length, 0);
});

test('la lecture se répète sans chevauchement et sans minuterie d intervalle', async (t) => {
  const db = baseDeTest();
  const env = { HOUSEKEEPER_REGLES_DIR: REGLES_DIR, HOUSEKEEPER_REGLES_FOYER: ecrireTemporaire(VALIDE) };
  const interval = t.mock.method(globalThis, 'setInterval');
  let appels = 0;
  const demarrage = demarrerRegles({
    db, sortie: sortieFausse(), clock: () => { appels += 1; return new Date('2026-12-21T10:00:00Z'); },
    env, adminNom: 'M1', intervalle: 20
  });

  await demarrage.premiere;

  // Attend trois lectures au plus 10 secondes (la lecture compile le schéma, elle peut être lente).
  for (let essai = 0; essai < 200 && appels < 3; essai += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  demarrage.arreter();

  // Une lecture déjà partie peut finir après l'arrêt, aucune autre ne doit suivre.
  await new Promise((resolve) => setTimeout(resolve, 500));

  const apresArret = appels;

  await new Promise((resolve) => setTimeout(resolve, 500));

  assert.ok(apresArret >= 3, `lectures ${apresArret}`);
  assert.equal(appels, apresArret);
  assert.equal(interval.mock.callCount(), 0);
  assert.equal(lignes(db, 'rg_snapshots'), 1);
});

test('sans fichiers montés, le démarrage ne change rien et ne lève rien', async () => {
  const db = baseDeTest();
  const resultat = await lireEtMettreAJour({
    db, sortie: sortieFausse(), clock: () => new Date('2026-12-21T10:00:00Z'),
    env: { HOUSEKEEPER_REGLES_DIR: '/introuvable', HOUSEKEEPER_REGLES_FOYER: '/introuvable/f.yaml' }, adminNom: 'M1'
  });

  assert.equal(resultat.etat, 'sans règles');
  assert.equal(lignes(db, 'rg_snapshots'), 0);
});
