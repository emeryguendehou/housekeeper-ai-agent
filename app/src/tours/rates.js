// Tours ratés (E01 story 1.2, E01-REQ-05 et E01-REQ-14, AD-14). Fonctions pures.
//
// Grand ménage : un tour ouvert est compté raté à partir du lendemain de la fin du
// dimanche qui suit l'échéance effective, à l'heure de Paris. Le jour compte,
// jamais l'heure de la relance (qui est celle de E02).
// Aspirateur : un tour prévu laisse une marge ; sans passage à la fin de la marge
// il est raté, le suivant dans l'ordre est prévenu le lendemain, et celui qui a
// raté reprend la priorité au tour d'après (son compte n'a pas augmenté).

import { choisirTitulaire, estFait, ETAT, GENRE, ORIGINE } from './etats.js';
import {
  ajouterJours, dimancheDeRelance, premierJourRate, premierJourRateAspirateur
} from './jours.js';
import { valeurAu } from './valeurs.js';

// État d'un tour à un jour donné : un tour du grand ménage encore ouvert et dont le
// délai est passé est raté, même si personne ne l'a encore écrit.
export function etatEffectif(tour, le) {
  if (tour.etat !== ETAT.PREVU && tour.etat !== ETAT.RAPPELE) return tour.etat;

  if (tour.genre === GENRE.GRAND_MENAGE && le >= premierJourRate(tour.jour)) return ETAT.RATE;

  return tour.etat;
}

// Un raté ne compte que si son dimanche de relance tombe après la bascule : avant,
// les cycles importés sont comptés comme prévus (comptes égaux).
export function compteCommeRate(tour, bascule) {
  return dimancheDeRelance(tour.jour) > bascule;
}

// Les tours du grand ménage comptés ratés au jour `le`, en tenant compte de la bascule.
export function ratesGrandMenage(tours, le, bascule) {
  return tours.filter((tour) => (
    tour.genre === GENRE.GRAND_MENAGE
    && etatEffectif(tour, le) === ETAT.RATE
    && compteCommeRate(tour, bascule)
  ));
}

// Rejoue l'aspirateur d'entretien depuis ses passages. `membres` : l'ordre des
// membres ; `tours` : les tours de cette tâche ; `jour` : le jour du calcul.
// Les ratés écrits font foi (AD-10) : un tour de cette tâche écrit raté pour la référence en
// cours est un raté, quel que soit le rythme d'aujourd'hui ; son titulaire est celui écrit.
// `interdits` : [{ membre, jourMin }], un membre qui doit un rattrapage ne reçoit pas de tour
// avant son jour minimal (le lundi suivant le remplacement) ; un autre le prend.
// Retourne { prochain, rates, comptes, dernierPassage } ; prochain vaut null sans
// aucun passage (les règles ne donnent pas de premier jour).
export function rejouerAspirateur({ regles, tache, membres, tours, jour, interdits = [] }) {
  const regle = regles.tours_quotidien[tache];
  const rythme = valeurAu(regle.rythme, jour);
  const marge = valeurAu(regle.marge, jour);
  const faits = tours
    .filter((tour) => tour.tache === tache && estFait(tour))
    .sort((a, b) => (a.jour < b.jour ? -1 : a.jour > b.jour ? 1 : (a.cle ?? '') < (b.cle ?? '') ? -1 : 1));
  // Tours que le moteur a écrits (prévu, rappelé, raté) : un tour écrit en retard (agent arrêté le jour
  // prévu, il n'est jamais posé avant aujourd'hui) mais dans la marge de la période décale la période,
  // qui part de son jour ; plus tard, la période est comptée ratée comme avant. Un raté écrit fait foi
  // pour la référence en cours.
  const marqueurs = tours.filter((tour) => (
    tour.tache === tache && tour.origine === ORIGINE.MOTEUR
    && (tour.etat === ETAT.RATE || tour.etat === ETAT.PREVU || tour.etat === ETAT.RAPPELE)
  ));
  const comptes = Object.fromEntries(membres.map((membre) => [membre, 0]));
  const rates = [];
  let rang = 0;
  let reference = null;
  let dernier = null;
  let exclure = null;
  let dernierPassage = null;

  const prendre = (fait) => {
    const auteur = fait.auteur ?? fait.titulaire;

    if (auteur in comptes) comptes[auteur] += 1;

    dernier = auteur;
    exclure = null;
    dernierPassage = fait.jour;
    reference = ajouterJours(fait.jour, rythme);
    rang += 1;
  };

  for (;;) {
    const suivant = faits[rang];

    if (reference === null) {
      if (!suivant) break;

      prendre(suivant);
      continue;
    }

    const pasEncore = interdits.filter((interdit) => reference < interdit.jourMin).map((interdit) => interdit.membre);
    const marqueur = marqueurs.find((tour) => tour.jour === reference)
      ?? marqueurs.find((tour) => tour.jour > reference && tour.jour <= ajouterJours(reference, marge) && tour.jour <= jour);
    const debut = marqueur ? marqueur.jour : reference;
    const ecrit = marqueur && marqueur.etat === ETAT.RATE ? marqueur : null;
    const choisi = choisirTitulaire(membres, comptes, dernier, [...pasEncore, ...(exclure === null ? [] : [exclure])]);
    const titulaire = ecrit ? ecrit.titulaire : choisi;
    const finMarge = ajouterJours(debut, marge);

    if (suivant && suivant.jour <= finMarge) {
      prendre(suivant);
      continue;
    }

    if (ecrit || jour > finMarge) {
      const rateLe = premierJourRateAspirateur(debut, marge);

      rates.push({ jour: debut, titulaire, rateLe, ecrit: Boolean(ecrit) });
      dernier = titulaire;
      exclure = titulaire;
      reference = rateLe;
      continue;
    }

    return {
      prochain: {
        jour: debut,
        titulaire: choisi,
        fenetre: { debut, fin: finMarge },
        etat: jour >= debut ? 'en cours' : 'à venir'
      },
      rates,
      comptes,
      dernierPassage
    };
  }

  return { prochain: null, rates, comptes, dernierPassage, raison: 'aucun passage' };
}
