// Grand ménage entre colocataires (F7b et C3, plan docs/architecture/
// phase6e-f7b-c3.md) : contrôles et écritures propres à l'échange de tâches,
// au remplacement et à la contestation d'un témoignage. Le cycle de vie des
// demandes (accords, expiration, messages) reste dans agreements.js, seul
// appelant de ce module.
//
// - Un échange vaut pour le cycle en cours et la suite des deux personnes :
//   tm_tasks est réaffecté et une ligne hk_cycle_swaps est lue par le
//   générateur (engine/cleaning_variants.py). Ni le plan ni les gels ne sont
//   réécrits.
// - Décision du 13/12/2026 : l'accord vaut exception, un échange reste
//   toujours possible, même s'il fait refaire une tâche. La rotation
//   automatique, elle, ne répète jamais.
// - Chaque contrôle est fait à la proposition ET à l'application.
// - Aucune fonction n'ouvre de transaction.

import {
  CLEANING_CODES,
  acceptedCycles,
  completeReplacement,
  currentCompletion,
  reopenCore
} from './completionFlow.js';
import { tachesParTaille } from './reglesFoyer.js';
import { jourParis } from './tours/jours.js';
import { localDueDay } from './productionOutboxSender.js';
import { basculeActive } from './tours/lecture.js';
import { consigner, echangerGrandMenage, revertirEchange } from './tours/service.js';

export const CLEANING_SWAP_TABLES = Object.freeze([
  'tm_tasks', 'hk_task_reassignments', 'hk_cycle_swaps'
]);
export const REPLACEMENT_TABLES = Object.freeze([
  'tm_tasks', 'tm_events', 'hk_task_replacements'
]);
export const CONTEST_TABLES = Object.freeze([
  'tm_tasks', 'tm_events', 'hk_completion_reversals', 'hk_task_attestations'
]);

export const CLAIM_TOOL_NAMES = Object.freeze([
  'declare_cleaning_done_for_other',
  'contest_cleaning_attestation'
]);

// Dernier cycle du plan figé (VARIANTS_START - 14 jours), jumeau de
// engine/cleaning_variants.py : un échange vaut au moins jusque-là.
export const LAST_PLAN_SUNDAY = '2027-01-10';

export const HEAVY_CODES = Object.freeze(['bathroom', 'kitchen', 'common']);
export const LIGHT_CODES = Object.freeze(['toilets', 'vacuum_deep', 'mop']);

const OPEN = Object.freeze(['pending', 'in_progress']);

// Les tailles viennent des règles du foyer (fonction regles_source_unique), sinon des deux listes ci-dessus.
export function sizeOf(code, jour = jourParis(new Date())) {
  const { grosses, petites } = tachesParTaille(jour) ?? { grosses: HEAVY_CODES, petites: LIGHT_CODES };

  if (grosses.includes(code)) return 'heavy';
  if (petites.includes(code)) return 'light';

  return null;
}

// E04 T4 : une recherche de remplaçant est ouverte (ou posée au groupe) sur cette tâche de ce grand ménage. Un échange
// ou un remplacement entre membres est alors refusé : la tâche ne change pas de mains pendant qu'on lui cherche
// quelqu'un. Sans la table des recherches, ou sans recherche en cours : jamais.
export function rechercheOuverteSur(db, sunday, code) {
  if (!tablePresent(db, 'rp_demandes')) return false;

  return Boolean(db.prepare(`
    SELECT 1 FROM rp_demandes d
    WHERE d.tache = ? AND d.etat IN ('ouvert', 'demandé au groupe')
      AND (SELECT c.dimanche FROM tr_cycles c
           WHERE c.id = COALESCE(d.cycle_id, (SELECT t.cycle_id FROM tr_tours t WHERE t.id = d.tour_id))) = ?
  `).get(code, sunday));
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function tablesPresent(db, names) {
  return names.every((name) => tablePresent(db, name));
}

// Dernier cycle dont la répartition est déjà fixée (plan ou gel), jumeau de
// cleaning_variants.swap_applies_until (fixture commune).
export function swapAppliesUntil(db) {
  if (!tablePresent(db, 'tg_cycle_allocations')) return LAST_PLAN_SUNDAY;

  const row = db.prepare('SELECT MAX(cycle_sunday) AS last FROM tg_cycle_allocations').get();
  const last = row?.last;

  return typeof last === 'string' && last > LAST_PLAN_SUNDAY ? last : LAST_PLAN_SUNDAY;
}

function sundayOf(saturday) {
  const date = new Date(`${saturday}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() - 6);

  return date.toISOString().slice(0, 10);
}

// Des tâches existent déjà (quel que soit leur état) pour un cycle après
// `after` et jusqu'à `until` compris.
function laterCycleTasks(db, after, until) {
  return db.prepare('SELECT due_at FROM tm_tasks WHERE cleaning = 1').all().some((row) => {
    let sunday;

    try {
      sunday = sundayOf(localDueDay(row.due_at));
    } catch {
      return false;
    }

    return sunday > after && sunday <= until;
  });
}

// Échéance effective dépassée, ou heure limite atteinte le jour même.
function pastLimit(deadline, today, time, limitTime) {
  return today > deadline || (today === deadline && time >= limitTime);
}

// ============================================================
// ÉCHANGE D'UNE TÂCHE (F7b)
// ============================================================

// items : [{ code, from, to, taskId? }] avec des prénoms ; le premier est la
// tâche du proposant. Retourne { refusal } ou { cycle, size, items, appliesUntil }.
export function checkSwap(db, { items, cycleSunday = null, today, time, limitTime }) {
  const { current } = acceptedCycles(db, today);

  if (!current || (cycleSunday && current.sunday !== cycleSunday)) return { refusal: 'no_cycle' };

  if (pastLimit(current.deadline, today, time, limitTime)) return { refusal: 'too_late' };

  const size = sizeOf(items[0].code);

  if (!size || sizeOf(items[1].code) !== size) return { refusal: 'size_mismatch' };

  const checked = [];

  for (const [index, item] of items.entries()) {
    const task = current.tasks.find((t) => t.task_code === item.code);
    const wrong = index === 0 ? 'not_your_task' : 'not_their_task';

    if (!task || (item.taskId && task.id !== item.taskId)) return { refusal: wrong };

    if (task.assigned_to !== item.from) return { refusal: wrong };

    if (!OPEN.includes(task.status)) return { refusal: 'task_done' };

    if (rechercheOuverteSur(db, current.sunday, item.code)) return { refusal: 'search_open' };

    checked.push({ ...item, taskId: task.id });
  }

  if (checked[0].taskId === checked[1].taskId) return { refusal: 'not_their_task' };

  const fixed = swapAppliesUntil(db);
  const appliesUntil = fixed > current.sunday ? fixed : current.sunday;

  // Après la bascule, les cycles suivants sont déjà figés et posés : l'échange permute le cycle
  // figé suivant (seule exception au gel), il n'est donc plus refusé pour cette raison.
  if (!basculeActive(db) && laterCycleTasks(db, current.sunday, appliesUntil)) {
    return { refusal: 'later_cycle_ready' };
  }

  return { cycle: current, size, items: checked, appliesUntil };
}

function reassign(db, { taskId, from, to, updatedAt }) {
  const result = db.prepare(`
    UPDATE tm_tasks SET assigned_to = ?, updated_at = ?
    WHERE id = ? AND assigned_to = ? AND status IN ('pending', 'in_progress')
  `).run(to, updatedAt, taskId, from);

  if (result.changes !== 1) throw new Error('Modification concurrente de la tâche.');
}

// À appeler dans la transaction du vote, après checkSwap.
export function applySwap(db, { agreementId, checked, updatedAt, createdAt }) {
  if (basculeActive(db)) {
    echangerGrandMenage(db, {
      accordId: agreementId,
      items: checked.items.map(({ taskId, from, to }) => ({ taskId, from, to })),
      taille: checked.size,
      stamp: createdAt,
      acteur: checked.items[0].from
    });

    return agreementId;
  }

  for (const item of checked.items) {
    reassign(db, { ...item, updatedAt });
    db.prepare(`
      INSERT INTO hk_task_reassignments
        (task_id, from_member, to_member, agreement_id, operation_key, created_at, reverted_at)
      VALUES (?, ?, ?, ?, NULL, ?, NULL)
    `).run(item.taskId, item.from, item.to, agreementId, createdAt);
  }

  const [a, b] = [checked.items[0].from, checked.items[0].to].sort();
  const inserted = db.prepare(`
    INSERT INTO hk_cycle_swaps
      (agreement_id, operation_key, origin_sunday, applies_until, size,
       member_a, member_b, created_at, reverted_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, NULL)
  `).run(agreementId, checked.cycle.sunday, checked.appliesUntil, checked.size, a, b, createdAt);

  return Number(inserted.lastInsertRowid);
}

// Annulation d'un échange appliqué : refusée dès que l'état a bougé.
// items : ceux de l'échange d'origine (from, to en prénoms).
export function checkSwapRevert(db, { agreementId, items, today, time, limitTime }) {
  if (basculeActive(db)) return checkSwapRevertTours(db, { agreementId, items, today, time, limitTime });

  const swap = db.prepare(
    'SELECT * FROM hk_cycle_swaps WHERE agreement_id = ? AND reverted_at IS NULL'
  ).get(agreementId);

  if (!swap) return { refusal: 'no_swap' };

  const { current } = acceptedCycles(db, today);

  if (!current || current.sunday !== swap.origin_sunday) return { refusal: 'no_cycle' };

  if (pastLimit(current.deadline, today, time, limitTime)) return { refusal: 'too_late' };

  for (const item of items) {
    const task = current.tasks.find((t) => t.id === item.taskId);

    if (!task || task.assigned_to !== item.to || !OPEN.includes(task.status)) {
      return { refusal: 'state_changed' };
    }
  }

  const newer = db.prepare(`
    SELECT 1 FROM hk_cycle_swaps
    WHERE origin_sunday = ? AND size = ? AND reverted_at IS NULL AND id > ?
  `).get(swap.origin_sunday, swap.size, swap.id);

  if (newer) return { refusal: 'newer_swap' };

  if (tablePresent(db, 'tg_cycle_allocations') && db.prepare(
    'SELECT 1 FROM tg_cycle_allocations WHERE cycle_sunday > ?'
  ).get(swap.applies_until)) {
    return { refusal: 'later_cycle_frozen' };
  }

  if (laterCycleTasks(db, swap.origin_sunday, swap.applies_until)) {
    return { refusal: 'later_cycle_ready' };
  }

  return { cycle: current, swapId: Number(swap.id), items };
}

// Après la bascule : l'échange est lu dans le journal des tours (événements « échangé » de l'accord,
// pas encore annulés). Mêmes refus qu'avant, sauf ceux des cycles suivants (le cycle figé suivant
// est restitué avec le cycle en cours ; revertirEchange refuse si un de ses tours a bougé).
function checkSwapRevertTours(db, { agreementId, items, today, time, limitTime }) {
  const echanges = db.prepare(`
    SELECT e.id, c.dimanche FROM tr_evenements e LEFT JOIN tr_cycles c ON c.id = e.cycle_id
    WHERE e.action = 'échangé' AND e.cle LIKE ?
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
  `).all(`echange:${agreementId}:%`);

  if (!echanges.length) return { refusal: 'no_swap' };

  const origin = echanges.map((e) => e.dimanche).filter(Boolean).sort()[0];
  const { current } = acceptedCycles(db, today);

  if (!current || current.sunday !== origin) return { refusal: 'no_cycle' };

  if (pastLimit(current.deadline, today, time, limitTime)) return { refusal: 'too_late' };

  for (const item of items) {
    const task = current.tasks.find((t) => t.id === item.taskId);

    if (!task || task.assigned_to !== item.to || !OPEN.includes(task.status)) {
      return { refusal: 'state_changed' };
    }
  }

  return { cycle: current, swapId: agreementId, items };
}

export function applySwapRevert(db, { agreementId, checked, updatedAt, revertedAt }) {
  if (basculeActive(db)) {
    revertirEchange(db, {
      accordId: agreementId, stamp: revertedAt, acteur: checked.items[0].from
    });

    return;
  }

  for (const item of checked.items) {
    reassign(db, { taskId: item.taskId, from: item.to, to: item.from, updatedAt });
  }

  const rows = db.prepare(`
    UPDATE hk_task_reassignments SET reverted_at = ?
    WHERE agreement_id = ? AND reverted_at IS NULL
  `).run(revertedAt, agreementId);

  if (rows.changes !== checked.items.length) {
    throw new Error('Modification concurrente des réaffectations.');
  }

  const swap = db.prepare(
    'UPDATE hk_cycle_swaps SET reverted_at = ? WHERE id = ? AND reverted_at IS NULL'
  ).run(revertedAt, checked.swapId);

  if (swap.changes !== 1) throw new Error('Modification concurrente de l’échange.');
}

// ============================================================
// REMPLACEMENT (C3)
// ============================================================

// Cycle en cours ou précédent d'un dimanche donné (fenêtre de déclaration).
function declarableCycle(db, sunday, today) {
  const { current, previous } = acceptedCycles(db, today);

  return [current, previous].find((cycle) => cycle && cycle.sunday === sunday) ?? null;
}

export function checkReplacement(db, { cycleSunday, taskId, responsible, today }) {
  const cycle = declarableCycle(db, cycleSunday, today);

  if (!cycle) return { refusal: 'window_passed' };

  const task = cycle.tasks.find((t) => t.id === taskId);

  if (!task || task.assigned_to !== responsible) return { refusal: 'state_changed' };

  if (!OPEN.includes(task.status)) return { refusal: 'task_done' };

  if (rechercheOuverteSur(db, cycle.sunday, task.task_code)) return { refusal: 'search_open' };

  if (task.task_code === 'mop') {
    const vacuum = cycle.tasks.find((t) => t.task_code === 'vacuum_deep');

    if (!vacuum || vacuum.status !== 'completed') return { refusal: 'mop_before_vacuum' };
  }

  return { cycle, task };
}

export function applyReplacement(db, { checked, responsible, performer, agreementId, stamp }) {
  return completeReplacement(db, {
    task: checked.task, responsible, performer, agreementId, stamp
  });
}

// ============================================================
// CONTESTATION D'UN TÉMOIGNAGE (C3)
// ============================================================

// Tâches de <responsible> notées faites sur le témoignage d'un autre, dans les
// cycles encore déclarables.
export function attestedTasks(db, { responsible, taskCode, choice, today }) {
  if (!CLEANING_CODES.includes(taskCode)) return [];

  const { current, previous } = acceptedCycles(db, today);
  const cycles = choice === 'en_cours' ? [current]
    : choice === 'precedent' ? [previous]
      : [current, previous];
  const found = [];

  for (const cycle of cycles.filter(Boolean)) {
    const task = cycle.tasks.find((t) => t.task_code === taskCode);

    if (!task || task.assigned_to !== responsible || task.status !== 'completed') continue;

    const completion = currentCompletion(db, task.id);

    if (completion && completion.event_key.startsWith('attest:')) {
      found.push({ cycle, task, completion });
    }
  }

  // Le témoignage le plus récent d'abord.
  return found.sort((a, b) =>
    Date.parse(b.completion.happened_at) - Date.parse(a.completion.happened_at));
}

// L'aspirateur ne redevient pas à faire tant que la serpillière est faite.
export function mopDepends(cycle, task) {
  return task.task_code === 'vacuum_deep' &&
    cycle.tasks.some((t) => t.task_code === 'mop' && t.status === 'completed');
}

export function checkContest(db, { cycleSunday, taskId, responsible, eventKey, today }) {
  const cycle = declarableCycle(db, cycleSunday, today);

  if (!cycle) return { refusal: 'window_passed' };

  const task = cycle.tasks.find((t) => t.id === taskId);

  if (!task || task.assigned_to !== responsible || task.status !== 'completed') {
    return { refusal: 'state_changed' };
  }

  const completion = currentCompletion(db, task.id);

  if (!completion || completion.event_key !== eventKey) return { refusal: 'state_changed' };

  if (mopDepends(cycle, task)) return { refusal: 'mop_depends_on_vacuum' };

  return { cycle, task, completion };
}

// Réouverture par le chemin de l'annulation, au nom du responsable (rôle
// responsible : le schéma de hk_completion_reversals ne change pas).
export function applyContest(db, { checked, responsible, messageKey, stamp }) {
  // Après la bascule, la contestation est d'abord consignée avec le cycle en cours (E01-REQ-29),
  // puis le tour est rouvert par le même chemin que l'annulation.
  if (basculeActive(db)) {
    consigner(db, {
      action: 'contesté',
      acteur: responsible,
      jour: String(stamp).slice(0, 10),
      taskId: checked.task.id,
      motif: 'témoignage contesté',
      cle: `conteste:${checked.completion.event_key}`,
      stamp
    });
  }

  reopenCore(db, {
    task: checked.task,
    generation: checked.completion.generation,
    eventKey: checked.completion.event_key,
    memberName: responsible,
    role: 'responsible',
    messageKey,
    stamp
  });
}
