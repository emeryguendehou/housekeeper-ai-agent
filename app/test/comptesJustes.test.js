// Comptes justes (et planning des volets) : prénom approchant, plusieurs auteurs par
// message, ✅ et reçu, cycle par défaut, clé d'événement longue avant et après la bascule. Fonctions comptes_justes
// et contexte_complet, éteintes par défaut. Base en mémoire, numéros fictifs, aucun réseau, aucun envoi.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  comptesJustes, evoqueAncienCycle, parisTimestamp, resoudrePrenom
} from '../src/completionFlow.js';
import { initializeDoneAnnounce, noteDoneAnnounce } from '../src/doneAnnounce.js';
import { coverSubject } from '../src/declarationState.js';
import { chargerFonctions } from '../src/fonctions.js';
import {
  executeHouseholdTool, obligationFeatures, obligationToolDeclarations
} from '../src/householdTools.js';
import { cancelObligationDeclaration, declareTurnDone } from '../src/obligationFlow.js';
import { coverActive } from '../src/reactionSender.js';
import { dettesOuvertes } from '../src/tours/dettes.js';
import { baseE03, contexte, lignes, tourAspirateur } from './e03Helpers.js';

// Catalogue de test : celui du dépôt, plus les deux fonctions essayées ici (config/fonctions.json n'est pas
// modifié).
const catalogue = chargerFonctions();

for (const [nom, anciens] of [['comptes_justes', ['comptes.justes']], ['contexte_complet', ['context.full']]]) {
  if (!catalogue.some((f) => f.nom === nom)) catalogue.push({ nom, libelle: nom, anciens, variables: {} });
}

process.env.HOUSEKEEPER_FONCTIONS_FILE = join(mkdtempSync(join(tmpdir(), 'hk-comptes-')), 'fonctions.json');
writeFileSync(process.env.HOUSEKEEPER_FONCTIONS_FILE, JSON.stringify({ fonctions: catalogue }));

const COMMUNES = ['declarations', 'poubelles', 'aspirateur_entretien', 'volets', 'textiles', 'lave_vaisselle'];

const base = ({ allumee = true, bascule = true, plus = [] } = {}) => baseE03({
  bascule, fonctions: [...COMMUNES, ...(allumee ? ['comptes_justes'] : []), ...plus]
});

const outil = (db, nom, args, ctx) => executeHouseholdTool(db, nom, args, ctx);

// Contexte d'un message, avec les compteurs que le runtime initialise.
function message(qui, texte, jour = '2026-12-28', extra = {}) {
  return contexte(qui, jour, {
    userText: texte, doneSuccesses: 0, doneFailures: 0, doneCovers: [], cancelCovers: [], ...extra
  });
}

const faits = (db, obligation) => lignes(db, `
  SELECT event_key, performed_by, declared_by, holder_before FROM ob_events
  WHERE obligation = ? AND action = 'done' AND id NOT IN (SELECT event_id FROM ob_event_voids) ORDER BY id
`, obligation);

const poubelles = (db, ctx, autre = null) => outil(db, 'declare_turn_done', {
  obligation: 'bins', ...(autre ? { performed_by_name: autre } : {})
}, ctx);

const aspirateur = (db, ctx, autre = null) => outil(db, 'declare_turn_done', {
  obligation: 'vacuum_regular', ...(autre ? { performed_by_name: autre } : {})
}, ctx);

const dettes = (db) => dettesOuvertes(db).map((d) => `${d.membre}>${d.remplacant}`);

const sansDeuxPoints = (...textes) => textes.forEach((texte) => {
  assert.equal(typeof texte, 'string');
  assert.ok(!texte.includes(':'), texte);
});

describe('fonction éteinte : comportement d\'avant', () => {
  for (const bascule of [true, false]) {
    test(`auteur de plus refusé, prénom approchant inconnu (bascule ${bascule})`, () => {
      const db = base({ allumee: false, bascule });
      const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');

      assert.equal(comptesJustes(db), false);
      assert.equal(poubelles(db, ctx, 'Chris').done, true);

      const second = poubelles(db, ctx);

      assert.deepEqual(second, { done: false, refusal: 'one_per_message', obligation: 'bins' });
      assert.equal(faits(db, 'bins').length, 1);
      assert.equal(ctx.recu, undefined);
      assert.equal(ctx.recuNecessaire, undefined);

      const autre = poubelles(db, message('Alex', 'Chriss l a fait'), 'Chriss');

      assert.deepEqual(autre, { done: false, refusal: 'unknown_member' });
    });
  }

  test('résultat d\'un témoignage, déclarations d\'outils et choix du cycle inchangés', () => {
    const db = base({ allumee: false });
    const temoin = poubelles(db, message('Alex', 'Chris a sorti les poubelles'), 'Chris');

    assert.equal('message' in temoin, false);

    const outils = JSON.stringify(obligationToolDeclarations(obligationFeatures(db)));

    assert.ok(!outils.includes('une fois par membre'));
    assert.ok(!outils.includes('planning'));

    const choix = outil(db, 'declare_my_cleaning_task_done', { task_code: 'bathroom' },
      message('Alex', 'j ai fait la salle de bain', '2026-12-29'));

    assert.equal(choix.refusal, 'cycle_choice_needed');
  });

  test('sans la table sw_fonctions, la fonction reste éteinte', () => {
    const db = base();

    db.exec('DROP TABLE sw_fonctions');
    assert.equal(comptesJustes(db), false);
  });
});

describe('prénom approchant', () => {
  test('accent ou une lettre : question, jamais deux membres désignés d\'office', () => {
    const db = base();

    for (const saisi of ['Chrîs', 'Chriss', 'Chri', 'Chros']) {
      assert.deepEqual(resoudrePrenom(db, saisi), { aConfirmer: ['Chris'] }, saisi);
    }

    assert.deepEqual(resoudrePrenom(db, 'chris'), { nom: 'Chris' });
    assert.equal(resoudrePrenom(db, 'Charlie').inconnu, true);

    db.exec("INSERT INTO members (id, name) VALUES (4, 'Paul'), (5, 'Paula')");
    assert.deepEqual(resoudrePrenom(db, 'Paul'), { nom: 'Paul' });
    assert.deepEqual(resoudrePrenom(db, 'Paulo'), { aConfirmer: ['Paul', 'Paula'] });
  });

  test('aucune écriture ni ✅, question sans deux-points', () => {
    const db = base();
    const ctx = message('Alex', 'Chriss a sorti les poubelles');
    const reponse = poubelles(db, ctx, 'Chriss');

    assert.equal(reponse.done, false);
    assert.equal(reponse.refusal, 'name_to_confirm');
    assert.equal(reponse.message, "Tu parles de Chris ? Je n'ai rien noté pour ce prénom.");
    assert.equal(ctx.recu, reponse.message);
    assert.equal(ctx.recuNecessaire, true);
    assert.equal(ctx.doneFailures, 1);
    assert.deepEqual(ctx.doneCovers, []);
    assert.deepEqual(faits(db, 'bins'), []);
    sansDeuxPoints(reponse.message);
  });

  test('Gemini corrige l\'orthographe avant d\'appeler : la question est posée quand même, puis « oui » écrit', () => {
    const db = base();
    const reponse = poubelles(db, message('Alex', 'Chriss a sorti les poubelles'), 'Chris');

    assert.equal(reponse.refusal, 'name_to_confirm');
    assert.deepEqual(faits(db, 'bins'), []);

    const oui = poubelles(db, message('Alex', 'oui'), 'Chris');

    assert.equal(oui.done, true);
    assert.equal(faits(db, 'bins').length, 1);
  });

  test('témoignage du grand ménage : même question, rien d\'écrit', () => {
    const db = base();
    const ctx = message('Alex', 'Brunno a fait la cuisine', '2026-12-29');
    const reponse = outil(db, 'attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Brunno' }, ctx);

    assert.equal(reponse.refusal, 'name_to_confirm');
    assert.equal(ctx.doneFailures, 1);
    assert.equal(lignes(db, "SELECT * FROM tr_tours WHERE etat = 'fait'").length, 0);

    const exact = outil(db, 'attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno' },
      message('Alex', 'Bruno a fait la cuisine', '2026-12-29'));

    assert.equal(exact.done, true);
    assert.equal(exact.message, "C'est noté pour la cuisine, fait par Bruno.");
  });
});

describe('plusieurs auteurs dans un même message', () => {
  for (const bascule of [true, false]) {
    test(`deux passages, rejeu sans effet, ✅ et reçu complets (bascule ${bascule})`, () => {
      const db = base({ bascule });
      const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');
      const premier = poubelles(db, ctx, 'Chris');
      const second = poubelles(db, ctx);
      const ecrits = faits(db, 'bins');

      assert.equal(premier.done, true);
      assert.equal(second.done, true);
      assert.deepEqual(ecrits.map((e) => e.performed_by), ['Chris', 'Alex']);
      assert.match(ecrits[0].event_key, /^done:bins:[0-9a-f]{32}$/);
      assert.equal(ecrits[1].event_key, `${ecrits[0].event_key}:m1`);
      assert.equal(ctx.doneFailures, 0);
      assert.deepEqual(ctx.doneCovers, ecrits.map((e) => `ob:${e.event_key}`));
      assert.equal(second.message, "C'est noté pour les poubelles, un passage chacun pour Chris et Alex.");
      assert.equal(ctx.recu, second.message);
      sansDeuxPoints(premier.message, second.message);

      // Rejeu du message, dans l'ordre puis dans l'ordre inverse, par la fonction elle-même.
      for (const autre of ['Chris', undefined, undefined, 'Chris']) {
        const rejeu = declareTurnDone(db, {
          memberName: 'Alex', obligation: 'bins', performedByName: autre,
          messageKey: ctx.messageKey, now: ctx.now
        });

        assert.equal(rejeu.done, true);
        assert.equal(rejeu.deja_enregistre, true);
      }

      assert.deepEqual(faits(db, 'bins'), ecrits);
      // Rejeu par l'outil (hk_tool_actions).
      poubelles(db, ctx, 'Chris');
      poubelles(db, ctx);
      assert.deepEqual(faits(db, 'bins'), ecrits);
      assert.ok(ecrits.every((e) => coverActive(db, `ob:${e.event_key}`)));
      assert.ok(ecrits.every((e) => coverSubject(`ob:${e.event_key}`) === 'bins'));
    });
  }

  test('une partie en échec : pas de ✅, le reçu garde ce qui est noté et pose la question', () => {
    const db = base();
    const ctx = message('Alex', 'Chriss et moi avons sorti les poubelles');

    poubelles(db, ctx);
    poubelles(db, ctx, 'Chriss');

    assert.equal(ctx.doneSuccesses, 1);
    assert.equal(ctx.doneFailures, 1);
    assert.equal(ctx.recu,
      "C'est noté pour les poubelles, fait par Alex. Tu parles de Chris ? Je n'ai rien noté pour ce prénom.");
    sansDeuxPoints(ctx.recu);
  });

  test('volets : un seul fait par jour, le second auteur est refusé, pas de ✅', () => {
    const db = base();
    const ctx = message('Alex', 'Chris et moi avons ouvert les volets');

    outil(db, 'declare_turn_done', { obligation: 'shutters', performed_by_name: 'Chris' }, ctx);
    const second = outil(db, 'declare_turn_done', { obligation: 'shutters' }, ctx);

    assert.equal(second.refusal, 'already_done_today');
    assert.equal(ctx.doneFailures, 1);
    assert.equal(faits(db, 'shutters').length, 1);
  });

  for (const ordre of [['Chris', null], [null, 'Chris']]) {
    test(`le titulaire a participé : aucune dette (ordre ${ordre.map((n) => n ?? 'moi').join(', ')})`, () => {
      const db = base();

      tourAspirateur(db, 'Alex', '2026-12-28');

      const ctx = message('Alex', 'Chris et moi avons passé l aspirateur');

      for (const autre of ordre) assert.equal(aspirateur(db, ctx, autre).done, true);

      assert.deepEqual(dettes(db), []);
      assert.equal(faits(db, 'vacuum_regular').length, 2);
    });
  }

  test('le titulaire absent du message : une seule dette, son tour soldé, aucun autre tour consommé', () => {
    const db = base();

    tourAspirateur(db, 'Bruno', '2026-12-28');
    tourAspirateur(db, 'Bruno', '2026-12-30');

    const ctx = message('Alex', 'Chris et moi avons passé l aspirateur');

    aspirateur(db, ctx);
    aspirateur(db, ctx, 'Chris');

    assert.deepEqual(dettes(db), ['Bruno>Alex']);
    assert.equal(lignes(db, "SELECT * FROM tr_tours WHERE tache = 'aspirateur' AND etat = 'prévu'").length, 1);
  });

  test('annulation par un auteur qui n\'est pas le déclarant : seul son passage, la dette revient', () => {
    const db = base();

    tourAspirateur(db, 'Alex', '2026-12-28');

    const ctx = message('Chris', 'Alex et moi avons passé l aspirateur');

    aspirateur(db, ctx);
    aspirateur(db, ctx, 'Alex');
    assert.deepEqual(dettes(db), []);

    const annule = outil(db, 'cancel_done_declaration', { subject: 'vacuum_regular' },
      message('Alex', 'annule l aspirateur, je n y étais pas'));

    assert.equal(annule.cancelled, true);
    assert.deepEqual(faits(db, 'vacuum_regular').map((e) => e.performed_by), ['Chris']);
    assert.deepEqual(dettes(db), ['Alex>Chris']);
  });

  test('annulation par le déclarant après une dette évitée : plus aucune dette, le tour redevient prévu', () => {
    const db = base();

    tourAspirateur(db, 'Alex', '2026-12-28');

    const ctx = message('Chris', 'Alex et moi avons passé l aspirateur');

    aspirateur(db, ctx);
    aspirateur(db, ctx, 'Alex');
    assert.equal(outil(db, 'cancel_done_declaration', { subject: 'vacuum_regular' },
      message('Chris', 'annule l aspirateur')).cancelled, true);
    assert.deepEqual(faits(db, 'vacuum_regular'), []);
    assert.deepEqual(dettes(db), []);
    assert.equal(lignes(db, "SELECT * FROM tr_tours WHERE tache = 'aspirateur' AND etat = 'prévu'").length, 1);
  });

  for (const bascule of [true, false]) {
    test(`annulation par le déclarant : tous les passages du message, deux ✅ à retirer (bascule ${bascule})`, () => {
      const db = base({ bascule });
      const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');

      poubelles(db, ctx, 'Chris');
      poubelles(db, ctx);

      const covers = [...ctx.doneCovers];
      const annulation = message('Alex', 'annule les poubelles');
      const annule = outil(db, 'cancel_done_declaration', { subject: 'bins' }, annulation);

      assert.equal(annule.cancelled, true);
      assert.deepEqual(faits(db, 'bins'), []);
      assert.deepEqual([...annulation.cancelCovers].sort(), [...covers].sort());
      assert.ok(covers.every((cover) => !coverActive(db, cover)));
      sansDeuxPoints(annule.message);

      assert.equal(outil(db, 'cancel_done_declaration', { subject: 'bins' },
        message('Alex', 'annule les poubelles')).refusal, 'nothing_to_cancel');
    });

    test(`annulation d'une clé longue précise, comme par une réaction (bascule ${bascule})`, () => {
      const db = base({ bascule });
      const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');

      poubelles(db, ctx, 'Chris');
      poubelles(db, ctx);

      const [court, long] = faits(db, 'bins');
      const annule = cancelObligationDeclaration(db, {
        memberName: 'Alex', obligation: 'bins', messageKey: 'chat:reaction', now: ctx.now, eventKey: long.event_key
      });

      assert.deepEqual(annule._removes, [`ob:${long.event_key}`]);
      assert.deepEqual(faits(db, 'bins').map((e) => e.event_key), [court.event_key]);
      assert.equal(coverActive(db, `ob:${long.event_key}`), false);
      assert.equal(coverActive(db, `ob:${court.event_key}`), true);
    });
  }

  test('les deux passages sont mis en file pour l\'annonce', () => {
    const db = base({ plus: ['annonce_faits'] });

    initializeDoneAnnounce(db);

    const ctx = message('Alex', 'Chris et moi avons sorti les poubelles');

    poubelles(db, ctx, 'Chris');
    poubelles(db, ctx);
    assert.deepEqual(lignes(db, 'SELECT member FROM hk_done_announce ORDER BY id').map((l) => l.member),
      ['Chris', 'Alex']);
    assert.equal(noteDoneAnnounce(db, ctx.doneCovers, { now: ctx.now }), 0);
  });

  test('douze jours de suite, avec rejeux : deux passages par jour, ni plus ni moins', () => {
    const db = base();

    for (let rang = 0; rang < 12; rang += 1) {
      const jour = new Date(Date.UTC(2027, 0, 4 + rang, 12)).toISOString().slice(0, 10);
      const ctx = message(['Alex', 'Bruno', 'Chris'][rang % 3], 'nous avons sorti les poubelles à deux', jour);
      const autre = ['Alex', 'Bruno', 'Chris'][(rang + 1) % 3];

      for (let fois = 0; fois < 3; fois += 1) {
        assert.equal(poubelles(db, ctx).done, true, `${jour} moi`);
        assert.equal(poubelles(db, ctx, autre).done, true, `${jour} ${autre}`);
      }

      assert.equal(faits(db, 'bins').length, (rang + 1) * 2);
    }

    assert.deepEqual(dettes(db), []);
  });
});

describe('cycle par défaut', () => {
  const faire = (db, texte, args = {}) => outil(db, 'declare_my_cleaning_task_done',
    { task_code: 'bathroom', ...args }, message('Alex', texte, '2026-12-29'));

  test('sans autre précision : le cycle en cours, sans question', () => {
    const db = base();
    const reponse = faire(db, 'j ai fait la salle de bain');

    assert.equal(reponse.done, true);
    assert.equal(reponse.cycle, 'en_cours');
    assert.equal('message' in reponse, false);
  });

  test('le message évoque l\'ancien : question ; le choix donné est suivi', () => {
    const db = base();

    for (const texte of [
      'j ai fait la salle de bain de la semaine dernière', 'la salle de bain du précédent ménage est faite',
      "j'ai rattrapé la salle de bain", 'la salle de bain du 19 est faite'
    ]) {
      assert.equal(faire(db, texte).refusal, 'cycle_choice_needed', texte);
    }

    assert.equal(faire(db, 'celle de la semaine dernière', { cycle: 'precedent' }).cycle, 'precedent');
    assert.equal(evoqueAncienCycle('j ai fait la cuisine aujourd hui'), false);
    assert.equal(evoqueAncienCycle("j'ai fini hier"), false);
  });

  test('attestation : même règle', () => {
    const db = base();
    const reponse = outil(db, 'attest_cleaning_task_done', { task_code: 'kitchen', responsible_name: 'Bruno' },
      message('Alex', 'Bruno a fait la cuisine', '2026-12-29'));

    assert.equal(reponse.cycle, 'en_cours');
  });
});

describe('planning des volets sur 7 jours (contexte_complet)', () => {
  const volets = (db) => outil(db, 'get_household_turns', { obligation: 'shutters' }, message('Alex', 'les volets ?'))
    .obligations[0];

  test('éteinte : rien de plus ; allumée : sept jours, avec le titulaire du jour', () => {
    const eteinte = volets(base());

    assert.equal('planning_des_7_jours' in eteinte, false);

    const db = base({ plus: ['contexte_complet'] });
    const allumee = volets(db);

    assert.equal(allumee.planning_des_7_jours.length, 7);
    assert.equal(allumee.planning_des_7_jours[0].titulaire, allumee.titulaire_du_jour);
    assert.equal(new Set(allumee.planning_des_7_jours.map((j) => j.titulaire)).size, 3);
    assert.ok(JSON.stringify(obligationToolDeclarations(obligationFeatures(db))).includes('planning des 7'));
  });

  test('get_cleaning_tasks porte aussi les tours du quotidien, sans retard dans le groupe', () => {
    const taches = (db, extra) => outil(db, 'get_cleaning_tasks', {}, message('Alex', 'qui fait quoi ?', '2026-12-28', extra));

    assert.equal('tours_du_quotidien' in taches(base()), false);

    const db = base({ plus: ['contexte_complet'] });
    const prive = taches(db).tours_du_quotidien;

    assert.deepEqual(prive.map((o) => o.obligation),
      outil(db, 'get_household_turns', {}, message('Alex', 'les tours ?')).obligations.map((o) => o.obligation));
    assert.ok(prive.some((o) => o.obligation === 'shutters' && o.planning_des_7_jours.length === 7));
    assert.equal(/retard_du_demandeur/.test(JSON.stringify(taches(db, { isGroup: true }))), false);
  });

  test('un échange de jour se voit dans le planning', async () => {
    const { echangerVolets } = await import('../src/tours/service.js');
    const db = base({ plus: ['contexte_complet'] });
    const avant = volets(db).planning_des_7_jours;
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + 3);
    const jour = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(date);
    const autre = ['Alex', 'Bruno', 'Chris'].find((nom) => nom !== avant[3].titulaire);

    echangerVolets(db, {
      accordId: 1, jour, versNom: autre, stamp: parisTimestamp(new Date()), acteur: autre
    });

    const apres = volets(db).planning_des_7_jours;

    assert.equal(apres[3].titulaire, autre);
    assert.equal(apres[3].prevu_par_la_rotation, avant[3].titulaire);
  });
});
