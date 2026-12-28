// Filtre du groupe branché sur la base et sur le runtime (phase 6, étape E5).
//
// Les règles G0 à G6 sont dans groupGate.js (fonctions pures). Ce module
// fournit ce qui demande la base ou l'état du processus :
// - les faits de la règle c2 (signal ouvert depuis moins de 12 h, tâche du
//   grand ménage ouverte dans le cycle en cours) ;
// - la reconnaissance d'un message du bot (identifiants envoyés par le
//   runtime, livraisons du groupe de nm_delivery, identifiants du bot fournis
//   par la configuration) ;
// - les compteurs de hk_group_gate_stats (par motif, sans texte ni numéro) ;
// - l'ouverture du live : interrupteur group.gate (fonction
//   conversation_groupe) allumé en base. Sinon rien ne part chez Gemini et
//   aucune réponse n'est envoyée.
//
// Les modes : off (rien, pas même un compteur), shadow (décision calculée et
// comptée, aucun appel, aucune réponse), live (la décision peut ouvrir un appel
// Gemini, seulement pour un message retenu).
//
// Rien n'est écrit en base hors compteurs agrégés et, seulement si un interrupteur
// memory.* est allumé, la mémoire conversationnelle (E17, texte sans numéro).
// L'état (limites horaires,
// messages vus ou retenus) reste en mémoire et ne contient aucun texte.

import { basculeActive } from './tours/lecture.js';
import {
  GROUP_GATE_SWITCH,
  createGateState,
  directLimits,
  evaluateGate,
  groupLiveState,
  loadGateConfig,
  normalizeJid,
  readGroupMessage,
  validateGateConfig
} from './groupGate.js';
import { resolveGroupAuthor } from './groupIdentity.js';
import { readVoiceNote } from './voice.js';
import { messageTimestampSeconds } from './observation/extract.js';
import {
  loadEvents,
  loadSwitches,
  loadVoidIds,
  obligationTablesPresent
} from './obligations.js';
import { localDueDay, parisDay } from './productionOutboxSender.js';

const MAX_SENT_IDS = 500;

// Fonction vocaux_groupe (E03 C) : ancien nom d'interrupteur.
export const VOICE_GROUP_ALL_SWITCH = 'voice.group_all';

// Motifs d'un message qui a passé G0 à G3 sans être retenu : le texte est
// quand même gardé dans la mémoire du groupe (E17, Q-F1 acceptée).
const PASSED_G3_REASONS = new Set([
  'g4_no_match', 'g5_rate_author', 'g5_rate_group',
  'g5_rate_direct_author', 'g5_rate_direct_group'
]);
const HOUR_MS = 60 * 60 * 1000;

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// Un signal « il faut le faire » (poubelle pleine, lave-vaisselle à vider)
// ouvert : enregistré depuis moins de N heures, ni annulé, ni suivi d'un
// « fait » non annulé de la même obligation.
export function hasOpenNeed(db, nowMs, hours) {
  if (!obligationTablesPresent(db)) return false;

  // Après la bascule, les « fait » sont lus dans les tours : leurs identifiants
  // ne se comparent plus à ceux des besoins, on compare les heures.
  const bascule = basculeActive(db);
  const events = loadEvents(db);
  const voided = new Set(loadVoidIds(db));
  const since = nowMs - hours * HOUR_MS;
  const apres = (done, need) => (bascule
    ? Date.parse(done.created_at) > Date.parse(need.created_at)
    : done.id > need.id);

  return events.some((need) =>
    need.action === 'need' &&
    !voided.has(need.id) &&
    Date.parse(need.created_at) >= since &&
    !events.some((done) =>
      done.obligation === need.obligation &&
      done.action === 'done' &&
      !voided.has(done.id) &&
      apres(done, need)));
}

// L'auteur a une tâche du grand ménage ouverte (à faire ou en cours) dans le
// cycle en cours : du dimanche au samedi qui contient aujourd'hui. Les tâches
// annulées ne comptent pas.
export function hasOpenCleaningTask(db, memberName, today) {
  basculeActive(db);
  if (!memberName || !tablePresent(db, 'tm_tasks')) return false;

  const rows = db.prepare(`
    SELECT due_at FROM tm_tasks
    WHERE cleaning = 1
      AND assigned_to = ?
      AND status IN ('pending', 'in_progress')
  `).all(memberName);

  return rows.some((row) => {
    try {
      const due = localDueDay(row.due_at);
      const start = new Date(`${due}T12:00:00Z`);

      start.setUTCDate(start.getUTCDate() - 6);

      return start.toISOString().slice(0, 10) <= today && today <= due;
    } catch {
      return false;
    }
  });
}

// botJids : tableau ou fonction retournant les identifiants du bot
// (numéro et @lid), ou rien. Sans eux, la mention du bot (G4 a) et la
// réponse à un message du bot par identifiant d'auteur (G4 b) ne sont pas
// détectables ; la réponse à un message du bot reste reconnue par
// l'identifiant du message cité (livraisons du groupe, réponses envoyées).
function botJidSet(botJids) {
  const list = typeof botJids === 'function' ? botJids() : botJids;

  return new Set((Array.isArray(list) ? list : []).map(normalizeJid).filter(Boolean));
}

export function parseBotJids(value) {
  return String(value || '').split(',').map((jid) => jid.trim()).filter(Boolean);
}

export function createGroupFlow({
  db,
  mode,
  groupEnabled,
  groupJid,
  loadMembers,
  observer,
  clock = () => new Date(),
  startedAtMs = clock().getTime(),
  botJids = [],
  config = null,
  // E17 : mémoire conversationnelle (conversationMemory.js), facultative.
  memory = null
}) {
  let gateConfig = null;
  let configWarned = false;

  if (mode !== 'off') {
    try {
      gateConfig = config ? validateGateConfig(config) : loadGateConfig();
    } catch {
      // Fermé en cas de doute : sans configuration valide, rien n'est décidé.
      console.error('❌ Filtre du groupe : config/group_gate.json illisible ou invalide, filtre inactif.');
    }
  }

  const state = gateConfig ? createGateState(gateConfig) : null;
  const sentIds = new Set();

  function isBotMessageId(id) {
    if (typeof id !== 'string' || id === '') return false;
    if (sentIds.has(id)) return true;

    // Livraisons du groupe : nm_delivery (grand ménage) et, depuis l'étape E6,
    // ob_delivery (obligations). Lecture seule, table absente tolérée.
    return ['nm_delivery', 'ob_delivery'].some((table) => {
      try {
        return tablePresent(db, table) && Boolean(db.prepare(
          `SELECT 1 FROM ${table} WHERE message_id = ?`
        ).get(id));
      } catch {
        return false;
      }
    });
  }

  // C10 : le code connaît le bot par ses identifiants (numéro et @lid), lus
  // sur la connexion WhatsApp ou fournis par HOUSEKEEPER_BOT_JIDS. Seule la
  // nature des identifiants connus est journalisée (une fois, puis à chaque
  // changement), jamais leur valeur.
  let botIdsKind = null;

  function noteBotIds(bots) {
    const list = [...bots];
    const phone = list.some((jid) => jid.endsWith('@s.whatsapp.net'));
    const lid = list.some((jid) => jid.endsWith('@lid'));
    const kind = phone && lid ? 'phone_lid' : phone ? 'phone' : lid ? 'lid' : 'none';

    if (kind === botIdsKind) return;

    botIdsKind = kind;
    console.log(
      kind === 'none'
        ? '⚠️ Identifiants du bot inconnus : une mention ne sera pas reconnue ' +
          '(une réponse à un de ses messages reste reconnue).'
        : `🪪 Identifiants du bot connus (numéro ${phone ? 'oui' : 'non'}, ` +
          `lid ${lid ? 'oui' : 'non'}).`
    );
  }

  // Message déjà traité : wa_entree (hors « reçu », pas encore traité) ou
  // agent_processed (avant E01). Table absente tolérée.
  function alreadyProcessed(key) {
    const id = `${key.remoteJid}:${key.id}`;

    return [
      "SELECT 1 FROM wa_entree WHERE message_id = ? AND etat != 'reçu'",
      'SELECT 1 FROM agent_processed WHERE message_key = ?'
    ].some((sql) => {
      try {
        return Boolean(db.prepare(sql).get(id));
      } catch {
        return false;
      }
    });
  }

  // Fonction vocaux_groupe allumée (ancien nom voice.group_all) ? Relue à chaque vocal ; un doute éteint.
  function voiceGroupAll() {
    try {
      return loadSwitches(db)[VOICE_GROUP_ALL_SWITCH] === true;
    } catch {
      return false;
    }
  }

  // Les trois conditions du live, relues à chaque message (arrêt immédiat en
  // éteignant l'interrupteur).
  function liveState() {
    let switchOn = false;

    if (mode === 'live') {
      try {
        switchOn = loadSwitches(db)[GROUP_GATE_SWITCH] === true;
      } catch {
        switchOn = false;
      }
    }

    return groupLiveState({ mode, groupEnabled, switchOn });
  }

  // Décide pour un message du groupe autorisé. Retourne null (mode off,
  // configuration invalide, erreur) ou
  // { retained, reason, live, member?, text? }. Ne lève jamais.
  function decide(message, options = {}) {
    if (mode === 'off' || !gateConfig) return null;

    try {
      const key = message?.key || {};
      const nowMs = clock().getTime();
      const open = liveState();
      const statsMode = open.live ? 'live' : 'shadow';
      // Vocaux : le texte transcrit (options.voiceText) passe par le même
      // filtre que le texte ; sans lui, un vocal reste « not_text ».
      const content = readGroupMessage(message, { voiceText: options.voiceText });
      const author = resolveGroupAuthor(key, loadMembers(db));
      const authorKey = author.ok ? `m${author.member.member_id}` : null;
      const bots = botJidSet(botJids);

      noteBotIds(bots);

      // C10 : l'auteur du message est le bot lui-même (identifiants lus sur la
      // connexion) : jamais de boucle, même sans fromMe.
      const fromBot = [key.participant, key.participantAlt]
        .map(normalizeJid)
        .some((jid) => jid !== '' && bots.has(jid));

      const result = evaluateGate({
        type: options.type ?? 'notify',
        fromMe: key.fromMe === true,
        fromBot,
        timestampSeconds: messageTimestampSeconds(message),
        startedAtMs,
        duplicate: state.markSeen(key.id) || alreadyProcessed(key),
        author,
        content,
        mentionsBot: content.kind === 'text' &&
          content.mentioned.some((jid) => bots.has(jid)),
        repliesToBot: content.kind === 'text' && (
          isBotMessageId(content.quotedId) ||
          (content.quotedParticipant !== null && bots.has(content.quotedParticipant))
        ),
        repliesToRetained: content.kind === 'text' && state.isRetainedId(content.quotedId),
        followup: authorKey !== null && state.followupActive(authorKey, nowMs),
        facts: {
          openNeed: () => hasOpenNeed(db, nowMs, gateConfig.g4.need_open_hours),
          openCleaningTask: () => hasOpenCleaningTask(
            db, author.member?.name, parisDay(clock())
          )
        },
        counts: authorKey ? state.counts(authorKey, nowMs) : { author: 0, group: 0 },
        directCounts: authorKey
          ? state.directCounts(authorKey, nowMs) : { author: 0, group: 0 }
      }, gateConfig);

      // Auteur résolu (compteur E4) : seulement pour un message qui passe G0.
      if (!result.reason.startsWith('g0_')) observer.observe(message, statsMode);

      observer.count(statsMode, result.retained ? 'retained' : 'ignored', result.reason);

      // E17 : tout texte d'un auteur reconnu qui a passé G0 à G3 est gardé en
      // local, sans numéro, retenu par G4 ou non (aucun effet si les
      // interrupteurs memory.* sont éteints ou si la table est absente).
      //
      // E03 C : un texte issu d'un vocal, non retenu, n'est jamais gardé quand vocaux_groupe est allumée (il n'est ni
      // enregistré ni envoyé nulle part) ; fonction éteinte, comme avant.
      const unkeptVoice = typeof options.voiceText === 'string' && !result.retained && voiceGroupAll();

      if (
        memory && author.ok && content.kind === 'text' && key.id && !unkeptVoice &&
        (result.retained || PASSED_G3_REASONS.has(result.reason))
      ) {
        memory.recordGroup({
          authorMemberId: author.member.member_id,
          chatJid: key.remoteJid,
          messageId: key.id,
          text: content.text
        });
      }

      if (!result.retained) return { retained: false, reason: result.reason, live: false };

      state.noteRetained(authorKey, key.id, nowMs, result.direct === true);

      if (mode === 'live' && !open.live) {
        observer.count('shadow', 'closed', open.closedReason);
      }

      return {
        retained: true,
        reason: result.reason,
        // C10 : message adressé au bot (mention ou réponse à l'un de ses messages).
        direct: result.direct === true,
        live: open.live,
        member: author.member,
        // Seule la version nettoyée (G6) peut partir ; le texte brut n'est pas conservé.
        text: result.text
      };
    } catch {
      if (!configWarned) {
        configWarned = true;
        console.error('❌ Filtre du groupe : décision impossible (aucun effet).');
      }

      return null;
    }
  }

  // Vocaux dans le groupe : un vocal est-il à transcrire ? Décidé AVANT tout
  // téléchargement, sur les seules métadonnées (jamais sur le contenu) :
  // - config/voice.json group_scope doit valoir direct_only ;
  // - le filtre doit être ouvert (live) ; sinon rien ne partirait chez Gemini ;
  // - vocal de l'utilisateur et non du bot, récent, non transféré, déjà inconnu
  //   du traitement ;
  // - auteur reconnu ;
  // - le vocal répond à un message du bot ou mentionne le bot (contextInfo) ;
  // - la limite de sécurité des messages adressés au bot n'est pas atteinte.
  // Tout autre vocal du groupe reste ignoré, comme avant. Ne lève jamais, ne
  // marque rien comme vu (c'est decide() qui le fait, après la transcription).
  //
  // E03 C, fonction vocaux_groupe (ancien nom voice.group_all, éteinte par défaut) : le contrôle « répond au bot ou
  // le mentionne » est levé, tout vocal d'un auteur reconnu est transcrit en local, puis son texte passe le même
  // filtre G0 à G6 que le texte écrit. Les autres contrôles restent (portée direct_only, filtre ouvert, vocal de
  // l'utilisateur, récent, non transféré, auteur reconnu, limites par heure : celle des messages adressés au bot
  // pour un vocal adressé, celle des messages retenus pour les autres).
  function voiceEligibility(message, options = {}) {
    const no = (reason) => ({ eligible: false, reason });

    if (mode === 'off' || !gateConfig) return no('gate_off');

    try {
      if (options.scope !== 'direct_only') return no('scope_off');

      const key = message?.key || {};
      const nowMs = clock().getTime();

      if (key.fromMe === true) return no('from_me');
      if (!['notify', 'append'].includes(options.type ?? 'notify')) return no('not_notify');

      const ts = messageTimestampSeconds(message);

      if (
        Number.isFinite(ts) &&
        ts * 1000 < startedAtMs - gateConfig.g0.history_grace_seconds * 1000
      ) {
        return no('history');
      }

      if (!liveState().live) return no('gate_closed');

      const note = readVoiceNote(message);

      if (!note) return no('not_voice');
      if (note.forwarded) return no('forwarded');
      if (alreadyProcessed(key)) return no('duplicate');

      const author = resolveGroupAuthor(key, loadMembers(db));

      if (!author.ok) return no('author');

      const bots = botJidSet(botJids);

      noteBotIds(bots);

      const fromBot = [key.participant, key.participantAlt]
        .map(normalizeJid)
        .some((jid) => jid !== '' && bots.has(jid));

      if (fromBot) return no('from_bot');

      const direct =
        note.mentioned.some((jid) => bots.has(jid)) ||
        isBotMessageId(note.quotedId) ||
        (note.quotedParticipant !== null && bots.has(note.quotedParticipant));

      const all = voiceGroupAll();

      if (!direct && !all) return no('not_direct');

      const authorKey = `m${author.member.member_id}`;

      if (!direct) {
        const passive = state.counts(authorKey, nowMs);

        if (
          passive.author >= gateConfig.g5.per_author_per_hour ||
          passive.group >= gateConfig.g5.per_group_per_hour
        ) {
          return no('rate_passive');
        }

        return { eligible: true, reason: 'group_all', queueKey: `group:${authorKey}` };
      }

      const used = state.directCounts(authorKey, nowMs);
      const limits = directLimits(gateConfig);

      if (used.author >= limits.author || used.group >= limits.group) return no('rate_direct');

      return { eligible: true, reason: 'direct', queueKey: `group:${authorKey}` };
    } catch {
      return no('error');
    }
  }

  return Object.freeze({
    decide,
    voiceEligibility,
    state,
    rememberBotMessage(id) {
      if (typeof id !== 'string' || id === '') return;

      sentIds.add(id);

      if (sentIds.size > MAX_SENT_IDS) sentIds.delete(sentIds.values().next().value);
    },
    // C6 : les trois conditions du live (les réactions suivent les mêmes que
    // les déclarations écrites), et l'attente d'une réponse à une question.
    isLive: () => Boolean(gateConfig) && liveState().live,
    expectAnswer: (memberId) => state?.noteFollowup(`m${memberId}`, clock().getTime()),
    canReply: () => (state ? state.canReply(clock().getTime()) : false),
    noteReply: () => state?.noteReply(clock().getTime()),
    count: (outcome, reason, statsMode = 'live') => observer.count(statsMode, outcome, reason),
    get config() { return gateConfig; }
  });
}
