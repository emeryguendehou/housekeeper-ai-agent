// Réactions emoji comme éléments de contexte (suite de C6, interrupteur
// reactions.context).
//
// - Toute réaction d'un membre reconnu sur un message du bot (réponse de
//   conversation ou message de file) devient une ligne de la mémoire existante
//   (hk_conversation_log) : mêmes portées (une conversation privée n'est jamais
//   lue ailleurs), mêmes interrupteurs memory.*, même purge à 12 mois.
// - Aucun appel à Gemini ni réponse au moment de la réaction : la ligne est lue
//   avec le contexte du message suivant.
// - La ligne reflète l'état actuel : réaction remplacée, la ligne est récrite ;
//   retirée, la ligne est supprimée (seules les lignes « rea: » le sont).
// - Aucune interprétation de l'emoji, aucun numéro ni JID : les références sont
//   des empreintes.
//
// hk_bot_message_refs (table additive) relie l'identifiant d'une réponse envoyée
// (empreinte) à sa ligne de mémoire. Les messages de file n'en ont pas besoin :
// nm_delivery et ob_delivery gardent déjà leur message_id.

import { createHash } from 'node:crypto';

import {
  MEMORY_TABLE,
  frenchStamp,
  memoryFeatures,
  messageRef,
  recordMessage,
  scrubForMemory,
  normalizeForSearch
} from './conversationMemory.js';
import { loadSwitches } from './obligations.js';
import { composerCorps, lignesDuMessage, prenomDe } from './regroupement.js';

export const REACTION_CONTEXT_SWITCH = 'reactions.context';
export const EXCERPT_CHARS = 80;

const REF_PREFIX = 'rea:';

const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 32);

export function initializeReactionContext(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_bot_message_refs (
      sent_ref TEXT PRIMARY KEY,
      log_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

// Fermé en cas de doute : interrupteur éteint, mémoire éteinte ou absente,
// table absente.
export function reactionContextOn(db) {
  try {
    if (loadSwitches(db)[REACTION_CONTEXT_SWITCH] !== true) return false;
    if (memoryFeatures(db) === null) return false;

    return Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_bot_message_refs'"
    ).get());
  } catch {
    return false;
  }
}

// Après l'envoi d'une réponse gardée en mémoire. messageId et suffix : ceux
// donnés à recordPrivate / recordGroup. Ne lève jamais.
export function linkBotMessage(db, { sentId, chatJid, messageId, suffix = '', now = new Date() }) {
  try {
    if (!sentId || !reactionContextOn(db)) return false;

    return db.prepare(`
      INSERT OR IGNORE INTO hk_bot_message_refs (sent_ref, log_ref, created_at)
      VALUES (?, ?, ?)
    `).run(
      digest(`sent:${sentId}`),
      messageRef('bot', chatJid, `${messageId}${suffix}`),
      now.toISOString()
    ).changes === 1;
  } catch {
    return false;
  }
}

// Message du bot désigné par targetId DANS cette conversation : { text, ms } ou
// null (inconnu, autre conversation, message d'un colocataire). Sert aussi au message
// cité (noyau/fil.js).
export function botMessage(db, { targetId, memberId, isGroup }) {
  // Un message regroupé (E02 story 2.6) a plusieurs lignes qui partagent le message_id : le texte est celui du message
  // entier, composé comme à l'envoi (sans la salutation). Un message seul n'a qu'une ligne.
  const lignes = lignesDuMessage(db, targetId, ['sent', 'ambiguous', 'reserved']);

  if (lignes.length) {
    const [{ row }] = lignes;
    const here = isGroup
      ? row.audience === 'group'
      : row.audience === 'member' && Number(row.member_id) === memberId;

    if (!here) return null;

    const prenom = row.audience === 'member' ? prenomDe(db, row.member_id) : null;
    const corps = lignes.length === 1 ? row.body : composerCorps(lignes, prenom);

    return { text: scrubForMemory(corps), ms: Date.parse(row.sent_at) };
  }

  const row = db.prepare(`
    SELECT l.text, l.created_at FROM hk_bot_message_refs AS r
    JOIN ${MEMORY_TABLE} AS l ON l.msg_ref = r.log_ref
    WHERE r.sent_ref = ? AND l.scope = ? AND l.author_member_id IS NULL
      AND (? = 'group' OR l.conversation_member_id = ?)
  `).get(
    digest(`sent:${targetId}`),
    isGroup ? 'group' : 'private',
    isGroup ? 'group' : 'private',
    memberId
  );

  return row ? { text: row.text, ms: Date.parse(row.created_at) } : null;
}

function describe(emoji, target) {
  const flat = target.text.replace(/\s+/g, ' ').trim();
  const excerpt = flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS - 1)}…` : flat;
  let when = '';

  if (Number.isFinite(target.ms)) {
    // « lundi 14/12/2026 19:00 » : jour et heure seulement (l'année collée à
    // l'heure serait prise pour un numéro).
    const [, day, time] = frenchStamp(target.ms).match(/(\d\d\/\d\d)\/\d{4} (\d\d:\d\d)/) ?? [];
    if (day) when = ` envoyé le ${day} à ${time}`;
  }

  return `réaction ${emoji} au message du bot${when} « ${excerpt} »`;
}

// État actuel de la réaction d'un membre sur un message du bot. emoji null :
// plus de réaction. Retourne 'added', 'replaced', 'removed' ou null (rien à
// changer). À appeler dans une transaction.
export function noteReaction(db, { targetId, emoji, member, isGroup, now = new Date() }) {
  const memberId = Number(member?.member_id);

  if (!targetId || !Number.isSafeInteger(memberId)) return null;

  const scope = isGroup ? 'group' : 'private';
  const ref = REF_PREFIX + digest(`${scope}:${memberId}:${targetId}`).slice(0, 28);
  const existing = db.prepare(`SELECT id, text FROM ${MEMORY_TABLE} WHERE msg_ref = ?`).get(ref);

  if (!emoji) {
    if (!existing) return null;

    db.prepare(`DELETE FROM ${MEMORY_TABLE} WHERE id = ?`).run(existing.id);

    return 'removed';
  }

  const target = botMessage(db, { targetId, memberId, isGroup });

  if (!target?.text) return null;

  const text = scrubForMemory(describe(emoji, target));

  if (!existing) {
    const added = recordMessage(db, {
      scope,
      conversationMemberId: isGroup ? null : memberId,
      authorMemberId: memberId,
      msgRef: ref,
      text,
      now
    });

    return added ? 'added' : null;
  }

  if (existing.text === text) return null;

  db.prepare(`UPDATE ${MEMORY_TABLE} SET text = ?, norm_text = ?, created_at = ? WHERE id = ?`)
    .run(text, normalizeForSearch(text), now.toISOString(), existing.id);

  return 'replaced';
}
