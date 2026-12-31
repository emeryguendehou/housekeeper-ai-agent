// Présences et absences (E04 tranche T1). Fonctions pures, sans accès disque ni base : le moteur
// des tours, les lecteurs des poubelles et du lave-vaisselle et les outils en dépendent.
//
// Une absence est { membre, debut, fin } : bornes incluses (le début et la fin sont des jours
// d'absence, la personne reprend le lendemain de la fin). Une fin vide veut dire sans fin connue.
// Le jumeau Python est engine/absences.py, vérifié par tests/fixtures/absences_cases.json.
//
// Retour d'absence : à son retour, le compte du membre est porté au plus petit
// compte des membres restés présents, une seule fois, sans dette ni avance. Le relevé se fait à la
// fin de chaque absence, au compte qu'avaient les autres ce jour-là, puis les tours comptent
// normalement. Aucune valeur de règle n'est écrite ici.
//
// Vacances et une seule personne restante (E04 T5, fonction « vacances ») : un jour où tout le monde est absent,
// ou où un seul membre est présent quand la règle absences.seul_present vaut « libre », aucun tour de rotation
// n'existe (sansTourLe). Un grand ménage dont les présents toute la semaine sont moins nombreux que le minimum
// est sauté (raisonCycleSaute). Ces fonctions ne sont appelées qu'avec la fonction allumée : le contexte `vacances`
// vaut null sinon et rien ne change.
//
// Habitudes (E11, planning appris) : « jamais là le mardi » n'est pas une absence. Un calcul qui pose ou redistribue un
// tour du quotidien mêle aux absences des éléments d'un jour marqués `habitude` (identifiant négatif, celui de
// l'habitude). La personne ne reçoit pas le tour ce jour-là, et c'est tout : ni retour d'absence, ni répartition du
// grand ménage, ni « seul présent » ne les comptent, et personne d'autre ne les lit (aucun message n'est coupé). Quand
// les habitudes et les absences ne laissent personne, l'habitude cède.

import { ajouterJours, jourSemaine } from './jours.js';
import { valeurAu } from './valeurs.js';

// La liste sans les habitudes ; la liste donnée elle-même quand elle n'en porte aucune.
export function sansHabitudes(absences) {
  return absences?.some((absence) => absence.habitude) ? absences.filter((absence) => !absence.habitude) : absences;
}

// Les jours couverts par des habitudes [{ id, membre, jourSemaine (1 lundi à 7 dimanche), depuis, jusqua }], du jour
// `debut` au jour `fin` compris : [{ id: -id, membre, debut: jour, fin: jour, habitude: true }].
export function indisponibilitesHabituelles(habitudes, debut, fin) {
  const jours = [];

  if (!habitudes?.length || !debut || !fin) return jours;

  for (let jour = debut; jour <= fin; jour = ajouterJours(jour, 1)) {
    const rang = jourSemaine(jour) || 7;

    for (const habitude of habitudes) {
      if (habitude.jourSemaine !== rang || habitude.depuis > jour) continue;
      if (habitude.jusqua && habitude.jusqua < jour) continue;

      jours.push({ id: -habitude.id, membre: habitude.membre, debut: jour, fin: jour, habitude: true });
    }
  }

  return jours;
}

export function absentLe(absences, membre, jour) {
  return absences.some((absence) => (
    absence.membre === membre
    && absence.debut <= jour
    && (absence.fin === null || absence.fin === undefined || absence.fin >= jour)
  ));
}

// Membres en absence ce jour-là, dans l'ordre des membres.
export function absentsLe(membres, absences, jour) {
  return membres.filter((membre) => absentLe(absences, membre, jour));
}

// Membres présents ce jour-là, dans l'ordre des membres.
export function presentsLe(membres, absences, jour) {
  return membres.filter((membre) => !absentLe(absences, membre, jour));
}

// Compte ajouté à chaque membre revenu : { membre: bonus }. `comptesAu(jour)` donne les comptes du
// jour (jusqu'à ce jour inclus), sans aucun bonus : { membre: n }. Seules comptent les absences finies
// avant `jour` (la personne est revenue). Les absences sont prises dans l'ordre de leur fin.
export function bonusDeRetour({ membres, absences: toutes, jour, comptesAu }) {
  const absences = sansHabitudes(toutes);
  const bonus = Object.fromEntries(membres.map((membre) => [membre, 0]));
  const revenues = absences
    .filter((absence) => (
      absence.fin !== null && absence.fin !== undefined && absence.fin < jour && membres.includes(absence.membre)
    ))
    .sort((a, b) => (
      a.fin < b.fin ? -1 : a.fin > b.fin ? 1
        : a.debut < b.debut ? -1 : a.debut > b.debut ? 1
          : membres.indexOf(a.membre) - membres.indexOf(b.membre)
    ));

  for (const absence of revenues) {
    const presents = presentsLe(membres, absences, absence.fin);

    if (!presents.length) continue;

    const comptes = comptesAu(absence.fin);
    const compte = (membre) => (comptes[membre] ?? 0) + bonus[membre];
    const cible = Math.min(...presents.map(compte));
    const ecart = cible - compte(absence.membre);

    if (ecart > 0) bonus[absence.membre] += ecart;
  }

  return bonus;
}

// Comptes ajustés du retour des absences : { membre: n }.
export function ajouterBonus(compte, bonus) {
  return Object.fromEntries(Object.entries(compte).map(([membre, n]) => [membre, n + (bonus[membre] ?? 0)]));
}

// Les membres qui font partie de la répartition d'un cycle du grand ménage (E04 T2), dans l'ordre des membres.
// `cycle` : { dimanche, echeance }. `mode`, lu dans les règles (absences.grand_menage) :
//  - semaine_entiere : un membre absent chaque jour du dimanche à l'échéance incluse n'est pas dans la répartition ;
//    absent une partie seulement de la semaine, il reste dans la répartition (Q-GM1) ;
//  - jour_echeance : un membre absent le jour de l'échéance n'est pas dans la répartition.
// Un mode inconnu, ou aucune absence, rend tout le monde (la liste donnée elle-même).
export function presentsDuCycle(membres, toutes, cycle, mode) {
  const absences = sansHabitudes(toutes);

  if (!absences?.length) return membres;

  if (mode === 'jour_echeance') return presentsLe(membres, absences, cycle.echeance);

  if (mode !== 'semaine_entiere') return membres;

  return membres.filter((membre) => {
    for (let jour = cycle.dimanche; jour <= cycle.echeance; jour = ajouterJours(jour, 1)) {
      if (!absentLe(absences, membre, jour)) return true;
    }

    return false;
  });
}

// Vrai si aucun tour de rotation n'existe ce jour-là (E04 T5) : tout le monde est absent, ou un seul membre est
// présent et la règle absences.seul_present vaut « libre ». Sans absence, ou sans absent ce jour-là : faux.
export function sansTourLe(membres, toutes, jour, seulPresent = null) {
  const absences = sansHabitudes(toutes);

  if (!absences?.length) return false;

  const presents = presentsLe(membres, absences, jour);

  if (presents.length >= membres.length) return false;

  if (!presents.length) return true;

  return presents.length === 1 && seulPresent === 'libre';
}

// Les membres qui tournent ce jour-là (rotation entre les présents) : les présents si au moins
// un membre est absent et que quelqu'un reste présent, sinon tout le monde. Sans absence, la liste donnée
// elle-même (même ordre, aucune différence avec le calcul d'avant).
// `vacances` (E04 T5) : null (comme avant) ou { seulPresent } ; un jour sans tour (sansTourLe), la liste est vide.
export function membresDuJour(membres, absences, jour, vacances = null) {
  if (!absences?.length) return membres;

  if (vacances && sansTourLe(membres, absences, jour, vacances.seulPresent)) return [];

  let presents = presentsLe(membres, absences, jour);

  if (!presents.length) presents = presentsLe(membres, sansHabitudes(absences), jour);

  return presents.length && presents.length < membres.length ? presents : membres;
}

// E04 T5 : pourquoi un grand ménage est sauté, ou null. `cycle` : { dimanche, echeance }. `mode` : la règle
// absences.grand_menage (semaine_entiere par défaut). Les présents sont ceux de presentsDuCycle (au moins un jour
// de présence dans la semaine). Personne : « vacances ». Une seule personne, moins que `membresMin` et la règle
// seul_present « libre » : « seul_present ». Sans absence, ou quand personne n'est absent tout le cycle : null.
export function raisonCycleSaute(membres, absences, cycle, { mode = null, membresMin = 0, seulPresent = null } = {}) {
  if (!absences?.length) return null;

  const presents = presentsDuCycle(membres, absences, cycle, mode ?? 'semaine_entiere');

  if (presents.length >= membres.length) return null;

  if (!presents.length) return 'vacances';

  return presents.length === 1 && presents.length < membresMin && seulPresent === 'libre' ? 'seul_present' : null;
}

// Pourquoi un cycle est sauté selon les règles et le contexte des vacances { seulPresent, cycleSaute } : « vacances »,
// « seul_present » ou null. Rien n'est sauté sans la règle absences.vacances_cycle (« saute »). Le mode vient de
// absences.grand_menage (semaine_entiere par défaut), le minimum de cycle.membres_min.
export function raisonDuCycle(regles, membres, absences, cycle, vacances) {
  if (!vacances?.cycleSaute) return null;

  return raisonCycleSaute(membres, absences, cycle, {
    mode: valeurAu(regles.absences?.grand_menage, cycle.echeance) ?? 'semaine_entiere',
    membresMin: valeurAu(regles.cycle?.membres_min, cycle.echeance) ?? 0,
    seulPresent: vacances.seulPresent
  });
}
