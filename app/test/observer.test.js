// Scénarios du mode observation avec messages synthétiques et simulation Baileys.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createObserver } from '../src/observation/observer.js';
import { createClassifierClient } from '../src/observation/classifierClient.js';
import { createMetrics } from '../src/observation/metrics.js';
import {
  ObservationViolation, createForwardingGateway, installEgressGuard, lockOutbound
} from '../src/observation/guards.js';
import {
  GROUP_ID, MEMBER_B, OTHER_GROUP_ID, PRIVATE_JID, PRIVATE_LID, captureConsole, fakeSocket, mediaMessage,
  nowSeconds, reactionMessage, startFakeClassifier, testConfig, textMessage
} from './helpers.js';

async function setup(mode = 'rules', configOverrides = {}) {
  const server = await startFakeClassifier(mode);
  const fetched = [];
  const geminiCalls = [];
  // `fetch` global simulé, protégé comme dans index.js.
  const net = { fetch: (input, init) => { fetched.push(String(input)); return fetch(input, init); } };
  installEgressGuard(net, (a) => geminiCalls.push(a));
  const gateway = createForwardingGateway((a) => geminiCalls.push(a));
  const config = testConfig({ classifierUrl: server.url, ...configOverrides });
  const classifier = createClassifierClient({
    baseUrl: config.classifierUrl, timeoutMs: config.classifierTimeoutMs, fetchImpl: net.fetch
  });
  const metrics = createMetrics({ log: () => {} });
  const observer = createObserver({ groupId: GROUP_ID, config, classifier, metrics, startedAt: Date.now() });
  const socket = fakeSocket();
  const violations = [];
  lockOutbound(socket, (a) => violations.push(a));
  const pending = [];
  socket.ev.on('messages.upsert', (event) => { pending.push(observer.handleUpsert(event)); });
  const emit = async (messages, type = 'notify') => {
    socket.ev.emit('messages.upsert', { messages, type });
    return (await pending.at(-1));
  };
  return { server, fetched, geminiCalls, gateway, config, metrics, observer, socket, violations, emit };
}

describe('observation : décisions', () => {
  let ctx;
  let cap;
  beforeEach(async () => { cap = captureConsole(); });
  afterEach(async () => {
    cap.restore();
    if (ctx) {
      // Invariants communs à tous les scénarios.
      assert.deepEqual(ctx.socket.calls, [], 'aucune méthode d\'envoi WhatsApp ne doit être appelée');
      assert.deepEqual(ctx.violations, [], 'aucune tentative d\'envoi');
      assert.deepEqual(ctx.geminiCalls, [], 'aucune tentative d\'appel Gemini');
      for (const u of ctx.fetched) assert.ok(u.startsWith(ctx.server.url), `appel réseau inattendu : ${u}`);
      const snap = JSON.stringify(ctx.metrics.snapshot());
      assert.ok(!snap.includes('@'), 'aucun JID dans les métriques');
      assert.equal(ctx.metrics.snapshot().actions_taken, 0);
      for (const line of cap.lines) assert.ok(!line.includes('@'), 'aucun JID dans les journaux');
      await ctx.server.close();
      ctx = null;
    }
  });

  test('message pertinent -> RELEVANT, aucune action', async () => {
    ctx = await setup();
    const text = 'J\'ai sorti la poubelle ce matin';
    const [r] = await ctx.emit([textMessage(text)]);
    assert.equal(r, 'observed:RELEVANT');
    assert.deepEqual(ctx.server.received, [{ text, context: null }], 'seul le texte est transmis, sans historique');
    assert.equal(ctx.metrics.snapshot().decisions.RELEVANT, 1);
    assert.ok(!JSON.stringify(ctx.metrics.snapshot()).includes('poubelle'), 'aucun texte dans les métriques');
    for (const line of cap.lines) assert.ok(!line.includes('poubelle'), 'aucun texte dans les journaux');
  });

  test('message hors sujet -> IRRELEVANT', async () => {
    ctx = await setup();
    const [r] = await ctx.emit([textMessage('On va au cinéma ce soir ?', { extended: true })]);
    assert.equal(r, 'observed:IRRELEVANT');
    assert.equal(ctx.server.received[0].text, 'On va au cinéma ce soir ?', 'la citation n\'est pas transmise');
    assert.equal(ctx.metrics.snapshot().decisions.IRRELEVANT, 1);
  });

  test('message ambigu -> UNCERTAIN ignoré', async () => {
    ctx = await setup();
    const [r] = await ctx.emit([textMessage('c bon')]);
    assert.equal(r, 'observed:UNCERTAIN');
    assert.equal(ctx.metrics.snapshot().decisions.UNCERTAIN, 1);
  });

  test('groupe non autorisé -> ignoré, non lu, non compté', async () => {
    ctx = await setup();
    const [r] = await ctx.emit([textMessage('La poubelle est pleine', { jid: OTHER_GROUP_ID })]);
    assert.equal(r, 'ignored:other_chat');
    assert.equal(ctx.server.received.length, 0);
    assert.equal(ctx.metrics.snapshot().group_messages_seen, 0);
  });

  test('message privé (numéro ou LID) -> ignoré, non lu, non compté', async () => {
    ctx = await setup();
    const rs = await ctx.emit([
      textMessage('La poubelle est pleine', { jid: PRIVATE_JID }),
      textMessage('La poubelle est pleine', { jid: PRIVATE_LID }),
      textMessage('statut', { jid: 'status@broadcast' })
    ]);
    assert.deepEqual(rs, ['ignored:other_chat', 'ignored:other_chat', 'ignored:other_chat']);
    assert.equal(ctx.server.received.length, 0);
    const snap = ctx.metrics.snapshot();
    assert.equal(snap.group_messages_seen, 0);
    assert.equal(snap.classified, 0);
    assert.equal(Object.values(snap.skipped).reduce((a, b) => a + b, 0), 0, 'les autres discussions ne sont pas comptées');
  });

  test('message envoyé par le bot -> ignoré', async () => {
    ctx = await setup();
    const [r] = await ctx.emit([textMessage('Rappel : poubelles ce soir', { fromMe: true })]);
    assert.equal(r, 'skipped:from_me');
    assert.equal(ctx.server.received.length, 0);
    assert.equal(ctx.metrics.snapshot().skipped.from_me, 1);
  });

  test('événement historique (append, ou message antérieur au démarrage) -> ignoré', async () => {
    ctx = await setup();
    const [a] = await ctx.emit([textMessage('La poubelle est pleine')], 'append');
    const [b] = await ctx.emit([textMessage('La poubelle est pleine', { ts: nowSeconds() - 3600 })], 'notify');
    const [c] = await ctx.emit([textMessage('La poubelle est pleine', { ts: { low: nowSeconds() - 7200, high: 0, unsigned: true } })]);
    assert.deepEqual([a, b, c], ['skipped:history', 'skipped:history', 'skipped:history']);
    assert.equal(ctx.server.received.length, 0);
    assert.equal(ctx.metrics.snapshot().skipped.history, 3);
  });

  test('médias (vocal, image) -> ignorés sans téléchargement', async () => {
    ctx = await setup();
    const rs = await ctx.emit([mediaMessage('audio'), mediaMessage('image')]);
    assert.deepEqual(rs, ['skipped:non_text', 'skipped:non_text']);
    assert.equal(ctx.fetched.length, 0, 'aucun téléchargement');
  });

  test('message trop long -> ignoré sans envoi', async () => {
    ctx = await setup();
    const [r] = await ctx.emit([textMessage('poubelle '.repeat(200))]);
    assert.equal(r, 'skipped:too_long');
    assert.equal(ctx.server.received.length, 0);
  });

  test('observation désactivée (défaut) -> rien n\'est extrait ni envoyé ni compté', async () => {
    ctx = await setup('rules', { observationEnabled: false });
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'ignored:observation_disabled');
    assert.equal(ctx.server.received.length, 0);
    assert.equal(ctx.fetched.length, 0);
    assert.equal(JSON.stringify(ctx.metrics.snapshot().decisions), '{"RELEVANT":0,"IRRELEVANT":0,"UNCERTAIN":0}');
    assert.equal(ctx.metrics.snapshot().group_messages_seen, 0);
  });

  test('réaction du groupe -> observed:reaction, ni classée ni comptée comme message', async () => {
    ctx = await setup();
    const target = textMessage('La poubelle est pleine');
    const rs = await ctx.emit([
      reactionMessage('👍', target),
      reactionMessage('', target, { participant: MEMBER_B }), // retrait
      reactionMessage('merci beaucoup', target),              // texte : invalide
      reactionMessage('✅', target, { ephemeral: true, targetFromMe: true })
    ]);
    assert.deepEqual(rs, ['observed:reaction', 'observed:reaction', 'observed:reaction', 'observed:reaction']);
    assert.equal(ctx.server.received.length, 0, 'jamais envoyée au classificateur');
    const snap = ctx.metrics.snapshot();
    assert.deepEqual(snap.reactions, { added: 2, removed: 1, invalid: 1, on_bot_message: 1 });
    assert.equal(snap.skipped.non_text, 0);
    assert.equal(snap.group_messages_seen, 0);
    assert.equal(snap.classified, 0);
    assert.equal(ctx.fetched.length, 0);
    await ctx.observer.idle();
    assert.match(ctx.metrics.summaryLine(), /· 4 réactions\.$/);
    for (const line of cap.lines) assert.ok(!/\p{Extended_Pictographic}/u.test(line), 'aucun émoji dans la console');
    assert.ok(!JSON.stringify(snap).match(/\p{Extended_Pictographic}/u), 'aucun émoji dans les métriques');
  });

  test('réaction : mêmes filtres que les messages (autre groupe, privé, bot, historique, relivraison)', async () => {
    ctx = await setup();
    const target = textMessage('La poubelle est pleine');
    const [other, priv, lid] = await ctx.emit([
      reactionMessage('👍', target, { jid: OTHER_GROUP_ID }),
      reactionMessage('👍', target, { jid: PRIVATE_JID }),
      reactionMessage('👍', target, { jid: PRIVATE_LID })
    ]);
    assert.deepEqual([other, priv, lid], ['ignored:other_chat', 'ignored:other_chat', 'ignored:other_chat']);
    const [fromMe] = await ctx.emit([reactionMessage('👍', target, { fromMe: true })]);
    assert.equal(fromMe, 'skipped:from_me');
    const [a] = await ctx.emit([reactionMessage('👍', target)], 'append');
    const [b] = await ctx.emit([reactionMessage('👍', target, { ts: nowSeconds() - 3600 })]);
    assert.deepEqual([a, b], ['skipped:history', 'skipped:history']);
    const r = reactionMessage('👍', target);
    const [first] = await ctx.emit([r]);
    const [again] = await ctx.emit([structuredClone(r)]);
    assert.deepEqual([first, again], ['observed:reaction', 'skipped:duplicate']);
    const snap = ctx.metrics.snapshot();
    assert.deepEqual(snap.reactions, { added: 1, removed: 0, invalid: 0, on_bot_message: 0 });
    assert.equal(snap.skipped.from_me, 1);
    assert.equal(snap.skipped.history, 2);
    assert.equal(snap.skipped.duplicate, 1);
    assert.equal(snap.group_messages_seen, 0);
  });

  test('observation désactivée -> réaction ignorée, rien n\'est compté', async () => {
    ctx = await setup('rules', { observationEnabled: false });
    const [r] = await ctx.emit([reactionMessage('👍', textMessage('x'))]);
    assert.equal(r, 'ignored:observation_disabled');
    assert.deepEqual(ctx.metrics.snapshot().reactions, { added: 0, removed: 0, invalid: 0, on_bot_message: 0 });
  });

  test('les médias restent non_text ; les messages texte restent classés à côté des réactions', async () => {
    ctx = await setup();
    const text = textMessage('La poubelle est pleine');
    const rs = await ctx.emit([mediaMessage('image'), reactionMessage('👍', text), text]);
    assert.deepEqual(rs, ['skipped:non_text', 'observed:reaction', 'observed:RELEVANT']);
    const snap = ctx.metrics.snapshot();
    assert.equal(snap.skipped.non_text, 1);
    assert.equal(snap.group_messages_seen, 2);
    assert.equal(snap.reactions.added, 1);
    assert.equal(ctx.server.received.length, 1, 'seul le message texte est classé');
  });
});

describe('observation : erreurs -> abstention', () => {
  let ctx;
  afterEach(async () => {
    assert.deepEqual(ctx.socket.calls, []);
    assert.deepEqual(ctx.geminiCalls, []);
    assert.equal(ctx.metrics.snapshot().classified, 0, 'aucune décision enregistrée sur erreur');
    await ctx.server.close();
  });

  test('classificateur indisponible (connexion refusée)', async () => {
    ctx = await setup();
    // Service arrêté : le port ne répond plus.
    await ctx.server.close();
    ctx.server = { close: async () => {} };
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:unavailable');
    assert.equal(ctx.metrics.snapshot().abstentions.unavailable, 1);
  });

  test('classificateur occupé (503)', async () => {
    ctx = await setup('busy');
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:unavailable');
  });

  test('erreur serveur (500)', async () => {
    ctx = await setup('error500');
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:http_error');
  });

  test('délai d\'attente dépassé', async () => {
    ctx = await setup('hang', { classifierTimeoutMs: 300 });
    const t0 = Date.now();
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:timeout');
    assert.ok(Date.now() - t0 < 2000, 'le délai est respecté');
    assert.equal(ctx.metrics.snapshot().abstentions.timeout, 1);
  });

  test('réponse JSON mal formée', async () => {
    ctx = await setup('malformed');
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:malformed');
  });

  test('réponse de structure inattendue (décision inconnue)', async () => {
    ctx = await setup('bad_shape');
    const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
    assert.equal(r, 'abstained:malformed');
  });

  test('client qui lève une exception -> abstention', async () => {
    ctx = await setup();
    const observer = createObserver({
      groupId: GROUP_ID, config: ctx.config, metrics: ctx.metrics,
      classifier: { classify: async () => { throw new Error('boom'); } }
    });
    const [r] = await observer.handleUpsert({ type: 'notify', messages: [textMessage('La poubelle est pleine')] });
    assert.equal(r, 'abstained:internal');
  });

  test('file saturée -> messages excédentaires ignorés', async () => {
    ctx = await setup('rules', { maxQueue: 2 });
    const rs = await ctx.emit([1, 2, 3, 4].map((i) => textMessage(`La poubelle ${i}`)));
    assert.deepEqual(rs.slice(2), ['skipped:backlog', 'skipped:backlog']);
    assert.equal(ctx.metrics.snapshot().skipped.backlog, 2);
    ctx.metrics.reset(); // les deux premiers ont été classés : remise à zéro pour l'invariant commun
  });
});

describe('observation : Gemini et envoi WhatsApp impossibles', () => {
  test('tentative d\'appel Gemini : passerelle et fetch refusent', async () => {
    const ctx = await setup('forward');
    try {
      // Le serveur prétend forward_to_gemini=true : traité comme anomalie, abstention, rien n'est transmis.
      const [r] = await ctx.emit([textMessage('La poubelle est pleine')]);
      assert.equal(r, 'abstained:malformed');
      assert.deepEqual(ctx.geminiCalls, [], 'l\'observateur n\'a tenté aucun appel Gemini');

      assert.throws(() => ctx.gateway.forwardToGemini({ text: 'x' }), ObservationViolation);
      await assert.rejects(
        (async () => {
          const net = { fetch: () => { throw new Error('ne doit pas être atteint'); } };
          installEgressGuard(net);
          return net.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent', { method: 'POST' });
        })(),
        ObservationViolation
      );
      await assert.rejects(
        (async () => {
          const net = { fetch: () => { throw new Error('ne doit pas être atteint'); } };
          installEgressGuard(net);
          return net.fetch(new URL('https://us-central1-aiplatform.googleapis.com/v1/projects/p'));
        })(),
        ObservationViolation
      );
      assert.deepEqual(ctx.geminiCalls, ['gemini.forward'], 'seule la tentative explicite a été bloquée');
      assert.ok(ctx.fetched.every((u) => u.startsWith(ctx.server.url)));
    } finally {
      await ctx.server.close();
    }
  });

  test('tentative d\'envoi WhatsApp : toutes les méthodes d\'envoi lèvent une exception', async () => {
    const socket = fakeSocket();
    const violations = [];
    lockOutbound(socket, (a) => violations.push(a));
    assert.throws(() => socket.sendMessage(GROUP_ID, { text: 'Bonjour' }), ObservationViolation);
    assert.throws(() => socket.relayMessage(GROUP_ID, {}, {}), ObservationViolation);
    assert.throws(() => socket.readMessages([{ remoteJid: GROUP_ID, id: 'X' }]), ObservationViolation);
    assert.throws(() => socket.sendPresenceUpdate('composing', GROUP_ID), ObservationViolation);
    assert.throws(() => socket.sendReceipt(GROUP_ID, undefined, ['X'], 'read'), ObservationViolation);
    assert.throws(() => socket.groupParticipantsUpdate(GROUP_ID, [], 'add'), ObservationViolation);
    // Le verrou ne peut pas être retiré.
    assert.throws(() => { 'use strict'; socket.sendMessage = async () => 'contourné'; }, TypeError);
    assert.throws(() => Object.defineProperty(socket, 'sendMessage', { value: () => 'contourné' }), TypeError);
    assert.deepEqual(socket.calls, [], 'les vraies méthodes d\'envoi ne sont jamais atteintes');
    assert.equal(violations.length, 6);
  });
});
