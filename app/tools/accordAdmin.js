// Accord des membres, depuis le PC (E07 story 7.3, fonction accord).
//
//   node tools/accordAdmin.js etat --db <base>
//   node tools/accordAdmin.js envoyer --db <base> --membre <prénom> [--apply]
//   node tools/accordAdmin.js envoyer --db <base> --tous [--apply]
//   … avec --relance : renvoie la demande à une personne qui l'a déjà reçue (ou peut-être reçue).
//
// - etat : où en est chaque membre. Lecture seule.
// - envoyer : aperçu par défaut (le texte, les boutons, les destinataires). --apply dépose une demande à côté de la
//   base ; l'agent en marche l'envoie par sa connexion dans la minute et écrit le résultat dans accord_resultat.json.
//   Essayer d'abord avec --membre Alex, puis les deux autres.
// - Une personne ne reçoit la demande qu'une fois sans --relance, même si la commande est relancée. Aux autres que
//   l'administratrice, elle part entre 10 h et 21 h, hors jour de silence ; sinon ils sont écartés, à relancer.
// - La fonction accord doit être allumée pour --apply.
// - La vraie base est refusée sans --vraie-base. Sorties JSON sans aucun numéro. Cet outil n'envoie rien lui-même et
//   n'écrit jamais dans la base.

import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  FICHIER_DEMANDE, FICHIER_RESULTAT, TEXTE_DEMANDE, accordAllume, boutonsAccord, ecrireJson
} from '../src/accord.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

export function lireArguments(argv) {
  const [commande, ...reste] = argv;
  const options = { commande, apply: false, vraieBase: false, tous: false, relance: false };

  if (commande !== 'etat' && commande !== 'envoyer') throw new Usage('Commande attendue : etat ou envoyer.');

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--apply') {
      options.apply = true;
    } else if (reste[i] === '--vraie-base') {
      options.vraieBase = true;
    } else if (reste[i] === '--tous') {
      options.tous = true;
    } else if (reste[i] === '--relance') {
      options.relance = true;
    } else if (reste[i] === '--db' || reste[i] === '--membre') {
      const nom = reste[i].slice(2);

      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour --${nom}.`);

      options[nom] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  if (!options.db?.trim()) throw new Usage('--db est obligatoire.');

  if (commande === 'envoyer' && Boolean(options.membre) === options.tous) {
    throw new Usage('Donne --membre <prénom> ou --tous, l\'un des deux.');
  }

  return options;
}

function present(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function etats(db) {
  const demandes = present(db, 'cf_accord_demandes')
    ? db.prepare('SELECT MAX(envoyee_le) AS le FROM cf_accord_demandes WHERE member_id = ?')
    : null;
  const reponses = present(db, 'cf_accord_journal')
    ? db.prepare('SELECT apres, canal, le FROM cf_accord_journal WHERE member_id = ? ORDER BY id DESC LIMIT 1')
    : null;

  return db.prepare(`
    SELECT m.id, m.name AS nom, f.etat FROM members m
    LEFT JOIN fo_membres f ON f.member_id = m.id AND f.foyer_id = 1
    WHERE m.active = 1 ORDER BY m.id
  `).all().map((membre) => {
    const reponse = reponses?.get(membre.id);

    return {
      membre: membre.nom,
      etat: membre.etat ?? null,
      demande_envoyee_le: demandes?.get(membre.id)?.le ?? null,
      derniere_reponse: reponse ? { etat: reponse.apres, canal: reponse.canal, le: reponse.le } : null
    };
  });
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? resolve(options.db) : refuserVraieBase(options.db);

  try {
    statSync(chemin);
  } catch {
    throw new Error('Base introuvable.');
  }

  const db = new DatabaseSync(chemin, { readOnly: true });

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    const membres = etats(db);
    const allumee = accordAllume(db);

    if (options.commande === 'etat') return { fonction_allumee: allumee, membres };

    const choisis = options.tous
      ? membres
      : membres.filter((m) => m.membre.toLowerCase() === options.membre.trim().toLowerCase());

    if (!choisis.length) throw new Error('Membre inconnu.');

    const apercu = {
      fonction_allumee: allumee,
      destinataires: choisis.map((m) => m.membre),
      texte: TEXTE_DEMANDE,
      boutons: boutonsAccord().map((b) => b.label),
      ...(options.relance ? { relance: true } : {})
    };

    if (!options.apply) return { ...apercu, simulation: true, depose: false };

    if (!allumee) throw new Error('La fonction accord est éteinte, rien n\'est déposé.');

    ecrireJson(dirname(chemin), FICHIER_DEMANDE, {
      id: randomUUID(), membres: apercu.destinataires, cree_le: maintenant.toISOString(),
      ...(options.relance ? { relance: true } : {})
    });

    return {
      ...apercu, simulation: false, depose: true,
      suite: `L'agent en marche envoie dans la minute, résultat dans ${FICHIER_RESULTAT} à côté de la base.`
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
