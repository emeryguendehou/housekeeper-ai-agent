// Budget des messages privés spontanés d'une personne. Lecture seule.
//
// Règle : 7 jours glissants (le jour et les 6 précédents), cible 4, plafond 6 ; tout message privé
// spontané compte, sauf les accords et les remplacements ; un premier avis de tour part même au plafond.
//
// Même façon de compter que scripts/hk_messages_semaine.py : les lignes de nm_delivery et d'ob_delivery qui partagent
// un message_id forment UN message ; les réponses (wa_sortie) et le groupe ne comptent pas. Deux différences voulues :
// ici un envoi ambigu ou réservé compte aussi (la personne l'a peut-être reçu), et les accords et remplacements sont
// exclus. statuts et horsBudget permettent de retrouver le compte du relevé sur la même copie.
//
// Ce module ne bloque rien : aucun transport ne l'appelle.

import { etapeDe, OBLIGATION_ASPIRATEUR } from '../aspirateurJourMeme.js';
import { CIBLE_SEMAINE, PLAFOND_SEMAINE, problemeBudget } from './gardeFous.js';

export const JOURS_BUDGET = 7;
export const STATUTS_BUDGET = Object.freeze(['sent', 'ambiguous', 'reserved']);
export const KINDS_HORS_BUDGET = Object.freeze([
  'agreement_request', 'agreement_result',
  'replacement_request', 'replacement_group', 'replacement_result', 'replacement_closed'
]);

function tablePresente(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

export function debutDeFenetre(jour, jours = JOURS_BUDGET) {
  const date = new Date(`${jour}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() - (jours - 1));

  return date.toISOString().slice(0, 10);
}

// Messages privés partis à un membre entre deux jours compris : [{ message, jour, kinds }].
export function messagesPrives(db, memberId, {
  depuis, jusqua, statuts = STATUTS_BUDGET, horsBudget = KINDS_HORS_BUDGET
}) {
  const messages = new Map();
  const marques = statuts.map(() => '?').join(', ');

  for (const table of ['nm_delivery', 'ob_delivery']) {
    if (!tablePresente(db, table)) continue;

    const lignes = db.prepare(`
      SELECT delivery_key, kind, message_id, delivery_day FROM ${table}
      WHERE audience = 'member' AND member_id = ? AND delivery_day >= ? AND delivery_day <= ?
        AND status IN (${marques})
    `).all(memberId, depuis, jusqua, ...statuts);

    for (const ligne of lignes) {
      if (horsBudget.includes(ligne.kind)) continue;

      const cle = ligne.message_id ?? `${table}|${ligne.delivery_key}`;
      const message = messages.get(cle) ?? { message: cle, jour: ligne.delivery_day, kinds: [] };

      message.kinds.push(ligne.kind);

      if (ligne.delivery_day < message.jour) message.jour = ligne.delivery_day;

      messages.set(cle, message);
    }
  }

  return [...messages.values()];
}

// Compte sur la fenêtre de 7 jours qui finit le jour donné.
export function compterBudget(db, memberId, jour, options = {}) {
  const depuis = debutDeFenetre(jour);
  const compte = messagesPrives(db, memberId, { ...options, depuis, jusqua: jour }).length;

  return {
    compte,
    cible: CIBLE_SEMAINE,
    plafond: PLAFOND_SEMAINE,
    reste: Math.max(0, PLAFOND_SEMAINE - compte),
    au_dessus_de_la_cible: compte >= CIBLE_SEMAINE,
    depuis,
    jusqua: jour
  };
}

// Premier avis d'un tour : répartition du grand ménage, veille des volets, rappel des textiles, premier rappel de
// l'aspirateur d'entretien. Ni relance, ni rappel du dernier jour, ni rappel de tâche déjà annoncée.
export function estPremierAvis(table, ligne) {
  if (table === 'nm_delivery') return ligne.kind === 'cleaning_assignment';

  if (ligne.kind === 'calendar_reminder') return true;

  if (ligne.kind !== 'turn_nudge') return false;

  return ligne.obligation !== OBLIGATION_ASPIRATEUR || etapeDe(ligne.state_ref) !== 'final';
}

// { autorise, motif, compte, ... } pour un message de plus à ce membre ce jour.
export function budgetPour(db, memberId, jour, { premierAvis = false, ...options } = {}) {
  const budget = compterBudget(db, memberId, jour, options);
  const motif = problemeBudget({ compte: budget.compte, premierAvis });

  return { autorise: motif === null, motif, ...budget };
}
