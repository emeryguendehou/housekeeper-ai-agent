// P16 : annonce groupée des tâches déclarées faites en privé. Base SQLite
// temporaire, horloge simulée, faux envoi WhatsApp. Aucun réseau, numéros et
// identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { createProductionOutboxSender } from '../src/productionOutboxSender.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { applyReaction, initializeReactionDone } from '../src/reactionDone.js';
import { createAgentRuntime } from '../src/agentRuntime.js';
import { initializeDoneAnnounce, loadAnnounceConfig } from '../src/doneAnnounce.js';
import {
  CONFIG_DIR, FIXTURES, OB_SCHEMA, addOperation, setSwitch,
  repliAnciensNoms
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const ANNOUNCE_FILE = join(CONFIG_DIR, 'announce.json');

const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};
const GROUP = '120363000000000000@g.us';

// Grand ménage du 13/12, échéance samedi 19/12.
const PLAN = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const taskId = (code) => `cleaning:2026-12-13:${code}`;

const ENV = {
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'live',
  HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true'
};

// Lundi 14/12, heure de Paris.
const at = (time, day = '2026-12-14') => new Date(`${day}T${time}:00+01:00`);

const REMAINING_ALL = [
  'Reste à faire au plus tard le samedi 19 décembre.',
  '@Alex, la salle de bain et les textiles, les toilettes.',
  '@Bruno, la cuisine et l\'aspirateur dans toute la maison.',
  '@Chris, le salon et les espaces communs, la serpillière.'
];

let tmp;
let dbFile;
let db;
let now;
let counter = 0;
let sent;
let logs;
let failSend;
const saved = {};

function seed(database) {
  database.exec(OB_SCHEMA);
  addOperation(database);
  database.exec(PRODUCTION_SCHEMA);
  database.exec(AGREEMENTS_SCHEMA);
  initializeHouseholdTools(database);
  initializeReactionDone(database);
  initializeDoneAnnounce(database);

  for (const [name, id] of Object.entries(ID)) {
    database.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)')
      .run(id, name, JID[name]);
    database.prepare(`INSERT INTO hk_member_identity
      (member_id, status, private_delivery_enabled, updated_at) VALUES (?, 'verified', 1, 'x')`)
      .run(id);
  }

  for (const [code, member] of Object.entries(PLAN)) {
    database.prepare(`
      INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')
    `).run(taskId(code), code, member);
  }

  database.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
    ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();

  for (const name of ['bins.tools', 'dishwasher.tools', 'vacuum_regular.tools', 'laundry.tools',
    'shutters.tools', 'cleaning.cancel', 'reactions.done']) {
    setSwitch(database, name, true);
  }
}

const rows = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }));
const items = () => rows(
  'SELECT kind, member, task, status, reason FROM hk_done_announce ORDER BY id'
);
const batches = () => rows('SELECT status, reason, body FROM hk_done_announce_batch ORDER BY id');

function ctx(who, extra = {}) {
  counter += 1;

  return {
    memberId: ID[who], memberName: who, ownerJid: JID[who], messageKey: `chat:msg-${counter}`,
    isGroup: false, writeEnabled: true, groupWriteAllowed: false, now, ...extra
  };
}

const call = (name, args, context) => executeHouseholdTool(db, name, args, context);
const done = (who, code, extra) => call('declare_my_cleaning_task_done', { task_code: code }, ctx(who, extra));
const turn = (who, obligation, args = {}, extra) =>
  call('declare_turn_done', { obligation, ...args }, ctx(who, extra));
const cancel = (who, subject) => call('cancel_done_declaration', { subject }, ctx(who));

function sender({ env = {}, announceFile = ANNOUNCE_FILE } = {}) {
  return createProductionOutboxSender({
    sendMessage: async (jid, content) => {
      if (failSend) throw new Error('réseau');
      sent.push({ jid, content, time: now.toISOString() });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: { ...ENV, ...env },
    clock: () => now,
    sleep: async () => {},
    logger: { log: (...args) => logs.push(args.join(' ')) },
    announceFile,
    groupParticipants: async () => Object.values(JID).map((id) => ({ id }))
  });
}

// Passage du transport à l'heure donnée.
async function tick(instance, time, day) {
  now = at(time, day);
  return instance.tick();
}

// Texte du message, mentions remplacées par « @Prénom ».
function readable(index = 0) {
  let text = sent[index].content.text;

  for (const [name, jid] of Object.entries(JID)) {
    text = text.replaceAll(`@${jid.split('@')[0]}`, `@${name}`);
  }

  return text;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'hk-announce-'));
  dbFile = join(tmp, 'test.sqlite');
  db = new DatabaseSync(dbFile);
  seed(db);
  setSwitch(db, 'announce.done', true);
  now = at('19:00');
  sent = [];
  logs = [];
  failSend = false;
  saved.obligations = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
});

afterEach(async () => {
  db.close();

  if (saved.obligations === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = saved.obligations;

  assert.ok(!/\d{9,}|@s\.whatsapp|@lid|@g\.us/.test(logs.join('\n')), 'journal sans numéro');
  await rm(tmp, { recursive: true, force: true });
});

describe('P16 : regroupement et contenu', () => {
  test('configuration livrée : 5 et 10 minutes', () => {
    assert.deepEqual(loadAnnounceConfig(ANNOUNCE_FILE), {
      quietMs: 5 * 60_000, maxWaitMs: 10 * 60_000,
      maxAgeMs: 24 * 3_600_000, correctionMs: 14 * 86_400_000
    });
  });

  test('un seul message, 5 minutes après la dernière déclaration, puis plus rien', async () => {
    const out = sender();

    assert.equal(done('Alex', 'toilets').done, true);
    await tick(out, '19:00');
    now = at('19:02');
    assert.equal(turn('Alex', 'bins').done, true);
    now = at('19:03');
    assert.equal(turn('Bruno', 'dishwasher').done, true);
    await tick(out, '19:07');
    assert.equal(sent.length, 0);
    await tick(out, '19:08');

    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, GROUP);
    assert.equal(readable(), [
      'Bonjour à tous.',
      '@Alex a fait les toilettes et sorti les poubelles.',
      '@Bruno a vidé le lave-vaisselle.',
      'Reste à faire au plus tard le samedi 19 décembre.',
      '@Alex, la salle de bain et les textiles.',
      REMAINING_ALL[2],
      REMAINING_ALL[3]
    ].join('\n'));
    assert.equal(sent[0].content.mentions.length, 3);
    assert.ok(!batches()[0].body.includes(':'));
    assert.ok(!batches()[0].body.includes('Bonjour'));

    for (const time of ['19:09', '19:30', '20:00']) await tick(out, time);
    await tick(sender(), '20:30');
    assert.equal(sent.length, 1);
    assert.deepEqual(batches().map((b) => b.status), ['sent']);
  });

  test('au plus 10 minutes après la première, malgré des déclarations continues', async () => {
    const out = sender();
    const steps = [['19:00', 'bins'], ['19:04', 'dishwasher'], ['19:08', 'vacuum_regular']];

    for (const [time, obligation] of steps) {
      now = at(time);
      turn('Alex', obligation);
      await tick(out, time);
      assert.equal(sent.length, 0, time);
    }

    await tick(out, '19:09');
    assert.equal(sent.length, 1);
    assert.ok(readable().includes(
      "@Alex a passé l'aspirateur d'entretien, sorti les poubelles et vidé le lave-vaisselle."
    ));
  });

  test('un seul colocataire nommé : « Bonjour à tous. » ; rien à faire : aucune liste', async () => {
    const out = sender();

    db.exec(`UPDATE tm_tasks SET status = 'completed', completed_by = assigned_to,
      completed_at = 'x'`);
    now = at('19:00');
    turn('Alex', 'laundry');
    await tick(out, '19:05');

    assert.equal(readable(), 'Bonjour à tous.\n@Alex a lavé les textiles.');
  });

  test('témoignage : la personne qui a fait est nommée', async () => {
    const out = sender();

    assert.equal(call('attest_cleaning_task_done',
      { task_code: 'kitchen', responsible_name: 'Bruno' }, ctx('Alex')).done, true);
    assert.equal(turn('Alex', 'bins', { performed_by_name: 'Chris' }).done, true);
    await tick(out, '19:05');

    assert.ok(readable().includes('@Bruno a fait la cuisine.\n@Chris a sorti les poubelles.'));
  });

  test('groupe, volets, doublon et échec : rien n\'est mis en file', () => {
    const group = { isGroup: true, groupWriteAllowed: true };

    assert.equal(done('Alex', 'toilets', group).done, true);
    assert.equal(turn('Alex', 'bins', {}, group).done, true);
    assert.equal(turn('Alex', 'shutters').done, true);
    assert.equal(done('Alex', 'toilets').done, false);
    assert.equal(turn('Alex', 'bins').deja_enregistre, true);
    assert.deepEqual(items(), []);
  });

  test('même message rejoué : une seule ligne', () => {
    const context = ctx('Alex');

    call('declare_turn_done', { obligation: 'bins' }, context);
    call('declare_turn_done', { obligation: 'bins' }, context);
    assert.equal(items().length, 1);
  });
});

describe('P16 : annulations', () => {
  test('avant l\'envoi : la ligne est retirée ; file vide, rien ne part', async () => {
    const out = sender();

    done('Alex', 'toilets');
    now = at('19:02');
    assert.equal(cancel('Alex', 'toilets').cancelled, true);
    for (const time of ['19:05', '19:15', '19:30']) await tick(out, time);

    assert.equal(sent.length, 0);
    assert.deepEqual(items().map((i) => [i.status, i.reason]), [['dropped', 'cancelled']]);
  });

  test('après l\'envoi : un correctif court, une seule fois', async () => {
    const out = sender();

    done('Alex', 'toilets');
    turn('Alex', 'bins');
    await tick(out, '19:05');
    now = at('19:20');
    cancel('Alex', 'toilets');
    cancel('Alex', 'bins');
    await tick(out, '19:21');
    await tick(out, '19:25');
    assert.equal(sent.length, 1);
    await tick(out, '19:26');

    assert.equal(sent.length, 2);
    assert.equal(readable(1), [
      'Bonjour à tous.',
      "Finalement @Alex n'a pas fait les toilettes.",
      "Finalement @Alex n'a pas sorti les poubelles."
    ].join('\n'));

    for (const time of ['19:40', '20:00']) await tick(out, time);
    assert.equal(sent.length, 2);
  });

  test('annulé puis redéclaré avant le correctif : rien à dire ; annulé ensuite : correctif', async () => {
    const out = sender();

    done('Alex', 'toilets');
    await tick(out, '19:05');
    now = at('19:20');
    cancel('Alex', 'toilets');
    await tick(out, '19:21');
    now = at('19:22');
    assert.equal(done('Alex', 'toilets').done, true);
    for (const time of ['19:27', '19:35']) await tick(out, time);
    assert.equal(sent.length, 1);

    now = at('19:40');
    cancel('Alex', 'toilets');
    await tick(out, '19:40');
    await tick(out, '19:45');
    assert.equal(sent.length, 2);
    assert.ok(readable(1).includes("n'a pas fait les toilettes."));
  });

  test('tâche annulée par l\'administrateur après l\'annonce : pas de correctif', async () => {
    const out = sender();

    done('Alex', 'toilets');
    await tick(out, '19:05');
    db.prepare("UPDATE tm_tasks SET status = 'cancelled' WHERE id = ?").run(taskId('toilets'));
    for (const time of ['19:20', '19:30']) await tick(out, time);
    assert.equal(sent.length, 1);
  });
});

describe('P16 : réaction et remplacement', () => {
  const alex = { member_id: 1, name: 'Alex' };

  function reminder(messageId) {
    db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday,
      delivery_day, task_ids, fingerprint, body, preference_applies, status, message_id,
      created_at, updated_at)
      VALUES (?, 'cleaning_reminder', 'member', 1, '2026-12-13', '2026-12-14', ?, 'f', 'corps',
        1, 'sent', ?, 'x', 'x')`)
      .run(`prod:test:${messageId}`, JSON.stringify([taskId('toilets')]), messageId);
  }

  const react = (isGroup, emoji, key) => applyReaction(db, {
    targetId: 'MSG1', emoji, member: alex, isGroup, messageKey: key, now,
    env: ENV, emojis: new Set(['✅'])
  });

  test('✅ en privé : annoncée ; réaction retirée avant l\'envoi : plus rien', async () => {
    reminder('MSG1');
    assert.equal(react(false, '✅', 'r1').action, 'declared');
    assert.deepEqual(items().map((i) => [i.member, i.task, i.status]),
      [['Alex', 'toilets', 'pending']]);

    now = at('19:01');
    assert.equal(react(false, null, 'r2').action, 'cancelled');
    await tick(sender(), '19:10');
    assert.equal(sent.length, 0);
  });

  const replacement = (extra) => {
    for (const name of ['agreements', 'agreements.cleaning', 'cleaning.replacement',
      'agreements.group']) {
      setSwitch(db, name, true);
    }

    const asked = call('declare_cleaning_done_for_other',
      { member: 'Bruno', task_code: 'kitchen' }, ctx('Alex', extra));

    assert.equal(asked.demande_envoyee, true, JSON.stringify(asked));
    assert.deepEqual(items(), []);
    assert.equal(call('answer_exchange', { answer: 'accept' }, ctx('Bruno')).etat, 'appliqué');
  };

  test('remplacement demandé en privé : annoncé une fois confirmé', async () => {
    process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
    now = at('11:00', '2026-12-15');
    replacement();
    await tick(sender(), '11:05', '2026-12-15');

    const message = sent.filter((s) => s.jid === GROUP);

    assert.equal(message.length, 1);
    assert.ok(message[0].content.text.includes('a fait la cuisine à la place de @'));
    assert.equal(batches()[0].body.split('\n')[0], 'Alex a fait la cuisine à la place de Bruno.');
  });

  test('remplacement demandé dans le groupe : pas réannoncé', () => {
    process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
    now = at('11:00', '2026-12-15');
    replacement({ isGroup: true, groupWriteAllowed: true });
    assert.deepEqual(items(), []);
  });
});

describe('P16 : transport', () => {
  test('interrupteur éteint : rien ; les déclarations antérieures ne sont pas annoncées', async () => {
    setSwitch(db, 'announce.done', false);
    done('Alex', 'toilets');
    assert.deepEqual(items(), []);
    setSwitch(db, 'announce.done', true);
    await tick(sender(), '19:30');
    assert.equal(sent.length, 0);
  });

  test('hors fenêtre : à l\'ouverture suivante, après l\'écart avec un message du groupe', async () => {
    const out = sender();

    now = at('22:00');
    done('Alex', 'toilets');
    await tick(out, '22:30');
    await tick(out, '09:59', '2026-12-15');
    assert.equal(sent.length, 0);

    db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, audience, delivery_day, task_ids,
      fingerprint, body, preference_applies, status, sent_at, created_at, updated_at)
      VALUES ('prod:test:g', 'cleaning_announcement', 'group', '2026-12-15', '[]', 'f', 'corps', 0,
        'sent', ?, 'x', 'x')`).run(at('10:00', '2026-12-15').toISOString());
    await tick(out, '10:05', '2026-12-15');
    assert.equal(sent.length, 0);
    await tick(out, '10:10', '2026-12-15');
    assert.equal(sent.length, 1);
  });

  test('un message programmé du groupe attend 10 minutes après l\'annonce', async () => {
    const out = sender();

    done('Alex', 'toilets');
    await tick(out, '19:05');
    db.prepare(`INSERT INTO nm_delivery (delivery_key, kind, audience, cycle_sunday, delivery_day,
      task_ids, fingerprint, body, preference_applies, status, created_at, updated_at)
      VALUES ('prod:test:late', 'cleaning_announcement', 'group', '2026-12-13', '2026-12-14',
        '[]', 'f', 'corps', 0, 'planned', 'x', 'x')`).run();
    const summary = await tick(out, '19:10');

    assert.equal(summary.held, 1);
    assert.equal(sent.length, 1);
  });

  test('envoi échoué : ambigu, jamais renvoyé, même après redémarrage', async () => {
    const out = sender();

    done('Alex', 'toilets');
    failSend = true;
    await tick(out, '19:05');
    failSend = false;
    for (const time of ['19:20', '19:40']) await tick(out, time);
    await tick(sender(), '20:00');

    assert.equal(sent.length, 0);
    assert.deepEqual(batches().map((b) => b.status), ['ambiguous']);
  });

  test('envoi ambigu puis annulation : un correctif est envoyé', async () => {
    const out = sender();

    done('Alex', 'toilets');
    failSend = true;
    await tick(out, '19:05');
    failSend = false;
    now = at('19:20');
    cancel('Alex', 'toilets');
    await tick(out, '19:20');
    await tick(out, '19:25');

    assert.equal(sent.length, 1);
    assert.ok(readable().includes("Finalement @Alex n'a pas fait les toilettes."));
  });

  test('réservé avant un redémarrage : marqué ambigu, pas renvoyé', async () => {
    done('Alex', 'toilets');
    db.prepare(`INSERT INTO hk_done_announce_batch
      (delivery_day, status, body, message_id, reserved_at, updated_at)
      VALUES ('2026-12-14', 'reserved', 'x', 'M', ?, 'x')`).run(at('18:00').toISOString());
    db.exec("UPDATE hk_done_announce SET status = 'batched', batch_id = 1");
    await tick(sender(), '19:30');

    assert.equal(sent.length, 0);
    assert.deepEqual(batches().map((b) => [b.status, b.reason]), [['ambiguous', 'interrupted']]);
  });

  test('pause, envoi au groupe coupé, configuration absente, simulation : rien ne part', async () => {
    done('Alex', 'toilets');
    db.exec("UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'");
    await tick(sender(), '19:30');
    db.exec("UPDATE hk_settings SET value = 'false' WHERE name = 'delivery_paused'");
    await tick(sender({ env: { HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'false' } }), '19:31');
    await tick(sender({ announceFile: join(tmp, 'absent.json') }), '19:32');
    await writeFile(join(tmp, 'bad.json'), '{"quiet_minutes": 0}');
    await tick(sender({ announceFile: join(tmp, 'bad.json') }), '19:33');
    await tick(sender({ env: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' } }), '19:34');
    await tick(sender({ env: { HOUSEKEEPER_OBLIGATIONS_ENABLED: 'false' } }), '19:35');

    assert.equal(sent.length, 0);
    assert.deepEqual(items().map((i) => i.status), ['pending']);
    assert.deepEqual(batches(), []);
  });

  test('ligne restée plus de 24 h (pause) : abandonnée', async () => {
    done('Alex', 'toilets');
    await tick(sender(), '19:30', '2026-12-15');
    assert.equal(sent.length, 0);
    assert.deepEqual(items().map((i) => i.reason), ['expired']);
  });

  test('échéance avancée (fête) et cycle échu', async () => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare(`INSERT INTO tg_cycle_overrides
      (cycle_sunday, deadline_day, kind, operation_key, created_at)
      VALUES ('2026-12-13', '2026-12-17', 'holiday', 'k', 'x')`).run();
    done('Alex', 'toilets');
    await tick(sender(), '19:05');
    assert.ok(readable().includes('Reste à faire au plus tard le jeudi 17 décembre.'));

    now = at('11:00', '2026-12-18');
    done('Alex', 'bathroom');
    await tick(sender(), '11:05', '2026-12-18');
    assert.equal(readable(1), 'Bonjour à tous.\n@Alex a fait la salle de bain et les textiles.');
  });
});

// Parcours par le runtime (faux Gemini) : c'est lui qui crée les tables et fixe
// privé ou groupe. Un vocal suit le même chemin après transcription.
describe('P16 : parcours par la conversation', () => {
  const env = {
    GEMINI_AGENT_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_JIDS: JID.Alex,
    GEMINI_API_KEY: 'cle-de-test',
    HOUSEKEEPER_MEMORY_WRITES: 'true',
    WA_RECEIVE_DIAGNOSTICS: 'false'
  };

  test('« c\'est fait » écrit en privé : mis en file', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: at('19:00') });

    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});

    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));

    Object.assign(process.env, env);
    db.exec('DROP TABLE hk_done_announce; DROP TABLE hk_done_announce_batch;');

    try {
      const turns = [
        { functionCall: { name: 'declare_my_cleaning_task_done', args: { task_code: 'toilets' } } },
        { text: 'C\'est noté.' }
      ];
      const runtime = createAgentRuntime({
        fetchImpl: async (url) => ({
          ok: true,
          json: async () => (url.includes('/models?')
            ? { models: [{ name: 'models/gemini-3.8-flash',
              supportedGenerationMethods: ['generateContent'] }] }
            : { candidates: [{ finishReason: 'STOP', content: { parts: [turns.shift()] } }] })
        }),
        sendMessage: async () => ({ key: { id: 'BOT1' } }),
        isConnected: () => true,
        groupJid: GROUP,
        dbFile
      });
      repliAnciensNoms(dbFile);

      await runtime.handleMessage({
        key: { remoteJid: JID.Alex, fromMe: false, id: 'PRIV1' },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: 'j\'ai fait les toilettes' }
      }, 'j\'ai fait les toilettes');

      assert.deepEqual(items().map((i) => [i.member, i.task, i.status]),
        [['Alex', 'toilets', 'pending']]);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
