// P10 : « efface mes données ».
//
// - demande reconnue par le code (jamais par Gemini), réservée à la personne
//   elle-même (identité vérifiée par le runtime avant l'appel), en privé, par
//   écrit ;
// - confirmation explicite « oui efface » dans les 10 minutes avant tout
//   effacement ; tout autre message abandonne la demande ;
// - supprime ses échanges privés : hk_conversation_log (conversation privée,
//   réactions en contexte comprises) et ses références, agent_turns de sa
//   conversation privée, vocaux gardés pour les essais ;
// - efface aussi les dates de ses absences (INV-11, E04) : les lignes restent (leurs numéros sont cités par le
//   journal des tours), les dates deviennent neutres et l'absence est marquée annulée, donc elle ne compte plus ;
//   le texte de confirmation de ses outils d'absence est vidé dans le journal des écritures d'outils ; la clé de
//   chaque absence dans le suivi (identifiant de la conversation, empreinte des dates, jour du retour) devient une
//   valeur neutre et unique « efface-<numéro> » ;
// - efface la date « jusqu'à quand » de ses recherches de remplaçant (E04, remplacementsEffacement.js) ;
// - couvre les tables de l'agent proactif (schema/agent.sql, absentes d'une base plus ancienne) : textes et dates de
//   ses demandes, de ses réveils et des décisions à son sujet ; un rappel ou un message au groupe pas encore parti est
//   annulé, une pause en cours reste (elle ne porte aucun texte), les lignes restent ;
// - ne touche jamais aux tâches, tours, déclarations, journaux d'audit, aux
//   échanges du groupe ni aux données d'un autre ;
// - efface les jours habituels appris (E11 : fo_habitudes, fo_planning_questions, rp_dates) : les lignes restent ;
// - interrupteur data.erase (fermé par défaut) ; hk_erasure_log garde la date
//   et les nombres, jamais un texte ni un numéro.
//
// Effacement complet (E07 story 7.5, fonction effacement_complet, éteinte par défaut), en plus de ce qui précède :
// son numéro dans les entrées techniques de plus de 7 jours (hk_tool_actions, wa_entree, agent_processed, wa_sortie ;
// les plus récentes restent, contre le rejeu d'un message), la raison de ses préférences de rappel, le corps de ses
// messages privés préparés déjà partis ou abandonnés, et une ligne sans contenu dans cf_effacements (qui, quand,
// combien). effacerMembre(db, ...) sert aussi à un départ (E06) et à tools/effacementAdmin.js.

import { createHash } from 'node:crypto';

import { ABSENCE_TOOL_NAMES } from './absencesOutils.js';
import { foldText } from './groupGate.js';
import { DEMANDE_TOOL_NAMES, cleDeLivraison } from './noyau/demandes.js';
import { loadSwitches } from './obligations.js';
import { effacerRemplacementsDuMembre } from './remplacementsEffacement.js';
import { DATE_EFFACEE, absencesAEffacer, effacerAbsencesDuMembre } from './tours/absences.js';

export const ERASE_SWITCH = 'data.erase';
export const COMPLETE_SWITCH = 'data.complete';
export const DELAI_REJEU_JOURS = 7;
export const ORIGINES = Object.freeze(['membre', 'admin', 'depart']);
export const CONFIRM_TTL_MS = 10 * 60 * 1000;

export const ERASE_TEXTS = Object.freeze({
  confirm:
    'Je peux effacer tes échanges privés avec moi (historique, réactions et vocaux gardés). ' +
    'C\'est définitif. Les tâches, les tours et les déclarations restent. ' +
    'Les messages restent sur vos téléphones et dans les anciennes sauvegardes du PC. ' +
    'Pour confirmer, écris « oui efface » dans les 10 minutes.',
  // Variantes, seulement pour une personne qui a des absences déclarées (jamais sinon).
  confirmAbsences:
    'Je peux effacer tes échanges privés avec moi (historique, réactions et vocaux gardés) ' +
    'et les dates de tes absences, qui ne compteront plus. ' +
    'C\'est définitif. Les tâches, les tours et les déclarations restent. ' +
    'Les messages restent sur vos téléphones et dans les anciennes sauvegardes du PC. ' +
    'Pour confirmer, écris « oui efface » dans les 10 minutes.',
  doneAbsences:
    'C\'est effacé. Les dates de tes absences ne comptent plus, les tours qu\'elles avaient déplacés te reviennent ' +
    'tant que leur rappel n\'est pas parti à un autre. Les tâches et les déclarations ne changent pas.',
  done: 'C\'est effacé. Les tâches, les tours et les déclarations ne changent pas.',
  cancelled: 'Rien n\'est effacé.',
  writeRequest: 'Pour effacer tes données, écris-moi « efface mes données ».',
  writeConfirm: 'Écris « oui efface » pour confirmer, je ne l\'accepte pas en vocal.',
  group: 'Envoie-moi cette demande en privé.'
});

const REQUEST = /^(?:[a-z0-9 ]{0,40} )?(?:efface|effacer|supprime|supprimer) (?:toutes )?mes donnees(?: [a-z0-9 ]{0,30})?$/;
const CONFIRM = /^oui (?:efface|effacer|supprime)(?: (?:toutes )?mes donnees)?$/;
const REFUSE = new Set(['non', 'non merci', 'annule', 'annuler', 'stop']);

// « request », « confirm », « refuse » ou null. Les mentions (@…) d'un message
// du groupe sont ignorées.
export function classifyErasure(text) {
  const flat = foldText(String(text ?? '').replace(/@\S+/g, ' '))
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!flat || flat.length > 80) return null;
  if (CONFIRM.test(flat)) return 'confirm';
  if (REQUEST.test(flat)) return 'request';
  if (REFUSE.has(flat)) return 'refuse';

  return null;
}

export function initializeDataErasure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_erase_request (
      member_id INTEGER PRIMARY KEY,
      requested_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hk_erasure_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      happened_at TEXT NOT NULL,
      conversation_lines INTEGER NOT NULL,
      turns INTEGER NOT NULL,
      voice_files INTEGER NOT NULL,
      absences INTEGER NOT NULL DEFAULT 0
    );
  `);
  migrerJournalEffacement(db);
}

// Migration explicite du journal d'effacement (E04) : la colonne `absences` est ajoutée au démarrage de l'agent aux
// bases qui ont déjà la table, jamais pendant un effacement. Additive, idempotente (rejouer ne change rien), valeur 0
// pour les lignes existantes.
export function migrerJournalEffacement(db) {
  if (!db.prepare('PRAGMA table_info(hk_erasure_log)').all().some((colonne) => colonne.name === 'absences')) {
    db.exec('ALTER TABLE hk_erasure_log ADD COLUMN absences INTEGER NOT NULL DEFAULT 0');
  }
}

// Fermé en cas de doute.
export function erasureOn(db) {
  try {
    return loadSwitches(db)[ERASE_SWITCH] === true;
  } catch {
    return false;
  }
}

function present(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// Texte mis à la place d'un message préparé (ob_delivery refuse un corps vide) et, à l'effacement complet, d'un numéro.
const EFFACE = 'effacé';

// Demandes, réveils et décisions de CETTE personne (ag_*, schema/agent.sql). Les lignes restent, sans texte ni date
// privée ; la clé d'une demande porte l'identifiant de la conversation, elle devient « efface-<numéro> ». Une pause en
// cours garde ses dates, sinon les rappels reprendraient. Un message au groupe déjà parti n'est pas touché. Retourne
// le nombre de lignes changées. Sans les tables : 0.
function effacerAgentDuMembre(db, { memberId, keys, stamp }) {
  let total = 0;

  if (present(db, 'ag_demandes')) {
    const demandes = db.prepare(`
      SELECT id, type, member_id, etat FROM ag_demandes WHERE member_id = ? AND cle != 'efface-' || id
    `).all(memberId);

    for (const demande of demandes) {
      const pauseEnCours = demande.type === 'pause' && demande.etat === 'ouverte';
      const aAnnuler = !pauseEnCours && demande.etat === 'ouverte';

      if ((demande.type === 'rappel' || demande.type === 'groupe') && present(db, 'ob_delivery')) {
        const cle = cleDeLivraison(demande);
        const ecartee = db.prepare(`
          UPDATE ob_delivery SET status = 'skipped', status_reason = 'demande_close', updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(stamp, cle).changes;

        if (ecartee && present(db, 'ob_delivery_log')) {
          db.prepare(`
            INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
            VALUES (?, 'skipped', 'demande_close', ?)
          `).run(cle, stamp);
        }

        db.prepare(`
          UPDATE ob_delivery SET body = ? WHERE delivery_key = ? AND (audience = 'member' OR status = 'skipped')
        `).run(EFFACE, cle);
      }

      db.prepare(`
        UPDATE ag_demandes SET texte = NULL, cle = 'efface-' || id,
          le = CASE WHEN ? THEN le ELSE NULL END,
          heure = CASE WHEN ? THEN heure ELSE NULL END,
          jusqua = CASE WHEN ? THEN jusqua ELSE NULL END,
          etat = CASE WHEN ? THEN 'annulée' ELSE etat END,
          motif_fin = CASE WHEN ? THEN 'efface' ELSE motif_fin END,
          clos_le = CASE WHEN ? THEN ? ELSE clos_le END
        WHERE id = ?
      `).run(...[pauseEnCours, pauseEnCours, pauseEnCours, aAnnuler, aAnnuler, aAnnuler].map(Number), stamp, demande.id);
      total += 1;
    }
  }

  if (present(db, 'ag_reveils')) {
    total += Number(db.prepare(`
      UPDATE ag_reveils SET pourquoi = NULL, etat = CASE WHEN etat = 'prévu' THEN 'annulé' ELSE etat END
      WHERE member_id = ? AND (pourquoi IS NOT NULL OR etat = 'prévu')
    `).run(memberId).changes);
  }

  if (present(db, 'ag_decisions')) {
    total += Number(db.prepare(`
      UPDATE ag_decisions SET texte = NULL, raison = NULL, sujets_json = '[]', faits_json = '[]'
      WHERE member_id = ? AND (texte IS NOT NULL OR raison IS NOT NULL OR sujets_json != '[]' OR faits_json != '[]')
    `).run(memberId).changes);
  }

  // Les résultats gardés de ses outils de demandes portent le texte des rappels.
  if (present(db, 'hk_tool_actions') && keys.length) {
    db.prepare(`
      UPDATE hk_tool_actions SET result_json = '{}'
      WHERE tool_name IN (${DEMANDE_TOOL_NAMES.map(() => '?').join(', ')})
        AND owner_jid IN (${keys.map(() => '?').join(', ')}) AND result_json != '{}'
    `).run(...DEMANDE_TOOL_NAMES, ...keys);
  }

  return total;
}

// Jours habituels appris (E11, schema/e11.sql) : jour, dates et clé neutres, habitude annulée ; les lignes restent.
// Retourne le nombre de lignes changées. Sans les tables : 0.
function effacerPlanningDuMembre(db, { memberId, stamp }) {
  let total = 0;

  if (present(db, 'fo_habitudes')) {
    total += Number(db.prepare(`
      UPDATE fo_habitudes SET cle = 'efface-' || id, jour_semaine = 0, depuis = ?, jusqua = NULL,
        annulee_le = COALESCE(annulee_le, ?)
      WHERE member_id = ? AND cle != 'efface-' || id
    `).run(DATE_EFFACEE, stamp, memberId).changes);
  }

  if (present(db, 'fo_planning_questions')) {
    total += Number(db.prepare(`
      UPDATE fo_planning_questions SET cle = 'efface-' || id,
        jour_semaine = CASE WHEN jour_semaine IS NULL THEN NULL ELSE 0 END
      WHERE member_id = ? AND cle != 'efface-' || id
    `).run(memberId).changes);
  }

  if (present(db, 'rp_dates')) {
    total += Number(db.prepare('UPDATE rp_dates SET jour = ? WHERE membre_id = ? AND jour != ?')
      .run(DATE_EFFACEE, memberId, DATE_EFFACEE).changes);
  }

  return total;
}

// Accueil et mouvements (E06, schema/e06.sql). Sans les tables : 0.
function effacerFoyerDuMembre(db, { memberId, stamp }) {
  let total = 0;

  if (present(db, 'fo_messages')) {
    // Une question posée (ou à poser) à cette personne part avec ses messages : le mouvement passe à « caduc », la
    // comparaison suivante avec le groupe repose la question.
    if (present(db, 'fo_mouvements')) {
      total += Number(db.prepare(`
        UPDATE fo_mouvements SET etat = 'caduc', contact = NULL, clos_le = ?
        WHERE etat = 'à confirmer' AND id IN (
          SELECT v.id FROM fo_mouvements v JOIN fo_messages f ON f.cle = 'mouvement:' || v.id || ':question'
          WHERE f.member_id = ?)
      `).run(stamp, memberId).changes);
    }
    total += Number(db.prepare('DELETE FROM fo_messages WHERE member_id = ?').run(memberId).changes);
  }

  if (present(db, 'fo_mouvements')) {
    total += Number(db.prepare('UPDATE fo_mouvements SET contact = NULL WHERE member_id = ? AND contact IS NOT NULL')
      .run(memberId).changes);
  }

  return total;
}

// Fermé en cas de doute.
export function completeErasureOn(db) {
  try {
    return loadSwitches(db)[COMPLETE_SWITCH] === true;
  } catch {
    return false;
  }
}

const marque = (valeur) => `efface:${createHash('sha256').update(String(valeur)).digest('hex').slice(0, 32)}`;

// Entrées techniques et textes préparés de CETTE personne que l'effacement complet change : identifiants de lignes
// seulement. Les entrées techniques de moins de 7 jours n'y sont pas. Une table absente donne une liste vide.
export function inventaireTechnique(db, { memberId, keys, now }) {
  const avant = new Date(now.getTime() - DELAI_REJEU_JOURS * 24 * 60 * 60 * 1000).toISOString();
  const liste = keys.length ? keys.map(() => '?').join(', ') : 'NULL';
  const lire = (table, colonne, condition, ...args) => present(db, table)
    ? db.prepare(`SELECT ${colonne} AS v FROM ${table} WHERE ${condition} ORDER BY 1`).all(...args).map((r) => r.v)
    : [];
  const partis = "status IN ('sent', 'skipped', 'expired', 'ambiguous')";
  const messages = (table) => lire(table, 'delivery_key',
    `audience = 'member' AND member_id = ? AND ${partis} AND body != ?`, memberId, EFFACE);
  const nm = present(db, 'nm_delivery')
    ? db.prepare(`SELECT delivery_key AS v FROM nm_delivery WHERE audience = 'member' AND member_id = ? AND ${partis}`)
      .all(memberId).map((r) => r.v)
    : [];
  const variantes = present(db, 'nm_delivery_variant') && nm.length
    ? db.prepare(`SELECT DISTINCT delivery_key AS v FROM nm_delivery_variant
        WHERE body != ? AND delivery_key IN (${nm.map(() => '?').join(', ')}) ORDER BY 1`)
      .all(EFFACE, ...nm).map((r) => r.v)
    : [];

  return {
    hk_tool_actions: lire('hk_tool_actions', 'action_key',
      `owner_jid IN (${liste}) AND julianday(created_at) < julianday(?)`, ...keys, avant),
    wa_entree: lire('wa_entree', 'message_id',
      `chat IN (${liste}) AND etat IN ('traité', 'écarté') AND julianday(recu_le) < julianday(?)`, ...keys, avant),
    // Table d'avant E01 : la clé est « conversation:identifiant ».
    agent_processed: present(db, 'agent_processed')
      ? db.prepare(`SELECT message_key AS v FROM agent_processed
          WHERE julianday(created_at) < julianday(?) ORDER BY 1`).all(avant).map((r) => r.v)
        .filter((cle) => keys.some((key) => cle.startsWith(`${key}:`)))
      : [],
    wa_sortie: lire('wa_sortie', 'cle',
      `chat IN (${liste}) AND etat IN ('envoyé', 'expiré', 'ambigu') AND julianday(cree_le) < julianday(?)`,
      ...keys, avant),
    hk_reminder_preferences: lire('hk_reminder_preferences', 'id', `owner_jid IN (${liste}) AND reason IS NOT NULL`,
      ...keys),
    ob_delivery: messages('ob_delivery'),
    nm_delivery: messages('nm_delivery'),
    nm_delivery_variant: variantes
  };
}

// Applique l'inventaire, dans la transaction de l'appelant.
function effacerTechnique(db, inventaire) {
  const pour = (table, sql, args) => {
    if (!inventaire[table].length) return;

    const requete = db.prepare(sql);

    for (const ligne of inventaire[table]) requete.run(...args(ligne));
  };

  pour('hk_tool_actions', "UPDATE hk_tool_actions SET owner_jid = ?, result_json = '{}' WHERE action_key = ?",
    (cle) => [EFFACE, cle]);
  pour('wa_entree', 'UPDATE wa_entree SET message_id = ?, chat = ? WHERE message_id = ?',
    (cle) => [marque(cle), EFFACE, cle]);
  pour('agent_processed', 'UPDATE agent_processed SET message_key = ? WHERE message_key = ?',
    (cle) => [marque(cle), cle]);
  pour('wa_sortie', 'UPDATE wa_sortie SET cle = ?, chat = ?, contenu_json = NULL WHERE cle = ?',
    (cle) => [marque(cle), EFFACE, cle]);
  pour('hk_reminder_preferences', 'UPDATE hk_reminder_preferences SET reason = NULL WHERE id = ?', (id) => [id]);
  pour('ob_delivery', 'UPDATE ob_delivery SET body = ? WHERE delivery_key = ?', (cle) => [EFFACE, cle]);
  pour('nm_delivery', 'UPDATE nm_delivery SET body = ? WHERE delivery_key = ?', (cle) => [EFFACE, cle]);
  pour('nm_delivery_variant', 'UPDATE nm_delivery_variant SET body = ? WHERE delivery_key = ?',
    (cle) => [EFFACE, cle]);

  return Object.fromEntries(Object.entries(inventaire).map(([table, lignes]) => [table, lignes.length]));
}

const clesPrivees = (chatKeys) => [...new Set(chatKeys.filter(
  (key) => typeof key === 'string' && key && !key.startsWith('group:') && !key.endsWith('@g.us')
))];

// Clés de la conversation privée d'un membre : son numéro et son @lid.
export function clesDuMembre(db, memberId) {
  const numero = db.prepare('SELECT whatsapp_id AS v FROM members WHERE id = ?').get(memberId)?.v;
  const lid = present(db, 'hk_member_identity')
    ? db.prepare('SELECT lid_jid AS v FROM hk_member_identity WHERE member_id = ?').get(memberId)?.v
    : null;

  return clesPrivees([numero, lid]);
}

// Les lignes, dans la transaction de l'appelant. complet : effacement complet ; journal : { origine, demandePar,
// raison } pour cf_effacements.
function effacerLignes(db, { memberId, chatKeys, now, complet = false, journal = null }) {
  const keys = clesPrivees(chatKeys);
  const counts = { lines: 0, turns: 0 };

  if (present(db, 'hk_conversation_log')) {
    if (present(db, 'hk_bot_message_refs')) {
      db.prepare(`
        DELETE FROM hk_bot_message_refs WHERE log_ref IN (
          SELECT msg_ref FROM hk_conversation_log
          WHERE scope = 'private' AND conversation_member_id = ? AND msg_ref IS NOT NULL)
      `).run(memberId);
    }

    counts.lines = Number(db.prepare(`
      DELETE FROM hk_conversation_log
      WHERE scope = 'private' AND conversation_member_id = ?
    `).run(memberId).changes);
  }

  if (present(db, 'agent_turns')) {
    const remove = db.prepare('DELETE FROM agent_turns WHERE chat_key = ?');

    for (const key of keys) counts.turns += Number(remove.run(key).changes);
  }

  // Dates d'absence (E04) : sans absence déclarée, rien n'est touché ni compté.
  const absences = effacerAbsencesDuMembre(db, { membreId: memberId, stamp: now.toISOString() });

  if (absences && present(db, 'hk_tool_actions') && keys.length) {
    db.prepare(`
      UPDATE hk_tool_actions SET result_json = '{}'
      WHERE tool_name IN (${ABSENCE_TOOL_NAMES.map(() => '?').join(', ')})
        AND owner_jid IN (${keys.map(() => '?').join(', ')}) AND result_json != '{}'
    `).run(...ABSENCE_TOOL_NAMES, ...keys);
  }

  // Recherches de remplaçant (E04) : la date « jusqu'à quand » et toute clé qui garde l'identifiant de la conversation.
  const remplacements = effacerRemplacementsDuMembre(db, { membreId: memberId });

  // Agent proactif : demandes, réveils, décisions.
  const demandes = effacerAgentDuMembre(db, { memberId, keys, stamp: now.toISOString() });
  const habitudes = effacerPlanningDuMembre(db, { memberId, stamp: now.toISOString() });
  // Après le reste : ces lignes changent de clé et de propriétaire.
  const technique = complet ? effacerTechnique(db, inventaireTechnique(db, { memberId, keys, now })) : null;

  if (present(db, 'hk_erase_request')) {
    db.prepare('DELETE FROM hk_erase_request WHERE member_id = ?').run(memberId);
  }

  if (present(db, 'hk_erasure_log')) {
    db.prepare(`
      INSERT INTO hk_erasure_log
        (member_id, happened_at, conversation_lines, turns, voice_files, absences)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(memberId, now.toISOString(), counts.lines, counts.turns, absences);
  }

  if (absences) counts.absences = absences;

  if (remplacements) counts.remplacements = remplacements;

  if (demandes) counts.demandes = demandes;

  if (habitudes) counts.habitudes = habitudes;

  if (technique) counts.technique = technique;

  // E06 : les messages du foyer préparés pour cette personne et le numéro gardé avec un mouvement.
  const foyer = complet ? effacerFoyerDuMembre(db, { memberId, stamp: now.toISOString() }) : 0;

  if (foyer) counts.foyer = foyer;

  if (complet && journal && present(db, 'cf_effacements')) {
    db.prepare(`
      INSERT INTO cf_effacements (cle, member_id, demande_par, origine, raison, le, comptes_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(`${journal.origine}:${memberId}:${now.toISOString()}`, memberId, journal.demandePar ?? null,
      journal.origine, journal.raison, now.toISOString(), JSON.stringify(counts));
  }

  return counts;
}

// Vide le journal d'écriture anticipée, qui garde des copies des pages.
export function viderJournalEcriture(db) {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // Base occupée : fait au prochain point de contrôle.
  }
}

// Effacement en base, en une transaction. chatKeys : clés de SA conversation
// privée (son numéro et son @lid vérifié), jamais une clé de groupe.
function eraseRows(db, options) {
  let counts;

  // Les lignes supprimées sont remplacées par des zéros dans le fichier.
  db.exec('PRAGMA secure_delete = ON');
  db.exec('BEGIN IMMEDIATE');

  try {
    counts = effacerLignes(db, options);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  viderJournalEcriture(db);

  return counts;
}

// Effacement complet d'un membre hors de la conversation : départ d'un membre (E06, origine « depart ») ou commande
// d'administration (« admin »). Retourne { fait: false, motif: 'eteint' } si effacement_complet est éteinte, sinon
// { fait: true, comptes }.
//  - demandePar : id du membre à l'origine, null si lancé depuis le PC ; raison : obligatoire, sans contenu privé.
//  - transaction : false si l'appelant a déjà ouvert la sienne (BEGIN IMMEDIATE) ; il la valide lui-même.
//  - simulation : true fait tout le travail même fonction éteinte, pour un aperçu que l'appelant DOIT annuler
//    (transaction: false, puis ROLLBACK).
export function effacerMembre(db, {
  memberId, origine, demandePar = null, raison, now = new Date(), transaction = true, simulation = false
}) {
  if (!simulation && !completeErasureOn(db)) return { fait: false, motif: 'eteint' };
  if (simulation && transaction) throw new Error('Un aperçu se fait dans la transaction de l\'appelant.');
  if (!ORIGINES.includes(origine)) throw new Error('Origine d\'effacement inconnue.');
  if (typeof raison !== 'string' || !raison.trim()) throw new Error('Une raison est obligatoire.');

  if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) {
    throw new Error('Membre inconnu.');
  }

  const options = {
    memberId, chatKeys: clesDuMembre(db, memberId), now, complet: true,
    journal: simulation ? null : { origine, demandePar, raison: raison.trim() }
  };

  return { fait: true, comptes: transaction ? eraseRows(db, options) : effacerLignes(db, options) };
}

// Message privé d'un membre vérifié. Retourne null si le message ne concerne
// pas l'effacement (la demande en cours est alors abandonnée), sinon
// { reply, erased }. eraseVoice() supprime ses vocaux gardés et en retourne le
// nombre ; il n'est appelé qu'après l'effacement en base.
export function handleErasure(db, {
  text, memberId, chatKeys, voice = false, now = new Date(), eraseVoice = () => 0
}) {
  if (!Number.isSafeInteger(memberId)) return null;

  const kind = classifyErasure(text);
  const row = db.prepare(
    'SELECT requested_at FROM hk_erase_request WHERE member_id = ?'
  ).get(memberId);
  const age = row ? now.getTime() - Date.parse(row.requested_at) : NaN;
  const pending = age >= 0 && age <= CONFIRM_TTL_MS;
  const forget = () => db.prepare(
    'DELETE FROM hk_erase_request WHERE member_id = ?'
  ).run(memberId);

  if (kind === 'confirm' && pending) {
    if (voice) return { reply: ERASE_TEXTS.writeConfirm, erased: false };

    const counts = eraseRows(db, {
      memberId, chatKeys, now, complet: completeErasureOn(db),
      journal: { origine: 'membre', demandePar: memberId, raison: 'demandé par écrit en privé' }
    });
    const files = eraseVoice();

    if (files) {
      db.prepare(`
        UPDATE hk_erasure_log SET voice_files = ?
        WHERE id = (SELECT MAX(id) FROM hk_erasure_log WHERE member_id = ?)
      `).run(files, memberId);
    }

    return {
      reply: counts.absences ? ERASE_TEXTS.doneAbsences : ERASE_TEXTS.done,
      erased: true,
      counts: { ...counts, voice: files }
    };
  }

  if (row) forget();

  // « oui efface mes données » sans demande en cours : on repart de la demande.
  if (kind === 'request' || (kind === 'confirm' && /donn/i.test(foldText(text)))) {
    if (voice) return { reply: ERASE_TEXTS.writeRequest, erased: false };

    db.prepare(
      'INSERT INTO hk_erase_request (member_id, requested_at) VALUES (?, ?)'
    ).run(memberId, now.toISOString());

    return {
      reply: absencesAEffacer(db, memberId) ? ERASE_TEXTS.confirmAbsences : ERASE_TEXTS.confirm,
      erased: false
    };
  }

  if (kind === 'refuse' && pending) return { reply: ERASE_TEXTS.cancelled, erased: false };

  return null;
}
