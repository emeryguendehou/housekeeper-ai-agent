// Filtre « mots ménagers » : même expression que classifier/bench (CHORE_RE), pour comparer
// « modèle seul » et « modèle + filtre » sur les messages étiquetés.

export const CHORE_RE = /poubelle|ordure|recycl|tri\b|volet|store|lave[- ]?vaisselle|vaisselle|linge|lessive|machine|s[eè]che[- ]?linge|drap|serviette|aspi|passer l.aspi|m[ée]nage|nettoy|salle de bain|toilette|wc|frigo|four|tour de|c.est (ton|mon|son) tour|planning|corv[ée]e/i;

export function hasChoreKeyword(text) {
  return typeof text === 'string' && CHORE_RE.test(text);
}
