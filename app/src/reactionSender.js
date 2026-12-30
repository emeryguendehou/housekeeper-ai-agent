// Réaction ✅ sur le message d'origine d'un « c'est fait », et son retrait
// en cas d'annulation (phase 6, étape E3).
//
// Choix validés : après un « c'est fait »
// le bot réagit par un ✅ sur le message et n'écrit rien de plus, sauf s'il y
// a quelque chose d'utile à dire ou une erreur. L'annulation retire le ✅.
//
// Garanties :
// - envoyée tout de suite, sans fenêtre 10:00-21:00 : c'est une réponse
//   immédiate à la personne, pas une communication programmée ;
// - la clé du message est recopiée telle que reçue (remoteJid, id,
//   participant). En mode @lid, participant est le @lid : on ne le remplace
//   jamais par participantAlt ;
// - réservation dans hk_reactions AVANT l'envoi (clé react:<source_ref>, ou
//   unreact:<source_ref> pour le retrait). Une exception à l'envoi donne
//   « ambiguous » : jamais de renvoi ;
// - hk_settings.delivery_paused (arrêt d'urgence, fermé par défaut) bloque la
//   réaction, mais l'enregistrement de la déclaration reste ;
// - interrupteur « reactions » éteint par défaut (fonction réactions en base) ;
// - aucune écriture de texte : seul un emoji ou son retrait part d'ici.
//
// hk_reactions est la seule table à contenir un identifiant de message
// (target_key_json), car sans lui on ne pourrait pas retirer le ✅.

import { basculeActive } from './tours/lecture.js';
import { nextGeneration } from './completionFlow.js';
import { loadSwitches } from './obligations.js';
import { REACTIONS_SWITCH, messageKeyOf } from './obligationFlow.js';

export const REACTION_EMOJI = '✅';

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function reactionsEnabled(db) {
  try {
    return loadSwitches(db)[REACTIONS_SWITCH] === true && tablePresent(db, 'hk_reactions');
  } catch {
    return false;
  }
}

// Même règle que productionOutboxSender : fermé par défaut, seule la valeur
// 'false' autorise l'envoi.
export function deliveryPaused(db) {
  try {
    const row = db.prepare(
      "SELECT value FROM hk_settings WHERE name = 'delivery_paused'"
    ).get();

    return !row || row.value !== 'false';
  } catch {
    return true;
  }
}

// Clé du message recopiée telle que reçue (sans participantAlt).
export function targetKey(messageKey) {
  const key = { remoteJid: messageKey?.remoteJid, id: messageKey?.id };

  if (typeof messageKey?.participant === 'string' && messageKey.participant) {
    key.participant = messageKey.participant;
  }

  // C6 : ✅ posé sur un message du bot lui-même.
  if (messageKey?.fromMe === true) key.fromMe = true;

  return key;
}

// La déclaration désignée par une couverture est-elle toujours en vigueur ?
export function coverActive(db, cover) {
  basculeActive(db);
  const cleaning = /^cleaning:(.+):g(\d+)$/.exec(cover ?? '');

  if (cleaning) {
    const task = db.prepare('SELECT status FROM tm_tasks WHERE id = ?').get(cleaning[1]);

    return task?.status === 'completed' &&
      nextGeneration(db, cleaning[1]) === Number(cleaning[2]);
  }

  if (!String(cover).startsWith('ob:')) return false;

  return Boolean(db.prepare(`
    SELECT 1 FROM ob_events
    WHERE event_key = ? AND id NOT IN (SELECT event_id FROM ob_event_voids)
  `).get(cover.slice('ob:'.length)));
}

// C6 : un même message du bot peut porter les déclarations de plusieurs
// colocataires (répartition du groupe) ; le ✅ reste tant que l'une d'elles tient.
function stillCovered(db, messageId) {
  return db.prepare(`
    SELECT covers_json FROM hk_reactions
    WHERE emoji = ? AND status = 'sent' AND covers_json IS NOT NULL
      AND json_extract(target_key_json, '$.id') = ?
  `).all(REACTION_EMOJI, messageId)
    .some((row) => JSON.parse(row.covers_json).some((cover) => coverActive(db, cover)));
}

// Comptes justes : un message à plusieurs auteurs (clés « …:m<identifiant> ») garde son ✅ tant que le passage
// d'un autre auteur compte encore. Les autres messages n'ont pas deux clés communes : rien ne change pour eux.
function autreAuteurCompte(db, covers, cover) {
  const message = messageKeyOf(cover);

  return covers.some((autre) => autre !== cover && messageKeyOf(autre) === message && coverActive(db, autre));
}

export function createReactionSender({
  db,
  sendMessage,
  isConnected = () => true,
  clock = () => new Date(),
  // E01 : file wa_sortie. Sans elle, envoi direct.
  sortie = null
}) {
  function row(key) {
    return db.prepare('SELECT * FROM hk_reactions WHERE reaction_key = ?').get(key) || null;
  }

  function record(key, fields) {
    const stamp = clock().toISOString();

    return db.prepare(`
      INSERT OR IGNORE INTO hk_reactions
        (reaction_key, chat_kind, target_key_json, emoji, status, status_reason,
         covers_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      key, fields.chatKind, JSON.stringify(fields.target), fields.emoji,
      fields.status, fields.reason ?? null,
      fields.covers ? JSON.stringify(fields.covers) : null, stamp, stamp
    ).changes === 1;
  }

  function update(key, status, reason = null) {
    db.prepare(`
      UPDATE hk_reactions SET status = ?, status_reason = ?, updated_at = ?
      WHERE reaction_key = ?
    `).run(status, reason, clock().toISOString(), key);
  }

  // Réserve puis envoie. Retourne { status, reason? }.
  async function deliver(key, { chatKind, chatJid, target, emoji, covers }) {
    const existing = row(key);

    if (existing) return { status: existing.status, replay: true };

    const fields = { chatKind, target, emoji, covers };

    if (deliveryPaused(db)) {
      record(key, { ...fields, status: 'skipped', reason: 'delivery_paused' });
      return { status: 'skipped', reason: 'delivery_paused' };
    }

    if (!sortie && !isConnected()) {
      record(key, { ...fields, status: 'skipped', reason: 'disconnected' });
      return { status: 'skipped', reason: 'disconnected' };
    }

    // Réservation AVANT l'envoi : un redémarrage laisse « reserved », jamais
    // un second envoi.
    if (!record(key, { ...fields, status: 'reserved' })) {
      return { status: row(key)?.status ?? 'reserved', replay: true };
    }

    const content = {
      react: { text: emoji, key: { ...target, fromMe: target.fromMe === true } }
    };

    try {
      if (!sortie) await sendMessage(chatJid, content);
      else {
        const { etat } = await sortie.envoyer({ cle: key, chat: chatJid, content });

        // En attente de la connexion : la ligne reste « reserved ».
        if (etat !== 'envoyé') return { status: 'reserved', reason: 'waiting' };
      }
    } catch {
      update(key, 'ambiguous', 'send_error');
      return { status: 'ambiguous', reason: 'send_error' };
    }

    update(key, 'sent');
    return { status: 'sent' };
  }

  return Object.freeze({
    // Suite d'une réaction envoyée (ou non) après une coupure.
    apresReprise(cle, etat) {
      if (!cle.startsWith('react:') && !cle.startsWith('unreact:')) return;

      if (etat === 'envoyé') update(cle, 'sent');
      else if (etat === 'expiré') update(cle, 'skipped', 'expired');
      else update(cle, 'ambiguous', 'send_error');
    },

    // ✅ sur le message d'origine. covers : déclarations couvertes.
    async react({ chatKind, chatJid, messageKey, sourceRef, covers }) {
      if (!reactionsEnabled(db)) return { status: 'off' };

      if (!sourceRef || !messageKey?.id || !chatJid) return { status: 'invalid' };

      return deliver(`react:${sourceRef}`, {
        chatKind,
        chatJid,
        target: targetKey(messageKey),
        emoji: REACTION_EMOJI,
        covers: [...new Set(covers || [])]
      });
    },

    // Retire le ✅ de chaque message qui couvrait l'une de ces déclarations.
    async remove({ covers }) {
      if (!reactionsEnabled(db)) return { status: 'off', results: [] };

      const results = [];
      const seen = new Set();

      for (const cover of covers || []) {
        const rows = db.prepare(`
          SELECT * FROM hk_reactions
          WHERE emoji = ? AND status = 'sent'
            AND covers_json IS NOT NULL
            AND EXISTS (SELECT 1 FROM json_each(hk_reactions.covers_json) WHERE value = ?)
        `).all(REACTION_EMOJI, cover);

        for (const reaction of rows) {
          if (seen.has(reaction.reaction_key)) continue;

          const target = JSON.parse(reaction.target_key_json);

          if (target.fromMe === true && stillCovered(db, target.id)) continue;
          if (autreAuteurCompte(db, JSON.parse(reaction.covers_json), cover)) continue;

          seen.add(reaction.reaction_key);

          results.push(await deliver(
            `unreact:${reaction.reaction_key.slice('react:'.length)}`,
            {
              chatKind: reaction.chat_kind,
              chatJid: target.remoteJid,
              target,
              emoji: '',
              covers: null
            }
          ));
        }
      }

      return { status: results.length ? 'done' : 'nothing', results };
    }
  });
}
