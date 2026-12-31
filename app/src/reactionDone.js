// C6 : une réaction emoji d'un colocataire sur un message du bot vaut « c'est fait »
//.
//
// Règles (décidées par le code, jamais par Gemini, qui n'est pas appelé) :
// - emojis de config/reactions.json (✅ et ✔️) ;
// - le message réagi doit être retrouvé par son identifiant dans les envois du
//   bot : nm_delivery (grand ménage, colonnes message_id et task_ids) ou
//   ob_delivery (obligations et initiatives). Les envois conservent déjà cet
//   identifiant avec la tâche visée : rien n'est recopié. Sans correspondance,
//   rien n'est fait ;
// - la personne qui réagit doit être la responsable de la tâche visée ;
// - une seule tâche encore à faire : déclaration, par les mêmes fonctions qu'un
//   « c'est fait » écrit. Plusieurs : une question, aucune déclaration ;
// - la réaction retirée (ou remplacée par un autre emoji) annule la
//   déclaration qu'elle a créée, dans le délai d'annulation existant.
//
// hk_reaction_declarations (table additive) garde ce qu'une réaction a produit,
// sans numéro ni identifiant WhatsApp de personne.
//
// Les boutons (P19, doneButtons.js) passent par la même fonction avec choice, le
// code de la tâche touchée : la déclaration est alors marquée « button » et le
// retrait d'une réaction ne l'annule pas (seul un écrit l'annule).
//
// applyReaction est à appeler dans une transaction. Aucun envoi ici.

import { basculeActive } from './tours/lecture.js';
import { readFileSync } from 'node:fs';

import {
  CANCELLED_TEXT,
  texteAnnulationTropTard,
  MOP_BEFORE_VACUUM_TEXT,
  acceptedCycles,
  declareDone,
  parisTimestamp,
  reopenTask,
  sourceRef
} from './completionFlow.js';
import { fonctionEteinte } from './fonctions.js';
import { lignesDuMessage } from './regroupement.js';
import { noteDoneAnnounce } from './doneAnnounce.js';
import { caseOfKey } from './initiative.js';
import { taskThe } from './obligationTexts.js';
import {
  cancelObligationDeclaration,
  cleaningCancelOn,
  declareTurnDone,
  obligationToolOn
} from './obligationFlow.js';
import {
  calendarHolder,
  loadEvents,
  loadObligationConfig,
  loadOverrides,
  loadSwitches,
  loadVoidIds
} from './obligations.js';
import { coverActive } from './reactionSender.js';

export const REACTION_DONE_SWITCH = 'reactions.done';

export function reactionsFile() {
  return process.env.HOUSEKEEPER_REACTIONS_FILE || '/app/config/reactions.json';
}

// Une même question ou un même refus n'est pas redit avant ce délai.
export const REPEAT_TEXT_MS = 10 * 60 * 1000;

// Rappel d'un tour : au-delà, le message est trop ancien.
export const NUDGE_MAX_AGE_DAYS = 6;

const BUTTON_REASON = 'button';

// Alertes de retard : déclarables par leur bouton seulement, pas par réaction.
const RETARD_PHRASES = Object.freeze({
  bins: 'les poubelles',
  dishwasher: 'le lave-vaisselle'
});

const OPEN = new Set(['pending', 'in_progress']);
const SENT_STATUSES = new Set(['sent', 'ambiguous', 'reserved']);
const CLEANING_KINDS = new Set([
  'cleaning_announcement', 'cleaning_assignment', 'cleaning_reminder'
]);

// Libellés dans une phrase.
export const TASK_PHRASES = Object.freeze({
  bathroom: 'la salle de bain',
  kitchen: 'la cuisine',
  common: 'le salon et les espaces communs',
  toilets: 'les toilettes',
  vacuum_deep: "l'aspirateur dans toute la maison",
  mop: 'la serpillière'
});

export const OBLIGATION_PHRASES = Object.freeze({
  shutters: 'les volets',
  laundry: 'les textiles',
  vacuum_regular: "l'aspirateur d'entretien"
});

// ============================================================
// CONFIGURATION ET INTERRUPTEUR
// ============================================================

const bare = (emoji) => String(emoji).replace(/\uFE0F/g, '');

// Ensemble des emojis acceptés, ou un ensemble vide (fermé) si le fichier est
// absent ou invalide.
export function loadDoneEmojis(file = reactionsFile()) {
  try {
    const list = JSON.parse(readFileSync(file, 'utf8')).done_emojis;

    if (!Array.isArray(list) || !list.every((e) => typeof e === 'string' && bare(e).trim())) {
      return new Set();
    }

    return new Set(list.map(bare));
  } catch {
    return new Set();
  }
}

export function isDoneEmoji(emoji, emojis) {
  return typeof emoji === 'string' && emojis.has(bare(emoji));
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function initializeReactionDone(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_reaction_declarations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_message_id TEXT NOT NULL,
      member_id INTEGER NOT NULL,
      delivery_table TEXT NOT NULL
        CHECK(delivery_table IN ('nm_delivery','ob_delivery')),
      delivery_key TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK(status IN ('declared','asked','refused','cancelled','removed')),
      reason TEXT,
      cover TEXT,
      source_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS hk_reaction_declarations_target
      ON hk_reaction_declarations(target_message_id, member_id, id);
  `);
}

// Fermé par défaut : interrupteur de la fonction réactions.
export function reactionDoneOn(db) {
  try {
    return loadSwitches(db)[REACTION_DONE_SWITCH] === true &&
      tablePresent(db, 'hk_reaction_declarations');
  } catch {
    return false;
  }
}

// ============================================================
// MESSAGE RÉAGI
// ============================================================

function addDays(day, count) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);

  return date.toISOString().slice(0, 10);
}

// Toutes les lignes d'un message envoyé (E02 story 2.6) : une seule en général, plusieurs quand le message a regroupé
// des sujets (même message_id, lignes des deux tables). Seules les lignes envoyées, ambiguës ou réservées comptent.
// Lisible fonction « regroupement » éteinte : un message déjà regroupé le reste.
function findDeliveries(db, messageId) {
  return lignesDuMessage(db, messageId, [...SENT_STATUSES]);
}

function cycleChoices(accepted) {
  return [['en_cours', accepted.current], ['precedent', accepted.previous]]
    .filter(([, cycle]) => cycle);
}

function cleaningCandidate(task, choice) {
  return {
    type: 'cleaning',
    taskCode: task.task_code,
    cycle: choice,
    // La salle de bain d'un cycle à partir du 13/12 comprend les textiles.
    phrase: task.task_code === 'bathroom'
      ? taskThe('bathroom', typeof task.due_at === 'string' ? task.due_at.slice(0, 10) : null)
      : TASK_PHRASES[task.task_code]
  };
}

// Tâches du grand ménage du membre visées par le message.
function cleaningCandidates(db, taskIds, member, today, choice = null) {
  const wanted = new Set(taskIds);
  const own = [];

  for (const [cycleName, cycle] of cycleChoices(acceptedCycles(db, today))) {
    for (const task of cycle.tasks) {
      if (wanted.has(task.id) && task.assigned_to === member.name &&
        (!choice || task.task_code === choice)) {
        own.push({ task, choice: cycleName });
      }
    }
  }

  if (!own.length) return { ignore: 'no_own_task' };

  const open = own.filter((o) => OPEN.has(o.task.status));

  if (!open.length) return { ignore: 'already_done' };

  return { candidates: open.map((o) => cleaningCandidate(o.task, o.choice)) };
}

// Initiative « tâche en retard » ou « serpillière bloquée ».
function initiativeCandidates(db, row, member, today) {
  const name = caseOfKey(row.delivery_key);
  const parts = String(row.state_ref).split('|');
  let sunday;
  let taskCode;
  let who;

  if (name === 'overdue_task') [, sunday, taskCode, who] = parts;
  else if (name === 'mop_blocked') [[, sunday, who], taskCode] = [parts, 'vacuum_deep'];
  else return { ignore: 'not_a_task' };

  if (who !== member.name) return { ignore: 'no_own_task' };

  for (const [choice, cycle] of cycleChoices(acceptedCycles(db, today))) {
    if (cycle.sunday !== sunday) continue;

    const task = cycle.tasks.find(
      (t) => t.task_code === taskCode && t.assigned_to === member.name
    );

    if (!task) return { ignore: 'no_own_task' };
    if (!OPEN.has(task.status)) return { ignore: 'already_done' };

    return { candidates: [cleaningCandidate(task, choice)] };
  }

  return { ignore: 'stale' };
}

function doneEvents(db, obligation) {
  const voided = new Set(loadVoidIds(db));

  return loadEvents(db).filter(
    (e) => e.obligation === obligation && e.action === 'done' && !voided.has(e.id)
  );
}

function obligationCandidates(db, row, member, today, config, choice = null) {
  const obligation = row.obligation;
  let day = today;
  let phrase = OBLIGATION_PHRASES[obligation];

  if (row.kind === 'calendar_reminder' && obligation === 'shutters') {
    const target = addDays(row.delivery_day, 1);
    const { holder } = calendarHolder(config, obligation, target, loadOverrides(db));

    if (holder !== member.name) return { ignore: 'no_own_task' };
    // La veille, une réaction ne peut pas valoir « fait ».
    if (today < target) return { ignore: 'too_early' };
    if (today > addDays(target, 1)) return { ignore: 'stale' };
    if (doneEvents(db, obligation).some((e) => e.day === target)) {
      return { ignore: 'already_done' };
    }

    day = target;
  // E02 story 2.7 : une relance du jour (turn_relance) est lue comme le rappel du tour dont elle suit le premier message.
  } else if ((row.kind === 'turn_nudge' || row.kind === 'turn_relance') && OBLIGATION_PHRASES[obligation]) {
    if (String(row.state_ref).split('|')[0] !== member.name) return { ignore: 'no_own_task' };

    if (today < row.delivery_day || today > addDays(row.delivery_day, NUDGE_MAX_AGE_DAYS)) {
      return { ignore: 'stale' };
    }

    if (doneEvents(db, obligation).some((e) => e.day >= row.delivery_day)) {
      return { ignore: 'already_done' };
    }
  } else if (row.kind === 'retard_alert' && choice === obligation &&
    RETARD_PHRASES[obligation]) {
    if (today < row.delivery_day || today > addDays(row.delivery_day, NUDGE_MAX_AGE_DAYS)) {
      return { ignore: 'stale' };
    }

    // Le tour d'un autre depuis l'alerte ne compte pas pour le sien.
    if (doneEvents(db, obligation).some(
      (e) => e.day >= row.delivery_day && e.performed_by === member.name
    )) {
      return { ignore: 'already_done' };
    }

    phrase = RETARD_PHRASES[obligation];
  } else {
    // Répartition des volets de la semaine, retard, échanges : pas une tâche.
    return { ignore: 'not_a_task' };
  }

  if (!obligationToolOn(db, obligation)) return { ignore: 'tool_off' };

  return {
    candidates: [{ type: 'obligation', obligation, day, phrase }]
  };
}

// { table, key, candidates } ou { ignore: motif }.
// Candidats d'UNE ligne de livraison (tâches que la réaction peut viser), ou { ignore: motif }.
function candidatesOf(db, { table, row }, { member, today, config, choice }) {
  let result;

  if (table === 'nm_delivery') {
    if (!CLEANING_KINDS.has(row.kind)) return { ignore: 'not_a_task' };

    result = cleaningCandidates(db, JSON.parse(row.task_ids), member, today, choice);
  } else if (row.kind === 'initiative') {
    result = initiativeCandidates(db, row, member, today);
  } else {
    result = obligationCandidates(db, row, member, today, config(), choice);
  }

  // Bouton : la tâche touchée doit être l'une de celles du message.
  if (choice && result.candidates) {
    const chosen = result.candidates.filter((c) => (c.taskCode ?? c.obligation) === choice);

    result = chosen.length ? { candidates: chosen } : { ignore: 'no_own_task' };
  }

  return result;
}

const candidateId = (c) => `${c.type}|${c.taskCode ?? c.obligation}|${c.cycle ?? c.day ?? ''}`;

// { table, key, candidates } ou { ignore: motif }.
function resolveTarget(db, { targetId, member, isGroup, today, config, choice }) {
  const found = findDeliveries(db, targetId);

  if (!found.length) return { ignore: 'unknown_message' };

  // Un message regroupé a un seul destinataire : les contrôles du destinataire valent pour toutes ses lignes.
  const [{ row: first }] = found;

  if ((first.audience === 'group') !== isGroup) return { ignore: 'wrong_chat' };

  if (first.audience !== 'group' && first.member_id !== member.member_id) {
    return { ignore: 'not_recipient' };
  }

  const context = { member, today, config, choice };

  // Un seul sujet : comme toujours.
  if (found.length === 1) {
    const result = candidatesOf(db, found[0], context);

    return { table: found[0].table, key: found[0].row.delivery_key, ...result };
  }

  // Message regroupé : les candidats de chaque ligne, sans doublon. Plusieurs candidats : la question « laquelle »
  // est posée comme pour tout message qui porte plusieurs tâches. Aucun : le motif de la première ligne.
  const candidates = [];
  const origin = new Map();
  let firstIgnore = null;

  for (const line of found) {
    const result = candidatesOf(db, line, context);

    if (!result.candidates) {
      firstIgnore ??= result;
      continue;
    }

    for (const candidate of result.candidates) {
      const id = candidateId(candidate);

      if (origin.has(id)) continue;

      origin.set(id, line);
      candidates.push(candidate);
    }
  }

  if (!candidates.length) return { table: found[0].table, key: found[0].row.delivery_key, ...(firstIgnore ?? { ignore: 'not_a_task' }) };

  const line = candidates.length === 1 ? origin.get(candidateId(candidates[0])) : found[0];

  return { table: line.table, key: line.row.delivery_key, candidates };
}

// Codes des tâches qu'un bouton joint à cette livraison pourrait déclarer
// maintenant (P19). Messages de rappel seulement ; lecture seule.
export function buttonChoices(db, { table, row, now = new Date() }) {
  const found = db.prepare(
    'SELECT id AS member_id, name FROM members WHERE id = ? AND active = 1'
  ).get(row.member_id);

  if (!found) return [];

  const today = parisTimestamp(now).slice(0, 10);
  let result;

  if (table === 'nm_delivery') {
    if (row.kind !== 'cleaning_reminder') return [];

    result = cleaningCandidates(db, JSON.parse(row.task_ids), found, today);
  } else if (row.kind === 'initiative') {
    result = initiativeCandidates(db, row, found, today);
  } else if (row.kind === 'turn_nudge' || row.kind === 'turn_relance' || row.kind === 'retard_alert') {
    result = obligationCandidates(db, row, found, today, null, row.obligation);
  } else {
    return [];
  }

  return (result.candidates ?? []).map((c) => c.taskCode ?? c.obligation);
}

// ============================================================
// TEXTES (aucun deux-points ; salutation et mentions ajoutées à l'envoi)
// ============================================================

// Dans le groupe, la phrase nomme la personne (mention ajoutée à l'envoi).
export function address(text, name, isGroup) {
  if (!isGroup) return text;

  return `Bonjour ${name}, ${text.charAt(0).toLocaleLowerCase('fr-FR')}${text.slice(1)}`;
}

export function questionText(phrases) {
  // Virgules seules avec « et les textiles », pour ne pas enchaîner les « et ».
  const list = phrases.some((phrase) => phrase.endsWith(' et les textiles'))
    ? phrases.join(', ')
    : phrases.length === 2
      ? phrases.join(' et ')
      : `${phrases.slice(0, -1).join(', ')} et ${phrases.at(-1)}`;

  return `Tu as encore ${list} à faire, laquelle de ces tâches as-tu terminée ?`;
}

export const confirmationText = (phrase) => `C'est noté pour ${phrase}.`;

// ============================================================
// APPLICATION D'UNE RÉACTION
// ============================================================

const ignored = (reason) => ({ action: 'ignored', reason });

function insertRow(db, entry) {
  db.prepare(`
    INSERT INTO hk_reaction_declarations
      (target_message_id, member_id, delivery_table, delivery_key, status,
       reason, cover, source_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.targetId, entry.memberId, entry.table, entry.key, entry.status,
    entry.reason ?? null, entry.cover ?? null, entry.ref, entry.stamp, entry.stamp
  );
}

function setStatus(db, id, status, stamp) {
  db.prepare(
    'UPDATE hk_reaction_declarations SET status = ?, updated_at = ? WHERE id = ?'
  ).run(status, stamp, id);
}

function rowsFor(db, targetId, memberId) {
  return db.prepare(`
    SELECT * FROM hk_reaction_declarations
    WHERE target_message_id = ? AND member_id = ?
    ORDER BY id DESC
  `).all(targetId, memberId);
}

function saidRecently(rows, reason, now) {
  return rows.some(
    (row) => row.reason === reason && now.getTime() - Date.parse(row.created_at) < REPEAT_TEXT_MS
  );
}

function add(db, input, context) {
  const { targetId, member, isGroup, messageKey, now, choice } = input;
  const rows = rowsFor(db, targetId, member.member_id);

  // Bouton : c'est l'état de la tâche touchée qui décide (un message peut
  // porter deux tâches).
  if (!choice && rows.some((row) => row.status === 'declared' &&
    row.reason !== BUTTON_REASON && coverActive(db, row.cover))) {
    return ignored('already_declared');
  }

  // ✅ remis après un autre emoji : la déclaration redevient annulable.
  const replaced = !choice && rows.find(
    (row) => row.status === 'removed' && row.reason === 'replaced' && coverActive(db, row.cover)
  );

  if (replaced) {
    db.prepare(
      "UPDATE hk_reaction_declarations SET status = 'declared', reason = NULL, updated_at = ? WHERE id = ?"
    ).run(parisTimestamp(now), replaced.id);

    return ignored('already_declared');
  }

  const target = resolveTarget(db, { ...input, ...context });

  if (target.ignore) return ignored(target.ignore);

  const entry = {
    targetId,
    memberId: member.member_id,
    table: target.table,
    key: target.key,
    ref: sourceRef(messageKey),
    stamp: parisTimestamp(now)
  };
  const say = (reason, status, text) => {
    const repeat = saidRecently(rows, reason, now);

    insertRow(db, { ...entry, status, reason });

    return repeat
      ? ignored(`already_${status}`)
      : { action: status, reason, text: address(text, member.name, isGroup) };
  };

  // Plusieurs tâches : demander, ne jamais deviner.
  if (target.candidates.length > 1) {
    return say('several_tasks', 'asked',
      questionText(target.candidates.map((c) => c.phrase)));
  }

  const [candidate] = target.candidates;
  const result = candidate.type === 'cleaning'
    ? declareDone(db, {
      memberName: member.name, taskCode: candidate.taskCode, cycle: candidate.cycle, now
    })
    : declareTurnDone(db, {
      memberName: member.name,
      obligation: candidate.obligation,
      day: candidate.day,
      messageKey,
      now,
      config: context.config(),
      source: isGroup ? 'group' : 'private'
    });

  if (result.refusal === 'mop_before_vacuum') {
    return say('mop_before_vacuum', 'refused', MOP_BEFORE_VACUUM_TEXT);
  }

  if (!result.done) return ignored(result.refusal ?? 'refused');
  // Déjà compté par une autre déclaration : la réaction n'a rien créé.
  if (result.deja_enregistre) return ignored('already_declared');

  const [cover] = result._covers;

  insertRow(db, {
    ...entry, status: 'declared', cover, reason: choice ? BUTTON_REASON : null
  });

  // P16 : une réaction en privé est annoncée dans le groupe.
  if (!isGroup) noteDoneAnnounce(db, [cover], { now: input.announceNow });

  return {
    action: 'declared',
    covers: [cover],
    confirmation: address(confirmationText(candidate.phrase), member.name, isGroup)
  };
}

// Annule la déclaration désignée par cover. Retourne { cancelled, message }.
function cancel(db, input, context, cover) {
  basculeActive(db);
  const { member, messageKey, now } = input;
  const cleaning = /^cleaning:(.+):g\d+$/.exec(cover);

  if (cleaning) {
    if (!cleaningCancelOn(db)) return { cancelled: false };

    const task = db.prepare('SELECT task_code FROM tm_tasks WHERE id = ?').get(cleaning[1]);
    const accepted = acceptedCycles(db, parisTimestamp(now).slice(0, 10));
    const match = cycleChoices(accepted)
      .find(([, cycle]) => cycle.tasks.some((t) => t.id === cleaning[1]));

    if (!match) return { cancelled: false, message: texteAnnulationTropTard(db) };

    return reopenTask(db, {
      memberName: member.name, taskCode: task.task_code, cycle: match[0], messageKey, now
    });
  }

  const eventKey = cover.slice('ob:'.length);
  const [, obligation] = eventKey.split(':');

  if (!obligationToolOn(db, obligation)) return { cancelled: false };

  return cancelObligationDeclaration(db, {
    memberName: member.name, obligation, messageKey, now, config: context.config(), eventKey
  });
}

function remove(db, input, context) {
  const { targetId, member, isGroup, now } = input;
  const stamp = parisTimestamp(now);
  const rows = rowsFor(db, targetId, member.member_id);

  for (const row of rows) {
    if (row.status === 'asked' || row.status === 'refused') {
      setStatus(db, row.id, 'removed', stamp);
    }
  }

  const declared = rows.find(
    (row) => row.status === 'declared' && row.reason !== BUTTON_REASON
  );

  if (!declared) return ignored('nothing_to_cancel');

  // Déjà annulée par écrit (ou redéclarée depuis) : rien à défaire ici.
  if (!coverActive(db, declared.cover)) {
    setStatus(db, declared.id, 'removed', stamp);
    return ignored('nothing_to_cancel');
  }

  const result = cancel(db, input, context, declared.cover);

  if (!result.cancelled) {
    return result.message
      ? { action: 'cancel_refused', text: address(result.message, member.name, isGroup) }
      : ignored('cancel_off');
  }

  setStatus(db, declared.id, 'cancelled', stamp);

  return {
    action: 'cancelled',
    removes: [declared.cover],
    text: address(CANCELLED_TEXT, member.name, isGroup)
  };
}

// Un autre emoji a remplacé la réaction : aucun effet sur les tâches. La
// déclaration reste, et le retrait de cet autre emoji ne l'annulera pas.
function detach(db, input) {
  const { targetId, member, now } = input;
  const stamp = parisTimestamp(now);

  for (const row of rowsFor(db, targetId, member.member_id)) {
    if (row.status === 'asked' || row.status === 'refused') {
      setStatus(db, row.id, 'removed', stamp);
    } else if (row.status === 'declared' && row.reason !== BUTTON_REASON) {
      db.prepare(
        "UPDATE hk_reaction_declarations SET status = 'removed', reason = 'replaced', updated_at = ? WHERE id = ?"
      ).run(stamp, row.id);
    }
  }

  return ignored('other_emoji');
}

// input : targetId (message réagi), emoji (null si retirée), member
// ({ member_id, name }, fixé par le code), isGroup, messageKey (de la
// réaction), now. Retourne { action, reason?, text?, covers?, removes?,
// confirmation? }. À appeler dans une transaction.
export function applyReaction(db, {
  targetId, emoji, removed = !emoji, member, isGroup, messageKey,
  now = new Date(), emojis = loadDoneEmojis(), config = null,
  choice = null,
  // now date la déclaration (heure du message) ; announceNow est l'heure du
  // traitement, pour grouper l'annonce.
  announceNow = now
}) {
  if (!targetId || !member?.name || !emojis.size) return ignored('invalid');

  let loaded = config;
  const context = { config: () => (loaded ??= loadObligationConfig()) };
  const input = {
    targetId, member, isGroup, messageKey, now, choice, announceNow,
    today: parisTimestamp(now).slice(0, 10)
  };

  if (isDoneEmoji(emoji, emojis)) {
    // Fonction « declarations » éteinte : ni ✅ ni bouton ne note quoi que ce soit.
    if (fonctionEteinte(db, 'declarations')) return ignored('declarations_off');

    return add(db, input, context);
  }

  // Seul le retrait annule : les autres emojis ne touchent jamais aux tâches.
  return removed ? remove(db, input, context) : detach(db, input);
}
