// Fonctions « agent_proactif » et « rafales » éteintes : requêtes Gemini, envois et mémoire inchangés.
//
// Ici : le même scénario avec les fonctions absentes du catalogue puis présentes et éteintes donne la même trace.
// Comparaison avec un autre arbre : HK_BOUCLE_TRACE=<fichier> écrit la trace ; lancer une fois avec HK_BOUCLE_SRC sur
// l'ancien « src », une fois sans, puis comparer les deux fichiers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

import { agent, groupe, preparer, prive } from './agentBoucleHelpers.js';

async function scenario(catalogue) {
  const env = await preparer({ catalogue });

  try {
    const { runtime, calls } = agent(env, [
      { text: 'Bonjour toi.' },
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] },
      { text: 'NO_REPLY' },
      { text: 'Le salon est à Bruno.' },
      { status: 429 },
      { text: 'Première.' },
      { text: 'Seconde.' }
    ]);

    await runtime.handleMessage(prive('IN1', 'salut'), 'salut');
    await runtime.handleMessage(prive('IN2', "j'ai fait la cuisine"), "j'ai fait la cuisine");
    await runtime.handleMessage(groupe('IN3', 'qui fait le salon ?'), 'qui fait le salon ?');
    // Deux messages rapprochés : deux réponses, comme avant.
    const a = runtime.handleMessage(prive('IN4', 'et les toilettes ?'), 'et les toilettes ?');
    const b = runtime.handleMessage(prive('IN5', 'et demain ?'), 'et demain ?');

    await Promise.all([a, b]);
    // Passe de la boucle (absente de l'ancien arbre).
    await runtime.reflechir?.();
    await runtime.viderRafales?.();

    return JSON.stringify({
      urls: calls.urls,
      requetes: calls.generate,
      envois: calls.sent,
      memoire: env.lignes(`SELECT scope, conversation_member_id, author_member_id, msg_ref, text
        FROM hk_conversation_log ORDER BY id`),
      tours: env.lignes('SELECT chat_key, role, content FROM agent_turns ORDER BY id'),
      entrees: env.lignes('SELECT message_id, etat, essais FROM wa_entree ORDER BY message_id'),
      taches: env.lignes('SELECT id, status FROM tm_tasks ORDER BY id'),
      proactif: env.lignes(`SELECT (SELECT COUNT(*) FROM ag_decisions) AS decisions,
        (SELECT COUNT(*) FROM ag_reveils) AS reveils`)
    }, null, 1);
  } finally {
    await env.fermer();
  }
}

test('fonctions éteintes : même trace que fonctions absentes du catalogue, aucune réflexion', async () => {
  const absentes = await scenario([]);
  const eteintes = await scenario(['agent_proactif', 'rafales']);

  if (process.env.HK_BOUCLE_TRACE) await writeFile(process.env.HK_BOUCLE_TRACE, eteintes);

  assert.equal(eteintes, absentes);

  const trace = JSON.parse(eteintes);

  assert.equal(trace.envois.filter((e) => e.text).length, 4);
  assert.equal(trace.taches.find((t) => t.id.endsWith('kitchen')).status, 'completed');
  assert.deepEqual(trace.proactif, [{ decisions: 0, reveils: 0 }]);
});
