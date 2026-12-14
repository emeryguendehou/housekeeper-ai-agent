// C2, tâche non finie à l'échéance (plan docs/architecture/phase6d-f7-f8-c2-c3.md,
// section 5). Fonctions pures : aucune lecture ni écriture de base, aucun envoi.
// L'état d'une tâche à l'échéance est calculé à la lecture, jamais stocké.
// Jumelle Python : engine/cleaning_outcomes.py (cas communs dans
// tests/fixtures/cleaning_outcome_cases.json).
//
// Jours au format AAAA-MM-JJ (Paris). Échéance effective (fêtes comprises),
// jamais le samedi technique ni l'heure 12:00 de due_at.
//
// Forme d'un cycle : { sunday, saturday, deadline, declarable, tasks }.
// `declarable` vaut vrai pour les deux cycles que « c'est fait » accepte
// (cycle en cours et cycle précédent, règle de completionFlow.acceptedCycles).

import { localDueDay } from './productionOutboxSender.js';

export const OUTCOME_ON_TIME = 'faite_a_temps';
export const OUTCOME_LATE_DONE = 'faite_en_retard';
export const OUTCOME_TO_DO = 'a_faire';
export const OUTCOME_OVERDUE = 'en_retard';
export const OUTCOME_CLOSED = 'non_faite_close';
export const OUTCOME_BLOCKED = 'bloquee_par_aspirateur';

export const OUTCOMES = Object.freeze([
  OUTCOME_ON_TIME,
  OUTCOME_LATE_DONE,
  OUTCOME_TO_DO,
  OUTCOME_OVERDUE,
  OUTCOME_CLOSED,
  OUTCOME_BLOCKED
]);

export const OPEN_STATUSES = Object.freeze(['pending', 'in_progress']);
export const DONE_STATUSES = Object.freeze(['completed', 'verified']);

// Cycle en cours (dimanche <= jour <= samedi) et cycle précédent (dernier
// cycle dont le samedi est passé), comme completionFlow.acceptedCycles.
export function declarableCycles(cycles, today) {
  const sorted = [...cycles].sort((a, b) => a.sunday.localeCompare(b.sunday));
  const current = sorted.find((c) => c.sunday <= today && today <= c.saturday) || null;
  const previous = [...sorted].reverse().find((c) => c.saturday < today) || null;

  return { current, previous };
}

// Les mêmes cycles, chacun avec `declarable`.
export function annotateDeclarable(cycles, today) {
  const { current, previous } = declarableCycles(cycles, today);
  const open = new Set([current?.sunday, previous?.sunday].filter(Boolean));

  return cycles.map((cycle) => ({ ...cycle, declarable: open.has(cycle.sunday) }));
}

function doneDay(value) {
  try {
    return localDueDay(value);
  } catch {
    return null;
  }
}

// État d'une tâche à l'échéance, ou null (statut hors faite ou ouverte,
// par exemple une tâche annulée).
//
// Priorité, du plus fort au plus faible : tâche faite (à temps ou en retard),
// cycle clos sans qu'elle soit faite, en retard, serpillière en attente de
// l'aspirateur, à faire. Une tâche faite sans horodatage lisible n'est jamais
// comptée en retard.
export function cleaningOutcome(task, cycle, today) {
  if (DONE_STATUSES.includes(task.status)) {
    const day = doneDay(task.completed_at);

    return day !== null && day > cycle.deadline ? OUTCOME_LATE_DONE : OUTCOME_ON_TIME;
  }

  if (!OPEN_STATUSES.includes(task.status)) return null;

  if (today > cycle.deadline) {
    return cycle.declarable ? OUTCOME_OVERDUE : OUTCOME_CLOSED;
  }

  if (task.task_code === 'mop') {
    const vacuum = (cycle.tasks || []).find((t) => t.task_code === 'vacuum_deep');

    if (!vacuum || vacuum.status !== 'completed') return OUTCOME_BLOCKED;
  }

  return OUTCOME_TO_DO;
}
