// Rafales (fonction rafales) : plusieurs messages rapprochés, une seule réponse, aucune déclaration perdue.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GROUP, NOW, BRUNO, agent, dernierTexte, groupe, preparer, prive
} from './agentBoucleHelpers.js';

let env;

beforeEach(async () => {
  env = await preparer({ catalogue: ['rafales'], allumees: ['rafales'] });
});

afterEach(async () => {
  await env.fermer();
});

const envoyer = (runtime, id, texte, jid) => runtime.handleMessage(prive(id, texte, jid), texte);
const textes = (calls) => calls.sent.filter((e) => e.text).map((e) => e.text);
const coches = (calls) => calls.sent.filter((e) => e.react);
const etats = () => env.lignes("SELECT etat, COUNT(*) AS n FROM wa_entree GROUP BY etat");
const statut = (code) => env.lignes('SELECT status FROM tm_tasks WHERE id = ?', `cleaning:2026-12-27:${code}`)[0].status;

describe('rafales', () => {
  test('huit messages courts : un seul appel, une seule réponse, chaque message gardé', async () => {
    const { runtime, calls, minuteries } = agent(env, [{ text: 'Une seule réponse.' }]);
    const attentes = [];

    for (let i = 1; i <= 8; i += 1) attentes.push(envoyer(runtime, `IN${i}`, `morceau ${i}`));

    assert.equal(calls.generate.length, 0);
    assert.deepEqual(minuteries.delais(), [5000]);
    minuteries.sonner();
    await Promise.all(attentes);

    assert.equal(calls.generate.length, 1);
    assert.deepEqual(textes(calls), ['Une seule réponse.']);
    assert.match(dernierTexte(calls.generate[0]), /La personne a envoyé 8 messages rapprochés/);
    assert.match(dernierTexte(calls.generate[0]), /Message reçu :\nmorceau 1\nmorceau 2\n[^]*morceau 8$/);
    assert.deepEqual(etats(), [{ etat: 'traité', n: 8 }]);
    assert.equal(env.lignes("SELECT COUNT(*) AS n FROM wa_entree WHERE essais = 1")[0].n, 8);
    assert.equal(env.lignes(
      "SELECT COUNT(*) AS n FROM hk_conversation_log WHERE scope = 'private' AND author_member_id = 1")[0].n, 8);
  });

  test('attente repoussée à chaque message, 20 s au plus après le premier', async () => {
    const { runtime, horloge, minuteries } = agent(env, []);
    const debut = Date.parse(NOW);
    const a = [];

    for (const [i, seconde, attendu] of [[1, 0, 5000], [2, 4, 5000], [3, 16, 4000], [4, 19, 1000], [5, 25, 0]]) {
      horloge.t = new Date(debut + seconde * 1000);
      a.push(envoyer(runtime, `IN${i}`, `m ${i}`));
      assert.deepEqual(minuteries.delais(), [attendu]);
    }

    minuteries.sonner();
    await Promise.all(a);
  });

  test('deux déclarations dans la rafale : les deux notées, un ✅ sur un message qui déclare, rejeu sans effet',
    async () => {
      const { runtime, calls, minuteries } = agent(env, [
        { calls: [
          { name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } },
          { name: 'declare_my_cleaning_task_done', args: { task_code: 'toilets' } }
        ] },
        { text: 'NO_REPLY' }
      ]);
      const a = [
        envoyer(runtime, 'IN1', "j'ai fait la cuisine"),
        envoyer(runtime, 'IN2', "et j'ai fini les toilettes"),
        envoyer(runtime, 'IN3', 'voilà')
      ];

      minuteries.sonner();
      await Promise.all(a);

      assert.equal(statut('kitchen'), 'completed');
      assert.equal(statut('toilets'), 'completed');
      assert.equal(coches(calls).length, 1);
      assert.deepEqual(textes(calls), []);
      assert.deepEqual(etats(), [{ etat: 'traité', n: 3 }]);

      const appels = calls.generate.length;

      // WhatsApp redonne les trois messages : rien n'est retraité.
      for (const id of ['IN1', 'IN2', 'IN3']) assert.equal(envoyer(runtime, id, 'peu importe'), undefined);

      assert.deepEqual(minuteries.delais(), []);
      assert.equal(calls.generate.length, appels);
    });

  test('un message livré deux fois pendant l\'attente ne compte qu\'une fois', async () => {
    const { runtime, calls, minuteries } = agent(env, []);
    const a = envoyer(runtime, 'IN1', 'une fois');

    assert.equal(envoyer(runtime, 'IN1', 'une fois'), undefined);
    minuteries.sonner();
    await a;
    assert.equal(dernierTexte(calls.generate[0]).match(/une fois/g).length, 1);
    assert.ok(!dernierTexte(calls.generate[0]).includes('messages rapprochés'));
  });

  test('chacun sa rafale', async () => {
    const { runtime, calls, minuteries } = agent(env, []);
    const a = [envoyer(runtime, 'IN1', "phrase d'Alex"), envoyer(runtime, 'IN2', 'phrase de Bruno', BRUNO)];

    assert.equal(minuteries.delais().length, 2);
    minuteries.sonner();
    await Promise.all(a);
    assert.equal(calls.generate.length, 2);

    for (const requete of calls.generate) {
      const texte = dernierTexte(requete);

      assert.notEqual(texte.includes("phrase d'Alex"), texte.includes('phrase de Bruno'));
    }
  });

  test('groupe : deux messages adressés à l\'agent, une réponse', async () => {
    const { runtime, calls, minuteries } = agent(env, [{ text: 'Le salon est à Bruno.' }]);
    const a = [
      runtime.handleMessage(groupe('IN1', 'qui fait le salon ?'), 'qui fait le salon ?'),
      runtime.handleMessage(groupe('IN2', 'et la cuisine ?'), 'et la cuisine ?')
    ];

    minuteries.sonner();
    await Promise.all(a);
    assert.equal(calls.generate.length, 1);
    assert.deepEqual(calls.sent.map((e) => e.jid), [GROUP]);
    assert.match(dernierTexte(calls.generate[0]), /salon[^]*cuisine/);
  });

  test('effacement : la demande est traitée seule, ce qui attendait passe avant', async () => {
    const { runtime, calls, minuteries } = agent(env, [{ text: 'Vu.' }]);
    const a = envoyer(runtime, 'IN1', 'bonjour');
    const b = envoyer(runtime, 'IN2', 'efface mes données');

    assert.deepEqual(minuteries.delais(), []);
    await Promise.all([a, b]);
    assert.equal(calls.generate.length, 1);
    assert.equal(textes(calls).length, 2);
    assert.match(textes(calls)[1], /oui efface/);
  });

  test('texte assemblé trop long : la rafale part avant, rien n\'est tronqué', async () => {
    const { runtime, calls, minuteries } = agent(env, []);
    const a = envoyer(runtime, 'IN1', `debut ${'a'.repeat(2000)} FIN-UN`);
    const b = envoyer(runtime, 'IN2', `debut ${'b'.repeat(2000)} FIN-DEUX`);

    minuteries.sonner();
    await Promise.all([a, b]);
    assert.equal(calls.generate.length, 2);
    assert.match(dernierTexte(calls.generate[0]), /FIN-UN$/);
    assert.match(dernierTexte(calls.generate[1]), /FIN-DEUX$/);
  });

  test('coupure avant le traitement : toute la rafale est reprise une fois à la reconnexion', async () => {
    let connecte = false;
    const { runtime, calls, minuteries } = agent(env, [{ text: 'Repris.' }], { connecte: () => connecte });
    const a = [envoyer(runtime, 'IN1', 'avant coupure un'), envoyer(runtime, 'IN2', 'avant coupure deux')];

    runtime.coupure();
    minuteries.sonner();
    await Promise.all(a);
    assert.equal(calls.generate.length, 0);
    assert.deepEqual(etats(), [{ etat: 'reçu', n: 2 }]);

    connecte = true;
    await runtime.reconnexion();
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(calls.generate.length, 1);
    assert.match(dernierTexte(calls.generate[0]), /avant coupure un\navant coupure deux$/);
    assert.deepEqual(textes(calls), ['Repris.']);
    assert.deepEqual(etats(), [{ etat: 'traité', n: 2 }]);
  });

  test('réaction pendant l\'attente : la rafale passe d\'abord', async () => {
    const { runtime, calls, minuteries } = agent(env, []);
    const a = envoyer(runtime, 'IN1', 'question');
    const b = runtime.handleReaction({
      key: { remoteJid: '33600000001@s.whatsapp.net', fromMe: false, id: 'R1' },
      messageTimestamp: Math.floor(Date.parse(NOW) / 1000),
      message: { reactionMessage: {
        key: { remoteJid: '33600000001@s.whatsapp.net', fromMe: true, id: 'INCONNU' }, text: '👍'
      } }
    });

    assert.deepEqual(minuteries.delais(), []);
    await Promise.all([a, b]);
    assert.equal(calls.generate.length, 1);
  });

  test('arrêt du processus : ce qui attend est traité tout de suite', async () => {
    const { runtime, calls, minuteries } = agent(env, []);

    envoyer(runtime, 'IN1', 'avant arrêt');
    await runtime.viderRafales();
    assert.deepEqual(minuteries.delais(), []);
    assert.equal(calls.generate.length, 1);
    assert.deepEqual(etats(), [{ etat: 'traité', n: 1 }]);
  });

  test('fonction éteinte pendant une attente : ce qui attendait passe, puis le nouveau, seuls', async () => {
    const { runtime, calls } = agent(env, []);
    const a = envoyer(runtime, 'IN1', 'premier message');

    env.run("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'rafales'");
    const b = envoyer(runtime, 'IN2', 'second message');

    await Promise.all([a, b]);
    assert.equal(calls.generate.length, 2);
    assert.match(dernierTexte(calls.generate[0]), /premier message$/);
    assert.match(dernierTexte(calls.generate[1]), /second message$/);
  });

  test('Gemini indisponible après une écriture : secours envoyé, toute la rafale terminée', async () => {
    const { runtime, calls, minuteries } = agent(env, [
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] },
      { status: 503 }
    ]);
    const a = [envoyer(runtime, 'IN1', "j'ai fait la cuisine"), envoyer(runtime, 'IN2', 'voilà')];

    minuteries.sonner();
    await Promise.all(a);
    assert.equal(statut('kitchen'), 'completed');
    assert.deepEqual(etats(), [{ etat: 'traité', n: 2 }]);
    assert.equal(textes(calls).length + coches(calls).length > 0, true);
  });
});
