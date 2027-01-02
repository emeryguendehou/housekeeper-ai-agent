// Déclaration « c'est fait » (sans question), témoin, cycle précédent,
// serpillière après aspirateur, échéance avancée, sections mensuelles.
// Schéma issu de comms_admin + cleaning_admin migrate (fixture partagée).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import {
  ANNOUNCE_MONTHLY,
  CLEANING_DE,
  HOLIDAY_LABEL_MAX,
  HOLIDAY_NOTE,
  MONTHLY_ITEM,
  MONTHLY_TEXT,
  holidayNote,
  monthlyAnnounce,
  monthlySections,
  monthlySentence,
  parisTimestamp,
  reminderDays
} from '../src/completionFlow.js';
import { systemPrompt } from '../src/agentRuntime.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const EXPECTED = JSON.parse(readFileSync(join(FIXTURES, 'notification_texts_expected.json'), 'utf8'));

const TARGET = {
  bathroom: 'Alex', toilets: 'Alex',
  kitchen: 'Bruno', vacuum_deep: 'Bruno',
  common: 'Chris', mop: 'Chris'
};
const JID = { Alex: '33600000001@s.whatsapp.net', Bruno: '33600000002@s.whatsapp.net', Chris: '33600000003@s.whatsapp.net' };

let db;
let counter = 0;

function addCycle(sunday, saturday, status = 'pending') {
  for (const [code, name] of Object.entries(TARGET)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
      created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'x', 'x')`)
      .run(`cleaning:${sunday}:${code}`, code, name, `${saturday}T12:00:00+01:00`, status);
  }
}

function ctx(name, extra = {}) {
  counter += 1;
  return {
    memberName: name, ownerJid: JID[name] ?? null, messageKey: `msg-${counter}`,
    isGroup: false, writeEnabled: true, ...extra
  };
}

function call(name, args, context) {
  return executeHouseholdTool(db, name, args, context);
}

function task(id) {
  return db.prepare('SELECT * FROM tm_tasks WHERE id = ?').get(id);
}

function events() {
  return db.prepare('SELECT event_key, task_id, action, actor FROM tm_events ORDER BY id').all()
    .map((row) => ({ ...row }));
}

function at(t, iso) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
    (1, 'Alex', '${JID.Alex}', 1), (2, 'Bruno', '${JID.Bruno}', 1),
    (3, 'Chris', '${JID.Chris}', 1)`);
  initializeHouseholdTools(db);
  addCycle('2026-12-06', '2026-12-12', 'cancelled');
  addCycle('2026-12-13', '2026-12-19');
});

afterEach(() => db.close());

describe('déclaration « c\'est fait »', () => {
  test('sa propre tâche : close tout de suite, événement journalisé, sans question', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    const result = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    assert.equal(result.done, true);
    assert.equal(result.cycle, 'en_cours');
    const row = task('cleaning:2026-12-13:kitchen');
    assert.equal(row.status, 'completed');
    assert.equal(row.completed_by, 'Bruno');
    assert.equal(row.completed_at, '2026-12-14T19:30:00+01:00');
    assert.deepEqual(events(), [{
      event_key: 'declare:cleaning:2026-12-13:kitchen',
      task_id: 'cleaning:2026-12-13:kitchen', action: 'completed', actor: 'Bruno'
    }]);
    assert.ok(!JSON.stringify(result).includes('question'));
  });

  test('même message rejoué : même résultat ; nouveau message : déjà faite', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    const context = ctx('Bruno');
    const first = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, context);
    const replay = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, { ...context });
    assert.deepEqual(replay, first);
    const later = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    assert.equal(later.done, false);
    assert.equal(later.refusal, 'already_done');
    assert.equal(later.fait_par, 'Bruno');
    assert.equal(events().length, 1);
  });

  test('tâche d\'un autre : refus, responsable indiqué, rien ne change', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    const result = call('declare_my_cleaning_task_done', { task_code: 'bathroom' }, ctx('Bruno'));
    assert.equal(result.refusal, 'not_assigned');
    assert.deepEqual(result.responsables, ['Alex']);
    assert.equal(task('cleaning:2026-12-13:bathroom').status, 'pending');
    assert.deepEqual(events(), []);
  });

  test('groupe, écritures coupées, membre inconnu, paramètres libres : refus', (t) => {
    at(t, '2026-12-14T19:30:00+01:00');
    assert.match(call('declare_my_cleaning_task_done', { task_code: 'kitchen' },
      ctx('Bruno', { isGroup: true })).error, /privée/);
    assert.match(call('declare_my_cleaning_task_done', { task_code: 'kitchen' },
      ctx('Bruno', { writeEnabled: false })).error, /désactivées/);
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen' },
      ctx(null)).refusal, 'not_member');
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'kitchen', member: 'Alex' },
      ctx('Bruno')).error, 'Paramètres invalides.');
    assert.equal(call('declare_my_cleaning_task_done', { task_code: 'volets' },
      ctx('Bruno')).error, 'Paramètres invalides.');
    assert.equal(task('cleaning:2026-12-13:kitchen').status, 'pending');
  });

  test('cycle précédent accepté entre deux grands ménages', (t) => {
    at(t, '2026-12-22T12:00:00+01:00');
    const result = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    assert.equal(result.done, true);
    assert.equal(result.cycle, 'precedent');
  });

  test('tâche ouverte dans les deux cycles : choix demandé puis respecté', (t) => {
    addCycle('2026-12-27', '2027-01-02');
    at(t, '2026-12-28T12:00:00+01:00');
    const ask = call('declare_my_cleaning_task_done', { task_code: 'kitchen' }, ctx('Bruno'));
    assert.equal(ask.refusal, 'cycle_choice_needed');
    assert.deepEqual(ask.cycles_possibles, ['en_cours', 'precedent']);
    const done = call('declare_my_cleaning_task_done', { task_code: 'kitchen', cycle: 'precedent' },
      ctx('Bruno'));
    assert.equal(done.done, true);
    assert.equal(task('cleaning:2026-12-13:kitchen').status, 'completed');
    assert.equal(task('cleaning:2026-12-27:kitchen').status, 'pending');
  });

  test('serpillière refusée tant que l\'aspirateur du même cycle n\'est pas fait', (t) => {
    at(t, '2026-12-15T18:00:00+01:00');
    const refused = call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris'));
    assert.equal(refused.refusal, 'mop_before_vacuum');
    // Le refus nomme la personne de l'aspirateur et propose de noter les deux.
    assert.equal(refused.aspirateur_attribue_a, 'Bruno');
    assert.ok(refused.message.includes('à Bruno') && refused.message.includes('je note les deux'), refused.message);
    assert.ok(!refused.message.includes(':'));
    assert.equal(task('cleaning:2026-12-13:mop').status, 'pending');
    call('declare_my_cleaning_task_done', { task_code: 'vacuum_deep' }, ctx('Bruno'));
    const done = call('declare_my_cleaning_task_done', { task_code: 'mop' }, ctx('Chris'));
    assert.equal(done.done, true);
  });
});

describe('témoin', () => {
  test('un autre membre atteste : tâche du responsable close, qui atteste quoi journalisé', (t) => {
    at(t, '2026-12-16T20:00:00+01:00');
    const context = ctx('Alex');
    const result = call('attest_cleaning_task_done',
      { task_code: 'kitchen', responsible_name: 'bruno' }, context);
    assert.equal(result.done, true);
    assert.equal(result.responsable, 'Bruno');
    assert.equal(result.temoin, 'Alex');
    const row = task('cleaning:2026-12-13:kitchen');
    assert.equal(row.completed_by, 'Bruno');
    assert.deepEqual(events(), [{
      event_key: 'attest:cleaning:2026-12-13:kitchen',
      task_id: 'cleaning:2026-12-13:kitchen', action: 'completed', actor: 'Alex'
    }]);
    const attest = db.prepare('SELECT * FROM hk_task_attestations').all();
    assert.equal(attest.length, 1);
    assert.equal(attest[0].witness, 'Alex');
    assert.equal(attest[0].responsible, 'Bruno');
    assert.equal(attest[0].cycle_sunday, '2026-12-13');
    assert.equal(attest[0].source_message_key, context.messageKey);
  });

  test('refus : soi-même, inconnu, mauvais responsable, serpillière avant aspirateur', (t) => {
    at(t, '2026-12-16T20:00:00+01:00');
    assert.equal(call('attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno' },
      ctx('Bruno')).refusal, 'self_attestation');
    assert.equal(call('attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Paul' },
      ctx('Alex')).refusal, 'unknown_responsible');
    const wrong = call('attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Chris' },
      ctx('Alex'));
    assert.equal(wrong.refusal, 'not_assigned');
    assert.deepEqual(wrong.responsables, ['Bruno']);
    assert.equal(call('attest_cleaning_task_done', { task_code: 'mop', responsible_name: 'Chris' },
      ctx('Alex')).refusal, 'mop_before_vacuum');
    assert.deepEqual(events(), []);
  });

  test('table des attestations absente : indisponible, rien ne change', (t) => {
    at(t, '2026-12-16T20:00:00+01:00');
    db.exec('DROP TABLE hk_task_attestations');
    const result = call('attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno' },
      ctx('Alex'));
    assert.equal(result.refusal, 'attestation_unavailable');
    assert.equal(task('cleaning:2026-12-13:kitchen').status, 'pending');
  });
});

describe('échéance avancée et sections mensuelles', () => {
  test('get_cleaning_tasks : jeudi 31 décembre et note des fêtes', (t) => {
    addCycle('2026-12-27', '2027-01-02');
    db.exec(`INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
      VALUES ('k', 'override', '{}', 'r', 't', 'x')`);
    db.exec(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
      VALUES ('2026-12-27', '2026-12-31', 'holiday', 'k', 'x')`);
    at(t, '2026-12-28T12:00:00+01:00');
    const result = call('get_cleaning_tasks', {}, ctx('Bruno'));
    assert.equal(result.cycle.date_limite, 'jeudi 31 décembre 2026');
    assert.match(result.cycle.fetes, /pas de ménage/);
    assert.ok(!JSON.stringify(result).includes('janvier'));
  });

  test('note des fêtes identique au gabarit Python (parité)', () => {
    assert.equal(HOLIDAY_NOTE, EXPECTED.holiday_note_generic);
    assert.equal(holidayNote(null), EXPECTED.holiday_note_generic);
    assert.equal(holidayNote(EXPECTED.holiday_note_named.label), EXPECTED.holiday_note_named.note);
    assert.equal(HOLIDAY_LABEL_MAX, EXPECTED.holiday_label_max);
    assert.equal(EXPECTED.holiday_note_named.note,
      'Pas de ménage pendant les fêtes de Noël et du Nouvel An, tout doit être fini avant.');
  });

  test('get_cleaning_tasks : fêtes nommées si un libellé est enregistré, sinon texte générique', (t) => {
    addCycle('2026-12-27', '2027-01-02');
    db.exec(`INSERT INTO tg_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
      VALUES ('k', 'override', '{}', 'r', 't', 'x'), ('l', 'override', '{}', 'r', 't', 'x')`);
    db.exec(`INSERT INTO tg_cycle_overrides (cycle_sunday, deadline_day, kind, operation_key, created_at)
      VALUES ('2026-12-27', '2026-12-31', 'holiday', 'k', 'x')`);
    at(t, '2026-12-28T12:00:00+01:00');
    assert.equal(call('get_cleaning_tasks', {}, ctx('Bruno')).cycle.fetes, EXPECTED.holiday_note_generic);

    db.prepare(`INSERT INTO tg_cycle_labels (cycle_sunday, holiday_label, operation_key, created_at)
      VALUES ('2026-12-27', ?, 'l', 'x')`).run(EXPECTED.holiday_note_named.label);
    const named = call('get_cleaning_tasks', {}, ctx('Bruno'));
    assert.equal(named.cycle.fetes, EXPECTED.holiday_note_named.note);
    assert.equal(named.cycle.date_limite, 'jeudi 31 décembre 2026');
    assert.ok(!named.cycle.fetes.includes(':'));

    // Cycle sans échéance de fête : pas de note, même avec la table.
    at(t, '2026-12-14T12:00:00+01:00');
    assert.equal(call('get_cleaning_tasks', {}, ctx('Bruno')).cycle.fetes, undefined);

    // Table absente : texte générique.
    db.exec('DROP TABLE tg_cycle_labels');
    at(t, '2026-12-28T12:00:00+01:00');
    assert.equal(call('get_cleaning_tasks', {}, ctx('Bruno')).cycle.fetes, EXPECTED.holiday_note_generic);
  });

  test('sections mensuelles identiques au moteur, premier grand ménage du mois seulement', (t) => {
    for (const [code, subjects] of Object.entries(EXPECTED.monthly_sections)) {
      assert.deepEqual(monthlySections(code).map((s) => s.sujet), subjects, code);
    }
    addCycle('2027-01-10', '2027-01-16');
    addCycle('2027-01-24', '2027-01-30');
    at(t, '2027-01-11T12:00:00+01:00');
    let result = call('get_cleaning_tasks', {}, ctx('Chris'));
    const common = result.taches.find((x) => x.responsable === 'Chris' && x.categorie === 'grosse tâche');
    assert.deepEqual(common.en_plus_ce_mois.map((s) => s.sujet), EXPECTED.monthly_sections.common);
    assert.ok(common.en_plus_ce_mois[0].a_faire.length > 0);
    assert.equal(result.taches.find((x) => x.responsable === 'Alex' && x.categorie === 'grosse tâche')
      .en_plus_ce_mois, undefined);
    at(t, '2027-01-25T12:00:00+01:00');
    result = call('get_cleaning_tasks', {}, ctx('Chris'));
    assert.ok(result.taches.every((x) => x.en_plus_ce_mois === undefined));
  });

  test('E2b : phrases des tâches mensuelles identiques au moteur (parité Python)', () => {
    assert.equal(MONTHLY_TEXT, EXPECTED.monthly_templates.private);
    assert.equal(MONTHLY_ITEM, EXPECTED.monthly_templates.item);
    assert.equal(ANNOUNCE_MONTHLY, EXPECTED.monthly_templates.announce);

    const labels = JSON.parse(readFileSync(join(FIXTURES, 'cleaning_labels.json'), 'utf8'));
    for (const [code, entry] of Object.entries(labels)) {
      assert.equal(CLEANING_DE[code], entry.de, code);
    }

    const subjects = (code) => monthlySections(code).map((s) => s.sujet);
    assert.equal(monthlySentence({ common: subjects('common') }),
      EXPECTED.monthly_sentence_one_task);
    assert.equal(monthlySentence({ common: subjects('common'), kitchen: subjects('kitchen') }),
      EXPECTED.monthly_sentence_two_tasks);
    assert.equal(monthlyAnnounce({ kitchen: ['fenêtre et volet'] }), EXPECTED.monthly_announce_with);
    assert.equal(monthlyAnnounce({ bathroom: [] }), EXPECTED.monthly_announce_without);
    assert.equal(monthlySentence({ bathroom: [] }), null);
    assert.equal(monthlySentence({}), null);

    for (const text of [MONTHLY_TEXT, ANNOUNCE_MONTHLY, EXPECTED.monthly_sentence_two_tasks]) {
      assert.ok(!text.includes(':'));
    }
  });

  test('E2b : « mes tâches » reprend la phrase des tâches mensuelles', (t) => {
    addCycle('2027-01-10', '2027-01-16');
    addCycle('2027-01-24', '2027-01-30');
    at(t, '2027-01-11T12:00:00+01:00');

    // Chris a le salon : sa phrase cite ses tâches mensuelles.
    let result = call('get_cleaning_tasks', {}, ctx('Chris'));
    assert.equal(result.cycle.taches_mensuelles, EXPECTED.monthly_sentence_one_task);

    // Alex n'a aucune tâche mensuelle : phrase générale de l'annonce.
    result = call('get_cleaning_tasks', {}, ctx('Alex'));
    assert.equal(result.cycle.taches_mensuelles, EXPECTED.monthly_announce_with);

    // Les sections détaillées restent inchangées.
    result = call('get_cleaning_tasks', {}, ctx('Chris'));
    const common = result.taches.find((x) => x.responsable === 'Chris' && x.categorie === 'grosse tâche');
    assert.deepEqual(common.en_plus_ce_mois.map((s) => s.sujet), EXPECTED.monthly_sections.common);

    // Cycles sans tâche mensuelle (24/01) et avant 2027 (13/12) : aucune phrase.
    at(t, '2027-01-25T12:00:00+01:00');
    assert.equal(call('get_cleaning_tasks', {}, ctx('Chris')).cycle.taches_mensuelles, undefined);
    at(t, '2026-12-14T12:00:00+01:00');
    assert.equal(call('get_cleaning_tasks', {}, ctx('Chris')).cycle.taches_mensuelles, undefined);
  });

  test('jours de rappel et horodatage Paris identiques au moteur', () => {
    assert.deepEqual(reminderDays('2026-12-27', '2026-12-31'), ['2026-12-28', '2026-12-30', '2026-12-31']);
    assert.deepEqual(reminderDays('2026-12-13', '2026-12-19'),
      ['2026-12-14', '2026-12-16', '2026-12-18', '2026-12-19']);
    assert.equal(parisTimestamp(new Date('2026-12-14T18:30:05Z')), '2026-12-14T19:30:05+01:00');
    assert.equal(parisTimestamp(new Date('2027-07-01T08:00:00Z')), '2027-07-01T10:00:00+02:00');
  });

  test('prompt : déclaration sans question de vérification', () => {
    const prompt = systemPrompt(false);
    assert.match(prompt, /declare_my_cleaning_task_done/);
    assert.match(prompt, /attest_cleaning_task_done/);
    assert.match(prompt, /Ne pose jamais de question de vérification/);
  });
});
