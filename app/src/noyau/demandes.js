// Demandes et pause : ce qu'un membre demande à l'agent est
// gardé comme un objet (table ag_demandes, schema/agent.sql), et non plus dans le texte de la conversation.
//
// Tout est derrière la fonction « demandes », éteinte par défaut : éteinte (ou table absente), aucune pause ne
// s'applique, aucun outil n'est proposé, aucun message de ce fichier ne part. La préférence de rappels
// (reminderPolicy.js) n'est pas touchée et s'applique toujours.
//
// Pause : elle coupe tous les messages privés spontanés de la personne jusqu'à la date dite,
// comprise, sauf les échanges, les accords et les remplacements. Les réponses à ses messages ne passent pas par les
// transports : elles partent toujours. Un message retenu est écarté (statut skipped, motif « pause »), jamais marqué
// sent : le moteur des tours ne croit donc pas que la personne a été prévenue. Le moteur marque quand même
// raté un tour non fait à son échéance, rappelé ou non : la réponse à la pause le dit.
//
// Rappel demandé et message au groupe : une ligne ob_delivery (obligation « agent », type « agent_message ») envoyée
// par le transport des obligations, avec ses garanties (réservation avant l'envoi, jamais de renvoi).
//
// Message au groupe : écrit par le code à partir de champs (tâche, membre, statut, jour), jamais de texte libre, pour
// qu'aucune raison privée n'y passe. L'heure annoncée est l'heure réelle (10 h à 21 h, dix minutes entre deux messages
// au groupe). Pas parti le jour prévu, il est reporté une fois au jour suivant, jamais un jour de fête.
//
// Les fonctions qui écrivent sont atomiques et se placent aussi dans une transaction déjà ouverte (executeWrite de
// householdTools.js). Aucune ligne n'est supprimée. Aucun envoi ici.

import { createHash } from 'node:crypto';

import { parisDe } from '../aspirateurJourMeme.js';
import { SUBJECT_LABELS } from '../declarationState.js';
import { estAllumee, interrupteurs, tableFonctions } from '../fonctions.js';
import { jourDeSilence } from '../joursSilence.js';
import { introRequired } from '../memberIntro.js';
import { nomAdministratrice } from '../foyer.js';
import { longDay } from '../obligationTexts.js';
import { ECART_MINUTES, MOTIFS, problemeGroupe, problemeTexte } from './gardeFous.js';
import { fenetreDuJour } from '../reglesFoyer.js';

export const FONCTION_DEMANDES = 'demandes';
export const MOTIF_PAUSE = 'pause';
export const MOTIF_DEMANDE_CLOSE = 'demande_close';
export const KIND_MESSAGE_AGENT = 'agent_message';
export const OBLIGATION_AGENT = 'agent';
// Types qui partent malgré une pause : accords et échanges, remplacements. La présentation aussi : elle ne part qu'une
// fois et aucun autre message ne peut partir sans elle.
export const KINDS_MALGRE_PAUSE = Object.freeze([
  'agreement_request', 'agreement_result',
  'replacement_request', 'replacement_group', 'replacement_result', 'replacement_closed',
  'introduction'
]);

const MAITRE_ENVOIS = 'obligations.prepare';
const STATUTS_JOIGNABLES = Object.freeze(['configured', 'verified']);
const JOUR = /^\d{4}-\d{2}-\d{2}$/;
const HEURE = /^([01]\d|2[0-3]):[0-5]\d$/;
// Ce qu'un message au groupe peut dire d'une tâche.
export const STATUTS_GROUPE = Object.freeze(['fait', 'ne_peut_pas']);
const MOTIF_REPORT = 'reporte';

function tablePresente(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

// Fermé en cas de doute. Sans la table sw_fonctions, la fonction est éteinte (contrairement au repli des anciennes
// fonctions) : elle n'existait pas avant.
export function demandesAllumees(db) {
  try {
    return tableFonctions(db) && tablePresente(db, 'ag_demandes') && estAllumee(db, FONCTION_DEMANDES);
  } catch {
    return false;
  }
}

function atomique(db, travail) {
  db.exec('SAVEPOINT ag_demandes');

  try {
    const resultat = travail();

    db.exec('RELEASE ag_demandes');

    return resultat;
  } catch (erreur) {
    db.exec('ROLLBACK TO ag_demandes');
    db.exec('RELEASE ag_demandes');
    throw erreur;
  }
}

function refus(code, message) {
  return { saved: false, refusal: code, error: message };
}

const INDISPONIBLE = () => refus('indisponible', 'Cette demande n’est pas disponible pour le moment.');

function jourValide(valeur) {
  if (typeof valeur !== 'string' || !JOUR.test(valeur)) return false;

  const date = new Date(`${valeur}T12:00:00Z`);

  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === valeur;
}

function jourSuivant(jour) {
  const date = new Date(`${jour}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() + 1);

  return date.toISOString().slice(0, 10);
}

const heureEnLettres = (heure) => `${Number(heure.slice(0, 2))} h${heure.slice(3) === '00' ? '' : ` ${heure.slice(3)}`}`;

function membreActif(db, memberId) {
  if (!Number.isSafeInteger(memberId)) return null;

  return db.prepare('SELECT id, name FROM members WHERE id = ? AND active = 1').get(memberId) ?? null;
}

// Mêmes conditions que le transport : sans elles, on ne promet pas un rappel qui ne partirait pas.
function membreJoignable(db, memberId) {
  if (!tablePresente(db, 'hk_member_identity')) return false;

  const membre = db.prepare(`
    SELECT m.name, m.active, i.status, i.private_delivery_enabled, i.intro_sent_at
    FROM members AS m JOIN hk_member_identity AS i ON i.member_id = m.id WHERE m.id = ?
  `).get(memberId);

  return Boolean(
    membre && membre.active === 1 && STATUTS_JOIGNABLES.includes(membre.status) &&
    membre.private_delivery_enabled === 1 && !introRequired(membre, { administratrice: nomAdministratrice(db) })
  );
}

function envoisDisponibles(db) {
  return tablePresente(db, 'ob_delivery') && tablePresente(db, 'ob_delivery_log') &&
    interrupteurs(db)[MAITRE_ENVOIS] === true;
}

const parCle = (db, cle) => db.prepare('SELECT * FROM ag_demandes WHERE cle = ?').get(cle);
const parId = (db, id) => db.prepare('SELECT * FROM ag_demandes WHERE id = ?').get(id);
const cleValide = (cle) => typeof cle === 'string' && cle.trim().length > 0;

function inserer(db, { cle, type, memberId, le = null, heure = null, jusqua = null, texte = null, stamp }) {
  const ajout = db.prepare(`
    INSERT INTO ag_demandes (cle, type, member_id, le, heure, jusqua, texte, cree_le) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(cle, type, memberId, le, heure, jusqua, texte, stamp);

  return parId(db, Number(ajout.lastInsertRowid));
}

function fermer(db, id, etat, motif, stamp) {
  db.prepare("UPDATE ag_demandes SET etat = ?, motif_fin = ?, clos_le = ? WHERE id = ? AND etat = 'ouverte'")
    .run(etat, motif, stamp, id);
}

function journalEnvoi(db, cle, evenement, raison, stamp) {
  db.prepare('INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, ?, ?, ?)')
    .run(cle, evenement, raison, stamp);
}

export function cleDeLivraison(demande) {
  return demande.type === 'groupe' ? `ob:agent:groupe:${demande.id}` : `ob:agent:rappel:${demande.id}:m${demande.member_id}`;
}

function ecrireLivraison(db, demande, audience, stamp) {
  const cle = cleDeLivraison(demande);

  db.prepare(`
    INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref,
      body, preference_scope, priority, created_by, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'agent', 'planned', ?, ?)
  `).run(cle, OBLIGATION_AGENT, KIND_MESSAGE_AGENT, audience, audience === 'group' ? null : demande.member_id,
    demande.le, demande.heure, `demande|${demande.id}`, demande.texte, OBLIGATION_AGENT, stamp, stamp);
  journalEnvoi(db, cle, 'planned', demande.type === 'groupe' ? 'message_au_groupe' : 'rappel_demande', stamp);
}

// ============================================================
// PAUSE
// ============================================================

// La pause en cours ce jour-là, ou null. Fonction éteinte : toujours null.
export function pauseDe(db, memberId, jour) {
  if (!demandesAllumees(db)) return null;

  return db.prepare(`
    SELECT id, le, jusqua FROM ag_demandes
    WHERE type = 'pause' AND etat = 'ouverte' AND member_id = ? AND le <= ? AND jusqua >= ?
    ORDER BY id DESC LIMIT 1
  `).get(memberId, jour, jour) ?? null;
}

// Pour les transports : ce message (audience membre) est-il retenu par une pause ?
export function retenuParPause(db, row, jour) {
  return row.audience === 'member' && !KINDS_MALGRE_PAUSE.includes(row.kind) &&
    pauseDe(db, row.member_id, jour) !== null;
}

function toursPendant(db, memberId, depuis, jusqua) {
  if (!tablePresente(db, 'tr_tours')) return [];

  return db.prepare(`
    SELECT tache, jour FROM tr_tours
    WHERE titulaire_id = ? AND etat IN ('prévu', 'rappelé') AND jour >= ? AND jour <= ?
    ORDER BY jour, tache
  `).all(memberId, depuis, jusqua).map((tour) => ({ tache: tour.tache, jour: longDay(tour.jour) }));
}

function resultatPause(db, demande, jour, doublon) {
  const fin = longDay(demande.jusqua);
  const rappels = db.prepare(`
    SELECT id, le, texte FROM ag_demandes
    WHERE type = 'rappel' AND etat = 'ouverte' AND member_id = ? AND le >= ? AND le <= ? ORDER BY le, id
  `).all(demande.member_id, jour, demande.jusqua);

  return {
    saved: true,
    doublon,
    demande_id: Number(demande.id),
    jusqua: demande.jusqua,
    jusqua_en_lettres: fin,
    avertissement:
      `Aucun rappel ne partira jusqu’au ${fin} inclus, y compris pour les tours et la répartition du grand ménage. ` +
      'Les tours restent les siens et un tour non fait compte comme manqué. ' +
      'Les réponses, les échanges, les accords et les remplacements passent toujours.',
    tours_pendant_la_pause: toursPendant(db, demande.member_id, jour, demande.jusqua),
    rappels_demandes_retenus: rappels.map((r) => ({ demande_id: Number(r.id), jour: longDay(r.le), texte: r.texte }))
  };
}

export function mettreEnPause(db, { memberId, jusqua, cle, now = new Date() }) {
  if (!demandesAllumees(db)) return INDISPONIBLE();
  if (!membreActif(db, memberId)) return refus('membre_inconnu', 'Demande réservée aux membres du foyer.');
  if (!cleValide(cle)) return refus('cle_manquante', 'Demande sans référence, rien n’est noté.');
  if (!jourValide(jusqua)) return refus('date_invalide', 'La date de fin de la pause est invalide.');

  const jour = parisDe(now).jour;

  if (jusqua < jour) return refus('date_passee', 'La date de fin de la pause est passée.');

  const stamp = now.toISOString();

  return atomique(db, () => {
    const deja = parCle(db, cle);

    if (deja) {
      return deja.type === 'pause' && deja.member_id === memberId && deja.jusqua === jusqua && deja.etat === 'ouverte'
        ? resultatPause(db, deja, jour, true)
        : refus('cle_reutilisee', 'Cette demande a déjà été traitée autrement.');
    }

    const enCours = db.prepare(`
      SELECT * FROM ag_demandes WHERE type = 'pause' AND etat = 'ouverte' AND member_id = ? AND jusqua >= ?
      ORDER BY id DESC
    `).all(memberId, jour);

    if (enCours.length === 1 && enCours[0].jusqua === jusqua) return resultatPause(db, enCours[0], jour, true);

    for (const ancienne of enCours) fermer(db, ancienne.id, 'annulée', 'remplacee', stamp);

    return resultatPause(db, inserer(db, { cle, type: 'pause', memberId, le: jour, jusqua, stamp }), jour, false);
  });
}

// ============================================================
// RAPPEL DEMANDÉ
// ============================================================

function texteRefuse(texte) {
  const motif = problemeTexte(texte);

  if (motif === null) return null;

  return refus(motif, motif === MOTIFS.DEUX_POINTS
    ? 'Le texte ne doit contenir aucun deux-points, les heures s’écrivent comme 18 h.'
    : 'Texte refusé (vide, trop long ou demandant d’ignorer un message).');
}

function resultatRappel(demande, doublon) {
  return {
    saved: true,
    doublon,
    demande_id: Number(demande.id),
    jour: demande.le,
    jour_en_lettres: longDay(demande.le),
    heure: heureEnLettres(demande.heure),
    texte: demande.texte
  };
}

export function programmerRappel(db, { memberId, le, heure = null, texte, cle, now = new Date() }) {
  if (!demandesAllumees(db)) return INDISPONIBLE();
  if (!membreActif(db, memberId)) return refus('membre_inconnu', 'Demande réservée aux membres du foyer.');
  if (!cleValide(cle)) return refus('cle_manquante', 'Demande sans référence, rien n’est noté.');

  if (!envoisDisponibles(db) || !membreJoignable(db, memberId)) {
    return refus('envoi_indisponible', 'Je ne peux pas envoyer de rappel privé à cette personne pour le moment.');
  }

  if (!jourValide(le)) return refus('date_invalide', 'La date du rappel est invalide.');

  const maintenant = parisDe(now);

  if (le < maintenant.jour) return refus('date_passee', 'La date du rappel est passée.');

  const fenetre = fenetreDuJour(le, db);

  if (heure !== null && (!HEURE.test(heure) || heure < fenetre.debut || heure >= fenetre.fin)) {
    return refus('heure_invalide',
      `Les rappels partent entre ${heureEnLettres(fenetre.debut)} et ${heureEnLettres(fenetre.fin)}.`);
  }

  const choisie = heure ?? fenetre.debut;

  if (le === maintenant.jour && choisie <= maintenant.heure) {
    return refus('heure_passee', 'Cette heure est passée aujourd’hui, il faut une heure plus tard ou un autre jour.');
  }

  if (jourDeSilence(db, le)) return refus('jour_de_fete', 'Aucun message ne part ce jour de fête.');

  const propre = typeof texte === 'string' ? texte.trim() : '';
  const refuse = texteRefuse(propre);

  if (refuse) return refuse;

  const stamp = now.toISOString();

  return atomique(db, () => {
    const deja = parCle(db, cle);

    if (deja) {
      return deja.type === 'rappel' && deja.member_id === memberId && deja.le === le && deja.texte === propre &&
        deja.etat !== 'annulée'
        ? resultatRappel(deja, true)
        : refus('cle_reutilisee', 'Cette demande a déjà été traitée autrement.');
    }

    const pareil = db.prepare(`
      SELECT * FROM ag_demandes
      WHERE type = 'rappel' AND etat = 'ouverte' AND member_id = ? AND le = ? AND heure = ? AND texte = ?
    `).get(memberId, le, choisie, propre);

    if (pareil) return resultatRappel(pareil, true);

    const pause = pauseDe(db, memberId, le);

    if (pause) {
      return refus('pause_en_cours', `Les messages sont en pause jusqu’au ${longDay(pause.jusqua)} inclus, ce rappel ne ` +
        'partirait pas. Il faut arrêter la pause ou choisir un jour après.');
    }

    const demande = inserer(db, { cle, type: 'rappel', memberId, le, heure: choisie, texte: propre, stamp });

    ecrireLivraison(db, demande, 'member', stamp);

    return resultatRappel(demande, false);
  });
}

// ============================================================
// MESSAGE AU GROUPE (demande explicite, écrit par le code)
// ============================================================

const minutesDe = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const hhmmDe = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
// Le transport passe une fois par minute : au-delà, le message ne partirait plus avant la fin de la fenêtre.
const dernierDepart = (fenetre) => minutesDe(fenetre.fin) - 3;

// Le premier jour après celui-ci qui n'est pas un jour de fête.
function prochainJourParlant(db, jour) {
  let suivant = jourSuivant(jour);

  for (let i = 0; i < 31 && jourDeSilence(db, suivant); i += 1) suivant = jourSuivant(suivant);

  return suivant;
}

// Première minute libre pour un message au groupe ce jour-là : dix minutes après ceux qui sont partis, puis après ceux
// qui attendent déjà.
function minuteLibreAuGroupe(db, jour, depart) {
  let libre = depart;
  const partis = [
    ['nm_delivery', "audience = 'group' AND "], ['ob_delivery', "audience = 'group' AND "],
    ['hk_done_announce_batch', ''], ['hk_digest', '']
  ];

  for (const [table, filtre] of partis) {
    if (!tablePresente(db, table)) continue;

    const lignes = db.prepare(`
      SELECT COALESCE(sent_at, reserved_at) AS le FROM ${table}
      WHERE ${filtre}status IN ('sent', 'ambiguous', 'reserved') AND COALESCE(sent_at, reserved_at) >= ?
    `).all(new Date(Date.parse(`${jour}T00:00:00Z`) - 86_400_000).toISOString());

    for (const ligne of lignes) {
      const instant = new Date(ligne.le);

      if (Number.isNaN(instant.getTime())) continue;

      const moment = parisDe(instant);

      if (moment.jour === jour) libre = Math.max(libre, minutesDe(moment.heure) + ECART_MINUTES);
    }
  }

  const enAttente = db.prepare(`
    SELECT not_before FROM ob_delivery
    WHERE kind = ? AND audience = 'group' AND delivery_day = ? AND status = 'planned' ORDER BY not_before
  `).all(KIND_MESSAGE_AGENT, jour);

  for (const ligne of enAttente) libre = Math.max(libre, minutesDe(ligne.not_before)) + ECART_MINUTES;

  return libre;
}

// { le, heure } du départ réel d'un message au groupe demandé maintenant.
function departAuGroupe(db, maintenant) {
  const fenetre = fenetreDuJour(maintenant.jour, db);
  const minute = minutesDe(maintenant.heure);
  const libre = minuteLibreAuGroupe(db, maintenant.jour, Math.max(minute, minutesDe(fenetre.debut)));
  const dernier = dernierDepart(fenetre);

  if (minute <= dernier && libre <= dernier) return { le: maintenant.jour, heure: hhmmDe(libre) };

  const le = prochainJourParlant(db, maintenant.jour);
  const ensuite = fenetreDuJour(le, db);

  return { le, heure: hhmmDe(Math.min(minuteLibreAuGroupe(db, le, minutesDe(ensuite.debut)), dernierDepart(ensuite))) };
}

// Le texte du message, à partir des champs seulement. Aucun deux-points.
export function messageDeGroupe({ tache, statut, prenom, jour = null }) {
  const quoi = SUBJECT_LABELS[tache];

  if (statut === 'fait') return `${prenom} a fait ${quoi}${jour ? `, ${longDay(jour)}` : ''}.`;

  return `${prenom} ne peut pas faire ${quoi}${jour ? ` jusqu'au ${longDay(jour)} inclus` : ''}.`;
}

function resultatGroupe(demande, maintenant, doublon) {
  return {
    saved: true,
    doublon,
    demande_id: Number(demande.id),
    partira: demande.le === maintenant.jour
      ? `aujourd’hui vers ${heureEnLettres(demande.heure > maintenant.heure ? demande.heure : maintenant.heure)}`
      : `${longDay(demande.le)} à ${heureEnLettres(demande.heure)}`,
    texte: demande.texte
  };
}

// membre : prénom de la personne dont le message parle ; absent, l'auteur de la demande. jour : le jour où c'est fait,
// ou le dernier jour de l'empêchement.
export function publierAuGroupe(db, { memberId, tache, statut, membre = null, jour = null, cle, now = new Date() }) {
  if (!demandesAllumees(db)) return INDISPONIBLE();

  const auteur = membreActif(db, memberId);

  if (!auteur) return refus('membre_inconnu', 'Demande réservée aux membres du foyer.');
  if (!cleValide(cle)) return refus('cle_manquante', 'Demande sans référence, rien n’est noté.');
  if (!envoisDisponibles(db)) return refus('envoi_indisponible', 'Je ne peux pas écrire au groupe pour le moment.');

  if (!Object.hasOwn(SUBJECT_LABELS, tache) || !STATUTS_GROUPE.includes(statut)) {
    return refus('pas_un_fait_de_tache',
      'Seuls des faits sur les tâches vont au groupe (qui a fait quoi, qui ne peut pas et jusqu’à quand).');
  }

  let prenom = auteur.name;

  if (membre !== null) {
    const cherche = String(membre).trim().toLowerCase();

    prenom = db.prepare('SELECT name FROM members WHERE active = 1').all()
      .map((ligne) => ligne.name).find((nom) => nom.toLowerCase() === cherche);

    if (!prenom) return refus('membre_inconnu', 'Ce prénom n’est pas celui d’un membre du foyer.');
  }

  // Un empêchement ne s'annonce que pour soi : personne ne dit au groupe qu'un autre ne peut pas.
  if (statut === 'ne_peut_pas' && prenom !== auteur.name) {
    return refus('pas_pour_un_autre', 'Seule la personne concernée peut annoncer au groupe qu’elle ne peut pas.');
  }

  const maintenant = parisDe(now);

  if (jour !== null) {
    if (!jourValide(jour)) return refus('date_invalide', 'La date est invalide.');

    if (statut === 'fait' ? jour > maintenant.jour : jour < maintenant.jour) {
      return refus('date_invalide', statut === 'fait' ? 'Cette date n’est pas encore passée.' : 'Cette date est passée.');
    }
  }

  if (jourDeSilence(db, maintenant.jour)) return refus('jour_de_fete', 'Aucun message ne part au groupe ce jour de fête.');

  const texte = messageDeGroupe({ tache, statut, prenom, jour });
  const jusqua = statut === 'ne_peut_pas' ? jour : null;
  const stamp = now.toISOString();

  return atomique(db, () => {
    const connue = parCle(db, cle) ?? db.prepare(`
      SELECT * FROM ag_demandes WHERE type = 'groupe' AND etat = 'ouverte' AND texte = ? AND le >= ?
    `).get(texte, maintenant.jour);

    if (connue) {
      return connue.type === 'groupe' && connue.texte === texte && connue.etat !== 'annulée'
        ? resultatGroupe(connue, maintenant, true)
        : refus('cle_reutilisee', 'Cette demande a déjà été traitée autrement.');
    }

    const { le, heure } = departAuGroupe(db, maintenant);

    if (jusqua !== null && jusqua < le) {
      return refus('trop_tard',
        `Ce message ne partirait que ${longDay(le)}, après la date dite. Rien n’est noté pour le groupe.`);
    }

    const demande = inserer(db, { cle, type: 'groupe', memberId, le, heure, jusqua, texte, stamp });

    ecrireLivraison(db, demande, 'group', stamp);

    return resultatGroupe(demande, maintenant, false);
  });
}

// Appelé par le transport avant d'expirer une ligne d'un jour passé (dans sa transaction) : un message au groupe pas
// parti est reporté, une seule fois, au jour suivant sans fête. Vrai s'il est reporté. Trop vieux, empêchement terminé
// ou déjà reporté : faux, la ligne expire.
export function reporterMessageGroupe(db, row, jour, stamp) {
  if (row.kind !== KIND_MESSAGE_AGENT || row.audience !== 'group' || !demandesAllumees(db)) return false;

  const [marque, id] = String(row.state_ref).split('|');
  const demande = marque === 'demande' ? parId(db, Number(id)) : null;

  if (!demande || demande.etat !== 'ouverte' || demande.type !== 'groupe') return false;

  const deja = db.prepare('SELECT 1 FROM ob_delivery_log WHERE delivery_key = ? AND reason = ?')
    .get(row.delivery_key, MOTIF_REPORT);
  const cible = prochainJourParlant(db, row.delivery_day);

  if (deja || jour > cible || (demande.jusqua && demande.jusqua < cible)) return false;

  db.prepare(`
    UPDATE ob_delivery SET delivery_day = ?, not_before = ?, updated_at = ?
    WHERE delivery_key = ? AND status = 'planned'
  `).run(cible, fenetreDuJour(cible, db).debut, stamp, row.delivery_key);
  db.prepare('UPDATE ag_demandes SET le = ?, heure = ? WHERE id = ?')
    .run(cible, fenetreDuJour(cible, db).debut, demande.id);
  journalEnvoi(db, row.delivery_key, 'planned', MOTIF_REPORT, stamp);

  return true;
}

// ============================================================
// LISTE ET FIN DES DEMANDES (celles de la personne seulement)
// ============================================================

const ETATS_ENVOI = Object.freeze({
  planned: 'à venir', reserved: 'en cours d’envoi', sent: 'envoyé', ambiguous: 'envoi incertain',
  skipped: 'non envoyé', expired: 'non envoyé'
});

function livraisonDe(db, demande) {
  if (!tablePresente(db, 'ob_delivery')) return null;

  return db.prepare('SELECT status FROM ob_delivery WHERE delivery_key = ?').get(cleDeLivraison(demande)) ?? null;
}

export function listerDemandes(db, { memberId, now = new Date() }) {
  if (!demandesAllumees(db)) return INDISPONIBLE();
  if (!membreActif(db, memberId)) return refus('membre_inconnu', 'Demande réservée aux membres du foyer.');

  const jour = parisDe(now).jour;
  const lignes = db.prepare(`
    SELECT * FROM ag_demandes
    WHERE member_id = ? AND etat = 'ouverte' AND COALESCE(jusqua, le, ?) >= ?
    ORDER BY id
  `).all(memberId, jour, jour);

  return {
    demandes: lignes.map((demande) => ({
      demande_id: Number(demande.id),
      type: demande.type === 'groupe' ? 'message au groupe' : demande.type,
      ...(demande.jusqua ? { jusqua: longDay(demande.jusqua) } : {}),
      ...(demande.type === 'pause' ? {} : {
        jour: longDay(demande.le),
        heure: heureEnLettres(demande.heure),
        texte: demande.texte,
        envoi: ETATS_ENVOI[livraisonDe(db, demande)?.status] ?? 'inconnu'
      })
    }))
  };
}

// Arrêter une pause, annuler un rappel ou un message au groupe pas encore parti.
export function cloreDemande(db, { memberId, id, now = new Date() }) {
  if (!demandesAllumees(db)) return INDISPONIBLE();
  if (!membreActif(db, memberId)) return refus('membre_inconnu', 'Demande réservée aux membres du foyer.');

  const stamp = now.toISOString();

  return atomique(db, () => {
    const demande = Number.isSafeInteger(id) ? parId(db, id) : null;

    // Celle d'un autre est traitée comme inexistante.
    if (!demande || demande.member_id !== memberId) return refus('introuvable', 'Je ne trouve pas cette demande.');
    if (demande.etat === 'annulée') return { saved: true, doublon: true, demande_id: id };
    if (demande.etat === 'faite') return refus('deja_fait', 'Cette demande est déjà faite.');

    if (demande.type === 'rappel' || demande.type === 'groupe') {
      const envoi = livraisonDe(db, demande);

      if (envoi && ['reserved', 'sent', 'ambiguous'].includes(envoi.status)) {
        return refus('deja_parti', 'Ce message est déjà parti.');
      }

      if (envoi?.status === 'planned') {
        const cle = cleDeLivraison(demande);

        db.prepare(`
          UPDATE ob_delivery SET status = 'skipped', status_reason = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(MOTIF_DEMANDE_CLOSE, stamp, cle);
        journalEnvoi(db, cle, 'skipped', MOTIF_DEMANDE_CLOSE, stamp);
      }
    }

    fermer(db, demande.id, 'annulée', 'demandee', stamp);

    return {
      saved: true,
      demande_id: Number(demande.id),
      ...(demande.type === 'pause'
        ? { suite: 'Les rappels reprennent à partir de maintenant, ceux déjà retenus ne sont pas renvoyés.' }
        : {})
    };
  });
}

// ============================================================
// AU MOMENT DE L'ENVOI (appelé par obligationOutbox.js)
// ============================================================

// La ligne « agent_message » correspond-elle toujours à une demande ouverte ? null ou le motif d'écart.
export function problemeMessageAgent(db, row) {
  const [marque, id] = String(row.state_ref).split('|');
  const demande = marque === 'demande' && tablePresente(db, 'ag_demandes') ? parId(db, Number(id)) : null;

  if (
    !demande || demande.etat !== 'ouverte' || demande.texte !== row.body || cleDeLivraison(demande) !== row.delivery_key ||
    (demande.type === 'groupe') !== (row.audience === 'group')
  ) {
    return MOTIF_DEMANDE_CLOSE;
  }

  return problemeTexte(row.body) ?? (row.audience === 'group' ? problemeGroupe(row.body) : null);
}

export function noterEnvoi(db, row, stamp) {
  const [marque, id] = String(row.state_ref).split('|');

  if (marque === 'demande') fermer(db, Number(id), 'faite', 'envoyee', stamp);
}

// ============================================================
// OUTILS DE CONVERSATION (branchés par householdTools.js, en privé seulement)
// ============================================================

export const DEMANDE_TOOL_NAMES = Object.freeze([
  'pause_messages', 'remind_me', 'post_to_group', 'list_requests', 'close_request'
]);

const PARAMETRES = Object.freeze({
  pause_messages: ['until'],
  remind_me: ['day', 'time', 'text'],
  post_to_group: ['task', 'status', 'member', 'day'],
  list_requests: [],
  close_request: ['request_id']
});

export function demandeToolDeclarations() {
  return [
    {
      name: 'pause_messages',
      description:
        'Met en pause les messages que tu envoies de toi-même à la personne qui écrit, jusqu’à la date donnée comprise ' +
        '(rappels, tours, répartition, rappels demandés). Les réponses, les échanges, les accords et les remplacements ' +
        'passent toujours. Seulement quand la personne le demande. Dis-lui ce que le résultat signale dans ' +
        'avertissement.',
      parameters: {
        type: 'OBJECT',
        properties: {
          until: { type: 'STRING', description: 'Dernier jour de la pause, au format AAAA-MM-JJ.' }
        },
        required: ['until']
      }
    },
    {
      name: 'remind_me',
      description:
        'Programme un rappel privé que la personne qui écrit demande pour elle-même. Il part une seule fois, entre ' +
        '10 h et 21 h.',
      parameters: {
        type: 'OBJECT',
        properties: {
          day: { type: 'STRING', description: 'Jour du rappel, au format AAAA-MM-JJ.' },
          time: { type: 'STRING', description: 'Heure au format HH:MM, entre 10:00 et 20:59. Absente, 10 h.' },
          text: {
            type: 'STRING',
            description: 'Le message tel qu’il lui sera envoyé, sans deux-points, les heures écrites comme 18 h.'
          }
        },
        required: ['day', 'text']
      }
    },
    {
      name: 'post_to_group',
      description:
        'Publie au groupe, seulement quand la personne qui écrit le demande explicitement, qu’un membre a fait une ' +
        'tâche ou ne peut pas la faire. Le message est écrit par l’application, sans raison ni texte libre. Dis à la ' +
        'personne le texte et l’heure de départ du résultat.',
      parameters: {
        type: 'OBJECT',
        properties: {
          task: { type: 'STRING', enum: Object.keys(SUBJECT_LABELS), description: 'La tâche concernée.' },
          status: {
            type: 'STRING', enum: [...STATUTS_GROUPE],
            description: 'fait, ou ne_peut_pas quand le membre ne peut pas la faire.'
          },
          member: { type: 'STRING', description: 'Prénom du membre concerné. Absent, la personne qui écrit.' },
          day: {
            type: 'STRING',
            description: 'AAAA-MM-JJ. Pour fait, le jour où c’est fait. Pour ne_peut_pas, le dernier jour de ' +
              'l’empêchement. Absent si la personne ne le dit pas.'
          }
        },
        required: ['task', 'status']
      }
    },
    {
      name: 'list_requests',
      description:
        'Liste les demandes en cours de la personne qui écrit (pause, rappels, messages au groupe). Ne modifie rien.',
      parameters: { type: 'OBJECT', properties: {} }
    },
    {
      name: 'close_request',
      description:
        'Arrête une pause ou annule un rappel ou un message au groupe pas encore parti. L’identifiant vient de ' +
        'list_requests.',
      parameters: {
        type: 'OBJECT',
        properties: { request_id: { type: 'INTEGER', description: 'Identifiant de la demande.' } },
        required: ['request_id']
      }
    }
  ];
}

// outils : { executeWrite, toolNow } de householdTools.js, comme pour les absences.
export function demandeTool(db, name, args, context, { executeWrite, toolNow }) {
  const recus = args ?? {};

  if (!PARAMETRES[name] || Object.keys(recus).some((cle) => !PARAMETRES[name].includes(cle))) {
    return { error: 'Paramètres invalides.' };
  }

  // Demandes privées seulement : jamais depuis le groupe.
  if (context.isGroup === true || !Number.isSafeInteger(context.memberId)) {
    return refus('not_member', 'Demande réservée aux membres du foyer, en conversation privée.');
  }

  if (!demandesAllumees(db)) return INDISPONIBLE();

  const now = toolNow(context);
  const memberId = context.memberId;

  if (name === 'list_requests') return listerDemandes(db, { memberId, now });

  const cle = `${name}:${context.messageKey}:${createHash('sha256').update(JSON.stringify(recus)).digest('hex').slice(0, 16)}`;

  return executeWrite(db, name, recus, context, () => {
    if (name === 'pause_messages') return mettreEnPause(db, { memberId, jusqua: recus.until, cle, now });

    if (name === 'remind_me') {
      return programmerRappel(db, {
        memberId, le: recus.day, heure: recus.time ?? null, texte: recus.text, cle, now
      });
    }

    if (name === 'post_to_group') {
      return publierAuGroupe(db, {
        memberId, tache: recus.task, statut: recus.status, membre: recus.member ?? null, jour: recus.day ?? null, cle, now
      });
    }

    return cloreDemande(db, { memberId, id: recus.request_id, now });
  });
}
