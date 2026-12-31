// Lecture des obligations côté agent (phase 6, étape E2) : volets,
// poubelles, lave-vaisselle, aspirateur d'entretien, textiles.
//
// LECTURE SEULE. Ce module ne fait que des SELECT sur les tables ob_*
// (créées par engine/obligations_admin.py migrate) et lit
// config/obligations.json. Il n'écrit rien, n'envoie rien.
//
// Le calcul est la copie fidèle de engine/obligation_rules.py (mêmes
// noms de champs, mêmes règles). La parité est vérifiée par
// app/test/obligations.test.js, qui rejoue tests/fixtures/obligation_cases.json
// générée par Python.
//
// Accès côté agent : interrupteur de la fonction en base (sw_fonctions, voir
// fonctions.js). Les interrupteurs sont relus à chaque appel : l'arrêt est
// immédiat, sans reconstruire l'agent.

import { readFileSync } from 'node:fs';

import { interrupteurs } from './fonctions.js';
import { basculeActive, toursDuMoteur } from './tours/lecture.js';
import { absentsLe, ajouterBonus, bonusDeRetour } from './tours/presences.js';
import { absencesPourCalcul } from './absencesFonction.js';
import { appliquerObligations } from './reglesFoyer.js';

export const OBLIGATIONS_FILE =
  process.env.HOUSEKEEPER_OBLIGATIONS_FILE || '/app/config/obligations.json';

export const KIND_CALENDAR = 'calendar';
export const KIND_TURNS = 'turns';
const KINDS = [KIND_CALENDAR, KIND_TURNS];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAME_RE = /^[a-z][a-z_]*$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// Tables lues par ce module (toutes créées par obligations_admin.py migrate).
export const READ_TABLES = Object.freeze([
  'ob_switches', 'ob_events', 'ob_event_voids',
  'ob_calendar_overrides', 'ob_baselines'
]);

export class ConfigError extends Error {}

// ============================================================
// JOURS (dates calendaires, jamais d'heures : l'heure d'été ne décale rien)
// ============================================================

export function parseDay(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) {
    throw new Error(`Jour invalide (AAAA-MM-JJ attendu) : ${JSON.stringify(value)}`);
  }

  const parsed = new Date(`${value}T12:00:00Z`);

  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Jour invalide : ${JSON.stringify(value)}`);
  }

  return value;
}

function dayNumber(value) {
  return Math.round(Date.parse(`${parseDay(value)}T12:00:00Z`) / 86400000);
}

function mod(value, size) {
  return ((value % size) + size) % size;
}

// ============================================================
// CONFIGURATION
// ============================================================

function ensure(condition, message) {
  if (!condition) throw new ConfigError(message);
}

export function validateConfig(config) {
  ensure(config && typeof config === 'object' && !Array.isArray(config),
    'obligations.json doit être un objet.');

  const { order } = config;
  ensure(
    Array.isArray(order) && order.length >= 2 &&
      order.every((m) => typeof m === 'string' && m.trim()) &&
      new Set(order).size === order.length,
    "order : liste d'au moins deux prénoms distincts attendue."
  );

  const { obligations } = config;
  ensure(
    obligations && typeof obligations === 'object' && !Array.isArray(obligations) &&
      Object.keys(obligations).length > 0,
    'obligations : objet non vide attendu.'
  );

  for (const [name, spec] of Object.entries(obligations)) {
    ensure(NAME_RE.test(name), `Nom d'obligation invalide : ${JSON.stringify(name)}.`);
    ensure(spec && typeof spec === 'object' && !Array.isArray(spec), `${name} : objet attendu.`);
    ensure(KINDS.includes(spec.kind), `${name} : kind doit valoir calendar ou turns.`);
    ensure(typeof spec.label === 'string' && spec.label.trim(), `${name} : label attendu.`);

    if (spec.kind === KIND_CALENDAR) {
      const { anchor } = spec;
      ensure(anchor && typeof anchor === 'object', `${name} : anchor {day, member} attendu.`);

      try {
        parseDay(anchor.day);
      } catch (error) {
        throw new ConfigError(`${name} : ancre, ${error.message}`);
      }

      ensure(order.includes(anchor.member),
        `${name} : le membre de l'ancre doit figurer dans order.`);
    }

    if ('checklist_ref' in spec) {
      const ref = spec.checklist_ref;
      ensure(ref === null || (typeof ref === 'string' && ref.trim()),
        `${name} : checklist_ref doit être vide ou un texte.`);
    }
  }

  const { retard } = config;
  ensure(retard && typeof retard === 'object', 'retard : objet attendu.');
  ensure(Number.isInteger(retard.threshold) && retard.threshold >= 1,
    'retard.threshold : entier supérieur ou égal à 1 attendu.');
  ensure(
    Array.isArray(retard.alert_obligations) &&
      retard.alert_obligations.every((a) => obligations[a]?.kind === KIND_TURNS),
    'retard.alert_obligations : obligations au tour par tour attendues.'
  );

  const windows = config.send_windows;
  ensure(windows && typeof windows === 'object', 'send_windows : objet attendu.');
  const window = windows.window;
  ensure(
    window && TIME_RE.test(String(window.start)) && TIME_RE.test(String(window.end)) &&
      window.start < window.end,
    'send_windows.window : start et end (HH:MM, start < end) attendus.'
  );
  ensure(TIME_RE.test(String(windows.prepare_at)), 'send_windows.prepare_at : HH:MM attendu.');

  validateReminderConfig(config, window);

  return config;
}

const isPositiveInt = (value, minimum = 1) =>
  Number.isInteger(value) && value >= minimum;

// Réglages facultatifs des rappels (étapes E7, E9, E10) : jumeau de
// validate_reminder_config (engine/obligation_rules.py).
function validateReminderConfig(config, window) {
  const { order } = config;
  const hours = config.send_windows.reminder_hours;

  if (hours !== undefined && hours !== null) {
    ensure(
      typeof hours === 'object' &&
        ['weekday', 'weekend'].every((key) =>
          TIME_RE.test(String(hours[key])) &&
          window.start <= hours[key] && hours[key] < window.end),
      'send_windows.reminder_hours : weekday et weekend (HH:MM dans la fenêtre d\'envoi) attendus.'
    );
  }

  const { retard } = config;

  if (retard.since !== undefined && retard.since !== null) {
    try {
      parseDay(retard.since);
    } catch (error) {
      throw new ConfigError(`retard.since : ${error.message}`);
    }
  }

  for (const key of ['min_days_between_alerts', 'max_alerts_per_member_per_day']) {
    ensure(!(key in retard) || isPositiveInt(retard[key]),
      `retard.${key} : entier supérieur ou égal à 1 attendu.`);
  }

  const grand = config.grand_menage;

  if (grand !== undefined && grand !== null) {
    ensure(typeof grand === 'object', 'grand_menage : objet attendu.');

    try {
      parseDay(grand.anchor);
    } catch (error) {
      throw new ConfigError(`grand_menage.anchor : ${error.message}`);
    }

    ensure(dayOfWeek(grand.anchor) === 0, 'grand_menage.anchor : un dimanche est attendu.');
    ensure(isPositiveInt(grand.interval_days, 7) && grand.interval_days % 7 === 0,
      'grand_menage.interval_days : multiple de 7 attendu.');
  }

  for (const [name, spec] of Object.entries(config.obligations)) {
    const rotation = spec.saturday_rotation;
    const { cadence } = spec;

    if (rotation !== undefined && rotation !== null) {
      ensure(spec.kind === KIND_TURNS && typeof rotation === 'object',
        `${name} : saturday_rotation attendu sur une obligation au tour par tour.`);
      const { anchor } = rotation;
      ensure(anchor && typeof anchor === 'object' && order.includes(anchor.member),
        `${name} : saturday_rotation.anchor {day, member} attendu (membre de order).`);

      try {
        parseDay(anchor.day);
      } catch (error) {
        throw new ConfigError(`${name} : saturday_rotation.anchor, ${error.message}`);
      }

      ensure(dayOfWeek(anchor.day) === 6,
        `${name} : l'ancre de saturday_rotation doit être un samedi.`);
      ensure(grand !== undefined && grand !== null && !isGrandMenageWeek(config, anchor.day),
        `${name} : saturday_rotation exige le bloc grand_menage et une ancre hors semaine de grand ménage.`);
    }

    if (cadence !== undefined && cadence !== null) {
      ensure(spec.kind === KIND_TURNS && typeof cadence === 'object',
        `${name} : cadence attendue sur une obligation au tour par tour.`);
      ensure(
        isPositiveInt(cadence.first_day) && isPositiveInt(cadence.final_day) &&
          cadence.first_day < cadence.final_day && cadence.final_day <= 14,
        `${name} : cadence.first_day et cadence.final_day (entiers, first_day < final_day <= 14) attendus.`
      );

      if (cadence.start !== undefined && cadence.start !== null) {
        try {
          parseDay(cadence.start);
        } catch (error) {
          throw new ConfigError(`${name} : cadence.start, ${error.message}`);
        }
      }
    }
  }
}

export function loadObligationConfig(file = OBLIGATIONS_FILE) {
  let parsed;

  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new ConfigError('Configuration des obligations introuvable.');
    throw new ConfigError('Configuration des obligations illisible.');
  }

  // Règles du foyer (fonction regles_source_unique) : éteinte, le fichier seul, comme avant.
  return appliquerObligations(validateConfig(parsed), { valider: validateConfig });
}

export function obligationNames(config, kind = null) {
  return Object.entries(config.obligations)
    .filter(([, spec]) => kind === null || spec.kind === kind)
    .map(([name]) => name);
}

function specOf(config, obligation, kind = null) {
  const spec = config.obligations[obligation];

  if (!spec) throw new Error(`Obligation inconnue : ${JSON.stringify(obligation)}`);

  if (kind !== null && spec.kind !== kind) {
    const wanted = kind === KIND_CALENDAR ? 'calendaire' : 'au tour par tour';
    throw new Error(`${obligation} n'est pas une obligation ${wanted}.`);
  }

  return spec;
}

function memberOf(config, member) {
  if (!config.order.includes(member)) {
    throw new Error(`Membre inconnu : ${JSON.stringify(member)}`);
  }

  return member;
}

// ============================================================
// TOURS CALENDAIRES (VOLETS)
// ============================================================

export function calendarScheduled(config, obligation, day) {
  const { anchor } = specOf(config, obligation, KIND_CALENDAR);
  const { order } = config;
  const offset = dayNumber(day) - dayNumber(anchor.day);

  return order[mod(order.indexOf(anchor.member) + offset, order.length)];
}

// overrides : lignes de ob_calendar_overrides (revoked_at vide = actif).
export function calendarHolder(config, obligation, day, overrides = []) {
  parseDay(day);
  const scheduled = calendarScheduled(config, obligation, day);
  const active = overrides.filter(
    (o) => o.obligation === obligation && parseDay(o.day) === day && !o.revoked_at
  );

  if (active.length > 1) {
    throw new Error(`Plusieurs remplacements actifs pour ${obligation} le ${day}.`);
  }

  const holder = active.length ? memberOf(config, active[0].member) : scheduled;

  return {
    day,
    scheduled,
    holder,
    replaced: active.length > 0 && holder !== scheduled
  };
}

// ============================================================
// TOURS PAR TOUR
// ============================================================

function sortKey(event) {
  return [dayNumber(event.day), event.id];
}

// Les `done` non annulés de l'obligation (jusqu'à onDay inclus).
export function countedEvents(config, obligation, events, voidedIds = [], onDay = null) {
  specOf(config, obligation);
  const voided = new Set(voidedIds);
  const limit = onDay === null ? null : dayNumber(onDay);
  const kept = [];

  for (const event of events) {
    if (event.obligation !== obligation || event.action !== 'done') continue;
    if (voided.has(event.id)) continue;
    if (limit !== null && dayNumber(event.day) > limit) continue;

    memberOf(config, event.performed_by);
    kept.push(event);
  }

  return kept.sort((a, b) => {
    const [dayA, idA] = sortKey(a);
    const [dayB, idB] = sortKey(b);
    return dayA - dayB || idA - idB;
  });
}

// Plus petit Faits ; égalité : premier dans l'ordre circulaire qui suit le
// dernier à l'avoir fait (order[0] si personne n'a rien fait). `exclude` écarte des
// membres pour ce tour (E04 : les absents) ; si tout le monde est écarté, personne ne l'est.
export function nextHolder(order, faits, last, exclude = []) {
  const retenus = order.filter((m) => !exclude.includes(m));
  const kept = retenus.length ? retenus : order;
  const lowest = Math.min(...kept.map((m) => faits[m]));
  const start = last ? (order.indexOf(last) + 1) % order.length : 0;

  for (let step = 0; step < order.length; step += 1) {
    const member = order[(start + step) % order.length];
    if (kept.includes(member) && faits[member] === lowest) return member;
  }

  throw new Error('inatteignable');
}

// Retard[m] = max Faits - Faits[m].
export function retardOf(faits) {
  const top = Math.max(...Object.values(faits));

  return Object.fromEntries(Object.entries(faits).map(([m, n]) => [m, top - n]));
}

// Les absences changent les comptes des obligations au tour par tour simples (poubelles,
// lave-vaisselle) ; les textiles et l'aspirateur ont leurs propres tours.
function compteLesAbsences(config, obligation) {
  const spec = config.obligations[obligation];

  return !spec.cadence && !spec.saturday_rotation;
}

// absences (E04 T1) : [{ membre, debut, fin }], vide par défaut. Sans absence, ou sans jour, le
// résultat est celui d'avant. Avec absences : un membre revenu repart au plus petit compte des
// présents (une seule fois), un absent du jour ne reçoit pas le tour, et `absents` figure dans
// l'état quand il y en a.
export function turnState(
  config, obligation, events, voidedIds = [], baselineAfterId = 0, onDay = null, absences = []
) {
  specOf(config, obligation, KIND_TURNS);
  const { order } = config;
  const counted = countedEvents(config, obligation, events, voidedIds, onDay);

  let faits = Object.fromEntries(order.map((m) => [m, 0]));

  for (const event of counted) {
    if (event.id > baselineAfterId) faits[event.performed_by] += 1;
  }

  let absents = [];

  if (absences.length && onDay !== null && compteLesAbsences(config, obligation)) {
    const comptesAu = (fin) => {
      const vus = Object.fromEntries(order.map((m) => [m, 0]));

      for (const event of counted) {
        if (event.id > baselineAfterId && event.day <= fin) vus[event.performed_by] += 1;
      }

      return vus;
    };

    faits = ajouterBonus(faits, bonusDeRetour({ membres: order, absences, jour: onDay, comptesAu }));
    absents = absentsLe(order, absences, onDay);
  }

  const last = counted.length ? counted[counted.length - 1] : null;
  const passages = Object.fromEntries(order.map((m) => [m, null]));

  for (const event of counted) passages[event.performed_by] = event.day;

  const etat = {
    obligation,
    faits,
    retard: retardOf(faits),
    dernier: last ? last.performed_by : null,
    dernier_jour: last ? last.day : null,
    dernier_passage: passages,
    prochain: nextHolder(order, faits, last ? last.performed_by : null, absents),
    remise_a_zero_apres: baselineAfterId
  };

  if (absents.length) etat.absents = absents;

  return etat;
}

// Membres au seuil de retard, pour une obligation dont les alertes sont
// prévues. Trié par retard décroissant puis par ordre.
export function retardAlerts(config, state) {
  const { retard } = config;

  if (!retard.alert_obligations.includes(state.obligation)) return [];

  const { order } = config;

  return Object.entries(state.retard)
    .filter(([m, n]) => n >= (retard.thresholds?.[state.obligation] ?? retard.threshold)
      && !(state.absents ?? []).includes(m))
    .sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]));
}

// ============================================================
// RAPPELS (étapes E7, E9 et E10) : jumeaux de engine/obligation_rules.py.
// Parité vérifiée par app/test/obligationReminders.test.js, qui rejoue
// tests/fixtures/obligation_reminder_cases.json générée par Python.
// ============================================================

export const KIND_TURN_NUDGE = 'turn_nudge';
export const KIND_RETARD_ALERT = 'retard_alert';

const DEFAULT_REMINDER_WEEKDAY = '18:00';
const DEFAULT_REMINDER_WEEKEND = '10:00';

// 0 = dimanche ... 6 = samedi (date calendaire, midi UTC).
export function dayOfWeek(day) {
  return new Date(`${parseDay(day)}T12:00:00Z`).getUTCDay();
}

export function shiftDay(day, count) {
  const parsed = new Date(`${parseDay(day)}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + count);

  return parsed.toISOString().slice(0, 10);
}

export function reminderHours(config) {
  const block = config.send_windows.reminder_hours || {};

  return [
    block.weekday ?? DEFAULT_REMINDER_WEEKDAY,
    block.weekend ?? DEFAULT_REMINDER_WEEKEND
  ];
}

// 18:00 du lundi au vendredi, 10:00 le samedi et le dimanche.
export function reminderNotBefore(config, day) {
  const [weekday, weekend] = reminderHours(config);
  const dow = dayOfWeek(day);

  return dow >= 1 && dow <= 5 ? weekday : weekend;
}

// Dimanche qui ouvre la semaine (dimanche au samedi) du jour.
export function weekSunday(day) {
  return shiftDay(day, -dayOfWeek(day));
}

export function isGrandMenageWeek(config, day) {
  const block = config.grand_menage;

  if (!block) return false;

  const delta = dayNumber(weekSunday(day)) - dayNumber(block.anchor);

  return delta >= 0 && delta % block.interval_days === 0;
}

// Textiles : rotation calendaire sur les samedis hors semaine de grand
// ménage. { day, eligible, holder, reason }.
export function saturdayTurn(config, obligation, day, moteur = null) {
  const spec = specOf(config, obligation, KIND_TURNS);
  const rotation = spec.saturday_rotation;

  if (!rotation) throw new Error(`${obligation} n'a pas de rotation du samedi.`);

  parseDay(day);
  const result = { day, eligible: false, holder: null, reason: null };

  if (dayOfWeek(day) !== 6) {
    result.reason = 'not_saturday';
  } else if (dayNumber(day) < dayNumber(rotation.anchor.day)) {
    result.reason = 'before_start';
  } else if (isGrandMenageWeek(config, day)) {
    result.reason = 'grand_menage_week';
  } else {
    const { order } = config;
    let count = 0;

    for (let current = shiftDay(rotation.anchor.day, 7);
      dayNumber(current) <= dayNumber(day); current = shiftDay(current, 7)) {
      if (!isGrandMenageWeek(config, current)) count += 1;
    }

    result.eligible = true;
    result.holder = order[mod(order.indexOf(rotation.anchor.member) + count, order.length)];

    // Après la bascule : le titulaire du tour que le moteur a écrit pour ce samedi (un rattrapage
    // de dette le change) l'emporte sur la rotation recalculée.
    const ecrit = moteur?.[obligation]?.find((tour) => tour.jour === day);

    if (ecrit) result.holder = ecrit.titulaire;
  }

  return result;
}

// { after, since } de la dernière remise à zéro (0 et null sans remise à zéro).
export function latestBaseline(baselines, obligation) {
  const mine = baselines.filter((b) => b.obligation === obligation);

  if (!mine.length) return { after: 0, since: null };

  const latest = mine.reduce((a, b) => (b.after_event_id > a.after_event_id ? b : a));
  const created = String(latest.created_at || '').slice(0, 10);

  return { after: latest.after_event_id, since: DAY_RE.test(created) ? created : null };
}

// Aspirateur d'entretien : état au jour donné, rejoué jour par jour depuis le
// grand livre et les rappels envoyés (reminders : [{obligation, member, day}],
// statut sent, seuls ceux d'avant le jour comptent). Jumeau de cadence_replay
// (engine/obligation_rules.py), qui porte les règles. null sans passage noté
// ni cadence.start.
export function cadenceReplay(
  config, obligation, events, voidedIds = [], baselineAfterId = 0, day = null,
  reminders = [], baselineDay = null, moteur = null
) {
  const spec = specOf(config, obligation, KIND_TURNS);
  const { cadence } = spec;

  if (!cadence) throw new Error(`${obligation} n'a pas de cadence.`);

  parseDay(day);
  const { order } = config;
  const counted = countedEvents(config, obligation, events, voidedIds, day);
  const start = cadence.start ? parseDay(cadence.start) : null;
  const origins = counted.slice(0, 1).map((e) => e.day);

  if (start !== null) origins.push(start);
  if (!origins.length) return null;

  const margin = cadence.final_day - cadence.first_day;
  const since = baselineDay ? parseDay(baselineDay) : null;
  const sent = new Map();

  for (const reminder of reminders) {
    if (reminder.obligation !== obligation) continue;

    const when = parseDay(reminder.day);

    if (when < day && order.includes(reminder.member)) {
      if (!sent.has(when)) sent.set(when, []);
      sent.get(when).push(reminder.member);
    }
  }

  const faits = Object.fromEntries(order.map((m) => [m, 0]));
  const misses = [];
  let cycle = [];
  let last = null;
  let lastDoneDay = null;
  let ref = start;
  let source = start === null ? null : 'start';
  let turn = null;
  let index = 0;

  const rotation = () => {
    const counts = { ...faits };

    for (const miss of misses) {
      if (!miss.redeemed && (since === null || miss.day >= since)) counts[miss.member] += 1;
    }

    return nextHolder(order, counts, last);
  };
  const dueDay = () => (ref === null
    ? null
    : shiftDay(ref, source === 'missed' ? 1 : cadence.first_day));

  for (let current = origins.sort()[0]; current <= day; current = shiftDay(current, 1)) {
    if (turn !== null && current > shiftDay(turn.start, margin)) {
      const miss = { member: turn.member, day: shiftDay(turn.start, margin), redeemed: false };
      misses.push(miss);
      cycle.push(miss);
      last = turn.member;
      ref = miss.day;
      source = 'missed';
      turn = null;
    }

    const due = dueDay();

    if (turn === null && current < day && sent.has(current) && due !== null && current >= due) {
      const holder = rotation();
      const reminded = sent.get(current);
      turn = { member: reminded.includes(holder) ? holder : reminded[0], start: current };
    }

    while (index < counted.length && counted[index].day === current) {
      const event = counted[index];
      const performer = event.performed_by;

      if (event.id > baselineAfterId) faits[performer] += 1;

      const redeemed = cycle.find((m) => m.member === performer && !m.redeemed);
      if (redeemed) redeemed.redeemed = true;

      cycle = [];
      last = performer;
      lastDoneDay = current;
      ref = current;
      source = 'passage';
      turn = null;
      index += 1;
    }
  }

  // Après la bascule, le tour écrit par le moteur fait foi : le titulaire, le jour du premier rappel
  // (le jour du tour), l'échéance (jour du tour + marge) et les tours manqués (ratés écrits). Sans
  // tour ouvert écrit, ou avant la bascule, le calcul d'avant reste. Les ratés d'avant le moteur
  // (calculés d'après l'historique) restent comptés.
  const ecrits = moteur?.[obligation] ?? [];
  const ouvert = ecrits.find((tour) => tour.etat === 'prévu' || tour.etat === 'rappelé');
  let tousLesRates = misses;

  if (ouvert) {
    const premier = ecrits.find((tour) => tour.origine === 'moteur');
    const avant = misses.filter((m) => premier === undefined || m.day < premier.jour);
    const ecritsRates = ecrits
      .filter((tour) => tour.etat === 'raté')
      .map((tour) => ({ member: tour.titulaire, day: shiftDay(tour.jour, margin) }));

    tousLesRates = [...avant, ...ecritsRates];
  }

  const kept = tousLesRates.filter((m) => since === null || m.day >= since);
  const missed = Object.fromEntries(
    order.map((m) => [m, kept.filter((x) => x.member === m).length])
  );
  const announce = {};

  for (const member of order) {
    const days = kept.filter((x) => x.member === member).map((x) => x.day);

    if (!days.length) continue;

    const latest = days.sort().at(-1);
    const told = [...sent].some(([when, reminded]) => when > latest && reminded.includes(member));

    if (!told) announce[member] = missed[member];
  }

  const holder = ouvert ? ouvert.titulaire : (turn !== null ? turn.member : rotation());
  const due = dueDay();
  let stage = null;
  let deadline = null;

  if (ouvert) {
    deadline = shiftDay(ouvert.jour, margin);

    if (day >= ouvert.jour && day <= deadline) {
      const rappele = [...sent].some(([when, reminded]) => (
        when >= ouvert.jour && reminded.includes(ouvert.titulaire)
      ));

      if (!rappele) stage = 'first';
      else if (day === deadline) stage = 'final';
    }
  } else if (turn !== null) {
    deadline = shiftDay(turn.start, margin);
    if (day === deadline) stage = 'final';
  } else if (due !== null && day >= due) {
    stage = 'first';
    deadline = shiftDay(day, margin);
  }

  return {
    holder,
    stage,
    ref_day: ref,
    source,
    deadline,
    last_done_day: lastDoneDay,
    missed,
    announce
  };
}

// Rappel à préparer le jour donné, ou null : { holder, stage, ref_day, source,
// deadline, last_done_day, missed_count, state_ref } (stage first ou final ;
// source passage, start ou missed).
export function cadenceReminder(
  config, obligation, events, voidedIds = [], baselineAfterId = 0, day = null,
  reminders = [], baselineDay = null, moteur = null
) {
  const state = cadenceReplay(
    config, obligation, events, voidedIds, baselineAfterId, day, reminders, baselineDay, moteur
  );

  if (state === null || state.stage === null) return null;

  const { holder, stage } = state;

  return {
    holder,
    stage,
    ref_day: state.ref_day,
    source: state.source,
    deadline: state.deadline,
    last_done_day: state.last_done_day,
    missed_count: stage === 'first' ? (state.announce[holder] ?? 0) : 0,
    state_ref: `${holder}|${state.ref_day}|${stage}|${state.source}`
  };
}

// Prochain samedi éligible (jour compris) de la rotation du samedi.
export function nextSaturdayTurn(config, obligation, day, moteur = null) {
  const spec = specOf(config, obligation, KIND_TURNS);
  parseDay(day);
  const anchor = spec.saturday_rotation.anchor.day;
  let current = day > anchor ? day : anchor;
  current = shiftDay(current, (6 - dayOfWeek(current) + 7) % 7);

  while (isGrandMenageWeek(config, current)) current = shiftDay(current, 7);

  const turn = saturdayTurn(config, obligation, current, moteur);

  return { day: turn.day, holder: turn.holder };
}

export function retardStateRef(member, faits, top, epoch) {
  return `${member}|${faits}|${top}|${epoch}`;
}

// { member, faits, top, epoch } ou null.
export function parseRetardStateRef(value) {
  const parts = String(value).split('|');

  if (parts.length !== 4) return null;

  const numbers = parts.slice(1).map((part) => (/^-?\d+$/.test(part) ? Number(part) : NaN));

  if (numbers.some(Number.isNaN)) return null;

  return { member: parts[0], faits: numbers[0], top: numbers[1], epoch: numbers[2] };
}

// Déséquilibre d'un membre pour une obligation : { level, stateRef }
// calculés d'après le grand livre au jour donné (recalcul à l'envoi).
export function retardPosition(
  config, obligation, member, events, voidedIds = [], baselines = [], day = null, absences = []
) {
  specOf(config, obligation, KIND_TURNS);
  memberOf(config, member);
  const epoch = Math.max(
    0, ...baselines.filter((b) => b.obligation === obligation).map((b) => b.after_event_id)
  );
  const state = turnState(config, obligation, events, voidedIds, epoch, day, absences);
  const top = Math.max(...Object.values(state.faits));
  const position = {
    level: state.retard[member],
    faits: state.faits[member],
    top,
    epoch,
    stateRef: retardStateRef(member, state.faits[member], top, epoch)
  };

  // Absent ce jour-là : aucun message de retard (E04), la clé `absent` n'existe que dans ce cas.
  if ((state.absents ?? []).includes(member)) position.absent = true;

  return position;
}

// ============================================================
// ÉTAT COMPLET
// ============================================================

export function lastDone(config, obligation, events, voidedIds = [], onDay = null) {
  const counted = countedEvents(config, obligation, events, voidedIds, onDay);

  if (!counted.length) return null;

  const last = counted[counted.length - 1];

  return { membre: last.performed_by, jour: last.day };
}

// baselines : lignes de ob_baselines ; la plus récente (plus grand
// after_event_id) d'une obligation fait foi. Les événements datés après
// le jour sont ignorés.
export function stateOn(
  config, day, events, voidedIds = [], baselines = [], overrides = [], reminders = [], moteur = null,
  absences = []
) {
  parseDay(day);
  const result = {};

  for (const [name, spec] of Object.entries(config.obligations)) {
    let entry;

    if (spec.kind === KIND_CALENDAR) {
      entry = calendarHolder(config, name, day, overrides);
      entry.dernier_passage = lastDone(config, name, events, voidedIds, day);
    } else {
      const after = Math.max(
        0, ...baselines.filter((b) => b.obligation === name).map((b) => b.after_event_id)
      );

      entry = turnState(config, name, events, voidedIds, after, day, absences);
      entry.alertes_retard = retardAlerts(config, entry)
        .map(([membre, retard]) => ({ membre, retard }));

      // « prochain » suit la règle propre à l'obligation : rotation du samedi
      // (textiles) ou tours de l'aspirateur, rappels envoyés compris.
      if (spec.saturday_rotation) {
        const upcoming = nextSaturdayTurn(config, name, day, moteur);
        entry.prochain = upcoming.holder;
        entry.prochain_samedi = upcoming.day;
      } else if (spec.cadence) {
        const { after: sinceId, since } = latestBaseline(baselines, name);
        const replay = cadenceReplay(
          config, name, events, voidedIds, sinceId, day, reminders, since, moteur
        );

        if (replay !== null) entry.prochain = replay.holder;
      }
    }

    entry.label = spec.label;
    entry.kind = spec.kind;
    result[name] = entry;
  }

  return result;
}

// ============================================================
// LECTURE EN BASE (SELECT seulement)
// ============================================================

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function obligationTablesPresent(db) {
  return READ_TABLES.every((name) => tablePresent(db, name));
}

const plain = (rows) => rows.map((row) => ({ ...row }));

export function loadEvents(db) {
  basculeActive(db);
  return plain(db.prepare('SELECT * FROM ob_events ORDER BY id').all());
}

export function loadVoidIds(db) {
  basculeActive(db);
  return db.prepare('SELECT event_id FROM ob_event_voids').all().map((r) => r.event_id);
}

export function loadBaselines(db) {
  return plain(db.prepare('SELECT * FROM ob_baselines ORDER BY id').all());
}

export function loadOverrides(db) {
  basculeActive(db);
  return plain(db.prepare('SELECT * FROM ob_calendar_overrides ORDER BY id').all());
}

// { nom: booléen }, déduit des fonctions (sw_fonctions) ; aucune table :
// aucun interrupteur (tout est éteint).
export function loadSwitches(db) {
  return interrupteurs(db);
}

// Rappels de tour réellement envoyés (statut sent uniquement). Table du
// transport ou des membres absente : aucun.
export function loadSentNudges(db) {
  if (!tablePresent(db, 'ob_delivery') || !tablePresent(db, 'members')) return [];

  return plain(db.prepare(`
    SELECT d.obligation, d.delivery_day AS day, m.name AS member
    FROM ob_delivery AS d
    JOIN members AS m ON m.id = d.member_id
    WHERE d.kind = ? AND d.status = 'sent'
    ORDER BY d.delivery_day, d.delivery_key
  `).all(KIND_TURN_NUDGE));
}

export function statesNow(db, config, day) {
  return stateOn(
    config, day, loadEvents(db), loadVoidIds(db), loadBaselines(db), loadOverrides(db),
    loadSentNudges(db), toursDuMoteur(db), absencesPourCalcul(db)
  );
}

// ============================================================
// INTERRUPTEURS CÔTÉ AGENT
// ============================================================

export function toolSwitch(obligation) {
  return `${obligation}.tools`;
}

export const HANDBOOK_SWITCH = 'handbook.read';

// Obligations dont l'outil de consultation est allumé (liste vide si les
// tables manquent ou si la configuration est illisible : fermé par défaut).
export function enabledTurnObligations(db, file = OBLIGATIONS_FILE) {
  try {
    if (!obligationTablesPresent(db)) return [];

    const switches = loadSwitches(db);
    const config = loadObligationConfig(file);

    return obligationNames(config).filter((name) => switches[toolSwitch(name)] === true);
  } catch {
    return [];
  }
}

export function handbookSwitchOn(db) {
  try {
    return loadSwitches(db)[HANDBOOK_SWITCH] === true;
  } catch {
    return false;
  }
}

// Le retard compte pour une obligation seulement si ses alertes sont
// prévues (config) ou si <obl>.retard est allumé (plan §2.5).
export function retardCounts(config, switches, obligation) {
  return config.retard.alert_obligations.includes(obligation) ||
    switches[`${obligation}.retard`] === true;
}
