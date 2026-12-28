// Administration des vacances après la bascule (E04 tranche T5).
//
//   node tools/vacancesAdmin.js apercu --db <base> [--le AAAA-MM-JJ]
//   node tools/vacancesAdmin.js retour --db <base> [--appliquer] [--vraie-base]
//   node tools/vacancesAdmin.js entretien --db <copie> --le AAAA-MM-JJ
//   node tools/vacancesAdmin.js instantane --db <copie>
//
// - apercu : lecture seule. La fonction « vacances » est-elle allumée, les jours sans tour des quatorze prochains jours,
//   les tours annulés pour les vacances, les grands ménages sautés. N'écrit rien.
// - retour : retour arrière de niveau 1. Rouvre les tours annulés pour les vacances dont le jour n'est pas passé (journal
//   « vacances-retour: », rien n'est supprimé) et marque rouverts les grands ménages sautés. À lancer APRÈS avoir
//   éteint la fonction « vacances » : fonction allumée, l'entretien suivant les annulerait de nouveau.
// - entretien : essai SUR UNE COPIE seulement. Lance l'entretien des tours du jour --le, à 10 h.
// - instantane : essai SUR UNE COPIE seulement. Enregistre dans la copie les règles du dépôt (fichiers lus par l'agent), comme
//   l'agent le fait toutes les cinq minutes ; les règles de vacances (absences.seul_present) y sont lues par le planificateur.
// - Simulation par défaut : la transaction est annulée et le résultat imprimé ; --appliquer écrit.
// - La base donnée est refusée si c'est la vraie (chemin ou identifiant de fichier), sauf apercu et retour avec
//   --vraie-base (le retour arrière de niveau 1, après avoir éteint la fonction ; sauvegarde faite).
//
// Sorties JSON, erreurs en français. Rien n'est envoyé.

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { vacancesAllumees } from '../src/absencesFonction.js';
import { vacancesPourEnvoi, jourSansTour } from '../src/vacancesEnvoi.js';
import { entretenir } from '../src/tours/entretien.js';
import { horodatageParis } from '../src/tours/importBascule.js';
import { dernierInstantane, mettreAJourInstantane } from '../src/tours/instantane.js';
import { prenomsDesMembres } from '../src/tours/donnees.js';
import { ajouterJours, estJour } from '../src/tours/jours.js';
import { etatBascule } from '../src/tours/lecture.js';
import { rouvrirToutesLesVacances } from '../src/tours/vacances.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

const AVEC_VALEUR = { '--db': 'db', '--le': 'le' };
const COMMANDES = ['apercu', 'retour', 'entretien', 'instantane'];
const ICI = dirname(fileURLToPath(import.meta.url));
const REGLES = {
  base: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'base.yaml') : resolve(ICI, '../regles/base.yaml'),
  foyer: process.env.HOUSEKEEPER_REGLES_FOYER ?? resolve(ICI, '../config/regles-foyer.yaml'),
  schema: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'schema/regles-v1.schema.json')
    : resolve(ICI, '../regles/schema/regles-v1.schema.json')
};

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
  if (options.le !== undefined && !estJour(options.le)) throw new Usage('--le doit être un jour AAAA-MM-JJ.');

  if (['entretien', 'instantane'].includes(commande) && options.appliquer) {
    throw new Usage(`${commande} écrit toujours dans la copie : --appliquer n'existe pas pour cette commande.`);
  }

  if (commande === 'entretien' && options.le === undefined) throw new Usage('--le est obligatoire (AAAA-MM-JJ).');

  return options;
}

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function apercu(db, jour) {
  const vacances = vacancesPourEnvoi(db, jour);
  const joursSansTour = vacances
    ? Array.from({ length: 14 }, (_, i) => ajouterJours(jour, i)).filter((j) => jourSansTour(vacances, j))
    : [];
  const annules = db.prepare(`
    SELECT t.cle, t.tache, t.genre, t.jour, t.etat FROM tr_tours t
    WHERE t.etat = 'annulé' AND EXISTS (SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND e.cle LIKE 'vacances:%')
      AND NOT EXISTS (
        SELECT 1 FROM tr_evenements r WHERE r.tour_id = t.id AND r.cle LIKE 'vacances-retour:%'
          AND r.id > (SELECT MAX(e2.id) FROM tr_evenements e2 WHERE e2.tour_id = t.id AND e2.cle LIKE 'vacances:%')
      )
    ORDER BY t.jour, t.id
  `).all().map((ligne) => ({ ...ligne }));
  const cycles = tableExiste(db, 'tr_cycles_sautes')
    ? db.prepare(`
      SELECT c.dimanche, c.echeance, s.raison, s.cree_le, s.annule_le FROM tr_cycles_sautes s
        JOIN tr_cycles c ON c.id = s.cycle_id ORDER BY c.dimanche
    `).all().map((ligne) => ({ ...ligne }))
    : [];

  return {
    fonction_allumee: vacancesAllumees(db),
    en_vigueur: vacances !== null,
    regle_seul_present: vacances?.seulPresent ?? null,
    jours_sans_tour: joursSansTour,
    tours_annules: annules,
    cycles_sautes: cycles
  };
}

export async function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? resolve(options.db) : refuserVraieBase(options.db);

  if (options.vraieBase && !existsSync(chemin)) throw new Usage('Base introuvable.');

  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (!etatBascule(db).actif) {
      throw new Error("La bascule n'est pas active : les vacances n'ont de sens qu'après la bascule des tours.");
    }

    const stamp = horodatageParis(maintenant);
    const jour = options.le ?? stamp.slice(0, 10);

    if (options.commande === 'apercu') return { commande: 'apercu', ecrit: false, ...apercu(db, jour) };

    if (options.commande === 'instantane') {
      const instantane = await mettreAJourInstantane({
        db, baseFile: REGLES.base, foyerFile: REGLES.foyer, schemaFile: REGLES.schema,
        prenoms: prenomsDesMembres(db), maintenant: options.le ? new Date(`${options.le}T12:00:00Z`) : maintenant
      });

      return { commande: 'instantane', ecrit: instantane.nouveau === true, etat: instantane.etat, erreurs: instantane.erreurs };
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
      const resultat = rouvrirToutesLesVacances(db, { jour, maintenant: stamp });

      db.exec(options.appliquer ? 'COMMIT' : 'ROLLBACK');

      return {
        commande: 'retour',
        simulation: !options.appliquer,
        ecrit: options.appliquer,
        fonction_encore_allumee: vacancesAllumees(db),
        ...resultat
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
    process.stdout.write(`${JSON.stringify(await executer(process.argv.slice(2)), null, 2)}\n`);
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
