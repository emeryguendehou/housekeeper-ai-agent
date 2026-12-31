// Brique d'essai (E09 story 9.1) : montre sur une copie de la base ce que la porte accepte et ce qu'elle refuse.
//
//   node tools/briqueEssai.js --db <copie> [--dossier <dossier temporaire>]
//
// La vraie base est refusée. La fonction « briques » est allumée dans la copie seulement ; la liste des briques
// et les boîtes sont créées dans un dossier temporaire, jamais dans config/ ni data/. Rien n'est envoyé.
// Sortie JSON. Code de sortie 1 si un seul résultat n'est pas celui attendu.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { donnerOrdre, passeBriques, TAILLE_MAX } from '../src/briques.js';
import { appliquerSchema } from '../src/fonctions.js';
import { refuserVraieBase } from './toursABlanc.js';

const BRIQUE = 'essai';
const LISTE = {
  _format: 'briques_v1',
  briques: [{ nom: BRIQUE, lire: ['taches_du_jour'], mesures: ['volet_ouvert'], ordres: ['ouvrir'] }]
};

function allumer(db, maintenant) {
  appliquerSchema(db);
  db.prepare(`
    INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('briques', 1, ?, ?)
    ON CONFLICT (nom) DO UPDATE SET allumee = 1
  `).run(`essai-brique:${maintenant.toISOString()}`, maintenant.toISOString());
}

function reponses(dossier) {
  try {
    return Object.fromEntries(readdirSync(dossier).sort()
      .map((nom) => [nom, JSON.parse(readFileSync(join(dossier, nom), 'utf8'))]));
  } catch {
    return {};
  }
}

export function essayer(db, dossier, maintenant = new Date()) {
  const fichier = join(dossier, 'briques.json');
  const boites = join(dossier, 'briques');
  const entree = join(boites, BRIQUE, 'entree');
  const sortie = join(boites, BRIQUE, 'sortie');
  const exterieur = join(dossier, 'secret.json');
  const passe = () => passeBriques(db, { maintenant, fichier, dossier: boites });
  const deposer = (nom, contenu, ou = entree) => writeFileSync(join(ou, nom), typeof contenu === 'string' ? contenu : JSON.stringify(contenu));

  allumer(db, maintenant);
  writeFileSync(fichier, JSON.stringify(LISTE));
  writeFileSync(exterieur, '{"genre":"lire","nom":"taches_du_jour"}');
  passe();

  deposer('lire-autorise.json', { genre: 'lire', nom: 'taches_du_jour' });
  deposer('mesure-autorisee.json', { genre: 'mesure', nom: 'volet_ouvert', valeur: false });
  deposer('lire-interdit.json', { genre: 'lire', nom: 'grand_menage' });
  deposer('mesure-interdite.json', { genre: 'mesure', nom: 'temperature', valeur: 19 });
  deposer('declarer.json', { genre: 'declarer', nom: 'volets' });
  deposer('chemin.json', { genre: 'lire', nom: 'taches_du_jour', reponse: '../../briques.json' });
  deposer('gros.json', 'x'.repeat(TAILLE_MAX + 1));
  symlinkSync(exterieur, join(entree, 'lien.json'));
  mkdirSync(join(boites, 'inconnue', 'entree'), { recursive: true });
  deposer('demande.json', { genre: 'lire', nom: 'taches_du_jour' }, join(boites, 'inconnue', 'entree'));

  const premiere = passe();
  const rejeu = passe();
  const ordres = {
    autorise: donnerOrdre(db, { brique: BRIQUE, ordre: 'ouvrir', cle: 'essai_1', maintenant, fichier, dossier: boites }),
    meme: donnerOrdre(db, { brique: BRIQUE, ordre: 'ouvrir', cle: 'essai_1', maintenant, fichier, dossier: boites }),
    interdit: donnerOrdre(db, { brique: BRIQUE, ordre: 'fermer', cle: 'essai_2', maintenant, fichier, dossier: boites })
  };
  const recues = reponses(sortie);

  // Brique retirée de la liste : la passe suivante ne lui répond plus.
  writeFileSync(fichier, JSON.stringify({ _format: 'briques_v1', briques: [] }));
  deposer('apres-retrait.json', { genre: 'lire', nom: 'taches_du_jour' });
  const retrait = passe();

  const journal = db.prepare(`
    SELECT brique, genre, nom, resultat, motif FROM br_journal WHERE le = ? ORDER BY brique, motif, nom
  `).all(maintenant.toISOString()).map((ligne) => ({ ...ligne }));
  const motifs = (motif) => journal.filter((ligne) => ligne.motif === motif).length;
  const controles = {
    'lecture autorisée répondue': recues['lire-autorise.json']?.ok === true,
    'mesure autorisée reçue': recues['mesure-autorisee.json']?.ok === true,
    'droit absent refusé': motifs('droit_absent') === 4,
    'chemin extérieur refusé': motifs('chemin_exterieur') === 1,
    'fichier trop gros refusé': motifs('trop_gros') === 1,
    'lien symbolique refusé': motifs('lien_symbolique') === 1 && recues['lien.json']?.ok === false,
    'brique inconnue et brique retirée refusées': motifs('brique_inconnue') === 2,
    'rien de nouveau au rejeu': rejeu.traitees === 0 && rejeu.refusees === 0,
    'retrait effectif à la passe suivante': retrait.traitees === 0 && reponses(sortie)['apres-retrait.json'] === undefined,
    'ordre autorisé déposé une fois': ordres.autorise.ok === true && ordres.meme.deja === true,
    'ordre hors liste refusé': ordres.interdit.motif === 'droit_absent'
  };

  return {
    ok: Object.values(controles).every(Boolean),
    controles,
    premiere,
    rejeu,
    reponses: recues,
    journal
  };
}

export function executer(argv, maintenant = new Date()) {
  const options = {};

  for (let i = 0; i < argv.length; i += 2) {
    if (!['--db', '--dossier'].includes(argv[i]) || argv[i + 1] === undefined) {
      throw new Error('Emploi, node tools/briqueEssai.js --db <copie> [--dossier <dossier temporaire>]');
    }

    options[argv[i].slice(2)] = argv[i + 1];
  }

  if (!options.db) throw new Error('--db est obligatoire (une copie de la base).');

  const db = new DatabaseSync(refuserVraieBase(options.db));

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    return essayer(db, options.dossier ?? mkdtempSync(join(tmpdir(), 'hk-brique-')), maintenant);
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const resultat = executer(process.argv.slice(2));

    process.stdout.write(`${JSON.stringify(resultat, null, 2)}\n`);
    process.exitCode = resultat.ok ? 0 : 1;
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message })}\n`);
    process.exitCode = 2;
  }
}
