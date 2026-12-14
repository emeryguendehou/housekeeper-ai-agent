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
 * - journal sans texte ni numéro (clé, type, événement, raison) ;
 * - salutation et mentions ajoutées à l'envoi seulement (greeting.js) : le
 *   texte stocké, les clés et les empreintes ne changent pas ;
 * - passe « obligations » (phase 6, E6 et E8, obligationOutbox.js) : après
 *   les livraisons du grand ménage, dans le même tick, les livraisons de la
 *   table additive ob_delivery (volets). Fermée par défaut (variable
 *   HOUSEKEEPER_OBLIGATIONS_ENABLED ET interrupteurs en base), isolée par un
 *   try/catch : elle ne peut ni retarder ni empêcher un envoi du grand
 *   ménage. L'écart de 10 minutes par destinataire compte aussi les envois
 *   d'obligations du même jour ;
 * - passe « annonce » (P16, doneAnnounce.js) : après les obligations, un
 *   message groupé des tâches déclarées faites en privé. Fermée par défaut
 *   (interrupteur announce.done), isolée ; l'écart de 10 minutes du groupe la
 *   compte aussi ;
 * - passe « bilan » (P13, weeklyDigest.js) : en dernier, le bilan du dimanche.
 *   Fermée par défaut (interrupteurs digest.weekly et digest.monthly),
 *   isolée ; l'écart de 10 minutes du groupe la compte aussi.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { withDoneButtons } from './doneButtons.js';
import { createDoneAnnouncer } from './doneAnnounce.js';
import { greetDelivery, readParticipants } from './greeting.js';
import { createObligationOutbox } from './obligationOutbox.js';
import { evaluate as evaluatePolicy } from './reminderPolicy.js';
import { createDigestSender } from './weeklyDigest.js';

const DB_FILE = '/app/data/housekeeper.sqlite';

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

export function inWindow(date) {
  const { time } = parisParts(date);

  return time >= WINDOW_START && time < WINDOW_END;
}

// Heure de départ « pas avant » (HH:MM, Europe/Paris) d'une livraison :
// port fidèle de notification_manager.not_before (Python), cas partagés
// dans tests/fixtures/delivery_not_before_cases.json. Fermé en cas de doute :
// un jour illisible lève une erreur, rien ne part.
export function notBefore(kind, deliveryDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deliveryDay ?? '');

  if (!match) throw new Error('Jour de livraison invalide.');

  if (kind === 'cleaning_reminder') {
    // 0 = dimanche ... 6 = samedi ; le calcul en UTC évite tout décalage.
    const weekday = new Date(
      Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    ).getUTCDay();

    if (weekday >= 1 && weekday <= 5) return WEEKDAY_REMINDER_START;
  }

  return WINDOW_START;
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
  const end = toMinutes(WINDOW_END);
  const result = [];
  let previous = null;

  for (const item of items) {
    const start = toMinutes(notBefore(item.kind, item.delivery_day));
    const earliest = previous === null ? start : previous + gapMinutes;
    const at = Math.max(start, earliest);

    result.push({
      at: toHhmm(at),
      delayed: previous !== null && earliest > start,
      inWindow: at < end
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

  function log(event, details = {}) {
    // Jamais de texte de message ni de numéro.
    logger.log(`📮 Transport production : ${event}`, JSON.stringify(details));
  }

  // Annonce des tâches déclarées faites en privé (P16) : inerte sans la
  // variable HOUSEKEEPER_OBLIGATIONS_ENABLED=true et l'interrupteur
  // announce.done.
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

  // Bilan du dimanche (P13) : inerte sans la variable
  // HOUSEKEEPER_OBLIGATIONS_ENABLED=true et les interrupteurs digest.*.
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

  // Passe des obligations (volets) : inerte sans la variable
  // HOUSEKEEPER_OBLIGATIONS_ENABLED=true et sans interrupteur en base.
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
    // (vide sans HOUSEKEEPER_OBLIGATIONS_ENABLED ou sans la table).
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

      // Garde-fou sous verrou : écart avec le message précédent du même
      // destinataire (même règle que dans la boucle, relue sous verrou).
      const hold = recipientHold(db, current, now);

      if (hold) return { held: hold };

      const result = check(db, current, today);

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
          greetDelivery(db, current, participants), { env, now })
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

      // Annonce : annulations relevées à chaque passage, même hors fenêtre.
      guardAnnounce('startup', () => announcer.startup(db, nowIso));
      guardAnnounce('prepare', () => announcer.prepare(db, now));
      guardAnnounce('startup_digest', () => digest.startup(db, nowIso));

      if (paused(db)) return { ...summary, reason: 'paused' };
      if (!inWindow(now)) return { ...summary, reason: 'outside_window' };

      if (options.mode === 'live' && !isConnected()) {
        return { ...summary, reason: 'disconnected' };
      }

      for (const row of candidates(db, today, now)) {
        if (options.mode === 'live') {
          if (!isConnected()) break;
          if (!inWindow(clock())) break;
          if (paused(db)) break;
        }

        // Écart avec le message précédent du même destinataire : le message
        // reste planned, sans écriture ni pause de 3 s.
        const hold = recipientHold(db, row, clock());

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

      // Passe des obligations : après le grand ménage, isolée.
      try {
        const extra = await obligations.pass(db, today);

        if (extra.ran) summary.obligations = extra;
      } catch (error) {
        log('erreur locale (obligations)', {
          step: 'pass', error: error?.name || 'Error'
        });
      }

      // Annonce des tâches faites : en dernier, isolée elle aussi.
      try {
        const extra = await announcer.pass(db, today);

        if (extra.ran) summary.announce = extra;
      } catch (error) {
        log('erreur locale (annonce)', {
          step: 'pass', error: error?.name || 'Error'
        });
      }

      // Bilan du dimanche : après tous les autres messages, isolé.
      try {
        const extra = await digest.pass(db, today);

        if (extra.ran) summary.digest = extra;
      } catch (error) {
        log('erreur locale (bilan)', {
          step: 'pass', error: error?.name || 'Error'
        });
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
