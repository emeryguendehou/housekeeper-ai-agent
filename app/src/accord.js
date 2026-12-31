// E07 story 7.3 (fonction accord, ancien nom consent.buttons, éteinte par défaut) : l'accord de chaque membre, par
// trois boutons « J'accepte », « Je refuse » et « Mettez-moi de côté ».
//
// - Envoyer la demande ne change rien : un membre déjà « accepté » garde ses droits tant qu'il n'a pas répondu.
// - Les boutons valent à tout moment. La personne peut changer d'avis.
// - Refusé : aucun de ses textes, vocaux ou réactions n'est lu, journalisé ni envoyé à un modèle (INV-2). Elle reste
//   dans les tours et ne reçoit plus de message privé.
// - Mis de côté : pareil, plus une absence sans date de fin ; les tâches non faites des grands ménages déjà figés sont
//   redistribuées tout de suite ; le groupe est prévenu sans raison.
// - Un refus enregistré est respecté même fonction éteinte : l'interrupteur ne commande que l'envoi de la demande.
//
// L'état est fo_membres.etat (schema/e01.sql), le journal cf_accord_journal et les envois cf_accord_demandes
// (schema/confidentialite.sql). Rien n'est supprimé. Ce module n'envoie rien.

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ACCORD_PREFIX } from './doneButtons.js';
import { nomAdministratrice } from './foyer.js';
import { interrupteurs } from './fonctions.js';
import { jourDeSilence } from './joursSilence.js';
import { parisDay } from './productionOutboxSender.js';
import {
  annulerAbsence, redistribuerLeGrandMenageMisDeCote, rendreLeGrandMenageApresRetour
} from './tours/absences.js';
import { horodatageParis } from './tours/importBascule.js';
import { dernierInstantane } from './tours/instantane.js';

export const INTERRUPTEUR_ACCORD = 'consent.buttons';
export const FICHIER_DEMANDE = 'accord_demande.json';
export const FICHIER_RESULTAT = 'accord_resultat.json';
export const DEMANDE_AGE_MAX_MS = 2 * 60 * 1000;
export const SOURCE_ABSENCE = 'accord';

export const ETATS_REFUS = Object.freeze(['refusé', 'mis de côté']);

export const CHOIX = Object.freeze({
  accepte: Object.freeze({ etat: 'accepté', label: 'J\'accepte' }),
  refuse: Object.freeze({ etat: 'refusé', label: 'Je refuse' }),
  cote: Object.freeze({ etat: 'mis de côté', label: 'Mettez-moi de côté' })
});

export const CONFIRMATIONS = Object.freeze({
  'accepté': 'Merci, c\'est noté. Tu peux changer d\'avis à tout moment avec ces boutons.',
  'refusé':
    'C\'est noté. Je ne lis plus tes messages et je ne t\'écris plus en privé. Tes tours du ménage continuent. ' +
    'Tu peux changer d\'avis à tout moment avec ces boutons.',
  'mis de côté':
    'C\'est noté, tu es mis de côté. Je ne lis plus tes messages, je ne t\'écris plus en privé et les prochains tours ' +
    'se répartissent sans toi. Pour revenir, appuie sur « J\'accepte ».'
});

export const TEXTE_DEMANDE = [
  'Avant de continuer, j\'ai besoin de ton accord.',
  'Je lis les messages que tu m\'envoies et ceux du groupe qui concernent la maison. Pour te répondre, je les ' +
    'transmets à une intelligence artificielle de Google.',
  'Ce que tu me dis en privé n\'est montré à aucun autre membre. Alex, qui administre l\'agent, peut lire les ' +
    'messages privés liés à la maison.',
  'Si tu refuses, je ne lis plus aucun de tes messages et je ne t\'écris plus en privé. Tes tours du ménage continuent.',
  'Si tu te mets de côté, les prochains tours se répartissent aussi sans toi, jusqu\'à ton retour.',
  'Tu peux changer d\'avis quand tu veux avec ces boutons.'
].join('\n');

// La demande, au nom de la personne qui administre (fo_foyer) ; sans ligne, le texte est inchangé.
export function texteDemande(db) {
  const admin = nomAdministratrice(db);

  return TEXTE_DEMANDE.replace('Alex, qui administre', () => `${admin}, qui administre`);
}

export function boutonsAccord() {
  return Object.entries(CHOIX).map(([code, choix]) => ({ id: `${ACCORD_PREFIX}${code}`, label: choix.label }));
}

export function annonceMisDeCote(prenom) {
  return `${prenom} est mis de côté pour le moment, les prochains tours se répartissent sans lui.`;
}

function table(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

export function accordAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_ACCORD] === true;
  } catch {
    return false;
  }
}

export function etatAccord(db, memberId) {
  if (!table(db, 'fo_membres')) return null;

  return db.prepare('SELECT etat FROM fo_membres WHERE foyer_id = 1 AND member_id = ?').get(memberId)?.etat ?? null;
}

// Identifiants des membres dont aucun contenu ne doit être lu. Indépendant de l'interrupteur.
export function membresRefuses(db) {
  if (!table(db, 'fo_membres')) return new Set();

  return new Set(db.prepare(
    "SELECT member_id FROM fo_membres WHERE foyer_id = 1 AND etat IN ('refusé', 'mis de côté')"
  ).all().map((ligne) => ligne.member_id));
}

export function lectureRefusee(db, memberId) {
  return ETATS_REFUS.includes(etatAccord(db, memberId));
}

// La demande et l'annonce au groupe sont des messages spontanés, retenus les jours de fête. La confirmation d'un
// appui est une réponse : elle part toujours.
export function jourParlant(db, now) {
  return !jourDeSilence(db, parisDay(now));
}

// La demande est un message privé : elle suit la même condition que les autres envois privés spontanés.
export function envoiPriveOuvert(db, memberId) {
  return envoiPrive(db, memberId) === 1;
}

export function demandeConnue(db, memberId) {
  return table(db, 'cf_accord_demandes') &&
    db.prepare('SELECT 1 FROM cf_accord_demandes WHERE member_id = ? LIMIT 1').get(memberId) !== undefined;
}

export function noterDemande(db, { memberId, cle, messageId = null, now = new Date(), par = 'admin' }) {
  db.prepare(`
    INSERT OR IGNORE INTO cf_accord_demandes (cle, member_id, message_id, envoyee_le, par) VALUES (?, ?, ?, ?, ?)
  `).run(cle, memberId, messageId, now.toISOString(), par);
}

// L'envoi privé est coupé au refus, et rétabli au retour seulement s'il était ouvert avant : la valeur d'avant est
// gardée à la fin de la clé du journal (« :p1 » ou « :p0 »).
function envoiPrive(db, memberId) {
  if (!table(db, 'hk_member_identity')) return 0;

  return db.prepare('SELECT private_delivery_enabled AS v FROM hk_member_identity WHERE member_id = ?')
    .get(memberId)?.v === 1 ? 1 : 0;
}

function reglerEnvoiPrive(db, memberId, valeur, now) {
  if (!table(db, 'hk_member_identity')) return;

  db.prepare('UPDATE hk_member_identity SET private_delivery_enabled = ?, updated_at = ? WHERE member_id = ?')
    .run(valeur, now.toISOString(), memberId);
}

function absencesDAccord(db, memberId) {
  return db.prepare(`
    SELECT a.id FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
    WHERE a.foyer_id = 1 AND a.member_id = ? AND a.source = ? AND a.fin IS NULL AND s.annulee_le IS NULL
  `).all(memberId, SOURCE_ABSENCE).map((ligne) => ligne.id);
}

function ouvrirAbsence(db, memberId, cle, now) {
  if (absencesDAccord(db, memberId).length) return;

  const absenceId = Number(db.prepare(
    'INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (1, ?, ?, NULL, ?)'
  ).run(memberId, parisDay(now), SOURCE_ABSENCE).lastInsertRowid);

  db.prepare(`
    INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (?, 1, ?, ?, ?)
  `).run(absenceId, `accord:${cle}`, memberId, now.toISOString());
}

function fermerAbsences(db, memberId, now) {
  for (const absenceId of absencesDAccord(db, memberId)) {
    annulerAbsence(db, { membreId: memberId, absenceId, stamp: now.toISOString(), aujourdhui: parisDay(now) });
  }
}

// Applique un choix (« accepte », « refuse » ou « cote ») dans une transaction. cle : identifiant du geste (le même
// appui rejoué n'écrit rien). Rend { change, etat, texte, annonce } : texte et annonce valent null quand rien n'a
// changé (second appui sur le même bouton).
export function appliquerChoix(db, { memberId, choix, cle, canal = 'bouton', now = new Date() }) {
  const rien = { change: false, etat: null, texte: null, annonce: null };
  const cible = CHOIX[choix]?.etat;

  if (!cible || !Number.isSafeInteger(memberId) || !cle) return rien;

  db.exec('BEGIN IMMEDIATE');

  try {
    const avant = etatAccord(db, memberId);
    const deja = db.prepare("SELECT 1 FROM cf_accord_journal WHERE substr(cle, 1, ?) = ?")
      .get(cle.length + 2, `${cle}:p`);

    // Membre absent du foyer (ou parti) : rien à changer.
    if (avant === null || avant === 'parti' || avant === cible || deja) {
      db.exec('ROLLBACK');
      return { ...rien, etat: avant };
    }

    const prive = envoiPrive(db, memberId);

    db.prepare('UPDATE fo_membres SET etat = ? WHERE foyer_id = 1 AND member_id = ?').run(cible, memberId);
    db.prepare('INSERT INTO cf_accord_journal (cle, member_id, avant, apres, canal, le) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`${cle}:p${prive}`, memberId, avant, cible, canal, now.toISOString());

    if (cible === 'accepté') {
      const depart = db.prepare(`
        SELECT cle FROM cf_accord_journal WHERE member_id = ? AND avant IN ('accepté', 'accord demandé') ORDER BY id DESC LIMIT 1
      `).get(memberId);

      if (depart?.cle.endsWith(':p1')) reglerEnvoiPrive(db, memberId, 1, now);
    } else if (prive === 1) {
      reglerEnvoiPrive(db, memberId, 0, now);
    }

    const geste = { stamp: horodatageParis(now), aujourdhui: parisDay(now) };

    if (cible === 'mis de côté') {
      ouvrirAbsence(db, memberId, cle, now);
      redistribuerLeGrandMenageMisDeCote(db, { regles: dernierInstantane(db)?.regles ?? null, ...geste });
    } else {
      fermerAbsences(db, memberId, now);

      if (avant === 'mis de côté') rendreLeGrandMenageApresRetour(db, { membreId: memberId, ...geste });
    }

    const prenom = db.prepare('SELECT name FROM members WHERE id = ?').get(memberId)?.name;

    db.exec('COMMIT');

    return {
      change: true,
      etat: cible,
      texte: CONFIRMATIONS[cible],
      annonce: cible === 'mis de côté' && prenom ? annonceMisDeCote(prenom) : null
    };
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

// ============================================================
// ENVOIS : ANNONCE AU GROUPE ET DEMANDES
// ============================================================

// Les envois déjà tentés sous un préfixe de clé (wa_sortie) : leurs états.
function essais(db, prefixe) {
  if (!table(db, 'wa_sortie')) return [];

  return db.prepare('SELECT etat FROM wa_sortie WHERE substr(cle, 1, ?) = ?')
    .all(prefixe.length, prefixe).map((ligne) => ligne.etat);
}

// Annonces « mis de côté » pas encore parties : [{ cle, texte }]. La file est le journal de l'accord : le dernier choix
// d'une personne encore mise de côté, sans envoi qui ait pu partir. Un envoi « expiré » n'est jamais parti, il est
// repris sous la clé suivante.
export function annoncesEnAttente(db) {
  if (!table(db, 'cf_accord_journal')) return [];

  return db.prepare(`
    SELECT j.id, j.member_id, m.name FROM cf_accord_journal j JOIN members m ON m.id = j.member_id
    WHERE j.apres = 'mis de côté'
      AND j.id = (SELECT MAX(k.id) FROM cf_accord_journal k WHERE k.member_id = j.member_id)
    ORDER BY j.id
  `).all().flatMap((ligne) => {
    if (etatAccord(db, ligne.member_id) !== 'mis de côté') return [];

    const prefixe = `accord-groupe:${ligne.id}:`;
    const tentes = essais(db, prefixe);

    if (tentes.some((etat) => etat !== 'expiré')) return [];

    return [{ cle: `${prefixe}${tentes.length}`, texte: annonceMisDeCote(ligne.name) }];
  });
}

// La demande d'une personne : deja vaut vrai si une demande est partie ou a pu partir ; cle est celle du prochain essai.
export function suiviDeDemande(db, memberId) {
  const prefixe = `accord-demande:${memberId}:`;
  const tentes = essais(db, prefixe);

  return {
    deja: demandeConnue(db, memberId) || tentes.some((etat) => etat !== 'expiré'),
    cle: `${prefixe}${tentes.length}`
  };
}

// ============================================================
// DEMANDE DÉPOSÉE PAR app/tools/accordAdmin.js
// ============================================================

export function ecrireJson(dossier, nom, valeur) {
  const fichier = join(dossier, nom);

  writeFileSync(`${fichier}.tmp`, `${JSON.stringify(valeur)}\n`, { mode: 0o664 });
  renameSync(`${fichier}.tmp`, fichier);
}

// Lit et retire la demande en attente ; null s'il n'y en a pas. Le fichier est retiré avant tout envoi : une demande
// n'est jamais rejouée. Une demande illisible ou trop vieille est rendue avec son refus.
export function prendreDemande(dossier, now = new Date()) {
  const fichier = join(dossier, FICHIER_DEMANDE);
  let brut;

  try {
    brut = readFileSync(fichier, 'utf8');
  } catch {
    return null;
  }

  unlinkSync(fichier);

  try {
    const demande = JSON.parse(brut);
    const age = now.getTime() - Date.parse(demande.cree_le);

    if (
      typeof demande.id !== 'string' || !/^[\w-]{8,64}$/.test(demande.id) ||
      !Array.isArray(demande.membres) || !demande.membres.every((m) => typeof m === 'string')
    ) {
      return { refus: 'demande illisible' };
    }

    if (!(age >= -DEMANDE_AGE_MAX_MS && age <= DEMANDE_AGE_MAX_MS)) return { id: demande.id, refus: 'demande trop vieille' };

    return {
      id: demande.id, membres: [...new Set(demande.membres)], ...(demande.relance === true ? { relance: true } : {})
    };
  } catch {
    return { refus: 'demande illisible' };
  }
}
