// Filtre déterministe du groupe (phase 6, étape E5), règles G0 à G6 du plan §5.
//
// Ce module est PUR : aucune lecture de base, aucun envoi, aucun réseau, aucun
// import de agentRuntime.js. Les faits qui demandent la base (signal ouvert,
// tâche du grand ménage ouverte, message du bot) et l'auteur résolu par
// resolveGroupAuthor (groupIdentity.js) sont fournis par l'appelant, ce qui
// rend chaque règle testable seule. L'état en mémoire (limites horaires,
// dédoublonnage, messages retenus) est confiné à createGateState : il ne
// conserve aucun texte, seulement des identifiants de messages et des heures,
// et ne survit pas à un redémarrage.
//
// Aucune phrase de déclaration n'est codée ici : le lexique de mots-clés et les
// seuils viennent de config/group_gate.json (« proposition à valider »). Le
// code décide si un message PEUT partir chez Gemini ; Gemini comprend le
// langage naturel ; le code décide de l'identité, des droits et des outils.
//
// Règles, dans l'ordre ; toute règle non satisfaite donne « ignoré », compté
// par motif (sans texte, sans numéro) :
//   G0  type notify, pas fromMe, pas écrit par le bot (C10), pas
//       d'historique, pas de relivraison ;
//   G1  auteur reconnu par resolveGroupAuthor ;
//   G2  texte saisi seulement (ni légende, ni vocal, ni réaction, ni transféré) ;
//   G3  1 à 500 caractères, aucune URL ;
//   G4  a. mention du bot, b. réponse à un message du bot, c1. lexique,
//       c2. verbe de fin + signal ouvert ou tâche ouverte, d. suite du même
//       auteur dans les 10 minutes ou réponse à un message retenu ;
//   G5  20 retenus par heure et par auteur, 60 par heure pour le groupe
//       (messages passifs) ; limite de sécurité distincte pour une mention ou
//       une réponse au bot (C10, « proposition à valider ») ;
//   G6  ce qui part chez Google : le seul texte retenu (mentions et numéros
//       remplacés), le prénom fourni par le code, l'historique du même auteur
//       des 10 dernières minutes.

import { readFileSync } from 'node:fs';

import { scrubMentions } from './observation/journal.js';

export const GROUP_GATE_FILE =
  process.env.HOUSEKEEPER_GROUP_GATE_FILE || '/app/config/group_gate.json';

// Interrupteur en base (ob_switches), éteint par défaut.
export const GROUP_GATE_SWITCH = 'group.gate';

// Liste blanche des outils du groupe : écriture
// limitée aux déclarations, signalements et annulations, plus la lecture.
// Aucune préférence de rappel, aucune mémoire.
export const GROUP_WRITE_TOOL_NAMES = Object.freeze(new Set([
  'declare_turn_done',
  'signal_turn_needed',
  'cancel_done_declaration',
  'declare_my_cleaning_task_done',
  'attest_cleaning_task_done',
  // F6 : décisions du foyer. Déclarés seulement si decisions.notes (et
  // decisions.rules pour answer_rule_proposal) est allumé ; dans le groupe la
  // visibilité est toujours « foyer ».
  'record_decision',
  'revoke_decision',
  'answer_rule_proposal',
  // F7a : échanges entre colocataires. Même si ces noms sont ici, le runtime ne les
  // déclare et l'exécution ne les accepte dans le groupe que si
  // agreements.group est allumé (éteint par défaut, les échanges se font en privé).
  'propose_exchange',
  'answer_exchange',
  'cancel_exchange',
  // C3 : remplacement et contestation, même condition agreements.group.
  'declare_cleaning_done_for_other',
  'contest_cleaning_attestation',
  // E04 T3 : réponse à la question du groupe quand personne n'a pris le tour. Déclaré seulement si la fonction
  // remplacants est allumée, et exécuté seulement par un destinataire de la demande.
  'answer_replacement_request'
]));

export const GROUP_READ_TOOL_NAMES = Object.freeze(new Set([
  'get_current_datetime',
  'get_cleaning_tasks',
  'get_task_counts',
  'get_household_turns',
  'get_handbook_text',
  // E18 : recherche dans l'historique, lecture seule. Déclarée seulement si
  // memory.search est allumé ; la portée (groupe) est fixée par le code.
  'search_history',
  // F6 : décisions du foyer seulement (jamais une décision privée).
  'list_decisions',
  // F7a : seulement les échanges où l'auteur est proposant ou votant.
  'list_my_exchanges'
]));

export const GROUP_TOOL_NAMES = Object.freeze(new Set([
  ...GROUP_WRITE_TOOL_NAMES,
  ...GROUP_READ_TOOL_NAMES
]));

// ============================================================
// CONFIGURATION
// ============================================================

export class GateConfigError extends Error {}

// C10 : limite de sécurité des messages adressés directement au bot (mention
// ou réponse à l'un de ses messages), distincte de la limite G5 des messages
// passifs. Valeurs de config/group_gate.json (« proposition à valider ») ;
// ces valeurs ne servent que si le fichier ne les donne pas.
export const DEFAULT_DIRECT_LIMITS = Object.freeze({ author: 10, group: 20 });

// Motifs G4 qui désignent un message adressé au bot.
export const DIRECT_REASONS = Object.freeze(['a_mention', 'b_reply_bot']);

// E03 lot 2 (B2) : portée de la règle d (suite du même auteur), clé facultative g4.followup_scope.
//  - absente ou tout_retenu : comportement d'avant (tout message retenu ouvre une suite de followup_minutes) ;
//  - question_ou_citation : la suite ne vaut qu'après une question de l'agent à cet auteur, ou pour une réponse à un
//    message retenu ; dans cette variante seulement, la règle c2 compte aussi un tour du jour de l'auteur.
// Éteinte tant que la clé n'est pas posée dans config/group_gate.json.
// E07 story 7.2, option 2 (décision du 31/12) : la variante retient aussi « annule » écrit dans les minutes qui suivent
// un message retenu de la même personne, donc juste après un ✅. La valeur question_ou_citation_et_annule la demande ;
// une image d'avant ne la connaît pas et garde son comportement, jamais le tri strict sans cette règle.
export const FOLLOWUP_SCOPES = Object.freeze([
  'tout_retenu', 'question_ou_citation', 'question_ou_citation_et_annule'
]);
const ANNULATION = /(^|[^a-z])annul(e|es|er|ez|ee|ees|ation)?($|[^a-z])/;

export function followupScope(config) {
  return String(config?.g4?.followup_scope).startsWith('question_ou_citation') &&
    FOLLOWUP_SCOPES.includes(config.g4.followup_scope)
    ? 'question_ou_citation' : 'tout_retenu';
}

// Copie de la configuration avec la variante, pour mesurer ce qu'elle aurait décidé (mesures_tri).
export function withVariantScope(config) {
  return { ...config, g4: { ...config.g4, followup_scope: 'question_ou_citation' } };
}

export function directLimits(config) {
  return {
    author: config?.g5?.direct_per_author_per_hour ?? DEFAULT_DIRECT_LIMITS.author,
    group: config?.g5?.direct_per_group_per_hour ?? DEFAULT_DIRECT_LIMITS.group
  };
}

function ensure(condition, message) {
  if (!condition) throw new GateConfigError(message);
}

const positiveInt = (value) => Number.isInteger(value) && value > 0;
const wordList = (list) => Array.isArray(list) && list.length > 0 &&
  list.every((item) => typeof item === 'string' && item.trim() !== '');

export function validateGateConfig(config) {
  ensure(config && typeof config === 'object' && !Array.isArray(config),
    'group_gate.json doit être un objet.');

  ensure(Number.isInteger(config.g0?.history_grace_seconds) &&
    config.g0.history_grace_seconds >= 0, 'g0.history_grace_seconds invalide.');

  ensure(positiveInt(config.g3?.min_chars), 'g3.min_chars invalide.');
  ensure(positiveInt(config.g3?.max_chars) && config.g3.max_chars >= config.g3.min_chars,
    'g3.max_chars invalide.');
  ensure(typeof config.g3?.block_urls === 'boolean', 'g3.block_urls invalide.');
  ensure(wordList(config.g3?.url_tlds), 'g3.url_tlds invalide.');

  ensure(wordList(config.g4?.lexicon), 'g4.lexicon invalide.');
  ensure(wordList(config.g4?.completion_verbs), 'g4.completion_verbs invalide.');
  ensure(positiveInt(config.g4?.need_open_hours), 'g4.need_open_hours invalide.');
  ensure(positiveInt(config.g4?.followup_minutes), 'g4.followup_minutes invalide.');
  // Clé facultative : une valeur inconnue ne rend pas le filtre inactif, elle retombe sur tout_retenu (comportement
  // d'avant, voir followupScope) avec un avertissement.
  if (config.g4.followup_scope !== undefined && !FOLLOWUP_SCOPES.includes(config.g4.followup_scope)) {
    console.warn('⚠️ Filtre du groupe : g4.followup_scope inconnu, comportement d\'avant (tout_retenu).');
  }

  ensure(positiveInt(config.g5?.per_author_per_hour), 'g5.per_author_per_hour invalide.');
  ensure(positiveInt(config.g5?.per_group_per_hour), 'g5.per_group_per_hour invalide.');

  // C10 : limites de sécurité des messages adressés directement au bot
  // (facultatives, valeurs par défaut ci-dessus si absentes).
  for (const name of ['direct_per_author_per_hour', 'direct_per_group_per_hour']) {
    ensure(config.g5[name] === undefined || positiveInt(config.g5[name]), `g5.${name} invalide.`);
  }

  ensure(positiveInt(config.g6?.history_minutes), 'g6.history_minutes invalide.');
  ensure(positiveInt(config.g6?.text_replies_per_hour), 'g6.text_replies_per_hour invalide.');

  return config;
}

// Le fichier par défaut est relu à l'appel (même valeur qu'avant en service ; les essais peuvent le changer).
export function loadGateConfig(file = process.env.HOUSEKEEPER_GROUP_GATE_FILE || GROUP_GATE_FILE) {
  return validateGateConfig(JSON.parse(readFileSync(file, 'utf8')));
}

// ============================================================
// TEXTE : NORMALISATION ET MOTS ENTIERS
// ============================================================

// Minuscules, accents retirés, apostrophes et tirets ramenés à l'espace :
// « Lave-Vaisselle » et « lave vaisselle » sont le même mot du lexique.
export function foldText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[-‐‑–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BOUNDARY_BEFORE = '(?<![\\p{L}\\p{N}])';
const BOUNDARY_AFTER = '(?![\\p{L}\\p{N}])';

function wordRegExp(words, flags = 'u') {
  return new RegExp(
    `${BOUNDARY_BEFORE}(?:${words.map(escapeRegExp).join('|')})${BOUNDARY_AFTER}`, flags
  );
}

const compiled = new WeakMap();

// Expressions compilées une fois par configuration.
function compile(config) {
  let entry = compiled.get(config);

  if (!entry) {
    // Plus long d'abord : « salle de bain » avant « salle ».
    const byLength = (a, b) => b.length - a.length;
    const lexicon = [...new Set(config.g4.lexicon.map(foldText))].sort(byLength);
    const verbs = [...new Set(config.g4.completion_verbs.map(
      (verb) => verb.normalize('NFC').toLowerCase()
    ))].sort(byLength);
    const tlds = config.g3.url_tlds.map((tld) => tld.toLowerCase());

    entry = {
      lexicon: wordRegExp(lexicon),
      verbs: wordRegExp(verbs),
      scheme: /(?:https?:\/\/|www\.)\S+/iu,
      domain: new RegExp(
        `(?<![\\p{L}\\p{N}@.])(?:[a-z0-9-]+\\.)+(?:${tlds.map(escapeRegExp).join('|')})` +
        `${BOUNDARY_AFTER}`, 'iu'
      )
    };

    compiled.set(config, entry);
  }

  return entry;
}

// Vrai si le texte contient un terme du lexique (c1).
export function matchesLexicon(text, config) {
  return compile(config).lexicon.test(foldText(text));
}

// Vrai si le texte contient un verbe de fin (c2), accents respectés.
export function matchesCompletionVerb(text, config) {
  return compile(config).verbs.test(String(text ?? '').normalize('NFC').toLowerCase());
}

export function containsUrl(text, config) {
  const { scheme, domain } = compile(config);
  const value = String(text ?? '');

  return scheme.test(value) || domain.test(value);
}

// G6 : ce qui part chez Google. Les mentions « @numéro » deviennent « @membre »
// (même remplacement que le journal local) et toute suite de 9 chiffres ou
// plus devient « [numéro] ». Ni numéro ni identifiant ne partent.
export function sanitizeForGemini(text) {
  return scrubMentions(String(text ?? ''))
    .replace(/\+?\d{9,}/g, '[numéro]')
    .trim();
}

// ============================================================
// LECTURE DU MESSAGE
// ============================================================

// 123456:7@s.whatsapp.net -> 123456@s.whatsapp.net (appareil ignoré).
export function normalizeJid(jid) {
  return typeof jid === 'string' ? jid.replace(/:\d+@/, '@') : '';
}

function unwrap(content) {
  let current = content;

  for (let i = 0; i < 3; i += 1) {
    const inner = current?.ephemeralMessage?.message;

    if (!inner || typeof inner !== 'object') break;

    current = inner;
  }

  return current;
}

// Lit un message Baileys sans rien télécharger. kind : « text », « reaction »
// ou « not_text » (légende de média, vocal, image, message système…).
// Seuls conversation et extendedTextMessage.text sont du texte saisi : une
// légende d'image ou de vidéo n'en est pas (G2).
//
// options.voiceText (vocaux, interrupteur voice.transcribe) : texte transcrit
// d'un message audio. Il est lu comme un texte saisi, avec les métadonnées du
// vocal (mentions, message cité, transfert), pour passer par exactement les
// mêmes règles que le texte. Sans voiceText, ou pour tout autre message, le
// comportement est inchangé : un vocal reste « not_text ».
export function readGroupMessage(message, options = {}) {
  const content = unwrap(message?.message);

  if (!content || typeof content !== 'object') return { kind: 'not_text' };

  if (
    typeof options?.voiceText === 'string' &&
    content.audioMessage && typeof content.audioMessage === 'object'
  ) {
    const voiceContext = content.audioMessage.contextInfo &&
      typeof content.audioMessage.contextInfo === 'object'
      ? content.audioMessage.contextInfo : {};
    const present = (value) => (typeof value === 'string' && value !== '' ? value : null);

    return {
      kind: 'text',
      voice: true,
      text: options.voiceText,
      forwarded: voiceContext.isForwarded === true || Number(voiceContext.forwardingScore) > 0,
      mentioned: Array.isArray(voiceContext.mentionedJid)
        ? voiceContext.mentionedJid.filter((jid) => typeof jid === 'string').map(normalizeJid)
        : [],
      quotedId: present(voiceContext.stanzaId),
      quotedParticipant: normalizeJid(voiceContext.participant) || null
    };
  }

  if (content.reactionMessage) return { kind: 'reaction' };

  const extended = content.extendedTextMessage;
  const text =
    typeof content.conversation === 'string' ? content.conversation :
      typeof extended?.text === 'string' ? extended.text : null;

  if (text === null) return { kind: 'not_text' };

  const context = extended?.contextInfo && typeof extended.contextInfo === 'object'
    ? extended.contextInfo : {};
  const mentioned = Array.isArray(context.mentionedJid)
    ? context.mentionedJid.filter((jid) => typeof jid === 'string').map(normalizeJid)
    : [];
  const nonEmpty = (value) => (typeof value === 'string' && value !== '' ? value : null);

  return {
    kind: 'text',
    text,
    // contextInfo.isForwarded ou forwardingScore > 0 : message transféré.
    forwarded: context.isForwarded === true || Number(context.forwardingScore) > 0,
    mentioned,
    quotedId: nonEmpty(context.stanzaId),
    quotedParticipant: normalizeJid(context.participant) || null
  };
}

// ============================================================
// ÉTAT EN MÉMOIRE (aucun texte, jamais écrit)
// ============================================================

const HOUR_MS = 60 * 60 * 1000;
const MAX_REMEMBERED = 2000;

export function createGateState(config) {
  const seen = new Set();
  const retainedIds = new Set();
  const lastRetained = new Map(); // auteur -> heure (ms) du dernier message retenu
  const asked = new Map();        // B2 : auteur -> heure (ms) de la dernière question de l'agent
  const perAuthor = new Map();    // auteur -> heures (ms) des messages retenus
  const perAuthorDirect = new Map(); // C10 : idem, messages adressés au bot
  let perGroupDirect = [];
  let perGroup = [];
  let replies = [];

  const recent = (list, nowMs) => list.filter((t) => nowMs - t < HOUR_MS);

  function remember(set, id) {
    set.add(id);

    if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value);
  }

  return Object.freeze({
    // Vrai si cet identifiant a déjà été vu (relivraison) ; le mémorise sinon.
    markSeen(id) {
      if (typeof id !== 'string' || id === '') return false;
      if (seen.has(id)) return true;

      remember(seen, id);
      return false;
    },

    // d : le même auteur a eu un message retenu il y a moins de N minutes.
    followupActive(author, nowMs) {
      const last = lastRetained.get(author);

      return last !== undefined && nowMs - last < config.g4.followup_minutes * 60 * 1000;
    },

    // C6 : le bot vient de poser une question à cet auteur ; sa réponse dans
    // les minutes qui suivent compte comme une suite (d).
    noteFollowup(author, nowMs) {
      lastRetained.set(author, nowMs);
      asked.set(author, nowMs);
    },

    // B2 : l'agent a écrit une question à cet auteur (réponse se terminant par « ? » ou question de désambiguïsation).
    // Ne touche pas à la règle d'avant (lastRetained) : seule la variante lit cette trace.
    noteQuestion(author, nowMs) {
      asked.set(author, nowMs);
    },

    // B2 : le bot a posé une question à cet auteur il y a moins de N minutes (variante question_ou_citation).
    askedActive(author, nowMs) {
      const last = asked.get(author);

      return last !== undefined && nowMs - last < config.g4.followup_minutes * 60 * 1000;
    },

    // d : le message cité est un message retenu.
    isRetainedId(id) {
      return typeof id === 'string' && retainedIds.has(id);
    },

    // G5 : messages retenus dans l'heure écoulée.
    counts(author, nowMs) {
      return {
        author: recent(perAuthor.get(author) || [], nowMs).length,
        group: recent(perGroup, nowMs).length
      };
    },

    // C10 : messages adressés au bot retenus dans l'heure écoulée (compteurs
    // séparés de ceux de G5 : une mention ne consomme pas la limite passive).
    directCounts(author, nowMs) {
      return {
        author: recent(perAuthorDirect.get(author) || [], nowMs).length,
        group: recent(perGroupDirect, nowMs).length
      };
    },

    // direct : message adressé au bot (mention ou réponse), compté à part.
    noteRetained(author, id, nowMs, direct = false) {
      if (direct) {
        perAuthorDirect.set(author, [...recent(perAuthorDirect.get(author) || [], nowMs), nowMs]);
        perGroupDirect = [...recent(perGroupDirect, nowMs), nowMs];
      } else {
        perAuthor.set(author, [...recent(perAuthor.get(author) || [], nowMs), nowMs]);
        perGroup = [...recent(perGroup, nowMs), nowMs];
      }

      lastRetained.set(author, nowMs);

      if (typeof id === 'string' && id !== '') remember(retainedIds, id);
    },

    // Plafond de réponses texte du groupe (G6, 6 par heure proposées).
    canReply(nowMs) {
      return recent(replies, nowMs).length < config.g6.text_replies_per_hour;
    },

    noteReply(nowMs) {
      replies = [...recent(replies, nowMs), nowMs];
    }
  });
}

// ============================================================
// MODE ET OUVERTURE DU « LIVE »
// ============================================================

// `live` ne part chez Gemini que si les TROIS conditions sont réunies : groupe
// activé, mode live, interrupteur group.gate allumé. L'agent fixe les deux
// premières ; l'interrupteur (fonction conversation_groupe) décide.
// Dans tous les autres cas, rien ne part (le mode live à moitié ouvert se
// comporte comme shadow : décision comptée, aucun appel, aucune réponse).
export function groupLiveState({ mode, groupEnabled, switchOn }) {
  if (mode !== 'live') return { live: false, closedReason: null };
  if (groupEnabled !== true) return { live: false, closedReason: 'group_env_off' };
  if (switchOn !== true) return { live: false, closedReason: 'switch_off' };

  return { live: true, closedReason: null };
}

// ============================================================
// ÉVALUATION G0 à G6
// ============================================================

const AUTHOR_REASONS = ['from_me', 'ambiguous', 'conflict', 'lid_unmapped', 'unknown'];

function ignored(reason) {
  return { retained: false, reason };
}

// input :
//   type, fromMe, timestampSeconds, startedAtMs, duplicate  (G0)
//   author     résultat de resolveGroupAuthor                (G1)
//   content    résultat de readGroupMessage                  (G2, G3)
//   mentionsBot, repliesToBot, repliesToRetained, followup   (G4 a, b, d)
//   facts      { openNeed(): boolean, openCleaningTask(): boolean } (G4 c2)
//   counts     { author, group } messages retenus dans l'heure (G5)
//   fromBot    l'auteur du message est le bot lui-même (C10, aucune boucle)
//   directCounts { author, group } messages adressés au bot dans l'heure (C10)
// Retourne { retained, reason, direct?, text? } ; text (G6) seulement si
// retenu ; direct vaut true seulement pour une mention ou une réponse au bot.
export function evaluateGate(input, config) {
  // G0
  if (input.fromMe === true) return ignored('g0_from_me');

  // C10 : jamais de réaction à un message écrit par le bot lui-même.
  if (input.fromBot === true) return ignored('g0_from_bot');

  // « append » : message arrivé pendant une coupure ; l'âge est contrôlé
  // juste après.
  if (input.type !== 'notify' && input.type !== 'append') return ignored('g0_not_notify');

  const ts = input.timestampSeconds;

  if (
    Number.isFinite(ts) && Number.isFinite(input.startedAtMs) &&
    ts * 1000 < input.startedAtMs - config.g0.history_grace_seconds * 1000
  ) {
    return ignored('g0_history');
  }

  if (input.duplicate === true) return ignored('g0_duplicate');

  // G1
  const author = input.author;

  if (!author?.ok) {
    const reason = AUTHOR_REASONS.includes(author?.reason) ? author.reason : 'unknown';

    return ignored(`g1_${reason}`);
  }

  // G2
  const content = input.content;

  if (content?.kind === 'reaction') return ignored('g2_reaction');
  if (content?.kind !== 'text') return ignored('g2_not_text');
  if (content.forwarded) return ignored('g2_forwarded');

  // G3
  const text = content.text.trim();
  const length = [...text].length;

  if (length < config.g3.min_chars) return ignored('g3_empty');
  if (length > config.g3.max_chars) return ignored('g3_too_long');
  if (config.g3.block_urls && containsUrl(text, config)) return ignored('g3_url');

  // G4
  let reason = null;
  const variant = followupScope(config) === 'question_ou_citation';

  if (input.mentionsBot === true) reason = 'a_mention';
  else if (input.repliesToBot === true) reason = 'b_reply_bot';
  else if (matchesLexicon(text, config)) reason = 'c1_lexicon';
  else if (
    matchesCompletionVerb(text, config) &&
    (input.facts?.openNeed?.() === true || input.facts?.openCleaningTask?.() === true ||
      (variant && input.facts?.openTurnToday?.() === true))
  ) {
    reason = 'c2_completion';
  } else if (
    (variant ? input.asked === true : input.followup === true) || input.repliesToRetained === true ||
    (variant && input.followup === true && ANNULATION.test(foldText(text)))
  ) {
    reason = 'd_followup';
  }

  if (!reason) return ignored('g4_no_match');

  // G5. Un message adressé au bot (mention, réponse) a sa propre limite de
  // sécurité ; les limites G5 ne s'appliquent qu'aux messages passifs.
  const direct = DIRECT_REASONS.includes(reason);

  if (direct) {
    const limits = directLimits(config);
    const used = input.directCounts || { author: 0, group: 0 };

    if (used.author >= limits.author) return ignored('g5_rate_direct_author');
    if (used.group >= limits.group) return ignored('g5_rate_direct_group');
  } else {
    const counts = input.counts || { author: 0, group: 0 };

    if (counts.author >= config.g5.per_author_per_hour) return ignored('g5_rate_author');
    if (counts.group >= config.g5.per_group_per_hour) return ignored('g5_rate_group');
  }

  // G6 : le seul texte retenu, nettoyé.
  return {
    retained: true,
    reason,
    ...(direct ? { direct: true } : {}),
    text: sanitizeForGemini(text)
  };
}
