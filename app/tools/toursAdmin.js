// Corrections d'administration des tours après la bascule (E01 story 1.3, lot 4).
//
//   node tools/toursAdmin.js annuler  --db <base> --cle <clé de l'événement fait> --par <prénom> [--motif "..."] [--appliquer]
//   node tools/toursAdmin.js signaler --db <base> --par <prénom> --jour AAAA-MM-JJ [--tache cleaning:AAAA-MM-JJ:tâche]
//                                      --motif "..." [--appliquer]
//
// - annuler : annule un tour fait (grand ménage ou quotidien), rôle « admin » ; l'événement annulé
//   reste dans le journal. Le tour redevient prévu ; un remplacement annulé annule sa dette.
// - signaler : enregistre un signalement (« ce n'était pas à moi »), avec ou sans tour ; l'auteur
//   est celui que l'administratrice nomme avec --par (un membre du foyer), jamais lu dans un message.
// - Simulation par défaut : la transaction est annulée et le résultat imprimé ; --appliquer écrit.
// - La vraie base est refusée sans --vraie-base. Avec --vraie-base --appliquer, une copie de la base est
//   d'abord écrite à côté d'elle (« avant-correction-<instant>.sqlite »).
//
// Sorties JSON, erreurs en français. Rien n'est envoyé.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { horodatageParis } from '../src/tours/importBascule.js';
import { DECALAGE_OB, etatBascule } from '../src/tours/lecture.js';
import {
  annulerFaitQuotidien, consigner, identifiantMembre, rouvrirGrandMenage
} from '../src/tours/service.js';
import { refuserVraieBase } from './toursABlanc.js';

const AVEC_VALEUR = {
  '--db': 'db', '--cle': 'cle', '--par': 'par', '--motif': 'motif', '--jour': 'jour', '--tache': 'tache'
};

class Usage extends Error {}

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!['annuler', 'signaler'].includes(commande)) throw new Usage('Commande attendue : annuler ou signaler.');

  const options = { commande, appliquer: false, vraieBase: false };

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--appliquer') {
      options.appliquer = true;
    } else if (reste[i] === '--vraie-base') {
      options.vraieBase = true;
    } else if (reste[i] in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${reste[i - 1]}.`);

      options[AVEC_VALEUR[reste[i - 1]]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  for (const requis of ['db', 'par']) {
    if (!options[requis]) throw new Usage(`--${requis === 'db' ? 'db' : 'par'} est obligatoire.`);
  }

  if (commande === 'annuler' && !options.cle) throw new Usage("--cle est obligatoire (clé de l'événement fait).");
  if (commande === 'signaler' && (!options.jour || !options.motif)) throw new Usage('--jour et --motif sont obligatoires.');

  return options;
}

function annuler(db, options, stamp) {
  const fait = db.prepare("SELECT * FROM tr_evenements WHERE cle = ? AND action IN ('fait', 'partiel', 'remplacé')").get(options.cle);

  if (!fait) throw new Error(`Aucun tour fait pour la clé ${options.cle}.`);

  if (db.prepare('SELECT 1 FROM tr_evenements WHERE cle = ?').get(`annule:${options.cle}`)) {
    return { annule: false, raison: 'déjà annulé', cle: options.cle };
  }

  const tour = db.prepare(`
    SELECT t.*, c.dimanche FROM tr_tours t LEFT JOIN tr_cycles c ON c.id = t.cycle_id WHERE t.id = ?`).get(fait.tour_id);

  if (tour.genre === 'grand ménage') {
    rouvrirGrandMenage(db, {
      taskId: `cleaning:${tour.dimanche}:${tour.tache}`, eventKey: options.cle, memberName: options.par, role: 'admin', stamp
    });
  } else {
    annulerFaitQuotidien(db, { evenementVue: fait.id + DECALAGE_OB, memberName: options.par, role: 'admin', stamp });
  }

  return { annule: true, cle: options.cle, tour: tour.cle, tache: tour.tache };
}

function signaler(db, options, stamp) {
  const empreinte = createHash('sha256').update(`${options.par}|${options.jour}|${options.tache ?? ''}|${options.motif}`).digest('hex').slice(0, 16);
  const resultat = consigner(db, {
    action: 'signalé', acteur: options.par, jour: options.jour, taskId: options.tache ?? null, motif: options.motif,
    cle: `signale:admin:${empreinte}`, stamp, source: 'admin'
  });

  return { signale: true, ...resultat };
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? options.db : refuserVraieBase(options.db);

  if (options.vraieBase && !existsSync(chemin)) throw new Error('Base introuvable.');

  const db = new DatabaseSync(chemin);
  let sauvegarde = null;

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (!etatBascule(db).actif) {
      throw new Error("La bascule n'est pas active : ces corrections n'ont de sens qu'après la bascule des tours.");
    }

    identifiantMembre(db, options.par);

    const stamp = horodatageParis(maintenant);

    if (options.vraieBase && options.appliquer) {
      sauvegarde = join(dirname(chemin), `avant-correction-${maintenant.toISOString().replace(/[:.]/g, '')}.sqlite`);
      db.prepare('VACUUM INTO ?').run(sauvegarde);
      chmodSync(sauvegarde, 0o600);
    }

    db.exec('BEGIN IMMEDIATE');

    try {
      const resultat = options.commande === 'annuler' ? annuler(db, options, stamp) : signaler(db, options, stamp);

      db.exec(options.appliquer ? 'COMMIT' : 'ROLLBACK');

      return {
        commande: options.commande, simulation: !options.appliquer, ecrit: options.appliquer,
        ...(sauvegarde ? { sauvegarde } : {}), ...resultat
      };
    } catch (erreur) {
      try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
      throw erreur;
    }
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
