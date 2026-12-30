// P10 : « efface mes données ».
//
// - demande reconnue par le code (jamais par Gemini), réservée à la personne
//   elle-même (identité vérifiée par le runtime avant l'appel), en privé, par
//   écrit ;
// - confirmation explicite « oui efface » dans les 10 minutes avant tout
//   effacement ; tout autre message abandonne la demande ;
// - supprime ses échanges privés : hk_conversation_log (conversation privée,
//   réactions en contexte comprises) et ses références, agent_turns de sa
//   conversation privée, vocaux gardés pour les essais ;
// - efface aussi les dates de ses absences (INV-11, E04) : les lignes restent (leurs numéros sont cités par le
//   journal des tours), les dates deviennent neutres et l'absence est marquée annulée, donc elle ne compte plus ;
//   le texte de confirmation de ses outils d'absence est vidé dans le journal des écritures d'outils ; la clé de
//   chaque absence dans le suivi (identifiant de la conversation, empreinte des dates, jour du retour) devient une
//   valeur neutre et unique « efface-<numéro> » ;
// - efface la date « jusqu'à quand » de ses recherches de remplaçant (E04, remplacementsEffacement.js) ;
// - couvre les tables de l'agent proactif (schema/agent.sql, absentes d'une base plus ancienne) : textes et dates de
//   ses demandes, de ses réveils et des décisions à son sujet ; un rappel ou un message au groupe pas encore parti est
//   annulé, une pause en cours reste (elle ne porte aucun texte), les lignes restent ;
// - ne touche jamais aux tâches, tours, déclarations, journaux d'audit, aux
//   échanges du groupe ni aux données d'un autre ;
// - interrupteur data.erase (fermé par défaut) ; hk_erasure_log garde la date
//   et les nombres, jamais un texte ni un numéro.

import { ABSENCE_TOOL_NAMES } from './absencesOutils.js';
import { foldText } from './groupGate.js';
import { DEMANDE_TOOL_NAMES, cleDeLivraison } from './noyau/demandes.js';
import { loadSwitches } from './obligations.js';
import { effacerRemplacementsDuMembre } from './remplacementsEffacement.js';
import { absencesAEffacer, effacerAbsencesDuMembre } from './tours/absences.js';

export const ERASE_SWITCH = 'data.erase';
export const CONFIRM_TTL_MS = 10 * 60 * 1000;

export const ERASE_TEXTS = Object.freeze({
  confirm:
    'Je peux effacer tes échanges privés avec moi (historique, réactions et vocaux gardés). ' +
    'C\'est définitif. Les tâches, les tours et les déclarations restent. ' +
    'Les messages restent sur vos téléphones et dans les anciennes sauvegardes du PC. ' +
    'Pour confirmer, écris « oui efface » dans les 10 minutes.',
  // Variantes, seulement pour une personne qui a des absences déclarées (jamais sinon).
  confirmAbsences:
    'Je peux effacer tes échanges privés avec moi (historique, réactions et vocaux gardés) ' +
    'et les dates de tes absences, qui ne compteront plus. ' +
    'C\'est définitif. Les tâches, les tours et les déclarations restent. ' +
    'Les messages restent sur vos téléphones et dans les anciennes sauvegardes du PC. ' +
    'Pour confirmer, écris « oui efface » dans les 10 minutes.',
  doneAbsences:
    'C\'est effacé. Les dates de tes absences ne comptent plus, les tours qu\'elles avaient déplacés te reviennent ' +
    'tant que leur rappel n\'est pas parti à un autre. Les tâches et les déclarations ne changent pas.',
  done: 'C\'est effacé. Les tâches, les tours et les déclarations ne changent pas.',
  cancelled: 'Rien n\'est effacé.',
  writeRequest: 'Pour effacer tes données, écris-moi « efface mes données ».',
  writeConfirm: 'Écris « oui efface » pour confirmer, je ne l\'accepte pas en vocal.',
  group: 'Envoie-moi cette demande en privé.'
});

const REQUEST = /^(?:[a-z0-9 ]{0,40} )?(?:efface|effacer|supprime|supprimer) (?:toutes )?mes donnees(?: [a-z0-9 ]{0,30})?$/;
const CONFIRM = /^oui (?:efface|effacer|supprime)(?: (?:toutes )?mes donnees)?$/;
const REFUSE = new Set(['non', 'non merci', 'annule', 'annuler', 'stop']);

// « request », « confirm », « refuse » ou null. Les mentions (@…) d'un message
// du groupe sont ignorées.
export function classifyErasure(text) {
  const flat = foldText(String(text ?? '').replace(/@\S+/g, ' '))
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!flat || flat.length > 80) return null;
  if (CONFIRM.test(flat)) return 'confirm';
  if (REQUEST.test(flat)) return 'request';
  if (REFUSE.has(flat)) return 'refuse';

  return null;
}

export function initializeDataErasure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_erase_request (
      member_id INTEGER PRIMARY KEY,
      requested_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hk_erasure_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      happened_at TEXT NOT NULL,
      conversation_lines INTEGER NOT NULL,
      turns INTEGER NOT NULL,
      voice_files INTEGER NOT NULL,
      absences INTEGER NOT NULL DEFAULT 0
    );
  `);
  migrerJournalEffacement(db);
}

// Migration explicite du journal d'effacement (E04) : la colonne `absences` est ajoutée au démarrage de l'agent aux
// bases qui ont déjà la table, jamais pendant un effacement. Additive, idempotente (rejouer ne change rien), valeur 0
// pour les lignes existantes.
export function migrerJournalEffacement(db) {
  if (!db.prepare('PRAGMA table_info(hk_erasure_log)').all().some((colonne) => colonne.name === 'absences')) {
    db.exec('ALTER TABLE hk_erasure_log ADD COLUMN absences INTEGER NOT NULL DEFAULT 0');
  }
}

// Fermé en cas de doute.
export function erasureOn(db) {
  try {
    return loadSwitches(db)[ERASE_SWITCH] === true;
  } catch {
    return false;
  }
}

function present(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// Texte mis à la place d'un message préparé (ob_delivery refuse un corps vide).
const CORPS_EFFACE = 'effacé';

// Demandes, réveils et décisions de CETTE personne (ag_*, schema/agent.sql). Les lignes restent, sans texte ni date
// privée ; la clé d'une demande porte l'identifiant de la conversation, elle devient « efface-<numéro> ». Une pause en
// cours garde ses dates, sinon les rappels reprendraient. Un message au groupe déjà parti n'est pas touché. Retourne
// le nombre de lignes changées. Sans les tables : 0.
function effacerAgentDuMembre(db, { memberId, keys, stamp }) {
  let total = 0;

  if (present(db, 'ag_demandes')) {
    const demandes = db.prepare(`
      SELECT id, type, member_id, etat FROM ag_demandes WHERE member_id = ? AND cle != 'efface-' || id
    `).all(memberId);

    for (const demande of demandes) {
      const pauseEnCours = demande.type === 'pause' && demande.etat === 'ouverte';
      const aAnnuler = !pauseEnCours && demande.etat === 'ouverte';

      if ((demande.type === 'rappel' || demande.type === 'groupe') && present(db, 'ob_delivery')) {
        const cle = cleDeLivraison(demande);
        const ecartee = db.prepare(`
          UPDATE ob_delivery SET status = 'skipped', status_reason = 'demande_close', updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(stamp, cle).changes;

        if (ecartee && present(db, 'ob_delivery_log')) {
          db.prepare(`
            INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
            VALUES (?, 'skipped', 'demande_close', ?)
          `).run(cle, stamp);
        }

        db.prepare(`
          UPDATE ob_delivery SET body = ? WHERE delivery_key = ? AND (audience = 'member' OR status = 'skipped')
        `).run(CORPS_EFFACE, cle);
      }

      db.prepare(`
        UPDATE ag_demandes SET texte = NULL, cle = 'efface-' || id,
          le = CASE WHEN ? THEN le ELSE NULL END,
          heure = CASE WHEN ? THEN heure ELSE NULL END,
          jusqua = CASE WHEN ? THEN jusqua ELSE NULL END,
          etat = CASE WHEN ? THEN 'annulée' ELSE etat END,
          motif_fin = CASE WHEN ? THEN 'efface' ELSE motif_fin END,
          clos_le = CASE WHEN ? THEN ? ELSE clos_le END
        WHERE id = ?
      `).run(...[pauseEnCours, pauseEnCours, pauseEnCours, aAnnuler, aAnnuler, aAnnuler].map(Number), stamp, demande.id);
      total += 1;
    }
  }

  if (present(db, 'ag_reveils')) {
    total += Number(db.prepare(`
      UPDATE ag_reveils SET pourquoi = NULL, etat = CASE WHEN etat = 'prévu' THEN 'annulé' ELSE etat END
      WHERE member_id = ? AND (pourquoi IS NOT NULL OR etat = 'prévu')
    `).run(memberId).changes);
  }

  if (present(db, 'ag_decisions')) {
    total += Number(db.prepare(`
      UPDATE ag_decisions SET texte = NULL, raison = NULL, sujets_json = '[]', faits_json = '[]'
      WHERE member_id = ? AND (texte IS NOT NULL OR raison IS NOT NULL OR sujets_json != '[]' OR faits_json != '[]')
    `).run(memberId).changes);
  }

  // Les résultats gardés de ses outils de demandes portent le texte des rappels.
  if (present(db, 'hk_tool_actions') && keys.length) {
    db.prepare(`
      UPDATE hk_tool_actions SET result_json = '{}'
      WHERE tool_name IN (${DEMANDE_TOOL_NAMES.map(() => '?').join(', ')})
        AND owner_jid IN (${keys.map(() => '?').join(', ')}) AND result_json != '{}'
    `).run(...DEMANDE_TOOL_NAMES, ...keys);
  }

  return total;
}

// Effacement en base, en une transaction. chatKeys : clés de SA conversation
// privée (son numéro et son @lid vérifié), jamais une clé de groupe.
function eraseRows(db, { memberId, chatKeys, now }) {
  const keys = [...new Set(chatKeys.filter(
    (key) => typeof key === 'string' && key && !key.startsWith('group:')
  ))];
  const counts = { lines: 0, turns: 0 };

  // Les lignes supprimées sont remplacées par des zéros dans le fichier.
  db.exec('PRAGMA secure_delete = ON');
  db.exec('BEGIN IMMEDIATE');

  try {
    if (present(db, 'hk_conversation_log')) {
      if (present(db, 'hk_bot_message_refs')) {
        db.prepare(`
          DELETE FROM hk_bot_message_refs WHERE log_ref IN (
            SELECT msg_ref FROM hk_conversation_log
            WHERE scope = 'private' AND conversation_member_id = ? AND msg_ref IS NOT NULL)
        `).run(memberId);
      }

      counts.lines = Number(db.prepare(`
        DELETE FROM hk_conversation_log
        WHERE scope = 'private' AND conversation_member_id = ?
      `).run(memberId).changes);
    }

    if (present(db, 'agent_turns')) {
      const remove = db.prepare('DELETE FROM agent_turns WHERE chat_key = ?');

      for (const key of keys) counts.turns += Number(remove.run(key).changes);
    }

    // Dates d'absence (E04) : sans absence déclarée, rien n'est touché ni compté.
    const absences = effacerAbsencesDuMembre(db, { membreId: memberId, stamp: now.toISOString() });

    if (absences && present(db, 'hk_tool_actions') && keys.length) {
      db.prepare(`
        UPDATE hk_tool_actions SET result_json = '{}'
        WHERE tool_name IN (${ABSENCE_TOOL_NAMES.map(() => '?').join(', ')})
          AND owner_jid IN (${keys.map(() => '?').join(', ')}) AND result_json != '{}'
      `).run(...ABSENCE_TOOL_NAMES, ...keys);
    }

    // Recherches de remplaçant (E04) : la date « jusqu'à quand » et toute clé qui garde l'identifiant de la conversation.
    const remplacements = effacerRemplacementsDuMembre(db, { membreId: memberId });

    // Agent proactif : demandes, réveils, décisions.
    const demandes = effacerAgentDuMembre(db, { memberId, keys, stamp: now.toISOString() });

    db.prepare('DELETE FROM hk_erase_request WHERE member_id = ?').run(memberId);

    db.prepare(`
      INSERT INTO hk_erasure_log
        (member_id, happened_at, conversation_lines, turns, voice_files, absences)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(memberId, now.toISOString(), counts.lines, counts.turns, absences);

    if (absences) counts.absences = absences;

    if (remplacements) counts.remplacements = remplacements;

    if (demandes) counts.demandes = demandes;

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  // Vide le journal d'écriture anticipée, qui garde des copies des pages.
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // Base occupée : fait au prochain point de contrôle.
  }

  return counts;
}

// Message privé d'un membre vérifié. Retourne null si le message ne concerne
// pas l'effacement (la demande en cours est alors abandonnée), sinon
// { reply, erased }. eraseVoice() supprime ses vocaux gardés et en retourne le
// nombre ; il n'est appelé qu'après l'effacement en base.
export function handleErasure(db, {
  text, memberId, chatKeys, voice = false, now = new Date(), eraseVoice = () => 0
}) {
  if (!Number.isSafeInteger(memberId)) return null;

  const kind = classifyErasure(text);
  const row = db.prepare(
    'SELECT requested_at FROM hk_erase_request WHERE member_id = ?'
  ).get(memberId);
  const age = row ? now.getTime() - Date.parse(row.requested_at) : NaN;
  const pending = age >= 0 && age <= CONFIRM_TTL_MS;
  const forget = () => db.prepare(
    'DELETE FROM hk_erase_request WHERE member_id = ?'
  ).run(memberId);

  if (kind === 'confirm' && pending) {
    if (voice) return { reply: ERASE_TEXTS.writeConfirm, erased: false };

    const counts = eraseRows(db, { memberId, chatKeys, now });
    const files = eraseVoice();

    if (files) {
      db.prepare(`
        UPDATE hk_erasure_log SET voice_files = ?
        WHERE id = (SELECT MAX(id) FROM hk_erasure_log WHERE member_id = ?)
      `).run(files, memberId);
    }

    return {
      reply: counts.absences ? ERASE_TEXTS.doneAbsences : ERASE_TEXTS.done,
      erased: true,
      counts: { ...counts, voice: files }
    };
  }

  if (row) forget();

  // « oui efface mes données » sans demande en cours : on repart de la demande.
  if (kind === 'request' || (kind === 'confirm' && /donn/i.test(foldText(text)))) {
    if (voice) return { reply: ERASE_TEXTS.writeRequest, erased: false };

    db.prepare(
      'INSERT INTO hk_erase_request (member_id, requested_at) VALUES (?, ?)'
    ).run(memberId, now.toISOString());

    return {
      reply: absencesAEffacer(db, memberId) ? ERASE_TEXTS.confirmAbsences : ERASE_TEXTS.confirm,
      erased: false
    };
  }

  if (kind === 'refuse' && pending) return { reply: ERASE_TEXTS.cancelled, erased: false };

  return null;
}
