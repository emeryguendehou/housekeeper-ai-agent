// Vocabulaire des tours (E01 story 1.2) : genres et états de tr_tours, et le
// choix du titulaire à égalité. Aucune dépendance.

export const GENRE = Object.freeze({
  GRAND_MENAGE: 'grand ménage',
  QUOTIDIEN: 'quotidien'
});

export const ETAT = Object.freeze({
  PREVU: 'prévu',
  RAPPELE: 'rappelé',
  FAIT: 'fait',
  PARTIEL: 'partiel',
  RATE: 'raté',
  REMPLACE: 'remplacé',
  ECHANGE: 'échangé',
  ANNULE: 'annulé'
});

export const ORIGINE = Object.freeze({
  MOTEUR: 'moteur',
  IMPORT: 'import',
  DECLARATION: 'déclaration'
});

// Un tour fait, ou fait en partie, compte comme fait (E01-REQ-16).
export function estFait(tour) {
  return tour.etat === ETAT.FAIT || tour.etat === ETAT.PARTIEL;
}

// Le membre qui doit le prochain tour : le plus petit compte ; à égalité, le
// premier dans l'ordre des membres qui suit le dernier à avoir eu le tour (le
// premier de l'ordre si personne ne l'a eu). `exclure` écarte un membre (ou une liste) pour ce
// tour seulement (celui qui vient de rater, celui dont la dette ne tombe pas encore). Aucun hasard.
export function choisirTitulaire(membres, comptes, dernier = null, exclure = null) {
  const ecartes = Array.isArray(exclure) ? exclure : [exclure];
  const candidats = membres.filter((membre) => !ecartes.includes(membre));
  const retenus = candidats.length ? candidats : membres;
  const plusPetit = Math.min(...retenus.map((membre) => comptes[membre] ?? 0));
  const rang = dernier === null ? -1 : membres.indexOf(dernier);
  const debut = rang === -1 ? 0 : (rang + 1) % membres.length;

  for (let pas = 0; pas < membres.length; pas += 1) {
    const membre = membres[(debut + pas) % membres.length];

    if (retenus.includes(membre) && (comptes[membre] ?? 0) === plusPetit) return membre;
  }

  return membres[0];
}
