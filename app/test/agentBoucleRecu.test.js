// Comptes justes : quand Gemini se tait alors que le ✅ seul ne dit pas tout, le reçu écrit par le
// code part. Fonction comptes_justes éteinte, rien de plus ne part.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ALEX_LID, GROUP, agent, preparer, prive, secondes } from './agentBoucleHelpers.js';

// Message de groupe sans adresse à l'agent.
const groupeSansAdresse = (id, texte) => ({
  key: { remoteJid: GROUP, fromMe: false, id, participant: ALEX_LID },
  messageTimestamp: secondes(),
  message: { conversation: texte }
});

async function scenario({ allumee, tache, responsable, dansLeGroupe = false }) {
  const env = await preparer({ catalogue: ['comptes_justes'], allumees: allumee ? ['comptes_justes'] : [] });

  try {
    const { runtime, calls } = agent(env, [
      { calls: [responsable
        ? { name: 'attest_cleaning_task_done', args: { task_code: tache, responsible_name: responsable } }
        : { name: 'declare_my_cleaning_task_done', args: { task_code: tache } }] },
      { text: 'NO_REPLY' },
      { text: 'NO_REPLY' }
    ]);
    const texte = responsable ? `${responsable} a fait le salon` : "j'ai fait la cuisine";

    await runtime.handleMessage(
      dansLeGroupe ? groupeSansAdresse('IN1', texte) : prive('IN1', texte), texte);

    return {
      textes: calls.sent.filter((e) => e.text).map((e) => e.text),
      coches: calls.sent.filter((e) => e.react).length,
      tache: env.lignes('SELECT status, completed_by FROM tm_tasks WHERE id = ?', `cleaning:2026-12-27:${tache}`)[0]
    };
  } finally {
    await env.fermer();
  }
}

test('autre auteur, Gemini se tait : le reçu part avec le ✅ ; éteinte, le ✅ seul', async () => {
  const avec = await scenario({ allumee: true, tache: 'common', responsable: 'Bruno' });
  const sans = await scenario({ allumee: false, tache: 'common', responsable: 'Bruno' });

  assert.equal(avec.tache.status, 'completed');
  assert.deepEqual(avec.tache, sans.tache);
  assert.equal(avec.coches, sans.coches);
  assert.equal(avec.textes.length, 1);
  assert.match(avec.textes[0], /noté pour .*, fait par Bruno\.$/);
  assert.ok(!avec.textes[0].includes(':'));
  assert.deepEqual(sans.textes, []);
});

test('sa propre tâche : le ✅ suffit, allumée ou non', async () => {
  for (const allumee of [true, false]) {
    const resultat = await scenario({ allumee, tache: 'kitchen' });

    assert.equal(resultat.tache.status, 'completed');
    assert.equal(resultat.coches, 1);
    assert.deepEqual(resultat.textes, []);
  }
});

test('groupe sans adresse à l\'agent : jamais de reçu écrit', async () => {
  const resultat = await scenario({ allumee: true, tache: 'common', responsable: 'Bruno', dansLeGroupe: true });

  assert.equal(resultat.tache.status, 'completed');
  assert.deepEqual(resultat.textes, []);
});
