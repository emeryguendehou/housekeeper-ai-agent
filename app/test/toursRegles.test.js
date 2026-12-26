// E01 story 1.2 : lecture, validation et fusion des règles des tours.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fusionner, lireRegles } from '../src/tours/regles.js';
import { valeurAu } from '../src/tours/valeurs.js';
import {
  BASE, FOYER, SCHEMA, ecrireTemporaire, lire, lireJson, reglesDepot
} from './toursHelpers.js';

const ENTETE = 'format: regles-v1\n';

function messages(lecture) {
  return lecture.erreurs.map((erreur) => `${erreur.fichier} ${erreur.chemin} ${erreur.message}`).join('\n');
}

test('les fichiers du dépôt sont valides, avec une empreinte stable', () => {
  const premiere = reglesDepot();
  const seconde = reglesDepot();

  assert.match(premiere.empreinte, /^[0-9a-f]{64}$/);
  assert.equal(premiere.empreinte, seconde.empreinte);
  assert.equal(valeurAu(premiere.regles.cycle.rythme, '2027-01-24'), 14);
  assert.equal(valeurAu(premiere.regles.cycle.ancre, '2026-12-01'), '2026-11-29');
});

test('base.yaml reproduit les constantes de l ancien moteur', () => {
  const { constantes } = lireJson('regles_parite.json');
  const { regles } = reglesDepot();
  const jour = '2027-03-01';
  const tailles = (taille) => Object.entries(regles.taches)
    .filter(([, tache]) => valeurAu(tache.taille, jour) === taille)
    .sort(([, a], [, b]) => valeurAu(a.rang, jour) - valeurAu(b.rang, jour))
    .map(([code]) => code);

  assert.deepEqual(tailles('grosse'), constantes.grosses);
  assert.deepEqual(tailles('petite'), constantes.petites);
  assert.equal(valeurAu(regles.cycle.ancre, jour), constantes.ancre);
  assert.equal(valeurAu(regles.cycle.rythme, jour), constantes.rythme);
  assert.equal(valeurAu(regles.cycle.delai_gel, jour), 14);
  assert.equal(valeurAu(regles.equilibre.horizon_variete, jour), constantes.horizon_variete);
  assert.equal(valeurAu(regles.tours_quotidien.volets.ancre, jour), constantes.volets_ancre);
  assert.equal(valeurAu(regles.tours_quotidien.poubelles.seuil, jour), constantes.retard_seuil);
  assert.equal(valeurAu(regles.tours_quotidien.poubelles.comptes_depuis, jour), constantes.retard_depuis);
  assert.equal(valeurAu(regles.tours_quotidien.lave_vaisselle.seuil, jour), constantes.retard_seuil);
  assert.equal(valeurAu(regles.tours_quotidien.aspirateur.rythme, jour), constantes.aspirateur_premier_jour);
  assert.equal(
    valeurAu(regles.tours_quotidien.aspirateur.rythme, jour) + valeurAu(regles.tours_quotidien.aspirateur.marge, jour),
    constantes.aspirateur_dernier_jour
  );
  assert.equal(regles.taches[constantes.textiles_tache].inclut[0].depuis, constantes.textiles_depuis);
  assert.deepEqual(regles.taches[constantes.textiles_tache].inclut[0].valeur, ['textiles']);
  assert.equal(valeurAu(regles.taches.mop.apres, jour), 'vacuum_deep');
  assert.equal(valeurAu(regles.taches.vacuum_deep.compte_aussi, jour), 'aspirateur');
  // Avant le 3 janvier 2027, jusqu'à ce que les fêtes de décembre soient ajoutées à effet de cette date.
  assert.deepEqual(valeurAu(regles.fetes, '2026-12-30'), ['2027-01-01']);
});

test('une valeur datée du foyer remplace la base à partir de sa date', () => {
  const lecture = lire(`${ENTETE}cycle:
  rythme:
    - {valeur: 14, depuis: 2026-11-29, pourquoi: Un grand ménage tous les quatorze jours.}
    - {valeur: 21, depuis: 2027-01-15, pourquoi: Essai d'un rythme plus lent.}
`);

  assert.equal(lecture.ok, true, messages(lecture));
  assert.equal(valeurAu(lecture.regles.cycle.rythme, '2027-01-14'), 14);
  assert.equal(valeurAu(lecture.regles.cycle.rythme, '2027-01-15'), 21);
  assert.equal(valeurAu(lecture.regles.cycle.ancre, '2027-01-15'), '2026-11-29');
});

test('une liste du foyer remplace la liste de la base', () => {
  const lecture = lire(`${ENTETE}fetes:
  valeur: [2027-05-01, 2027-05-08]
  depuis: 2026-12-08
  pourquoi: Jours fériés du foyer.
`);

  assert.equal(lecture.ok, true, messages(lecture));
  assert.deepEqual(valeurAu(lecture.regles.fetes, '2027-03-01'), ['2027-05-01', '2027-05-08']);
});

test('retiree oui retire une règle de base', () => {
  const lecture = lire(`${ENTETE}taches:
  mop:
    apres:
      retiree: oui
      depuis: 2027-01-01
      pourquoi: Le foyer n'impose pas cet ordre.
`);

  assert.equal(lecture.ok, true, messages(lecture));
  assert.equal(lecture.regles.taches.mop.apres, undefined);
  assert.equal(valeurAu(lecture.regles.taches.mop.taille, '2027-03-01'), 'petite');
});

test('la base ne peut pas être retirée du fichier de base', () => {
  const base = ecrireTemporaire(`${ENTETE}taches:\n  mop:\n    apres:\n      retiree: oui\n      depuis: 2027-01-01\n      pourquoi: x.\n`, 'base.yaml');
  const lecture = lireRegles({ baseFile: base, foyerFile: FOYER, schemaFile: SCHEMA, prenoms: [] });

  assert.equal(lecture.ok, false);
});

test('l empreinte ne dépend pas de l ordre d écriture des clés', () => {
  const a = lire(`${ENTETE}cycle:
  membres_min: {valeur: 3, depuis: 2027-01-01, pourquoi: Trois membres au moins.}
fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: Fête.}
`);
  const b = lire(`${ENTETE}fetes: {pourquoi: Fête., depuis: 2026-12-08, valeur: [2027-05-01]}
cycle:
  membres_min: {pourquoi: Trois membres au moins., depuis: 2027-01-01, valeur: 3}
`);

  assert.equal(a.ok, true, messages(a));
  assert.equal(b.ok, true, messages(b));
  assert.equal(a.empreinte, b.empreinte);
});

const REFUS = [
  ['un prénom de membre', `${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: Alex aime cette fête.}\n`, /prénom/],
  ['un prénom en minuscules', `${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: la fête de bruno.}\n`, /prénom/],
  ['un numéro de téléphone', `${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: Appeler le 06 12 34 56 78.}\n`, /numéro/],
  ['un identifiant WhatsApp', `${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: 33612345678@s.whatsapp.net.}\n`, /WhatsApp|numéro/],
  ['une clé ordre', `${ENTETE}ordre: [a, b, c]\n`, /ordre/],
  ['une clé interrupteur', `${ENTETE}interrupteurs: {a: 1}\n`, /interrupteur/],
  ['une clé inconnue', `${ENTETE}couleur: bleu\n`, /couleur/],
  ['une date qui n existe pas', `${ENTETE}fetes: {valeur: [2027-02-30], depuis: 2026-12-08, pourquoi: Fête.}\n`, /n'existe pas/],
  ['une date d effet qui n existe pas', `${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-13-08, pourquoi: Fête.}\n`, /n'existe pas/],
  ['une ancre qui n est pas un dimanche', `${ENTETE}cycle:\n  ancre: {valeur: 2026-11-30, depuis: 2026-11-29, pourquoi: Un lundi.}\n`, /dimanche/],
  ['un rythme nul', `${ENTETE}cycle:\n  rythme: {valeur: 0, depuis: 2026-11-29, pourquoi: Nul.}\n`, /au moins|entier/],
  ['un rythme négatif', `${ENTETE}cycle:\n  rythme: {valeur: -7, depuis: 2026-11-29, pourquoi: Négatif.}\n`, /au moins|entier/],
  ['un rythme qui n est pas un nombre de semaines', `${ENTETE}cycle:\n  rythme: {valeur: 10, depuis: 2026-11-29, pourquoi: Dix jours.}\n`, /semaines/],
  ['une tâche qui n existe pas', `${ENTETE}taches:\n  mop:\n    apres: {valeur: plafond, depuis: 2026-11-29, pourquoi: Après le plafond.}\n`, /n'existe pas/],
  ['une règle sans pourquoi', `${ENTETE}cycle:\n  membres_min: {valeur: 3, depuis: 2027-01-01}\n`, /pourquoi/],
  ['deux valeurs à la même date', `${ENTETE}cycle:\n  rythme:\n    - {valeur: 14, depuis: 2026-11-29, pourquoi: Première valeur du rythme.}\n    - {valeur: 21, depuis: 2026-11-29, pourquoi: Deuxième valeur du rythme.}\n`, /même date/],
  ['une clé écrite deux fois', `${ENTETE}cycle:\n  membres_min: {valeur: 3, depuis: 2027-01-01, pourquoi: a.}\n  membres_min: {valeur: 4, depuis: 2027-01-01, pourquoi: b.}\n`, /YAML|clé/i],
  ['un format inconnu', 'format: regles-v9\n', /regles-v1|valeur/],
  ['un identifiant qui ne correspond pas', `${ENTETE}cycle:\n  membres_min: {id: cycle.autre, valeur: 3, depuis: 2027-01-01, pourquoi: Trois membres au moins.}\n`, /identifiant/]
];

for (const [nom, texte, attendu] of REFUS) {
  test(`un fichier foyer avec ${nom} est refusé, le message est lisible`, () => {
    const lecture = lire(texte);

    assert.equal(lecture.ok, false, 'devrait être refusé');
    assert.match(messages(lecture), attendu);
    assert.ok(lecture.erreurs.length <= 12);
    assert.doesNotMatch(messages(lecture), /33612345678|06 12 34 56 78/);
  });
}

test('un fichier foyer absent ou illisible est refusé sans lever', () => {
  const absent = lire(null);

  assert.equal(absent.ok, false);
  assert.match(messages(absent), /foyer.*introuvable/);
  assert.equal(lire('format: [\n').ok, false);
});

test('un fichier de base absent est signalé comme absent', () => {
  const lecture = lire(ENTETE, { baseFile: '/introuvable/base.yaml' });

  assert.equal(lecture.ok, false);
  assert.equal(lecture.absent, true);
});

test('une date ISO dans un pourquoi n est pas prise pour un numéro', () => {
  const lecture = lire(`${ENTETE}fetes: {valeur: [2027-05-01], depuis: 2026-12-08, pourquoi: Fête du 2027-05-01.}\n`);

  assert.equal(lecture.ok, true, messages(lecture));
});

test('fusionner ne modifie ni la base ni le foyer', () => {
  const base = { a: { valeur: 1, depuis: '2026-01-01', pourquoi: 'x' }, b: { c: { valeur: 2, depuis: '2026-01-01', pourquoi: 'y' } } };
  const foyer = { b: { c: { retiree: 'oui', depuis: '2026-02-01', pourquoi: 'z' } } };
  const avant = JSON.stringify([base, foyer]);
  const fusion = fusionner(base, foyer);

  assert.equal(JSON.stringify([base, foyer]), avant);
  assert.deepEqual(fusion, { a: base.a, b: {} });
});
