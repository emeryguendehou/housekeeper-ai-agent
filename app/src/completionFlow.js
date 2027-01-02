// Déclaration « c'est fait » du grand ménage, sans question de
// vérification.
//
// - Le membre est fixé par le code (identité authentifiée), jamais par
//   Gemini ; Gemini ne choisit que le code de la tâche (liste fermée) et,
//   au besoin, le cycle (en cours ou précédent).
// - Déclaration : la tâche du membre passe à completed, avec un
//   événement tm_events « declare:<id> » (acteur = le membre).
// - Témoin : un autre membre atteste ; tm_tasks completed (completed_by =
//   le responsable), tm_events « attest:<id> » (acteur = le témoin),
//   ligne hk_task_attestations (qui atteste quoi).
// - Cycles acceptés : le cycle en cours et le cycle précédent.
// - Serpillière refusée tant que l'aspirateur du même cycle n'est pas fait.
// - Échéance effective : exception de fête (tg_cycle_overrides), sinon le
//   samedi (même règle que engine/cycle_deadlines.py).
// - Sections mensuelles du cahier : premier grand ménage du mois, à partir
//   de 2027 (avenant v2).

// Étape E3 (annulation d'un « c'est fait ») :
// - reopenTask rouvre une tâche déclarée faite, sans toucher tm_events : la
//   ligne hk_task_attestations est recopiée dans hk_completion_reversals puis
//   supprimée dans la même transaction ;
// - les clés d'événement portent la génération de la déclaration :
//   declare:<id> / attest:<id> pour la génération 0, puis
//   declare:<id>:g<n> / attest:<id>:g<n>. Sans cela, déclarer de nouveau une
//   tâche rouverte échouait sur la contrainte UNIQUE de tm_events.event_key
//   (et de hk_task_attestations.task_id) ;
// - tant que hk_completion_reversals n'existe pas ou reste vide, la
//   génération vaut 0 et le comportement est celui d'avant l'étape E3.
//
// Remplacement (C3, plan phase 6e) : « j'ai fait la tâche d'un autre », avec
// l'accord du responsable (agreements.js). La tâche est completed,
// completed_by = le responsable, événement replace:<id>[:g<n>] dont l'acteur
// est celui qui l'a faite, plus une ligne hk_task_replacements. Celui qui l'a
// faite peut l'annuler dans le même délai qu'un « c'est fait ».

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { estAllumee, interrupteurs, tableFonctions } from './fonctions.js';
import { nomAdministratrice } from './foyer.js';
import { dernierJourParlant, estSilencieux } from './joursSilence.js';
import { extraire, simplifier } from './noyau/gardeFous.js';
import { joursDeRappel, plafondRappels } from './reglesFoyer.js';
import { localDueDay } from './productionOutboxSender.js';
import { basculeActive } from './tours/lecture.js';
import { marquerFaitGrandMenage, rouvrirGrandMenage } from './tours/service.js';

export const CLEANING_CODES = Object.freeze([
  'bathroom', 'kitchen', 'common', 'toilets', 'vacuum_deep', 'mop'
]);

export const CYCLE_CHOICES = Object.freeze(['en_cours', 'precedent']);

export const MONTHLY_SECTIONS_START = '2027-01-01';

export const HANDBOOK_FILE =
  process.env.HOUSEKEEPER_HANDBOOK_FILE || '/app/config/cleaning_handbook.json';

const MONTHLY_TITLE_GENERIC = 'Une fois par mois';

// Textes fixes (sans deux-points), repris tels quels par Gemini.
export const MOP_BEFORE_VACUUM_TEXT =
  "La serpillière se passe après l'aspirateur. Dès que l'aspirateur de ce " +
  'grand ménage est déclaré fait, tu pourras déclarer la serpillière.';

// Textes fixes de l'annulation (étape E3), sans deux-points.
export const CANCELLED_TEXT = "C'est noté comme pas encore fait.";
export const CANCEL_TOO_LATE_TEXT = 'Le délai pour annuler est passé, demande à Alex.';
// E06 6.2 : le même texte avec l'administratrice du foyer ; sans ligne fo_foyer, CANCEL_TOO_LATE_TEXT à l'identique.
export const texteAnnulationTropTard = (db) =>
  CANCEL_TOO_LATE_TEXT.replace('Alex', () => nomAdministratrice(db));
export const MOP_DEPENDS_TEXT =
  "Annule d'abord la serpillière, elle dépend de l'aspirateur.";

// Délai d'annulation (proposition à valider) : jusqu'au lendemain 23:59 du
// jour de la déclaration.
export const CANCEL_GRACE_DAYS = 1;

// Référence d'un message, sans JID : les 32 premiers caractères de
// sha256(chatJid:msgId) (plan §2.1).
export function sourceRef(messageKey) {
  return createHash('sha256').update(String(messageKey)).digest('hex').slice(0, 32);
}

// ============================================================
// DATES
// ============================================================

function addDays(isoDay, days) {
  const date = new Date(`${isoDay}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function weekday(isoDay) {
  // 0 = lundi … 6 = dimanche, comme Python date.weekday().
  return (new Date(`${isoDay}T12:00:00Z`).getUTCDay() + 6) % 7;
}

// Horodatage Europe/Paris avec décalage, comme task_manager.now().
export function parisTimestamp(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value])
  );

  const local = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second)
  );
  const offset = Math.round((local - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${hh}:${mm}`;
}

// ============================================================
// CYCLES
// ============================================================

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// Cadence des rappels du grand ménage (E02 story 2.5, jumelle de engine/cycle_deadlines.py).
// « every2 » : lundi, mercredi, vendredi, samedi et jour d'échéance (comme avant). « avancement » :
// mercredi, vendredi et jour d'échéance seulement, quand la fonction rappels_avancement est allumée.
export const CADENCE_ANCIENNE = 'every2';
export const CADENCE_AVANCEMENT = 'avancement';
export const INTERRUPTEUR_AVANCEMENT = 'messages.rappels_avancement';
export const REMINDER_CAP = 4;
const JOURS_ANCIENNE = [0, 2, 4, 5];
const JOURS_AVANCEMENT = [2, 4];

// Cadence en vigueur : « avancement » si la fonction est allumée, sinon « every2 ». Fermé en cas de
// doute, ne lève jamais.
export function reminderCadence(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_AVANCEMENT] === true ? CADENCE_AVANCEMENT : CADENCE_ANCIENNE;
  } catch {
    return CADENCE_ANCIENNE;
  }
}

// silence : jours de silence des fêtes (joursSilence.js). Un jour de rappel en silence est remplacé par
// le dernier jour parlant avant lui, après le dimanche ; s'il n'y en a pas, il tombe. Aucun doublon.
// Sans silence, la liste est celle d'avant. cadence : voir reminderCadence, « every2 » par défaut.
export function reminderDays(sunday, deadline, silence = [], cadence = CADENCE_ANCIENNE) {
  const days = [];
  const avancement = cadence === CADENCE_AVANCEMENT;
  const jours = avancement ? JOURS_AVANCEMENT : JOURS_ANCIENNE;

  for (let day = addDays(sunday, 1); day <= deadline; day = addDays(day, 1)) {
    // Jours de rappel des règles du foyer (fonction regles_source_unique), sinon ceux du code.
    if ((joursDeRappel(avancement, day) ?? jours).includes(weekday(day)) || day === deadline) {
      days.push(day);
    }
  }

  if (!silence.length) return days;

  const kept = [];

  for (const day of days) {
    const spoken = estSilencieux(silence, day) ? dernierJourParlant(silence, day, sunday) : day;

    if (spoken !== null && !kept.includes(spoken)) kept.push(spoken);
  }

  return kept.sort();
}

// Le membre a-t-il déclaré lui-même, la veille ou le jour même (jour de Paris), une de ses tâches du
// grand ménage du cycle qui couvre le jour ? Jumelle de cycle_deadlines.declared_recently (engine) :
// seule compte la déclaration du membre pour sa propre tâche (clé declare:), ni un témoignage ni un
// remplacement, et une déclaration annulée ne compte pas (la tâche n'est plus faite). Ne lève jamais.
export function declaredRecently(db, memberName, today) {
  try {
    basculeActive(db);

    if (!tablePresent(db, 'tm_tasks') || !tablePresent(db, 'tm_events')) return false;

    const first = addDays(today, -1);
    const tasks = db.prepare(`
      SELECT id, due_at, completed_at FROM tm_tasks
      WHERE cleaning = 1 AND assigned_to = ? AND status = 'completed' AND completed_at IS NOT NULL
    `).all(memberName);

    for (const task of tasks) {
      // Une ligne illisible (échéance ou heure de fin invalide) est ignorée : les autres lignes comptent.
      try {
        const saturday = localDueDay(task.due_at);

        if (weekday(saturday) !== 5) continue;

        const sunday = addDays(saturday, -6);

        if (!(sunday <= today && today <= saturday)) continue;

        const done = parisDayOf(new Date(task.completed_at));

        if (!(first <= done && done <= today)) continue;

        const last = db.prepare(`
          SELECT event_key, actor FROM tm_events
          WHERE task_id = ? AND action = 'completed' ORDER BY id DESC LIMIT 1
        `).get(task.id);

        if (last && String(last.event_key).startsWith('declare:') && last.actor === memberName) return true;
      } catch {
        continue;
      }
    }
  } catch {
    return false;
  }

  return false;
}

// Rappels du grand ménage déjà réservés, envoyés ou ambigus pour ce membre et ce cycle, hors la clé
// donnée (le rappel du jour lui-même). Jumelle de cycle_deadlines.reminders_counted.
export function remindersCounted(db, memberId, sunday, exceptKey) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM nm_delivery
    WHERE kind = 'cleaning_reminder' AND member_id = ? AND cycle_sunday = ?
      AND status IN ('sent', 'ambiguous', 'reserved') AND delivery_key != ?
  `).get(memberId, sunday, exceptKey).n;
}

// Motif pour lequel le rappel du jour est sauté, cadence « avancement » seulement : 'declared'
// (déclaration récente du membre), 'cap' (4 rappels déjà préparés ou envoyés ce cycle), sinon null.
// Jumelle de cycle_deadlines.reminder_skip_reason ; table absente ou erreur : null.
export function reminderSkipReason(db, memberName, memberId, sunday, today) {
  if (declaredRecently(db, memberName, today)) return 'declared';

  try {
    const key = `prod:remind:${today}:m${memberId}`;

    if (remindersCounted(db, memberId, sunday, key) >= plafondRappels(today, REMINDER_CAP, db)) return 'cap';
  } catch {
    return null;
  }

  return null;
}

// Note des fêtes : copie EXACTE des gabarits de engine/notification_texts.py
// (HOLIDAY_NOTE, HOLIDAY_NOTE_NAMED, check_holiday_label). Parité vérifiée
// par app/test/completionFlow.test.js contre la fixture générée par Python
// (tests/make_prod_fixtures.py, notification_texts_expected.json).
export const HOLIDAY_NOTE =
  "Les jours de fête il n'y a pas de ménage, tout doit être fini avant.";
export const HOLIDAY_NOTE_NAMED =
  'Pas de ménage pendant {fetes}, tout doit être fini avant.';
export const HOLIDAY_LABEL_MAX = 80;

// Libellé des fêtes du cycle (cleaning_admin.py set-holiday-label), ou
// null : table absente, pas de libellé, ou libellé refusé par la même
// règle que Python (une ligne, 1 à 80 caractères, sans deux-points).
export function holidayLabel(db, sunday) {
  if (!tablePresent(db, 'tg_cycle_labels')) return null;

  const row = db.prepare(
    'SELECT holiday_label FROM tg_cycle_labels WHERE cycle_sunday = ?'
  ).get(sunday);

  if (!row || typeof row.holiday_label !== 'string') return null;

  const label = row.holiday_label.split(/\s+/).filter(Boolean).join(' ');

  if (!label || label.length > HOLIDAY_LABEL_MAX || label.includes(':')) {
    return null;
  }

  return label;
}

export function holidayNote(label = null) {
  return label ? HOLIDAY_NOTE_NAMED.replace('{fetes}', label) : HOLIDAY_NOTE;
}

// Échéance effective : exception enregistrée, sinon le samedi.
export function effectiveDeadline(db, sunday, saturday) {
  basculeActive(db);
  if (!tablePresent(db, 'tg_cycle_overrides')) {
    return { deadline: saturday, holiday: false };
  }

  const row = db.prepare(`
    SELECT deadline_day, kind FROM tg_cycle_overrides WHERE cycle_sunday = ?
  `).get(sunday);

  if (!row) return { deadline: saturday, holiday: false };

  if (!(row.deadline_day > sunday && row.deadline_day <= saturday)) {
    throw new Error('Échéance exceptionnelle hors du cycle.');
  }

  return { deadline: row.deadline_day, holiday: row.kind === 'holiday' };
}

// Cycles du grand ménage (tâches annulées exclues), triés par dimanche.
export function listCycles(db) {
  basculeActive(db);
  const rows = db.prepare(`
    SELECT id, task_code, assigned_to, status, due_at, completed_by,
           completed_at
    FROM tm_tasks
    WHERE cleaning = 1 AND status != 'cancelled'
    ORDER BY id
  `).all();

  const cycles = new Map();

  for (const row of rows) {
    let saturday;

    try {
      saturday = localDueDay(row.due_at);
    } catch {
      continue;
    }

    if (weekday(saturday) !== 5) continue;

    const sunday = addDays(saturday, -6);

    if (!cycles.has(sunday)) {
      cycles.set(sunday, { sunday, saturday, tasks: [] });
    }

    cycles.get(sunday).tasks.push(row);
  }

  return [...cycles.values()]
    .sort((a, b) => a.sunday.localeCompare(b.sunday))
    .map((cycle) => ({ ...cycle, ...effectiveDeadline(db, cycle.sunday, cycle.saturday) }));
}

// Cycle en cours (dimanche ≤ jour ≤ samedi) et cycle précédent (dernier
// cycle terminé avant le jour).
export function acceptedCycles(db, today) {
  const cycles = listCycles(db);
  const current = cycles.find((c) => c.sunday <= today && today <= c.saturday) || null;
  const previous = [...cycles].reverse().find((c) => c.saturday < today) || null;

  return { current, previous, all: cycles };
}

export function firstCycleOfMonth(cycles, sunday) {
  if (sunday < MONTHLY_SECTIONS_START) return false;

  return !cycles.some((c) => c.sunday < sunday && c.sunday.slice(0, 7) === sunday.slice(0, 7));
}

// ============================================================
// CAHIER DE MÉNAGE (sections mensuelles)
// ============================================================

export function monthlySections(taskCode, handbookFile = HANDBOOK_FILE) {
  const data = JSON.parse(readFileSync(handbookFile, 'utf8'));
  const sections = data?.tasks?.[taskCode]?.sections;

  if (!Array.isArray(sections)) throw new Error('Cahier de ménage illisible.');

  return sections
    .filter((section) => section && section.frequency === 'monthly')
    .map((section) => {
      const title = String(section.title || '').trim();
      let subject = title;

      if (!title || title === MONTHLY_TITLE_GENERIC) {
        subject = String(section.products || '').split('—')[0].trim();
      }

      if (!subject) throw new Error('Section mensuelle sans sujet.');

      return {
        sujet: subject[0].toLowerCase() + subject.slice(1),
        a_faire: Array.isArray(section.items) ? section.items.map(String) : []
      };
    });
}

// Phrase des tâches mensuelles (étape E2b) : copie EXACTE des gabarits de
// engine/notification_texts.py (MONTHLY_TEXT, MONTHLY_ITEM, ANNOUNCE_MONTHLY
// et forme « de » des libellés). Parité vérifiée par
// app/test/completionFlow.test.js contre la fixture générée par Python.
// Aucun deux-points.
export const MONTHLY_TEXT =
  "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches " +
  'mensuelles {taches}.';
export const MONTHLY_ITEM = '{tache} ({sujets})';
export const ANNOUNCE_MONTHLY =
  "C'est la semaine de grand ménage, avec en plus ce mois-ci les tâches " +
  'mensuelles.';

export const CLEANING_DE = Object.freeze({
  bathroom: 'de la salle de bain',
  kitchen: 'de la cuisine',
  common: 'du salon et des espaces communs',
  toilets: 'des toilettes',
  vacuum_deep: "de l'aspirateur dans toute la maison",
  mop: "de la serpillière dans tout l'appartement, salle de bain et toilettes comprises"
});

// monthly : { task_code: [sujets] } des tâches de la personne. Une seule
// phrase, dans l'ordre des règles (grosses puis petites) ; null sans sujets.
export function monthlySentence(monthly) {
  const items = CLEANING_CODES
    .filter((code) => Array.isArray(monthly?.[code]) && monthly[code].length)
    .map((code) => MONTHLY_ITEM
      .replace('{tache}', () => CLEANING_DE[code])
      .replace('{sujets}', () => monthly[code].join(', ')));

  if (!items.length) return null;

  const joined = items.length === 1
    ? items[0]
    : `${items.slice(0, -1).join(', ')} et ${items[items.length - 1]}`;

  return MONTHLY_TEXT.replace('{taches}', () => joined);
}

// Phrase générale du groupe : seulement si une tâche du cycle a des
// sections mensuelles.
export function monthlyAnnounce(monthly) {
  return CLEANING_CODES.some((code) => monthly?.[code]?.length)
    ? ANNOUNCE_MONTHLY
    : null;
}

// ============================================================
// COMPTES JUSTES
// ============================================================

// Fonction « comptes_justes », éteinte par défaut : sans la table sw_fonctions, sans ligne ou au
// moindre doute, tout reste comme avant.
export function comptesJustes(db) {
  try {
    return tableFonctions(db) && estAllumee(db, 'comptes_justes');
  } catch {
    return false;
  }
}

const sansAccents = (texte) => String(texte).trim().toLowerCase()
  .normalize('NFD').replace(/\p{M}/gu, '');

// Même prénom aux accents près, ou à une lettre près (ajoutée, retirée ou changée). En dessous de
// trois lettres, seuls les accents comptent.
function prenomProche(saisi, nom) {
  const a = sansAccents(saisi);
  const b = sansAccents(nom);

  if (a === b) return true;
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;

  let i = 0;

  while (i < a.length && a[i] === b[i]) i += 1;

  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

// Prénom reçu d'un outil. Retourne { nom } (certain), { aConfirmer: [noms] } (approchant, rien ne
// doit être écrit) ou { inconnu: true, membres }. Gemini peut corriger l'orthographe avant
// d'appeler l'outil : si le message ne porte le prénom que sous une forme approchante, c'est aussi
// à confirmer. auteur : son propre prénom n'est jamais à confirmer.
export function resoudrePrenom(db, saisi, { message = null, auteur = null, autorises = null } = {}) {
  const membres = db.prepare('SELECT name FROM members WHERE active = 1 ORDER BY id').all()
    .map((ligne) => ligne.name)
    .filter((nom) => !autorises || autorises.includes(nom));
  const cherche = String(saisi).trim().toLowerCase();
  const exact = membres.find((nom) => nom.toLowerCase() === cherche);

  if (!exact) {
    const proches = membres.filter((nom) => prenomProche(saisi, nom));

    return proches.length ? { aConfirmer: proches } : { inconnu: true, membres };
  }

  if (exact === auteur || typeof message !== 'string') return { nom: exact };

  const mots = message.split(/[^\p{L}\p{M}-]+/u).filter(Boolean).map((mot) => mot.toLowerCase());

  if (mots.includes(exact.toLowerCase())) return { nom: exact };

  const approche = mots.some(
    (mot) => !membres.some((nom) => nom.toLowerCase() === mot) && prenomProche(mot, exact)
  );

  return approche ? { aConfirmer: [exact] } : { nom: exact };
}

// Question posée à la place d'une écriture (aucun deux-points).
export function questionPrenom(noms) {
  const de = (nom) => (/^[aeiouhéèêà]/i.test(nom) ? `d'${nom}` : `de ${nom}`);

  return `Tu parles ${noms.map(de).join(' ou ')} ? Je n'ai rien noté pour ce prénom.`;
}

// Le message parle-t-il d'un grand ménage passé ? Au moindre indice, la question « en cours ou
// précédent » est posée comme avant.
const ANCIEN_CYCLE = new RegExp([
  '\\bprecedent', '\\bancien', '\\bd avant\\b', '\\ben retard\\b', '\\brattrap',
  '\\b(semaine|fois|menage|cycle|samedi|dimanche|week ?end|quinzaine) (derniere?|passee?)\\b',
  '\\bderniere? (grand |fois|semaine|menage|cycle|quinzaine|week ?end)',
  '\\bil y a (une|deux|trois|quatre|\\d+) semaines?\\b'
].join('|'));

export function evoqueAncienCycle(message, precedent = null) {
  const texte = sansAccents(message).replace(/['’-]/g, ' ').replace(/\s+/g, ' ');

  if (ANCIEN_CYCLE.test(texte)) return true;
  if (!precedent) return false;

  // Une date du cycle précédent (son dimanche, son échéance ou son samedi).
  const jours = [...new Set([precedent.sunday, precedent.deadline, precedent.saturday]
    .filter(Boolean).map((jour) => Number(jour.slice(8, 10))))];

  return new RegExp(`\\b(du|au|le|samedi|dimanche) (${jours.join('|')})(er)?\\b`).test(texte);
}

const ILYA = Object.freeze({ un: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6 });

// Jours que le message nomme, comparés au début du cycle en cours : « ancien » quand tous les jours
// dits le précèdent, « ambigu » quand il y en a des deux côtés ou que le message parle aussi de la
// suite, null sinon (aucun jour dit, ou tous dans le cycle en cours). Un jour de la semaine désigne
// le dernier passé, aujourd'hui compris.
export function jourDitAvant(message, aujourdhui, debut) {
  if (!debut) return null;

  const { relatifs, semaine } = extraire(message);
  const texte = simplifier(message);
  const jour = new Date(`${aujourdhui}T12:00:00Z`).getUTCDay();
  const dits = [
    ...relatifs.filter((ecart) => ecart <= 0),
    ...semaine.map((rang) => -((jour - rang + 7) % 7))
  ];

  for (const [, nombre] of texte.matchAll(/\bil y a (\d+|un|deux|trois|quatre|cinq|six) jours?\b/g)) {
    dits.push(-(ILYA[nombre] ?? Number(nombre)));
  }

  if (/\bla veille\b/.test(texte)) dits.push(-1);

  const jours = dits.map((ecart) => addDays(aujourdhui, ecart));

  if (!jours.some((dit) => dit < debut)) return null;

  const suite = relatifs.some((ecart) => ecart > 0) || /\b(vais|va|ferai|fera|prochaine?)\b/.test(texte);

  return suite || jours.some((dit) => dit >= debut) ? 'ambigu' : 'ancien';
}

// ============================================================
// DÉCLARATION ET ATTESTATION
// ============================================================

function activeMember(db, name) {
  return db.prepare(
    'SELECT id, name FROM members WHERE name = ? COLLATE NOCASE AND active = 1'
  ).get(name) || null;
}

function pickCycle(accepted, choice) {
  if (choice === 'en_cours') return accepted.current ? [accepted.current] : [];
  if (choice === 'precedent') return accepted.previous ? [accepted.previous] : [];
  return [accepted.current, accepted.previous].filter(Boolean);
}

function cycleLabel(accepted, cycle) {
  return accepted.current && cycle.sunday === accepted.current.sunday
    ? 'en_cours'
    : 'precedent';
}

// Tâche visée pour <responsable>, ou un refus explicite. message : texte de la personne, donné
// seulement par une déclaration (fonction comptes_justes, choix du cycle par défaut).
export function locateTask(db, { responsible, taskCode, choice, today, message = null }) {
  if (!CLEANING_CODES.includes(taskCode)) {
    return { refusal: 'unknown_task' };
  }

  if (choice !== undefined && choice !== null && !CYCLE_CHOICES.includes(choice)) {
    return { refusal: 'invalid_cycle' };
  }

  const accepted = acceptedCycles(db, today);
  const cycles = pickCycle(accepted, choice);

  if (!cycles.length) return { refusal: 'no_cycle' };

  // Comptes justes : un jour dit avant le début du cycle en cours désigne l'ancien.
  const jourDit = typeof message === 'string' && comptesJustes(db)
    ? jourDitAvant(message, today, accepted.current?.sunday)
    : null;

  // Le cycle en cours imposé contre le jour dit, la tâche étant ouverte sur les deux : la question.
  if (jourDit && choice === 'en_cours') {
    const ouverte = (cycle) => cycle?.tasks.some((t) => t.task_code === taskCode &&
      t.assigned_to === responsible && ['pending', 'in_progress'].includes(t.status));

    if (ouverte(accepted.current) && ouverte(accepted.previous)) {
      return { refusal: 'cycle_choice_needed', cycles_possibles: ['en_cours', 'precedent'] };
    }
  }

  const own = [];
  const others = [];

  for (const cycle of cycles) {
    const task = cycle.tasks.find((t) => t.task_code === taskCode);
    if (!task) continue;

    if (task.assigned_to === responsible) own.push({ cycle, task });
    else others.push({ cycle, task });
  }

  if (!own.length) {
    if (others.length) {
      return {
        refusal: 'not_assigned',
        responsables: [...new Set(others.map((o) => o.task.assigned_to).filter(Boolean))]
      };
    }

    return { refusal: 'no_task' };
  }

  let open = own.filter((o) => ['pending', 'in_progress'].includes(o.task.status));

  // Comptes justes : sans choix donné, une tâche dite faite vaut pour le cycle en cours, sans
  // question, sauf si le message évoque l'ancien. Un jour dit avant le début du cycle en cours
  // désigne l'ancien.
  if (
    open.length > 1 && (choice === undefined || choice === null) && typeof message === 'string' &&
    comptesJustes(db) && !evoqueAncienCycle(message, accepted.previous) && jourDit !== 'ambigu'
  ) {
    const voulu = jourDit === 'ancien' ? 'precedent' : 'en_cours';

    open = open.filter((o) => cycleLabel(accepted, o.cycle) === voulu);
  }

  if (!open.length) {
    const done = own[0];
    return {
      refusal: 'already_done',
      cycle: cycleLabel(accepted, done.cycle),
      fait_par: done.task.completed_by
    };
  }

  if (open.length > 1) {
    return {
      refusal: 'cycle_choice_needed',
      cycles_possibles: open.map((o) => cycleLabel(accepted, o.cycle))
    };
  }

  const target = open[0];

  if (taskCode === 'mop') {
    const vacuum = target.cycle.tasks.find((t) => t.task_code === 'vacuum_deep');

    if (!vacuum || vacuum.status !== 'completed') {
      return {
        refusal: 'mop_before_vacuum',
        message: MOP_BEFORE_VACUUM_TEXT,
        ...(vacuum?.assigned_to ? { aspirateur_attribue_a: vacuum.assigned_to } : {})
      };
    }
  }

  return { target, accepted };
}

// Génération de la prochaine déclaration d'une tâche : 0 tant qu'aucune
// annulation n'existe, sinon plus grande génération annulée + 1.
export function nextGeneration(db, taskId) {
  basculeActive(db);
  if (!tablePresent(db, 'hk_completion_reversals')) return 0;

  const row = db.prepare(
    'SELECT MAX(generation) AS last FROM hk_completion_reversals WHERE task_id = ?'
  ).get(taskId);

  return row?.last === null || row?.last === undefined ? 0 : Number(row.last) + 1;
}

// declare:<id> / attest:<id> / replace:<id> (génération 0) ou declare:<id>:g<n>.
export function completionEventKey(kind, taskId, generation) {
  return generation === 0 ? `${kind}:${taskId}` : `${kind}:${taskId}:g${generation}`;
}

// Identifiant de couverture d'une déclaration du grand ménage (lien avec le
// ✅ posé sur le message d'origine).
export function cleaningCover(taskId, generation) {
  return `cleaning:${taskId}:g${generation}`;
}

function complete(db, task, completedBy, actor, kind, stamp, { partiel = false, accordId = null } = {}) {
  const generation = nextGeneration(db, task.id);

  // Après la bascule : une seule entrée, le service des tours (E01 story 1.3). La clé
  // d'événement reste celle d'avant (declare:, attest:, replace:), l'auteur vient du code.
  if (basculeActive(db)) {
    marquerFaitGrandMenage(db, {
      taskId: task.id,
      responsable: completedBy,
      acteur: actor,
      genre: kind,
      cle: completionEventKey(kind, task.id, generation),
      stamp,
      partiel,
      accordId
    });

    return generation;
  }

  const result = db.prepare(`
    UPDATE tm_tasks
    SET status = 'completed', updated_at = ?, completed_at = ?, completed_by = ?
    WHERE id = ? AND assigned_to = ? AND status IN ('pending', 'in_progress')
  `).run(stamp, stamp, completedBy, task.id, completedBy);

  if (result.changes !== 1) throw new Error('Modification concurrente de la tâche.');

  db.prepare(`
    INSERT INTO tm_events (event_key, task_id, action, actor, happened_at)
    VALUES (?, ?, 'completed', ?, ?)
  `).run(completionEventKey(kind, task.id, generation), task.id, actor, stamp);

  return generation;
}

function success(accepted, target, generation, extra = {}) {
  return {
    done: true,
    task_code: target.task.task_code,
    cycle: cycleLabel(accepted, target.cycle),
    date_limite: target.cycle.deadline,
    ...extra,
    // Interne (retiré avant d'être montré à Gemini) : déclaration couverte
    // par le ✅ éventuel.
    _covers: [cleaningCover(target.task.id, generation)]
  };
}

// À appeler dans une transaction (executeWrite).
export function declareDone(db, {
  memberName, taskCode, cycle, now = new Date(), partiel = false, message = null
}) {
  if (!memberName || !activeMember(db, memberName)) {
    return { done: false, refusal: 'not_member' };
  }

  const today = parisDayOf(now);
  const found = locateTask(db, { responsible: memberName, taskCode, choice: cycle, today, message });

  if (found.refusal) {
    const qui = found.aspirateur_attribue_a;

    // Avec la personne de l'aspirateur, le membre peut confirmer d'un mot et les deux sont notés.
    return {
      done: false,
      ...found,
      ...(qui ? {
        message: "La serpillière se passe après l'aspirateur, et celui de ce grand ménage, " +
          `${qui === memberName ? 'le tien' : `à ${qui}`}, n'est pas encore noté. ` +
          "S'il a été passé, dis-le moi et je note les deux."
      } : {})
    };
  }

  const stamp = parisTimestamp(now);
  const generation = complete(db, found.target.task, memberName, memberName, 'declare', stamp, { partiel });

  return success(found.accepted, found.target, generation, partiel ? { partiel: true } : {});
}

export function attestDone(db, {
  witnessName, responsibleName, taskCode, cycle, messageKey, now = new Date(), partiel = false,
  message = null
}) {
  if (!witnessName || !activeMember(db, witnessName)) {
    return { done: false, refusal: 'not_member' };
  }

  if (!tablePresent(db, 'hk_task_attestations')) {
    return { done: false, refusal: 'attestation_unavailable' };
  }

  const justes = comptesJustes(db);
  let prenom = responsibleName;
  let membres = null;

  if (justes && responsibleName) {
    const resolu = resoudrePrenom(db, responsibleName, { message, auteur: witnessName });

    if (resolu.aConfirmer) {
      return {
        done: false, refusal: 'name_to_confirm', proposition: resolu.aConfirmer,
        message: questionPrenom(resolu.aConfirmer)
      };
    }

    prenom = resolu.nom ?? null;
    membres = resolu.membres ?? null;
  }

  const responsibleRow = prenom ? activeMember(db, prenom) : null;

  if (!responsibleRow) {
    return { done: false, refusal: 'unknown_responsible', ...(membres ? { membres_du_foyer: membres } : {}) };
  }

  responsibleName = responsibleRow.name;

  if (responsibleName === witnessName) {
    return { done: false, refusal: 'self_attestation' };
  }

  const today = parisDayOf(now);
  const found = locateTask(db, { responsible: responsibleName, taskCode, choice: cycle, today, message });

  if (found.refusal) return { done: false, ...found };

  const stamp = parisTimestamp(now);
  const { task } = found.target;

  const generation = complete(db, task, responsibleName, witnessName, 'attest', stamp, { partiel });

  // Après la bascule l'attestation vit dans tr_evenements (acteur et témoin) : l'ancienne
  // table n'est plus écrite.
  if (!basculeActive(db)) {
    db.prepare(`
      INSERT INTO hk_task_attestations
        (task_id, cycle_sunday, witness, responsible, source_message_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(task.id, found.target.cycle.sunday, witnessName, responsibleName,
      messageKey, stamp);
  }

  return success(found.accepted, found.target, generation, {
    responsable: responsibleName,
    temoin: witnessName,
    ...(partiel ? { partiel: true } : {})
  });
}

function parisDayOf(date) {
  return parisTimestamp(date).slice(0, 10);
}

// Remplacement accepté par le responsable (C3). À appeler dans la transaction
// du vote, après les contrôles (tâche ouverte, affectée au responsable, et
// aspirateur fait pour la serpillière). Retourne la génération.
export function completeReplacement(db, { task, responsible, performer, agreementId, stamp }) {
  const generation = complete(db, task, responsible, performer, 'replace', stamp, { accordId: agreementId });

  // Après la bascule : événement « remplacé » et dette dans le service des tours.
  if (!basculeActive(db)) {
    db.prepare(`
      INSERT INTO hk_task_replacements
        (task_id, generation, performer, responsible, agreement_id, event_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id, generation, performer, responsible, agreementId,
      completionEventKey('replace', task.id, generation), stamp
    );
  }

  return generation;
}

// Événement de fin encore valable d'une tâche (génération courante), ou null.
export function currentCompletion(db, taskId) {
  basculeActive(db);
  const generation = nextGeneration(db, taskId);
  const event = db.prepare(`
    SELECT event_key, actor, happened_at FROM tm_events
    WHERE task_id = ? AND action = 'completed' AND event_key IN (?, ?, ?)
  `).get(
    taskId,
    completionEventKey('declare', taskId, generation),
    completionEventKey('attest', taskId, generation),
    completionEventKey('replace', taskId, generation)
  );

  return event ? { ...event, generation } : null;
}

// ============================================================
// ANNULATION D'UN « C'EST FAIT » (étape E3)
// ============================================================

// Vrai jusqu'au lendemain 23:59 (Paris) du jour de la déclaration.
export function withinCancelWindow(declaredAt, now = new Date()) {
  const declared = new Date(declaredAt);

  if (Number.isNaN(declared.getTime())) return false;

  return parisDayOf(now) <= addDays(parisDayOf(declared), CANCEL_GRACE_DAYS);
}

// Écrit une réouverture : tm_tasks (retour à pending), hk_completion_reversals
// (une ligne, avec la ligne d'attestation recopiée), hk_task_attestations
// (ligne supprimée). tm_events n'est jamais modifié. Les droits, le délai et
// la règle aspirateur/serpillière sont vérifiés par l'appelant.
export function reopenCore(db, {
  task, generation, eventKey, memberName, role, messageKey, stamp
}) {
  if (basculeActive(db)) {
    rouvrirGrandMenage(db, { taskId: task.id, eventKey, memberName, role, stamp });

    return;
  }

  const before = db.prepare('SELECT * FROM tm_tasks WHERE id = ?').get(task.id);
  const attestation = tablePresent(db, 'hk_task_attestations')
    ? db.prepare('SELECT * FROM hk_task_attestations WHERE task_id = ?').get(task.id) || null
    : null;

  const reopened = db.prepare(`
    UPDATE tm_tasks
    SET status = 'pending', updated_at = ?, completed_at = NULL, completed_by = NULL
    WHERE id = ? AND status = 'completed'
  `).run(stamp, task.id);

  if (reopened.changes !== 1) throw new Error('Modification concurrente de la tâche.');

  db.prepare(`
    INSERT INTO hk_completion_reversals
      (task_id, generation, original_event_key, before_json, attestation_json,
       reversed_by, role, source_ref, operation_key, reversed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    task.id, generation, eventKey, JSON.stringify({ ...before }),
    attestation ? JSON.stringify({ ...attestation }) : null,
    memberName, role, sourceRef(messageKey), stamp
  );

  if (attestation) {
    db.prepare('DELETE FROM hk_task_attestations WHERE id = ?').run(attestation.id);
  }
}

// Rouvre une tâche du grand ménage déclarée faite. Qui peut annuler : le
// déclarant (sa propre déclaration), le témoin, la personne concernée par un
// témoignage, et, pour un remplacement, celui qui l'a fait (rôle declarant).
// À appeler dans une transaction (executeWrite).
export function reopenTask(db, {
  memberName, taskCode, cycle, messageKey, now = new Date()
}) {
  if (!memberName || !activeMember(db, memberName)) {
    return { cancelled: false, refusal: 'not_member' };
  }

  if (!CLEANING_CODES.includes(taskCode)) {
    return { cancelled: false, refusal: 'unknown_task' };
  }

  if (cycle !== undefined && cycle !== null && !CYCLE_CHOICES.includes(cycle)) {
    return { cancelled: false, refusal: 'invalid_cycle' };
  }

  if (!tablePresent(db, 'hk_completion_reversals')) {
    return { cancelled: false, refusal: 'cancel_unavailable' };
  }

  const today = parisDayOf(now);
  const accepted = acceptedCycles(db, today);
  const cycles = pickCycle(accepted, cycle);
  const candidates = [];
  let completedBySomeone = false;

  for (const found of cycles) {
    const task = found.tasks.find((t) => t.task_code === taskCode);

    if (!task || task.status !== 'completed') continue;

    completedBySomeone = true;
    const event = currentCompletion(db, task.id);

    if (!event) continue;

    const attested = event.event_key.startsWith('attest:');
    const replaced = event.event_key.startsWith('replace:');
    let role = null;

    if (replaced) {
      if (event.actor === memberName) role = 'declarant';
    } else if (!attested && task.assigned_to === memberName && event.actor === memberName) {
      role = 'declarant';
    } else if (attested && event.actor === memberName) {
      role = 'witness';
    } else if (attested && task.assigned_to === memberName) {
      role = 'responsible';
    }

    if (role) {
      candidates.push({ found, task, generation: event.generation, event, role });
    }
  }

  if (!candidates.length) {
    return {
      cancelled: false,
      refusal: completedBySomeone ? 'not_allowed' : 'nothing_to_cancel'
    };
  }

  // Dernière déclaration non annulée.
  candidates.sort((a, b) => Date.parse(b.event.happened_at) - Date.parse(a.event.happened_at));
  const { found, task, generation, event, role } = candidates[0];

  if (!withinCancelWindow(event.happened_at, now)) {
    return { cancelled: false, refusal: 'cancel_window_passed', message: texteAnnulationTropTard(db) };
  }

  if (taskCode === 'vacuum_deep') {
    const mop = found.tasks.find((t) => t.task_code === 'mop');

    if (mop && mop.status === 'completed') {
      return { cancelled: false, refusal: 'mop_depends_on_vacuum', message: MOP_DEPENDS_TEXT };
    }
  }

  reopenCore(db, {
    task, generation, eventKey: event.event_key, memberName, role, messageKey,
    stamp: parisTimestamp(now)
  });

  return {
    cancelled: true,
    task_code: taskCode,
    cycle: cycleLabel(accepted, found),
    message: CANCELLED_TEXT,
    // Interne : ✅ à retirer du message d'origine.
    _removes: [cleaningCover(task.id, generation)]
  };
}
