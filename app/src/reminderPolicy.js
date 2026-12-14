
// ============================================================
// POLITIQUE DES RAPPELS — port JS fidèle de
// engine/reminder_policy.py (decide, evaluate,
// owner_jid_for_member, evaluate_for_member).
//
// Cas partagés : tests/fixtures/reminder_policy_cases.json,
// joués à l'identique en Python et en JS.
//
// Priorité : la préférence active la plus récente
// (id le plus grand) qui couvre le jour gagne.
// Seuls les rappels individuels sont soumis aux
// préférences ; la répartition privée du dimanche
// et le groupe ne le sont jamais.
// Aucun envoi WhatsApp.
// ============================================================

const PHONE_JID = /^\d{8,15}@s\.whatsapp\.net$/;

export const REMINDER_KINDS = Object.freeze([
  'cleaning_reminder',
  'day_reminder'
]);

export const SUBJECT_KINDS = Object.freeze([
  'reminder',
  ...REMINDER_KINDS
]);

export const EXEMPT_KINDS = Object.freeze([
  'assignment',
  'announcement',
  'group'
]);

function validDay(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = new Date(`${value}T12:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

// 0 = lundi ... 6 = dimanche (comme date.weekday() en Python)
function weekdayMonday0(day) {
  const parsed = new Date(`${day}T12:00:00Z`);

  return (parsed.getUTCDay() + 6) % 7;
}

export function matches(rule, day) {
  const scope = rule.scope;

  if (scope === 'permanent') {
    return true;
  }

  if (
    scope === 'single_date' ||
    scope === 'date_range'
  ) {
    const start = rule.start_date;
    const end = rule.end_date;

    return Boolean(
      start &&
      end &&
      start <= day &&
      day <= end
    );
  }

  if (scope === 'weekly') {
    return rule.weekday === weekdayMonday0(day);
  }

  return false;
}

export function decide(rules, day, kind = 'reminder') {
  if (!validDay(day)) {
    throw new Error('Date invalide.');
  }

  if (EXEMPT_KINDS.includes(kind)) {
    return {
      day,
      send_reminder: true,
      reason: 'not_subject_to_preferences',
      preference_id: null,
      mode: null,
      scope: null
    };
  }

  if (!SUBJECT_KINDS.includes(kind)) {
    throw new Error(
      `Type de livraison inconnu : ${kind}`
    );
  }

  const active = rules
    .filter((rule) => !rule.revoked_at)
    .sort((a, b) => b.id - a.id);

  for (const rule of active) {
    if (!matches(rule, day)) continue;

    if (!['mute', 'unmute'].includes(rule.mode)) {
      throw new Error(
        'Préférence enregistrée invalide.'
      );
    }

    return {
      day,
      send_reminder: rule.mode === 'unmute',
      reason: 'matching_preference',
      preference_id: rule.id,
      mode: rule.mode,
      scope: rule.scope
    };
  }

  return {
    day,
    send_reminder: true,
    reason: 'no_matching_preference',
    preference_id: null,
    mode: null,
    scope: null
  };
}

export function evaluate(db, ownerJid, day, kind = 'reminder') {
  if (!PHONE_JID.test(ownerJid || '')) {
    throw new Error('Compte WhatsApp invalide.');
  }

  const rows = db.prepare(`
    SELECT id, mode, scope, start_date, end_date, weekday
    FROM hk_reminder_preferences
    WHERE owner_jid = ?
      AND revoked_at IS NULL
    ORDER BY id DESC
  `).all(ownerJid).map((row) => ({
    id: Number(row.id),
    mode: row.mode,
    scope: row.scope,
    start_date: row.start_date,
    end_date: row.end_date,
    weekday:
      row.weekday === null || row.weekday === undefined
        ? null
        : Number(row.weekday)
  }));

  return decide(rows, day, kind);
}

export function ownerJidForMember(db, memberName) {
  if (
    typeof memberName !== 'string' ||
    !memberName.trim()
  ) {
    throw new Error('Nom de membre obligatoire.');
  }

  const table = db.prepare(`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'members'
  `).get();

  if (!table) {
    throw new Error('Table requise absente : members');
  }

  const row = db.prepare(`
    SELECT whatsapp_id
    FROM members
    WHERE name = ?
      AND active = 1
  `).get(memberName);

  if (!row) {
    throw new Error(
      `Membre inconnu ou inactif : ${memberName}`
    );
  }

  if (!row.whatsapp_id || !PHONE_JID.test(row.whatsapp_id)) {
    throw new Error(
      `Numéro WhatsApp non configuré pour ${memberName}.`
    );
  }

  return row.whatsapp_id;
}

export function evaluateForMember(
  db,
  memberName,
  day,
  kind = 'reminder'
) {
  const result = evaluate(
    db,
    ownerJidForMember(db, memberName),
    day,
    kind
  );

  return { ...result, member: memberName };
}
