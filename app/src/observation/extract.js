// Extraction minimale du contenu d'un message Baileys.
//
// Seul le texte saisi est retenu (conversation / extendedTextMessage.text). Les citations
// (contextInfo.quotedMessage), légendes de médias, vocaux, images, documents et messages système sont
// ignorés : aucun média n'est téléchargé.
//
// Réactions (reactionMessage) : extractReaction() ne garde que l'émoji (vérifié strictement : jamais de
// texte libre), le fait que la réaction soit un retrait, et une référence à la cible (identifiant du
// message réagi, auteur, message du bot ou non). Rien de plus n'en est lu.

const MAX_WRAPPER_DEPTH = 3;

function unwrap(content) {
  let c = content;
  for (let i = 0; i < MAX_WRAPPER_DEPTH; i += 1) {
    const inner = c?.ephemeralMessage?.message;
    if (!inner || typeof inner !== 'object') break;
    c = inner;
  }
  return c;
}

export function messageKind(content) {
  const c = unwrap(content);
  if (!c || typeof c !== 'object') return 'autre';
  if (c.audioMessage || c.pttMessage) return 'vocal';
  if (c.imageMessage) return 'image';
  if (c.videoMessage || c.ptvMessage) return 'vidéo';
  if (c.reactionMessage) return 'réaction';
  if (typeof c.conversation === 'string' || typeof c.extendedTextMessage?.text === 'string') return 'texte';
  return 'autre';
}

export function extractText(content) {
  const c = unwrap(content);
  if (!c || typeof c !== 'object') return null;
  if (typeof c.conversation === 'string') return c.conversation;
  if (typeof c.extendedTextMessage?.text === 'string') return c.extendedTextMessage.text;
  return null;
}

// Réponse à un message du groupe : texte du message cité (texte saisi uniquement, jamais de média).
// Utilisé seulement par le journal local, pour étiqueter (« oui » n'a de sens qu'avec la question).
export function extractQuoted(content) {
  const c = unwrap(content);
  const q = c?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!q || typeof q !== 'object') return { isReply: false, quotedText: null, quotedId: null };
  // quotedId : identifiant WhatsApp du message cité ; le journal ne le garde que pseudonymisé (msg_ref).
  const stanzaId = c.extendedTextMessage.contextInfo.stanzaId;
  return {
    isReply: true,
    quotedText: extractText(q),
    quotedId: typeof stanzaId === 'string' && stanzaId !== '' ? stanzaId : null
  };
}

// Nombre Baileys : nombre, chaîne ou objet Long (protobufjs). null si illisible.
function toNumber(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (value.trim() === '') return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
  }
  if (typeof value !== 'object') return null;
  if (typeof value.toNumber === 'function') {
    const n = value.toNumber();
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value.low === 'number') {
    // Long : 32 bits bas non signés + 32 bits hauts (nécessaire pour des millisecondes).
    return typeof value.high === 'number' ? value.high * 4294967296 + (value.low >>> 0) : value.low >>> 0;
  }
  return null;
}

// Horodatage Baileys (secondes) : nombre, chaîne ou objet Long.
export function messageTimestampSeconds(message) {
  return toNumber(message?.messageTimestamp);
}

// Un émoji, éventuellement composé (peau, drapeau, séquence ZWJ), 16 points de code au plus.
const EMOJI_RE = /^[\p{Extended_Pictographic}\p{Emoji_Component}‍️]{1,16}$/u;
// Emoji_Component contient aussi les chiffres, « # » et « * » : au moins un vrai pictogramme (ou un
// indicateur régional de drapeau, ou le carré de touche U+20E3) est exigé pour qu'un texte comme « 12 »
// ne passe pas pour un émoji.
const PICTOGRAM_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u;

// Réaction à un message : { emoji, removed, invalid, targetId, targetFromMe, targetParticipant, senderMs }
// ou null si le contenu n'est pas une réaction. Un texte vide ou absent signifie « réaction retirée ».
// Un texte qui n'est pas un émoji n'est jamais conservé (emoji: null, invalid: true).
export function extractReaction(content) {
  const c = unwrap(content);
  const r = c?.reactionMessage;
  if (!r || typeof r !== 'object') return null;
  const raw = r.text;
  const removed = raw === undefined || raw === null || raw === '';
  const valid = !removed && typeof raw === 'string' && EMOJI_RE.test(raw) && PICTOGRAM_RE.test(raw);
  const key = r.key && typeof r.key === 'object' ? r.key : {};
  return {
    emoji: valid ? raw : null,
    removed,
    invalid: !removed && !valid,
    targetId: typeof key.id === 'string' && key.id !== '' ? key.id : null,
    targetFromMe: key.fromMe === true,
    targetParticipant: typeof key.participant === 'string' && key.participant !== '' ? key.participant : null,
    senderMs: toNumber(r.senderTimestampMs)
  };
}
