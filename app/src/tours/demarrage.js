// Démarrage des règles des tours dans l'agent (E01 story 1.2). Lit les règles au
// démarrage puis toutes les cinq minutes, tient l'instantané à jour et prévient
// l'administratrice en privé si un fichier est invalide. Avant la bascule des tours (story 1.3) il ne
// crée aucun tour et ne change aucun comportement existant ; après, il tient la lecture des tours
// d'accord avec la ligne de bascule et lance l'entretien (entretien.js). Sans les fichiers de règles
// montés, il ne se passe rien.
//
// Chemins : HOUSEKEEPER_REGLES_DIR (par défaut /app/regles, contient base.yaml et
// schema/regles-v1.schema.json) et HOUSEKEEPER_REGLES_FOYER (par défaut
// /app/config/regles-foyer.yaml).

import { join } from 'node:path';

import { parisTimestamp } from '../completionFlow.js';
import { prenomsDesMembres } from './donnees.js';
import { entretenir } from './entretien.js';
import { mettreAJourInstantane } from './instantane.js';
import { basculeActive, debrancher } from './lecture.js';

export const INTERVALLE_MS = 5 * 60 * 1000;
const MOTIF_JID_TELEPHONE = /^\d{8,15}@s\.whatsapp\.net$/;

export function cheminsRegles(env = process.env) {
  const dossier = env.HOUSEKEEPER_REGLES_DIR || '/app/regles';

  return {
    baseFile: join(dossier, 'base.yaml'),
    schemaFile: join(dossier, 'schema', 'regles-v1.schema.json'),
    foyerFile: env.HOUSEKEEPER_REGLES_FOYER || '/app/config/regles-foyer.yaml'
  };
}

// Chat privé de l'administratrice : le numéro vient de la table members, il n'est
// jamais affiché ni journalisé. Retourne null s'il n'est pas un numéro valide.
export function chatAdministratrice(db, nom) {
  const ligne = db.prepare('SELECT whatsapp_id FROM members WHERE name = ?').get(nom);

  return MOTIF_JID_TELEPHONE.test(ligne?.whatsapp_id ?? '') ? ligne.whatsapp_id : null;
}

// Une lecture : ne lève jamais. Retourne le résultat de mettreAJourInstantane, ou
// { etat: 'erreur' } si la lecture elle-même a échoué.
export async function lireEtMettreAJour({ db, sortie, clock, env, adminNom }) {
  try {
    return await mettreAJourInstantane({
      db,
      ...cheminsRegles(env),
      prenoms: prenomsDesMembres(db),
      maintenant: clock(),
      sortie,
      adminChat: adminNom ? chatAdministratrice(db, adminNom) : null,
      adminNom
    });
  } catch (erreur) {
    console.warn(`⚠️ Lecture des règles des tours impossible (${erreur.name}).`);

    return { etat: 'erreur', erreurs: [] };
  }
}

// Met la connexion de l'agent d'accord avec la ligne de bascule (E01 story 1.3) : bascule active,
// les vues de lecture des tours sont rebranchées ; bascule absente ou désactivée (retour arrière),
// elles sont retirées. Ne lève jamais : un échec n'arrête ni les règles ni l'agent.
export function synchroniserLecture(db) {
  try {
    if (!basculeActive(db)) debrancher(db);
  } catch (erreur) {
    console.warn(`⚠️ Lecture des tours non synchronisée (${erreur.name}).`);
  }
}

// Entretien des tours après la bascule (E01 story 1.3) : ratés, tours d'avance, gel, écart mensuel.
// Sans bascule active, ou sans règles valides déjà lues, il ne fait rien. Ne lève jamais.
export function entretenirTours({ db, regles, clock }) {
  try {
    if (!regles) return null;

    const maintenant = parisTimestamp(clock());
    const resume = entretenir(db, { regles, jour: maintenant.slice(0, 10), maintenant });

    if (resume.erreurs.length) {
      console.warn(`⚠️ Entretien des tours, ${resume.erreurs.length} étape(s) en erreur (${resume.erreurs[0].etape}).`);
    }

    return resume;
  } catch (erreur) {
    console.warn(`⚠️ Entretien des tours impossible (${erreur.name}).`);

    return null;
  }
}

// Lecture au démarrage puis toutes les cinq minutes. Retourne { premiere, derniere, arreter }.
export function demarrerRegles({
  db, sortie, clock = () => new Date(), env = process.env, adminNom = null,
  intervalle = INTERVALLE_MS
}) {
  let derniere = null;
  let arrete = false;
  let minuterie = null;

  // Une seule minuterie à la fois, rearmée après chaque lecture : deux lectures ne
  // se chevauchent jamais, et aucune minuterie ne s'ajoute au fil des reconnexions.
  const tour = async () => {
    const avant = derniere?.etat ?? null;

    synchroniserLecture(db);

    derniere = await lireEtMettreAJour({ db, sortie, clock, env, adminNom });

    entretenirTours({ db, regles: derniere.regles ?? null, clock });

    if (derniere.etat !== 'à jour') {
      if (derniere.etat !== avant) console.warn(`⚠️ Règles des tours, état ${derniere.etat}.`);
    } else if (derniere.nouveau) {
      console.log('📏 Nouvelles règles des tours valides enregistrées.');
    }

    if (!arrete) {
      minuterie = setTimeout(tour, intervalle);
      minuterie.unref?.();
    }
  };

  return {
    premiere: tour(),
    derniere: () => derniere,
    arreter: () => {
      arrete = true;
      clearTimeout(minuterie);
    }
  };
}
