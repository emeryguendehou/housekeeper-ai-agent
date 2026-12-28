// E02 story 2.7 : les tours du quotidien ne harcèlent personne (fonction « aspirateur_jour_meme », ancien nom
// d'interrupteur messages.aspirateur_jour_meme, éteinte par défaut).
//
// Ce que ce fichier fait, fonction allumée seulement
//  - le tour d'aspirateur d'entretien donne trois messages au plus, le jour du tour seulement : le premier à l'heure
//    habituelle des rappels (18 h en semaine, 10 h le week-end, fixées par la configuration des rappels, préparé par le planificateur),
//    puis deux relances aux heures des règles (messages.aspirateur_relances_semaine, messages.aspirateur_relances_week_end).
//    Le message « final » du lendemain n'est plus envoyé (écarté par obligationOutbox.js, motif relances_du_jour) ;
//  - un passage partiel déclaré par la personne elle-même est rappelé trois fois au plus (messages.aspirateur_rappels_partiel),
//    aux mêmes heures, le jour de la déclaration puis le lendemain. Le tour reste compté.
// Rien d'autre ne change : le comptage des tours (E01), le tour raté (marge de la règle des tours), le rappel privé des
// textiles, le signalement des poubelles, le contrat de remplacement (E04).
//
// Les relances et les rappels de partiel sont des lignes de ob_delivery (clés ob:vacuum_regular:relance:... et
// ob:vacuum_regular:partiel:...), créées par le transport (created_by « agent »), sans doublon, jamais un jour de fête.
// Elles sont envoyées par obligationOutbox.js, qui les contrôle à l'envoi. Aucune table ni colonne nouvelle.
//
// Sans les règles : rien ne change. Fonction allumée mais règle absente ou illisible, la voie d'avant reste en place.
//
// Aucun accès réseau, aucune écriture hors de ob_delivery et de son journal.

import { absencesPourCalcul } from './absencesFonction.js';
import { interrupteurs } from './fonctions.js';
import { estSilencieux, lireSilence } from './joursSilence.js';
import { dayOfWeek, loadObligationConfig, reminderNotBefore, shiftDay } from './obligations.js';
import { regleMessage } from './reglesMessages.js';
import { basculeActive } from './tours/lecture.js';
import { absentLe } from './tours/presences.js';

export const FONCTION_ASPIRATEUR_JOUR_MEME = 'aspirateur_jour_meme';
export const INTERRUPTEUR_ASPIRATEUR_JOUR_MEME = 'messages.aspirateur_jour_meme';

export const OBLIGATION_ASPIRATEUR = 'vacuum_regular';
export const KIND_RELANCE = 'turn_relance';
export const KIND_PARTIEL = 'turn_partial';
export const KINDS_JOUR_MEME = Object.freeze([KIND_RELANCE, KIND_PARTIEL]);

// Motifs d'écart inscrits au journal des livraisons.
export const MOTIF_RELANCES_DU_JOUR = 'relances_du_jour';
export const MOTIF_PREMIER_ABSENT = 'premier_message_absent';
export const MOTIF_ABSENT = 'absent';
// Un message du même tour dont le créneau est déjà atteint passe avant : celui-ci est écarté (après une coupure).
export const MOTIF_CRENEAU_SUIVANT = 'creneau_suivant';
export const MOTIF_REGLE_ABSENTE = 'regle_absente';

export const REGLE_RELANCES_SEMAINE = 'aspirateur_relances_semaine';
export const REGLE_RELANCES_WEEK_END = 'aspirateur_relances_week_end';
export const REGLE_RAPPELS_PARTIEL = 'aspirateur_rappels_partiel';

// Nombre de rappels de partiel au plus, quoi que dise la règle (E02-REQ-16).
export const MAX_RAPPELS_PARTIEL = 3;

// Écart minimal entre la déclaration d'un passage partiel et le premier rappel : une heure. Un partiel déclaré à 19 h donne
// un premier rappel à 20 h 30, pas à 19 h 15.
export const ECART_MINIMAL_PARTIEL_MINUTES = 60;

// Textes envoyés, sans deux-points ni date (le prénom de tête est retiré à l'envoi, « Bonjour Prénom. » est ajouté).
export const RELANCE_DEUX_TEMPLATE = "{name}, l'aspirateur d'entretien est toujours à passer.";
export const RELANCE_TROIS_TEMPLATE = "{name}, dernier rappel pour l'aspirateur d'entretien.";
export const PARTIEL_TEMPLATE =
  "{name}, il reste une partie de l'aspirateur d'entretien à finir. Ton passage est déjà compté, pas besoin de me prévenir.";
export const PARTIEL_DERNIER_TEMPLATE =
  "{name}, dernier rappel pour la partie d'aspirateur qui reste. Ton passage est déjà compté.";

const HEURE = /^(?:1\d|20):[0-5]\d$/;
const HORODATAGE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const AVEC_DECALAGE = /(Z|[+-]\d{2}:\d{2})$/;
const FOYER = 1;

function remplir(modele, prenom) {
  return modele.replace('{name}', prenom);
}

export const texteRelance = (rang, prenom) => remplir(rang >= 3 ? RELANCE_TROIS_TEMPLATE : RELANCE_DEUX_TEMPLATE, prenom);
export const textePartiel = (dernier, prenom) => remplir(dernier ? PARTIEL_DERNIER_TEMPLATE : PARTIEL_TEMPLATE, prenom);

// ============================================================
// Fonction et règles
// ============================================================

// Vrai si la fonction est allumée en base. Fermé en cas de doute. Ne lève jamais.
export function aspirateurJourMemeAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_ASPIRATEUR_JOUR_MEME] === true;
  } catch {
    return false;
  }
}

function weekEnd(jour) {
  const jourDeSemaine = dayOfWeek(jour);

  return jourDeSemaine === 0 || jourDeSemaine === 6;
}

// Heures des relances du jour (1 ou 2 heures, croissantes, entre 10 h 00 et 20 h 59), ou null (règle absente ou
// illisible). Ne lève jamais.
export function heuresDeRelance(db, jour) {
  try {
    const valeur = regleMessage(db, weekEnd(jour) ? REGLE_RELANCES_WEEK_END : REGLE_RELANCES_SEMAINE, jour);

    if (!Array.isArray(valeur) || valeur.length < 1 || valeur.length > 2) return null;
    if (!valeur.every((heure) => typeof heure === 'string' && HEURE.test(heure))) return null;
    if (valeur.some((heure, rang) => rang > 0 && heure <= valeur[rang - 1])) return null;

    return [...valeur];
  } catch {
    return null;
  }
}

// Nombre de rappels après un passage partiel (de 1 à 3), ou null (règle absente ou illisible). Ne lève jamais.
export function rappelsDePartiel(db, jour) {
  try {
    const valeur = regleMessage(db, REGLE_RAPPELS_PARTIEL, jour);

    return Number.isInteger(valeur) && valeur >= 1 ? Math.min(valeur, MAX_RAPPELS_PARTIEL) : null;
  } catch {
    return null;
  }
}

// Fonction allumée ET règle des relances présente pour ce jour : le message du lendemain est remplacé par les relances.
export function relancesActives(db, jour) {
  return aspirateurJourMemeAllume(db) && heuresDeRelance(db, jour) !== null;
}

// Fonction allumée mais une règle manque pour les jours vus (aujourd'hui, un jour de semaine et un jour de week-end) :
// sert à l'avertissement de la page d'état. Retourne la liste des règles manquantes (vide : rien à dire).
export function reglesManquantes(db, jour) {
  const manquantes = [];
  const semaine = weekEnd(jour) ? shiftDay(jour, 2) : jour;
  const weekend = weekEnd(jour) ? jour : shiftDay(jour, 6 - dayOfWeek(jour));

  if (heuresDeRelance(db, semaine) === null) manquantes.push(REGLE_RELANCES_SEMAINE);
  if (heuresDeRelance(db, weekend) === null) manquantes.push(REGLE_RELANCES_WEEK_END);
  if (rappelsDePartiel(db, jour) === null) manquantes.push(REGLE_RAPPELS_PARTIEL);

  return manquantes;
}

// ============================================================
// Outils purs
// ============================================================

// Première heure (HH:MM) à laquelle un rappel de partiel peut partir, pour une déclaration à `heureDeclaration` ; null si
// l'heure atteint minuit (aucun créneau ce jour-là).
export function premiereHeurePartiel(heureDeclaration) {
  const [h, m] = String(heureDeclaration).split(':').map(Number);
  const minutes = h * 60 + m + ECART_MINIMAL_PARTIEL_MINUTES;

  if (!Number.isFinite(minutes) || minutes >= 24 * 60) return null;

  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// « final » ou « first » : étape lue dans l'empreinte d'état d'un rappel de l'aspirateur (titulaire|jour|étape|source).
export function etapeDe(stateRef) {
  return String(stateRef ?? '').split('|')[2] ?? null;
}

// { jour, heure } de Paris d'un instant (objet Date, texte ISO avec décalage, ou horodatage de Paris sans décalage).
export function parisDe(valeur) {
  if (typeof valeur === 'string' && HORODATAGE.test(valeur) && !AVEC_DECALAGE.test(valeur)) {
    return { jour: valeur.slice(0, 10), heure: valeur.slice(11, 16) };
  }

  const date = valeur instanceof Date ? valeur : new Date(valeur);

  if (Number.isNaN(date.getTime())) return null;

  if (typeof valeur === 'string' && HORODATAGE.test(valeur) && /[+-]01:00$|[+-]02:00$/.test(valeur)) {
    return { jour: valeur.slice(0, 10), heure: valeur.slice(11, 16) };
  }

  const parties = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value])
  );

  return { jour: `${parties.year}-${parties.month}-${parties.day}`, heure: `${parties.hour}:${parties.minute}` };
}

function tablePresente(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function transactionParDefaut(db, travail) {
  db.exec('BEGIN IMMEDIATE');

  try {
    const resultat = travail();

    db.exec('COMMIT');

    return resultat;
  } catch (erreur) {
    try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
    throw erreur;
  }
}

function insererLigne(db, { cle, kind, membreId, jour, heure, stateRef, body, instantIso, raison }) {
  const resultat = db.prepare(`
    INSERT OR IGNORE INTO ob_delivery (
      delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
      preference_scope, priority, created_by, status, created_at, updated_at
    )
    VALUES (?, ?, ?, 'member', ?, ?, ?, ?, ?, ?, 0, 'agent', 'planned', ?, ?)
  `).run(cle, OBLIGATION_ASPIRATEUR, kind, membreId, jour, heure, stateRef, body, OBLIGATION_ASPIRATEUR, instantIso, instantIso);

  if (resultat.changes !== 1) return false;

  db.prepare(`
    INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, 'planned', ?, ?)
  `).run(cle, raison, instantIso);

  return true;
}

function prenomActif(db, membreId) {
  return db.prepare('SELECT name FROM members WHERE id = ? AND active = 1').get(membreId)?.name ?? null;
}

// ============================================================
// Préparation des relances (le jour du tour, après le premier message)
// ============================================================

export const cleRelance = (jour, rang, membreId) => `ob:${OBLIGATION_ASPIRATEUR}:relance:${jour}:${rang}:m${membreId}`;
export const clePartiel = (jour, rang, membreId) => `ob:${OBLIGATION_ASPIRATEUR}:partiel:${jour}:${rang}:m${membreId}`;

// Crée les relances 2 et 3 du jour pour chaque premier message d'aspirateur parti (statut sent ou ambiguous). Une relance
// n'est créée que si son heure tombe strictement après l'envoi du premier message ET après l'heure d'aujourd'hui : un
// créneau passé n'est jamais rattrapé (pas deux messages d'un coup après une panne). Sans doublon : la clé de la
// relance est unique par jour, rang et personne, un redémarrage ne crée rien de plus.
// Retourne { creees: [clés] }. Ne lève jamais vers l'appelant qui l'entoure d'une protection ; les lignes sont écrites
// dans une seule transaction.
export function preparerRelances(db, now, { transaction = transactionParDefaut } = {}) {
  const resume = { creees: [] };

  if (!aspirateurJourMemeAllume(db) || !tablePresente(db, 'ob_delivery') || !tablePresente(db, 'ob_delivery_log')) return resume;

  const ici = parisDe(now);
  const heures = heuresDeRelance(db, ici.jour);

  if (!heures || estSilencieux(lireSilence(db, ici.jour), ici.jour)) return resume;

  const premiers = db.prepare(`
    SELECT member_id, state_ref, status, sent_at, reserved_at, updated_at FROM ob_delivery
    WHERE obligation = ? AND kind = 'turn_nudge' AND audience = 'member' AND member_id IS NOT NULL
      AND delivery_day = ? AND status IN ('sent', 'ambiguous')
    ORDER BY delivery_key
  `).all(OBLIGATION_ASPIRATEUR, ici.jour);
  const instantIso = now.toISOString();

  if (!premiers.length) return resume;

  transaction(db, () => {
    for (const premier of premiers) {
      if (etapeDe(premier.state_ref) !== 'first') continue;

      const depart = parisDe(premier.status === 'sent' ? premier.sent_at : (premier.reserved_at ?? premier.updated_at));
      const prenom = prenomActif(db, premier.member_id);

      if (!depart || depart.jour !== ici.jour || !prenom) continue;

      // Déjà déclaré (entier ou partiel) : plus de relance, le partiel a ses propres rappels.
      if (declarationDepuis(db, premier.member_id, ici.jour)) continue;

      heures.forEach((heure, rang) => {
        if (!(heure > depart.heure && heure > ici.heure)) return;

        const cle = cleRelance(ici.jour, rang + 2, premier.member_id);

        if (insererLigne(db, {
          cle, kind: KIND_RELANCE, membreId: premier.member_id, jour: ici.jour, heure, stateRef: premier.state_ref,
          body: texteRelance(rang + 2, prenom), instantIso, raison: 'relance'
        })) resume.creees.push(cle);
      });
    }
  });

  return resume;
}

// ============================================================
// Préparation des rappels de partiel (après la bascule des tours)
// ============================================================

// Créneaux de l'aspirateur d'un jour : le premier message (heure des rappels) puis les relances des règles.
// Sans règle des relances pour ce jour, seul le premier créneau existe.
function creneauxDuJour(db, config, jour) {
  return [reminderNotBefore(config, jour), ...(heuresDeRelance(db, jour) ?? [])];
}

// Passages partiels de l'aspirateur du quotidien déclarés par la personne elle-même (sans témoin), dont le tour est
// toujours « partiel » et dont la déclaration n'est pas annulée. Un passage partiel du grand ménage (tour d'entretien lié,
// clé terminée par « :aspirateur ») n'en est pas un : sa clé ne commence pas par « done:vacuum_regular: ».
function partielsDeclares(db, depuis) {
  return db.prepare(`
    SELECT e.id AS evenement_id, e.cle, e.le, e.acteur_id, t.id AS tour_id FROM tr_evenements e
    JOIN tr_tours t ON t.id = e.tour_id
    WHERE e.foyer_id = ? AND e.action = 'partiel' AND e.cle LIKE 'done:vacuum_regular:%' AND e.cle NOT LIKE '%:aspirateur'
      AND e.temoin_id IS NULL AND e.acteur_id IS NOT NULL
      AND t.genre = 'quotidien' AND t.tache = 'aspirateur' AND t.etat = 'partiel' AND t.lie_a_tour_id IS NULL
      AND substr(e.le, 1, 10) >= ?
      AND NOT EXISTS (SELECT 1 FROM tr_evenements a WHERE a.foyer_id = e.foyer_id AND a.cle = 'annule:' || e.cle)
    ORDER BY e.id
  `).all(FOYER, depuis);
}

// Crée les rappels de partiel (3 au plus par passage partiel) : les créneaux de l'aspirateur après l'heure de la
// déclaration, le jour de la déclaration puis le lendemain. Un jour de fête n'a aucun rappel. Un créneau déjà passé
// n'est jamais rattrapé. Sans doublon. Retourne { creees: [clés] }.
export function preparerPartiels(db, now, { configFile = undefined, transaction = transactionParDefaut } = {}) {
  const resume = { creees: [] };

  if (!aspirateurJourMemeAllume(db) || !tablePresente(db, 'ob_delivery') || !tablePresente(db, 'ob_delivery_log')) return resume;
  if (!tablePresente(db, 'tr_evenements') || !tablePresente(db, 'tr_tours') || !basculeActive(db)) return resume;

  const ici = parisDe(now);
  const nombre = rappelsDePartiel(db, ici.jour);

  if (nombre === null) return resume;

  const declares = partielsDeclares(db, shiftDay(ici.jour, -1));

  if (!declares.length) return resume;

  const config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();
  const instantIso = now.toISOString();

  transaction(db, () => {
    for (const partiel of declares) {
      const declaration = parisDe(partiel.le);
      const prenom = prenomActif(db, partiel.acteur_id);

      if (!declaration || !prenom) continue;

      // Créneaux au moins une heure après la déclaration, du jour de la déclaration puis du lendemain, dans l'ordre.
      const creneaux = [];
      const premiere = premiereHeurePartiel(declaration.heure);

      for (const jour of [declaration.jour, shiftDay(declaration.jour, 1)]) {
        if (estSilencieux(lireSilence(db, jour), jour)) continue;

        for (const heure of creneauxDuJour(db, config, jour)) {
          if (jour === declaration.jour && (premiere === null || heure < premiere)) continue;

          creneaux.push({ jour, heure });
        }
      }

      // Le dernier créneau retenu porte le texte « dernier rappel », même quand un jour de fête en a retiré.
      const retenus = creneaux.slice(0, nombre);

      retenus.forEach(({ jour, heure }, rang) => {
        // Aujourd'hui seulement ce qui reste à venir ; un jour passé n'est jamais créé.
        if (jour < ici.jour || (jour === ici.jour && heure <= ici.heure)) return;

        const cle = clePartiel(declaration.jour, rang + 1, partiel.acteur_id);

        if (insererLigne(db, {
          cle, kind: KIND_PARTIEL, membreId: partiel.acteur_id, jour, heure,
          stateRef: `partiel|${partiel.tour_id}|${partiel.cle}`, body: textePartiel(rang === retenus.length - 1, prenom),
          instantIso, raison: 'partiel'
        })) resume.creees.push(cle);
      });
    }
  });

  return resume;
}

// ============================================================
// Contrôles à l'envoi (sous le verrou du transport)
// ============================================================

// Le passage de la personne (entier ou partiel) déclaré par elle ce jour-là ou après, non annulé (après la bascule des
// tours). Sert à ne plus relancer quelqu'un qui a déjà déclaré. Ne lève jamais.
export function declarationDepuis(db, membreId, jour) {
  try {
    if (!tablePresente(db, 'tr_evenements') || !tablePresente(db, 'tr_tours')) return false;

    return db.prepare(`
      SELECT 1 FROM tr_evenements e JOIN tr_tours t ON t.id = e.tour_id
      WHERE e.foyer_id = ? AND e.action IN ('fait', 'partiel') AND e.acteur_id = ?
        AND e.cle LIKE 'done:vacuum_regular:%' AND e.cle NOT LIKE '%:aspirateur'
        AND t.tache = 'aspirateur' AND t.genre = 'quotidien'
        AND substr(e.le, 1, 10) >= ?
        AND NOT EXISTS (SELECT 1 FROM tr_evenements a WHERE a.foyer_id = e.foyer_id AND a.cle = 'annule:' || e.cle)
      LIMIT 1
    `).get(FOYER, membreId, jour) !== undefined;
  } catch {
    return false;
  }
}

// Une relance ne part que si le premier message du jour est parti (sent ou ambigu) et que l'empreinte d'état est celle
// de ce message. Motif d'écart ou null. Le titulaire, l'état recalculé et l'absence sont contrôlés par obligationOutbox.js.
export function relanceProblem(db, row) {
  const premier = db.prepare(`
    SELECT state_ref FROM ob_delivery
    WHERE obligation = ? AND kind = 'turn_nudge' AND member_id = ? AND delivery_day = ?
      AND status IN ('sent', 'ambiguous')
    LIMIT 1
  `).get(OBLIGATION_ASPIRATEUR, row.member_id, row.delivery_day);

  if (!premier) return MOTIF_PREMIER_ABSENT;
  if (premier.state_ref !== row.state_ref) return 'state_changed';

  // Le passage de la personne (entier ou partiel) déclaré depuis le premier message, non annulé : plus de relance
  // (un passage partiel a ses propres rappels, voir preparerPartiels).
  if (declarationDepuis(db, row.member_id, row.delivery_day)) return 'state_changed';

  return null;
}

// Après une coupure, des messages du même tour peuvent être dus ensemble : une relance (ou un rappel de partiel) dont un
// message suivant du même tour a déjà son heure atteinte est écartée, pour ne pas envoyer deux messages à dix minutes
// d'écart. now : instant courant. Ne lève jamais.
export function creneauSuivantAtteint(db, row, now) {
  try {
    if (row.kind !== KIND_RELANCE && row.kind !== KIND_PARTIEL) return false;

    const ici = parisDe(now);

    if (!ici) return false;

    return db.prepare(`
      SELECT delivery_day, not_before FROM ob_delivery
      WHERE kind = ? AND obligation = ? AND member_id = ? AND state_ref = ? AND delivery_key != ?
        AND status IN ('planned', 'reserved', 'sent', 'ambiguous')
    `).all(row.kind, row.obligation, row.member_id, row.state_ref, row.delivery_key).some((autre) => {
      const apres = autre.delivery_day > row.delivery_day ||
        (autre.delivery_day === row.delivery_day && autre.not_before > row.not_before);
      const atteint = autre.delivery_day < ici.jour || (autre.delivery_day === ici.jour && autre.not_before <= ici.heure);

      return apres && atteint;
    });
  } catch {
    return false;
  }
}

// Le tour dont ce message « final » est l'étape a-t-il eu au moins une relance (quel que soit son sort) ? La relance reprend
// l'empreinte du premier message du tour, l'étape « first » à la place de « final ». Ne lève jamais.
export function relanceDuTourExiste(db, row) {
  try {
    const morceaux = String(row.state_ref ?? '').split('|');

    if (morceaux.length < 4 || morceaux[2] !== 'final') return false;

    morceaux[2] = 'first';

    return db.prepare(`
      SELECT 1 FROM ob_delivery WHERE obligation = ? AND kind = 'turn_relance' AND member_id = ? AND state_ref = ? LIMIT 1
    `).get(OBLIGATION_ASPIRATEUR, row.member_id, morceaux.join('|')) !== undefined;
  } catch {
    return false;
  }
}

// « partiel|<tour>|<clé de l'événement> » : { tourId, cle } ou null.
export function lirePartielRef(stateRef) {
  const morceaux = String(stateRef ?? '').split('|');

  if (morceaux.length < 3 || morceaux[0] !== 'partiel' || !/^\d+$/.test(morceaux[1])) return null;

  return { tourId: Number(morceaux[1]), cle: morceaux.slice(2).join('|') };
}

// Un rappel de partiel ne part que si le tour est toujours « partiel », l'événement existe, vient de la personne elle-même
// (sans témoin) et n'est pas annulé, et si la personne n'est pas absente ce jour. Motif d'écart ou null.
export function partielProblem(db, row) {
  const ref = lirePartielRef(row.state_ref);

  if (!ref || !tablePresente(db, 'tr_evenements') || !tablePresente(db, 'tr_tours')) return 'state_changed';

  const ligne = db.prepare(`
    SELECT e.acteur_id, e.temoin_id, e.tour_id, t.etat, t.tache FROM tr_evenements e
    JOIN tr_tours t ON t.id = e.tour_id
    WHERE e.foyer_id = ? AND e.cle = ? AND e.action = 'partiel'
  `).get(FOYER, ref.cle);

  if (!ligne || Number(ligne.tour_id) !== ref.tourId || ligne.tache !== 'aspirateur' || ligne.etat !== 'partiel') return 'state_changed';
  if (ligne.temoin_id !== null || Number(ligne.acteur_id) !== Number(row.member_id)) return 'state_changed';

  if (db.prepare('SELECT 1 FROM tr_evenements WHERE foyer_id = ? AND cle = ?').get(FOYER, `annule:${ref.cle}`)) return 'state_changed';

  return null;
}

// La personne est-elle absente ce jour-là (absences déclarées, bascule active et fonction absences allumée) ?
export function membreAbsent(db, prenom, jour) {
  return absentLe(absencesPourCalcul(db), prenom, jour);
}
