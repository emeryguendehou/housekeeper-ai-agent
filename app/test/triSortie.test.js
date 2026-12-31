// E07 story 7.1 (fonction tri_sortie) : un message du groupe écarté par le filtre ne ressort plus du journal, ni vers
// Gemini (conversation au groupe et en privé, search_history, boucle proactive), ni vers Langfuse. Faux Gemini qui
// garde chaque corps envoyé, faux envoi WhatsApp, base temporaire. Aucun réseau, numéros et phrases inventés.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TRI_SORTIE_SWITCH, buildWeekContext, messageRef, searchHistory, triDuGroupe
} from '../src/conversationMemory.js';
import { nettoyerTexte } from '../src/langfuse.js';
import { lireFil } from '../src/noyau/fil.js';
import {
  ALEX_LID, GROUP, NOW, CHRIS, agent, groupe, preparer, prive, secondes
} from './agentBoucleHelpers.js';

// Témoins : « écarté » ne doit sortir nulle part, « retenu » doit rester.
const ECARTE_AUTRE = 'ZEBREECARTEAUTRE';
const ECARTE_MOI = 'ZEBREECARTEMOI';
const RETENU = 'ZEBRERETENU';
const HIER = '2026-12-28T10:00:00.000Z';
// Plus vieux que les 7 jours joints d'office : seul search_history peut le retrouver.
const VIEUX = '2026-12-10T10:00:00.000Z';

let env;

beforeEach(async () => {
  env = await preparer({ catalogue: ['agent_proactif', 'demandes'], allumees: ['agent_proactif'] });
});

afterEach(async () => {
  await env.fermer();
});

const allumer = (nom, on = true) =>
  env.run('UPDATE sw_fonctions SET allumee = ? WHERE nom = ?', on ? 1 : 0, nom);

let numero = 0;

// Message du groupe sans mention ni mot du ménage : il passe G0 à G3 et le filtre l'écarte.
function bavardage(qui, texte) {
  numero += 1;

  return {
    key: { remoteJid: GROUP, fromMe: false, id: `BAV${numero}`, participant: qui },
    messageTimestamp: secondes(),
    message: { conversation: texte }
  };
}

function adresse(qui, texte) {
  numero += 1;

  return { ...groupe(`ADR${numero}`, texte), key: { remoteJid: GROUP, fromMe: false, id: `ADR${numero}`, participant: qui } };
}

const envoyer = (runtime, message) => runtime.handleMessage(
  message, message.message.conversation ?? message.message.extendedTextMessage.text
);

const corps = (calls) => JSON.stringify(calls.generate);

// Le parcours complet : bavardage écarté et message retenu de Chris, bavardage écarté d'Alex, puis une question au
// groupe et une en privé avec search_history, puis la boucle proactive (privé d'Alex et groupe).
async function parcours() {
  // La recherche ne porte pas les témoins : ses arguments repartent au modèle.
  const chercher = { calls: [{ name: 'search_history', args: { query: 'film concert aider' } }] };
  const { runtime, calls, queue } = agent(env, []);
  const vieux = (ref, texte) => env.run(`INSERT INTO hk_conversation_log
    (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
    VALUES ('group', NULL, 3, ?, ?, ?, ?)`, ref, texte, texte.toLowerCase(), VIEUX);

  env.run("INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, 'x', 'traité')",
    `${GROUP}:ANCIEN`, GROUP);
  vieux(messageRef('in', GROUP, 'ANCIEN'), `${RETENU}VIEUX qui peut m'aider ?`);
  vieux(messageRef('in', GROUP, 'JAMAIS'), `un film ${ECARTE_AUTRE} et un concert ${ECARTE_MOI}`);

  // La table wa_entree existe : l'agent l'a créée au démarrage.
  await envoyer(runtime, bavardage(CHRIS, `le film ${ECARTE_AUTRE} était drôle`));
  await envoyer(runtime, adresse(CHRIS, `${RETENU} qui peut m'aider ?`));
  await envoyer(runtime, bavardage(ALEX_LID, `le concert ${ECARTE_MOI} était long`));

  queue.push(chercher, { text: 'Voilà.' });
  await envoyer(runtime, adresse(ALEX_LID, 'tu retrouves ça ?'));
  queue.push(chercher, { text: 'Voilà.' });
  await envoyer(runtime, prive('PRIVE1', 'et ici tu retrouves quoi ?'));

  const conversations = calls.generate.length;

  env.run(`INSERT INTO ag_pilotage (cible, etat, mis_a_jour) VALUES ('m1', 'a_blanc', 'x'), ('groupe', 'a_blanc', 'x')
    ON CONFLICT(foyer_id, cible) DO UPDATE SET etat = excluded.etat`);
  env.run(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before,
    state_ref, body, created_by, status, created_at, updated_at) VALUES
    ('ob:essai:p', 'dishwasher', 'turn_nudge', 'member', 1, '2026-12-29', '10:00', 's', 'Lave-vaisselle.', 'scheduler',
     'planned', 'x', 'x'),
    ('ob:essai:g', 'bins', 'turn_nudge', 'group', NULL, '2026-12-29', '10:00', 's', 'Poubelles.', 'scheduler',
     'planned', 'x', 'x')`);
  await runtime.reflechir();

  return { calls, conversations };
}

// Corps où un témoin « écarté » apparaît, avec leur rang.
const fuites = (calls, temoin) =>
  calls.generate.map((c, rang) => [JSON.stringify(c), rang]).filter(([c]) => c.includes(temoin)).map(([, r]) => r);

test('nom de l\'interrupteur : celui de la fonction tri_sortie du catalogue', async () => {
  const { chargerFonctions } = await import('../src/fonctions.js');

  assert.deepEqual(chargerFonctions().find((f) => f.nom === 'tri_sortie').anciens, [TRI_SORTIE_SWITCH]);
});

for (const contexte of [false, true]) {
  describe(`tri_sortie, contexte_complet ${contexte ? 'allumée' : 'éteinte'}`, () => {
    beforeEach(() => allumer('contexte_complet', contexte));

    test('éteinte : le message écarté ressort (la fuite que la fonction ferme)', async () => {
      allumer('tri_sortie', false);
      const { calls } = await parcours();

      assert.ok(fuites(calls, ECARTE_AUTRE).length > 0, 'fuite attendue fonction éteinte');
    });

    test('allumée : le message écarté n\'apparaît dans aucun corps envoyé, le retenu reste', async () => {
      allumer('tri_sortie');
      const { calls, conversations } = await parcours();

      // Le journal local l'a bien gardé : c'est la sortie qui est fermée.
      assert.equal(env.lignes(`SELECT id FROM hk_conversation_log WHERE text LIKE '%${ECARTE_AUTRE}%'`).length, 2);
      assert.equal(env.lignes(`SELECT id FROM hk_conversation_log WHERE text LIKE '%${ECARTE_MOI}%'`).length, 2);

      // Conversations (dont search_history au groupe et en privé) et boucle proactive ont bien appelé le modèle.
      assert.ok(conversations >= 5, `conversations ${conversations}`);
      assert.ok(calls.generate.length >= conversations + 2, `boucle ${calls.generate.length - conversations}`);

      assert.deepEqual(fuites(calls, ECARTE_AUTRE), []);
      assert.deepEqual(fuites(calls, ECARTE_MOI), []);
      assert.ok(corps(calls).includes(RETENU));

      // Le résultat de search_history est bien revenu au modèle, avec le message retenu.
      const resultats = calls.generate.flatMap((c) => c.contents.flatMap((t) => t.parts))
        .filter((p) => p.functionResponse?.name === 'search_history')
        .map((p) => JSON.stringify(p.functionResponse.response));

      assert.ok(resultats.length >= 2);
      assert.ok(resultats.every((r) => r.includes(RETENU) && !r.includes('ZEBREECARTE')));

      // La boucle proactive a lu le fil du groupe avec le message retenu.
      assert.ok(calls.generate.slice(conversations).some((c) => JSON.stringify(c).includes(RETENU)));
    });
  });
}

describe('tri_sortie : ce qui reste et ce qui sort', () => {
  const ajouter = (scope, membre, auteur, ref, texte) => env.run(`INSERT INTO hk_conversation_log
    (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, scope, membre, auteur, ref, texte, texte.toLowerCase(), HIER);
  const lire = (base) => ({
    semaine: base((db) => buildWeekContext(db, { isGroup: true, nowMs: Date.parse(NOW) }))?.text ?? '',
    fil: base((db) => lireFil(db, { isGroup: true, memberId: 1, now: new Date(NOW) }))?.text ?? ''
  });

  beforeEach(() => {
    // Table d'avant E01, créée par l'agent au démarrage (aucun agent démarré ici).
    env.run(`CREATE TABLE IF NOT EXISTS agent_processed (message_key TEXT PRIMARY KEY, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    env.run(`INSERT INTO wa_entree (message_id, chat, recu_le, etat) VALUES (?, ?, 'x', 'écarté')`,
      `${GROUP}:RETENU-E01`, GROUP);
    env.run(`INSERT INTO agent_processed (message_key, status, created_at, updated_at)
      VALUES (?, 'done', 'x', 'x')`, `${GROUP}:RETENU-AVANT`);
  });

  test('retenus (wa_entree, agent_processed), agent, ✅, bouton, réaction : gardés ; le reste : non', async () => {
    ajouter('group', null, 3, messageRef('in', GROUP, 'RETENU-E01'), 'ligne retenue depuis E01');
    ajouter('group', null, 3, messageRef('in', GROUP, 'RETENU-AVANT'), 'ligne retenue avant E01');
    ajouter('group', null, null, messageRef('bot', GROUP, 'REPONSE#0'), 'ligne de l\'agent');
    ajouter('group', null, null, 'ok:abc', 'ligne coche');
    ajouter('group', null, 2, 'btn:abc', 'ligne bouton');
    ajouter('group', null, 2, 'rea:abc', 'ligne réaction');
    ajouter('group', null, 3, messageRef('in', GROUP, 'JAMAIS-RETENU'), 'ligne ecartee');
    ajouter('group', null, 3, null, 'ligne sans reference');
    // Même identifiant dans une autre conversation : pas de correspondance.
    ajouter('group', null, 3, messageRef('in', '120363000000000001@g.us', 'RETENU-E01'), 'ligne autre groupe');

    allumer('tri_sortie');
    const { semaine, fil } = lire(env.withDb);

    for (const texte of [semaine, fil]) {
      for (const attendu of ['retenue depuis E01', 'retenue avant E01', 'de l\'agent', 'ligne coche', 'ligne bouton',
        'ligne réaction']) assert.ok(texte.includes(attendu), attendu);
      for (const absent of ['ligne ecartee', 'sans reference', 'autre groupe']) assert.ok(!texte.includes(absent), absent);
    }

    const trouve = env.withDb((db) => searchHistory(db, {
      isGroup: false, memberId: 1, query: 'ligne', nowMs: Date.parse(NOW)
    }));

    assert.equal(trouve.resultats.length, 6);

    allumer('tri_sortie', false);
    assert.equal(env.withDb((db) => triDuGroupe(db)), null);
    assert.ok(lire(env.withDb).semaine.includes('ligne ecartee'));
  });

  test('la limite de recherche porte sur les lignes gardées', () => {
    // 600 lignes écartées, plus récentes que la seule ligne retenue (la recherche lit 500 candidats par fenêtre).
    env.withDb((db) => {
      const insert = db.prepare(`INSERT INTO hk_conversation_log
        (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
        VALUES ('group', NULL, 3, ?, 'mot ecarte', 'mot ecarte', ?)`);

      db.exec('BEGIN');
      for (let i = 0; i < 600; i += 1) insert.run(`x${i}`, '2026-12-28T12:00:00.000Z');
      db.exec('COMMIT');
    });
    ajouter('group', null, 3, messageRef('in', GROUP, 'RETENU-E01'), 'mot retenu');
    allumer('tri_sortie');

    const trouve = env.withDb((db) => searchHistory(db, {
      isGroup: true, query: 'mot', nowMs: Date.parse(NOW)
    }));

    assert.deepEqual(trouve.resultats.map((r) => r.extrait), ['mot retenu']);
  });

  test('sans les tables d\'entrée, aucune ligne de membre ne sort', () => {
    ajouter('group', null, 3, messageRef('in', GROUP, 'RETENU-E01'), 'ligne retenue');
    ajouter('group', null, null, 'bot1', 'ligne de l\'agent');
    allumer('tri_sortie');
    env.run('DROP TABLE wa_entree');
    env.run('DROP TABLE agent_processed');

    const { semaine } = lire(env.withDb);

    assert.ok(semaine.includes('ligne de l\'agent') && !semaine.includes('ligne retenue'));
  });

  test('Langfuse : les deux en-têtes de fil d\'un groupe sont retirés', () => {
    ajouter('group', null, null, 'bot1', 'ZEBREHISTORIQUE');
    const { semaine, fil } = lire(env.withDb);

    for (const bloc of [semaine, fil]) {
      assert.ok(bloc.includes('ZEBREHISTORIQUE'));

      const sorti = nettoyerTexte(`Conversation de groupe autorisée.\n\n${bloc}\n\nMessage reçu :\nsalut`, { groupe: true });

      assert.equal(sorti, 'Conversation de groupe autorisée.\n\nMessage reçu :\nsalut');
    }
  });
});
