// Recherche d'un remplaçant pour un tour du quotidien (E04 tranche T3). Fonctions pures : aucune base, aucun
// interrupteur, aucun envoi. Tout ce qui lit ou écrit la base est dans app/src/remplacements.js (hors de tours/,
// parce que le code des tours ne nomme jamais un interrupteur). Le tour lui-même change de titulaire par
// service.js (reattribuerPourRemplacement).
//
// Une demande suit une seule suite d'états :
//  - ouvert : les autres présents ce jour-là ont reçu la question en privé ;
//  - demandé au groupe : aucun « oui » après le délai, la question est posée au groupe ;
//  - accepté, clos, reporté, annulé : fin.
// Aucune valeur de règle ici (délai, tâches, marge de l'aspirateur) : tout est donné par l'appelant.

import { ajouterJours, premierJourRateAspirateur } from './jours.js';
import { presentsLe } from './presences.js';
import { valeurAu } from './valeurs.js';

export const ETAT_DEMANDE = Object.freeze({
  OUVERT: 'ouvert',
  GROUPE: 'demandé au groupe',
  ACCEPTE: 'accepté',
  REPORTE: 'reporté',
  CLOS: 'clos',
  ANNULE: 'annulé'
});

export const EN_COURS = Object.freeze([ETAT_DEMANDE.OUVERT, ETAT_DEMANDE.GROUPE]);

// Une demande « membre » vient de « je ne peux pas » et crée une dette ; « absence » et « repartition » (tranche T4,
// remplaçant du grand ménage) n'en créent pas.
export const ORIGINE_DEMANDE = Object.freeze({ MEMBRE: 'membre', ABSENCE: 'absence', REPARTITION: 'repartition' });

export const REPONSE = Object.freeze({ OUI: 'oui', NON: 'non' });

// Les autres membres présents ce jour-là, dans l'ordre des membres. Jamais le demandeur.
export function destinataires({ membres, absences = [], demandeur, jour }) {
  return presentsLe(membres, absences, jour).filter((membre) => membre !== demandeur);
}

// Dernier jour où le tour peut encore être passé à quelqu'un : le jour du tour pour les tours à jour fixe, la fin de
// la marge pour l'aspirateur (veille du premier jour où il serait compté raté). La marge vient des règles : une tâche
// qui n'en a pas finit le jour de son tour.
export function dernierJourAccepte({ regles, tache, jour, silence = [] }) {
  const marge = valeurAu(regles?.tours_quotidien?.[tache]?.marge, jour);

  if (!Number.isInteger(marge)) return jour;

  return ajouterJours(premierJourRateAspirateur(jour, marge, silence), -1);
}

// Qui prend le tour parmi ceux qui ont dit oui : celui qui a le moins de tours de cette tâche, puis l'ordre des
// membres. comptes : { membre: nombre de tours de la tâche } ; ordre : liste des membres.
export function choisir({ oui, comptes = {}, ordre = [] }) {
  if (!oui.length) return null;

  const rang = (membre) => {
    const place = ordre.indexOf(membre);

    return place === -1 ? Number.MAX_SAFE_INTEGER : place;
  };

  return [...oui].sort((a, b) => (
    (comptes[a] ?? 0) - (comptes[b] ?? 0) || rang(a) - rang(b)
  ))[0];
}

// Le dernier jour accepté est-il arrivé à l'heure où celui qui avait demandé doit savoir qu'il n'y a personne ?
// heure et heureLimite : « HH:MM ». Sans heure limite (la répartition d'une tâche sans titulaire), jamais.
function derniereHeureAtteinte({ jour, dernierJour, heure, heureLimite }) {
  return Boolean(heureLimite) && typeof heure === 'string' && jour === dernierJour && heure >= heureLimite;
}

// Ce que doit faire la recherche maintenant, sans rien écrire.
//  demande : { etat, partieLe (ms ou null) }
//  reponses : { membre: 'oui' | 'non' } (une réponse par personne, la première est définitive)
//  mortes : membres sans réponse dont le message n'est jamais parti (écarté ou expiré), donc sans réponse possible
//  jour : jour d'aujourd'hui ; dernierJour : dernier jour accepté ; maintenant et delaiMs : en millisecondes
//  heure et heureLimite (« HH:MM », facultatives) : le dernier jour accepté, à partir de cette heure, une recherche
//  sans « oui » est conclue au lieu d'attendre le lendemain
// Retourne { action: 'attendre' } | { action: 'accepter', oui } | { action: 'groupe', candidats } |
// { action: 'personne', motif }.
export function prochaineEtape({
  demande, destinataires: liste, reponses = {}, mortes = [], jour, dernierJour, maintenant, delaiMs,
  heure = null, heureLimite = null
}) {
  const oui = liste.filter((membre) => reponses[membre] === REPONSE.OUI);
  const tropTard = jour > dernierJour || derniereHeureAtteinte({ jour, dernierJour, heure, heureLimite });

  if (demande.etat === ETAT_DEMANDE.GROUPE) {
    if (oui.length) return { action: 'accepter', oui };

    // Tous ont dit non (en privé puis dans le groupe) : inutile d'attendre la fin du dernier jour.
    if (liste.length && liste.every((membre) => reponses[membre] === REPONSE.NON)) {
      return { action: 'personne', motif: 'tous_refus' };
    }

    return tropTard ? { action: 'personne', motif: 'delai' } : { action: 'attendre' };
  }

  if (demande.etat !== ETAT_DEMANDE.OUVERT) return { action: 'attendre' };

  const tous = liste.every((membre) => reponses[membre] !== undefined || mortes.includes(membre));
  const echu = demande.partieLe !== null && demande.partieLe !== undefined && maintenant >= demande.partieLe + delaiMs;

  if (!tous && !echu) return { action: 'attendre' };

  if (oui.length) return { action: 'accepter', oui };

  const candidats = liste.filter((membre) => reponses[membre] !== REPONSE.NON);

  if (!candidats.length) return { action: 'personne', motif: 'tous_refus' };

  if (tropTard) return { action: 'personne', motif: 'delai' };

  return { action: 'groupe', candidats };
}
