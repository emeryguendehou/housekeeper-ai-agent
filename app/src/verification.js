// E10 story 10.1 (fonction verification, ancien nom done.check, éteinte par défaut) : après une déclaration privée d'une
// tâche du grand ménage, le code pose parfois une question sur un point du cahier, avec deux boutons « Oui » et
// « J'ai oublié ». Le modèle ne choisit rien et garde sa consigne de ne rien demander.
//
// Limites : 3 questions par personne et par cycle, une par tâche, une seule par déclaration ; jamais pour les tâches
// quotidiennes, un passage partiel, un témoin, le groupe ou un jour de silence. « J'ai oublié » donne un rappel doux :
// la tâche reste faite. Table vf_questions (schema/verification.sql).

import { VERIF_PREFIX } from './doneButtons.js';
import { loadHandbook } from './handbook.js';
import { jourDeSilence } from './joursSilence.js';
import { interrupteurs } from './fonctions.js';
import { localDueDay, parisDay } from './productionOutboxSender.js';

export const INTERRUPTEUR_VERIFICATION = 'done.check';
export const MAX_QUESTIONS_PAR_CYCLE = 3;
// Au-delà, une question sans réponse ne retient plus une annulation (la fenêtre d'annulation est plus courte).
export const QUESTION_OUVERTE_MS = 48 * 60 * 60 * 1000;

export const BOUTON_OUI = 'Oui';
export const BOUTON_OUBLI = 'J\'ai oublié';
export const TEXTE_OUI = 'Merci, c\'est noté.';
export const TEXTE_PERIMEE = 'Cette question n\'est plus valable.';
export const REFUS_ANNULATION =
  'Ta tâche reste notée comme faite. Si tu veux vraiment l\'annuler, demande-le moi clairement.';

// Points demandés, par tâche (décision du propriétaire : plinthes et dessous des meubles). Chaque point renvoie à la
// question du cahier et dit quoi faire si la réponse est « J'ai oublié ».
export const POINTS = Object.freeze({
  bathroom: [{ id: 'sdb-plinthes', rappel: 'aux plinthes de la salle de bain' }],
  toilets: [{ id: 'wc-plinthes', rappel: 'aux plinthes des toilettes' }],
  kitchen: [
    { id: 'cui-dessous-meubles-hauts', rappel: 'au dessous des meubles hauts de la cuisine' },
    { id: 'cui-plinthes', rappel: 'aux plinthes de la cuisine' }
  ],
  common: [{ id: 'sal-plinthes', rappel: 'aux plinthes du salon, de l\'entrée et des couloirs' }],
  vacuum_deep: [
    { id: 'asp-plinthes', rappel: 'à passer l\'aspirateur le long des plinthes' },
    { id: 'asp-sous-meubles', rappel: 'à passer l\'aspirateur sous les meubles' }
  ],
  mop: [
    { id: 'mop-plinthes', rappel: 'à laver le sol le long des plinthes' },
    { id: 'mop-sous-meubles', rappel: 'à passer la serpillière sous les meubles' }
  ]
});

const COUVERTURE = /^cleaning:(.+):g\d+$/;
const APPUI = /^(\d+):(oui|oubli)$/;
const ANNULATION = /\b(annul|retir|effac|enl[eè]v|d[ée]coch)/i;

export function verificationAllumee(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_VERIFICATION] === true;
  } catch {
    return false;
  }
}

function tableQuestions(db) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vf_questions'").get() !== undefined;
}

export function demandeAnnulation(texte) {
  return ANNULATION.test(String(texte ?? ''));
}

// Vrai si la question est vraiment partie : son message est noté, ou la file des sorties l'a envoyée à la reconnexion.
function questionPartie(db, question) {
  if (question.message_id) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wa_sortie'").get()) return false;

  return db.prepare("SELECT 1 FROM wa_sortie WHERE cle = ? AND etat = 'envoyé'").get(`verif:${question.id}`) !== undefined;
}

// Vrai si une question partie à ce membre attend encore sa réponse ; tache : seulement celle de cette tâche.
// Fonction éteinte : faux.
export function questionOuverte(db, memberId, now = new Date(), tache = null) {
  if (!Number.isSafeInteger(memberId) || !verificationAllumee(db) || !tableQuestions(db)) return false;

  return db.prepare(`
    SELECT id, tache, message_id FROM vf_questions WHERE member_id = ? AND etat = 'posée' AND posee_le >= ?
  `).all(memberId, new Date(now.getTime() - QUESTION_OUVERTE_MS).toISOString())
    .some((question) => (tache === null || question.tache === tache) && questionPartie(db, question));
}

function texteDuCahier(handbook, tache, id) {
  const texte = handbook.tasks?.[tache]?.verification_questions?.find((q) => q.id === id)?.text;

  // Les textes de l'agent n'ont pas de deux-points : une question qui en contient n'est pas posée.
  return typeof texte === 'string' && texte.trim() && !texte.includes(':') ? texte.trim() : null;
}

// Inscrit au plus une question pour les déclarations couvertes (covers « cleaning:<tâche>:g<n> ») et la rend :
// { id, texte, boutons }, ou null quand aucune question n'est à poser. La même déclaration rejouée ne donne rien.
export function preparerQuestion(db, { memberId, memberName, covers, now = new Date(), handbook = null }) {
  if (!Number.isSafeInteger(memberId) || !memberName || !Array.isArray(covers) || !covers.length) return null;
  if (!verificationAllumee(db) || !tableQuestions(db)) return null;
  if (jourDeSilence(db, parisDay(now))) return null;

  const livre = handbook ?? loadHandbook();

  for (const cover of covers) {
    const tacheId = COUVERTURE.exec(String(cover))?.[1];

    if (!tacheId) continue;

    const tache = db.prepare('SELECT task_code, due_at, assigned_to FROM tm_tasks WHERE id = ?').get(tacheId);
    const points = POINTS[tache?.task_code];

    if (!points || tache.assigned_to !== memberName) continue;

    const cycle = localDueDay(tache.due_at);
    const posees = db.prepare('SELECT COUNT(*) AS n FROM vf_questions WHERE member_id = ? AND cycle = ?')
      .get(memberId, cycle).n;

    if (posees >= MAX_QUESTIONS_PAR_CYCLE) continue;

    // Le point demandé tourne d'une fois à l'autre et d'une personne à l'autre, sans hasard.
    const deja = db.prepare('SELECT COUNT(*) AS n FROM vf_questions WHERE member_id = ? AND tache = ?')
      .get(memberId, tache.task_code).n;
    const point = points[(memberId + deja) % points.length];
    const texte = texteDuCahier(livre, tache.task_code, point.id);

    if (!texte) continue;

    const ecrit = db.prepare(`
      INSERT OR IGNORE INTO vf_questions (cle, member_id, cycle, tache, tache_id, question_id, etat, posee_le)
      VALUES (?, ?, ?, ?, ?, ?, 'posée', ?)
    `).run(
      `verif:${memberId}:${cycle}:${tache.task_code}`, memberId, cycle, tache.task_code,
      Number.isSafeInteger(Number(tacheId)) ? Number(tacheId) : null, point.id, now.toISOString()
    );

    if (ecrit.changes !== 1) continue;

    const id = Number(ecrit.lastInsertRowid);

    return {
      id,
      cle: `verif:${id}`,
      texte,
      boutons: [
        { id: `${VERIF_PREFIX}${id}:oui`, label: BOUTON_OUI },
        { id: `${VERIF_PREFIX}${id}:oubli`, label: BOUTON_OUBLI }
      ]
    };
  }

  return null;
}

export function noterMessage(db, id, messageId) {
  if (messageId) db.prepare('UPDATE vf_questions SET message_id = ? WHERE id = ?').run(messageId, id);
}

// Appui sur « Oui » ou « J'ai oublié ». Rend { reponse, texte }, texte null quand il n'y a rien à redire (déjà
// répondu), ou null si l'identifiant n'est pas une réponse de vérification.
export function repondreQuestion(db, { memberId, boutonId, now = new Date() }) {
  if (typeof boutonId !== 'string' || !boutonId.startsWith(VERIF_PREFIX)) return null;

  const appui = APPUI.exec(boutonId.slice(VERIF_PREFIX.length));
  const ligne = appui && tableQuestions(db)
    ? db.prepare('SELECT id, member_id, etat, tache, question_id FROM vf_questions WHERE id = ?').get(Number(appui[1]))
    : null;

  if (!ligne || ligne.member_id !== memberId) return { reponse: null, texte: TEXTE_PERIMEE };
  if (ligne.etat !== 'posée') return { reponse: null, texte: null };

  const reponse = appui[2] === 'oui' ? 'oui' : 'oublié';

  db.prepare("UPDATE vf_questions SET etat = 'répondue', reponse = ?, repondue_le = ? WHERE id = ? AND etat = 'posée'")
    .run(reponse, now.toISOString(), ligne.id);

  if (reponse === 'oui') return { reponse, texte: TEXTE_OUI };

  const rappel = POINTS[ligne.tache]?.find((p) => p.id === ligne.question_id)?.rappel;

  return {
    reponse,
    texte: `Pas de souci, ça arrive. ${rappel ? `Quand tu as un moment, pense ${rappel}. ` : ''}` +
      'La tâche reste notée comme faite.'
  };
}
