// Valeurs datées des règles (E01 story 1.2). Aucun accès disque, aucune
// dépendance : le moteur des tours lit ses règles par ces fonctions.
//
// Une règle est une entrée { valeur, depuis, pourquoi } ou une liste de ces
// entrées. La valeur d'un jour est celle de l'entrée la plus récente dont la
// date d'effet (depuis) est au plus ce jour. Les jours sont des textes
// AAAA-MM-JJ (heure de Paris), comparables tels quels.

export function entrees(regle) {
  if (regle === undefined || regle === null) return [];

  const liste = Array.isArray(regle) ? regle : [regle];

  return liste
    .filter((entree) => entree && typeof entree === 'object' && 'valeur' in entree)
    .map((entree, rang) => ({ entree, rang }))
    .sort((a, b) => (
      a.entree.depuis < b.entree.depuis ? -1
        : a.entree.depuis > b.entree.depuis ? 1
          : a.rang - b.rang
    ))
    .map(({ entree }) => entree);
}

// L'entrée en vigueur ce jour-là, ou undefined si la règle n'existe pas encore.
export function entreeAu(regle, jour) {
  let retenue;

  for (const entree of entrees(regle)) {
    if (entree.depuis <= jour) retenue = entree;
  }

  return retenue;
}

export function valeurAu(regle, jour) {
  return entreeAu(regle, jour)?.valeur;
}

// L'entrée la plus récente, quelle que soit sa date (règle sans date de jour).
export function derniereEntree(regle) {
  const liste = entrees(regle);

  return liste[liste.length - 1];
}
