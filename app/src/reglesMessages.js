// Règles « messages » du foyer lues dans le dernier instantané des règles (E02 story 2.6).
//
// Lecture seule, ne lève jamais. Même source que joursSilence.js (le dernier instantané valide, table rg_snapshots) et
// même lecture d'une valeur datée (tours/valeurs.js), sans rien importer des tours qui touche au disque.
//
// Pourquoi pas reglesSelonSilence (joursSilence.js) : cette fonction retire TOUT le bloc « messages » quand le silence
// des fêtes est éteint. Une règle des messages qui n'a rien à voir avec le silence ne doit donc pas se lire par là.
//
// Règle gérée ici
//  - messages.volets : ce que l'agent envoie pour les volets, « planning_et_veille » (le planning de la semaine au groupe
//    et le message de la veille, comme aujourd'hui), « planning » (le planning seul) ou « veille » (le message de la veille
//    seul). Règle absente, illisible ou inconnue : « planning_et_veille », donc le comportement d'avant.

import { valeurAu } from './tours/valeurs.js';

const FOYER = 1;

export const CHOIX_VOLETS = Object.freeze(['planning_et_veille', 'planning', 'veille']);
export const CHOIX_VOLETS_PAR_DEFAUT = 'planning_et_veille';
export const MOTIF_CHOIX_DU_FOYER = 'choix_du_foyer';

// Valeur d'une règle du bloc messages au jour donné, ou undefined (table, instantané ou règle absents). Ne lève jamais.
export function regleMessage(db, cle, jour) {
  try {
    const ligne = db.prepare(`
      SELECT regles_json FROM rg_snapshots
      WHERE foyer_id = ? ORDER BY valide_le DESC, id DESC LIMIT 1
    `).get(FOYER);

    if (!ligne) return undefined;

    return valeurAu(JSON.parse(ligne.regles_json)?.messages?.[cle], jour);
  } catch {
    return undefined;
  }
}

// Choix du foyer pour les volets au jour donné. Jamais autre chose qu'une des trois valeurs.
export function choixDesVolets(db, jour) {
  const valeur = regleMessage(db, 'volets', jour);

  return CHOIX_VOLETS.includes(valeur) ? valeur : CHOIX_VOLETS_PAR_DEFAUT;
}

// Vrai si le choix du foyer écarte ce type de message de volets : le planning de la semaine (weekly_planning) avec « veille »,
// le message de la veille (calendar_reminder) avec « planning ».
export function voletsEcartes(choix, kind) {
  return (choix === 'veille' && kind === 'weekly_planning') || (choix === 'planning' && kind === 'calendar_reminder');
}
