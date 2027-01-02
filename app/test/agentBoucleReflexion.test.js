// Boucle à blanc (fonction agent_proactif) : décisions journalisées, aucun envoi, pré-filtres, garde-fous,
// indisponibilités, idempotence, confidentialité.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  INTERRUPTEUR_AGENT, PLAFOND_APPELS_DECLARATION, PLAFOND_APPELS_JOUR, analyserDecision
} from '../src/noyau/reflexion.js';
import { agent, dernierTexte, preparer, prive } from './agentBoucleHelpers.js';

const JOUR = '2026-12-29';
const TEMOIN = 'ZEBRE-PRIVE-BRUNO';
const a = (heure, jour = JOUR) => new Date(`${jour}T${heure}:00+01:00`);

let env;

beforeEach(async () => {
  env = await preparer({
    catalogue: ['agent_proactif', 'rafales', 'demandes'], allumees: ['agent_proactif', 'demandes']
  });
});

afterEach(async () => {
  await env.fermer();
});

function mode(cible, etat = 'a_blanc') {
  env.run(`INSERT INTO ag_pilotage (cible, etat, mis_a_jour) VALUES (?, ?, 'x')
    ON CONFLICT(foyer_id, cible) DO UPDATE SET etat = excluded.etat`, cible, etat);
}

let numero = 0;

// Ligne ob_delivery prévue (ou déjà partie).
function livraison({
  membre = 1, kind = 'turn_nudge', obligation = 'dishwasher', corps = 'Le lave-vaisselle est à vider.', jour = JOUR,
  statut = 'planned', heure = '10:00', envoyee = null
} = {}) {
  numero += 1;
  const cle = `ob:essai:${numero}`;

  env.run(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before,
    state_ref, body, created_by, status, message_id, created_at, updated_at, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 's', ?, 'scheduler', ?, ?, 'x', 'x', ?)`,
  cle, obligation, kind, membre === null ? 'group' : 'member', membre, jour, heure, corps, statut,
  statut === 'sent' ? `MSG${numero}` : null, envoyee);

  return cle;
}

function regles(objet, valideLe = '2099-01-01T00:00:00.000Z') {
  env.run(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
    VALUES (1, 'essai', ?, ?, '{}')`, JSON.stringify(objet), valideLe);
}

const decisions = () => env.lignes('SELECT * FROM ag_decisions ORDER BY id');
const taire = { decision: 'se_taire', raison: 'Rien de neuf.' };

// Décision « envoyer » qui cite le fait du premier message prévu.
const envoyer = (texte, extra = {}) => (requete) => {
  const ligne = dernierTexte(requete).split('\n').find((l) => /^F\d+ Prévu aujourd'hui/.test(l));
  const [, fait] = /^(F\d+) /.exec(ligne);
  const [, sujet] = /\[sujet ([^,]+),/.exec(ligne);

  return { decision: { decision: 'envoyer', raison: 'Utile.', sujets: [sujet], faits: [fait], texte, ...extra } };
};

function machine(script = [], options = {}) {
  return agent(env, script, { horloge: { t: a('09:50') }, ...options });
}

describe('boucle à blanc', () => {
  test('nom de l\'interrupteur partagé avec le runtime', () => {
    assert.equal(INTERRUPTEUR_AGENT, 'agent.proactive');
  });

  test('éteinte, sans pilotage ou destinataire éteint : aucun appel, aucune écriture', async () => {
    livraison();
    const eteinte = machine();

    env.run("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'agent_proactif'");
    mode('m1');
    assert.equal(await eteinte.runtime.reflechir(), null);

    env.run("UPDATE sw_fonctions SET allumee = 1 WHERE nom = 'agent_proactif'");
    env.run('DELETE FROM ag_pilotage');
    await eteinte.runtime.reflechir();
    mode('m1', 'eteint');
    mode('groupe', 'eteint');
    await eteinte.runtime.reflechir();

    assert.deepEqual(eteinte.calls.urls, []);
    assert.deepEqual(decisions(), []);
  });

  test('à blanc : un appel, une décision journalisée, rien ne part, rien ne change ; deuxième passe sans effet',
    async () => {
      const cle = livraison();

      mode('m1');
      const { runtime, calls } = machine([envoyer('Le lave-vaisselle est à vider.')]);

      await runtime.reflechir();
      await runtime.reflechir();

      assert.equal(calls.generate.length, 1);
      assert.deepEqual(calls.sent, []);
      const [d, ...reste] = decisions();

      assert.deepEqual(reste, []);
      assert.equal(d.declencheur, 'creneau_matin');
      assert.equal(d.decision, 'envoyer');
      assert.equal(d.refus, null);
      assert.equal(d.modele, 'gemini-4-hydrogen');
      assert.equal(d.jetons_entree, 1000);
      assert.equal(d.jetons_sortie, 100);
      assert.equal(d.repli, 0);
      assert.deepEqual(JSON.parse(d.sujets_json), [cle]);
      assert.match(JSON.parse(d.faits_json)[0].texte, /lave-vaisselle/);
      assert.equal(env.lignes('SELECT status FROM ob_delivery')[0].status, 'planned');

      const [requete] = calls.generate;

      assert.equal(requete.tools, undefined);
      assert.equal(requete.generationConfig.responseMimeType, 'application/json');
      assert.match(requete.systemInstruction.parts[0].text, /à Alex, en privé/);
      assert.ok(!requete.systemInstruction.parts[0].text.includes('PERSONNALITÉ'));
      assert.match(dernierTexte(requete), /La personne concernée est Alex/);
      assert.match(dernierTexte(requete), /Cible 4, plafond 6/);
      assert.match(dernierTexte(requete), /Il est 9 h 50 à Paris\./);
    });

  test('confidentialité : un appel par personne, un pour le groupe, jamais le privé d\'un autre', async () => {
    env.run(`INSERT INTO hk_conversation_log (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text,
      created_at) VALUES ('private', 2, 2, 'r1', ?, 'x', '2026-12-28T10:00:00.000Z')`, `${TEMOIN} parle`);
    livraison({ corps: 'Le lave-vaisselle est à vider pour Alex.' });
    livraison({ membre: 2, corps: `Rappel ${TEMOIN} pour le lave-vaisselle.` });
    livraison({ membre: null, kind: 'weekly_planning', obligation: 'shutters', corps: 'Planning des volets inventé.' });
    mode('m1');
    mode('m2');
    mode('groupe');
    const { runtime, calls } = machine([{ decision: taire }, { decision: taire }, { decision: taire }]);

    await runtime.reflechir();

    assert.equal(calls.generate.length, 3);
    const [alex, bruno, groupe] = calls.generate.map((r) => JSON.stringify(r));

    assert.ok(!alex.includes(TEMOIN));
    assert.ok(bruno.includes(TEMOIN));
    assert.ok(!groupe.includes(TEMOIN));
    assert.ok(!groupe.includes('pour Alex'));
    assert.ok(!/Retard de cette personne|Préférences de cette personne|Budget/.test(dernierTexte(calls.generate[2])));
    assert.match(calls.generate[2].systemInstruction.parts[0].text, /au groupe du foyer[^]*jamais un retard/);
    assert.deepEqual(decisions().map((d) => d.member_id), [1, 2, null]);
    // Un premier avis et un planning ne peuvent pas être tus.
    assert.deepEqual(decisions().map((d) => d.refus), ['sujet_obligatoire', 'sujet_obligatoire', 'sujet_obligatoire']);
  });

  test('pré-filtres : fête, pause, budget épuisé, rien à dire : aucun appel', async () => {
    mode('m1');
    const { runtime, calls, horloge } = machine([{ decision: taire }]);

    // Rien à dire et initiative fermée (plafond de la semaine atteint) : le créneau reste ouvert.
    for (let i = 0; i < 6; i += 1) livraison({ statut: 'sent', jour: '2026-12-27', envoyee: '2026-12-27T10:00:00Z' });
    await runtime.reflechir();
    assert.deepEqual(decisions(), []);

    // Budget épuisé et un simple rappel répété.
    livraison({ kind: 'turn_relance' });
    await runtime.reflechir();
    assert.deepEqual(decisions().map((d) => [d.raison, d.modele]), [['filtre:budget_atteint', null]]);
    // Le code tait lui-même le rappel répété : sans cela son texte fixe partirait au-delà du plafond.
    const [plafond] = decisions();

    assert.equal(plafond.decision, 'se_taire');
    assert.equal(plafond.refus, null);
    assert.equal(plafond.repli, 0);
    assert.equal(JSON.parse(plafond.sujets_json).length, 1);

    // Pause.
    env.run(`INSERT INTO ag_demandes (cle, type, member_id, le, jusqua, cree_le)
      VALUES ('p', 'pause', 1, ?, '2027-01-02', 'x')`, JOUR);
    horloge.t = a('17:50');
    await runtime.reflechir();
    assert.equal(decisions().at(-1).raison, 'filtre:pause');

    // Jour de fête (le 31 décembre est dans la liste de silence des règles du foyer).
    env.run('DELETE FROM ag_demandes');
    livraison({ jour: '2026-12-31' });
    horloge.t = a('09:50', '2026-12-31');
    await runtime.reflechir();
    assert.equal(decisions().at(-1).raison, 'filtre:jour_de_fete');

    assert.equal(calls.generate.length, 0);
  });

  test('rien à dire à 9 h 50 puis un message préparé : vu dans le même créneau ; hors des heures, rien', async () => {
    mode('m1');
    const { runtime, calls, horloge } = machine([{ decision: taire }, { decision: taire }]);

    horloge.t = a('09:00');
    livraison();
    await runtime.reflechir();
    assert.equal(calls.generate.length, 0);
    env.run('DELETE FROM ob_delivery');

    horloge.t = a('09:50');
    await runtime.reflechir();
    // Rien de prévu : consulté pour écrire de lui-même, une seule fois pour ce créneau.
    await runtime.reflechir();
    assert.deepEqual(decisions().map((d) => d.declencheur), ['initiative_matin']);
    assert.match(dernierTexte(calls.generate[0]), /Aucun message n'est prévu aujourd'hui/);
    horloge.t = a('10:05');
    livraison();
    await runtime.reflechir();
    assert.deepEqual(decisions().map((d) => d.declencheur), ['initiative_matin', 'creneau_matin']);
    assert.ok(!dernierTexte(calls.generate[1]).includes('Aucun message n\'est prévu'));

    horloge.t = a('21:30');
    await runtime.reflechir();
    assert.equal(calls.generate.length, 2);
  });

  test('réponses inutilisables ou absentes : repli journalisé, rien ne casse', async () => {
    livraison();
    mode('m1');
    const { runtime, calls, horloge } = machine([
      { text: 'pas du json' },
      { decision: { decision: 'envoyer', raison: 'sans texte' } },
      { status: 503 }, { status: 503 },
      { status: 400 }
    ]);

    for (const [heure, jour] of [['09:50', JOUR], ['17:50', JOUR], ['09:50', '2026-12-30'], ['17:50', '2026-12-30']]) {
      horloge.t = a(heure, jour);
      env.run('UPDATE ob_delivery SET delivery_day = ?', jour);
      await runtime.reflechir();
    }

    assert.deepEqual(decisions().map((d) => [d.decision, d.raison, d.repli]), [
      [null, 'json_invalide', 1], [null, 'format_invalide', 1], [null, 'panne_503', 1], [null, 'panne_400', 1]
    ]);
    assert.deepEqual(calls.sent, []);

    // La conversation marche toujours.
    await runtime.handleMessage(prive('IN1', 'salut'), 'salut');
    assert.equal(calls.sent.length, 1);
  });

  test('deux modèles en panne : le troisième répond, la personne a sa décision', async () => {
    livraison();
    mode('m1');
    const { runtime, calls } = machine(
      [{ status: 503 }, { status: 503 }, envoyer('Le lave-vaisselle est à vider.')],
      { modeles: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'] }
    );

    await runtime.reflechir();

    assert.equal(calls.generate.length, 3);
    const [d] = decisions();

    assert.deepEqual([d.decision, d.modele, d.repli], ['envoyer', 'gemini-3.5-flash-lite', 0]);
  });

  test('créneau sans aucun modèle : repris une seule fois, dix minutes plus tard', async () => {
    livraison();
    mode('m1');
    const { runtime, calls, horloge } = machine([
      { status: 503 }, { status: 503 }, envoyer('Le lave-vaisselle est à vider.')
    ]);

    await runtime.reflechir();
    horloge.t = a('09:55');
    await runtime.reflechir();
    assert.equal(calls.generate.length, 2, 'pas avant dix minutes');

    horloge.t = a('10:01');
    await runtime.reflechir();
    horloge.t = a('10:30');
    await runtime.reflechir();

    assert.equal(calls.generate.length, 3);
    assert.deepEqual(decisions().map((d) => [d.cle.endsWith(':reprise'), d.decision, d.repli]), [
      [false, null, 1], [true, 'envoyer', 0]
    ]);
  });

  test('faits cités par leur texte : ramenés à leur numéro, les inconnus retirés', () => {
    const faits = [{ id: 'F1', texte: 'Nous sommes mardi 29 décembre 2026.' }, { id: 'F2', texte: 'La cuisine reste à faire.' }];
    const { decision } = analyserDecision(JSON.stringify({
      decision: 'reporter', raison: 'Plus tard.', heure: '18:00',
      faits: ['La cuisine reste à faire.', 'F1 Nous sommes mardi', 'mardi 29 décembre', 'une phrase inventée de toutes pièces']
    }), faits);

    assert.deepEqual(decision.faits, ['F2', 'F1']);
  });

  test('garde-fous : deux-points, prénom hors faits, date inventée, sujet obligatoire tu', async () => {
    livraison();
    mode('m1');
    const { runtime, horloge } = machine([
      envoyer('Rappel : lave-vaisselle.'),
      envoyer('Chris a vidé le lave-vaisselle.'),
      envoyer('Le lave-vaisselle est à vider le 14 mars.'),
      { decision: taire }
    ]);

    for (const [heure, jour] of [['09:50', JOUR], ['17:50', JOUR], ['09:50', '2026-12-30'], ['17:50', '2026-12-30']]) {
      horloge.t = a(heure, jour);
      env.run('UPDATE ob_delivery SET delivery_day = ?', jour);
      await runtime.reflechir();
    }

    const refus = decisions().map((d) => d.refus);

    assert.match(refus[0], /deux_points/);
    assert.match(refus[1], /prenom_hors_faits/);
    assert.match(refus[2], /date_hors_faits/);
    assert.equal(refus[3], 'sujet_obligatoire');
  });

  test('un message parti pendant l\'appel : la décision est refusée', async () => {
    const cle = livraison();

    mode('m1');
    const { runtime } = machine([(requete) => ({
      ...envoyer('Le lave-vaisselle est à vider.')(requete),
      avant: () => env.run("UPDATE ob_delivery SET status = 'skipped' WHERE delivery_key = ?", cle)
    })]);

    await runtime.reflechir();
    assert.match(decisions()[0].refus, /sujet_deja_traite/);
  });

  test('réveil programmé par le modèle, puis honoré une seule fois ; réveil passé refusé', async () => {
    livraison();
    mode('m1');
    const { runtime, calls, horloge } = machine([
      envoyer('Le lave-vaisselle est à vider.', { reveil: { le: `${JOUR} 14:00`, pourquoi: 'Vérifier.' } }),
      { decision: { ...taire, reveil: { le: '2026-12-01 10:00', pourquoi: 'Trop tard.' } } }
    ]);

    await runtime.reflechir();
    assert.equal(env.lignes('SELECT etat, le FROM ag_reveils')[0].le, `${JOUR} 14:00`);

    horloge.t = a('12:00');
    env.run('DELETE FROM ob_delivery');
    await runtime.reflechir();
    assert.equal(calls.generate.length, 1);

    horloge.t = a('14:00');
    await runtime.reflechir();
    await runtime.reflechir();
    assert.equal(calls.generate.length, 2);
    assert.match(dernierTexte(calls.generate[1]), /Réveils que tu avais programmés\nF\d+ Réveil prévu le mardi 29/);
    assert.equal(decisions()[1].declencheur, 'reveil');
    assert.equal(decisions()[1].refus, 'reveil_invalide');
    assert.deepEqual(env.lignes('SELECT etat FROM ag_reveils'), [{ etat: 'fait' }]);
  });

  test('événement : une déclaration réveille la boucle, une fois par heure au plus', async () => {
    mode('m2');
    livraison({ membre: 2 });
    const { runtime, calls, horloge } = machine([
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'kitchen' } }] },
      { text: 'NO_REPLY' },
      { decision: taire },
      { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'toilets' } }] },
      { text: 'NO_REPLY' },
      { decision: taire }
    ]);

    horloge.t = a('13:00');
    await runtime.reflechir();
    assert.equal(calls.generate.length, 0);

    await runtime.handleMessage(prive('IN1', "j'ai fait la cuisine"), "j'ai fait la cuisine");
    await runtime.reflechir();
    assert.equal(decisions()[0].declencheur, 'evenement_declaration');

    await runtime.handleMessage(prive('IN2', "j'ai fait les toilettes"), "j'ai fait les toilettes");
    await runtime.reflechir();
    assert.equal(decisions().length, 1);

    // L'heure suivante, l'événement encore en attente passe.
    horloge.t = a('14:00');
    await runtime.reflechir();
    assert.equal(decisions().length, 2);
  });

  test('déclaration d\'une autre personne, rien de prévu : consulté pour écrire, jamais l\'auteur ni le groupe',
    async () => {
      mode('m1');
      mode('m2');
      mode('groupe');
      const { runtime, calls } = machine([
        { calls: [{ name: 'declare_my_cleaning_task_done', args: { task_code: 'toilets' } }] },
        { text: 'NO_REPLY' },
        { decision: taire }
      ], { horloge: { t: a('13:00') } });

      await runtime.handleMessage(prive('IN1', "j'ai fait les toilettes"), "j'ai fait les toilettes");
      await runtime.reflechir();

      assert.deepEqual(decisions().map((d) => [d.member_id, d.declencheur]), [[2, 'initiative_declaration']]);
      assert.match(dernierTexte(calls.generate.at(-1)), /Une tâche vient d'être notée faite par une autre personne/);
    });

  // La boucle seule, avec des événements choisis et un Gemini qui répond « reponse.objet ».
  async function boucleDirecte(horloge) {
    const { createReflexion } = await import('../src/noyau/reflexion.js');
    const db = new DatabaseSync(env.dbFile);
    const reponse = { objet: taire, appels: 0 };
    const boucle = createReflexion({
      db,
      key: 'cle-de-test',
      clock: () => horloge.t,
      fetchImpl: async (url) => {
        if (url.includes('/models?')) {
          return { ok: true, json: async () => ({
            models: [{ name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] }]
          }) };
        }

        reponse.appels += 1;

        return { ok: true, json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(reponse.objet) }] } }]
        }) };
      }
    });
    const passer = async (heure, evenements = [], jour = JOUR) => {
      horloge.t = a(heure, jour);
      await boucle.passer({ evenements });
    };

    return { passer, reponse, fermer: () => db.close() };
  }

  const declaration = { type: 'declaration', auteur: 1 };

  test('événement sans rien de prévu : ni accord, ni auteur inconnu, ni après 20 h, ni le lendemain, ni au plafond',
    async () => {
      mode('m2');
      const { passer, reponse, fermer } = await boucleDirecte({ t: a('13:00') });

      await passer('13:00', [{ type: 'accord', auteur: 1 }]);
      await passer('14:00', [{ type: 'declaration', auteur: null }]);
      await passer('15:00', [{ type: 'declaration', auteur: 2 }]);
      await passer('20:05', [declaration]);
      await passer('22:00', [declaration]);
      await passer('11:30', [], '2026-12-30');

      for (let i = 0; i < PLAFOND_APPELS_DECLARATION; i += 1) {
        env.run(`INSERT INTO ag_decisions (cle, member_id, declencheur, raison, modele, cree_le)
          VALUES (?, 1, 'essai', 'x', 'm', ?)`, `essai:${i}`, a('12:00', '2026-12-30').toISOString());
      }

      await passer('13:00', [declaration], '2026-12-30');
      fermer();
      assert.deepEqual(decisions().filter((d) => d.declencheur !== 'essai'), []);
      assert.equal(reponse.appels, 0);
    });

  test('créneau déjà consulté : la déclaration est traitée tout de suite ; un message en attente bloque', async () => {
    mode('m2');
    const { passer, reponse, fermer } = await boucleDirecte({ t: a('09:50') });

    await passer('09:50');
    await passer('10:15', [declaration]);
    assert.deepEqual(decisions().map((d) => d.declencheur), ['initiative_matin', 'initiative_declaration']);

    // Un message de l'agent décidé pour 18 h : plus aucune consultation avant son départ.
    reponse.objet = { decision: 'envoyer', raison: 'Utile.', sujets: [], faits: [], texte: 'Petit mot', heure: '18:00' };
    await passer('12:00', [declaration]);
    assert.deepEqual([decisions().length, decisions().at(-1).decision, decisions().at(-1).refus], [3, 'envoyer', null]);
    await passer('13:00', [declaration]);
    await passer('17:50');
    fermer();
    assert.equal(decisions().length, 3, JSON.stringify(decisions().map((d) => [d.declencheur, d.decision, d.refus])));
  });

  test('deux passes en même temps : un seul appel ; plafond d\'appels du jour', async () => {
    livraison();
    mode('m1');
    const { runtime, calls, horloge } = machine([{ decision: taire }]);

    await Promise.all([runtime.reflechir(), runtime.reflechir()]);
    assert.equal(calls.generate.length, 1);

    for (let i = 0; i < PLAFOND_APPELS_JOUR; i += 1) {
      env.run(`INSERT INTO ag_decisions (cle, declencheur, modele, cree_le) VALUES (?, 'reveil', 'm', ?)`,
        `plein:${i}`, a('10:00').toISOString());
    }

    horloge.t = a('17:50');
    await runtime.reflechir();
    assert.equal(calls.generate.length, 1);
    assert.equal(decisions().at(-1).raison, 'filtre:plafond_appels');
  });

  test('personnalité facultative écrite par le foyer (config/personnalite.md)', async () => {
    livraison();
    mode('m1');
    const { runtime, calls } = machine([{ decision: taire }]);
    const dossier = mkdtempSync(join(tmpdir(), 'hk-personnalite-'));
    const fichier = join(dossier, 'personnalite.md');
    const avant = process.env.HOUSEKEEPER_PERSONNALITE;

    writeFileSync(fichier, '## En privé\n\nPhrase de personnalité inventée.\n');
    process.env.HOUSEKEEPER_PERSONNALITE = fichier;

    try {
      await runtime.reflechir();
    } finally {
      if (avant === undefined) delete process.env.HOUSEKEEPER_PERSONNALITE;
      else process.env.HOUSEKEEPER_PERSONNALITE = avant;
      rmSync(dossier, { recursive: true, force: true });
    }

    assert.match(calls.generate[0].systemInstruction.parts[0].text,
      /PERSONNALITÉ VOULUE PAR LE FOYER\nPhrase de personnalité inventée\.\nN'utilise jamais de deux-points\.$/);
  });

  test('28 jours simulés : au plus deux réflexions par destinataire et par jour, zéro envoi, moteur intact',
    async () => {
      for (const cible of ['m1', 'm2', 'm3', 'groupe']) mode(cible);
      const { runtime, calls, horloge } = machine(Array.from({ length: 300 }, () => ({ decision: taire })));
      const avant = JSON.stringify(env.lignes('SELECT * FROM tm_tasks ORDER BY id'));

      for (let i = 0; i < 28; i += 1) {
        const jour = new Date(Date.UTC(2026, 11, 29 + i)).toISOString().slice(0, 10);

        for (const membre of [1, 2, 3, null]) livraison({ membre, jour, kind: 'turn_relance' });

        for (const heure of ['09:50', '09:51', '10:30', '17:50', '17:51', '20:00']) {
          horloge.t = a(heure, jour);
          await runtime.reflechir();
        }
      }

      // Les jours de fête des règles du foyer (31 décembre et 1er janvier) sont filtrés sans appel.
      const fetes = decisions().filter((d) => d.raison === 'filtre:jour_de_fete');

      assert.equal(fetes.length, 2 * 4 * 2);
      assert.equal(calls.generate.length, 28 * 4 * 2 - fetes.length);
      assert.equal(decisions().length, 28 * 4 * 2);
      assert.deepEqual(calls.sent, []);
      assert.equal(env.lignes("SELECT COUNT(*) AS n FROM ob_delivery WHERE status != 'planned'")[0].n, 0);
      assert.equal(JSON.stringify(env.lignes('SELECT * FROM tm_tasks ORDER BY id')), avant);
    });

  test('lecture de la décision : clôtures de code et champs nuls acceptés, champs inconnus refusés', () => {
    assert.equal(analyserDecision('```json\n{"decision":"se_taire","raison":"r","texte":null}\n```').decision.decision,
      'se_taire');
    assert.equal(analyserDecision('{"decision":"se_taire","raison":"r","outil":"x"}').erreur, 'format_invalide');
    assert.equal(analyserDecision('[1]').erreur, 'format_invalide');
  });
});

describe('messages couverts comptés comme faits', () => {
  test('un prénom et une date repris du message couvert passent sans être cités', async () => {
    mode('m1');
    const cle = livraison({ corps: 'Depuis le 30 novembre tu as vidé le lave-vaisselle moins souvent que Chris.' });
    const { runtime } = machine([{ decision: {
      decision: 'envoyer', raison: 'Utile.', sujets: [cle], faits: [],
      texte: 'Le lave-vaisselle attend, tu l\'as vidé moins souvent que Chris depuis le 30 novembre.'
    } }]);

    await runtime.reflechir();

    assert.equal(decisions()[0].refus, null);
    assert.match(decisions()[0].faits_json, /30 novembre/);
  });

  test('un prénom absent du message couvert reste refusé', async () => {
    mode('m1');
    const cle = livraison({ corps: 'Le lave-vaisselle est à vider.' });
    const { runtime } = machine([{ decision: {
      decision: 'envoyer', raison: 'Utile.', sujets: [cle], faits: [],
      texte: 'Le lave-vaisselle est à vider, Chris compte sur toi.'
    } }]);

    await runtime.reflechir();

    assert.match(decisions()[0].refus ?? '', /prenom_hors_faits/);
  });
});
