// Jours de silence des fêtes (E02 story 2.2, S1). Les jours de fête font taire les messages
// spontanés de l'agent ; les réponses aux messages reçus, les ✅ et les boutons ne sont pas touchés.
//
// Le silence s'applique seulement si DEUX conditions sont réunies :
//  1. la fonction « silence_fetes » est allumée (ancien nom d'interrupteur messages.silence_fetes) ;
//     aucune ligne en base veut dire éteinte ;
//  2. le dernier instantané valide des règles (rg_snapshots, du plus récent au plus ancien, comme
//     tours/instantane.js) contient la liste messages.silence, valeur datée selon tours/valeurs.js.
// Sinon rien ne change : table, ligne ou clé absente, liste illisible, aucun silence.
//
// Ce n'est pas la liste « fetes » : elle avance les échéances du grand ménage, celle-ci fait seulement
// taire les messages spontanés (l'échéance du 31/12 ne bouge pas).
//
// Les fonctions pures prennent la liste des jours de silence en premier argument (jours AAAA-MM-JJ de
// Paris, texte comparable tel quel). Elles n'importent rien des tours (tours/jours.js importe ce
// module) et leur jumeau Python est engine/jours_silence.py, vérifié par
// tests/fixtures/jours_silence_cases.json.

import { interrupteurs } from './fonctions.js';
import { fetesAnnuelles, reglesEnService } from './reglesFoyer.js';
import { valeurAu } from './tours/valeurs.js';

export const FONCTION_SILENCE = 'silence_fetes';
export const INTERRUPTEUR_SILENCE = 'messages.silence_fetes';
export const MOTIF_SILENCE = 'jour_de_fete';

const FOYER = 1;
const MOTIF_JOUR = /^\d{4}-\d{2}-\d{2}$/;
const MS_PAR_JOUR = 86_400_000;
// Garde-fou des boucles : une liste de silence est courte, jamais plus d'une année de jours.
const GARDE = 400;

// Date réelle (le motif seul laisse passer un 31 février).
function jourReel(texte) {
  if (typeof texte !== 'string' || !MOTIF_JOUR.test(texte)) return false;

  const [annee, mois, jour] = texte.split('-').map(Number);
  const date = new Date(Date.UTC(annee, mois - 1, jour));

  return date.getUTCFullYear() === annee
    && date.getUTCMonth() === mois - 1
    && date.getUTCDate() === jour;
}

function plusJours(jour, nombre) {
  const [annee, mois, j] = jour.split('-').map(Number);

  return new Date(Date.UTC(annee, mois - 1, j) + nombre * MS_PAR_JOUR).toISOString().slice(0, 10);
}

// ============================================================
// Fonctions pures
// ============================================================

// Liste de jours propre : dates réelles seulement, sans doublon, du plus ancien au plus récent.
// Autre chose qu'une liste : aucun silence.
export function normaliserSilence(liste) {
  if (!Array.isArray(liste)) return [];

  return [...new Set(liste.filter(jourReel))].sort();
}

// Jours de silence d'un instantané de règles, valeur en vigueur au jour donné (règle datée).
// Clé absente : aucun silence.
export function silenceDesRegles(regles, jour) {
  return normaliserSilence(valeurAu(regles?.messages?.silence, jour));
}

export function estSilencieux(silence, jour) {
  return Array.isArray(silence) && silence.includes(jour);
}

// Premier jour parlant à partir du jour (le jour lui-même s'il parle).
export function prochainJourParlant(silence, jour) {
  let courant = jour;

  for (let essai = 0; essai < GARDE && estSilencieux(silence, courant); essai += 1) {
    courant = plusJours(courant, 1);
  }

  return courant;
}

// Dernier jour parlant au plus égal au jour et strictement après la borne ; null s'il n'y en a pas.
export function dernierJourParlant(silence, jour, borne) {
  let courant = jour;

  for (let essai = 0; essai < GARDE && courant > borne; essai += 1) {
    if (!estSilencieux(silence, courant)) return courant;

    courant = plusJours(courant, -1);
  }

  return null;
}

// Dernier jour d'une marge de `marge` jours commençant après le jour : la marge saute les jours de
// silence (un jour de silence n'est pas compté), donc elle finit toujours un jour parlant. Marge
// nulle : le jour lui-même, ou le jour parlant suivant s'il est en silence.
export function finDeMarge(silence, jour, marge) {
  let fin = jour;
  let comptes = 0;

  for (let essai = 0; essai < GARDE && comptes < marge; essai += 1) {
    fin = plusJours(fin, 1);

    if (!estSilencieux(silence, fin)) comptes += 1;
  }

  return prochainJourParlant(silence, fin);
}

// ============================================================
// Lecture (base de données)
// ============================================================

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// Première condition : la fonction est allumée. Ne lève jamais.
export function silenceAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_SILENCE] === true;
  } catch {
    return false;
  }
}

// Jours de silence en vigueur au jour donné : [] sauf si les deux conditions sont réunies.
// Ne lève jamais.
export function lireSilence(db, jour) {
  try {
    if (!silenceAllume(db)) return [];
    if (!tableExiste(db, 'rg_snapshots')) return [];

    const ligne = db.prepare(`
      SELECT regles_json FROM rg_snapshots
      WHERE foyer_id = ? ORDER BY valide_le DESC, id DESC LIMIT 1
    `).get(FOYER);

    if (!ligne) return [];

    const jours = silenceDesRegles(JSON.parse(ligne.regles_json), jour);
    // Fêtes répétées chaque année (fonction regles_source_unique), comme engine/jours_silence.py.
    const regles = reglesEnService(db);
    const annuelles = regles ? fetesAnnuelles(regles, jour) : [];

    return annuelles.length ? normaliserSilence([...jours, ...annuelles]) : jours;
  } catch {
    return [];
  }
}

export function jourDeSilence(db, jour) {
  return estSilencieux(lireSilence(db, jour), jour);
}

// Règles prêtes pour les calculs : sans la fonction allumée, la liste de silence est retirée (copie
// superficielle, l'instantané n'est pas modifié), donc les calculs ne la voient pas.
export function reglesSelonSilence(db, regles) {
  if (!regles?.messages?.silence || silenceAllume(db)) return regles;

  const { messages, ...reste } = regles;

  return reste;
}
