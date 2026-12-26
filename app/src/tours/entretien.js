// Entretien des tours après la bascule (E01 story 1.3, lot 4). Appelé par la minuterie de cinq
// minutes (demarrage.js) quand la bascule est active ; ne fait rien sinon. Chaque étape est
// idempotente (clés uniques, états contrôlés) et se fait dans sa propre transaction, si bien
// qu'une relance de l'agent, deux fois de suite, n'écrit rien de plus.
//
//  1. ratés : un tour ouvert dont le délai est passé devient raté (jamais un partiel, jamais un tour
//     d'un cycle d'avant la bascule, gardés tels quels) ;
//  2. tours d'avance : volets sur 8 jours, prochain samedi des textiles, prochain passage de
//     l'aspirateur ; poubelles et lave-vaisselle n'en ont pas ; la dette d'un remplacé en volets ou
//     textiles passe au prochain tour de son remplaçant (hors de la semaine du remplacement) ;
//  3. gel : un cycle dont le jour de gel est atteint et qui n'a pas de tours est écrit, même en
//     retard (poste éteint au gel), en rendant les dettes du grand ménage ;
//  4. écart mensuel : les premiers jours du mois, une ligne par tâche dans tr_ecarts.
//
// Les règles viennent du fichier lu par l'appelant (aucune valeur de règle dans ce code).

import { comptes, toursPrevus } from './comptes.js';
import { dettesOuvertes, solderDette } from './dettes.js';
import { lireAbsences, lireMembres, lireTours } from './donnees.js';
import { estFait, ETAT, GENRE, ORIGINE } from './etats.js';
import { calculerTours, ecartsGrandMenage } from './gel.js';
import { ajouterJours, cyclesJusqua, jourSemaine } from './jours.js';
import { FOYER, etatBascule } from './lecture.js';
import { compteCommeRate, etatEffectif } from './rates.js';
import { ajouterEvenementMoteur, identifiantMembre, marquerRate, rappelPartiPour, rattraperDette } from './service.js';
import { valeurAu } from './valeurs.js';

export const JOURS_VOLETS_D_AVANCE = 8;
// Les premiers jours du mois pendant lesquels l'écart du mois est encore écrit (agent éteint le 1er).
export const JOURS_POUR_ECART = 3;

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
  let marques = 0;

  for (const tour of ouverts) {
    let rate = false;

    if (tour.genre === GENRE.GRAND_MENAGE) {
      // Les tours des cycles d'avant la bascule restent tels quels (comptés prévus, jamais ratés).
      rate = compteCommeRate(tour, bascule) && etatEffectif(tour, jour) === ETAT.RATE;
    } else if (tour.tache === 'aspirateur') {
      const marge = valeurAu(regles.tours_quotidien.aspirateur?.marge, tour.jour);

      rate = marge !== undefined && jour > ajouterJours(tour.jour, marge);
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
function annulerLesPrevusPerimes(db, { tache, prevu, maintenant }) {
  if (!prevu) return 0;

  let annules = 0;

  const ouverts = db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND origine = ? AND etat = ? AND jour != ?
    ORDER BY id
  `).all(FOYER, GENRE.QUOTIDIEN, tache, ORIGINE.MOTEUR, ETAT.PREVU, prevu.jour);

  for (const tour of ouverts) {
    if (rappelPartiPour(db, tour)) continue;

    const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé'").get(tour.id).n;

    db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.ANNULE, tour.id);
    ajouterEvenementMoteur(db, {
      tourId: tour.id, action: 'annulé', le: maintenant, cle: `perime:${tour.cle}:${rang}`,
      motif: JSON.stringify({ perime: true, jour_juste: prevu.jour })
    });
    annules += 1;
  }

  return annules;
}

function poserToursDAvance(db, { regles, jour, maintenant, membres, absences, tours, semaines }) {
  const dettes = dettesOuvertes(db);
  const interdits = dettes
    .filter((dette) => dette.tache === 'aspirateur')
    .map((dette) => ({ membre: dette.membre, jourMin: lundiSuivant(dette.creeLe.slice(0, 10)) }));
  let crees = 0;
  let rattrapes = 0;

  for (const tache of Object.keys(regles.tours_quotidien)) {
    const mode = modeDe(regles, tache, jour);

    if (!['rotation_jour', 'rotation_samedi', 'equilibre'].includes(mode)) continue;

    const prevus = toursPrevus({
      regles, tache, depuis: jour, jours: JOURS_VOLETS_D_AVANCE, membres, tours, absences, cycles: semaines, interdits
    });

    // Jamais de tour d'avance avant aujourd'hui : un tour dû dans le passé (agent arrêté ce jour-là, passage
    // antidaté) est posé aujourd'hui. Les rappels et l'échéance partent de ce jour.
    const dusAujourdhui = prevus.map((prevu) => ({
      ...prevu,
      jour: prevu.jour < jour && !toursExistants(db, tache).some((tour) => tour.jour === prevu.jour) ? jour : prevu.jour
    }));

    if (mode === 'equilibre') annulerLesPrevusPerimes(db, { tache, prevu: dusAujourdhui[0] ?? null, maintenant });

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
          if (prevu.jour >= lundiSuivant(dette.creeLe.slice(0, 10))) {
            solderDette(db, dette.id, nouveauId);
          }
        }
      }
    }

    // Dette d'un remplacé en rotation (volets, textiles) : il reçoit le prochain tour de son
    // remplaçant, au plus tôt le lundi qui suit le remplacement.
    if (mode === 'equilibre') continue;

    for (const dette of dettes.filter((ligne) => ligne.tache === tache)) {
      const jourMin = lundiSuivant(dette.creeLe.slice(0, 10));
      const remplacantId = identifiantMembre(db, dette.remplacant);
      const prochain = db.prepare(`
        SELECT id FROM tr_tours
        WHERE foyer_id = ? AND genre = ? AND tache = ? AND etat IN (?, ?) AND jour >= ? AND titulaire_id = ?
        ORDER BY jour LIMIT 1
      `).get(FOYER, GENRE.QUOTIDIEN, tache, ETAT.PREVU, ETAT.RAPPELE, jourMin, remplacantId);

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

function geler(db, { regles, jour, maintenant, membres, absences, tours, bascule }) {
  const dettes = dettesOuvertes(db).filter((dette) => !['volets', 'textiles', 'aspirateur', 'poubelles', 'lave_vaisselle'].includes(dette.tache));
  const passages = tours
    .filter((tour) => tour.genre === GENRE.QUOTIDIEN && estFait(tour))
    .map((tour) => ({ cle: tour.cle, tache: tour.tache, jour: tour.jour, auteur: tour.auteur ?? tour.titulaire }));
  const calcul = calculerTours({
    regles, membres, tours, le: jour, bascule, avenir: 3, absences, passages,
    dettes: dettes.map((dette) => ({ membre: dette.membre, tache: dette.tache }))
  });
  const ecrits = [];
  const alertes = [];

  for (const cycle of calcul.cycles) {
    if (!cycle.fige || cycle.existant) continue;

    if (!cycle.ok) {
      alertes.push({ dimanche: cycle.dimanche, raison: cycle.raison });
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
function ecrireEcartsDuMois(db, { regles, jour, membres, tours, absences, bascule }) {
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
      tours, membres, taches: [tache], genre: GENRE.QUOTIDIEN, depuis, jusqua: jour, absences
    })[tache];
    const detail = { comptes: compte };

    if (['volets', 'textiles'].includes(tache)) {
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
export function entretenir(db, { regles, jour, maintenant }) {
  const etat = etatBascule(db);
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
    const absences = lireAbsences(db);
    const tours = lireTours(db);
    const dimanches = [...new Set([
      ...db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = ?').all(FOYER).map((ligne) => ligne.dimanche),
      ...cyclesJusqua(regles, ajouterJours(jour, 120)).map((cycle) => cycle.dimanche)
    ])].sort().map((dimanche) => ({ dimanche }));

    return {
      regles, jour, maintenant, membres, absences, tours, semaines: dimanches, bascule
    };
  };

  resume.rates = etape('rates', () => marquerLesRates(db, { regles, jour, maintenant, bascule })) ?? 0;

  const avance = etape('avance', () => poserToursDAvance(db, contexte()));

  if (avance) {
    resume.tours_crees = avance.crees;
    resume.dettes_rattrapees = avance.rattrapes;
  }

  const gel = etape('gel', () => geler(db, contexte()));

  if (gel) {
    resume.cycles_ecrits = gel.ecrits;
    resume.alertes = gel.alertes;
  }

  resume.ecarts = etape('ecarts', () => ecrireEcartsDuMois(db, contexte())) ?? 0;

  return resume;
}
