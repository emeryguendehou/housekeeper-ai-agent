// P16 : annonce groupée, dans le groupe, des tâches déclarées faites en privé
//.
//
// - une déclaration privée (texte, vocal, réaction ✅, témoignage, remplacement
//   confirmé) est mise en file par noteDoneAnnounce, dans la transaction qui
//   l'enregistre ; les déclarations du groupe et les volets ne le sont pas ;
// - un seul message part 5 minutes après la dernière déclaration en attente, et
//   au plus 10 minutes après la première (config/announce.json), entre 10:00 et
//   21:00, puis la liste des tâches du grand ménage encore à faire ;
// - une annulation n'a aucun point d'accroche : la file est comparée à l'état
//   de la base à chaque passage. Avant l'envoi, la ligne est retirée ; après
//   l'envoi, un message correctif est mis en file, groupé de la même façon ;
// - fermé par défaut : HOUSEKEEPER_OBLIGATIONS_ENABLED=true ET interrupteur
//   announce.done ; mode, envoi au groupe et pause ceux du transport ;
// - réservation avant l'envoi ; un envoi ambigu n'est jamais renvoyé ;
// - texte stocké sans salutation ni numéro (greeting.js l'ajoute à l'envoi),
//   journal sans texte ni identifiant.
//
// Envoi : passe de productionOutboxSender.js, après le grand ménage et les
// obligations. Tables additives hk_done_announce et hk_done_announce_batch,
// créées par l'agent à son démarrage.

import { readFileSync } from 'node:fs';

import {
  CLEANING_CODES,
  acceptedCycles,
  currentCompletion
} from './completionFlow.js';
import { greetDelivery, readParticipants } from './greeting.js';
import { taskThe } from './obligationTexts.js';
import { loadSwitches, obligationsEnvEnabled } from './obligations.js';
import { coverActive } from './reactionSender.js';

export const ANNOUNCE_SWITCH = 'announce.done';

export function announceFile() {
  return process.env.HOUSEKEEPER_ANNOUNCE_FILE || '/app/config/announce.json';
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// Verbe et complément de chaque tâche annoncée. L'ordre des clés est celui de
// la phrase. Les volets n'y sont pas : ils ne sont jamais annoncés.
export const DEEDS = Object.freeze({
  bathroom: ['fait', 'la salle de bain'],
  kitchen: ['fait', 'la cuisine'],
  common: ['fait', 'le salon et les espaces communs'],
  toilets: ['fait', 'les toilettes'],
  vacuum_deep: ['passé', "l'aspirateur dans toute la maison"],
  mop: ['passé', 'la serpillière'],
  vacuum_regular: ['passé', "l'aspirateur d'entretien"],
  laundry: ['lavé', 'les textiles'],
  bins: ['sorti', 'les poubelles'],
  dishwasher: ['vidé', 'le lave-vaisselle']
});

const VERBS = Object.freeze(['fait', 'passé', 'lavé', 'sorti', 'vidé']);

// La salle de bain d'un cycle d'échéance à partir du 13/12 comprend les
// textiles (obligationTexts.js). due : jour AAAA-MM-JJ, ou rien.
function deedObject(task, due) {
  return task === 'bathroom' ? taskThe(task, due ?? null) : DEEDS[task][1];
}

// Jour d'échéance de la ligne du grand ménage visée par une couverture.
function dueDay(db, cover) {
  const cleaning = /^cleaning:(.+):g\d+$/.exec(cover);

  if (!cleaning) return null;

  const due = db.prepare('SELECT due_at FROM tm_tasks WHERE id = ?').get(cleaning[1])?.due_at;

  return typeof due === 'string' ? due.slice(0, 10) : null;
}

const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MONTHS = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre', 'décembre'
];

// ============================================================
// CONFIGURATION, TABLES, INTERRUPTEUR
// ============================================================

// Valeurs du fichier de configuration, ou null (fermé) s'il est absent ou
// invalide.
export function loadAnnounceConfig(file = announceFile()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const valid = (value, max) => Number.isInteger(value) && value >= 1 && value <= max;

    if (
      !valid(data.quiet_minutes, 60) ||
      !valid(data.max_wait_minutes, 120) ||
      data.max_wait_minutes < data.quiet_minutes ||
      !valid(data.max_age_hours, 168) ||
      !valid(data.correction_max_age_days, 60)
    ) {
      return null;
    }

    return {
      quietMs: data.quiet_minutes * MINUTE_MS,
      maxWaitMs: data.max_wait_minutes * MINUTE_MS,
      maxAgeMs: data.max_age_hours * 60 * MINUTE_MS,
      correctionMs: data.correction_max_age_days * DAY_MS
    };
  } catch {
    return null;
  }
}

export function initializeDoneAnnounce(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_done_announce_batch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_day TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved','sent','ambiguous')),
      reason TEXT,
      body TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reserved_at TEXT NOT NULL,
      sent_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hk_done_announce (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK(kind IN ('done','correction')),
      cover TEXT NOT NULL,
      member TEXT NOT NULL,
      responsible TEXT,
      task TEXT NOT NULL,
      queued_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','batched','dropped')),
      reason TEXT,
      batch_id INTEGER REFERENCES hk_done_announce_batch(id),
      UNIQUE (cover, kind)
    );

    CREATE INDEX IF NOT EXISTS hk_done_announce_status
      ON hk_done_announce(status, kind);
  `);
}

function tablesPresent(db) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM sqlite_master
    WHERE type = 'table' AND name IN ('hk_done_announce', 'hk_done_announce_batch')
  `).get().n === 2;
}

export function announceOn(db, env = process.env) {
  if (!obligationsEnvEnabled(env)) return false;

  try {
    return loadSwitches(db)[ANNOUNCE_SWITCH] === true && tablesPresent(db);
  } catch {
    return false;
  }
}

// ============================================================
// MISE EN FILE
// ============================================================

// Ce que la base dit d'une déclaration : qui l'a faite, quoi, et à la place de
// qui (remplacement). null : plus en vigueur, ou non annoncée (volets).
function factsOf(db, cover) {
  if (!coverActive(db, cover)) return null;

  const cleaning = /^cleaning:(.+):g\d+$/.exec(cover);

  if (cleaning) {
    const task = db.prepare(
      'SELECT task_code, completed_by FROM tm_tasks WHERE id = ?'
    ).get(cleaning[1]);
    const event = currentCompletion(db, cleaning[1]);

    if (!task || !DEEDS[task.task_code]) return null;

    if (event?.event_key.startsWith('replace:')) {
      return { member: event.actor, responsible: task.completed_by, task: task.task_code };
    }

    return { member: task.completed_by, responsible: null, task: task.task_code };
  }

  const event = db.prepare(
    'SELECT obligation, performed_by FROM ob_events WHERE event_key = ?'
  ).get(cover.slice('ob:'.length));

  if (!event || !DEEDS[event.obligation]) return null;

  return { member: event.performed_by, responsible: null, task: event.obligation };
}

function insertItem(db, { kind, cover, member, responsible, task, queuedAt }) {
  return Number(db.prepare(`
    INSERT OR IGNORE INTO hk_done_announce
      (kind, cover, member, responsible, task, queued_at, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `).run(kind, cover, member, responsible ?? null, task, queuedAt).changes);
}

// covers : couvertures des déclarations faites depuis une conversation privée.
// À appeler dans la transaction de la déclaration. Ne lève jamais : l'annonce
// ne doit pas faire perdre un « c'est fait ».
export function noteDoneAnnounce(db, covers, { now = new Date(), env = process.env } = {}) {
  let added = 0;

  try {
    if (!Array.isArray(covers) || !announceOn(db, env)) return 0;

    for (const cover of covers) {
      const facts = factsOf(db, cover);

      if (!facts?.member) continue;

      added += insertItem(db, {
        kind: 'done', cover, ...facts, queuedAt: now.toISOString()
      });
    }
  } catch (error) {
    console.warn(`⚠️ Annonce non mise en file (${error?.name || 'Error'}).`);
  }

  return added;
}

// ============================================================
// RAPPROCHEMENT AVEC L'ÉTAT DE LA BASE
// ============================================================

// Tâche annulée par l'administrateur : rien à corriger auprès du groupe.
function taskCancelled(db, cover) {
  const cleaning = /^cleaning:(.+):g\d+$/.exec(cover);

  return Boolean(cleaning) && db.prepare(
    'SELECT status FROM tm_tasks WHERE id = ?'
  ).get(cleaning[1])?.status === 'cancelled';
}

// La même chose : même personne, même tâche (et, pour le grand ménage, même
// ligne tm_tasks).
function sameDeed(a, b) {
  const task = (cover) => (cover.startsWith('cleaning:')
    ? cover.replace(/:g\d+$/, '')
    : 'ob');

  return a.member === b.member && a.task === b.task &&
    a.responsible === b.responsible && task(a.cover) === task(b.cover);
}

function drop(db, id, reason) {
  db.prepare(
    "UPDATE hk_done_announce SET status = 'dropped', reason = ? WHERE id = ?"
  ).run(reason, id);
}

function pendingItems(db) {
  return db.prepare(
    "SELECT * FROM hk_done_announce WHERE status = 'pending' ORDER BY id"
  ).all();
}

// À appeler dans une transaction.
export function reconcileAnnounces(db, { now, config }) {
  const nowMs = now.getTime();

  for (const item of pendingItems(db)) {
    if (nowMs - Date.parse(item.queued_at) > config.maxAgeMs) {
      drop(db, item.id, 'expired');
    } else if (item.kind === 'done' && !coverActive(db, item.cover)) {
      drop(db, item.id, 'cancelled');
    } else if (item.kind === 'correction' && coverActive(db, item.cover)) {
      drop(db, item.id, 'restored');
    }
  }

  // Déjà annoncé (ou peut-être, envoi ambigu) puis annulé : à corriger.
  const announced = db.prepare(`
    SELECT a.* FROM hk_done_announce AS a
    JOIN hk_done_announce_batch AS b ON b.id = a.batch_id
    WHERE a.kind = 'done' AND a.status = 'batched'
      AND b.status IN ('sent', 'ambiguous') AND a.queued_at >= ?
      AND NOT EXISTS (
        SELECT 1 FROM hk_done_announce AS c
        WHERE c.cover = a.cover AND c.kind = 'correction'
      )
    ORDER BY a.id
  `).all(new Date(nowMs - config.correctionMs).toISOString());

  for (const item of announced) {
    if (coverActive(db, item.cover) || taskCancelled(db, item.cover)) continue;

    insertItem(db, {
      kind: 'correction', cover: item.cover, member: item.member,
      responsible: item.responsible, task: item.task, queuedAt: now.toISOString()
    });
  }

  // Annulée puis redéclarée avant le correctif : le groupe sait déjà, ni
  // correctif ni nouvelle annonce.
  const waiting = pendingItems(db);
  const used = new Set();

  for (const correction of waiting.filter((i) => i.kind === 'correction')) {
    const again = waiting.find(
      (i) => i.kind === 'done' && !used.has(i.id) && sameDeed(i, correction)
    );

    if (!again) continue;

    used.add(again.id);
    drop(db, correction.id, 'superseded');
    db.prepare(`
      UPDATE hk_done_announce
      SET status = 'batched', reason = 'already_announced', batch_id = (
        SELECT batch_id FROM hk_done_announce WHERE cover = ? AND kind = 'done'
      )
      WHERE id = ?
    `).run(correction.cover, again.id);
  }
}

// Vrai quand le message doit partir. tickMs : le passage suivant du transport
// ne doit pas faire dépasser le délai maximal.
export function announceDue(items, now, config, tickMs = 0) {
  if (!items.length) return false;

  const queued = items.map((item) => Date.parse(item.queued_at));
  const nowMs = now.getTime();

  return nowMs >= Math.max(...queued) + config.quietMs ||
    nowMs >= Math.min(...queued) + config.maxWaitMs - tickMs;
}

// ============================================================
// TEXTE (aucun deux-points ; salutation et mentions ajoutées à l'envoi)
// ============================================================

// « a, b et c » ; virgules seules quand un élément contient déjà « et ».
function joinFrench(list) {
  if (list.length === 1) return list[0];
  if (list.some((entry) => entry.includes(' et '))) return list.join(', ');

  return `${list.slice(0, -1).join(', ')} et ${list.at(-1)}`;
}

export function longDay(isoDay) {
  const date = new Date(`${isoDay}T12:00:00Z`);
  const day = date.getUTCDate();

  return `${WEEKDAYS[date.getUTCDay()]} ${day === 1 ? '1er' : day} ${MONTHS[date.getUTCMonth()]}`;
}

function memberOrder(db) {
  const names = db.prepare('SELECT name FROM members ORDER BY id').all().map((r) => r.name);

  return (name) => {
    const index = names.indexOf(name);

    return index < 0 ? names.length : index;
  };
}

// « Alex a fait les toilettes et sorti les poubelles. », puis une ligne par
// tâche faite à la place d'un autre.
export function doneLines(member, items) {
  const counts = new Map();

  for (const item of items.filter((i) => !i.responsible)) {
    const object = deedObject(item.task, item.due);

    counts.set(object, { task: item.task, times: (counts.get(object)?.times || 0) + 1 });
  }

  const order = Object.keys(DEEDS);
  const groups = VERBS.map((verb) => {
    const objects = [...counts]
      .filter(([, { task }]) => DEEDS[task][0] === verb)
      .sort(([, a], [, b]) => order.indexOf(a.task) - order.indexOf(b.task))
      .map(([object, { times }]) => {
        const suffix = times === 1 ? '' : times === 2 ? ' deux fois' : ` ${times} fois`;

        return `${object}${suffix}`;
      });

    return objects.length ? `${verb} ${joinFrench(objects)}` : null;
  }).filter(Boolean);

  const lines = groups.length ? [`${member} a ${joinFrench(groups)}.`] : [];

  for (const item of items.filter((i) => i.responsible)) {
    const [verb] = DEEDS[item.task];
    const object = deedObject(item.task, item.due);

    lines.push(`${member} a ${verb} ${object} à la place de ${item.responsible}.`);
  }

  return lines;
}

function correctionLine(item) {
  const [verb] = DEEDS[item.task];
  const object = deedObject(item.task, item.due);
  const instead = item.responsible ? ` à la place de ${item.responsible}` : '';

  return `Finalement ${item.member} n'a pas ${verb} ${object}${instead}.`;
}

// Tâches encore à faire du grand ménage en cours, tant que l'échéance n'est
// pas passée (aucun retard n'est montré au groupe).
function remainingLines(db, today, order) {
  let cycle;

  try {
    cycle = acceptedCycles(db, today).current;
  } catch {
    return [];
  }

  if (!cycle || today > cycle.deadline) return [];

  const open = cycle.tasks.filter(
    (task) => task.assigned_to && ['pending', 'in_progress'].includes(task.status)
  );

  if (!open.length) return [];

  const names = [...new Set(open.map((task) => task.assigned_to))]
    .sort((a, b) => order(a) - order(b));

  return [
    `Reste à faire au plus tard le ${longDay(cycle.deadline)}.`,
    ...names.map((name) => {
      const tasks = CLEANING_CODES
        .filter((code) => open.some((t) => t.assigned_to === name && t.task_code === code))
        .map((code) => deedObject(code, cycle.deadline));

      return `${name}, ${joinFrench(tasks)}.`;
    })
  ];
}

export function announceBody(db, queued, today) {
  const order = memberOrder(db);
  const items = queued.map((item) => ({ ...item, due: dueDay(db, item.cover) }));
  const done = items.filter((item) => item.kind === 'done');
  const corrections = items
    .filter((item) => item.kind === 'correction')
    .sort((a, b) => order(a.member) - order(b.member));
  const members = [...new Set(done.map((item) => item.member))]
    .sort((a, b) => order(a) - order(b));

  return [
    ...members.flatMap((member) => doneLines(member, done.filter((i) => i.member === member))),
    ...corrections.map(correctionLine),
    // Un correctif seul reste court.
    ...(done.length ? remainingLines(db, today, order) : [])
  ].join('\n');
}

// Contenu WhatsApp du message du groupe : « Bonjour à tous. » même si un seul
// colocataire est nommé, puis les prénoms en mentions.
export function announceContent(db, body, participants) {
  return greetDelivery(db, { audience: 'group', body, everyone: true }, participants);
}

// ============================================================
// PASSE D'ENVOI
// ============================================================

// helpers : fonctions du transport de production.
export function createDoneAnnouncer({
  env,
  options,
  gapMs,
  groupJid,
  sendMessage,
  isConnected,
  clock,
  log,
  helpers,
  groupParticipants = null,
  tickMs = MINUTE_MS,
  configFile = undefined
}) {
  const enabled = obligationsEnvEnabled(env) && options.mode !== 'off';
  const simulated = new Set();
  const deferred = new Set();
  let startupDone = false;

  const { parisParts, inWindow, newMessageId, transaction, paused } = helpers;

  const loadConfig = () => loadAnnounceConfig(configFile ?? announceFile());

  function tablePresent(db, name) {
    return Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(name));
  }

  // Au démarrage : un message réservé n'a peut-être pas été envoyé.
  function startup(db, nowIso) {
    if (!enabled || startupDone || !tablesPresent(db)) return;

    const changed = db.prepare(`
      UPDATE hk_done_announce_batch
      SET status = 'ambiguous', reason = 'interrupted', updated_at = ?
      WHERE status = 'reserved'
    `).run(nowIso).changes;

    startupDone = true;

    if (changed) log('envoi interrompu, marqué ambiguous (annonce)', { count: Number(changed) });
  }

  // À chaque passage, même hors fenêtre : l'heure d'une annulation est ainsi
  // celle de sa mise en file.
  function prepare(db, now) {
    if (!enabled || !announceOn(db, env)) return;

    const config = loadConfig();

    if (!config) return;

    transaction(db, () => reconcileAnnounces(db, { now, config }));
  }

  // Envois du groupe du même jour, vus des autres transports, pour
  // l'espacement. Un envoi ambigu compte à son heure de réservation.
  function priorForGroup(db, row) {
    if (row.audience !== 'group') return [];

    try {
      if (!tablePresent(db, 'hk_done_announce_batch')) return [];

      return db.prepare(`
        SELECT status, sent_at, reserved_at FROM hk_done_announce_batch
        WHERE delivery_day = ?
      `).all(row.delivery_day).map((entry) => ({
        status: 'sent',
        sent_at: entry.status === 'sent' ? entry.sent_at : entry.reserved_at
      }));
    } catch {
      return [];
    }
  }

  // Même écart de 10 minutes que les autres messages du groupe.
  function groupHold(db, today, now) {
    if (gapMs <= 0) return null;

    const prior = priorForGroup(db, { audience: 'group', delivery_day: today });

    for (const table of ['nm_delivery', 'ob_delivery']) {
      if (!tablePresent(db, table)) continue;

      prior.push(...db.prepare(`
        SELECT status, sent_at FROM ${table}
        WHERE delivery_day = ? AND audience = 'group'
          AND status IN ('sent', 'ambiguous', 'reserved')
      `).all(today));
    }

    // Bilan du dimanche (P13) : un envoi ambigu compte à son heure de
    // réservation, pour l'espacement seulement.
    if (tablePresent(db, 'hk_digest')) {
      prior.push(...db.prepare(`
        SELECT status, sent_at, reserved_at FROM hk_digest
        WHERE delivery_day = ?
      `).all(today).map((entry) => ({
        status: 'sent',
        sent_at: entry.status === 'sent' ? entry.sent_at : entry.reserved_at
      })));
    }

    for (const entry of prior) {
      if (entry.status !== 'sent') return 'previous_unresolved';

      const sentAt = Date.parse(entry.sent_at);

      if (!Number.isFinite(sentAt)) return 'previous_time_unreadable';
      if (now.getTime() < sentAt + gapMs) return 'recipient_gap';
    }

    return null;
  }

  function noteHold(today, reason) {
    const tag = `${today}|${reason}`;

    if (deferred.has(tag)) return;

    deferred.add(tag);
    log('envoi différé (annonce)', { reason });
  }

  // Appelée après les livraisons du grand ménage et des obligations.
  async function pass(db, today) {
    const idle = { ran: false };

    if (!enabled || !options.groupEnabled || !announceOn(db, env)) return idle;

    const config = loadConfig();

    if (!config) return idle;

    const before = clock();

    if (paused(db) || !inWindow(before)) return idle;
    if (options.mode === 'live' && !isConnected()) return idle;
    if (!announceDue(pendingItems(db), before, config, tickMs)) return idle;

    // Lus avant la réservation, pour les mentions ; jamais bloquant.
    const participants = options.mode === 'live'
      ? await readParticipants(groupParticipants)
      : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();

    const decision = transaction(db, () => {
      reconcileAnnounces(db, { now, config });

      const items = pendingItems(db);

      if (!announceDue(items, now, config, tickMs)) return null;

      const hold = groupHold(db, today, now);

      if (hold) return { hold };

      const body = announceBody(db, items, parisParts(now).day);

      if (options.mode === 'simulate') {
        return { simulated: items.map((item) => item.id).join(',') };
      }

      const batchId = Number(db.prepare(`
        INSERT INTO hk_done_announce_batch
          (delivery_day, status, body, message_id, reserved_at, updated_at)
        VALUES (?, 'reserved', ?, ?, ?, ?)
      `).run(today, body, messageId, nowIso, nowIso).lastInsertRowid);

      for (const item of items) {
        db.prepare(
          "UPDATE hk_done_announce SET status = 'batched', batch_id = ? WHERE id = ?"
        ).run(batchId, item.id);
      }

      return {
        batchId,
        count: items.length,
        content: announceContent(db, body, participants)
      };
    });

    if (!decision) return idle;

    if (decision.hold) {
      noteHold(today, decision.hold);
      return { ran: true, held: 1 };
    }

    if (decision.simulated) {
      if (!simulated.has(decision.simulated)) {
        simulated.add(decision.simulated);
        log('simulation, envoi (annonce)');
      }

      return { ran: true, simulated: 1 };
    }

    const finish = (status, reason, sentAt) => transaction(db, () => {
      db.prepare(`
        UPDATE hk_done_announce_batch
        SET status = ?, reason = ?, sent_at = ?, updated_at = ?
        WHERE id = ? AND status = 'reserved'
      `).run(status, reason, sentAt, clock().toISOString(), decision.batchId);
    });

    try {
      await sendMessage(groupJid, decision.content, { messageId });
    } catch (error) {
      const reason = `send_error:${error?.name || 'Error'}`;

      try {
        finish('ambiguous', reason, null);
      } catch {
        // Reste reserved : passera ambiguous au prochain démarrage.
      }

      log('envoi non confirmé, aucun renvoi (annonce)', { reason });
      return { ran: true, ambiguous: 1 };
    }

    finish('sent', null, clock().toISOString());
    log('envoyé (annonce)', {
      lines: decision.count, mentions: decision.content.mentions?.length ?? 0
    });

    return { ran: true, sent: 1 };
  }

  return Object.freeze({ enabled, startup, prepare, pass, priorForGroup });
}
