// Tours ratés (E01 story 1.2, E01-REQ-05 et E01-REQ-14, AD-14). Fonctions pures.
//
// Grand ménage : un tour ouvert est compté raté à partir du lendemain de la fin du
// dimanche qui suit l'échéance effective, à l'heure de Paris. Le jour compte,
// jamais l'heure de la relance (qui est celle de E02).
// Aspirateur : un tour prévu laisse une marge ; sans passage à la fin de la marge
// il est raté, le suivant dans l'ordre est prévenu le lendemain, et celui qui a
// raté reprend la priorité au tour d'après (son compte n'a pas augmenté).
// Jours de silence des fêtes (E02 story 2.2) : la marge saute ces jours, aucun tour n'est posé ni
// compté raté un jour de silence, et un passage déclaré pendant le silence qui suit la marge compte
// encore pour ce tour. Sans silence dans les règles, rien ne change.

import { finDeMarge, prochainJourParlant, silenceDesRegles } from '../joursSilence.js';
import { choisirTitulaire, estFait, ETAT, GENRE, ORIGINE } from './etats.js';
import {
  ajouterJours, dimancheDeRelance, premierJourRate, premierJourRateAspirateur
} from './jours.js';
import { absentLe, absentsLe, ajouterBonus, bonusDeRetour, sansHabitudes } from './presences.js';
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

// Dernier jour de la marge d'un tour (la marge saute les jours de silence, joursSilence.js).
function finDe(silence, debut, marge) {
  return silence.length ? finDeMarge(silence, debut, marge) : ajouterJours(debut, marge);
}

// Rejoue l'aspirateur d'entretien depuis ses passages. `membres` : l'ordre des
// membres ; `tours` : les tours de cette tâche ; `jour` : le jour du calcul.
// Les ratés écrits font foi (AD-10) : un tour de cette tâche écrit raté pour la référence en
// cours est un raté, quel que soit le rythme d'aujourd'hui ; son titulaire est celui écrit.
// `interdits` : [{ membre, jourMin }], un membre qui doit un rattrapage ne reçoit pas de tour
// avant son jour minimal (le lundi suivant le remplacement) ; un autre le prend.
// `absences` : [{ membre, debut, fin }] (E04 T1), un absent le jour du tour ne le reçoit pas (un autre le prend,
// comme un membre qui doit un rattrapage) et un membre revenu repart au plus petit compte des présents, une seule
// fois. Sans absence, rien ne change.
// Retourne { prochain, rates, comptes, dernierPassage } ; prochain vaut null sans
// aucun passage (les règles ne donnent pas de premier jour).
export function rejouerAspirateur({ regles, tache, membres, tours, jour, interdits = [], absences = [] }) {
  const regle = regles.tours_quotidien[tache];
  const rythme = valeurAu(regle.rythme, jour);
  const marge = valeurAu(regle.marge, jour);
  const silence = silenceDesRegles(regles, jour);
  const faits = tours
    .filter((tour) => tour.tache === tache && estFait(tour))
    .sort((a, b) => (a.jour < b.jour ? -1 : a.jour > b.jour ? 1 : (a.cle ?? '') < (b.cle ?? '') ? -1 : 1));
  // Tours que le moteur a écrits (prévu, rappelé, raté) : un tour écrit en retard (agent arrêté le jour
  // prévu, il n'est jamais posé avant aujourd'hui) mais dans la marge de la période décale la période,
  // qui part de son jour ; plus tard, la période est comptée ratée comme avant. Un raté écrit fait foi
  // pour la référence en cours.
  // Un tour passé à une autre date (jourAvant) tient la période de son jour d'origine, fait ou non : la période part
  // alors de sa nouvelle date.
  const marqueurs = tours.filter((tour) => (
    tour.tache === tache && tour.origine === ORIGINE.MOTEUR && tour.etat !== ETAT.ANNULE
    && (tour.etat === ETAT.RATE || tour.etat === ETAT.PREVU || tour.etat === ETAT.RAPPELE || Boolean(tour.jourAvant))
  ));
  const repere = (tour) => tour.jourAvant ?? tour.jour;
  // Un tour à une autre date encore ouvert dont le titulaire sera absent va revenir à qui avait demandé (service.js,
  // annulerRemplacementDuTour) : son jour est déjà celui du retour, le jour d'origine ou aujourd'hui s'il est passé.
  const presences = sansHabitudes(absences);
  const jourDe = (tour) => {
    const vaRevenir = Boolean(tour.jourAvant) && tour.jour >= jour
      && (tour.etat === ETAT.PREVU || tour.etat === ETAT.RAPPELE) && absentLe(presences, tour.titulaire, tour.jour);

    if (!vaRevenir) return tour.jour;
    if (tour.jourAvant >= jour) return tour.jourAvant;

    return silence.length ? prochainJourParlant(silence, jour) : jour;
  };
  const comptes = Object.fromEntries(membres.map((membre) => [membre, 0]));
  const passages = [];
  const rates = [];
  let rang = 0;
  let reference = null;
  let dernier = null;
  let exclure = null;
  let dernierPassage = null;

  const prendre = (fait) => {
    const auteur = fait.auteur ?? fait.titulaire;

    if (auteur in comptes) comptes[auteur] += 1;

    passages.push({ jour: fait.jour, auteur });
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

    // Jour du tour : la référence, ou le premier jour parlant qui la suit (aucun tour un jour de silence).
    const depart = silence.length ? prochainJourParlant(silence, reference) : reference;
    const pasEncore = interdits.filter((interdit) => depart < interdit.jourMin).map((interdit) => interdit.membre);
    // Un tour déjà écrit sur un jour de silence ne fait foi que s'il est raté ou déjà passé ; encore ouvert
    // aujourd'hui ou plus tard, il est replacé au jour parlant (le moteur annule l'ancien, jamais rappelé).
    const marqueur = marqueurs.find((tour) => repere(tour) === depart)
      ?? marqueurs.find((tour) => repere(tour) === reference && (tour.etat === ETAT.RATE || repere(tour) < jour))
      ?? marqueurs.find((tour) => repere(tour) > depart && repere(tour) <= finDe(silence, depart, marge) && repere(tour) <= jour);
    const debut = marqueur ? jourDe(marqueur) : depart;
    const ecrit = marqueur && marqueur.etat === ETAT.RATE ? marqueur : null;
    // Absences (E04 T1) : un absent ce jour-là est écarté comme un membre qui n'est « pas encore » à son tour, et
    // un membre revenu a ses comptes relevés une fois (au compte qu'avaient les présents à la fin de son absence).
    // Le jour où le tour est (ou sera) posé : le sien s'il est écrit ; sinon le jour du départ, ou aujourd'hui quand
    // le départ est passé (un tour dû dans le passé est posé aujourd'hui, au premier jour parlant).
    const rateLe = premierJourRateAspirateur(debut, marge, silence);
    const jourDuTour = marqueur ? debut
      : (depart < jour && jour < rateLe ? (silence.length ? prochainJourParlant(silence, jour) : jour) : depart);
    let absents = absences.length ? absentsLe(membres, absences, jourDuTour) : [];

    // Habitudes (E11) : quand elles et les absences ne laissent personne, elles cèdent.
    if (absents.length >= membres.length) absents = absentsLe(membres, sansHabitudes(absences), jourDuTour);

    const effectifs = absences.length
      ? ajouterBonus(comptes, bonusDeRetour({
        membres,
        absences,
        jour: jourDuTour,
        comptesAu: (fin) => Object.fromEntries(membres.map((membre) => [
          membre, passages.filter((passage) => passage.auteur === membre && passage.jour <= fin).length
        ]))
      }))
      : comptes;
    const ecartes = [...pasEncore, ...absents, ...(exclure === null ? [] : [exclure])];
    // Quand tous sont écartés, l'ancien choix reprend tout le monde ; avec des absents, il garde au moins les présents.
    const choisi = choisirTitulaire(
      membres, effectifs, dernier, absents.length && membres.every((m) => ecartes.includes(m)) ? absents : ecartes
    );
    const titulaire = ecrit ? ecrit.titulaire : choisi;
    const finMarge = finDe(silence, debut, marge);

    // Un passage avant le premier jour compté raté couvre le tour, même pendant le silence qui suit la marge.
    if (suivant && suivant.jour < rateLe) {
      prendre(suivant);
      continue;
    }

    if (ecrit || jour >= rateLe) {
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
