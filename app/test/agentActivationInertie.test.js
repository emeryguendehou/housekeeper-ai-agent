// Tant qu'aucune cible n'est « actif » (ou que la fonction agent_proactif est éteinte), les envois, les lignes de
// base et les requêtes au modèle sont ceux d'avant.
//
// Ici : la même journée (rappels privés, rappel demandé, textiles, retard) est jouée dans six situations qui ne doivent
// rien changer, et donne la même trace. Comparaison avec l'ancien code : HK_ACTIV_TRACE=<fichier> écrit la trace ;
// lancer une fois avec HK_TRANSPORT_SRC sur l'ancien « src » (git archive de HEAD avant), une fois sans, puis
// comparer les deux fichiers. La trace contient les envois (numéro, texte, boutons), les lignes et leurs journaux, et les
// requêtes envoyées au modèle par la boucle à blanc.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';

import { JID, JOUR, RACINE, envoyer, monde } from './agentActivationHelpers.js';

after(() => rmSync(RACINE, { recursive: true, force: true }));

// Une journée de transport. agent : fonction allumée. pilotage : états des cibles. decisions : écrit des décisions à la main
// (une « envoyer » qui couvre les lignes de Bruno, créée pendant que la cible était « actif » ou non).
async function journee({ agent, pilotage, decisions = false }) {
  const m = monde({ agent, pilotage });

  m.planterTextilesEtRetard();
  m.planterRappelDemande(JOUR, 'Sors les poubelles.', { membre: 1 });

  if (decisions) {
    m.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m2`, membre: 2, sujets: [`ob:laundry:nudge:${JOUR}:m2`, `ob:dishwasher:retard:${JOUR}:m2`],
      texte: 'Les textiles t\'attendent.', cree: '2026-12-26T08:50:00.000Z'
    });
    m.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m1`, membre: 1, decision: 'se_taire', sujets: [], cree: '2026-12-26T08:50:00.000Z'
    });
  }

  const envois = [];
  const rangs = new Map();

  for (const hhmm of ['10:00', '10:20', '10:25', '18:00']) {
    const t = m.emetteur({ hhmm });

    await t.emetteur.tick();
    await t.emetteur.tick();

    for (const e of t.envoyes) {
      if (!rangs.has(e.messageId)) rangs.set(e.messageId, rangs.size + 1);

      envois.push({ hhmm, a: Object.entries(JID).find(([, jid]) => jid === e.jid)?.[0] ?? 'groupe', message: rangs.get(e.messageId),
        texte: e.texte, boutons: (e.contenu.doneButtons ?? []).map((b) => b.id) });
    }
  }

  return { envois, base: JSON.parse(m.instantane()) };
}

// Ce que la boucle à blanc demande au modèle : les requêtes exactes.
async function requetesABlanc() {
  const m = monde({ agent: true, pilotage: { m2: 'a_blanc', groupe: 'a_blanc' } });

  m.planterTextilesEtRetard();

  const { requetes } = await m.reflechir({ hhmm: '10:05', script: [envoyer('Les textiles t\'attendent.')] });

  return requetes;
}

test('aucune cible « actif » ou fonction éteinte : mêmes envois et mêmes lignes que sans l\'envoi par l\'agent', async () => {
  const reference = await journee({ agent: false, pilotage: {} });

  assert.equal(reference.envois.length, 3, JSON.stringify(reference.envois));
  assert.ok(reference.envois.every((e) => !e.texte.includes(':')));

  const situations = {
    'fonction allumée, aucun pilotage': { agent: true, pilotage: {} },
    'fonction allumée, tout éteint': { agent: true, pilotage: { m1: 'eteint', m2: 'eteint', m3: 'eteint', groupe: 'eteint' } },
    'fonction allumée, tout à blanc, décisions journalisées': {
      agent: true, pilotage: { m1: 'a_blanc', m2: 'a_blanc', m3: 'a_blanc', groupe: 'a_blanc' }, decisions: true
    },
    'fonction éteinte, cibles « actif », décisions écrites': {
      agent: false, pilotage: { m1: 'actif', m2: 'actif', m3: 'actif', groupe: 'actif' }, decisions: true
    },
    'fonction éteinte, pas de pilotage, décisions écrites': { agent: false, pilotage: {}, decisions: true }
  };

  for (const [nom, situation] of Object.entries(situations)) {
    const trace = await journee(situation);

    assert.deepEqual(trace.envois, reference.envois, nom);
    assert.deepEqual(trace.base, reference.base, nom);
  }

  if (process.env.HK_ACTIV_TRACE) {
    writeFileSync(process.env.HK_ACTIV_TRACE, JSON.stringify({ reference, requetes: await requetesABlanc() }, null, 1));
  }
});

test('« actif » sur un autre membre ne change rien pour les membres qui ne le sont pas', async () => {
  const reference = await journee({ agent: false, pilotage: {} });
  // Chris est « actif » mais n'a aucune ligne : les envois de Bruno et d'Alex sont ceux d'avant.
  const trace = await journee({ agent: true, pilotage: { m3: 'actif' } });

  assert.deepEqual(trace.envois, reference.envois);
  assert.deepEqual(trace.base, reference.base);
});
