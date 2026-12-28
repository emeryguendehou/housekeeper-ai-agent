// Vacances et une seule personne restante (E04 tranche T5). Étape de l'entretien, appelée seulement quand la fonction
// « vacances » compte (le contexte `vacances` n'est pas nul, voir absencesFonction.js). Ce fichier ne nomme aucun
// interrupteur ni aucune valeur de règle : l'appelant donne le contexte { seulPresent, cycleSaute }.
//
// Quotidien. Un tour ouvert (prévu ou rappelé, origine moteur) d'un jour sans tour (tout le monde absent, ou un seul
// présent quand la règle vaut « libre ») devient annulé, ni raté ni compté : événement « annulé », clé
// « vacances:<clé du tour> » (suffixe « :<n> » à une annulation suivante), motif { vacances: true, etat: <état d'avant> }.
// Quand l'absence est annulée ou raccourcie et que le jour n'est pas passé, le tour est rouvert à l'état d'avant :
// événement « échangé », clé « vacances-retour:<clé du tour>:<n> », motif { rouvert: true, vacances: true }.
// Un passage déclaré (origine déclaration) n'est jamais touché : ce que la personne seule fait est compté.
//
// Grand ménage. Un cycle déjà figé dont les présents de la semaine sont trop peu nombreux (personne, ou une seule
// personne quand la règle vaut « libre » et que le minimum du foyer n'est pas atteint) voit ses tours ouverts annulés
// de la même façon, et une ligne est écrite dans tr_cycles_sautes. Si l'absence est annulée avant l'échéance, les tours
// sont rouverts et la ligne reçoit annule_le. Un cycle pas encore figé n'a pas de tours : le gel (gel.js) ne le pose pas.
//
// Une échéance sans tour (E04 T5). Un cycle qui n'est pas sauté (quelqu'un est présent une partie de la
// semaine) mais dont le jour d'échéance (le samedi) est un jour sans tour : les tours encore ouverts des membres
// absents ce jour-là sont annulés de la même façon (annulé, ni raté ni compté, motif { vacances: true, echeance: true },
// aucune ligne dans tr_cycles_sautes), sans quoi ils resteraient sans rappel puis seraient ratés. Rouverts dès que
// l'absence est annulée ou raccourcie avant l'échéance. Un tour déjà fait, ou une déclaration, n'est jamais touché.
//
// Rien ne se supprime : tout passe par le journal des événements, une clé unique rend chaque étape rejouable.

import { ETAT, GENRE, ORIGINE } from './etats.js';
import { FOYER } from './lecture.js';
import { absentLe, raisonDuCycle, sansTourLe } from './presences.js';
import { annulerRemplacementDuTour, ajouterEvenementMoteur, nomMembre } from './service.js';
import { valeurAu } from './valeurs.js';

const OUVERTS = [ETAT.PREVU, ETAT.RAPPELE];

function tableExiste(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

function motifDe(evenement) {
  try {
    return JSON.parse(evenement.motif ?? '{}') ?? {};
  } catch {
    return {};
  }
}

// La dernière annulation « vacances » d'un tour, si elle n'est pas déjà suivie d'une réouverture : { cle, etat } ou null.
function annulationVacancesActive(db, tour) {
  const annulations = db.prepare(`
    SELECT id, cle, motif FROM tr_evenements WHERE tour_id = ? AND action = 'annulé' AND cle LIKE 'vacances:%' ORDER BY id
  `).all(tour.id);
  const derniere = annulations[annulations.length - 1];

  if (!derniere) return null;

  const reouverte = db.prepare(`
    SELECT 1 FROM tr_evenements WHERE tour_id = ? AND action = 'échangé' AND cle LIKE 'vacances-retour:%' AND id > ?
  `).get(tour.id, derniere.id);

  return reouverte ? null : { cle: derniere.cle, etat: motifDe(derniere).etat ?? ETAT.PREVU };
}

function annulerLeTour(db, tour, { maintenant, motif }) {
  const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND cle LIKE 'vacances:%'").get(tour.id).n;

  // Un remplacement actif de ce tour tombe avec sa dette (le tour est annulé, il n'y a plus rien à remplacer).
  annulerRemplacementDuTour(db, { tourId: Number(tour.id), stamp: maintenant, raison: 'vacances', rendre: true });
  db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ? AND etat IN (?, ?)').run(ETAT.ANNULE, tour.id, ETAT.PREVU, ETAT.RAPPELE);
  ajouterEvenementMoteur(db, {
    tourId: tour.id, action: 'annulé', le: maintenant, cle: rang === 0 ? `vacances:${tour.cle}` : `vacances:${tour.cle}:${rang}`,
    motif: JSON.stringify({ vacances: true, etat: tour.etat, ...motif })
  });
}

function rouvrirLeTour(db, tour, { maintenant, etat, motif }) {
  const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND cle LIKE 'vacances-retour:%'").get(tour.id).n;

  db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ? AND etat = ?').run(etat, tour.id, ETAT.ANNULE);
  ajouterEvenementMoteur(db, {
    tourId: tour.id, action: 'échangé', le: maintenant, cle: `vacances-retour:${tour.cle}:${rang}`,
    motif: JSON.stringify({ rouvert: true, vacances: true, ...motif })
  });
}

// ------------------------------------------------------------
// Quotidien
// ------------------------------------------------------------

function toursDuQuotidien(db, etats) {
  return db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND origine = ? AND etat IN (${etats.map(() => '?').join(', ')})
    ORDER BY jour, id
  `).all(FOYER, GENRE.QUOTIDIEN, ORIGINE.MOTEUR, ...etats);
}

// Le jour qui compte pour un tour : le sien, ou aujourd'hui pour l'aspirateur resté ouvert dans sa marge (il ne devient
// pas raté pendant que personne n'est là pour le faire).
function jourEffectif(regles, tour, jour) {
  const mode = valeurAu(regles.tours_quotidien[tour.tache]?.mode, tour.jour);

  return mode === 'equilibre' && tour.jour < jour ? jour : tour.jour;
}

function quotidien(db, { regles, jour, maintenant, membres, absences, vacances }) {
  const resultat = { annules: 0, rouverts: 0 };
  const sansTour = (j) => sansTourLe(membres, absences, j, vacances.seulPresent);

  for (const tour of toursDuQuotidien(db, OUVERTS)) {
    const effectif = jourEffectif(regles, tour, jour);

    if (!sansTour(effectif)) continue;

    annulerLeTour(db, tour, { maintenant, motif: {} });
    resultat.annules += 1;
  }

  for (const tour of toursDuQuotidien(db, [ETAT.ANNULE])) {
    const annulation = annulationVacancesActive(db, tour);

    // Rouvert seulement si le jour n'est pas passé et n'est plus un jour sans tour.
    if (!annulation || tour.jour < jour || sansTour(tour.jour)) continue;

    rouvrirLeTour(db, tour, { maintenant, etat: annulation.etat, motif: { de: annulation.cle } });
    resultat.rouverts += 1;
  }

  return resultat;
}

// ------------------------------------------------------------
// Grand ménage
// ------------------------------------------------------------

function cyclesFiges(db) {
  return db.prepare('SELECT id, dimanche, echeance FROM tr_cycles WHERE foyer_id = ? ORDER BY dimanche').all(FOYER);
}

function toursDuCycle(db, cycleId, etats) {
  return db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND origine = ? AND cycle_id = ? AND etat IN (${etats.map(() => '?').join(', ')})
    ORDER BY id
  `).all(FOYER, GENRE.GRAND_MENAGE, ORIGINE.MOTEUR, cycleId, ...etats);
}

function grandMenage(db, { regles, jour, maintenant, membres, absences, vacances }) {
  const resultat = { sautes: [], rouverts: [], echeance: [] };

  if (!tableExiste(db, 'tr_cycles_sautes')) return resultat;

  for (const cycle of cyclesFiges(db)) {
    if (cycle.echeance < jour) continue;

    const raison = raisonDuCycle(regles, membres, absences, cycle, vacances);
    const ligne = db.prepare('SELECT * FROM tr_cycles_sautes WHERE cycle_id = ?').get(cycle.id);

    if (raison) {
      const ouverts = toursDuCycle(db, cycle.id, OUVERTS);

      if (!ouverts.length) continue;

      for (const tour of ouverts) annulerLeTour(db, tour, { maintenant, motif: { raison } });

      if (!ligne) {
        db.prepare('INSERT INTO tr_cycles_sautes (cycle_id, raison, cle, cree_le) VALUES (?, ?, ?, ?)')
          .run(cycle.id, raison, `saute:${cycle.dimanche}`, maintenant);
      } else {
        db.prepare('UPDATE tr_cycles_sautes SET raison = ?, annule_le = NULL WHERE cycle_id = ?').run(raison, cycle.id);
      }

      resultat.sautes.push({ dimanche: cycle.dimanche, raison, tours: ouverts.length });
      continue;
    }

    // Le jour d'échéance est un jour sans tour : les membres absents ce jour-là n'ont plus de tour dans ce cycle.
    const echeanceSansTour = sansTourLe(membres, absences, cycle.echeance, vacances.seulPresent);
    const absentALEcheance = (tour) => {
      const nom = nomMembre(db, tour.titulaire_id);

      return echeanceSansTour && nom !== null && absentLe(absences, nom, cycle.echeance);
    };

    // Plus sauté : les tours annulés pour cette raison sont rouverts (l'échéance n'est pas passée), sauf ceux dont
    // le titulaire reste absent un jour d'échéance sans tour.
    const annules = toursDuCycle(db, cycle.id, [ETAT.ANNULE])
      .map((tour) => ({ tour, annulation: annulationVacancesActive(db, tour) }))
      .filter(({ annulation }) => annulation);
    const arouvrir = annules.filter(({ tour }) => !absentALEcheance(tour));

    for (const { tour, annulation } of arouvrir) {
      rouvrirLeTour(db, tour, { maintenant, etat: annulation.etat, motif: { de: annulation.cle } });
    }

    if (annules.length && ligne && ligne.annule_le === null) {
      db.prepare('UPDATE tr_cycles_sautes SET annule_le = ? WHERE cycle_id = ?').run(maintenant, cycle.id);
    }

    if (arouvrir.length) resultat.rouverts.push({ dimanche: cycle.dimanche, tours: arouvrir.length });

    const aannuler = toursDuCycle(db, cycle.id, OUVERTS).filter(absentALEcheance);

    for (const tour of aannuler) annulerLeTour(db, tour, { maintenant, motif: { echeance: true } });

    if (aannuler.length) resultat.echeance.push({ dimanche: cycle.dimanche, tours: aannuler.length });
  }

  return resultat;
}

// regles, membres (ordre), absences (celles qui comptent), vacances ({ seulPresent, cycleSaute }), jour, maintenant.
// Retourne { annules, rouverts, cycles: { sautes, rouverts } }.
export function appliquerLesVacances(db, { regles, jour, maintenant, membres, absences, vacances }) {
  const contexte = { regles, jour, maintenant, membres, absences, vacances };
  const jours = quotidien(db, contexte);
  const cycles = grandMenage(db, contexte);

  return { ...jours, cycles };
}

// Le retour de niveau 1 (outil vacancesAdmin.js) : rouvre les tours annulés pour les vacances dont le jour n'est pas
// passé, sans regarder les absences (la fonction est éteinte ou le retour demandé). Retourne { rouverts, cycles }.
export function rouvrirToutesLesVacances(db, { jour, maintenant }) {
  const resultat = { rouverts: 0, cycles: [] };

  for (const tour of db.prepare(`
    SELECT * FROM tr_tours WHERE foyer_id = ? AND origine = ? AND etat = ? ORDER BY jour, id
  `).all(FOYER, ORIGINE.MOTEUR, ETAT.ANNULE)) {
    const annulation = annulationVacancesActive(db, tour);
    const echeance = tour.genre === GENRE.GRAND_MENAGE
      ? db.prepare('SELECT echeance FROM tr_cycles WHERE id = ?').get(tour.cycle_id)?.echeance ?? tour.jour
      : tour.jour;

    if (!annulation || echeance < jour) continue;

    rouvrirLeTour(db, tour, { maintenant, etat: annulation.etat, motif: { de: annulation.cle, retour: true } });
    resultat.rouverts += 1;
  }

  if (tableExiste(db, 'tr_cycles_sautes')) {
    for (const ligne of db.prepare(`
      SELECT s.cycle_id, c.dimanche FROM tr_cycles_sautes s JOIN tr_cycles c ON c.id = s.cycle_id
      WHERE s.annule_le IS NULL AND c.echeance >= ?
    `).all(jour)) {
      db.prepare('UPDATE tr_cycles_sautes SET annule_le = ? WHERE cycle_id = ? AND annule_le IS NULL').run(maintenant, ligne.cycle_id);
      resultat.cycles.push(ligne.dimanche);
    }
  }

  return resultat;
}
