// Jours de Paris, grille des cycles, échéances, gel et délais de raté
// (E01 story 1.2, AD-14). Fonctions pures : tout se calcule en jours
// calendaires (textes AAAA-MM-JJ à l'heure de Paris), jamais en heures, donc le
// passage à l'heure d'été ou d'hiver ne décale rien. Aucune valeur de règle ici :
// rythme, ancre, délai de gel et fêtes viennent du fichier de règles.

import { finDeMarge, prochainJourParlant } from '../joursSilence.js';
import { derniereEntree, valeurAu } from './valeurs.js';

export const FUSEAU = 'Europe/Paris';

const MOTIF_JOUR = /^\d{4}-\d{2}-\d{2}$/;
const MS_PAR_JOUR = 86_400_000;
const PAR_SEMAINE = 7;
const DERNIER_JOUR_SEMAINE = 6;

const formatParis = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSEAU, year: 'numeric', month: '2-digit', day: '2-digit'
});

// Date réelle (le motif seul laisse passer un 31 février).
export function estJour(texte) {
  if (typeof texte !== 'string' || !MOTIF_JOUR.test(texte)) return false;

  const [annee, mois, jour] = texte.split('-').map(Number);
  const date = new Date(Date.UTC(annee, mois - 1, jour));

  return date.getUTCFullYear() === annee
    && date.getUTCMonth() === mois - 1
    && date.getUTCDate() === jour;
}

function enMs(jour) {
  if (!estJour(jour)) throw new Error(`Jour invalide (AAAA-MM-JJ attendu) : ${jour}`);

  const [annee, mois, j] = jour.split('-').map(Number);

  return Date.UTC(annee, mois - 1, j);
}

// Jour de Paris d'un instant (Date, nombre de millisecondes ou texte ISO).
export function jourParis(instant) {
  const date = instant instanceof Date ? instant : new Date(instant);

  if (Number.isNaN(date.getTime())) throw new Error('Instant invalide.');

  return formatParis.format(date);
}

export function ajouterJours(jour, nombre) {
  return new Date(enMs(jour) + nombre * MS_PAR_JOUR).toISOString().slice(0, 10);
}

// Nombre de jours de a à b (négatif si b précède a).
export function ecartJours(a, b) {
  return Math.round((enMs(b) - enMs(a)) / MS_PAR_JOUR);
}

// 0 dimanche, 1 lundi, ... 6 samedi.
export function jourSemaine(jour) {
  return new Date(enMs(jour)).getUTCDay();
}

export function estDimanche(jour) {
  return jourSemaine(jour) === 0;
}

export function estSamedi(jour) {
  return jourSemaine(jour) === DERNIER_JOUR_SEMAINE;
}

// Dimanche qui ouvre la semaine (dimanche au samedi) du jour.
export function dimancheDe(jour) {
  return ajouterJours(jour, -jourSemaine(jour));
}

// Premier dimanche strictement après le jour.
export function dimancheApres(jour) {
  return ajouterJours(jour, PAR_SEMAINE - jourSemaine(jour));
}

// ============================================================
// Cycles du grand ménage
// ============================================================

// Échéance d'un cycle : le samedi, ou la veille du premier jour de fête compris
// entre le lendemain du dimanche et le samedi (fetes : liste de jours des règles).
export function echeanceDe(regles, dimanche) {
  const samedi = ajouterJours(dimanche, DERNIER_JOUR_SEMAINE);
  const fetes = valeurAu(regles.fetes, samedi) ?? [];
  const premier = [...fetes].filter((jour) => jour > dimanche && jour <= samedi).sort()[0];

  if (premier === undefined) return samedi;

  const veille = ajouterJours(premier, -1);

  return veille > dimanche ? veille : dimanche;
}

// Description d'un cycle d'après les règles. rythme : jours jusqu'au cycle suivant ;
// gel : jour où la répartition se fige.
export function descriptionCycle(regles, dimanche) {
  if (!estDimanche(dimanche)) throw new Error(`${dimanche} n'est pas un dimanche.`);

  const echeance = echeanceDe(regles, dimanche);
  // Le rythme d'un cycle est celui en vigueur à son dimanche : après une nouvelle
  // valeur datée, le cycle déjà prévu garde sa date et l'espacement change ensuite.
  const rythme = valeurAu(regles.cycle.rythme, dimanche);
  const delaiGel = valeurAu(regles.cycle.delai_gel, echeance);

  if (rythme === undefined || delaiGel === undefined) {
    throw new Error(`Aucune règle de rythme ou de gel pour le cycle du ${dimanche}.`);
  }

  return {
    dimanche,
    samedi: ajouterJours(dimanche, DERNIER_JOUR_SEMAINE),
    echeance,
    rythme,
    delaiGel,
    gel: ajouterJours(dimanche, -delaiGel),
    suivant: ajouterJours(dimanche, rythme)
  };
}

// Le cycle de l'ancre (le dernier grand ménage réel, avant le premier cycle calculé).
export function cycleAncre(regles) {
  const ancre = derniereEntree(regles.cycle.ancre)?.valeur;

  if (ancre === undefined) throw new Error('Aucune ancre de cycle dans les règles.');

  return descriptionCycle(regles, ancre);
}

// Les `nombre` cycles qui suivent `depuis` (une description de cycle).
export function cyclesApres(regles, depuis, nombre) {
  const cycles = [];
  let courant = depuis;

  for (let i = 0; i < nombre; i += 1) {
    courant = descriptionCycle(regles, courant.suivant);
    cycles.push(courant);
  }

  return cycles;
}

// Grille depuis l'ancre : les `nombre` premiers cycles qui suivent l'ancre.
export function grille(regles, nombre) {
  return cyclesApres(regles, cycleAncre(regles), nombre);
}

// Tous les cycles depuis l'ancre (comprise) jusqu'au premier qui commence après le jour.
export function cyclesJusqua(regles, jour) {
  const cycles = [cycleAncre(regles)];

  while (cycles[cycles.length - 1].dimanche <= jour) {
    cycles.push(descriptionCycle(regles, cycles[cycles.length - 1].suivant));
  }

  return cycles;
}

// ============================================================
// Gel, ratés
// ============================================================

// Un cycle est figé s'il est importé ou si son jour de gel est atteint.
export function estFige(cycle, le) {
  return cycle.importe === true || le >= cycle.gel;
}

// Jour d'une relance : premier dimanche strictement après l'échéance effective.
export function dimancheDeRelance(echeance) {
  return dimancheApres(echeance);
}

// Premier jour où un tour du grand ménage non fait est compté raté : le lendemain
// de la fin du dimanche de relance (le jour compte, jamais l'heure de la relance).
export function premierJourRate(echeance) {
  return ajouterJours(dimancheDeRelance(echeance), 1);
}

// Aspirateur : un tour prévu un jour donné laisse `marge` jours de plus ; il est
// compté raté le lendemain de la fin de la marge. `silence` : jours de silence des fêtes
// (joursSilence.js). La marge saute ces jours, et le tour n'est jamais compté raté un jour de
// silence : il l'est le premier jour parlant qui suit la fin de la marge. Sans silence, la marge
// est calendaire, comme avant.
export function premierJourRateAspirateur(jourPrevu, marge, silence = []) {
  if (!silence.length) return ajouterJours(jourPrevu, marge + 1);

  return prochainJourParlant(silence, ajouterJours(finDeMarge(silence, jourPrevu, marge), 1));
}
