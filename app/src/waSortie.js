// Sorties WhatsApp durables (E01, AD-11) : table wa_sortie (schema/e01.sql).
//
// Les réponses et les réactions de la conversation passent par cette file :
// inscrites avant l'envoi, envoyées tout de suite si la connexion est là, sinon
// à la reconnexion si elles ont moins de 15 minutes (au-delà : « expiré »).
// Une exception pendant l'envoi donne « ambigu » : le message est peut-être
// parti, il n'est jamais renvoyé. Le contenu est effacé dès l'état final.
// Les envois programmés (nm_delivery, ob_delivery) gardent leur propre file.

import { SendRateError } from './sendLimiter.js';

export const DELAI_MS = 15 * 60 * 1000;

// Aucune connexion ouverte : rien n'a été écrit, l'envoi reste prévu.
export class TransportIndisponibleError extends Error {
  constructor(message = 'Transport WhatsApp indisponible.') {
    super(message);
    this.name = 'TransportIndisponibleError';
  }
}

// Les messages cités contiennent des octets : gardés en base64.
function serialiser(value) {
  return JSON.stringify(value, function replace(key, converted) {
    const raw = this[key];

    return raw instanceof Uint8Array
      ? { $octets: Buffer.from(raw).toString('base64') }
      : converted;
  });
}

function relire(json) {
  return JSON.parse(json, (key, value) => (
    typeof value?.$octets === 'string' ? Buffer.from(value.$octets, 'base64') : value
  ));
}

// apres({ cle, chat, meta, etat, sent }) : suite d'un envoi repris après
// coupure (le code appelant n'attend plus son résultat).
export function createWaSortie({
  db, sendMessage, isConnected = () => true, clock = () => new Date(),
  apres = () => {}
}) {
  const row = (cle) => db.prepare('SELECT etat FROM wa_sortie WHERE cle = ?').get(cle);

  function finir(cle, etat, messageId = null) {
    db.prepare(`
      UPDATE wa_sortie SET etat = ?, message_id = ?, contenu_json = NULL WHERE cle = ?
    `).run(etat, messageId, cle);
  }

  async function partir(cle, chat, content, options) {
    const reserve = db.prepare(
      "UPDATE wa_sortie SET etat = 'en cours' WHERE cle = ? AND etat = 'prévu'"
    ).run(cle).changes === 1;

    if (!reserve) return { etat: row(cle)?.etat };

    let sent;

    try {
      sent = options === undefined
        ? await sendMessage(chat, content)
        : await sendMessage(chat, content, options);
    } catch (error) {
      if (error instanceof TransportIndisponibleError) {
        db.prepare("UPDATE wa_sortie SET etat = 'prévu' WHERE cle = ?").run(cle);
        return { etat: 'prévu' };
      }

      // Plafond de rythme : refusé avant toute écriture, le message n'est pas
      // parti.
      finir(cle, error instanceof SendRateError ? 'expiré' : 'ambigu');
      throw error;
    }

    finir(cle, 'envoyé', sent?.key?.id ?? null);

    return { etat: 'envoyé', sent };
  }

  return Object.freeze({
    // { etat, sent? }. Une clé déjà connue n'est jamais renvoyée. Lève
    // l'exception du transport après avoir marqué l'envoi ambigu.
    async envoyer({ cle, chat, content, options, meta = null }) {
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO wa_sortie (cle, chat, contenu_json, cree_le, etat)
        VALUES (?, ?, ?, ?, 'prévu')
      `).run(
        cle, chat, serialiser({ content, options, meta }), clock().toISOString()
      ).changes === 1;

      if (!inserted) return { etat: row(cle)?.etat };

      if (!isConnected()) return { etat: 'prévu' };

      return partir(cle, chat, content, options);
    },

    // À la reconnexion : envoie, dans l'ordre, ce qui attend depuis moins de
    // 15 minutes ; le reste expire. Ne lève jamais.
    async reprendre() {
      const pending = db.prepare(`
        SELECT cle, chat, contenu_json, cree_le FROM wa_sortie
        WHERE etat = 'prévu' ORDER BY rowid
      `).all();
      const result = { envoyes: 0, expires: 0, ambigus: 0 };

      for (const item of pending) {
        let meta = null;
        let outcome;

        try {
          const { content, options, meta: kept } = relire(item.contenu_json);

          meta = kept;

          if (clock().getTime() - Date.parse(item.cree_le) > DELAI_MS) {
            finir(item.cle, 'expiré');
            outcome = { etat: 'expiré' };
          } else {
            if (!isConnected()) continue;

            outcome = await partir(item.cle, item.chat, content, options ?? undefined);
          }
        } catch (error) {
          console.warn(`⚠️ Envoi repris échoué (${error.name}).`);
          outcome = { etat: error instanceof SendRateError ? 'expiré' : 'ambigu' };
          finir(item.cle, outcome.etat);
        }

        const counter = { 'envoyé': 'envoyes', 'expiré': 'expires', ambigu: 'ambigus' };

        if (!counter[outcome.etat]) continue;

        result[counter[outcome.etat]] += 1;

        try {
          apres({ cle: item.cle, chat: item.chat, meta, ...outcome });
        } catch (error) {
          console.warn(`⚠️ Suite d'un envoi repris impossible (${error.name}).`);
        }
      }

      return result;
    },

    demarrage() {
      return db.prepare(`
        UPDATE wa_sortie SET etat = 'ambigu', contenu_json = NULL WHERE etat = 'en cours'
      `).run().changes;
    }
  });
}
