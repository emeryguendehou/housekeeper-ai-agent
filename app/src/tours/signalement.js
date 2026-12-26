// Signalement « ce n'était pas à moi » (E01 story 1.3, E01-REQ-29, OKR-1). Un membre dit qu'un
// tour qu'on lui a compté, ou qu'on lui a donné, n'était pas le sien. L'événement est consigné
// avec le cycle en cours, avec ou sans tour. Il ne corrige rien tout seul : la correction reste
// une décision de l'administrateur (outil d'administration), le signalement la rend visible.
//
// INV-14 : l'auteur est le membre identifié par le code. Un nom d'auteur donné par le modèle qui
// diffère est refusé.

import { CLEANING_CODES, sourceRef } from '../completionFlow.js';
import { dateEnLettres } from './instantane.js';
import { CODE_QUOTIDIEN } from './lecture.js';
import { RefusService, consigner, cycleDuJour, tourDeGrandMenage, verifierAuteur } from './service.js';

const SEPT_JOURS = 7;

// Tour quotidien le plus récent de la tâche, dans les sept derniers jours, s'il existe.
function tourRecent(db, tache, jour) {
  return db.prepare(`
    SELECT id FROM tr_tours
    WHERE genre = 'quotidien' AND tache = ? AND etat != 'annulé'
      AND jour <= ? AND jour >= date(?, ?)
    ORDER BY jour DESC, id DESC LIMIT 1
  `).get(tache, jour, jour, `-${SEPT_JOURS} days`)?.id ?? null;
}

// À appeler dans la transaction d'executeWrite, bascule active.
export function signalerPasMonTour(db, {
  memberName, auteurRevendique = null, taskCode = null, obligation = null, note = null, messageKey, stamp
}) {
  const jour = stamp.slice(0, 10);

  try {
    verifierAuteur(memberName, auteurRevendique);
  } catch (erreur) {
    if (erreur instanceof RefusService) return { signaled: false, refusal: erreur.code };

    throw erreur;
  }

  if (taskCode !== null && obligation !== null) return { signaled: false, refusal: 'une_seule_cible' };

  if (taskCode !== null && !CLEANING_CODES.includes(taskCode)) return { signaled: false, refusal: 'unknown_task' };

  if (obligation !== null && !CODE_QUOTIDIEN[obligation]) return { signaled: false, refusal: 'unknown_obligation' };

  const cycle = cycleDuJour(db, jour);
  let tourId = null;
  let taskId = null;

  if (taskCode !== null && cycle) {
    taskId = `cleaning:${cycle.dimanche}:${taskCode}`;

    if (!tourDeGrandMenage(db, taskId)) taskId = null;
  }

  if (obligation !== null) tourId = tourRecent(db, CODE_QUOTIDIEN[obligation], jour);

  const resultat = consigner(db, {
    action: 'signalé',
    acteur: memberName,
    jour,
    taskId,
    tourId,
    motif: note,
    cle: `signale:${sourceRef(messageKey)}`,
    stamp,
    source: 'private'
  });

  return {
    signaled: true,
    avec_tour: taskId !== null || tourId !== null,
    cycle_en_cours: resultat.cycleId !== null,
    deja_enregistre: resultat.doublon,
    message: `C'est noté, le signalement est enregistré pour le ${dateEnLettres(jour)}.`
  };
}
