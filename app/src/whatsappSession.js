// Session WhatsApp (E01, AD-11) : seule la connexion est recréée après une
// coupure. L'agent, ses minuteries et le transport de production sont créés une
// fois par index.js et passent par cette session.
//
// Une seule minuterie de reconnexion. Appareil déconnecté (loggedOut) : la
// session s'arrête, le processus reste en vie, aucune boucle.

import { reconnectDelay } from './reconnect.js';
import { TransportIndisponibleError } from './waSortie.js';

// creerSocket : async () => ({ socket, send }), où send est le seul envoi
// autorisé de cette connexion. onMessages(event), onOpen(), onClose(code),
// onQr(qr).
export function createWhatsAppSession({
  creerSocket,
  codeDeconnecte,
  onMessages = () => {},
  onOpen = () => {},
  onClose = () => {},
  onQr = () => {},
  delai = reconnectDelay,
  setTimer = setTimeout,
  logger = console
}) {
  let connection = null;
  let open = false;
  let timer = null;
  let failures = 0;
  let stopped = false;

  function planifier() {
    if (timer || stopped) return;

    failures += 1;

    timer = setTimer(() => {
      timer = null;

      demarrer().catch((error) => {
        logger.error('❌ Erreur de reconnexion :', error.message);
        planifier();
      });
    }, delai(failures));
  }

  function update(current, { connection: state, qr, lastDisconnect }) {
    if (qr) onQr(qr);

    if (state === 'open') {
      failures = 0;
      open = true;
      onOpen();
    }

    if (state !== 'close') return;

    const statusCode = lastDisconnect?.error?.output?.statusCode;

    logger.log('⚠️ Connexion WhatsApp fermée. Code :', statusCode ?? 'inconnu');

    connection = null;
    open = false;
    onClose(statusCode);

    if (codeDeconnecte !== undefined && statusCode === codeDeconnecte) {
      stopped = true;
      logger.log(
        '❌ Session déconnectée. Une nouvelle association est nécessaire.'
      );
      return;
    }

    if (statusCode === 405) {
      logger.log('ℹ️ Code 405 : vérifier la compatibilité Baileys.');
    }

    planifier();
  }

  async function demarrer() {
    if (stopped) return;

    const current = await creerSocket();

    connection = current;
    open = false;

    // Les événements d'une ancienne connexion sont ignorés.
    current.socket.ev.on('messages.upsert', (event) => {
      if (connection === current) onMessages(event);
    });

    current.socket.ev.on('connection.update', (value) => {
      if (connection === current) update(current, value);
    });
  }

  return Object.freeze({
    demarrer,
    ouvert: () => open,
    arretee: () => stopped,
    socket: () => connection?.socket ?? null,
    // Envoi par la connexion ouverte ; sans elle, rien n'est écrit.
    envoyer(jid, content, options) {
      if (!connection || !open) throw new TransportIndisponibleError();

      return connection.send(jid, content, options);
    }
  });
}
