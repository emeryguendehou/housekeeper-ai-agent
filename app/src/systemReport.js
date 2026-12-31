// P14 et P15 : tableau de santé et page d'état, à la demande, dans la
// conversation privée d'Alex seulement.
//
// - aucun port, aucune page web : le rapport est un message WhatsApp ;
// - réservé à l'identité d'Alex, fixée par le code d'après son numéro
//   (jamais par Gemini), en privé, interrupteur health.report allumé ;
// - le texte est construit ici et envoyé tel quel par l'application : Gemini
//   ne le reçoit pas et ne peut pas inventer un chiffre ;
// - uniquement des totaux et des réglages : aucun texte de conversation,
//   aucun numéro, aucun prénom ; seule exception, la page d'état (administrateur
//   seulement) liste les absences déclarées avec le prénom et les dates, quand la
//   fonction absences est allumée (E04, tranche T1), et les recherches de remplaçant en
//   cours avec les prénoms, quand la fonction remplacants est allumée (E04, tranche T3) ;
// - aucun deux-points, dates en toutes lettres.
// - l'état de la surveillance à part (surveillanceEtat.js) y est ajouté, en lecture seule (E08 story 8.3).

import { absencesActives, absencesGrandMenageActives } from './absencesFonction.js';
import { jourSansTour, vacancesPourEnvoi } from './vacancesEnvoi.js';
import { remplacantsLignes } from './remplacements.js';
import { aspirateurJourMemeAllume, reglesManquantes } from './aspirateurJourMeme.js';
import { SUBJECT_LABELS } from './declarationState.js';
import { tachesDuCycle } from './tours/grandMenage.js';
import { dernierInstantane } from './tours/instantane.js';
import { cyclesJusqua } from './tours/jours.js';
import { planningLignes } from './planningOutils.js';
import { lireAbsences } from './tours/donnees.js';
import { basculeActive } from './tours/lecture.js';
import { readFileSync } from 'node:fs';

import { longDay } from './doneAnnounce.js';
import { nomAdministratrice } from './foyer.js';
import { loadDigestConfig, nextBilanSunday, DIGEST_SWITCH, MONTHLY_SWITCH } from './weeklyDigest.js';
import { loadSwitches, shiftDay } from './obligations.js';
import { etatFonctions } from './fonctions.js';
import { lignesBriques } from './briques.js';
import { blocSurveillance, surveillanceFile } from './surveillanceEtat.js';
import { reglesVisibles, resumeRegles, vueRegles } from './reglesOutils.js';

export const REPORT_SWITCH = 'health.report';
export const REPORT_TOOL = 'get_system_report';
// Valeur de repli sans ligne fo_foyer ; le droit se vérifie avec nomAdministratrice (E06 6.2).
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

// E05 R4 : la vue « regles » n'est proposée que fonction regles_visibles allumée ; sinon la déclaration est celle
// d'avant, à l'identique.
export function declarationRapport({ regles = false } = {}) {
  if (!regles) return REPORT_DECLARATION;

  const { properties } = REPORT_DECLARATION.parameters;

  return Object.freeze({
    ...REPORT_DECLARATION,
    description: `${REPORT_DECLARATION.description} view « regles » donne les règles du foyer avec leur valeur et ` +
      'pourquoi.',
    parameters: {
      ...REPORT_DECLARATION.parameters,
      properties: { ...properties, view: { ...properties.view, enum: [...properties.view.enum, 'regles'] } }
    }
  });
}

// Qui peut demander, d'après le contexte construit par le runtime.
export function reportAllowed(db, { isGroup, memberName }) {
  if (isGroup !== false || memberName !== nomAdministratrice(db, ADMIN_MEMBER)) return false;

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
  retard_once_per_day: 'un seul par jour',
  choix_du_foyer: 'choix du foyer',
  relances_du_jour: 'trois messages le jour même',
  premier_message_absent: 'premier message pas parti',
  absent: 'personne absente',
  creneau_suivant: 'message suivant du même tour déjà dû'
});

const VOICE_REASONS = Object.freeze({
  voice_unclear: 'non compris',
  voice_low_confidence: 'à confirmer',
  voice_too_long: 'trop long',
  voice_ignored: 'service indisponible',
  voice_download_failed: 'non téléchargé'
});

// Tous les envois de la file : {day, status, reason, group, start}. Un message regroupé (E02 story 2.6) est écrit sur
// plusieurs lignes qui partagent un message_id, dans l'une ou l'autre table : il compte pour UN envoi, ambigu compris.
function deliveries(db) {
  const rows = [];

  if (present(db, 'nm_delivery')) {
    rows.push(...db.prepare(`
      SELECT delivery_day AS day, status, status_reason AS reason,
             audience, kind, NULL AS start, message_id
      FROM nm_delivery
    `).all());
  }

  if (present(db, 'ob_delivery')) {
    rows.push(...db.prepare(`
      SELECT delivery_day AS day, status, status_reason AS reason,
             audience, kind, not_before AS start, message_id
      FROM ob_delivery
    `).all());
  }

  const messages = new Set();

  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const identifiant = rows[i].message_id;

    if (typeof identifiant !== 'string' || !identifiant) continue;
    if (messages.has(identifiant)) rows.splice(i, 1);
    else messages.add(identifiant);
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
      AND COALESCE(d.status_reason, '') != 'relances_du_jour'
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

// Ce que fait la fonction quand certaines règles manquent : ce qui dépend d'une règle présente marche, le reste reste comme
// avant (message du lendemain, aucun rappel de partiel).
function effetDesReglesManquantes(manquantes) {
  const semaine = manquantes.includes('aspirateur_relances_semaine');
  const weekEnd = manquantes.includes('aspirateur_relances_week_end');
  const partiel = manquantes.includes('aspirateur_rappels_partiel');

  if (semaine && weekEnd && partiel) return 'rien ne change';

  const effets = [];

  if (semaine || weekEnd) {
    effets.push(`pas de relances${semaine && weekEnd ? '' : semaine ? ' en semaine' : ' le week-end'}, le message du lendemain reste envoyé`);
  }

  if (partiel) effets.push('pas de rappel après un passage partiel');

  return effets.join(', ');
}

// Aspirateur le jour même (E02 story 2.7) : page d'état seulement. Une ligne quand la fonction est allumée mais qu'une
// règle manque, avec ce qui ne change pas (rien si les trois manquent). Aucun prénom.
function aspirateurJourMemeLines(db, today) {
  try {
    if (!aspirateurJourMemeAllume(db)) return [];

    const manquantes = reglesManquantes(db, today);

    if (!manquantes.length) return [];

    return [
      `Aspirateur le jour même, la fonction est allumée mais ${manquantes.length === 1 ? 'une règle manque' : 'des règles manquent'} ` +
      `(${manquantes.join(', ')}), ${effetDesReglesManquantes(manquantes)}.`
    ];
  } catch {
    return [];
  }
}

// Absences déclarées (E04) : page d'état seulement, quand la fonction est allumée et la bascule active.
// Prénom et dates en toutes lettres, l'absence est comptée jusqu'à son dernier jour inclus.
function absencesLines(db, today) {
  try {
    if (!absencesActives(db)) return [];

    const list = lireAbsences(db)
      // E07 story 7.3 : une personne mise de côté a une absence sans date de fin.
      .filter((absence) => !absence.fin || absence.fin >= today)
      .sort((a, b) => (a.debut < b.debut ? -1 : a.debut > b.debut ? 1 : a.id - b.id));

    if (!list.length) return ['Absences déclarées, aucune.'];

    return [
      `Absences déclarées, ${list.length}.`,
      ...list.map((absence) =>
        (absence.fin
          ? `Absence de ${absence.membre}, du ${longDay(absence.debut)} au ${longDay(absence.fin)} inclus.`
          : `Absence de ${absence.membre}, depuis le ${longDay(absence.debut)}, sans date de retour.`))
    ];
  } catch {
    return [];
  }
}

// Vrai si ce cycle est sauté pour les vacances (ligne de tr_cycles_sautes sans retour). Ne lève jamais.
function cycleSaute(db, cycleId) {
  try {
    return Boolean(db.prepare('SELECT 1 FROM tr_cycles_sautes WHERE cycle_id = ? AND annule_le IS NULL').get(cycleId));
  } catch {
    return false;
  }
}

// Vacances et une seule personne restante (E04 T5) : page d'état seulement, quand la fonction compte (allumée, avec
// au moins une absence). Le nombre de jours sans tour dans les quatorze prochains jours, et une ligne par grand ménage
// sauté. Aucun prénom, aucune alerte. Fonction éteinte : aucune ligne.
function vacancesLines(db, today) {
  try {
    const vacances = vacancesPourEnvoi(db, today);

    if (!vacances) return [];

    const jours = Array.from({ length: 14 }, (_, i) => shiftDay(today, i)).filter((jour) => jourSansTour(vacances, jour));
    const lignes = [];

    if (jours.length) {
      lignes.push(
        `Vacances, ${count(jours.length, 'jour', 'jours')} sans tour dans les quatorze prochains jours, ` +
        `du ${longDay(jours[0])} au ${longDay(jours[jours.length - 1])}.`
      );
    }

    // La table des cycles sautés peut manquer (schéma pas encore appliqué) : les lignes des jours restent alors.
    let sautes = [];

    try {
      sautes = db.prepare(`
        SELECT c.dimanche, s.raison FROM tr_cycles_sautes s JOIN tr_cycles c ON c.id = s.cycle_id
        WHERE s.annule_le IS NULL AND c.echeance >= ? ORDER BY c.dimanche
      `).all(today);
    } catch {
      sautes = [];
    }

    for (const ligne of sautes) {
      lignes.push(
        `Grand ménage du ${longDay(ligne.dimanche)} sauté, ` +
        `${ligne.raison === 'vacances' ? 'personne n\'est présent' : 'une seule personne est présente'}.`
      );
    }

    return lignes;
  } catch {
    return [];
  }
}

// Grand ménage réparti entre les présents (E04 T2) : page d'état seulement, quand la fonction est allumée. Une ligne
// par cycle à venir dont des tâches n'ont pas de titulaire (deux présents sur trois membres, par exemple), et une
// ligne pour un cycle dont le gel est passé sans qu'aucune répartition ne soit écrite. Aucun prénom.
function grandMenageSansTitulaireLines(db, today) {
  try {
    if (!absencesGrandMenageActives(db)) return [];

    const regles = dernierInstantane(db)?.regles;

    if (!regles?.taches) return [];

    const lignes = [];
    const ecrits = db.prepare('SELECT id, dimanche, echeance FROM tr_cycles WHERE foyer_id = 1 AND echeance >= ? ORDER BY dimanche')
      .all(today);

    for (const cycle of ecrits) {
      const taches = tachesDuCycle(regles, cycle.echeance);
      // Un cycle sauté pour les vacances est dit par la ligne des vacances, pas ici (E04 T5).
      if (cycleSaute(db, cycle.id)) continue;

      const posees = new Set(db.prepare("SELECT tache FROM tr_tours WHERE cycle_id = ? AND etat != 'annulé'")
        .all(cycle.id).map((ligne) => ligne.tache));
      const sans = [...taches.grosses, ...taches.petites].filter((code) => !posees.has(code));

      if (sans.length) {
        lignes.push(
          `Grand ménage du ${longDay(cycle.dimanche)}, ${count(sans.length, 'tâche', 'tâches')} sans titulaire, ` +
          `${sans.map((code) => SUBJECT_LABELS[code] ?? code).join(', ')}.`
        );
      }
    }

    const connus = new Set(db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = 1').all().map((ligne) => ligne.dimanche));

    for (const cycle of cyclesJusqua(regles, shiftDay(today, 14))) {
      if (cycle.gel <= today && cycle.echeance >= today && !connus.has(cycle.dimanche)) {
        lignes.push(`Grand ménage du ${longDay(cycle.dimanche)}, aucune répartition écrite, aucune tâche n'a de titulaire.`);
      }
    }

    return lignes;
  } catch {
    return [];
  }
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

// E03 lot 2 : ligne sur l'export Langfuse, sans deux-points. mesures est l'exporteur du runtime.
export function ligneMesuresLangfuse(mesures, switches) {
  let etat;

  try {
    etat = mesures.etat(switches);
  } catch {
    return 'Mesures Langfuse éteintes.';
  }

  if (!etat.allumee) return 'Mesures Langfuse éteintes.';
  if (!etat.pret) return 'Mesures Langfuse allumées mais inactives, la configuration est incomplète.';

  return `Mesures envoyées ${etat.envoyees}, échecs ${etat.echecs}` +
    `${etat.abandonnees ? `, abandonnées ${etat.abandonnees}` : ''}.`;
}

export function statusReport(db, {
  now = new Date(), env = process.env, surveillanceFile: surveillanceEtat = undefined, mesures = null
} = {}) {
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

  // E05 story 5.1 : résumé des règles, fonction regles_visibles allumée seulement.
  const regles = reglesVisibles(db) ? resumeRegles(db, { now }) : null;

  if (regles) lines.push(regles);

  lines.push(...absencesLines(db, today));
  lines.push(...grandMenageSansTitulaireLines(db, today));
  lines.push(...vacancesLines(db, today));
  lines.push(...planningLignes(db, today));
  lines.push(...remplacantsLignes(db));
  lines.push(...aspirateurJourMemeLines(db, today));
  lines.push(...lignesBriques(db, { maintenant: now }));

  // Seulement quand le runtime fournit son exporteur : un appel sans lui garde le rapport d'avant.
  // Aucune ligne tant que l'interrupteur langfuse.export est éteint : la page est celle d'avant.
  if (mesures && switches['langfuse.export'] === true) lines.push(ligneMesuresLangfuse(mesures, switches));

  const digest = loadDigestConfig();

  if (digest && (switches[DIGEST_SWITCH] || switches[MONTHLY_SWITCH])) {
    // Un bilan ne part que s'il y a quelque chose à dire (story 2.8) : la date est celle du
    // prochain dimanche possible, après une échéance du grand ménage ou le premier du mois.
    const next = nextBilanSunday(db, today, {
      weekly: switches[DIGEST_SWITCH] === true,
      monthly: switches[MONTHLY_SWITCH] === true,
      firstSunday: digest.firstSunday
    });

    if (next) {
      lines.push(
        `Prochain bilan du groupe possible le ${longDay(next)}, ` +
        'envoyé seulement s\'il y a quelque chose à dire.'
      );
    }
  }

  // Surveillance à part (E08 story 8.3) : lecture seule de son état, jamais d'erreur.
  lines.push(...blocSurveillance({ file: surveillanceEtat ?? surveillanceFile(env), now }));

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
    !['sante', 'etat', ...(reglesVisibles(db) ? ['regles'] : [])].includes(args.view)
  ) {
    return { error: 'Paramètres invalides.' };
  }

  // « now » est l'heure du message : le bilan porte sur l'heure du traitement.
  const instant = context.processedAt ?? context.now;
  const now = instant instanceof Date ? instant : new Date();
  const text = args.view === 'etat'
    ? statusReport(db, { now, mesures: context.mesures ?? null })
    : args.view === 'regles'
      ? vueRegles(db, { now })
      : healthReport(db, { now, days: Number(args.days ?? 7) });

  if (!text) return { error: 'Règles indisponibles pour le moment.' };

  context.systemReport = text.replaceAll(':', ' ');

  return {
    success: true,
    message: 'Le rapport est envoyé tel quel par l’application, sans le recopier.'
  };
}
