// Envoi par l'agent proactif : une cible « actif » (ag_pilotage) voit la décision de la boucle devenir un vrai
// message par le transport existant. Ce fichier prouve :
//  A  retenue puis envoi (un message, lignes couvertes « sent » avec le même message_id), retenue qui se termine, heure
//     voulue, report, silence des seuls rappels répétés, lignes obligatoires jamais tues ;
//  B  repli sur le texte fixe : modèle en panne (429, 503), réponse invalide, délai dépassé, garde-fou de la boucle,
//     garde-fou rejoué à l'envoi (fait périmé, pause, budget, jour de fête) ;
//  C  idempotence : deux passages, deux réveils, redémarrage entre la réservation et l'envoi, échec d'envoi ;
//  D  confidentialité entre membres, groupe ;
//  E  un rappel couvert donne les mêmes tours qu'un rappel fixe ;
//  F  regroupement des messages et mode simulation ;
//  G  bornes des retenues (30 minutes après le départ de la ligne, 20 h 00) et gardes propres à l'envoi.
// L'inertie (aucune cible « actif » : mêmes envois qu'avant) est dans agentActivationInertie.test.js.
// Faux Gemini, faux envoi WhatsApp, base temporaire, numéros fictifs. Aucun réseau.

import { after, describe, test } from 'node:test';
import { clesDeSujets } from '../src/noyau/reflexion.js';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

import { verifierEnvoi } from '../src/noyau/envoiAgent.js';
import { estObligatoire } from '../src/noyau/retenue.js';
import { mettreEnPause } from '../src/noyau/demandes.js';
import { loadObligationConfig, loadSentNudges, statesNow } from '../src/obligations.js';
import { rappelPartiPourTour } from '../src/tours/service.js';
import {
  CLE_RETARD, CLE_TEXTILES, GROUP, JID, JOUR, RACINE, RECIPIENT_GAP_ENV, delaiGemini, envoyer, heure, monde
} from './agentActivationHelpers.js';
import { OBLIGATIONS_FILE } from './obligationsHelpers.js';

after(() => rmSync(RACINE, { recursive: true, force: true }));

const TEXTE_AGENT = 'Les textiles t\'attendent, et l\'écart au lave-vaisselle aussi.';
const FIXE_TEXTILES = 'Bonjour Bruno.\nRappel des textiles.';
const FIXE_RETARD = 'Bonjour Bruno.\nÉcart de Bruno au lave-vaisselle.';
const ids = (m) => Object.fromEntries(m.sql('SELECT delivery_key, message_id FROM ob_delivery').map((l) => [l.delivery_key, l.message_id]));
const attendre = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Bruno « actif » avec ses deux lignes du jour (textiles : premier avis ; retard : peut être tu).
function bruno(options = {}) {
  const m = monde({ pilotage: { m2: 'actif' }, ...options });

  m.planterTextilesEtRetard();

  return m;
}

describe('A : retenue puis envoi', () => {
  test('la ligne attend la décision, puis un seul message de l\'agent couvre les deux lignes (même message_id)', async () => {
    const m = bruno();
    const avant = m.emetteur({ hhmm: '10:00' });

    await avant.emetteur.tick();
    assert.deepEqual(avant.envoyes, [], 'retenue : le créneau du matin n\'a pas encore décidé');
    assert.deepEqual(m.statutsOb(), { [CLE_RETARD]: 'planned', [CLE_TEXTILES]: 'planned' });
    assert.deepEqual(m.sql("SELECT 1 FROM ob_delivery_log WHERE event != 'planned'"), [], 'attendre n\'écrit rien');

    const { requetes } = await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    assert.equal(requetes.length, 1);
    assert.equal(m.decisions()[0].refus, null);

    const apres = m.emetteur({ hhmm: '10:06' });

    await apres.emetteur.tick();
    assert.equal(apres.envoyes.length, 1, JSON.stringify([m.statutsOb(), m.decisions()]));
    assert.equal(apres.envoyes[0].jid, JID[2]);
    assert.equal(apres.envoyes[0].texte, `Bonjour Bruno.\n${TEXTE_AGENT}`);
    assert.ok(!apres.envoyes[0].texte.includes(':'), 'aucun deux-points');

    const cleAgent = `ob:agent:decision:${m.decisions()[0].id}`;
    const statuts = m.statutsOb();

    assert.deepEqual(statuts, { [CLE_RETARD]: 'sent', [CLE_TEXTILES]: 'sent', [cleAgent]: 'sent' });

    const messages = ids(m);

    assert.equal(messages[CLE_TEXTILES], apres.envoyes[0].messageId);
    assert.equal(messages[CLE_RETARD], apres.envoyes[0].messageId);
    assert.equal(messages[cleAgent], apres.envoyes[0].messageId);

    const [ligne] = m.agentLignes();

    assert.equal(ligne.obligation, 'agent');
    assert.equal(ligne.kind, 'agent_message');
    assert.equal(ligne.created_by, 'agent');
    assert.equal(ligne.state_ref, `decision|${m.decisions()[0].id}`);
    assert.equal(ligne.body, TEXTE_AGENT);
    assert.equal(m.sql("SELECT 1 FROM ob_delivery_log WHERE event = 'reserved' AND reason = 'agent'").length, 3);
    assert.equal(m.sql("SELECT 1 FROM ob_delivery_log WHERE event = 'sent'").length, 3);
  });

  test('rien de prévu : l\'agent écrit de lui-même, le message part une fois', async () => {
    const m = monde({ pilotage: { m2: 'actif' } });
    const texte = 'Les poubelles attendent encore, veux tu que je te le rappelle plus tard';
    const { requetes } = await m.reflechir({
      hhmm: '10:05', script: [{ decision: { decision: 'envoyer', raison: 'Utile.', sujets: [], faits: [], texte } }]
    });

    assert.equal(requetes.length, 1);
    assert.equal(m.decisions()[0].declencheur, 'initiative_matin');
    assert.equal(m.decisions()[0].refus, null);

    const passage = m.emetteur({ hhmm: '10:06' });

    await passage.emetteur.tick();
    await passage.emetteur.tick();
    assert.equal(passage.envoyes.length, 1, JSON.stringify([m.statutsOb(), m.decisions()]));
    assert.equal(passage.envoyes[0].jid, JID[2]);
    assert.equal(passage.envoyes[0].texte, `Bonjour Bruno.\n${texte}`);
    assert.deepEqual(m.statutsOb(), { [`ob:agent:decision:${m.decisions()[0].id}`]: 'sent' });
  });

  test('après la déclaration d\'un autre : le message part une fois ; un second, décidé avant, ne part pas', async () => {
    const m = monde({ pilotage: { m2: 'actif' } });
    const ecrire = (texte, extra = {}) => ({ decision: { decision: 'envoyer', raison: 'Utile.', sujets: [], faits: [], texte, ...extra } });

    await m.reflechir({ hhmm: '10:05', script: [ecrire('Un petit mot pour la suite', { heure: '18:00' })] });
    await m.reflechir({ hhmm: '12:00', script: [ecrire('La serpillière peut passer')], evenements: [{ type: 'declaration', auteur: 1 }] });
    assert.deepEqual(m.decisions().map((d) => [d.decision, d.refus]), [['envoyer', null]], 'le message du matin attend son heure');

    // Comme si la seconde avait été décidée malgré tout : le transport n'en laisse partir qu'une.
    m.sql(`INSERT INTO ag_decisions (cle, member_id, declencheur, decision, raison, texte, sujets_json, faits_json,
      modele, repli, cree_le) VALUES ('evenement:essai:m2', 2, 'initiative_declaration', 'envoyer', 'Utile.',
      'La serpillière peut passer', '[]', '[]', 'm', 0, ?)`, new Date(`${JOUR}T12:00:00+01:00`).toISOString());

    const midi = m.emetteur({ hhmm: '12:01' });

    await midi.emetteur.tick();
    await midi.emetteur.tick();
    assert.equal(midi.envoyes.length, 1, JSON.stringify(m.decisions()));
    assert.equal(midi.envoyes[0].texte, 'Bonjour Bruno.\nLa serpillière peut passer');

    const soir = m.emetteur({ hhmm: '18:01' });

    await soir.emetteur.tick();
    assert.deepEqual(soir.envoyes, []);
    assert.match(m.decisions()[0].refus, /deja_ecrit_ce_jour/);
  });

  test('idempotence : deux passages et deux réveils n\'envoient rien de plus', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });
    await m.emetteur({ hhmm: '10:06' }).emetteur.tick();

    const avant = m.instantane();
    const decisionsAvant = JSON.stringify(m.decisions());
    const second = m.emetteur({ hhmm: '10:20' });

    await second.emetteur.tick();
    await second.emetteur.tick();
    const reveil = await m.reflechir({ hhmm: '10:21', script: [envoyer('Autre texte.')] });

    await m.emetteur({ hhmm: '10:22' }).emetteur.tick();

    assert.deepEqual(second.envoyes, []);
    assert.equal(reveil.requetes.length, 0, 'le créneau a déjà décidé');
    assert.equal(m.instantane(), avant);
    assert.equal(JSON.stringify(m.decisions()), decisionsAvant);
    assert.equal(m.agentLignes().length, 1);
  });

  test('sans décision, la retenue finit à 10 h 30 et les textes fixes partent comme avant', async () => {
    const m = bruno();

    const t = m.emetteur({ hhmm: '10:00' });

    for (const hhmm of ['10:00', '10:15', '10:29']) {
      t.aller(hhmm);
      await t.emetteur.tick();
      assert.deepEqual(t.envoyes, [], hhmm);
    }

    assert.deepEqual(m.sql("SELECT 1 FROM ob_delivery_log WHERE event != 'planned'"), []);

    const tard = t;

    tard.aller('10:30');
    await tard.emetteur.tick();
    assert.deepEqual(tard.envoyes.map((e) => e.texte).sort(), [FIXE_RETARD, FIXE_TEXTILES].sort());
    assert.deepEqual(m.agentLignes(), []);
    assert.deepEqual(m.statutsOb(), { [CLE_RETARD]: 'sent', [CLE_TEXTILES]: 'sent' });
  });

  test('réflexion en cours : retenue 30 minutes au plus, puis les textes fixes', async () => {
    const m = bruno();

    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m2`, membre: 2, enCours: true, cree: heure(JOUR, '10:00').toISOString() });

    const attente = m.emetteur({ hhmm: '10:15' });

    await attente.emetteur.tick();
    assert.deepEqual(attente.envoyes, []);

    const fin = m.emetteur({ hhmm: '10:31' });

    await fin.emetteur.tick();
    assert.equal(fin.envoyes.length, 2);
    assert.deepEqual(m.agentLignes(), []);
  });

  test('heure voulue par l\'agent : rien avant, le message à l\'heure, jamais deux fois', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT, { extra: { heure: '10:40' } })] });

    const a = m.emetteur({ hhmm: '10:06' });

    for (const hhmm of ['10:06', '10:39']) {
      a.aller(hhmm);
      await a.emetteur.tick();
      assert.deepEqual(a.envoyes, [], hhmm);
    }

    a.aller('10:40');
    await a.emetteur.tick();
    assert.equal(a.envoyes.length, 1);
    assert.equal(a.envoyes[0].texte, `Bonjour Bruno.\n${TEXTE_AGENT}`);
  });

  test('décision envoyer jamais consommée : après 30 minutes de plus, les textes fixes partent', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT, { extra: { heure: '10:40' } })] });

    const t = m.emetteur({ hhmm: '11:10' });

    await t.emetteur.tick();
    // L'heure d'envoi est passée de plus de 30 minutes : le message de l'agent ne part plus, les textes fixes si.
    assert.deepEqual(t.envoyes.map((e) => e.texte).sort(), [FIXE_RETARD, FIXE_TEXTILES].sort());
    assert.deepEqual(m.agentLignes(), []);
  });

  test('reporter à 11 h : les lignes attendent cette heure, puis partent avec leur texte fixe', async () => {
    const m = bruno();

    await m.reflechir({
      hhmm: '10:05',
      script: [() => ({ decision: { decision: 'reporter', raison: 'Plus tard.', sujets: [], faits: [], heure: '11:00' } })]
    });
    assert.equal(m.decisions()[0].refus, null, 'la décision est valide');

    // Sans sujet nommé, le report ne retient rien : les lignes suivent leur route (retenue d'un créneau déjà vu : aucune).
    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 2);

    const m2 = bruno();

    m2.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m2`, membre: 2, decision: 'reporter', sujets: [CLE_RETARD], heureDite: '11:00', faits: []
    });

    const avant = m2.emetteur({ hhmm: '10:50' });

    await avant.emetteur.tick();
    assert.deepEqual(avant.envoyes.map((e) => e.texte), [FIXE_TEXTILES], 'seule la ligne reportée attend');
    assert.equal(m2.statutsOb()[CLE_RETARD], 'planned');

    const apres = m2.emetteur({ hhmm: '11:00' });

    await apres.emetteur.tick();
    assert.deepEqual(apres.envoyes.map((e) => e.texte), [FIXE_RETARD]);
  });

  test('se taire : le rappel répété est écarté (tu_par_agent), jamais replanifié, sans message', async () => {
    const m = bruno();

    m.sql("UPDATE ob_delivery SET status = 'expired' WHERE delivery_key = ?", CLE_TEXTILES);
    await m.reflechir({
      hhmm: '10:05',
      script: [() => ({ decision: { decision: 'se_taire', raison: 'Rien de neuf.', sujets: [CLE_RETARD], faits: [] } })]
    });
    assert.equal(m.decisions()[0].refus, null);

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, []);
    assert.equal(m.statutsOb()[CLE_RETARD], 'skipped:tu_par_agent');
    assert.equal(m.sql("SELECT 1 FROM ob_delivery_log WHERE delivery_key = ? AND event = 'skipped' AND reason = 'tu_par_agent'", CLE_RETARD).length, 1);

    const plus_tard = m.emetteur({ hhmm: '15:00' });

    await plus_tard.emetteur.tick();
    assert.deepEqual(plus_tard.envoyes, []);
    assert.equal(m.statutsOb()[CLE_RETARD], 'skipped:tu_par_agent');
  });

  test('une ligne obligatoire n\'est jamais tue, même si une décision (invalide) la nomme', async () => {
    const m = bruno();

    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m2`, membre: 2, decision: 'se_taire', sujets: [CLE_TEXTILES, CLE_RETARD] });

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(m.statutsOb()[CLE_TEXTILES], 'sent', 'premier avis : part comme avant');
    assert.equal(m.statutsOb()[CLE_RETARD], 'skipped:tu_par_agent', 'seul le rappel répété est tu');
    assert.deepEqual(t.envoyes.map((e) => e.texte), [FIXE_TEXTILES]);
  });

  test('un message qui ne nomme pas la tâche couverte est refusé, le texte fixe part', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer('Voici ce qui est prévu pour le ménage.')] });
    assert.equal(m.decisions()[0].refus, 'sujet_pas_dit');

    const t = m.emetteur({ hhmm: '10:40' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes.map((e) => e.texte).sort(), [FIXE_RETARD, FIXE_TEXTILES].sort());
    assert.deepEqual(m.agentLignes(), []);
  });

  test('se_taire avec une heure à venir veut dire plus tard : la décision devient un report', async () => {
    const m = bruno();

    await m.reflechir({
      hhmm: '10:05',
      script: [() => ({ decision: { decision: 'se_taire', raison: 'Trop tôt.', heure: '12:00', sujets: [CLE_RETARD], faits: [] } })]
    });
    assert.equal(m.decisions()[0].decision, 'reporter');
    await m.emetteur({ hhmm: '10:06' }).emetteur.tick();
    assert.equal(m.statutsOb()[CLE_RETARD], 'planned');
  });

  test('un silence n\'est appliqué qu\'à l\'heure de la ligne, et une décision plus récente le remplace', async () => {
    const m = monde({ pilotage: { m1: 'actif' } });
    const jour = '2026-12-16';
    const rappel = `prod:rappel:${jour}:m1`;

    // Un mercredi : le rappel du grand ménage part à 18 h.
    m.sql("UPDATE ag_pilotage SET mis_a_jour = '2026-12-10T08:00:00.000Z'");
    m.planifierNm(rappel, 'cleaning_reminder', jour, { membre: 'Alex', body: 'Rappel du salon.' });
    m.ecrireDecision({
      cle: `creneau:${jour}:matin:m1`, membre: 1, decision: 'se_taire', sujets: [rappel], cree: heure(jour, '09:50').toISOString()
    });
    await m.emetteur({ jour, hhmm: '10:06' }).emetteur.tick();
    assert.equal(m.statutsNm()[rappel], 'planned', 'avant 18 h, rien n\'est écarté');

    m.ecrireDecision({
      cle: `creneau:${jour}:soir:m1`, membre: 1, sujets: [rappel], texte: 'Pense au salon.', cree: heure(jour, '17:50').toISOString()
    });

    const t = m.emetteur({ jour, hhmm: '18:01' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes.map((e) => e.texte), ['Bonjour Alex.\nPense au salon.'], JSON.stringify(m.decisions()));
    assert.equal(m.statutsNm()[rappel], 'sent');
  });

  test('clés de sujet mal recopiées : retrouvées, les inconnues restent telles quelles', () => {
    const prevus = [{ cle: 'prod:remind:2026-12-30:m2' }, { cle: 'ob:shutters:eve:2026-12-31:m2' }];

    assert.deepEqual(clesDeSujets([
      'sujet prod:remind:2026-12-30:m2', '[sujet ob:shutters:eve:2026-12-31:m2, obligatoire]',
      'shutters:eve:2026-12-31:m2', 'inconnu:1'
    ], prevus), ['prod:remind:2026-12-30:m2', 'ob:shutters:eve:2026-12-31:m2', 'inconnu:1']);
  });

  test('présentation : une décision se_taire ne l\'écarte pas', async () => {
    const m = monde({ pilotage: { m3: 'actif' }, sansPresentation: ['Chris'] });

    m.planifierNm(`prod:presentation:${JOUR}:m3`, 'introduction', JOUR, { membre: 'Chris', body: 'Bonjour Chris, je suis l\'agent du foyer.' });
    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m3`, membre: 3, decision: 'se_taire', sujets: [`prod:presentation:${JOUR}:m3`] });
    await m.emetteur({ hhmm: '10:06' }).emetteur.tick();

    assert.notEqual(m.statutsNm()[`prod:presentation:${JOUR}:m3`], 'skipped:tu_par_agent');
  });

  test('table des lignes qui peuvent être tues : seulement les rappels répétés et les initiatives', () => {
    for (const kind of ['cleaning_reminder', 'turn_relance', 'turn_partial', 'retard_alert', 'initiative']) {
      assert.equal(estObligatoire('ob_delivery', { kind }), false, kind);
    }

    for (const kind of [
      'introduction', 'cleaning_assignment', 'cleaning_announcement', 'calendar_reminder', 'weekly_planning',
      'agreement_request', 'agreement_result', 'replacement_request', 'replacement_group', 'replacement_result',
      'replacement_closed', 'agent_message', 'attestation_notice'
    ]) {
      assert.equal(estObligatoire('ob_delivery', { kind }), true, kind);
    }

    assert.equal(estObligatoire('ob_delivery', { kind: 'turn_nudge', obligation: 'laundry', state_ref: 'x' }), true);
  });

  test('un rappel demandé est couvert : la demande est faite, la ligne et le message partagent le message_id', async () => {
    const m = monde({ pilotage: { m2: 'actif' } });
    const { cle, numero } = m.planterRappelDemande(JOUR, 'Sors les poubelles.');

    await m.reflechir({ hhmm: '10:05', script: [envoyer('Pense aux poubelles.')] });
    assert.equal(m.decisions()[0].refus, null, JSON.stringify(m.decisions()));

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);
    assert.equal(t.envoyes[0].texte, 'Bonjour Bruno.\nPense aux poubelles.');
    assert.equal(m.statutsOb()[cle], 'sent');
    assert.equal(ids(m)[cle], t.envoyes[0].messageId);
    assert.equal(m.sql('SELECT etat FROM ag_demandes WHERE id = ?', numero)[0].etat, 'faite');
  });

  test('rappel du grand ménage (grand ménage, jamais écarté) et veille des volets couverts en un seul message', async () => {
    const m = monde({ pilotage: { m3: 'actif' } });
    const jour = '2026-12-16';

    // Ce mercredi précède la date de mise en « actif » des autres essais : la cible l'est depuis le début du mois.
    m.sql("UPDATE ag_pilotage SET mis_a_jour = '2026-12-10T08:00:00.000Z'");

    m.planifierNm(`prod:rappel:${jour}:m3`, 'cleaning_reminder', jour, {
      membre: 'Chris',
      body: '🔔 Chris, petit rappel pour le grand ménage, tu t\'occupes des espaces communs, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce message.'
    });
    m.planterVolets(jour, { kinds: ['calendar_reminder'] });

    const avant = m.emetteur({ jour, hhmm: '17:55' });

    await avant.emetteur.tick();
    assert.deepEqual(avant.envoyes, [], 'retenue du créneau du soir');

    await m.reflechir({ jour, hhmm: '18:00', script: [envoyer('Tes espaces communs et les volets t\'attendent.')] });
    assert.equal(m.decisions()[0].refus, null, JSON.stringify(m.decisions()));

    const t = m.emetteur({ jour, hhmm: '18:01' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1, JSON.stringify([t.journal, t.envoyes.map((e) => e.texte), m.statutsNm(), m.statutsOb()]));
    assert.equal(t.envoyes[0].jid, JID[3]);
    assert.equal(t.envoyes[0].texte, 'Bonjour Chris.\nTes espaces communs et les volets t\'attendent.');
    assert.ok(Object.values(m.statutsNm()).every((s) => s === 'sent'));
    assert.ok(Object.values(m.statutsOb()).every((s) => s === 'sent'));

    const messages = new Set([...m.sql('SELECT message_id FROM nm_delivery'), ...m.sql('SELECT message_id FROM ob_delivery')].map((l) => l.message_id));

    assert.equal(messages.size, 1, 'un seul message_id sur toutes les lignes');
  });
});

describe('B : repli sur le texte fixe', () => {
  async function repli(script, { env } = {}) {
    const m = bruno();
    const anciens = process.env.HOUSEKEEPER_CONVERSATION_FILE;

    if (env) process.env.HOUSEKEEPER_CONVERSATION_FILE = env;

    try {
      await m.reflechir({ hhmm: '10:05', script });
    } finally {
      if (anciens === undefined) delete process.env.HOUSEKEEPER_CONVERSATION_FILE;
      else process.env.HOUSEKEEPER_CONVERSATION_FILE = anciens;
    }

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();

    return { m, t };
  }

  const fixes = ({ t, m }) => {
    assert.deepEqual(t.envoyes.map((e) => e.texte).sort(), [FIXE_RETARD, FIXE_TEXTILES].sort(), JSON.stringify(m.decisions()));
    assert.deepEqual(m.agentLignes(), []);
    assert.deepEqual(m.statutsOb(), { [CLE_RETARD]: 'sent', [CLE_TEXTILES]: 'sent' });
  };

  test('modèle en panne (429, puis 503) : les textes fixes partent, la décision est un repli', async () => {
    for (const status of [429, 503]) {
      const essai = await repli([{ status }, { status }, { status }, { status }]);

      assert.equal(essai.m.decisions()[0].decision, null);
      assert.equal(essai.m.decisions()[0].repli, 1);
      assert.equal(essai.m.decisions()[0].raison, `panne_${status}`);
      fixes(essai);
    }
  });

  test('réponse en JSON invalide ou sans texte : les textes fixes partent', async () => {
    const invalide = await repli([{ text: 'pas du json' }]);

    assert.equal(invalide.m.decisions()[0].raison, 'json_invalide');
    fixes(invalide);

    const sansTexte = await repli([() => ({ decision: { decision: 'envoyer', raison: 'Sans texte.' } })]);

    assert.equal(sansTexte.m.decisions()[0].repli, 1);
    fixes(sansTexte);
  });

  test('délai dépassé : le modèle ne répond pas, les textes fixes partent', async () => {
    const attendreLeDelai = (requete, init) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('délai'), { name: 'AbortError' })));
    });
    const essai = await repli([attendreLeDelai, attendreLeDelai], { env: delaiGemini(1000) });

    assert.equal(essai.m.decisions()[0].decision, null);
    assert.equal(essai.m.decisions()[0].repli, 1);
    fixes(essai);
  });

  test('garde-fou de la boucle (deux-points dans le texte) : décision refusée, textes fixes', async () => {
    const essai = await repli([envoyer('Attention : textiles.')]);

    assert.match(essai.m.decisions()[0].refus, /deux_points/);
    fixes(essai);
  });

  test('texte de l\'agent avec un prénom ou une date inventés : refusé, textes fixes', async () => {
    const essai = await repli([envoyer('Chris a oublié le 3 janvier.')]);

    assert.ok(essai.m.decisions()[0].refus);
    fixes(essai);
  });

  test('à l\'envoi, un fait devenu faux (texte d\'une ligne changé) : refus rejoué, repli, textes fixes à jour', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });
    m.sql('UPDATE ob_delivery SET body = ? WHERE delivery_key = ?', 'Rappel des textiles, nouvelle version.', CLE_TEXTILES);

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(m.agentLignes(), []);
    assert.equal(m.decisions()[0].repli, 1);
    assert.match(m.decisions()[0].refus, /^envoi\./);
    assert.match(m.decisions()[0].refus, /fait_perime/);
    assert.deepEqual(t.envoyes.map((e) => e.texte).sort(), ['Bonjour Bruno.\nRappel des textiles, nouvelle version.', FIXE_RETARD].sort());

    // Le refus est noté une fois : un autre passage n'y change rien.
    const avant = m.instantane();

    await m.emetteur({ hhmm: '10:20' }).emetteur.tick();
    assert.equal(m.instantane(), avant);
  });

  test('pause demandée après la décision : rien de l\'agent, la pause s\'applique aux lignes comme avant', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });
    m.avecBase((db) => mettreEnPause(db, { memberId: 2, jusqua: '2026-12-28', cle: 'essai:pause', now: heure(JOUR, '10:05') }));

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(m.agentLignes(), []);
    assert.ok(t.envoyes.every((e) => e.texte !== `Bonjour Bruno.\n${TEXTE_AGENT}`));
    assert.equal(m.decisions()[0].repli, 1);

    // Comme sans l'agent : la même pause sur une base sans pilotage donne les mêmes envois.
    const temoin = monde({ pilotage: {} });

    temoin.planterTextilesEtRetard();
    temoin.avecBase((db) => mettreEnPause(db, { memberId: 2, jusqua: '2026-12-28', cle: 'essai:pause', now: heure(JOUR, '10:05') }));

    const sans = temoin.emetteur({ hhmm: '10:06' });

    await sans.emetteur.tick();
    assert.deepEqual(t.envoyes.map((e) => e.texte), sans.envoyes.map((e) => e.texte));
    assert.deepEqual(m.statutsOb(), temoin.statutsOb());
  });

  test('budget de la semaine atteint après la décision : un rappel répété ne part pas par l\'agent', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer('L\'écart au lave-vaisselle t\'attend.', { cles: [CLE_RETARD] })] });
    assert.equal(m.decisions()[0].refus, null);
    m.semerEnvois(2, ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(m.agentLignes(), []);
    assert.match(m.decisions()[0].refus, /envoi\.budget_atteint/);
    assert.equal(m.decisions()[0].repli, 1);
    assert.ok(!t.envoyes.some((e) => e.texte.includes('t\'attend')));
  });

  test('budget atteint avant la réflexion : le rappel répété est tu sans appel au modèle', async () => {
    const m = bruno();

    m.sql("UPDATE ob_delivery SET status = 'expired' WHERE delivery_key = ?", CLE_TEXTILES);
    m.semerEnvois(2, ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);

    const { requetes } = await m.reflechir({ hhmm: '10:05', script: [] });

    assert.equal(requetes.length, 0);
    assert.equal(m.decisions()[0].decision, 'se_taire');

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, []);
    assert.equal(m.statutsOb()[CLE_RETARD], 'skipped:tu_par_agent');
  });

  test('budget atteint : un premier avis de tour couvert part quand même par l\'agent', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer('Les textiles t\'attendent.', { cles: [CLE_TEXTILES] })] });
    m.semerEnvois(2, ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.ok(t.envoyes.some((e) => e.texte === 'Bonjour Bruno.\nLes textiles t\'attendent.'), JSON.stringify([m.decisions(), t.envoyes.map((e) => e.texte)]));
    assert.equal(m.statutsOb()[CLE_TEXTILES], 'sent');
  });

  test('jour de fête : aucun message spontané, ni de l\'agent ni des lignes, rien d\'écrit', async () => {
    const m = bruno({ silence: [JOUR] });

    const { requetes } = await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    assert.equal(requetes.length, 0, 'la boucle ne consulte pas le modèle un jour de fête');
    // Même une décision écrite à la main ne part pas.
    m.ecrireDecision({ cle: 'essai:fete', membre: 2, sujets: [CLE_TEXTILES], texte: TEXTE_AGENT });

    const avant = m.instantane();
    const t = m.emetteur({ hhmm: '11:00' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, []);
    assert.equal(m.instantane(), avant);
  });

  test('les deux premiers jours de l\'an : aucun envoi spontané, avec une cible « actif »', async () => {
    for (const jour of ['2026-12-31', '2027-01-01']) {
      const m = monde({ pilotage: { m2: 'actif', groupe: 'actif' }, silence: [jour] });

      m.planterTextilesEtRetard(jour);
      m.ecrireDecision({ cle: `essai:fete:${jour}`, membre: 2, sujets: [`ob:laundry:nudge:${jour}:m2`], texte: TEXTE_AGENT, cree: heure(jour, '09:50').toISOString() });

      const t = m.emetteur({ jour, hhmm: '11:00' });

      await t.emetteur.tick();
      assert.deepEqual(t.envoyes, [], jour);
      assert.deepEqual(m.agentLignes(), []);
    }
  });
});

describe('C : idempotence et pannes d\'envoi', () => {
  test('redémarrage entre la réservation et l\'envoi : aucun renvoi, toutes les lignes ambiguës', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    const bloque = m.emetteur({ hhmm: '10:06', bloquer: true });

    void bloque.emetteur.tick().catch(() => {});
    await attendre(400);

    const cleAgent = `ob:agent:decision:${m.decisions()[0].id}`;

    assert.deepEqual(m.statutsOb(), { [CLE_RETARD]: 'reserved', [CLE_TEXTILES]: 'reserved', [cleAgent]: 'reserved' });

    // Le processus est mort : un nouvel émetteur reprend.
    const apres = m.emetteur({ hhmm: '10:30' });

    await apres.emetteur.tick();
    await apres.emetteur.tick();
    assert.deepEqual(apres.envoyes, []);
    assert.deepEqual(Object.values(m.statutsOb()), Array(3).fill('ambiguous:interrupted'), JSON.stringify(m.statutsOb()));
    assert.equal(m.agentLignes().length, 1);
  });

  test('échec d\'envoi : toutes les lignes ambiguës, aucun renvoi ni de l\'agent ni du texte fixe', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    const t = m.emetteur({ hhmm: '10:06', echec: () => true });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 0);

    const cleAgent = `ob:agent:decision:${m.decisions()[0].id}`;

    assert.deepEqual(m.statutsOb(), {
      [CLE_RETARD]: 'ambiguous:send_error:TimeoutError',
      [CLE_TEXTILES]: 'ambiguous:send_error:TimeoutError',
      [cleAgent]: 'ambiguous:send_error:TimeoutError'
    });

    const suite = m.emetteur({ hhmm: '10:40' });

    await suite.emetteur.tick();
    assert.deepEqual(suite.envoyes, []);
  });

  test('deux émetteurs en même temps sur la même base : un seul message', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    const a = m.emetteur({ hhmm: '10:06' });
    const b = m.emetteur({ hhmm: '10:06' });

    await Promise.all([a.emetteur.tick(), b.emetteur.tick()]);
    assert.equal(a.envoyes.length + b.envoyes.length, 1);
    assert.equal(m.agentLignes().length, 1);
  });
});

describe('D : confidentialité et groupe', () => {
  test('une décision qui nomme la ligne d\'un autre membre est refusée, rien ne part à cet autre membre par l\'agent', async () => {
    const m = monde({ pilotage: { m1: 'actif' } });

    m.planterTextilesEtRetard();
    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m1`, membre: 1, sujets: [CLE_TEXTILES], texte: 'Les textiles de Bruno t\'attendent.' });

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(m.agentLignes(), []);
    assert.match(m.decisions()[0].refus, /sujet_autre_destinataire/);
    // Bruno n'est pas « actif » : ses lignes partent comme avant, avec leur texte fixe, à lui seul.
    assert.deepEqual(t.envoyes.map((e) => e.jid), [JID[2], JID[2]]);
    assert.ok(t.envoyes.every((e) => !e.texte.includes('t\'attendent')));
  });

  test('une décision du groupe ne couvre aucune ligne privée', async () => {
    const m = monde({ pilotage: { groupe: 'actif' } });

    m.planterTextilesEtRetard();
    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:groupe`, membre: null, sujets: [CLE_TEXTILES], texte: 'Tout le monde est au courant.' });
    await m.emetteur({ hhmm: '10:06' }).emetteur.tick();

    assert.deepEqual(m.agentLignes(), []);
    assert.match(m.decisions()[0].refus, /sujet_autre_destinataire/);
  });

  test('chacun reçoit son message, avec son texte, à son numéro, et le modèle ne voit que ses propres lignes', async () => {
    const m = monde({ pilotage: { m1: 'actif', m2: 'actif' } });
    const alex = m.planterRappelDemande(JOUR, 'ZEBRE-ALEX ouvre les volets.', { membre: 1 });
    const brunoLigne = m.planterRappelDemande(JOUR, 'ZEBRE-BRUNO sors les poubelles.', { membre: 2 });
    const { requetes } = await m.reflechir({
      hhmm: '10:05', script: [envoyer('Pense aux volets.'), envoyer('Pense aux poubelles.')]
    });

    assert.equal(requetes.length, 2);
    // Le modèle de la boucle d'Alex ne voit rien de Bruno, et inversement.
    assert.ok(JSON.stringify(requetes[0]).includes('ZEBRE-ALEX') && !JSON.stringify(requetes[0]).includes('ZEBRE-BRUNO'));
    assert.ok(JSON.stringify(requetes[1]).includes('ZEBRE-BRUNO') && !JSON.stringify(requetes[1]).includes('ZEBRE-ALEX'));

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.deepEqual(
      Object.fromEntries(t.envoyes.map((e) => [e.jid, e.texte])),
      { [JID[1]]: 'Bonjour Alex.\nPense aux volets.', [JID[2]]: 'Bonjour Bruno.\nPense aux poubelles.' }
    );
    assert.equal(m.statutsOb()[alex.cle], 'sent');
    assert.equal(m.statutsOb()[brunoLigne.cle], 'sent');
    assert.notEqual(ids(m)[alex.cle], ids(m)[brunoLigne.cle]);
  });

  test('un message au groupe passe par la décision du groupe : salutation, mentions, aucun retard', async () => {
    const m = monde({ pilotage: { groupe: 'actif' } });
    const stamp = '2026-12-25T09:00:00.000Z';
    const numero = m.sql(`INSERT INTO ag_demandes (cle, type, member_id, etat, le, texte, cree_le)
      VALUES ('essai:groupe', 'groupe', 1, 'ouverte', ?, 'La cuisine est faite.', ?)`, JOUR, stamp).lastInsertRowid;
    const cle = `ob:agent:groupe:${numero}`;

    m.sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
             preference_scope, priority, created_by, status, created_at, updated_at)
           VALUES (?, 'agent', 'agent_message', 'group', NULL, ?, '10:00', ?, 'La cuisine est faite.', 'agent', 0, 'agent', 'planned', ?, ?)`,
    cle, JOUR, `demande|${numero}`, stamp, stamp);

    await m.reflechir({ hhmm: '10:05', script: [envoyer('La cuisine est faite, merci.')] });
    assert.equal(m.decisions()[0].refus, null, JSON.stringify(m.decisions()));

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);
    assert.equal(t.envoyes[0].jid, GROUP);
    assert.ok(t.envoyes[0].texte.startsWith('Bonjour à tous.\n'));
    assert.ok(t.envoyes[0].texte.includes('La cuisine est faite, merci.'));
    assert.ok(!/retard/i.test(t.envoyes[0].texte));
    assert.equal(m.statutsOb()[cle], 'sent');

    // Un texte de groupe qui parle de retard est refusé, même écrit à la main (garde-fou rejoué).
    const m2 = monde({ pilotage: { groupe: 'actif' } });

    m2.planterRappelDemande(JOUR, 'x', { membre: 1 });
    m2.sql("UPDATE ob_delivery SET audience = 'group', member_id = NULL");
    m2.ecrireDecision({ cle: `creneau:${JOUR}:matin:groupe`, membre: null, sujets: [], texte: 'Bruno est en retard.' });

    const refus = m2.emetteur({ hhmm: '10:06' });

    await refus.emetteur.tick();
    assert.ok(!refus.envoyes.some((e) => /retard/i.test(e.texte)));
    assert.deepEqual(m2.agentLignes(), []);
    assert.match(m2.decisions()[0].refus, /retard_dans_le_groupe/);
  });
});

describe('E : un rappel couvert donne les mêmes tours qu\'un rappel fixe', () => {
  const config = loadObligationConfig(OBLIGATIONS_FILE);

  function releve(m) {
    return m.avecBase((db) => ({
      envoyes: loadSentNudges(db),
      tours: ['2026-12-26', '2026-12-27', '2026-12-28'].map((jour) => JSON.stringify(statesNow(db, config, jour))),
      rappelTextiles: rappelPartiPourTour(db, { tache: 'textiles', jour: JOUR, titulaire_id: 2 }),
      lignes: db.prepare('SELECT delivery_key, kind, obligation, member_id, delivery_day, status, state_ref FROM ob_delivery WHERE created_by = ? ORDER BY delivery_key')
        .all('scheduler').map((l) => ({ ...l }))
    }));
  }

  test('même liste de rappels envoyés, mêmes états des tours, même rappel parti pour le tour', async () => {
    const fixe = monde({ pilotage: {} });

    fixe.planterTextilesEtRetard();
    await fixe.emetteur({ hhmm: '10:00' }).emetteur.tick();

    const couvert = bruno();

    await couvert.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });
    const t = couvert.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);

    const a = releve(fixe);
    const b = releve(couvert);

    assert.deepEqual(b, a);
    assert.deepEqual(a.envoyes, [{ obligation: 'laundry', day: JOUR, member: 'Bruno' }]);
    assert.equal(a.rappelTextiles, true);
  });
});

describe('F : regroupement des messages et mode simulation', () => {
  test('regroupement allumé : une ligne retenue par l\'agent n\'est pas regroupée, puis le message de l\'agent part', async () => {
    const m = bruno({ regroupement: true });

    const attente = m.emetteur({ hhmm: '10:00' });

    await attente.emetteur.tick();
    assert.deepEqual(attente.envoyes, []);

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);
    assert.equal(t.envoyes[0].texte, `Bonjour Bruno.\n${TEXTE_AGENT}`);
    assert.equal(m.agentLignes().length, 1);
  });

  test('regroupement allumé, sans décision : après la retenue, le regroupement d\'avant fait son travail', async () => {
    const m = bruno({ regroupement: true });
    const t = m.emetteur({ hhmm: '10:31' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);
    assert.equal(t.envoyes[0].texte, 'Bonjour Bruno.\nRappel des textiles.\n\nÉcart de Bruno au lave-vaisselle.');
    assert.deepEqual(m.agentLignes(), []);
  });

  test('envoi pas « live » (simulation) : aucune retenue, aucune passe de l\'agent', async () => {
    const m = bruno();

    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m2`, membre: 2, sujets: [CLE_TEXTILES], texte: TEXTE_AGENT });

    const t = m.emetteur({ hhmm: '10:06', env: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' } });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, []);
    assert.deepEqual(m.agentLignes(), []);
  });
});

// Bornes des retenues (jamais plus de 30 minutes après le départ d'une ligne obligatoire, jamais d'heure
// choisie après 20 h 00) et gardes propres à l'envoi.
describe('G : bornes des retenues et gardes à l\'envoi', () => {
  const ECART_DIX = { [RECIPIENT_GAP_ENV]: '10' };

  // Un message demandé au groupe (ag_demandes plus ligne ob_delivery), comme dans le test du groupe plus haut.
  function ligneGroupe(m, n, corps) {
    const stamp = '2026-12-25T09:00:00.000Z';
    const numero = m.sql(`INSERT INTO ag_demandes (cle, type, member_id, etat, le, texte, cree_le)
      VALUES (?, 'groupe', 1, 'ouverte', ?, ?, ?)`, `essai:groupe:${n}`, JOUR, corps, stamp).lastInsertRowid;
    const cle = `ob:agent:groupe:${numero}`;

    m.sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
             preference_scope, priority, created_by, status, created_at, updated_at)
           VALUES (?, 'agent', 'agent_message', 'group', NULL, ?, '10:00', ?, ?, 'agent', 0, 'agent', 'planned', ?, ?)`,
    cle, JOUR, `demande|${numero}`, corps, stamp, stamp);

    return cle;
  }

  test('une ligne de 10 h groupée avec une de 18 h part avant 10 h 30, la seconde part à son heure', async () => {
    const m = monde({ pilotage: { m2: 'actif' } });
    const a = m.planterRappelDemande(JOUR, 'Sors les poubelles.', { heureDite: '10:00' });
    const b = m.planterRappelDemande(JOUR, 'Rentre le linge.', { heureDite: '18:00' });

    m.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m2`, membre: 2, sujets: [a.cle, b.cle], texte: 'Les poubelles et le linge.'
    });

    const t = m.emetteur({ hhmm: '10:00' });

    for (const hhmm of ['10:00', '10:15', '10:29']) {
      t.aller(hhmm);
      await t.emetteur.tick();
      assert.deepEqual(t.envoyes, [], hhmm);
    }

    t.aller('10:30');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1, JSON.stringify([m.statutsOb(), m.decisions()]));
    assert.ok(t.envoyes[0].texte.includes('Sors les poubelles.'));
    assert.ok(!t.envoyes[0].texte.includes('linge'));
    assert.deepEqual(m.statutsOb(), { [a.cle]: 'sent', [b.cle]: 'planned' });
    assert.equal(m.decisions()[0].repli, 1);
    assert.match(m.decisions()[0].refus, /envoi\.delai_depasse/);
    assert.deepEqual(m.agentLignes(), []);

    // À 18 h, le créneau du soir n'a pas décidé : la ligne attend, 30 minutes après son départ au plus.
    t.aller('18:00');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1);
    t.aller('18:30');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 2);
    assert.ok(t.envoyes[1].texte.includes('Rentre le linge.'));
    assert.deepEqual(m.statutsOb(), { [a.cle]: 'sent', [b.cle]: 'sent' });
  });

  test('un report ou un envoi à 20 h 55 laisse partir les textes fixes avant 21 h, même avec l\'écart de dix minutes', async () => {
    const m = bruno();

    m.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m2`, membre: 2, decision: 'reporter', sujets: [CLE_TEXTILES, CLE_RETARD], heureDite: '20:55'
    });

    const t = m.emetteur({ hhmm: '10:06', env: ECART_DIX });

    for (const hhmm of ['10:06', '15:00', '19:59']) {
      t.aller(hhmm);
      await t.emetteur.tick();
      assert.deepEqual(t.envoyes, [], hhmm);
    }

    t.aller('20:00');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1, 'le report ne dépasse pas 20 h 00');
    t.aller('20:10');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 2, 'la seconde ligne part après l\'écart, avant 21 h');
    assert.deepEqual(m.statutsOb(), { [CLE_RETARD]: 'sent', [CLE_TEXTILES]: 'sent' });

    // Un envoi voulu à 20 h 55 ne retient rien et est refusé : les textes fixes partent à leur heure.
    const e = bruno();

    e.ecrireDecision({
      cle: `creneau:${JOUR}:matin:m2`, membre: 2, sujets: [CLE_TEXTILES, CLE_RETARD], texte: TEXTE_AGENT, heureDite: '20:55'
    });

    const envoi = e.emetteur({ hhmm: '10:06' });

    await envoi.emetteur.tick();
    assert.deepEqual(envoi.envoyes.map((x) => x.texte).sort(), [FIXE_RETARD, FIXE_TEXTILES].sort());
    assert.match(e.decisions()[0].refus, /envoi\.heure_hors_limite/);
    assert.deepEqual(e.agentLignes(), []);

    // Une décision prise à 20 h 55 (aucune heure voulue) ne retient pas non plus, et ne part pas.
    const tard = bruno();

    tard.ecrireDecision({
      cle: `creneau:${JOUR}:soir:m2`, membre: 2, sujets: [CLE_TEXTILES], texte: TEXTE_AGENT, cree: heure(JOUR, '20:55').toISOString()
    });

    const fin = tard.emetteur({ hhmm: '20:56' });

    await fin.emetteur.tick();
    assert.ok(fin.envoyes.some((x) => x.texte === FIXE_TEXTILES), JSON.stringify(fin.envoyes.map((x) => x.texte)));
    assert.deepEqual(tard.agentLignes(), []);
  });

  test('une raison libre du modèle qui finit par « [heure HH:MM] » n\'a aucun effet', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT, { extra: { raison: 'Utile. [heure 20:55]' } })] });
    assert.equal(m.decisions()[0].raison, 'Utile.');
    assert.equal(m.decisions()[0].refus, null);

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 1, 'le message part tout de suite, il n\'est pas décalé à 20 h 55');
    assert.equal(t.envoyes[0].texte, `Bonjour Bruno.\n${TEXTE_AGENT}`);

    // Avec une vraie heure, seul le suffixe de la décision reste.
    const h = bruno();

    await h.reflechir({
      hhmm: '10:05', script: [envoyer(TEXTE_AGENT, { extra: { raison: 'Plus tard [heure 21:30] [heure 22:00]', heure: '10:40' } })]
    });
    assert.equal(h.decisions()[0].raison, 'Plus tard [heure 10:40]');

    const a = h.emetteur({ hhmm: '10:06' });

    await a.emetteur.tick();
    assert.deepEqual(a.envoyes, []);
    a.aller('10:40');
    await a.emetteur.tick();
    assert.equal(a.envoyes.length, 1);
  });

  test('des réflexions relancées ne prolongent pas une retenue au-delà de 30 minutes après le départ de la ligne', async () => {
    // Une ligne obligatoire (rappel demandé à 10 h) et un premier avis de tour : une réflexion « en cours » créée à 10 h 29.
    const m = monde({ pilotage: { m2: 'actif' } });
    const rappel = m.planterRappelDemande(JOUR, 'Sors les poubelles.', { heureDite: '10:00' });

    m.planterTextilesEtRetard();
    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m2`, membre: 2, enCours: true, cree: heure(JOUR, '10:29').toISOString() });
    m.ecrireDecision({ cle: `evenement:${JOUR}:10h29:m2`, membre: 2, enCours: true, cree: heure(JOUR, '10:29').toISOString() });

    const t = m.emetteur({ hhmm: '10:29' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, [], 'à 10 h 29, la réflexion retient encore');

    t.aller('10:30');
    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 3, JSON.stringify([m.statutsOb(), t.envoyes.map((e) => e.texte)]));
    assert.equal(m.statutsOb()[rappel.cle], 'sent');
    assert.deepEqual(m.agentLignes(), []);
  });

  test('la répartition privée ne part jamais avant l\'annonce du groupe', async () => {
    const m = monde({ pilotage: { m1: 'actif' } });
    const annonce = `prod:annonce:${JOUR}`;
    const repartition = `prod:repartition:${JOUR}:m1`;

    m.planifierNm(annonce, 'cleaning_announcement', JOUR, { body: 'Le grand ménage commence.' });
    m.planifierNm(repartition, 'cleaning_assignment', JOUR, { membre: 'Alex', body: 'Voici ta part du grand ménage.' });
    // Décision écrite telle quelle : la boucle la refuserait (une répartition garde son texte fixe).
    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:m1`, membre: 1, sujets: [repartition], texte: 'Voici ta part du grand ménage.' });

    const cible = { cible: 'm1', memberId: 1, nom: 'Alex', ownerJid: JID[1] };
    const verifier = (groupeActif = true) => m.avecBase((db) => verifierEnvoi(db, {
      cible, decisionId: m.decisions()[0].id, jour: JOUR, now: heure(JOUR, '10:06'), pasAvant: () => '10:00',
      ecart: () => null, groupJid: GROUP, groupeActif
    }));

    assert.deepEqual(verifier(), { attente: 'annonce_du_groupe' }, 'annonce planifiée');
    m.sql("UPDATE nm_delivery SET status = 'reserved' WHERE delivery_key = ?", annonce);
    assert.deepEqual(verifier(), { attente: 'annonce_du_groupe' }, 'annonce réservée');
    assert.deepEqual(verifier(false), { refus: ['texte_fixe_obligatoire'] }, 'sans envoi au groupe, rien n\'attend');
    m.sql("UPDATE nm_delivery SET status = 'sent' WHERE delivery_key = ?", annonce);
    assert.deepEqual(verifier(), { refus: ['texte_fixe_obligatoire'] }, 'une répartition n\'est jamais réécrite');
  });

  test('une ligne couverte réécrite après la décision refuse le message de l\'agent : le texte fixe à jour part', async () => {
    const m = bruno();

    await m.reflechir({ hhmm: '10:05', script: [envoyer(TEXTE_AGENT)] });
    assert.equal(m.decisions()[0].refus, null);
    // Le planificateur réécrit la ligne à 10 h 10 (9 h 10 UTC), après la décision de 10 h 05.
    m.sql('UPDATE ob_delivery SET body = ?, updated_at = ? WHERE delivery_key = ?',
      'Rappel des textiles, version à jour.', '2026-12-26T09:10:00.000Z', CLE_TEXTILES);

    const t = m.emetteur({ hhmm: '10:11' });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes.map((e) => e.texte).sort(), [FIXE_RETARD, 'Bonjour Bruno.\nRappel des textiles, version à jour.'].sort());
    assert.equal(m.decisions()[0].refus, 'envoi.ligne_reecrite');
    assert.deepEqual(m.agentLignes(), []);
  });

  test('au plus un message de l\'agent au groupe par jour : le second est refusé, sa ligne part avec le texte fixe', async () => {
    const m = monde({ pilotage: { groupe: 'actif' } });
    const un = ligneGroupe(m, 1, 'La cuisine est faite.');
    const deux = ligneGroupe(m, 2, 'Le salon est range.');

    m.ecrireDecision({ cle: `creneau:${JOUR}:matin:groupe`, membre: null, sujets: [un], texte: 'La cuisine est faite, merci.' });
    m.ecrireDecision({ cle: `creneau:${JOUR}:soir:groupe`, membre: null, sujets: [deux], texte: 'Le salon est range, merci.' });

    const t = m.emetteur({ hhmm: '10:06' });

    await t.emetteur.tick();
    assert.equal(t.envoyes.length, 2, JSON.stringify([t.journal, m.decisions().map((d) => d.refus), m.statutsOb()]));
    assert.ok(t.envoyes.every((e) => e.jid === GROUP));
    assert.ok(t.envoyes[0].texte.includes('La cuisine est faite, merci.'));
    assert.ok(t.envoyes[1].texte.includes('Le salon est range.') && !t.envoyes[1].texte.includes('merci'));
    assert.equal(m.agentLignes().length, 1);
    assert.equal(m.decisions()[0].refus, null);
    assert.equal(m.decisions()[1].refus, 'envoi.plafond_groupe');
    assert.equal(m.statutsOb()[un], 'sent');
    assert.equal(m.statutsOb()[deux], 'sent');
  });

  test('les participants du groupe ne sont pas lus tant que l\'heure de la décision n\'est pas venue', async () => {
    const m = monde({ pilotage: { groupe: 'actif' } });
    const cle = ligneGroupe(m, 1, 'La cuisine est faite.');
    let lectures = 0;
    const participants = async () => { lectures += 1; return Object.values(JID).map((id) => ({ id })); };

    m.ecrireDecision({
      cle: `creneau:${JOUR}:matin:groupe`, membre: null, sujets: [cle], texte: 'La cuisine est faite, merci.', heureDite: '12:00'
    });

    const t = m.emetteur({ hhmm: '10:06', participants });

    await t.emetteur.tick();
    assert.deepEqual(t.envoyes, []);
    assert.equal(lectures, 0, 'décision prévue à 12 h 00 : aucune lecture à 10 h 06');

    // Une décision du groupe sans ligne couverte, à l'heure : la lecture a lieu, le message part.
    const libre = monde({ pilotage: { groupe: 'actif' } });
    let lecturesLibre = 0;

    libre.ecrireDecision({ cle: `creneau:${JOUR}:matin:groupe`, membre: null, sujets: [], texte: 'Bonne soiree a tous.' });

    const l = libre.emetteur({
      hhmm: '10:06', participants: async () => { lecturesLibre += 1; return Object.values(JID).map((id) => ({ id })); }
    });

    await l.emetteur.tick();
    assert.ok(lecturesLibre >= 1);
    assert.equal(l.envoyes.length, 1, JSON.stringify([libre.decisions().map((d) => d.refus), l.journal]));
  });
});
