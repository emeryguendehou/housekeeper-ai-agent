// Rafales : chaque déclaration garde la date d'envoi de son message, aucune n'est perdue
// parce que des messages ont été regroupés, et l'arrêt du processus attend les traitements en cours. Faux Gemini, faux
// envoi, base temporaire, aucun réseau.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import * as runtimeModule from '../src/agentRuntime.js';
import { REQUEST_TIMEOUT_MS } from '../src/noyau/gemini.js';
import { BRUNO, agent, dernierTexte, preparer, prive } from './agentBoucleHelpers.js';

let env;

beforeEach(async () => {
  env = await preparer({ catalogue: ['rafales', 'comptes_justes'], allumees: ['rafales'] });
});

afterEach(async () => {
  await env.fermer();
});

const seconde = (iso) => Math.floor(Date.parse(iso) / 1000);
const envoye = (id, texte, iso, jid) => ({ ...prive(id, texte, jid), messageTimestamp: seconde(iso) });
const envoyer = (runtime, id, texte, iso = '2026-12-29T09:50:00+01:00', jid) =>
  runtime.handleMessage(envoye(id, texte, iso, jid), texte);
const faits = (obligation) => env.lignes(`
  SELECT performed_by, day FROM ob_events WHERE obligation = ? AND action = 'done' AND source = 'private'
    AND id NOT IN (SELECT event_id FROM ob_event_voids) ORDER BY id`, obligation);
const terminee = (code) => env.lignes(
  'SELECT status, completed_at FROM tm_tasks WHERE id = ?', `cleaning:2026-12-27:${code}`)[0];
const declarer = (name, args) => ({ name, args });

describe('date d\'envoi', () => {
  test('messages de jours différents arrivés ensemble : pas regroupés, chacun daté de son envoi', async () => {
    const { runtime, calls, minuteries } = agent(env, [
      { calls: [declarer('declare_my_cleaning_task_done', { task_code: 'kitchen' })] }, { text: 'NO_REPLY' },
      { calls: [declarer('declare_my_cleaning_task_done', { task_code: 'toilets' })] }, { text: 'NO_REPLY' }
    ]);
    const a = [
      envoyer(runtime, 'IN1', "j'ai fait la cuisine", '2026-12-27T18:00:00+01:00'),
      envoyer(runtime, 'IN2', "j'ai fait les toilettes", '2026-12-28T19:00:00+01:00')
    ];

    minuteries.sonner();
    await Promise.all(a);

    assert.equal(calls.generate.length, 4);
    assert.ok(!dernierTexte(calls.generate[0]).includes('messages rapprochés'));
    assert.match(terminee('kitchen').completed_at, /^2026-12-27/);
    assert.match(terminee('toilets').completed_at, /^2026-12-28/);
  });

  test('groupés seulement à quelques dizaines de secondes d\'écart, jamais à cheval sur minuit', async () => {
    const { runtime, calls, minuteries } = agent(env, []);
    const lots = [
      ['2026-12-29T09:00:00+01:00', '2026-12-29T09:00:20+01:00'], // un appel
      ['2026-12-29T09:10:00+01:00', '2026-12-29T09:20:00+01:00'], // deux appels
      ['2026-12-28T23:59:50+01:00', '2026-12-29T00:00:10+01:00'] // deux appels
    ];
    const appels = [];

    for (const [i, [un, deux]] of lots.entries()) {
      const avant = calls.generate.length;
      const a = [envoyer(runtime, `A${i}`, 'un', un), envoyer(runtime, `B${i}`, 'deux', deux)];

      minuteries.sonner();
      await Promise.all(a);
      appels.push(calls.generate.length - avant);
    }

    assert.deepEqual(appels, [1, 2, 2]);
  });
});

describe('aucune déclaration perdue', () => {
  async function rafale(script, textes) {
    const essai = agent(env, [{ calls: script }, { text: 'NO_REPLY' }]);
    const a = textes.map((texte, i) => envoyer(essai.runtime, `IN${i + 1}`, texte));

    essai.minuteries.sonner();
    await Promise.all(a);
    assert.equal(essai.calls.generate[0] && dernierTexte(essai.calls.generate[0]).includes('messages rapprochés'), true);

    return essai;
  }

  test('« volets faits hier » puis « et aujourd\'hui aussi » : deux jours notés', async () => {
    await rafale([
      declarer('declare_turn_done', { obligation: 'shutters', day: '2026-12-28' }),
      declarer('declare_turn_done', { obligation: 'shutters' })
    ], ['volets faits hier', 'et aujourd\'hui aussi']);

    assert.deepEqual(faits('shutters').map((f) => f.day), ['2026-12-28', '2026-12-29']);
  });

  for (const justes of [false, true]) {
    test(`« Bruno a sorti les poubelles » puis « moi aussi » : deux passages (comptes_justes ${justes})`, async () => {
      if (justes) env.run("UPDATE sw_fonctions SET allumee = 1 WHERE nom = 'comptes_justes'");

      const { runtime, calls } = await rafale([
        declarer('declare_turn_done', { obligation: 'bins', performed_by_name: 'Bruno' }),
        declarer('declare_turn_done', { obligation: 'bins' })
      ], ['Bruno a sorti les poubelles', 'moi aussi']);

      assert.deepEqual(faits('bins').map((f) => f.performed_by), ['Bruno', 'Alex']);

      // WhatsApp redonne les deux messages : rien de plus.
      assert.equal(envoyer(runtime, 'IN1', 'Bruno a sorti les poubelles'), undefined);
      assert.equal(envoyer(runtime, 'IN2', 'moi aussi'), undefined);
      assert.equal(faits('bins').length, 2);
      assert.equal(calls.generate.length, 2);
    });
  }

  test('un seul message : comme avant, le second auteur est refusé sans comptes_justes', async () => {
    const essai = agent(env, [{ calls: [
      declarer('declare_turn_done', { obligation: 'bins', performed_by_name: 'Bruno' }),
      declarer('declare_turn_done', { obligation: 'bins' })
    ] }, { text: 'Noté.' }]);
    const a = envoyer(essai.runtime, 'IN1', 'Bruno et moi avons sorti les poubelles');

    essai.minuteries.sonner();
    await a;
    assert.deepEqual(faits('bins').map((f) => f.performed_by), ['Bruno']);
  });
});

describe('arrêt du processus', () => {
  test('le délai laisse finir un appel Gemini de 25 s', () => {
    assert.ok(runtimeModule.ARRET_ATTENTE_MS >= REQUEST_TIMEOUT_MS + 5000);
  });

  test('attend le traitement en cours et les messages en attente, sans nouvelle attente de rafale', async () => {
    let repondre;
    const lent = new Promise((resolve) => { repondre = resolve; });
    const { runtime, calls, minuteries } = agent(env, [() => lent, { text: 'Deux.' }, { text: 'Trois.' }]);

    envoyer(runtime, 'IN1', 'premier');
    minuteries.sonner();
    envoyer(runtime, 'IN2', 'second', '2026-12-29T09:50:00+01:00', BRUNO);

    let fini = false;
    const arret = runtime.viderRafales().then(() => { fini = true; });

    // Arrivé pendant l'arrêt : traité sans attendre 5 s.
    envoyer(runtime, 'IN3', 'troisième');
    assert.deepEqual(minuteries.delais(), []);

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(fini, false, 'un traitement est encore en cours');

    repondre({ text: 'Un.' });
    await arret;

    assert.equal(calls.sent.filter((e) => e.text).length, 3);
    assert.deepEqual(env.lignes("SELECT etat, COUNT(*) AS n FROM wa_entree GROUP BY etat"), [{ etat: 'traité', n: 3 }]);
  });
});
