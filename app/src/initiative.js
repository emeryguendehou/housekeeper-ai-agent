// Initiative de contact du bot (phase 6d, F8a) : plan
// docs/architecture/phase6d-f7-f8-c2-c3.md section 4. Côté agent, ce module ne
// DÉCIDE rien et n'envoie rien : les initiatives sont préparées par
// engine/initiative_prepare.py (via obligations_prepare.py) dans ob_delivery,
// et envoyées par le transport des obligations (obligationOutbox.js). Ce
// fichier fournit au transport la configuration, la revalidation de l'état à
// l'envoi (tâche encore en retard, préférence de rappel, cadence) et les
// plafonds (1 par jour, 3 sur 7 jours glissants par personne).
//
// Jumelle de engine/initiative_prepare.py. Fermé en cas de doute : toute
// erreur de lecture écarte le message.

import { readFileSync } from 'node:fs';

import { reminderDays, listCycles, reminderCadence, declaredRecently, CADENCE_AVANCEMENT } from './completionFlow.js';
import { lireSilence } from './joursSilence.js';
import {
  OPEN_STATUSES,
  OUTCOME_BLOCKED,
  OUTCOME_OVERDUE,
  annotateDeclarable,
  cleaningOutcome
} from './cleaningOutcomes.js';
import { dayOfWeek, shiftDay } from './obligations.js';
import { evaluateForMember } from './reminderPolicy.js';

export function initiativeFile() {
  return process.env.HOUSEKEEPER_INITIATIVE_FILE || '/app/config/initiative.json';
}

export const INITIATIVE_SWITCH = 'initiative';
export const INITIATIVE_KIND = 'initiative';
export const INITIATIVE_OBLIGATION = 'initiative';
export const INITIATIVE_CASES = Object.freeze(['overdue_task', 'mop_blocked']);
export const ALL_CASES = Object.freeze([
  'agreement_expiring', 'rule_vote_pending', 'overdue_task', 'mop_blocked', 'commitment_day'
]);
export const ROLLING_DAYS = 7;

export const switchOfCase = (name) => `initiative.${name}`;

// Cas d'une clé ob:initiative:<cas>:<réf>:m<id>, ou null.
export function caseOfKey(key) {
  const parts = String(key).split(':');

  if (parts.length !== 5 || parts[0] !== 'ob' || parts[1] !== 'initiative') return null;

  return ALL_CASES.includes(parts[2]) ? parts[2] : null;
}

// ============================================================
// CONFIGURATION (jumelle de engine/initiative_prepare.py)
// ============================================================

export class InitiativeConfigError extends Error {}

export const DEFAULTS = Object.freeze({
  max_per_member_per_day: 1,
  max_per_member_per_7_days: 3,
  priority: [...ALL_CASES],
  preference_blocks: ['overdue_task', 'mop_blocked'],
  overdue_task: { repeat: 'once' },
  mop_blocked: { skip_when_cleaning_reminder: true }
});

const isInt = (value) => Number.isInteger(value);
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateInitiativeConfig(config) {
  if (!isPlain(config)) throw new InitiativeConfigError('initiative.json doit être un objet.');

  const unknown = Object.keys(config).filter((key) => !key.startsWith('_') && !(key in DEFAULTS));

  if (unknown.length) throw new InitiativeConfigError(`Clé inconnue : ${unknown.sort().join(', ')}.`);

  const merged = JSON.parse(JSON.stringify(DEFAULTS));

  for (const [key, value] of Object.entries(config)) {
    if (!key.startsWith('_')) merged[key] = value;
  }

  for (const [key, low, high] of [
    ['max_per_member_per_day', 1, 3],
    ['max_per_member_per_7_days', 1, 21]
  ]) {
    if (!isInt(merged[key]) || merged[key] < low || merged[key] > high) {
      throw new InitiativeConfigError(`${key} : entier de ${low} à ${high} attendu.`);
    }
  }

  if (merged.max_per_member_per_day > merged.max_per_member_per_7_days) {
    throw new InitiativeConfigError(
      'max_per_member_per_day ne peut pas dépasser max_per_member_per_7_days.'
    );
  }

  const { priority } = merged;

  if (!Array.isArray(priority) || [...priority].sort().join() !== [...ALL_CASES].sort().join()) {
    throw new InitiativeConfigError('priority : liste des cinq cas, chacun une fois.');
  }

  const blocks = merged.preference_blocks;

  if (!Array.isArray(blocks) || blocks.some((b) => !ALL_CASES.includes(b)) || new Set(blocks).size !== blocks.length) {
    throw new InitiativeConfigError('preference_blocks : liste de cas distincts attendue.');
  }

  const overdue = merged.overdue_task;

  if (
    !isPlain(overdue) ||
    Object.keys(overdue).some((key) => !key.startsWith('_') && key !== 'repeat') ||
    overdue.repeat !== 'once'
  ) {
    throw new InitiativeConfigError('overdue_task.repeat : seule la valeur once est prise en charge.');
  }

  const mop = merged.mop_blocked;

  if (
    !isPlain(mop) ||
    Object.keys(mop).some((key) => !key.startsWith('_') && key !== 'skip_when_cleaning_reminder') ||
    typeof mop.skip_when_cleaning_reminder !== 'boolean'
  ) {
    throw new InitiativeConfigError('mop_blocked.skip_when_cleaning_reminder : booléen attendu.');
  }

  return merged;
}

// Illisible ou invalide : null (le transport écarte alors les initiatives).
export function readInitiativeConfig(file = initiativeFile()) {
  try {
    return validateInitiativeConfig(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

// ============================================================
// RÈGLES PURES (jumelles de initiative_prepare.py)
// ============================================================

// Premier dimanche strictement après le jour.
export function nextSundayAfter(day) {
  const dow = dayOfWeek(day);

  return shiftDay(day, dow === 0 ? 7 : 7 - dow);
}

export function windowStart(day) {
  return shiftDay(day, -(ROLLING_DAYS - 1));
}

// Plafonds : 1 par jour et 3 sur 7 jours glissants (le jour et les 6
// précédents) par personne, sur les initiatives parties, ambiguës ou
// réservées. Retourne null ou la raison.
export function initiativeCapProblem(db, row, config) {
  const rows = db.prepare(`
    SELECT delivery_day FROM ob_delivery
    WHERE kind = ? AND member_id = ? AND delivery_key != ?
      AND status IN ('sent', 'ambiguous', 'reserved')
      AND delivery_day >= ? AND delivery_day <= ?
  `).all(INITIATIVE_KIND, row.member_id, row.delivery_key, windowStart(row.delivery_day), row.delivery_day);

  if (rows.filter((r) => r.delivery_day === row.delivery_day).length >= config.max_per_member_per_day) {
    return 'initiative_cap_day';
  }

  if (rows.length >= config.max_per_member_per_7_days) return 'initiative_cap_week';

  return null;
}

// Revalidation à l'envoi (sous verrou). Retourne null si l'initiative est
// encore voulue, sinon la raison d'écart. today : jour de Paris.
// Un rappel du grand ménage est-il prévu ce jour pour ce membre ? Jumelle de
// engine/initiative_prepare.cleaning_reminder_planned (E02 story 2.5). Fonction éteinte : le calendrier
// des rappels, comme avant. Fonction rappels_avancement allumée : le rappel du jour est un fait, pas un
// calendrier. Le message « serpillière bloquée » est toujours préparé la veille de l'échéance ; à
// l'envoi, le rappel du membre est « prévu » seulement s'il existe dans nm_delivery (ce cycle, ce jour)
// et n'est pas écarté :
//  - envoyé, ambigu ou réservé : il est parti ou part, le message est écarté (un seul message) ;
//  - encore planned : il part, sauf déclaration récente du membre (le seul écart décidé à l'envoi, voir
//    productionOutboxSender.js, recent_declaration) ;
//  - absent (sauté à la préparation de 9 h 45, plafond de 4), skipped ou expired : le message est gardé.
// La passe du grand ménage (nm_delivery) précède celle des obligations dans le même passage, et les deux
// partent à partir de 18 h en semaine, 10 h le week-end (notBefore et reminder_hours) : au moment où la
// serpillière est jugée, le rappel a déjà eu sa chance de partir.
function cleaningReminderPlanned(db, memberName, sunday, deadline, today) {
  const cadence = reminderCadence(db);

  if (cadence !== CADENCE_AVANCEMENT) {
    return reminderDays(sunday, deadline, lireSilence(db, today), cadence).includes(today);
  }

  const member = db.prepare('SELECT id FROM members WHERE name = ? AND active = 1').get(memberName);

  if (!member) return false;

  // Une seule clé par membre et par jour (prod:remind:<jour>:m<id>) : au plus une ligne.
  const reminder = db.prepare(`
    SELECT status FROM nm_delivery
    WHERE kind = 'cleaning_reminder' AND member_id = ? AND cycle_sunday = ? AND delivery_day = ?
  `).get(member.id, sunday, today);

  if (!reminder) return false;

  if (['sent', 'ambiguous', 'reserved'].includes(reminder.status)) return true;

  if (reminder.status === 'planned') return !declaredRecently(db, memberName, today);

  return false;
}

export function initiativeProblem(db, row, today, config) {
  const name = caseOfKey(row.delivery_key);

  if (!name || !INITIATIVE_CASES.includes(name)) return 'state_changed';

  const parts = String(row.state_ref).split('|');

  if (parts[0] !== name) return 'state_changed';

  const cycles = annotateDeclarable(listCycles(db), today);
  let member;

  if (name === 'overdue_task') {
    const [, sunday, taskCode, who, deadline] = parts;
    const cycle = cycles.find((c) => c.sunday === sunday);

    if (!cycle || cycle.deadline !== deadline || nextSundayAfter(deadline) !== today) return 'state_changed';

    const task = cycle.tasks.find((t) => t.task_code === taskCode);

    if (!task || task.assigned_to !== who || cleaningOutcome(task, cycle, today) !== OUTCOME_OVERDUE) {
      return 'state_changed';
    }

    member = who;
  } else {
    const [, sunday, who, deadline] = parts;
    const cycle = cycles.find((c) => c.sunday === sunday);

    if (!cycle || cycle.deadline !== deadline || shiftDay(deadline, -1) !== today || sunday > today) {
      return 'state_changed';
    }

    const vacuum = cycle.tasks.find((t) => t.task_code === 'vacuum_deep');
    const mop = cycle.tasks.find((t) => t.task_code === 'mop');

    if (
      !vacuum || !mop || vacuum.assigned_to !== who ||
      !OPEN_STATUSES.includes(vacuum.status) ||
      cleaningOutcome(mop, cycle, today) !== OUTCOME_BLOCKED
    ) {
      return 'state_changed';
    }

    if (config.mop_blocked.skip_when_cleaning_reminder && cleaningReminderPlanned(db, who, sunday, deadline, today)) {
      return 'cleaning_reminder_planned';
    }

    member = who;
  }

  const hasPreferences = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_reminder_preferences'"
  ).get();

  if (config.preference_blocks.includes(name) && hasPreferences) {
    try {
      if (evaluateForMember(db, member, today, 'cleaning_reminder').send_reminder !== true) {
        return 'preference_off';
      }
    } catch {
      return 'state_error';
    }
  }

  return null;
}
