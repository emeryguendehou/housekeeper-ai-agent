// Comptes justes, choix du cycle : une tâche ouverte sur les deux cycles et dite faite à un jour
// antérieur au début du cycle en cours vaut pour l'ancien cycle, ou donne la question. Base en mémoire.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import '../src/completionFlow.js';
import { chargerFonctions } from '../src/fonctions.js';
import { executeHouseholdTool } from '../src/householdTools.js';
import { baseE03, contexte, lignes } from './e03Helpers.js';

const catalogue = chargerFonctions();

if (!catalogue.some((f) => f.nom === 'comptes_justes')) {
  catalogue.push({ nom: 'comptes_justes', libelle: 'comptes justes', anciens: ['comptes.justes'], variables: {} });
}

process.env.HOUSEKEEPER_FONCTIONS_FILE = join(mkdtempSync(join(tmpdir(), 'hk-cycle-')), 'fonctions.json');
writeFileSync(process.env.HOUSEKEEPER_FONCTIONS_FILE, JSON.stringify({ fonctions: catalogue }));

const base = (allumee = true) => baseE03({ fonctions: ['declarations', ...(allumee ? ['comptes_justes'] : [])] });

// Grand ménage en cours depuis le dimanche 27/12, précédent celui du 13/12, cuisine de Bruno ouverte sur les deux.
const DIMANCHE = '2026-12-27';
const LUNDI = '2026-12-28';

function declarer(db, texte, jour, args = {}) {
  return executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'kitchen', ...args },
    contexte('Bruno', jour, { userText: texte, doneSuccesses: 0, doneFailures: 0, doneCovers: [], cancelCovers: [] }));
}

const faites = (db) => lignes(db, `
  SELECT c.dimanche FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
  WHERE t.tache = 'kitchen' AND t.etat = 'fait'`).map((l) => l.dimanche);

describe('jour dit avant le début du cycle en cours', () => {
  for (const [texte, jour] of [
    ["j'ai fait la cuisine hier", DIMANCHE],
    ["j'ai fait la cuisine samedi", DIMANCHE],
    ["j'ai fait la cuisine avant-hier", DIMANCHE],
    ["j'ai fait la cuisine avant hier soir", LUNDI],
    ["j'ai fait la cuisine vendredi", LUNDI],
    ["cuisine faite il y a 3 jours", LUNDI]
  ]) {
    test(`${texte} (dit le ${jour}) : ancien cycle`, () => {
      const db = base();
      const resultat = declarer(db, texte, jour);

      assert.equal(resultat.done, true, JSON.stringify(resultat));
      assert.equal(resultat.cycle, 'precedent');
      assert.deepEqual(faites(db), ['2026-12-13']);
    });
  }

  for (const [texte, jour] of [
    ["j'ai fait la cuisine hier", LUNDI],
    ["j'ai fait la cuisine ce matin", DIMANCHE],
    ["j'ai fait la cuisine dimanche", LUNDI],
    ["j'ai fait la cuisine", DIMANCHE]
  ]) {
    test(`${texte} (dit le ${jour}) : cycle en cours, sans question`, () => {
      const db = base();

      assert.equal(declarer(db, texte, jour).cycle, 'en_cours');
      assert.deepEqual(faites(db), ['2026-12-27']);
    });
  }

  for (const [texte, jour, args] of [
    ["j'ai fait la cuisine hier et aujourd'hui", DIMANCHE, {}],
    ["j'ai fait la cuisine, samedi je ferai les toilettes", LUNDI, {}],
    // Gemini impose le cycle en cours alors que le jour dit le précède : la question.
    ["j'ai fait la cuisine hier", DIMANCHE, { cycle: 'en_cours' }]
  ]) {
    test(`ambigu « ${texte} » ${JSON.stringify(args)} : question, rien d'écrit`, () => {
      const db = base();

      assert.equal(declarer(db, texte, jour, args).refusal, 'cycle_choice_needed');
      assert.deepEqual(faites(db), []);
    });
  }

  test('attestation : même règle', () => {
    const db = base();
    const resultat = executeHouseholdTool(db, 'attest_cleaning_task_done',
      { task_code: 'kitchen', responsible_name: 'Bruno' },
      contexte('Alex', DIMANCHE, { userText: 'Bruno a fait la cuisine hier' }));

    assert.equal(resultat.cycle, 'precedent', JSON.stringify(resultat));
  });

  test('tâche ouverte sur le seul cycle en cours : noté là, comme avant', () => {
    const db = base();

    assert.equal(declarer(db, "j'ai fait la cuisine la semaine dernière", LUNDI, { cycle: 'precedent' }).done, true);
    assert.equal(declarer(db, "et la cuisine hier", DIMANCHE).cycle, 'en_cours');
  });

  test('fonction éteinte : la question, comme avant', () => {
    const db = base(false);

    assert.equal(declarer(db, "j'ai fait la cuisine hier", DIMANCHE).refusal, 'cycle_choice_needed');
    assert.equal(declarer(db, "j'ai fait la cuisine hier", DIMANCHE, { cycle: 'en_cours' }).done, true);
  });
});

describe('deux « pas mon tour » regroupés', () => {
  test('une clé par message réel : les deux signalements sont gardés', () => {
    const db = base(false);
    const ctx = contexte('Bruno', LUNDI, { userText: 'pas mon tour' });

    ctx.clesRafale = [ctx.messageKey, `${ctx.messageKey}-2`];

    for (const task_code of ['kitchen', 'toilets']) {
      const resultat = executeHouseholdTool(db, 'report_not_my_turn', { task_code }, ctx);

      assert.equal(resultat.signaled, true, JSON.stringify(resultat));
      assert.equal(resultat.deja_enregistre, false);
    }

    assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tr_evenements WHERE action = 'signalé'")[0].n, 2);
    assert.equal(ctx.messageKey, ctx.clesRafale[0], 'le contexte est rendu tel quel');
  });
});
