// Dettes du remplacé (E01 story 1.3, E01-REQ-20). Quand quelqu'un fait le tour d'un autre,
// l'autre reçoit plus tard une tâche faite pour lui : la dette. Une dette n'est jamais
// supprimée : elle est ouverte, soldée par un tour, ou annulée (le remplacement est annulé).
// Aucune dette pour un tour attribué au compte, poubelles et lave-vaisselle (décision du 22/12). Aucune transaction ici :
// l'appelant (service.js, dans la transaction d'executeWrite) la porte.

import { modeDuTour } from '../reglesFoyer.js';
import { FOYER } from './lecture.js';

// Le mode « compte » des règles (tours_quotidien) n'ouvre aucune dette, le compte suffit.
export function detteAutorisee(db, tache, jour) {
  return modeDuTour(db, tache, jour) !== 'compte';
}

// Crée la dette d'un remplacement. Retourne l'id, ou null (tâche sans dette, même personne,
// ou dette déjà ouverte pour ce tour d'origine : rejouer ne double pas).
export function creerDette(db, { tache, remplaceId, remplacantId, tourOrigineId, le }) {
  if (!detteAutorisee(db, tache, String(le).slice(0, 10)) || remplaceId === remplacantId) return null;

  const existante = db.prepare(`
    SELECT id FROM tr_dettes WHERE foyer_id = ? AND tour_origine_id = ? AND annulee_le IS NULL
  `).get(FOYER, tourOrigineId);

  if (existante) return null;

  return Number(db.prepare(`
    INSERT INTO tr_dettes (foyer_id, tache, remplace_id, remplacant_id, tour_origine_id, cree_le)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(FOYER, tache, remplaceId, remplacantId, tourOrigineId, le).lastInsertRowid);
}

// Annuler un remplacement annule sa dette (si elle n'est pas déjà soldée : un tour donné en
// échange reste acquis). Retourne le nombre de dettes annulées.
export function annulerDetteDuTour(db, tourOrigineId, le) {
  return db.prepare(`
    UPDATE tr_dettes SET annulee_le = ?
    WHERE foyer_id = ? AND tour_origine_id = ? AND annulee_le IS NULL AND soldee_par_tour_id IS NULL
  `).run(le, FOYER, tourOrigineId).changes;
}

// Dettes encore à rendre, par ordre de création, avec les noms des membres.
export function dettesOuvertes(db, { tache = null } = {}) {
  return db.prepare(`
    SELECT d.id, d.tache, d.tour_origine_id AS tourOrigine, d.cree_le AS creeLe,
           r.name AS membre, p.name AS remplacant
    FROM tr_dettes d
      JOIN members r ON r.id = d.remplace_id
      JOIN members p ON p.id = d.remplacant_id
    WHERE d.foyer_id = ? AND d.annulee_le IS NULL AND d.soldee_par_tour_id IS NULL
      AND (? IS NULL OR d.tache = ?)
    ORDER BY d.id
  `).all(FOYER, tache, tache).map((ligne) => ({ ...ligne }));
}

export function solderDette(db, detteId, tourId) {
  const resultat = db.prepare(`
    UPDATE tr_dettes SET soldee_par_tour_id = ?
    WHERE id = ? AND soldee_par_tour_id IS NULL AND annulee_le IS NULL
  `).run(tourId, detteId);

  return resultat.changes === 1;
}
