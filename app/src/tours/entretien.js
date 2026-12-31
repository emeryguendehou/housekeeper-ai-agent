// Entretien des tours après la bascule (E01 story 1.3, lot 4). Appelé par la minuterie de cinq
// minutes (demarrage.js) quand la bascule est active ; ne fait rien sinon. Chaque étape est
// idempotente (clés uniques, états contrôlés) et se fait dans sa propre transaction, si bien
// qu'une relance de l'agent, deux fois de suite, n'écrit rien de plus.
//
//  0. vacances (E04 T5), seulement si la fonction « vacances » est allumée (éteinte, l'étape ne fait rien) : les tours
//     ouverts d'un jour sans tour (tout le monde absent, ou un seul présent quand la règle vaut « libre ») sont annulés,
//     ni ratés ni comptés ; rouverts si l'absence est annulée avant ce jour ; un grand ménage figé dont les présents
//     sont trop peu nombreux est sauté de la même façon (vacances.js). Elle passe avant les ratés ;
//  1. ratés : un tour ouvert dont le délai est passé devient raté (jamais un partiel, jamais un tour
//     d'un cycle d'avant la bascule, gardés tels quels) ;
//  2. tours d'avance : volets sur 8 jours, prochain samedi des textiles, prochain passage de
//     l'aspirateur ; poubelles et lave-vaisselle n'en ont pas ; la dette d'un remplacé en volets ou
//     textiles passe au prochain tour de son remplaçant (hors de la semaine du remplacement) ;
//  2 bis. absences (E04), seulement si la fonction « absences » est allumée (éteinte, l'étape ne touche à rien) :
//     les tours ouverts dont le titulaire est absent passent à un présent, ceux dont l'absence est finie ou
//     annulée reviennent à leur titulaire sauf si leur rappel est déjà parti à celui qui les a repris ; si un
//     tour change de main, les messages de volets et de textiles du jour sont refaits (rien ne se fait sans
//     absence ni réattribution). Planning appris (E11) allumé : un jour habituel d'indisponibilité compte comme une
//     absence pour les tours du quotidien, et pour eux seulement ;
//  3. gel : un cycle dont le jour de gel est atteint et qui n'a pas de tours est écrit, même en
//     retard (poste éteint au gel), en rendant les dettes du grand ménage. Fonction « absences_grand_menage »
//     allumée (E04 T2) : seuls les membres présents ce cycle-là sont répartis ; les tâches qui restent n'ont pas de
//     tour. Une répartition impossible rend une alerte, envoyée à l'administratrice par demarrage.js ;
//  3 bis. personne « mise de côté » (accord.js) : ses tâches non faites des cycles figés passent à un présent, même
//     figées après le choix ; sans personne mise de côté, rien n'est lu de plus ni écrit ;
//  4. écart mensuel : les premiers jours du mois, une ligne par tâche dans tr_ecarts.
//
// Les règles viennent du fichier lu par l'appelant (aucune valeur de règle dans ce code).

import {
  absencesAllumees, absencesGrandMenageActives, absencesGrandMenagePourCalcul, absencesPourCalcul, habitudesPourCalcul,
  vacancesPourCalcul
} from '../absencesFonction.js';
import { rafraichirMessagesDesTours } from '../absencesMessages.js';
import { accueilEnCours } from '../accueilFoyer.js';
import { avecFetesAnnuelles } from '../reglesFoyer.js';
import { redistribuerLeGrandMenageMisDeCote, remettreLesToursEnOrdre } from './absences.js';
import { comptes, toursPrevus } from './comptes.js';
import { dettesOuvertes, solderDette } from './dettes.js';
import { lireAbsences, lireMembres, lireTours } from './donnees.js';
import { estFait, ETAT, GENRE, ORIGINE } from './etats.js';
import { calculerTours, ecartsGrandMenage } from './gel.js';
import { prochainJourParlant, reglesSelonSilence, silenceDesRegles } from '../joursSilence.js';
import { ajouterJours, cyclesJusqua, jourSemaine, premierJourRateAspirateur } from './jours.js';
import { FOYER, etatBascule } from './lecture.js';
import { absentLe, indisponibilitesHabituelles, sansTourLe } from './presences.js';
import { compteCommeRate, etatEffectif } from './rates.js';
import {
  ajouterEvenementMoteur, annulerRemplacementDuTour, identifiantMembre, marquerRate, nomMembre, rappelPartiPour,
  rappelPartiPourTour, rattraperDette, remplacementActifDuTour
} from './service.js';
import { appliquerLesVacances } from './vacances.js';
import { valeurAu } from './valeurs.js';

export const JOURS_VOLETS_D_AVANCE = 8;
// Les premiers jours du mois pendant lesquels l'écart du mois est encore écrit (agent éteint le 1er).
export const JOURS_POUR_ECART = 3;
// Fenêtre, autour du jour, sur laquelle les jours habituels d'indisponibilité sont calculés (tours posés à l'avance).
const JOURS_D_HABITUDES = Object.freeze({ avant: 31, apres: 62 });

function transaction(db, travail) {
  db.exec('BEGIN IMMEDIATE');

  try {
    const resultat = travail();

    db.exec('COMMIT');

    return resultat;
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

function lundiSuivant(jour) {
  return ajouterJours(jour, ((8 - jourSemaine(jour)) % 7) || 7);
}

// Jour à partir duquel compte une dette : celui de sa création, ou, pour un remplaçant trouvé à l'avance (tranche T3,
// le tour porte un événement « rp: »), celui du tour remplacé quand il est plus tard : le remplaçant ne rend pas le tour
// qu'il vient de prendre. De même pour un jour habituel (E11, événement d'identifiant négatif). Toute autre dette
// garde son jour de création, comme avant.
function jourDeDette(db, dette) {
  const creation = dette.creeLe.slice(0, 10);
  const tour = dette.tourOrigine
    ? db.prepare(`
      SELECT t.jour FROM tr_tours t
      WHERE t.id = ? AND EXISTS (
        SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND (e.cle LIKE 'rp:%' OR e.cle LIKE 'absence:-%')
      )
    `).get(dette.tourOrigine)
    : null;

  return tour && tour.jour > creation ? tour.jour : creation;
}

// La dette d'un jour habituel (E11) n'est rendue qu'une fois ce jour passé : avant, le tour peut encore revenir à la
// personne. null : la dette ne vient pas d'un jour habituel ; vrai : elle attend.
function detteDHabitudeEnAttente(db, dette, jour) {
  const tour = db.prepare(`
    SELECT t.jour, t.etat FROM tr_tours t
    WHERE t.id = ? AND EXISTS (SELECT 1 FROM tr_evenements e WHERE e.tour_id = t.id AND e.cle LIKE 'absence:-%')
  `).get(dette.tourOrigine);

  return tour ? tour.etat === ETAT.ANNULE || tour.jour >= jour : null;
}

function modeDe(regles, tache, jour) {
  return valeurAu(regles.tours_quotidien[tache]?.mode, jour);
}

// ============================================================
// 1. RATÉS
// ============================================================

function marquerLesRates(db, { regles, jour, maintenant, bascule }) {
  const ouverts = db.prepare(`
    SELECT id, tache, genre, jour, etat, cle FROM tr_tours WHERE foyer_id = ? AND etat IN (?, ?)
  `).all(FOYER, ETAT.PREVU, ETAT.RAPPELE);
  // Jours de silence des fêtes : l'aspirateur n'est jamais compté raté un jour de silence, sa marge
  // les saute (rien ne change sans silence dans les règles).
  const silence = silenceDesRegles(regles, jour);
  let marques = 0;

  for (const tour of ouverts) {
    let rate = false;

    if (tour.genre === GENRE.GRAND_MENAGE) {
      // Les tours des cycles d'avant la bascule restent tels quels (comptés prévus, jamais ratés).
      rate = compteCommeRate(tour, bascule) && etatEffectif(tour, jour) === ETAT.RATE;
    } else if (modeDe(regles, tour.tache, jour) === 'equilibre') {
      const marge = valeurAu(regles.tours_quotidien[tour.tache]?.marge, tour.jour);

      rate = marge !== undefined && jour >= premierJourRateAspirateur(tour.jour, marge, silence);
    } else {
      rate = jour > tour.jour;
    }

    if (rate && marquerRate(db, { tourId: tour.id, stamp: maintenant })) marques += 1;
  }

  return marques;
}

// ============================================================
// 2. TOURS D'AVANCE ET DETTES DU QUOTIDIEN
// ============================================================

function toursExistants(db, tache) {
  return db.prepare(`
    SELECT id, jour, etat, titulaire_id FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND etat != ?
  `).all(FOYER, GENRE.QUOTIDIEN, tache, ETAT.ANNULE);
}

// Un tour d'avance de l'aspirateur prévu, jamais rappelé, dont le jour n'est plus celui que donnent
// les passages (le dernier passage a changé) est annulé : le tour juste est écrit à sa place. Un tour
// déjà rappelé garde sa place (le rappel est parti, la personne a été prévenue). Journalisé, jamais
// supprimé. Retourne le nombre de tours annulés.
function annulerLesPrevusPerimes(db, { tache, prevu, maintenant, presences = [], indisponibles = presences }) {
  if (!prevu) return 0;

  let annules = 0;

  // E04 : un tour confié à un remplaçant (recherche acceptée) dont le remplaçant est absent ce jour-là n'est jamais repris
  // en silence par quelqu'un d'autre : le remplacement et sa dette sont annulés et le tour revient à celui qui avait
  // demandé (qui en est prévenu, voir remplacements.js). S'il est absent lui aussi, les étapes qui suivent le traitent
  // comme tout tour dont le titulaire est absent.
  if (presences.length) rendreLesToursDesRemplacantsAbsents(db, { tache, maintenant, presences });

  const ouverts = db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND origine = ? AND etat = ? AND jour != ?
    ORDER BY id
  `).all(FOYER, GENRE.QUOTIDIEN, tache, ORIGINE.MOTEUR, ETAT.PREVU, prevu.jour);

  for (const tour of ouverts) {
    if (rappelPartiPour(db, tour)) continue;

    const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé'").get(tour.id).n;

    // E04 : un remplacement actif de ce tour tombe avec sa dette (le tour juste est écrit à sa place).
    annulerRemplacementDuTour(db, { tourId: tour.id, stamp: maintenant, raison: 'perime', rendre: true });
    db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.ANNULE, tour.id);
    ajouterEvenementMoteur(db, {
      tourId: tour.id, action: 'annulé', le: maintenant, cle: `perime:${tour.cle}:${rang}`,
      motif: JSON.stringify({ perime: true, jour_juste: prevu.jour })
    });
    annules += 1;
  }

  // E04 : un tour d'avance prévu, jamais rappelé, au bon jour mais dont le titulaire est absent ce jour-là et
  // n'est plus celui que donnent les passages, est annulé de la même façon : le tour juste est rouvert à sa place.
  if (indisponibles.length) {
    const parAbsence = db.prepare(`
      SELECT * FROM tr_tours
      WHERE foyer_id = ? AND genre = ? AND tache = ? AND origine = ? AND etat = ? AND jour = ? AND titulaire_id != ?
      ORDER BY id
    `).all(FOYER, GENRE.QUOTIDIEN, tache, ORIGINE.MOTEUR, ETAT.PREVU, prevu.jour, identifiantMembre(db, prevu.titulaire));

    for (const tour of parAbsence) {
      const nom = nomMembre(db, tour.titulaire_id);

      if (!absentLe(indisponibles, nom, tour.jour) || rappelPartiPour(db, tour)) continue;

      // E11 : un remplaçant qui a dit oui garde son tour même un jour habituel.
      if (!absentLe(presences, nom, tour.jour) && remplacementActifDuTour(db, tour.id)?.vers === Number(tour.titulaire_id)) {
        continue;
      }

      const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé'").get(tour.id).n;

      annulerRemplacementDuTour(db, { tourId: tour.id, stamp: maintenant, raison: 'perime', rendre: true });
      db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.ANNULE, tour.id);
      ajouterEvenementMoteur(db, {
        tourId: tour.id, action: 'annulé', le: maintenant, cle: `perime:${tour.cle}:${rang}`,
        motif: JSON.stringify({ absent: true, jour_juste: prevu.jour })
      });
      annules += 1;
    }
  }

  return annules;
}

// Les tours ouverts d'une tâche dont le titulaire est un remplaçant trouvé par la recherche et absent le jour du tour :
// le remplacement et sa dette sont annulés, le tour revient à celui qui avait demandé. Journalisé, jamais supprimé.
// Retourne le nombre de remplacements annulés.
function rendreLesToursDesRemplacantsAbsents(db, { tache, maintenant, presences }) {
  let rendus = 0;

  for (const tour of db.prepare(`
    SELECT * FROM tr_tours WHERE foyer_id = ? AND genre = ? AND tache = ? AND etat IN (?, ?) ORDER BY id
  `).all(FOYER, GENRE.QUOTIDIEN, tache, ETAT.PREVU, ETAT.RAPPELE)) {
    const actif = remplacementActifDuTour(db, tour.id);

    if (!actif || Number(tour.titulaire_id) !== actif.vers) continue;

    if (!absentLe(presences, nomMembre(db, tour.titulaire_id), tour.jour)) continue;

    if (annulerRemplacementDuTour(db, { tourId: tour.id, stamp: maintenant, raison: 'remplacant_absent', rendre: true }).annule) {
      rendus += 1;
    }
  }

  return rendus;
}

function poserToursDAvance(db, {
  regles, jour, maintenant, membres, presences, tours, semaines, vacances = null, habitudes = []
}) {
  // E11 : les jours habituels d'indisponibilité ; sans eux, `indisponibles` est la liste des absences elle-même.
  const habituelles = indisponibilitesHabituelles(
    habitudes, ajouterJours(jour, -JOURS_D_HABITUDES.avant), ajouterJours(jour, JOURS_D_HABITUDES.apres)
  );
  const indisponibles = habituelles.length ? [...presences, ...habituelles] : presences;
  const dettes = dettesOuvertes(db);
  const interdits = dettes
    .filter((dette) => modeDe(regles, dette.tache, jour) === 'equilibre')
    .map((dette) => ({ membre: dette.membre, jourMin: lundiSuivant(jourDeDette(db, dette)) }));
  // Jours de silence des fêtes : aucun tour d'aspirateur n'est posé un jour de silence.
  const silence = silenceDesRegles(regles, jour);
  let crees = 0;
  let rattrapes = 0;

  for (const tache of Object.keys(regles.tours_quotidien)) {
    const mode = modeDe(regles, tache, jour);

    if (!['rotation_jour', 'rotation_samedi', 'equilibre'].includes(mode)) continue;

    // Les tours de la rotation (volets, textiles) sont posés au titulaire de la rotation normale : un absent est
    // remplacé ensuite par l'étape « absences » (un événement journalisé que lisent aussi les anciens lecteurs
    // des volets). L'aspirateur, lui, se calcule avec les absences (aucun lecteur ne relit sa rotation).
    const prevusAvecJoursSansTour = toursPrevus({
      regles, tache, depuis: jour, jours: JOURS_VOLETS_D_AVANCE, membres, tours,
      absences: mode === 'equilibre' ? indisponibles : [], cycles: semaines, interdits
    });
    // Jamais de tour d'avance avant aujourd'hui : un tour dû dans le passé (agent arrêté ce jour-là, passage
    // antidaté) est posé aujourd'hui. Les rappels et l'échéance partent de ce jour.
    const jourDePose = mode === 'equilibre' ? prochainJourParlant(silence, jour) : jour;
    const dusAvecJoursSansTour = prevusAvecJoursSansTour.map((prevu) => ({
      ...prevu,
      jour: prevu.jour < jour && !toursExistants(db, tache).some((tour) => tour.jour === prevu.jour) ? jourDePose : prevu.jour
    }));
    // Vacances (E04 T5) : aucun tour n'est posé un jour sans tour. Le jour qui compte est celui où le tour sera
    // vraiment posé (le jour de pose pour un passage dû dans le passé), pas le jour d'origine du passage. Fonction
    // éteinte : la liste est celle d'avant.
    const dusAujourdhui = vacances
      ? dusAvecJoursSansTour.filter((prevu) => !sansTourLe(membres, presences, prevu.jour, vacances.seulPresent))
      : dusAvecJoursSansTour;

    if (mode === 'equilibre') {
      annulerLesPrevusPerimes(db, { tache, prevu: dusAujourdhui[0] ?? null, maintenant, presences, indisponibles });
    }

    for (const prevu of dusAujourdhui) {
      // Un tour ouvert de l'aspirateur (dans sa marge) tient lieu de prochain passage.
      const present = toursExistants(db, tache).some((tour) => (
        tour.jour === prevu.jour
        || (mode === 'equilibre' && (tour.etat === ETAT.PREVU || tour.etat === ETAT.RAPPELE))
      ));

      if (present) continue;

      const ajout = db.prepare(`
        INSERT OR IGNORE INTO tr_tours (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(`p:${tache}:${prevu.jour}`, FOYER, tache, GENRE.QUOTIDIEN, prevu.jour,
        identifiantMembre(db, prevu.titulaire), ETAT.PREVU, ORIGINE.MOTEUR);

      let nouveauId = ajout.changes === 1 ? Number(ajout.lastInsertRowid) : null;

      // Le tour juste avait été annulé (passage annulé puis refait) : il est rouvert, pas recréé.
      if (nouveauId === null && mode === 'equilibre') {
        const annule = db.prepare('SELECT * FROM tr_tours WHERE cle = ? AND etat = ? AND origine = ?')
          .get(`p:${tache}:${prevu.jour}`, ETAT.ANNULE, ORIGINE.MOTEUR);

        if (annule) {
          const rang = db.prepare('SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ?').get(annule.id).n;
          const vers = identifiantMembre(db, prevu.titulaire);

          // E04 : un tour rouvert au nom d'un autre ne garde jamais un remplacement d'avant (sécurité, les chemins qui
          // annulent un tour l'ont déjà défait).
          annulerRemplacementDuTour(db, { tourId: Number(annule.id), stamp: maintenant, raison: 'rouvert' });

          db.prepare('UPDATE tr_tours SET etat = ?, titulaire_id = ?, auteur_id = NULL WHERE id = ?').run(ETAT.PREVU, vers, annule.id);
          ajouterEvenementMoteur(db, {
            tourId: annule.id, action: 'échangé', le: maintenant, cle: `rouvert:${annule.cle}:${rang}`,
            motif: JSON.stringify({ rouvert: true, de: Number(annule.titulaire_id), vers })
          });
          nouveauId = Number(annule.id);
        }
      }

      if (nouveauId !== null) {
        crees += 1;

        // Aspirateur : le tour que l'équilibre donne au remplacé, au plus tôt le lundi suivant, solde sa dette.
        for (const dette of dettes.filter((ligne) => ligne.tache === tache && ligne.membre === prevu.titulaire)) {
          // E11 : la dette d'un jour habituel en rotation n'est pas soldée par un tour ordinaire du remplacé, elle se
          // rend sur un tour de son remplaçant (boucle plus bas).
          if (mode !== 'equilibre' && detteDHabitudeEnAttente(db, dette, jour) !== null) continue;

          if (prevu.jour >= lundiSuivant(jourDeDette(db, dette))) {
            solderDette(db, dette.id, nouveauId);
          }
        }
      }
    }

    // Dette d'un remplacé en rotation (volets, textiles) : il reçoit le prochain tour de son
    // remplaçant, au plus tôt le lundi qui suit le remplacement.
    // Un tour que le remplaçant n'a pris que pour dépanner quelqu'un d'autre (recherche d'un remplaçant, tranche T3)
    // n'est pas son prochain tour : la dette attend le suivant.
    if (mode === 'equilibre') continue;

    for (const dette of dettes.filter((ligne) => ligne.tache === tache)) {
      const habitude = detteDHabitudeEnAttente(db, dette, jour);

      if (habitude === true) continue;

      const jourMin = lundiSuivant(jourDeDette(db, dette));
      const remplacantId = identifiantMembre(db, dette.remplacant);
      // Jamais un jour habituel du remplacé ; la dette d'un jour habituel ne prend pas un tour déjà rappelé.
      const prochain = db.prepare(`
        SELECT * FROM tr_tours
        WHERE foyer_id = ? AND genre = ? AND tache = ? AND etat IN (?, ?) AND jour >= ? AND titulaire_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM tr_evenements e
            WHERE e.tour_id = tr_tours.id AND e.action = 'échangé' AND e.cle LIKE 'rp:%'
              AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
          )
        ORDER BY jour
      `).all(FOYER, GENRE.QUOTIDIEN, tache, ETAT.PREVU, ETAT.RAPPELE, jourMin, remplacantId).find((tour) => (
        !absentLe(habituelles, dette.membre, tour.jour) && (habitude === null || !rappelPartiPourTour(db, tour))
      ));

      if (prochain && rattraperDette(db, {
        detteId: dette.id, tourId: prochain.id, versId: identifiantMembre(db, dette.membre), stamp: maintenant
      })) {
        solderDette(db, dette.id, prochain.id);
        rattrapes += 1;
      }
    }
  }

  return { crees, rattrapes };
}

// ============================================================
// 3. GEL
// ============================================================

function etatDuCycle(cycle, jour) {
  if (jour > cycle.echeance) return 'échu';

  return jour >= cycle.dimanche ? 'en cours' : 'annoncé';
}

function ecrireCycleFige(db, { cycle, jour, maintenant, dettes }) {
  db.prepare(`
    INSERT OR IGNORE INTO tr_cycles (foyer_id, dimanche, echeance, etat, fige_le)
    VALUES (?, ?, ?, ?, ?)
  `).run(FOYER, cycle.dimanche, cycle.echeance, etatDuCycle(cycle, jour), maintenant);

  const ligne = db.prepare('SELECT id FROM tr_cycles WHERE foyer_id = ? AND dimanche = ?').get(FOYER, cycle.dimanche);
  let ecrits = 0;

  for (const tour of cycle.tours) {
    const resultat = db.prepare(`
      INSERT OR IGNORE INTO tr_tours (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(tour.cle, FOYER, tour.tache, GENRE.GRAND_MENAGE, ligne.id, tour.jour,
      identifiantMembre(db, tour.titulaire), ETAT.PREVU, ORIGINE.MOTEUR);

    if (resultat.changes === 1) {
      ecrits += 1;

      for (const dette of dettes) {
        if (dette.tache === tour.tache && dette.membre === tour.titulaire) {
          solderDette(db, dette.id, Number(resultat.lastInsertRowid));
        }
      }
    }
  }

  return ecrits;
}

function geler(db, { regles, jour, maintenant, membres, absences, tours, bascule, absencesGrandMenage, presences, vacances = null }) {
  // Foyer neuf pas encore en service (E06) : aucun tour n'est figé.
  if (accueilEnCours(db)) return { ecrits: [], alertes: [] };

  // Les dettes du grand ménage seulement, celles du quotidien se règlent sur ses propres tours.
  const dettes = dettesOuvertes(db).filter((dette) => !(dette.tache in regles.tours_quotidien));
  const passages = tours
    .filter((tour) => tour.genre === GENRE.QUOTIDIEN && estFait(tour))
    .map((tour) => ({ cle: tour.cle, tache: tour.tache, jour: tour.jour, auteur: tour.auteur ?? tour.titulaire }));
  const calcul = calculerTours({
    regles, membres, tours, le: jour, bascule, avenir: 3, absences, passages, absencesGrandMenage,
    vacances: vacances ? { ...vacances, absences: presences } : null,
    dettes: dettes.map((dette) => ({ membre: dette.membre, tache: dette.tache }))
  });
  const ecrits = [];
  const alertes = [];

  for (const cycle of calcul.cycles) {
    if (!cycle.fige || cycle.existant) continue;

    if (!cycle.ok) {
      // Trop peu de présents à cause d'absences : ni tours ni alerte (E04 T2). Cycle sauté (E04 T5, vacances) : de même.
      if (!cycle.parAbsence && !cycle.saute) alertes.push({ dimanche: cycle.dimanche, raison: cycle.raison });
      continue;
    }

    const nombre = ecrireCycleFige(db, { cycle, jour, maintenant, dettes });

    ecrits.push({ dimanche: cycle.dimanche, tours: nombre });
  }

  return { ecrits, alertes };
}

// ============================================================
// 4. ÉCART MENSUEL
// ============================================================

function ecartDe(compte) {
  const valeurs = Object.values(compte);

  return Math.max(...valeurs) - Math.min(...valeurs);
}

// Une ligne par tâche pour le mois du jour (UNIQUE foyer, mois, tâche : rejouer n'ajoute rien).
// « peu déclaré » : un tour de volets ou de textiles du mois précédent n'a pas été déclaré.
function ecrireEcartsDuMois(db, { regles, jour, membres, tours, presences, bascule }) {
  if (Number(jour.slice(8, 10)) > JOURS_POUR_ECART) return 0;

  const mois = jour.slice(0, 7);
  const debutMois = `${mois}-01`;
  const debutPrecedent = ajouterJours(debutMois, -1).slice(0, 7);
  let ajoutes = 0;
  const lignes = [];

  const gm = ecartsGrandMenage(regles, membres, tours, jour, bascule, jour);

  for (const [tache, ligne] of Object.entries(gm)) {
    lignes.push({ tache, ecart: ligne.ecart, detail: { comptes: ligne.comptes } });
  }

  for (const tache of Object.keys(regles.tours_quotidien)) {
    const depuis = valeurAu(regles.tours_quotidien[tache].comptes_depuis, jour) ?? null;
    const compte = comptes({
      tours, membres, taches: [tache], genre: GENRE.QUOTIDIEN, depuis, jusqua: jour, absences: presences
    })[tache];
    const detail = { comptes: compte };

    if (String(modeDe(regles, tache, jour)).startsWith('rotation_')) {
      const prevus = tours.filter((tour) => (
        tour.genre === GENRE.QUOTIDIEN && tour.tache === tache && tour.jour.startsWith(debutPrecedent)
        && tour.etat !== ETAT.ANNULE
      ));
      const faits = prevus.filter(estFait).length;

      detail.mois_precedent = { prevus: prevus.length, declares: faits };
      detail.peu_declare = faits < prevus.length;
    }

    lignes.push({ tache, ecart: ecartDe(compte), detail });
  }

  for (const ligne of lignes) {
    const resultat = db.prepare(`
      INSERT OR IGNORE INTO tr_ecarts (foyer_id, mois, tache, ecart, detail_json) VALUES (?, ?, ?, ?, ?)
    `).run(FOYER, mois, ligne.tache, ligne.ecart, JSON.stringify(ligne.detail));

    ajoutes += resultat.changes;
  }

  return ajoutes;
}

// ============================================================
// ENTRÉE
// ============================================================

// regles : règles fusionnées valides. maintenant : instant ISO de Paris ; jour : son jour.
// Retourne un résumé ; ne lève jamais (les erreurs d'étape sont rendues dans `erreurs`).
export function entretenir(db, { regles: reglesLues, jour, maintenant, obligationsFile = undefined }) {
  const etat = etatBascule(db);
  // Jours de silence des fêtes : retirés des règles tant que la fonction n'est pas allumée.
  const regles = reglesSelonSilence(db, avecFetesAnnuelles(db, reglesLues, jour));
  const resume = {
    actif: etat.actif, rates: 0, tours_crees: 0, dettes_rattrapees: 0, cycles_ecrits: [], alertes: [],
    ecarts: 0, erreurs: []
  };

  if (!etat.actif || !regles) return resume;

  const etape = (nom, travail) => {
    try {
      return transaction(db, travail);
    } catch (erreur) {
      resume.erreurs.push({ etape: nom, erreur: `${erreur.name} ${erreur.message}` });

      return null;
    }
  };

  const bascule = etat.jour;
  const contexte = () => {
    const { membres } = lireMembres(db);
    // absences : celles de fo_absences, comme avant (le grand ménage les compte au retour). presences : les
    // absences qui comptent pour le quotidien, vides tant que la fonction « absences » n'est pas allumée.
    const absences = lireAbsences(db);
    const presences = absencesPourCalcul(db);
    const tours = lireTours(db);
    const dimanches = [...new Set([
      ...db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = ?').all(FOYER).map((ligne) => ligne.dimanche),
      ...cyclesJusqua(regles, ajouterJours(jour, 120)).map((cycle) => cycle.dimanche)
    ])].sort().map((dimanche) => ({ dimanche }));

    // Grand ménage réparti entre les présents (E04 T2) : null tant que la fonction n'est pas allumée, le grand
    // ménage compte alors tous les membres, comme avant.
    const absencesGrandMenage = absencesGrandMenageActives(db) ? absencesGrandMenagePourCalcul(db) : null;

    // Vacances (E04 T5) : null tant que la fonction n'est pas allumée ou sans absence, rien ne change alors.
    const vacances = vacancesPourCalcul(db, regles, jour, { memeSansAbsence: true });

    return {
      regles, jour, maintenant, membres, absences, presences, tours, semaines: dimanches, bascule,
      absencesGrandMenage, vacances, habitudes: habitudesPourCalcul(db)
    };
  };

  const jourSansTour = etape('vacances', () => {
    const { membres, presences, vacances } = contexte();

    return vacances ? appliquerLesVacances(db, { regles, jour, maintenant, membres, absences: presences, vacances }) : null;
  });

  // Le résumé ne porte la clé « vacances » que si quelque chose a bougé.
  if (jourSansTour && (jourSansTour.annules || jourSansTour.rouverts || jourSansTour.cycles.sautes.length || jourSansTour.cycles.rouverts.length || jourSansTour.cycles.echeance.length)) {
    resume.vacances = jourSansTour;
  }

  resume.rates = etape('rates', () => marquerLesRates(db, { regles, jour, maintenant, bascule })) ?? 0;

  const avance = etape('avance', () => poserToursDAvance(db, contexte()));

  if (avance) {
    resume.tours_crees = avance.crees;
    resume.dettes_rattrapees = avance.rattrapes;
  }

  // Fonction « absences » éteinte (ou sans ligne en base) : l'entretien ne touche à rien. Les tours déjà passés à
  // un présent restent tels quels jusqu'à la commande « retour » de absencesAdmin.js (retour de niveau 1).
  const ordre = !absencesAllumees(db) ? null : etape('absences', () => {
    const { regles: reglesDuJour, membres, presences, semaines } = contexte();
    const fait = remettreLesToursEnOrdre(db, { regles: reglesDuJour, membres, absences: presences, semaines, maintenant });

    // Un tour de volets ou de textiles qui change de main après la préparation de 9 h 45 : les messages du jour
    // sont refaits, comme après un échange, pour que le remplaçant soit prévenu.
    if (fait.reattribues || fait.rendus) {
      fait.messages = rafraichirMessagesDesTours(db, { now: new Date(maintenant), today: jour, obligationsFile });
    }

    return fait;
  });

  // Le résumé ne porte la clé « absences » que si quelque chose a bougé (sinon il reste celui d'avant).
  if (ordre && (ordre.reattribues || ordre.rendus || ordre.restes.length || ordre.ignores.length || ordre.remplacementsAnnules.length)) {
    resume.absences = ordre;
  }

  const gel = etape('gel', () => geler(db, contexte()));

  if (gel) {
    resume.cycles_ecrits = gel.ecrits;
    resume.alertes = gel.alertes;
  }

  const cote = etape('accord', () => redistribuerLeGrandMenageMisDeCote(db, {
    regles, stamp: maintenant, aujourdhui: jour
  }));

  // Le résumé ne porte la clé « mis_de_cote » que si un tour a changé de main.
  if (cote?.reattribues) resume.mis_de_cote = cote;

  resume.ecarts = etape('ecarts', () => ecrireEcartsDuMois(db, contexte())) ?? 0;

  return resume;
}
