// C2, tâche non finie à l'échéance (plan phase6d, section 5) : fonctions pures
// (fixture partagée avec engine/cleaning_outcomes.py), puis les deux outils de
// consultation derrière l'interrupteur cleaning.overdue. Éteint, rien ne
// change ; allumé, le retard n'est visible que de son responsable, en privé ;
// rien n'est jamais écrit. Bases en mémoire, aucun envoi.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  OUTCOMES,
  annotateDeclarable,
  cleaningOutcome,
  declarableCycles
} from '../src/cleaningOutcomes.js';
import { acceptedCycles, listCycles } from '../src/completionFlow.js';
import {
  TOOL_DECLARATIONS,
  executeHouseholdTool,
  initializeHouseholdTools,
  obligationFeatures,
  overdueOn
} from '../src/householdTools.js';
import { systemPrompt } from '../src/agentRuntime.js';
import { OB_SCHEMA, setSwitch, addOperation } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const CASES = JSON.parse(readFileSync(join(FIXTURES, 'cleaning_outcome_cases.json'), 'utf8'));

const JID = {
  Alex: '33600000001@s.whatsapp.net',
  Bruno: '33600000002@s.whatsapp.net',
  Chris: '33600000003@s.whatsapp.net'
};

const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;

let db;
let counter = 0;

function ctx(name, extra = {}) {
  counter += 1;
  return {
    memberName: name, ownerJid: JID[name] ?? null, messageKey: `msg-${counter}`,
    isGroup: false, ...extra
  };
}

function call(name, context = ctx('Alex')) {
  return executeHouseholdTool(db, name, {}, context);
}

function at(t, iso) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

function addTask(sunday, saturday, code, member, status = 'pending', completedAt = null) {
  db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
    created_at, updated_at, completed_at, completed_by) VALUES (?, ?, ?, ?, ?, 1, 'x', 'x', ?, ?)`)
    .run(`cleaning:${sunday}:${code}`, code, member, `${saturday}T12:00:00+01:00`, status,
      completedAt, completedAt ? member : null);
}

// Les trois cycles du plan. Cycle du 13/12 : Alex n'a pas fait la salle de
// bain (toilettes faites le 21/12, en retard), Bruno n'a pas fait
// l'aspirateur, Chris n'a pas fait la serpillière. Cycle du 27/12 :
// échéance avancée au jeudi 31/12.
function seed() {
  const first = ['2026-12-13', '2026-12-19'];

  addTask(...first, 'bathroom', 'Alex');
  addTask(...first, 'toilets', 'Alex', 'completed', '2026-12-21T10:00:00+01:00');
  addTask(...first, 'kitchen', 'Bruno', 'completed', '2026-12-18T20:00:00+01:00');
  addTask(...first, 'vacuum_deep', 'Bruno');
  addTask(...first, 'common', 'Chris', 'completed', '2026-12-19T19:00:00+01:00');
  addTask(...first, 'mop', 'Chris');

  const second = ['2026-12-27', '2027-01-02'];

  for (const [code, member] of [
    ['kitchen', 'Alex'], ['mop', 'Alex'], ['common', 'Bruno'], ['toilets', 'Bruno'],
    ['bathroom', 'Chris'], ['vacuum_deep', 'Chris']
  ]) addTask(...second, code, member);

  const third = ['2027-01-10', '2027-01-16'];

  for (const [code, member] of [
    ['common', 'Alex'], ['vacuum_deep', 'Alex'], ['bathroom', 'Bruno'], ['mop', 'Bruno'],
    ['kitchen', 'Chris'], ['toilets', 'Chris']
  ]) addTask(...third, code, member);

  db.exec(`INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
    VALUES ('k', 'override', '{}', 'r', 't', 'x')`);
  db.exec(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
    VALUES ('2026-12-27', '2026-12-31', 'holiday', 'k', 'x')`);
}

function dump() {
  return JSON.stringify(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()])
  );
}

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));

  return out;
}

beforeEach(() => {
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${JID.Alex}', 1), (2, 'Bruno', '${JID.Bruno}', 1),
    (3, 'Chris', '${JID.Chris}', 1)`);
  initializeHouseholdTools(db);
  seed();
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;

  db.close();
});

function cycleOf(key, declarable, tasks) {
  const base = CASES.cycles[key];

  return {
    ...base,
    declarable,
    tasks: Object.entries(tasks).map(([code, task]) => ({ task_code: code, ...task }))
  };
}

describe('fonctions pures (fixture commune avec Python)', () => {
  test('cycles déclarables, mêmes valeurs attendues que Python', () => {
    for (const item of CASES.declarable) {
      const cycles = item.cycles.map((key) => ({ ...CASES.cycles[key], tasks: [] }));
      const { current, previous } = declarableCycles(cycles, item.today);

      assert.equal(current?.sunday ?? null, item.current, item.name);
      assert.equal(previous?.sunday ?? null, item.previous, item.name);

      const open = annotateDeclarable(cycles, item.today)
        .filter((c) => c.declarable).map((c) => c.sunday).sort();

      assert.deepEqual(open, [item.current, item.previous].filter(Boolean).sort(), item.name);
    }
  });

  test('états d\'échéance, mêmes valeurs attendues que Python', () => {
    assert.ok(CASES.outcomes.length >= 25);

    for (const item of CASES.outcomes) {
      const cycle = cycleOf(item.cycle, item.declarable, item.tasks);
      const row = cycle.tasks.find((t) => t.task_code === item.task);

      assert.equal(cleaningOutcome(row, cycle, item.today), item.expected, item.name);
    }
  });

  test('chaque état est couvert par la fixture et connu', () => {
    const seen = new Set(CASES.outcomes.map((c) => c.expected).filter(Boolean));

    assert.deepEqual([...seen].sort(), [...OUTCOMES].sort());
  });

  test('même fenêtre que « c\'est fait » (acceptedCycles) jour par jour', () => {
    const cycles = listCycles(db);

    for (let day = new Date('2026-12-01T12:00:00Z'); day < new Date('2027-03-01T12:00:00Z');
      day.setUTCDate(day.getUTCDate() + 1)) {
      const today = day.toISOString().slice(0, 10);
      const accepted = acceptedCycles(db, today);
      const mine = declarableCycles(cycles, today);

      assert.equal(mine.current?.sunday ?? null, accepted.current?.sunday ?? null, today);
      assert.equal(mine.previous?.sunday ?? null, accepted.previous?.sunday ?? null, today);
    }
  });

  test('la fonction ne modifie pas ses arguments', () => {
    const cycle = cycleOf('c1213', true, { mop: { status: 'pending' }, vacuum_deep: { status: 'pending' } });
    const before = JSON.stringify(cycle);

    cleaningOutcome(cycle.tasks[0], cycle, '2026-12-16');
    annotateDeclarable([cycle], '2026-12-16');
    assert.equal(JSON.stringify(cycle), before);
  });
});

describe('interrupteur éteint : rien ne change', () => {
  test('aucune ligne d\'interrupteur : champs d\'avant, compte d\'avant', (t) => {
    at(t, '2026-12-20T10:00:00+01:00');
    assert.equal(overdueOn(db), false);

    const tasks = call('get_cleaning_tasks');

    assert.ok(!JSON.stringify(tasks).includes('etat_echeance'));
    assert.ok(!JSON.stringify(tasks).includes('en_retard_du_cycle_precedent'));
    assert.deepEqual(Object.keys(tasks.taches[0]),
      ['tache', 'categorie', 'responsable', 'etat', 'pour_le_demandeur']);

    // Avant C2 : toutes les tâches non annulées, par statut.
    assert.deepEqual(call('get_task_counts').counts, [
      { statut: 'Terminée', nombre: 3 },
      { statut: 'À faire', nombre: 15 }
    ]);
  });

  test('interrupteur éteint explicitement, ou variable d\'environnement fausse', (t) => {
    at(t, '2026-12-20T10:00:00+01:00');
    setSwitch(db, 'cleaning.overdue', false);

    const off = JSON.stringify([call('get_cleaning_tasks'), call('get_task_counts')]);

    setSwitch(db, 'cleaning.overdue', true);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.equal(overdueOn(db), false);
    assert.equal(JSON.stringify([call('get_cleaning_tasks'), call('get_task_counts')]), off);
  });

  test('prompt, déclarations d\'outils et fonctionnalités identiques, interrupteur allumé ou non', () => {
    const declarations = JSON.stringify(TOOL_DECLARATIONS);
    const featuresOff = obligationFeatures(db);
    const promptsOff = [systemPrompt(false, featuresOff), systemPrompt(false, featuresOff, { group: true })];

    setSwitch(db, 'cleaning.overdue', true);

    const featuresOn = obligationFeatures(db);

    assert.deepEqual(featuresOn, featuresOff);
    assert.deepEqual(
      [systemPrompt(false, featuresOn), systemPrompt(false, featuresOn, { group: true })],
      promptsOff
    );
    assert.equal(JSON.stringify(TOOL_DECLARATIONS), declarations);
    assert.ok(!promptsOff.join('').includes('etat_echeance'));
  });
});

describe('interrupteur allumé : get_cleaning_tasks', () => {
  beforeEach(() => setSwitch(db, 'cleaning.overdue', true));

  test('dimanche 20/12 : retard du cycle précédent pour son seul responsable', (t) => {
    at(t, '2026-12-20T10:00:00+01:00');

    const alex = call('get_cleaning_tasks', ctx('Alex'));

    // Cycle affiché : le prochain (27/12), ses tâches ne sont pas en retard.
    assert.equal(alex.cycle.periode, 'prochain');
    assert.deepEqual(alex.en_retard_du_cycle_precedent, [{
      tache: 'Salle de bain et textiles',
      date_limite: 'samedi 19 décembre 2026',
      etat_echeance: 'en_retard'
    }]);

    // Ses deux tâches du cycle affiché : la cuisine est à faire, la serpillière
    // attend l'aspirateur (de Chris) ; les tâches des autres n'ont aucun état.
    assert.deepEqual(
      alex.taches.map((r) => [r.pour_le_demandeur, r.etat_echeance]),
      [[false, undefined], [true, 'a_faire'], [false, undefined],
        [false, undefined], [false, undefined], [true, 'bloquee_par_aspirateur']]
    );

    const bruno = call('get_cleaning_tasks', ctx('Bruno'));

    assert.deepEqual(bruno.en_retard_du_cycle_precedent.map((r) => r.tache),
      ['Aspirateur dans toute la maison']);

    const chris = call('get_cleaning_tasks', ctx('Chris'));

    assert.equal(chris.en_retard_du_cycle_precedent.length, 1);
    assert.match(chris.en_retard_du_cycle_precedent[0].tache, /^Serpillière/);
  });

  test('mardi 15/12 : cycle en cours, états des seules tâches du demandeur', (t) => {
    at(t, '2026-12-15T10:00:00+01:00');

    const chris = call('get_cleaning_tasks', ctx('Chris'));
    const states = Object.fromEntries(chris.taches.map((r) => [r.tache.slice(0, 5), r.etat_echeance]));

    assert.deepEqual(states, {
      'Salle': undefined, 'Cuisi': undefined, 'Salon': 'faite_a_temps',
      'Toile': undefined, 'Aspir': undefined, 'Serpi': 'bloquee_par_aspirateur'
    });
    assert.equal(chris.en_retard_du_cycle_precedent, undefined);
  });

  test('toilettes faites le 21/12 : faite en retard, vue de son seul auteur', (t) => {
    at(t, '2026-12-22T10:00:00+01:00');

    // Le cycle affiché est le prochain (27/12) : on regarde le 20/12 depuis la
    // base, puis la consultation du cycle précédent.
    const alex = call('get_cleaning_tasks', ctx('Alex'));

    assert.deepEqual(alex.en_retard_du_cycle_precedent.map((r) => r.tache), ['Salle de bain et textiles']);
    assert.ok(!JSON.stringify(alex).includes('faite_en_retard'));

    const cycles = annotateDeclarable(listCycles(db), '2026-12-22');
    const first = cycles.find((c) => c.sunday === '2026-12-13');
    const toilets = first.tasks.find((r) => r.task_code === 'toilets');

    assert.equal(cleaningOutcome(toilets, first, '2026-12-22'), 'faite_en_retard');
  });

  test('vendredi 01/01 : le cycle du 27/12 est en cours mais son échéance (31/12) est passée', (t) => {
    at(t, '2027-01-01T10:00:00+01:00');

    const alex = call('get_cleaning_tasks', ctx('Alex'));

    assert.equal(alex.cycle.periode, 'en_cours');
    assert.equal(alex.cycle.date_limite, 'jeudi 31 décembre 2026');

    const own = alex.taches.filter((r) => r.pour_le_demandeur);

    assert.deepEqual(own.map((r) => r.etat_echeance), ['en_retard', 'en_retard']);
    assert.deepEqual(alex.taches.filter((r) => !r.pour_le_demandeur).map((r) => r.etat_echeance),
      [undefined, undefined, undefined, undefined]);
    // Le cycle du 13/12 est encore déclarable (jusqu'au 02/01).
    assert.deepEqual(alex.en_retard_du_cycle_precedent.map((r) => r.tache), ['Salle de bain et textiles']);
  });

  test('dimanche 03/01 : le cycle du 13/12 est clos, il disparaît des retards', (t) => {
    at(t, '2027-01-03T10:00:00+01:00');

    const alex = call('get_cleaning_tasks', ctx('Alex'));

    // Le précédent est maintenant le cycle du 27/12.
    assert.deepEqual(alex.en_retard_du_cycle_precedent.map((r) => r.tache),
      ['Cuisine', "Serpillière dans tout l'appartement, salle de bain et toilettes comprises"]);
  });

  test('samedi 16/01 puis dimanche 17/01 : le cycle du 27/12 se clôt, celui du 10/01 reste ouvert', (t) => {
    // Une tâche de plus dans un cycle ultérieur pour que le 10/01 ne soit pas le dernier.
    addTask('2027-01-24', '2027-01-30', 'kitchen', 'Alex');
    at(t, '2027-01-16T10:00:00+01:00');
    assert.deepEqual(
      call('get_cleaning_tasks', ctx('Alex')).en_retard_du_cycle_precedent.map((r) => r.tache),
      ['Cuisine', "Serpillière dans tout l'appartement, salle de bain et toilettes comprises"]
    );

    at(t, '2027-01-17T10:00:00+01:00');
    // Précédent : le cycle du 10/01, dont Alex n'a rien fait.
    assert.deepEqual(
      call('get_cleaning_tasks', ctx('Alex')).en_retard_du_cycle_precedent.map((r) => r.tache),
      ['Salon et espaces communs', 'Aspirateur dans toute la maison']
    );
  });

  test('cycle affiché identique au précédent : pas de doublon', (t) => {
    // Plus de cycle après le 27/12.
    db.exec("DELETE FROM tm_tasks WHERE id LIKE 'cleaning:2027-01-10:%'");
    at(t, '2027-01-04T10:00:00+01:00');

    const alex = call('get_cleaning_tasks', ctx('Alex'));

    assert.equal(alex.cycle.periode, 'dernier');
    assert.equal(alex.taches.filter((r) => r.etat_echeance === 'en_retard').length, 2);
    assert.equal(alex.en_retard_du_cycle_precedent, undefined);
  });

  test('dans le groupe : aucune information de retard', (t) => {
    at(t, '2027-01-01T10:00:00+01:00');

    const result = call('get_cleaning_tasks', ctx('Alex', { isGroup: true }));
    const text = JSON.stringify(result);

    assert.ok(!text.includes('etat_echeance'));
    assert.ok(!text.includes('en_retard'));
  });

  test('demandeur inconnu ou absent : aucune information de retard', (t) => {
    at(t, '2027-01-01T10:00:00+01:00');

    for (const context of [{}, { memberName: null }, ctx('Inconnu')]) {
      const text = JSON.stringify(executeHouseholdTool(db, 'get_cleaning_tasks', {}, context));

      assert.ok(!text.includes('etat_echeance'), JSON.stringify(context));
      assert.ok(!text.includes('en_retard_du_cycle_precedent'));
    }
  });

  test('aucun deux-points dans les valeurs ajoutées', (t) => {
    at(t, '2027-01-01T10:00:00+01:00');

    for (const name of ['Alex', 'Bruno', 'Chris']) {
      const result = call('get_cleaning_tasks', ctx(name));
      const added = [
        ...result.taches.map((r) => r.etat_echeance).filter(Boolean),
        ...(result.en_retard_du_cycle_precedent ?? [])
      ];

      for (const text of strings(added)) assert.ok(!text.includes(':'), text);
    }

    at(t, '2027-01-03T10:00:00+01:00');
    for (const item of call('get_task_counts', ctx('Alex')).counts) {
      assert.ok(!item.statut.includes(':'), item.statut);
    }
  });
});

describe('interrupteur allumé : get_task_counts', () => {
  beforeEach(() => setSwitch(db, 'cleaning.overdue', true));

  test('lundi 21/12 : le retard est compté à part, pour son seul responsable', (t) => {
    at(t, '2026-12-21T10:00:00+01:00');

    // 18 tâches : 3 faites, 3 ouvertes du cycle du 13/12 (dont Alex 1).
    for (const name of ['Alex', 'Bruno', 'Chris']) {
      assert.deepEqual(call('get_task_counts', ctx(name)).counts, [
        { statut: 'Terminée', nombre: 3 },
        { statut: 'À faire', nombre: 14 },
        { statut: 'En retard', nombre: 1 }
      ], name);
    }
  });

  test('rien en retard : même compte, dans le même ordre, qu\'interrupteur éteint', (t) => {
    at(t, '2026-12-15T10:00:00+01:00');

    const on = call('get_task_counts', ctx('Alex'));

    setSwitch(db, 'cleaning.overdue', false);
    assert.deepEqual(on, call('get_task_counts', ctx('Alex')));
    assert.equal(JSON.stringify(on), JSON.stringify(call('get_task_counts', ctx('Alex'))));
  });

  test('le retard des autres reste compté « à faire » : rien ne le révèle', (t) => {
    at(t, '2026-12-21T10:00:00+01:00');
    // Bruno finit son aspirateur : il n'a plus rien en retard, alors qu'Alex
    // et Chris ont encore chacun une tâche en retard.
    db.exec(`UPDATE tm_tasks SET status = 'completed', completed_at = '2026-12-20T10:00:00+01:00',
      completed_by = 'Bruno' WHERE id = 'cleaning:2026-12-13:vacuum_deep'`);

    assert.deepEqual(call('get_task_counts', ctx('Bruno')).counts, [
      { statut: 'Terminée', nombre: 4 },
      { statut: 'À faire', nombre: 14 }
    ]);
    // Alex voit la sienne, pas celle de Chris.
    assert.deepEqual(call('get_task_counts', ctx('Alex')).counts, [
      { statut: 'Terminée', nombre: 4 },
      { statut: 'À faire', nombre: 13 },
      { statut: 'En retard', nombre: 1 }
    ]);
  });

  test('dimanche 03/01 : les tâches du 13/12 closes ne sont plus « à faire »', (t) => {
    at(t, '2027-01-03T10:00:00+01:00');

    // 18 tâches : 3 faites ; cycle du 13/12 clos, 3 ouvertes (une par membre) ;
    // cycle du 27/12 en retard (2 par membre, 4 « à faire » d'autrui) ; 6 du 10/01.
    const expected = [
      { statut: 'Terminée', nombre: 3 },
      { statut: 'À faire', nombre: 4 + 6 },
      { statut: 'En retard', nombre: 2 },
      { statut: 'Non faite, cycle clos', nombre: 1 }
    ];

    // Chacun voit sa tâche close, jamais celle d'un autre : elle n'est comptée nulle part.
    for (const name of ['Alex', 'Bruno', 'Chris']) {
      assert.deepEqual(call('get_task_counts', ctx(name)).counts, expected, name);
    }
  });

  test('dans le groupe : ni « en retard » ni tâche close', (t) => {
    at(t, '2027-01-03T10:00:00+01:00');

    const counts = call('get_task_counts', ctx('Alex', { isGroup: true })).counts;

    // 18 tâches moins 3 faites et moins 3 closes.
    assert.deepEqual(counts, [
      { statut: 'Terminée', nombre: 3 },
      { statut: 'À faire', nombre: 12 }
    ]);
  });

  test('tâches annulées jamais comptées', (t) => {
    addTask('2026-12-06', '2026-12-12', 'kitchen', 'Alex', 'cancelled');
    at(t, '2026-12-21T10:00:00+01:00');

    const total = call('get_task_counts', ctx('Alex')).counts.reduce((n, c) => n + c.nombre, 0);

    assert.equal(total, 18);
  });
});

describe('sécurité', () => {
  beforeEach(() => setSwitch(db, 'cleaning.overdue', true));

  test('aucune écriture, résultats identiques à deux appels', (t) => {
    const before = dump();

    for (const iso of ['2026-12-15T10:00:00+01:00', '2026-12-21T10:00:00+01:00',
      '2027-01-01T10:00:00+01:00', '2027-01-03T10:00:00+01:00']) {
      at(t, iso);

      for (const name of ['Alex', 'Bruno', 'Chris']) {
        for (const tool of ['get_cleaning_tasks', 'get_task_counts']) {
          const first = JSON.stringify(call(tool, ctx(name)));

          assert.equal(JSON.stringify(call(tool, ctx(name))), first);
        }
      }
    }

    assert.equal(dump(), before);
  });

  test('échéance exceptionnelle illisible : retombe sur le résultat d\'avant', (t) => {
    db.exec("UPDATE tg_cycle_overrides SET deadline_day = '2027-02-01'");
    at(t, '2027-01-03T10:00:00+01:00');

    const text = JSON.stringify(call('get_cleaning_tasks', ctx('Alex')));

    assert.ok(!text.includes('etat_echeance'));
    assert.ok(!text.includes('en_retard_du_cycle_precedent'));
    assert.deepEqual(call('get_task_counts', ctx('Alex')).counts, [
      { statut: 'Terminée', nombre: 3 },
      { statut: 'À faire', nombre: 15 }
    ]);
  });

  test('base sans colonne completed_at : retombe sur le résultat d\'avant', (t) => {
    const small = new DatabaseSync(':memory:');

    small.exec(`CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT NOT NULL,
      assigned_to TEXT, due_at TEXT, status TEXT NOT NULL, cleaning INTEGER NOT NULL)`);
    small.exec(OB_SCHEMA);
    addOperation(small);
    setSwitch(small, 'cleaning.overdue', true);
    small.prepare(`INSERT INTO tm_tasks VALUES ('cleaning:2026-12-13:kitchen', 'kitchen',
      'Bruno', '2026-12-19T12:00:00+01:00', 'pending', 1)`).run();
    at(t, '2026-12-21T10:00:00+01:00');

    const counts = executeHouseholdTool(small, 'get_task_counts', {}, ctx('Bruno')).counts;

    assert.deepEqual(counts, [{ statut: 'À faire', nombre: 1 }]);
    small.close();
  });

  test('l\'interrupteur est relu à chaque appel', (t) => {
    at(t, '2027-01-01T10:00:00+01:00');
    assert.ok(JSON.stringify(call('get_cleaning_tasks', ctx('Alex'))).includes('etat_echeance'));
    setSwitch(db, 'cleaning.overdue', false);
    assert.ok(!JSON.stringify(call('get_cleaning_tasks', ctx('Alex'))).includes('etat_echeance'));
  });
});
