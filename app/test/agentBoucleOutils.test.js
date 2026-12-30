// app/tools/agentPilotage.js : aperçu par défaut, --apply pour écrire, « actif » accepté avec avertissement.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { executer } from '../tools/agentPilotage.js';
import { preparer } from './agentBoucleHelpers.js';

test('pilotage : aperçu sans écriture, application journalisée et idempotente, refus', async () => {
  const env = await preparer({ catalogue: ['agent_proactif'], allumees: ['agent_proactif'] });

  try {
    const db = ['--db', env.dbFile];
    const mode = (cible, etat, ...plus) => executer(['mode', '--cible', cible, '--etat', etat, ...db, ...plus]);
    const lignes = () => env.lignes('SELECT cible, etat FROM ag_pilotage ORDER BY cible');
    const journal = () => env.lignes(
      "SELECT name, before_value, after_value FROM hk_audit_log WHERE origin = 'agentPilotage'");

    const etat = executer(['etat', ...db]);

    assert.equal(etat.fonction_agent_proactif, 'allumée');
    assert.deepEqual(etat.destinataires.map((d) => [d.nom, d.mode]),
      [['Alex', 'eteint'], ['Bruno', 'eteint'], ['Chris', 'eteint'], ['groupe', 'eteint']]);

    assert.equal(mode('alex', 'a_blanc').applique, false);
    assert.deepEqual(lignes(), []);

    assert.equal(mode('Alex', 'a_blanc', '--apply').applique, true);
    assert.equal(mode('Alex', 'a_blanc', '--apply').motif, 'inchangé');
    mode('groupe', 'a_blanc', '--apply');
    mode('Alex', 'eteint', '--apply');
    assert.deepEqual(lignes(), [{ cible: 'groupe', etat: 'a_blanc' }, { cible: 'm1', etat: 'eteint' }]);

    assert.deepEqual(journal(), [
      { name: 'agent_pilotage:m1', before_value: 'eteint', after_value: 'a_blanc' },
      { name: 'agent_pilotage:groupe', before_value: 'eteint', after_value: 'a_blanc' },
      { name: 'agent_pilotage:m1', before_value: 'a_blanc', after_value: 'eteint' }
    ]);

    // « actif » est accepté, avec aperçu par défaut et un avertissement ; --apply écrit et journalise.
    const apercu = mode('Alex', 'actif');

    assert.equal(apercu.applique, false);
    assert.equal(apercu.apres, 'actif');
    assert.match(apercu.attention, /vrai message/);
    assert.deepEqual(lignes(), [{ cible: 'groupe', etat: 'a_blanc' }, { cible: 'm1', etat: 'eteint' }]);
    assert.equal(executer(['etat', ...db]).envoi_par_la_boucle, 'non');

    assert.equal(mode('Alex', 'actif', '--apply').applique, true);
    assert.deepEqual(lignes(), [{ cible: 'groupe', etat: 'a_blanc' }, { cible: 'm1', etat: 'actif' }]);
    assert.deepEqual(executer(['etat', ...db]).destinataires_actifs, ['Alex']);
    assert.match(executer(['etat', ...db]).envoi_par_la_boucle, /^oui/);
    assert.equal(executer(['etat', ...db]).messages_de_l_agent_envoyes, 0);
    assert.equal(journal().at(-1).after_value, 'actif');

    // Retour arrière : un seul changement.
    assert.equal(mode('Alex', 'eteint', '--apply').applique, true);
    assert.equal(executer(['etat', ...db]).envoi_par_la_boucle, 'non');

    assert.throws(() => mode('Alex', 'bavard', '--apply'), /actif/);
    assert.throws(() => mode('Inconnu', 'a_blanc'), /Destinataire inconnu/);
    assert.throws(() => executer(['etat']), /--db/);
    assert.throws(() => executer(['mode', '--etat', 'a_blanc', ...db]), /--cible/);

    env.run('DROP TABLE ag_pilotage');
    assert.equal(mode('Alex', 'a_blanc').applique, false);
    assert.throws(() => mode('Alex', 'a_blanc', '--apply'), /migrate --apply/);
  } finally {
    await env.fermer();
  }
});
