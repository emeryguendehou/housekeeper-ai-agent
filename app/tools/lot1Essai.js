// Essais du lot 1 de E03 SUR UNE COPIE de la base (jamais la vraie).
//
//   node tools/lot1Essai.js laquelle --db <copie> --par <prénom> --le AAAA-MM-JJ --code <code> --texte "<message>"
//                                    [--outil declare_my_cleaning_task_done|attest_cleaning_task_done|declare_turn_done]
//                                    [--cycle en_cours|precedent] [--responsable <prénom>] [--groupe]
//   node tools/lot1Essai.js rappels  --db <copie> --par <prénom> --le AAAA-MM-JJ [--heure HH:MM] [--groupe]
//
// - laquelle : appelle le même outil que l'agent pour une déclaration « fait » (mêmes contrôles, mêmes textes) avec
//   le message donné. Si la question « laquelle » est posée, rien n'est écrit et le refus est imprimé. Sinon la
//   déclaration est écrite DANS LA COPIE, comme l'agent le ferait. --code est le code de la tâche (bathroom,
//   kitchen, common, toilets, vacuum_deep, mop) ou, pour declare_turn_done, l'obligation (vacuum_regular, laundry...).
// - rappels : appelle l'outil « mes prochains rappels » de l'agent pour la personne donnée, à la date et à l'heure
//   (heure de Paris, 10:00 par défaut) données. Lecture seule. --groupe simule un message du groupe : l'outil est refusé.
// - La fonction correspondante doit être allumée sur la copie (desambiguation, prochains_rappels), sinon la question
//   n'est jamais posée et l'outil de rappels est refusé. L'outil le dit dans la sortie.
//
// Sorties JSON, erreurs en français. Rien n'est envoyé.

import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { desambiguationAllumee } from '../src/desambiguation.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { UPCOMING_TOOL, prochainsRappelsAllumes } from '../src/prochainsRappels.js';
import { estJour } from '../src/tours/jours.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

const AVEC_VALEUR = {
  '--db': 'db', '--par': 'par', '--le': 'le', '--heure': 'heure', '--code': 'code', '--texte': 'texte',
  '--outil': 'outil', '--cycle': 'cycle', '--responsable': 'responsable'
};
const COMMANDES = ['laquelle', 'rappels'];
const OUTILS = ['declare_my_cleaning_task_done', 'attest_cleaning_task_done', 'declare_turn_done'];

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!COMMANDES.includes(commande)) throw new Usage(`Commande attendue : ${COMMANDES.join(', ')}.`);

  const options = { commande, groupe: false };

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--groupe') {
      options.groupe = true;
    } else if (reste[i] in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${reste[i - 1]}.`);

      options[AVEC_VALEUR[reste[i - 1]]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  if (!options.db) throw new Usage('--db est obligatoire.');
  if (!options.par) throw new Usage('--par est obligatoire (un prénom du foyer).');
  if (!estJour(options.le ?? '')) throw new Usage('--le est obligatoire (AAAA-MM-JJ).');
  if (options.heure !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(options.heure)) {
    throw new Usage('--heure doit être au format HH:MM.');
  }

  if (commande === 'laquelle') {
    if (!options.code) throw new Usage('--code est obligatoire.');
    if (typeof options.texte !== 'string') throw new Usage('--texte est obligatoire (le message de la personne).');

    options.outil ??= 'declare_my_cleaning_task_done';

    if (!OUTILS.includes(options.outil)) throw new Usage(`--outil attendu : ${OUTILS.join(', ')}.`);
    if (options.outil === 'attest_cleaning_task_done' && !options.responsable) {
      throw new Usage('--responsable est obligatoire pour attest_cleaning_task_done.');
    }
  }

  return options;
}

function contexte(options, empreinte) {
  return {
    memberName: options.par,
    ownerJid: '33600000000@s.whatsapp.net',
    messageKey: `essai-lot1:${options.commande}:${empreinte}`,
    isGroup: options.groupe,
    writeEnabled: true,
    now: new Date(`${options.le}T${options.heure ?? '10:00'}:00+01:00`),
    ...(options.commande === 'laquelle' ? { userText: options.texte } : {})
  };
}

function arguments_(options) {
  if (options.outil === 'declare_turn_done') return { obligation: options.code };

  const args = { task_code: options.code, cycle: options.cycle ?? 'en_cours' };

  if (options.outil === 'attest_cleaning_task_done') args.responsible_name = options.responsable;

  return args;
}

export function executer(argv) {
  const options = lireArguments(argv);
  const chemin = refuserVraieBase(options.db);
  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');
    initializeHouseholdTools(db);

    const empreinte = createHash('sha256').update(JSON.stringify(options)).digest('hex').slice(0, 12);

    if (options.commande === 'rappels') {
      return {
        commande: 'rappels',
        fonction_allumee: prochainsRappelsAllumes(db),
        ecrit: false,
        resultat: executeHouseholdTool(db, UPCOMING_TOOL, {}, contexte(options, empreinte))
      };
    }

    const resultat = executeHouseholdTool(db, options.outil, arguments_(options), contexte(options, empreinte));

    return {
      commande: 'laquelle',
      fonction_allumee: desambiguationAllumee(db),
      question_posee: resultat?.refusal === 'ambiguous_task',
      ecrit: resultat?.done === true,
      resultat
    };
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
