// Lecture et écriture des tables des tours (E01 story 1.2). Les fonctions de lecture
// ne modifient rien ; l'écriture est limitée à l'import des cycles déjà posés, dans
// une transaction, sans doublon (clés uniques) et sans jamais supprimer.
// Les tables sont nouvelles (AD-12) et créées par schema/e01.sql.

import { partielCompte } from '../reglesFoyer.js';
import { GENRE, ORIGINE } from './etats.js';

const FOYER = 1;

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

export function prenomsDesMembres(db) {
  if (!tableExiste(db, 'members')) return [];

  return db.prepare('SELECT name FROM members ORDER BY id').all().map((ligne) => ligne.name);
}

// Membres du foyer dans l'ordre : fo_membres (tous sauf « parti », E06 : une personne arrivée prend ses tours avant
// d'avoir répondu à la demande d'accord) sinon, à défaut de ligne, la
// table members dans l'ordre donné par `ordreConnu` puis par identifiant.
export function lireMembres(db, ordreConnu = []) {
  if (tableExiste(db, 'fo_membres')) {
    const lignes = db.prepare(`
      SELECT m.name AS nom FROM fo_membres f JOIN members m ON m.id = f.member_id
      WHERE f.foyer_id = ? AND f.etat IN ('accord demandé', 'accepté', 'refusé', 'mis de côté') ORDER BY f.ordre
    `).all(FOYER);

    if (lignes.length) return { membres: lignes.map((ligne) => ligne.nom), source: 'fo_membres' };
  }

  // Seuls les membres actifs reçoivent des tours ; prenomsDesMembres, lui, garde tous les
  // noms (aucun nom, actif ou non, ne doit figurer dans les règles).
  const noms = tableExiste(db, 'members')
    ? db.prepare('SELECT name FROM members WHERE active = 1 ORDER BY id').all().map((ligne) => ligne.name)
    : [];
  const connus = ordreConnu.filter((nom) => noms.includes(nom));
  const autres = noms.filter((nom) => !connus.includes(nom));

  return { membres: [...connus, ...autres], source: 'members' };
}

export function lireTours(db) {
  if (!tableExiste(db, 'tr_tours')) return [];

  const tours = db.prepare(`
    SELECT t.cle, t.tache, t.genre, c.dimanche,
           -- Un passage du quotidien compte au jour déclaré (gardé dans le motif de l'événement),
           -- pas au jour du tour prévu qu'il solde : le rythme de l'aspirateur repart de lui.
           CASE WHEN t.genre = 'quotidien' AND t.etat IN ('fait', 'partiel')
             THEN COALESCE((
               SELECT CASE WHEN json_valid(e.motif) THEN json_extract(e.motif, '$.jour') END
               FROM tr_evenements e
               WHERE e.tour_id = t.id AND e.action IN ('fait', 'partiel')
                 AND NOT EXISTS (SELECT 1 FROM tr_evenements a WHERE a.cle = 'annule:' || e.cle)
               ORDER BY e.id DESC LIMIT 1
             ), t.jour)
             ELSE t.jour END AS jour,
           ti.name AS titulaire,
           au.name AS auteur, t.etat, t.origine,
           -- UJ-4 étape 5 : le jour d'origine d'un tour passé à une autre date par un remplacement actif.
           (
             SELECT CASE WHEN json_valid(r.motif) THEN json_extract(r.motif, '$.jour_avant') END
             FROM tr_evenements r
             WHERE r.tour_id = t.id AND r.action = 'échangé' AND r.cle LIKE 'rp:%'
               AND NOT EXISTS (SELECT 1 FROM tr_evenements x WHERE x.cle = 'annule:' || r.cle)
             ORDER BY r.id DESC LIMIT 1
           ) AS jourAvant
    FROM tr_tours t
      LEFT JOIN tr_cycles c ON c.id = t.cycle_id
      JOIN members ti ON ti.id = t.titulaire_id
      LEFT JOIN members au ON au.id = t.auteur_id
    WHERE t.foyer_id = ?
    ORDER BY t.id
  `).all(FOYER);

  // Règle partiel_compte (fonction regles_source_unique) : un passage partiel que le foyer ne compte pas est marqué.
  return tours.map((tour) => (
    tour.genre === 'quotidien' && tour.etat === 'partiel' && !partielCompte(tour.jour, db)
      ? { ...tour, sansCompte: true }
      : tour
  )).map(({ jourAvant, ...ligne }) => (jourAvant ? { ...ligne, jourAvant } : ligne));
}

// Absences en vigueur : { id, membre, debut, fin }. Une absence annulée (E04 T1, table de suivi
// fo_absences_suivi) est écartée ; sans table de suivi, toutes les lignes de fo_absences comptent, comme avant.
export function lireAbsences(db) {
  if (!tableExiste(db, 'fo_absences')) return [];

  if (!tableExiste(db, 'fo_absences_suivi')) {
    return db.prepare(`
      SELECT a.id, m.name AS membre, a.debut, a.fin FROM fo_absences a
        JOIN members m ON m.id = a.member_id WHERE a.foyer_id = ? ORDER BY a.id
    `).all(FOYER).map((ligne) => ({ ...ligne }));
  }

  return db.prepare(`
    SELECT a.id, m.name AS membre, a.debut, a.fin FROM fo_absences a
      JOIN members m ON m.id = a.member_id
      LEFT JOIN fo_absences_suivi s ON s.absence_id = a.id
    WHERE a.foyer_id = ? AND s.annulee_le IS NULL ORDER BY a.id
  `).all(FOYER).map((ligne) => ({ ...ligne }));
}

// Habitudes en vigueur (E11) : [{ id, membre, jourSemaine (1 lundi à 7 dimanche), depuis, jusqua }]. Une habitude
// annulée est écartée ; sans la table, aucune.
export function lireHabitudes(db) {
  if (!tableExiste(db, 'fo_habitudes')) return [];

  return db.prepare(`
    SELECT h.id, m.name AS membre, h.jour_semaine AS jourSemaine, h.depuis, h.jusqua
    FROM fo_habitudes h JOIN members m ON m.id = h.member_id
    WHERE h.foyer_id = ? AND h.annulee_le IS NULL ORDER BY h.id
  `).all(FOYER).map((ligne) => ({ ...ligne }));
}

// Tours d'un plan déjà posé par l'ancien moteur (JSON de scripts/ancien_plan.py).
export function toursImportes(ancien) {
  const tours = [];

  for (const cycle of ancien.cycles) {
    for (const [tache, info] of Object.entries(cycle.taches)) {
      tours.push({
        cle: `gm:${cycle.dimanche}:${tache}`,
        tache,
        genre: GENRE.GRAND_MENAGE,
        dimanche: cycle.dimanche,
        jour: cycle.echeance,
        titulaire: info.titulaire,
        auteur: info.auteur ?? null,
        etat: info.etat,
        origine: ORIGINE.IMPORT
      });
    }
  }

  return tours;
}

function identifiant(db, nom) {
  const ligne = db.prepare('SELECT id FROM members WHERE name = ?').get(nom);

  if (!ligne) throw new Error(`Membre inconnu dans la base : ${nom}`);

  return ligne.id;
}

function etatDuCycle(cycle, le) {
  if (le > cycle.echeance) return 'échu';

  return le >= cycle.dimanche ? 'en cours' : 'annoncé';
}

// Écrit, sur la copie seulement, les membres, les cycles posés et leurs tours, sans
// doublon. Rien n'est supprimé ni modifié : une ligne déjà là reste telle quelle.
// Retourne les compteurs de lignes ajoutées.
export function ecrireImport(db, { membres, cycles, tours, le, snapshotId = null }) {
  // Les lignes ajoutées se comptent par différence de nombre de lignes : le compteur
  // de changements d'un « INSERT OR IGNORE » ignoré n'est pas fiable.
  const lignes = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const avant = { membres: lignes('fo_membres'), cycles: lignes('tr_cycles'), tours: lignes('tr_tours') };

  db.exec('BEGIN IMMEDIATE');

  try {
    membres.forEach((nom, rang) => {
      db.prepare(`
        INSERT OR IGNORE INTO fo_membres (foyer_id, member_id, etat, ordre)
        VALUES (?, ?, 'accepté', ?)
      `).run(FOYER, identifiant(db, nom), rang + 1);
    });

    for (const cycle of cycles.filter((ligne) => ligne.importe)) {
      db.prepare(`
        INSERT OR IGNORE INTO tr_cycles (foyer_id, dimanche, echeance, etat, fige_le, snapshot_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(FOYER, cycle.dimanche, cycle.echeance, etatDuCycle(cycle, le), cycle.gel, snapshotId);
    }

    for (const tour of tours.filter((ligne) => ligne.origine === ORIGINE.IMPORT && ligne.genre === GENRE.GRAND_MENAGE)) {
      const cycle = db.prepare('SELECT id FROM tr_cycles WHERE foyer_id = ? AND dimanche = ?').get(FOYER, tour.dimanche);

      db.prepare(`
        INSERT OR IGNORE INTO tr_tours
          (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, snapshot_id, origine)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tour.cle, FOYER, tour.tache, tour.genre, cycle?.id ?? null, tour.jour,
        identifiant(db, tour.titulaire), tour.auteur ? identifiant(db, tour.auteur) : null,
        tour.etat, snapshotId, tour.origine
      );
    }

    db.exec('COMMIT');
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }

  return {
    membres: lignes('fo_membres') - avant.membres,
    cycles: lignes('tr_cycles') - avant.cycles,
    tours: lignes('tr_tours') - avant.tours
  };
}
