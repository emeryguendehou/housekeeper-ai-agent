/**
 * Transport de PRODUCTION (phase 4) : envoie les livraisons préparées par
 * engine/notification_manager.py prepare-production (table nm_delivery,
 * clés prod: uniquement ; les clés test: restent à testOutboxSender.js).
 *
 * HOUSEKEEPER_DELIVERY_MODE = off (défaut) | simulate | live
 *   off      : rien ;
 *   simulate : contrôles complets, journal « simulated », aucun envoi,
 *              aucun changement d'état des livraisons ;
 *   live     : envoi réel.
 * HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED / _GROUP_ENABLED : false par défaut.
 *
 * Garanties :
 * - fenêtre 10:00-21:00 (Europe/Paris), jamais un jour passé (expiration) ;
 * - heure de départ « pas avant » par livraison (notBefore, règle dérivée du
 *   type et du jour, aucune colonne dans nm_delivery) : un rappel du lundi
 *   au vendredi ne part pas avant 18:00, un rappel du samedi ou du dimanche
 *   et tous les autres messages pas avant 10:00. Une livraison qui attend
 *   son heure reste planned, sans journal ni écartement ; la pause générale,
 *   la fin de fenêtre (21:00) et l'expiration le jour même sont inchangées ;
 * - écart entre deux messages au MÊME destinataire :
 *   au moins RECIPIENT_GAP_MINUTES (10 par défaut, 0 pour désactiver,
 *   variable HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES) entre le message
 *   précédent et le suivant. Le destinataire est le groupe, ou le membre
 *   (la conversation privée). L'écart se mesure sur nm_delivery.sent_at des
 *   messages déjà partis le MÊME jour, donc aussi après un redémarrage de
 *   l'agent, sans colonne nouvelle. Un message qui doit attendre reste
 *   planned, sans écriture ni journal (comme l'heure « pas avant ») ; l'ordre
 *   d'un destinataire est celui de la file (présentation, répartition,
 *   rappel). Règle prudente pour un envoi ambigu (ou réservé) : il ne compte
 *   PAS comme « parti », donc il ne libère pas le suivant ; tous les
 *   messages suivants du même destinataire attendent, planned, ce même jour,
 *   que l'administrateur règle l'ambiguïté (comms_admin delivery-resolve) ou
 *   que le jour passe (expiration). Destinataires différents : 3 s entre deux
 *   envois, comme avant ;
 * - boucle de 60 s, une seule instance (bail nm_sender_lease) ;
 * - au démarrage, reserved -> ambiguous (envoi peut-être parti) ;
 * - contrôles sous BEGIN IMMEDIATE : tâches (non annulées, empreinte,
 *   actives pour un rappel), identité vérifiée + private_delivery_enabled
 *   pour l'individuel, préférences (reminderPolicy.js) si preference_applies ;
 * - réservation durable AVANT l'envoi, messageId généré d'avance ;
 * - exception à l'envoi = ambiguous, jamais de renvoi automatique ;
 * - 3 s entre deux envois à des destinataires différents, groupe d'abord,
 *   présentation avant le reste ;
 * - intro_sent_at renseigné après le succès d'une présentation ;
 * - rappel partiel : si une partie seulement des tâches d'un rappel a été
 *   déclarée faite depuis la préparation, le texte envoyé est celui que
 *   Python a précalculé pour les tâches encore ouvertes
 *   (nm_delivery_variant) ; la livraison est mise à jour (task_ids,
 *   empreinte, texte) dans la même transaction que la réservation, journal
 *   « refreshed / partial_done ». Aucune variante : rappel écarté
 *   (task_not_active), comme avant. Toutes les tâches faites : écarté ;
 * - arrêt d'urgence : hk_settings.delivery_paused (comms_admin pause) ;
 * - pause demandée par une personne (noyau/demandes.js, fonction « demandes », éteinte par défaut) : ses messages
 *   privés sont écartés (motif pause), jamais marqués envoyés ; la présentation part quand même ;
 * - journal sans texte ni numéro (clé, type, événement, raison) ;
 * - salutation et mentions ajoutées à l'envoi seulement (greeting.js) : le
 *   texte stocké, les clés et les empreintes ne changent pas ;
 * - passe « obligations » (phase 6, E6 et E8, obligationOutbox.js) : après
 *   les livraisons du grand ménage, dans le même tick, les livraisons de la
 *   table additive ob_delivery (volets). Fermée par défaut (interrupteurs
 *   en base), isolée par un
 *   try/catch : elle ne peut ni retarder ni empêcher un envoi du grand
 *   ménage. L'écart de 10 minutes par destinataire compte aussi les envois
 *   d'obligations du même jour ;
 * - passe « annonce » (P16, doneAnnounce.js) : après les obligations, un
 *   message groupé des tâches déclarées faites en privé. Fermée par défaut
 *   (interrupteur announce.done), isolée ; l'écart de 10 minutes du groupe la
 *   compte aussi ;
 * - passe « bilan » (P13, weeklyDigest.js) : en dernier, le bilan du dimanche.
 *   Fermée par défaut (interrupteurs digest.weekly et digest.monthly),
 *   isolée ; l'écart de 10 minutes du groupe la compte aussi ;
 * - jours de fête (E02 story 2.2, joursSilence.js) : si la fonction
 *   silence_fetes est allumée et que les règles listent le jour (messages.silence),
 *   les livraisons du grand ménage sont écartées (motif jour_de_fete), seules
 *   les réponses d'échange (agreement_*) passent dans les obligations, l'annonce
 *   et le bilan ne tournent pas. Rien n'est rattrapé le jour parlant suivant ;
 * - regroupement (E02 story 2.6, regroupement.js, fonction « regroupement » éteinte par défaut) : tout ce qui est dû au
 *   même destinataire au même moment (matin avant 12 h, soir de 18 h à 18 h 59) part en UN message, composé à partir des
 *   textes existants. Les lignes des deux tables partagent le même message_id, gardent leur clé, leur statut et leurs
 *   contrôles ; la passe tourne juste avant la boucle du grand ménage, hors jour de fête. Une ligne attend l'heure de
 *   sa voisine du même moment, sans écriture. Moins de deux lignes valides, texte de plus de 1500 caractères ou avec un
 *   deux-points : la voie normale reprend (un message par ligne). Envoi échoué : toutes les lignes ambiguous, jamais de
 *   renvoi. Fonction éteinte ou sans ligne : rien ne change ;
 * - agent proactif (noyau/retenue.js et noyau/envoiAgent.js, fonction agent_proactif et cible « actif » dans
 *   ag_pilotage) : pour une cible « actif » seulement, ses lignes attendent la décision de la boucle (retenue de 30
 *   minutes au plus, motifs agent_*) ; une décision « envoyer » valide devient UN message (lignes ob:agent:decision:<id>,
 *   type agent_message) dont les lignes couvertes finissent « sent » avec le même message_id, après que les garde-fous
 *   ont été rejoués sous verrou ; une décision « se_taire » écarte (skipped, motif tu_par_agent) les seuls rappels
 *   répétés et initiatives. Un refus, un délai dépassé ou un modèle en panne : les lignes partent avec leur texte fixe,
 *   comme avant. Aucune cible « actif » (ou fonction éteinte, ou envoi pas « live ») : aucune différence avec avant.
 */

import { basculeActive } from './tours/lecture.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { withBundleDoneButtons, withDoneButtons } from './doneButtons.js';
import { createDoneAnnouncer } from './doneAnnounce.js';
import { CADENCE_AVANCEMENT, declaredRecently, reminderCadence } from './completionFlow.js';
import { greetDelivery, readParticipants } from './greeting.js';
import { jourDeSilence, MOTIF_SILENCE } from './joursSilence.js';
import { problemeVacances } from './vacancesEnvoi.js';
import { AGREEMENT_KINDS, createObligationOutbox } from './obligationOutbox.js';
import { preparerPartiels, preparerRelances } from './aspirateurJourMeme.js';
import { evaluate as evaluatePolicy } from './reminderPolicy.js';
import { heuresEnvoi } from './reglesFoyer.js';
import { KIND_MESSAGE_AGENT, MOTIF_PAUSE, noterEnvoi, retenuParPause } from './noyau/demandes.js';
import {
  LIMITE_CHOIX, MOTIF_AGENT, MOTIF_TU, silenceRevu, OBLIGATION_AGENT, cibleDeLigne, ciblesActives, cleEnvoi, decisionsDuJour,
  departDe, estObligatoire, ligneParCle, pilotageActif, retenueAgent
} from './noyau/retenue.js';
import {
  MOTIF_REGROUPE, TABLE_NM, TABLE_OB, attenteRegroupement, composerCorps, groupesDuJour, regroupable,
  regroupementAllume, repartitionRetenue, texteDuMessage
} from './regroupement.js';
import { createDigestSender } from './weeklyDigest.js';

const DB_FILE = '/app/data/housekeeper.sqlite';

// Regroupement : sortie d'une transaction sans rien écrire (rollback), avec la raison. Jamais une erreur de fonctionnement.
class SansEnvoi extends Error {
  constructor(resultat) {
    super('sans envoi');
    this.resultat = resultat;
  }
}

export const DELIVERY_MODES = Object.freeze(['off', 'simulate', 'live']);

export const SUPPORTED_KINDS = Object.freeze([
  'cleaning_announcement',
  'introduction',
  'cleaning_assignment',
  'cleaning_reminder'
]);

export const WINDOW_START = '10:00';
export const WINDOW_END = '21:00';
export const WEEKDAY_REMINDER_START = '18:00';

// Écart minimal entre deux messages au même destinataire (minutes). 
// Une personne ne lit pas plusieurs messages d'un coup.
// Règle jumelle : notification_manager.RECIPIENT_GAP_MINUTES (aperçu) ; cas
// partagés : tests/fixtures/delivery_recipient_gap_cases.json.
export const RECIPIENT_GAP_MINUTES = 10;
export const RECIPIENT_GAP_ENV = 'HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES';
export const RECIPIENT_GAP_MAX_MINUTES = 120;

const ACTIVE_TASK = new Set(['pending', 'in_progress']);
const PHONE_JID = /^\d{8,15}@s\.whatsapp\.net$/;

// Statuts d'identité qui autorisent l'envoi privé (comme comms_admin.py).
export const DELIVERY_STATUSES = Object.freeze(['configured', 'verified']);
const GROUP_JID = /^\d+(-\d+)?@g\.us$/;
const LEASE_MS = 3 * 60 * 1000;
const MAX_BODY = 1500;

const REQUIRED_TABLES = [
  'nm_delivery',
  'nm_delivery_log',
  'nm_sender_lease',
  'hk_settings',
  'hk_member_identity',
  'members',
  'tm_tasks'
];

// ============================================================
// OUTILS
// ============================================================

function parisParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value])
  );

  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`
  };
}

export function parisDay(date) {
  return parisParts(date).day;
}

// Heures d'envoi du jour : celles du code ci-dessus, ou celles des règles du foyer (fonction
// regles_source_unique). Jumelle de notification_manager.heures_envoi.
export function heuresDuJour(jour) {
  return heuresEnvoi(jour, {
    debut: WINDOW_START, fin: WINDOW_END, semaine: WEEKDAY_REMINDER_START, week_end: WINDOW_START
  });
}

export function inWindow(date) {
  const { day, time } = parisParts(date);
  const { debut, fin } = heuresDuJour(day);

  return time >= debut && time < fin;
}

// Heure de départ « pas avant » (HH:MM, Europe/Paris) d'une livraison :
// port fidèle de notification_manager.not_before (Python), cas partagés
// dans tests/fixtures/delivery_not_before_cases.json. Fermé en cas de doute :
// un jour illisible lève une erreur, rien ne part.
export function notBefore(kind, deliveryDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deliveryDay ?? '');

  if (!match) throw new Error('Jour de livraison invalide.');

  const heures = heuresDuJour(deliveryDay);

  if (kind === 'cleaning_reminder') {
    // 0 = dimanche ... 6 = samedi ; le calcul en UTC évite tout décalage.
    const weekday = new Date(
      Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    ).getUTCDay();

    return weekday >= 1 && weekday <= 5 ? heures.semaine : heures.week_end;
  }

  return heures.debut;
}

// La livraison a-t-elle atteint son heure de départ (heure de Paris) ?
export function startReached(row, date) {
  return parisParts(date).time >= notBefore(row.kind, row.delivery_day);
}

// Écart entre deux messages au même destinataire, en minutes. Variable
// absente ou vide : 10. Entier de 0 à 120 : cette valeur (0 désactive).
// Valeur illisible : 10 aussi, avec invalid = true (signalé au démarrage) :
// une faute de frappe dans .env ne doit ni arrêter l'agent ni supprimer
// l'écart. Port jumeau : notification_manager.recipient_gap_minutes.
export function recipientGapOptions(env = process.env) {
  const raw = env[RECIPIENT_GAP_ENV];

  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { minutes: RECIPIENT_GAP_MINUTES, invalid: false };
  }

  const text = String(raw).trim();

  if (/^[0-9]{1,3}$/.test(text) && Number(text) <= RECIPIENT_GAP_MAX_MINUTES) {
    return { minutes: Number(text), invalid: false };
  }

  return { minutes: RECIPIENT_GAP_MINUTES, invalid: true };
}

function toMinutes(hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number);

  return hours * 60 + minutes;
}

function toHhmm(total) {
  const hours = String(Math.floor(total / 60)).padStart(2, '0');
  const minutes = String(total % 60).padStart(2, '0');

  return `${hours}:${minutes}`;
}

// Heures de départ théoriques des messages d'UN destinataire un même jour,
// dans l'ordre d'envoi : le premier à son heure « pas avant », chacun des
// suivants à la plus tardive de son heure « pas avant » et de l'heure du
// précédent + l'écart. inWindow = false : l'heure atteint la fin de fenêtre
// (21:00), le message ne partirait pas ce jour-là. Prévision à la minute, sans
// aucune lecture de la base ; l'envoi réel, lui, se mesure sur sent_at.
// Port jumeau : notification_manager.planned_send_times.
export function plannedSendTimes(items, gapMinutes) {
  const result = [];
  let previous = null;

  for (const item of items) {
    const start = toMinutes(notBefore(item.kind, item.delivery_day));
    const earliest = previous === null ? start : previous + gapMinutes;
    const at = Math.max(start, earliest);

    result.push({
      at: toHhmm(at),
      delayed: previous !== null && earliest > start,
      inWindow: at < toMinutes(heuresDuJour(item.delivery_day).fin)
    });
    previous = at;
  }

  return result;
}

// Jour d'échéance local, comme scheduler.local_day (Python).
export function localDueDay(value) {
  if (typeof value !== 'string' || !value) {
    throw new Error('Échéance absente.');
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }

  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error('Horodatage sans fuseau.');
  }

  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Échéance invalide.');
  }

  return parisDay(parsed);
}

// Empreinte partagée avec notification_manager.task_fingerprint.
export function taskFingerprint(tasks) {
  const rows = tasks
    .map((task) => [
      task.id,
      task.task_code,
      task.assigned_to,
      localDueDay(task.due_at)
    ])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  return createHash('sha256')
    .update(JSON.stringify(rows), 'utf8')
    .digest('hex');
}

export function newMessageId() {
  return `3EB0${randomBytes(10).toString('hex').toUpperCase()}`;
}

function flag(env, name) {
  const value = env[name];

  if (value === undefined || value === '') return false;
  if (value === 'true') return true;
  if (value === 'false') return false;

  throw new Error(`${name} doit valoir true ou false.`);
}

export function deliveryOptions(env = process.env) {
  const mode = (env.HOUSEKEEPER_DELIVERY_MODE || 'off').trim();

  if (!DELIVERY_MODES.includes(mode)) {
    throw new Error(
      'HOUSEKEEPER_DELIVERY_MODE doit valoir off, simulate ou live.'
    );
  }

  return {
    mode,
    privateEnabled: flag(env, 'HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED'),
    groupEnabled: flag(env, 'HOUSEKEEPER_DELIVERY_GROUP_ENABLED')
  };
}

// ============================================================
// TRANSPORT
// ============================================================

export function createProductionOutboxSender({
  sendMessage,
  isConnected,
  groupJid,
  dbFile = DB_FILE,
  env = process.env,
  clock = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  intervalMs = 60_000,
  spacingMs = 3_000,
  instanceId = randomUUID(),
  logger = console,
  openDatabase = null,
  obligationsFile = undefined,
  announceFile = undefined,
  digestConfigFile = undefined,
  // Participants du groupe (lecture seule), pour les mentions des messages
  // du groupe. Absent : les prénoms restent en clair.
  groupParticipants = null
}) {
  const options = deliveryOptions(env);
  const gap = recipientGapOptions(env);
  const gapMs = gap.minutes * 60_000;

  if (options.mode !== 'off') {
    if (typeof sendMessage !== 'function') {
      throw new TypeError('Transport WhatsApp indisponible.');
    }

    if (options.groupEnabled && !GROUP_JID.test(groupJid || '')) {
      throw new Error('Identifiant du groupe WhatsApp invalide.');
    }
  }

  let running = false;
  let timer = null;
  let startupDone = false;
  let warnedTables = false;
  const simulated = new Set();
  const deferred = new Set();
  // Regroupement (E02 story 2.6) : lignes d'un message regroupé simulé ce tick (simulation seulement, pour ne pas les
  // simuler une par une), et refus déjà dits (console seulement, une fois par cause).
  const bundledKeys = new Set();
  const bundleSimulated = new Set();
  const bundleNoted = new Set();

  function log(event, details = {}) {
    // Jamais de texte de message ni de numéro.
    logger.log(`📮 Transport production : ${event}`, JSON.stringify(details));
  }

  // Annonce des tâches déclarées faites en privé (P16) : inerte sans
  // l'interrupteur announce.done.
  const announcer = createDoneAnnouncer({
    env,
    options,
    gapMs,
    groupJid,
    sendMessage,
    isConnected,
    clock,
    log,
    groupParticipants,
    tickMs: intervalMs,
    configFile: announceFile,
    helpers: { parisParts, inWindow, newMessageId, transaction, paused }
  });

  // Bilan du dimanche (P13) : inerte sans les interrupteurs digest.*.
  const digest = createDigestSender({
    env,
    options,
    gapMs,
    groupJid,
    sendMessage,
    isConnected,
    clock,
    log,
    groupParticipants,
    configFile: digestConfigFile,
    obligationsFile,
    helpers: { parisParts, inWindow, newMessageId, transaction, paused }
  });

  // Passe des obligations (volets) : inerte sans interrupteur en base.
  const obligations = createObligationOutbox({
    env,
    options,
    gapMs,
    groupJid,
    sendMessage,
    isConnected,
    clock,
    sleep,
    spacingMs,
    instanceId,
    log,
    groupParticipants,
    configFile: obligationsFile,
    extraPrior: (db, row) => [
      ...announcer.priorForGroup(db, row),
      ...digest.priorForGroup(db, row)
    ],
    // Regroupement : une ligne d'obligation attend le reste de son moment (aucune attente fonction éteinte).
    holdFor: (db, row, now) => waitForBundle(db, TABLE_OB, row, now),
    // Agent proactif : une ligne d'une cible « actif » attend la décision de la boucle (aucune attente sinon).
    agentHold: (db, row, now) => waitForAgent(db, TABLE_OB, row, now),
    helpers: {
      parisParts,
      inWindow,
      newMessageId,
      transaction,
      paused,
      deliveryStatuses: DELIVERY_STATUSES,
      phoneJid: PHONE_JID
    }
  });

  // Une erreur de la passe des obligations ne remonte jamais : le grand
  // ménage n'en est ni retardé ni empêché.
  function guardObligations(step, work) {
    try {
      return work();
    } catch (error) {
      log('erreur locale (obligations)', { step, error: error?.name || 'Error' });
      return null;
    }
  }

  // Même isolement pour l'annonce.
  function guardAnnounce(step, work) {
    try {
      work();
    } catch (error) {
      log('erreur locale (annonce)', { step, error: error?.name || 'Error' });
    }
  }

  // Message qui attend l'écart avec le précédent : une ligne de console par
  // clé et par raison, jamais d'écriture en base.
  function noteDeferred(row, hold) {
    const tag = `${row.delivery_key}|${hold.reason}`;

    if (deferred.has(tag)) return;

    deferred.add(tag);
    log('envoi différé', {
      key: row.delivery_key, kind: row.kind, reason: hold.reason
    });
  }

  async function open() {
    if (openDatabase) return openDatabase(dbFile);

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    // Après la bascule, les revérifications avant envoi lisent les tours neufs.
    basculeActive(db);

    return db;
  }

  function transaction(db, work) {
    db.exec('BEGIN IMMEDIATE');

    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
      throw error;
    }
  }

  function addLog(db, key, event, reason, nowIso) {
    db.prepare(`
      INSERT INTO nm_delivery_log (delivery_key, event, reason, happened_at)
      VALUES (?, ?, ?, ?)
    `).run(key, event, reason ?? null, nowIso);
  }

  function tablesReady(db) {
    const found = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all().map((row) => row.name)
    );

    return REQUIRED_TABLES.every((name) => found.has(name));
  }

  function acquireLease(db, now) {
    return transaction(db, () => {
      const lease = db.prepare(
        'SELECT instance_id, expires_at FROM nm_sender_lease WHERE id = 1'
      ).get();

      if (
        lease &&
        lease.instance_id !== instanceId &&
        new Date(lease.expires_at).getTime() > now.getTime()
      ) {
        return false;
      }

      const expires = new Date(now.getTime() + LEASE_MS).toISOString();

      db.prepare(`
        INSERT INTO nm_sender_lease (id, instance_id, expires_at)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          instance_id = excluded.instance_id,
          expires_at = excluded.expires_at
      `).run(instanceId, expires);

      return true;
    });
  }

  function recoverReserved(db, nowIso) {
    return transaction(db, () => {
      const rows = db.prepare(
        `SELECT delivery_key FROM nm_delivery WHERE status = 'reserved'`
      ).all();

      for (const row of rows) {
        db.prepare(`
          UPDATE nm_delivery
          SET status = 'ambiguous', status_reason = 'interrupted',
              updated_at = ?
          WHERE delivery_key = ? AND status = 'reserved'
        `).run(nowIso, row.delivery_key);

        addLog(db, row.delivery_key, 'ambiguous', 'interrupted', nowIso);
      }

      return rows.map((row) => row.delivery_key);
    });
  }

  function expirePast(db, today, nowIso) {
    return transaction(db, () => {
      const rows = db.prepare(`
        SELECT delivery_key FROM nm_delivery
        WHERE status = 'planned' AND delivery_day < ?
      `).all(today);

      for (const row of rows) {
        db.prepare(`
          UPDATE nm_delivery
          SET status = 'expired', status_reason = 'day_passed',
              updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(nowIso, row.delivery_key);

        addLog(db, row.delivery_key, 'expired', 'day_passed', nowIso);
      }

      return rows.length;
    });
  }

  function paused(db) {
    const row = db.prepare(
      `SELECT value FROM hk_settings WHERE name = 'delivery_paused'`
    ).get();

    // Fermé par défaut : seule la valeur 'false' autorise l'envoi.
    return !row || row.value !== 'false';
  }

  // Variante précalculée (Python) pour les tâches encore ouvertes d'un
  // rappel ; null si absente, table absente ou incohérente.
  function partialVariant(db, row, open) {
    const present = db.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'nm_delivery_variant'
    `).get();

    if (!present) return null;

    const wanted = open.map((task) => task.id).sort();
    let expected;

    try {
      expected = taskFingerprint(open);
    } catch {
      return null;
    }

    const rows = db.prepare(`
      SELECT task_ids, fingerprint, body FROM nm_delivery_variant
      WHERE delivery_key = ?
    `).all(row.delivery_key);

    for (const candidate of rows) {
      let ids;

      try {
        ids = JSON.parse(candidate.task_ids);
      } catch {
        continue;
      }

      if (
        Array.isArray(ids) &&
        ids.length === wanted.length &&
        [...ids].sort().every((id, i) => id === wanted[i]) &&
        candidate.fingerprint === expected &&
        typeof candidate.body === 'string' &&
        candidate.body.trim() &&
        candidate.body.length <= MAX_BODY
      ) {
        return {
          task_ids: candidate.task_ids,
          fingerprint: candidate.fingerprint,
          body: candidate.body
        };
      }
    }

    return null;
  }

  // Contrôles d'une livraison ; retourne { jid, variant } ou { skip: raison }.
  function check(db, row, today) {
    let variant = null;

    if (!row.delivery_key.startsWith('prod:')) {
      return { skip: 'not_production_key' };
    }

    if (!SUPPORTED_KINDS.includes(row.kind)) {
      return { skip: 'kind_not_supported' };
    }

    if (row.delivery_day !== today) {
      return { skip: 'not_today' };
    }

    if (
      typeof row.body !== 'string' ||
      !row.body.trim() ||
      row.body.length > MAX_BODY
    ) {
      return { skip: 'invalid_body' };
    }

    let ids;

    try {
      ids = JSON.parse(row.task_ids);
    } catch {
      return { skip: 'invalid_tasks' };
    }

    if (!Array.isArray(ids)) return { skip: 'invalid_tasks' };

    if (row.kind === 'introduction' ? ids.length !== 0 : ids.length === 0) {
      return { skip: 'invalid_tasks' };
    }

    if (ids.length) {
      basculeActive(db);

      const tasks = ids.map((id) => db.prepare(`
        SELECT id, task_code, assigned_to, due_at, status
        FROM tm_tasks WHERE id = ?
      `).get(id));

      if (tasks.some((task) => !task)) return { skip: 'task_missing' };

      if (tasks.some((task) => task.status === 'cancelled')) {
        return { skip: 'task_cancelled' };
      }

      let fingerprint;

      try {
        fingerprint = taskFingerprint(tasks);
      } catch {
        return { skip: 'invalid_tasks' };
      }

      if (fingerprint !== row.fingerprint) {
        return { skip: 'tasks_changed' };
      }

      // Rappels selon l'avancement (E02 story 2.5) : une déclaration du membre la veille ou le jour
      // même annule le rappel déjà préparé, avant tout calcul du texte réduit. Fonction éteinte : rien.
      if (row.kind === 'cleaning_reminder' && row.member_id !== null &&
        reminderCadence(db) === CADENCE_AVANCEMENT) {
        const who = db.prepare('SELECT name FROM members WHERE id = ?').get(row.member_id);

        if (who && declaredRecently(db, who.name, today)) return { skip: 'recent_declaration' };
      }

      if (
        row.kind === 'cleaning_reminder' &&
        tasks.some((task) => !ACTIVE_TASK.has(task.status))
      ) {
        const open = tasks.filter((task) => ACTIVE_TASK.has(task.status));
        variant = open.length ? partialVariant(db, row, open) : null;

        if (!variant) return { skip: 'task_not_active' };
      }
    }

    if (row.audience === 'group') {
      if (row.member_id !== null) return { skip: 'invalid_audience' };

      return { jid: groupJid, variant };
    }

    const member = db.prepare(`
      SELECT m.name, m.whatsapp_id, m.active,
             i.status, i.private_delivery_enabled, i.intro_sent_at
      FROM members AS m
      JOIN hk_member_identity AS i ON i.member_id = m.id
      WHERE m.id = ?
    `).get(row.member_id);

    if (!member || member.active !== 1) return { skip: 'member_inactive' };

    // E04 T5 (fonction « vacances ») : aucun message privé à une personne absente ce jour-là. Hors présentation
    // (une seule fois par personne, sans lien avec les tours). Fonction éteinte : null, rien ne change.
    if (row.kind !== 'introduction') {
      const vacances = problemeVacances(db, row, member.name, today);

      if (vacances) return { skip: vacances };
    }

    // Pause demandée par la personne (fonction « demandes ») : écarté, jamais marqué envoyé.
    if (retenuParPause(db, row, today)) return { skip: MOTIF_PAUSE };

    // Housekeeper écrit en premier : le numéro importé par l'admin
    // (configured) suffit pour l'envoi ; revoked n'est jamais utilisé.
    if (!DELIVERY_STATUSES.includes(member.status)) {
      return { skip: 'identity_not_usable' };
    }

    if (member.private_delivery_enabled !== 1) {
      return { skip: 'private_delivery_disabled' };
    }

    if (!PHONE_JID.test(member.whatsapp_id || '')) {
      return { skip: 'invalid_number' };
    }

    if (row.kind === 'introduction' && member.intro_sent_at) {
      return { skip: 'already_introduced' };
    }

    if (row.preference_applies === 1) {
      let decision;

      try {
        decision = evaluatePolicy(
          db,
          member.whatsapp_id,
          row.delivery_day,
          'cleaning_reminder'
        );
      } catch {
        return { skip: 'preference_error' };
      }

      if (!decision.send_reminder) return { skip: 'muted' };
    }

    return { jid: member.whatsapp_id, variant };
  }

  function candidates(db, today, now) {
    const rows = db.prepare(`
      SELECT * FROM nm_delivery
      WHERE status = 'planned' AND delivery_day = ?
      ORDER BY
        CASE audience WHEN 'group' THEN 0 ELSE 1 END,
        COALESCE(member_id, 0),
        CASE kind WHEN 'introduction' THEN 0 ELSE 1 END,
        priority,
        delivery_key
    `).all(today);

    // Une livraison qui n'a pas atteint son heure de départ attend, planned,
    // sans aucune écriture.
    return rows.filter((row) => (
      row.audience === 'group'
        ? options.groupEnabled
        : options.privateEnabled
    ) && startReached(row, now));
  }

  // Écart avec les messages déjà traités le même jour pour le même
  // destinataire (le groupe, ou le membre). Lecture seule ; retourne null si
  // rien n'empêche l'envoi, sinon { reason }.
  // - un message précédent ambigu (ou réservé) ne compte pas comme « parti » :
  //   on ne sait pas s'il est arrivé, donc il ne libère pas le suivant, qui
  //   attend (planned) que l'administrateur règle l'ambiguïté ;
  // - sinon, l'écart se mesure sur le sent_at le plus récent (heure d'envoi
  //   réelle) ; une heure illisible bloque (fermé en cas de doute) ;
  // - un message écarté (skipped), expiré ou encore planned ne compte pas.
  function recipientHold(db, row, now) {
    if (gapMs <= 0) return null;

    const group = row.audience === 'group';

    // Sans destinataire lisible, check() écartera la livraison.
    if (!group && (row.member_id === null || row.member_id === undefined)) {
      return null;
    }

    const nmPrior = group
      ? db.prepare(`
          SELECT status, sent_at FROM nm_delivery
          WHERE delivery_day = ? AND delivery_key != ?
            AND audience = 'group'
            AND status IN ('sent', 'ambiguous', 'reserved')
        `).all(row.delivery_day, row.delivery_key)
      : db.prepare(`
          SELECT status, sent_at FROM nm_delivery
          WHERE delivery_day = ? AND delivery_key != ?
            AND audience = 'member' AND member_id = ?
            AND status IN ('sent', 'ambiguous', 'reserved')
        `).all(row.delivery_day, row.delivery_key, row.member_id);

    // Messages d'obligations déjà partis le même jour au même destinataire
    // (vide sans interrupteur ou sans la table).
    const prior = [
      ...nmPrior,
      ...obligations.priorForNm(db, row),
      ...announcer.priorForGroup(db, row),
      ...digest.priorForGroup(db, row)
    ];

    let latest = null;

    for (const entry of prior) {
      if (entry.status !== 'sent') return { reason: 'previous_unresolved' };

      const sentAt = typeof entry.sent_at === 'string' &&
        /(Z|[+-]\d{2}:\d{2})$/.test(entry.sent_at)
        ? Date.parse(entry.sent_at)
        : NaN;

      if (!Number.isFinite(sentAt)) {
        return { reason: 'previous_time_unreadable' };
      }

      latest = latest === null ? sentAt : Math.max(latest, sentAt);
    }

    if (latest !== null && now.getTime() < latest + gapMs) {
      return { reason: 'recipient_gap' };
    }

    return null;
  }

  // ============================================================
  // REGROUPEMENT (E02 story 2.6, regroupement.js)
  // ============================================================

  // Heure de départ d'une ligne des deux tables (HH:MM).
  function departOf(table, row) {
    return table === TABLE_NM ? notBefore(row.kind, row.delivery_day) : row.not_before;
  }

  function reached(table, row, now) {
    return table === TABLE_NM
      ? startReached(row, now)
      : typeof row.not_before === 'string' && parisParts(now).time >= row.not_before;
  }

  // Simulation : l'annonce du groupe est comptée comme partie quand elle vient d'être simulée (seule, ou dans un message
  // regroupé de ce passage), pour que les répartitions privées qui l'attendent soient simulées à leur tour.
  const annonceFaite = (cle) => options.mode === 'simulate' && (bundledKeys.has(cle) || simulated.has(`${cle}|send`));

  // Une ligne attend-elle le reste de son moment, ou (une répartition privée) l'annonce du groupe ? Fonction éteinte :
  // jamais. Lecture seule : { reason } ou null.
  function waitForBundle(db, table, row, now) {
    if (bundledKeys.has(row.delivery_key)) return { reason: 'regroupement' };

    return attenteRegroupement(db, table, row, {
      jour: row.delivery_day,
      heure: parisParts(now).time,
      depart: departOf,
      membres: options.privateEnabled,
      groupe: options.groupEnabled,
      annonceFaite
    });
  }

  // Agent proactif : une ligne d'une cible « actif » attend-elle la décision de la boucle ? Seulement en envoi
  // réel, fonction allumée et cible « actif » ; sinon null et rien ne change. Lecture seule : { reason } ou null.
  function waitForAgent(db, table, row, now) {
    if (options.mode !== 'live') return null;

    return retenueAgent(db, table, row, { now, pasAvant: departOf });
  }

  function addObLog(db, key, event, reason, nowIso) {
    db.prepare(`
      INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
      VALUES (?, ?, ?, ?)
    `).run(key, event, reason ?? null, nowIso);
  }

  function addLineLog(db, table, key, event, reason, nowIso) {
    return table === TABLE_NM
      ? addLog(db, key, event, reason, nowIso)
      : addObLog(db, key, event, reason, nowIso);
  }

  const noteOnce = (tag, event, details) => {
    if (bundleNoted.has(tag)) return;

    bundleNoted.add(tag);
    log(event, details);
  };

  // Envoie en UN message les lignes d'un groupe (même destinataire, même moment). Chaque ligne passe les contrôles de son
  // transport (check du grand ménage, checkRow des obligations), réservée au fur et à mesure pour que les règles « un seul
  // par jour » et le plafond voient les lignes déjà prises. Une ligne qui ne passe pas reste planned : la voie normale la
  // traitera (écartée avec son propre motif). Moins de deux lignes valides, texte refusé, écart pas écoulé : rien n'est
  // écrit (la transaction est défaite) et la voie normale reprend.
  async function deliverBundle(db, groupe, today) {
    const participants = options.mode === 'live' && groupe.lignes[0].row.audience === 'group'
      ? await readParticipants(groupParticipants)
      : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();
    let decision;

    try {
      decision = transaction(db, () => {
        const courantes = [];

        for (const { table, row } of groupe.lignes) {
          const current = db.prepare(`SELECT * FROM ${table} WHERE delivery_key = ?`).get(row.delivery_key);

          if (current && current.status === 'planned' && regroupable(table, current)) {
            courantes.push({ table, row: current });
          }
        }

        if (courantes.length < 2) throw new SansEnvoi({ none: 'gone' });

        // Une ligne d'une cible « actif » attend la décision de l'agent : le regroupement ne la prend pas.
        if (courantes.some(({ table, row }) => waitForAgent(db, table, row, now))) throw new SansEnvoi({ none: 'agent' });

        if (courantes.some(({ table, row }) => !reached(table, row, now))) {
          throw new SansEnvoi({ none: 'early' });
        }

        // Une répartition privée attend l'annonce du groupe (dimanche) : rien n'est écrit, la voie normale la retient aussi.
        if (courantes.some(({ table, row }) => repartitionRetenue(db, table, row, { groupe: options.groupEnabled, annonceFaite }))) {
          throw new SansEnvoi({ none: 'early' });
        }

        if (jourDeSilence(db, today)) throw new SansEnvoi({ none: 'fete' });

        const hold = recipientHold(db, courantes[0].row, now);

        if (hold) throw new SansEnvoi({ held: hold });

        const acceptees = [];
        let jid = null;

        for (const ligne of courantes) {
          const { table, row: current } = ligne;
          const result = table === TABLE_NM
            ? check(db, current, today)
            : obligations.checkRow(db, current, today, now, { messageId });

          // Écartée, en attente d'un interrupteur ou sans destinataire : la ligne reste planned, sans écriture.
          if (result.skip || result.wait || !result.jid) continue;
          if (jid !== null && result.jid !== jid) continue;

          // Rappel partiel : comme deliver, la ligne prend le texte et les tâches de la variante.
          if (table === TABLE_NM && result.variant) {
            const updated = db.prepare(`
              UPDATE nm_delivery
              SET task_ids = ?, fingerprint = ?, body = ?, updated_at = ?
              WHERE delivery_key = ? AND status = 'planned'
            `).run(result.variant.task_ids, result.variant.fingerprint,
              result.variant.body, nowIso, current.delivery_key);

            if (updated.changes !== 1) continue;

            addLog(db, current.delivery_key, 'refreshed', 'partial_done', nowIso);
            current.task_ids = result.variant.task_ids;
            current.fingerprint = result.variant.fingerprint;
            current.body = result.variant.body;
          }

          const reserved = db.prepare(`
            UPDATE ${table}
            SET status = 'reserved', message_id = ?, reserved_at = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'planned'
          `).run(messageId, nowIso, nowIso, current.delivery_key);

          if (reserved.changes !== 1) continue;

          addLineLog(db, table, current.delivery_key, 'reserved', MOTIF_REGROUPE, nowIso);
          current.status = 'reserved';
          current.message_id = messageId;
          jid = result.jid;
          acceptees.push({ table, row: current });
        }

        if (acceptees.length < 2) throw new SansEnvoi({ none: 'invalid' });

        const texte = texteDuMessage(db, acceptees);

        if (texte.refus) throw new SansEnvoi({ refused: texte.refus });

        if (options.mode === 'simulate') {
          throw new SansEnvoi({ simulated: acceptees.map(({ table, row }) => ({ table, key: row.delivery_key })) });
        }

        // Salutation et mentions à l'envoi : les textes stockés ne changent pas.
        const content = withBundleDoneButtons(
          db,
          acceptees,
          acceptees[0].row.audience === 'group'
            ? greetDelivery(db, { audience: 'group', body: composerCorps(acceptees) }, participants)
            : { text: texte.texte },
          { now }
        );

        return { jid, lignes: acceptees, content };
      });
    } catch (error) {
      if (!(error instanceof SansEnvoi)) throw error;

      decision = error.resultat;
    }

    const tag = groupe.lignes.map(({ row }) => row.delivery_key).sort().join('|');

    if (decision.none) return 'none';

    if (decision.held) {
      noteDeferred({ delivery_key: `regroupement|${tag}`, kind: 'regroupement' }, decision.held);
      return 'held';
    }

    if (decision.refused) {
      noteOnce(`${tag}|${decision.refused}`, 'regroupement écarté, un message par ligne', {
        lines: groupe.lignes.length, reason: decision.refused
      });
      return 'refused';
    }

    if (decision.simulated) {
      for (const { key } of decision.simulated) bundledKeys.add(key);

      if (bundleSimulated.has(tag)) return 'simulated_again';

      bundleSimulated.add(tag);

      transaction(db, () => {
        for (const { table, key } of decision.simulated) {
          addLineLog(db, table, key, 'simulated', 'would_send_bundle', nowIso);
        }
      });

      log('simulation, envoi regroupé', { lines: decision.simulated.length });
      return 'simulated';
    }

    const meta = { lines: decision.lignes.length, kinds: decision.lignes.map(({ row }) => row.kind) };

    try {
      await sendMessage(decision.jid, decision.content, { messageId });
    } catch (error) {
      const reason = `send_error:${error?.name || 'Error'}`;

      try {
        transaction(db, () => {
          const stamp = clock().toISOString();

          for (const { table, row } of decision.lignes) {
            db.prepare(`
              UPDATE ${table}
              SET status = 'ambiguous', status_reason = ?, updated_at = ?
              WHERE delivery_key = ? AND status = 'reserved'
            `).run(reason, stamp, row.delivery_key);

            addLineLog(db, table, row.delivery_key, 'ambiguous', reason, stamp);
          }
        });
      } catch {
        // Restent reserved : passeront ambiguous au prochain démarrage.
      }

      log('envoi regroupé non confirmé, aucun renvoi', { ...meta, reason });
      return 'ambiguous';
    }

    const sentIso = clock().toISOString();

    transaction(db, () => {
      for (const { table, row } of decision.lignes) {
        db.prepare(`
          UPDATE ${table}
          SET status = 'sent', sent_at = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'reserved'
        `).run(sentIso, sentIso, row.delivery_key);

        addLineLog(db, table, row.delivery_key, 'sent', null, sentIso);
      }
    });

    log('envoyé (regroupé)', {
      ...meta, mentions: decision.content.mentions?.length ?? 0
    });
    return 'sent';
  }

  // Passe du regroupement : juste avant les envois un par un. Seulement fonction allumée.
  async function bundlePass(db, today, summary) {
    if (!regroupementAllume(db)) return;

    const now = clock();
    const pretes = () => groupesDuJour(db, today, {
      depart: departOf,
      heure: parisParts(clock()).time,
      membres: options.privateEnabled,
      groupe: options.groupEnabled,
      annonceFaite
    }).filter((groupe) => groupe.prete);

    if (!pretes().length) return;

    const resume = { sent: 0, ambiguous: 0, simulated: 0, held: 0, refused: 0 };
    const tentes = new Set();
    let obligationsPretes = null;

    // Les groupes prêts sont relus après chaque tentative : une répartition privée prête seulement une fois l'annonce
    // du groupe partie (dimanche) part dans le même passage.
    for (;;) {
      const groupe = pretes().find((candidat) => !tentes.has(`${candidat.destinataire}|${candidat.moment}`));

      if (!groupe) break;

      tentes.add(`${groupe.destinataire}|${groupe.moment}`);

      if (options.mode === 'live') {
        if (!isConnected()) break;
        if (!inWindow(clock())) break;
        if (paused(db)) break;
      }

      // Les lignes d'obligations demandent leurs tables et leur bail (le même que celui de leur passe).
      if (groupe.lignes.some(({ table }) => table === TABLE_OB)) {
        obligationsPretes ??= obligations.ready(db) && obligations.acquireLease(db, now);

        if (!obligationsPretes) continue;
      }

      const result = await deliverBundle(db, groupe, today);

      if (result === 'sent' || result === 'ambiguous') {
        resume[result] += 1;
        // 3 s entre deux envois (destinataires différents).
        await sleep(spacingMs);
      } else if (['simulated', 'held', 'refused'].includes(result)) {
        resume[result] += 1;
      }
    }

    summary.regroupement = resume;
  }

  // ============================================================
  // AGENT PROACTIF (noyau/retenue.js et noyau/envoiAgent.js)
  // ============================================================

  // Une décision « envoyer » refusée à l'envoi (ou trop vieille) : notée sur ag_decisions (repli = 1, motifs précédés de
  // « envoi. »), les lignes qu'elle couvrait partent avec leur texte fixe. Jamais d'erreur ; sans écriture possible, la
  // décision sera refusée de nouveau au passage suivant, sans rien envoyer.
  function noterRepli(db, decisionId, motifs) {
    try {
      transaction(db, () => {
        db.prepare(`
          UPDATE ag_decisions SET repli = 1, refus = ?
          WHERE id = ? AND repli = 0 AND refus IS NULL
        `).run(motifs.map((motif) => `envoi.${motif}`).join(','), decisionId);
      });
    } catch {
      // Voir ci-dessus.
    }
  }

  // Décision « se_taire » : écarte les lignes qu'elle nomme, si elles peuvent être tues (rappels répétés et initiatives).
  // Une ligne obligatoire n'est jamais écartée. Retourne le nombre de lignes écartées.
  function silenceAgent(db, cible, decision, today, decisions) {
    let ecartees = 0;

    for (const cle of decision.sujets) {
      if (silenceRevu(decisions, decision, cle)) continue;

      try {
        ecartees += transaction(db, () => {
          const nowIso = clock().toISOString();
          const trouve = pilotageActif(db, cible.cible) ? ligneParCle(db, cle) : null;

          if (!trouve) return 0;

          const { table, row } = trouve;

          if (row.status !== 'planned' || row.delivery_day !== today || cibleDeLigne(row) !== cible.cible ||
            estObligatoire(table, row)) {
            return 0;
          }

          // Écartée à son heure de départ seulement : d'ici là une réflexion plus récente peut revenir sur le silence.
          if (parisParts(clock()).time < departOf(table, row)) return 0;

          const result = db.prepare(`
            UPDATE ${table} SET status = 'skipped', status_reason = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'planned'
          `).run(MOTIF_TU, nowIso, cle);

          if (result.changes !== 1) return 0;

          addLineLog(db, table, cle, 'skipped', MOTIF_TU, nowIso);

          return 1;
        });
      } catch {
        // Reste planned : retenue jusqu'à la fin du jour, jamais envoyée.
      }
    }

    return ecartees;
  }

  // Envoie en UN message la décision « envoyer » d'une cible « actif ». Même ordre que deliverBundle : tout est vérifié et
  // réservé dans une seule transaction (les garde-fous de noyau/gardeFous.js rejoués sur des faits relus, puis chaque ligne
  // couverte contrôlée par son propre transport et réservée avec le même message_id), l'envoi vient après, jamais de
  // renvoi. Retourne none, held, refused, sent ou ambiguous.
  async function deliverAgent(db, envoi, cible, decisionLue, today) {
    const groupe = cible.memberId === null;
    // Lus avant la réservation, pour les mentions ; jamais bloquant. Pas de lecture tant que l'heure de la décision n'est
    // pas venue (ni quand elle est hors limite) : verifierEnvoi attend ou refuse avant d'avoir besoin des participants.
    const departDecision = departDe(db, decisionLue, departOf);
    const momentVenu = departDecision <= LIMITE_CHOIX && parisParts(clock()).time >= departDecision;
    const participants = groupe && momentVenu ? await readParticipants(groupParticipants) : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();
    const cle = cleEnvoi(decisionLue.id);
    const refuser = (motifs) => { throw new SansEnvoi({ refused: motifs }); };
    let decision;

    try {
      decision = transaction(db, () => {
        const verdict = envoi.verifierEnvoi(db, {
          cible,
          decisionId: decisionLue.id,
          jour: today,
          now,
          pasAvant: departOf,
          ecart: (ligne) => recipientHold(db, ligne, now),
          groupJid: groupe ? groupJid : null,
          participants,
          groupeActif: options.groupEnabled
        });

        if (verdict.rien) throw new SansEnvoi({ none: verdict.rien });
        if (verdict.attente) throw new SansEnvoi({ held: { reason: verdict.attente } });
        if (verdict.refus) refuser(verdict.refus);

        const reservees = [];

        for (const { table, row } of verdict.lignes) {
          const current = db.prepare(`SELECT * FROM ${table} WHERE delivery_key = ?`).get(row.delivery_key);

          if (!current || current.status !== 'planned') refuser(['sujet_deja_traite']);

          // Chaque ligne passe les contrôles de son transport, réservée au fur et à mesure (règles « un seul par jour »).
          const result = table === TABLE_NM
            ? check(db, current, today)
            : obligations.checkRow(db, current, today, now, { messageId });

          if (result.skip || result.wait) refuser([`ligne_${result.skip ?? result.wait}`]);
          if (result.variant) refuser(['ligne_partielle']);
          if (result.jid !== verdict.jid) refuser(['destinataire_different']);

          const prise = db.prepare(`
            UPDATE ${table}
            SET status = 'reserved', message_id = ?, reserved_at = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'planned'
          `).run(messageId, nowIso, nowIso, current.delivery_key);

          if (prise.changes !== 1) refuser(['sujet_deja_traite']);

          addLineLog(db, table, current.delivery_key, 'reserved', MOTIF_AGENT, nowIso);
          current.status = 'reserved';
          current.message_id = messageId;
          reservees.push({ table, row: current });
        }

        // Le message de l'agent lui-même : une ligne ob_delivery, réservée avec le même message_id.
        db.prepare(`
          INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref,
            body, preference_scope, priority, created_by, status, message_id, created_at, updated_at, reserved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'agent', 'reserved', ?, ?, ?, ?)
        `).run(cle, OBLIGATION_AGENT, KIND_MESSAGE_AGENT, verdict.audience, cible.memberId, today,
          verdict.depart < heuresDuJour(today).fin ? verdict.depart : toHhmm(toMinutes(heuresDuJour(today).fin) - 1), `decision|${decisionLue.id}`, verdict.decision.texte,
          OBLIGATION_AGENT, messageId, nowIso, nowIso, nowIso);
        addObLog(db, cle, 'reserved', MOTIF_AGENT, nowIso);

        return {
          jid: verdict.jid,
          lignes: reservees,
          // Boutons « fait » des lignes couvertes, comme pour un message regroupé.
          content: withBundleDoneButtons(db, reservees, verdict.contenu, { now })
        };
      });
    } catch (error) {
      if (!(error instanceof SansEnvoi)) throw error;

      decision = error.resultat;
    }

    const meta = { decision: decisionLue.id, lines: decision.lignes?.length ?? 0 };

    if (decision.none) return 'none';

    if (decision.held) {
      noteDeferred({ delivery_key: cle, kind: KIND_MESSAGE_AGENT }, decision.held);
      return 'held';
    }

    if (decision.refused) {
      noterRepli(db, decisionLue.id, decision.refused);
      log('message de l\'agent refusé, texte fixe à la place', { decision: decisionLue.id, reasons: decision.refused });
      return 'refused';
    }

    try {
      await sendMessage(decision.jid, decision.content, { messageId });
    } catch (error) {
      const reason = `send_error:${error?.name || 'Error'}`;

      try {
        transaction(db, () => {
          const stamp = clock().toISOString();

          for (const { table, row } of decision.lignes) {
            db.prepare(`
              UPDATE ${table} SET status = 'ambiguous', status_reason = ?, updated_at = ?
              WHERE delivery_key = ? AND status = 'reserved'
            `).run(reason, stamp, row.delivery_key);
            addLineLog(db, table, row.delivery_key, 'ambiguous', reason, stamp);
          }

          db.prepare(`
            UPDATE ob_delivery SET status = 'ambiguous', status_reason = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'reserved'
          `).run(reason, stamp, cle);
          addObLog(db, cle, 'ambiguous', reason, stamp);
        });
      } catch {
        // Restent reserved : passeront ambiguous au prochain démarrage.
      }

      log('message de l\'agent non confirmé, aucun renvoi', { ...meta, reason });
      return 'ambiguous';
    }

    const sentIso = clock().toISOString();

    transaction(db, () => {
      for (const { table, row } of decision.lignes) {
        db.prepare(`
          UPDATE ${table} SET status = 'sent', sent_at = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'reserved'
        `).run(sentIso, sentIso, row.delivery_key);
        addLineLog(db, table, row.delivery_key, 'sent', null, sentIso);

        if (table === TABLE_NM && row.kind === 'introduction') {
          db.prepare(`
            UPDATE hk_member_identity SET intro_sent_at = ?, updated_at = ?
            WHERE member_id = ? AND intro_sent_at IS NULL
          `).run(sentIso, sentIso, row.member_id);
        }

        // Un rappel demandé ou un message au groupe demandé : la demande est faite.
        if (table === TABLE_OB && row.kind === KIND_MESSAGE_AGENT) noterEnvoi(db, row, sentIso);
      }

      db.prepare(`
        UPDATE ob_delivery SET status = 'sent', sent_at = ?, updated_at = ? WHERE delivery_key = ? AND status = 'reserved'
      `).run(sentIso, sentIso, cle);
      addObLog(db, cle, 'sent', null, sentIso);
    });

    log('envoyé (agent)', { ...meta, mentions: decision.content.mentions?.length ?? 0 });
    return 'sent';
  }

  // Passe de l'agent : pour chaque cible « actif », ses décisions valides du jour, dans l'ordre. Seulement envoi réel et
  // fonction allumée. Le résumé n'est ajouté que si quelque chose a eu lieu.
  async function agentPass(db, today, summary) {
    if (options.mode !== 'live') return;

    const cibles = ciblesActives(db);

    if (!cibles.length) return;

    const now = clock();

    // Les lignes d'obligations demandent leurs tables et leur bail (le même que celui de leur passe).
    if (!obligations.ready(db) || !obligations.acquireLease(db, now)) return;

    const envoi = await import('./noyau/envoiAgent.js');
    const resume = { sent: 0, ambiguous: 0, held: 0, refused: 0, silenced: 0 };

    for (const cible of cibles) {
      if (cible.memberId === null ? !options.groupEnabled : !options.privateEnabled) continue;

      const decisions = decisionsDuJour(db, cible, today, cible.miseAJour);

      for (const decision of decisions) {
        if (!decision.utilisable || decision.enCours) continue;

        if (!isConnected() || !inWindow(clock()) || paused(db)) return;

        if (decision.decision === 'se_taire') {
          resume.silenced += silenceAgent(db, cible, decision, today, decisions);
          continue;
        }

        if (decision.decision !== 'envoyer' || decision.consommee) continue;

        const result = await deliverAgent(db, envoi, cible, decision, today);

        if (result === 'sent' || result === 'ambiguous') {
          resume[result] += 1;
          // 3 s entre deux envois (destinataires différents).
          await sleep(spacingMs);
        } else if (result === 'held' || result === 'refused') {
          resume[result] += 1;
        }
      }
    }

    if (Object.values(resume).some((n) => n > 0)) summary.agent = resume;
  }

  async function deliver(db, row, today) {
    // Lus avant la réservation, pour les mentions ; jamais bloquant.
    const participants = options.mode === 'live' && row.audience === 'group'
      ? await readParticipants(groupParticipants)
      : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();

    const decision = transaction(db, () => {
      const current = db.prepare(
        'SELECT * FROM nm_delivery WHERE delivery_key = ?'
      ).get(row.delivery_key);

      if (!current || current.status !== 'planned') {
        return { gone: true };
      }

      // Garde-fou sous verrou : jamais avant l'heure de départ.
      if (!startReached(current, now)) return { early: true };

      // Jour de fête (E02 story 2.2) : le message spontané est écarté, jamais
      // rattrapé ; relu sous verrou, il passe avant l'écart entre messages.
      const fete = jourDeSilence(db, today);

      // Agent proactif : la ligne d'une cible « actif » attend la décision de la boucle, relu sous verrou.
      const attenteAgent = fete ? null : waitForAgent(db, TABLE_NM, current, now);

      if (attenteAgent) return { held: attenteAgent };

      // Regroupement (E02 story 2.6) : la ligne attend le reste de son moment, relu sous verrou. Fonction éteinte : null.
      const attente = fete ? null : waitForBundle(db, TABLE_NM, current, now);

      if (attente) return { held: attente };

      // Garde-fou sous verrou : écart avec le message précédent du même
      // destinataire (même règle que dans la boucle, relue sous verrou).
      const hold = fete ? null : recipientHold(db, current, now);

      if (hold) return { held: hold };

      const result = fete ? { skip: MOTIF_SILENCE } : check(db, current, today);

      if (options.mode === 'simulate') {
        const action = result.skip ||
          (result.variant ? `send_partial:${result.variant.task_ids}` : 'send');
        const tag = `${current.delivery_key}|${action}`;
        const fresh = !simulated.has(tag);

        if (fresh) {
          simulated.add(tag);
          addLog(
            db,
            current.delivery_key,
            'simulated',
            result.skip
              ? `would_skip:${result.skip}`
              : result.variant ? 'would_send_partial' : 'would_send',
            nowIso
          );
        }

        return { simulated: true, fresh, skip: result.skip };
      }

      if (result.skip) {
        db.prepare(`
          UPDATE nm_delivery
          SET status = 'skipped', status_reason = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(result.skip, nowIso, current.delivery_key);

        addLog(db, current.delivery_key, 'skipped', result.skip, nowIso);

        return { skip: result.skip };
      }

      // Rappel partiel : la livraison prend le texte et les tâches de la
      // variante (ce qui part réellement), même transaction que la
      // réservation ; clé et idempotence inchangées.
      if (result.variant) {
        const updated = db.prepare(`
          UPDATE nm_delivery
          SET task_ids = ?, fingerprint = ?, body = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(result.variant.task_ids, result.variant.fingerprint,
          result.variant.body, nowIso, current.delivery_key);

        if (updated.changes !== 1) return { gone: true };

        addLog(db, current.delivery_key, 'refreshed', 'partial_done', nowIso);
        current.task_ids = result.variant.task_ids;
        current.fingerprint = result.variant.fingerprint;
        current.body = result.variant.body;
      }

      // Réservation durable avant l'envoi.
      db.prepare(`
        UPDATE nm_delivery
        SET status = 'reserved', message_id = ?, reserved_at = ?,
            updated_at = ?
        WHERE delivery_key = ? AND status = 'planned'
      `).run(messageId, nowIso, nowIso, current.delivery_key);

      addLog(db, current.delivery_key, 'reserved', null, nowIso);

      // Salutation et mentions à l'envoi : le texte stocké ne change pas.
      return {
        jid: result.jid,
        row: current,
        // P19 : boutons sur les rappels privés (interrupteur buttons.done).
        content: withDoneButtons(db, current, 'nm_delivery',
          greetDelivery(db, current, participants), { now })
      };
    });

    const meta = { key: row.delivery_key, kind: row.kind };

    if (decision.gone) return 'gone';
    if (decision.early) return 'early';

    if (decision.held) {
      noteDeferred(row, decision.held);
      return 'held';
    }

    if (decision.simulated) {
      if (decision.fresh) {
        log(decision.skip ? 'simulation, envoi écarté' : 'simulation, envoi', {
          ...meta, reason: decision.skip || null
        });
      }
      return decision.fresh ? 'simulated' : 'simulated_again';
    }

    if (decision.skip) {
      log('livraison écartée', { ...meta, reason: decision.skip });
      return 'skipped';
    }

    try {
      await sendMessage(
        decision.jid,
        decision.content,
        { messageId }
      );
    } catch (error) {
      const reason = `send_error:${error?.name || 'Error'}`;

      try {
        transaction(db, () => {
          db.prepare(`
            UPDATE nm_delivery
            SET status = 'ambiguous', status_reason = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'reserved'
          `).run(reason, clock().toISOString(), row.delivery_key);

          addLog(db, row.delivery_key, 'ambiguous', reason, clock().toISOString());
        });
      } catch {
        // Reste reserved : passera ambiguous au prochain démarrage.
      }

      log('envoi non confirmé, aucun renvoi', { ...meta, reason });
      return 'ambiguous';
    }

    const sentIso = clock().toISOString();

    transaction(db, () => {
      db.prepare(`
        UPDATE nm_delivery
        SET status = 'sent', sent_at = ?, updated_at = ?
        WHERE delivery_key = ? AND status = 'reserved'
      `).run(sentIso, sentIso, row.delivery_key);

      if (row.kind === 'introduction') {
        db.prepare(`
          UPDATE hk_member_identity
          SET intro_sent_at = ?, updated_at = ?
          WHERE member_id = ? AND intro_sent_at IS NULL
        `).run(sentIso, sentIso, row.member_id);
      }

      addLog(db, row.delivery_key, 'sent', null, sentIso);
    });

    log('envoyé', row.audience === 'group'
      ? { ...meta, mentions: decision.content.mentions?.length ?? 0 }
      : meta);
    return 'sent';
  }

  async function tick() {
    if (options.mode === 'off' || running) {
      return { mode: options.mode, ran: false };
    }

    running = true;
    let db;
    const summary = {
      mode: options.mode, ran: true, sent: 0, skipped: 0,
      ambiguous: 0, simulated: 0, expired: 0, recovered: 0, held: 0
    };

    bundledKeys.clear();

    try {
      db = await open();

      if (!tablesReady(db)) {
        if (!warnedTables) {
          warnedTables = true;
          log('tables absentes, comms_admin migrate requis');
        }
        return { ...summary, ran: false, reason: 'tables_missing' };
      }

      const now = clock();
      const nowIso = now.toISOString();
      const today = parisDay(now);

      if (!acquireLease(db, now)) {
        return { ...summary, ran: false, reason: 'lease_held' };
      }

      if (!startupDone) {
        const recovered = recoverReserved(db, nowIso);
        summary.recovered = recovered.length;
        startupDone = true;

        for (const key of recovered) {
          log('envoi interrompu, marqué ambiguous', { key });
        }
      }

      // Une livraison d'obligation réservée avant un redémarrage devient
      // ambiguous (une seule fois par processus, dès que les tables existent).
      guardObligations('startup', () => obligations.startup(db, nowIso));

      summary.expired = expirePast(db, today, nowIso);
      guardObligations('expire', () => obligations.expirePast(db, today, nowIso));

      // Jour de fête (E02 story 2.2, joursSilence.js) : les messages spontanés se taisent. Les livraisons
      // du grand ménage sont écartées (jour_de_fete), les obligations se limitent aux réponses d'échange,
      // l'annonce et le bilan ne tournent pas. Les réponses aux messages reçus, les ✅ et les boutons ne
      // passent pas par ce transport.
      const silence = jourDeSilence(db, today);

      if (silence) summary.silence = true;

      // Annonce : annulations relevées à chaque passage, même hors fenêtre.
      guardAnnounce('startup', () => announcer.startup(db, nowIso));
      if (!silence) guardAnnounce('prepare', () => announcer.prepare(db, now));

      // Aspirateur d'entretien le jour même (E02 story 2.7, fonction aspirateur_jour_meme) : relances du jour et rappels
      // d'un passage partiel préparés à chaque passage, même hors fenêtre, jamais un jour de fête. Fonction éteinte : rien.
      if (!silence && obligations.ready(db)) {
        guardObligations('jour_meme_relances', () => preparerRelances(db, now));
        guardObligations('jour_meme_partiels', () => preparerPartiels(db, now, { configFile: obligationsFile }));
      }
      guardAnnounce('startup_digest', () => digest.startup(db, nowIso));

      if (paused(db)) return { ...summary, reason: 'paused' };
      if (!inWindow(now)) return { ...summary, reason: 'outside_window' };

      if (options.mode === 'live' && !isConnected()) {
        return { ...summary, reason: 'disconnected' };
      }

      // Agent proactif : les décisions valides des cibles « actif » deviennent des messages, avant tout le reste,
      // jamais un jour de fête. Aucune cible « actif » : rien. Une erreur ici n'empêche rien (les lignes retenues partent
      // avec leur texte fixe quand la retenue de 30 minutes finit).
      if (!silence) {
        try {
          await agentPass(db, today, summary);
        } catch (error) {
          log('erreur locale (agent)', { error: error?.name || 'Error' });
        }
      }

      // Regroupement (E02 story 2.6) : tout ce qui est dû au même destinataire au même moment part en un message,
      // avant les envois un par un, jamais un jour de fête. Fonction éteinte : rien. Une erreur ici n'empêche rien.
      if (!silence) {
        try {
          await bundlePass(db, today, summary);
        } catch (error) {
          log('erreur locale (regroupement)', { error: error?.name || 'Error' });
        }
      }

      for (const row of candidates(db, today, now)) {
        if (options.mode === 'live') {
          if (!isConnected()) break;
          if (!inWindow(clock())) break;
          if (paused(db)) break;
        }

        // Simulation : ligne déjà simulée dans un message regroupé.
        if (bundledKeys.has(row.delivery_key)) continue;

        // Agent proactif : la ligne attend la décision de la boucle, sans écriture.
        const attenteAgent = silence ? null : waitForAgent(db, TABLE_NM, row, clock());

        if (attenteAgent) {
          noteDeferred(row, attenteAgent);
          summary.held += 1;
          continue;
        }

        // Regroupement : la ligne attend le reste de son moment, sans écriture.
        const attente = silence ? null : waitForBundle(db, TABLE_NM, row, clock());

        if (attente) {
          noteDeferred(row, attente);
          summary.held += 1;
          continue;
        }

        // Écart avec le message précédent du même destinataire : le message
        // reste planned, sans écriture ni pause de 3 s.
        const hold = silence ? null : recipientHold(db, row, clock());

        if (hold) {
          noteDeferred(row, hold);
          summary.held += 1;
          continue;
        }

        const result = await deliver(db, row, today);

        if (result === 'sent' || result === 'ambiguous') {
          summary[result] += 1;
          // 3 s entre deux envois (destinataires différents).
          await sleep(spacingMs);
        } else if (
          result === 'skipped' || result === 'simulated' || result === 'held'
        ) {
          summary[result] += 1;
        }
      }

      // Passe des obligations : après le grand ménage, isolée. Un jour de fête,
      // seuls les messages d'échange (agreement_*) peuvent partir.
      try {
        const extra = await obligations.pass(
          db, today, silence ? { seulement: AGREEMENT_KINDS } : undefined
        );

        if (extra.ran) summary.obligations = extra;
      } catch (error) {
        log('erreur locale (obligations)', {
          step: 'pass', error: error?.name || 'Error'
        });
      }

      // Annonce des tâches faites : en dernier, isolée elle aussi. Pas un jour de fête.
      if (!silence) {
        try {
          const extra = await announcer.pass(db, today);

          if (extra.ran) summary.announce = extra;
        } catch (error) {
          log('erreur locale (annonce)', {
            step: 'pass', error: error?.name || 'Error'
          });
        }
      }

      // Bilan du dimanche : après tous les autres messages, isolé. Pas un jour de fête.
      if (!silence) {
        try {
          const extra = await digest.pass(db, today);

          if (extra.ran) summary.digest = extra;
        } catch (error) {
          log('erreur locale (bilan)', {
            step: 'pass', error: error?.name || 'Error'
          });
        }
      }

      return summary;
    } catch (error) {
      log('erreur locale', { error: error?.name || 'Error' });
      return { ...summary, error: error?.name || 'Error' };
    } finally {
      if (db) {
        try { db.close(); } catch { /* fermée */ }
      }

      running = false;
    }
  }

  function start() {
    if (options.mode === 'off' || timer) return false;

    log('démarrage', {
      mode: options.mode,
      private: options.privateEnabled,
      group: options.groupEnabled,
      recipient_gap_minutes: gap.minutes,
      recipient_gap_invalid: gap.invalid
    });

    tick().catch(() => {});
    timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    timer.unref?.();

    return true;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return Object.freeze({
    mode: options.mode,
    privateEnabled: options.privateEnabled,
    groupEnabled: options.groupEnabled,
    recipientGapMinutes: gap.minutes,
    tick,
    start,
    stop
  });
}
