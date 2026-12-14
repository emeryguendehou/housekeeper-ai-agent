// Auteur d'un message du groupe (phase 6, étape E4) : observation seule.
//
// - resolveGroupAuthor : tous les cas du plan §4.1 (téléphone seul, @lid
//   vérifié, @lid sans numéro non vérifié, conflit, ambigu, fromMe), fonction pure.
// - Test n°20 du plan §5.3 : GEMINI_AGENT_GROUP_ENABLED=true avec le mode du
//   filtre à off (défaut) : aucun appel Gemini, aucune réponse, aucune écriture.
// - Mode shadow : l'auteur est compté dans hk_group_gate_stats (jour, mode,
//   résultat, raison, nombre), sans texte, numéro ni identifiant, et rien d'autre.
// - Non-régression : correctif @lid en privé, abandon silencieux des @broadcast.
//
// Aucun réseau : faux fetch Gemini (qui échoue si on l'appelle), faux envoi
// WhatsApp, base SQLite temporaire, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import * as runtimeModule from '../src/agentRuntime.js';
import {
  GROUP_GATE_MODES,
  gateOutcome,
  groupGateMode,
  resolveGroupAuthor
} from '../src/groupIdentity.js';
import { OB_SCHEMA } from './obligationsHelpers.js';

// Numéros et identifiants fictifs.
const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const CHRIS = '33600000003@s.whatsapp.net';
const STRANGER = '33600000099@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BRUNO_LID = '100000000000002@lid';
const CHRIS_LID = '100000000000003@lid';
const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000999@g.us';

const MEMBERS = [
  { member_id: 1, name: 'Alex', whatsapp_id: ALEX, status: 'verified', lid_jid: ALEX_LID },
  { member_id: 2, name: 'Bruno', whatsapp_id: BRUNO, status: 'verified', lid_jid: BRUNO_LID },
  { member_id: 3, name: 'Chris', whatsapp_id: CHRIS, status: 'configured', lid_jid: null }
];

const key = (extra = {}) => ({ remoteJid: GROUP, fromMe: false, id: 'M1', ...extra });

describe('exports de agentRuntime.js (étape E4)', () => {
  test('isPhoneJid, isLidJid et normalizeLid sont exportés, sans changement de comportement', () => {
    const { isPhoneJid, isLidJid, normalizeLid } = runtimeModule;

    assert.equal(isPhoneJid(ALEX), true);
    assert.equal(isPhoneJid('33600000001:12@s.whatsapp.net'), false);
    assert.equal(isPhoneJid(ALEX_LID), false);
    assert.equal(isLidJid(ALEX_LID), true);
    assert.equal(isLidJid('100000000000001:3@lid'), true);
    assert.equal(isLidJid(ALEX), false);
    assert.equal(normalizeLid('100000000000001:3@lid'), ALEX_LID);
    assert.equal(normalizeLid(ALEX_LID), ALEX_LID);
  });
});

describe('resolveGroupAuthor (plan §4.1)', () => {
  test('téléphone seul : reconnu par le numéro', () => {
    const result = resolveGroupAuthor(key({ participant: BRUNO }), MEMBERS);

    assert.equal(result.ok, true);
    assert.equal(result.via, 'phone');
    assert.equal(result.member.member_id, 2);
    assert.equal(result.member.name, 'Bruno');
  });

  test('numéro d\'un membre configured (jamais vérifié) reconnu', () => {
    const result = resolveGroupAuthor(key({ participant: CHRIS }), MEMBERS);

    assert.equal(result.ok, true);
    assert.equal(result.via, 'phone');
    assert.equal(result.member.member_id, 3);
  });

  test('mode lid : participant @lid et participantAlt numéro, reconnu par le numéro', () => {
    const result = resolveGroupAuthor(
      key({ participant: CHRIS_LID, participantAlt: CHRIS }), MEMBERS
    );

    assert.equal(result.ok, true);
    assert.equal(result.via, 'phone');
    assert.equal(result.member.member_id, 3);
  });

  test('mode pn : participant numéro et participantAlt @lid, reconnu par le numéro', () => {
    const result = resolveGroupAuthor(
      key({ participant: ALEX, participantAlt: ALEX_LID }), MEMBERS
    );

    assert.equal(result.ok, true);
    assert.equal(result.via, 'phone');
    assert.equal(result.member.member_id, 1);
  });

  test('numéro d\'appareil ignoré, côté numéro comme côté @lid', () => {
    const phone = resolveGroupAuthor(
      key({ participant: '33600000002:7@s.whatsapp.net' }), MEMBERS
    );
    const lid = resolveGroupAuthor(
      key({ participant: '100000000000002:3@lid' }), MEMBERS
    );

    assert.equal(phone.ok, true);
    assert.equal(phone.member.member_id, 2);
    assert.equal(lid.ok, true);
    assert.equal(lid.via, 'verified_lid');
    assert.equal(lid.member.member_id, 2);
  });

  test('@lid vérifié sans participantAlt : reconnu par le @lid', () => {
    const result = resolveGroupAuthor(key({ participant: BRUNO_LID }), MEMBERS);

    assert.equal(result.ok, true);
    assert.equal(result.via, 'verified_lid');
    assert.equal(result.member.member_id, 2);
  });

  test('@lid sans participantAlt, non vérifié : refusé (lid_unmapped)', () => {
    // Identité configured sans @lid : rien à rapprocher.
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: CHRIS_LID }), MEMBERS),
      { ok: false, reason: 'lid_unmapped' }
    );

    // @lid enregistré mais statut configured : jamais reconnu.
    const configured = MEMBERS.map((m) => (m.member_id === 2 ? { ...m, status: 'configured' } : m));
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: BRUNO_LID }), configured),
      { ok: false, reason: 'lid_unmapped' }
    );

    // @lid d'un statut revoked : jamais reconnu.
    const revoked = MEMBERS.map((m) => (m.member_id === 2 ? { ...m, status: 'revoked' } : m));
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: BRUNO_LID }), revoked),
      { ok: false, reason: 'lid_unmapped' }
    );

    // @lid totalement inconnu.
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: '100000000000099@lid' }), MEMBERS),
      { ok: false, reason: 'lid_unmapped' }
    );
  });

  test('numéro inconnu, ou numéro inconnu avec @lid inconnu : unknown', () => {
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: STRANGER }), MEMBERS),
      { ok: false, reason: 'unknown' }
    );
    assert.deepEqual(
      resolveGroupAuthor(
        key({ participant: '100000000000099@lid', participantAlt: STRANGER }), MEMBERS
      ),
      { ok: false, reason: 'unknown' }
    );
  });

  test('conflit : numéro d\'un membre et @lid vérifié d\'un autre', () => {
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: ALEX, participantAlt: BRUNO_LID }), MEMBERS),
      { ok: false, reason: 'conflict' }
    );
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: BRUNO_LID, participantAlt: ALEX }), MEMBERS),
      { ok: false, reason: 'conflict' }
    );
  });

  test('numéro et @lid du même membre : pas de conflit', () => {
    const result = resolveGroupAuthor(
      key({ participant: BRUNO_LID, participantAlt: BRUNO }), MEMBERS
    );

    assert.equal(result.ok, true);
    assert.equal(result.via, 'phone');
    assert.equal(result.member.member_id, 2);
  });

  test('ambigu : deux membres pour un même numéro, ou pour un même @lid vérifié', () => {
    const samePhone = [...MEMBERS, { ...MEMBERS[0], member_id: 9, name: 'Double' }];
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: ALEX }), samePhone),
      { ok: false, reason: 'ambiguous' }
    );

    const sameLid = [...MEMBERS, { ...MEMBERS[1], member_id: 9, name: 'Double', whatsapp_id: STRANGER }];
    assert.deepEqual(
      resolveGroupAuthor(key({ participant: BRUNO_LID }), sameLid),
      { ok: false, reason: 'ambiguous' }
    );
  });

  test('fromMe : refusé avant tout rapprochement', () => {
    assert.deepEqual(
      resolveGroupAuthor(key({ fromMe: true, participant: ALEX }), MEMBERS),
      { ok: false, reason: 'from_me' }
    );
  });

  test('clé ou liste de membres absentes ou invalides : unknown, sans exception', () => {
    assert.deepEqual(resolveGroupAuthor(undefined, MEMBERS), { ok: false, reason: 'unknown' });
    assert.deepEqual(resolveGroupAuthor(null, MEMBERS), { ok: false, reason: 'unknown' });
    assert.deepEqual(resolveGroupAuthor({}, MEMBERS), { ok: false, reason: 'unknown' });
    assert.deepEqual(resolveGroupAuthor(key({ participant: 42 }), MEMBERS), { ok: false, reason: 'unknown' });
    assert.deepEqual(resolveGroupAuthor(key({ participant: ALEX }), []), { ok: false, reason: 'unknown' });
    assert.deepEqual(resolveGroupAuthor(key({ participant: ALEX }), null), { ok: false, reason: 'unknown' });
  });

  test('fonction pure : ni la clé ni les membres ne sont modifiés', () => {
    const k = Object.freeze(key({ participant: BRUNO_LID, participantAlt: BRUNO }));
    const list = Object.freeze(MEMBERS.map((m) => Object.freeze({ ...m })));

    assert.equal(resolveGroupAuthor(k, list).ok, true);
    assert.deepEqual(k, key({ participant: BRUNO_LID, participantAlt: BRUNO }));
  });

  test('un échec ne contient ni numéro ni identifiant', () => {
    for (const k of [
      key({ participant: STRANGER }),
      key({ participant: '100000000000099@lid' }),
      key({ participant: ALEX, participantAlt: BRUNO_LID })
    ]) {
      const text = JSON.stringify(resolveGroupAuthor(k, MEMBERS));
      assert.doesNotMatch(text, /\d{4,}|@/);
    }
  });
});

describe('groupGateMode et gateOutcome', () => {
  test('off par défaut, shadow et live (E5) seulement quand demandés', () => {
    for (const value of [undefined, null, '', '  ', 'off', 'OFF']) {
      assert.deepEqual(groupGateMode(value), { mode: 'off' });
    }

    assert.deepEqual(groupGateMode('shadow'), { mode: 'shadow' });
    assert.deepEqual(groupGateMode(' Shadow '), { mode: 'shadow' });
    // Étape E5 : « live » existe désormais, mais ne suffit jamais à ouvrir Gemini
    // (trois conditions, voir groupGate.test.js).
    assert.deepEqual(groupGateMode('live'), { mode: 'live' });
    assert.deepEqual(groupGateMode(' LIVE '), { mode: 'live' });
    assert.deepEqual(GROUP_GATE_MODES, ['off', 'shadow', 'live']);
  });

  test('toute valeur inconnue vaut off, avec un avertissement sans écho', () => {
    for (const value of ['true', '1', 'shadow2', 'live2', 'secret-123']) {
      const result = groupGateMode(value);

      assert.equal(result.mode, 'off');
      assert.match(result.warning, /traitée comme off/);
      assert.doesNotMatch(result.warning, new RegExp(value));
    }
  });

  test('résultat compté : identifiant interne du membre ou raison d\'échec, jamais de numéro', () => {
    const phone = resolveGroupAuthor(key({ participant: BRUNO }), MEMBERS);
    const lid = resolveGroupAuthor(key({ participant: BRUNO_LID }), MEMBERS);
    const failure = resolveGroupAuthor(key({ participant: STRANGER }), MEMBERS);

    assert.deepEqual(gateOutcome(phone), { outcome: 'recognized', reason: 'm2_phone' });
    assert.deepEqual(gateOutcome(lid), { outcome: 'recognized', reason: 'm2_lid' });
    assert.deepEqual(gateOutcome(failure), { outcome: 'unrecognized', reason: 'unknown' });
  });
});

// ------------------------------------------------------------------
// Branche groupe d'identifyMessage (via handleMessage)
// ------------------------------------------------------------------

const INLINE_SCHEMA = `
  CREATE TABLE members (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1))
  );
  CREATE TABLE hk_member_identity (
    member_id INTEGER PRIMARY KEY REFERENCES members(id),
    lid_jid TEXT UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('configured', 'verified', 'revoked')),
    verified_at TEXT,
    intro_sent_at TEXT,
    private_delivery_enabled INTEGER NOT NULL DEFAULT 0 CHECK(private_delivery_enabled IN (0, 1)),
    updated_at TEXT NOT NULL
  );
`;

const ENV_NAMES = [
  'GEMINI_AGENT_ENABLED', 'GEMINI_AGENT_PRIVATE_ENABLED', 'GEMINI_AGENT_GROUP_ENABLED',
  'GEMINI_AGENT_PRIVATE_JIDS', 'GEMINI_API_KEY', 'HOUSEKEEPER_MEMORY_WRITES',
  'WA_RECEIVE_DIAGNOSTICS', 'HOUSEKEEPER_GROUP_GATE_MODE', 'HOUSEKEEPER_OBLIGATIONS_ENABLED'
];
const savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));

let dir;
let dbFile;

function sql(query, ...params) {
  const db = new DatabaseSync(dbFile);

  try {
    return /^\s*select/i.test(query)
      ? db.prepare(query).all(...params).map((r) => ({ ...r }))
      : db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

function prepareDb({ withStats = true } = {}) {
  const db = new DatabaseSync(dbFile);

  db.exec(INLINE_SCHEMA);

  if (withStats) db.exec(OB_SCHEMA);

  db.exec(`INSERT INTO members (id, name, active) VALUES
    (1, 'Alex', 1), (2, 'Bruno', 1), (3, 'Chris', 1)`);
  db.close();
}

function importIdentity(id, jid, { status = 'configured', lid = null } = {}) {
  sql('UPDATE members SET whatsapp_id = ? WHERE id = ?', jid, id);
  sql(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
       VALUES (?, ?, ?, 0, '2026-12-08T10:00:00+01:00')`, id, lid, status);
}

function setEnv(overrides = {}) {
  for (const name of ENV_NAMES) delete process.env[name];

  Object.assign(process.env, {
    GEMINI_AGENT_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_ENABLED: 'true',
    GEMINI_AGENT_GROUP_ENABLED: 'false',
    GEMINI_AGENT_PRIVATE_JIDS: ALEX,
    GEMINI_API_KEY: 'cle-de-test',
    HOUSEKEEPER_MEMORY_WRITES: 'false',
    WA_RECEIVE_DIAGNOSTICS: 'false',
    ...overrides
  });
}

// Par défaut, tout appel réseau est enregistré puis refusé : un test qui ne doit
// pas appeler Gemini échoue (assertion sur calls.fetch) et ne peut rien envoyer.
// gemini: true fournit des réponses de test, pour les cas de non-régression privés.
function makeRuntime({ now = '2026-12-13T09:00:00Z', gemini = false } = {}) {
  const calls = { fetch: [], sent: [], tools: [] };
  const clock = { value: new Date(now) };

  const runtime = createAgentRuntime({
    fetchImpl: async (url, init = {}) => {
      calls.fetch.push({ url: String(url), body: init.body ?? null });

      if (!gemini) throw new Error('appel réseau interdit dans ce test');

      if (String(url).includes('/models?')) {
        return {
          ok: true,
          json: async () => ({
            models: [{
              name: 'models/gemini-3.8-flash',
              supportedGenerationMethods: ['generateContent']
            }]
          })
        };
      }

      return {
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Réponse de test.' }] } }]
        })
      };
    },
    sendMessage: async (jid, content) => {
      calls.sent.push({ jid, content });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    clock: () => clock.value,
    executeTool: (db, name, args, context) => {
      calls.tools.push({ name, context: { ...context } });
      return { ok: true };
    }
  });

  return { runtime, calls, clock };
}

let counter = 0;

function groupMessage(participant, participantAlt, text = 'Salut tout le monde', extra = {}) {
  counter += 1;
  const k = { remoteJid: GROUP, fromMe: false, id: `G${counter}`, ...extra };

  if (participant) k.participant = participant;
  if (participantAlt) k.participantAlt = participantAlt;

  return { key: k, message: { conversation: text } };
}

// Compteurs d'auteur (étape E4) seulement : depuis l'étape E5, la même table
// reçoit aussi les décisions du filtre (retained, ignored, ...), vérifiées
// dans groupGate.test.js.
function stats() {
  return sql(`SELECT day, mode, outcome, reason, count FROM hk_group_gate_stats
              WHERE outcome IN ('recognized', 'unrecognized')
              ORDER BY day, mode, outcome, reason`);
}

// Contenu complet de la base, hors compteurs : sert à prouver « rien d'autre ».
function dumpExceptStats() {
  const db = new DatabaseSync(dbFile);

  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'hk_group_gate_stats'
      ORDER BY name`).all().map((r) => r.name);

    return Object.fromEntries(tables.map((name) => [
      name, db.prepare(`SELECT * FROM ${name}`).all().map((r) => ({ ...r }))
    ]));
  } finally {
    db.close();
  }
}

describe('branche groupe de identifyMessage (étape E4)', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hk-group-'));
    dbFile = join(dir, 'test.sqlite');
    prepareDb();
    importIdentity(1, ALEX, { status: 'verified', lid: ALEX_LID });
    importIdentity(2, BRUNO, { status: 'verified', lid: BRUNO_LID });
    importIdentity(3, CHRIS);
    setEnv();
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('test n°20 : GEMINI_AGENT_GROUP_ENABLED=true et mode off (défaut) : aucun appel Gemini', async (t) => {
    t.mock.method(console, 'warn', () => {});
    setEnv({ GEMINI_AGENT_GROUP_ENABLED: 'true' }); // HOUSEKEEPER_GROUP_GATE_MODE absent
    const { runtime, calls } = makeRuntime();
    const before = dumpExceptStats(); // après la création du runtime (tables de l'agent)

    const results = [];
    for (const [participant, alt] of [[ALEX, null], [BRUNO_LID, BRUNO], [CHRIS, null], [STRANGER, null]]) {
      results.push(await runtime.handleMessage(
        groupMessage(participant, alt, 'Je suis fan du ménage, voici mon message'),
        'Je suis fan du ménage, voici mon message'
      ));
    }

    assert.deepEqual(results, [undefined, undefined, undefined, undefined]);
    assert.deepEqual(calls.fetch, []);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(calls.tools, []);
    assert.deepEqual(dumpExceptStats(), before);
    assert.deepEqual(stats(), []);
  });

  test('test n°20 : mode off explicite et valeur inconnue : même fermeture', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});

    for (const mode of ['off', 'OFF', '', 'oui']) {
      setEnv({ GEMINI_AGENT_GROUP_ENABLED: 'true', HOUSEKEEPER_GROUP_GATE_MODE: mode });
      const { runtime, calls } = makeRuntime();

      await runtime.handleMessage(groupMessage(ALEX), 'Bonjour le groupe');
      await runtime.handleMessage(groupMessage(BRUNO_LID, BRUNO), 'Bonjour le groupe');

      assert.deepEqual(calls.fetch, [], `mode « ${mode} »`);
      assert.deepEqual(calls.sent, [], `mode « ${mode} »`);
    }

    assert.deepEqual(stats(), []);

    // Le démarrage prévient que GEMINI_AGENT_GROUP_ENABLED est ignoré, sans chiffre d'identifiant.
    const lines = warn.mock.calls.map((c) => c.arguments.join(' '));
    assert.ok(lines.some((l) => /GEMINI_AGENT_GROUP_ENABLED=true ignoré/.test(l)));

    for (const line of lines) assert.doesNotMatch(line, /\d{4,}/);
  });

  test('mode shadow avec GEMINI_AGENT_GROUP_ENABLED=true : compté, jamais d\'appel Gemini ni de réponse', async () => {
    setEnv({ GEMINI_AGENT_GROUP_ENABLED: 'true', HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const { runtime, calls } = makeRuntime();

    assert.equal(await runtime.handleMessage(groupMessage(ALEX), 'Bonjour'), undefined);
    assert.deepEqual(calls.fetch, []);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(calls.tools, []);
    assert.equal(stats().length, 1);
  });

  test('mode shadow : trois membres reconnus, zéro inconnu, sans rien écrire d\'autre', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const secret = 'TEXTE-SECRET-A-NE-JAMAIS-STOCKER';
    const { runtime, calls } = makeRuntime();
    const before = dumpExceptStats(); // après la création du runtime (tables de l'agent)

    // Alex en mode lid (@lid vérifié, sans numéro), Bruno par le numéro, Chris configured.
    await runtime.handleMessage(groupMessage(ALEX_LID, null, secret), secret);
    await runtime.handleMessage(groupMessage(BRUNO, BRUNO_LID, secret), secret);
    await runtime.handleMessage(groupMessage(CHRIS_LID, CHRIS, secret), secret);

    assert.deepEqual(stats(), [
      { day: '2026-12-13', mode: 'shadow', outcome: 'recognized', reason: 'm1_lid', count: 1 },
      { day: '2026-12-13', mode: 'shadow', outcome: 'recognized', reason: 'm2_phone', count: 1 },
      { day: '2026-12-13', mode: 'shadow', outcome: 'recognized', reason: 'm3_phone', count: 1 }
    ]);

    // Rien d'autre : ni Gemini, ni envoi, ni historique, ni identité écrite.
    assert.deepEqual(calls.fetch, []);
    assert.deepEqual(calls.sent, []);
    assert.deepEqual(dumpExceptStats(), before);

    // Ni le texte, ni un numéro, ni un identifiant dans les compteurs.
    const raw = JSON.stringify(stats());
    assert.doesNotMatch(raw, new RegExp(secret));
    assert.doesNotMatch(raw, /\d{6,}|@/);
  });

  test('mode shadow : inconnus et raisons d\'échec comptées par raison', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const { runtime } = makeRuntime();

    await runtime.handleMessage(groupMessage(STRANGER), 'x');                       // unknown
    await runtime.handleMessage(groupMessage('100000000000099@lid'), 'x');           // lid_unmapped
    await runtime.handleMessage(groupMessage(CHRIS_LID), 'x');                     // lid_unmapped (configured, sans @lid)
    await runtime.handleMessage(groupMessage(ALEX, BRUNO_LID), 'x');               // conflict
    await runtime.handleMessage(groupMessage(null, null), 'x');                      // unknown, sans participant

    const byReason = Object.fromEntries(stats().map((r) => [`${r.outcome}/${r.reason}`, r.count]));

    assert.deepEqual(byReason, {
      'unrecognized/unknown': 2,
      'unrecognized/lid_unmapped': 2,
      'unrecognized/conflict': 1
    });
  });

  test('mode shadow : revoked et membre inactif ne sont jamais reconnus', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    sql("UPDATE hk_member_identity SET status = 'revoked' WHERE member_id = 2");
    sql('UPDATE members SET active = 0 WHERE id = 3');
    const { runtime } = makeRuntime();

    await runtime.handleMessage(groupMessage(BRUNO_LID, BRUNO), 'x');
    await runtime.handleMessage(groupMessage(CHRIS), 'x');
    await runtime.handleMessage(groupMessage(ALEX), 'x');

    assert.deepEqual(stats().map((r) => `${r.outcome}/${r.reason}/${r.count}`), [
      'recognized/m1_phone/1', 'unrecognized/unknown/2'
    ]);
  });

  test('mode shadow : aucune identité écrite depuis le groupe (pas de vérification de @lid)', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    // Chris est configured sans @lid : le groupe donne un @lid ET son numéro.
    const { runtime } = makeRuntime();
    const before = sql('SELECT * FROM hk_member_identity ORDER BY member_id');

    await runtime.handleMessage(groupMessage(CHRIS_LID, CHRIS), 'x');

    assert.deepEqual(sql('SELECT * FROM hk_member_identity ORDER BY member_id'), before);
    assert.equal(sql('SELECT status, lid_jid FROM hk_member_identity WHERE member_id = 3')[0].status, 'configured');
    assert.equal(sql('SELECT lid_jid FROM hk_member_identity WHERE member_id = 3')[0].lid_jid, null);
  });

  test('mode shadow, plusieurs jours : un compteur par jour de Paris, qui s\'incrémente', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const { runtime, clock } = makeRuntime({ now: '2026-12-13T09:00:00Z' });

    await runtime.handleMessage(groupMessage(ALEX), 'x');
    await runtime.handleMessage(groupMessage(ALEX), 'x');
    clock.value = new Date('2026-12-13T23:30:00Z'); // 00:30 le 14 à Paris
    await runtime.handleMessage(groupMessage(ALEX), 'x');
    clock.value = new Date('2026-12-14T10:00:00Z');
    await runtime.handleMessage(groupMessage(BRUNO), 'x');

    assert.deepEqual(stats().map((r) => `${r.day}/${r.reason}/${r.count}`), [
      '2026-12-13/m1_phone/2',
      '2026-12-14/m1_phone/1',
      '2026-12-14/m2_phone/1'
    ]);
  });

  test('mode shadow : un message relivré (même identifiant) n\'est compté qu\'une fois', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const { runtime } = makeRuntime();
    const message = groupMessage(ALEX);

    await runtime.handleMessage(message, 'x');
    await runtime.handleMessage(structuredClone(message), 'x');

    assert.equal(stats().length, 1);
    assert.equal(stats()[0].count, 1);
  });

  test('mode shadow : autre groupe, messages du bot et non-groupe : jamais comptés', async () => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const { runtime, calls } = makeRuntime();

    const other = groupMessage(ALEX);
    other.key.remoteJid = OTHER_GROUP;
    await runtime.handleMessage(other, 'x');

    await runtime.handleMessage(groupMessage(ALEX, null, 'x', { fromMe: true }), 'x');
    await runtime.handleMessage({ key: groupMessage(ALEX).key, message: null }, 'x');

    const status = groupMessage(ALEX);
    status.key.remoteJid = 'status@broadcast';
    await runtime.handleMessage(status, 'x');

    assert.deepEqual(stats(), []);
    assert.deepEqual(calls.fetch, []);
    assert.deepEqual(calls.sent, []);
  });

  test('mode shadow : table absente, rien n\'est compté, aucune exception, un seul avertissement', async (t) => {
    await rm(dbFile, { force: true });
    prepareDb({ withStats: false });
    importIdentity(1, ALEX, { status: 'verified', lid: ALEX_LID });
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow' });
    const warn = t.mock.method(console, 'warn', () => {});
    const { runtime, calls } = makeRuntime();

    await runtime.handleMessage(groupMessage(ALEX), 'x');
    await runtime.handleMessage(groupMessage(ALEX), 'x');

    assert.deepEqual(calls.fetch, []);
    assert.equal(sql("SELECT name FROM sqlite_master WHERE name = 'hk_group_gate_stats'").length, 0);

    const lines = warn.mock.calls.map((c) => c.arguments.join(' '));
    assert.equal(lines.filter((l) => /hk_group_gate_stats absente/.test(l)).length, 1);

    // Une fois la table créée (migrate), le comptage démarre sans redémarrage.
    const db = new DatabaseSync(dbFile);
    db.exec(OB_SCHEMA);
    db.close();
    await runtime.handleMessage(groupMessage(ALEX), 'x');
    assert.equal(stats().length, 1);
  });

  test('mode shadow : aucun chiffre de numéro ni d\'identifiant dans les journaux de la console', async (t) => {
    setEnv({ HOUSEKEEPER_GROUP_GATE_MODE: 'shadow', WA_RECEIVE_DIAGNOSTICS: 'true' });
    const spies = ['log', 'warn', 'error'].map((n) => t.mock.method(console, n, () => {}));
    const { runtime } = makeRuntime();

    await runtime.handleMessage(groupMessage(STRANGER), 'x');
    await runtime.handleMessage(groupMessage(BRUNO_LID, BRUNO), 'x');
    await runtime.handleMessage(groupMessage('100000000000099@lid'), 'x');

    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        assert.doesNotMatch(call.arguments.join(' '), /\d{4,}|@s\.whatsapp|@lid|@g\.us/);
      }
    }
  });

  test('non-régression : privé reconnu par @lid et numéro, même avec GEMINI_AGENT_GROUP_ENABLED=true et mode off', async () => {
    setEnv({ GEMINI_AGENT_GROUP_ENABLED: 'true' });
    const { runtime, calls } = makeRuntime({ gemini: true });

    // @lid avec numéro.
    await runtime.handleMessage(
      { key: { remoteJid: BRUNO_LID, remoteJidAlt: BRUNO, fromMe: false, id: 'P1' }, message: { conversation: 'x' } },
      'Bonjour'
    );

    // @lid vérifié sans numéro (correctif S0.5).
    await runtime.handleMessage(
      { key: { remoteJid: BRUNO_LID, fromMe: false, id: 'P2' }, message: { conversation: 'x' } },
      'Bonjour'
    );

    // Numéro direct de l'environnement.
    await runtime.handleMessage(
      { key: { remoteJid: ALEX, fromMe: false, id: 'P3' }, message: { conversation: 'x' } },
      'Bonjour'
    );

    // Numéro inconnu : toujours ignoré.
    await runtime.handleMessage(
      { key: { remoteJid: STRANGER, fromMe: false, id: 'P4' }, message: { conversation: 'x' } },
      'Bonjour'
    );

    assert.deepEqual(calls.sent.map((m) => [m.jid, m.content.text]), [
      [BRUNO_LID, 'Réponse de test.'],
      [BRUNO_LID, 'Réponse de test.'],
      [ALEX, 'Réponse de test.']
    ]);
    assert.deepEqual(stats(), []);
  });

  test('non-régression : @broadcast abandonné en silence, groupe ou non', async (t) => {
    setEnv({ GEMINI_AGENT_GROUP_ENABLED: 'true', HOUSEKEEPER_GROUP_GATE_MODE: 'shadow', WA_RECEIVE_DIAGNOSTICS: 'true' });
    const spies = ['log', 'warn', 'error'].map((n) => t.mock.method(console, n, () => {}));
    const { runtime, calls } = makeRuntime();

    for (const jid of ['status@broadcast', '1234567890@broadcast']) {
      await runtime.handleMessage(
        { key: { remoteJid: jid, participant: BRUNO, fromMe: false, id: `B${jid}` }, message: { conversation: 'x' } },
        'Ma story'
      );
    }

    assert.deepEqual(calls.fetch, []);
    assert.deepEqual(stats(), []);

    // Aucun journal d'ignorance de message privé pour un @broadcast.
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        assert.doesNotMatch(call.arguments.join(' '), /Message privé/);
      }
    }
  });
});
