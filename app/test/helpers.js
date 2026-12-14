// Outils de test : messages Baileys synthétiques, faux socket et faux service de classification.

import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';

export const GROUP_ID = '120363000000000000@g.us';
export const OTHER_GROUP_ID = '120363999999999999@g.us';
export const PRIVATE_JID = '33600000000@s.whatsapp.net';
export const PRIVATE_LID = '100000000000000@lid';

let counter = 0;

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export const MEMBER_A = '100000000000001@lid';
export const MEMBER_B = '100000000000002@lid';

// `quotedId` : réponse à un message (identifiant WhatsApp du message cité, contextInfo.stanzaId).
// `participant` : auteur (MEMBER_A par défaut).
export function textMessage(text, {
  jid = GROUP_ID, fromMe = false, ts = nowSeconds(), extended = false, quotedId = null, participant = MEMBER_A
} = {}) {
  counter += 1;
  const quoting = extended || quotedId !== null;
  return {
    key: { remoteJid: jid, fromMe, id: `SYNTH${counter}`, participant: fromMe ? undefined : participant },
    messageTimestamp: ts,
    pushName: 'Membre synthétique',
    message: quoting
      ? {
        extendedTextMessage: {
          text,
          contextInfo: {
            quotedMessage: { conversation: 'citation à ne pas lire' },
            ...(quotedId !== null ? { stanzaId: quotedId } : {})
          }
        }
      }
      : { conversation: text }
  };
}

// Réaction Baileys 7 : arrive par messages.upsert comme message à part entière (son propre key.id).
// `target` : message produit par textMessage (son key.id / participant servent de cible).
// `targetFromMe` : la cible est un message du bot (reactionMessage.key.fromMe).
// `fromMe` / `participant` : la réaction elle-même (auteur). `emoji` vide ou undefined : retrait.
// `senderMs` : senderTimestampMs (nombre, chaîne ou Long) ; par défaut ts en millisecondes.
export function reactionMessage(emoji, target, {
  jid = GROUP_ID, fromMe = false, ts = nowSeconds(), targetFromMe = false, ephemeral = false,
  senderMs = ts * 1000, participant = MEMBER_A
} = {}) {
  counter += 1;
  const content = {
    reactionMessage: {
      key: { remoteJid: jid, fromMe: targetFromMe, id: target.key.id, participant: target.key.participant },
      text: emoji,
      senderTimestampMs: senderMs
    }
  };
  return {
    key: { remoteJid: jid, fromMe, id: `SYNTH${counter}`, participant: fromMe ? undefined : participant },
    messageTimestamp: ts,
    pushName: 'Membre synthétique',
    message: ephemeral ? { ephemeralMessage: { message: content } } : content
  };
}

export function mediaMessage(kind, { jid = GROUP_ID } = {}) {
  const content = {
    audio: { audioMessage: { url: 'https://mmg.whatsapp.net/x', ptt: true, seconds: 3 } },
    image: { imageMessage: { url: 'https://mmg.whatsapp.net/y', caption: 'légende de photo' } }
  }[kind];
  counter += 1;
  return { key: { remoteJid: jid, fromMe: false, id: `SYNTH${counter}` }, messageTimestamp: nowSeconds(), message: content };
}

export function testConfig(overrides = {}) {
  return Object.freeze({
    observationEnabled: true,
    forwardingEnabled: false,
    classifierUrl: 'http://127.0.0.1:1',
    classifierTimeoutMs: 2000,
    maxTextChars: 1000,
    historyGraceSeconds: 120,
    maxQueue: 20,
    metricsFile: null,
    summaryIntervalMs: 60000,
    ...overrides
  });
}

// Faux socket Baileys : un bus d'événements et des méthodes d'envoi espionnées.
export function fakeSocket() {
  const calls = [];
  const spy = (name) => (...args) => { calls.push(name); return Promise.resolve({ ok: true, args }); };
  return {
    ev: new EventEmitter(),
    user: { id: '33600000001:1@s.whatsapp.net' },
    sendMessage: spy('sendMessage'),
    relayMessage: spy('relayMessage'),
    readMessages: spy('readMessages'),
    sendPresenceUpdate: spy('sendPresenceUpdate'),
    sendReceipt: spy('sendReceipt'),
    groupParticipantsUpdate: spy('groupParticipantsUpdate'),
    calls
  };
}

// Faux service de classification. `mode` :
//   'rules'     -> décision selon le texte (poubelle/volets -> RELEVANT, cinéma/pizza -> IRRELEVANT, sinon UNCERTAIN)
//   'hang'      -> n'envoie jamais de réponse (délai dépassé)
//   'malformed' -> JSON invalide
//   'bad_shape' -> JSON valide mais décision inconnue
//   'forward'   -> réponse prétendant forward_to_gemini=true
//   'error500'  -> 500
//   'busy'      -> 503
export async function startFakeClassifier(mode = 'rules') {
  const received = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ api_version: 1, status: 'ok', model_loaded: true, forwarding_enabled: false, strategy: 'binary/context' }));
        return;
      }
      const body = JSON.parse(raw);
      received.push(body);
      if (mode === 'hang') return;
      if (mode === 'error500') { res.writeHead(500); res.end('{}'); return; }
      if (mode === 'busy') { res.writeHead(503); res.end('{"api_version":1,"error":"busy"}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'malformed') { res.end('{"decision": "RELEV'); return; }
      const t = body.text.toLowerCase();
      let decision = 'UNCERTAIN';
      if (/poubelle|volets|lave-vaisselle/.test(t)) decision = 'RELEVANT';
      else if (/cinéma|pizza|cadeau/.test(t)) decision = 'IRRELEVANT';
      if (mode === 'bad_shape') decision = 'MAYBE';
      res.end(JSON.stringify({
        api_version: 1, decision, confidence: 0.9, requires_context: false,
        forward_to_gemini: mode === 'forward', strategy: 'binary/context', reasons: [], route: 'auto',
        abstain: false, latency_ms: 12.5
      }));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// Capture console.log / console.error pendant un test.
export function captureConsole() {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => { lines.push(a.map(String).join(' ')); };
  return {
    lines,
    restore() { Object.assign(console, orig); }
  };
}
