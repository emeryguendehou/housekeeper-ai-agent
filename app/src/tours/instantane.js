// Instantané des règles (E01 story 1.2, AD-3, C2). Seul l'agent Node lit le YAML,
// le valide et écrit l'instantané : les autres lecteurs lisent le dernier instantané
// valide, en JSON.
//
//  - règles valides et nouvelles : une ligne dans rg_snapshots (empreinte unique) et
//    une ligne dans le journal d'audit (domaine rule) ;
//  - règles valides déjà connues : rien n'est écrit ;
//  - règles invalides : le dernier instantané reste en service et l'administratrice
//    reçoit une alerte privée, une par jour et par contenu (la clé d'envoi empêche
//    les doublons après un redémarrage) ;
//  - aucun instantané valide : état sans_regles, aucun calcul, alerte à la même clé.
// Aucun texte d'alerte ne contient de deux-points ; les dates sont en toutes lettres.

import { lectureAvecAncres } from '../foyer.js';
import { lectureAvecAdoptees } from '../reglesAdoptees.js';
import { lireRegles } from './regles.js';
import { jourParis } from './jours.js';

export const ETATS_REGLES = Object.freeze({
  A_JOUR: 'à jour',
  ANCIEN: 'ancien instantané',
  SANS_REGLES: 'sans règles'
});

const FOYER = 1;
const MAX_ERREURS_ALERTE = 3;
const formatLong = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
});

export function dateEnLettres(jour) {
  return formatLong.format(new Date(`${jour}T12:00:00Z`));
}

function sansDeuxPoints(texte) {
  return String(texte).replace(/\s*:\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function dernier(db) {
  return db.prepare(`
    SELECT id, empreinte, regles_json, valide_le FROM rg_snapshots
    WHERE foyer_id = ? ORDER BY valide_le DESC, id DESC LIMIT 1
  `).get(FOYER);
}

function ecrire(db, lecture, maintenant) {
  const existant = db.prepare(
    'SELECT id FROM rg_snapshots WHERE foyer_id = ? AND empreinte = ?'
  ).get(FOYER, lecture.empreinte);
  const avant = dernier(db);

  // Déjà le dernier instantané valide : rien à écrire.
  if (existant && avant?.id === existant.id) return { id: existant.id, nouveau: false };

  // Instants strictement croissants : un retour à une empreinte déjà connue (A, B, puis A)
  // doit redevenir le dernier instantané valide, même à la même milliseconde.
  const dernierInstant = avant ? Date.parse(avant.valide_le) : Number.NEGATIVE_INFINITY;
  const instant = new Date(Math.max(maintenant.getTime(), dernierInstant + 1)).toISOString();

  db.exec('BEGIN IMMEDIATE');

  try {
    let id = existant?.id;

    if (existant) {
      db.prepare('UPDATE rg_snapshots SET valide_le = ? WHERE id = ?').run(instant, id);
    } else {
      id = Number(db.prepare(`
        INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(FOYER, lecture.empreinte, JSON.stringify(lecture.regles), instant, JSON.stringify(lecture.fichiers)).lastInsertRowid);
    }

    if (tableExiste(db, 'hk_audit_log')) {
      db.prepare(`
        INSERT INTO hk_audit_log
          (happened_at, domain, name, before_value, after_value, origin, ref, reason)
        VALUES (?, 'rule', 'règles des tours', ?, ?, 'regles', ?, NULL)
      `).run(
        instant, avant ? avant.empreinte.slice(0, 12) : null,
        lecture.empreinte.slice(0, 12), lecture.empreinte
      );
    }

    db.exec('COMMIT');

    return { id, nouveau: true };
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

export function texteAlerte({ nom, jour, erreurs, avecInstantane }) {
  const lignes = erreurs.slice(0, MAX_ERREURS_ALERTE).map((erreur) => (
    sansDeuxPoints(`${erreur.fichier === 'foyer' ? 'fichier du foyer' : erreur.fichier === 'base' ? 'fichier de base' : erreur.fichier}${erreur.chemin ? ` à ${erreur.chemin}` : ''}, ${erreur.message}`)
  ));
  const suite = avecInstantane
    ? "L'agent continue avec les dernières règles valides."
    : "L'agent n'a encore aucune règle valide, il ne calcule aucun tour.";

  return sansDeuxPoints([
    `Bonjour ${nom}, les règles des tours sont invalides le ${dateEnLettres(jour)}.`,
    suite,
    ...lignes.map((ligne, rang) => `Problème ${rang + 1}, ${ligne}.`),
    erreurs.length > MAX_ERREURS_ALERTE ? `Il y en a ${erreurs.length - MAX_ERREURS_ALERTE} autres.` : ''
  ].filter(Boolean).join(' '));
}

// Lit les règles et tient l'instantané à jour. Retourne
// { etat, regles, empreinte, snapshotId, erreurs, alerte }.
// sortie : le transport durable (sortie.envoyer) ; adminChat et adminNom : à qui écrire.
export async function mettreAJourInstantane({
  db, baseFile, foyerFile, schemaFile, prenoms = [], maintenant = new Date(),
  sortie = null, adminChat = null, adminNom = null, env = process.env
}) {
  // Les règles des fichiers, puis les règles adoptées par le foyer (E05 5.4) et les ancres datées (E06).
  const lecture = lectureAvecAncres(db, lectureAvecAdoptees(
    db, lireRegles({ baseFile, foyerFile, schemaFile, prenoms }), { schemaFile, env }
  ));
  const jour = jourParis(maintenant);

  if (lecture.ok) {
    const ecrit = ecrire(db, lecture, maintenant);

    return {
      etat: ETATS_REGLES.A_JOUR, regles: lecture.regles, empreinte: lecture.empreinte,
      snapshotId: ecrit.id, nouveau: ecrit.nouveau, erreurs: [], alerte: null
    };
  }

  const garde = dernier(db);
  const resultat = {
    etat: garde ? ETATS_REGLES.ANCIEN : ETATS_REGLES.SANS_REGLES,
    regles: garde ? JSON.parse(garde.regles_json) : null,
    empreinte: garde?.empreinte ?? null,
    snapshotId: garde?.id ?? null,
    nouveau: false,
    erreurs: lecture.erreurs,
    alerte: null
  };

  // Fichier de base absent : les règles ne sont pas encore montées dans l'agent
  // (leur montage attend l'accord de l'administratrice), donc aucune alerte.
  if (!sortie || !adminChat || !adminNom || lecture.absent) return resultat;

  const cle = `regles:invalide:${(lecture.empreinteBrute ?? 'absent').slice(0, 16)}:${jour}`;

  try {
    const { etat } = await sortie.envoyer({
      cle,
      chat: adminChat,
      content: { text: texteAlerte({ nom: adminNom, jour, erreurs: lecture.erreurs, avecInstantane: Boolean(garde) }) }
    });

    resultat.alerte = { cle, etat };
  } catch (erreur) {
    resultat.alerte = { cle, etat: 'échec', erreur: erreur.name };
  }

  return resultat;
}

// Dernier instantané valide, sans toucher au YAML (lecteurs des tours).
export function dernierInstantane(db) {
  if (!tableExiste(db, 'rg_snapshots')) return null;

  const ligne = dernier(db);

  return ligne ? { id: ligne.id, empreinte: ligne.empreinte, regles: JSON.parse(ligne.regles_json), valideLe: ligne.valide_le } : null;
}
