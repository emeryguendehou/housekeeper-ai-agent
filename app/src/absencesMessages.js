// Messages refaits quand un tour de volets ou de textiles change de main à cause d'une absence (E04 T1).
//
// Le moteur Python prépare les messages du jour à 9 h 45. Une absence déclarée, modifiée ou annulée après
// cette heure change le titulaire d'un tour, mais le message déjà préparé vise encore l'ancien titulaire :
// le transport l'écarte à l'envoi (titulaire changé) et le remplaçant n'est pas prévenu. Comme pour les
// échanges (shuttersReconcile.js), les messages du jour sont donc refaits tout de suite :
//  - volets : la veille du lendemain et, le dimanche, la répartition de la semaine (reconcileShutters) ;
//  - textiles : le rappel du samedi (reconcileTextiles, jumeau de la partie « textiles » de
//    engine/obligations_prepare.py).
// L'aspirateur d'entretien n'est pas refait ici : son rappel est calculé par le moteur à la préparation suivante.
//
// À appeler DANS une transaction de l'appelant (outil privé, entretien) : n'en ouvre jamais, chaque partie est
// protégée par un point de sauvegarde, une erreur de calcul annule seulement cette partie et n'empêche jamais
// la réattribution des tours. Ne fait rien si le message ou la fonction « obligations.prepare » est éteint,
// ni un jour de fête (messages spontanés tus). Ne supprime jamais une livraison : l'ancienne est écartée
// (status skipped), jamais effacée ; une livraison envoyée, ambiguë ou réservée n'est jamais touchée.

import { jourDeSilence } from './joursSilence.js';
import { laundryText } from './obligationTexts.js';
import {
  KIND_TURN_NUDGE, loadObligationConfig, loadSwitches, reminderNotBefore, saturdayTurn
} from './obligations.js';
import { decide, reconcileShutters } from './shuttersReconcile.js';
import { toursDuMoteur } from './tours/lecture.js';

const MASTER_SWITCH = 'obligations.prepare';

export const nudgeKey = (obligation, day, memberId) => `ob:${obligation}:nudge:${day}:m${memberId}`;

function addLog(db, key, event, reason, stamp) {
  db.prepare(`
    INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, ?, ?, ?)
  `).run(key, event, reason, stamp);
}

// Rejoue pour le jour même le rappel du samedi des textiles. Retourne { skipped } ou { actions }.
export function reconcileTextiles(db, { now, today, configFile = undefined, createdBy = 'agent' }) {
  const switches = loadSwitches(db);

  if (switches[MASTER_SWITCH] !== true) return { skipped: 'interrupteur_eteint', actions: [] };

  const config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();
  const obligations = Object.keys(config.obligations)
    .filter((nom) => config.obligations[nom].saturday_rotation && switches[`${nom}.reminders`] === true);

  if (!obligations.length) return { skipped: 'aucun_message_actif', actions: [] };

  const members = Object.fromEntries(
    db.prepare('SELECT id, name FROM members WHERE active = 1').all()
      .map((row) => [row.name, { id: Number(row.id), name: String(row.name) }])
  );
  const moteur = toursDuMoteur(db);
  const stamp = now.toISOString();
  const actions = [];

  for (const obligation of obligations) {
    const tour = saturdayTurn(config, obligation, today, moteur);
    const wanted = [];

    if (tour.reason === 'not_saturday') continue;

    if (tour.eligible && members[tour.holder]) {
      const member = members[tour.holder];

      wanted.push({
        delivery_key: nudgeKey(obligation, today, member.id),
        obligation,
        kind: KIND_TURN_NUDGE,
        audience: 'member',
        member_id: member.id,
        delivery_day: today,
        not_before: reminderNotBefore(config, today),
        state_ref: `${tour.holder}|${today}`,
        body: laundryText(tour.holder),
        preference_scope: obligation,
        priority: 0
      });
    }

    const wantedKeys = new Set(wanted.map((livraison) => livraison.delivery_key));

    for (const livraison of wanted) {
      const brute = db.prepare('SELECT * FROM ob_delivery WHERE delivery_key = ?').get(livraison.delivery_key);
      const existing = brute ? { ...brute } : null;
      const action = decide(existing, livraison);

      actions.push({ key: livraison.delivery_key, action });

      if (action.startsWith('unchanged')) continue;

      if (action === 'create') {
        db.prepare(`
          INSERT INTO ob_delivery (
            delivery_key, obligation, kind, audience, member_id, delivery_day,
            not_before, state_ref, body, preference_scope, priority, created_by,
            status, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)
        `).run(
          livraison.delivery_key, livraison.obligation, livraison.kind, livraison.audience,
          livraison.member_id, livraison.delivery_day, livraison.not_before, livraison.state_ref,
          livraison.body, livraison.preference_scope, livraison.priority, createdBy, stamp, stamp
        );
        addLog(db, livraison.delivery_key, 'planned', 'prepare', stamp);
        continue;
      }

      const resultat = db.prepare(`
        UPDATE ob_delivery
        SET delivery_day = ?, not_before = ?, state_ref = ?, body = ?,
            status = 'planned', status_reason = NULL, message_id = NULL,
            reserved_at = NULL, updated_at = ?
        WHERE delivery_key = ? AND status = ?
      `).run(
        livraison.delivery_day, livraison.not_before, livraison.state_ref, livraison.body, stamp,
        livraison.delivery_key, existing.status
      );

      if (resultat.changes !== 1) throw new Error('Modification concurrente de ob_delivery.');

      addLog(db, livraison.delivery_key, action === 'reinstate' ? 'reinstated' : 'refreshed', 'prepare', stamp);
    }

    // Rappels planned du jour devenus sans objet (le titulaire a changé) : écartés, jamais supprimés.
    const lignes = db.prepare(`
      SELECT delivery_key FROM ob_delivery
      WHERE obligation = ? AND kind = ? AND delivery_day = ? AND status = 'planned'
    `).all(obligation, KIND_TURN_NUDGE, today);

    for (const ligne of lignes) {
      if (wantedKeys.has(ligne.delivery_key)) continue;

      actions.push({ key: ligne.delivery_key, action: 'skip:no_longer_needed' });

      const resultat = db.prepare(`
        UPDATE ob_delivery SET status = 'skipped', status_reason = 'no_longer_needed', updated_at = ?
        WHERE delivery_key = ? AND status = 'planned'
      `).run(stamp, ligne.delivery_key);

      if (resultat.changes === 1) addLog(db, ligne.delivery_key, 'skipped', 'no_longer_needed', stamp);
    }
  }

  return { actions };
}

function protege(db, nom, travail) {
  db.exec(`SAVEPOINT ${nom}`);

  try {
    const resultat = travail();

    db.exec(`RELEASE ${nom}`);

    return resultat;
  } catch (erreur) {
    db.exec(`ROLLBACK TO ${nom}`);
    db.exec(`RELEASE ${nom}`);

    return { error: true, detail: String(erreur?.message ?? erreur) };
  }
}

// now : Date ; today : jour de Paris (AAAA-MM-JJ). Retourne { volets, textiles } (ou { skipped } un jour de fête).
export function rafraichirMessagesDesTours(db, { now, today, obligationsFile = undefined }) {
  if (jourDeSilence(db, today)) return { skipped: 'jour_de_fete' };

  return {
    volets: protege(db, 'absences_messages_volets', () => reconcileShutters(db, { now, today, configFile: obligationsFile })),
    textiles: protege(db, 'absences_messages_textiles', () => reconcileTextiles(db, { now, today, configFile: obligationsFile }))
  };
}
