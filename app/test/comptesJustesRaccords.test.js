// Raccords entre comptes justes et demandes : outils « demandes » branchés, « j'ai fait la tâche d'un autre » avec
// les comptes justes, ✅ d'un message à plusieurs auteurs, prochains rappels pendant une pause, effacement des données
// de l'agent proactif. Base en mémoire, numéros fictifs, aucun réseau, aucun envoi.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { handleErasure, initializeDataErasure } from '../src/dataErasure.js';
import { chargerFonctions } from '../src/fonctions.js';
import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import { DEMANDE_TOOL_NAMES, mettreEnPause } from '../src/noyau/demandes.js';
import { lireProchainsRappels } from '../src/prochainsRappels.js';
import { coverActive, createReactionSender } from '../src/reactionSender.js';
import { baseE03, contexte, JID, lignes, tourAspirateur } from './e03Helpers.js';
import { FIXTURES } from './obligationsHelpers.js';

const catalogue = chargerFonctions();

for (const [nom, ancien] of [['comptes_justes', 'comptes.justes'], ['demandes', 'requests.keep']]) {
  if (!catalogue.some((f) => f.nom === nom)) catalogue.push({ nom, libelle: nom, anciens: [ancien], variables: {} });
}

process.env.HOUSEKEEPER_FONCTIONS_FILE = join(mkdtempSync(join(tmpdir(), 'hk-raccords-')), 'fonctions.json');
writeFileSync(process.env.HOUSEKEEPER_FONCTIONS_FILE, JSON.stringify({ fonctions: catalogue }));

const MAINTENANT = new Date('2026-12-28T10:00:00+01:00');

function message(qui, texte, jour = '2026-12-28', extra = {}) {
  return contexte(qui, jour, {
    userText: texte, memberId: { Alex: 1, Bruno: 2, Chris: 3 }[qui],
    doneSuccesses: 0, doneFailures: 0, doneCovers: [], cancelCovers: [], ...extra
  });
}

const sql = (db, fichier) => db.exec(readFileSync(join(FIXTURES, fichier), 'utf8'));

describe('outils des demandes', () => {
  test('éteinte : rien de proposé ni d\'écrit ; allumée : proposés en privé, refusés dans le groupe', () => {
    const eteinte = baseE03({ fonctions: ['declarations'] });
    const sansEux = obligationToolDeclarations(obligationFeatures(eteinte)).map((d) => d.name);

    assert.equal('demandes' in obligationFeatures(eteinte), false);
    assert.equal(DEMANDE_TOOL_NAMES.some((nom) => sansEux.includes(nom)), false);
    assert.equal(executeHouseholdTool(eteinte, 'pause_messages', { until: '2027-01-03' },
      message('Alex', 'pause')).saved, false);
    assert.equal(lignes(eteinte, 'SELECT * FROM ag_demandes').length, 0);

    const db = baseE03({ fonctions: ['declarations', 'demandes'] });
    const noms = obligationToolDeclarations(obligationFeatures(db)).map((d) => d.name);

    assert.deepEqual(DEMANDE_TOOL_NAMES.filter((nom) => noms.includes(nom)), [...DEMANDE_TOOL_NAMES]);
    assert.equal(executeHouseholdTool(db, 'pause_messages', { until: '2027-01-03' },
      message('Alex', 'pause', '2026-12-28', { isGroup: true })).error, 'Outil non autorisé.');

    const prive = message('Alex', 'laisse-moi jusqu au 3');
    const pause = executeHouseholdTool(db, 'pause_messages', { until: '2027-01-03' }, prive);

    assert.equal(pause.saved, true);
    assert.equal(prive.writeApplied, true);
    executeHouseholdTool(db, 'pause_messages', { until: '2027-01-03' }, prive);
    assert.equal(lignes(db, 'SELECT * FROM ag_demandes').length, 1);
    assert.equal(executeHouseholdTool(db, 'list_requests', {}, message('Alex', 'liste')).demandes.length, 1);
  });
});

describe('j\'ai fait la tâche d\'un autre', () => {
  function base(justes) {
    const db = baseE03({
      fonctions: ['declarations', 'echanges_remplacements', ...(justes ? ['comptes_justes'] : [])]
    });

    sql(db, 'agreements_schema.sql');

    return db;
  }

  const demander = (db, membre, texte) => {
    const ctx = message('Alex', texte, '2026-12-29');

    return { ctx, reponse: executeHouseholdTool(db, 'declare_cleaning_done_for_other',
      { member: membre, task_code: 'kitchen' }, ctx) };
  };

  test('prénom approchant : question, aucune demande d\'accord, question dans le reçu', () => {
    const db = base(true);
    const { ctx, reponse } = demander(db, 'Brunno', 'j ai fait la cuisine de Brunno');

    assert.equal(reponse.refusal, 'name_to_confirm');
    assert.equal(reponse.error, "Tu parles de Bruno ? Je n'ai rien noté pour ce prénom.");
    assert.equal(ctx.recu, reponse.error);
    assert.equal(ctx.doneFailures, 1);
    assert.equal(lignes(db, 'SELECT * FROM hk_agreements').length, 0);
  });

  test('nom exact : cycle en cours sans question ; fonction éteinte : question du cycle comme avant', () => {
    const db = base(true);

    demander(db, 'Bruno', 'j ai fait la cuisine de Bruno');

    const accords = lignes(db, 'SELECT payload_json FROM hk_agreements');

    assert.equal(accords.length, 1);
    assert.equal(JSON.parse(accords[0].payload_json).cycle_sunday, '2026-12-27');

    const avant = demander(base(false), 'Bruno', 'j ai fait la cuisine de Bruno');

    assert.equal(avant.reponse.refusal, 'cycle_choice_needed');
    assert.equal(avant.ctx.doneFailures, 0);
  });
});

describe('✅ d\'un message à plusieurs auteurs', () => {
  async function preparer(premier) {
    const db = baseE03({ fonctions: ['declarations', 'poubelles', 'reactions', 'comptes_justes'] });
    const partis = [];

    db.exec('CREATE TABLE IF NOT EXISTS hk_settings (name TEXT PRIMARY KEY, value TEXT)');
    db.exec("INSERT OR REPLACE INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')");

    const envoi = createReactionSender({ db, sendMessage: async (_chat, contenu) => partis.push(contenu.react.text) });
    const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');
    const noms = premier === 'Alex' ? [undefined, 'Chris'] : ['Chris', undefined];

    for (const nom of noms) {
      executeHouseholdTool(db, 'declare_turn_done',
        { obligation: 'bins', ...(nom ? { performed_by_name: nom } : {}) }, ctx);
    }

    await envoi.react({
      chatKind: 'private', chatJid: JID.Alex, messageKey: { remoteJid: JID.Alex, id: 'M1' },
      sourceRef: 'r1', covers: ctx.doneCovers
    });

    const annuler = async (qui) => {
      const annulation = message(qui, 'annule les poubelles');

      assert.equal(executeHouseholdTool(db, 'cancel_done_declaration', { subject: 'bins' }, annulation).cancelled, true);
      await envoi.remove({ covers: annulation.cancelCovers });
    };

    return { db, ctx, partis, annuler };
  }

  for (const premier of ['Alex', 'Chris']) {
    test(`le co-auteur annule son passage : le ✅ reste, puis part avec le déclarant (${premier} en premier)`, async () => {
      const { db, ctx, partis, annuler } = await preparer(premier);

      await annuler('Chris');
      assert.deepEqual(partis, ['✅']);
      assert.equal(ctx.doneCovers.filter((cover) => coverActive(db, cover)).length, 1);

      await annuler('Alex');
      assert.deepEqual(partis, ['✅', '']);
    });
  }

  test('le déclarant annule tout : le ✅ part', async () => {
    const { partis, annuler } = await preparer('Chris');

    await annuler('Alex');
    assert.deepEqual(partis, ['✅', '']);
  });
});

describe('prochains rappels pendant une pause', () => {
  const lire = (db, nom) => lireProchainsRappels(db, { memberName: nom, now: MAINTENANT });
  const base = (demandes) => baseE03({
    fonctions: ['declarations', 'prochains_rappels', 'aspirateur_entretien', ...(demandes ? ['demandes'] : [])]
  });

  test('les jours en pause ne sont pas annoncés, pour cette personne seulement', () => {
    const db = base(true);
    const avant = lire(db, 'Alex').rappels;
    const bruno = lire(db, 'Bruno').rappels;

    assert.ok(avant.length > 0);
    assert.equal(mettreEnPause(db, { memberId: 1, jusqua: '2027-01-10', cle: 'p1', now: MAINTENANT }).saved, true);
    assert.deepEqual(lire(db, 'Alex').rappels, []);
    assert.ok(!lire(db, 'Alex').message.includes(':'));
    assert.deepEqual(lire(db, 'Bruno').rappels, bruno);
  });

  test('aspirateur : le premier rappel passe au jour qui suit la pause', () => {
    const db = base(true);

    tourAspirateur(db, 'Alex', '2026-12-28');

    const avant = lire(db, 'Alex').rappels.filter((r) => r.sujet === 'aspirateur');

    assert.equal(avant[0].jour, '2026-12-28');
    mettreEnPause(db, { memberId: 1, jusqua: '2026-12-28', cle: 'p2', now: MAINTENANT });

    const apres = lire(db, 'Alex').rappels.filter((r) => r.sujet === 'aspirateur');

    assert.equal(apres[0].jour, '2026-12-29');
    assert.equal(apres[0].etape, avant[0].etape);
  });

  test('fonction éteinte : une pause écrite est ignorée', () => {
    const db = base(false);
    const avant = lire(db, 'Alex');

    db.exec(`INSERT INTO ag_demandes (cle, type, member_id, le, jusqua, cree_le)
      VALUES ('p', 'pause', 1, '2026-12-28', '2027-01-10', 'x')`);
    assert.deepEqual(lire(db, 'Alex'), avant);
  });
});

describe('effacement des données : agent proactif', () => {
  function remplir(db) {
    initializeDataErasure(db);

    const demande = db.prepare(`INSERT INTO ag_demandes (cle, type, member_id, le, heure, jusqua, texte, cree_le)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'x')`);
    const envoi = db.prepare(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id,
      delivery_day, not_before, state_ref, body, created_by, status, created_at, updated_at)
      VALUES (?, 'agent', 'agent_message', 'member', ?, '2026-12-30', '18:00', ?, 'texte privé', 'agent', ?, 'x', 'x')`);

    demande.run(`remind_me:${JID.Alex}:1`, 'rappel', 1, '2026-12-30', '18:00', null, 'texte privé');
    demande.run(`pause:${JID.Alex}:2`, 'pause', 1, '2026-12-28', null, '2027-01-03', null);
    demande.run(`remind_me:${JID.Bruno}:3`, 'rappel', 2, '2026-12-30', '18:00', null, 'texte de Bruno');
    envoi.run('ob:agent:rappel:1:m1', 1, 'demande|1', 'planned');
    envoi.run('ob:agent:rappel:3:m2', 2, 'demande|3', 'planned');
    db.exec(`INSERT INTO ag_reveils (cle, member_id, le, pourquoi, cree_le)
      VALUES ('reveil:m1:x', 1, '2026-12-30 18:00', 'motif privé', 'x')`);
    db.exec(`INSERT INTO ag_decisions (cle, member_id, declencheur, raison, texte, faits_json, cree_le)
      VALUES ('d1', 1, 'reveil', 'raison privée', 'texte privé', '[{"id":"f1"}]', 'x')`);
    db.prepare(`INSERT INTO hk_tool_actions (action_key, tool_name, owner_jid, result_json, created_at)
      VALUES ('a', 'remind_me', ?, '{"texte":"texte privé"}', 'x')`).run(JID.Alex);
  }

  const effacer = (db) => {
    handleErasure(db, { text: 'efface mes données', memberId: 1, chatKeys: [JID.Alex], now: MAINTENANT });

    return handleErasure(db, { text: 'oui efface', memberId: 1, chatKeys: [JID.Alex], now: MAINTENANT });
  };

  const tout = (db) => JSON.stringify([
    'SELECT * FROM ag_demandes WHERE member_id = 1', 'SELECT * FROM ag_reveils', 'SELECT * FROM ag_decisions',
    'SELECT * FROM ob_delivery WHERE member_id = 1', 'SELECT * FROM hk_tool_actions'
  ].map((requete) => lignes(db, requete)));

  test('textes, dates et identifiants effacés, rappel annulé, pause gardée, les autres intacts', () => {
    const db = baseE03({ fonctions: ['declarations', 'demandes'] });

    remplir(db);

    const premier = effacer(db);
    const apres = tout(db);

    assert.equal(premier.erased, true);
    assert.equal(premier.counts.demandes, 4);
    assert.ok(!apres.includes('privé'));
    assert.ok(!apres.includes('privée'));
    assert.deepEqual(lignes(db, 'SELECT cle, etat, le, jusqua FROM ag_demandes WHERE member_id = 1 ORDER BY id'), [
      { cle: 'efface-1', etat: 'annulée', le: null, jusqua: null },
      { cle: 'efface-2', etat: 'ouverte', le: '2026-12-28', jusqua: '2027-01-03' }
    ]);
    assert.equal(lignes(db, "SELECT status FROM ob_delivery WHERE member_id = 1")[0].status, 'skipped');
    assert.deepEqual(lignes(db, 'SELECT texte FROM ag_demandes WHERE member_id = 2'), [{ texte: 'texte de Bruno' }]);
    assert.equal(lignes(db, "SELECT status FROM ob_delivery WHERE member_id = 2")[0].status, 'planned');

    // Deuxième effacement : plus rien à changer.
    const second = effacer(db);

    assert.equal(second.erased, true);
    assert.equal('demandes' in second.counts, false);
    assert.equal(tout(db), apres);
  });

  test('sans les tables ag_*, l\'effacement aboutit', () => {
    const db = baseE03({ fonctions: ['declarations'] });

    initializeDataErasure(db);

    for (const table of ['ag_demandes', 'ag_reveils', 'ag_decisions']) db.exec(`DROP TABLE ${table}`);

    assert.equal(effacer(db).erased, true);
  });
});
