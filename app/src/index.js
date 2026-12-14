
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

import { reconnectDelay } from './reconnect.js';
import { createSendLimiter } from './sendLimiter.js';
import { createButtonTestRunner, createButtonTransport } from './doneButtons.js';
import { createTestOutboxSender } from './testOutboxSender.js';
import { createProductionOutboxSender } from './productionOutboxSender.js';
import { createAgentRuntime } from './agentRuntime.js';

// ============================================================
// CONFIGURATION
// ============================================================

const AUTH_PATH = '/app/data/whatsapp-session';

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
  startedAt: Date.now()
});

let activeSocket = null;
let reconnectTimer = null;
let consecutiveFailures = 0;

// ============================================================
// TRANSPORT DE PRODUCTION (phase 4)
// ============================================================

// Socket connecté (connection === 'open') et son envoi contrôlé.
let productionTransport = null;

let productionSender;

// P9 : un seul plafond de rythme pour tous les envois, partagé par toutes les
// connexions successives.
const sendLimiter = createSendLimiter();

// Lecture seule, pour les mentions des messages du groupe (greeting.js) :
// adresse sous laquelle le groupe désigne chacun (numéro ou @lid).
async function readGroupParticipants() {
  if (
    !productionTransport ||
    activeSocket !== productionTransport.socket
  ) {
    return null;
  }

  const metadata =
    await productionTransport.socket.groupMetadata(ALLOWED_GROUP_ID);

  return metadata?.participants ?? null;
}

try {
  // Une seule instance pour tout le processus (boucle de 60 s),
  // indépendante des reconnexions. off par défaut.
  productionSender = createProductionOutboxSender({
    sendMessage: (jid, content, options) => {
      if (
        !productionTransport ||
        activeSocket !== productionTransport.socket
      ) {
        throw new Error('Transport WhatsApp indisponible.');
      }

      return productionTransport.send(jid, content, options);
    },
    // Plafond de l'heure ou du jour atteint : les messages restent planned.
    isConnected: () => Boolean(
      productionTransport &&
      productionTransport.open &&
      activeSocket === productionTransport.socket &&
      !sendLimiter.saturated()
    ),
    groupJid: ALLOWED_GROUP_ID,
    groupParticipants: readGroupParticipants
  });
} catch (error) {
  console.error(
    '❌ Configuration du transport de production invalide :',
    error.message
  );
  process.exit(1);
}

// P19 : essai des boutons, déclenché seulement par scripts/button_test.py, vers
// la conversation privée d'Alex, par la connexion en marche.
const buttonTest = createButtonTestRunner({
  send: (jid, content, options) => {
    if (!productionTransport || activeSocket !== productionTransport.socket) {
      throw new Error('Transport WhatsApp indisponible.');
    }

    return productionTransport.send(jid, content, options);
  },
  isConnected: () => Boolean(
    productionTransport?.open &&
    activeSocket === productionTransport.socket &&
    !sendLimiter.saturated()
  )
});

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
          event?.type === 'notify' &&
          key.fromMe !== true &&
          Boolean(extractText(message.message))
      })
    );
  }
}

// ============================================================
// CONNEXION WHATSAPP
// ============================================================

async function startWhatsApp() {
  console.log(
    '🧹 Housekeeper AI Agent : démarrage...'
  );

  if (RECEIVE_DIAGNOSTICS) {
    console.log(
      '🔎 Diagnostics de réception WhatsApp activés.'
    );
  }

  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_PATH);

  const socket = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  // Capacités sortantes limitées aux transports
  // explicitement créés ci-dessous.
  // relayMessage n'est utilisé que pour les messages à boutons (P19) ; il est
  // lié ici, avant le verrouillage des méthodes publiques.
  const controlledSendMessage =
    sendLimiter.wrap(createButtonTransport({
      sendMessage: socket.sendMessage.bind(socket),
      relayMessage: socket.relayMessage.bind(socket)
    }));

  const testSender = createTestOutboxSender({
    sendMessage: controlledSendMessage,
    isConnected: () => activeSocket === socket
  });

  productionTransport = {
    socket,
    send: controlledSendMessage,
    open: false
  };

  const agent = createAgentRuntime({
    fetchImpl: approvedGeminiFetch,
    sendMessage: controlledSendMessage,
    isConnected: () => activeSocket === socket,
    groupJid: ALLOWED_GROUP_ID,
    // C10 : identifiants du bot lus sur la connexion (numéro et @lid), relus
    // à chaque message ; jamais journalisés. HOUSEKEEPER_BOT_JIDS reste un
    // secours facultatif, lu par agentRuntime.js.
    botJids: () => [socket.user?.id, socket.user?.lid],
    // C6 : mention de la personne dans la réponse à une réaction.
    groupParticipants: readGroupParticipants,
    // Vocaux : téléchargement en mémoire seulement (jamais sur disque). Aucun
    // renvoi de média (reuploadRequest) : un vocal expiré est simplement ignoré.
    // Sans effet tant que l'interrupteur voice.transcribe est éteint.
    voice: {
      download: (message) => downloadMediaMessage(message, 'buffer', {})
    }
  });

  // Les méthodes publiques restent verrouillées.
  lockOutbound(socket, (action) => {
    console.error(
      `🚫 Tentative bloquée : ${action}`
    );
  });

  activeSocket = socket;

  socket.ev.on('creds.update', saveCreds);

  // ==========================================================
  // MESSAGES ENTRANTS
  // ==========================================================

  socket.ev.on('messages.upsert', (event) => {
    if (activeSocket !== socket) {
      return;
    }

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

    // Ne pas retraiter les anciens historiques.
    if (event.type !== 'notify') {
      return;
    }

    if (!agent.enabled) {
      return;
    }

    for (const message of event.messages || []) {
      if (message.key?.fromMe) {
        continue;
      }

      const text = extractText(message.message);

      if (!text) {
        // Vocal : ignoré (comme toujours) sauf si l'interrupteur
        // voice.transcribe est allumé ; agent.handleVoice ne fait alors rien
        // d'autre que de décider, sans jamais bloquer ni lever.
        if (messageKind(message.message) === 'vocal') {
          agent.handleVoice(message, { type: event.type });
        }

        // C6 : une réaction peut valoir « c'est fait » ; agent.handleReaction
        // ne fait rien tant que l'interrupteur reactions.done est éteint.
        if (message.message) {
          agent.handleReaction(message, { type: event.type });
          // P19 : appui sur un bouton du bot ; rien pour un autre message.
          agent.handleButton(message, { type: event.type });
        }

        continue;
      }

      // Les autorisations finales sont appliquées
      // dans agentRuntime.js, pas dans ce diagnostic.
      agent.handleMessage(message, text);
    }
  });

  // ==========================================================
  // ÉTAT DE LA CONNEXION
  // ==========================================================

  socket.ev.on('connection.update', (update) => {
    if (activeSocket !== socket) {
      return;
    }

    const {
      connection,
      qr,
      lastDisconnect
    } = update;

    if (qr) {
      console.log(
        '\n📱 Scanne ce QR code avec WhatsApp :\n'
      );

      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      consecutiveFailures = 0;

      if (productionTransport?.socket === socket) {
        productionTransport.open = true;
      }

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
        agent.enabled
          ? '🧠 Agent Gemini conversationnel : activé.'
          : '🔇 Agent Gemini conversationnel : désactivé.'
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
    }

    if (connection === 'close') {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      console.log(
        '⚠️ Connexion WhatsApp fermée. Code :',
        statusCode ?? 'inconnu'
      );

      activeSocket = null;

      if (productionTransport?.socket === socket) {
        productionTransport.open = false;
      }

      if (statusCode === DisconnectReason.loggedOut) {
        console.log(
          '❌ Session déconnectée. ' +
          'Une nouvelle association est nécessaire.'
        );
        return;
      }

      if (statusCode === 405) {
        console.log(
          'ℹ️ Code 405 : vérifier la compatibilité Baileys.'
        );
      }

      if (!reconnectTimer) {
        consecutiveFailures += 1;

        const delayMs = reconnectDelay(
          consecutiveFailures
        );

        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;

          startWhatsApp().catch((error) => {
            console.error(
              '❌ Erreur de reconnexion :',
              error.message
            );
          });
        }, delayMs);
      }
    }
  });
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

startWhatsApp().catch((error) => {
  console.error(
    '❌ Erreur au démarrage :',
    error.message
  );

  process.exit(1);
});
