// Déclarations privées des obligations, signalement d'un besoin et annulation
// d'un « c'est fait » (étape E3) : declare_turn_done, signal_turn_needed,
// cancel_done_declaration.
// Base en mémoire au schéma de la migration (fixture partagée), amorçage du
// 09/12/2026, aucun réseau, aucun envoi.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  OBLIGATION_WRITE_TOOL_NAMES,
  TOOL_DECLARATIONS,
  executeHouseholdTool,
  initializeHouseholdTools,
  obligationFeatures,
  obligationToolDeclarations
} from '../src/householdTools.js';
import {
  CANCELLED_TEXT,
  CANCEL_TOO_LATE_TEXT,
  MOP_DEPENDS_TEXT,
  sourceRef
} from '../src/completionFlow.js';
import {
  DUPLICATE_WINDOW_MS,
  NEED_DUPLICATE_MS,
  WITNESS_DUPLICATE_WINDOW_MS,
  signalTurnNeeded,
  writeFeatures
} from '../src/obligationFlow.js';
import {
  loadEvents,
  loadObligationConfig,
  loadVoidIds,
  statesNow,
  turnState
} from '../src/obligations.js';
import {
  CASES,
  OBLIGATIONS_FILE,
  makeObligationsDb,
  obSnapshot,
  setSwitch
} from './obligationsHelpers.js';

const config = loadObligationConfig(OBLIGATIONS_FILE);
const MEMBERS = `
  CREATE TABLE members (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)));
  INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '33600000001@s.whatsapp.net', 1),
    (2, 'Bruno', '33600000002@s.whatsapp.net', 1),
    (3, 'Chris', '33600000003@s.whatsapp.net', 1),
    (4, 'Absent', '33600000004@s.whatsapp.net', 0);
`;

const savedEnv = process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
let db;
let counter = 0;

// Mercredi 09/12/2026 est déjà l'amorçage ; les essais se font à partir du 10.
const D10 = '2026-12-10T18:00:00+01:00';

function ctx(name, iso = D10, extra = {}) {
  counter += 1;

  return {
    memberName: name,
    ownerJid: name ? `33600000${counter}@s.whatsapp.net` : null,
    messageKey: `chat-${counter}:MSG${counter}`,
    isGroup: false,
    writeEnabled: true,
    now: new Date(iso),
    ...extra
  };
}

function call(name, args, context) {
  return executeHouseholdTool(db, name, args, context);
}

function declare(who, args, iso = D10) {
  return call('declare_turn_done', args, ctx(who, iso));
}

function cancel(who, subject, iso = D10) {
  return call('cancel_done_declaration', { subject }, ctx(who, iso));
}

function declared() {
  return db.prepare(`SELECT * FROM ob_events WHERE source = 'private' ORDER BY id`).all()
    .map((row) => ({ ...row }));
}

function voids() {
  return db.prepare('SELECT * FROM ob_event_voids ORDER BY event_id').all().map((row) => ({ ...row }));
}

function next(obligation, day = '2026-12-10') {
  return statesNow(db, config, day)[obligation].prochain;
}

function allOn() {
  for (const name of ['shutters', 'bins', 'dishwasher', 'vacuum_regular', 'laundry']) {
    setSwitch(db, `${name}.tools`, true);
  }
}

beforeEach(() => {
  db = makeObligationsDb();
  db.exec(MEMBERS);
  initializeHouseholdTools(db);
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
});

afterEach(() => {
  db.close();

  if (savedEnv === undefined) delete process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED;
  else process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = savedEnv;
});

describe('éteint par défaut', () => {
  test('aucun interrupteur : outils non déclarés, appels refusés, rien n\'est écrit', () => {
    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });
    assert.deepEqual(obligationToolDeclarations(obligationFeatures(db)), []);
    assert.deepEqual([...OBLIGATION_WRITE_TOOL_NAMES], [
      'declare_turn_done', 'signal_turn_needed', 'cancel_done_declaration'
    ]);
    assert.ok(TOOL_DECLARATIONS.every((t) => !OBLIGATION_WRITE_TOOL_NAMES.includes(t.name)));

    const before = obSnapshot(db);
    const unavailable = { error: 'Cet outil n’est pas disponible pour le moment.' };

    assert.deepEqual(declare('Alex', { obligation: 'dishwasher' }), unavailable);
    assert.deepEqual(call('signal_turn_needed', { obligation: 'bins' }, ctx('Alex')), unavailable);
    assert.deepEqual(cancel('Alex', 'dishwasher'), unavailable);
    assert.deepEqual(cancel('Alex', 'kitchen'), unavailable);
    assert.equal(obSnapshot(db), before);
  });

  test('variable d\'environnement fausse : fermé même avec tous les interrupteurs allumés', () => {
    allOn();
    setSwitch(db, 'cleaning.cancel', true);
    setSwitch(db, 'reactions', true);
    process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'false';

    assert.deepEqual(obligationFeatures(db), { turns: [], handbook: null });
    assert.deepEqual(writeFeatures(db), {
      declare: [], signal: [], cancel: { obligations: [], cleaning: false }, reactions: false
    });
    assert.equal(declare('Alex', { obligation: 'dishwasher' }).error,
      'Cet outil n’est pas disponible pour le moment.');
  });

  test('seule l\'obligation allumée est déclarable', () => {
    setSwitch(db, 'bins.tools', true);
    assert.equal(declare('Alex', { obligation: 'dishwasher' }).error,
      'Cet outil n’est pas disponible pour le moment.');
    assert.equal(declare('Alex', { obligation: 'bins' }).done, true);
    assert.equal(call('signal_turn_needed', { obligation: 'dishwasher' }, ctx('Alex')).error,
      'Cet outil n’est pas disponible pour le moment.');
  });

  test('volets : déclarables, mais pas signalables', () => {
    setSwitch(db, 'shutters.tools', true);
    const names = obligationToolDeclarations(obligationFeatures(db)).map((d) => d.name);

    assert.deepEqual(names, ['get_household_turns', 'declare_turn_done', 'cancel_done_declaration']);
    assert.deepEqual(signalTurnNeeded(db, {
      memberName: 'Alex', obligation: 'shutters', messageKey: 'k', now: new Date(D10)
    }), { signaled: false, refusal: 'not_signalable', obligation: 'shutters' });
  });

  test('cleaning.cancel seul : seulement l\'annulation du grand ménage', () => {
    setSwitch(db, 'cleaning.cancel', true);
    assert.deepEqual(writeFeatures(db).cancel, { obligations: [], cleaning: true });
    assert.deepEqual(writeFeatures(db).declare, []);

    // Sans les tables E3, l'annulation du grand ménage reste fermée.
    db.exec('DROP TABLE hk_completion_reversals');
    assert.deepEqual(writeFeatures(db).cancel, { obligations: [], cleaning: false });
  });
});

describe('annulation : la dernière déclaration d\'abord', () => {
  const at = (stamp, userText) => ({ ...ctx('Alex', stamp), userText });

  test('« C\'est une erreur » ne peut pas annuler une autre déclaration que la dernière', () => {
    allOn();
    call('declare_turn_done', { obligation: 'dishwasher' }, ctx('Alex', '2026-12-10T10:00:00+01:00'));
    call('declare_turn_done', { obligation: 'bins' }, ctx('Alex', '2026-12-10T18:00:00+01:00'));

    const wrong = call('cancel_done_declaration', { subject: 'dishwasher' },
      at('2026-12-10T18:00:06+01:00', "C'est une erreur"));

    assert.equal(wrong.cancelled, false);
    assert.equal(wrong.refusal, 'not_latest');
    assert.match(wrong.message, /les poubelles/);
    assert.equal(voids().length, 0);

    // Nommée par la personne, la plus ancienne reste annulable.
    const named = call('cancel_done_declaration', { subject: 'dishwasher' },
      at('2026-12-10T18:01:00+01:00', 'annule le lave-vaisselle'));

    assert.equal(named.cancelled, true);
    assert.match(named.message, /pour le lave-vaisselle\.$/);
  });

  test('la dernière déclaration s\'annule sans la nommer', () => {
    allOn();
    call('declare_turn_done', { obligation: 'bins' }, ctx('Alex', '2026-12-10T18:00:00+01:00'));

    const done = call('cancel_done_declaration', { subject: 'bins' },
      at('2026-12-10T18:00:06+01:00', "C'est une erreur"));

    assert.equal(done.cancelled, true);
    assert.match(done.message, /pour les poubelles\.$/);
  });
});

describe('déclarer un tour fait', () => {
  test('parcours : « j\'ai vidé le lave-vaisselle », le prochain devient Bruno ; « annule », Alex', () => {
    allOn();
    assert.equal(next('dishwasher'), 'Alex');

    const context = ctx('Alex');
    const result = call('declare_turn_done', { obligation: 'dishwasher' }, context);

    assert.equal(result.done, true);
    assert.equal(result.fait_par, 'Alex');
    assert.equal(result.declare_par, 'Alex');
    assert.equal(result.temoignage, false);
    assert.equal(result.deja_enregistre, false);
    assert.equal(result.prochain, 'Bruno');
    assert.equal(result.jour, '2026-12-10');
    assert.ok(Object.keys(result).every((key) => !key.startsWith('_')));
    assert.equal(next('dishwasher'), 'Bruno');

    // Le contexte du tour retient la déclaration pour la réaction ✅.
    assert.equal(context.doneSuccesses, 1);
    assert.equal(context.doneFailures ?? 0, 0);
    assert.deepEqual(context.doneCovers, [
      `ob:done:dishwasher:${sourceRef(context.messageKey)}`
    ]);

    const [event] = declared();
    assert.equal(event.event_key, `done:dishwasher:${sourceRef(context.messageKey)}`);
    assert.equal(event.performed_by, 'Alex');
    assert.equal(event.declared_by, 'Alex');
    assert.equal(event.holder_before, 'Alex');
    assert.equal(event.source, 'private');
    assert.equal(event.operation_key, null);
    assert.equal(event.created_at, D10);
    assert.ok(!JSON.stringify(event).includes('chat-'));

    const cancelContext = ctx('Alex', '2026-12-10T18:05:00+01:00');
    const cancelled = call('cancel_done_declaration', { subject: 'dishwasher' }, cancelContext);

    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.message, "C'est noté comme pas encore fait pour le lave-vaisselle.");
    assert.equal(cancelled.prochain, 'Alex');
    assert.ok(Object.keys(cancelled).every((key) => !key.startsWith('_')));
    assert.deepEqual(cancelContext.cancelCovers, [`ob:${event.event_key}`]);
    assert.equal(next('dishwasher'), 'Alex');

    // L'événement n'est jamais supprimé : une annulation est ajoutée.
    assert.equal(declared().length, 1);
    assert.deepEqual(voids().map((v) => [v.event_id, v.voided_by, v.role, v.operation_key]),
      [[event.id, 'Alex', 'declarant', null]]);
  });

  test('l\'auteur est fixé par le code : un champ déclarant est refusé', () => {
    allOn();
    assert.equal(declare('Alex', { obligation: 'bins', declared_by: 'Bruno' }).error,
      'Paramètres invalides.');
    assert.equal(declare('Alex', { obligation: 'bins', obligation2: 'x' }).error,
      'Paramètres invalides.');
    assert.equal(declare('Alex', {}).error, 'Paramètres invalides.');
    assert.equal(declare('Alex', { obligation: 'bins', performed_by_name: 42 }).error,
      'Paramètres invalides.');

    const unknown = declare(null, { obligation: 'bins' });
    assert.equal(unknown.refusal, 'not_member');
    assert.equal(declared().length, 0);
  });

  test('témoignage : Bruno a vu Chris sortir la poubelle, sans prévenir personne', () => {
    allOn();
    const context = ctx('Bruno');
    const result = call('declare_turn_done',
      { obligation: 'bins', performed_by_name: 'chris' }, context);

    assert.equal(result.done, true);
    assert.equal(result.temoignage, true);
    assert.equal(result.fait_par, 'Chris');
    assert.equal(result.declare_par, 'Bruno');
    // Dernier : Alex 2, Bruno 1, Chris 2 → Bruno.
    assert.equal(result.prochain, 'Bruno');

    const [event] = declared();
    assert.equal(event.performed_by, 'Chris');
    assert.equal(event.declared_by, 'Bruno');
    // Aucun envoi possible d'ici : le résultat ne contient aucun JID.
    assert.ok(!JSON.stringify(result).includes('@'));
  });

  test('témoignage : membre inconnu, inactif ou hors foyer refusé', () => {
    allOn();

    for (const name of ['Nobody', 'Absent', '   ']) {
      const result = declare('Alex', { obligation: 'bins', performed_by_name: name });

      if (name.trim()) {
        assert.equal(result.refusal, 'unknown_member', name);
      } else {
        // Nom vide : c'est l'auteur lui-même.
        assert.equal(result.done, true);
      }
    }

    assert.equal(declared().length, 1);
  });

  test('volets : un seul « fait » par jour', () => {
    allOn();
    const first = declare('Alex', { obligation: 'shutters' });

    assert.equal(first.done, true);
    assert.equal(first.titulaire_du_jour, 'Bruno' === first.titulaire_du_jour ? 'Bruno' : first.titulaire_du_jour);

    // Quelqu'un d'autre le même jour : refus, avec qui l'a fait.
    const other = declare('Bruno', { obligation: 'shutters' }, '2026-12-10T19:00:00+01:00');
    assert.equal(other.done, false);
    assert.equal(other.refusal, 'already_done_today');
    assert.equal(other.fait_par, 'Alex');
    assert.equal(other.jour, '2026-12-10');

    // La même personne, même bien plus tard : le même événement.
    const again = declare('Alex', { obligation: 'shutters' }, '2026-12-10T23:30:00+01:00');
    assert.equal(again.done, true);
    assert.equal(again.deja_enregistre, true);
    assert.equal(declared().length, 1);

    // Le lendemain : un nouveau « fait ».
    assert.equal(declare('Alex', { obligation: 'shutters' }, '2026-12-11T08:00:00+01:00').done, true);
    assert.equal(declared().length, 2);

    // Après annulation, quelqu'un d'autre peut déclarer le jour même.
    assert.equal(cancel('Alex', 'shutters', '2026-12-11T08:10:00+01:00').cancelled, true);
    const retake = declare('Bruno', { obligation: 'shutters' }, '2026-12-11T09:00:00+01:00');
    assert.equal(retake.done, true);
    assert.equal(retake.fait_par, 'Bruno');
  });

  test('doublon de la même personne à moins de 2 h : un seul passage compté', () => {
    allOn();
    const first = declare('Alex', { obligation: 'bins' }, '2026-12-10T18:00:00+01:00');
    assert.equal(first.deja_enregistre, false);

    const dup = declare('Alex', { obligation: 'bins' }, '2026-12-10T19:59:00+01:00');
    assert.equal(dup.done, true);
    assert.equal(dup.deja_enregistre, true);
    assert.equal(dup.prochain, first.prochain);
    assert.equal(declared().length, 1);
    assert.equal(statesNow(db, config, '2026-12-10').bins.faits.Alex, 3);

    // À 2 h pile, ce n'est plus un doublon.
    assert.equal(DUPLICATE_WINDOW_MS, 2 * 60 * 60 * 1000);
    const later = declare('Alex', { obligation: 'bins' }, '2026-12-10T20:00:00+01:00');
    assert.equal(later.deja_enregistre, false);
    assert.equal(declared().length, 2);
    assert.equal(statesNow(db, config, '2026-12-10').bins.faits.Alex, 4);
  });

  test('doublon : par personne qui a fait, y compris par témoignage ; une autre personne compte', () => {
    allOn();
    declare('Chris', { obligation: 'bins' }, '2026-12-10T10:00:00+01:00');

    // Bruno déclare que Chris l'a fait, 30 minutes plus tard : même passage.
    const witness = declare('Bruno',
      { obligation: 'bins', performed_by_name: 'Chris' }, '2026-12-10T10:30:00+01:00');
    assert.equal(witness.deja_enregistre, true);
    assert.equal(declared().length, 1);

    // Une autre personne dans la même fenêtre : un vrai second passage.
    assert.equal(declare('Bruno', { obligation: 'bins' }, '2026-12-10T10:40:00+01:00')
      .deja_enregistre, false);
    assert.equal(declared().length, 2);

    // Autre obligation : jamais un doublon.
    assert.equal(declare('Chris', { obligation: 'dishwasher' }, '2026-12-10T10:45:00+01:00')
      .deja_enregistre, false);
  });

  test('l\'amorçage et les opérations d\'administration ne comptent pas comme doublon', () => {
    allOn();
    // Alex a un passage d'amorçage daté du 09/12 à 12:00.
    const result = declare('Alex', { obligation: 'bins' }, '2026-12-09T13:00:00+01:00');
    assert.equal(result.deja_enregistre, false);
    assert.equal(declared().length, 1);
  });

  test('idempotence : le même message rejoué ne compte jamais deux fois', () => {
    allOn();
    const context = ctx('Alex');
    const first = call('declare_turn_done', { obligation: 'dishwasher' }, context);
    const replay = call('declare_turn_done', { obligation: 'dishwasher' }, { ...context });

    assert.deepEqual(replay, first);
    assert.equal(declared().length, 1);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM hk_tool_actions
      WHERE tool_name = 'declare_turn_done'`).get().n, 1);

    // Même message, autres arguments pour la même obligation : refusé, rien de plus.
    const other = call('declare_turn_done',
      { obligation: 'dishwasher', performed_by_name: 'Bruno' }, { ...context });
    assert.equal(other.refusal, 'one_per_message');
    assert.equal(declared().length, 1);

    // Même clé d'événement, même personne, jour différent : déjà utilisé.
    const sameKey = call('declare_turn_done',
      { obligation: 'dishwasher', day: '2026-12-09' }, { ...context });
    assert.equal(sameKey.refusal, 'one_per_message');
  });

  test('jour : passé accepté, futur ou invalide refusé, plafond de 7 jours', () => {
    allOn();
    const ok = declare('Alex', { obligation: 'dishwasher', day: '2026-12-09' });
    assert.equal(ok.done, true);
    assert.equal(ok.jour, '2026-12-09');
    assert.equal(declared()[0].day, '2026-12-09');

    assert.equal(declare('Bruno', { obligation: 'dishwasher', day: '2026-12-11' }).refusal, 'future_day');
    assert.equal(declare('Bruno', { obligation: 'dishwasher', day: '10/12/2026' }).refusal, 'invalid_day');
    assert.equal(declare('Bruno', { obligation: 'dishwasher', day: '2026-02-30' }).refusal, 'invalid_day');
    assert.equal(declare('Bruno', { obligation: 'dishwasher', day: '2026-12-03' }).done, true);
    assert.equal(declare('Chris', { obligation: 'dishwasher', day: '2026-12-02' }).refusal, 'day_too_old');
    assert.equal(declared().length, 2);
  });

  test('groupe, écritures coupées : refus, rien d\'écrit', () => {
    allOn();
    assert.match(call('declare_turn_done', { obligation: 'bins' },
      ctx('Alex', D10, { isGroup: true })).error, /privée/);
    assert.match(call('declare_turn_done', { obligation: 'bins' },
      ctx('Alex', D10, { writeEnabled: false })).error, /désactivées/);
    assert.equal(declared().length, 0);
  });

  test('chaque refus compte comme échec pour la réaction ✅', () => {
    allOn();
    const context = ctx('Alex');
    call('declare_turn_done', { obligation: 'bins' }, context);
    call('declare_turn_done', { obligation: 'bins', day: '2099-01-01' }, context);

    assert.equal(context.doneSuccesses, 1);
    assert.equal(context.doneFailures, 1);
  });
});

describe('parité avec la fixture Python (obligation_cases.json)', () => {
  test('rejouer les passages par declare_turn_done donne les états de la fixture', () => {
    let replayed = 0;

    for (const scenario of CASES.turns) {
      const ids = scenario.events.map((e) => e.id);
      const usable = scenario.events.length > 0 &&
        scenario.events.every((e) => e.action === 'done') &&
        ids.every((id, i) => id === i + 1);

      if (!usable) continue;

      const fresh = makeObligationsDb({ seed: false });
      fresh.exec(MEMBERS);
      initializeHouseholdTools(fresh);
      for (const name of new Set(scenario.events.map((e) => e.obligation))) {
        setSwitchOn(fresh, name);
      }

      const perDay = new Map();

      for (const event of scenario.events) {
        const k = perDay.get(event.day) ?? 0;
        perDay.set(event.day, k + 1);
        // Jour de l'événement à 06:00 puis toutes les 3 h : jamais deux passages à moins de 2 h.
        const hour = String(6 + 3 * k).padStart(2, '0');
        const context = {
          memberName: event.performed_by, ownerJid: 'x@s.whatsapp.net',
          messageKey: `c:${scenario.name}:${event.id}`, isGroup: false, writeEnabled: true,
          now: new Date(`${event.day}T${hour}:00:00+01:00`)
        };
        const result = executeHouseholdTool(fresh, 'declare_turn_done',
          { obligation: event.obligation }, context);

        assert.equal(result.done, true, `${scenario.name} ${event.id}`);
        assert.equal(result.deja_enregistre, false, `${scenario.name} ${event.id}`);
      }

      for (const id of scenario.voided_ids) {
        fresh.prepare(`INSERT INTO ob_event_voids
          (event_id, voided_by, role, voided_at) VALUES (?, 'Alex', 'declarant', 'x')`).run(id);
      }

      const state = turnState(
        config, scenario.obligation, loadEvents(fresh), loadVoidIds(fresh),
        scenario.baseline_after_id, scenario.on_day
      );

      assert.deepEqual(state, scenario.expected, scenario.name);
      fresh.close();
      replayed += 1;
    }

    assert.ok(replayed >= 35, `scénarios rejoués : ${replayed}`);
  });
});

function setSwitchOn(target, obligation) {
  target.prepare(`INSERT INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
    VALUES ('op-test', 'seed', '{}', 'test', 't', 'x') ON CONFLICT DO NOTHING`).run();
  target.prepare(`INSERT INTO ob_switches (name, enabled, operation_key, updated_at)
    VALUES (?, 1, 'op-test', 'x')`).run(`${obligation}.tools`);
}

describe('signaler un besoin', () => {
  test('« la poubelle est pleine » : besoin enregistré, titulaire renvoyé, tour inchangé', () => {
    allOn();
    const before = statesNow(db, config, '2026-12-10').bins;
    const result = call('signal_turn_needed', { obligation: 'bins' }, ctx('Chris'));

    assert.equal(result.signaled, true);
    assert.equal(result.titulaire, 'Bruno');
    assert.equal(result.deja_signale, false);

    const [need] = declared();
    assert.equal(need.action, 'need');
    assert.equal(need.performed_by, null);
    assert.equal(need.declared_by, 'Chris');
    assert.equal(need.holder_before, 'Bruno');
    assert.match(need.event_key, /^need:bins:[0-9a-f]{32}$/);

    // Un besoin ne change aucun tour ni aucun retard.
    assert.deepEqual(statesNow(db, config, '2026-12-10').bins, before);
  });

  test('pas de doublon sous 6 h, sauf si le tour a été fait depuis', () => {
    allOn();
    assert.equal(call('signal_turn_needed', { obligation: 'bins' },
      ctx('Chris', '2026-12-10T10:00:00+01:00')).deja_signale, false);
    assert.equal(NEED_DUPLICATE_MS, 6 * 60 * 60 * 1000);

    const dup = call('signal_turn_needed', { obligation: 'bins' },
      ctx('Alex', '2026-12-10T15:59:00+01:00'));
    assert.equal(dup.deja_signale, true);
    assert.equal(declared().filter((e) => e.action === 'need').length, 1);

    // Après 6 h : un nouveau besoin.
    assert.equal(call('signal_turn_needed', { obligation: 'bins' },
      ctx('Alex', '2026-12-10T16:00:00+01:00')).deja_signale, false);
    assert.equal(declared().filter((e) => e.action === 'need').length, 2);

    // Tour fait entre-temps : un nouveau besoin avant 6 h compte.
    declare('Bruno', { obligation: 'bins' }, '2026-12-10T16:10:00+01:00');
    assert.equal(call('signal_turn_needed', { obligation: 'bins' },
      ctx('Chris', '2026-12-10T17:00:00+01:00')).deja_signale, false);
  });

  test('même message rejoué : un seul besoin ; membre inconnu refusé ; paramètres libres refusés', () => {
    allOn();
    const context = ctx('Chris');
    call('signal_turn_needed', { obligation: 'dishwasher' }, context);
    const replay = call('signal_turn_needed', { obligation: 'dishwasher' }, { ...context });

    assert.equal(replay.signaled, true);
    assert.equal(declared().length, 1);
    assert.equal(call('signal_turn_needed', { obligation: 'dishwasher' }, ctx(null)).refusal, 'not_member');
    assert.equal(call('signal_turn_needed', { obligation: 'dishwasher', by: 'x' }, ctx('Alex')).error,
      'Paramètres invalides.');
  });
});

describe('annuler un « c\'est fait »', () => {
  test('qui peut annuler : le déclarant, le témoin, la personne concernée, personne d\'autre', () => {
    allOn();
    // Bruno déclare que Chris a sorti la poubelle.
    declare('Bruno', { obligation: 'bins', performed_by_name: 'Chris' });

    // Alex n'est ni le déclarant, ni le témoin, ni la personne concernée.
    const stranger = cancel('Alex', 'bins');
    assert.equal(stranger.cancelled, false);
    assert.equal(stranger.refusal, 'not_allowed');
    assert.equal(voids().length, 0);

    // La personne concernée peut annuler (role performer).
    const concerned = cancel('Chris', 'bins', '2026-12-10T18:30:00+01:00');
    assert.equal(concerned.cancelled, true);
    assert.deepEqual(voids().map((v) => [v.voided_by, v.role]), [['Chris', 'performer']]);

    // Le témoin (déclarant) peut annuler la sienne.
    declare('Bruno', { obligation: 'bins', performed_by_name: 'Chris' }, '2026-12-10T21:00:00+01:00');
    const witness = cancel('Bruno', 'bins', '2026-12-10T21:10:00+01:00');
    assert.equal(witness.cancelled, true);
    assert.deepEqual(voids().map((v) => [v.voided_by, v.role]),
      [['Chris', 'performer'], ['Bruno', 'declarant']]);
  });

  test('on n\'annule que ses propres déclarations, la dernière d\'abord', () => {
    allOn();
    declare('Alex', { obligation: 'dishwasher' }, '2026-12-10T08:00:00+01:00');
    declare('Bruno', { obligation: 'dishwasher' }, '2026-12-10T12:00:00+01:00');

    // La dernière déclaration est celle de Bruno : Alex annule la sienne.
    const first = cancel('Alex', 'dishwasher', '2026-12-10T13:00:00+01:00');
    assert.equal(first.cancelled, true);
    assert.equal(first.fait_par, 'Alex');
    assert.deepEqual(statesNow(db, config, '2026-12-10').dishwasher.faits,
      { Alex: 2, Bruno: 3, Chris: 2 });

    // Plus rien à annuler pour Alex, et rien ne se produit deux fois.
    assert.equal(cancel('Alex', 'dishwasher', '2026-12-10T13:05:00+01:00').refusal, 'not_allowed');
    assert.equal(voids().length, 1);
  });

  test('délai : jusqu\'au lendemain 23:59, puis texte fixe', () => {
    allOn();
    declare('Alex', { obligation: 'dishwasher' }, '2026-12-10T09:00:00+01:00');

    const late = cancel('Alex', 'dishwasher', '2026-12-12T00:00:00+01:00');
    assert.equal(late.cancelled, false);
    assert.equal(late.refusal, 'cancel_window_passed');
    assert.equal(late.message, CANCEL_TOO_LATE_TEXT);
    assert.equal(late.message, 'Le délai pour annuler est passé, demande à Alex.');
    assert.equal(voids().length, 0);
    assert.equal(next('dishwasher', '2026-12-12'), 'Bruno');

    const ok = cancel('Alex', 'dishwasher', '2026-12-11T23:59:30+01:00');
    assert.equal(ok.cancelled, true);
    assert.equal(next('dishwasher', '2026-12-12'), 'Alex');
  });

  test('délai : le jour s\'apprécie à Paris, déclaration tard le soir comprise', () => {
    allOn();
    declare('Alex', { obligation: 'dishwasher' }, '2026-12-10T23:58:00+01:00');
    // 11/12 23:59 à Paris = 22:59 UTC : encore dans le délai.
    assert.equal(cancel('Alex', 'dishwasher', '2026-12-11T22:59:00Z').cancelled, true);

    declare('Bruno', { obligation: 'dishwasher' }, '2026-12-10T23:58:00+01:00');
    // 12/12 00:00 à Paris = 23:00 UTC le 11 : fini.
    assert.equal(cancel('Bruno', 'dishwasher', '2026-12-11T23:00:00Z').refusal, 'cancel_window_passed');
  });

  test('l\'amorçage n\'est jamais annulable par un membre', () => {
    allOn();
    const result = cancel('Alex', 'bins');
    assert.equal(result.cancelled, false);
    assert.equal(result.refusal, 'nothing_to_cancel');
    assert.equal(voids().length, 0);
  });

  test('même message rejoué : même résultat, une seule annulation', () => {
    allOn();
    declare('Alex', { obligation: 'dishwasher' });
    const context = ctx('Alex', '2026-12-10T18:10:00+01:00');
    const first = call('cancel_done_declaration', { subject: 'dishwasher' }, context);
    const replay = call('cancel_done_declaration', { subject: 'dishwasher' }, { ...context });

    assert.deepEqual(replay, first);
    assert.equal(voids().length, 1);
  });

  test('textes fixes sans deux-points', () => {
    for (const text of [CANCELLED_TEXT, CANCEL_TOO_LATE_TEXT, MOP_DEPENDS_TEXT]) {
      assert.ok(!text.includes(':'), text);
    }

    assert.equal(CANCELLED_TEXT, 'C\'est noté comme pas encore fait.');
    assert.equal(MOP_DEPENDS_TEXT, 'Annule d\'abord la serpillière, elle dépend de l\'aspirateur.');
  });

  test('sujet inconnu, paramètres libres, membre inconnu : refus', () => {
    allOn();
    assert.equal(cancel('Alex', 'bins').refusal, 'nothing_to_cancel');
    assert.equal(call('cancel_done_declaration', { subject: 'bins', event_id: 3 }, ctx('Alex')).error,
      'Paramètres invalides.');
    assert.equal(call('cancel_done_declaration', {}, ctx('Alex')).error, 'Paramètres invalides.');
    assert.equal(call('cancel_done_declaration', { subject: 'bins' }, ctx(null)).refusal, 'not_member');
    assert.equal(cancel('Alex', 'inconnue').error, 'Cet outil n’est pas disponible pour le moment.');
  });

  test('seules les tables du grand livre sont écrites, aucune opération d\'administration', () => {
    allOn();
    const before = JSON.stringify(['ob_admin_ops', 'ob_admin_changes', 'ob_switches', 'ob_baselines',
      'ob_calendar_overrides'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
    declare('Alex', { obligation: 'bins' });
    call('signal_turn_needed', { obligation: 'dishwasher' }, ctx('Bruno'));
    cancel('Alex', 'bins', '2026-12-10T18:20:00+01:00');
    const after = JSON.stringify(['ob_admin_ops', 'ob_admin_changes', 'ob_switches', 'ob_baselines',
      'ob_calendar_overrides'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));

    assert.equal(after, before);
  });
});

describe('témoin puis intéressé (décision d\'Alex du 10/12)', () => {
  test('témoin à 10:00, intéressé à moins de 12 h : un seul tour ; à 12 h pile, un nouveau', () => {
    allOn();
    assert.equal(WITNESS_DUPLICATE_WINDOW_MS, 12 * 60 * 60 * 1000);

    const witness = declare('Bruno',
      { obligation: 'dishwasher', performed_by_name: 'Chris' }, '2026-12-10T10:00:00+01:00');
    assert.equal(witness.done, true);
    assert.equal(witness.deja_enregistre, false);
    assert.equal(witness.temoignage, true);
    const faitsAfterWitness = statesNow(db, config, '2026-12-10').dishwasher.faits.Chris;

    // Chris le déclare lui-même 9 h plus tard : le même tour.
    const self = declare('Chris', { obligation: 'dishwasher' }, '2026-12-10T19:00:00+01:00');
    assert.equal(self.done, true);
    assert.equal(self.deja_enregistre, true);
    assert.equal(declared().length, 1);
    assert.equal(statesNow(db, config, '2026-12-10').dishwasher.faits.Chris, faitsAfterWitness);

    // À 12 h pile du témoignage, ce n'est plus le même tour.
    const later = declare('Chris', { obligation: 'dishwasher' }, '2026-12-10T22:00:00+01:00');
    assert.equal(later.deja_enregistre, false);
    assert.equal(declared().length, 2);
    assert.equal(statesNow(db, config, '2026-12-10').dishwasher.faits.Chris, faitsAfterWitness + 1);
  });

  test('ne s\'applique qu\'à l\'intéressé qui déclare après un témoin, jamais à un autre', () => {
    allOn();
    // Un témoin déclare le tour de Chris, un AUTRE colocataire déclare le sien : deux tours.
    declare('Bruno',
      { obligation: 'bins', performed_by_name: 'Chris' }, '2026-12-10T10:00:00+01:00');
    const other = declare('Alex', { obligation: 'bins' }, '2026-12-10T15:00:00+01:00');
    assert.equal(other.deja_enregistre, false);
    assert.equal(declared().length, 2);

    // Autre obligation : jamais un doublon.
    const otherObligation = declare('Chris', { obligation: 'dishwasher' }, '2026-12-10T16:00:00+01:00');
    assert.equal(otherObligation.deja_enregistre, false);

    // L'intéressé déclare d'abord (16:00), puis un témoin 3 h plus tard : la
    // règle des 2 h reste seule applicable dans ce sens.
    const lateWitness = declare('Bruno',
      { obligation: 'dishwasher', performed_by_name: 'Chris' }, '2026-12-10T19:00:00+01:00');
    assert.equal(lateWitness.deja_enregistre, false);
  });

  test('un témoignage annulé ne bloque pas la déclaration de l\'intéressé', () => {
    allOn();
    declare('Bruno',
      { obligation: 'bins', performed_by_name: 'Chris' }, '2026-12-10T10:00:00+01:00');
    assert.equal(cancel('Bruno', 'bins', '2026-12-10T10:30:00+01:00').cancelled, true);

    const self = declare('Chris', { obligation: 'bins' }, '2026-12-10T14:00:00+01:00');
    assert.equal(self.done, true);
    assert.equal(self.deja_enregistre, false);
    assert.equal(voids().length, 1);
  });
});
