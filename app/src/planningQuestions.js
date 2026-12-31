// Planning appris (E11 story 11.3) : l'agent demande parfois à chacun ses jours habituels d'indisponibilité, en privé,
// avec un texte fixe. Rien n'est noté sans un « oui » (planningOutils.js). Deux questions :
//  - après assez d'empêchements le même jour de la semaine (recherches de remplaçant demandées par la personne et
//    absences d'un seul jour), proposer de ne plus lui donner de tour ce jour-là ; un « non » n'est pas redemandé ;
//  - sinon, une seule fois, lui demander s'il y a des jours où elle n'est jamais là (pas à qui a déjà répondu à une
//    question ou noté un jour).
// Elle part aux heures des rappels : en semaine à partir de 18 h, le week-end à partir de 10 h.
// Au plus une question par personne et par intervalle (règle planning.question_intervalle) ; rien un jour de fête ou de
// silence, pendant une pause, pendant une absence, ni au delà de la cible de messages sur sept jours.
// Fonction « planning_questions » (avec « planning_appris ») ; éteinte, rien n'est écrit. Les seuils sont lus dans les
// règles (planning) ; sans eux, rien n'est demandé.

import { absencesPourCalcul, planningQuestionsActives } from './absencesFonction.js';
import { jourDeSilence } from './joursSilence.js';
import { compterBudget } from './noyau/budget.js';
import { pauseDe } from './noyau/demandes.js';
import { loadObligationConfig, reminderNotBefore } from './obligations.js';
import { nombreEnLettres } from './remplacementsTextes.js';
import { lireHabitudes, lireMembres } from './tours/donnees.js';
import { dernierInstantane } from './tours/instantane.js';
import { ajouterJours, jourSemaine } from './tours/jours.js';
import { FOYER } from './tours/lecture.js';
import { absentLe } from './tours/presences.js';
import { valeurAu } from './tours/valeurs.js';

export const KIND_PLANNING = 'planning_question';
export const OBLIGATION_PLANNING = 'planning';
export const PREFIXE_PLANNING = 'ob:planning:question:';

export const JOURS_DE_LA_SEMAINE = Object.freeze(['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche']);

export const jourDit = (rang) => JOURS_DE_LA_SEMAINE[rang - 1];
export const rangDuJour = (jour) => jourSemaine(jour) || 7;

const FIN_FENETRE = '21:00';
const ECART_AVANT_LA_FIN = 30;
const NON_PARTIE = Object.freeze(['skipped', 'expired', 'failed']);

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// Les seuils des règles à ce jour, ou null s'il en manque un.
export function parametresPlanning(regles, jour) {
  const valeurs = {
    intervalle: valeurAu(regles?.planning?.question_intervalle, jour),
    seuil: valeurAu(regles?.planning?.empechements_seuil, jour),
    fenetre: valeurAu(regles?.planning?.empechements_fenetre, jour)
  };

  return Object.values(valeurs).every((valeur) => Number.isInteger(valeur) && valeur > 0) ? valeurs : null;
}

function jourSansQuestion(db, regles, jour) {
  const fetes = valeurAu(regles?.fetes, jour);

  return (Array.isArray(fetes) && fetes.includes(jour)) || jourDeSilence(db, jour) === true;
}

// Les jours (dates distinctes) où la personne n'a pas pu, sur la fenêtre finissant ce jour.
function empechements(db, membreId, depuis, jusqua) {
  const jours = new Set();

  if (tableExiste(db, 'rp_demandes')) {
    for (const ligne of db.prepare(`
      SELECT t.jour FROM rp_demandes d JOIN tr_tours t ON t.id = d.tour_id
      WHERE d.foyer_id = ? AND d.demandeur_id = ? AND d.origine = 'membre' AND COALESCE(d.motif_fin, '') != 'demandeur'
        AND t.jour >= ? AND t.jour <= ?
    `).all(FOYER, membreId, depuis, jusqua)) jours.add(ligne.jour);
  }

  if (tableExiste(db, 'fo_absences') && tableExiste(db, 'fo_absences_suivi')) {
    for (const ligne of db.prepare(`
      SELECT a.debut AS jour FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
      WHERE a.foyer_id = ? AND a.member_id = ? AND s.annulee_le IS NULL AND a.debut = a.fin AND a.debut >= ? AND a.debut <= ?
    `).all(FOYER, membreId, depuis, jusqua)) jours.add(ligne.jour);
  }

  return [...jours];
}

// Ce qu'il y a à demander à ce membre aujourd'hui : { rang, fois } (un jour à proposer), { rang: null } (la question
// générale) ou null.
export function questionAPoser(db, { membre, membreId, jour, parametres }) {
  const habitudes = lireHabitudes(db).filter((habitude) => habitude.membre === membre);
  const enVigueur = habitudes.filter((habitude) => !habitude.jusqua || habitude.jusqua >= jour);
  const posees = db.prepare('SELECT jour_semaine AS rang, reponse, cle FROM fo_planning_questions WHERE member_id = ?')
    .all(membreId);
  const comptes = new Map();

  for (const date of empechements(db, membreId, ajouterJours(jour, 1 - parametres.fenetre), jour)) {
    comptes.set(rangDuJour(date), (comptes.get(rangDuJour(date)) ?? 0) + 1);
  }

  const proposable = [...comptes.entries()]
    .filter(([rang, fois]) => (
      fois >= parametres.seuil
      && !enVigueur.some((habitude) => habitude.jourSemaine === rang)
      && !posees.some((question) => question.rang === rang && question.reponse !== null)
    ))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];

  if (proposable) return { rang: proposable[0], fois: proposable[1] };

  // La question générale n'est posée qu'une fois, et jamais à qui a déjà répondu à une question.
  const dejaDemandee = posees.some((question) => (
    question.reponse !== null || (question.rang === null && livraisonPartie(db, question.cle))
  ));
  const aDejaDit = db.prepare('SELECT 1 FROM fo_habitudes WHERE member_id = ?').get(membreId) !== undefined;

  return dejaDemandee || aDejaDit ? null : { rang: null };
}

// Vrai si le message de cette question est parti, ou peut encore partir.
function livraisonPartie(db, cle) {
  if (!tableExiste(db, 'ob_delivery')) return true;

  const ligne = db.prepare('SELECT status FROM ob_delivery WHERE delivery_key = ?').get(cle);

  return ligne !== undefined && !NON_PARTIE.includes(ligne.status);
}

// La salutation (« Bonjour » et le prénom) est ajoutée à l'envoi (greeting.js).
export function texteQuestion({ rang, fois = 0 }) {
  if (rang === null) {
    return 'Y a-t-il des jours de la semaine où tu n\'es jamais là ? Dis-le-moi et je ne te donnerai pas de tour ces jours-là.';
  }

  return `Ces dernières semaines, tu n'as pas pu faire ton tour ${nombreEnLettres(fois)} ` +
    `${jourDit(rang)}s. Veux-tu que je ne te donne plus de tour le ${jourDit(rang)} ? Réponds-moi oui ou non.`;
}

function fenetreDEnvoi(configFile, jour) {
  try {
    const config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();

    return { debut: reminderNotBefore(config, jour), fin: config.send_windows.window?.end ?? FIN_FENETRE };
  } catch {
    return { debut: reminderNotBefore({ send_windows: {} }, jour), fin: FIN_FENETRE };
  }
}

const enMinutes = (heure) => Number(heure.slice(0, 2)) * 60 + Number(heure.slice(3, 5));

function aPuEtrePosee(db, membreId, depuis) {
  return db.prepare('SELECT cle FROM fo_planning_questions WHERE member_id = ? AND posee_le > ?')
    .all(membreId, depuis)
    // Une question effacée à la demande de la personne compte encore comme posée : on ne la redemande pas aussitôt.
    .some((question) => question.cle.startsWith('efface-') || livraisonPartie(db, question.cle));
}

function membreDisponible(db, { membre, membreId, jour }) {
  return pauseDe(db, membreId, jour) === null && !absentLe(absencesPourCalcul(db), membre, jour);
}

function sousLaCible(db, membreId, jour) {
  const budget = compterBudget(db, membreId, jour);

  return budget.compte < budget.cible;
}

// Passe de la minuterie. stamp : instant de Paris. Retourne { posees: [{ membre, rang }] }. Rejouer n'écrit rien de plus.
export function poserLesQuestions(db, { regles, stamp, obligationsFile = undefined }) {
  const resume = { posees: [] };
  const jour = stamp.slice(0, 10);
  const heure = stamp.slice(11, 16);

  if (!planningQuestionsActives(db) || !tableExiste(db, 'ob_delivery') || !tableExiste(db, 'fo_planning_questions')) {
    return resume;
  }

  const parametres = parametresPlanning(regles, jour);

  if (!parametres || jourSansQuestion(db, regles, jour)) return resume;

  const fenetre = fenetreDEnvoi(obligationsFile, jour);

  if (heure < fenetre.debut || enMinutes(heure) > enMinutes(fenetre.fin) - ECART_AVANT_LA_FIN) return resume;

  const { membres, ids } = lireMembresAvecIds(db);

  for (const membre of membres) {
    const membreId = ids[membre];

    if (aPuEtrePosee(db, membreId, ajouterJours(jour, -parametres.intervalle))) continue;
    if (!membreDisponible(db, { membre, membreId, jour }) || !sousLaCible(db, membreId, jour)) continue;

    const question = questionAPoser(db, { membre, membreId, jour, parametres });

    if (question && ecrire(db, { membreId, jour, heure, question })) {
      resume.posees.push({ membre, rang: question.rang });
    }
  }

  return resume;
}

function lireMembresAvecIds(db) {
  const { membres } = lireMembres(db);
  const ids = Object.fromEntries(membres.map((membre) => [
    membre, Number(db.prepare('SELECT id FROM members WHERE name = ?').get(membre).id)
  ]));

  return { membres, ids };
}

function ecrire(db, { membreId, jour, heure, question }) {
  const cle = `${PREFIXE_PLANNING}${jour}:m${membreId}`;
  const instant = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');

  try {
    const ajout = db.prepare(`
      INSERT OR IGNORE INTO fo_planning_questions (foyer_id, cle, member_id, jour_semaine, posee_le, cree_le)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(FOYER, cle, membreId, question.rang, jour, instant);

    if (ajout.changes !== 1) {
      db.exec('COMMIT');

      return false;
    }

    const envoi = db.prepare(`
      INSERT OR IGNORE INTO ob_delivery (
        delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
        preference_scope, priority, created_by, status, created_at, updated_at
      )
      VALUES (?, ?, ?, 'member', ?, ?, ?, ?, ?, NULL, 0, 'agent', 'planned', ?, ?)
    `).run(cle, OBLIGATION_PLANNING, KIND_PLANNING, membreId, jour, heure,
      `planning|${Number(ajout.lastInsertRowid)}`, texteQuestion(question), instant, instant);

    // La livraison refusée (contrainte de la table) : la question n'est pas gardée.
    if (envoi.changes !== 1) {
      db.exec('ROLLBACK');

      return false;
    }

    if (tableExiste(db, 'ob_delivery_log')) {
      db.prepare("INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, 'planned', 'planning', ?)")
        .run(cle, instant);
    }

    db.exec('COMMIT');

    return true;
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

// Revérification à l'envoi (transport) : null si la question peut partir, sinon le motif d'écart (mot-clé).
export function planningMessageProblem(db, row) {
  const id = Number(String(row.state_ref).split('|')[1]);
  const question = Number.isInteger(id) && tableExiste(db, 'fo_planning_questions')
    ? db.prepare('SELECT * FROM fo_planning_questions WHERE id = ?').get(id)
    : null;

  if (!question || question.cle !== row.delivery_key || Number(question.member_id) !== Number(row.member_id)) {
    return 'state_changed';
  }

  if (question.reponse !== null) return 'already_answered';

  const jour = row.delivery_day;
  const membre = db.prepare('SELECT name FROM members WHERE id = ?').get(row.member_id)?.name;

  if (!membre) return 'state_changed';
  if (jourSansQuestion(db, dernierInstantane(db)?.regles, jour)) return 'silence';
  if (!membreDisponible(db, { membre, membreId: Number(row.member_id), jour })) return 'absent';

  const rang = question.jour_semaine;

  if (rang !== null && lireHabitudes(db).some((habitude) => (
    habitude.membre === membre && habitude.jourSemaine === Number(rang) && (!habitude.jusqua || habitude.jusqua >= jour)
  ))) return 'state_changed';

  return sousLaCible(db, Number(row.member_id), jour) ? null : 'weekly_budget';
}

// La dernière question sans réponse de ce membre, déjà partie (ou dont on ne sait pas) et de moins d'un intervalle :
// { id, rang } ou null.
export function questionEnAttente(db, { membreId, jour }) {
  if (!tableExiste(db, 'fo_planning_questions')) return null;

  const parametres = parametresPlanning(dernierInstantane(db)?.regles, jour);

  if (!parametres) return null;

  const question = db.prepare(`
    SELECT id, jour_semaine AS rang, cle FROM fo_planning_questions
    WHERE member_id = ? AND reponse IS NULL AND COALESCE(jour_semaine, -1) != 0 AND posee_le > ?
    ORDER BY id DESC
  `).all(membreId, ajouterJours(jour, -parametres.intervalle)).find((ligne) => {
    if (!tableExiste(db, 'ob_delivery')) return true;

    return ['sent', 'ambiguous'].includes(db.prepare('SELECT status FROM ob_delivery WHERE delivery_key = ?').get(ligne.cle)?.status);
  });

  return question ? { id: Number(question.id), rang: question.rang === null ? null : Number(question.rang) } : null;
}

export function noterReponse(db, { id, reponse, jour }) {
  return db.prepare('UPDATE fo_planning_questions SET reponse = ?, repondu_le = ? WHERE id = ? AND reponse IS NULL')
    .run(reponse, jour, id).changes === 1;
}
