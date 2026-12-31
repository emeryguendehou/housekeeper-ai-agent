// E03 étape A : « laquelle ? ». Quand une déclaration « fait » est ambiguë, l'agent pose une question au lieu
// d'écrire (fonction desambiguation, ancien nom declarations.ask, éteinte par défaut). Ce fichier prouve :
//  1. les cas de la table (0, 1, 2 tâches ouvertes ; mot nommé ou non ; aspirateur ; textiles ; « tout » ; partiel) ;
//  2. aucune écriture quand la question est posée, un refus compté, la réponse qui suit déclare ;
//  3. fonction éteinte ou sans ligne : résultats et déclarations identiques à ceux d'avant ;
//  4. groupe, témoin, voix, avant la bascule.
// Aucun réseau, numéros fictifs, base en mémoire.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ambiguite, desambiguationAllumee, estDeclarationNue, questionTextiles, sujetsNommes, tachesOuvertes
} from '../src/desambiguation.js';
import { executeHouseholdTool, obligationFeatures, obligationToolDeclarations } from '../src/householdTools.js';
import { questionText } from '../src/reactionDone.js';
import { QUESTION_ASPIRATEUR, QUESTION_TEXTILES } from '../src/desambiguation.js';
import { baseE03, contexte, lignes, tourAspirateur } from './e03Helpers.js';

const JOUR = '2026-12-28';
const avec = () => baseE03({ fonctions: ['declarations', 'desambiguation'] });
const sans = () => baseE03({ fonctions: ['declarations'] });
const outil = (db, nom, args, texte, membre = 'Alex', extra = {}) =>
  executeHouseholdTool(db, nom, args, contexte(membre, JOUR, { userText: texte, ...extra }));
const declare = (db, code, texte, membre = 'Alex', extra = {}, args = {}) =>
  outil(db, 'declare_my_cleaning_task_done', { task_code: code, cycle: 'en_cours', ...args }, texte, membre, extra);
const aucunDeuxPoints = (texte) => assert.ok(!String(texte).includes(':'), String(texte));

const TEXTILES_BAIN = 'la salle de bain et les textiles';

test('fonction : allumée seulement avec une ligne allumée', () => {
  assert.equal(desambiguationAllumee(avec()), true);
  assert.equal(desambiguationAllumee(sans()), false);
  assert.equal(desambiguationAllumee(baseE03({ fonctions: ['declarations'], eteintes: ['desambiguation'] })), false);
});

test('tâches ouvertes : sans doublon, salle de bain avec les textiles, aspirateur d entretien après la bascule', () => {
  const db = avec();

  assert.deepEqual(tachesOuvertes(db, 'Alex', JOUR).map((t) => t.cle), ['bathroom', 'toilets']);
  assert.equal(tachesOuvertes(db, 'Alex', JOUR)[0].phrase, TEXTILES_BAIN);
  assert.deepEqual(tachesOuvertes(db, 'Bruno', JOUR).map((t) => t.cle), ['kitchen', 'vacuum_deep']);

  tourAspirateur(db, 'Bruno', '2026-12-27');
  assert.deepEqual(tachesOuvertes(db, 'Bruno', JOUR).map((t) => t.cle), ['kitchen', 'vacuum_deep', 'vacuum_regular']);

  // Un tour futur ou déjà fait ne compte pas.
  const autre = avec();

  tourAspirateur(autre, 'Bruno', '2026-12-30');
  tourAspirateur(autre, 'Chris', '2026-12-26', 'fait');
  assert.equal(tachesOuvertes(autre, 'Bruno', JOUR).some((t) => t.cle === 'vacuum_regular'), false);
  assert.equal(tachesOuvertes(autre, 'Chris', JOUR).some((t) => t.cle === 'vacuum_regular'), false);
});

test('tâches ouvertes : avant la bascule, aucune tâche lue, aucun aspirateur d entretien', () => {
  const db = baseE03({ bascule: false, fonctions: ['declarations', 'desambiguation'] });

  assert.deepEqual(tachesOuvertes(db, 'Alex', JOUR), []);
});

// ------------------------------------------------------------
// La table des phrases (fonction pure)
// ------------------------------------------------------------

const BAIN_TOILETTES = [
  { cle: 'bathroom', phrase: TEXTILES_BAIN }, { cle: 'toilets', phrase: 'les toilettes' }
];
const ASPI_DEUX = [
  { cle: 'kitchen', phrase: 'la cuisine' }, { cle: 'vacuum_deep', phrase: 'l\'aspirateur dans toute la maison' },
  { cle: 'vacuum_regular', phrase: 'l\'aspirateur d\'entretien' }
];
const UNE = [{ cle: 'kitchen', phrase: 'la cuisine' }];

const PHRASES = [
  // [texte, candidats, argument, genre attendu]
  ['j\'ai fini', BAIN_TOILETTES, { code: 'bathroom' }, 'laquelle'],
  ['c\'est fait', BAIN_TOILETTES, { code: 'toilets' }, 'laquelle'],
  ['ok c\'est bon j\'ai terminé', BAIN_TOILETTES, { code: 'bathroom' }, 'laquelle'],
  ['voilà', BAIN_TOILETTES, { code: 'bathroom' }, 'laquelle'],
  ['fini !', BAIN_TOILETTES, { code: 'bathroom' }, 'laquelle'],
  ['j\'ai fait la salle de bain', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['ma sdb est faite', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['SALLE DE BAIN faite', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['j\'ai fait les toilettes', BAIN_TOILETTES, { code: 'toilets' }, null],
  ['les wc sont faits', BAIN_TOILETTES, { code: 'toilets' }, null],
  ['les toilettes c\'est fait', BAIN_TOILETTES, { code: 'toilets' }, null],
  ['j\'ai tout fini', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['les deux sont faites', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['j\'ai fait toutes mes tâches', BAIN_TOILETTES, { code: 'toilets' }, null],
  ['j\'ai fini les textiles', BAIN_TOILETTES, { code: 'bathroom' }, 'textiles'],
  ['textiles faits', BAIN_TOILETTES, { code: 'bathroom' }, 'textiles'],
  ['le linge est fait', BAIN_TOILETTES, { code: 'bathroom' }, 'textiles'],
  ['la lessive c\'est fait', BAIN_TOILETTES, { code: 'bathroom' }, 'textiles'],
  ['j\'ai fait les textiles', BAIN_TOILETTES, { code: 'laundry', outil: 'declare_turn_done' }, 'textiles'],
  ['j\'ai fait la salle de bain et les textiles', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['les textiles et la sdb c\'est fait', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['j\'ai fait seulement les textiles', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['juste les textiles', BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['les textiles', BAIN_TOILETTES, { code: 'bathroom', partiel: true }, null],
  ['j\'ai passé l\'aspirateur', ASPI_DEUX, { code: 'vacuum_deep' }, 'aspirateur'],
  ['aspirateur fait', ASPI_DEUX, { code: 'vacuum_regular', outil: 'declare_turn_done' }, 'aspirateur'],
  ['aspirateur du grand ménage fait', ASPI_DEUX, { code: 'vacuum_deep' }, null],
  ['j\'ai passé l\'aspirateur dans toute la maison', ASPI_DEUX, { code: 'vacuum_deep' }, null],
  ['aspirateur partout c\'est fait', ASPI_DEUX, { code: 'vacuum_deep' }, null],
  ['j\'ai fait mon passage d\'aspirateur', ASPI_DEUX, { code: 'vacuum_regular', outil: 'declare_turn_done' }, null],
  ['aspirateur d\'entretien fait', ASPI_DEUX, { code: 'vacuum_regular', outil: 'declare_turn_done' }, null],
  ['j\'ai fait la cuisine', ASPI_DEUX, { code: 'kitchen' }, null],
  ['c\'est fait', ASPI_DEUX, { code: 'kitchen' }, 'laquelle'],
  ['j\'ai passé l\'aspirateur', [{ cle: 'vacuum_deep', phrase: 'x' }, { cle: 'kitchen', phrase: 'y' }], { code: 'vacuum_deep' }, null],
  ['moi j\'ai passé l\'aspi', [{ cle: 'vacuum_deep', phrase: 'x' }], { code: 'vacuum_regular', outil: 'declare_turn_done' }, 'aspirateur'],
  ['j\'ai passé l\'aspirateur d\'entretien', [{ cle: 'vacuum_deep', phrase: 'x' }], { code: 'vacuum_regular', outil: 'declare_turn_done' }, null],
  ['j\'ai fini', UNE, { code: 'kitchen' }, null],
  ['j\'ai fini', [], { code: 'kitchen' }, null],
  ['', BAIN_TOILETTES, { code: 'bathroom' }, null],
  [undefined, BAIN_TOILETTES, { code: 'bathroom' }, null],
  ['j\'ai fait la vaisselle', BAIN_TOILETTES, { code: 'toilets' }, null]
];

for (const [texte, candidats, argument, attendu] of PHRASES) {
  test(`phrase « ${texte} » pour ${candidats.map((c) => c.cle).join('+') || 'rien'} donne ${attendu ?? 'aucune question'}`, () => {
    const trouve = ambiguite(texte, candidats, { outil: 'declare_my_cleaning_task_done', ...argument });

    assert.equal(trouve?.genre ?? null, attendu);

    if (trouve) aucunDeuxPoints(trouve.message);
  });
}

// « laquelle » : seulement pour une déclaration nue. Tout message qui contient autre chose laisse le modèle choisir.
const NUES = [
  'j\'ai fini', 'J\'ai fini !', 'j\'ai terminé', 'c\'est fait', 'C\'est fait ✅', 'c\'est fini', 'terminé', 'Terminé 👍',
  'fini', 'fait', 'done', 'c\'est bon', 'c\'est bon j\'ai fait ma tâche', 'C\'est bon, j\'ai fait ma tâche !',
  'bonjour j\'ai fini', 'Bonsoir, c\'est fait', 'j\'ai fini merci', 'merci c\'est fait 😊', 'voilà c\'est fait',
  'ça y est j\'ai terminé', 'ça y est', 'j\'ai fini ma tâche', 'ma tâche est faite', 'j\'ai bien fini', 'ok c\'est fait',
  's\'il te plaît c\'est fait 🙏', 'j\'ai fait ma part', 'euh j\'ai fini', 'je viens de finir'.replace('finir', 'terminer'),
  'j\'ai fini ✅✅', '✅ fait', 'Fait.', 'c\'est fait, merci beaucoup !'
];
const DESIGNENT = [
  'oui', 'Oui !', 'oui j\'ai fini', 'oui c\'est ça', 'le grand ménage', 'seulement mon passage', 'j\'ai fait les chiottes',
  'j\'ai lavé le sol', 'les sanitaires', 'la douche', 'le séjour', 'j\'ai fini les chiottes', 'c\'est fait pour la douche',
  'j\'ai fini hier soir', 'j\'ai fait un truc', 'j\'ai fait la salle de bain', 'la cuisine', 'j\'ai nettoyé le plan de travail',
  'les toilettes c\'est fait', 'tout est fait', 'les deux', '👍', 'ok', 'merci', 'j\'ai fini la poubelle', 'serpillère',
  'j\'ai fini, il reste juste la douche', 'non', 'laquelle ?', 'je sais pas', 'j\'ai fini toute la maison'
];

for (const texte of NUES) {
  test(`déclaration nue « ${texte} » : la question laquelle est posée`, () => {
    assert.equal(estDeclarationNue(texte), true);
    assert.equal(ambiguite(texte, BAIN_TOILETTES, { outil: 'declare_my_cleaning_task_done', code: 'bathroom' })?.genre, 'laquelle');
  });
}

for (const texte of DESIGNENT) {
  test(`message « ${texte} » : aucune question, le modèle choisit`, () => {
    assert.equal(estDeclarationNue(texte), false);
    assert.equal(ambiguite(texte, BAIN_TOILETTES, { outil: 'declare_my_cleaning_task_done', code: 'bathroom' }), null);
    assert.equal(ambiguite(texte, ASPI_DEUX, { outil: 'declare_my_cleaning_task_done', code: 'kitchen' }), null);
  });
}

test('déclaration nue dans le groupe : les mentions ne désignent rien', () => {
  assert.equal(estDeclarationNue('@bot j\'ai fini'), true);
  assert.equal(estDeclarationNue('@33600000099 c\'est fait 👍'), true);
  assert.equal(estDeclarationNue('@bot j\'ai fini la cuisine'), false);
});

test('déclaration nue d\'un témoin : le prénom du responsable vaut « il »', () => {
  assert.equal(estDeclarationNue('Bruno a fini', 'Bruno'), true);
  assert.equal(estDeclarationNue('Bruno a fini sa tâche !', 'Bruno'), true);
  assert.equal(estDeclarationNue('c\'est fait pour Bruno', 'Bruno'), true);
  assert.equal(estDeclarationNue('il a fini', 'Bruno'), true);
  assert.equal(estDeclarationNue('Bruno a fini la cuisine', 'Bruno'), false);
  assert.equal(estDeclarationNue('Bruno a fini', null), false);
  assert.equal(ambiguite('Bruno a fini', BAIN_TOILETTES, { code: 'bathroom', responsable: 'Bruno' })?.genre, 'laquelle');
  assert.equal(ambiguite('Bruno a fini les chiottes', BAIN_TOILETTES, { code: 'bathroom', responsable: 'Bruno' }), null);
});

test('déclaration nue : un texte long ou vide n\'en est pas une', () => {
  assert.equal(estDeclarationNue(''), false);
  assert.equal(estDeclarationNue(undefined), false);
  assert.equal(estDeclarationNue('   '), false);
  assert.equal(estDeclarationNue('j\'ai fini '.repeat(20)), false);
});

test('« oui » en réponse à sa propre question : aucune question, ni pour les textiles ni pour l\'aspirateur', () => {
  assert.equal(ambiguite('oui', BAIN_TOILETTES, { code: 'bathroom' }), null);
  assert.equal(ambiguite('oui j\'ai fait les textiles', BAIN_TOILETTES, { code: 'bathroom' }), null);
  assert.equal(ambiguite('Oui, l\'aspirateur', ASPI_DEUX, { code: 'vacuum_deep' }), null);
  assert.equal(ambiguite('ouais j\'ai passé l\'aspirateur', ASPI_DEUX, { code: 'vacuum_regular', outil: 'declare_turn_done' }), null);
  // Sans « oui », les mêmes messages posent la question.
  assert.equal(ambiguite('j\'ai fait les textiles', BAIN_TOILETTES, { code: 'bathroom' })?.genre, 'textiles');
  assert.equal(ambiguite('j\'ai passé l\'aspirateur', ASPI_DEUX, { code: 'vacuum_deep' })?.genre, 'aspirateur');
});

test('aspirateur : pas de question quand le message précise (entretien, mon passage, grand ménage, toute la maison, les deux)', () => {
  for (const texte of [
    'aspirateur d\'entretien fait', 'j\'ai fait mon passage d\'aspirateur', 'aspirateur du grand ménage fait',
    'j\'ai passé l\'aspirateur dans toute la maison', 'aspirateur partout', 'les deux aspirateurs',
    'aspirateur du grand ménage et mon passage d\'entretien', 'l\'aspirateur tout est fait', 'aspirateur dans tout l\'appartement'
  ]) {
    assert.equal(ambiguite(texte, ASPI_DEUX, { code: 'vacuum_deep' }), null, texte);
  }

  assert.equal(sujetsNommes('aspirateur du grand ménage et mon passage d\'entretien').aspirateur, 'les_deux');
});

test('textiles : pas de question quand le message précise (salle de bain, seulement, juste)', () => {
  for (const texte of [
    'j\'ai fait la salle de bain et les textiles', 'les textiles de la salle de bain', 'textiles et sdb', 'seulement les textiles',
    'juste le linge'
  ]) {
    assert.equal(ambiguite(texte, BAIN_TOILETTES, { code: 'bathroom' }), null, texte);
  }
});

// Textiles : « cette semaine » seulement si la salle de bain ouverte est celle de la semaine en cours.
test('textiles : la salle de bain ouverte est d\'un cycle antérieur, la question ne dit pas « cette semaine »', () => {
  const db = avec();

  // Cycle du 27/12 fait : il ne reste que la salle de bain du 13/12 (échéance le samedi 19 décembre).
  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE cle = 'gm:2026-12-27:bathroom'").run();

  const ouvertes = tachesOuvertes(db, 'Alex', JOUR);
  const bain = ouvertes.find((t) => t.cle === 'bathroom');

  assert.equal(bain.cetteSemaine, false);
  assert.equal(bain.echeance, '2026-12-19');

  const resultat = declare(db, 'bathroom', 'j\'ai fini les textiles');

  assert.equal(resultat.refusal, 'ambiguous_task', JSON.stringify(resultat));
  assert.equal(resultat.message, 'Les textiles font partie de la salle de bain du samedi 19 décembre. As-tu terminé toute la salle de bain ?');
  assert.ok(!/cette semaine/i.test(resultat.message));
  aucunDeuxPoints(resultat.message);
});

test('textiles : la salle de bain du cycle en cours est ouverte, « cette semaine » reste dit (même avec un cycle antérieur ouvert)', () => {
  const db = avec();
  const bain = tachesOuvertes(db, 'Alex', JOUR).find((t) => t.cle === 'bathroom');

  assert.equal(bain.cetteSemaine, true);
  assert.equal(declare(db, 'bathroom', 'j\'ai fini les textiles').message, QUESTION_TEXTILES);

  // Cycle du 13/12 fait, seul le cycle du 27/12 reste : « cette semaine ».
  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE cle = 'gm:2026-12-13:bathroom'").run();
  assert.equal(tachesOuvertes(db, 'Alex', JOUR).find((t) => t.cle === 'bathroom').cetteSemaine, true);
  assert.equal(declare(db, 'bathroom', 'j\'ai fini les textiles').message, QUESTION_TEXTILES);

  // Le samedi qui clôt la semaine du cycle, c'est encore « cette semaine » ; le dimanche suivant, la salle de bain
  // encore ouverte est d'un cycle antérieur.
  assert.equal(tachesOuvertes(db, 'Alex', '2027-01-02').find((t) => t.cle === 'bathroom').cetteSemaine, true);
  assert.equal(tachesOuvertes(db, 'Alex', '2027-01-03').find((t) => t.cle === 'bathroom').cetteSemaine, false);
});

test('question des textiles d\'un cycle antérieur : sans échéance connue, pas de date', () => {
  assert.equal(questionTextiles(null), 'Les textiles font partie de la salle de bain. As-tu terminé toute la salle de bain ?');
  assert.equal(questionTextiles('2026-12-19'), 'Les textiles font partie de la salle de bain du samedi 19 décembre. As-tu terminé toute la salle de bain ?');
  assert.equal(questionTextiles('2027-01-01'), 'Les textiles font partie de la salle de bain du vendredi 1er janvier. As-tu terminé toute la salle de bain ?');
  aucunDeuxPoints(questionTextiles('2026-12-19'));
  aucunDeuxPoints(questionTextiles(null));
});

test('outil : la question posée est signalée au runtime (questionPosee), pas sans question', () => {
  const db = avec();
  const posee = contexte('Alex', JOUR, { userText: 'j\'ai fini' });
  const resultat = executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, posee);

  assert.equal(resultat.refusal, 'ambiguous_task');
  assert.equal(posee.questionPosee, true);

  const nette = contexte('Alex', JOUR, { userText: 'la douche' });

  assert.equal(executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, nette).done, true);
  assert.equal(nette.questionPosee, undefined);

  // Fonction éteinte : aucune question, aucun signal.
  const eteinte = contexte('Alex', JOUR, { userText: 'j\'ai fini' });

  executeHouseholdTool(sans(), 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, eteinte);
  assert.equal(eteinte.questionPosee, undefined);
});

test('outil : « le grand ménage », « la douche », « oui » et les autres ne posent plus laquelle, la déclaration part', () => {
  for (const texte of ['le grand ménage', 'la douche', 'les sanitaires', 'j\'ai lavé le sol', 'seulement mon passage', 'le séjour']) {
    const db = avec();
    const resultat = declare(db, 'bathroom', texte);

    assert.notEqual(resultat.refusal, 'ambiguous_task', `${texte} ${JSON.stringify(resultat)}`);
    assert.equal(resultat.done, true, `${texte} ${JSON.stringify(resultat)}`);
  }

  // « oui » en réponse à sa propre question, après la question des textiles.
  const db = avec();

  assert.equal(declare(db, 'bathroom', 'j\'ai fini les textiles').refusal, 'ambiguous_task');
  assert.equal(declare(db, 'bathroom', 'oui').done, true);
});

test('textes des questions : ceux du plan, sans deux-points', () => {
  assert.equal(ambiguite('fini', BAIN_TOILETTES, { code: 'bathroom' }).message, questionText(BAIN_TOILETTES.map((c) => c.phrase)));
  assert.equal(ambiguite('textiles', BAIN_TOILETTES, { code: 'bathroom' }).message, QUESTION_TEXTILES);
  assert.equal(ambiguite('aspirateur', ASPI_DEUX, { code: 'vacuum_deep' }).message, QUESTION_ASPIRATEUR);
  assert.equal(QUESTION_TEXTILES, 'Cette semaine les textiles font partie de la salle de bain. As-tu terminé toute la salle de bain ?');
  assert.equal(QUESTION_ASPIRATEUR, 'Tu as passé l’aspirateur du grand ménage dans toute la maison, ou seulement ton passage d’entretien ?');
  aucunDeuxPoints(QUESTION_TEXTILES);
  aucunDeuxPoints(QUESTION_ASPIRATEUR);
});

test('sujets nommés : accents, majuscules, apostrophes', () => {
  assert.equal(sujetsNommes('La Salle de Bain').salleDeBain, true);
  assert.equal(sujetsNommes('l’aspirateur d’entretien').aspirateur, 'entretien');
  assert.equal(sujetsNommes('l\'aspirateur du grand ménage').aspirateur, 'grand_menage');
  assert.equal(sujetsNommes('l\'aspirateur').aspirateur, 'sans_precision');
  assert.equal(sujetsNommes('rien').mot, false);
});

// ------------------------------------------------------------
// Les outils : refus sans écriture, réponse qui déclare
// ------------------------------------------------------------

const compte = (db) => ({
  evenements: lignes(db, 'SELECT COUNT(*) AS n FROM tm_events')[0].n,
  actions: lignes(db, 'SELECT COUNT(*) AS n FROM hk_tool_actions')[0].n,
  ob: lignes(db, 'SELECT COUNT(*) AS n FROM ob_events')[0].n,
  etats: JSON.stringify(lignes(db, 'SELECT cle, etat FROM tr_tours ORDER BY id'))
});

test('deux tâches ouvertes et aucune nommée : question, rien d écrit, refus compté, pas de ✅', () => {
  const db = avec();
  const avant = compte(db);
  const contextAvec = contexte('Alex', JOUR, { userText: 'j\'ai fini' });
  const resultat = executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, contextAvec);

  assert.equal(resultat.done, false);
  assert.equal(resultat.refusal, 'ambiguous_task');
  assert.equal(resultat.message, questionText([TEXTILES_BAIN, 'les toilettes']));
  assert.ok(resultat.instruction.includes('telle quelle'));
  aucunDeuxPoints(resultat.message);
  assert.deepEqual(compte(db), avant);
  assert.equal(contextAvec.doneFailures, 1);
  assert.equal(contextAvec.doneSuccesses, undefined);
});

test('la réponse nomme la tâche : la déclaration passe', () => {
  const db = avec();

  assert.equal(declare(db, 'bathroom', 'j\'ai fini').refusal, 'ambiguous_task');

  const reponse = declare(db, 'bathroom', 'la salle de bain');

  assert.equal(reponse.done, true, JSON.stringify(reponse));
  assert.equal(lignes(db, "SELECT COUNT(*) AS n FROM tm_tasks WHERE task_code = 'bathroom' AND status = 'completed'")[0].n >= 1, true);
});

test('une seule tâche ouverte : déclaration directe', () => {
  const db = avec();

  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE tache = 'toilets'").run();
  const resultat = declare(db, 'bathroom', 'j\'ai fini');

  assert.equal(resultat.done, true, JSON.stringify(resultat));
});

test('aucune tâche ouverte : le refus habituel, pas la question', () => {
  const db = avec();

  db.prepare("UPDATE tr_tours SET etat = 'fait' WHERE titulaire_id = 3").run();
  const resultat = declare(db, 'mop', 'j\'ai fini', 'Chris');

  assert.notEqual(resultat.refusal, 'ambiguous_task');
});

test('textiles : la question est posée avant d écrire la salle de bain', () => {
  const db = avec();
  const avant = compte(db);
  const resultat = declare(db, 'bathroom', 'j\'ai fini les textiles');

  assert.equal(resultat.refusal, 'ambiguous_task');
  assert.equal(resultat.message, QUESTION_TEXTILES);
  assert.deepEqual(compte(db), avant);
  assert.equal(declare(db, 'bathroom', 'oui toute la salle de bain').done, true);
});

test('aspirateur : la question quand les deux passages sont ouverts, puis la précision déclare', () => {
  const db = avec();

  tourAspirateur(db, 'Bruno', '2026-12-27');
  const question = declare(db, 'vacuum_deep', 'j\'ai passé l\'aspirateur', 'Bruno');

  assert.equal(question.refusal, 'ambiguous_task');
  assert.equal(question.message, QUESTION_ASPIRATEUR);

  const reponse = declare(db, 'vacuum_deep', 'dans toute la maison', 'Bruno');

  assert.equal(reponse.done, true, JSON.stringify(reponse));
});

test('aspirateur : un seul passage ouvert, déclaration directe', () => {
  const db = avec();
  const reponse = declare(db, 'vacuum_deep', 'j\'ai passé l\'aspirateur', 'Bruno');

  assert.equal(reponse.done, true, JSON.stringify(reponse));
});

test('attestation : le témoin voit la question sur les tâches du responsable', () => {
  const db = avec();
  const resultat = outil(db, 'attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno', cycle: 'en_cours' }, 'Bruno a fini', 'Chris');

  assert.equal(resultat.refusal, 'ambiguous_task');
  assert.ok(resultat.message.startsWith('Bruno a encore la cuisine'), resultat.message);
  assert.ok(resultat.message.endsWith('as-tu vue terminée ?'), resultat.message);
  aucunDeuxPoints(resultat.message);

  const nomme = outil(db, 'attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno', cycle: 'en_cours' }, 'Bruno a fini la cuisine', 'Chris');

  assert.equal(nomme.done, true, JSON.stringify(nomme));
});

test('déclaration d un tour : l aspirateur d entretien sans précision demande laquelle des deux', () => {
  const db = avec();

  tourAspirateur(db, 'Bruno', '2026-12-27');
  db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('aspirateur_entretien', 1, 'essai', 'x')").run();

  const resultat = outil(db, 'declare_turn_done', { obligation: 'vacuum_regular' }, 'aspirateur fait', 'Bruno');

  assert.equal(resultat.refusal, 'ambiguous_task', JSON.stringify(resultat));
  assert.equal(resultat.message, QUESTION_ASPIRATEUR);
});

test('sans texte du message (outil appelé sans userText) : comme avant', () => {
  const db = avec();
  const resultat = executeHouseholdTool(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom', cycle: 'en_cours' }, contexte('Alex', JOUR));

  assert.equal(resultat.done, true, JSON.stringify(resultat));
});

test('transcription d un vocal : le texte passe par la même règle', () => {
  const db = avec();

  assert.equal(declare(db, 'bathroom', 'euh voilà j\'ai fini').refusal, 'ambiguous_task');
  assert.equal(declare(db, 'bathroom', 'euh voilà j\'ai fini la salle de bain').done, true);
});

test('groupe : la même question, même règle, avec le même refus', () => {
  const db = avec();
  const resultat = declare(db, 'bathroom', '@bot j\'ai fini', 'Alex', { isGroup: true });

  assert.equal(resultat.refusal, 'ambiguous_task', JSON.stringify(resultat));
  assert.notEqual(declare(db, 'bathroom', '@bot j\'ai fini la salle de bain', 'Alex', { isGroup: true }).refusal, 'ambiguous_task');
});

// ------------------------------------------------------------
// Inertie : fonction éteinte ou sans ligne
// ------------------------------------------------------------

test('fonction éteinte ou sans ligne : résultats identiques à ceux d avant, déclarations inchangées', () => {
  for (const base of [sans, () => baseE03({ fonctions: ['declarations'], eteintes: ['desambiguation'] })]) {
    const db = base();
    const resultat = declare(db, 'bathroom', 'j\'ai fini');

    assert.equal(resultat.done, true, JSON.stringify(resultat));
    assert.notEqual(resultat.refusal, 'ambiguous_task');
  }

  const eteinte = JSON.stringify(obligationToolDeclarations(obligationFeatures(sans())));
  const allumee = JSON.stringify(obligationToolDeclarations(obligationFeatures(avec())));

  assert.equal(allumee, eteinte);
});

test('fonction sans table sw_fonctions : aucun changement', () => {
  const db = sans();

  db.exec('DROP TABLE sw_fonctions');
  assert.equal(desambiguationAllumee(db), false);
});
