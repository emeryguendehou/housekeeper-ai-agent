// « Efface mes données » pour la recherche d'un remplaçant (E04). Les tables rp_ ne se vident pas : aucune ligne n'est
// supprimée (le journal des tours cite les demandes par leur numéro), mais ce qui touche la vie privée d'une personne est
// effacé de ses demandes.
//  - la date « jusqu'à quand » (colonne jusqua) : elle n'est plus jamais écrite, et celle d'une demande plus ancienne est vidée ;
//  - une clé de demande qui garderait l'identifiant de la conversation WhatsApp (ancien format, qui contient un « @ ») est
//    remplacée par une valeur neutre et unique, « efface-rp-<numéro> ». Les clés écrites aujourd'hui sont des empreintes
//    qui ne contiennent aucun identifiant.
// Les réponses (rp_reponses) ne portent que le numéro du membre, oui ou non, le canal et l'heure : elles sont définitives
// (un déclencheur interdit de les modifier) et ne contiennent aucune date personnelle. Aucune transaction ici :
// l'appelant (dataErasure.js) la porte. Retourne le nombre de demandes effacées. Sans table rp_demandes ou sans demande
// de la personne, ne fait rien.

export const PREFIXE_CLE_RP_EFFACEE = 'efface-rp-';

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function demandesAEffacer(db, membreId) {
  return db.prepare(`
    SELECT id FROM rp_demandes WHERE demandeur_id = ? AND (jusqua IS NOT NULL OR cle LIKE '%@%') ORDER BY id
  `).all(membreId);
}

export function remplacementsAEffacer(db, membreId) {
  if (!tableExiste(db, 'rp_demandes')) return 0;

  return demandesAEffacer(db, membreId).length;
}

export function effacerRemplacementsDuMembre(db, { membreId }) {
  if (!tableExiste(db, 'rp_demandes')) return 0;

  const lignes = demandesAEffacer(db, membreId);

  for (const { id } of lignes) {
    db.prepare(`
      UPDATE rp_demandes SET jusqua = NULL, cle = CASE WHEN cle LIKE '%@%' THEN ? || id ELSE cle END WHERE id = ?
    `).run(PREFIXE_CLE_RP_EFFACEE, id);
  }

  return lignes.length;
}
