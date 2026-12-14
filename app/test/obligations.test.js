// Lecture des obligations côté agent (étape E2) : parité avec
// engine/obligation_rules.py (fixture partagée), lecture en base,
// interrupteurs, lecture seule.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  ConfigError,
  calendarHolder,
  calendarScheduled,
  enabledTurnObligations,
  handbookSwitchOn,
  loadBaselines,
  loadEvents,
  loadObligationConfig,
  loadOverrides,
  loadSwitches,
  loadVoidIds,
  nextHolder,
  obligationNames,
  obligationTablesPresent,
  retardAlerts,
  retardCounts,
  retardOf,
  stateOn,
  statesNow,
  turnState,
  validateConfig
} from '../src/obligations.js';
import {
  CASES,
  OBLIGATIONS_FILE,
  OB_SCHEMA,
  addDone,
  addNeed,
  addOperation,
  makeObligationsDb,
  obSnapshot,
  setSwitch
} from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const config = loadObligationConfig(OBLIGATIONS_FILE);

const ON = { HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true' };

describe('configuration', () => {
  test('config/obligations.json est valide et identique à la fixture Python', () => {
    assert.deepEqual(config.order, CASES.config.order);
    assert.deepEqual(config.obligations.shutters.anchor, CASES.config.shutters_anchor);
    assert.equal(config.retard.threshold, CASES.config.retard_threshold);
    assert.deepEqual(config.retard.alert_obligations, CASES.config.retard_alert_obligations);
    assert.deepEqual(obligationNames(config),
      ['shutters', 'bins', 'dishwasher', 'vacuum_regular', 'laundry']);
    assert.deepEqual(obligationNames(config, 'turns'),
      ['bins', 'dishwasher', 'vacuum_regular', 'laundry']);
  });

  test('configuration invalide : refusée, message en français', () => {
    const bad = (mutate) => {
      const copy = structuredClone(config);
      mutate(copy);
      return () => validateConfig(copy);
    };

    assert.throws(bad((c) => { c.order = ['Alex']; }), ConfigError);
    assert.throws(bad((c) => { c.order = ['Alex', 'Alex']; }), ConfigError);
    assert.throws(bad((c) => { c.obligations.shutters.anchor.day = '2026-02-30'; }), ConfigError);
    assert.throws(bad((c) => { c.obligations.shutters.anchor.member = 'Inconnu'; }), ConfigError);
    assert.throws(bad((c) => { c.obligations.bins.kind = 'autre'; }), ConfigError);
    assert.throws(bad((c) => { c.obligations.Bad = { kind: 'turns', label: 'x' }; }), ConfigError);
    assert.throws(bad((c) => { c.retard.threshold = 0; }), ConfigError);
    assert.throws(bad((c) => { c.retard.alert_obligations = ['shutters']; }), ConfigError);
    assert.throws(bad((c) => { c.send_windows.window.start = '21:00'; }), /start < end/);
    assert.throws(() => validateConfig(null), /objet/);
    assert.throws(() => loadObligationConfig(join(here, 'absent.json')), /introuvable/);
    assert.throws(() => loadObligationConfig(join(here, 'obligations.test.js')), /illisible/);
  });
});

describe('parité avec engine/obligation_rules.py', () => {
  test('volets : titulaire de chaque jour de la fixture (dont heure d\'été et d\'hiver)', () => {
    assert.equal(CASES.calendar.length, 130);
    for (const { day, holder } of CASES.calendar) {
      assert.equal(calendarHolder(config, 'shutters', day).holder, holder, day);
    }
    const days = CASES.calendar.map((c) => c.day);
    assert.ok(days.includes('2027-03-28') && days.includes('2027-10-31'));
  });

  test('jours de la décision d\'Alex', () => {
    const expected = {
      '2026-11-30': 'Alex', '2026-12-07': 'Bruno', '2026-12-08': 'Chris',
      '2026-12-09': 'Alex', '2026-12-13': 'Bruno', '2026-12-14': 'Chris'
    };
    for (const [day, holder] of Object.entries(expected)) {
      assert.equal(calendarScheduled(config, 'shutters', day), holder, day);
    }
  });

  test('volets : remplacements actifs et révoqués, sans décalage de la suite', () => {
    for (const { overrides, day, expected } of CASES.calendar_overrides) {
      assert.deepEqual(calendarHolder(config, 'shutters', day, overrides), expected, day);
    }
    const twice = [
      { obligation: 'shutters', day: '2026-12-15', member: 'Chris', revoked_at: null },
      { obligation: 'shutters', day: '2026-12-15', member: 'Bruno', revoked_at: null }
    ];
    assert.throws(() => calendarHolder(config, 'shutters', '2026-12-15', twice), /Plusieurs/);
    assert.throws(() => calendarHolder(config, 'shutters', '2026-12-15', [
      { obligation: 'shutters', day: '2026-12-15', member: 'Inconnu', revoked_at: null }
    ]), /Membre inconnu/);
  });

  test('tours : 44 scénarios (égalités, annulations, remises à zéro, retards)', () => {
    assert.equal(CASES.turns.length, 44);
    for (const scenario of CASES.turns) {
      const state = turnState(
        config, scenario.obligation, scenario.events, scenario.voided_ids,
        scenario.baseline_after_id, scenario.on_day
      );
      assert.deepEqual(state, scenario.expected, scenario.name);
      assert.deepEqual(
        retardAlerts(config, state).map(([member, retard]) => ({ member, retard })),
        scenario.alerts, scenario.name
      );
    }
  });

  test('prochain, retard et erreurs', () => {
    const order = ['Alex', 'Bruno', 'Chris'];
    assert.equal(nextHolder(order, { Alex: 1, Bruno: 1, Chris: 1 }, 'Chris'), 'Alex');
    assert.equal(nextHolder(order, { Alex: 2, Bruno: 1, Chris: 1 }, 'Alex'), 'Bruno');
    assert.equal(nextHolder(order, { Alex: 0, Bruno: 0, Chris: 0 }, null), 'Alex');
    assert.deepEqual(retardOf({ Alex: 5, Bruno: 2, Chris: 4 }), { Alex: 0, Bruno: 3, Chris: 1 });
    assert.throws(() => turnState(config, 'shutters', []), /pas une obligation au tour par tour/);
    assert.throws(() => calendarHolder(config, 'bins', '2026-12-14'), /pas une obligation calendaire/);
    assert.throws(() => calendarHolder(config, 'shutters', '14/12/2026'), /Jour invalide/);
    assert.throws(() => turnState(config, 'bins', [
      { id: 1, obligation: 'bins', action: 'done', day: '2026-12-01', performed_by: 'Inconnu' }
    ]), /Membre inconnu/);
  });
});

describe('lecture en base', () => {
  test('après l\'amorçage du 09/12 : volets Chris, poubelles Bruno, lave-vaisselle Alex, aspirateur Alex, textiles Bruno au 14/12', () => {
    const db = makeObligationsDb();
    const states = statesNow(db, config, '2026-12-14');

    assert.equal(states.shutters.holder, 'Chris');
    assert.equal(states.bins.prochain, 'Bruno');
    assert.equal(states.dishwasher.prochain, 'Alex');
    assert.equal(states.vacuum_regular.prochain, 'Alex');
    assert.equal(states.laundry.prochain, 'Bruno');
    assert.deepEqual(states.bins.faits, { Alex: 2, Bruno: 1, Chris: 1 });
    assert.deepEqual(states.dishwasher.faits, { Alex: 2, Bruno: 2, Chris: 2 });
    assert.equal(states.bins.dernier, 'Alex');
    assert.equal(states.bins.dernier_jour, '2026-12-08');
    assert.equal(states.dishwasher.dernier, 'Chris');
    assert.equal(states.shutters.dernier_passage, null);
    db.close();
  });

  test('les signalements « need » ne comptent pas, ni les passages datés après le jour', () => {
    const db = makeObligationsDb();
    addNeed(db, 'bins', '2026-12-09', 'Chris');
    addDone(db, 'bins', 'Bruno', '2026-12-20');

    let states = statesNow(db, config, '2026-12-14');
    assert.equal(states.bins.prochain, 'Bruno');
    assert.equal(states.bins.faits.Bruno, 1);

    states = statesNow(db, config, '2026-12-21');
    assert.equal(states.bins.faits.Bruno, 2);
    assert.equal(states.bins.dernier, 'Bruno');
    db.close();
  });

  test('annulations, remise à zéro et remplacement lus en base', () => {
    const db = makeObligationsDb();
    const id = addDone(db, 'bins', 'Bruno', '2026-12-10');

    assert.equal(statesNow(db, config, '2026-12-14').bins.prochain, 'Chris');

    db.prepare(`INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at)
      VALUES (?, 'Bruno', 'declarant', 'x')`).run(id);
    assert.deepEqual(loadVoidIds(db), [id]);
    assert.equal(statesNow(db, config, '2026-12-14').bins.prochain, 'Bruno');

    const last = db.prepare('SELECT max(id) AS id FROM ob_events').get().id;
    db.prepare(`INSERT INTO ob_baselines (obligation, after_event_id, operation_key, created_at)
      VALUES ('bins', ?, 'op-test', 'x')`).run(last);
    assert.equal(loadBaselines(db).length, 1);
    const reset = statesNow(db, config, '2026-12-14').bins;
    assert.deepEqual(reset.faits, { Alex: 0, Bruno: 0, Chris: 0 });
    // Dernier passage non annulé : Alex le 08/12, donc Bruno ensuite.
    assert.equal(reset.prochain, 'Bruno');

    db.prepare(`INSERT INTO ob_calendar_overrides
      (obligation, day, member, origin, created_at) VALUES ('shutters', '2026-12-15', 'Chris', 'admin', 'x')`).run();
    db.prepare(`INSERT INTO ob_calendar_overrides
      (obligation, day, member, origin, created_at, revoked_at)
      VALUES ('shutters', '2026-12-16', 'Alex', 'admin', 'x', 'y')`).run();
    assert.equal(loadOverrides(db).length, 2);
    assert.equal(statesNow(db, config, '2026-12-15').shutters.holder, 'Chris');
    assert.equal(statesNow(db, config, '2026-12-15').shutters.replaced, true);
    assert.equal(statesNow(db, config, '2026-12-16').shutters.holder, 'Bruno');
    assert.equal(loadEvents(db).length, 11);
    db.close();
  });

  test('stateOn : retard au seuil pour une obligation à alerte', () => {
    const events = [1, 2, 3].map((i) => ({
      id: i, obligation: 'dishwasher', action: 'done', day: `2026-12-0${i}`, performed_by: 'Alex'
    }));
    const state = stateOn(config, '2026-12-10', events).dishwasher;
    assert.deepEqual(state.alertes_retard, [
      { membre: 'Bruno', retard: 3 }, { membre: 'Chris', retard: 3 }
    ]);
    assert.deepEqual(stateOn(config, '2026-12-10', events).laundry.alertes_retard, []);
  });

  test('tables absentes : aucune lecture, tout est éteint', () => {
    const db = new DatabaseSync(':memory:');
    assert.equal(obligationTablesPresent(db), false);
    assert.deepEqual(loadSwitches(db), {});
    assert.deepEqual(enabledTurnObligations(db, ON, OBLIGATIONS_FILE), []);
    assert.equal(handbookSwitchOn(db, ON), false);
    db.close();
  });
});

describe('interrupteurs : variable d\'environnement ET base, éteints par défaut', () => {
  test('absence de ligne = éteint ; variable fausse = éteint même si la base est allumée', () => {
    const db = makeObligationsDb();

    assert.deepEqual(enabledTurnObligations(db, ON, OBLIGATIONS_FILE), []);
    assert.equal(handbookSwitchOn(db, ON), false);

    setSwitch(db, 'bins.tools', true);
    setSwitch(db, 'handbook.read', true);

    assert.deepEqual(enabledTurnObligations(db, ON, OBLIGATIONS_FILE), ['bins']);
    assert.equal(handbookSwitchOn(db, ON), true);

    for (const env of [{}, { HOUSEKEEPER_OBLIGATIONS_ENABLED: 'false' },
      { HOUSEKEEPER_OBLIGATIONS_ENABLED: '1' }, { HOUSEKEEPER_OBLIGATIONS_ENABLED: 'TRUE' }]) {
      assert.deepEqual(enabledTurnObligations(db, env, OBLIGATIONS_FILE), [], JSON.stringify(env));
      assert.equal(handbookSwitchOn(db, env), false);
    }

    setSwitch(db, 'bins.tools', false);
    assert.deepEqual(enabledTurnObligations(db, ON, OBLIGATIONS_FILE), []);
    db.close();
  });

  test('seuls les interrupteurs .tools et handbook.read comptent', () => {
    const db = makeObligationsDb();
    setSwitch(db, 'bins.reminders', true);
    setSwitch(db, 'bins.retard', true);
    setSwitch(db, 'dishwasher.tools', true);
    setSwitch(db, 'inconnu.tools', true);
    assert.deepEqual(enabledTurnObligations(db, ON, OBLIGATIONS_FILE), ['dishwasher']);
    assert.equal(handbookSwitchOn(db, ON), false);
    db.close();
  });

  test('configuration illisible : fermé', () => {
    const db = makeObligationsDb();
    setSwitch(db, 'bins.tools', true);
    assert.deepEqual(enabledTurnObligations(db, ON, join(here, 'absent.json')), []);
    db.close();
  });

  test('le retard ne compte que pour les obligations à alerte ou si <obl>.retard est allumé', () => {
    assert.equal(retardCounts(config, {}, 'bins'), true);
    assert.equal(retardCounts(config, {}, 'dishwasher'), true);
    assert.equal(retardCounts(config, {}, 'laundry'), false);
    assert.equal(retardCounts(config, { 'laundry.retard': true }, 'laundry'), true);
    assert.equal(retardCounts(config, { 'laundry.retard': false }, 'laundry'), false);
  });
});

describe('lecture seule', () => {
  test('aucune instruction d\'écriture dans obligations.js ni handbook.js', () => {
    for (const file of ['obligations.js', 'handbook.js']) {
      const code = readFileSync(join(here, '..', 'src', file), 'utf8')
        .split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');

      assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE|PRAGMA)\b/, file);
      assert.doesNotMatch(code, /writeFile|appendFile|unlink|rename|rmSync|mkdir/, file);
      assert.doesNotMatch(code, /\.exec\(/, file);
    }
  });

  test('lire l\'état ne modifie aucune table', () => {
    const db = makeObligationsDb();
    setSwitch(db, 'bins.tools', true);
    const before = obSnapshot(db);

    statesNow(db, config, '2026-12-14');
    loadSwitches(db);
    enabledTurnObligations(db, ON, OBLIGATIONS_FILE);
    assert.equal(obSnapshot(db), before);
    db.close();
  });

  test('les tables et opérations de test sont celles de la fixture de schéma', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(OB_SCHEMA);
    addOperation(db);
    assert.equal(obligationTablesPresent(db), true);
    db.close();
  });
});
