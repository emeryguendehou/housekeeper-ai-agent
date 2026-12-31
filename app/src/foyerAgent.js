// E06 6.4 et 6.5 : le passage de l'accueil, des arrivées et des départs dans l'agent en marche (branché par index.js).
//
// Fonctions accueil_foyer et arrivees_departs éteintes : un passage lit les interrupteurs et s'arrête là ; le groupe
// n'est pas lu, rien n'est écrit ni envoyé. Seules les réponses de l'administratrice à une question de ce module sont
// retirées du fil des messages ; tous les autres vont à l'agent comme avant.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { accueilOuvert, avancerAccueil, repondreDebut } from './accueilFoyer.js';
import { FOYER_PREFIX, extractButtonTap } from './doneButtons.js';
import { idAdministratrice } from './foyer.js';
import { envoyerMessages, messageConnu, sortieDuFoyer } from './foyerMessages.js';
import {
  REPONSE_ARRIVEE, comparerAuGroupe, confirmerArrivee, corrigerArrivee, mouvementsOuverts, repondreArrivee,
  repondreMouvement
} from './mouvementsMembres.js';

export const INTERVALLE_GROUPE_MS = 10 * 60 * 1000;

const sansAppareil = (jid) => String(jid ?? '').replace(/:\d+@/, '@');

// Le message vient-il de l'administratrice, dans sa conversation privée ?
export function deLAdministratrice(db, key) {
  const chat = String(key?.remoteJid ?? '');

  if (!chat || key.fromMe || chat.endsWith('@g.us') || chat.endsWith('@broadcast')) return null;

  const adminId = idAdministratrice(db);

  if (adminId === null) return null;

  const identite = db.prepare(`
    SELECT m.whatsapp_id, h.lid_jid FROM members m LEFT JOIN hk_member_identity h ON h.member_id = m.id WHERE m.id = ?
  `).get(adminId);
  const emetteurs = [key.remoteJid, key.remoteJidAlt, key.senderPn].filter(Boolean).map(sansAppareil);

  return emetteurs.some((jid) => jid === identite?.whatsapp_id || jid === identite?.lid_jid) ? adminId : null;
}

export function createFoyer({
  dbFile, sendMessage, isConnected, readParticipants, groupId, botJids = () => [], clock = () => new Date()
}) {
  let db = null;
  let sortie = null;
  let enCours = null;
  let aRefaire = false;
  let dernierGroupe = 0;

  function ouvrir() {
    if (db) return db;
    if (!existsSync(dbFile)) return null;

    db = new DatabaseSync(dbFile);
    db.exec('PRAGMA busy_timeout = 5000');
    sortie = sortieDuFoyer(db, { sendMessage, isConnected, clock });

    return db;
  }

  async function derouler() {
    try {
      do {
        aRefaire = false;

        if (!ouvrir()) return;

        const now = clock();

        if (mouvementsOuverts(db) && isConnected() && now.getTime() - dernierGroupe >= INTERVALLE_GROUPE_MS) {
          const agent = botJids().filter(Boolean);
          // Sans l'identité de l'agent, rien n'est comparé : son propre numéro passerait pour une arrivée.
          const participants = agent.length ? await readParticipants() : null;

          if (participants) {
            dernierGroupe = now.getTime();
            comparerAuGroupe(db, { participants, botJids: agent, now });
          }
        }

        if (accueilOuvert(db)) avancerAccueil(db, { now });
        if (isConnected()) await envoyerMessages(db, { sortie, now });
      } while (aRefaire);
    } catch (erreur) {
      console.warn(`⚠️ Foyer : passage impossible (${erreur.name}).`);
    }
  }

  // Un passage : groupe (au plus toutes les dix minutes, ou demandé), accueil, envois. Ne lève jamais. Un seul à la
  // fois : une demande pendant un passage le fait recommencer et attend sa fin.
  function passage({ groupe = false } = {}) {
    if (groupe) dernierGroupe = 0;

    if (enCours) {
      aRefaire = true;
      return enCours;
    }

    enCours = derouler().finally(() => { enCours = null; });

    return enCours;
  }

  // Vrai si le message est une réponse à une question de l'accueil ou d'un mouvement : il ne va pas plus loin.
  function intercepter(message, texte = null) {
    let bouton = false;

    try {
      const tap = texte ? null : extractButtonTap(message?.message);

      bouton = Boolean(tap?.id.startsWith(FOYER_PREFIX));

      // Un message ordinaire : la base n'est même pas ouverte.
      if (!bouton && !(texte && REPONSE_ARRIVEE.test(texte))) return false;
      if (!ouvrir()) return bouton;
      if (!bouton && !mouvementsOuverts(db)) return false;

      const adminId = deLAdministratrice(db, message.key);

      // Un bouton du foyer n'est jamais transmis : d'une autre personne, il est ignoré.
      if (adminId === null) return bouton;

      const cle = `reponse:${message.key.id}`;

      if (messageConnu(db, cle)) return true;

      if (bouton) {
        const [, , sujet, reponse, ...reste] = tap.id.split(':');
        const args = { oui: reponse === 'oui', cle, adminId, now: clock() };

        if (sujet === 'debut') {
          if (accueilOuvert(db)) repondreDebut(db, args);
        } else if (mouvementsOuverts(db)) {
          if (reponse === 'ajouter') confirmerArrivee(db, { ...args, id: Number(sujet), prenom: reste.join(':') });
          else if (reponse === 'corriger') corrigerArrivee(db, args);
          else repondreMouvement(db, { ...args, id: Number(sujet) });
        }
      } else if (repondreArrivee(db, { texte, cle, adminId, now: clock() }) === null) {
        return false;
      }

      passage();

      return true;
    } catch (erreur) {
      console.warn(`⚠️ Foyer : réponse non traitée (${erreur.name}).`);
      // Un bouton du foyer ne va jamais à l'agent, même en échec : la question reste ouverte, rien n'a été écrit.
      return bouton;
    }
  }

  return {
    passage,
    intercepter,
    // Changement des participants du groupe autorisé.
    groupeChange(evenement) {
      if (evenement?.id === groupId) passage({ groupe: true });
    },
    fermer() {
      db?.close();
      db = null;
    }
  };
}
