// P13 : bilan du dimanche et bilan du mois. Base SQLite temporaire, horloge
// simulée, faux envoi WhatsApp. Aucun réseau, numéros et identifiants fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { createProductionOutboxSender } from '../src/productionOutboxSender.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import {
  digestBody, initializeDigest, loadDigestConfig, nextBilanSunday, rangeText
} from '../src/weeklyDigest.js';
import { statusReport } from '../src/systemReport.js';
import {
  CONFIG_DIR, FIXTURES, OB_SCHEMA, OBLIGATIONS_FILE, addDone, addOperation, setSwitch
} from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const DIGEST_FILE = join(CONFIG_DIR, 'digest.json');

const ID = { Alex: 1, Bruno: 2, Chris: 3 };
const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};
const GROUP = '120363000000000000@g.us';

const ENV = {
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'live',
  HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true'
};

const at = (time, day = '2026-12-20') => new Date(`${day}T${time}:00+01:00`);

// Ce qui ne doit jamais apparaître : retard, tâche non faite ou restante.
const FORBIDDEN = /retard|reste|pas fait|non fait|manqu|oubli|à faire|en attente|:/i;

let tmp;
let dbFile;
let db;
let now;
let sent;
let logs;
let failSend;

// Grand ménage du 13/12 : la serpillière et la cuisine ne sont pas faites.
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

  for (const name of ['bins.tools', 'dishwasher.tools', 'vacuum_regular.tools', 'laundry.tools',
    'shutters.tools', 'digest.weekly', 'digest.monthly']) {
    setSwitch(database, name, true);
  }
}

// due : le samedi du cycle (le 19/12 pour le cycle du 13/12).
function addTask(code, member, {
  cycle = '2026-12-13', completed = null, by = member, status, due = '2026-12-19'
} = {}) {
  db.prepare(`
    INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
                          created_at, updated_at, completed_at, completed_by)
    VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)
  `).run(
    `cleaning:${cycle}:${code}`, code, member, `${due}T12:00:00+01:00`,
    status ?? (completed ? 'completed' : 'pending'), completed, completed ? by : null
  );
}

// Cycle du 27/12, échéance le samedi 02/01.
const nextCycle = (code, member, completed = null, due = '2027-01-02') =>
  addTask(code, member, { cycle: '2026-12-27', due, completed });

function ordinaryWeek() {
  addTask('toilets', 'Alex', { completed: '2026-12-14T18:00:00+01:00' });
  addTask('bathroom', 'Alex', { completed: '2026-12-19T11:00:00+01:00' });
  addTask('kitchen', 'Bruno');
  addTask('mop', 'Chris', { status: 'cancelled' });
  addDone(db, 'bins', 'Alex', '2026-12-14');
  addDone(db, 'bins', 'Alex', '2026-12-17');
  addDone(db, 'dishwasher', 'Bruno', '2026-12-16');
  addDone(db, 'shutters', 'Chris', '2026-12-15');
  // Hors de la semaine.
  addDone(db, 'vacuum_regular', 'Chris', '2026-12-12');
}

const body = (day, options = {}) => digestBody(db, {
  day, obligationsFile: OBLIGATIONS_FILE, ...options
});
const rows = () => db.prepare(
  'SELECT delivery_day, status, reason FROM hk_digest ORDER BY delivery_day'
).all().map((row) => ({ ...row }));

function sender({ env = {}, configFile = DIGEST_FILE } = {}) {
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
    digestConfigFile: configFile,
    obligationsFile: OBLIGATIONS_FILE,
    groupParticipants: async () => Object.values(JID).map((id) => ({ id }))
  });
}

async function tick(instance, time, day) {
  now = at(time, day);
  return instance.tick();
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'hk-digest-'));
  dbFile = join(tmp, 'test.sqlite');
  db = new DatabaseSync(dbFile);
  seed(db);
  now = at('10:30');
  sent = [];
  logs = [];
  failSend = false;
});

afterEach(async () => {
  db.close();
  assert.ok(!/\d{9,}|@s\.whatsapp|@lid|@g\.us/.test(logs.join('\n')), 'journal sans numéro');
  await rm(tmp, { recursive: true, force: true });
});

describe('P13 : contenu', () => {
  test('configuration livrée', () => {
    assert.deepEqual(loadDigestConfig(DIGEST_FILE), {
      firstSunday: '2026-12-20', notBefore: '10:30', waitPlannedUntil: '12:00'
    });
    assert.equal(rangeText('2026-12-13', '2026-12-19'), 'du 13 au 19 décembre');
    assert.equal(rangeText('2026-12-27', '2027-01-02'), 'du 27 décembre au 2 janvier');
    assert.equal(rangeText('2027-02-28', '2027-03-06'), 'du 28 février au 6 mars');
    assert.equal(rangeText('2027-08-01', '2027-08-07'), 'du 1er au 7 août');
  });

  test('ce qui est fait, sans compte, sans retard ni tâche non faite ni volets', () => {
    ordinaryWeek();

    const text = body('2026-12-20');

    console.log(`\n--- bilan du 20/12 ---\n${text}\n`);

    assert.match(text, /^Semaine du 13 au 19 décembre\.\n/);
    assert.match(text, /Alex a fait la salle de bain et les textiles, les toilettes, sorti les poubelles\./);
    assert.match(text, /Bruno a vidé le lave-vaisselle\./);
    assert.doesNotMatch(text, FORBIDDEN);
    assert.doesNotMatch(text, /Chris a |cuisine|serpillière|volets|fois|aspirateur\./);
  });

  test('échéance passée sans aucune tâche faite : aucun bilan, ni semaine ni tours à venir', () => {
    addTask('kitchen', 'Bruno');
    addTask('toilets', 'Alex');
    // Des tours du quotidien faits ne font pas un bilan de cycle.
    addDone(db, 'bins', 'Alex', '2026-12-14');

    assert.equal(body('2026-12-20'), null);
  });

  test('dimanche sans échéance : aucun bilan, même avec des tâches déjà faites avant', () => {
    ordinaryWeek();
    addDone(db, 'bins', 'Bruno', '2026-12-22');

    // Le 27/12, l'échéance du 19/12 est derrière : la semaine du 20 au 26 n'en contient aucune.
    assert.equal(body('2026-12-27'), null);
    // Le jour même d'un grand ménage non plus : l'échéance est dans la semaine qui vient.
    nextCycle('kitchen', 'Bruno');
    assert.equal(body('2026-12-27'), null);
  });

  test('échéance avec une tâche faite : un bilan, avec les tours à venir', () => {
    addTask('toilets', 'Alex', { completed: '2026-12-18T20:00:00+01:00' });
    addTask('kitchen', 'Bruno');

    const text = body('2026-12-20');

    assert.match(text, /^Semaine du 13 au 19 décembre\.\nAlex a fait les toilettes\./);
    assert.match(text, /Prochains tours/);
    assert.doesNotMatch(text, /Bruno a |cuisine/);
  });

  test('une tâche faite après l\'échéance et après la semaine ne fait pas un bilan', () => {
    addTask('toilets', 'Alex', { completed: '2026-12-20T09:00:00+01:00' });
    addTask('kitchen', 'Bruno');

    assert.equal(body('2026-12-20'), null);
  });

  test('tâche annulée : ne compte pas comme faite', () => {
    addTask('mop', 'Chris', { status: 'cancelled' });
    addTask('kitchen', 'Bruno');

    assert.equal(body('2026-12-20'), null);
  });

  test('échéance avancée par une fête, dans la semaine du cycle : bilan le dimanche qui suit', () => {
    nextCycle('toilets', 'Alex', '2026-12-30T10:00:00+01:00');
    nextCycle('kitchen', 'Bruno');
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare(`INSERT INTO tg_cycle_overrides
      (cycle_sunday, deadline_day, kind, operation_key, created_at)
      VALUES ('2026-12-27', '2026-12-31', 'holiday', 'k', 'x')`).run();

    assert.match(body('2027-01-03', { monthly: false }), /^Semaine du 27 décembre au 2 janvier\.\nAlex a fait les toilettes\./);
    assert.equal(body('2026-12-27'), null);
    assert.equal(body('2027-01-10'), null);
  });

  test('mois écoulé le premier dimanche, toute la maison, aucun prénom', () => {
    ordinaryWeek();
    addTask('mop', 'Chris', { cycle: '2026-11-29', completed: '2026-12-01T10:00:00+01:00' });

    const month = body('2027-01-03', { weekly: false, monthly: true });

    console.log(`\n--- bilan du mois ---\n${month}\n`);

    assert.match(month, /^Bilan du mois de décembre\.\n/);
    assert.match(month, /La maison a .*les poubelles deux fois/);
    assert.match(month, /Au grand ménage, la maison a fait /);
    assert.doesNotMatch(month, /Alex|Bruno|Chris/);
    assert.doesNotMatch(month, FORBIDDEN);

    // Pas un premier dimanche : rien sur le mois.
    assert.equal(body('2027-01-10', { weekly: false, monthly: true }), null);
  });

  test('bilan du mois sans aucune tâche faite : aucun message, jamais réduit aux tours à venir', () => {
    addTask('kitchen', 'Bruno');
    addTask('mop', 'Chris', { status: 'cancelled' });

    // Les tours à venir existent (le dimanche d'avant, ordinaryWeek en aurait donné), pas le reste.
    assert.equal(body('2027-01-03', { weekly: true, monthly: true }), null);
    assert.equal(body('2027-01-03', { weekly: false, monthly: true }), null);
  });

  test('bilan du mois sans échéance de cycle ce dimanche : le mois seul, avec les tours à venir', () => {
    addDone(db, 'bins', 'Alex', '2026-12-05');
    // 03/01 : pas de bilan de cycle (échéance du cycle du 27/12 le 02/01, aucune tâche faite).
    nextCycle('kitchen', 'Bruno');

    const text = body('2027-01-03', { weekly: true, monthly: true });

    assert.match(text, /^Bilan du mois de décembre\.\nLa maison a sorti les poubelles\./);
    assert.doesNotMatch(text, /Semaine/);
    assert.match(text, /Prochains tours/);
    assert.doesNotMatch(text, /retard|manqu|oubli|:/i);
  });
});

describe('E02 2.8 : prochain bilan possible', () => {
  const obligations = { obligationsFile: OBLIGATIONS_FILE };

  test('après chaque cycle de 14 jours depuis le 29/11, ou le premier dimanche du mois', () => {
    // 29/11 + 14 = 13/12 ; bilan le 20/12 ; puis le cycle du 27/12, bilan le 03/01 ; puis 17/01.
    assert.equal(nextBilanSunday(db, '2026-12-14', { ...obligations, firstSunday: '2026-12-20' }), '2026-12-20');
    assert.equal(nextBilanSunday(db, '2026-12-21', { ...obligations, firstSunday: '2026-12-20' }), '2027-01-03');
    assert.equal(nextBilanSunday(db, '2027-01-04', { ...obligations, firstSunday: '2026-12-20' }), '2027-01-17');
    // Le dimanche même, la demande compte ce dimanche.
    assert.equal(nextBilanSunday(db, '2027-01-03', { ...obligations }), '2027-01-03');
  });

  test('bilan du mois seul : le premier dimanche ; ni l\'un ni l\'autre : rien', () => {
    assert.equal(nextBilanSunday(db, '2027-01-04', { ...obligations, weekly: false, monthly: true }), '2027-02-07');
    assert.equal(nextBilanSunday(db, '2027-01-04', { ...obligations, weekly: false, monthly: false }), null);
  });

  test('un dimanche déjà envoyé est passé', () => {
    initializeDigest(db);
    db.prepare(`INSERT INTO hk_digest (delivery_day, status, body, message_id, reserved_at, updated_at)
      VALUES ('2027-01-03', 'sent', 'x', 'm', 'x', 'x')`).run();
    assert.equal(nextBilanSunday(db, '2027-01-03', { ...obligations }), '2027-01-17');
  });

  test('cadence illisible : null, jamais d\'erreur', () => {
    assert.equal(nextBilanSunday(db, '2027-01-03', { obligationsFile: join(tmp, 'absent.json') }), null);
  });

  test('la page d\'état dit « possible », jamais une date promise, sans deux-points', () => {
    const text = statusReport(db, {
      now: new Date('2026-12-27T12:00:00+01:00'), env: {}, surveillanceFile: join(tmp, 'absent.json')
    });

    assert.match(text, /Prochain bilan du groupe possible le dimanche 3 janvier, envoyé seulement s'il y a quelque chose à dire\./);
    assert.ok(!text.includes(':'));
  });
});

describe('P13 : envoi', () => {
  test('rien avant le 20/12, rien un autre jour, rien avant 10:30', async () => {
    ordinaryWeek();
    const out = sender();

    await tick(out, '10:40', '2026-12-13');
    await tick(out, '11:00', '2026-12-19');
    await tick(out, '10:20', '2026-12-20');
    await tick(out, '21:05', '2026-12-20');
    await tick(out, '11:00', '2026-12-21');
    assert.equal(sent.length, 0);
  });

  test('un seul envoi, salutation et mentions, idempotent au redémarrage', async () => {
    ordinaryWeek();
    const out = sender();

    await tick(out, '10:30');
    await tick(out, '10:31');
    await tick(sender(), '10:45');

    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, GROUP);
    assert.match(sent[0].content.text, /^Bonjour à tous\./);
    assert.equal(sent[0].content.mentions.length, 3);
    assert.deepEqual(rows(), [{ delivery_day: '2026-12-20', status: 'sent', reason: null }]);

    // Le dimanche suivant, aucune échéance dans la semaine : aucun bilan.
    await tick(sender(), '10:30', '2026-12-27');
    assert.equal(sent.length, 1);

    // Le dimanche d'après l'échéance du cycle du 27/12, avec une tâche faite : un bilan.
    nextCycle('toilets', 'Alex', '2026-12-29T10:00:00+01:00');
    nextCycle('kitchen', 'Bruno');
    await tick(sender(), '10:30', '2027-01-03');
    assert.equal(sent.length, 2);
    assert.deepEqual(rows().map((row) => row.delivery_day), ['2026-12-20', '2027-01-03']);
  });

  test('dimanche sans échéance, échéance sans tâche faite : rien ne part, rien n\'est réservé', async () => {
    addTask('kitchen', 'Bruno');
    addTask('toilets', 'Alex');
    const out = sender();

    await tick(out, '10:30', '2026-12-20');
    await tick(out, '10:45', '2026-12-20');
    await tick(out, '10:30', '2026-12-27');
    assert.equal(sent.length, 0);
    assert.deepEqual(rows(), []);
  });

  test('envoi ambigu jamais renvoyé, y compris après redémarrage', async () => {
    ordinaryWeek();
    failSend = true;
    const out = sender();

    await tick(out, '10:30');
    failSend = false;
    await tick(out, '10:50');
    await tick(sender(), '11:00');

    assert.equal(sent.length, 0);
    assert.deepEqual(rows().map((r) => r.status), ['ambiguous']);
  });

  test('après les messages du matin et à 10 minutes du précédent', async () => {
    ordinaryWeek();
    db.prepare(`
      INSERT INTO nm_delivery (delivery_key, kind, audience, delivery_day, task_ids,
        fingerprint, body, preference_applies, status, created_at, updated_at, sent_at)
      VALUES ('prod:x', 'cleaning_announcement', 'group', '2026-12-20', '[]', 'f', 'b',
              0, 'sent', 'x', 'x', ?)
    `).run(at('10:25').toISOString());
    const out = sender();

    await tick(out, '10:30');
    await tick(out, '10:34');
    assert.equal(sent.length, 0);
    await tick(out, '10:35');
    assert.equal(sent.length, 1);
  });

  test('interrupteurs éteints, variable absente ou configuration absente : rien', async () => {
    ordinaryWeek();

    await tick(sender({ configFile: join(tmp, 'absent.json') }), '10:30');
    await tick(sender({ env: { HOUSEKEEPER_OBLIGATIONS_ENABLED: 'false' } }), '10:31');
    await tick(sender({ env: { HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'false' } }), '10:32');
    setSwitch(db, 'digest.weekly', false);
    setSwitch(db, 'digest.monthly', false);
    await tick(sender(), '10:33');
    assert.equal(sent.length, 0);
  });

  test('pause générale', async () => {
    ordinaryWeek();
    db.prepare("UPDATE hk_settings SET value = 'true' WHERE name = 'delivery_paused'").run();
    await tick(sender(), '10:30');
    assert.equal(sent.length, 0);
  });
});
