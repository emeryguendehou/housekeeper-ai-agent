// Verrous du mode observation : ni envoi WhatsApp, ni appel Gemini.

export class ObservationViolation extends Error {
  constructor(action) {
    super(`Action interdite en mode observation : ${action}`);
    this.name = 'ObservationViolation';
    this.action = action;
  }
}

// Méthodes publiques de Baileys qui émettent quelque chose vers WhatsApp (messages, accusés de
// lecture, présence, modifications de groupe ou de profil). Baileys n'utilise pas ces propriétés en
// interne (il garde ses propres références), donc les remplacer ne gêne pas la réception.
export const OUTBOUND_METHODS = Object.freeze([
  'sendMessage',
  'relayMessage',
  'sendReceipt',
  'sendReceipts',
  'readMessages',
  'sendPresenceUpdate',
  'presenceSubscribe',
  'sendPeerDataOperationMessage',
  'chatModify',
  'star',
  'addOrEditContact',
  'removeContact',
  'updateBlockStatus',
  'updateProfileStatus',
  'updateProfileName',
  'updateProfilePicture',
  'removeProfilePicture',
  'groupCreate',
  'groupLeave',
  'groupUpdateSubject',
  'groupUpdateDescription',
  'groupParticipantsUpdate',
  'groupSettingUpdate',
  'groupToggleEphemeral',
  'groupInviteCode',
  'groupRevokeInvite',
  'groupAcceptInvite',
  'rejectCall',
  'offerCall',
  'updateMediaMessage'
]);

export function lockOutbound(socket, onViolation = () => {}) {
  for (const name of OUTBOUND_METHODS) {
    if (!(name in socket)) continue;
    Object.defineProperty(socket, name, {
      configurable: false,
      enumerable: true,
      writable: false,
      value: () => {
        onViolation(`whatsapp.${name}`);
        throw new ObservationViolation(`whatsapp.${name}`);
      }
    });
  }
  return socket;
}

// Point de passage unique vers Gemini. Dans cette phase il n'existe aucun client Gemini, aucune clé
// et aucun chemin de code qui l'appelle : la passerelle refuse systématiquement.
export function createForwardingGateway(onViolation = () => {}) {
  return Object.freeze({
    forwardToGemini() {
      onViolation('gemini.forward');
      throw new ObservationViolation('gemini.forward');
    }
  });
}

// Hôtes d'API Gemini / Google AI refusés par le `fetch` global, même si un futur code tentait de les
// appeler directement. Les autres hôtes (médias WhatsApp utilisés par Baileys) ne sont pas affectés.
const DENIED_HOST_PATTERNS = [
  /(^|\.)generativelanguage\.googleapis\.com$/i,
  /(^|[.-])aiplatform\.googleapis\.com$/i, // y compris les points régionaux (europe-west1-aiplatform…)
  /(^|\.)aistudio\.google\.com$/i,
  /(^|\.)gemini\.google\.com$/i
];

export function isDeniedHost(hostname) {
  return DENIED_HOST_PATTERNS.some((re) => re.test(hostname));
}

function requestHostname(input) {
  try {
    if (typeof input === 'string') return new URL(input).hostname;
    if (input instanceof URL) return input.hostname;
    if (input && typeof input.url === 'string') return new URL(input.url).hostname;
  } catch {
    return null;
  }
  return null;
}

export function installEgressGuard(target = globalThis, onViolation = () => {}) {
  const original = target.fetch;
  if (typeof original !== 'function' || original.__observationGuard) return target.fetch;
  const guarded = function guardedFetch(input, init) {
    const host = requestHostname(input);
    if (host && isDeniedHost(host)) {
      onViolation('gemini.fetch');
      return Promise.reject(new ObservationViolation('gemini.fetch'));
    }
    return original.call(this, input, init);
  };
  Object.defineProperty(guarded, '__observationGuard', { value: true });
  target.fetch = guarded;
  return guarded;
}
