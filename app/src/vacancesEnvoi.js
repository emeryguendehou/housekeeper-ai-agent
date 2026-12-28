// Vacances et une seule personne restante (E04 tranche T5) : les contrôles au moment de l'envoi. Jumeau du filtre
// de engine/obligations_prepare.py (apply_vacances) : ce qui n'est pas préparé ne part pas, et ce qui est préparé
// puis devenu faux (absence déclarée après la préparation de 9 h 45) est écarté ici.
//
// Fonction « vacances » éteinte, ou aucune absence en vigueur : rien n'est lu de plus, aucun contrôle ne s'applique.
//  - aucun message privé à une personne absente le jour de l'envoi, de quelque type que ce soit (motif « absent ») ;
//  - aucun message spontané ni relance un jour sans tour : tout le monde absent, ou un seul présent quand la règle
//    absences.seul_present vaut « libre » (motif « vacances »). La veille concerne le lendemain.
//  - le planning de la semaine omet les jours sans titulaire (weekStateRef de obligationOutbox.js).
//
// Les règles viennent du dernier instantané écrit en base (comme joursSilence.js) : le transport n'a pas les fichiers.

import { absencesPourCalcul, vacancesPourCalcul } from './absencesFonction.js';
import { ajouterJours } from './tours/jours.js';
import { lireMembres } from './tours/donnees.js';
import { FOYER } from './tours/lecture.js';
import { absentLe, sansTourLe } from './tours/presences.js';

export const MOTIF_ABSENT_VACANCES = 'absent';
export const MOTIF_JOUR_SANS_TOUR = 'vacances';

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function dernieresRegles(db) {
  if (!tableExiste(db, 'rg_snapshots')) return null;

  const ligne = db.prepare(`
    SELECT regles_json FROM rg_snapshots WHERE foyer_id = ? ORDER BY valide_le DESC, id DESC LIMIT 1
  `).get(FOYER);

  return ligne ? JSON.parse(ligne.regles_json) : null;
}

// Contexte des vacances pour un jour : null (rien ne change) ou { seulPresent, cycleSaute, absences, membres }.
// Ne lève jamais.
export function vacancesPourEnvoi(db, jour) {
  try {
    const vacances = vacancesPourCalcul(db, dernieresRegles(db), jour);

    if (!vacances) return null;

    return { ...vacances, absences: absencesPourCalcul(db), membres: lireMembres(db).membres };
  } catch {
    return null;
  }
}

// Vrai si ce jour n'a aucun tour (tout le monde absent, ou un seul présent et la règle « libre »).
export function jourSansTour(vacances, jour) {
  return Boolean(vacances) && sansTourLe(vacances.membres, vacances.absences, jour, vacances.seulPresent);
}

// Motif d'écart d'une livraison privée, ou null. ligne : { kind, delivery_day } ; prenom : le destinataire ;
// aujourdhui : le jour de l'envoi ; veille : le type qui concerne le lendemain ; spontanes : les types qui se taisent
// un jour sans tour. La veille ne part pas non plus à une personne absente le jour visé (le lendemain) : elle aurait
// reçu le rappel d'un tour qu'elle ne fera pas. Ne lève jamais.
export function problemeVacances(db, ligne, prenom, aujourdhui, { veille = null, spontanes = [] } = {}) {
  try {
    const vacances = vacancesPourEnvoi(db, aujourdhui);

    if (!vacances) return null;

    if (absentLe(vacances.absences, prenom, aujourdhui)) return MOTIF_ABSENT_VACANCES;

    if (!spontanes.includes(ligne.kind)) return null;

    const vise = ligne.kind === veille ? ajouterJours(ligne.delivery_day ?? aujourdhui, 1) : aujourdhui;

    if (jourSansTour(vacances, vise)) return MOTIF_JOUR_SANS_TOUR;

    return ligne.kind === veille && absentLe(vacances.absences, prenom, vise) ? MOTIF_ABSENT_VACANCES : null;
  } catch {
    return null;
  }
}
