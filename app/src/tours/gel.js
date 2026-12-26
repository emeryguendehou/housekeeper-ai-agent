// Calcul complet des tours depuis les règles (E01 story 1.2). Pur : aucune
// lecture ni écriture, tout arrive en paramètres. Rien n'est jamais écrit en
// production par ce calcul : l'outil à blanc (app/tools/toursABlanc.js) l'imprime,
// la story 3 l'appliquera à la bascule.
//
// Un cycle est figé s'il est importé ou si son jour de gel est atteint. Un cycle
// figé sans tours est une lacune (le calcul ne l'invente pas). Un cycle pas encore
// figé est proposé, à titre provisoire, d'après les cycles qui le précèdent.

import { comptes, prochainTitulaire, retardsDuQuotidien, toursPrevus } from './comptes.js';
import { ETAT, GENRE, ORIGINE } from './etats.js';
import { repartirCycle, tachesDuCycle, toursDeRepartition } from './grandMenage.js';
import {
  ajouterJours, cycleAncre, cyclesJusqua, descriptionCycle, estFige
} from './jours.js';

const JOURS_PAR_SEMAINE = 7;
const SEMAINES_PREVUES = 2;
const PROCHAINS_JOURS = SEMAINES_PREVUES * JOURS_PAR_SEMAINE;
const SEMAINES_AU_DELA = 120;

// Les cycles à partir de l'ancre (exclue) : ceux dont des tours existent gardent
// leur dimanche, les autres suivent le rythme des règles à leur échéance.
export function grilleDesCycles(regles, dimanchesConnus, nombreApres) {
  const connus = [...new Set(dimanchesConnus)].sort();
  const cycles = [];
  let courant = cycleAncre(regles);
  let apres = 0;

  for (;;) {
    const suivantConnu = connus.find((dimanche) => dimanche > courant.dimanche);

    if (suivantConnu === undefined && apres >= nombreApres) break;

    courant = descriptionCycle(regles, suivantConnu ?? courant.suivant);
    cycles.push({ ...courant, importe: false });

    if (suivantConnu === undefined) apres += 1;
  }

  return cycles;
}

function clePassage(passage, numero) {
  return `q:${passage.tache}:${passage.jour}:${numero}`;
}

// Les passages déclarés (tours faits du quotidien). Les règles compte_aussi et apres
// sont écrites dans les règles sans mécanisme ici (story 3).
export function toursQuotidienFaits(passages) {
  return passages.map((passage, rang) => ({
    cle: passage.cle ?? clePassage(passage, rang + 1),
    tache: passage.tache,
    genre: GENRE.QUOTIDIEN,
    jour: passage.jour,
    titulaire: passage.auteur,
    auteur: passage.auteur,
    etat: ETAT.FAIT,
    origine: ORIGINE.IMPORT
  }));
}

// Écart maximal entre membres, par tâche du grand ménage (OKR-1).
export function ecartsGrandMenage(regles, membres, tours, le, bascule, jour) {
  const taches = tachesDuCycle(regles, jour);
  const codes = [...taches.grosses, ...taches.petites];
  const compte = comptes({
    tours, membres, taches: codes, genre: GENRE.GRAND_MENAGE, mode: 'gel', le, bascule
  });

  return Object.fromEntries(codes.map((code) => {
    const valeurs = Object.values(compte[code]);

    return [code, { ecart: Math.max(...valeurs) - Math.min(...valeurs), comptes: compte[code] }];
  }));
}

// Entrées :
//  regles : règles fusionnées ; membres : noms présents dans l'ordre ;
//  tours : tours connus (grand ménage importé ou déjà écrit, et passages du quotidien) ;
//  le : jour du calcul ; bascule : jour de la bascule ; avenir : nombre de cycles à proposer
//  après le dernier cycle connu ; absences : { membre, debut, fin }.
// Sortie : { cycles, quotidien, retards, ecarts, lacunes }.
export function calculerTours({
  regles, membres, tours, le, bascule, avenir = 3, absences = [], passages = [], dettes = []
}) {
  const toursGm = tours.filter((tour) => tour.genre === GENRE.GRAND_MENAGE);
  const connus = new Set(toursGm.map((tour) => tour.dimanche));
  const importes = new Set(toursGm.filter((tour) => tour.origine === ORIGINE.IMPORT).map((tour) => tour.dimanche));
  const grille = grilleDesCycles(regles, [...connus], avenir);
  const tousTours = [...toursGm];
  const cycles = [];
  const lacunes = [];

  for (const cycle of grille) {
    const posees = tousTours.filter((tour) => tour.dimanche === cycle.dimanche);
    const importe = importes.has(cycle.dimanche);
    const fige = estFige({ ...cycle, importe }, le);
    const ligne = { ...cycle, importe, fige, existant: posees.length > 0 };

    if (posees.length) {
      ligne.tours = posees;
      ligne.repartition = Object.fromEntries(posees.map((tour) => [tour.tache, tour.titulaire]));
    } else {
      const resultat = repartirCycle({
        regles, cycle, membres, tours: tousTours, le, bascule, absences, dettes
      });

      Object.assign(ligne, resultat, { provisoire: true });

      if (resultat.ok) {
        ligne.tours = toursDeRepartition({ cycle, repartition: resultat.repartition });
        tousTours.push(...ligne.tours);
      }

      if (fige) {
        lacunes.push({
          genre: 'cycle figé sans tours', dimanche: cycle.dimanche, gel: cycle.gel
        });
      }

      if (!resultat.ok) lacunes.push({ genre: resultat.raison, dimanche: cycle.dimanche });
    }

    cycles.push(ligne);
  }

  const faits = toursQuotidienFaits(passages);
  const quotidien = {};
  // Semaines de grand ménage : l'ancre, les cycles connus ou proposés, puis la grille des
  // règles au-delà (pour les textiles, qui ne tombent jamais pendant un grand ménage).
  const derniere = grille.length ? grille[grille.length - 1].dimanche : cycleAncre(regles).dimanche;
  const semaines = [
    cycleAncre(regles),
    ...grille,
    ...cyclesJusqua(regles, ajouterJours(le, SEMAINES_AU_DELA)).filter((cycle) => cycle.dimanche > derniere)
  ].map((cycle) => ({ dimanche: cycle.dimanche }));

  for (const tache of Object.keys(regles.tours_quotidien)) {
    const prochain = prochainTitulaire({
      regles, tache, jour: le, membres, tours: faits, absences, le, cycles: semaines
    });
    const prevus = toursPrevus({
      regles, tache, depuis: le, jours: PROCHAINS_JOURS, membres, tours: faits, absences, cycles: semaines
    });

    quotidien[tache] = { prochain, prevus };
  }

  const dernier = cycles.length ? cycles[cycles.length - 1].echeance : le;

  return {
    le,
    bascule,
    membres,
    cycles,
    quotidien,
    retards: retardsDuQuotidien({ regles, membres, tours: faits, jour: le, absences }),
    ecarts: ecartsGrandMenage(regles, membres, tousTours, le, bascule, dernier),
    lacunes
  };
}
