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

import { absencesGrandMenageActives } from '../absencesFonction.js';
import { jourEnLettres } from '../absencesOutils.js';
import { parisTimestamp } from '../completionFlow.js';
import { poserLesQuestions } from '../planningQuestions.js';
import { brancherSourceUnique } from '../reglesFoyer.js';
import { avancerRemplacements } from '../remplacements.js';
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
      adminNom,
      env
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

// Recherche d'un remplaçant (E04 T3) : fait avancer les demandes en cours, juste après l'entretien (un tour devenu raté
// ou fait entre-temps annule sa demande). Fonction « remplacants » éteinte, ou sans règles lues : ne fait rien.
// Ne lève jamais.
export function avancerLesRemplacements({ db, regles, clock }) {
  try {
    if (!regles) return null;

    const resume = avancerRemplacements(db, { regles, maintenant: parisTimestamp(clock()) });

    if (resume.erreurs.length) {
      console.warn(`⚠️ Recherche de remplaçant, ${resume.erreurs.length} demande(s) en erreur.`);
    }

    return resume;
  } catch (erreur) {
    console.warn(`⚠️ Recherche de remplaçant impossible (${erreur.name}).`);

    return null;
  }
}

// Planning appris (E11 story 11.3) : après l'entretien, l'agent peut demander à quelqu'un ses jours habituels
// d'indisponibilité. Fonction « planning_questions » éteinte, ou sans règles lues : n'écrit rien. Ne lève jamais.
export function poserLesQuestionsDePlanning({ db, regles, clock }) {
  try {
    return regles ? poserLesQuestions(db, { regles, stamp: parisTimestamp(clock()) }) : null;
  } catch (erreur) {
    console.warn(`⚠️ Question de planning impossible (${erreur.name}).`);

    return null;
  }
}

// Motifs dits à l'administratrice quand un grand ménage ne peut pas être réparti (E04 T2). Aucun deux-points.
const MOTIFS_ALERTE_GEL = {
  'trop peu de membres présents': 'il y a trop peu de membres présents',
  'trop de membres présents': 'il y a trop de membres présents',
  'aucune répartition possible': 'aucune répartition n\'est possible'
};

function sansAccents(texte) {
  return String(texte).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '');
}

// Alerte de l'administratrice quand le gel d'un cycle du grand ménage échoue (E04 T2, fonction
// « absences_grand_menage » allumée seulement : éteinte, rien ne part, comme avant). Un seul message par cycle et par
// raison : la clé d'envoi (alerte-gel:<dimanche>:<raison>) empêche tout doublon, même après un redémarrage.
// Même mécanisme que l'alerte des règles invalides. Ne lève jamais. Retourne [{ cle, etat }].
export async function envoyerAlertesGel({ db, sortie, adminNom, resume, jour }) {
  const envoyees = [];

  try {
    if (!resume?.alertes?.length || !sortie || !adminNom || !absencesGrandMenageActives(db)) return envoyees;

    const chat = chatAdministratrice(db, adminNom);

    if (!chat) return envoyees;

    for (const alerte of resume.alertes) {
      const cle = `alerte-gel:${alerte.dimanche}:${sansAccents(alerte.raison)}`;
      const motif = MOTIFS_ALERTE_GEL[alerte.raison] ?? 'la répartition est impossible';
      const text = `Bonjour ${adminNom}, le grand ménage du ${jourEnLettres(alerte.dimanche, jour)} n'a pas pu être réparti, ` +
        `${motif}. Rien n'a été annoncé.`;

      try {
        const { etat } = await sortie.envoyer({ cle, chat, content: { text } });

        envoyees.push({ cle, etat });
      } catch (erreur) {
        envoyees.push({ cle, etat: 'échec', erreur: erreur.name });
      }
    }
  } catch (erreur) {
    console.warn(`⚠️ Alerte du gel impossible (${erreur.name}).`);
  }

  return envoyees;
}

// Lecture au démarrage puis toutes les cinq minutes. Retourne { premiere, derniere, arreter }.
export function demarrerRegles({
  db, sortie, clock = () => new Date(), env = process.env, adminNom = null,
  intervalle = INTERVALLE_MS
}) {
  // Règles écrites une seule fois (E05 story 5.2) : les lecteurs sans base lisent celle de l'agent.
  brancherSourceUnique(db);

  let derniere = null;
  let arrete = false;
  let minuterie = null;

  // Une seule minuterie à la fois, rearmée après chaque lecture : deux lectures ne
  // se chevauchent jamais, et aucune minuterie ne s'ajoute au fil des reconnexions.
  const tour = async () => {
    const avant = derniere?.etat ?? null;

    synchroniserLecture(db);

    derniere = await lireEtMettreAJour({ db, sortie, clock, env, adminNom });

    const resume = entretenirTours({ db, regles: derniere.regles ?? null, clock });

    avancerLesRemplacements({ db, regles: derniere.regles ?? null, clock });
    poserLesQuestionsDePlanning({ db, regles: derniere.regles ?? null, clock });

    await envoyerAlertesGel({
      db, sortie, adminNom, resume, jour: parisTimestamp(clock()).slice(0, 10)
    });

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
