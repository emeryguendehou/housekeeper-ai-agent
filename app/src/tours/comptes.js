// Comptes, retards et prochains titulaires (E01 story 1.2, AD-8). Fonctions pures.
//
// Les comptes ne sont jamais stockés : ils se recalculent depuis les tours (et les
// absences) à chaque lecture. Un tour fait compte à son auteur (le titulaire si
// aucun auteur n'est noté) ; un tour raté ne compte pas, donc l'équilibre le
// rattrape.

import { choisirTitulaire, estFait, ETAT, GENRE } from './etats.js';
import {
  ajouterJours, cyclesJusqua, dimancheDe, ecartJours, estSamedi, jourSemaine
} from './jours.js';
import { compteCommeRate, etatEffectif, rejouerAspirateur } from './rates.js';
import { entrees, valeurAu } from './valeurs.js';

const PAR_SEMAINE = 7;

export const MODES = Object.freeze({
  ROTATION_JOUR: 'rotation_jour',
  ROTATION_SAMEDI: 'rotation_samedi',
  EQUILIBRE: 'equilibre',
  COMPTE: 'compte'
});

// ============================================================
// Comptes
// ============================================================

function absentAu(absences, membre, jour) {
  return absences.some((absence) => (
    absence.membre === membre
    && absence.debut <= jour
    && (absence.fin === null || absence.fin === undefined || absence.fin >= jour)
  ));
}

// Retour d'absence : le compte d'un membre revenu est porté au plus petit compte des
// membres restés présents (jamais baissé). Son absence ne crée ni dette ni avance.
export function releverAbsences(compte, { membres, absences, jour }) {
  const resultat = { ...compte };

  for (const membre of membres) {
    const revenu = absences.some((absence) => (
      absence.membre === membre && absence.fin !== null && absence.fin !== undefined && absence.fin < jour
    ));

    if (!revenu || absentAu(absences, membre, jour)) continue;

    const autres = membres.filter((autre) => autre !== membre && !absentAu(absences, autre, jour));

    if (!autres.length) continue;

    resultat[membre] = Math.max(resultat[membre], Math.min(...autres.map((autre) => resultat[autre])));
  }

  return resultat;
}

// Qui reçoit le compte d'un tour, ou null s'il ne compte pas.
function creditDe(tour, { mode, le, bascule }) {
  if (estFait(tour)) return tour.auteur ?? tour.titulaire;

  if (mode !== 'gel') return null;

  if (tour.etat === ETAT.PREVU || tour.etat === ETAT.RAPPELE || tour.etat === ETAT.RATE) {
    const effectif = tour.etat === ETAT.RATE ? ETAT.RATE : etatEffectif(tour, le);

    if (effectif === ETAT.RATE) {
      return tour.genre === GENRE.GRAND_MENAGE && !compteCommeRate(tour, bascule)
        ? tour.titulaire
        : null;
    }

    return tour.titulaire;
  }

  return null;
}

// Comptes par tâche puis par membre : { tache: { membre: n } }.
// mode « faits » : tours faits seulement. mode « gel » : tours faits plus tours
// prévus non échus, un raté comptant seulement si son dimanche de relance est après
// la bascule (les cycles importés restent égaux).
export function comptes({
  tours, membres, taches = null, genre = null, depuis = null, jusqua = null,
  mode = 'faits', le = null, bascule = null, absences = []
}) {
  const codes = taches ?? [...new Set(tours.filter((t) => genre === null || t.genre === genre).map((t) => t.tache))];
  const resultat = Object.fromEntries(codes.map((code) => [
    code, Object.fromEntries(membres.map((membre) => [membre, 0]))
  ]));

  for (const tour of tours) {
    if (genre !== null && tour.genre !== genre) continue;
    if (!(tour.tache in resultat)) continue;
    if (depuis !== null && tour.jour < depuis) continue;
    if (jusqua !== null && tour.jour > jusqua) continue;

    const membre = creditDe(tour, { mode, le, bascule });

    if (membre !== null && membre in resultat[tour.tache]) resultat[tour.tache][membre] += 1;
  }

  if (absences.length) {
    const jour = jusqua ?? le;

    for (const code of codes) {
      resultat[code] = releverAbsences(resultat[code], { membres, absences, jour });
    }
  }

  return resultat;
}

// ============================================================
// Retards
// ============================================================

// Retard de chacun : plus grand compte moins son compte.
export function ecartsParMembre(compte) {
  const haut = Math.max(...Object.values(compte));

  return Object.fromEntries(Object.entries(compte).map(([membre, n]) => [membre, haut - n]));
}

// Membres en retard d'au moins `seuil` tours, du plus grand retard au plus petit,
// à égalité dans l'ordre des membres.
export function retards(compte, seuil, membres) {
  const ecarts = ecartsParMembre(compte);

  return membres
    .filter((membre) => ecarts[membre] >= seuil)
    .sort((a, b) => ecarts[b] - ecarts[a] || membres.indexOf(a) - membres.indexOf(b))
    .map((membre) => ({ membre, retard: ecarts[membre] }));
}

// Seuil d'un tour : le sien, sinon le seuil de base de l'équilibre.
export function seuilDeRetard(regles, tache, jour) {
  return valeurAu(regles.tours_quotidien[tache]?.seuil, jour)
    ?? valeurAu(regles.equilibre.seuil_retard, jour);
}

// ============================================================
// Prochains titulaires
// ============================================================

function modeDe(regles, tache, jour) {
  return valeurAu(regles.tours_quotidien[tache]?.mode, jour);
}

// Rotation au calendrier : le premier membre de l'ordre à l'ancre, un cran par jour.
function titulaireRotationJour(regles, tache, jour, membres) {
  const ancre = ancreDe(regles, tache, jour);
  const ecart = ecartJours(ancre, jour);

  return membres[((ecart % membres.length) + membres.length) % membres.length];
}

export function estSemaineGrandMenage(jour, cycles) {
  const dimanche = dimancheDe(jour);

  return cycles.some((cycle) => cycle.dimanche === dimanche);
}

// Ancre d'une rotation : la valeur en vigueur ce jour-là, sinon la première écrite
// (un jour avant le début de la règle reste « avant le début »).
function ancreDe(regles, tache, jour) {
  const regle = regles.tours_quotidien[tache].ancre;

  return valeurAu(regle, jour) ?? entrees(regle)[0]?.valeur;
}

// Rotation des samedis hors semaine de grand ménage : { jour, eligible, titulaire,
// raison } ; raison vaut null quand le samedi est éligible.
export function titulaireRotationSamedi(regles, tache, jour, membres, cycles) {
  const ancre = ancreDe(regles, tache, jour);
  const resultat = { jour, eligible: false, titulaire: null, raison: null };

  if (!estSamedi(jour)) {
    resultat.raison = 'pas un samedi';
  } else if (jour < ancre) {
    resultat.raison = 'avant le début';
  } else if (estSemaineGrandMenage(jour, cycles)) {
    resultat.raison = 'semaine de grand ménage';
  } else {
    let nombre = 0;

    for (let courant = ajouterJours(ancre, PAR_SEMAINE); courant <= jour; courant = ajouterJours(courant, PAR_SEMAINE)) {
      if (!estSemaineGrandMenage(courant, cycles)) nombre += 1;
    }

    resultat.eligible = true;
    resultat.titulaire = membres[nombre % membres.length];
  }

  return resultat;
}

// Premier samedi éligible à partir du jour (inclus).
export function prochainSamedi(regles, tache, jour, membres, cycles) {
  const ancre = ancreDe(regles, tache, jour);
  let courant = jour < ancre ? ancre : jour;

  courant = ajouterJours(courant, (6 - jourSemaine(courant) + PAR_SEMAINE) % PAR_SEMAINE);

  for (let essai = 0; essai < 60; essai += 1) {
    const tour = titulaireRotationSamedi(regles, tache, courant, membres, cycles);

    if (tour.eligible) return { jour: courant, titulaire: tour.titulaire };

    courant = ajouterJours(courant, PAR_SEMAINE);
  }

  return null;
}

// Qui doit le prochain tour de cette tâche du quotidien ce jour-là.
// membres : l'ordre des membres (la source est la base) ; tours : les tours connus ;
// jour : jour du calcul. Réponse selon le mode de la tâche :
// - rotation_jour : { mode, jour, titulaire } ;
// - rotation_samedi : { mode, jour, eligible, titulaire, raison } ;
// - equilibre : { mode, jour, titulaire, fenetre, etat, rates } (null sans passage) ;
// - compte : { mode, titulaire, comptes, retards } (aucun tour prévu à l'avance).
export function prochainTitulaire({
  regles, tache, jour, membres, tours = [], absences = [], cycles = null, le = jour, interdits = []
}) {
  const mode = modeDe(regles, tache, jour);

  if (mode === MODES.ROTATION_JOUR) {
    return { mode, tache, jour, titulaire: titulaireRotationJour(regles, tache, jour, membres) };
  }

  if (mode === MODES.ROTATION_SAMEDI) {
    const grille = cycles ?? cyclesJusqua(regles, jour);

    return { mode, tache, ...titulaireRotationSamedi(regles, tache, jour, membres, grille) };
  }

  if (mode === MODES.EQUILIBRE) {
    const rejeu = rejouerAspirateur({ regles, tache, membres, tours, jour: le, interdits });

    return { mode, tache, ...rejeu, jour: rejeu.prochain?.jour ?? null, titulaire: rejeu.prochain?.titulaire ?? null };
  }

  if (mode === MODES.COMPTE) {
    const depuis = valeurAu(regles.tours_quotidien[tache].comptes_depuis, jour) ?? null;
    const compte = comptes({
      tours, membres, taches: [tache], genre: GENRE.QUOTIDIEN, depuis, jusqua: le, absences
    })[tache];
    const faits = tours
      .filter((tour) => tour.tache === tache && estFait(tour) && (depuis === null || tour.jour >= depuis))
      .sort((a, b) => (a.jour < b.jour ? -1 : a.jour > b.jour ? 1 : (a.cle ?? '') < (b.cle ?? '') ? -1 : 1));
    const dernier = faits.length ? (faits[faits.length - 1].auteur ?? faits[faits.length - 1].titulaire) : null;
    const seuil = seuilDeRetard(regles, tache, jour);

    return {
      mode,
      tache,
      titulaire: choisirTitulaire(membres, compte, dernier),
      comptes: compte,
      retards: retards(compte, seuil, membres),
      seuil
    };
  }

  throw new Error(`Mode de tour inconnu pour ${tache} : ${mode}`);
}

// Les tours prévus à l'avance d'une tâche : jour par jour pour la rotation du
// calendrier, samedi par samedi pour les textiles, le prochain passage de
// l'aspirateur. Une tâche au compte n'a aucun tour prévu (E01-REQ-12).
export function toursPrevus({
  regles, tache, depuis, jours, membres, tours = [], absences = [], cycles = null, interdits = []
}) {
  const mode = modeDe(regles, tache, depuis);

  if (mode === MODES.ROTATION_JOUR) {
    return Array.from({ length: jours }, (_, i) => {
      const jour = ajouterJours(depuis, i);

      return { jour, titulaire: titulaireRotationJour(regles, tache, jour, membres) };
    });
  }

  if (mode === MODES.ROTATION_SAMEDI) {
    const grille = cycles ?? cyclesJusqua(regles, ajouterJours(depuis, jours));
    const resultat = [];

    for (let i = 0; i < jours; i += 1) {
      const jour = ajouterJours(depuis, i);
      const tour = titulaireRotationSamedi(regles, tache, jour, membres, grille);

      if (tour.eligible) resultat.push({ jour, titulaire: tour.titulaire });
    }

    return resultat;
  }

  if (mode === MODES.EQUILIBRE) {
    const rejeu = rejouerAspirateur({ regles, tache, membres, tours, jour: depuis, interdits });

    return rejeu.prochain ? [{ jour: rejeu.prochain.jour, titulaire: rejeu.prochain.titulaire }] : [];
  }

  return [];
}

// Retards de tout le quotidien au compte ou à l'équilibre : { tache: [{ membre, retard }] }.
export function retardsDuQuotidien({ regles, membres, tours, jour, absences = [] }) {
  const resultat = {};

  for (const tache of Object.keys(regles.tours_quotidien)) {
    const mode = modeDe(regles, tache, jour);

    if (mode !== MODES.COMPTE && mode !== MODES.EQUILIBRE) continue;

    const depuis = valeurAu(regles.tours_quotidien[tache].comptes_depuis, jour) ?? null;
    const compte = comptes({
      tours, membres, taches: [tache], genre: GENRE.QUOTIDIEN, depuis, jusqua: jour, absences
    })[tache];

    resultat[tache] = retards(compte, seuilDeRetard(regles, tache, jour), membres);
  }

  return resultat;
}
