// Gestionnaire `messages.upsert` du mode observation.
//
// Ordre de traitement de chaque message :
//   1. groupe autorisé uniquement (le reste est ignoré sans être lu ni compté) ;
//   2. messages envoyés par le bot ignorés ;
//   3. synchronisations historiques ignorées ;
//   — si OBSERVATION_ENABLED n'est pas "true", on s'arrête ici ;
//   3 bis. message déjà reçu (même identifiant WhatsApp, relivraison) ignoré ;
//   3 ter. réaction (reactionMessage) : comptée à part (metrics.reactions) et, si un journal est fourni,
//      enregistrée dans reactions.jsonl (émoji vérifié, auteur et cible pseudonymisés) ; jamais envoyée au
//      classificateur, jamais mise en file, non comptée dans group_messages_seen ni dans non_text.
//      Phase 1 : observation seule, aucune règle métier n'en découle ;
//   4. extraction du seul texte saisi ;
//   5. envoi du texte au classificateur local ;
//   6. récupération de sa décision (toute erreur => abstention) ;
//   7. enregistrement de métriques agrégées ;
//   8. si un journal est fourni (OBSERVATION_STORE_MESSAGES=true) : enregistrement local du message
//      texte et de la décision, pour étiquetage ultérieur (identifiant du message et de la citation
//      pseudonymisés : msg_ref / quoted_ref).
//
// L'observateur ne reçoit ni le socket WhatsApp ni de client Gemini : il ne peut ni répondre ni
// transmettre. Quelle que soit la décision (RELEVANT, IRRELEVANT ou UNCERTAIN), aucune action n'est
// prise ; UNCERTAIN est simplement ignoré.

import { extractQuoted, extractReaction, extractText, messageTimestampSeconds } from './extract.js';
import { hasChoreKeyword } from './keywords.js';

// ignorer(message) : vrai quand l'auteur a refusé l'accord (E07 story 7.3) ; rien n'est alors lu, classé ni
// journalisé. citationRefusee(message) : vrai quand le message cité vient d'une telle personne ; la citation n'est
// pas journalisée.
export function createObserver({
  groupId, config, classifier, metrics, journal = null, startedAt = Date.now(),
  ignorer = () => false, citationRefusee = () => false
}) {
  if (typeof groupId !== 'string' || groupId === '') throw new Error('groupId requis');
  const historyLimitSeconds = Math.floor(startedAt / 1000) - config.historyGraceSeconds;
  let queue = Promise.resolve();
  let pending = 0;
  // WhatsApp relivre parfois le même message à quelques secondes d'intervalle (vu le 2026-11-29) :
  // identifiants des derniers messages traités, en mémoire seulement, jamais écrits ni journalisés.
  const seenIds = new Set();
  const MAX_SEEN = 2000;

  function alreadySeen(message) {
    const id = message?.key?.id;
    if (typeof id !== 'string' || id === '') return false;
    if (seenIds.has(id)) return true;
    seenIds.add(id);
    if (seenIds.size > MAX_SEEN) seenIds.delete(seenIds.values().next().value);
    return false;
  }

  function isHistory(message, type) {
    if (type !== 'notify') return true;
    const ts = messageTimestampSeconds(message);
    return ts !== null && ts < historyLimitSeconds;
  }

  async function store(message, text, outcome) {
    if (!journal) return;
    try {
      const { isReply, quotedText, quotedId } = extractQuoted(message.message);
      const tu = quotedText !== null && quotedText !== undefined && citationRefusee(message);
      await journal.record({
        author: message.key?.participant ?? message.participant ?? null,
        messageId: message.key?.id,
        timestampSeconds: messageTimestampSeconds(message),
        text,
        isReply,
        quotedText: tu ? null : quotedText,
        quotedId,
        keyword: hasChoreKeyword(text),
        outcome
      });
    } catch {
      // Le journal gère et signale ses propres erreurs ; l'observation continue.
    }
  }

  async function storeReaction(message, reaction) {
    if (!journal) return;
    try {
      await journal.recordReaction({
        author: message.key?.participant ?? message.participant ?? null,
        reactionId: message.key?.id,
        timestampSeconds: messageTimestampSeconds(message),
        senderMs: reaction.senderMs,
        emoji: reaction.emoji,
        removed: reaction.removed,
        invalid: reaction.invalid,
        targetId: reaction.targetId,
        targetFromBot: reaction.targetFromMe,
        targetParticipant: reaction.targetParticipant
      });
    } catch {
      // Le journal gère et signale ses propres erreurs ; l'observation continue.
    }
  }

  async function classifyText(text) {
    let result;
    try {
      result = await classifier.classify(text);
    } catch {
      result = { ok: false, error: 'internal' };
    }
    if (!result?.ok) {
      const error = result?.error ?? 'internal';
      metrics.abstained(error);
      return { status: `abstained:${error}`, outcome: { error } };
    }
    metrics.decision(result.decision, result.totalLatencyMs ?? result.modelLatencyMs);
    // Observation : aucune action, quelle que soit la décision. UNCERTAIN est ignoré.
    return {
      status: `observed:${result.decision}`,
      outcome: { decision: result.decision, confidence: result.confidence, route: result.route ?? null }
    };
  }

  function enqueue(message, text) {
    if (pending >= config.maxQueue) {
      metrics.skipped('backlog');
      return store(message, text, { skipped: 'backlog' }).then(() => 'skipped:backlog');
    }
    pending += 1;
    const run = queue.then(async () => {
      const { status, outcome } = await classifyText(text);
      await store(message, text, outcome);
      return status;
    });
    queue = run.catch(() => {}).finally(() => { pending -= 1; });
    return run;
  }

  function handleMessage(message, type) {
    // 1. Groupe autorisé
    const jid = message?.key?.remoteJid;
    if (typeof jid !== 'string' || jid !== groupId) return Promise.resolve('ignored:other_chat');

    // 2. Messages du bot
    if (message.key.fromMe) {
      if (config.observationEnabled) metrics.skipped('from_me');
      return Promise.resolve('skipped:from_me');
    }

    // 3. Historique
    if (isHistory(message, type)) {
      if (config.observationEnabled) metrics.skipped('history');
      return Promise.resolve('skipped:history');
    }

    if (!config.observationEnabled) return Promise.resolve('ignored:observation_disabled');

    // Aucun compteur non plus, rien n'est tiré de ce message.
    if (ignorer(message)) return Promise.resolve('skipped:consent');

    // Message déjà reçu (relivraison) : ni reclassé, ni recompté, ni réenregistré.
    if (alreadySeen(message)) {
      metrics.skipped('duplicate');
      return Promise.resolve('skipped:duplicate');
    }

    // Réaction : ni message ni texte à classer.
    const reaction = extractReaction(message.message);
    if (reaction) {
      metrics.reaction({ removed: reaction.removed, invalid: reaction.invalid, targetFromBot: reaction.targetFromMe });
      return storeReaction(message, reaction).then(() => 'observed:reaction');
    }
    metrics.groupMessage();

    // 4. Texte uniquement
    const text = extractText(message.message);
    if (text === null) {
      metrics.skipped('non_text');
      return Promise.resolve('skipped:non_text');
    }
    if (text.trim() === '') {
      metrics.skipped('empty');
      return Promise.resolve('skipped:empty');
    }
    if (text.length > config.maxTextChars) {
      metrics.skipped('too_long');
      return store(message, text, { skipped: 'too_long' }).then(() => 'skipped:too_long');
    }

    // 5–8
    return enqueue(message, text);
  }

  async function handleUpsert(event) {
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    return Promise.all(messages.map((m) => handleMessage(m, event?.type)));
  }

  return Object.freeze({ handleUpsert, handleMessage, idle: () => queue });
}
