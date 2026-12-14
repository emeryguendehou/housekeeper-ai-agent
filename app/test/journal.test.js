// Journal local des messages (OBSERVATION_STORE_MESSAGES=true) et outils d'étiquetage : messages synthétiques.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, access, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createObserver } from '../src/observation/observer.js';
import { createClassifierClient } from '../src/observation/classifierClient.js';
import { createMetrics } from '../src/observation/metrics.js';
import { createJournal, readJsonl, scrubMentions } from '../src/observation/journal.js';
import { loadObservationConfig } from '../src/observation/config.js';
import { hasChoreKeyword } from '../src/observation/keywords.js';
import { computeReactionStats, computeStats, currentReactions, wilsonLower } from '../tools/stats.js';
import { latestLabels } from '../tools/stats.js';
import {
  GROUP_ID, MEMBER_A, MEMBER_B, OTHER_GROUP_ID, PRIVATE_JID, captureConsole, mediaMessage, nowSeconds,
  reactionMessage, startFakeClassifier, testConfig, textMessage
} from './helpers.js';

async function setup(mode = 'rules', overrides = {}) {
  const server = await startFakeClassifier(mode);
  const dir = join(await mkdtemp(join(tmpdir(), 'journal-')), 'observation');
  const config = testConfig({ classifierUrl: server.url, ...overrides });
  const classifier = createClassifierClient({ baseUrl: config.classifierUrl, timeoutMs: config.classifierTimeoutMs });
  const metrics = createMetrics({ log: () => {} });
  const journal = createJournal({ dir });
  const observer = createObserver({ groupId: GROUP_ID, config, classifier, metrics, journal, startedAt: Date.now() });
  const emit = (messages, type = 'notify') => observer.handleUpsert({ messages, type });
  const rows = async () => { await journal.idle(); return (await readJsonl(journal.file)).rows; };
  return { server, dir, journal, metrics, emit, rows };
}

describe('journal local des messages', () => {
  test('message texte du groupe : texte, citation, mot ménager et décision enregistrés ; fichier 0600, dossier 0700', async () => {
    const cap = captureConsole();
    const ctx = await setup();
    try {
      const m = textMessage('J\'ai sorti la poubelle ce matin', { extended: true });
      const [r] = await ctx.emit([m]);
      assert.equal(r, 'observed:RELEVANT');
      const [row] = await ctx.rows();
      assert.equal(row.schema, 'housekeeper-observation-journal/1');
      assert.equal(row.text, 'J\'ai sorti la poubelle ce matin');
      assert.equal(row.is_reply, true);
      assert.equal(row.quoted_text, 'citation à ne pas lire');
      assert.equal(row.keyword, true);
      assert.deepEqual(row.model, { decision: 'RELEVANT', confidence: 0.9, route: 'auto' });
      assert.match(row.id, /^[0-9a-f-]{36}$/);
      assert.ok(!row.id.includes('SYNTH'), 'pas d\'identifiant WhatsApp');
      assert.match(row.author, /^[0-9a-f]{12}$/);
      assert.ok(row.message_time.startsWith(new Date().toISOString().slice(0, 4)));
      const raw = await readFile(ctx.journal.file, 'utf8');
      assert.ok(!raw.includes('@'), 'aucun JID dans le journal');
      assert.ok(!raw.includes('100000000000001'), 'aucun numéro / LID dans le journal');
      assert.ok(!raw.includes('Membre synthétique'), 'aucun nom affiché dans le journal');
      assert.equal((await stat(ctx.journal.file)).mode & 0o777, 0o600);
      assert.equal((await stat(ctx.dir)).mode & 0o777, 0o700);
      assert.equal((await stat(join(ctx.dir, 'journal.key'))).mode & 0o777, 0o600);
      for (const line of cap.lines) assert.ok(!line.includes('poubelle'), 'aucun texte dans la console');
    } finally {
      cap.restore();
      await ctx.server.close();
    }
  });

  test('autres discussions, messages du bot, historique et médias : jamais enregistrés', async () => {
    const ctx = await setup();
    try {
      await ctx.emit([
        textMessage('La poubelle est pleine', { jid: OTHER_GROUP_ID }),
        textMessage('La poubelle est pleine', { jid: PRIVATE_JID }),
        textMessage('Rappel poubelle', { fromMe: true }),
        mediaMessage('image')
      ]);
      await ctx.emit([textMessage('La poubelle est pleine', { ts: nowSeconds() - 3600 })]);
      await ctx.emit([textMessage('La poubelle est pleine')], 'append');
      assert.deepEqual(await ctx.rows(), []);
      await assert.rejects(access(ctx.journal.file), 'aucun fichier créé');
    } finally {
      await ctx.server.close();
    }
  });

  test('abstention et message trop long : enregistrés avec la raison, pour étiquetage', async () => {
    const ctx = await setup('error500', { maxTextChars: 50 });
    try {
      await ctx.emit([textMessage('On va au cinéma ce soir ?'), textMessage('x'.repeat(60))]);
      const rows = await ctx.rows();
      assert.equal(rows.length, 2);
      const byText = Object.fromEntries(rows.map((r) => [r.text.slice(0, 5), r.model]));
      assert.deepEqual(byText['On va'], { error: 'http_error' });
      assert.deepEqual(byText.xxxxx, { skipped: 'too_long' });
    } finally {
      await ctx.server.close();
    }
  });

  test('observation désactivée : rien n\'est enregistré même avec un journal', async () => {
    const ctx = await setup('rules', { observationEnabled: false });
    try {
      await ctx.emit([textMessage('La poubelle est pleine')]);
      assert.deepEqual(await ctx.rows(), []);
    } finally {
      await ctx.server.close();
    }
  });

  test('code auteur : stable avec la même clé, différent d\'un auteur à l\'autre', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'journal-')), 'observation');
    const base = { timestampSeconds: nowSeconds(), text: 'a', isReply: false, quotedText: null, keyword: false, outcome: null };
    const j1 = createJournal({ dir });
    await j1.record({ ...base, author: '100000000000001@lid' });
    await j1.record({ ...base, author: '100000000000002@lid' });
    const j2 = createJournal({ dir });
    await j2.record({ ...base, author: '100000000000001@lid' });
    const rows = (await readJsonl(j1.file)).rows;
    assert.equal(rows[0].author, rows[2].author);
    assert.notEqual(rows[0].author, rows[1].author);
  });

  test('message relivré (même identifiant WhatsApp) : classé et enregistré une seule fois', async () => {
    const ctx = await setup();
    try {
      const m = textMessage('C\'est ton tour pour les poubelles');
      const [first] = await ctx.emit([m]);
      const [again] = await ctx.emit([structuredClone(m)]);
      assert.equal(first, 'observed:RELEVANT');
      assert.equal(again, 'skipped:duplicate');
      const [other] = await ctx.emit([textMessage('C\'est ton tour pour les poubelles')]);
      assert.equal(other, 'observed:RELEVANT', 'même texte mais autre message : gardé');
      assert.equal((await ctx.rows()).length, 2);
      const snap = ctx.metrics.snapshot();
      assert.equal(snap.skipped.duplicate, 1);
      assert.equal(snap.group_messages_seen, 2);
    } finally {
      await ctx.server.close();
    }
  });

  test('mentions @numéro : remplacées par @membre dans le texte et la citation', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'journal-')), 'observation');
    const j = createJournal({ dir });
    await j.record({
      author: '100000000000001@lid', timestampSeconds: nowSeconds(), keyword: true, outcome: null,
      text: '@100000000000002 tu sors la poubelle ? @+33612345678 aussi', isReply: true, quotedText: 'Merci @100000000000003'
    });
    const [row] = (await readJsonl(j.file)).rows;
    assert.equal(row.text, '@membre tu sors la poubelle ? @membre aussi');
    assert.equal(row.quoted_text, 'Merci @membre');
    const raw = await readFile(j.file, 'utf8');
    for (const n of ['100000000000002', '100000000000003', '33612345678']) assert.ok(!raw.includes(n), 'aucun numéro mentionné');
    assert.equal(scrubMentions('Rendez-vous à 18h30, code 1234 @ la maison'), 'Rendez-vous à 18h30, code 1234 @ la maison');
    assert.equal(scrubMentions(null), null);
  });

  test('erreur d\'écriture : signalée par son code seulement, l\'observation continue', async () => {
    const logs = [];
    const parent = await mkdtemp(join(tmpdir(), 'journal-'));
    await writeFile(join(parent, 'fichier'), 'x');
    // Le « dossier » du journal est sous un fichier ordinaire : création impossible (ENOTDIR).
    const journal = createJournal({ dir: join(parent, 'fichier', 'observation'), log: (l) => logs.push(l) });
    const ok = await journal.record({ author: null, timestampSeconds: 1, text: 'secret poubelle', outcome: null });
    assert.equal(ok, false);
    assert.equal(logs.length, 1);
    assert.ok(!logs[0].includes('poubelle'));
  });
});

describe('journal des réactions et références pseudonymisées', () => {
  async function setupReactions(overrides = {}) {
    const ctx = await setup('rules', overrides);
    const reactionRows = async () => { await ctx.journal.idle(); return (await readJsonl(ctx.journal.reactionsFile)).rows; };
    return { ...ctx, reactionRows };
  }
  const NOW = Date.now();

  test('reactions.jsonl en 0600 ; messages.jsonl n\'est pas touché par une réaction', async () => {
    const ctx = await setupReactions();
    try {
      const m = textMessage('J\'ai sorti la poubelle ce matin');
      await ctx.emit([m]);
      await ctx.rows();
      const before = await readFile(ctx.journal.file, 'utf8');
      const [r] = await ctx.emit([reactionMessage('👍', m, { senderMs: NOW })]);
      assert.equal(r, 'observed:reaction');
      const rr = await ctx.reactionRows();
      assert.equal(rr.length, 1);
      assert.equal(await readFile(ctx.journal.file, 'utf8'), before, 'messages.jsonl inchangé');
      assert.equal((await stat(ctx.journal.reactionsFile)).mode & 0o777, 0o600);
      assert.equal(ctx.journal.reactionsFile, join(ctx.dir, 'reactions.jsonl'));
      const [row] = rr;
      assert.equal(row.schema, 'housekeeper-observation-reactions/1');
      assert.match(row.id, /^[0-9a-f-]{36}$/);
      assert.match(row.ref, /^[0-9a-f]{16}$/);
      assert.match(row.author, /^[0-9a-f]{12}$/);
      assert.equal(row.emoji, '👍');
      assert.equal(row.removed, false);
      assert.equal(row.invalid, false);
      assert.equal(row.reaction_time, new Date(NOW).toISOString());
      assert.equal(row.target_from_bot, false);
      assert.deepEqual(Object.keys(row).sort(), ['author', 'emoji', 'id', 'invalid', 'reaction_time', 'recorded_at',
        'ref', 'removed', 'schema', 'target_author', 'target_from_bot', 'target_ref']);
    } finally {
      await ctx.server.close();
    }
  });

  test('target_ref == msg_ref de la ligne ciblée ; auteurs reliés aux mêmes codes que les messages', async () => {
    const ctx = await setupReactions();
    try {
      const byA = textMessage('Qui sort la poubelle ?', { participant: MEMBER_A });
      const byB = textMessage('Moi, ce soir', { participant: MEMBER_B });
      await ctx.emit([byA, byB]);
      // B réagit au message de A ; A réagit au message de B.
      await ctx.emit([
        reactionMessage('👍', byA, { participant: MEMBER_B, senderMs: NOW }),
        reactionMessage('❤️', byB, { participant: MEMBER_A, senderMs: NOW })
      ]);
      const msgs = await ctx.rows();
      const [rA, rB] = await ctx.reactionRows();
      const rowA = msgs.find((r) => r.text.startsWith('Qui'));
      const rowB = msgs.find((r) => r.text.startsWith('Moi'));
      assert.match(rowA.msg_ref, /^[0-9a-f]{16}$/);
      assert.notEqual(rowA.msg_ref, rowB.msg_ref);
      assert.equal(rA.target_ref, rowA.msg_ref);
      assert.equal(rA.target_author, rowA.author, 'cible : même code que l\'auteur du message');
      assert.equal(rA.author, rowB.author, 'auteur de la réaction : même code que le membre B');
      assert.equal(rB.target_ref, rowB.msg_ref);
      assert.equal(rB.target_author, rowB.author);
      assert.equal(rB.author, rowA.author);
      assert.notEqual(rA.author, rB.author);
    } finally {
      await ctx.server.close();
    }
  });

  test('réaction à un message du bot : target_from_bot vrai, pas d\'auteur de cible', async () => {
    const ctx = await setupReactions();
    try {
      const botMsg = textMessage('Rappel : poubelles ce soir', { fromMe: true });
      await ctx.emit([reactionMessage('✅', botMsg, { targetFromMe: true, senderMs: NOW })]);
      const [row] = await ctx.reactionRows();
      assert.equal(row.target_from_bot, true);
      assert.equal(row.target_author, null);
      assert.match(row.target_ref, /^[0-9a-f]{16}$/);
      assert.deepEqual(await ctx.rows(), [], 'le message du bot n\'est pas journalisé');
    } finally {
      await ctx.server.close();
    }
  });

  test('retrait : removed vrai, émoji null ; modification : deux lignes, la dernière l\'emporte', async () => {
    const ctx = await setupReactions();
    try {
      const m = textMessage('Poubelle sortie');
      await ctx.emit([m]);
      await ctx.emit([reactionMessage('👍', m, { senderMs: NOW })]);
      await ctx.emit([reactionMessage('❤️', m, { senderMs: NOW + 1000 })]);
      let rr = await ctx.reactionRows();
      assert.equal(rr.length, 2, 'une modification est une nouvelle ligne');
      assert.deepEqual(rr.map((r) => r.emoji), ['👍', '❤️']);
      assert.equal(rr[0].target_ref, rr[1].target_ref);
      assert.notEqual(rr[0].ref, rr[1].ref);
      let cur = currentReactions(rr);
      assert.equal(cur.length, 1);
      assert.equal(cur[0].emoji, '❤️');

      await ctx.emit([reactionMessage(undefined, m, { senderMs: NOW + 2000 })]);
      rr = await ctx.reactionRows();
      assert.equal(rr.length, 3);
      assert.equal(rr[2].removed, true);
      assert.equal(rr[2].emoji, null);
      assert.equal(rr[2].invalid, false);
      assert.deepEqual(currentReactions(rr), [], 'retrait final : plus de réaction');
      // Un autre membre garde la sienne.
      await ctx.emit([reactionMessage('👍', m, { participant: MEMBER_B, senderMs: NOW + 3000 })]);
      cur = currentReactions(await ctx.reactionRows());
      assert.equal(cur.length, 1);
      assert.equal(cur[0].emoji, '👍');
    } finally {
      await ctx.server.close();
    }
  });

  test('réponse citée : quoted_ref == msg_ref du message cité ; sans citation : null', async () => {
    const ctx = await setupReactions();
    try {
      const question = textMessage('Qui vide le lave-vaisselle ?');
      const answer = textMessage('Moi', { participant: MEMBER_B, quotedId: question.key.id });
      await ctx.emit([question, answer, textMessage('Merci pour la poubelle')]);
      const rows = await ctx.rows();
      const q = rows.find((r) => r.text.startsWith('Qui'));
      const a = rows.find((r) => r.text === 'Moi');
      const free = rows.find((r) => r.text.startsWith('Merci'));
      assert.equal(a.is_reply, true);
      assert.equal(a.quoted_ref, q.msg_ref);
      assert.equal(q.quoted_ref, null);
      assert.equal(free.quoted_ref, null);
      assert.match(free.msg_ref, /^[0-9a-f]{16}$/);
      const raw = await readFile(ctx.journal.file, 'utf8');
      assert.ok(!raw.includes('SYNTH'), 'aucun identifiant WhatsApp brut');
    } finally {
      await ctx.server.close();
    }
  });

  test('fichiers bruts : aucun identifiant, JID, numéro, nom affiché ni texte ; console sans émoji', async () => {
    const cap = captureConsole();
    const ctx = await setupReactions();
    try {
      const m = textMessage('La poubelle est pleine', { extended: true });
      await ctx.emit([m]);
      await ctx.emit([
        reactionMessage('👍🏽', m, { senderMs: NOW }),
        reactionMessage('merci beaucoup', m, { participant: MEMBER_B, senderMs: NOW }),
        reactionMessage('', m, { participant: MEMBER_B, senderMs: NOW + 1 }),
        reactionMessage('🇫🇷', textMessage('x', { fromMe: true }), { targetFromMe: true, senderMs: NOW })
      ]);
      const rr = await ctx.reactionRows();
      assert.equal(rr.length, 4);
      assert.equal(rr[1].invalid, true);
      assert.equal(rr[1].emoji, null);
      for (const file of [ctx.journal.file, ctx.journal.reactionsFile]) {
        const raw = await readFile(file, 'utf8');
        assert.ok(!raw.includes('SYNTH'), 'aucun identifiant WhatsApp');
        assert.ok(!raw.includes('@'), 'aucun JID');
        for (const n of ['100000000000001', '100000000000002', '33600000000']) assert.ok(!raw.includes(n), 'aucun numéro / LID');
        assert.ok(!raw.includes('Membre synthétique'), 'aucun nom affiché');
      }
      const rawReactions = await readFile(ctx.journal.reactionsFile, 'utf8');
      assert.ok(!rawReactions.includes('merci'), 'texte non-émoji jamais conservé');
      assert.ok(!rawReactions.includes('citation'), 'ni texte de message ni citation');
      assert.ok(!rawReactions.includes('poubelle'));
      for (const line of cap.lines) {
        assert.ok(!/\p{Extended_Pictographic}/u.test(line), 'aucun émoji dans la console');
        assert.ok(!line.includes('@') && !line.includes('SYNTH'));
      }
    } finally {
      cap.restore();
      await ctx.server.close();
    }
  });

  test('autres discussions, bot, historique, relivraison, observation désactivée : aucune ligne de réaction', async () => {
    const ctx = await setupReactions();
    try {
      const m = textMessage('x');
      await ctx.emit([
        reactionMessage('👍', m, { jid: OTHER_GROUP_ID }),
        reactionMessage('👍', m, { jid: PRIVATE_JID }),
        reactionMessage('👍', m, { fromMe: true })
      ]);
      await ctx.emit([reactionMessage('👍', m)], 'append');
      await ctx.emit([reactionMessage('👍', m, { ts: nowSeconds() - 3600 })]);
      assert.deepEqual(await ctx.reactionRows(), []);
      await assert.rejects(access(ctx.journal.reactionsFile), 'aucun fichier créé');
      const r = reactionMessage('👍', m);
      await ctx.emit([r]);
      await ctx.emit([structuredClone(r)]);
      assert.equal((await ctx.reactionRows()).length, 1, 'une relivraison n\'est enregistrée qu\'une fois');
    } finally {
      await ctx.server.close();
    }
    const off = await setupReactions({ observationEnabled: false });
    try {
      await off.emit([reactionMessage('👍', textMessage('x'))]);
      assert.deepEqual(await off.reactionRows(), []);
      await assert.rejects(access(off.journal.reactionsFile));
    } finally {
      await off.server.close();
    }
  });

  test('erreur d\'écriture des réactions : code seulement, l\'observation continue', async () => {
    const logs = [];
    const parent = await mkdtemp(join(tmpdir(), 'journal-'));
    await writeFile(join(parent, 'fichier'), 'x');
    const journal = createJournal({ dir: join(parent, 'fichier', 'observation'), log: (l) => logs.push(l) });
    const ok = await journal.recordReaction({ author: null, emoji: '👍', targetId: 'SYNTH9' });
    assert.equal(ok, false);
    assert.equal(logs.length, 1);
    assert.ok(!logs[0].includes('SYNTH') && !logs[0].includes('👍'), 'ni identifiant ni émoji de la réaction');
    assert.match(logs[0], /\(ENOTDIR\)/);
  });

  test('statistiques des réactions : dédoublonnage par ref, dernier événement par (auteur, cible), liens avec le journal', async () => {
    const ctx = await setupReactions();
    try {
      const m1 = textMessage('Poubelle sortie', { participant: MEMBER_A });
      const m2 = textMessage('Volets fermés', { participant: MEMBER_B });
      const bot = textMessage('Rappel', { fromMe: true });
      await ctx.emit([m1, m2]);
      await ctx.emit([
        reactionMessage('👍', m1, { participant: MEMBER_B, senderMs: NOW }),
        reactionMessage('❤️', m1, { participant: MEMBER_B, senderMs: NOW + 1000 }),   // modifie
        reactionMessage('👍', m2, { participant: MEMBER_A, senderMs: NOW }),
        reactionMessage('', m2, { participant: MEMBER_A, senderMs: NOW + 1000 }),     // retire
        reactionMessage('✅', bot, { participant: MEMBER_A, targetFromMe: true, senderMs: NOW }),
        reactionMessage('blabla', m1, { participant: MEMBER_A, senderMs: NOW })       // invalide
      ]);
      const msgs = await ctx.rows();
      const rr = await ctx.reactionRows();
      const withDup = [...rr, rr[0]]; // la même ligne relue deux fois (même ref)
      const s = computeReactionStats(withDup, msgs);
      assert.equal(s.événements, 6);
      assert.equal(s.doublons_ignorés, 1);
      assert.equal(s.retirées, 1);
      assert.equal(s.invalides, 1);
      assert.equal(s.sur_message_du_bot, 1);
      assert.equal(s.sur_message_humain, 5);
      assert.equal(s.reliées_à_un_message_du_journal, 5);
      assert.equal(s.actives, 2, 'B sur m1 (modifiée) et A sur le message du bot');
      assert.deepEqual(s.par_émoji, { '❤️': 1, '✅': 1 });
      assert.deepEqual(s.période, { début: new Date(NOW).toISOString().slice(0, 10), fin: new Date(NOW + 1000).toISOString().slice(0, 10) });
      assert.ok(!JSON.stringify(s).includes('text'));
      assert.deepEqual(computeReactionStats([], []), {
        événements: 0, doublons_ignorés: 0, période: null, retirées: 0, invalides: 0, sur_message_du_bot: 0,
        sur_message_humain: 0, reliées_à_un_message_du_journal: 0, actives: 0, par_émoji: {}
      });
      // Des lignes arrivées dans le désordre : le temps de réaction départage.
      const late = { ...rr[1], ref: 'late', reaction_time: new Date(NOW - 5000).toISOString(), emoji: '🙏' };
      assert.equal(currentReactions([rr[1], late])[0].emoji, '❤️');
      // computeStats ne dépend pas des réactions.
      const before = computeStats(msgs, []);
      assert.equal(before.messages, 2);
      assert.deepEqual(computeStats(msgs, []), before);
    } finally {
      await ctx.server.close();
    }
  });
});

describe('configuration et outils', () => {
  test('OBSERVATION_STORE_MESSAGES : false par défaut, valeurs ambiguës refusées', () => {
    assert.equal(loadObservationConfig({}).storeMessages, false);
    assert.equal(loadObservationConfig({ OBSERVATION_STORE_MESSAGES: 'true' }).storeMessages, true);
    assert.throws(() => loadObservationConfig({ OBSERVATION_STORE_MESSAGES: 'oui' }));
    assert.equal(loadObservationConfig({}).journalDir, '/app/data/observation');
  });

  test('filtre mots ménagers identique au banc d\'essai', () => {
    assert.ok(hasChoreKeyword('Qui vide le lave-vaisselle ?'));
    assert.ok(hasChoreKeyword("C'est ton tour"));
    assert.ok(!hasChoreKeyword('On va au cinéma'));
  });

  test('statistiques : précision, borne de Wilson, rappel, dernière étiquette retenue', () => {
    const msg = (id, decision, keyword) => ({ id, model: { decision }, keyword, message_time: `2026-12-0${id}T10:00:00Z` });
    const messages = [msg('1', 'RELEVANT', true), msg('2', 'RELEVANT', false), msg('3', 'IRRELEVANT', true),
      msg('4', 'UNCERTAIN', false), { id: '5', model: { error: 'timeout' }, keyword: false }];
    const labels = [{ id: '1', label: 'T' }, { id: '2', label: 'T' }, { id: '2', label: 'N' },
      { id: '3', label: 'T' }, { id: '4', label: 'U' }];
    assert.equal(latestLabels(labels).get('2'), 'N');
    const s = computeStats(messages, labels);
    assert.equal(s.messages, 5);
    assert.deepEqual(s.étiquetés, { tâche: 2, pas_une_tâche: 1, incertain: 1 });
    assert.equal(s.non_étiquetés, 1);
    assert.equal(s.décisions.erreur, 1);
    assert.deepEqual(s.résultats['modèle seul'], {
      transmis: 2, vrais: 1, fausses_alertes: 1, précision: 0.5, précision_wilson_bas: wilsonLower(1, 2), rappel: 0.5
    });
    assert.equal(s.résultats['modèle + filtre'].transmis, 1);
    assert.equal(s.résultats['modèle + filtre'].précision, 1);
    assert.ok(!JSON.stringify(s).includes('text'), 'aucun texte dans les statistiques');
    const withDup = computeStats([...messages, { ...msg('6', 'RELEVANT', true), duplicate_of: '1' }],
      [...labels, { id: '6', label: 'T' }]);
    assert.equal(withDup.messages, 5);
    assert.equal(withDup.doublons_ignorés, 1);
    assert.deepEqual(withDup.résultats, s.résultats);
    assert.ok(Math.abs(wilsonLower(19, 20) - 0.7639) < 0.001);
    assert.equal(wilsonLower(0, 0), null);
  });
});

describe('conservation 12 mois', () => {
  test('retire les lignes de plus de 365 jours et leurs étiquettes, garde le reste', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'journal-purge-'));
    const journal = createJournal({ dir, now: () => new Date('2027-12-20T12:00:00Z') });
    const lines = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    await writeFile(journal.file, lines([
      { id: 'vieux', recorded_at: '2026-11-29T10:00:00Z' },
      { id: 'recent', recorded_at: '2027-06-01T10:00:00Z' }
    ]));
    await writeFile(journal.reactionsFile, lines([{ id: 'r', recorded_at: '2026-12-01T10:00:00Z' }]));
    await writeFile(join(dir, 'labels.jsonl'), lines([{ id: 'vieux' }, { id: 'recent' }]));

    assert.equal(await journal.purge(), 2);
    assert.deepEqual((await readJsonl(journal.file)).rows.map((row) => row.id), ['recent']);
    assert.deepEqual((await readJsonl(journal.reactionsFile)).rows, []);
    assert.deepEqual((await readJsonl(join(dir, 'labels.jsonl'))).rows.map((row) => row.id), ['recent']);
    assert.equal((await stat(journal.file)).mode & 0o777, 0o600);
    assert.equal(await journal.purge(), 0);
  });
});
