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
import { absentsLe, ajouterBonus, bonusDeRetour, membresDuJour, sansTourLe } from './presences.js';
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

// Retour d'absence (E04 T1) : à la fin de chaque absence, le compte du membre est porté au plus petit
// compte des membres présents ce jour-là (jamais baissé), UNE SEULE FOIS ; ensuite ses tours comptent
// normalement. Son absence ne crée ni dette ni avance. `comptesAu(jour)` donne les comptes de la
// tâche jusqu'à ce jour inclus ; sans lui, le compte donné sert à tout jour (un relevé unique).
export function releverAbsences(compte, { membres, absences, jour, comptesAu = null }) {
  const bonus = bonusDeRetour({
    membres, absences, jour, comptesAu: comptesAu ?? (() => compte)
  });

  return ajouterBonus(compte, bonus);
}

// Qui reçoit le compte d'un tour, ou null s'il ne compte pas.
function creditDe(tour, { mode, le, bascule }) {
  // Passage partiel que le foyer ne compte pas (règle partiel_compte, marquée à la lecture des tours).
  if (tour.sansCompte) return null;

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
  const compter = (limite) => {
    const resultat = Object.fromEntries(codes.map((code) => [
      code, Object.fromEntries(membres.map((membre) => [membre, 0]))
    ]));

    for (const tour of tours) {
      if (genre !== null && tour.genre !== genre) continue;
      if (!(tour.tache in resultat)) continue;
      if (depuis !== null && tour.jour < depuis) continue;
      if (limite !== null && tour.jour > limite) continue;

      const membre = creditDe(tour, { mode, le, bascule });

      if (membre !== null && membre in resultat[tour.tache]) resultat[tour.tache][membre] += 1;
    }

    return resultat;
  };
  const resultat = compter(jusqua);

  if (absences.length) {
    const jour = jusqua ?? le;

    for (const code of codes) {
      resultat[code] = releverAbsences(resultat[code], {
        membres,
        absences,
        jour,
        comptesAu: (fin) => compter(jusqua !== null && jusqua < fin ? jusqua : fin)[code]
      });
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
// Liste vide (jour sans tour, E04 T5 : personne, ou une seule personne et la règle « libre ») : aucun titulaire.
export function titulaireRotationJour(regles, tache, jour, membres) {
  if (!membres.length) return null;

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

  if (!membres.length) {
    resultat.raison = 'jour sans tour';
  } else if (!estSamedi(jour)) {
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

// Le jour où un passage de l'aspirateur est vraiment posé : le sien, ou le jour du calcul s'il est dû dans le passé.
function jourDePoseDuPassage(jourDuPassage, jourDuCalcul) {
  return jourDuPassage < jourDuCalcul ? jourDuCalcul : jourDuPassage;
}

// Qui doit le prochain tour de cette tâche du quotidien ce jour-là.
// membres : l'ordre des membres (la source est la base) ; tours : les tours connus ;
// jour : jour du calcul. Réponse selon le mode de la tâche :
// - rotation_jour : { mode, jour, titulaire } ;
// - rotation_samedi : { mode, jour, eligible, titulaire, raison } ;
// - equilibre : { mode, jour, titulaire, fenetre, etat, rates } (null sans passage) ;
// - compte : { mode, titulaire, comptes, retards } (aucun tour prévu à l'avance).
// vacances (E04 T5) : null (comme avant) ou { seulPresent } ; un jour sans tour, la rotation n'a aucun titulaire.
export function prochainTitulaire({
  regles, tache, jour, membres, tours = [], absences = [], cycles = null, le = jour, interdits = [], vacances = null
}) {
  const mode = modeDe(regles, tache, jour);

  if (mode === MODES.ROTATION_JOUR) {
    return { mode, tache, jour, titulaire: titulaireRotationJour(regles, tache, jour, membresDuJour(membres, absences, jour, vacances)) };
  }

  if (mode === MODES.ROTATION_SAMEDI) {
    const grille = cycles ?? cyclesJusqua(regles, jour);

    return { mode, tache, ...titulaireRotationSamedi(regles, tache, jour, membresDuJour(membres, absences, jour, vacances), grille) };
  }

  if (mode === MODES.EQUILIBRE) {
    const rejeu = rejouerAspirateur({ regles, tache, membres, tours, jour: le, interdits, absences });

    // E04 T5 : un jour sans tour, ou un passage qui serait posé un jour sans tour (au plus tôt aujourd'hui), n'a
    // aucun prochain titulaire. Sans contexte, comme avant.
    if (rejeu.prochain && vacances && sansTourLe(membres, absences, jourDePoseDuPassage(rejeu.prochain.jour, le), vacances.seulPresent)) {
      return { mode, tache, ...rejeu, jour: null, titulaire: null };
    }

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

    // Un absent ce jour-là ne reçoit pas le tour (sans absence, le choix est celui d'avant).
    const absents = absences.length ? absentsLe(membres, absences, le) : [];

    return {
      mode,
      tache,
      titulaire: choisirTitulaire(membres, compte, dernier, absents.length ? absents : null),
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
// vacances (E04 T5) : null (comme avant) ou { seulPresent } ; un jour sans tour n'est pas prévu.
export function toursPrevus({
  regles, tache, depuis, jours, membres, tours = [], absences = [], cycles = null, interdits = [], vacances = null
}) {
  const mode = modeDe(regles, tache, depuis);

  if (mode === MODES.ROTATION_JOUR) {
    return Array.from({ length: jours }, (_, i) => {
      const jour = ajouterJours(depuis, i);

      return { jour, titulaire: titulaireRotationJour(regles, tache, jour, membresDuJour(membres, absences, jour, vacances)) };
    }).filter((tour) => tour.titulaire !== null);
  }

  if (mode === MODES.ROTATION_SAMEDI) {
    const grille = cycles ?? cyclesJusqua(regles, ajouterJours(depuis, jours));
    const resultat = [];

    for (let i = 0; i < jours; i += 1) {
      const jour = ajouterJours(depuis, i);
      const tour = titulaireRotationSamedi(regles, tache, jour, membresDuJour(membres, absences, jour, vacances), grille);

      if (tour.eligible) resultat.push({ jour, titulaire: tour.titulaire });
    }

    return resultat;
  }

  if (mode === MODES.EQUILIBRE) {
    const rejeu = rejouerAspirateur({ regles, tache, membres, tours, jour: depuis, interdits, absences });

    // Un passage qui tomberait un jour sans tour n'est pas posé (E04 T5) : l'entretien le posera le premier jour avec
    // tour. Le jour qui compte est celui de la pose, au plus tôt aujourd'hui (un passage dû dans le passé est posé
    // aujourd'hui), pas le jour d'origine du passage.
    if (rejeu.prochain && vacances && sansTourLe(membres, absences, jourDePoseDuPassage(rejeu.prochain.jour, depuis), vacances.seulPresent)) return [];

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
