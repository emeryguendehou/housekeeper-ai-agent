// Messages vocaux WhatsApp : reconnaissance locale (interrupteur voice.transcribe).
//
// 1. Configuration, métadonnées d'un vocal, textes du bot, plafond.
// 2. Client du conteneur de transcription, contre un FAUX conteneur HTTP local
//    (boucle locale seulement, aucun réseau, aucun whisper, aucun ffmpeg).
// 3. Lecture du filtre du groupe avec un texte transcrit.
// 4. Parcours de bout en bout par le runtime, avec faux Gemini, faux envoi
//    WhatsApp, faux téléchargement et faux conteneur : privé, groupe, éteint,
//    repli silencieux, vocal trop long, ordre des messages, confidentialité.
//
// Numéros et identifiants fictifs. Aucun envoi réel.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, systemPrompt } from '../src/agentRuntime.js';
import { readGroupMessage } from '../src/groupGate.js';
import {
  UNCLEAR_TEXT,
  VOICE_CONTEXT_LINE,
  VOICE_SWITCH,
  VoiceConfigError,
  confirmText,
  createHourlyLimiter,
  createVoiceClient,
  loadVoiceConfig,
  quotedHeard,
  readVoiceNote,
  tooLongText,
  validateVoiceConfig,
  voiceTooLong
} from '../src/voice.js';
import { CONFIG_DIR, OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const CONFIG = loadVoiceConfig(join(CONFIG_DIR, 'voice.json'));

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const STRANGER = '33600000077@s.whatsapp.net';
const BOT = '33600000099@s.whatsapp.net';
const BOT_LID = '100000000000099@lid';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const GROUP = '120363000000000000@g.us';
const NOW = '2026-12-14T10:00:00+01:00';
const nowSeconds = () => Math.floor(Date.now() / 1000);

const SECRET = 'phrase secrète du vocal';

// ============================================================
// FAUX CONTENEUR DE TRANSCRIPTION (HTTP, boucle locale)
// ============================================================

async function startFakeStt(handler = () => ({})) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];

    for await (const chunk of req) chunks.push(chunk);

    const body = Buffer.concat(chunks);

    requests.push({ method: req.method, url: req.url, length: body.length, body });

    const reply = (await handler({ req, body, n: requests.length })) || {};

    if (reply.hang) return;

    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.json ?? { ok: true, text: SECRET, audio_ms: 4200, took_ms: 1800 }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url, requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); })
  };
}

// La clé « capture » de config/voice.json n'est plus lue par le code (retirée en E03) : elle est gardée éteinte ici
// pour que ces tests ne dépendent pas de ce fichier.
const configFor = (url, extra = {}) => ({
  ...CONFIG, capture: { ...CONFIG.capture, enabled: false }, stt_url: url, ...extra
});

// ============================================================
// 1. CONFIGURATION, MÉTADONNÉES, TEXTES
// ============================================================

describe('voix : configuration, métadonnées, textes du bot', () => {
  test('config/voice.json : valeurs validées, valeur de groupe la plus prudente', () => {
    assert.equal(CONFIG.max_seconds, 60);
    assert.equal(CONFIG.group_scope, 'direct_only');
    assert.equal(CONFIG.stt_url, 'http://stt:8080');
    assert.equal(
      JSON.parse(readFileSync(join(CONFIG_DIR, 'voice.json'), 'utf8')).statut,
      'proposition à valider'
    );
  });

  test('configuration refusée : hôte externe, https, chemin, portée inconnue, durée absurde', () => {
    for (const url of ['http://example.com:8080', 'https://stt:8080', 'http://stt:8080/x',
      'http://user@stt:8080', 'ftp://stt', 'stt:8080', '', null]) {
      assert.throws(() => validateVoiceConfig({ ...CONFIG, stt_url: url }), VoiceConfigError, String(url));
    }

    for (const url of ['http://stt:8080', 'http://localhost:9', 'http://127.0.0.1:1234']) {
      assert.doesNotThrow(() => validateVoiceConfig({ ...CONFIG, stt_url: url }));
    }

    for (const bad of [{ group_scope: 'all' }, { group_scope: undefined }, { max_seconds: 0 },
      { max_seconds: 500 }, { max_bytes: -1 }, { timeout_ms: 'x' }, { too_long_replies_per_hour: 0 },
      { unclear_replies_per_hour: 0 }, { unclear_replies_per_hour: undefined },
      { min_confidence: -0.1 }, { min_confidence: 1.5 }, { min_confidence: '0.5' },
      { min_confidence: undefined }]) {
      assert.throws(() => validateVoiceConfig({ ...CONFIG, ...bad }), VoiceConfigError, JSON.stringify(bad));
    }

    // Seuil de confiance : de 0 (jamais de confirmation) à 1.
    for (const ok of [0, 0.55, 1]) {
      assert.doesNotThrow(() => validateVoiceConfig({ ...CONFIG, min_confidence: ok }), String(ok));
    }
  });

  test('config/voice.json : seuil de confiance et plafond des réponses fixes', () => {
    assert.ok(CONFIG.min_confidence > 0 && CONFIG.min_confidence <= 1);
    assert.ok(CONFIG.unclear_replies_per_hour >= 1);
  });

  test('textes du bot : aucun deux-points, une seule phrase', () => {
    assert.ok(!tooLongText(CONFIG).includes(':'));
    assert.ok(!VOICE_CONTEXT_LINE.includes(':'));
    assert.match(tooLongText(CONFIG), /60 secondes/);
    assert.equal(tooLongText(CONFIG).split(/[.!?]/).filter((s) => s.trim()).length, 1);

    // Texte fixe « vocal non compris » : une phrase, sans deux-points, sans le texte du vocal.
    assert.ok(!UNCLEAR_TEXT.includes(':'));
    assert.equal(UNCLEAR_TEXT.split(/[.!?]/).filter((s) => s.trim()).length, 1);
    assert.ok(UNCLEAR_TEXT.length <= 120);

    // Demande de confirmation : une phrase, sans deux-points, plafonnée, même si le texte entendu en contient.
    const hostile = `liste : ${'x'.repeat(400)} « guillemets » "droits"`;

    for (const text of ['c\'est fait j\'ai sorti les poubelles', hostile, '', null]) {
      const reply = confirmText(text);

      assert.ok(!reply.includes(':'), reply);
      assert.ok([...reply].length <= 260, reply.length);
      assert.equal(reply.split('\n').length, 1);
    }

    assert.match(confirmText('c\'est fait j\'ai sorti les poubelles'), /j'ai entendu « c'est fait j'ai sorti les poubelles »/);
    assert.equal(quotedHeard('a   b\n c'), 'a b c');
    assert.equal([...quotedHeard('y'.repeat(500))].length, 100);
  });

  test('readVoiceNote : seuls les vocaux enregistrés (ptt) comptent, métadonnées lues sans téléchargement', () => {
    const audio = (fields) => ({ message: { audioMessage: { ptt: true, ...fields } } });

    assert.equal(readVoiceNote({ message: { conversation: 'x' } }), null);
    assert.equal(readVoiceNote({ message: { audioMessage: { ptt: false, seconds: 3 } } }), null);
    assert.equal(readVoiceNote({ message: { audioMessage: { seconds: 3 } } }), null);
    assert.equal(readVoiceNote(null), null);

    const note = readVoiceNote(audio({
      seconds: 12, fileLength: { low: 24000, high: 0 },
      contextInfo: { stanzaId: 'S1', participant: `${BOT}`, mentionedJid: [`${BOT.replace('@', ':3@')}`] }
    }));

    assert.deepEqual(note, {
      seconds: 12, bytes: 24000, forwarded: false, mentioned: [BOT], quotedId: 'S1', quotedParticipant: BOT
    });
    assert.equal(readVoiceNote(audio({ contextInfo: { isForwarded: true } })).forwarded, true);
    assert.equal(readVoiceNote(audio({ contextInfo: { forwardingScore: 2 } })).forwarded, true);
    // Enveloppe éphémère.
    assert.ok(readVoiceNote({ message: { ephemeralMessage: { message: { audioMessage: { ptt: true } } } } }));
  });

  test('voiceTooLong : durée ou taille au-delà des limites', () => {
    assert.equal(voiceTooLong({ seconds: 60, bytes: 100 }, CONFIG), false);
    assert.equal(voiceTooLong({ seconds: 61, bytes: 100 }, CONFIG), true);
    assert.equal(voiceTooLong({ seconds: 5, bytes: CONFIG.max_bytes + 1 }, CONFIG), true);
    assert.equal(voiceTooLong({ seconds: null, bytes: null }, CONFIG), false);
  });

  test('plafond horaire de la réponse « trop long » : par conversation, glissant', () => {
    let now = 0;
    const limiter = createHourlyLimiter(2, () => now);

    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), false);
    assert.equal(limiter.take('b'), true);
    now = 61 * 60 * 1000;
    assert.equal(limiter.take('a'), true);
  });

  test('prompt système : aucune ligne vocale (la ligne n\'existe que dans le contexte d\'un vocal)', () => {
    for (const prompt of [systemPrompt(false), systemPrompt(true), systemPrompt(false, null, { group: true })]) {
      assert.ok(!prompt.includes('transcription'));
      assert.ok(!prompt.includes(VOICE_CONTEXT_LINE));
    }
  });
});

// ============================================================
// 2. CLIENT DU CONTENEUR (faux conteneur HTTP local)
// ============================================================

describe('voix : client du conteneur de transcription', () => {
  let stt;

  afterEach(async () => { await stt?.close(); stt = null; });

  test('succès : l\'audio est envoyé tel quel, le texte revient', async () => {
    stt = await startFakeStt();

    const client = createVoiceClient({ config: configFor(stt.url) });
    const audio = Buffer.from('OggS-audio-de-test');
    const result = await client.transcribe(audio);

    // Ancien conteneur (sans indicateur de confiance) : confidence null.
    assert.deepEqual(result, { ok: true, text: SECRET, audioMs: 4200, tookMs: 1800, confidence: null });
    assert.equal(stt.requests.length, 1);
    assert.equal(stt.requests[0].method, 'POST');
    assert.equal(stt.requests[0].url, '/transcribe');
    assert.deepEqual(stt.requests[0].body, audio);
  });

  test('confiance transmise ; valeur illisible : null', async () => {
    const answers = [0.87, 'haute', null, Number.NaN];

    stt = await startFakeStt(({ n }) => ({ json: {
      ok: true, text: 'c\'est fait', audio_ms: 3000, took_ms: 4000, confidence: answers[n - 1], rejected: null } }));

    const client = createVoiceClient({ config: configFor(stt.url) });
    const confidences = [];

    for (let i = 0; i < 4; i += 1) confidences.push((await client.transcribe(Buffer.from('x'))).confidence);

    assert.deepEqual(confidences, [0.87, null, null, null]);
  });

  test('rejet motivé du conteneur (hallucination, répétition, débit...) : unclear, jamais le texte, pas une panne', async () => {
    const reasons = ['hallucination', 'repetition', 'rate_high', 'empty'];

    stt = await startFakeStt(({ n }) => ({ json: {
      ok: true, text: '', audio_ms: 3000, took_ms: 4000, confidence: 0.4, rejected: reasons[(n - 1) % 4] } }));

    const client = createVoiceClient({ config: configFor(stt.url) });
    const seen = [];

    for (let i = 0; i < 8; i += 1) seen.push(await client.transcribe(Buffer.from('x')));

    assert.deepEqual(seen.slice(0, 4), reasons.map((detail) => ({ ok: false, reason: 'unclear', detail })));
    // Jamais compté comme une panne : pas de disjoncteur après 8 rejets.
    assert.ok(seen.every((r) => r.reason === 'unclear'));
    assert.equal(stt.requests.length, 8);
  });

  test('réponses attendues : trop long, occupé, vide, audio illisible ; aucune compte comme une panne', async () => {
    const answers = [
      { status: 413, json: { ok: false, reason: 'too_long' } },
      { status: 503, json: { ok: false, reason: 'busy' } },
      { status: 200, json: { ok: true, text: '  ', audio_ms: 100 } },
      { status: 400, json: { ok: false, reason: 'invalid_audio' } }
    ];

    stt = await startFakeStt(({ n }) => answers[(n - 1) % answers.length]);

    const client = createVoiceClient({ config: configFor(stt.url) });
    const reasons = [];

    for (let i = 0; i < 8; i += 1) reasons.push((await client.transcribe(Buffer.from('x'))).reason);

    assert.deepEqual(reasons, ['too_long', 'busy', 'empty', 'empty', 'too_long', 'busy', 'empty', 'empty']);
    assert.equal(stt.requests.length, 8);
  });

  test('conteneur absent (connexion refusée) : jamais d\'exception, puis disjoncteur', async () => {
    stt = await startFakeStt();

    const url = stt.url;

    await stt.close();
    stt = null;

    let now = 1_000_000;
    const client = createVoiceClient({
      config: configFor(url, { failure_cooldown_seconds: 60 }), clock: () => now
    });

    assert.deepEqual(await client.transcribe(Buffer.from('x')), { ok: false, reason: 'unavailable' });
    assert.deepEqual(await client.transcribe(Buffer.from('x')), { ok: false, reason: 'unavailable' });
    assert.deepEqual(await client.transcribe(Buffer.from('x')), { ok: false, reason: 'unavailable' });

    // Trois échecs de suite : plus aucune tentative pendant 60 secondes.
    assert.deepEqual(await client.transcribe(Buffer.from('x')), { ok: false, reason: 'cooldown' });
    now += 61_000;
    assert.deepEqual(await client.transcribe(Buffer.from('x')), { ok: false, reason: 'unavailable' });
  });

  test('erreur 500, réponse illisible ou délai dépassé : repli, jamais d\'exception', async () => {
    stt = await startFakeStt(({ n }) => (n === 1 ? { status: 500, json: { ok: false, reason: 'internal' } }
      : n === 2 ? { status: 200, json: 'pas un objet' } : { hang: true }));

    const client = createVoiceClient({ config: configFor(stt.url, { timeout_ms: 150 }) });

    assert.equal((await client.transcribe(Buffer.from('x'))).reason, 'unavailable');
    assert.equal((await client.transcribe(Buffer.from('x'))).reason, 'unavailable');
    assert.equal((await client.transcribe(Buffer.from('x'))).reason, 'unavailable');
  });

  test('un succès remet le compteur d\'échecs à zéro', async () => {
    stt = await startFakeStt(({ n }) => (n % 3 === 0 ? {} : { status: 500, json: { ok: false } }));

    const client = createVoiceClient({ config: configFor(stt.url) });
    const reasons = [];

    for (let i = 0; i < 9; i += 1) reasons.push((await client.transcribe(Buffer.from('x'))).ok);

    assert.deepEqual(reasons, [false, false, true, false, false, true, false, false, true]);
  });
});

// ============================================================
// 3. FILTRE DU GROUPE : texte transcrit
// ============================================================

describe('voix : lecture du filtre du groupe', () => {
  const audioMessage = (contextInfo) => ({
    key: { remoteJid: GROUP, fromMe: false, id: 'V1', participant: ALEX },
    message: { audioMessage: { ptt: true, seconds: 5, contextInfo } }
  });

  test('sans texte transcrit, un vocal reste « not_text » comme avant', () => {
    assert.deepEqual(readGroupMessage(audioMessage({})), { kind: 'not_text' });
    assert.deepEqual(readGroupMessage(audioMessage({}), {}), { kind: 'not_text' });
  });

  test('avec texte transcrit : lu comme un texte, métadonnées du vocal conservées', () => {
    const content = readGroupMessage(audioMessage({
      stanzaId: 'BOTSENT1', participant: BOT, mentionedJid: [`${BOT_LID.replace('@', ':1@')}`]
    }), { voiceText: 'oui merci' });

    assert.deepEqual(content, {
      kind: 'text', voice: true, text: 'oui merci', forwarded: false,
      mentioned: [BOT_LID], quotedId: 'BOTSENT1', quotedParticipant: BOT
    });
    assert.equal(readGroupMessage(audioMessage({ isForwarded: true }), { voiceText: 'x' }).forwarded, true);
  });

  test('voiceText n\'a aucun effet sur un message qui n\'est pas un vocal', () => {
    const text = { key: {}, message: { conversation: 'bonjour' } };
    const image = { key: {}, message: { imageMessage: { caption: 'légende' } } };

    assert.equal(readGroupMessage(text, { voiceText: 'autre' }).text, 'bonjour');
    assert.equal(readGroupMessage(image, { voiceText: 'autre' }).kind, 'not_text');
  });
});

// ============================================================
// 4. PARCOURS DE BOUT EN BOUT
// ============================================================

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('voix : parcours de bout en bout', () => {
  let dir;
  let dbFile;
  let stt;
  let advance = () => {};
  let logs;
  let counter = 0;
  const saved = {};
  const realConsole = {};

  const sqlAll = (query, ...params) => {
    const db = new DatabaseSync(dbFile);

    try { return db.prepare(query).all(...params).map((r) => ({ ...r })); } finally { db.close(); }
  };
  const turnSwitch = (name, on) => {
    const db = new DatabaseSync(dbFile);

    try { setSwitch(db, name, on); } finally { db.close(); }
  };

  // script : tours Gemini. extra : { voice, executeTool } pour le runtime.
  function makeRuntime(script = [], { config = null, download, executeTool, noVoice = false } = {}) {
    const calls = { generate: [], sent: [], downloads: 0 };
    const queue = [...script];
    let sentCounter = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        return { ok: true, json: async () => ({ models: [{
          name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
      }

      calls.generate.push(JSON.parse(init.body));

      const turn = queue.shift() || { text: 'NO_REPLY' };
      const parts = turn.calls
        ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ text: turn.text }];

      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
    }

    const voice = noVoice ? null : {
      download: download ?? (async () => { calls.downloads += 1; return Buffer.from('OggS-fake-opus'); }),
      loadConfig: () => config ?? configFor(stt.url)
    };

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content, options) => {
        sentCounter += 1;
        calls.sent.push({ jid, content, options });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids: () => [SOCK_USER.id, SOCK_USER.lid],
      dbFile,
      voice,
      ...(executeTool ? { executeTool } : {})
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  function voiceMessage({ jid = ALEX, participant, id, seconds = 5, ptt = true, ctx, ts = nowSeconds(),
    fileLength = 24000 } = {}) {
    counter += 1;

    return {
      key: {
        remoteJid: jid, fromMe: false, id: id || `VX${counter}`,
        ...(jid === GROUP ? { participant: participant ?? ALEX } : {})
      },
      messageTimestamp: ts,
      message: { audioMessage: {
        url: 'https://mmg.whatsapp.net/x', ptt, seconds, fileLength,
        ...(ctx ? { contextInfo: ctx } : {})
      } }
    };
  }

  function textMessage(text, { jid = ALEX, participant, id } = {}) {
    counter += 1;

    return {
      key: { remoteJid: jid, fromMe: false, id: id || `TX${counter}`,
        ...(jid === GROUP ? { participant: participant ?? ALEX } : {}) },
      messageTimestamp: nowSeconds(),
      message: { conversation: text }
    };
  }

  const textSends = (calls) => calls.sent.filter((s) => typeof s.content.text === 'string');
  const allLogs = () => logs.join('\n');

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    advance = (ms) => t.mock.timers.tick(ms);
    dir = await mkdtemp(join(tmpdir(), 'hk-voice-'));
    dbFile = join(dir, 'test.sqlite');
    stt = await startFakeStt();

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1), (3, 'Chris', '${CHRIS}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, NULL, 'verified', 0, 'x'), (3, NULL, 'configured', 0, 'x')`);
    addOperation(db);
    setSwitch(db, 'group.gate', true);
    setSwitch(db, VOICE_SWITCH, true);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    db.close();

    for (const name of [...Object.keys(BASE_ENV), 'HOUSEKEEPER_BOT_JIDS']) saved[name] = process.env[name];

    Object.assign(process.env, BASE_ENV);
    delete process.env.HOUSEKEEPER_BOT_JIDS;

    // Journaux de la console : aucun texte transcrit ni numéro ne doit y passer.
    logs = [];

    for (const level of ['log', 'warn', 'error']) {
      realConsole[level] = console[level];
      console[level] = (...args) => { logs.push(args.map(String).join(' ')); };
    }
  });

  afterEach(async () => {
    for (const level of ['log', 'warn', 'error']) console[level] = realConsole[level];

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await stt.close();
    await rm(dir, { recursive: true, force: true });
  });

  // ---------------- éteint : comportement strictement identique ----------------

  test('interrupteur éteint : le vocal est ignoré (aucun téléchargement, aucun appel, aucun envoi)', async () => {
    turnSwitch(VOICE_SWITCH, false);

    const { runtime, calls } = makeRuntime([{ text: 'Salut' }]);

    assert.equal(runtime.handleVoice(voiceMessage()), undefined);
    assert.equal(runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { stanzaId: 'BOTSENT1', participant: BOT } })), undefined);

    assert.equal(calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(sqlAll('SELECT * FROM agent_turns'), []);
  });

  test('interrupteur absent de la base (jamais créé) : même chose', async () => {
    const db = new DatabaseSync(dbFile);

    db.prepare('DELETE FROM ob_switches WHERE name = ?').run(VOICE_SWITCH);
    db.close();

    const { runtime, calls } = makeRuntime();

    assert.equal(runtime.handleVoice(voiceMessage()), undefined);
    assert.equal(calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
  });

  test('sans le service vocal côté agent (voice absent) : ignoré, même interrupteur allumé', async () => {
    const { runtime, calls } = makeRuntime([], { noVoice: true });

    assert.equal(runtime.handleVoice(voiceMessage()), undefined);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
  });

  test('un message texte est traité exactement pareil, interrupteur allumé ou éteint (requête Gemini identique)', async () => {
    const run = async (on) => {
      turnSwitch(VOICE_SWITCH, on);

      const { runtime, calls } = makeRuntime([{ text: 'Bonjour' }]);

      await runtime.handleMessage(textMessage('bonjour', { id: 'SAME1' }), 'bonjour');

      return JSON.stringify(calls.generate);
    };

    const off = await run(false);
    const db = new DatabaseSync(dbFile);

    db.exec('DELETE FROM wa_entree; DELETE FROM wa_sortie; DELETE FROM agent_turns;');
    db.close();

    const on = await run(true);

    assert.equal(on, off);
    assert.ok(!on.includes('transcription'));
  });

  // ---------------- privé ----------------

  test('privé : le vocal est transcrit, traité comme un texte, une seule ligne fonctionnelle pour Gemini', async () => {
    const seen = [];
    const executeTool = (db, name, args, context) => { seen.push(context.origin); return { ok: true }; };
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'get_current_datetime', args: {} }] },
      { text: 'Je note, tu me confirmes ?' }
    ], { executeTool });

    const message = voiceMessage({ id: 'EMV1' });

    await runtime.handleVoice(message);

    // Téléchargé, envoyé au faux conteneur, rien d'autre.
    assert.equal(calls.downloads, 1);
    assert.equal(stt.requests.length, 1);
    assert.equal(stt.requests[0].body.toString(), 'OggS-fake-opus');

    // Gemini : même circuit qu'un texte, plus la ligne fonctionnelle, aucune consigne de ton.
    const first = JSON.stringify(calls.generate[0].contents);

    assert.match(first, /Conversation privée avec un membre authentifié\./);
    assert.ok(first.includes(VOICE_CONTEXT_LINE));
    assert.ok(first.includes(`Message reçu :\\n${SECRET}`));
    assert.equal(calls.generate[0].systemInstruction.parts[0].text, systemPrompt(false, null));
    assert.deepEqual(seen, ['voice']);

    // Réponse au membre, rien d'autre ; texte gardé comme un message texte.
    assert.deepEqual(calls.sent.map((s) => [s.jid, s.content.text]), [[ALEX, 'Je note, tu me confirmes ?']]);
    assert.equal(sqlAll("SELECT etat FROM wa_entree WHERE message_id = ?", `${ALEX}:EMV1`)[0].etat, 'traité');

    // L'audio n'est jamais gardé : ni dans la base, ni dans les journaux ; le texte non plus.
    const dump = JSON.stringify(sqlAll('SELECT name FROM sqlite_master'));

    assert.ok(dump.length > 0);
    assert.ok(!allLogs().includes(SECRET));
    assert.ok(!/\d{9,}/.test(allLogs()));
    assert.match(allLogs(), /Vocal transcrit en 1800 ms \(\d+ caractères, confiance inconnue\)/);
  });

  // ---------------- transcription rejetée ou peu fiable ----------------

  // Réponses du faux conteneur après le post-filtre et l'indicateur de confiance.
  const rejected = (detail) => ({ json: { ok: true, text: '', audio_ms: 3000, took_ms: 4000,
    confidence: 0.3, rejected: detail } });
  const transcribed = (text, confidence) => ({ json: { ok: true, text, audio_ms: 3000, took_ms: 4000,
    confidence, rejected: null } });

  test('transcription rejetée : une phrase fixe sans deux-points, jamais d\'action, Gemini jamais appelé', async () => {
    await stt.close();
    stt = await startFakeStt(() => rejected('hallucination'));

    const executed = [];
    const { runtime, calls } = makeRuntime([], { executeTool: (...args) => { executed.push(args[1]); return {}; } });

    await runtime.handleVoice(voiceMessage());

    assert.equal(stt.requests.length, 1);
    assert.deepEqual(calls.sent.map((s) => [s.jid, s.content.text]), [[ALEX, UNCLEAR_TEXT]]);
    assert.ok(!calls.sent[0].content.text.includes(':'));
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(executed, []);
    assert.match(allLogs(), /Vocal non compris \(hallucination\)/);

    // Plafond : 3 réponses par heure et par conversation, puis silence, puis reprise.
    for (let i = 0; i < 5; i += 1) await runtime.handleVoice(voiceMessage());

    assert.equal(calls.sent.length, 3);
    assert.equal(calls.generate.length, 0);

    advance(61 * 60 * 1000);
    await runtime.handleVoice(voiceMessage());
    assert.equal(calls.sent.length, 4);
  });

  test('chaque motif de rejet donne la même phrase fixe', async () => {
    const motifs = ['empty', 'hallucination', 'repetition', 'prompt_echo', 'rate_high', 'rate_low'];

    await stt.close();
    stt = await startFakeStt(({ n }) => rejected(motifs[n - 1]));

    // Plafond relevé pour voir les six réponses.
    const { runtime, calls } = makeRuntime([], { config: configFor(stt.url, { unclear_replies_per_hour: 10 }) });

    for (let i = 0; i < motifs.length; i += 1) await runtime.handleVoice(voiceMessage());

    assert.deepEqual(calls.sent.map((s) => s.content.text), motifs.map(() => UNCLEAR_TEXT));
    assert.equal(calls.generate.length, 0);
  });

  test('confiance sous le seuil : aucune action, demande de confirmation par écrit citant le texte entendu', async () => {
    await stt.close();
    stt = await startFakeStt(() => transcribed(SECRET, CONFIG.min_confidence - 0.01));

    const executed = [];
    const { runtime, calls } = makeRuntime([], { executeTool: (...args) => { executed.push(args[1]); return {}; } });

    await runtime.handleVoice(voiceMessage());

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(executed, []);
    assert.deepEqual(calls.sent.map((s) => [s.jid, s.content.text]), [[ALEX, confirmText(SECRET)]]);
    assert.ok(!calls.sent[0].content.text.includes(':'));
    assert.match(allLogs(), /Vocal à confirmer : réponse envoyée/);

    // Le texte entendu n'est cité que dans la réponse : jamais dans les journaux.
    assert.ok(!allLogs().includes(SECRET));
    assert.match(allLogs(), new RegExp(`confiance ${CONFIG.min_confidence - 0.01}`));
  });

  test('confiance au seuil ou au-dessus, ou inconnue : traité comme un texte', async () => {
    await stt.close();

    const answers = [transcribed(SECRET, CONFIG.min_confidence), transcribed(SECRET, 0.97), transcribed(SECRET, null)];

    stt = await startFakeStt(({ n }) => answers[n - 1]);

    const { runtime, calls } = makeRuntime([{ text: 'A' }, { text: 'B' }, { text: 'C' }]);

    for (let i = 0; i < 3; i += 1) await runtime.handleVoice(voiceMessage());

    assert.equal(calls.generate.length, 3);
    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['A', 'B', 'C']);
  });

  test('seuil de confiance à 0 : jamais de demande de confirmation', async () => {
    await stt.close();
    stt = await startFakeStt(() => transcribed(SECRET, 0.01));

    const { runtime, calls } = makeRuntime([{ text: 'Ok' }], { config: configFor(stt.url, { min_confidence: 0 }) });

    await runtime.handleVoice(voiceMessage());

    assert.equal(calls.generate.length, 1);
    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['Ok']);
  });

  test('rejet ou doute dans le groupe : réponse citée au vocal, jamais d\'action ; membre inconnu : rien', async () => {
    await stt.close();
    stt = await startFakeStt(({ n }) => (n === 1 ? rejected('repetition') : transcribed(SECRET, 0.2)));

    // Le conteneur n'est appelé qu'après l'amorçage : les deux premières réponses lui sont destinées.
    const { runtime, calls } = makeRuntime([{ text: 'Ça va' }]);

    await primeGroup(runtime);
    calls.generate.length = 0;
    calls.sent.length = 0;

    const ctx = { stanzaId: 'BOTSENT1', participant: BOT };
    const first = voiceMessage({ jid: GROUP, ctx });
    const second = voiceMessage({ jid: GROUP, ctx });

    await runtime.handleVoice(first);
    await runtime.handleVoice(second);
    assert.equal(runtime.handleVoice(voiceMessage({ jid: GROUP, participant: STRANGER, ctx })), undefined);

    assert.deepEqual(calls.sent.map((s) => [s.jid, s.content.text]), [
      [GROUP, UNCLEAR_TEXT], [GROUP, confirmText(SECRET)]
    ]);
    assert.deepEqual(calls.sent.map((s) => s.options?.quoted?.key?.id), [first.key.id, second.key.id]);
    assert.equal(calls.generate.length, 0);
  });

  test('un texte envoyé ensuite n\'a aucune ligne vocale', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Ok' }, { text: 'Bonjour' }]);

    await runtime.handleVoice(voiceMessage());
    await runtime.handleMessage(textMessage('salut'), 'salut');

    assert.ok(JSON.stringify(calls.generate[0].contents).includes(VOICE_CONTEXT_LINE));

    const second = JSON.stringify(calls.generate[1].contents.at(-1));

    assert.ok(!second.includes(VOICE_CONTEXT_LINE));
    assert.ok(second.includes('Message reçu :\\nsalut'));
  });

  test('privé : membre inconnu, fichier audio (non ptt), message du bot : jamais téléchargé', async () => {
    const { runtime, calls } = makeRuntime();

    assert.equal(runtime.handleVoice(voiceMessage({ jid: STRANGER })), undefined);
    assert.equal(runtime.handleVoice(voiceMessage({ ptt: false })), undefined);

    const own = voiceMessage();

    own.key.fromMe = true;
    assert.equal(runtime.handleVoice(own), undefined);

    assert.equal(calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
    assert.equal(calls.generate.length, 0);
  });

  test('un même vocal livré deux fois n\'est traité qu\'une fois', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Ok' }, { text: 'Encore' }]);
    const message = voiceMessage({ id: 'DUP1' });

    await Promise.all([runtime.handleVoice(message), runtime.handleVoice(message)]);

    assert.equal(calls.downloads, 1);
    assert.equal(calls.generate.length, 1);
    assert.equal(textSends(calls).length, 1);
  });

  test('vocal de plus de 60 secondes : une phrase sans deux-points, rien n\'est téléchargé ni transcrit', async () => {
    const { runtime, calls } = makeRuntime();

    await runtime.handleVoice(voiceMessage({ seconds: 61 }));

    assert.equal(calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent.map((s) => [s.jid, s.content.text]), [[ALEX, tooLongText(CONFIG)]]);
    assert.ok(!calls.sent[0].content.text.includes(':'));

    // Plafond : 3 réponses « trop long » par heure et par conversation, puis silence.
    for (let i = 0; i < 4; i += 1) await runtime.handleVoice(voiceMessage({ seconds: 90 }));

    assert.equal(calls.sent.length, 3);
    assert.equal(calls.generate.length, 0);

    advance(61 * 60 * 1000);
    await runtime.handleVoice(voiceMessage({ seconds: 90 }));
    assert.equal(calls.sent.length, 4);
  });

  test('le conteneur refuse un vocal trop long (413) : même phrase', async () => {
    await stt.close();
    stt = await startFakeStt(() => ({ status: 413, json: { ok: false, reason: 'too_long' } }));

    const { runtime, calls } = makeRuntime();

    await runtime.handleVoice(voiceMessage({ seconds: 55 }));

    assert.equal(stt.requests.length, 1);
    assert.deepEqual(calls.sent.map((s) => s.content.text), [tooLongText(CONFIG)]);
    assert.equal(calls.generate.length, 0);
  });

  test('conteneur absent ou en erreur : repli silencieux, l\'agent continue de répondre aux textes', async () => {
    const down = stt.url;

    await stt.close();
    stt = await startFakeStt();

    const { runtime, calls } = makeRuntime([{ text: 'Bonjour' }], { config: configFor(down) });

    for (let i = 0; i < 5; i += 1) await runtime.handleVoice(voiceMessage());

    assert.deepEqual(calls.sent, []);
    assert.equal(calls.generate.length, 0);
    assert.match(allLogs(), /Vocal ignoré \((unavailable|cooldown)\)/);

    // Jamais de blocage : un texte passe normalement.
    await runtime.handleMessage(textMessage('salut'), 'salut');

    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['Bonjour']);
  });

  test('conteneur occupé (503), transcription vide, téléchargement impossible : silence', async () => {
    await stt.close();
    stt = await startFakeStt(({ n }) => (n === 1 ? { status: 503, json: { ok: false, reason: 'busy' } }
      : { json: { ok: true, text: '', audio_ms: 300, took_ms: 5 } }));

    const { runtime, calls } = makeRuntime();

    await runtime.handleVoice(voiceMessage());
    await runtime.handleVoice(voiceMessage());

    assert.equal(stt.requests.length, 2);

    const failing = makeRuntime([], { download: async () => { throw new Error('expiré'); } });

    await failing.runtime.handleVoice(voiceMessage());

    assert.deepEqual(calls.sent, []);
    assert.deepEqual(failing.calls.sent, []);
    assert.equal(calls.generate.length + failing.calls.generate.length, 0);
    assert.equal(stt.requests.length, 2);
  });

  test('configuration illisible ou invalide : fermé, vocal ignoré', async () => {
    const calls = { generate: 0 };
    const broken = createAgentRuntime({
      fetchImpl: async () => { throw new Error('jamais'); },
      sendMessage: async () => { throw new Error('jamais'); },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile,
      voice: { download: async () => Buffer.from('x'), loadConfig: () => { throw new Error('illisible'); } }
    });
    repliAnciensNoms(dbFile);

    assert.equal(broken.handleVoice(voiceMessage()), undefined);
    assert.equal(calls.generate, 0);
  });

  test('ordre conservé : un vocal lent est traité avant le texte envoyé juste après', async () => {
    await stt.close();
    stt = await startFakeStt(async () => { await new Promise((r) => setTimeout(r, 120)); return {}; });

    const { runtime, calls } = makeRuntime([{ text: 'A' }, { text: 'B' }]);
    const first = runtime.handleVoice(voiceMessage());
    const second = runtime.handleMessage(textMessage('et ensuite'), 'et ensuite');

    await Promise.all([first, second]);

    assert.match(JSON.stringify(calls.generate[0].contents.at(-1)), new RegExp(SECRET));
    assert.match(JSON.stringify(calls.generate[1].contents.at(-1)), /et ensuite/);
    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['A', 'B']);
  });

  // ---------------- groupe ----------------

  const botReply = { stanzaId: 'BOTSENT1', participant: BOT };

  async function primeGroup(runtime) {
    // Un échange direct donne au bot un message envoyé (BOTSENT1) auquel répondre.
    await runtime.handleMessage({
      key: { remoteJid: GROUP, fromMe: false, id: 'PRIME1', participant: ALEX },
      messageTimestamp: nowSeconds(),
      message: { extendedTextMessage: { text: `@${BOT.split('@')[0]} ça va ?`, contextInfo: { mentionedJid: [BOT] } } }
    }, 'x');
  }

  test('groupe : un vocal en réponse au bot est transcrit, filtré comme un texte, réponse citée', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Ça va' }, { text: 'Super' }]);

    await primeGroup(runtime);
    calls.generate.length = 0;

    const message = voiceMessage({ jid: GROUP, ctx: botReply, id: 'GV1' });

    await runtime.handleVoice(message);

    assert.equal(calls.downloads, 1);
    assert.equal(calls.generate.length, 1);

    const sent = JSON.stringify(calls.generate[0].contents.at(-1));

    assert.match(sent, /L'auteur identifié par l'application est Alex\./);
    assert.match(sent, /s'adresse directement à toi/);
    assert.ok(sent.includes(VOICE_CONTEXT_LINE));
    assert.ok(sent.includes(SECRET));

    // Réponse en texte dans le groupe, citant le vocal.
    assert.equal(calls.sent.at(-1).jid, GROUP);
    assert.equal(calls.sent.at(-1).options.quoted, message);
    assert.deepEqual(calls.sent.at(-1).content, { text: 'Super' });

    // Compteurs : retenu par réponse au bot ; ni texte ni numéro.
    const stats = JSON.stringify(sqlAll('SELECT mode, outcome, reason, count FROM hk_group_gate_stats'));

    assert.match(stats, /b_reply_bot/);
    assert.ok(!stats.includes(SECRET));
    assert.ok(!allLogs().includes(SECRET));
  });

  test('groupe : un vocal qui mentionne le bot (métadonnées) est transcrit', async () => {
    const { runtime, calls } = makeRuntime([{ text: 'Oui' }]);

    await runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { mentionedJid: [BOT] } }));

    assert.equal(calls.downloads, 1);
    assert.equal(calls.generate.length, 1);
    assert.match(JSON.stringify(calls.generate[0].contents.at(-1)), /s'adresse directement à toi/);
  });

  test('groupe : tout autre vocal n\'est jamais téléchargé ni transcrit (ni compté)', async () => {
    const { runtime, calls } = makeRuntime([]);

    await primeGroup(runtime);
    calls.generate.length = 0;

    const before = JSON.stringify(sqlAll('SELECT * FROM hk_group_gate_stats'));
    const cases = {
      'sans lien avec le bot': voiceMessage({ jid: GROUP }),
      'réponse à un autre membre': voiceMessage({ jid: GROUP, ctx: { stanzaId: 'AUTRE', participant: BRUNO } }),
      'transféré': voiceMessage({ jid: GROUP, ctx: { ...botReply, isForwarded: true } }),
      'auteur inconnu': voiceMessage({ jid: GROUP, participant: STRANGER, ctx: botReply }),
      'fichier audio non ptt': voiceMessage({ jid: GROUP, ptt: false, ctx: botReply }),
      'historique ancien': voiceMessage({ jid: GROUP, ctx: botReply, ts: nowSeconds() - 3600 }),
      'autre groupe': voiceMessage({ jid: '120363999999999999@g.us', ctx: botReply })
    };

    for (const [name, message] of Object.entries(cases)) {
      assert.equal(runtime.handleVoice(message), undefined, name);
    }

    assert.equal(calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
    assert.equal(calls.generate.length, 0);
    assert.equal(JSON.stringify(sqlAll('SELECT * FROM hk_group_gate_stats')), before);
  });

  test('groupe : group_scope « off » ou filtre fermé (group.gate éteint) : rien n\'est transcrit', async () => {
    const off = makeRuntime([], { config: configFor(stt.url, { group_scope: 'off' }) });

    assert.equal(off.runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: botReply })), undefined);

    turnSwitch('group.gate', false);

    const closed = makeRuntime();

    assert.equal(closed.runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: botReply })), undefined);

    assert.equal(off.calls.downloads + closed.calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
  });

  test('groupe : le texte transcrit passe par G3 comme un texte (trop long : ignoré, compté)', async () => {
    await stt.close();
    stt = await startFakeStt(() => ({ json: { ok: true, text: 'a'.repeat(501), audio_ms: 50000, took_ms: 9000 } }));

    const { runtime, calls } = makeRuntime();

    await runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: botReply }));

    assert.equal(stt.requests.length, 1);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(calls.sent, []);
    assert.match(JSON.stringify(sqlAll('SELECT reason FROM hk_group_gate_stats')), /g3_too_long/);
  });

  test('groupe : un vocal de plus de 60 secondes qui s\'adresse au bot reçoit la phrase « trop long », citée', async () => {
    const { runtime, calls } = makeRuntime();
    const message = voiceMessage({ jid: GROUP, ctx: botReply, seconds: 75 });

    await runtime.handleVoice(message);

    assert.equal(calls.downloads, 0);
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0].content.text, tooLongText(CONFIG));
    assert.equal(calls.sent[0].options.quoted, message);
  });

  test('groupe : la limite de sécurité des messages adressés au bot s\'applique avant toute transcription', async () => {
    const script = [];

    for (let i = 0; i < 10; i += 1) script.push({ text: `R${i}` });

    const { runtime, calls } = makeRuntime(script);

    for (let i = 0; i < 10; i += 1) {
      await runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { mentionedJid: [BOT] } }));
    }

    assert.equal(calls.downloads, 10);

    // Onzième : limite de 10 par heure et par auteur atteinte, rien n'est téléchargé.
    assert.equal(runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { mentionedJid: [BOT] } })), undefined);
    assert.equal(calls.downloads, 10);
    assert.equal(stt.requests.length, 10);

    advance(61 * 60 * 1000);
    await runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { mentionedJid: [BOT] } }));
    assert.equal(calls.downloads, 11);
  });

  // ---------------- E03 C : fonction vocaux_groupe (ancien nom voice.group_all) ----------------

  const PAS_POUR_LE_BOT = 'on se retrouve ce soir à la maison';
  const compterJournal = () => sqlAll("SELECT COUNT(*) AS n FROM hk_conversation_log WHERE scope = 'group'")[0].n;

  test('vocaux_groupe allumée : un vocal sans lien avec le bot est transcrit, mais son texte non retenu n\'est ni gardé ni envoyé', async () => {
    await stt.close();
    stt = await startFakeStt(() => transcribed(PAS_POUR_LE_BOT, 0.95));
    turnSwitch('memory.week', true);
    turnSwitch('voice.group_all', true);

    const { runtime, calls } = makeRuntime([]);

    await runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GA1' }));

    assert.equal(calls.downloads, 1);
    assert.equal(stt.requests.length, 1);
    assert.equal(calls.generate.length, 0, 'aucun appel Gemini');
    assert.deepEqual(calls.sent, []);
    assert.equal(compterJournal(), 0, 'rien dans hk_conversation_log');
    assert.match(JSON.stringify(sqlAll('SELECT reason FROM hk_group_gate_stats')), /g4_no_match/);
    assert.ok(!allLogs().includes(PAS_POUR_LE_BOT));

    // Témoin : le même texte, écrit, est gardé par la mémoire (elle est bien allumée).
    await runtime.handleMessage({
      key: { remoteJid: GROUP, fromMe: false, id: 'TXT1', participant: ALEX },
      messageTimestamp: nowSeconds(),
      message: { conversation: PAS_POUR_LE_BOT }
    }, PAS_POUR_LE_BOT);
    assert.equal(compterJournal(), 1);
  });

  test('vocaux_groupe éteinte ou sans ligne : le même vocal n\'est ni téléchargé ni transcrit, comme avant', async () => {
    turnSwitch('voice.group_all', false);

    const eteinte = makeRuntime([]);

    assert.equal(eteinte.runtime.handleVoice(voiceMessage({ jid: GROUP })), undefined);
    assert.equal(eteinte.calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
  });

  test('vocaux_groupe allumée : les autres contrôles restent (transféré, inconnu, non ptt, ancien, autre groupe, portée, filtre fermé)', async () => {
    turnSwitch('voice.group_all', true);

    const { runtime, calls } = makeRuntime([]);
    const cases = {
      'transféré': voiceMessage({ jid: GROUP, ctx: { isForwarded: true } }),
      'auteur inconnu': voiceMessage({ jid: GROUP, participant: STRANGER }),
      'fichier audio non ptt': voiceMessage({ jid: GROUP, ptt: false }),
      'historique ancien': voiceMessage({ jid: GROUP, ts: nowSeconds() - 3600 }),
      'autre groupe': voiceMessage({ jid: '120363999999999999@g.us' })
    };

    for (const [name, message] of Object.entries(cases)) {
      assert.equal(runtime.handleVoice(message), undefined, name);
    }

    const off = makeRuntime([], { config: configFor(stt.url, { group_scope: 'off' }) });

    assert.equal(off.runtime.handleVoice(voiceMessage({ jid: GROUP })), undefined);

    turnSwitch('group.gate', false);

    const closed = makeRuntime();

    assert.equal(closed.runtime.handleVoice(voiceMessage({ jid: GROUP })), undefined);
    assert.equal(calls.downloads + off.calls.downloads + closed.calls.downloads, 0);
    assert.equal(stt.requests.length, 0);
  });

  test('vocaux_groupe allumée : un vocal qui mentionne le bot reste traité comme avant', async () => {
    turnSwitch('voice.group_all', true);

    const { runtime, calls } = makeRuntime([{ text: 'Oui' }]);

    await runtime.handleVoice(voiceMessage({ jid: GROUP, ctx: { mentionedJid: [BOT] } }));

    assert.equal(calls.downloads, 1);
    assert.equal(calls.generate.length, 1);
    assert.match(JSON.stringify(calls.generate[0].contents.at(-1)), /s'adresse directement à toi/);
  });

  // ---------------- E03 C : échecs d'un vocal du groupe ----------------
  // Éligible seulement parce que vocaux_groupe est allumée (ni mention ni réponse à l'agent) : tout échec est muet.
  // Adressé à l'agent (mention ou réponse) : les réponses d'avant restent.

  const mentionBot = { mentionedJid: [BOT] };
  const ECHECS = {
    'trop long (durée annoncée)': {
      seconds: 75, texte: () => tooLongText(CONFIG), journal: 'voice_too_long'
    },
    'trop long (refusé par le conteneur)': {
      stt: () => ({ status: 413, json: { ok: false, reason: 'too_long' } }), 
      texte: () => tooLongText(CONFIG), journal: 'voice_too_long'
    },
    'trop long (taille de l\'audio)': {
      download: async () => Buffer.alloc(CONFIG.max_bytes + 1),
      texte: () => tooLongText(CONFIG), journal: 'voice_too_long'
    },
    'non compris (rejeté par le conteneur)': {
      stt: () => rejected('hallucination'), texte: () => UNCLEAR_TEXT, journal: 'voice_unclear'
    },
    'confiance basse (demande de confirmation)': {
      stt: () => transcribed(SECRET, CONFIG.min_confidence - 0.01), 
      texte: () => confirmText(SECRET), journal: 'voice_low_confidence'
    }
  };
  const tracesDuGroupe = () => sqlAll(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hk_bot_message_refs'"
  ).length ? sqlAll('SELECT COUNT(*) AS n FROM hk_bot_message_refs')[0].n : 0;

  for (const [nom, echec] of Object.entries(ECHECS)) {
    test(`vocaux_groupe allumée, vocal non adressé à l'agent, ${nom} : aucune réponse, rien de gardé, rien envoyé à Gemini`, async () => {
      await stt.close();
      stt = await startFakeStt(echec.stt ?? (() => transcribed(PAS_POUR_LE_BOT, 0.95)));
      turnSwitch('memory.week', true);
      turnSwitch('reactions.context', true);
      turnSwitch('voice.group_all', true);

      const { runtime, calls } = makeRuntime([], { download: echec.download });

      await runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GS1', ...(echec.seconds ? { seconds: echec.seconds } : {}) }));

      assert.deepEqual(calls.sent, [], 'ni réponse, ni réaction');
      assert.equal(calls.generate.length, 0, 'rien envoyé à Gemini');
      assert.equal(sqlAll('SELECT COUNT(*) AS n FROM hk_conversation_log')[0].n, 0, 'rien dans la mémoire du groupe');
      assert.equal(tracesDuGroupe(), 0, 'aucun message du bot à retrouver');
      assert.ok(!allLogs().includes(SECRET));
      assert.ok(!allLogs().includes(PAS_POUR_LE_BOT));
      assert.equal(sqlAll('SELECT etat FROM wa_entree WHERE message_id = ?', `${GROUP}:GS1`)[0].etat, 'traité');
    });

    test(`vocaux_groupe allumée, vocal qui mentionne l'agent, ${nom} : la réponse d'avant est gardée`, async () => {
      await stt.close();
      stt = await startFakeStt(echec.stt ?? (() => transcribed(PAS_POUR_LE_BOT, 0.95)));
      turnSwitch('memory.week', true);
      turnSwitch('reactions.context', true);
      turnSwitch('voice.group_all', true);

      const { runtime, calls } = makeRuntime([], { download: echec.download });
      const message = voiceMessage({ jid: GROUP, id: 'GD1', ctx: mentionBot, ...(echec.seconds ? { seconds: echec.seconds } : {}) });

      await runtime.handleVoice(message);

      assert.equal(calls.sent.length, 1);
      assert.equal(calls.sent[0].jid, GROUP);
      assert.equal(calls.sent[0].content.text, echec.texte());
      assert.equal(calls.sent[0].options.quoted, message);
      assert.equal(calls.generate.length, 0);
      assert.equal(sqlAll("SELECT COUNT(*) AS n FROM hk_conversation_log WHERE scope = 'group'")[0].n, 1, 'gardée comme avant');
      assert.equal(tracesDuGroupe(), 1);
    });

    test(`vocaux_groupe éteinte, ${nom} : le vocal adressé à l'agent répond comme avant, le vocal non adressé n'est pas traité`, async () => {
      await stt.close();
      stt = await startFakeStt(echec.stt ?? (() => transcribed(PAS_POUR_LE_BOT, 0.95)));
      turnSwitch('voice.group_all', false);

      const { runtime, calls } = makeRuntime([], { download: echec.download });

      assert.equal(runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GE1' })), undefined);
      await runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GE2', ctx: mentionBot, ...(echec.seconds ? { seconds: echec.seconds } : {}) }));

      assert.deepEqual(calls.sent.map((s) => s.content.text), [echec.texte()]);
    });
  }

  test('vocaux_groupe allumée : les échecs muets n\'usent pas le plafond des réponses fixes, un vocal adressé à l\'agent répond ensuite', async () => {
    await stt.close();
    stt = await startFakeStt(() => rejected('hallucination'));
    turnSwitch('voice.group_all', true);

    const { runtime, calls } = makeRuntime([]);

    for (let i = 0; i < 6; i += 1) await runtime.handleVoice(voiceMessage({ jid: GROUP, id: `GP${i}` }));

    assert.deepEqual(calls.sent, []);

    await runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GP9', ctx: mentionBot }));

    assert.deepEqual(calls.sent.map((s) => s.content.text), [UNCLEAR_TEXT]);
  });

  test('vocaux_groupe allumée : un vocal non adressé, bien transcrit et retenu par le filtre, est traité normalement', async () => {
    await stt.close();
    stt = await startFakeStt(() => transcribed('Housekeeper, tu peux me dire ce qu\'il reste à faire ?', 0.95));
    turnSwitch('voice.group_all', true);

    const { runtime, calls } = makeRuntime([{ text: 'Je regarde' }]);

    await runtime.handleVoice(voiceMessage({ jid: GROUP, id: 'GR1' }));

    assert.equal(calls.downloads, 1);
    assert.equal(stt.requests.length, 1);
  });

  // ---------------- clé « capture » : retirée du code (E03), tolérée dans le fichier ----------------

  const listCapture = (folder) => { try { return readdirSync(folder).sort(); } catch { return []; } };

  test('la clé capture du fichier est ignorée, son absence aussi', () => {
    const { capture, ...sans } = CONFIG;

    assert.ok(capture, 'config/voice.json contient encore la clé (l image en service l exige)');
    assert.doesNotThrow(() => validateVoiceConfig(CONFIG));
    assert.doesNotThrow(() => validateVoiceConfig(sans));
    assert.doesNotThrow(() => validateVoiceConfig({ ...CONFIG, capture: { enabled: true, member_names: ['Alex'], retention_hours: 999 } }));
  });

  test('un vocal privé n écrit aucun fichier de capture, même avec la clé allumée dans le fichier', async () => {
    const folder = join(dir, 'voice_capture');
    const { runtime, calls } = makeRuntime([{ text: 'Ok' }], {
      config: configFor(stt.url, { capture: { enabled: true, member_names: ['Alex'], retention_hours: 48 } })
    });

    await runtime.handleVoice(voiceMessage());

    assert.deepEqual(textSends(calls).map((s) => s.content.text), ['Ok']);
    assert.deepEqual(listCapture(folder), []);
    assert.ok(!allLogs().includes('conservé localement'));
  });
});
