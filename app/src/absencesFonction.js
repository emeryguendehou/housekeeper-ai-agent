// Fonction « absences » (E04 tranche T1) : l'interrupteur et la lecture des absences qui en dépend.
//
// Les absences ne comptent que si DEUX conditions sont réunies : la bascule des tours est active et
// la fonction « absences » est allumée (ancien nom d'interrupteur absences.declare ; aucune ligne en
// base veut dire éteinte). Sinon rien ne change, même si la table des absences contient des lignes :
// les lecteurs (comptes, aspirateur, poubelles, lave-vaisselle) ne les voient pas.
//
// Fonction « absences_grand_menage » (E04 tranche T2, ancien nom absences.cleaning) : le grand ménage d'un cycle pas
// encore figé est réparti entre les présents. Elle ne compte que si les absences comptent aussi (bascule active et
// fonction « absences » allumée) ET qu'elle est allumée elle-même ; sans ligne en base, elle est éteinte.
//
// Fonction « vacances » (E04 tranche T5, ancien nom absences.holiday) : un jour sans personne, ou avec une seule
// personne quand la règle absences.seul_present vaut « libre », n'a aucun tour de rotation ni rappel ; un grand ménage
// dont les présents sont trop peu nombreux toute la semaine est sauté (règle absences.vacances_cycle, « saute »). Elle
// ne compte que si les absences comptent (bascule active, fonction « absences » allumée) ET qu'elle est allumée
// elle-même ; sans ligne en base, elle est éteinte. Jumeau Python : engine/absences.py (vacances_pour_calcul).
//
// Fonction « planning_appris » (E11, ancien nom planning.learned) : les jours où un membre a dit ne pas être là
// (fo_habitudes) comptent pour la pose et la redistribution des tours du quotidien. Comme « vacances », elle ne compte
// que si les absences comptent (bascule active, fonction « absences » allumée) ET qu'elle est allumée elle-même ; sans
// ligne en base, elle est éteinte. « planning_questions » (ancien nom planning.questions) en dépend.
//
// Ce fichier est hors de tours/ : le code des tours ne nomme jamais un interrupteur (toursSource.test.js).
// Jumeau Python : engine/absences.py.

import { interrupteurs } from './fonctions.js';
import { lireAbsences, lireHabitudes } from './tours/donnees.js';
import { etatBascule } from './tours/lecture.js';
import { valeurAu } from './tours/valeurs.js';

export const FONCTION_ABSENCES = 'absences';
export const INTERRUPTEUR_ABSENCES = 'absences.declare';
export const FONCTION_ABSENCES_GRAND_MENAGE = 'absences_grand_menage';
export const INTERRUPTEUR_ABSENCES_GRAND_MENAGE = 'absences.cleaning';
export const FONCTION_VACANCES = 'vacances';
export const INTERRUPTEUR_VACANCES = 'absences.holiday';
export const SEUL_PRESENT_LIBRE = 'libre';
export const SEUL_PRESENT_ROTATION = 'rotation';
export const CYCLE_SAUTE = 'saute';
export const FONCTION_PLANNING_APPRIS = 'planning_appris';
export const INTERRUPTEUR_PLANNING_APPRIS = 'planning.learned';
export const FONCTION_PLANNING_QUESTIONS = 'planning_questions';
export const INTERRUPTEUR_PLANNING_QUESTIONS = 'planning.questions';

// Vrai si la fonction est allumée en base. Ne lève jamais.
export function absencesAllumees(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_ABSENCES] === true;
  } catch {
    return false;
  }
}

// Vrai si les absences s'appliquent : bascule active et fonction allumée. Ne lève jamais.
export function absencesActives(db) {
  try {
    return etatBascule(db).actif && absencesAllumees(db);
  } catch {
    return false;
  }
}

// Absences en vigueur pour les calculs : [] sauf si les deux conditions sont réunies. Ne lève jamais.
export function absencesPourCalcul(db) {
  try {
    return absencesActives(db) ? lireAbsences(db) : [];
  } catch {
    return [];
  }
}

// Vrai si la fonction du grand ménage est allumée en base. Ne lève jamais.
export function absencesGrandMenageAllumee(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_ABSENCES_GRAND_MENAGE] === true;
  } catch {
    return false;
  }
}

// Vrai si le grand ménage est réparti entre les présents : bascule active, fonction « absences » allumée et
// fonction « absences_grand_menage » allumée. Ne lève jamais.
export function absencesGrandMenageActives(db) {
  try {
    return absencesActives(db) && absencesGrandMenageAllumee(db);
  } catch {
    return false;
  }
}

// Absences qui comptent pour la répartition du grand ménage : [] sauf si les trois conditions sont réunies.
// Ne lève jamais.
export function absencesGrandMenagePourCalcul(db) {
  try {
    return absencesGrandMenageActives(db) ? lireAbsences(db) : [];
  } catch {
    return [];
  }
}

// Vrai si la fonction « vacances » est allumée en base. Ne lève jamais.
export function vacancesAllumees(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_VACANCES] === true;
  } catch {
    return false;
  }
}

// Vrai si les vacances s'appliquent : absences actives (bascule, fonction « absences ») et fonction « vacances »
// allumée. Ne lève jamais.
export function vacancesActives(db) {
  try {
    return absencesActives(db) && vacancesAllumees(db);
  } catch {
    return false;
  }
}

// Contexte du calcul des vacances à un jour donné : null (comme avant) tant que les conditions ne sont pas réunies ou
// qu'aucune absence n'existe ; sinon { seulPresent, cycleSaute } lus dans les règles (absences.seul_present, défaut
// « rotation » : la personne seule garde ses tours ; absences.vacances_cycle). Ne lève jamais.
// memeSansAbsence : l'entretien rend le contexte même quand plus aucune absence n'est en vigueur, pour rouvrir ce que les
// vacances avaient annulé (une absence annulée n'a plus de ligne à lire).
export function vacancesPourCalcul(db, regles, jour, { memeSansAbsence = false } = {}) {
  try {
    if (!vacancesActives(db) || (!memeSansAbsence && !lireAbsences(db).length)) return null;

    const seul = valeurAu(regles?.absences?.seul_present, jour);

    return {
      seulPresent: seul === SEUL_PRESENT_LIBRE ? SEUL_PRESENT_LIBRE : SEUL_PRESENT_ROTATION,
      cycleSaute: valeurAu(regles?.absences?.vacances_cycle, jour) === CYCLE_SAUTE
    };
  } catch {
    return null;
  }
}

// Vrai si le planning appris s'applique : absences actives et fonction « planning_appris » allumée. Ne lève jamais.
export function planningApprisActif(db) {
  try {
    return absencesActives(db) && interrupteurs(db)[INTERRUPTEUR_PLANNING_APPRIS] === true;
  } catch {
    return false;
  }
}

// Vrai si l'agent peut demander son planning à chacun : planning appris actif et « planning_questions » allumée.
export function planningQuestionsActives(db) {
  try {
    return planningApprisActif(db) && interrupteurs(db)[INTERRUPTEUR_PLANNING_QUESTIONS] === true;
  } catch {
    return false;
  }
}

// Habitudes qui comptent pour les tours : [] sauf si le planning appris s'applique. Ne lève jamais.
export function habitudesPourCalcul(db) {
  try {
    return planningApprisActif(db) ? lireHabitudes(db) : [];
  } catch {
    return [];
  }
}
