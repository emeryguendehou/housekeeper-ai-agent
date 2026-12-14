// P9 : limite de rythme des envois WhatsApp (protège le numéro du bot).
//
// Un plafond commun à TOUS les envois (réponses, réactions, messages
// programmés), sur des fenêtres glissantes. Les envois normaux restent loin des
// plafonds et partent sans attente : aucun intervalle minimal n'est ajouté. Au
// plafond d'une fenêtre courte, l'envoi attend qu'une place se libère ; si
// l'attente dépasse MAX_WAIT_MS (plafond de l'heure ou du jour), il est refusé
// et rien ne part. saturated() permet au transport de production de laisser ses
// messages « planned » au lieu de les réserver.
//
// Les compteurs vivent en mémoire (ils repartent à zéro au redémarrage).
// Aucun texte, numéro ni identifiant dans les journaux.

export const SEND_LIMITS = Object.freeze([
  Object.freeze({ windowMs: 10_000, max: 8 }),
  Object.freeze({ windowMs: 60_000, max: 20 }),
  Object.freeze({ windowMs: 3_600_000, max: 100 }),
  Object.freeze({ windowMs: 86_400_000, max: 300 })
]);

export const MAX_WAIT_MS = 60_000;

export class SendRateError extends Error {
  constructor() {
    super('Plafond de rythme d\'envoi atteint.');
    this.name = 'SendRateError';
  }
}

export function createSendLimiter({
  limits = SEND_LIMITS,
  maxWaitMs = MAX_WAIT_MS,
  clock = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console
} = {}) {
  const sent = [];
  const longest = Math.max(...limits.map((limit) => limit.windowMs));
  let queue = Promise.resolve();

  // Attente nécessaire avant le prochain envoi (0 : tout de suite).
  function delayMs() {
    const now = clock();
    let wait = 0;

    while (sent.length && sent[0] <= now - longest) sent.shift();

    for (const { windowMs, max } of limits) {
      if (sent.length >= max) {
        wait = Math.max(wait, sent[sent.length - max] + windowMs - now);
      }
    }

    return wait;
  }

  // Une place à la fois, dans l'ordre des demandes.
  function acquire() {
    const turn = queue.then(async () => {
      let waited = 0;

      for (let wait = delayMs(); wait > 0; wait = delayMs()) {
        if (waited + wait > maxWaitMs) {
          logger.warn('⛔ Envoi refusé, plafond de rythme atteint.');
          throw new SendRateError();
        }

        logger.warn(`🐢 Envoi retardé de ${Math.ceil(wait / 1000)} s (limite de rythme).`);
        await sleep(wait);
        waited += wait;
      }

      sent.push(clock());
    });

    queue = turn.catch(() => {});

    return turn;
  }

  return Object.freeze({
    acquire,
    delayMs,
    saturated: () => delayMs() > maxWaitMs,
    wrap: (send) => async (...args) => {
      await acquire();
      return send(...args);
    }
  });
}
