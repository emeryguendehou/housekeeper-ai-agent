// Remise à jour des messages des volets après un échange (F7a, plan phase 6d
// section 3.4). Jumelle de engine/obligations_prepare.py (desired_deliveries,
// decide, et la partie « volets » de prepare), limitée aux volets : la
// veille (calendar_reminder) et la répartition du dimanche (weekly_planning).
// La parité avec Python est vérifiée par tests/fixtures/agreements_cases.json.
//
// Appelée DANS la transaction de l'échange (executeWrite) : n'ouvre jamais de
// transaction. Ne fait rien si obligations.prepare est éteint, comme le
// moteur. Ne supprime jamais une livraison : l'ancien titulaire est écarté
// (status skipped), jamais effacé.

import { basculeActive } from './tours/lecture.js';
import {
  calendarHolder,
  loadObligationConfig,
  loadOverrides,
  loadSwitches,
  parseDay,
  shiftDay
} from './obligations.js';
import { eveText, planningText } from './obligationTexts.js';
import { jourSansTour, vacancesPourEnvoi } from './vacancesEnvoi.js';
import { absentLe } from './tours/presences.js';

export const SHUTTERS = 'shutters';
export const KIND_EVE = 'calendar_reminder';
export const KIND_WEEK = 'weekly_planning';
const KIND_SWITCH = Object.freeze({ [KIND_EVE]: 'shutters.reminders', [KIND_WEEK]: 'shutters.planning' });
const MASTER_SWITCH = 'obligations.prepare';
const DEFAULT_EVE_NOT_BEFORE = '18:00';
const DEFAULT_PLANNING_NOT_BEFORE = '10:05';
// E04 T5 : « absent » et « vacances » sont écartés quand la personne est absente ou que le jour n'a pas de tour ; une absence
// annulée, ou un retour, les remet en route.
const REASONS_REINSTATE = Object.freeze(['replaced', 'no_longer_needed', 'absent', 'vacances']);

export const eveKey = (targetDay, memberId) => `ob:${SHUTTERS}:eve:${targetDay}:m${memberId}`;
export const weekKey = (monday) => `ob:${SHUTTERS}:week:${monday}`;

export function messageSettings(config) {
  const windows = config.send_windows;

  return {
    eveNotBefore: windows.calendar_reminder?.not_before ?? DEFAULT_EVE_NOT_BEFORE,
    planningNotBefore: windows.weekly_planning?.not_before ?? DEFAULT_PLANNING_NOT_BEFORE
  };
}

// Livraisons voulues le jour donné. members : { prénom: { id, name } }.
// Retourne { deliveries, notes } ; pure (aucune lecture de base).
// vacances (E04 T5) : null (comme avant) ou le contexte de vacancesPourEnvoi ; une veille pour un jour sans tour n'est pas
// voulue, le planning omet les jours sans titulaire, et rien n'est voulu pour une personne absente ce jour-là (le motif de
// chaque clé écartée est rendu dans `dropped`).
export function desiredShutters(config, day, members, overrides, doneDays, vacances = null) {
  const settings = messageSettings(config);
  const deliveries = [];
  const notes = [];
  const target = shiftDay(parseDay(day), 1);
  const holder = calendarHolder(config, SHUTTERS, target, overrides);

  if (jourSansTour(vacances, target)) {
    notes.push({ kind: KIND_EVE, reason: 'vacances', day: target });
  } else if (doneDays.has(target)) {
    notes.push({ kind: KIND_EVE, reason: 'already_done', day: target });
  } else if (!members[holder.holder]) {
    notes.push({ kind: KIND_EVE, reason: 'member_unknown', day: target });
  } else {
    const member = members[holder.holder];

    deliveries.push({
      delivery_key: eveKey(target, member.id),
      obligation: SHUTTERS,
      kind: KIND_EVE,
      audience: 'member',
      member_id: member.id,
      member: member.name,
      delivery_day: day,
      target_day: target,
      not_before: settings.eveNotBefore,
      state_ref: `${holder.holder}|${holder.scheduled}`,
      body: eveText(holder.holder, target, holder.replaced ? holder.scheduled : null),
      preference_scope: SHUTTERS,
      priority: 1
    });
  }

  // Répartition de la semaine : le dimanche seulement, dans le groupe.
  if (new Date(`${day}T12:00:00Z`).getUTCDay() === 0) {
    const names = Array.from({ length: 7 }, (_, i) => (
      jourSansTour(vacances, shiftDay(day, i + 1))
        ? ''
        : calendarHolder(config, SHUTTERS, shiftDay(day, i + 1), overrides).holder
    ));

    if (vacances && !names.some(Boolean)) {
      notes.push({ kind: KIND_WEEK, reason: 'vacances', day: shiftDay(day, 1) });
    } else deliveries.push({
      delivery_key: weekKey(shiftDay(day, 1)),
      obligation: SHUTTERS,
      kind: KIND_WEEK,
      audience: 'group',
      member_id: null,
      member: null,
      delivery_day: day,
      target_day: shiftDay(day, 1),
      not_before: settings.planningNotBefore,
      state_ref: names.join(','),
      body: planningText(names, { omitEmpty: Boolean(vacances) }),
      preference_scope: SHUTTERS,
      priority: 0
    });
  }

  // Une personne absente ce jour-là ne reçoit rien de privé (E04 T5).
  const dropped = {};
  const kept = deliveries.filter((delivery) => {
    if (!vacances || delivery.audience !== 'member' || !absentLe(vacances.absences, delivery.member, day)) return true;

    dropped[delivery.delivery_key] = 'absent';
    notes.push({ kind: delivery.kind, obligation: delivery.obligation, member: delivery.member, reason: 'absent', day });

    return false;
  });

  return { deliveries: kept, notes, dropped };
}

// Action pour une livraison voulue face à l'existant (create, reinstate,
// refresh, unchanged:<statut>).
export function decide(existing, wanted) {
  if (!existing) return 'create';

  if (existing.status === 'skipped' && REASONS_REINSTATE.includes(existing.status_reason)) {
    return 'reinstate';
  }

  if (existing.status === 'planned') {
    const same = ['body', 'state_ref', 'delivery_day', 'not_before', 'member_id', 'audience']
      .every((field) => existing[field] === wanted[field]);

    return same ? 'unchanged:planned' : 'refresh';
  }

  return `unchanged:${existing.status}`;
}

function addLog(db, key, event, reason, stamp) {
  db.prepare(`
    INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
    VALUES (?, ?, ?, ?)
  `).run(key, event, reason, stamp);
}

// Rejoue pour le jour même la préparation des messages des volets. Retourne
// { skipped } ou { actions: [{ key, action }] }. Les erreurs de calcul se
// propagent : l'appelant décide (l'échange lui-même reste valide, voir
// agreements.js, qui l'intercepte et ne bloque jamais l'échange).
export function reconcileShutters(db, { now, today, configFile = undefined, createdBy = 'agent' }) {
  const switches = loadSwitches(db);

  if (switches[MASTER_SWITCH] !== true) return { skipped: 'interrupteur_eteint', actions: [] };

  const kindsOn = Object.keys(KIND_SWITCH).filter((kind) => switches[KIND_SWITCH[kind]] === true);

  if (!kindsOn.length) return { skipped: 'aucun_message_actif', actions: [] };

  const config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();
  const members = Object.fromEntries(
    db.prepare('SELECT id, name FROM members WHERE active = 1').all()
      .map((row) => [row.name, { id: Number(row.id), name: String(row.name) }])
  );
  basculeActive(db);
  const overrides = loadOverrides(db);
  const doneDays = new Set(db.prepare(`
    SELECT day FROM ob_events
    WHERE obligation = ? AND action = 'done'
      AND id NOT IN (SELECT event_id FROM ob_event_voids)
  `).all(SHUTTERS).map((row) => row.day));
  const { deliveries: wanted, dropped } = desiredShutters(
    config, today, members, overrides, doneDays, vacancesPourEnvoi(db, today)
  );
  const wantedKeys = new Set(wanted.map((d) => d.delivery_key));
  const stamp = now.toISOString();
  const actions = [];

  for (const delivery of wanted) {
    if (!kindsOn.includes(delivery.kind)) continue;

    const raw = db.prepare('SELECT * FROM ob_delivery WHERE delivery_key = ?').get(delivery.delivery_key);
    const existing = raw ? { ...raw } : null;
    const action = decide(existing, delivery);

    actions.push({ key: delivery.delivery_key, action });

    if (action.startsWith('unchanged')) continue;

    if (action === 'create') {
      db.prepare(`
        INSERT INTO ob_delivery (
          delivery_key, obligation, kind, audience, member_id, delivery_day,
          not_before, state_ref, body, preference_scope, priority, created_by,
          status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)
      `).run(
        delivery.delivery_key, delivery.obligation, delivery.kind, delivery.audience,
        delivery.member_id, delivery.delivery_day, delivery.not_before, delivery.state_ref,
        delivery.body, delivery.preference_scope, delivery.priority, createdBy, stamp, stamp
      );
      addLog(db, delivery.delivery_key, 'planned', 'prepare', stamp);
      continue;
    }

    const result = db.prepare(`
      UPDATE ob_delivery
      SET delivery_day = ?, not_before = ?, state_ref = ?, body = ?,
          status = 'planned', status_reason = NULL, message_id = NULL,
          reserved_at = NULL, updated_at = ?
      WHERE delivery_key = ? AND status = ?
    `).run(
      delivery.delivery_day, delivery.not_before, delivery.state_ref, delivery.body, stamp,
      delivery.delivery_key, existing.status
    );

    if (result.changes !== 1) throw new Error('Modification concurrente de ob_delivery.');

    addLog(db, delivery.delivery_key, action === 'reinstate' ? 'reinstated' : 'refreshed', 'prepare', stamp);
  }

  // Livraisons planned du jour devenues sans objet : écartées, jamais supprimées.
  for (const kind of kindsOn) {
    const rows = db.prepare(`
      SELECT delivery_key FROM ob_delivery
      WHERE obligation = ? AND kind = ? AND delivery_day = ? AND status = 'planned'
    `).all(SHUTTERS, kind, today);

    for (const row of rows) {
      if (wantedKeys.has(row.delivery_key)) continue;

      const reason = dropped[row.delivery_key] ?? (wanted.some((d) => d.kind === kind) ? 'replaced' : 'no_longer_needed');

      actions.push({ key: row.delivery_key, action: `skip:${reason}` });

      const result = db.prepare(`
        UPDATE ob_delivery
        SET status = 'skipped', status_reason = ?, updated_at = ?
        WHERE delivery_key = ? AND status = 'planned'
      `).run(reason, stamp, row.delivery_key);

      if (result.changes === 1) addLog(db, row.delivery_key, 'skipped', reason, stamp);
    }
  }

  return { actions };
}
