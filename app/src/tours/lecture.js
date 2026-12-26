// Lecture des tours après la bascule (E01 story 1.3, AD-13, E01-REQ-21).
//
// Un seul interrupteur, la ligne de tr_bascule. Sans cette ligne (ou avec
// active = 0), rien ne change : les anciens lecteurs lisent les anciennes tables.
// Avec elle, chaque connexion crée des vues TEMPORAIRES qui portent le nom des
// anciennes tables de tours (tm_tasks, tm_events, ob_events, ob_event_voids,
// ob_calendar_overrides, hk_completion_reversals, tg_cycle_overrides) et en gardent
// les colonnes, mais lisent tr_cycles, tr_tours et tr_evenements. Le même fichier
// SQL est chargé par le planificateur Python (engine/tours_lecture.py) : les deux
// processus voient les mêmes lignes, donc les mêmes state_ref.
//
// Les anciennes tables ne sont jamais modifiées. Une vue ne peut pas être écrite :
// une écriture oubliée dans une ancienne table échoue au lieu de diverger.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FOYER = 1;

// Les identifiants d'événements d'obligations des vues sont décalés de ce nombre
// pour ne jamais rencontrer ceux des besoins (« poubelle pleine »), qui restent
// dans la vraie table ob_events.
export const DECALAGE_OB = 1_000_000;

// Ancien nom d'une obligation, nouveau code de tâche du quotidien (colle du lot 6).
export const CODE_QUOTIDIEN = Object.freeze({
  shutters: 'volets',
  bins: 'poubelles',
  dishwasher: 'lave_vaisselle',
  vacuum_regular: 'aspirateur',
  laundry: 'textiles'
});

export const ANCIEN_NOM = Object.freeze(
  Object.fromEntries(Object.entries(CODE_QUOTIDIEN).map(([ancien, nouveau]) => [nouveau, ancien]))
);


export function fichierLecture(env = process.env) {
  return env.HOUSEKEEPER_TOURS_LECTURE || join('/app/config', 'tours_lecture.sql');
}

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// { actif, jour, faiteLe } : actif vaut false sans la table ou sans ligne active.
export function etatBascule(db) {
  if (!tableExiste(db, 'tr_bascule')) return { actif: false, jour: null, faiteLe: null };

  const ligne = db.prepare('SELECT jour, faite_le, active FROM tr_bascule WHERE foyer_id = ?').get(FOYER);

  if (!ligne) return { actif: false, jour: null, faiteLe: null };

  return { actif: ligne.active === 1, jour: ligne.jour, faiteLe: ligne.faite_le };
}

export function instructionsLecture(texte) {
  return texte
    .split(/^-- fin$/m)
    .map((bloc) => bloc.trim())
    .filter(Boolean);
}

function vuesPresentes(db) {
  return db.prepare("SELECT 1 FROM sqlite_temp_master WHERE type = 'view' AND name = 'tm_tasks'").get() !== undefined;
}

// Crée, sur cette connexion, les vues de lecture. Sans effet (et retourne false)
// quand la bascule n'est pas active. Peut être rappelée : les vues déjà là restent.
export function rebrancher(db, fichier = fichierLecture()) {
  if (!etatBascule(db).actif) return false;

  if (vuesPresentes(db)) return true;

  for (const instruction of instructionsLecture(readFileSync(fichier, 'utf8'))) db.exec(instruction);

  return true;
}

// Retire les vues de cette connexion (retour arrière dans un même processus, tests).
export function debrancher(db) {
  for (const nom of ['tm_tasks', 'tm_events', 'ob_events', 'ob_event_voids', 'ob_calendar_overrides',
    'hk_completion_reversals', 'tg_cycle_overrides']) {
    db.exec(`DROP VIEW IF EXISTS temp.${nom}`);
  }
}

// Après la bascule, les lecteurs désignent le titulaire que le moteur a écrit dans tr_tours (aspirateur
// d'entretien, textiles) au lieu de le recalculer avec l'ancienne logique : { vacuum_regular: [...],
// laundry: [...] }, chaque tour { jour, titulaire, etat, origine } par jour croissant (hors annulés, hors
// déclarations hors plan). null quand la bascule n'est pas active (les anciens lecteurs gardent leur
// calcul). Un tableau vide laisse aussi l'ancien calcul (le moteur n'a encore rien écrit).
export function toursDuMoteur(db, fichier = fichierLecture()) {
  if (!basculeActive(db, fichier)) return null;

  const lignes = db.prepare(`
    SELECT t.tache, t.jour, t.etat, t.origine, m.name AS titulaire
    FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.foyer_id = ? AND t.genre = 'quotidien' AND t.tache IN ('aspirateur', 'textiles')
      AND t.origine IN ('moteur', 'import') AND t.etat != 'annulé'
    ORDER BY t.jour, t.id
  `).all(FOYER);
  const moteur = { vacuum_regular: [], laundry: [] };

  for (const ligne of lignes) {
    moteur[ANCIEN_NOM[ligne.tache]].push({
      jour: ligne.jour, titulaire: ligne.titulaire, etat: ligne.etat, origine: ligne.origine
    });
  }

  return moteur;
}

// Vrai si la bascule est active. Rebranche la connexion au passage : un lecteur
// qui appelle cette fonction lit l'état du nouveau moteur, ou celui de l'ancien.
export function basculeActive(db, fichier = fichierLecture()) {
  const { actif } = etatBascule(db);

  if (!actif) return false;

  if (!vuesPresentes(db)) rebrancher(db, fichier);

  return true;
}

