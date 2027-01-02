// Contexte du grand ménage (02/01/2027) : ce qui reste est donné à part, l'aspirateur s'écrit avant la serpillière,
// et la consigne « tout est fait » n'existe que si contexte_complet est allumée. Aucun réseau.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime, systemPrompt } from '../src/agentRuntime.js';
import { OB_SCHEMA, addOperation, repliAnciensNoms } from './obligationsHelpers.js';

const REPERE = 'note chaque tâche de reste_a_faire';

test('consigne « tout est fait » : absente sans contexte_complet, présente avec, en privé et dans le groupe', () => {
  for (const group of [false, true]) {
    assert.ok(!systemPrompt(true, null, { group }).includes(REPERE));

    const avec = systemPrompt(true, { contexte: true }, { group });

    assert.ok(avec.includes(REPERE) && avec.includes('Appelle toujours l\'aspirateur avant la serpillière.'), String(group));
  }
});

const ALEX = '33600000001@s.whatsapp.net';
const ENV = {
  GEMINI_AGENT_ENABLED: 'true', GEMINI_AGENT_PRIVATE_ENABLED: 'true', GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX, GEMINI_API_KEY: 'cle-de-test', HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true', HOUSEKEEPER_DELIVERY_MODE: 'off', WA_RECEIVE_DIAGNOSTICS: 'false'
};
const ICI = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(ICI, '..', '..', 'tests', 'fixtures');
const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

test('serpillière demandée avant l\'aspirateur dans le même tour : les deux sont notés', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-12T18:00:00+01:00') });

  const dir = await mkdtemp(join(tmpdir(), 'hk-gm-'));
  const dbFile = join(dir, 'test.sqlite');
  const saved = {};
  const reel = {};
  const db = new DatabaseSync(dbFile);

  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES (1, 'Alex', '${ALEX}', 1),
    (2, 'Bruno', '33600000002@s.whatsapp.net', 1), (3, 'Chris', '33600000003@s.whatsapp.net', 1)`);

  for (const [code, nom] of [['vacuum_deep', 'Chris'], ['mop', 'Alex']]) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2026-12-12T12:00:00+01:00', 'pending', 1, 'x', 'x')`).run(`GM-2026-12-12-${code}`, code, nom);
  }

  db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
    VALUES (1, '100000000000001@lid', 'verified', 0, 'x')`);
  addOperation(db);
  db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
    ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
  db.close();

  for (const [nom, valeur] of Object.entries(ENV)) { saved[nom] = process.env[nom]; process.env[nom] = valeur; }
  for (const niveau of ['log', 'warn', 'error']) { reel[niveau] = console[niveau]; console[niveau] = () => {}; }

  const tours = [
    [{ functionCall: { name: 'declare_my_cleaning_task_done', args: { task_code: 'mop' } } },
      { functionCall: { name: 'attest_cleaning_task_done', args: { task_code: 'vacuum_deep', responsible_name: 'Chris' } } }],
    [{ text: 'C\'est noté.' }]
  ];
  const corps = [];

  try {
    const runtime = createAgentRuntime({
      fetchImpl: async (url, options) => {
        if (url.includes('/models?')) {
          return { ok: true, json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }) };
        }
        corps.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: tours.shift() ?? [{ text: 'Fin.' }] } }] }) };
      },
      sendMessage: async (jid) => ({ key: { remoteJid: jid, fromMe: true, id: 'BOT1' } }),
      isConnected: () => true,
      groupJid: '120363000000000000@g.us',
      botJids: () => [],
      dbFile
    });

    repliAnciensNoms(dbFile);

    const message = { key: { remoteJid: ALEX, fromMe: false, id: 'GM-1' }, message: { conversation: 'Tout est fait' } };

    await runtime.handleMessage(message, 'Tout est fait');

    const apres = new DatabaseSync(dbFile);

    assert.deepEqual(
      apres.prepare('SELECT task_code, status FROM tm_tasks ORDER BY task_code').all().map((l) => [l.task_code, l.status]),
      [['mop', 'completed'], ['vacuum_deep', 'completed']]
    );
    apres.close();

    // Les réponses gardent l'ordre des appels, même si l'aspirateur a été écrit en premier.
    const reponses = corps.at(-1).contents.at(-1).parts.map((p) => p.functionResponse.name);

    assert.deepEqual(reponses, ['declare_my_cleaning_task_done', 'attest_cleaning_task_done']);
  } finally {
    for (const [niveau, r] of Object.entries(reel)) console[niveau] = r;
    for (const [nom, valeur] of Object.entries(saved)) {
      if (valeur === undefined) delete process.env[nom]; else process.env[nom] = valeur;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
