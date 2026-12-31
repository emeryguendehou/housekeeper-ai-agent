// E05 story 5.4 (fonction regles_adoptees) : une règle adoptée change le calcul, une règle refusée ou invalide ne
// change rien, rejouer est sans effet. Base en mémoire, règles du dépôt.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ADOPTION_LINES, decisionFeatures, decisionToolDeclarations, decisionsPromptSection, turnDecisions
} from '../src/decisions.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import { lectureAvecAdoptees } from '../src/reglesAdoptees.js';
import { entretenir } from '../src/tours/entretien.js';
import { dernierInstantane, mettreAJourInstantane } from '../src/tours/instantane.js';
import { valeurAu } from '../src/tours/valeurs.js';
import { baseE03, JID, IDENTIFIANT, lignes } from './e03Helpers.js';
import { BASE, FOYER, PRENOMS, SCHEMA, reglesDepot } from './toursHelpers.js';
import { CONFIG_DIR, FIXTURES } from './obligationsHelpers.js';

const DECISIONS_SCHEMA = readFileSync(join(FIXTURES, 'decisions_schema.sql'), 'utf8');
const CONFIG = JSON.parse(readFileSync(join(CONFIG_DIR, 'decisions.json'), 'utf8'));
const RYTHME = 'tours_quotidien.aspirateur.rythme';
const ALLUMEES = ['declarations', 'decisions', 'regles_adoptees', 'regles_source_unique'];
const T0 = new Date('2027-01-05T10:00:00.000Z');
const HEURE = 60 * 60 * 1000;

let dossier;
let avant;
let compteur = 0;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'hk-adoptees-'));
  avant = {
    obligations: process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED,
    decisions: process.env.HOUSEKEEPER_DECISIONS_FILE,
    adoptees: process.env.HOUSEKEEPER_REGLES_ADOPTEES
  };
  process.env.HOUSEKEEPER_OBLIGATIONS_ENABLED = 'true';
  process.env.HOUSEKEEPER_REGLES_ADOPTEES = join(dossier, 'regles-adoptees.yaml');
  facon('others');
});

afterEach(() => {
  for (const [nom, valeur] of [
    ['HOUSEKEEPER_OBLIGATIONS_ENABLED', avant.obligations], ['HOUSEKEEPER_DECISIONS_FILE', avant.decisions],
    ['HOUSEKEEPER_REGLES_ADOPTEES', avant.adoptees]
  ]) {
    if (valeur === undefined) delete process.env[nom];
    else process.env[nom] = valeur;
  }

  rmSync(dossier, { recursive: true, force: true });
});

function facon(way) {
  const fichier = join(dossier, `decisions-${++compteur}.json`);

  writeFileSync(fichier, JSON.stringify({ ...CONFIG, rule_change_way: way }));
  process.env.HOUSEKEEPER_DECISIONS_FILE = fichier;
}

function base(fonctions = ALLUMEES) {
  const db = baseE03({ fonctions });

  db.exec(DECISIONS_SCHEMA);
  db.exec('DELETE FROM rg_snapshots');
  db.prepare('INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, fichiers_json, valide_le) VALUES (1, ?, ?, ?, ?)')
    .run('essai', JSON.stringify(reglesDepot().regles), '{}', '2027-01-01T10:00:00.000Z');
  db.exec('DELETE FROM fo_membres');

  for (const membre of [1, 2, 3]) {
    db.prepare("INSERT INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, 'accepté', ?)").run(membre, membre);
  }

  return db;
}

function contexte(qui, decalage = 0) {
  compteur += 1;

  return {
    memberId: IDENTIFIANT[qui], memberName: qui, ownerJid: JID[qui], messageKey: `chat:adoptee-${compteur}`,
    isGroup: true, writeEnabled: true, groupWriteAllowed: true, now: new Date(T0.getTime() + decalage)
  };
}

const proposer = (db, qui, ruleId, valeur, extra = {}, ctx = contexte(qui)) => executeHouseholdTool(db, 'record_decision', {
  kind: 'rule', subject: 'general', summary: 'Changer une règle du ménage.', rule_id: ruleId, rule_value: valeur, ...extra
}, ctx);
const repondre = (db, qui, answer, decalage = HEURE) => executeHouseholdTool(
  db, 'answer_rule_proposal', { answer }, contexte(qui, decalage)
);
const lecture = () => ({ ok: true, ...reglesDepot() });
const lire = (db) => {
  const depart = lecture();

  return { depart, apres: lectureAvecAdoptees(db, depart, { schemaFile: SCHEMA }) };
};
const rythme = (regles, jour) => valeurAu(regles.tours_quotidien.aspirateur.rythme, jour);
const statuts = (db) => lignes(db, 'SELECT status FROM hk_decisions ORDER BY id').map((l) => l.status);

describe('fonction éteinte', () => {
  test('rien de neuf dans les outils ni le prompt, la proposition est refusée, rien n est écrit', () => {
    const db = base(['declarations', 'decisions', 'regles_source_unique']);
    const features = decisionFeatures(db);

    assert.equal('adoption' in features, false);
    assert.ok(!decisionsPromptSection(features).includes('rule_id'));
    assert.ok(!JSON.stringify(decisionToolDeclarations(features)).includes('rule_id'));

    const resultat = proposer(db, 'Alex', RYTHME, '2');

    assert.equal(resultat.error, 'Paramètres invalides.');
    assert.equal(lignes(db, 'SELECT * FROM hk_decisions').length, 0);
    assert.equal(lignes(db, "SELECT 1 FROM sqlite_master WHERE name = 'hk_rule_changes'").length, 0);

    const { depart, apres } = lire(db);

    assert.equal(apres, depart);
    assert.equal(existsSync(process.env.HOUSEKEEPER_REGLES_ADOPTEES), false);
  });

  test('sans les règles en un seul endroit, la fonction reste fermée', () => {
    const db = base(['declarations', 'decisions', 'regles_adoptees']);

    assert.equal('adoption' in decisionFeatures(db), false);
  });
});

describe('accord de tous les autres', () => {
  test('adoptée, la règle change à partir de sa date ; rejouer est sans effet', () => {
    const db = base();

    assert.ok(decisionsPromptSection(decisionFeatures(db)).includes(ADOPTION_LINES));

    const ctx = contexte('Alex');
    const propose = proposer(db, 'Alex', RYTHME, '2 jours', {}, ctx);

    assert.equal(propose.enregistre, true, JSON.stringify(propose));
    assert.deepEqual([propose.changement.avant, propose.changement.apres], ['3 jours', '2 jours']);
    assert.deepEqual(propose.accords_attendus, ['Bruno', 'Chris']);
    assert.ok(!JSON.stringify([propose.comment_decider, propose.regle, propose.changement]).includes(' :'));
    assert.equal(proposer(db, 'Alex', RYTHME, '2 jours', {}, ctx).id, propose.id);
    assert.equal(lignes(db, 'SELECT * FROM hk_rule_changes').length, 1);
    assert.equal(lire(db).apres.regles.tours_quotidien.aspirateur.rythme.length, undefined, 'rien avant le vote');

    assert.equal(repondre(db, 'Bruno', 'accept').etat, 'en attente d’accord');
    assert.equal(repondre(db, 'Chris', 'accept').etat, 'en vigueur');

    const { depart, apres } = lire(db);

    assert.equal(rythme(apres.regles, '2027-01-04'), 3);
    assert.equal(rythme(apres.regles, '2027-01-05'), 2);
    assert.notEqual(apres.empreinte, depart.empreinte);

    const copie = readFileSync(process.env.HOUSEKEEPER_REGLES_ADOPTEES, 'utf8');

    assert.ok(copie.includes(RYTHME) && !copie.includes('Alex'));
    assert.equal(lire(db).apres.empreinte, apres.empreinte);
    assert.equal(readFileSync(process.env.HOUSEKEEPER_REGLES_ADOPTEES, 'utf8'), copie);
    assert.equal(turnDecisions(db, { ...contexte('Bruno'), rulesOn: true }, 'general').decisions_du_foyer[0].applique_au_calcul, true);
  });

  test('un refus ne change rien', () => {
    const db = base();

    proposer(db, 'Alex', RYTHME, '2');
    assert.equal(repondre(db, 'Bruno', 'refuse').etat, 'refusée');

    const { depart, apres } = lire(db);

    assert.equal(apres, depart);
  });

  test('valeur ou règle non permise : refus avant tout vote', () => {
    const db = base();
    const cas = [
      [RYTHME, 'beaucoup', 'invalid_value'], [RYTHME, '40', 'invalid_value'], ['cycle.rythme', '10', 'invalid_value'],
      [RYTHME, '3', 'no_change'], ['fetes', '2027-05-01', 'rule_not_modifiable'],
      ['messages.rappels_plafond', '9', 'rule_not_modifiable'], ['__proto__', '1', 'rule_not_modifiable']
    ];

    for (const [ruleId, valeur, refus] of cas) {
      assert.equal(proposer(db, 'Alex', ruleId, valeur).refusal, refus, `${ruleId} ${valeur}`);
    }

    assert.deepEqual(statuts(db), []);
  });

  test('une seule proposition en attente par règle', () => {
    const db = base();

    proposer(db, 'Alex', RYTHME, '2');
    assert.equal(proposer(db, 'Bruno', RYTHME, '4').refusal, 'conflicting_rule');
    assert.equal(proposer(db, 'Bruno', 'cycle.rythme', '21').enregistre, true);
  });

  test('sans réponse sous 72 heures, rien ne change', () => {
    const db = base();

    proposer(db, 'Alex', RYTHME, '2');

    assert.equal(repondre(db, 'Bruno', 'accept', 73 * HEURE).refusal, 'nothing_waiting');
    assert.equal(lire(db).apres.tours, undefined);
    assert.equal(rythme(lire(db).apres.regles, '2027-02-01'), 3);
  });
});

describe('les autres façons', () => {
  test('administratrice seule : la sienne passe aussitôt, celle d un autre l attend', () => {
    facon('admin');

    const db = base();

    assert.equal(proposer(db, 'Bruno', RYTHME, '2').etat, 'en attente d’accord');
    assert.equal(repondre(db, 'Chris', 'accept').refusal, 'nothing_waiting');
    assert.equal(repondre(db, 'Alex', 'accept').etat, 'en vigueur');
    assert.equal(proposer(db, 'Alex', 'cycle.rythme', '21').etat, 'en vigueur');
  });

  test('avis recueillis puis elle tranche', () => {
    facon('advice');

    const db = base();

    proposer(db, 'Bruno', RYTHME, '2');

    const avis = repondre(db, 'Chris', 'refuse');

    assert.equal(avis.avis_seulement, true);
    assert.equal(avis.etat, 'en attente d’accord');
    assert.equal(repondre(db, 'Alex', 'accept').etat, 'en vigueur');

    assert.equal(proposer(db, 'Alex', 'cycle.rythme', '21').etat, 'en attente d’accord');
    repondre(db, 'Bruno', 'accept');
    assert.equal(repondre(db, 'Alex', 'refuse').etat, 'refusée');
  });

  test('majorité : plus de la moitié de tous les membres', () => {
    facon('majority');

    const db = base();

    assert.equal(proposer(db, 'Bruno', RYTHME, '2').etat, 'en attente d’accord');
    assert.equal(repondre(db, 'Chris', 'accept').etat, 'en vigueur');

    proposer(db, 'Bruno', 'cycle.rythme', '21');
    assert.equal(repondre(db, 'Alex', 'refuse').etat, 'en attente d’accord');
    assert.equal(repondre(db, 'Chris', 'refuse').etat, 'refusée');
    assert.equal(valeurAu(lire(db).apres.regles.cycle.rythme, '2027-02-01'), 14);
  });

  test('retirée plus tard, l ancienne valeur revient sans réécrire la période passée', () => {
    facon('admin');

    const db = base();

    proposer(db, 'Alex', RYTHME, '2');

    const id = lignes(db, 'SELECT id FROM hk_decisions')[0].id;
    const retrait = executeHouseholdTool(db, 'revoke_decision', { decision_id: id }, contexte('Alex', 10 * 24 * HEURE));

    assert.equal(retrait.retire, true, JSON.stringify(retrait));

    const { apres } = lire(db);

    assert.equal(rythme(apres.regles, '2027-01-10'), 2);
    assert.equal(rythme(apres.regles, '2027-01-20'), 3);
  });
});

describe('effet sur le calcul', () => {
  const aspirateur = (db) => lignes(db, "SELECT jour FROM tr_tours WHERE tache = 'aspirateur' ORDER BY jour").map((l) => l.jour);
  // Un passage fait le 4, puis le tour suivant posé par l'entretien, à la distance du rythme.
  const calculer = (db, regles) => {
    const passer = (jour) => {
      const resume = entretenir(db, { regles, jour, maintenant: `${jour}T11:00:00+01:00` });

      assert.deepEqual(resume.erreurs, []);
    };

    db.exec(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
      VALUES ('q:essai', 'aspirateur', 'quotidien', '2027-01-04', 1, 1, 'fait', 'déclaration')`);
    passer('2027-01-05');

    return aspirateur(db);
  };

  test('les tours à venir changent avec le rythme adopté', () => {
    facon('admin');

    const db = base();

    proposer(db, 'Alex', RYTHME, '6');

    const attendus = calculer(base(), reglesDepot().regles);
    const changes = calculer(db, lire(db).apres.regles);

    assert.deepEqual(attendus, ['2027-01-04', '2027-01-07']);
    assert.deepEqual(changes, ['2027-01-04', '2027-01-10']);
  });

  test('l instantané lu par le moteur porte la règle adoptée, puis plus rien quand on éteint', async () => {
    facon('admin');

    const db = base();
    const mettre = () => mettreAJourInstantane({
      db, baseFile: BASE, foyerFile: FOYER, schemaFile: SCHEMA, prenoms: PRENOMS, maintenant: T0
    });

    await mettre();
    const origine = dernierInstantane(db).empreinte;

    proposer(db, 'Alex', RYTHME, '2');
    await mettre();
    assert.equal(rythme(dernierInstantane(db).regles, '2027-01-06'), 2);

    db.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'regles_adoptees'").run();
    await mettre();
    assert.equal(dernierInstantane(db).empreinte, origine);
  });

  test('l administratrice écrite en base est celle qui décide', () => {
    facon('admin');

    const db = base();

    db.prepare("INSERT OR REPLACE INTO fo_foyer (foyer_id, administratrice_id, cree_le, mis_a_jour) VALUES (1, 2, 'x', 'x')").run();

    assert.equal(proposer(db, 'Bruno', RYTHME, '2').etat, 'en vigueur');
    assert.equal(proposer(db, 'Alex', 'cycle.rythme', '21').etat, 'en attente d’accord');
  });
});

describe('relecture 3 : retirer une ancienne règle laisse la plus récente', () => {
  const decisions = (db) => lignes(db, 'SELECT id FROM hk_decisions WHERE revokes_id IS NULL ORDER BY id').map((l) => l.id);
  const retirer = (db, id, jours) => {
    const retrait = executeHouseholdTool(db, 'revoke_decision', { decision_id: id }, contexte('Alex', jours * 24 * HEURE));

    assert.equal(retrait.retire, true, JSON.stringify(retrait));
  };

  // Deux changements adoptés par l'administratrice, le 5 puis le 6 janvier.
  async function deux(db, ruleId, premier, second) {
    const mettre = (jours) => mettreAJourInstantane({
      db, baseFile: BASE, foyerFile: FOYER, schemaFile: SCHEMA, prenoms: PRENOMS,
      maintenant: new Date(T0.getTime() + jours * 24 * HEURE)
    });

    await mettre(0);

    for (const [rang, valeur] of [premier, second].entries()) {
      const fait = proposer(db, 'Alex', ruleId, valeur, {}, contexte('Alex', rang * 24 * HEURE));

      assert.equal(fait.etat, 'en vigueur', JSON.stringify(fait));
      await mettre(rang);
    }

    return decisions(db);
  }

  test('une valeur simple : A à 5, B à 7, on retire A puis B', async () => {
    facon('admin');

    const db = base();
    const [a, b] = await deux(db, RYTHME, '5', '7');

    retirer(db, a, 10);

    let { regles } = lire(db).apres;

    assert.equal(rythme(regles, '2027-01-05'), 5);
    assert.equal(rythme(regles, '2027-01-10'), 7);
    assert.equal(rythme(regles, '2027-01-15'), 7, 'retirer A ne défait pas B');
    assert.equal(rythme(regles, '2027-02-20'), 7);

    retirer(db, b, 20);
    ({ regles } = lire(db).apres);

    assert.equal(rythme(regles, '2027-01-20'), 7);
    assert.equal(rythme(regles, '2027-01-25'), 3);
    assert.equal(rythme(regles, '2027-01-04'), 3);
  });

  test('on retire la plus récente : la précédente revient', async () => {
    facon('admin');

    const db = base();
    const [, b] = await deux(db, RYTHME, '5', '7');

    retirer(db, b, 10);

    assert.equal(rythme(lire(db).apres.regles, '2027-01-10'), 7);
    assert.equal(rythme(lire(db).apres.regles, '2027-01-20'), 5);
  });

  test('les jours sans message : seules les dates ajoutées sont enregistrées, et partent avec leur décision', async () => {
    facon('admin');

    const db = base();
    const silence = (regles, jour) => valeurAu(regles.messages.silence, jour);
    const origine = silence(reglesDepot().regles, '2027-01-20');
    const [a] = await deux(db, 'messages.silence', '2027-05-01', '2027-05-01, 2027-05-08');
    const enregistrees = lignes(db, 'SELECT value_json AS v FROM hk_rule_changes ORDER BY decision_id').map((l) => l.v);

    assert.ok(enregistrees[0].includes('2027-05-01') && !enregistrees[0].includes('2027-01-01'), enregistrees[0]);
    assert.ok(enregistrees[1].includes('2027-05-08') && !enregistrees[1].includes('2027-05-01'), enregistrees[1]);

    retirer(db, a, 10);

    const { regles } = lire(db).apres;

    assert.deepEqual(silence(regles, '2027-01-10'), [...origine, '2027-05-01', '2027-05-08'].sort());
    assert.deepEqual(silence(regles, '2027-01-20'), [...origine, '2027-05-08'].sort());
    assert.equal(
      proposer(db, 'Alex', 'messages.silence', '2027-01-01', {}, contexte('Alex', 11 * 24 * HEURE)).refusal,
      'no_change'
    );
  });

  test('le texte dit au foyer ce qui est ajouté, sans deux-points', () => {
    facon('others');

    const db = base();
    const propose = proposer(db, 'Alex', 'messages.silence', '2027-05-01');

    assert.equal(propose.changement.apres, 'les jours déjà prévus, plus le 1er mai 2027', JSON.stringify(propose));
    assert.ok(!JSON.stringify(propose.changement).includes(' :'));
  });
});
