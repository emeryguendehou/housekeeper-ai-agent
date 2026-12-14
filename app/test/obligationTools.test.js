// Outils Gemini des obligations (étape E2) : get_household_turns et
// get_handbook_text. Lecture seule, interrupteurs éteints par défaut,
// identité fixée par le code, retard visible de son seul auteur, en privé.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  OBLIGATION_TOOL_NAMES,
  TOOL_DECLARATIONS,
  executeHouseholdTool,
  initializeHouseholdTools,
  obligationFeatures,
  obligationToolDeclarations
} from '../src/householdTools.js';
import {
  addDone,
  addNeed,
  makeObligationsDb,
  obSnapshot,
  setSwitch
} from './obligationsHelpers.js';

let db;
let counter = 0;
const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;

function ctx(name, extra = {}) {
  counter += 1;
  return {
    memberName: name, ownerJid: name ? `33600000${counter}@s.whatsapp.net` : null,
    messageKey: `msg-${counter}`, isGroup: false, writeEnabled: true, ...extra
  };
}

function call(name, args, context = ctx('Bruno')) {
  return executeHouseholdTool(db, name, args, context);
}

function at(t, iso) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

function allOn() {
  for (const name of ['shutters', 'bins', 'dishwasher', 'vacuum_regular', 'laundry']) {
    setSwitch(db, `${name}.tools`, true);
  }
  setSwitch(db, 'handbook.read', true);
}

beforeEach(() => {
  db = makeObligationsDb();
  initializeHouseholdTools(db);
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
});

afterEach(() => {
  db.close();

  if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;
});

describe('déclarations', () => {
  test('les huit outils existants sont inchangés, les deux nouveaux sont à part', () => {
    assert.deepEqual(TOOL_DECLARATIONS.map((t) => t.name), [
      'get_current_datetime', 'get_cleaning_tasks', 'get_task_counts',
      'get_my_reminder_preferences', 'set_my_reminder_preference',
      'declare_my_cleaning_task_done', 'attest_cleaning_task_done',
      'cancel_my_reminder_preference'
    ]);
    assert.deepEqual([...OBLIGATION_TOOL_NAMES], ['get_household_turns', 'get_handbook_text']);
  });

  test('éteints par défaut : aucune déclaration', () => {
    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });
    assert.deepEqual(obligationToolDeclarations(obligationFeatures(db)), []);
    assert.deepEqual(obligationToolDeclarations(null), []);
  });

  test('variable fausse : aucune déclaration, même avec tous les interrupteurs allumés', () => {
    allOn();
    for (const value of [undefined, 'false', '', '1']) {
      if (value === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
      else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = value;
      assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null }, String(value));
    }
  });

  test('interrupteurs allumés : déclarations limitées aux obligations allumées', () => {
    setSwitch(db, 'bins.tools', true);
    setSwitch(db, 'shutters.tools', true);
    let declarations = obligationToolDeclarations(obligationFeatures(db));

    // Étape E3 : <obligation>.tools allume aussi les outils d'écriture
    // (déclarer, signaler un besoin, annuler), limités aux obligations
    // allumées. Le signalement ne vaut que pour les poubelles et le
    // lave-vaisselle.
    assert.deepEqual(declarations.map((d) => d.name), [
      'get_household_turns', 'declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration'
    ]);
    assert.deepEqual(declarations[0].parameters.properties.obligation.enum, ['shutters', 'bins']);
    assert.equal(declarations[0].parameters.required, undefined);
    assert.ok(!declarations[0].description.includes(':'));
    assert.deepEqual(declarations[1].parameters.properties.obligation.enum, ['shutters', 'bins']);
    assert.deepEqual(declarations[2].parameters.properties.obligation.enum, ['bins']);
    assert.deepEqual(declarations[3].parameters.properties.subject.enum, ['shutters', 'bins']);

    setSwitch(db, 'handbook.read', true);
    declarations = obligationToolDeclarations(obligationFeatures(db));
    assert.deepEqual(declarations.map((d) => d.name), [
      'get_household_turns', 'get_handbook_text',
      'declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration'
    ]);

    const handbook = declarations[1];
    assert.deepEqual(handbook.parameters.required, ['topic']);
    assert.equal(handbook.parameters.properties.topic.enum.length, 60);
    assert.ok(handbook.parameters.properties.topic.enum.includes('gestes'));
    assert.ok(handbook.parameters.properties.topic.enum.includes('gestes.salle_de_bain_et_toilettes'));
    assert.ok(!handbook.description.includes(':'));
  });

  test('handbook.read seul : seulement l\'outil du cahier', () => {
    setSwitch(db, 'handbook.read', true);
    const features = obligationFeatures(db);

    assert.deepEqual(features.turns, []);
    assert.deepEqual(obligationToolDeclarations(features).map((d) => d.name), ['get_handbook_text']);
  });
});

describe('get_household_turns', () => {
  test('éteint : refus, aucune donnée', () => {
    const result = call('get_household_turns', {});

    assert.deepEqual(Object.keys(result), ['error']);
    assert.ok(!JSON.stringify(result).includes('Bruno'));
  });

  test('« c\'est qui les poubelles ? » : Bruno, dernier passage Alex le 08/12', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'bins.tools', true);

    const result = call('get_household_turns', { obligation: 'bins' }, ctx('Alex'));

    assert.equal(result.jour, 'lundi 14 décembre 2026');
    assert.equal(result.demandeur, 'Alex');
    assert.equal(result.obligations.length, 1);
    assert.deepEqual(result.obligations[0], {
      obligation: 'bins', nom: 'poubelles', type: 'tour_par_tour',
      prochain: 'Bruno', pour_le_demandeur: false,
      dernier_passage: { membre: 'Alex', jour: 'mardi 8 décembre 2026' },
      retard_du_demandeur: 0
    });

    // Bruno, lui, a un tour de moins qu'Alex.
    const bruno = call('get_household_turns', { obligation: 'bins' }, ctx('Bruno'));
    assert.equal(bruno.obligations[0].pour_le_demandeur, true);
    assert.equal(bruno.obligations[0].retard_du_demandeur, 1);
  });

  test('volets : titulaire du jour, remplacement signalé', (t) => {
    setSwitch(db, 'shutters.tools', true);
    at(t, '2026-12-14T08:00:00+01:00');

    let [shutters] = call('get_household_turns', { obligation: 'shutters' }, ctx('Chris')).obligations;
    assert.equal(shutters.type, 'calendaire');
    assert.equal(shutters.titulaire_du_jour, 'Chris');
    assert.equal(shutters.pour_le_demandeur, true);
    assert.equal(shutters.remplace, false);
    assert.equal(shutters.dernier_passage, null);
    assert.equal('retard_du_demandeur' in shutters, false);

    db.prepare(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin, created_at)
      VALUES ('shutters', '2026-12-14', 'Alex', 'admin', 'x')`).run();
    [shutters] = call('get_household_turns', {}, ctx('Bruno')).obligations;
    assert.equal(shutters.titulaire_du_jour, 'Alex');
    assert.equal(shutters.remplace, true);
    assert.equal(shutters.prevu_par_la_rotation, 'Chris');
  });

  test('sans paramètre : toutes les obligations allumées, pas les autres', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'bins.tools', true);
    setSwitch(db, 'dishwasher.tools', true);

    const result = call('get_household_turns', {});

    assert.deepEqual(result.obligations.map((o) => o.obligation), ['bins', 'dishwasher']);
    assert.deepEqual(result.obligations.map((o) => o.prochain), ['Bruno', 'Alex']);

    const refused = call('get_household_turns', { obligation: 'laundry' });
    assert.match(refused.error, /pas consultable/);
    assert.deepEqual(refused.obligations_consultables, ['bins', 'dishwasher']);
    assert.ok(!JSON.stringify(refused).includes('prochain'));
  });

  test('aspirateur et textiles : au tour par tour, premiers titulaires Alex puis Bruno, retard masqué tant que <obl>.retard est éteint', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'vacuum_regular.tools', true);
    setSwitch(db, 'laundry.tools', true);

    const [vacuum, laundry] = call('get_household_turns', {}, ctx('Alex')).obligations;

    assert.equal(vacuum.prochain, 'Alex');
    // Décision du 13/12 : le tour séparé des textiles commence par Bruno.
    assert.equal(laundry.prochain, 'Bruno');
    assert.equal(laundry.prochain_tour_separe, 'samedi 26 décembre 2026');
    // Base sans cycle de grand ménage : rien n'est inventé.
    assert.equal('pendant_le_grand_menage' in laundry, false);
    assert.equal(vacuum.dernier_passage, null);
    assert.equal('retard_du_demandeur' in vacuum, false);
    assert.equal('retard_du_demandeur' in laundry, false);

    setSwitch(db, 'laundry.retard', true);
    const [, again] = call('get_household_turns', {}, ctx('Alex')).obligations;
    assert.equal(again.retard_du_demandeur, 0);
  });

  test('textiles pendant le grand ménage : ceux de la salle de bain, puis le tour séparé', (t) => {
    db.exec(`CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT NOT NULL,
      assigned_to TEXT, due_at TEXT, status TEXT NOT NULL, cleaning INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO tm_tasks VALUES ('cleaning:2026-12-13:bathroom', 'bathroom',
      'Alex', '2026-12-19T12:00:00+01:00', 'pending', 1)`).run();
    setSwitch(db, 'laundry.tools', true);

    at(t, '2026-12-14T12:00:00+01:00');
    let [laundry] = call('get_household_turns', { obligation: 'laundry' }, ctx('Bruno')).obligations;
    assert.equal(laundry.prochain, 'Bruno');
    assert.equal(
      laundry.pendant_le_grand_menage,
      'Cette semaine les textiles font partie de la tâche salle de bain du grand ménage, ' +
        'attribuée à Alex, à faire d\'ici le samedi 19 décembre 2026.'
    );

    // Semaine suivante : plus de grand ménage, seul le tour séparé reste.
    at(t, '2026-12-21T12:00:00+01:00');
    [laundry] = call('get_household_turns', { obligation: 'laundry' }, ctx('Bruno')).obligations;
    assert.equal(laundry.prochain_tour_separe, 'samedi 26 décembre 2026');
    assert.equal('pendant_le_grand_menage' in laundry, false);
  });

  test('retard : seulement celui de l\'auteur, jamais celui des autres', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'dishwasher.tools', true);
    // Alex vide trois fois d'affilée : Bruno et Chris ont 3 tours de retard.
    for (const day of ['2026-12-10', '2026-12-11', '2026-12-12']) {
      addDone(db, 'dishwasher', 'Alex', day);
    }

    const bruno = call('get_household_turns', {}, ctx('Bruno'));
    const chris = call('get_household_turns', {}, ctx('Chris'));
    const alex = call('get_household_turns', {}, ctx('Alex'));

    assert.equal(bruno.obligations[0].retard_du_demandeur, 3);
    assert.equal(chris.obligations[0].retard_du_demandeur, 3);
    assert.equal(alex.obligations[0].retard_du_demandeur, 0);

    // Aucune table des retards ni des passages de chacun dans la réponse.
    for (const result of [bruno, chris, alex]) {
      const text = JSON.stringify(result);
      assert.ok(!text.includes('faits'));
      assert.ok(!text.includes('alertes'));
      assert.deepEqual(Object.keys(result.obligations[0]).filter((k) => k.includes('retard')),
        ['retard_du_demandeur']);
    }
  });

  test('retard jamais montré dans le groupe ni sans identité', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'bins.tools', true);

    const group = call('get_household_turns', {}, ctx('Chris', { isGroup: true, ownerJid: null }));
    const anonymous = call('get_household_turns', {}, ctx(null));

    for (const result of [group, anonymous]) {
      assert.equal(result.obligations[0].prochain, 'Bruno');
      assert.equal('retard_du_demandeur' in result.obligations[0], false);
    }
    assert.equal(anonymous.demandeur, null);
    assert.equal(anonymous.obligations[0].pour_le_demandeur, false);
  });

  test('l\'identité vient du contexte du code, jamais des paramètres', () => {
    setSwitch(db, 'bins.tools', true);

    for (const args of [
      { obligation: 'bins', member: 'Alex' }, { obligation: 'bins', demandeur: 'Alex' },
      { member: 'Alex' }, { obligation: 3 }, { obligation: ['bins'] }, null, 'bins', []
    ]) {
      assert.deepEqual(call('get_household_turns', args), { error: 'Paramètres invalides.' },
        JSON.stringify(args));
    }
    assert.match(call('get_household_turns', { obligation: 'inconnue' }).error, /pas consultable/);
  });

  test('interrupteur éteint en cours de route : l\'outil se ferme tout de suite', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    setSwitch(db, 'bins.tools', true);
    assert.equal(call('get_household_turns', {}).obligations[0].prochain, 'Bruno');

    setSwitch(db, 'bins.tools', false);
    assert.match(call('get_household_turns', {}).error, /indisponible/);

    setSwitch(db, 'bins.tools', true);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.match(call('get_household_turns', {}).error, /indisponible/);
  });

  test('un signalement « need » et les annulations sont pris en compte, rien n\'est écrit', (t) => {
    at(t, '2026-12-14T12:00:00+01:00');
    allOn();
    addNeed(db, 'bins', '2026-12-13', 'Chris');
    const id = addDone(db, 'bins', 'Bruno', '2026-12-13');
    const before = obSnapshot(db);
    const actions = db.prepare('SELECT count(*) AS n FROM hk_tool_actions').get().n;

    assert.equal(call('get_household_turns', { obligation: 'bins' }).obligations[0].prochain, 'Chris');

    db.prepare(`INSERT INTO ob_event_voids (event_id, voided_by, role, voided_at)
      VALUES (?, 'Bruno', 'declarant', 'x')`).run(id);
    const afterVoid = obSnapshot(db);
    assert.equal(call('get_household_turns', { obligation: 'bins' }).obligations[0].prochain, 'Bruno');

    assert.equal(obSnapshot(db), afterVoid);
    assert.notEqual(before, afterVoid);
    assert.equal(db.prepare('SELECT count(*) AS n FROM hk_tool_actions').get().n, actions);
  });

  test('tables d\'obligations absentes : fermé', () => {
    db.close();
    db = makeObligationsDb();
    db.exec('DROP TABLE ob_baselines');
    setSwitch(db, 'bins.tools', true);

    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });
    assert.match(call('get_household_turns', {}).error, /indisponible/);
  });
});

describe('get_handbook_text', () => {
  test('éteint : refus', () => {
    const result = call('get_handbook_text', { topic: 'gestes' });

    assert.deepEqual(Object.keys(result), ['error']);
  });

  test('allumé : citation construite, retenue pour la garde de sortie', () => {
    setSwitch(db, 'handbook.read', true);
    const context = ctx('Bruno');

    const result = call('get_handbook_text', { topic: 'gestes.salle_de_bain_et_toilettes' }, context);

    assert.equal(result.sujet, 'gestes.salle_de_bain_et_toilettes');
    assert.ok(result.citation.startsWith('Gestes du quotidien — Salle de bain et toilettes\n- '));
    assert.ok(!result.citation.includes(':'));
    assert.ok(!result.citation.includes('Ajout demandé'));
    assert.equal(context.handbookQuotes.length, 1);
    assert.equal(context.handbookQuotes[0].texte, result.citation);
    assert.deepEqual(context.handbookQuotes[0].consignes, result.consignes_a_recopier);

    // Même sujet redemandé dans le même tour : une seule citation retenue.
    call('get_handbook_text', { topic: 'gestes.salle_de_bain_et_toilettes' }, context);
    assert.equal(context.handbookQuotes.length, 1);
    call('get_handbook_text', { topic: 'gestes.espaces_communs' }, context);
    assert.equal(context.handbookQuotes.length, 2);
  });

  test('sujet trop long : sections proposées, aucune citation retenue', () => {
    setSwitch(db, 'handbook.read', true);
    const context = ctx('Bruno');
    const result = call('get_handbook_text', { topic: 'tache.kitchen' }, context);

    assert.equal(result.trop_long, true);
    assert.equal(result.sections.length, 15);
    assert.equal(context.handbookQuotes, undefined);
  });

  test('paramètres invalides, sujet hors liste, aucun autre champ', () => {
    setSwitch(db, 'handbook.read', true);

    for (const args of [{}, null, [], { topic: '' }, { topic: 3 }, { topic: 'gestes', x: 1 }]) {
      assert.deepEqual(call('get_handbook_text', args), { error: 'Paramètres invalides.' },
        JSON.stringify(args));
    }
    assert.deepEqual(call('get_handbook_text', { topic: 'secrets' }), { error: 'Sujet inconnu.' });
  });

  test('disponible aussi hors identité membre, sans rien écrire', () => {
    setSwitch(db, 'handbook.read', true);
    const before = obSnapshot(db);

    assert.ok(call('get_handbook_text', { topic: 'gestes' }, ctx(null)).citation);
    assert.equal(obSnapshot(db), before);
  });

  test('interrupteur éteint ou variable fausse : l\'outil se ferme', () => {
    setSwitch(db, 'handbook.read', true);
    assert.ok(call('get_handbook_text', { topic: 'gestes' }).citation);

    setSwitch(db, 'handbook.read', false);
    assert.match(call('get_handbook_text', { topic: 'gestes' }).error, /indisponible/);

    setSwitch(db, 'handbook.read', true);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';
    assert.match(call('get_handbook_text', { topic: 'gestes' }).error, /indisponible/);
  });
});

describe('outil inconnu', () => {
  test('toujours refusé', () => {
    assert.deepEqual(call('outil_inconnu', {}), { error: 'Outil non autorisé.' });
  });
});
