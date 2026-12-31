// Boutons à toucher pour déclarer « c'est fait ». Des boutons, pas des sondages.
//
// Voie utilisée : WhatsApp réserve les boutons à son API d'entreprise et
// Baileys 7.0.2 ne sait pas les envoyer. Le message est donc construit ici
// (interactiveMessage, boutons quick_reply) et remis à relayMessage avec le
// nœud « biz » attendu par WhatsApp, repris de la bibliothèque Baileys 7.2
// (getBizNodeForMessage). Rien ne garantit que WhatsApp continue de
// l'accepter : l'interrupteur buttons.done reste éteint jusqu'à l'essai réel.
//
// Règles :
// - messages PRIVÉS seulement, jamais le groupe ;
// - un bouton n'est joint que si un appui peut agir au moment de l'envoi ;
// - l'appui suit le même chemin que la réaction ✅ (reactionDone.js) :
//   identité fixée par le code, message retrouvé dans les envois du bot.
//   L'identifiant du bouton ne désigne qu'une tâche parmi celles du message ;
// - aucun numéro, identifiant WhatsApp ni clé dans les journaux.

import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { buttonChoices } from './reactionDone.js';
import { loadSwitches } from './obligations.js';
import { fonctionEteinte } from './fonctions.js';
import { nomAdministratrice } from './foyer.js';

export const BUTTONS_DONE_SWITCH = 'buttons.done';
export const DONE_PREFIX = 'hk:done:';
export const TEST_PREFIX = 'hk:test:';
// E10 story 10.1 : réponses « Oui » et « J'ai oublié » à la question de vérification.
export const VERIF_PREFIX = 'hk:verif:';
// E07 story 7.3 : « J'accepte », « Je refuse », « Mettez-moi de côté ».
export const ACCORD_PREFIX = 'hk:accord:';
// E06 6.4 et 6.5 : réponses de l'administratrice sur la date de début, une arrivée ou un départ (mouvementsMembres.js).
export const FOYER_PREFIX = 'hk:foyer:';
export const MAX_BUTTONS = 10;

export const BUTTON_LABELS = Object.freeze({
  bathroom: 'Salle de bain faite',
  kitchen: 'Cuisine faite',
  common: 'Salon et communs faits',
  toilets: 'Toilettes faites',
  vacuum_deep: 'Aspirateur passé',
  mop: 'Serpillière faite',
  bins: 'Poubelles sorties',
  dishwasher: 'Lave-vaisselle fait',
  vacuum_regular: 'Aspirateur passé',
  laundry: 'Textiles faits'
});

const PHONE_JID = /^\d{8,15}@s\.whatsapp\.net$/;

// ============================================================
// INTERRUPTEUR ET CHOIX DES BOUTONS
// ============================================================

// Fermé par défaut : interrupteur en base ET table des déclarations présente.
export function buttonsDoneOn(db) {
  try {
    return loadSwitches(db)[BUTTONS_DONE_SWITCH] === true && Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_reaction_declarations'"
    ).get());
  } catch {
    return false;
  }
}

// Contenu d'une livraison, avec ses boutons si l'interrupteur est allumé. Ne
// lève jamais : en cas de doute, le message part sans bouton.
export function withDoneButtons(db, row, table, content, { now = new Date() } = {}) {
  try {
    if (
      row.audience !== 'member' || !buttonsDoneOn(db) ||
      fonctionEteinte(db, 'declarations')
    ) return content;

    const codes = buttonChoices(db, { table, row, now });
    const buttons = codes
      .filter((code) => BUTTON_LABELS[code])
      .slice(0, MAX_BUTTONS)
      .map((code) => ({ id: `${DONE_PREFIX}${code}`, label: BUTTON_LABELS[code] }));

    return buttons.length ? { ...content, doneButtons: buttons } : content;
  } catch {
    return content;
  }
}

// Message regroupé (E02 story 2.6) : les boutons de chacune de ses lignes, réunis. Un code n'apparaît qu'une fois, dix
// boutons au plus. lignes : [{ table, row }] (les lignes du message, dans l'ordre de ses sujets). Mêmes règles que
// withDoneButtons : privé seulement, jamais d'erreur, sans bouton en cas de doute.
export function withBundleDoneButtons(db, lignes, content, { now = new Date() } = {}) {
  try {
    if (
      !lignes.length || lignes[0].row.audience !== 'member' || !buttonsDoneOn(db) ||
      fonctionEteinte(db, 'declarations')
    ) return content;

    const codes = [];

    for (const { table, row } of lignes) {
      for (const code of buttonChoices(db, { table, row, now })) {
        if (!codes.includes(code)) codes.push(code);
      }
    }

    const buttons = codes
      .filter((code) => BUTTON_LABELS[code])
      .slice(0, MAX_BUTTONS)
      .map((code) => ({ id: `${DONE_PREFIX}${code}`, label: BUTTON_LABELS[code] }));

    return buttons.length ? { ...content, doneButtons: buttons } : content;
  } catch {
    return content;
  }
}

// ============================================================
// ENVOI
// ============================================================

export function buttonMessage(text, buttons) {
  return {
    interactiveMessage: {
      body: { text },
      nativeFlowMessage: {
        buttons: buttons.map(({ id, label }) => ({
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({ display_text: label, id })
        })),
        messageVersion: 1
      }
    },
    // Comme pour tout message envoyé par sendMessage.
    messageContextInfo: { messageSecret: randomBytes(32) }
  };
}

export function bizNodes() {
  return [{
    tag: 'biz',
    attrs: {},
    content: [{
      tag: 'interactive',
      attrs: { type: 'native_flow', v: '1' },
      content: [{ tag: 'native_flow', attrs: { name: 'quick_reply' } }]
    }]
  }];
}

// Point d'envoi unique : un contenu avec doneButtons passe par relayMessage,
// tout le reste par sendMessage, inchangé. Jamais de second envoi en cas
// d'erreur (le message est peut-être parti).
export function createButtonTransport({ sendMessage, relayMessage }) {
  return async function send(jid, content, options) {
    if (!content?.doneButtons?.length) return sendMessage(jid, content, options);

    // Boutons en conversation privée seulement.
    if (String(jid).endsWith('@g.us')) {
      const { doneButtons, ...plain } = content;

      return sendMessage(jid, plain, options);
    }

    const messageId = options?.messageId || `3EB0${randomBytes(10).toString('hex').toUpperCase()}`;

    await relayMessage(jid, buttonMessage(content.text, content.doneButtons), {
      messageId,
      additionalNodes: bizNodes()
    });

    return { key: { remoteJid: jid, id: messageId, fromMe: true } };
  };
}

// ============================================================
// APPUI REÇU
// ============================================================

function unwrap(content) {
  let current = content;

  for (let i = 0; i < 4; i += 1) {
    const inner = current?.ephemeralMessage?.message ||
      current?.viewOnceMessage?.message ||
      current?.viewOnceMessageV2?.message;

    if (!inner) break;
    current = inner;
  }

  return current;
}

// Appui sur un bouton de Housekeeper : { id, targetId, form } ou null. form est
// la forme sous laquelle le téléphone répond (utile pour l'essai).
export function extractButtonTap(message) {
  const content = unwrap(message);

  if (!content || typeof content !== 'object') return null;

  let id = null;
  let form = null;
  let reply = null;

  if (content.templateButtonReplyMessage) {
    form = 'templateButtonReplyMessage';
    reply = content.templateButtonReplyMessage;
    id = reply.selectedId;
  } else if (content.interactiveResponseMessage) {
    form = 'interactiveResponseMessage';
    reply = content.interactiveResponseMessage;

    try {
      id = JSON.parse(reply.nativeFlowResponseMessage?.paramsJson).id;
    } catch {
      return null;
    }
  } else if (content.buttonsResponseMessage) {
    form = 'buttonsResponseMessage';
    reply = content.buttonsResponseMessage;
    id = reply.selectedButtonId;
  } else {
    return null;
  }

  if (typeof id !== 'string' || ![DONE_PREFIX, TEST_PREFIX, VERIF_PREFIX, ACCORD_PREFIX, FOYER_PREFIX].some((debut) => id.startsWith(debut))) {
    return null;
  }

  const targetId = reply.contextInfo?.stanzaId;

  return {
    id,
    form,
    targetId: typeof targetId === 'string' && targetId ? targetId : null
  };
}

// ============================================================
// ESSAI RÉEL (un message, dans la seule conversation privée d'Alex)
// ============================================================

// scripts/button_test.py dépose une demande dans data/ ; l'agent en marche
// l'envoie par SA connexion. Aucune autre connexion WhatsApp n'est ouverte.
export const TEST_MEMBER = 'Alex';
export const TEST_REQUEST = 'button_test.request.json';
export const TEST_RESULT = 'button_test.result.json';
export const TEST_MAX_AGE_MS = 2 * 60 * 1000;
export const TEST_TEXT = 'Bonjour Alex.\n' +
  'Essai des boutons de Housekeeper. Touche un des deux boutons, rien ne sera déclaré.';
// E06 6.2 : l'essai va à l'administratrice du foyer ; sans ligne fo_foyer, TEST_MEMBER et TEST_TEXT à l'identique.
export const texteEssai = (nom) => TEST_TEXT.replace(TEST_MEMBER, () => nom);
export const TEST_BUTTONS = Object.freeze([
  Object.freeze({ id: `${TEST_PREFIX}un`, label: 'Essai bouton un' }),
  Object.freeze({ id: `${TEST_PREFIX}deux`, label: 'Essai bouton deux' })
]);

export function createButtonTestRunner({
  send,
  isConnected,
  dir = '/app/data',
  dbFile = join(dir, 'housekeeper.sqlite'),
  openDatabase = null,
  clock = () => new Date(),
  intervalMs = 5000,
  logger = console
}) {
  const request = join(dir, TEST_REQUEST);
  let timer = null;
  let running = false;

  function report(status, extra = {}) {
    const file = join(dir, TEST_RESULT);
    const temp = `${file}.tmp`;

    writeFileSync(temp, JSON.stringify({ status, at: clock().toISOString(), ...extra }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    logger.log(`🔘 Essai de boutons : ${status}.`);
  }

  async function memberJid() {
    let db;

    if (openDatabase) {
      db = openDatabase(dbFile);
    } else {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbFile, { readOnly: true });
    }

    try {
      const nom = nomAdministratrice(db, TEST_MEMBER);
      const rows = db.prepare(`
        SELECT m.whatsapp_id FROM members AS m
        JOIN hk_member_identity AS i ON i.member_id = m.id
        WHERE m.name = ? AND m.active = 1 AND i.status = 'verified'
      `).all(nom);

      return rows.length === 1 && PHONE_JID.test(rows[0].whatsapp_id || '')
        ? { jid: rows[0].whatsapp_id, nom }
        : null;
    } finally {
      db.close();
    }
  }

  async function check() {
    if (running) return null;
    running = true;

    try {
      let raw;

      try {
        raw = readFileSync(request, 'utf8');
      } catch {
        return null;
      }

      // Pas encore connecté : la demande attend (au plus son âge maximal).
      let requestedAt = NaN;

      try {
        requestedAt = Date.parse(JSON.parse(raw).requested_at);
      } catch {
        // demande illisible : écartée plus bas
      }

      const age = clock().getTime() - requestedAt;
      const fresh = Number.isFinite(age) && Math.abs(age) <= TEST_MAX_AGE_MS;

      if (fresh && !isConnected()) return null;

      // Consommée AVANT l'envoi : jamais un second envoi pour une demande.
      unlinkSync(request);

      if (!fresh) {
        report('refused_stale');
        return 'refused_stale';
      }

      const cible = await memberJid();

      if (!cible) {
        report('refused_identity');
        return 'refused_identity';
      }

      try {
        await send(cible.jid, { text: texteEssai(cible.nom), doneButtons: [...TEST_BUTTONS] });
      } catch (error) {
        report('error', { error: error?.name || 'Error' });
        return 'error';
      }

      report('sent');
      return 'sent';
    } catch (error) {
      logger.warn(`⚠️ Essai de boutons impossible (${error?.name || 'Error'}).`);
      return 'failed';
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return false;

    timer = setInterval(() => { check().catch(() => {}); }, intervalMs);
    timer.unref?.();

    return true;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return Object.freeze({ check, start, stop });
}
