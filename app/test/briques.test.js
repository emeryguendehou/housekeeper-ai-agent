// E09 story 9.1 : porte des briques. Une brique ne fait que ce que config/briques.json autorise ; tout le reste
// est refusé et journalisé. Fonction éteinte, rien n'est lu ni écrit.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  chargerBriques, donnerOrdre, FICHIERS_PAR_PASSE, lignesBriques, passeBriques, SORTIE_MAX, TAILLE_MAX
} from '../src/briques.js';
import { essayer } from '../tools/briqueEssai.js';
import { MEMBRES, baseDeTest } from './toursHelpers.js';

const MAINTENANT = new Date('2027-01-12T09:00:00Z');
const BRIQUE = { nom: 'volet-salon', lire: ['taches_du_jour', 'grand_menage', 'jour_de_silence'], mesures: ['volet_ouvert'], ordres: ['ouvrir'] };

function monde({ allumee = true, briques = [BRIQUE] } = {}) {
  const db = baseDeTest(':memory:', ['Alex', 'Bruno', 'Chris']);
  const dossier = mkdtempSync(join(tmpdir(), 'hk-briques-'));
  const fichier = join(dossier, 'briques.json');
  const boites = join(dossier, 'data');

  if (allumee) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('briques', 1, 't', 't')").run();
  }

  writeFileSync(fichier, JSON.stringify({ _format: 'briques_v1', briques }));

  const options = { maintenant: MAINTENANT, fichier, dossier: boites };
  const entree = join(boites, BRIQUE.nom, 'entree');
  const sortie = join(boites, BRIQUE.nom, 'sortie');

  return {
    db, dossier, fichier, boites, entree, sortie, options,
    passe: () => passeBriques(db, options),
    deposer: (nom, contenu, ou = entree) => writeFileSync(join(ou, nom), typeof contenu === 'string' ? contenu : JSON.stringify(contenu)),
    reponse: (nom) => JSON.parse(readFileSync(join(sortie, nom), 'utf8')),
    journal: () => db.prepare('SELECT brique, genre, nom, resultat, motif FROM br_journal ORDER BY id').all().map((l) => ({ ...l }))
  };
}

const LIRE = { genre: 'lire', nom: 'taches_du_jour' };

test('la liste livrée est vide et lisible', () => {
  const liste = chargerBriques('/app/config/briques.json');

  assert.equal(liste.ok, true, liste.erreur);
  assert.equal(liste.briques.size, 0);
});

test('fonction éteinte : aucun dossier créé, aucun fichier lu, aucune ligne écrite, aucun ordre', () => {
  const m = monde({ allumee: false });

  mkdirSync(m.entree, { recursive: true });
  m.deposer('a.json', LIRE);

  assert.equal(m.passe().etat, 'éteinte');
  assert.equal(existsSync(join(m.entree, 'a.json')), true);
  assert.equal(existsSync(m.sortie), false);
  assert.deepEqual(m.journal(), []);
  assert.deepEqual(donnerOrdre(m.db, { ...m.options, brique: BRIQUE.nom, ordre: 'ouvrir', cle: 'a' }), { ok: false, motif: 'fonction_eteinte' });
  assert.deepEqual(lignesBriques(m.db, m.options), []);
  assert.equal(passeBriques(m.db, { ...m.options, dossier: join(m.dossier, 'jamais') }).etat, 'éteinte');
  assert.equal(existsSync(join(m.dossier, 'jamais')), false);
});

test('les trois lectures répondent sans aucun prénom, la mesure est gardée, les demandes quittent la boîte', () => {
  const m = monde();

  m.db.prepare("INSERT INTO tr_cycles (foyer_id, dimanche, echeance, etat) VALUES (1, '2027-01-10', '2027-01-16', 'en cours')").run();
  m.db.prepare("INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine) VALUES ('g1', 'kitchen', 'grand ménage', 1, '2027-01-16', 1, 'fait', 'moteur')").run();
  m.db.prepare("INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine) VALUES ('g2', 'mop', 'grand ménage', 1, '2027-01-16', 2, 'prévu', 'moteur')").run();
  m.db.prepare("INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine) VALUES ('v', 'volets', 'quotidien', '2027-01-12', 3, 'prévu', 'moteur')").run();
  m.passe();
  m.deposer('t.json', LIRE);
  m.deposer('g.json', { genre: 'lire', nom: 'grand_menage', reponse: 'cycle.json' });
  m.deposer('s.json', { genre: 'lire', nom: 'jour_de_silence' });
  m.deposer('m.json', { genre: 'mesure', nom: 'volet_ouvert', valeur: false, le: '2027-01-12T10:00:00+01:00' });
  m.deposer('en-cours.json.tmp', '{');

  assert.deepEqual(m.passe(), { etat: 'faite', traitees: 4, refusees: 0 });
  assert.deepEqual(m.reponse('t.json'), { ok: true, jour: '2027-01-12', taches: [{ tache: 'volets', etat: 'prévu' }] });
  assert.deepEqual(m.reponse('cycle.json'), { ok: true, jour: '2027-01-12', cycle: { dimanche: '2027-01-10', echeance: '2027-01-16', taches: 2, faites: 1 } });
  assert.deepEqual(m.reponse('s.json'), { ok: true, jour: '2027-01-12', silence: false });
  assert.deepEqual(m.reponse('m.json'), { ok: true, recu: true });
  assert.deepEqual(readdirSync(m.entree), ['en-cours.json.tmp']);

  const tout = readdirSync(m.sortie).map((nom) => readFileSync(join(m.sortie, nom), 'utf8')).join('');

  for (const prenom of ['Alex', 'Bruno', 'Chris', ...MEMBRES, '3360000000']) assert.ok(!tout.includes(prenom), prenom);

  assert.deepEqual(m.db.prepare('SELECT brique, nom, valeur, mesuree_le FROM br_mesures').all().map((l) => ({ ...l })),
    [{ brique: 'volet-salon', nom: 'volet_ouvert', valeur: 'false', mesuree_le: '2027-01-12T10:00:00+01:00' }]);
});

test('droit absent, genre inconnu, chemin extérieur, fichier trop gros, texte illisible : refusés et journalisés', () => {
  const m = monde({ briques: [{ nom: BRIQUE.nom, lire: [], mesures: ['volet_ouvert'], ordres: [] }] });

  m.passe();
  m.deposer('a.json', LIRE);
  m.deposer('b.json', { genre: 'mesure', nom: 'temperature', valeur: 1 });
  m.deposer('c.json', { genre: 'ecrire', nom: 'message' });
  m.deposer('d.json', { genre: 'ordre', nom: 'ouvrir' });
  m.deposer('e.json', { genre: 'lire', nom: '../../housekeeper.sqlite' });
  m.deposer('f.json', { genre: 'mesure', nom: 'volet_ouvert', valeur: 1, reponse: '../../briques.json' });
  m.deposer('g.json', `{"genre":"mesure","nom":"volet_ouvert","valeur":"${'a'.repeat(TAILLE_MAX)}"}`);
  m.deposer('h.json', 'pas du json');
  m.deposer('i.json', { genre: 'mesure', nom: 'volet_ouvert', valeur: 'du texte libre avec des espaces' });
  m.deposer('mauvais nom.json', LIRE);

  const avant = readFileSync(m.fichier, 'utf8');

  assert.deepEqual(m.passe(), { etat: 'faite', traitees: 0, refusees: 10 });
  assert.equal(readFileSync(m.fichier, 'utf8'), avant);
  assert.deepEqual(m.journal().map((l) => l.motif), [
    'droit_absent', 'droit_absent', 'droit_absent', 'droit_absent', 'chemin_exterieur', 'chemin_exterieur',
    'trop_gros', 'illisible', 'illisible', 'illisible'
  ]);
  assert.deepEqual(m.reponse('a.json'), { ok: false, motif: 'droit_absent' });
  assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM br_mesures').get().n, 0);
  assert.deepEqual(readdirSync(m.entree), []);
  assert.deepEqual(readdirSync(m.sortie).sort(), ['a.json', 'b.json', 'c.json', 'd.json', 'e.json', 'f.json', 'g.json', 'h.json', 'i.json']);
});

test('liens symboliques : jamais suivis, ni en entrée, ni en sortie, ni pour un dossier', () => {
  const m = monde();
  const secret = join(m.dossier, 'secret.json');
  const temoin = join(m.dossier, 'temoin.json');

  writeFileSync(secret, JSON.stringify(LIRE));
  writeFileSync(temoin, 'intact');
  m.passe();

  // Entrée liée vers l'extérieur : refusée, le lien est retiré, la cible reste.
  symlinkSync(secret, join(m.entree, 'lien.json'));
  // Réponse attendue à la place d'un lien : le lien est remplacé, sa cible n'est pas écrite.
  symlinkSync(temoin, join(m.sortie, 'r.json'));
  m.deposer('r.json', LIRE);
  m.passe();

  assert.equal(readFileSync(secret, 'utf8'), JSON.stringify(LIRE));
  assert.equal(readFileSync(temoin, 'utf8'), 'intact');
  assert.equal(lstatSync(join(m.sortie, 'r.json')).isFile(), true);
  assert.deepEqual(m.journal().map((l) => l.motif), ['lien_symbolique', null]);
  assert.deepEqual(readdirSync(m.entree), []);

  // Boîte remplacée par un lien vers un autre dossier : rien n'est lu là-bas.
  const ailleurs = join(m.dossier, 'ailleurs');
  const autre = monde();

  mkdirSync(ailleurs);
  writeFileSync(join(ailleurs, 'x.json'), JSON.stringify(LIRE));
  mkdirSync(join(autre.boites, BRIQUE.nom), { recursive: true });
  symlinkSync(ailleurs, autre.entree);
  autre.passe();
  autre.passe();
  assert.deepEqual(readdirSync(ailleurs), ['x.json']);
  assert.deepEqual(autre.journal().map((l) => l.motif), ['lien_symbolique']);

  // Brique entière liée.
  const troisieme = monde();

  mkdirSync(troisieme.boites, { recursive: true });
  symlinkSync(ailleurs, join(troisieme.boites, BRIQUE.nom));
  troisieme.passe();
  assert.deepEqual(readdirSync(ailleurs), ['x.json']);
  assert.deepEqual(troisieme.journal().map((l) => l.motif), ['lien_symbolique']);
});

test('brique inconnue puis autorisée, brique retirée : l effet est à la passe suivante, sans rejeu', () => {
  const m = monde({ briques: [] });

  mkdirSync(m.entree, { recursive: true });
  m.deposer('a.json', LIRE);
  m.passe();
  m.passe();
  assert.deepEqual(m.journal().map((l) => [l.motif, l.genre]), [['brique_inconnue', 'entree']]);
  assert.equal(existsSync(join(m.entree, 'a.json')), true);

  writeFileSync(m.fichier, JSON.stringify({ _format: 'briques_v1', briques: [BRIQUE] }));
  assert.equal(m.passe().traitees, 1);
  assert.equal(m.reponse('a.json').ok, true);
  assert.deepEqual(m.passe(), { etat: 'faite', traitees: 0, refusees: 0 });

  writeFileSync(m.fichier, JSON.stringify({ _format: 'briques_v1', briques: [] }));
  m.deposer('b.json', LIRE);
  assert.deepEqual(m.passe(), { etat: 'faite', traitees: 0, refusees: 1 });
  assert.equal(existsSync(join(m.sortie, 'b.json')), false);
});

test('liste illisible ou entrée invalide : plus aucune brique autorisée', () => {
  const invalides = [
    '{', JSON.stringify({ briques: [] }),
    ...[
      { ...BRIQUE, nom: '../x' }, { ...BRIQUE, lire: ['membres'] }, { ...BRIQUE, lire: ['constructor'] },
      { ...BRIQUE, ordres: 'ouvrir' }, { ...BRIQUE, ecrire: ['groupe'] }
    ].map((brique) => JSON.stringify({ _format: 'briques_v1', briques: [brique] })),
    JSON.stringify({ _format: 'briques_v1', briques: [BRIQUE, BRIQUE] })
  ];

  for (const texte of invalides) {
    const m = monde();

    writeFileSync(m.fichier, texte);
    mkdirSync(m.entree, { recursive: true });
    m.deposer('a.json', LIRE);

    assert.equal(m.passe().etat, 'liste invalide', texte);
    assert.equal(existsSync(m.sortie), false, texte);
    assert.deepEqual(m.journal().map((l) => l.motif), ['brique_inconnue'], texte);
    assert.match(lignesBriques(m.db, m.options)[0], /illisible/);
  }
});

test('ordres : seulement ceux de la liste, une fois par clé', () => {
  const m = monde();
  const ordre = (options) => donnerOrdre(m.db, { ...m.options, brique: BRIQUE.nom, ordre: 'ouvrir', cle: 'matin', ...options });

  assert.deepEqual(ordre(), { ok: true });
  assert.deepEqual(ordre(), { ok: true, deja: true });
  assert.deepEqual(readdirSync(m.sortie), ['ordre-matin.json']);
  assert.deepEqual(m.reponse('ordre-matin.json'), { ordre: 'ouvrir', le: MAINTENANT.toISOString() });
  assert.deepEqual(ordre({ ordre: 'fermer', cle: 'b' }), { ok: false, motif: 'droit_absent' });
  assert.deepEqual(ordre({ brique: 'autre', cle: 'c' }), { ok: false, motif: 'brique_inconnue' });
  assert.deepEqual(ordre({ cle: '../../d' }), { ok: false, motif: 'illisible' });
  assert.deepEqual(readdirSync(m.sortie), ['ordre-matin.json']);
  assert.equal(m.journal().filter((l) => l.resultat === 'refusé').length, 2);
});

test('bornes : vingt demandes par passe, sortie pleine refusée', () => {
  const m = monde();

  m.passe();

  for (let i = 0; i < FICHIERS_PAR_PASSE + 3; i += 1) m.deposer(`a${String(i).padStart(3, '0')}.json`, LIRE);

  assert.equal(m.passe().traitees, FICHIERS_PAR_PASSE);
  assert.equal(readdirSync(m.entree).length, 3);
  m.passe();

  for (let i = readdirSync(m.sortie).length; i < SORTIE_MAX; i += 1) writeFileSync(join(m.sortie, `z${i}.json`), '{}');

  m.deposer('nouveau.json', LIRE);
  assert.deepEqual(m.passe(), { etat: 'faite', traitees: 0, refusees: 1 });
  assert.equal(existsSync(join(m.sortie, 'nouveau.json')), false);
  assert.equal(m.journal().at(-1).motif, 'sortie_pleine');
});

test('état : des totaux seulement, sans deux-points ni nom de brique', () => {
  const m = monde();

  assert.deepEqual(lignesBriques(m.db, m.options), ['Briques connectées, 1 autorisée, aucun refus depuis sept jours.']);
  m.passe();
  m.deposer('a.json', { genre: 'lire', nom: 'membres' });
  m.passe();

  const [ligne] = lignesBriques(m.db, m.options);

  assert.equal(ligne, 'Briques connectées, 1 autorisée, 1 refus depuis sept jours.');
  assert.ok(!ligne.includes(':'));
});

test('la brique d essai réussit ce qui est autorisé et se voit refuser le reste', () => {
  const db = baseDeTest();
  const resultat = essayer(db, mkdtempSync(join(tmpdir(), 'hk-essai-')), MAINTENANT);

  assert.deepEqual(Object.entries(resultat.controles).filter(([, ok]) => !ok), [], JSON.stringify(resultat.journal));
  assert.equal(resultat.ok, true);
});
