// get_cleaning_tasks (cycle, libellés, demandeur, jamais d'heure) et
// préférences / prompt conditionnés au mode live.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  CLEANING_LABELS,
  TOOL_DECLARATIONS,
  executeHouseholdTool,
  initializeHouseholdTools
} from '../src/householdTools.js';
import { systemPrompt } from '../src/agentRuntime.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR ||
  join(here, '..', '..', 'tests', 'fixtures');
const LABELS = JSON.parse(readFileSync(join(FIXTURES, 'cleaning_labels.json'), 'utf8'));

const TARGET = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};

let db;
let savedMode;

function addCycle(sunday, due, status = 'pending') {
  for (const [code, name] of Object.entries(TARGET)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status,
      cleaning) VALUES (?, ?, ?, ?, ?, 1)`)
      .run(`cleaning:${sunday}:${code}`, code, name, `${due}T12:00:00+01:00`, status);
  }
}

function tool(context = { memberName: 'Bruno', ownerJid: null, isGroup: false }) {
  return executeHouseholdTool(db, 'get_cleaning_tasks', {}, context);
}

beforeEach(() => {
  savedMode = process.env.HOUSEKEEPER_DELIVERY_MODE;
  delete process.env.HOUSEKEEPER_DELIVERY_MODE;
  db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT NOT NULL,
    assigned_to TEXT, due_at TEXT, status TEXT NOT NULL, cleaning INTEGER NOT NULL)`);
  initializeHouseholdTools(db);
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.HOUSEKEEPER_DELIVERY_MODE;
  else process.env.HOUSEKEEPER_DELIVERY_MODE = savedMode;
  db.close();
});

describe('get_cleaning_tasks', () => {
  test('heure actuelle sans deux-points, à la française', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T18:05:00+01:00') });
    const context = { memberName: 'Bruno', ownerJid: null, isGroup: false };
    const result = executeHouseholdTool(db, 'get_current_datetime', {}, context);
    assert.equal(result.heure_actuelle, '18h05');
  });

  test('libellés identiques au moteur (fixture partagée)', () => {
    for (const [code, entry] of Object.entries(LABELS)) {
      assert.equal(CLEANING_LABELS[code], entry.label, code);
    }
    assert.equal(Object.keys(CLEANING_LABELS).length, Object.keys(LABELS).length);
  });

  test('textiles dans la salle de bain à partir du cycle du 19/12 seulement', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T09:00:00+01:00') });
    addCycle('2026-11-29', '2026-12-05');
    assert.equal(tool().taches[0].tache, 'Salle de bain');

    db.exec('DELETE FROM tm_tasks');
    addCycle('2026-12-13', '2026-12-19');
    t.mock.timers.setTime(new Date('2026-12-14T09:00:00+01:00').getTime());
    const rows = tool().taches.map((x) => x.tache);
    assert.equal(rows[0], 'Salle de bain et textiles');
    assert.equal(rows.filter((x) => x.includes('textiles')).length, 1);
    // Les identifiants en base ne changent pas.
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM tm_tasks WHERE task_code = 'bathroom'").get().n, 1
    );
  });

  test('tâches annulées exclues, cycle courant, prochain sinon dernier', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T09:00:00+01:00') });
    addCycle('2026-12-06', '2026-12-12', 'cancelled');
    addCycle('2026-12-13', '2026-12-19');
    addCycle('2026-12-27', '2027-01-02');

    let result = tool();
    assert.equal(result.cycle.periode, 'en_cours');
    assert.equal(result.cycle.date_limite, 'samedi 19 décembre 2026');
    assert.equal(result.cycle.debut, 'dimanche 13 décembre 2026');
    assert.equal(result.taches.length, 6);
    assert.equal(result.demandeur, 'Bruno');
    assert.deepEqual(
      result.taches.map((x) => [x.tache, x.categorie]),
      [
        ['Salle de bain et textiles', 'grosse tâche'], ['Cuisine', 'grosse tâche'],
        ['Salon et espaces communs', 'grosse tâche'], ['Toilettes', 'petite tâche'],
        ['Aspirateur dans toute la maison', 'petite tâche'],
        ['Serpillière dans tout l\'appartement, salle de bain et toilettes comprises', 'petite tâche']
      ]
    );
    assert.deepEqual(
      result.taches.filter((x) => x.pour_le_demandeur).map((x) => x.tache),
      ['Cuisine', 'Aspirateur dans toute la maison']
    );

    t.mock.timers.setTime(new Date('2026-12-22T09:00:00+01:00').getTime());
    result = tool();
    assert.equal(result.cycle.periode, 'prochain');
    assert.equal(result.cycle.date_limite, 'samedi 2 janvier 2027');

    db.exec(`UPDATE tm_tasks SET status = 'cancelled' WHERE id LIKE 'cleaning:2026-12-27:%'`);
    result = tool();
    assert.equal(result.cycle.periode, 'dernier');
    assert.equal(result.cycle.date_limite, 'samedi 19 décembre 2026');
  });

  test('jamais d\'heure ; demandeur fixé par le code', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T09:00:00+01:00') });
    addCycle('2026-12-13', '2026-12-19');
    for (const context of [{ memberName: 'Alex' }, { memberName: null }, {}]) {
      const text = JSON.stringify(tool(context));
      assert.doesNotMatch(text, /\b\d{1,2}:\d{2}\b/);
      assert.doesNotMatch(text, /T12|12:00|\+01/);
    }
    assert.equal(tool({}).demandeur, null);
  });

  test('aucun cycle', () => {
    const result = tool();
    assert.equal(result.cycle, null);
    assert.deepEqual(result.taches, []);
  });
});

describe('mode live : préférences et prompt', () => {
  test('enforcement_active vrai seulement en live', () => {
    const context = { ownerJid: '33600000001@s.whatsapp.net', isGroup: false };
    const read = () => executeHouseholdTool(db, 'get_my_reminder_preferences', {}, context);
    assert.equal(read().enforcement_active, false);
    process.env.HOUSEKEEPER_DELIVERY_MODE = 'simulate';
    assert.equal(read().enforcement_active, false);
    process.env.HOUSEKEEPER_DELIVERY_MODE = 'live';
    assert.equal(read().enforcement_active, true);
    assert.match(read().explanation, /jamais à la répartition/);
  });

  test('prompt : section des préférences selon le mode', () => {
    const off = systemPrompt(false);
    const live = systemPrompt(true);
    assert.match(off, /pas encore reliée aux envois réels/);
    assert.doesNotMatch(off, /__PREFERENCES_SECTION__/);
    assert.match(live, /s'appliquent aux rappels\s+individuels du grand ménage/);
    assert.match(live, /jamais à la répartition du dimanche/);
    assert.doesNotMatch(live, /pas encore reliée/);
  });
});

describe('correctifs S0.2', () => {
  test('description de set_my_reminder_preference : appliquée aux rappels du grand ménage', () => {
    const tool = TOOL_DECLARATIONS.find((x) => x.name === 'set_my_reminder_preference');
    assert.ok(tool);
    assert.doesNotMatch(tool.description, /pas encore appliquée/);
    assert.doesNotMatch(tool.description, /scheduler/);
    assert.match(tool.description, /rappels individuels du grand ménage/);
    assert.match(tool.description, /jamais à la répartition du dimanche/);
  });

  test('get_task_counts : tâches annulées exclues (cycle du 06/12)', () => {
    addCycle('2026-12-06', '2026-12-12', 'cancelled');
    addCycle('2026-12-13', '2026-12-19');
    db.exec(`UPDATE tm_tasks SET status = 'completed'
      WHERE id = 'cleaning:2026-12-13:toilets'`);

    const result = executeHouseholdTool(db, 'get_task_counts', {}, {});
    const counts = Object.fromEntries(result.counts.map((x) => [x.statut, x.nombre]));
    assert.deepEqual(counts, { 'À faire': 5, 'Terminée': 1 });
    assert.equal(result.counts.some((x) => x.statut === 'Annulée'), false);

    // Aucune donnée modifiée par la lecture.
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS n FROM tm_tasks WHERE status = 'cancelled'`).get().n, 6
    );
  });
});
