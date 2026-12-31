// E05 story 5.1 et R4 (fonction regles_visibles, ancien nom rules.show). Base en mémoire, règles du dépôt.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DECLARATION_REGLES, OUTIL_REGLES, listeRegles, outilRegles, reglesDisponibles, resumeRegles, valeurEnMots,
  vueRegles
} from '../src/reglesOutils.js';
import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import { REPORT_DECLARATION, declarationRapport, statusReport, systemReportTool } from '../src/systemReport.js';
import { entrees } from '../src/tours/valeurs.js';
import { baseE03 } from './e03Helpers.js';
import { reglesDepot } from './toursHelpers.js';

const REGLES = reglesDepot().regles;
const MAINTENANT = new Date('2026-12-30T12:00:00+01:00');
const AUJOURDHUI = '2026-12-30';

function base({ allumee = true, instantane = true, autres = [] } = {}) {
  const db = baseE03({ fonctions: ['declarations', ...(allumee ? ['regles_visibles'] : []), ...autres] });

  db.exec('DELETE FROM rg_snapshots');

  if (instantane) {
    db.prepare('INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, fichiers_json, valide_le) VALUES (1, ?, ?, ?, ?)')
      .run('essai', JSON.stringify(REGLES), '{}', '2026-12-29T10:00:00+01:00');
  }

  return db;
}

const contexte = (plus = {}) => ({ isGroup: false, memberName: 'Bruno', now: MAINTENANT, ...plus });

// Les règles de l'instantané, comptées à part du code testé (comme scripts/hk_releve_okr8.py).
function identifiants(noeud, trouves = new Set()) {
  if (noeud && typeof noeud === 'object') {
    if ('valeur' in noeud && 'id' in noeud) trouves.add(noeud.id);
    else Object.values(noeud).forEach((valeur) => identifiants(valeur, trouves));
  }

  return trouves;
}

describe('5.1 : une réponse par règle', () => {
  const regles = listeRegles(REGLES, AUJOURDHUI);

  test('toutes les règles de l\'instantané sont là, chacune avec valeur, date et pourquoi', () => {
    assert.deepEqual(regles.map((r) => r.id).sort(), [...identifiants(REGLES)].sort());
    assert.ok(regles.length >= 47);

    for (const r of regles) {
      const versions = [r.valeur === undefined ? null : r, ...(r.a_venir ?? [])].filter(Boolean);

      assert.ok(versions.length, r.id);

      for (const v of versions) assert.ok(v.valeur && v.depuis && v.pourquoi, r.id);
    }
  });

  test('les valeurs sont celles de l\'instantané, en vigueur puis à venir', () => {
    for (const r of regles) {
      const regle = r.id.split('.').reduce((noeud, cle) => noeud[cle], REGLES);
      const toutes = entrees(regle);
      const passees = toutes.filter((e) => e.depuis <= AUJOURDHUI);
      const futures = toutes.filter((e) => e.depuis > AUJOURDHUI);

      assert.equal(r.valeur, passees.length ? valeurEnMots(r.id, passees.at(-1).valeur) : undefined, r.id);
      assert.deepEqual((r.a_venir ?? []).map((v) => v.valeur), futures.map((e) => valeurEnMots(r.id, e.valeur)), r.id);
    }
  });

  test('en mots : ni deux-points, ni code interne, ni date chiffrée, ni identifiant technique', () => {
    for (const r of regles) {
      const texte = JSON.stringify([r.regle, r.valeur, r.depuis, r.pourquoi, r.a_venir ?? []].map(
        (x) => (typeof x === 'string' ? x : (x ?? []).map((v) => Object.values(v)))
      ));

      assert.ok(!/\d{4}-\d{2}-\d{2}/.test(texte), `${r.id} ${texte}`);
      assert.ok(!/\p{L}_\p{L}/u.test(texte), `${r.id} ${texte}`);
      assert.ok(!r.regle.includes(':') && !String(r.valeur).includes(':') && !String(r.pourquoi).includes(':'), r.id);
      assert.ok(!/^(taches|tours quotidien) /.test(r.regle), `libellé manquant ${r.id}`);
    }
  });

  test('exemples de valeurs', () => {
    assert.equal(valeurEnMots('cycle.rythme', 14), 'un cycle tous les 14 jours');
    assert.equal(valeurEnMots('tours_quotidien.aspirateur.marge', 1), '1 jour');
    assert.equal(
      valeurEnMots('messages.aspirateur_relances_semaine', ['19:15', '20:30']), '19 h 15 et 20 h 30'
    );
    assert.equal(valeurEnMots('messages.aspirateur_relances_week_end', ['14:00', '18:00']), '14 h et 18 h');
    assert.equal(
      valeurEnMots('remplacement.taches', ['aspirateur', 'volets', 'textiles']),
      'l\'aspirateur d\'entretien, les volets et les textiles'
    );
    assert.equal(valeurEnMots('fetes', ['2027-01-01']), 'vendredi 1er janvier 2027');
  });
});

describe('5.1 : outil et interrupteur', () => {
  test('allumée : la clé, la déclaration et les 47 règles, par thème aussi', () => {
    const db = base();
    const features = obligationFeatures(db);

    assert.equal(features.regles, true);
    assert.ok(obligationToolDeclarations(features).includes(DECLARATION_REGLES));

    const tout = executeHouseholdTool(db, OUTIL_REGLES, {}, contexte());

    // Sans les règles en un seul endroit, les fêtes annuelles ne sont pas appliquées, donc pas dites.
    assert.equal(tout.total, listeRegles(REGLES, AUJOURDHUI).length - 1);

    const absences = executeHouseholdTool(db, OUTIL_REGLES, { theme: 'absences' }, contexte());

    assert.ok(absences.total >= 4);
    assert.ok(absences.regles.every((r) => r.theme === 'Absences'));
    assert.deepEqual(outilRegles(db, { theme: 'inconnu' }, contexte()), { error: 'Paramètres invalides.' });
    assert.deepEqual(outilRegles(db, { membre: 'Alex' }, contexte()), { error: 'Paramètres invalides.' });
  });

  test('éteinte : rien de neuf, outil refusé, état inchangé', () => {
    const db = base({ allumee: false });
    const features = obligationFeatures(db);

    assert.equal(Object.hasOwn(features, 'regles'), false);
    assert.ok(!obligationToolDeclarations(features).some((d) => d.name === OUTIL_REGLES));
    assert.ok(executeHouseholdTool(db, OUTIL_REGLES, {}, contexte()).error);
    assert.ok(!statusReport(db, { now: MAINTENANT, env: {} }).includes('Règles du foyer'));
    assert.equal(declarationRapport({ regles: false }), REPORT_DECLARATION);
  });

  test('dans le groupe : refusé', () => {
    const db = base();

    assert.ok(executeHouseholdTool(db, OUTIL_REGLES, {}, contexte({ isGroup: true })).error);
  });

  test('instantané absent : outil non proposé, erreur claire, pas de vue ni de résumé', () => {
    const db = base({ instantane: false });

    assert.equal(reglesDisponibles(db), false);
    assert.equal(Object.hasOwn(obligationFeatures(db), 'regles'), false);
    assert.deepEqual(outilRegles(db, {}, contexte()), { error: 'Règles indisponibles pour le moment.' });
    assert.equal(vueRegles(db, { now: MAINTENANT }), null);
    assert.equal(resumeRegles(db, { now: MAINTENANT }), null);
  });
});

describe('R4 : vue « règles » de la page d\'état', () => {
  test('résumé dans l\'état, liste complète dans la vue, sans numéro ni deux-points', () => {
    const db = base({ autres: ['suivi'] });
    const total = listeRegles(REGLES, AUJOURDHUI).length - 1;

    assert.ok(statusReport(db, { now: MAINTENANT, env: {} }).includes(`Règles du foyer, ${total} règles.`));

    const admin = contexte({ memberName: 'Alex', processedAt: MAINTENANT });
    const resultat = systemReportTool(db, { view: 'regles' }, admin);

    assert.equal(resultat.success, true, JSON.stringify(resultat));

    const lignes = admin.systemReport.split('\n').filter((ligne) => ligne.startsWith('• '));

    assert.ok(lignes.length >= total);
    assert.ok(!admin.systemReport.includes(':'));
    assert.ok(!/(\d[ .]?){9,}/.test(admin.systemReport));
    assert.deepEqual(declarationRapport({ regles: true }).parameters.properties.view.enum, ['sante', 'etat', 'regles']);
    assert.ok(systemReportTool(db, { view: 'regles' }, contexte({ memberName: 'Bruno' })).error);
  });

  test('éteinte : la vue « regles » est un paramètre invalide', () => {
    const db = base({ allumee: false, autres: ['suivi'] });

    assert.deepEqual(
      systemReportTool(db, { view: 'regles' }, contexte({ memberName: 'Alex' })),
      { error: 'Paramètres invalides.' }
    );
  });
});

describe('relecture 11 : thèmes, libellés et fêtes annuelles', () => {
  const ANNUELLES = 'Fêtes qui reviennent chaque année';

  test('le planning a son thème et ses libellés, aucun nom interne ne s\'affiche', () => {
    const db = base();
    const tout = outilRegles(db, {}, contexte());
    const vue = vueRegles(db, { now: MAINTENANT });

    for (const r of tout.regles) {
      assert.ok(!/_/.test(r.theme) && !/^[a-z]/.test(r.theme), r.theme);
      assert.ok(!/^[a-z]/.test(r.regle), r.regle);
    }

    assert.ok(DECLARATION_REGLES.parameters.properties.theme.enum.includes('planning'));

    const planning = outilRegles(db, { theme: 'planning' }, contexte()).regles;

    assert.deepEqual([...new Set(planning.map((r) => r.theme))], ['Planning appris']);
    assert.deepEqual(planning.map((r) => r.valeur).sort(), [
      '1 question au plus tous les 30 jours', '3 empêchements le même jour', 'les 42 derniers jours'
    ]);
    assert.ok(!/fetes|\bplanning question|empechements/.test(vue), vue);
  });

  test('les fêtes annuelles ne sont dites qu\'avec les règles en un seul endroit', () => {
    const eteinte = base();

    assert.ok(!outilRegles(eteinte, {}, contexte()).regles.some((r) => r.regle === ANNUELLES));
    assert.ok(!vueRegles(eteinte, { now: MAINTENANT }).includes(ANNUELLES));

    const allumee = base({ autres: ['regles_source_unique'] });
    const annuelles = outilRegles(allumee, { theme: 'fetes' }, contexte()).regles.find((r) => r.regle === ANNUELLES);

    assert.equal(annuelles?.theme, 'Fêtes');
    assert.equal(outilRegles(allumee, {}, contexte()).total, listeRegles(REGLES, AUJOURDHUI).length);
    assert.ok(vueRegles(allumee, { now: MAINTENANT }).includes(ANNUELLES));
  });
});
