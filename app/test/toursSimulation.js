// Simulation aléatoire reproductible des relances de l'aspirateur et des textiles après la bascule
// (E01 story 1.3). Base jetable en mémoire, graine fixe, 30 jours par scénario.
// Chaque jour : déclarations (du jour, antidatées, pour soi ou un autre), ✅ tardifs, annulations,
// aspirateur du grand ménage, agent arrêté certains jours ou certains soirs ; puis la préparation
// des rappels, comme le fait le planificateur à 10:30. Retourne les violations d'invariants et une
// trace par jour que le test Python rejoue (même destinataire, même étape, même texte).
import { DatabaseSync } from 'node:sqlite';

import {
  calendarHolder, cadenceReminder, loadEvents, loadObligationConfig, loadOverrides, loadSentNudges, loadVoidIds, saturdayTurn
} from '../src/obligations.js';
import { RefusAbsence, annulerAbsence, absencesDuMembre, declarerAbsence } from '../src/tours/absences.js';
import { comptes } from '../src/tours/comptes.js';
import { lireAbsences } from '../src/tours/donnees.js';
import { entretenir } from '../src/tours/entretien.js';
import { absentLe } from '../src/tours/presences.js';
import { ajouterJours } from '../src/tours/jours.js';
import { toursDuMoteur } from '../src/tours/lecture.js';
import {
  RefusService, annulerFaitQuotidien, marquerFaitGrandMenage, marquerFaitQuotidien, rappelPartiPourTour, rouvrirGrandMenage
} from '../src/tours/service.js';
import { baseDeTest } from './toursService.test.js';
import { REGLES_DIR, reglesDepot } from './toursHelpers.js';
import { join } from 'node:path';

const { regles } = reglesDepot();
const NOMS = ['Alex', 'Bruno', 'Chris'];
const OBLIGATIONS = join(REGLES_DIR, '..', 'config', 'obligations.json');

export function graine(seed) {
  let a = seed >>> 0;

  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function baseSimulation() {
  const db = baseDeTest();

  db.exec(`CREATE TABLE ob_delivery (delivery_key TEXT PRIMARY KEY, obligation TEXT, kind TEXT, member_id INTEGER,
    delivery_day TEXT, status TEXT)`);

  return db;
}

const stamp = (jour, heure) => `${jour}T${heure}:00:00+01:00`;

// Un scénario. options.jours : durée (30). Retourne { violations, trace, stats }.
// Scénario écrit à la main : options.scenario = { 'AAAA-MM-JJ': [{ t: 'decl', qui, jourDecl?, declarant?, obligation? },
// { t: 'gm' }, { t: 'annuler' }] } et options.arrets = { 'AAAA-MM-JJ': 'tout' | 'matin' | 'soir' } ; sans eux, tout est tiré
// au hasard avec la graine du numéro.
//
// E04 : options.fonction allume la fonction « absences » (rien d'autre ne change : la trace doit rester celle d'avant
// tant qu'aucune absence n'est déclarée) ; options.absences y ajoute des absences tirées au hasard avec leur propre
// graine (le reste du scénario est tiré comme sans absence) et contrôle les invariants des absences.
export function simulerScenario(numero, { jours = 30, depart = '2026-12-24', debug = null, scenario = null, arrets = null, passageInitial = null, fonction = false, absences: avecAbsences = false } = {}) {
  const hasard = graine(1000 + numero);
  const hasardAbsences = graine(50000 + numero);
  const choisir = (liste) => liste[Math.floor(hasard() * liste.length)];
  const db = baseSimulation();

  if (fonction || avecAbsences) {
    db.exec(`CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`);
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES ('absences', 1, 'sim', 'x')").run();
  }

  const config = loadObligationConfig(OBLIGATIONS);
  const violations = [];
  const trace = [];
  const stats = { declarations: 0, antidatees: 0, annulations: 0, grandMenage: 0, ratesAspirateur: 0, rappels: 0, arrets: 0, absences: 0, reattributions: 0 };
  const annulables = [];
  const grandMenageFaits = [];
  const journal = [];
  const arretTotal = new Set();
  const marge = 1;
  let compteur = 0;
  let dernierId = 0;

  const violer = (jour, regle, detail) => violations.push({ scenario: numero, jour, regle, detail });
  const dansTransaction = (jour, nom, travail) => {
    db.exec('BEGIN IMMEDIATE');

    try {
      const resultat = travail();

      db.exec('COMMIT');

      return resultat;
    } catch (erreur) {
      db.exec('ROLLBACK');

      if (!(erreur instanceof RefusService)) violer(jour, 'ecriture', `${nom} : ${erreur.name} ${erreur.message}`);

      return null;
    }
  };
  const membreId = (nom) => db.prepare('SELECT id FROM members WHERE name = ?').get(nom).id;
  const dettesAvant = () => db.prepare('SELECT COUNT(*) AS n FROM tr_dettes').get().n;

  const declarer = (jour, obligation, performer, jourDeclare, declarant = performer) => {
    compteur += 1;

    const cle = `sim:${numero}:${compteur}`;
    const resultat = dansTransaction(jour, `declaration ${obligation}`, () => marquerFaitQuotidien(db, {
      obligation, jour: jourDeclare, performer, declarant, cle, stamp: stamp(jour, '09')
    }));

    if (debug) debug.push(`  decl ${obligation} par ${performer} (declarant ${declarant}) jour ${jourDeclare} -> ${resultat ? 'ok' : 'refus'}`);

    if (resultat && !resultat.doublon) {
      stats.declarations += 1;
      if (jourDeclare < jour) stats.antidatees += 1;
      annulables.push({ evenementVue: resultat.evenementId, membre: declarant, jour });
    }
  };

  const declarerGrandMenage = (jour) => {
    const ouverts = db.prepare(`
      SELECT c.dimanche, t.tache, m.name AS titulaire FROM tr_tours t
      JOIN tr_cycles c ON c.id = t.cycle_id JOIN members m ON m.id = t.titulaire_id
      WHERE t.genre = 'grand ménage' AND t.tache = 'vacuum_deep' AND t.etat IN ('prévu', 'rappelé')
    `).all();

    if (!ouverts.length) return;

    const tour = choisir(ouverts);
    const temoin = hasard() < 0.3 ? choisir(NOMS.filter((nom) => nom !== tour.titulaire)) : null;

    compteur += 1;

    const cle = `${temoin ? 'attest' : 'declare'}:cleaning:${tour.dimanche}:vacuum_deep:sim${numero}:${compteur}`;
    const taskId = `cleaning:${tour.dimanche}:vacuum_deep`;
    const avant = dettesAvant();
    const resultat = dansTransaction(jour, 'grand ménage', () => marquerFaitGrandMenage(db, {
      taskId, responsable: tour.titulaire, acteur: temoin ?? tour.titulaire, genre: temoin ? 'attest' : 'declare',
      cle, stamp: stamp(jour, '09')
    }));

    if (debug) debug.push(`  GM vacuum_deep ${tour.dimanche} par ${temoin ?? tour.titulaire} -> ${resultat ? 'ok' : 'refus'}`);

    if (resultat && !resultat.doublon) {
      stats.grandMenage += 1;
      grandMenageFaits.push({ taskId, cle, membre: temoin ?? tour.titulaire, jour });

      if (dettesAvant() !== avant) violer(jour, 'dette_grand_menage', `dette créée par ${cle}`);
    }
  };

  const annuler = (jour) => {
    // Une annulation se fait dans la journée ou le lendemain de la déclaration (une erreur, pas de l'histoire ancienne).
    const recentes = annulables.filter((a) => a.jour >= ajouterJours(jour, -1));

    if (recentes.length && hasard() < 0.7) {
      const cible = recentes[Math.floor(hasard() * recentes.length)];

      annulables.splice(annulables.indexOf(cible), 1);
      const ok = dansTransaction(jour, 'annulation', () => annulerFaitQuotidien(db, {
        evenementVue: cible.evenementVue, memberName: cible.membre, role: 'declarant', stamp: stamp(jour, '10')
      }));

      if (debug) debug.push(`  annulation decl ${cible.membre} ${cible.evenementVue} -> ${ok ? 'ok' : 'refus'}`);

      if (ok) stats.annulations += 1;
    } else if (grandMenageFaits.some((g) => g.jour >= ajouterJours(jour, -1))) {
      const recents = grandMenageFaits.filter((g) => g.jour >= ajouterJours(jour, -1));
      const cible = recents[Math.floor(hasard() * recents.length)];

      grandMenageFaits.splice(grandMenageFaits.indexOf(cible), 1);
      const ok = dansTransaction(jour, 'annulation grand ménage', () => rouvrirGrandMenage(db, {
        taskId: cible.taskId, eventKey: cible.cle, memberName: cible.membre, role: 'declarant', stamp: stamp(jour, '10')
      }));

      if (ok) stats.annulations += 1;
    }
  };

  const ouvertsAspirateur = () => db.prepare(`
    SELECT id, jour, etat, titulaire_id FROM tr_tours
    WHERE tache = 'aspirateur' AND origine = 'moteur' AND etat IN ('prévu', 'rappelé') ORDER BY jour, id`).all();

  const controlerTours = (jour, apres) => {
    const nouveaux = db.prepare(`
      SELECT id, cle, jour, tache FROM tr_tours WHERE id > ? AND origine = 'moteur' AND genre = 'quotidien'`).all(dernierId);

    for (const tour of nouveaux) {
      if (tour.jour < jour) violer(jour, 'tour_dans_le_passe', `${tour.cle} posé ${apres} le ${jour}`);
    }

    dernierId = db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM tr_tours').get().n;

    const ouverts = ouvertsAspirateur();

    if (ouverts.length > 1) violer(jour, 'plusieurs_tours_ouverts', JSON.stringify(ouverts.map((t) => [t.jour, t.etat])));
  };

  // Absences tirées au hasard (graine à part) : déclaration, annulation, puis contrôle des invariants.
  let compteurAbsences = 0;

  const absencesDuJour = (jour) => {
    if (!avecAbsences) return;

    const tirage = hasardAbsences();
    const qui = NOMS[Math.floor(hasardAbsences() * NOMS.length)];
    const decalage = Math.floor(hasardAbsences() * 4);
    const duree = Math.floor(hasardAbsences() * 9);
    const avant = dettesAvant();

    if (tirage < 0.14) {
      compteurAbsences += 1;
      const debut = ajouterJours(jour, decalage);

      try {
        db.exec('BEGIN IMMEDIATE');
        declarerAbsence(db, {
          membreId: membreId(qui), debut, fin: ajouterJours(debut, duree), cle: `sim:${numero}:abs:${compteurAbsences}`,
          stamp: stamp(jour, '09'), aujourdhui: jour, dureeMax: 31
        });
        db.exec('COMMIT');
        stats.absences += 1;
        if (debug) debug.push(`  absence ${qui} ${debut} +${duree}`);
      } catch (erreur) {
        db.exec('ROLLBACK');

        if (!(erreur instanceof RefusAbsence)) violer(jour, 'absence', `${erreur.name} ${erreur.message}`);
      }
    } else if (tirage < 0.2) {
      const enCours = absencesDuMembre(db, membreId(qui)).filter((a) => a.fin >= jour);

      if (enCours.length) {
        try {
          db.exec('BEGIN IMMEDIATE');
          annulerAbsence(db, { membreId: membreId(qui), absenceId: enCours[0].id, stamp: stamp(jour, '09'), aujourdhui: jour });
          db.exec('COMMIT');
          if (debug) debug.push(`  absence annulee ${qui} ${enCours[0].debut}`);
        } catch (erreur) {
          db.exec('ROLLBACK');

          if (!(erreur instanceof RefusAbsence)) violer(jour, 'absence', `${erreur.name} ${erreur.message}`);
        }
      }
    }

    if (dettesAvant() !== avant) violer(jour, 'dette_absence', 'une absence a créé une dette');
  };

  const controlerAbsences = (jour, apres) => {
    if (!avecAbsences) return;

    const enVigueur = lireAbsences(db);
    const ouverts = db.prepare(`
      SELECT t.id, t.cle, t.tache, t.jour, t.etat, t.titulaire_id, m.name AS membre FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
      WHERE t.genre = 'quotidien' AND t.origine = 'moteur' AND t.etat IN ('prévu', 'rappelé') ORDER BY t.jour, t.id`).all();
    const remplacementsAutres = db.prepare(`
      SELECT COUNT(*) AS n FROM tr_evenements e WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle NOT LIKE 'absence:%'
        AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)`);
    let surcharges = [];

    try {
      surcharges = loadOverrides(db).filter((o) => !o.revoked_at);
    } catch (erreur) {
      violer(jour, 'lecteur_volets', `${erreur.name} ${erreur.message}`);
    }

    for (const tour of ouverts) {
      const tousAbsents = NOMS.every((nom) => absentLe(enVigueur, nom, tour.jour));

      if (absentLe(enVigueur, tour.membre, tour.jour) && !tousAbsents
        && !rappelPartiPourTour(db, tour) && !(tour.tache === 'volets' && remplacementsAutres.get(tour.id).n > 0)) {
        violer(jour, 'tour_sur_absent', `${tour.cle} ${tour.membre} ${tour.etat} ${apres} absences ${JSON.stringify(enVigueur)}`);
      }

      // Les anciens lecteurs des volets voient le même titulaire que le tour écrit.
      if (tour.tache === 'volets') {
        try {
          const lu = calendarHolder(config, 'shutters', tour.jour, surcharges).holder;

          if (lu !== tour.membre) violer(jour, 'lecteur_volets', `${tour.jour} tour ${tour.membre} lecteur ${lu}`);
        } catch (erreur) {
          violer(jour, 'lecteur_volets', `${tour.jour} ${erreur.message}`);
        }
      }
    }

    // Le retour d'une absence est compté une seule fois : le relevé n'enlève jamais un tour fait, et lire plus tard
    // ne change rien tant qu'aucune absence ne finit entre-temps.
    const tours = db.prepare(`SELECT t.cle, t.tache, t.genre, t.jour, t.etat, t.origine, m.name AS titulaire, a.name AS auteur
      FROM tr_tours t JOIN members m ON m.id = t.titulaire_id LEFT JOIN members a ON a.id = t.auteur_id
      WHERE t.genre = 'quotidien' AND t.tache = 'aspirateur'`).all().map((t) => ({ ...t }));
    const lire = (limite) => comptes({ tours, membres: NOMS, taches: ['aspirateur'], genre: 'quotidien', jusqua: limite, absences: enVigueur }).aspirateur;
    const brut = comptes({ tours, membres: NOMS, taches: ['aspirateur'], genre: 'quotidien', jusqua: jour }).aspirateur;
    const releve = lire(jour);

    for (const nom of NOMS) {
      if (releve[nom] < brut[nom]) {
        violer(jour, 'releve_hors_bornes', `${nom} brut ${JSON.stringify(brut)} releve ${JSON.stringify(releve)} absences ${JSON.stringify(enVigueur)}`);
      }
    }

    // Aucune absence ne finit entre jour et jour + 40 : la part du relevé (compte lu moins compte brut) est la même
    // lue plus tard, elle ne grossit pas à chaque lecture.
    if (!enVigueur.some((a) => a.fin !== null && a.fin >= jour && a.fin < ajouterJours(jour, 40))) {
      const plusTard = ajouterJours(jour, 40);
      const tard = lire(plusTard);
      const brutTard = comptes({ tours, membres: NOMS, taches: ['aspirateur'], genre: 'quotidien', jusqua: plusTard }).aspirateur;

      for (const nom of NOMS) {
        if (tard[nom] - brutTard[nom] !== releve[nom] - brut[nom]) {
          violer(jour, 'releve_repete', `${nom} part ${releve[nom] - brut[nom]} puis ${tard[nom] - brutTard[nom]}`);
        }
      }
    }
  };

  const entretien = (jour, heure) => {
    const resume = entretenir(db, { regles, jour, maintenant: stamp(jour, heure) });

    if (resume.absences) stats.reattributions += resume.absences.reattribues;

    if (debug) {
      const tours = db.prepare(`SELECT t.jour, t.etat, t.origine, m.name AS n FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
        WHERE t.tache = 'aspirateur' AND t.jour >= ? ORDER BY t.jour, t.id`).all(ajouterJours(jour, -4));

      debug.push(`  entretien ${heure}h : ${resume.tours_crees} crees ${resume.rates} rates | ${tours.map((t) => `${t.jour.slice(5)} ${t.n[0]} ${t.etat}${t.origine === 'moteur' ? '' : '*'}`).join(' ; ')}`);
    }

    if (resume.erreurs.length) violer(jour, 'entretien', JSON.stringify(resume.erreurs));
    controlerTours(jour, `à ${heure}h`);
    controlerAbsences(jour, `à ${heure}h`);
  };

  const rappelDuJour = (jour) => {
    const moteur = toursDuMoteur(db);
    const rappels = loadSentNudges(db);
    let rappel = null;

    try {
      rappel = cadenceReminder(
        config, 'vacuum_regular', loadEvents(db), loadVoidIds(db), 0, jour, rappels, null, moteur
      );
    } catch (erreur) {
      violer(jour, 'preparation', `${erreur.name} ${erreur.message}`);
    }

    const ouvert = moteur.vacuum_regular.find((t) => t.etat === 'prévu' || t.etat === 'rappelé') ?? null;
    let samedi = null;

    try {
      samedi = saturdayTurn(config, 'laundry', jour, moteur);
    } catch (erreur) {
      violer(jour, 'preparation', `textiles ${erreur.name} ${erreur.message}`);
    }

    trace.push({
      scenario: numero,
      jour,
      evenements: loadEvents(db).filter((e) => e.obligation === 'vacuum_regular' || e.obligation === 'laundry'),
      annules: loadVoidIds(db),
      moteur,
      rappels,
      aspirateur: rappel,
      textiles: samedi
    });

    if (debug) debug.push(`  rappel ${jour} : ${rappel ? `${rappel.holder} ${rappel.stage} echeance ${rappel.deadline}` : '-'}`);

    if (rappel) {
      stats.rappels += 1;
      journal.push({ jour, membre: rappel.holder, etape: rappel.stage, tour: ouvert?.jour ?? null, echeance: rappel.deadline });

      db.prepare(`INSERT INTO ob_delivery (delivery_key, obligation, kind, member_id, delivery_day, status)
        VALUES (?, 'vacuum_regular', 'turn_nudge', ?, ?, 'sent')`)
        .run(`ob:sim:${numero}:${jour}`, membreId(rappel.holder), jour);
    }

    // Textiles : le titulaire du samedi est celui du tour écrit, quand il existe.
    if (samedi?.eligible) {
      const ecrit = db.prepare(`
        SELECT m.name AS titulaire FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
        WHERE t.tache = 'textiles' AND t.jour = ? AND t.etat != 'annulé'`).get(jour);

      if (ecrit && ecrit.titulaire !== samedi.holder) {
        violer(jour, 'textiles_titulaire', `lecteur ${samedi.holder}, tour ${ecrit.titulaire}`);
      }
    }
  };

  // Départ : un passage connu la veille du premier jour (sans lui le moteur n'a pas de point de départ).
  const veille = ajouterJours(depart, -1);

  declarer(veille, 'vacuum_regular', passageInitial ?? choisir(NOMS), veille);

  for (let i = 0; i < jours; i += 1) {
    const jour = ajouterJours(depart, i);
    const arret = arrets ? arrets[jour] : null;
    const toutLeJour = arrets ? arret === 'tout' : hasard() < 0.06;
    const matinHs = toutLeJour || (arrets ? arret === 'matin' : hasard() < 0.06);
    const soirHs = toutLeJour || (arrets ? arret === 'soir' : hasard() < 0.1);

    if (debug) debug.push(`JOUR ${jour}${toutLeJour ? ' (agent arrete)' : ''}${matinHs && !toutLeJour ? ' (matin arrete)' : ''}${soirHs && !toutLeJour ? ' (soir arrete)' : ''}`);

    if (toutLeJour) arretTotal.add(jour);
    if (matinHs || soirHs) stats.arrets += 1;

    // Déclarations du matin.
    // Une déclaration ou une annulation passe par l'agent : rien quand il est arrêté toute la journée.
    const tirageActions = hasard() < 0.3 ? (hasard() < 0.2 ? 2 : 1) : 0;
    const actions = scenario || toutLeJour ? 0 : tirageActions;

    for (const action of scenario?.[jour] ?? []) {
      if (action.t === 'decl') {
        declarer(jour, action.obligation ?? 'vacuum_regular', action.qui, action.jourDecl ?? jour, action.declarant ?? action.qui);
      } else if (action.t === 'gm') {
        declarerGrandMenage(jour);
      } else if (action.t === 'annuler') {
        const cible = annulables.pop();

        if (cible) {
          dansTransaction(jour, 'annulation', () => annulerFaitQuotidien(db, {
            evenementVue: cible.evenementVue, memberName: cible.membre, role: 'declarant', stamp: stamp(jour, '10')
          }));
          stats.annulations += 1;
        }
      }
    }

    for (let a = 0; a < actions; a += 1) {
      const tirage = hasard();
      const qui = choisir(NOMS);

      if (tirage < 0.3) declarer(jour, 'vacuum_regular', qui, jour);
      else if (tirage < 0.5) declarer(jour, 'vacuum_regular', qui, ajouterJours(jour, -1), hasard() < 0.5 ? qui : choisir(NOMS));
      else if (tirage < 0.65) declarer(jour, 'vacuum_regular', qui, ajouterJours(jour, -2), hasard() < 0.5 ? qui : choisir(NOMS));
      else if (tirage < 0.75) declarerGrandMenage(jour);
      else if (tirage < 0.85) annuler(jour);
      else if (tirage < 0.92) declarer(jour, 'laundry', qui, jour);
      else {
        // ✅ tardif sur le dernier rappel reçu : le jour du rappel ou le jour de la réaction.
        const dernier = journal.at(-1);

        if (dernier) declarer(jour, 'vacuum_regular', dernier.membre, hasard() < 0.5 ? dernier.jour : jour);
      }
    }

    if (!toutLeJour) absencesDuJour(jour);

    if (!matinHs) entretien(jour, '10');

    rappelDuJour(jour);

    // Déclarations du soir.
    if (!scenario && hasard() < 0.08 && !soirHs) declarer(jour, 'vacuum_regular', choisir(NOMS), jour);

    if (!soirHs) entretien(jour, '22');
    else controlerTours(jour, 'soir arrêté');
  }

  // Invariants de rappel, sur le journal complet.
  const derniers = new Map();

  for (const r of journal) {
    if (r.etape === 'final') {
      // Un premier rappel parti avant que le tour soit écrit (agent arrêté ce jour-là) compte, s'il est du même membre
      // et du jour du tour ou après.
      const depuis = r.tour ?? ajouterJours(r.jour, -3);

      if (!journal.some((x) => x.membre === r.membre && x.etape === 'first' && x.jour >= depuis && x.jour < r.jour)) {
        violer(r.jour, 'final_sans_premier', `${r.membre} tour ${r.tour}`);
      }

      if (derniers.get(r.membre) === 'final') violer(r.jour, 'deux_finaux_de_suite', r.membre);
    }

    derniers.set(r.membre, r.etape);
  }

  // Ratés : un premier rappel au titulaire dans la fenêtre du tour, sauf agent arrêté toute la fenêtre ;
  // fenêtres des ratés deux à deux séparées, et séparées d'un tour ouvert du même membre.
  const rates = db.prepare(`
    SELECT t.jour, m.name AS membre FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.tache = 'aspirateur' AND t.origine = 'moteur' AND t.etat = 'raté' ORDER BY t.jour`).all();

  stats.ratesAspirateur = rates.length;

  for (const [index, rate] of rates.entries()) {
    const fin = ajouterJours(rate.jour, marge);
    const fenetre = [];

    for (let d = rate.jour; d <= fin; d = ajouterJours(d, 1)) fenetre.push(d);

    const rappele = journal.some((x) => x.membre === rate.membre && x.etape === 'first' && x.jour >= rate.jour && x.jour <= fin);

    if (!rappele && !fenetre.every((d) => arretTotal.has(d))) violer(fin, 'rate_sans_rappel', `${rate.membre} tour ${rate.jour}`);

    const suivant = rates[index + 1];

    if (suivant && suivant.jour <= fin) violer(fin, 'deux_rates_meme_periode', `${rate.membre} ${rate.jour} et ${suivant.membre} ${suivant.jour}`);
  }

  return { violations, trace, stats, debug, journal, db };
}
