// E07 story 7.5 (fonction effacement_complet) : numéro dans les entrées techniques, raison des préférences, messages
// préparés, journal sans contenu, commande d'administration. Base temporaire, date simulée, numéros et phrases
// inventés, aucun réseau, aucun envoi réel.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { completeErasureOn, effacerMembre } from '../src/dataErasure.js';
import { executer } from '../tools/effacementAdmin.js';
import {
  ALEX, ALEX_LID, GROUP, NOW, BRUNO, agent, preparer, prive
} from './agentBoucleHelpers.js';

const VIEUX = '2026-12-01T10:00:00.000Z';
const RECENT = '2026-12-28T10:00:00.000Z';
const MAINTENANT = new Date(NOW);
const CLES_ALEX = [ALEX, ALEX_LID];

let env;
let machine;

beforeEach(async () => {
  env = await preparer();
  machine = agent(env, []);
  semer();
});

afterEach(async () => {
  await env.fermer();
});

const allumer = (on = true) => env.run("UPDATE sw_fonctions SET allumee = ? WHERE nom = 'effacement_complet'", on ? 1 : 0);

// Pour chacun (Alex 1, Bruno 2) : des entrées vieilles et récentes, des messages préparés partis et prévus.
function semer() {
  for (const [membre, numero, lid] of [[1, ALEX, ALEX_LID], [2, BRUNO, BRUNO]]) {
    for (const [age, date] of [['vieux', VIEUX], ['recent', RECENT]]) {
      env.run('INSERT INTO hk_tool_actions VALUES (?, ?, ?, ?, ?)', `a-${membre}-${age}`, 'outil', numero,
        '{"texte":"ZEBRERESULTAT"}', date);
      env.run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, ?, 'traité')",
        `${lid}:E-${age}`, lid, date);
      env.run("INSERT INTO wa_sortie (cle, chat, contenu_json, cree_le, etat) VALUES (?, ?, NULL, ?, 'envoyé')",
        `reply:${lid}:E-${age}:0`, lid, date);
      env.run("INSERT INTO agent_processed VALUES (?, 'completed', ?, ?)", `${lid}:P-${age}`, date, date);
    }

    env.run(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, reason, source_message_key, created_at)
      VALUES (?, 'pause', 'all', 'ZEBRERAISON', ?, ?)`, numero, `${lid}:S1`, VIEUX);

    for (const [suffixe, statut] of [['parti', 'sent'], ['prevu', 'planned']]) {
      env.run(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, state_ref,
        body, created_by, status, created_at, updated_at)
        VALUES (?, 'bins', 'nudge', 'member', ?, '2026-12-01', 's', 'ZEBRECORPS', 'scheduler', ?, ?, ?)`,
      `ob:essai:${suffixe}:m${membre}`, membre, statut, VIEUX, VIEUX);
    }

    env.run(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, delivery_day, task_ids, fingerprint,
      body, preference_applies, status, created_at, updated_at)
      VALUES (?, 'cleaning_assignment', 'member', ?, '2026-12-01', '[]', 'f', 'ZEBRECORPS', 0, 'sent', ?, ?)`,
    `prod:essai:m${membre}`, membre, VIEUX, VIEUX);
    env.run('INSERT INTO nm_delivery_variant (delivery_key, task_ids, fingerprint, body) VALUES (?, ?, ?, ?)',
      `prod:essai:m${membre}`, '[1]', 'f', 'ZEBRECORPS');
    env.run(`INSERT INTO fo_habitudes (cle, member_id, jour_semaine, depuis, source, cree_le)
      VALUES (?, ?, 2, '2026-12-01', 'membre', ?)`, `${numero}:H1`, membre, VIEUX);
    env.run(`INSERT INTO hk_conversation_log (scope, conversation_member_id, author_member_id, msg_ref, text,
      norm_text, created_at) VALUES ('private', ?, ?, ?, 'ZEBRETEXTE', 'zebretexte', ?)`,
    membre, membre, `ref-${membre}`, VIEUX);
    env.run("INSERT INTO agent_turns (chat_key, role, content, created_at) VALUES (?, 'user', 'ZEBRETEXTE', ?)",
      numero, VIEUX);
  }

  env.run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, ?, 'traité')",
    `${GROUP}:G1`, GROUP, VIEUX);
  env.run("INSERT INTO wa_sortie (cle, chat, cree_le, etat) VALUES (?, ?, ?, 'envoyé')",
    `reply:${GROUP}:G1:0`, GROUP, VIEUX);
}

const TECHNIQUES = [
  'hk_tool_actions', 'wa_entree', 'wa_sortie', 'agent_processed', 'hk_reminder_preferences', 'ob_delivery',
  'nm_delivery', 'nm_delivery_variant', 'cf_effacements'
];
const dump = (tables) => Object.fromEntries(tables.map((t) => [t, env.lignes(`SELECT * FROM ${t} ORDER BY rowid`)]));

// Tout ce qui n'est pas à Alex.
const autres = () => ({
  conversation: env.lignes(`SELECT * FROM hk_conversation_log WHERE NOT (scope = 'private'
    AND conversation_member_id = 1) ORDER BY id`),
  tours: env.lignes('SELECT * FROM agent_turns WHERE chat_key NOT IN (?, ?) ORDER BY id', ...CLES_ALEX),
  outils: env.lignes('SELECT * FROM hk_tool_actions WHERE owner_jid = ? ORDER BY action_key', BRUNO),
  entrees: env.lignes('SELECT * FROM wa_entree WHERE chat IN (?, ?) ORDER BY message_id', BRUNO, GROUP),
  sorties: env.lignes('SELECT * FROM wa_sortie WHERE chat IN (?, ?) ORDER BY cle', BRUNO, GROUP),
  traites: env.lignes('SELECT * FROM agent_processed WHERE message_key LIKE ? ORDER BY message_key', `${BRUNO}:%`),
  preferences: env.lignes('SELECT * FROM hk_reminder_preferences WHERE owner_jid = ? ORDER BY id', BRUNO),
  ob: env.lignes('SELECT * FROM ob_delivery WHERE member_id = 2 ORDER BY delivery_key'),
  nm: env.lignes('SELECT * FROM nm_delivery WHERE member_id = 2 ORDER BY delivery_key'),
  variantes: env.lignes("SELECT * FROM nm_delivery_variant WHERE delivery_key = 'prod:essai:m2'"),
  habitudes: env.lignes('SELECT * FROM fo_habitudes WHERE member_id = 2 ORDER BY id'),
  taches: env.lignes('SELECT * FROM tm_tasks ORDER BY id')
});

async function demanderParEcrit() {
  await machine.runtime.handleMessage(prive('EFF1', 'efface mes données'), 'efface mes données');
  await machine.runtime.handleMessage(prive('EFF2', 'oui efface'), 'oui efface');
}

function verifierEfface() {
  const chaines = (table, colonne) => env.lignes(`SELECT ${colonne} AS v FROM ${table}`).map((r) => String(r.v));

  // Les entrées vieilles ne portent plus son numéro ; les récentes restent (rejeu).
  assert.deepEqual(env.lignes("SELECT owner_jid, result_json FROM hk_tool_actions WHERE action_key = 'a-1-vieux'"),
    [{ owner_jid: 'effacé', result_json: '{}' }]);
  assert.equal(env.lignes("SELECT owner_jid AS v FROM hk_tool_actions WHERE action_key = 'a-1-recent'")[0].v, ALEX);

  for (const [table, colonne, vieux, recent] of [
    ['wa_entree', 'message_id', 'E-vieux', 'E-recent'], ['wa_sortie', 'cle', 'E-vieux', 'E-recent'],
    ['agent_processed', 'message_key', 'P-vieux', 'P-recent']
  ]) {
    const deAlex = chaines(table, colonne).filter((v) => v.includes(ALEX_LID));

    assert.ok(deAlex.every((v) => !v.includes(vieux)), table);
    assert.ok(deAlex.some((v) => v.includes(recent)), table);
    assert.ok(chaines(table, colonne).some((v) => v.startsWith('efface:')), table);
  }

  assert.equal(env.lignes("SELECT COUNT(*) AS n FROM wa_entree WHERE chat = 'effacé'")[0].n, 1);
  assert.equal(env.lignes("SELECT COUNT(*) AS n FROM wa_sortie WHERE chat = 'effacé'")[0].n, 1);
  assert.equal(env.lignes('SELECT reason AS v FROM hk_reminder_preferences WHERE owner_jid = ?', ALEX)[0].v, null);

  // Messages préparés : le corps du parti est effacé, celui encore prévu reste (il doit partir).
  assert.deepEqual(env.lignes('SELECT status, body FROM ob_delivery WHERE member_id = 1 ORDER BY status'),
    [{ status: 'planned', body: 'ZEBRECORPS' }, { status: 'sent', body: 'effacé' }]);
  assert.equal(env.lignes('SELECT body AS v FROM nm_delivery WHERE member_id = 1')[0].v, 'effacé');
  assert.equal(env.lignes("SELECT body AS v FROM nm_delivery_variant WHERE delivery_key = 'prod:essai:m1'")[0].v,
    'effacé');

  // Ses échanges et ses jours habituels.
  assert.equal(env.lignes('SELECT COUNT(*) AS n FROM hk_conversation_log WHERE conversation_member_id = 1')[0].n, 0);
  assert.deepEqual(env.lignes('SELECT jour_semaine, depuis, annulee_le IS NOT NULL AS a FROM fo_habitudes WHERE member_id = 1'),
    [{ jour_semaine: 0, depuis: '0001-01-01', a: 1 }]);
}

function verifierJournal(origine, demandePar) {
  const journal = env.lignes('SELECT * FROM cf_effacements');

  assert.equal(journal.length, 1);
  assert.deepEqual([journal[0].member_id, journal[0].origine, journal[0].demande_par], [1, origine, demandePar]);
  // Des nombres, jamais un texte ni un numéro.
  assert.ok(!/ZEBRE|@|\d{8}/.test(journal[0].comptes_json + journal[0].raison), journal[0].comptes_json);
  assert.ok(!journal[0].cle.includes('@'));
  assert.equal(JSON.parse(journal[0].comptes_json).technique.hk_tool_actions, 1);
}

describe('demande écrite « efface mes données »', () => {
  test('fonction éteinte : les entrées techniques et les messages préparés ne changent pas', async () => {
    const avant = dump(TECHNIQUES.filter((t) => !['hk_tool_actions', 'wa_entree', 'wa_sortie'].includes(t)));
    const outils = env.lignes('SELECT * FROM hk_tool_actions ORDER BY action_key');

    await demanderParEcrit();

    assert.match(machine.calls.sent.at(-1).text, /^C'est effacé/);
    assert.deepEqual(dump(Object.keys(avant)), avant);
    assert.deepEqual(env.lignes('SELECT * FROM hk_tool_actions ORDER BY action_key'), outils);
    assert.equal(env.lignes("SELECT COUNT(*) AS n FROM wa_entree WHERE chat = 'effacé'")[0].n, 0);
    assert.equal(env.lignes('SELECT COUNT(*) AS n FROM hk_erasure_log')[0].n, 1);
    assert.equal(env.withDb(completeErasureOn), false);
  });

  test('fonction allumée : ses numéros et textes préparés effacés, les données des autres identiques', async () => {
    allumer();
    const avant = autres();

    await demanderParEcrit();

    assert.equal(machine.calls.generate.length, 0);
    verifierEfface();
    verifierJournal('membre', 1);

    const apres = autres();

    // La demande et la réponse de cette séance sont récentes et à Alex : rien d'autre ne bouge.
    assert.deepEqual(apres, avant);
  });
});

describe('effacerMembre et tools/effacementAdmin.js', () => {
  const lancer = (...args) => executer(['--db', env.dbFile, '--membre', 'Alex', '--raison', 'demande', ...args],
    MAINTENANT);

  function copie(nom = 'sauvegarde.sqlite') {
    const chemin = join(env.dir, nom);

    env.run(`VACUUM INTO '${chemin}'`);

    return chemin;
  }

  test('effacerMembre : éteinte, rien ; origine, raison et membre vérifiés', () => {
    const avant = dump(TECHNIQUES);
    const appel = (extra) => env.withDb((db) => effacerMembre(db, {
      memberId: 1, origine: 'depart', raison: 'départ', now: MAINTENANT, ...extra
    }));

    assert.deepEqual(appel(), { fait: false, motif: 'eteint' });
    assert.deepEqual(dump(TECHNIQUES), avant);

    allumer();
    assert.throws(() => appel({ origine: 'autre' }), /Origine/);
    assert.throws(() => appel({ raison: ' ' }), /raison/);
    assert.throws(() => appel({ memberId: 99 }), /Membre inconnu/);
    assert.throws(() => appel({ simulation: true }), /aperçu/);

    assert.equal(appel().fait, true);
    verifierEfface();
    verifierJournal('depart', null);
    // Deuxième passage : plus rien à changer dans les entrées techniques.
    const apres = dump(TECHNIQUES.filter((t) => t !== 'cf_effacements'));
    const second = env.withDb((db) => effacerMembre(db, {
      memberId: 1, origine: 'depart', raison: 'départ', now: new Date(MAINTENANT.getTime() + 1000)
    }));

    assert.ok(Object.values(second.comptes.technique).every((n) => n === 0), JSON.stringify(second.comptes));
    assert.deepEqual(dump(Object.keys(apres)), apres);
  });

  test('aperçu : rien d\'écrit, même fonction éteinte', () => {
    const avant = dump(TECHNIQUES);
    const apercu = lancer();

    assert.equal(apercu.simulation, true);
    assert.equal(apercu.ecrit, false);
    assert.equal(apercu.fonction_allumee, false);
    assert.equal(apercu.comptes.lines, 1);
    assert.equal(apercu.comptes.technique.hk_tool_actions, 1);
    assert.match(apercu.jeton, /^[0-9a-f]{16}$/);
    assert.ok(!/ZEBRE|@/.test(JSON.stringify(apercu)));
    assert.deepEqual(dump(TECHNIQUES), avant);
    assert.equal(lancer().jeton, apercu.jeton);
  });

  test('refus : éteinte, sans jeton ni sauvegarde, jeton périmé, sauvegarde absente, incomplète ou la base même', () => {
    const { jeton } = lancer();
    const avant = dump(TECHNIQUES);
    const sauvegarde = copie();

    assert.throws(() => lancer('--apply', '--jeton', jeton, '--sauvegarde', sauvegarde), /éteinte/);
    allumer();
    assert.throws(() => lancer('--apply', '--jeton', jeton), /--sauvegarde/);
    assert.throws(() => lancer('--apply', '--sauvegarde', sauvegarde), /--jeton/);
    assert.throws(() => lancer('--apply', '--jeton', 'x', '--sauvegarde', sauvegarde), /Jeton différent/);
    assert.throws(() => lancer('--apply', '--jeton', jeton, '--sauvegarde', join(env.dir, 'non')), /introuvable/);
    assert.throws(() => lancer('--apply', '--jeton', jeton, '--sauvegarde', env.dbFile), /la base elle-même/);
    assert.throws(() => executer(['--db', env.dbFile, '--membre', 'Alex'], MAINTENANT), /--raison/);
    assert.throws(() => executer(['--db', env.dbFile, '--membre', 'Nul', '--raison', 'r'], MAINTENANT), /inconnu/);

    const incomplete = copie('incomplete.sqlite');
    const db = new DatabaseSync(incomplete);

    db.exec("DELETE FROM hk_tool_actions WHERE action_key = 'a-1-vieux'");
    db.close();
    assert.throws(() => lancer('--apply', '--jeton', jeton, '--sauvegarde', incomplete), /ne contient pas/);

    assert.deepEqual(dump(TECHNIQUES), avant);
    assert.equal(env.lignes('SELECT COUNT(*) AS n FROM hk_conversation_log WHERE conversation_member_id = 1')[0].n, 1);
  });

  test('appliqué : mêmes effets que la demande écrite, autres inchangés ; rejouer le jeton est refusé', () => {
    allumer();
    const { jeton } = lancer();
    const sauvegarde = copie();
    const avant = autres();
    const resultat = lancer('--apply', '--jeton', jeton, '--sauvegarde', sauvegarde);

    assert.equal(resultat.ecrit, true);
    verifierEfface();
    verifierJournal('admin', null);
    assert.deepEqual(autres(), avant);
    assert.throws(() => lancer('--apply', '--jeton', jeton, '--sauvegarde', sauvegarde), /Jeton différent/);
    assert.equal(lancer().comptes.lines, 0);
  });
});

test('la vraie base est refusée sans --vraie-base', () => {
  assert.throws(() => executer(['--db', '/app/data/housekeeper.sqlite', '--membre', 'Alex', '--raison', 'r']),
    /vraie base|introuvable/);
});
