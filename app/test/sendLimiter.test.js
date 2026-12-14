// P9 (limite de rythme) et P8 (clé en secret, repli) : horloge simulée,
// fichiers temporaires, aucune clé réelle, aucun envoi.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_WAIT_MS, SEND_LIMITS, SendRateError, createSendLimiter } from '../src/sendLimiter.js';
import { readGeminiKey } from '../src/secrets.js';
import { geminiKeyLine } from '../src/systemReport.js';

function setup(options = {}) {
  let now = 1_000_000;
  const waits = [];
  const sent = [];
  const logs = [];
  const limiter = createSendLimiter({
    clock: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; },
    logger: { warn: (line) => logs.push(line) },
    ...options
  });
  const send = limiter.wrap(async (jid, content) => { sent.push({ at: now, content }); return 'ok'; });

  return { limiter, send, waits, sent, logs, advance: (ms) => { now += ms; } };
}

describe('P9 : limite de rythme', () => {
  test('les envois normaux partent sans aucune attente', async () => {
    const { send, waits, sent } = setup();

    // Matin chargé : 6 messages à 3 s, puis des réponses en morceaux.
    for (let i = 0; i < 6; i += 1) {
      assert.equal(await send('jid', i), 'ok');
    }

    assert.equal(waits.length, 0);
    assert.equal(sent.length, 6);
  });

  test('au-delà de la rafale, le suivant attend la place libre, rien n\'est perdu', async () => {
    const { send, waits, sent, logs } = setup();

    await Promise.all(Array.from({ length: 10 }, (_, i) => send('33600000001@s.whatsapp.net', `secret ${i}`)));

    assert.equal(sent.length, 10);
    assert.deepEqual(sent.map((s) => s.content), Array.from({ length: 10 }, (_, i) => `secret ${i}`));
    assert.deepEqual(waits, [SEND_LIMITS[0].windowMs]);
    assert.ok(!logs.join('\n').match(/secret|3360/));
  });

  test('plafond de l\'heure : refus sans envoi, saturé, puis reprise', async () => {
    const { limiter, send, sent, advance } = setup({ limits: [{ windowMs: 3_600_000, max: 3 }] });

    for (let i = 0; i < 3; i += 1) await send('jid', i);

    assert.equal(limiter.saturated(), true);
    await assert.rejects(send('jid', 3), SendRateError);
    assert.equal(sent.length, 3);

    advance(3_600_000 - MAX_WAIT_MS);
    assert.equal(limiter.saturated(), false);
    await send('jid', 4);
    assert.equal(sent.length, 4);
  });

  test('boucle folle : jamais plus que le plafond par fenêtre', async () => {
    const { send, sent } = setup();
    let refused = 0;

    for (let i = 0; i < 1000; i += 1) {
      try { await send('jid', i); } catch { refused += 1; }
    }

    for (const { windowMs, max } of SEND_LIMITS) {
      for (const first of sent) {
        const inside = sent.filter((s) => s.at >= first.at && s.at < first.at + windowMs).length;

        assert.ok(inside <= max, `${inside} envois en ${windowMs} ms`);
      }
    }

    assert.ok(refused > 0);
  });

  test('une erreur d\'envoi remonte et ne bloque pas la file', async () => {
    const limiter = createSendLimiter();
    const failing = limiter.wrap(async () => { throw new Error('réseau'); });

    await assert.rejects(failing(), /réseau/);
    assert.equal(await limiter.wrap(async () => 1)(), 1);
  });
});

describe('P8 : clé Gemini', () => {
  const logger = { warn: () => {} };

  test('le secret l\'emporte, repli sur la variable s\'il manque ou est vide', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hk-secret-'));

    try {
      const file = join(dir, 'key');
      const env = { GEMINI_API_KEY_FILE: file, GEMINI_API_KEY: 'cle-env' };
      const warnings = [];

      assert.deepEqual(readGeminiKey(env, { logger: { warn: (l) => warnings.push(l) } }),
        { key: 'cle-env', source: 'environment' });
      assert.equal(warnings.length, 1);
      assert.ok(!warnings[0].includes('cle-env'));

      await writeFile(file, '\n');
      assert.equal(readGeminiKey(env, { logger }).key, 'cle-env');

      await writeFile(file, 'cle-secret\n');
      assert.deepEqual(readGeminiKey(env, { logger }), { key: 'cle-secret', source: 'secret' });
      assert.deepEqual(readGeminiKey({ GEMINI_API_KEY_FILE: file }, { logger }),
        { key: 'cle-secret', source: 'secret' });
      assert.deepEqual(readGeminiKey({}, { logger }), { key: '', source: 'environment' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rappel de renouvellement, sans deux-points', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hk-renew-'));

    try {
      const file = join(dir, 'gemini_key.json');

      assert.match(geminiKeyLine('2026-12-13', file), /non consignée/);
      await writeFile(file, JSON.stringify({ renew_before: '2027-03-13', warn_days: 14 }));

      const lines = [
        geminiKeyLine('2026-12-13', file),
        geminiKeyLine('2027-03-01', file),
        geminiKeyLine('2027-03-13', file),
        geminiKeyLine('2027-03-20', file)
      ];

      assert.equal(lines[0], 'Clé Gemini à renouveler avant le samedi 13 mars 2027.');
      assert.equal(lines[1], 'Rappel, la clé Gemini est à renouveler avant le samedi 13 mars 2027, dans 12 jours.');
      assert.match(lines[2], /aujourd'hui/);
      assert.match(lines[3], /^Attention/);
      assert.ok(lines.every((line) => !line.includes(':')));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
