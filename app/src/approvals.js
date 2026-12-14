// Primitives de vote communes aux accords entre colocataires (F7a, plan phase 6d
// section 3.1). Mêmes règles que le vote des règles du foyer de F6
// (app/src/decisions.js) : un avis est définitif, un refus clôt la demande, le
// dernier accord applique dans la même transaction, l'expiration est calculée
// à la lecture, une personne peut avoir plusieurs demandes en attente
// (several_pending).
//
// COPIE PROVISOIRE : F6 est en production, decisions.js n'est pas modifié. Le
// refactor F7-0 (decisions.js réimporte ces primitives) est laissé à plus tard
// pour ne pas toucher du code en service. Les tests de F7a et de F6 restent
// indépendants.
//
// Aucune fonction n'ouvre de transaction : elles s'exécutent dans celle
// d'executeWrite (householdTools.js). Les noms de table et de colonne sont des
// constantes du code, jamais des valeurs venues de Gemini.

const VOTE_TABLES = Object.freeze({
  hk_agreement_votes: 'agreement_id',
  hk_decision_votes: 'decision_id'
});

function column(table) {
  const name = VOTE_TABLES[table];

  if (!name) throw new Error('Table de votes inconnue.');

  return name;
}

export function parseIds(text) {
  try {
    const parsed = JSON.parse(text);

    return Array.isArray(parsed) ? parsed.filter(Number.isSafeInteger) : [];
  } catch {
    return [];
  }
}

// Avis déjà donnés : Map(membre -> 'accept' | 'refuse').
export function votesOf(db, table, id) {
  return new Map(
    db.prepare(`SELECT member_id, vote FROM ${table} WHERE ${column(table)} = ?`)
      .all(id)
      .map((vote) => [Number(vote.member_id), String(vote.vote)])
  );
}

// Membres requis dont l'accord manque encore.
export function missingApprovers(required, votes) {
  return required.filter((member) => votes.get(member) !== 'accept');
}

// Enregistre l'avis, définitif (clé primaire : une seule ligne par votant).
export function insertVote(db, table, { id, memberId, vote, source, ref, now }) {
  db.prepare(`
    INSERT INTO ${table} (${column(table)}, member_id, vote, source, source_ref, voted_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, memberId, vote, source, ref, now.toISOString());
}

// Une demande en attente est échue à son expiration, ou sans échéance valide.
export function isExpired(expiresAt, now) {
  const expires = expiresAt === null || expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  const current = now instanceof Date ? now.getTime() : Date.parse(now);

  return Number.isNaN(expires) || current >= expires;
}
