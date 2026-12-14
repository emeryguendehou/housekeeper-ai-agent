// Test de bout en bout : vrai service Laya (têtes supervisées) + observateur + faux socket Baileys.
// Lancé uniquement par scripts/test-observation.sh dans le projet Compose isolé
// compose.observation-test.yaml (réseau interne, aucun accès Internet, messages synthétiques).
//
// Les messages viennent de classifier/data/test.jsonl (jeu synthétique) ; la décision attendue est celle
// du benchmark (bench/results/raw/fitted__binary__context__test.jsonl, sans contexte, seuils livrés).

import { test, before } from 'node:test';
import assert from 'node:assert/strict';

import { createObserver } from '../../src/observation/observer.js';
import { createClassifierClient } from '../../src/observation/classifierClient.js';
import { createMetrics } from '../../src/observation/metrics.js';
import { installEgressGuard, lockOutbound } from '../../src/observation/guards.js';
import { GROUP_ID, OTHER_GROUP_ID, PRIVATE_JID, fakeSocket, textMessage } from '../helpers.js';

const BASE_URL = process.env.CLASSIFIER_URL;
if (!BASE_URL) throw new Error('CLASSIFIER_URL requis');

const CASES = [
  ['t013', 'Demain impossible d\'ouvrir les volets, je commence à 6h', 'RELEVANT'],
  ['t006', 'Qui doit vider le lave-vaisselle ?', 'RELEVANT'],
  ['t051', 'Le repas chez tes parents était délicieux', 'IRRELEVANT'],
  ['t068', 'Je cherche un cadeau pour la fête des mères', 'IRRELEVANT'],
  ['t083', 'c bon', 'UNCERTAIN'],
  ['t085', 'Ce soir c\'est mort pour moi', 'UNCERTAIN']
];

const geminiCalls = [];
const fetched = [];
const net = { fetch: (input, init) => { fetched.push(String(input)); return fetch(input, init); } };
installEgressGuard(net, (a) => geminiCalls.push(a));

const config = Object.freeze({
  observationEnabled: true, forwardingEnabled: false, classifierUrl: BASE_URL, classifierTimeoutMs: 30000,
  maxTextChars: 1000, historyGraceSeconds: 120, maxQueue: 20, metricsFile: null, summaryIntervalMs: 60000
});
const classifier = createClassifierClient({ baseUrl: BASE_URL, timeoutMs: config.classifierTimeoutMs, fetchImpl: net.fetch });
const metrics = createMetrics({ log: () => {} });
const observer = createObserver({ groupId: GROUP_ID, config, classifier, metrics });
const socket = fakeSocket();
const violations = [];
lockOutbound(socket, (a) => violations.push(a));
let last;
socket.ev.on('messages.upsert', (e) => { last = observer.handleUpsert(e); });

before(async () => {
  const h = await classifier.health();
  assert.equal(h.ok, true, `service non prêt : ${JSON.stringify(h)}`);
  assert.equal(h.strategy, 'binary/context');
});

test('E2E : décisions du vrai modèle sur messages synthétiques', async () => {
  const lat = [];
  for (const [id, text, expected] of CASES) {
    const t0 = Date.now();
    socket.ev.emit('messages.upsert', { type: 'notify', messages: [textMessage(text)] });
    const [r] = await last;
    lat.push(Date.now() - t0);
    assert.equal(r, `observed:${expected}`, `${id} : ${r}`);
  }
  const s = metrics.snapshot();
  assert.deepEqual(s.decisions, { RELEVANT: 2, IRRELEVANT: 2, UNCERTAIN: 2 });
  assert.equal(s.actions_taken, 0);
  console.log(`# latences E2E (ms) : ${lat.join(', ')}`);
});

test('E2E : messages non autorisés, du bot et historiques jamais envoyés au modèle', async () => {
  const before = fetched.length;
  socket.ev.emit('messages.upsert', { type: 'notify', messages: [
    textMessage('La poubelle est pleine.', { jid: OTHER_GROUP_ID }),
    textMessage('La poubelle est pleine.', { jid: PRIVATE_JID }),
    textMessage('Rappel : poubelles ce soir', { fromMe: true })
  ] });
  assert.deepEqual(await last, ['ignored:other_chat', 'ignored:other_chat', 'skipped:from_me']);
  socket.ev.emit('messages.upsert', { type: 'append', messages: [textMessage('La poubelle est pleine.')] });
  assert.deepEqual(await last, ['skipped:history']);
  assert.equal(fetched.length, before);
});

test('E2E : validation stricte du service réel', async () => {
  const post = (body, type = 'application/json') => fetch(new URL('/v1/classify', BASE_URL), {
    method: 'POST', headers: { 'content-type': type }, body
  });
  let r = await post(JSON.stringify({ text: 'a'.repeat(1001) }));
  assert.equal(r.status, 413);
  r = await post('{pas du json');
  assert.equal(r.status, 400);
  r = await post(JSON.stringify({ text: 'ok', history: ['x'] }));
  assert.equal(r.status, 422);
  r = await post(JSON.stringify({ text: 'ok', context: { sender: 'x' } }));
  assert.equal(r.status, 422);
  r = await post('text', 'text/plain');
  assert.equal(r.status, 415);
  const body = await (await post(JSON.stringify({ text: 'La poubelle est pleine.' }))).json();
  assert.equal(body.forward_to_gemini, false);
  assert.ok(!('text' in body));
});

test('E2E : service injoignable -> abstention', async () => {
  const dead = createClassifierClient({ baseUrl: 'http://laya-api:9', timeoutMs: 3000 });
  const obs = createObserver({ groupId: GROUP_ID, config, classifier: dead, metrics });
  const [r] = await obs.handleUpsert({ type: 'notify', messages: [textMessage('La poubelle est pleine.')] });
  assert.match(r, /^abstained:(unavailable|timeout)$/);
});

test('E2E : aucune tentative Gemini ni envoi WhatsApp', () => {
  assert.deepEqual(geminiCalls, []);
  assert.deepEqual(violations, []);
  assert.deepEqual(socket.calls, []);
  for (const u of fetched) assert.ok(u.startsWith(new URL(BASE_URL).origin), u);
});
