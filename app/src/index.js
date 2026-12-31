
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage
} from '@whiskeysockets/baileys';

import qrcode from 'qrcode-terminal';
import pino from 'pino';

import { loadObservationConfig } from './observation/config.js';
import { messageKind } from './observation/extract.js';

import {
  installEgressGuard,
  lockOutbound
} from './observation/guards.js';

import { createClassifierClient } from './observation/classifierClient.js';
import { createMetrics } from './observation/metrics.js';
import { createObserver } from './observation/observer.js';
import { createJournal } from './observation/journal.js';

import { createSendLimiter } from './sendLimiter.js';
import { createButtonTestRunner, createButtonTransport } from './doneButtons.js';
import { createTestOutboxSender } from './testOutboxSender.js';
import { createProductionOutboxSender } from './productionOutboxSender.js';
import { ARRET_ATTENTE_MS, createAgentRuntime } from './agentRuntime.js';
import { createLangfuseExporter } from './langfuse.js';
import { createWhatsAppSession } from './whatsappSession.js';
import { createFoyer } from './foyerAgent.js';

// ============================================================
// CONFIGURATION
// ============================================================

const AUTH_PATH = '/app/data/whatsapp-session';
const DB_FILE = '/app/data/housekeeper.sqlite';

const ALLOWED_GROUP_ID = process.env.WHATSAPP_GROUP_ID;

const RECEIVE_DIAGNOSTICS =
  process.env.WA_RECEIVE_DIAGNOSTICS === 'true';

const AUTHORIZED_PRIVATE_JIDS = new Set(
  (process.env.GEMINI_AGENT_PRIVATE_JIDS || '')
    .split(',')
    .map((jid) => jid.trim())
    .filter(Boolean)
);

const logger = pino({ level: 'silent' });

if (!ALLOWED_GROUP_ID) {
  console.error('❌ WHATSAPP_GROUP_ID manquant.');
  process.exit(1);
}

let observationConfig;

try {
  observationConfig = loadObservationConfig();
} catch (error) {
  console.error(
    '❌ Configuration observation invalide :',
    error.message
  );
  process.exit(1);
}

// Seul le runtime Gemini explicitement autorisé
// reçoit la capacité réseau non filtrée.
const approvedGeminiFetch = globalThis.fetch.bind(globalThis);

// Les autres modules conservent le blocage Gemini.
installEgressGuard(globalThis, (action) => {
  console.error(`🚫 Tentative bloquée : ${action}`);
});

const metrics = createMetrics({
  file: observationConfig.metricsFile
});

const classifier = createClassifierClient({
  baseUrl: observationConfig.classifierUrl,
  timeoutMs: observationConfig.classifierTimeoutMs
});

const journal = (
  observationConfig.observationEnabled &&
  observationConfig.storeMessages
)
  ? createJournal({
      dir: observationConfig.journalDir
    })
  : null;

// Notes d'observation gardées 12 mois : purge au démarrage puis chaque jour.
if (journal) {
  journal.purge();
  setInterval(() => journal.purge(), 24 * 60 * 60 * 1000).unref();
}

const observer = createObserver({
  groupId: ALLOWED_GROUP_ID,
  config: observationConfig,
  classifier,
  metrics,
  journal,
  startedAt: Date.now(),
  // E07 story 7.3 : l'observation ne lit rien d'une personne qui a refusé l'accord.
  ignorer: (message) => agent?.auteurRefuse(message) === true,
  citationRefusee: (message) => agent?.citationRefusee(message) === true
});

// ============================================================
// SESSION ET TRANSPORTS (créés une seule fois pour tout le processus)
// ============================================================

let session;
let agent;
let testSender;
let productionSender;
let buttonTest;
// E06 : accueil d'un foyer neuf, arrivées et départs (fonctions éteintes par défaut).
let foyer;

// P9 : un seul plafond de rythme pour tous les envois. La connexion est choisie
// au moment de l'envoi : la session la recrée après une coupure.
const sendLimiter = createSendLimiter();

const controlledSendMessage = sendLimiter.wrap(
  (jid, content, options) => session.envoyer(jid, content, options)
);

const isConnected = () => session.ouvert();

// Plafond de l'heure ou du jour atteint : les messages restent planned.
const canSendScheduled = () => session.ouvert() && !sendLimiter.saturated();

// Lecture seule, pour les mentions des messages du groupe (greeting.js) :
// adresse sous laquelle le groupe désigne chacun (numéro ou @lid).
async function readGroupParticipants() {
  if (!session.ouvert()) return null;

  const metadata = await session.socket().groupMetadata(ALLOWED_GROUP_ID);

  return metadata?.participants ?? null;
}

// ============================================================
// EXTRACTION DES TEXTES
// ============================================================

function extractText(content) {
  if (!content) {
    return null;
  }

  let current = content;

  // Extraire le texte éventuellement encapsulé.
  // Une limite évite une boucle sur des objets inattendus.
  for (let i = 0; i < 4; i++) {
    const nested =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.documentWithCaptionMessage?.message ||
      null;

    if (!nested) {
      break;
    }

    current = nested;
  }

  const text =
    current.conversation ||
    current.extendedTextMessage?.text ||
    current.imageMessage?.caption ||
    current.videoMessage?.caption ||
    null;

  if (typeof text !== 'string') {
    return null;
  }

  return text.trim() || null;
}

// ============================================================
// DIAGNOSTICS — AUCUN CONTENU PRIVÉ NI NUMÉRO COMPLET
// ============================================================

function jidType(jid) {
  if (typeof jid !== 'string' || !jid) {
    return 'missing';
  }

  if (jid.endsWith('@s.whatsapp.net')) {
    return 'phone';
  }

  if (jid.endsWith('@lid')) {
    return 'lid';
  }

  if (jid.endsWith('@g.us')) {
    return 'group';
  }

  if (jid.endsWith('@broadcast')) {
    return 'broadcast';
  }

  return 'other';
}

function diagnoseIncoming(event) {
  if (!RECEIVE_DIAGNOSTICS) {
    return;
  }

  const messages = Array.isArray(event?.messages)
    ? event.messages
    : [];

  console.log(
    '🔎 WA_EVENT',
    JSON.stringify({
      eventType: event?.type || 'unknown',
      count: messages.length
    })
  );

  // Limite volontaire pour éviter les logs volumineux.
  for (const message of messages.slice(0, 10)) {
    const key = message.key || {};
    const jid = key.remoteJid || '';
    const altJid = key.remoteJidAlt || '';
    const senderPn = key.senderPn || '';

    const isGroup = jid === ALLOWED_GROUP_ID;
    const isPrivate =
      jidType(jid) === 'phone' ||
      jidType(jid) === 'lid';

    const phoneAliasKnown =
      AUTHORIZED_PRIVATE_JIDS.has(altJid) ||
      AUTHORIZED_PRIVATE_JIDS.has(senderPn);

    console.log(
      '🔎 WA_MESSAGE',
      JSON.stringify({
        eventType: event?.type || 'unknown',
        jidType: jidType(jid),
        alternateJidType: jidType(altJid),
        senderPnType: jidType(senderPn),
        fromMe: key.fromMe === true,
        isGroup,
        isPrivate,
        privateAuthorized:
          AUTHORIZED_PRIVATE_JIDS.has(jid),
        phoneAliasAuthorized: phoneAliasKnown,
        hasContent: Boolean(message.message),
        hasText: Boolean(extractText(message.message)),
        canReachAgent:
          (event?.type === 'notify' || event?.type === 'append') &&
          key.fromMe !== true &&
          Boolean(extractText(message.message))
      })
    );
  }
}

// ============================================================
// CONNEXION WHATSAPP
// ============================================================

// Une connexion Baileys. Capacités sortantes limitées au transport créé ici :
// relayMessage n'est utilisé que pour les messages à boutons (P19) ; il est lié
// avant le verrouillage des méthodes publiques.
async function creerSocket() {
  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_PATH);

  const socket = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  const send = createButtonTransport({
    sendMessage: socket.sendMessage.bind(socket),
    relayMessage: socket.relayMessage.bind(socket)
  });

  // Les méthodes publiques restent verrouillées.
  lockOutbound(socket, (action) => {
    console.error(
      `🚫 Tentative bloquée : ${action}`
    );
  });

  socket.ev.on('creds.update', saveCreds);
  // E06 6.5 : arrivée ou départ dans le groupe.
  socket.ev.on('group-participants.update', (evenement) => foyer?.groupeChange(evenement));

  return { socket, send };
}

// ==========================================================
// MESSAGES ENTRANTS
// ==========================================================

function onMessages(event) {
  // Diagnostic avant toute condition d'autorisation.
  diagnoseIncoming(event);

  if (
    !observationConfig.observationEnabled &&
    event.type === 'notify'
  ) {
    for (const message of event.messages || []) {
      if (message.key.fromMe) continue;

      if (
        message.key.remoteJid !== ALLOWED_GROUP_ID
      ) continue;

      if (!message.message) continue;

      console.log(
        `📨 Nouveau message du groupe autorisé ` +
        `(${messageKind(message.message)})`
      );
    }
  }

  // Le traitement Laya reste indépendant.
  observer.handleUpsert(event).catch((error) => {
    console.error(
      '❌ Erreur du mode observation :',
      error.name
    );
  });

  // « append » : messages arrivés pendant une coupure. Les anciens historiques
  // sont écartés par agentRuntime.js (âge et doublons).
  if (event.type !== 'notify' && event.type !== 'append') {
    return;
  }

  const options = { type: event.type };

  for (const message of event.messages || []) {
    if (message.key?.fromMe) {
      continue;
    }

    try {
      const text = extractText(message.message);

      // E06 : la réponse de l'administratrice à une question du foyer (bouton ou « oui c'est … ») s'arrête là.
      if (foyer?.intercepter(message, text)) continue;

      if (!text) {
        // Vocal : ignoré (comme toujours) sauf si la fonction vocaux est
        // allumée ; agent.handleVoice ne fait alors rien d'autre que de
        // décider, sans jamais bloquer ni lever.
        if (messageKind(message.message) === 'vocal') {
          agent.handleVoice(message, options);
        }

        // C6 : une réaction peut valoir « c'est fait » ; agent.handleReaction
        // ne fait rien tant que la fonction réactions est éteinte.
        if (message.message) {
          agent.handleReaction(message, options);
          // P19 : appui sur un bouton du bot ; rien pour un autre message.
          agent.handleButton(message, options);
        }

        continue;
      }

      // Les autorisations finales sont appliquées
      // dans agentRuntime.js, pas dans ce diagnostic.
      agent.handleMessage(message, text, options);
    } catch (error) {
      console.error(`❌ Message entrant non traité (${error.name}).`);
    }
  }
}

// ==========================================================
// ÉTAT DE LA CONNEXION
// ==========================================================

function onQr(qr) {
  console.log(
    '\n📱 Scanne ce QR code avec WhatsApp :\n'
  );

  qrcode.generate(qr, { small: true });
}

function onOpen() {
  console.log('✅ WhatsApp connecté !');
  console.log('🧹 Housekeeper AI Agent prêt.');

  console.log(
    observationConfig.observationEnabled
      ? '👁️ Mode observation Laya : activé.'
      : '👁️ Mode observation Laya : désactivé.'
  );

  if (observationConfig.observationEnabled) {
    console.log(
      journal
        ? '📝 Journal local observation : activé.'
        : '📝 Journal local observation : désactivé.'
    );
  }

  console.log(
    testSender.active
      ? '🧪 Tests WhatsApp ponctuels : activés.'
      : '🔇 Tests WhatsApp ponctuels : désactivés.'
  );

  console.log(
    productionSender.mode === 'off'
      ? '🔇 Transport de production : désactivé.'
      : `📮 Transport de production : ${productionSender.mode}.`
  );

  if (testSender.active) {
    testSender.sendSelected().catch((error) => {
      console.error(
        '❌ Erreur du transport de test :',
        error.name
      );
    });
  }

  // Démarre une seule fois ; les ticks suivants vérifient
  // la connexion à chaque passage.
  productionSender.start();
  buttonTest.start();
  foyer.passage({ groupe: true });

  // Réponses en attente et traitements interrompus par la coupure.
  agent.reconnexion().catch((error) => {
    console.error(`❌ Reprise après coupure échouée (${error.name}).`);
  });
}

function start() {
  console.log(
    '🧹 Housekeeper AI Agent : démarrage...'
  );

  if (RECEIVE_DIAGNOSTICS) {
    console.log(
      '🔎 Diagnostics de réception WhatsApp activés.'
    );
  }

  session = createWhatsAppSession({
    creerSocket,
    codeDeconnecte: DisconnectReason.loggedOut,
    onMessages,
    onOpen,
    onQr,
    onClose: (statusCode) => {
      agent.coupure();

      // Appareil déconnecté : le processus reste en vie, sinon Docker le
      // relancerait en boucle.
      if (statusCode === DisconnectReason.loggedOut) {
        setInterval(() => {}, 60 * 60 * 1000);
      }
    }
  });

  testSender = createTestOutboxSender({
    sendMessage: controlledSendMessage,
    isConnected
  });

  // Une seule instance pour tout le processus (boucle de 60 s),
  // indépendante des reconnexions. off par défaut.
  productionSender = createProductionOutboxSender({
    sendMessage: controlledSendMessage,
    isConnected: canSendScheduled,
    groupJid: ALLOWED_GROUP_ID,
    groupParticipants: readGroupParticipants
  });

  // P19 : essai des boutons, déclenché seulement par scripts/button_test.py,
  // vers la conversation privée d'Alex, par la connexion en marche.
  buttonTest = createButtonTestRunner({
    send: controlledSendMessage,
    isConnected: canSendScheduled
  });

  // E06 : sa propre connexion à la base et sa file wa_sortie ; le même plafond de rythme que les autres envois.
  foyer = createFoyer({
    dbFile: DB_FILE,
    sendMessage: controlledSendMessage,
    isConnected: canSendScheduled,
    readParticipants: readGroupParticipants,
    groupId: ALLOWED_GROUP_ID,
    botJids: () => {
      const user = session.socket()?.user;

      return [user?.id, user?.lid];
    }
  });

  setInterval(() => { foyer.passage(); }, 60 * 1000).unref();

  // Créé une seule fois : ses minuteries et ses files survivent aux coupures.
  agent = createAgentRuntime({
    fetchImpl: approvedGeminiFetch,
    // E03 lot 2 : export des mesures vers Langfuse. Construit ici sans aucun accès réseau, ni fichier, ni minuterie ;
    // éteint tant que la fonction mesures_langfuse, la clé, le projet et l'adresse ne sont pas tous en place.
    exporter: createLangfuseExporter(),
    sendMessage: controlledSendMessage,
    isConnected,
    groupJid: ALLOWED_GROUP_ID,
    // C10 : identifiants du bot lus sur la connexion (numéro et @lid), relus
    // à chaque message ; jamais journalisés. HOUSEKEEPER_BOT_JIDS reste un
    // secours facultatif, lu par agentRuntime.js.
    botJids: () => {
      const user = session.socket()?.user;

      return [user?.id, user?.lid];
    },
    // C6 : mention de la personne dans la réponse à une réaction.
    groupParticipants: readGroupParticipants,
    // Vocaux : téléchargement en mémoire seulement (jamais sur disque). Aucun
    // renvoi de média (reuploadRequest) : un vocal expiré est simplement ignoré.
    // Sans effet tant que la fonction vocaux est éteinte.
    voice: {
      download: (message) => downloadMediaMessage(message, 'buffer', {})
    }
  });

  // Agent proactif, à blanc : une passe par minute. Fonction agent_proactif éteinte, la passe ne fait rien ; dans
  // tous les cas elle n'envoie rien.
  setInterval(() => { agent.reflechir(); }, 60 * 1000).unref();

  // Demandes d'accord déposées par app/tools/accordAdmin.js : sans fichier, ou fonction accord éteinte, rien ne part.
  setInterval(() => { agent.traiterDemandesAccord(); }, 30 * 1000).unref();

  return session.demarrer();
}

// ============================================================
// OBSERVATION LAYA
// ============================================================

async function startObservation() {
  if (!observationConfig.observationEnabled) {
    return;
  }

  if (await metrics.load()) {
    console.log(
      '📊 Métriques d’observation reprises.'
    );
  }

  const health = await classifier.health();

  console.log(
    health.ok
      ? `🧠 Classificateur local disponible ` +
        `(${health.strategy}).`
      : `⚠️ Classificateur local indisponible ` +
        `(${health.error ?? health.status}).`
  );

  const timer = setInterval(() => {
    metrics.logSummary();
    metrics.flush();
  }, observationConfig.summaryIntervalMs);

  timer.unref();
}

// ============================================================
// ARRÊT PROPRE
// ============================================================

async function shutdown(signal) {
  console.log(`🛑 Arrêt (${signal}).`);

  try {
    // Plus d'envoi programmé pendant l'arrêt.
    productionSender?.stop();

    // Messages en attente (rafales) et traitements en cours : finis avant de s'arrêter, le temps d'un appel Gemini
    // (stop_grace_period de compose.yaml).
    await Promise.race([
      agent?.viderRafales(),
      new Promise((resolve) => setTimeout(resolve, ARRET_ATTENTE_MS).unref())
    ]);

    if (observationConfig.observationEnabled) {
      metrics.logSummary();
      await metrics.flush();
    }
  } finally {
    process.exit(0);
  }
}

process.once('SIGTERM', () => {
  shutdown('SIGTERM');
});

process.once('SIGINT', () => {
  shutdown('SIGINT');
});

// ============================================================
// DÉMARRAGE
// ============================================================

startObservation().catch((error) => {
  console.error(
    '⚠️ Démarrage du mode observation :',
    error.name
  );
});

try {
  start().catch((error) => {
    console.error(
      '❌ Erreur au démarrage :',
      error.message
    );

    process.exit(1);
  });
} catch (error) {
  console.error(
    '❌ Erreur au démarrage :',
    error.message
  );

  process.exit(1);
}
