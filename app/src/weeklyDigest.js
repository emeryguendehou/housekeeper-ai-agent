// P13 : bilan du dimanche dans le groupe, et bilan du mois le premier dimanche.
//
// E02 story 2.8 : un bilan ne part que s'il y a quelque chose à dire.
// - le bilan de cycle ne part que le dimanche qui suit une échéance du grand
//   ménage, quand au moins une tâche de ce cycle est faite ; un dimanche sans
//   échéance, ou une échéance sans aucune tâche faite, n'en donne aucun ;
// - le bilan du mois ne part que si au moins une tâche a été faite dans le
//   mois, et jamais réduit aux tours à venir : les tours à venir s'ajoutent à
//   un bilan, ils n'en font jamais un à eux seuls ;
//
// - ce qui a été fait du dimanche précédent au samedi, par personne (ordre
//   fixe, sans compte ni classement), puis les tours à venir ;
// - le premier dimanche du mois, en plus, le mois écoulé pour toute la maison,
//   sans aucun prénom ;
// - jamais un retard, une tâche non faite, une tâche restante ni un tour
//   manqué : seules les tâches enregistrées comme faites sont lues ;
// - interrupteurs digest.weekly et digest.monthly (fonction bilans), fermés par
//   défaut ; mode, envoi au groupe et pause ceux du transport ;
// - un seul message par dimanche (table hk_digest), pas avant l'heure de
//   config/digest.json, entre 10:00 et 21:00, après les messages du dimanche
//   matin et à 10 minutes au moins du message précédent au groupe ;
// - réservation avant l'envoi ; un envoi ambigu n'est jamais renvoyé ; un
//   dimanche passé n'est jamais rattrapé ;
// - salutation et mentions ajoutées à l'envoi (greeting.js).
//
// Envoi : dernière passe de productionOutboxSender.js.

import { basculeActive } from './tours/lecture.js';
import { readFileSync } from 'node:fs';

import { currentCompletion, listCycles } from './completionFlow.js';
import { DEEDS, doneLines, longDay } from './doneAnnounce.js';
import { greetDelivery, readParticipants } from './greeting.js';
import {
  OBLIGATIONS_FILE,
  dayOfWeek,
  loadEvents,
  loadObligationConfig,
  loadSwitches,
  loadVoidIds,
  shiftDay,
  statesNow,
  toolSwitch
} from './obligations.js';

export const DIGEST_SWITCH = 'digest.weekly';
export const MONTHLY_SWITCH = 'digest.monthly';

export function digestFile() {
  return process.env.HOUSEKEEPER_DIGEST_FILE || '/app/config/digest.json';
}

const MONTHS = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre', 'décembre'
];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CLEANING = Object.freeze([
  'bathroom', 'kitchen', 'common', 'toilets', 'vacuum_deep', 'mop'
]);
// Les volets ne sont jamais annoncés (ils ne sont pas dans DEEDS).
const UPCOMING = Object.freeze(['bins', 'dishwasher', 'vacuum_regular']);

export function loadDigestConfig(file = digestFile()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));

    if (
      !DAY_RE.test(data.first_sunday) ||
      !TIME_RE.test(data.not_before) ||
      !TIME_RE.test(data.wait_planned_until)
    ) {
      return null;
    }

    return {
      firstSunday: data.first_sunday,
      notBefore: data.not_before,
      waitPlannedUntil: data.wait_planned_until
    };
  } catch {
    return null;
  }
}

export function initializeDigest(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_digest (
      delivery_day TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('reserved','sent','ambiguous')),
      reason TEXT,
      body TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reserved_at TEXT NOT NULL,
      sent_at TEXT,
      updated_at TEXT NOT NULL
    )
  `);
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function isSunday(day) {
  return dayOfWeek(day) === 0;
}

export function isFirstSundayOfMonth(day) {
  return isSunday(day) && Number(day.slice(8, 10)) <= 7;
}

// ============================================================
// CE QUI A ÉTÉ FAIT
// ============================================================

function parisDayOf(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return null;

  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(date);
}

// Remplacement confirmé : la tâche est portée par celui qui l'a faite.
function performer(db, task) {
  try {
    const event = currentCompletion(db, task.id);

    if (event?.event_key.startsWith('replace:')) return event.actor;
  } catch {
    // Table des reprises absente : le responsable enregistré.
  }

  return task.completed_by;
}

// Tâches enregistrées comme faites entre deux jours compris : [{member, task}].
export function doneBetween(db, from, to) {
  basculeActive(db);
  const inRange = (day) => day !== null && day >= from && day <= to;
  const done = [];

  if (tablePresent(db, 'tm_tasks')) {
    const rows = db.prepare(`
      SELECT id, task_code, due_at, completed_by, completed_at FROM tm_tasks
      WHERE cleaning = 1 AND status = 'completed' AND completed_at IS NOT NULL
      ORDER BY completed_at, id
    `).all();

    for (const row of rows) {
      if (!CLEANING.includes(row.task_code) || !inRange(parisDayOf(row.completed_at))) {
        continue;
      }

      done.push({
        member: performer(db, row),
        task: row.task_code,
        // Pour « et les textiles » (doneAnnounce.js).
        due: typeof row.due_at === 'string' ? row.due_at.slice(0, 10) : null
      });
    }
  }

  if (tablePresent(db, 'ob_events') && tablePresent(db, 'ob_event_voids')) {
    const voided = new Set(loadVoidIds(db));

    for (const event of loadEvents(db)) {
      if (
        event.action !== 'done' || voided.has(event.id) || !inRange(event.day) ||
        !DEEDS[event.obligation]
      ) {
        continue;
      }

      done.push({ member: event.performed_by, task: event.obligation });
    }
  }

  return done.filter((item) => item.member);
}

// ============================================================
// TEXTE (aucun deux-points ; salutation et mentions ajoutées à l'envoi)
// ============================================================

function dayOfMonthText(day) {
  const number = Number(day.slice(8, 10));

  return number === 1 ? '1er' : String(number);
}

// « du 13 au 19 décembre », « du 27 décembre au 2 janvier ».
export function rangeText(from, to) {
  const month = (day) => MONTHS[Number(day.slice(5, 7)) - 1];
  const start = from.slice(0, 7) === to.slice(0, 7)
    ? dayOfMonthText(from)
    : `${dayOfMonthText(from)} ${month(from)}`;

  return `du ${start} au ${dayOfMonthText(to)} ${month(to)}`;
}

function uniqueBy(items, key) {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

function memberNames(db) {
  return db.prepare('SELECT name FROM members ORDER BY id').all().map((row) => row.name);
}

export function weeklyLines(db, day) {
  const from = shiftDay(day, -7);
  const to = shiftDay(day, -1);
  const done = uniqueBy(doneBetween(db, from, to), (i) => `${i.member}|${i.task}`);
  const order = memberNames(db);
  const members = [...new Set(done.map((item) => item.member))]
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));

  if (!members.length) return [];

  return [
    `Semaine ${rangeText(from, to)}.`,
    ...members.flatMap((member) => doneLines(member, done.filter((i) => i.member === member)))
  ];
}

// Mois précédent, toute la maison, sans prénom. Les tâches au tour par tour
// sont comptées ; celles du grand ménage seulement nommées, sans compte.
export function monthlyLines(db, day) {
  const lastDay = shiftDay(`${day.slice(0, 7)}-01`, -1);
  const done = doneBetween(db, `${lastDay.slice(0, 7)}-01`, lastDay);
  const cleaning = uniqueBy(done.filter((i) => CLEANING.includes(i.task)), (i) => i.task);
  const turns = done.filter((i) => !CLEANING.includes(i.task));
  const month = MONTHS[Number(lastDay.slice(5, 7)) - 1];
  const of = /^[aeiouéâ]/i.test(month) ? `d'${month}` : `de ${month}`;
  const plain = (items) => items.map(({ task, due }) => ({ task, due }));

  if (!done.length) return [];

  return [
    `Bilan du mois ${of}.`,
    ...(turns.length ? doneLines('La maison', plain(turns)) : []),
    ...(cleaning.length
      ? doneLines('la maison', plain(cleaning)).map((line) => `Au grand ménage, ${line}`)
      : [])
  ];
}

// Tours à venir : seulement des prénoms et des jours, jamais un compte, un
// retard ni un tour manqué. Les volets ont déjà leur message du dimanche.
export function upcomingLines(db, day, obligationsFile = OBLIGATIONS_FILE) {
  let config;
  let states;
  let switches;

  try {
    config = loadObligationConfig(obligationsFile);
    states = statesNow(db, config, day);
    switches = loadSwitches(db);
  } catch {
    return [];
  }

  const lines = [];
  const on = (name) => switches[toolSwitch(name)] === true && states[name];
  const turns = UPCOMING.filter(on)
    .filter((name) => states[name].prochain)
    .map((name) => `${config.obligations[name].label} ${states[name].prochain}`);

  if (turns.length) lines.push(`Prochains tours, ${turns.join(', ')}.`);

  if (on('laundry') && states.laundry.prochain_samedi) {
    lines.push(
      `Textiles, ${states.laundry.prochain} le ` +
      `${longDay(states.laundry.prochain_samedi)}.`
    );
  }

  const block = config.grand_menage;

  if (block) {
    const delta = Math.round(
      (Date.parse(`${day}T12:00:00Z`) - Date.parse(`${block.anchor}T12:00:00Z`)) / 86_400_000
    );
    const since = ((delta % block.interval_days) + block.interval_days) % block.interval_days;

    // Un dimanche de grand ménage, l'annonce est déjà partie le matin.
    if (since !== 0) {
      lines.push(
        `Prochain grand ménage le ${longDay(shiftDay(day, block.interval_days - since))}.`
      );
    }
  }

  return lines;
}

// Une échéance du grand ménage est tombée entre le dimanche précédent et le
// samedi, et au moins une tâche de ce cycle est faite (jusqu'au samedi inclus).
// L'échéance est l'échéance effective : avancée par une fête, elle reste dans la
// semaine du cycle. Au moindre doute (cycles illisibles), faux : un bilan en
// moins vaut mieux qu'un bilan de trop.
export function cycleBilanDue(db, day) {
  const from = shiftDay(day, -7);
  const to = shiftDay(day, -1);

  try {
    return listCycles(db).some((cycle) => cycle.deadline >= from && cycle.deadline <= to &&
      cycle.tasks.some((task) => {
        const doneDay = task.status === 'completed' && task.completed_at
          ? parisDayOf(task.completed_at)
          : null;

        return doneDay !== null && doneDay <= to;
      }));
  } catch {
    return false;
  }
}

// Texte complet du dimanche, ou null s'il n'y a rien à dire. Les tours à venir
// ne suffisent jamais : ils ne s'ajoutent qu'à un bilan qui dit déjà quelque
// chose (E02 story 2.8).
export function digestBody(db, {
  day, weekly = true, monthly = false, obligationsFile = OBLIGATIONS_FILE
}) {
  const said = [
    ...(weekly && cycleBilanDue(db, day) ? weeklyLines(db, day) : []),
    ...(monthly && isFirstSundayOfMonth(day) ? monthlyLines(db, day) : [])
  ];

  if (!said.length) return null;

  const lines = [
    ...said,
    ...(weekly ? upcomingLines(db, day, obligationsFile) : [])
  ];

  return lines.join('\n').replaceAll(':', ' ');
}

// Prochain dimanche où un bilan peut partir, d'après la cadence du grand
// ménage (fichier des obligations, bloc grand_menage) et le premier dimanche du mois. Le bilan ne
// part que s'il y a quelque chose à dire : cette date n'est qu'une possibilité.
// Rend null si la cadence est illisible. today : jour AAAA-MM-JJ de la demande.
export function nextBilanSunday(db, today, {
  weekly = true, monthly = false, firstSunday = null, obligationsFile = OBLIGATIONS_FILE
} = {}) {
  let anchor;
  let interval;

  try {
    const block = loadObligationConfig(obligationsFile).grand_menage;

    anchor = block.anchor;
    interval = block.interval_days;
  } catch {
    return null;
  }

  if (!DAY_RE.test(anchor) || !Number.isInteger(interval) || interval < 7) return null;

  const sent = new Set(
    tablePresent(db, 'hk_digest')
      ? db.prepare('SELECT delivery_day FROM hk_digest').all().map((row) => row.delivery_day)
      : []
  );
  let sunday = shiftDay(today, (7 - dayOfWeek(today)) % 7);

  if (firstSunday && sunday < firstSunday) sunday = firstSunday;

  for (let step = 0; step < 60; step += 1, sunday = shiftDay(sunday, 7)) {
    if (sent.has(sunday)) continue;

    const gap = Math.round(
      (Date.parse(`${shiftDay(sunday, -7)}T12:00:00Z`) - Date.parse(`${anchor}T12:00:00Z`)) / 86_400_000
    );
    const afterCycle = weekly && gap >= 0 && gap % interval === 0;
    const monthDay = monthly && isFirstSundayOfMonth(sunday);

    if (afterCycle || monthDay) return sunday;
  }

  return null;
}

export function digestContent(db, body, participants) {
  return greetDelivery(db, { audience: 'group', body, everyone: true }, participants);
}

// ============================================================
// PASSE D'ENVOI
// ============================================================

export function createDigestSender({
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
  configFile = undefined,
  obligationsFile = undefined
}) {
  const enabled = options.mode !== 'off';
  const simulated = new Set();
  const deferred = new Set();
  let startupDone = false;

  const { parisParts, inWindow, newMessageId, transaction, paused } = helpers;

  // Au démarrage : un message réservé n'a peut-être pas été envoyé.
  function startup(db, nowIso) {
    if (!enabled || startupDone || !tablePresent(db, 'hk_digest')) return;

    const changed = db.prepare(`
      UPDATE hk_digest
      SET status = 'ambiguous', reason = 'interrupted', updated_at = ?
      WHERE status = 'reserved'
    `).run(nowIso).changes;

    startupDone = true;

    if (changed) log('envoi interrompu, marqué ambiguous (bilan)', { count: Number(changed) });
  }

  // Envoi du bilan du jour, vu des autres transports, pour l'espacement.
  function priorForGroup(db, row) {
    if (row.audience !== 'group') return [];

    try {
      if (!tablePresent(db, 'hk_digest')) return [];

      return db.prepare(`
        SELECT status, sent_at, reserved_at FROM hk_digest
        WHERE delivery_day = ?
      `).all(row.delivery_day).map((entry) => ({
        status: 'sent',
        sent_at: entry.status === 'sent' ? entry.sent_at : entry.reserved_at
      }));
    } catch {
      return [];
    }
  }

  function alreadyThere(db, today) {
    return Boolean(db.prepare(
      'SELECT 1 FROM hk_digest WHERE delivery_day = ?'
    ).get(today));
  }

  // Après les messages du dimanche matin, et à 10 minutes du précédent.
  function hold(db, today, now, config) {
    const time = parisParts(now).time;
    const prior = [];

    for (const table of ['nm_delivery', 'ob_delivery']) {
      if (!tablePresent(db, table)) continue;

      if (time < config.waitPlannedUntil) {
        // ob_delivery porte une heure « pas avant » ; les annonces du grand
        // ménage (nm_delivery) partent toutes à 10:00.
        const timed = table === 'ob_delivery';
        const waiting = db.prepare(`
          SELECT 1 FROM ${table}
          WHERE delivery_day = ? AND audience = 'group' AND status = 'planned'
            ${timed ? 'AND not_before <= ?' : ''}
          LIMIT 1
        `).get(...(timed ? [today, time] : [today]));

        if (waiting) return 'planned_pending';
      }

      prior.push(...db.prepare(`
        SELECT status, sent_at FROM ${table}
        WHERE delivery_day = ? AND audience = 'group'
          AND status IN ('sent', 'ambiguous', 'reserved')
      `).all(today));
    }

    if (tablePresent(db, 'hk_done_announce_batch')) {
      prior.push(...db.prepare(`
        SELECT status, sent_at, reserved_at FROM hk_done_announce_batch
        WHERE delivery_day = ?
      `).all(today).map((entry) => ({
        status: 'sent',
        sent_at: entry.status === 'sent' ? entry.sent_at : entry.reserved_at
      })));
    }

    if (gapMs <= 0) return null;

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
    log('envoi différé (bilan)', { reason });
  }

  // Appelée après le grand ménage, les obligations et l'annonce.
  async function pass(db, today) {
    const idle = { ran: false };

    if (!enabled || !options.groupEnabled || !isSunday(today)) return idle;

    const config = loadDigestConfig(configFile ?? digestFile());

    if (!config || today < config.firstSunday) return idle;

    const switches = loadSwitches(db);
    const weekly = switches[DIGEST_SWITCH] === true;
    const monthly = switches[MONTHLY_SWITCH] === true && isFirstSundayOfMonth(today);

    if (!weekly && !monthly) return idle;

    const before = clock();

    if (parisParts(before).time < config.notBefore) return idle;
    if (paused(db) || !inWindow(before)) return idle;
    if (options.mode === 'live' && !isConnected()) return idle;

    initializeDigest(db);

    if (alreadyThere(db, today)) return idle;

    // Lus avant la réservation, pour les mentions ; jamais bloquant.
    const participants = options.mode === 'live'
      ? await readParticipants(groupParticipants)
      : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();

    const decision = transaction(db, () => {
      if (alreadyThere(db, today)) return null;

      const reason = hold(db, today, now, config);

      if (reason) return { hold: reason };

      const body = digestBody(db, {
        day: today, weekly, monthly,
        ...(obligationsFile ? { obligationsFile } : {})
      });

      if (!body) return null;

      if (options.mode === 'simulate') return { simulated: true };

      db.prepare(`
        INSERT INTO hk_digest
          (delivery_day, status, body, message_id, reserved_at, updated_at)
        VALUES (?, 'reserved', ?, ?, ?, ?)
      `).run(today, body, messageId, nowIso, nowIso);

      return { content: digestContent(db, body, participants) };
    });

    if (!decision) return idle;

    if (decision.hold) {
      noteHold(today, decision.hold);
      return { ran: true, held: 1 };
    }

    if (decision.simulated) {
      if (!simulated.has(today)) {
        simulated.add(today);
        log('simulation, envoi (bilan)');
      }

      return { ran: true, simulated: 1 };
    }

    const finish = (status, reason, sentAt) => transaction(db, () => {
      db.prepare(`
        UPDATE hk_digest
        SET status = ?, reason = ?, sent_at = ?, updated_at = ?
        WHERE delivery_day = ? AND status = 'reserved'
      `).run(status, reason, sentAt, clock().toISOString(), today);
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

      log('envoi non confirmé, aucun renvoi (bilan)', { reason });
      return { ran: true, ambiguous: 1 };
    }

    finish('sent', null, clock().toISOString());
    log('envoyé (bilan)', { mentions: decision.content.mentions?.length ?? 0 });

    return { ran: true, sent: 1 };
  }

  return Object.freeze({ enabled, startup, pass, priorForGroup });
}
