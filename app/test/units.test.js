// Tests unitaires : configuration, extraction, client, métriques, verrous.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadObservationConfig } from '../src/observation/config.js';
import {
  extractQuoted, extractReaction, extractText, messageKind, messageTimestampSeconds
} from '../src/observation/extract.js';
import { authorCode, refCode } from '../src/observation/journal.js';
import { GROUP_ID, MEMBER_A, reactionMessage, textMessage } from './helpers.js';
import { parseClassification } from '../src/observation/classifierClient.js';
import { createMetrics } from '../src/observation/metrics.js';
import { isDeniedHost, installEgressGuard, OUTBOUND_METHODS } from '../src/observation/guards.js';

describe('configuration', () => {
  test('observation désactivée par défaut, transmission toujours désactivée', () => {
    const c = loadObservationConfig({});
    assert.equal(c.observationEnabled, false);
    assert.equal(c.forwardingEnabled, false);
    assert.equal(c.classifierUrl, 'http://laya:8088');
    assert.ok(Object.isFrozen(c));
  });

  test('OBSERVATION_ENABLED=true active l\'observation, valeurs ambiguës refusées', () => {
    assert.equal(loadObservationConfig({ OBSERVATION_ENABLED: 'true' }).observationEnabled, true);
    assert.equal(loadObservationConfig({ OBSERVATION_ENABLED: ' FALSE ' }).observationEnabled, false);
    for (const v of ['1', 'yes', 'oui', 'on']) {
      assert.throws(() => loadObservationConfig({ OBSERVATION_ENABLED: v }));
    }
  });

  test('FORWARDING_ENABLED=true est refusé', () => {
    assert.throws(() => loadObservationConfig({ FORWARDING_ENABLED: 'true' }), /Gemini/);
  });

  test('URL du classificateur : http interne uniquement', () => {
    assert.throws(() => loadObservationConfig({ CLASSIFIER_URL: 'https://generativelanguage.googleapis.com' }));
    assert.throws(() => loadObservationConfig({ CLASSIFIER_URL: 'http://user:pw@laya:8088' }));
    assert.throws(() => loadObservationConfig({ CLASSIFIER_URL: 'http://laya:8088/?k=1' }));
    assert.equal(loadObservationConfig({ CLASSIFIER_URL: 'http://laya:9000/' }).classifierUrl, 'http://laya:9000');
  });

  test('bornes numériques vérifiées', () => {
    assert.throws(() => loadObservationConfig({ CLASSIFIER_TIMEOUT_MS: '10' }));
    assert.throws(() => loadObservationConfig({ CLASSIFIER_MAX_TEXT_CHARS: 'abc' }));
  });
});

describe('extraction', () => {
  test('texte simple, texte étendu sans citation, enveloppe éphémère', () => {
    assert.equal(extractText({ conversation: 'salut' }), 'salut');
    assert.equal(extractText({ extendedTextMessage: { text: 'ok', contextInfo: { quotedMessage: { conversation: 'cité' } } } }), 'ok');
    assert.equal(extractText({ ephemeralMessage: { message: { conversation: 'éphémère' } } }), 'éphémère');
  });

  test('médias, réactions, messages système : pas de texte', () => {
    assert.equal(extractText({ imageMessage: { caption: 'légende' } }), null);
    assert.equal(extractText({ audioMessage: { ptt: true } }), null);
    assert.equal(extractText({ reactionMessage: { text: '👍' } }), null);
    assert.equal(extractText({ protocolMessage: { type: 0 } }), null);
    assert.equal(extractText(null), null);
    assert.equal(messageKind({ audioMessage: {} }), 'vocal');
    assert.equal(messageKind({ conversation: 'x' }), 'texte');
  });

  test('horodatages Baileys', () => {
    assert.equal(messageTimestampSeconds({ messageTimestamp: 1700000000 }), 1700000000);
    assert.equal(messageTimestampSeconds({ messageTimestamp: '1700000000' }), 1700000000);
    assert.equal(messageTimestampSeconds({ messageTimestamp: { toNumber: () => 42 } }), 42);
    assert.equal(messageTimestampSeconds({ messageTimestamp: { low: 7, high: 0 } }), 7);
    assert.equal(messageTimestampSeconds({}), null);
  });

  test('citation : texte et identifiant du message cité (quotedId), null sans citation', () => {
    assert.deepEqual(extractQuoted({ conversation: 'x' }), { isReply: false, quotedText: null, quotedId: null });
    const q = extractQuoted({ extendedTextMessage: { text: 'ok', contextInfo: { stanzaId: 'ABC', quotedMessage: { conversation: 'cité' } } } });
    assert.deepEqual(q, { isReply: true, quotedText: 'cité', quotedId: 'ABC' });
    const noId = extractQuoted({ extendedTextMessage: { text: 'ok', contextInfo: { quotedMessage: { conversation: 'cité' } } } });
    assert.equal(noId.quotedId, null);
  });
});

describe('extraction des réactions', () => {
  const target = textMessage('cible');
  const key = { remoteJid: GROUP_ID, fromMe: false, id: target.key.id, participant: MEMBER_A };

  test('réaction normale : émoji, cible, auteur de la cible, heure', () => {
    const r = extractReaction(reactionMessage('👍', target, { senderMs: 1700000000123 }).message);
    assert.deepEqual(r, {
      emoji: '👍', removed: false, invalid: false, targetId: target.key.id, targetFromMe: false,
      targetParticipant: MEMBER_A, senderMs: 1700000000123
    });
    assert.equal(messageKind(reactionMessage('👍', target).message), 'réaction');
  });

  test('émojis composés acceptés : peau, drapeau, séquence ZWJ, cœur avec sélecteur', () => {
    for (const e of ['👍🏽', '🇫🇷', '👨‍👩‍👧', '❤️', '1️⃣']) {
      const r = extractReaction({ reactionMessage: { key, text: e } });
      assert.equal(r.emoji, e, e);
      assert.equal(r.invalid, false, e);
    }
  });

  test('retrait : texte vide ou absent', () => {
    for (const text of ['', undefined, null]) {
      const r = extractReaction({ reactionMessage: { key, text } });
      assert.equal(r.removed, true);
      assert.equal(r.emoji, null);
      assert.equal(r.invalid, false);
    }
  });

  test('enveloppe éphémère, cible du bot, horodatage Long ou chaîne', () => {
    const asBot = extractReaction(reactionMessage('✅', target, { ephemeral: true, targetFromMe: true }).message);
    assert.equal(asBot.emoji, '✅');
    assert.equal(asBot.targetFromMe, true);
    // Long protobufjs : 32 bits bas (signés en JS) + 32 bits hauts ; les millisecondes dépassent 2^32.
    const ms = 1700000000123;
    const long = { low: ms % 4294967296 | 0, high: Math.floor(ms / 4294967296), unsigned: false };
    assert.equal(extractReaction({ reactionMessage: { key, text: '👍', senderTimestampMs: long } }).senderMs, ms);
    assert.equal(extractReaction({ reactionMessage: { key, text: '👍', senderTimestampMs: { toNumber: () => ms } } }).senderMs, ms);
    assert.equal(extractReaction({ reactionMessage: { key, text: '👍', senderTimestampMs: String(ms) } }).senderMs, ms);
    assert.equal(extractReaction({ reactionMessage: { key, text: '👍' } }).senderMs, null);
    assert.equal(extractReaction({ reactionMessage: { key, text: '👍', senderTimestampMs: 'abc' } }).senderMs, null);
  });

  test('texte qui n\'est pas un émoji : invalide, jamais conservé', () => {
    for (const text of ['merci beaucoup', 'ok', 'a👍', '12', '#', '👍'.repeat(17), ' ', '<script>', 42]) {
      const r = extractReaction({ reactionMessage: { key, text } });
      assert.equal(r.emoji, null, String(text));
      assert.equal(r.invalid, true, String(text));
      assert.equal(r.removed, false, String(text));
      assert.ok(!JSON.stringify(r).includes('merci'), 'aucun texte dans le résultat');
    }
  });

  test('pas une réaction : null ; clé de cible absente tolérée', () => {
    assert.equal(extractReaction({ conversation: 'x' }), null);
    assert.equal(extractReaction({ imageMessage: {} }), null);
    assert.equal(extractReaction(null), null);
    assert.equal(extractReaction({ reactionMessage: 'x' }), null);
    const r = extractReaction({ reactionMessage: { text: '👍' } });
    assert.deepEqual([r.targetId, r.targetFromMe, r.targetParticipant], [null, false, null]);
  });
});

describe('références pseudonymisées', () => {
  test('refCode : déterministe, 16 hex, dépend de la clé, distinct du code auteur', () => {
    const key = Buffer.alloc(32, 7);
    const code = refCode(key, 'SYNTH1');
    assert.match(code, /^[0-9a-f]{16}$/);
    assert.equal(refCode(key, 'SYNTH1'), code);
    assert.notEqual(refCode(key, 'SYNTH2'), code);
    assert.notEqual(refCode(Buffer.alloc(32, 8), 'SYNTH1'), code);
    assert.notEqual(authorCode(key, 'SYNTH1'), code.slice(0, 12), 'domaine distinct du code auteur');
    assert.equal(refCode(key, ''), null);
    assert.equal(refCode(key, undefined), null);
    assert.ok(!code.includes('SYNTH'));
  });
});

describe('réponse du classificateur', () => {
  const ok = { api_version: 1, decision: 'RELEVANT', confidence: 0.9, forward_to_gemini: false, latency_ms: 2000, route: 'auto' };
  test('réponse valide acceptée', () => {
    assert.equal(parseClassification(ok).decision, 'RELEVANT');
  });
  test('réponses anormales refusées', () => {
    for (const bad of [
      null, [], 'RELEVANT', {},
      { ...ok, api_version: 2 },
      { ...ok, decision: 'relevant' },
      { ...ok, confidence: 1.5 },
      { ...ok, confidence: '0.9' },
      { ...ok, forward_to_gemini: true },
      { ...ok, forward_to_gemini: undefined },
      { ...ok, latency_ms: -1 }
    ]) {
      assert.deepEqual(parseClassification(bad), { ok: false, error: 'malformed' }, JSON.stringify(bad));
    }
  });
});

describe('métriques', () => {
  test('compteurs agrégés, clés inconnues refusées', () => {
    const m = createMetrics({ log: () => {} });
    m.groupMessage();
    m.decision('RELEVANT', 2100);
    m.decision('UNCERTAIN', 900);
    m.abstained('timeout');
    m.skipped('history');
    const s = m.snapshot();
    assert.equal(s.classified, 2);
    assert.equal(s.latency_ms.lt_2_5s, 1);
    assert.equal(s.latency_ms.lt_1s, 1);
    assert.equal(s.abstentions.timeout, 1);
    assert.throws(() => m.skipped('120363@g.us'));
    assert.throws(() => m.decision('autre chose'));
    assert.match(m.summaryLine(), /2 classés/);
  });

  test('écriture atomique en 0600, reprise du cumul, fichier invalide ignoré', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'obs-'));
    const file = join(dir, 'observation', 'metrics.json');
    const m = createMetrics({ file, log: () => {} });
    m.decision('IRRELEVANT', 3000);
    assert.equal(await m.flush(), true);
    assert.equal(await m.flush(), false, 'rien à écrire si inchangé');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.decisions.IRRELEVANT, 1);
    assert.deepEqual(Object.keys(saved).sort(),
      ['abstentions', 'actions_taken', 'classified', 'decisions', 'group_messages_seen', 'latency_ms', 'reactions',
        'schema', 'since', 'skipped']);
    assert.deepEqual(saved.reactions, { added: 0, removed: 0, invalid: 0, on_bot_message: 0 });

    const m2 = createMetrics({ file, log: () => {} });
    assert.equal(await m2.load(), true);
    assert.equal(m2.snapshot().decisions.IRRELEVANT, 1);
    assert.equal(m2.snapshot().since, saved.since);

    // Ancien fichier sans le compteur « duplicate » (ajouté le 2026-12-06) : repris, compteur à 0.
    const { duplicate, ...oldSkipped } = saved.skipped;
    assert.equal(duplicate, 0);
    await writeFile(file, JSON.stringify({ ...saved, skipped: oldSkipped }));
    const mOld = createMetrics({ file, log: () => {} });
    assert.equal(await mOld.load(), true);
    assert.equal(mOld.snapshot().skipped.duplicate, 0);
    assert.equal(mOld.snapshot().decisions.IRRELEVANT, 1);

    // Ancien fichier sans le groupe « reactions » (ajouté le 2026-12-08) : repris, groupe à zéro.
    const { reactions, ...oldFile } = saved;
    await writeFile(file, JSON.stringify(oldFile));
    const mNoReactions = createMetrics({ file, log: () => {} });
    assert.equal(await mNoReactions.load(), true);
    assert.deepEqual(mNoReactions.snapshot().reactions, { added: 0, removed: 0, invalid: 0, on_bot_message: 0 });
    assert.equal(mNoReactions.snapshot().decisions.IRRELEVANT, 1);
    assert.equal(mNoReactions.snapshot().since, saved.since);

    // Groupe présent mais corrompu : fichier refusé, comme les autres groupes.
    await writeFile(file, JSON.stringify({ ...saved, reactions: { added: 'x' } }));
    assert.equal(await createMetrics({ file, log: () => {} }).load(), false);

    await writeFile(file, JSON.stringify({ ...saved, decisions: { RELEVANT: 'x' } }));
    const m3 = createMetrics({ file, log: () => {} });
    assert.equal(await m3.load(), false);
    assert.equal(m3.snapshot().decisions.IRRELEVANT, 0);
  });

  test('réactions : une catégorie par réaction, on_bot_message en plus, ni émoji ni identifiant', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'obs-'));
    const file = join(dir, 'metrics.json');
    const m = createMetrics({ file, log: () => {} });
    m.reaction({});
    m.reaction({ targetFromBot: true });
    m.reaction({ removed: true });
    m.reaction({ invalid: true, targetFromBot: true });
    const s = m.snapshot();
    assert.deepEqual(s.reactions, { added: 2, removed: 1, invalid: 1, on_bot_message: 2 });
    assert.equal(s.group_messages_seen, 0);
    assert.equal(s.skipped.non_text, 0);
    assert.match(m.summaryLine(), /· 4 réactions\.$/);
    assert.equal(await m.flush(), true);
    const raw = await readFile(file, 'utf8');
    assert.ok(!raw.includes('@') && !raw.includes('SYNTH'));
    const m2 = createMetrics({ file, log: () => {} });
    assert.equal(await m2.load(), true);
    assert.deepEqual(m2.snapshot().reactions, s.reactions);
  });
});

describe('verrous', () => {
  test('hôtes Gemini refusés, autres hôtes autorisés', async () => {
    assert.ok(isDeniedHost('generativelanguage.googleapis.com'));
    assert.ok(isDeniedHost('europe-west1-aiplatform.googleapis.com'));
    assert.ok(!isDeniedHost('mmg.whatsapp.net'));
    assert.ok(!isDeniedHost('laya'));
    const seen = [];
    const net = { fetch: async (u) => { seen.push(String(u)); return 'ok'; } };
    installEgressGuard(net);
    installEgressGuard(net); // idempotent
    assert.equal(await net.fetch('https://mmg.whatsapp.net/media'), 'ok');
    await assert.rejects(net.fetch(new Request('https://generativelanguage.googleapis.com/v1')), { name: 'ObservationViolation' });
    assert.deepEqual(seen, ['https://mmg.whatsapp.net/media']);
  });

  test('la liste des méthodes verrouillées couvre l\'envoi de messages et les accusés de lecture', () => {
    for (const m of ['sendMessage', 'relayMessage', 'readMessages', 'sendReceipt', 'sendPresenceUpdate']) {
      assert.ok(OUTBOUND_METHODS.includes(m), m);
    }
  });
});
