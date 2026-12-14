// Installation : relie le numéro de l'agent (QR code) puis affiche ses groupes
// avec leur identifiant, à recopier dans WHATSAPP_GROUP_ID.
//
// À lancer uniquement quand l'agent est arrêté : WhatsApp n'accepte pas deux
// connexions avec la même session. N'envoie aucun message.
//
//   docker compose run --rm ai-agent node src/listGroups.js

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

const AUTH_PATH = '/app/data/whatsapp-session';

async function connect(attempt = 1) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_PATH);
  const socket = makeWASocket({ auth: state, logger: pino({ level: 'silent' }) });

  socket.ev.on('creds.update', saveCreds);
  socket.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr) {
      console.log('Scanne ce QR code avec le numéro de l\'agent :');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      const groups = await socket.groupFetchAllParticipating();
      for (const group of Object.values(groups)) {
        console.log(`${group.id}  ${group.subject}`);
      }
      process.exit(0);
    }

    // WhatsApp ferme la connexion une fois après le premier scan.
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.restartRequired && attempt < 3) {
        connect(attempt + 1);
        return;
      }
      console.error('Connexion fermée, relance la commande.');
      process.exit(1);
    }
  });
}

await connect();
