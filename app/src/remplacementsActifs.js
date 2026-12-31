// Interrupteurs et règles de la recherche d'un remplaçant (E04 tranches T3 et T4). Lecture seule, ne lève jamais.
//
// Deux fonctions, toutes deux éteintes par défaut :
//  - « remplacants » (ancien nom replacement.search) : un tour du quotidien (aspirateur d'entretien, volets, textiles) ;
//  - « remplacants_grand_menage » (ancien nom replacement.cleaning) : un tour du grand ménage, et les tâches restantes
//    d'un cycle à deux présents. Elle ne compte que si « remplacants » l'est aussi.
// Ce fichier est séparé de remplacements.js pour que absencesOutils.js puisse lire l'interrupteur sans importer les
// textes (qui importent absencesOutils.js).

import { FONCTION_AUTRE_DATE, INTERRUPTEUR_REMPLACANTS, INTERRUPTEUR_REMPLACANTS_GM } from './remplacementsConstantes.js';
import { estAllumee, interrupteurs, tableFonctions } from './fonctions.js';
import { dernierInstantane } from './tours/instantane.js';
import { etatBascule } from './tours/lecture.js';
import { valeurAu } from './tours/valeurs.js';

export function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// Vrai si la fonction « remplacants » est allumée en base. Ne lève jamais.
export function remplacantsAllumes(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_REMPLACANTS] === true;
  } catch {
    return false;
  }
}

// Vrai si la recherche « à une autre date » s'applique : « remplacants » et « remplacants_autre_date » allumées et table
// rp_dates présente. Sans la table des fonctions, elle reste éteinte. Ne lève jamais.
export function remplacantsAutreDate(db) {
  try {
    return remplacantsAllumes(db) && tableFonctions(db) && estAllumee(db, FONCTION_AUTRE_DATE) && tableExiste(db, 'rp_dates');
  } catch {
    return false;
  }
}

// Vrai si la fonction « remplacants_grand_menage » est allumée en base. Ne lève jamais.
export function remplacantsGrandMenageAllumes(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_REMPLACANTS_GM] === true;
  } catch {
    return false;
  }
}

// Délai de réponse (minutes) et tâches permises, valeurs en vigueur au jour donné ; null si une règle manque.
export function parametresDesRegles(regles, jour) {
  const delai = valeurAu(regles?.remplacement?.delai_reponse, jour);
  const taches = valeurAu(regles?.remplacement?.taches, jour);

  if (!Number.isInteger(delai) || delai < 1 || !Array.isArray(taches) || !taches.length) return null;

  return { delai, taches };
}

// Que faire d'une tâche du grand ménage que personne n'a (deux présents) : « volontaires » (demander aux présents) ou
// « sautees » (la sauter pour ce cycle). Règle absente ou inconnue : « sautees », le plus prudent.
export function restantesDesRegles(regles, jour) {
  const valeur = valeurAu(regles?.remplacement?.restantes, jour);

  return valeur === 'volontaires' ? 'volontaires' : 'sautees';
}

// Vrai si la recherche s'applique : bascule active, fonction allumée, tables prêtes, règles lisibles. Ne lève jamais.
export function remplacantsActifs(db, jour = null) {
  try {
    if (!remplacantsAllumes(db) || !etatBascule(db).actif || !tableExiste(db, 'rp_demandes')) return false;

    const regles = dernierInstantane(db)?.regles;

    return parametresDesRegles(regles, jour ?? new Date().toISOString().slice(0, 10)) !== null;
  } catch {
    return false;
  }
}

// Vrai si la recherche s'applique aussi au grand ménage. Ne lève jamais.
export function remplacantsGrandMenageActifs(db, jour = null) {
  try {
    return remplacantsGrandMenageAllumes(db) && remplacantsActifs(db, jour);
  } catch {
    return false;
  }
}
