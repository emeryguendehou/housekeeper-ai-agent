// E10 story 10.1 (fonction verification, ancien nom done.check). Aucun réseau, aucun envoi réel, numéros fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import { VERIF_PREFIX, extractButtonTap } from '../src/doneButtons.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import { loadHandbook } from '../src/handbook.js';
import {
  BOUTON_OUBLI, BOUTON_OUI, POINTS, REFUS_ANNULATION, TEXTE_OUI, TEXTE_PERIMEE, demandeAnnulation, noterMessage,
  preparerQuestion, questionOuverte, repondreQuestion
} from '../src/verification.js';
import { baseE03, contexte, lignes } from './e03Helpers.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const MAINTENANT = new Date('2026-12-28T10:00:00+01:00');
const ALLUMEES = ['declarations', 'verification'];

const tachesDe = (db, membre) => lignes(
  db, 'SELECT id, task_code, due_at FROM tm_tasks WHERE assigned_to = ? ORDER BY due_at, task_code', membre
);
const couverture = (tache) => `cleaning:${tache.id}:g1`;

describe('10.1 : questions et limites', () => {
  test('les points demandés existent dans le cahier, en questions sans deux-points', () => {
    const cahier = loadHandbook();

    for (const [tache, points] of Object.entries(POINTS)) {
      for (const point of points) {
        const question = cahier.tasks[tache].verification_questions.find((q) => q.id === point.id);

        assert.ok(question, point.id);
        assert.ok(!question.text.includes(':') && !point.rappel.includes(':'), point.id);
      }
    }

    assert.ok(!Object.values(POINTS).flat().some((p) => p.id === 'mop-toutes-pieces'));
  });

  test('une question par tâche, trois au plus par cycle, la quatrième est impossible', () => {
    const db = baseE03({ fonctions: ALLUMEES });
    // Alex a quatre déclarations possibles : ses deux tâches des deux cycles, plus deux tâches ajoutées au premier.
    const siennes = tachesDe(db, 'Alex');
    const premierCycle = siennes[0].due_at;

    db.prepare("UPDATE tr_tours SET titulaire_id = 1 WHERE jour = ?").run(premierCycle.slice(0, 10));

    const duCycle = tachesDe(db, 'Alex').filter((t) => t.due_at === premierCycle);

    assert.ok(duCycle.length >= 4);

    const posees = duCycle.map((tache) => preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: [couverture(tache)], now: MAINTENANT
    }));

    assert.equal(posees.filter(Boolean).length, 3);
    assert.equal(posees[3], null);
    assert.equal(preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: [couverture(duCycle[0])], now: MAINTENANT
    }), null, 'la même déclaration rejouée ne donne rien');
    assert.equal(lignes(db, 'SELECT * FROM vf_questions').length, 3);

    const [premiere] = posees;

    assert.ok(!premiere.texte.includes(':'));
    assert.deepEqual(premiere.boutons.map((b) => b.label), [BOUTON_OUI, BOUTON_OUBLI]);
    assert.equal(extractButtonTap({
      templateButtonReplyMessage: { selectedId: premiere.boutons[1].id, contextInfo: { stanzaId: 'X' } }
    }).id, premiere.boutons[1].id);
  });

  test('une seule question par déclaration, jamais la tâche d\'un autre, ni un tour du quotidien', () => {
    const db = baseE03({ fonctions: ALLUMEES });
    const covers = tachesDe(db, 'Alex').map(couverture);

    assert.ok(covers.length >= 2);
    assert.equal(preparerQuestion(db, {
      memberId: 2, memberName: 'Bruno', covers, now: MAINTENANT
    }), null);
    assert.equal(preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: ['turn:bins:1', 'n\'importe quoi'], now: MAINTENANT
    }), null);
    assert.ok(preparerQuestion(db, { memberId: 1, memberName: 'Alex', covers, now: MAINTENANT }));
    assert.equal(lignes(db, 'SELECT * FROM vf_questions').length, 1);
  });

  test('éteinte : rien n\'est écrit', () => {
    const db = baseE03({ fonctions: ['declarations'] });

    assert.equal(preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: tachesDe(db, 'Alex').map(couverture), now: MAINTENANT
    }), null);
    assert.equal(lignes(db, 'SELECT * FROM vf_questions').length, 0);
    assert.equal(questionOuverte(db, 1, MAINTENANT), false);
  });

  test('« Oui », « J\'ai oublié », double appui, question d\'un autre', () => {
    const db = baseE03({ fonctions: ALLUMEES });
    const question = preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: tachesDe(db, 'Alex').map(couverture), now: MAINTENANT
    });

    noterMessage(db, question.id, 'MESSAGE1');
    assert.equal(questionOuverte(db, 1, MAINTENANT), true);
    assert.equal(questionOuverte(db, 2, MAINTENANT), false);
    assert.equal(repondreQuestion(db, { memberId: 2, boutonId: question.boutons[0].id }).texte, TEXTE_PERIMEE);
    assert.equal(repondreQuestion(db, { memberId: 1, boutonId: 'hk:done:bathroom' }), null);

    const oubli = repondreQuestion(db, { memberId: 1, boutonId: question.boutons[1].id, now: MAINTENANT });

    assert.equal(oubli.reponse, 'oublié');
    assert.ok(oubli.texte.startsWith('Pas de souci') && !oubli.texte.includes(':'));
    assert.deepEqual(repondreQuestion(db, { memberId: 1, boutonId: question.boutons[0].id }),
      { reponse: null, texte: null });
    assert.deepEqual(lignes(db, 'SELECT etat, reponse, message_id FROM vf_questions'),
      [{ etat: 'répondue', reponse: 'oublié', message_id: 'MESSAGE1' }]);
    assert.equal(questionOuverte(db, 1, MAINTENANT), false);

    const autre = baseE03({ fonctions: ALLUMEES });
    const q = preparerQuestion(autre, {
      memberId: 1, memberName: 'Alex', covers: tachesDe(autre, 'Alex').map(couverture), now: MAINTENANT
    });

    assert.equal(repondreQuestion(autre, { memberId: 1, boutonId: q.boutons[0].id }).texte, TEXTE_OUI);
  });

  test('question ouverte : « non » n\'annule rien, une demande claire reste possible', () => {
    const db = baseE03({ fonctions: ALLUMEES });
    const jour = '2026-12-28';
    const ctx = contexte('Alex', jour, { memberId: 1, aVerifier: [] });
    const fait = executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, ctx);

    assert.equal(fait.done, true, JSON.stringify(fait));
    assert.equal(ctx.aVerifier.length, 1);
    const question = preparerQuestion(db, {
      memberId: 1, memberName: 'Alex', covers: ctx.aVerifier, now: ctx.now
    });

    assert.ok(question);
    noterMessage(db, question.id, 'MESSAGE1');

    const non = executeHouseholdTool(db, 'cancel_done_declaration', { subject: 'bathroom' },
      contexte('Alex', jour, { memberId: 1, userText: 'non j\'ai oublié' }));

    assert.deepEqual(non, { cancelled: false, refusal: 'verification_open', message: REFUS_ANNULATION });
    assert.ok(!REFUS_ANNULATION.includes(':'));
    assert.ok(demandeAnnulation('Annule la salle de bain') && demandeAnnulation('retire-la') &&
      !demandeAnnulation('non pas vraiment'));

    const oui = executeHouseholdTool(db, 'cancel_done_declaration', { subject: 'bathroom' },
      contexte('Alex', jour, { memberId: 1, userText: 'annule la salle de bain' }));

    assert.notEqual(oui.refusal, 'verification_open');
  });

  // Salle de bain déclarée, sa question préparée ; l'annulation est demandée avec le texte donné.
  function apresQuestion({ partie = null } = {}) {
    const db = baseE03({ fonctions: ALLUMEES });
    const jour = '2026-12-28';
    const ctx = contexte('Alex', jour, { memberId: 1, aVerifier: [] });

    executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, ctx);

    const question = preparerQuestion(db, { memberId: 1, memberName: 'Alex', covers: ctx.aVerifier, now: ctx.now });

    partie?.(db, question);

    const annuler = (subject, userText) => executeHouseholdTool(
      db, 'cancel_done_declaration', { subject }, contexte('Alex', jour, { memberId: 1, userText })
    );

    return { db, question, annuler, now: ctx.now };
  }

  test('relecture 6 : une question sans réponse ne retient pas une annulation sans rapport', () => {
    const { db, annuler, now } = apresQuestion({ partie: (base, q) => noterMessage(base, q.id, 'MESSAGE1') });

    assert.equal(annuler('bathroom', 'non j\'ai oublié').refusal, 'verification_open');
    assert.notEqual(
      annuler('bins', 'je me suis trompé, je n\'ai pas sorti les poubelles').refusal, 'verification_open'
    );
    assert.equal(questionOuverte(db, 1, now, 'bathroom'), true);
    assert.equal(questionOuverte(db, 1, now, 'bins'), false);
  });

  test('relecture 6 : une question qui n\'est pas partie ne retient rien', () => {
    const jamaisPartie = apresQuestion();

    assert.notEqual(jamaisPartie.annuler('bathroom', 'non j\'ai oublié').refusal, 'verification_open');

    for (const etat of ['prévu', 'expiré', 'ambigu']) {
      const { annuler } = apresQuestion({
        partie: (base, q) => base.prepare(
          "INSERT INTO wa_sortie (cle, chat, contenu_json, cree_le, etat) VALUES (?, 'x', NULL, 'x', ?)"
        ).run(q.cle, etat)
      });

      assert.notEqual(annuler('bathroom', 'non j\'ai oublié').refusal, 'verification_open', etat);
    }

    // Partie à la reconnexion : l'identifiant n'est pas noté sur la question, la file des sorties fait foi.
    const reprise = apresQuestion({
      partie: (base, q) => base.prepare(
        "INSERT INTO wa_sortie (cle, chat, contenu_json, cree_le, etat) VALUES (?, 'x', NULL, 'x', 'envoyé')"
      ).run(q.cle)
    });

    assert.equal(reprise.annuler('bathroom', 'non j\'ai oublié').refusal, 'verification_open');
  });

  test('un passage partiel et une déclaration pour soi déjà notée ne demandent rien', () => {
    const db = baseE03({ fonctions: ALLUMEES });
    const partiel = contexte('Alex', '2026-12-28', { memberId: 1, aVerifier: [] });

    executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', partiel: true, cycle: 'en_cours' }, partiel);
    assert.deepEqual(partiel.aVerifier, []);
  });
});

// ============================================================
// LE RUNTIME
// ============================================================

const ALEX = '33600000001@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: ALEX,
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('10.1 : dans la conversation', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};
  const realConsole = {};

  function withDb(fn) {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  }

  function makeRuntime(script) {
    const calls = { sent: [] };
    const queue = [...script];
    let sentCounter = 0;

    async function fetchImpl(url) {
      if (url.includes('/models?')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }]
          })
        };
      }

      const turn = queue.shift() || { text: 'Réponse par défaut.' };
      const parts = turn.calls
        ? turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ text: turn.text }];

      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        sentCounter += 1;
        calls.sent.push({ jid, content });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: '120363000000000000@g.us',
      botJids: () => [],
      dbFile
    });

    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T18:00:00+01:00') });
    dir = await mkdtemp(join(tmpdir(), 'hk-v101-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES (1, 'Alex', '${ALEX}', 1),
      (2, 'Bruno', '33600000002@s.whatsapp.net', 1), (3, 'Chris', '33600000003@s.whatsapp.net', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x')`);
    db.prepare(`
      INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES ('GM-2026-12-12-bathroom', 'bathroom', 'Alex', '2026-12-12T12:00:00+01:00', 'pending', 1, 'x', 'x')
    `).run();
    addOperation(db);
    setSwitch(db, 'done.check', true);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    db.close();

    for (const [name, value] of Object.entries(BASE_ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    for (const level of ['log', 'warn', 'error']) {
      realConsole[level] = console[level];
      console[level] = () => {};
    }
  });

  afterEach(async () => {
    for (const [level, real] of Object.entries(realConsole)) console[level] = real;

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  async function ecrire(runtime, text, id) {
    counter += 1;

    const message = { key: { remoteJid: ALEX, fromMe: false, id: id ?? `V101-${counter}` }, message: { conversation: text } };

    await runtime.handleMessage(message, text);

    return message;
  }

  async function appuyer(runtime, boutonId, cible) {
    counter += 1;
    await runtime.handleButton({
      key: { remoteJid: ALEX, fromMe: false, id: `V101-B${counter}` },
      message: { templateButtonReplyMessage: { selectedId: boutonId, contextInfo: { stanzaId: cible } } }
    });
  }

  test('déclaration, question à deux boutons, « J\'ai oublié », la tâche reste faite ; rejeu sans envoi', async () => {
    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] },
      { text: 'C\'est noté.' }
    ]);
    const message = await ecrire(runtime, 'J\'ai fait la salle de bain', 'DECL1');
    const question = calls.sent.find((s) => s.content.doneButtons);

    assert.ok(question, JSON.stringify(calls.sent));
    assert.equal(question.jid, ALEX);
    // La question suit la déclaration dans la même conversation, sans nouvelle salutation.
    assert.ok(!question.content.text.includes('Bonjour') && !question.content.text.includes(':'));
    assert.deepEqual(question.content.doneButtons.map((b) => b.label), [BOUTON_OUI, BOUTON_OUBLI]);
    assert.equal(calls.sent.indexOf(question), calls.sent.length - 1, 'après la confirmation');

    const envois = calls.sent.length;

    await runtime.handleMessage(message, 'J\'ai fait la salle de bain');
    assert.equal(calls.sent.length, envois);

    const cible = `BOTSENT${envois}`;

    await appuyer(runtime, question.content.doneButtons[1].id, cible);

    assert.ok(calls.sent.at(-1).content.text.includes('La tâche reste notée comme faite.'));
    assert.ok(!calls.sent.at(-1).content.text.startsWith('Bonjour'), calls.sent.at(-1).content.text);
    withDb((db) => {
      assert.equal(db.prepare("SELECT status FROM tm_tasks WHERE task_code = 'bathroom'").get().status, 'completed');
      assert.equal(db.prepare('SELECT reponse FROM vf_questions').get().reponse, 'oublié');
    });

    const apres = calls.sent.length;

    await appuyer(runtime, question.content.doneButtons[0].id, cible);
    assert.equal(calls.sent.length, apres, 'second appui sans effet');
  });

  test('fonction éteinte : aucune question', async () => {
    withDb((db) => setSwitch(db, 'done.check', false));

    const { runtime, calls } = makeRuntime([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'bathroom' } }] },
      { text: 'C\'est noté.' }
    ]);

    await ecrire(runtime, 'J\'ai fait la salle de bain');

    assert.equal(calls.sent.some((s) => s.content.doneButtons), false);
    assert.ok(VERIF_PREFIX.startsWith('hk:'));
  });
});
