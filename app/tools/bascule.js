// Bascule des tours vers le nouveau moteur (E01 story 1.3, lot 4).
//
//   node tools/bascule.js apercu    --db <base> --ancien ancien.json
//   node tools/bascule.js appliquer --db <base> --ancien ancien.json [--jour AAAA-MM-JJ] [--relancer]
//   node tools/bascule.js retour    --db <base> [--jour AAAA-MM-JJ]
//        [--obligations f.json] [--regles-base f.yaml] [--regles-foyer f.yaml] [--schema f.json]
//        [--vraie-base]   (jour J seulement : conteneurs arrêtés, sauvegarde faite, voir docs/INSTALLATION.md)
//
// - apercu : lecture seule (PRAGMA query_only), ne crée rien, imprime ce qui serait importé, les
//   compteurs du quotidien, les anomalies, les obstacles (livraison réservée, message non traité).
// - appliquer : import complet et ligne tr_bascule en UNE transaction ; vérifie que les vues
//   rendent les anciennes lignes avant de valider, sinon n'écrit rien. Relancer sans --relancer
//   est refusé une fois la bascule active ; avec --relancer, aucun doublon.
// - retour : désactive la ligne (elle reste) et rejoue dans les anciennes tables ce qui a été écrit
//   depuis, avec la clé et l'heure d'origine ; rejouer deux fois ne crée aucun doublon.
//
// La base donnée est refusée si c'est la vraie (chemin ou identifiant de fichier), sauf avec --vraie-base. Sorties JSON.
// Rien n'est jamais envoyé. Pour la vraie base le jour J, la procédure est dans docs/INSTALLATION.md.

import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  appliquer, construirePlan, horodatageParis, lireAncien, obstacles, retour
} from '../src/tours/importBascule.js';
import { etatBascule } from '../src/tours/lecture.js';
import { descriptionCycle, jourParis } from '../src/tours/jours.js';
import { lireRegles } from '../src/tours/regles.js';
import { prenomsDesMembres } from '../src/tours/donnees.js';
import { refuserVraieBase } from './toursABlanc.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const DEFAUT = {
  base: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'base.yaml') : resolve(ICI, '../regles/base.yaml'),
  foyer: process.env.HOUSEKEEPER_REGLES_FOYER ?? resolve(ICI, '../config/regles-foyer.yaml'),
  schema: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'schema/regles-v1.schema.json')
    : resolve(ICI, '../regles/schema/regles-v1.schema.json'),
  obligations: process.env.HOUSEKEEPER_OBLIGATIONS_FILE
    ?? (existsSync(resolve(ICI, '../config/obligations.json'))
      ? resolve(ICI, '../config/obligations.json') : resolve(ICI, '../../config/obligations.json'))
};
const AVEC_VALEUR = {
  '--db': 'db', '--ancien': 'ancien', '--jour': 'jour', '--obligations': 'obligations',
  '--regles-base': 'base', '--regles-foyer': 'foyer', '--schema': 'schema'
};
const COMMANDES = ['apercu', 'appliquer', 'retour'];

class Usage extends Error {}

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!COMMANDES.includes(commande)) throw new Usage(`Commande attendue : ${COMMANDES.join(', ')}.`);

  const options = { commande, ...DEFAUT, relancer: false, vraieBase: false };

  for (let i = 0; i < reste.length; i += 1) {
    const cle = reste[i];

    if (cle === '--relancer') {
      options.relancer = true;
    } else if (cle === '--vraie-base') {
      options.vraieBase = true;
    } else if (cle in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${cle}.`);

      options[AVEC_VALEUR[cle]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${cle}`);
    }
  }

  if (!options.db) throw new Usage('--db est obligatoire (une copie de la base).');
  if (commande !== 'retour' && !options.ancien) {
    throw new Usage("--ancien est obligatoire (python3 scripts/ancien_plan.py --db <base> --du AAAA-MM-JJ --sortie ancien.json).");
  }

  return options;
}

function gelDeRegles(options, db) {
  const lecture = lireRegles({
    baseFile: options.base, foyerFile: options.foyer, schemaFile: options.schema, prenoms: prenomsDesMembres(db)
  });

  if (!lecture.ok) throw new Error(`Règles invalides ${JSON.stringify(lecture.erreurs)}`);

  return (dimanche) => descriptionCycle(lecture.regles, dimanche).gel;
}

function ordreDesVolets(options) {
  const config = JSON.parse(readFileSync(options.obligations, 'utf8'));

  return { order: config.order, anchor: config.obligations.shutters.anchor };
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  // La vraie base n'est acceptée que sur demande explicite, le jour J, conteneurs arrêtés et sauvegarde faite.
  const chemin = options.vraieBase ? resolve(options.db) : refuserVraieBase(options.db);

  if (options.vraieBase && !existsSync(chemin)) throw new Usage('Base introuvable.');

  const jour = options.jour ?? jourParis(maintenant);
  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (options.commande === 'retour') {
      return { commande: 'retour', jour, ...retour(db, { jour, maintenant: horodatageParis(maintenant) }) };
    }

    const bascule = etatBascule(db);

    if (options.commande === 'apercu') db.exec('PRAGMA query_only = ON');

    const plan = construirePlan(db, {
      ancien: lireAncien(options.ancien), gelDe: gelDeRegles(options, db), ordreVolets: ordreDesVolets(options)
    });
    const rapport = {
      commande: options.commande, jour,
      basculeDejaActive: bascule.actif,
      resume: plan.resume,
      anomalies: plan.anomalies,
      obstacles: obstacles(db)
    };

    if (options.commande === 'apercu') return { ...rapport, ecrit: false };

    const resultat = appliquer(db, plan, { jour, faiteLe: horodatageParis(maintenant), relancer: options.relancer });

    return { ...rapport, ecrit: true, ajoutes: resultat.ajoutes, avant: resultat.avant, apres: resultat.apres, relance: resultat.relance };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${JSON.stringify(executer(process.argv.slice(2)), null, 2)}\n`);
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
