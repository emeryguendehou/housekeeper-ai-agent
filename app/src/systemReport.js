// P14 et P15 : tableau de santé et page d'état, à la demande, dans la
// conversation privée d'Alex seulement.
//
// - aucun port, aucune page web : le rapport est un message WhatsApp ;
// - réservé à l'identité d'Alex, fixée par le code d'après son numéro
//   (jamais par Gemini), en privé, interrupteur health.report allumé ;
// - le texte est construit ici et envoyé tel quel par l'application : Gemini
//   ne le reçoit pas et ne peut pas inventer un chiffre ;
// - uniquement des totaux et des réglages : aucun texte de conversation,
//   aucun numéro, aucun prénom ;
// - aucun deux-points, dates en toutes lettres.

import { basculeActive } from './tours/lecture.js';
import { readFileSync } from 'node:fs';

import { longDay } from './doneAnnounce.js';
import { loadDigestConfig, DIGEST_SWITCH, MONTHLY_SWITCH } from './weeklyDigest.js';
import { loadSwitches, shiftDay, dayOfWeek } from './obligations.js';
import { etatFonctions } from './fonctions.js';

export const REPORT_SWITCH = 'health.report';
export const REPORT_TOOL = 'get_system_report';
export const ADMIN_MEMBER = 'Alex';
export const REPORT_PLACEHOLDER = '[rapport de l\'application envoyé]';

export const REPORT_DECLARATION = Object.freeze({
  name: REPORT_TOOL,
  description:
    'Réservé à l\'administrateur du bot. view « sante » donne le tableau de santé ' +
    '(envois, échecs, envois ambigus, temps de réponse, vocaux rejetés, appels ' +
    'Gemini). view « etat » donne la page d\'état (ce qui est actif, ce qui reste ' +
    'à envoyer, derniers changements de réglages). L\'application envoie ' +
    'elle-même le rapport à la personne. Cet outil ne modifie rien.',
  parameters: {
    type: 'OBJECT',
    properties: {
      view: { type: 'STRING', enum: ['sante', 'etat'] },
      days: {
        type: 'INTEGER',
        description: 'Nombre de jours du tableau de santé, de 1 à 31, 7 par défaut.'
      }
    },
    required: ['view']
  }
});

// Qui peut demander, d'après le contexte construit par le runtime.
export function reportAllowed(db, { isGroup, memberName }) {
  if (isGroup !== false || memberName !== ADMIN_MEMBER) return false;

  try {
    return loadSwitches(db)[REPORT_SWITCH] === true;
  } catch {
    return false;
  }
}

// ============================================================
// OUTILS
// ============================================================

function present(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

function parisStamp(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return null;

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value: text }) => [type, text])
  );

  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}h${parts.minute}`
  };
}

const amount = (value) => new Intl.NumberFormat('fr-FR').format(value);

const seconds = (ms) => `${new Intl.NumberFormat('fr-FR', {
  maximumFractionDigits: 1
}).format(ms / 1000)} s`;

// « 1 envoi », « 3 envois ».
const count = (n, one, many) => `${amount(n)} ${n > 1 ? many : one}`;

function tally(values) {
  const map = new Map();

  for (const value of values) map.set(value, (map.get(value) || 0) + 1);

  return [...map].sort((a, b) => b[1] - a[1]);
}

const detail = (pairs) => pairs.map(([label, n]) => `${label} ${n}`).join(', ');

const SKIP_REASONS = Object.freeze({
  state_changed: 'situation changée',
  already_done: 'déjà fait',
  not_introduced: 'présentation pas encore faite',
  muted: 'rappel coupé sur demande',
  task_not_active: 'tâche plus à faire',
  tasks_changed: 'tâches modifiées',
  task_cancelled: 'tâche annulée',
  daily_cap: 'plafond du jour',
  duplicate_today: 'déjà écrit ce jour',
  private_delivery_disabled: 'envoi privé non autorisé',
  identity_not_usable: 'identité à vérifier',
  already_introduced: 'déjà présenté',
  retard_once_per_day: 'un seul par jour'
});

const VOICE_REASONS = Object.freeze({
  voice_unclear: 'non compris',
  voice_low_confidence: 'à confirmer',
  voice_too_long: 'trop long',
  voice_ignored: 'service indisponible',
  voice_download_failed: 'non téléchargé'
});

// Tous les envois de la file : {day, status, reason, group, start}.
function deliveries(db) {
  const rows = [];

  if (present(db, 'nm_delivery')) {
    rows.push(...db.prepare(`
      SELECT delivery_day AS day, status, status_reason AS reason,
             audience, kind, NULL AS start
      FROM nm_delivery
    `).all());
  }

  if (present(db, 'ob_delivery')) {
    rows.push(...db.prepare(`
      SELECT delivery_day AS day, status, status_reason AS reason,
             audience, kind, not_before AS start
      FROM ob_delivery
    `).all());
  }

  for (const table of ['hk_done_announce_batch', 'hk_digest']) {
    if (!present(db, table)) continue;

    rows.push(...db.prepare(`
      SELECT delivery_day AS day, status, reason, 'group' AS audience,
             'group' AS kind, NULL AS start
      FROM ${table}
    `).all());
  }

  return rows;
}

function ambiguousLine(rows, label) {
  const open = rows.filter((row) => row.status === 'ambiguous');

  if (!open.length) return `${label}, aucun.`;

  const groups = open.filter((row) => row.audience === 'group').length;
  const last = open.map((row) => row.day).sort().at(-1);

  return `${label}, ${open.length} (${groups} au groupe, ${open.length - groups} en privé), ` +
    `le dernier ${longDay(last)}.`;
}

// ============================================================
// CLÉ GEMINI (P8) : rappel de renouvellement, jamais la clé
// ============================================================

export const KEY_INFO_FILE = '/app/config/gemini_key.json';

export function geminiKeyLine(today, file = process.env.HOUSEKEEPER_GEMINI_KEY_INFO_FILE || KEY_INFO_FILE) {
  let info;

  try {
    info = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    info = null;
  }

  const day = info?.renew_before;
  const left = /^\d{4}-\d{2}-\d{2}$/.test(day ?? '')
    ? Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000)
    : NaN;

  if (!Number.isFinite(left)) {
    return 'Clé Gemini, date de renouvellement non consignée.';
  }

  const date = `${longDay(day)} ${day.slice(0, 4)}`;
  const warn = Number.isInteger(info.warn_days) ? info.warn_days : 14;

  if (left < 0) {
    return `Attention, la clé Gemini devait être renouvelée le ${date}.`;
  }

  if (left <= warn) {
    return `Rappel, la clé Gemini est à renouveler avant le ${date}, ` +
      `${left === 0 ? 'c\'est aujourd\'hui' : `dans ${count(left, 'jour', 'jours')}`}.`;
  }

  return `Clé Gemini à renouveler avant le ${date}.`;
}

// P25 : le tour d'aspirateur reste sur quelqu'un à qui le bot ne peut pas
// écrire en privé. Signalé seulement, la règle du tour ne change pas.
const BLOCKING_REASONS = new Set([
  'private_delivery_disabled', 'identity_not_usable', 'not_introduced'
]);

function blockedVacuumLine(db) {
  if (!present(db, 'ob_delivery')) return null;

  const last = db.prepare(`
    SELECT d.status_reason AS reason, d.delivery_day AS day, m.name
    FROM ob_delivery d JOIN members m ON m.id = d.member_id
    WHERE d.obligation = 'vacuum_regular' AND d.kind = 'turn_nudge'
      AND d.status IN ('sent', 'skipped', 'expired', 'ambiguous')
    ORDER BY d.delivery_day DESC, d.updated_at DESC LIMIT 1
  `).get();

  if (!last || !BLOCKING_REASONS.has(last.reason)) return null;

  basculeActive(db);

  if (present(db, 'ob_events') && db.prepare(
    "SELECT 1 FROM ob_events WHERE obligation = 'vacuum_regular' " +
    "AND action = 'done' AND day >= ?"
  ).get(last.day)) return null;

  return `Tour d'aspirateur bloqué sur ${last.name}, le rappel en privé du ` +
    `${longDay(last.day)} n'est pas parti (${SKIP_REASONS[last.reason]}).`;
}

// ============================================================
// SANTÉ (P14)
// ============================================================

export function healthReport(db, { now = new Date(), days = 7 } = {}) {
  const span = Number.isInteger(days) && days >= 1 && days <= 31 ? days : 7;
  const today = parisStamp(now).day;
  const start = shiftDay(today, -(span - 1));
  const inRange = (day) => day !== null && day >= start && day <= today;
  const lines = [
    span === 1
      ? `Santé du bot, ${longDay(today)}.`
      : `Santé du bot, du ${longDay(start)} au ${longDay(today)}.`
  ];

  const sends = deliveries(db).filter((row) => inRange(row.day));
  const sent = sends.filter((row) => row.status === 'sent').length;
  const expired = sends.filter((row) => row.status === 'expired').length;
  const skipped = sends.filter((row) => row.status === 'skipped');

  lines.push(
    `Messages écrits par le bot de lui-même, ${count(sent, 'envoyé', 'envoyés')}.`
  );
  lines.push(ambiguousLine(sends, 'Envois ambigus, jamais renvoyés'));
  lines.push(expired
    ? `Envois jamais partis (jour passé), ${expired}.`
    : 'Envois jamais partis, aucun.');

  if (skipped.length) {
    lines.push(
      `Envois écartés par le bot, ${skipped.length} (` +
      `${detail(tally(skipped.map((row) => SKIP_REASONS[row.reason] ?? 'autre raison')))}).`
    );
  }

  const blocked = blockedVacuumLine(db);

  if (blocked) lines.push(blocked);

  const messages = messageLine(db, inRange);

  if (messages) lines.push(messages);

  lines.push(geminiKeyLine(today));

  const traces = present(db, 'hk_trace')
    ? db.prepare('SELECT * FROM hk_trace ORDER BY received_at').all()
      .map((row) => ({ ...row, day: parisStamp(row.received_at)?.day ?? null }))
    : [];
  const window = traces.filter((row) => inRange(row.day));

  if (!traces.length) {
    lines.push('Temps de réponse, vocaux et appels Gemini, pas encore mesurés.');

    return lines.join('\n');
  }

  // La mesure a commencé pendant la période : le dire.
  if (traces[0].day > start) {
    lines.push(`Mesures suivantes depuis le ${longDay(traces[0].day)}.`);
  }

  const times = window.map((row) => row.reply_ms)
    .filter((value) => value !== null)
    .sort((a, b) => a - b);

  if (times.length) {
    const at = (share) => times[Math.min(times.length - 1, Math.ceil(share * times.length) - 1)];

    lines.push(
      `Temps de réponse, médian ${seconds(at(0.5))}, 9 fois sur 10 en moins de ` +
      `${seconds(at(0.9))} (${count(times.length, 'réponse', 'réponses')}).`
    );
  } else {
    lines.push('Temps de réponse, aucune réponse sur la période.');
  }

  const voices = window.filter((row) => row.kind === 'voice');
  const rejected = voices.filter((row) => row.outcome in VOICE_REASONS);

  lines.push(
    `Vocaux, ${count(voices.length, 'reçu', 'reçus')}, ` +
    `${count(rejected.length, 'rejeté', 'rejetés')}` +
    `${rejected.length
      ? ` (${detail(tally(rejected.map((row) => VOICE_REASONS[row.outcome])))})`
      : ''}.`
  );

  const sum = (key) => window.reduce((total, row) => total + Number(row[key] || 0), 0);

  lines.push(
    `Gemini, ${count(sum('gemini_calls'), 'appel', 'appels')} ` +
    `dont ${sum('gemini_errors')} en erreur, ${amount(sum('prompt_tokens'))} jetons ` +
    `envoyés et ${amount(sum('output_tokens'))} reçus. Coût en argent non mesuré.`
  );

  return lines.join('\n');
}

// Messages reçus et réponses : wa_entree et wa_sortie ; agent_processed pour ce
// qui précède E01. Aucune des trois tables : null.
function messageLine(db, inRange) {
  const within = (table, column, status) => db.prepare(
    `SELECT ${status} AS status, ${column} AS at FROM ${table}`
  ).all().filter((row) => inRange(parisStamp(row.at)?.day ?? null));

  if (!present(db, 'wa_entree') && !present(db, 'agent_processed')) return null;

  const inputs = present(db, 'wa_entree')
    ? within('wa_entree', 'recu_le', 'etat').filter((row) => row.status !== 'reçu')
    : [];
  const outputs = present(db, 'wa_sortie')
    ? within('wa_sortie', 'cree_le', 'etat') : [];
  const before = present(db, 'agent_processed')
    ? within('agent_processed', 'created_at', 'status') : [];
  const n = (rows, status) => rows.filter((row) => row.status === status).length;
  const failed = n(inputs, 'écarté') + n(before, 'failed');
  const unknown = n(outputs, 'ambigu') + n(before, 'unknown_delivery');
  const expired = n(outputs, 'expiré');
  const offline = n(before, 'disconnected');

  return `Messages reçus traités, ${amount(inputs.length + before.length)}, ` +
    `${count(failed, 'échec', 'échecs')}, ` +
    `${count(unknown, 'réponse non confirmée', 'réponses non confirmées')}` +
    `${expired ? `, ${count(expired, 'réponse expirée', 'réponses expirées')}` : ''}` +
    `${offline ? `, ${offline} hors connexion` : ''}.`;
}

// ============================================================
// ÉTAT (P15)
// ============================================================

function auditLines(db) {
  if (!present(db, 'hk_audit_log')) return [];

  const rows = db.prepare(`
    SELECT happened_at, domain, name, after_value FROM hk_audit_log
    WHERE domain IN ('switch','setting','rule','env','config','admin')
    ORDER BY datetime(happened_at) DESC, id DESC LIMIT 3
  `).all();

  if (!rows.length) return [];

  return [
    'Derniers changements de réglages.',
    ...rows.map((row) => {
      const stamp = parisStamp(row.happened_at);
      const what = row.domain === 'config'
        ? `${row.name} modifié`
        : row.domain === 'admin'
          ? `opération ${row.name}`
          : `${row.name} ${row.after_value}`;

      return stamp
        ? `Le ${longDay(stamp.day)} à ${stamp.time}, ${what}.`
        : `${what}.`;
    })
  ];
}

export function statusReport(db, { now = new Date(), env = process.env } = {}) {
  const stamp = parisStamp(now);
  const today = stamp.day;
  const switches = loadSwitches(db);
  const lines = [`État du bot, ${longDay(today)} à ${stamp.time}.`];
  const yes = (value) => (value === 'true' ? 'oui' : 'non');

  const mode = {
    live: 'réels', simulate: 'en simulation'
  }[env.HOUSEKEEPER_DELIVERY_MODE] ?? 'coupés';
  const paused = present(db, 'hk_settings') && db.prepare(
    "SELECT value FROM hk_settings WHERE name = 'delivery_paused'"
  ).get()?.value !== 'false';

  lines.push(
    `Envois ${mode}, privé ${yes(env.HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED)}, ` +
    `groupe ${yes(env.HOUSEKEEPER_DELIVERY_GROUP_ENABLED)}, ` +
    `pause générale ${paused ? 'oui' : 'non'}.`
  );

  const functions = etatFonctions(db);

  if (functions.length) {
    const on = functions.filter((entry) => entry.allumee).length;

    lines.push(
      `Fonctions, ${count(on, 'allumée', 'allumées')}, ` +
      `${count(functions.length - on, 'éteinte', 'éteintes')}.`,
      ...functions.map((entry) =>
        `Fonction ${entry.libelle}, ${entry.allumee ? 'allumée' : 'éteinte'}.`)
    );
  } else {
    lines.push('Liste des fonctions illisible, tout est tenu pour éteint.');
  }

  const rows = deliveries(db);
  const created = ['nm_delivery', 'ob_delivery']
    .filter((table) => present(db, table))
    .map((table) => db.prepare(`SELECT MAX(created_at) AS at FROM ${table}`).get().at)
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite);

  if (created.length) {
    const last = parisStamp(Math.max(...created));

    lines.push(`Dernier message préparé le ${longDay(last.day)} à ${last.time}.`);
  }

  const waiting = rows.filter((row) => row.day === today && row.status === 'planned');

  if (waiting.length) {
    const starts = waiting.map((row) => row.start).filter(Boolean).sort();

    lines.push(
      `Reste prévu aujourd'hui, ${count(waiting.length, 'message', 'messages')}` +
      `${starts.length === waiting.length
        ? `, à partir de ${starts[0].replace(':', 'h')}`
        : ''}.`
    );
  } else {
    lines.push('Plus aucun message prévu aujourd\'hui.');
  }

  lines.push(ambiguousLine(rows, 'Envois ambigus à régler'));

  const digest = loadDigestConfig();

  if (digest && (switches[DIGEST_SWITCH] || switches[MONTHLY_SWITCH])) {
    let next = shiftDay(today, (7 - dayOfWeek(today)) % 7);

    if (next < digest.firstSunday) next = digest.firstSunday;

    const done = present(db, 'hk_digest') && db.prepare(
      'SELECT 1 FROM hk_digest WHERE delivery_day = ?'
    ).get(next);

    if (done) next = shiftDay(next, 7);

    lines.push(`Prochain bilan du groupe, ${longDay(next)}.`);
  }

  lines.push(...auditLines(db));

  return lines.join('\n');
}

// Exécution de l'outil. Le rapport reste dans le contexte du code ; Gemini ne
// reçoit qu'un accusé.
export function systemReportTool(db, args, context) {
  if (!reportAllowed(db, context ?? {})) {
    return { error: 'Cet outil n’est pas disponible pour le moment.' };
  }

  if (
    !args || typeof args !== 'object' || Array.isArray(args) ||
    Object.keys(args).some((key) => key !== 'view' && key !== 'days') ||
    !['sante', 'etat'].includes(args.view)
  ) {
    return { error: 'Paramètres invalides.' };
  }

  // « now » est l'heure du message : le bilan porte sur l'heure du traitement.
  const instant = context.processedAt ?? context.now;
  const now = instant instanceof Date ? instant : new Date();
  const text = args.view === 'etat'
    ? statusReport(db, { now })
    : healthReport(db, { now, days: Number(args.days ?? 7) });

  context.systemReport = text.replaceAll(':', ' ');

  return {
    success: true,
    message: 'Le rapport est envoyé tel quel par l’application, sans le recopier.'
  };
}
