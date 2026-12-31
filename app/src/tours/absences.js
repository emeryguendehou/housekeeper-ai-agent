// Absences déclarées (E04 tranche T1) : écritures de fo_absences et du suivi (fo_absences_suivi), puis
// remise en ordre des tours ouverts touchés par une absence. Aucun interrupteur ici : la fonction
// « absences » est contrôlée hors de ce dossier (absencesFonction.js) et l'appelant ne passe des absences
// qu'à ce moment-là. Aucune transaction ici : l'appelant (outil privé, entretien) la porte.
//
// Une absence a ses bornes incluses : la personne reprend le lendemain de la fin. La fin est obligatoire.
// Une absence n'est jamais supprimée : annulée, elle reste en base avec son horodatage.
// Une absence déjà finie ne se modifie plus ni ne s'annule. Annuler une absence déjà commencée la raccourcit
// jusqu'à la veille (les jours passés restent, le relevé du retour a lieu) ; annuler une absence qui commence
// aujourd'hui ou plus tard l'annule entièrement. Seul « efface mes données » (INV-11) efface des dates, et le
// fait sans supprimer de ligne (effacerAbsencesDuMembre).
//
// Remise en ordre des tours (rotation du jour et du samedi) :
//  - un tour ouvert dont le titulaire est absent ce jour-là passe au titulaire que donne la rotation entre
//    les présents, sauf si son rappel est déjà parti (il reste à la personne, qui peut proposer un échange)
//    ou s'il porte déjà un autre remplacement actif ;
//  - un tour réattribué dont l'absence a été annulée ou raccourcie revient à son titulaire d'avant, sauf si son
//    rappel est déjà parti à la personne qui l'a repris : il lui reste (rendreApresAbsence).
// Les tours de l'aspirateur sont recalculés par l'entretien (annulerLesPrevusPerimes), pas ici.
//
// Habitudes (E11) : un jour habituel d'indisponibilité compte ici comme un jour d'absence, sans en être une (la
// réattribution porte l'identifiant négatif de l'habitude). En rotation au jour, le titulaire d'origine doit alors
// ce tour à celui qui le prend, sinon l'écart grandirait chaque semaine ; les textiles ne créent aucune dette. Un
// remplaçant qui a dit oui garde son tour même un jour habituel.

import { absencesPourCalcul, habitudesPourCalcul } from '../absencesFonction.js';
import { comptes, prochainTitulaire } from './comptes.js';
import { annulerDetteDuTour, creerDette } from './dettes.js';
import { lireMembres, lireTours } from './donnees.js';
import { ETAT, GENRE, ORIGINE } from './etats.js';
import { tachesDuCycle } from './grandMenage.js';
import { ajouterJours, ecartJours, estJour } from './jours.js';
import { FOYER } from './lecture.js';
import { absentLe, indisponibilitesHabituelles, presentsDuCycle } from './presences.js';
import {
  annulerRemplacementDuTour, identifiantMembre, nomMembre, rappelPartiPourTour, reattribuerPourAbsence,
  reattributionsActivesDuTour, remplacementActifDuTour, rendreApresAbsence
} from './service.js';
import { valeurAu } from './valeurs.js';

const SOURCE = 'déclaration';

export class RefusAbsence extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RefusAbsence';
    this.code = code;
  }
}

function couvre(absence, jour) {
  return absence.debut <= jour && (absence.fin === null || absence.fin === undefined || absence.fin >= jour);
}

function suiviExiste(db) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fo_absences_suivi'").get() !== undefined;
}

// Absences en vigueur d'un membre (non annulées), avec leur suivi : [{ id, debut, fin, declareeParId }].
export function absencesDuMembre(db, membreId) {
  if (!suiviExiste(db)) return [];

  return db.prepare(`
    SELECT a.id, a.debut, a.fin, s.declaree_par AS declareeParId, s.cle
    FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
    WHERE a.foyer_id = ? AND a.member_id = ? AND s.annulee_le IS NULL
    ORDER BY a.debut, a.id
  `).all(FOYER, membreId).map((ligne) => ({ ...ligne }));
}

// Déclare une absence : { absenceId, doublon }. aujourdhui : jour de Paris. dureeMax : nombre de jours
// (jamais plus), ou null si la règle manque. remplaceId : absence à remplacer (modification) ; elle est
// marquée annulée et remplacée dans la même transaction. Rejouer la même clé ne crée rien.
export function declarerAbsence(db, {
  membreId, debut, fin, cle, stamp, aujourdhui, dureeMax = null, remplaceId = null
}) {
  const deja = suiviExiste(db)
    ? db.prepare('SELECT absence_id AS id FROM fo_absences_suivi WHERE cle = ?').get(cle)
    : null;

  if (deja) return { absenceId: Number(deja.id), doublon: true };

  if (!suiviExiste(db)) throw new RefusAbsence('indisponible', 'Les absences ne sont pas encore prêtes.');

  if (!estJour(debut)) throw new RefusAbsence('date_invalide', "La date de début n'est pas une vraie date.");

  if (fin === null || fin === undefined || fin === '') {
    throw new RefusAbsence('fin_requise', 'Il me faut une date de fin pour une absence.');
  }

  if (!estJour(fin)) throw new RefusAbsence('date_invalide', "La date de fin n'est pas une vraie date.");

  if (fin < debut) throw new RefusAbsence('fin_avant_debut', 'La fin ne peut pas être avant le début.');

  const remplacee = remplaceId === null
    ? null
    : absencesDuMembre(db, membreId).find((absence) => absence.id === remplaceId) ?? null;

  if (remplaceId !== null && !remplacee) throw new RefusAbsence('absence_inconnue', 'Cette absence est introuvable.');

  // Une absence déjà finie ne se modifie plus (l'exception du début gardé ne vaut que pour une absence en cours).
  if (remplacee && remplacee.fin !== null && remplacee.fin !== undefined && remplacee.fin < aujourdhui) {
    throw new RefusAbsence('absence_terminee', 'Cette absence est déjà terminée, je ne peux plus la modifier.');
  }

  // Pas d'absence qui commence dans le passé, sauf la modification d'une absence en cours qui garde son début.
  if (debut < aujourdhui && !(remplacee && remplacee.debut === debut)) {
    throw new RefusAbsence('debut_passe', "Une absence ne peut pas commencer avant aujourd'hui.");
  }

  if (dureeMax !== null && ecartJours(debut, fin) + 1 > dureeMax) {
    throw new RefusAbsence('trop_longue', `Une absence ne peut pas dépasser ${dureeMax} jours.`);
  }

  const autres = absencesDuMembre(db, membreId).filter((absence) => absence.id !== remplaceId);

  if (autres.some((absence) => couvre({ debut, fin }, absence.debut) || couvre(absence, debut))) {
    throw new RefusAbsence('chevauchement', 'Une autre absence couvre déjà une partie de ces jours.');
  }

  const absenceId = Number(db.prepare(`
    INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (?, ?, ?, ?, ?)
  `).run(FOYER, membreId, debut, fin, SOURCE).lastInsertRowid);

  db.prepare(`
    INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (?, ?, ?, ?, ?)
  `).run(absenceId, FOYER, cle, membreId, stamp);

  if (remplacee) {
    db.prepare(`
      UPDATE fo_absences_suivi SET annulee_le = ?, annulee_par = ?, remplacee_par = ?
      WHERE absence_id = ? AND annulee_le IS NULL
    `).run(stamp, membreId, absenceId, remplacee.id);
  }

  return { absenceId, doublon: false };
}

// Annule une absence en vigueur (la sienne). Une absence déjà finie ne s'annule pas.
//  - Absence qui commence aujourd'hui ou plus tard : annulée entièrement (annulee_le dans le suivi).
//  - Absence déjà commencée : raccourcie jusqu'à la veille d'aujourd'hui. Les jours passés restent des jours
//    d'absence (le relevé du retour a lieu) ; l'ancienne ligne est marquée annulée et remplacée par une ligne
//    neuve qui va du même début à la veille, rien n'est modifié ni supprimé.
// Retourne { absence, change, raccourcie, nouvelleFin, absenceId } ou lève RefusAbsence. Rejouer ne change rien
// (déjà annulée : refus « introuvable »).
export function annulerAbsence(db, { membreId, absenceId = null, stamp, aujourdhui }) {
  const enVigueur = absencesDuMembre(db, membreId).filter((absence) => absence.fin === null || absence.fin >= aujourdhui);
  const cible = absenceId === null
    ? (enVigueur.length === 1 ? enVigueur[0] : null)
    : enVigueur.find((absence) => absence.id === absenceId) ?? null;

  if (!cible) {
    throw new RefusAbsence(
      enVigueur.length > 1 && absenceId === null ? 'plusieurs_absences' : 'absence_inconnue',
      enVigueur.length > 1 && absenceId === null
        ? 'Tu as plusieurs absences en cours, dis-moi laquelle.'
        : 'Je ne trouve aucune absence à annuler.'
    );
  }

  if (cible.debut < aujourdhui) {
    const nouvelleFin = ajouterJours(aujourdhui, -1);
    const nouvelle = Number(db.prepare(`
      INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (?, ?, ?, ?, ?)
    `).run(FOYER, membreId, cible.debut, nouvelleFin, SOURCE).lastInsertRowid);

    db.prepare(`
      INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (?, ?, ?, ?, ?)
    `).run(nouvelle, FOYER, `raccourcie:${cible.cle}:${aujourdhui}`, membreId, stamp);

    const remplacee = db.prepare(`
      UPDATE fo_absences_suivi SET annulee_le = ?, annulee_par = ?, remplacee_par = ?
      WHERE absence_id = ? AND annulee_le IS NULL
    `).run(stamp, membreId, nouvelle, cible.id);

    return { absence: cible, change: remplacee.changes === 1, raccourcie: true, nouvelleFin, absenceId: nouvelle };
  }

  const resultat = db.prepare(`
    UPDATE fo_absences_suivi SET annulee_le = ?, annulee_par = ?
    WHERE absence_id = ? AND annulee_le IS NULL
  `).run(stamp, membreId, cible.id);

  return { absence: cible, change: resultat.changes === 1, raccourcie: false, nouvelleFin: null, absenceId: null };
}

// « Efface mes données » (INV-11) : les dates des absences de la personne sont effacées. Aucune ligne n'est
// supprimée (les identifiants restent cités par le journal des tours) : debut et fin prennent la date neutre
// DATE_EFFACEE, la source devient « effacée », et l'absence est marquée annulée dans le suivi, donc elle ne
// compte plus nulle part. La clé du suivi (qui garde l'identifiant de la conversation WhatsApp et une empreinte
// des dates, ou le jour du retour pour une absence raccourcie) est remplacée par une valeur neutre et unique,
// « efface-<numéro de l'absence> », pour toutes les absences de la personne déjà effacées (celles d'un effacement
// d'avant comprises). Une absence déjà effacée dont la clé est neutre n'est pas retouchée (rejouer ne change rien).
// Aucune transaction ici : l'appelant (dataErasure.js) la porte. Retourne le nombre d'absences effacées. Sans table
// d'absences, ou sans absence de la personne, ne fait rien.
export const DATE_EFFACEE = '0001-01-01';
const SOURCE_EFFACEE = 'effacée';
export const PREFIXE_CLE_EFFACEE = 'efface-';

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// Membres « mis de côté » (accord.js). Sans la table : personne.
function misDeCote(db) {
  if (!tableExiste(db, 'fo_membres')) return new Set();

  return new Set(db.prepare("SELECT member_id FROM fo_membres WHERE foyer_id = ? AND etat = 'mis de côté'")
    .all(FOYER).map((ligne) => Number(ligne.member_id)));
}

// L'absence sans fin ouverte par « Mettez-moi de côté » (source « accord »), ou null.
function absenceDeCote(db, membreId) {
  if (!suiviExiste(db)) return null;

  return db.prepare(`
    SELECT a.id FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
    WHERE a.foyer_id = ? AND a.member_id = ? AND a.source = 'accord' AND a.fin IS NULL AND s.annulee_le IS NULL
    ORDER BY a.id DESC LIMIT 1
  `).get(FOYER, membreId)?.id ?? null;
}

// Celle qu'un effacement garde : tant que la personne est mise de côté, la retirer lui rendrait ses tours.
function absenceGardee(db, membreId) {
  return misDeCote(db).has(Number(membreId)) ? absenceDeCote(db, membreId) : null;
}

export function absencesAEffacer(db, membreId) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fo_absences'").get();

  if (!table) return 0;

  return Number(db.prepare(`
    SELECT COUNT(*) AS n FROM fo_absences WHERE foyer_id = ? AND member_id = ? AND source != ? AND id != ?
  `).get(FOYER, membreId, SOURCE_EFFACEE, absenceGardee(db, membreId) ?? 0).n);
}

export function effacerAbsencesDuMembre(db, { membreId, stamp }) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fo_absences'").get();

  if (!table) return 0;

  const gardee = absenceGardee(db, membreId);
  const lignes = db.prepare(`
    SELECT id FROM fo_absences WHERE foyer_id = ? AND member_id = ? AND source != ? AND id != ?
  `).all(FOYER, membreId, SOURCE_EFFACEE, gardee ?? 0);

  // L'absence gardée ne porte plus de clé de conversation.
  if (gardee !== null) {
    db.prepare('UPDATE fo_absences_suivi SET cle = ? || absence_id WHERE absence_id = ? AND cle != ? || absence_id')
      .run(PREFIXE_CLE_EFFACEE, gardee, PREFIXE_CLE_EFFACEE);
  }

  for (const { id } of lignes) {
    db.prepare('UPDATE fo_absences SET debut = ?, fin = ?, source = ? WHERE id = ?')
      .run(DATE_EFFACEE, DATE_EFFACEE, SOURCE_EFFACEE, id);

    if (suiviExiste(db)) {
      db.prepare(`
        UPDATE fo_absences_suivi SET annulee_le = ?, annulee_par = ? WHERE absence_id = ? AND annulee_le IS NULL
      `).run(stamp, membreId, id);
    }
  }

  // Clés du suivi : toutes les absences effacées de la personne, y compris celles d'un effacement d'avant ce code.
  if (suiviExiste(db)) {
    db.prepare(`
      UPDATE fo_absences_suivi SET cle = ? || absence_id
      WHERE absence_id IN (SELECT id FROM fo_absences WHERE foyer_id = ? AND member_id = ? AND source = ?)
        AND cle != ? || absence_id
    `).run(PREFIXE_CLE_EFFACEE, FOYER, membreId, SOURCE_EFFACEE, PREFIXE_CLE_EFFACEE);
  }

  return lignes.length;
}

// ============================================================
// GRAND MÉNAGE D'UNE PERSONNE MISE DE CÔTÉ
// ============================================================

// Tours du grand ménage encore ouverts dont le cycle n'est pas passé, avec les dates du cycle.
function toursFigesOuverts(db, aujourdhui) {
  if (!tableExiste(db, 'tr_tours') || !tableExiste(db, 'tr_cycles')) return [];

  return db.prepare(`
    SELECT t.*, c.dimanche, c.echeance FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.foyer_id = ? AND t.genre = ? AND t.etat IN (?, ?) AND c.echeance >= ? ORDER BY c.dimanche, t.id
  `).all(FOYER, GENRE.GRAND_MENAGE, ETAT.PREVU, ETAT.RAPPELE, aujourdhui);
}

// Décision B du 31/12 : les tâches non faites des cycles déjà figés d'une personne mise de côté sont redistribuées
// tout de suite. Elles vont à une personne présente, d'abord sans tâche de cette taille dans le cycle, puis la moins
// chargée, puis sans cette tâche au cycle d'avant, puis celle qui l'a le moins faite. Sans personne présente, le tour
// reste tel quel et sera repris au passage suivant. L'événement est une réattribution d'absence : au retour, le tour
// revient (rendreLeGrandMenageApresRetour). Rejouer ne change rien. regles : null, les tailles sont ignorées.
export function redistribuerLeGrandMenageMisDeCote(db, { regles, stamp, aujourdhui }) {
  const resultat = { reattribues: 0, restes: [] };
  const cote = misDeCote(db);
  const concernes = cote.size
    ? toursFigesOuverts(db, aujourdhui).filter((tour) => cote.has(Number(tour.titulaire_id)))
    : [];

  if (!concernes.length) return resultat;

  const membres = lireMembres(db).membres;
  const disponibles = membres.filter((nom) => !cote.has(identifiantMembre(db, nom)));
  const absences = absencesPourCalcul(db);

  for (const ligne of concernes) {
    const confie = remplacementActifDuTour(db, ligne.id);

    // La personne remplaçait quelqu'un : le tour revient à qui l'avait demandé.
    if (confie && confie.vers === Number(ligne.titulaire_id)) {
      const annule = annulerRemplacementDuTour(db, {
        tourId: ligne.id, stamp, raison: 'remplacant_absent', rendre: true
      });

      if (annule.rendu && !cote.has(Number(annule.de))) {
        resultat.reattribues += 1;
        continue;
      }
    }

    const tailles = regles ? tachesDuCycle(regles, ligne.echeance) : null;
    const memeTaille = tailles
      ? [tailles.grosses, tailles.petites].find((liste) => liste.includes(ligne.tache)) ?? []
      : [];
    const duCycle = db.prepare("SELECT tache, titulaire_id FROM tr_tours WHERE cycle_id = ? AND etat != 'annulé'")
      .all(ligne.cycle_id);
    const precedent = db.prepare(`
      SELECT COALESCE(t.auteur_id, t.titulaire_id) AS qui FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
      WHERE t.foyer_id = ? AND t.tache = ? AND c.dimanche < ? AND t.etat != 'annulé' ORDER BY c.dimanche DESC LIMIT 1
    `).get(FOYER, ligne.tache, ligne.dimanche)?.qui;
    const faits = comptes({
      tours: lireTours(db), membres, taches: [ligne.tache], genre: GENRE.GRAND_MENAGE
    })[ligne.tache];
    const tachesDe = (nom) => duCycle.filter((t) => Number(t.titulaire_id) === identifiantMembre(db, nom));
    const enDouble = (nom) => tachesDe(nom).filter((t) => memeTaille.includes(t.tache)).length;
    const debut = aujourdhui > ligne.dimanche ? aujourdhui : ligne.dimanche;
    const [choisi] = presentsDuCycle(disponibles, absences, { dimanche: debut, echeance: ligne.echeance }, 'semaine_entiere')
      .slice()
      .sort((a, b) => (
        enDouble(a) - enDouble(b) || tachesDe(a).length - tachesDe(b).length
        || Number(identifiantMembre(db, a) === precedent) - Number(identifiantMembre(db, b) === precedent)
        || faits[a] - faits[b] || membres.indexOf(a) - membres.indexOf(b)
      ));
    const fait = choisi && reattribuerPourAbsence(db, {
      tourId: ligne.id, versId: identifiantMembre(db, choisi),
      absenceId: absenceDeCote(db, Number(ligne.titulaire_id)) ?? 0, stamp
    });

    if (fait?.fait) resultat.reattribues += 1;
    else resultat.restes.push({ tache: ligne.tache, jour: ligne.jour });
  }

  return resultat;
}

// La personne n'est plus mise de côté : ses tâches redistribuées et pas encore faites lui reviennent, sauf celles dont
// le rappel est déjà parti à qui les a reprises (même règle que pour une absence annulée). Retourne le nombre rendu.
export function rendreLeGrandMenageApresRetour(db, { membreId, stamp, aujourdhui }) {
  let rendus = 0;

  for (const tour of toursFigesOuverts(db, aujourdhui)) {
    const siennes = reattributionsActivesDuTour(db, tour.id)
      .some((evenement) => Number(JSON.parse(evenement.motif).de) === Number(membreId));

    if (siennes && rendreApresAbsence(db, { tourId: tour.id, stamp })) rendus += 1;
  }

  return rendus;
}

// ============================================================
// REMISE EN ORDRE DES TOURS OUVERTS
// ============================================================

// regles, membres, absences (vigueur), semaines (grille des cycles pour les samedis), maintenant : instant.
// Retourne { reattribues, rendus, restes, ignores, remplacementsAnnules } (restes : tours dont le rappel est déjà parti,
// laissés à leur titulaire ; ignores : tours qui portent un autre remplacement ; remplacementsAnnules : tours confiés à un
// remplaçant par la recherche (tranches T3 et T4) dont le remplaçant est devenu absent, le remplacement et sa dette sont
// annulés et le tour revient à celui qui avait demandé : { tache, jour, membre } avec le prénom du remplaçant).
export function remettreLesToursEnOrdre(db, { regles, membres, absences, semaines, maintenant }) {
  const resultat = { reattribues: 0, rendus: 0, restes: [], ignores: [], remplacementsAnnules: [] };
  const ouverts = db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND origine != ? AND etat IN (?, ?)
    ORDER BY jour, id
  `).all(FOYER, GENRE.QUOTIDIEN, ORIGINE.DECLARATION, ETAT.PREVU, ETAT.RAPPELE);
  // Planning appris éteint ou sans habitude : la liste est vide et rien ne change.
  const habituelles = indisponibilitesHabituelles(habitudesPourCalcul(db), ouverts[0]?.jour, ouverts.at(-1)?.jour);
  const indisponibles = habituelles.length ? [...absences, ...habituelles] : absences;

  for (const ligne of ouverts) {
    const mode = valeurAu(regles.tours_quotidien[ligne.tache]?.mode, ligne.jour);

    if (!['rotation_jour', 'rotation_samedi'].includes(mode)) continue;

    // 1. Une réattribution dont l'absence ne couvre plus ce jour (annulée, raccourcie) est rendue.
    for (const evenement of reattributionsActivesDuTour(db, ligne.id)) {
      const cause = Number(JSON.parse(evenement.motif).absence);

      if (!indisponibles.some((candidate) => candidate.id === cause && couvre(candidate, ligne.jour))) {
        if (rendreApresAbsence(db, { tourId: ligne.id, stamp: maintenant })) resultat.rendus += 1;
        break;
      }
    }

    // 2. Le titulaire du moment est absent ce jour-là : le tour passe à un présent.
    let tour = db.prepare('SELECT * FROM tr_tours WHERE id = ?').get(ligne.id);
    let titulaire = nomMembre(db, tour.titulaire_id);
    // Quand habitudes et absences ne laissent personne ce jour-là, les habitudes cèdent.
    const contre = membres.some((membre) => !absentLe(indisponibles, membre, ligne.jour)) ? indisponibles : absences;

    if (titulaire === null || !absentLe(contre, titulaire, tour.jour)) continue;

    // E04 : le titulaire est un remplaçant trouvé par la recherche et il est absent : son remplacement et sa dette sont
    // annulés, le tour revient à celui qui avait demandé (qui en est prévenu et peut demander une nouvelle recherche).
    // Jamais de réattribution en silence à quelqu'un d'autre. S'il est absent lui aussi, la suite le traite comme tout
    // titulaire absent.
    const confie = remplacementActifDuTour(db, tour.id);

    if (confie) {
      if (!absentLe(absences, titulaire, tour.jour)) continue;

      if (Number(tour.titulaire_id) !== confie.vers) {
        resultat.ignores.push({ tache: tour.tache, jour: tour.jour, membre: titulaire, remplacement: true });
        continue;
      }

      const annule = annulerRemplacementDuTour(db, {
        tourId: tour.id, stamp: maintenant, raison: 'remplacant_absent', rendre: true
      });

      resultat.remplacementsAnnules.push({ tache: tour.tache, jour: tour.jour, membre: titulaire });

      if (annule.rendu) resultat.rendus += 1;

      tour = db.prepare('SELECT * FROM tr_tours WHERE id = ?').get(ligne.id);
      titulaire = nomMembre(db, tour.titulaire_id);

      if (titulaire === null || !absentLe(contre, titulaire, tour.jour)) continue;
    }

    if (rappelPartiPourTour(db, tour)) {
      resultat.restes.push({ tache: tour.tache, jour: tour.jour, membre: titulaire });
      continue;
    }

    const prevu = prochainTitulaire({
      regles, tache: tour.tache, jour: tour.jour, membres, absences: contre, cycles: semaines, le: tour.jour
    });

    if (!prevu.titulaire || prevu.titulaire === titulaire || absentLe(contre, prevu.titulaire, tour.jour)) continue;

    // Les absences sont avant les habitudes dans la liste : une vraie absence est citée de préférence.
    const absence = contre.find((candidate) => candidate.membre === titulaire && couvre(candidate, tour.jour));
    const fait = reattribuerPourAbsence(db, {
      tourId: tour.id, versId: identifiantMembre(db, prevu.titulaire), absenceId: absence.id, stamp: maintenant
    });

    if (fait.fait) {
      resultat.reattribues += 1;
    } else if (fait.raison === 'remplacement_en_cours') {
      resultat.ignores.push({ tache: tour.tache, jour: tour.jour, membre: titulaire });
    }
  }

  if (habituelles.length) accorderLesDettesDHabitude(db, { ouverts, regles, absences, habituelles, maintenant });

  rendreLesToursDuGrandMenageDesRemplacantsAbsents(db, { absences, maintenant, resultat });

  return resultat;
}

// Habitudes (E11), rotation au jour : un tour passé à un autre parce que ce jour est un jour habituel du titulaire
// d'origine crée sa dette (une seule par tour) ; s'il est vraiment absent, aucune dette.
function accorderLesDettesDHabitude(db, { ouverts, regles, absences, habituelles, maintenant }) {
  for (const ligne of ouverts) {
    if (valeurAu(regles.tours_quotidien[ligne.tache]?.mode, ligne.jour) !== 'rotation_jour') continue;

    const tour = db.prepare('SELECT * FROM tr_tours WHERE id = ?').get(ligne.id);
    const reattribution = [ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)
      ? reattributionsActivesDuTour(db, tour.id).at(-1)
      : null;

    if (!reattribution) continue;

    const de = Number(JSON.parse(reattribution.motif).de);
    const nom = nomMembre(db, de);

    if (de === Number(tour.titulaire_id) || absentLe(absences, nom, tour.jour)) {
      annulerDetteDuTour(db, Number(tour.id), maintenant);
      continue;
    }

    if (!absentLe(habituelles, nom, tour.jour)) continue;

    creerDette(db, {
      tache: tour.tache, remplaceId: de, remplacantId: Number(tour.titulaire_id), tourOrigineId: Number(tour.id),
      le: maintenant
    });
  }
}

// Grand ménage (E04 T4) : un tour confié à un remplaçant par la recherche dont le remplaçant est absent chaque jour
// qui reste jusqu'à son échéance. Même règle que le quotidien : le remplacement et sa dette sont annulés et le tour revient à
// celui qui avait demandé. Le grand ménage n'est jamais réattribué par les absences : s'il est absent lui aussi, le tour
// reste à lui, comme avant.
function rendreLesToursDuGrandMenageDesRemplacantsAbsents(db, { absences, maintenant, resultat }) {
  if (!absences?.length) return;

  const aujourdhui = String(maintenant).slice(0, 10);

  for (const tour of db.prepare(`
    SELECT t.*, c.dimanche AS dimanche FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.foyer_id = ? AND t.genre = ? AND t.etat IN (?, ?) ORDER BY t.jour, t.id
  `).all(FOYER, GENRE.GRAND_MENAGE, ETAT.PREVU, ETAT.RAPPELE)) {
    const confie = remplacementActifDuTour(db, tour.id);

    if (!confie || confie.de === null || Number(tour.titulaire_id) !== confie.vers) continue;

    const nom = nomMembre(db, tour.titulaire_id);
    const debut = aujourdhui > tour.dimanche ? aujourdhui : tour.dimanche;
    const jusqua = tour.jour >= debut ? tour.jour : debut;

    if (presentsDuCycle([nom], absences, { dimanche: debut, echeance: jusqua }, 'semaine_entiere').length) continue;

    const annule = annulerRemplacementDuTour(db, {
      tourId: tour.id, stamp: maintenant, raison: 'remplacant_absent', rendre: true
    });

    resultat.remplacementsAnnules.push({ tache: tour.tache, jour: tour.jour, membre: nom });

    if (annule.rendu) resultat.rendus += 1;
  }
}

// Jour de reprise d'une absence : le lendemain de sa fin.
export function jourDeReprise(absence) {
  return absence.fin === null ? null : ajouterJours(absence.fin, 1);
}
