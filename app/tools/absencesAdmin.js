// Administration des absences après la bascule (E04 tranche T1).
//
//   node tools/absencesAdmin.js apercu --db <base>
//   node tools/absencesAdmin.js retour --db <base> [--appliquer]
//   node tools/absencesAdmin.js declarer --db <copie> --par <prénom> --debut AAAA-MM-JJ --fin AAAA-MM-JJ --le AAAA-MM-JJ
//                                        [--remplace <numéro>]
//   node tools/absencesAdmin.js annuler --db <copie> --par <prénom> --le AAAA-MM-JJ [--numero <numéro>]
//   node tools/absencesAdmin.js entretien --db <copie> --le AAAA-MM-JJ
//
// - apercu : lecture seule. La fonction absences est-elle allumée, les absences déclarées (prénom et dates, le
//   jour de reprise), les tours ouverts réattribués à cause d'une absence. N'écrit rien.
// - retour : retour arrière de niveau 1. Rend à leur titulaire les tours de volets et de textiles réattribués par
//   une absence qui ne sont pas encore rappelés (journal « annule: », rien n'est supprimé). À lancer APRÈS avoir
//   éteint la fonction absences : fonction allumée, l'entretien du lendemain les réattribuerait de nouveau.
// - declarer, annuler, entretien : essais SUR UNE COPIE seulement (la fonction absences doit être allumée sur la
//   copie). declarer et annuler passent par le même outil privé que l'agent (mêmes refus, mêmes textes, même
//   remise en ordre des tours) avec l'identité donnée par --par et l'horloge donnée par --le ; entretien lance
//   l'entretien des tours du jour --le, à 10 h. Ils écrivent dans la copie, jamais dans la vraie base.
// - Simulation par défaut : la transaction est annulée et le résultat imprimé ; --appliquer écrit.
// - La base donnée est refusée si c'est la vraie (chemin ou identifiant de fichier), sauf apercu et retour avec
//   --vraie-base (le retour arrière de niveau 1, après avoir éteint la fonction absences ; sauvegarde faite).
//
// Sorties JSON, erreurs en français. Rien n'est envoyé.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

import { absencesAllumees } from '../src/absencesFonction.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { entretenir } from '../src/tours/entretien.js';
import { horodatageParis } from '../src/tours/importBascule.js';
import { dernierInstantane } from '../src/tours/instantane.js';
import { estJour } from '../src/tours/jours.js';
import { etatBascule } from '../src/tours/lecture.js';
import { lireAbsences } from '../src/tours/donnees.js';
import { jourDeReprise } from '../src/tours/absences.js';
import { reattributionsActivesDuTour, rappelPartiPourTour, rendreApresAbsence } from '../src/tours/service.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

const AVEC_VALEUR = {
  '--db': 'db', '--par': 'par', '--debut': 'debut', '--fin': 'fin', '--le': 'le', '--remplace': 'remplace', '--numero': 'numero'
};
const COMMANDES = ['apercu', 'retour', 'declarer', 'annuler', 'entretien'];

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!COMMANDES.includes(commande)) throw new Usage(`Commande attendue : ${COMMANDES.join(', ')}.`);

  const options = { commande, appliquer: false };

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

  if (!options.db) throw new Usage('--db est obligatoire.');
  if (options.vraieBase && !['apercu', 'retour'].includes(commande)) {
    throw new Usage('--vraie-base est réservé à apercu et retour (le retour arrière de niveau 1).');
  }
  if (commande === 'apercu' && options.appliquer) throw new Usage("apercu n'écrit rien : --appliquer est refusé.");

  if (['declarer', 'annuler', 'entretien'].includes(commande)) {
    if (options.appliquer) throw new Usage(`${commande} écrit toujours dans la copie : --appliquer n'existe pas pour cette commande.`);
    if (!estJour(options.le ?? '')) throw new Usage('--le est obligatoire (AAAA-MM-JJ).');
  }

  if (['declarer', 'annuler'].includes(commande) && !options.par) throw new Usage('--par est obligatoire (un prénom du foyer).');

  if (commande === 'declarer') {
    if (!estJour(options.debut ?? '')) throw new Usage('--debut est obligatoire (AAAA-MM-JJ).');
    if (options.fin !== undefined && !estJour(options.fin)) throw new Usage('--fin doit être un jour AAAA-MM-JJ.');
  }

  return options;
}

// Essais sur copie : le même outil privé que l'agent, avec l'identité donnée et l'horloge simulée.
function essai(db, options) {
  initializeHouseholdTools(db);

  const empreinte = createHash('sha256').update(JSON.stringify(options)).digest('hex').slice(0, 12);
  const contexte = {
    memberName: options.par,
    ownerJid: '33600000000@s.whatsapp.net',
    messageKey: `admin:${options.commande}:${empreinte}`,
    isGroup: false,
    writeEnabled: true,
    now: new Date(`${options.le}T10:00:00+01:00`)
  };

  if (options.commande === 'declarer') {
    const args = { debut: options.debut };

    if (options.fin !== undefined) args.fin = options.fin;
    if (options.remplace !== undefined) args.replaces_id = Number(options.remplace);

    return executeHouseholdTool(db, 'declare_absence', args, contexte);
  }

  return executeHouseholdTool(db, 'cancel_absence', options.numero === undefined ? {} : { absence_id: Number(options.numero) }, contexte);
}

function toursReattribues(db) {
  return db.prepare(`
    SELECT t.id, t.cle, t.tache, t.jour, t.etat, t.titulaire_id, m.name AS titulaire FROM tr_tours t
      JOIN members m ON m.id = t.titulaire_id
    WHERE t.genre = 'quotidien' AND t.etat IN ('prévu', 'rappelé')
      AND EXISTS (SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND e.action = 'échangé' AND e.cle LIKE 'absence:%')
    ORDER BY t.jour, t.id
  `).all().map((tour) => ({ ...tour, reattributions: reattributionsActivesDuTour(db, tour.id).length }))
    .filter((tour) => tour.reattributions > 0);
}

function apercu(db) {
  const absences = lireAbsences(db).map((absence) => ({
    id: Number(absence.id),
    membre: absence.membre,
    debut: absence.debut,
    fin: absence.fin,
    reprise: jourDeReprise(absence)
  }));
  const tours = toursReattribues(db).map((tour) => ({
    tour: tour.cle,
    tache: tour.tache,
    jour: tour.jour,
    etat: tour.etat,
    titulaire: tour.titulaire,
    rappel_parti: rappelPartiPourTour(db, tour)
  }));

  return {
    fonction_allumee: absencesAllumees(db),
    absences,
    tours_reattribues: tours
  };
}

function retour(db, stamp) {
  const rendus = [];
  const gardes = [];

  for (const tour of toursReattribues(db)) {
    if (tour.etat !== 'prévu' || rappelPartiPourTour(db, tour)) {
      gardes.push({ tour: tour.cle, raison: 'déjà rappelé' });
      continue;
    }

    if (rendreApresAbsence(db, { tourId: Number(tour.id), stamp })) rendus.push({ tour: tour.cle, tache: tour.tache, jour: tour.jour });
  }

  return { rendus, gardes, fonction_encore_allumee: absencesAllumees(db) };
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? resolve(options.db) : refuserVraieBase(options.db);

  if (options.vraieBase && !existsSync(chemin)) throw new Usage('Base introuvable.');

  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (!etatBascule(db).actif) {
      throw new Error("La bascule n'est pas active : les absences n'ont de sens qu'après la bascule des tours.");
    }

    if (options.commande === 'apercu') return { commande: 'apercu', ecrit: false, ...apercu(db) };

    if (options.commande === 'declarer' || options.commande === 'annuler') {
      return { commande: options.commande, ecrit: true, resultat: essai(db, options) };
    }

    if (options.commande === 'entretien') {
      const regles = dernierInstantane(db)?.regles;

      if (!regles) throw new Error("Aucun instantané des règles dans cette copie : l'entretien ne peut pas tourner.");

      return {
        commande: 'entretien',
        ecrit: true,
        resultat: entretenir(db, { regles, jour: options.le, maintenant: `${options.le}T10:00:00+01:00` })
      };
    }

    db.exec('BEGIN IMMEDIATE');

    try {
      const resultat = retour(db, horodatageParis(maintenant));

      db.exec(options.appliquer ? 'COMMIT' : 'ROLLBACK');

      return { commande: 'retour', simulation: !options.appliquer, ecrit: options.appliquer, ...resultat };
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
