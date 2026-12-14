// Délai avant de se reconnecter à WhatsApp après une coupure.
// 1er échec : 5 s, puis le délai double à chaque échec consécutif, plafonné à 10 min.
// Le compteur repart à zéro dès qu'une connexion aboutit (voir index.js).
// But : ne jamais se reconnecter en boucle serrée quand WhatsApp refuse la connexion

export const RECONNECT_BASE_MS = 5_000;
export const RECONNECT_MAX_MS = 10 * 60_000;

export function reconnectDelay(failures) {
  const n = Math.max(1, Math.floor(failures));
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(n - 1, 20));
}
