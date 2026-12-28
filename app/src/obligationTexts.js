// Textes des messages liés aux échanges entre colocataires (F7a) et des messages des
// volets recalculés après un échange. Jumelle de engine/obligation_texts.py :
// aucun gabarit n'est inventé ici, la parité est vérifiée par la fixture
// tests/fixtures/agreements_cases.json (générée par Python).
//
// Règles communes : aucun deux-points (CHECK en base : instr(body, ':') = 0),
// 1 à 1500 caractères, aucun numéro, aucun identifiant.

export const WEEKDAYS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

const MONTHS = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre', 'décembre'
];

const MAX_BODY = 1500;
const ELISION = 'aeiouéèêëâîïôûùAEIOUÉÈÊËÂÎÏÔÛÙ';

// {day} : jour et date en toutes lettres du jour visé (J+1), calculés par le
// code (longDay), par exemple « samedi 12 décembre » ou « jeudi 1er janvier ».
export const EVE_TEMPLATE = "🪟 {name}, demain {day}, c'est à toi d'ouvrir les volets.";
export const EVE_REPLACED_TEMPLATE =
  "🪟 {name}, demain {day}, c'est à toi d'ouvrir les volets, à la place {of}.";
export const PLANNING_TEMPLATE = '🪟 Volets cette semaine. {days}.';

export const REQUEST_END = "Tu es d'accord ? Réponds-moi d'ici {limit}.";
export const REQUEST_REPLACE_TEMPLATE =
  `{proposer} te propose de prendre les volets {day} à sa place. ${REQUEST_END}`;
export const REQUEST_SWAP_TEMPLATE =
  `{proposer} te propose d'échanger, tu ouvrirais les volets {take_day} et lui {give_day}. ${REQUEST_END}`;
export const REQUEST_REVERT_TEMPLATE =
  `{proposer} te propose d'annuler l'échange des volets. ${REQUEST_END}`;
export const REQUEST_THIRD_TEMPLATE =
  `{proposer} propose un échange de volets avec {other}. ${REQUEST_END}`;
export const RESULT_TAKER_TEMPLATE = "C'est fait, tu ouvres les volets {day} à la place {of}.";
export const RESULT_RELIEVED_TEMPLATE = "C'est fait, {name} ouvre les volets {day} à ta place.";
export const RESULT_SWAP_TEMPLATE =
  "C'est fait, tu ouvres les volets {take_day} à la place {of} et {other} ouvre les volets {give_day} à ta place.";
export const RESULT_REFUSED_TEMPLATE = "{name} n'a pas accepté l'échange, rien ne change.";
export const RESULT_FAILED_TEXT =
  "L'échange n'a pas pu se faire, la situation a changé entre-temps.";
export const RESULT_REVERTED_TEXT =
  "C'est fait, l'échange est annulé et les volets reviennent comme avant.";

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_match, key) => values[key]);
}

function nameOf(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Prénom obligatoire.');

  return value.trim();
}

export function ofName(name) {
  const clean = nameOf(name);

  return ELISION.includes(clean[0]) ? `d'${clean}` : `de ${clean}`;
}

export function checkBody(body) {
  if (typeof body !== 'string' || !body.trim()) throw new Error('Texte vide.');

  if (body.length > MAX_BODY) throw new Error('Texte trop long.');

  if (body.includes(':')) throw new Error('Un texte envoyé ne contient aucun deux-points.');

  return body;
}

// « samedi 19 décembre » (« 1er » pour le premier du mois), sans année.
export function longDay(day) {
  const parsed = new Date(`${day}T12:00:00Z`);

  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new Error(`Jour invalide : ${JSON.stringify(day)}`);
  }

  const number = parsed.getUTCDate() === 1 ? '1er' : String(parsed.getUTCDate());
  const weekday = WEEKDAYS[(parsed.getUTCDay() + 6) % 7];

  return `${weekday} ${number} ${MONTHS[parsed.getUTCMonth()]}`;
}

// « jeudi 17 décembre à 17h » ou « 17h05 », en heure de Paris, sans deux-points.
export function limitText(instant) {
  const stamp = new Date(instant);

  if (Number.isNaN(stamp.getTime())) throw new Error('Instant invalide.');

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(stamp).map(({ type, value }) => [type, value])
  );
  const hour = `${Number(parts.hour)}h${parts.minute === '00' ? '' : parts.minute}`;

  return `${longDay(`${parts.year}-${parts.month}-${parts.day}`)} à ${hour}`;
}

// targetDay : jour visé (J+1) au format AAAA-MM-JJ, écrit en toutes lettres
// par longDay (jamais par Gemini).
export function eveText(name, targetDay, replaced = null) {
  const clean = nameOf(name);
  const day = longDay(targetDay);

  return checkBody(replaced
    ? fill(EVE_REPLACED_TEMPLATE, { name: clean, day, of: ofName(replaced) })
    : fill(EVE_TEMPLATE, { name: clean, day }));
}

// Textiles : rappel privé du samedi (jumeau de laundry_text de engine/obligation_texts.py, même gabarit ;
// refait par absencesMessages.js quand le titulaire du samedi change après la préparation).
export const LAUNDRY_TEMPLATE =
  "{name}, cette semaine c'est à toi de laver les textiles de la maison, à faire aujourd'hui au plus tard.";

export function laundryText(name) {
  return checkBody(fill(LAUNDRY_TEMPLATE, { name: nameOf(name) }));
}

// omitEmpty (E04 T5, vacances) : un jour sans titulaire (texte vide) est omis du message, le premier jour gardé prend la
// majuscule ; au moins un jour doit rester. Sans cette option, un prénom vide est refusé, comme avant.
export function planningText(holders, { omitEmpty = false } = {}) {
  if (!Array.isArray(holders) || holders.length !== 7) {
    throw new Error('Sept titulaires attendus, du lundi au dimanche.');
  }

  const parts = [];

  holders.forEach((holder, index) => {
    if (omitEmpty && typeof holder === 'string' && !holder.trim()) return;

    const label = parts.length === 0 ? WEEKDAYS[index].charAt(0).toUpperCase() + WEEKDAYS[index].slice(1) : WEEKDAYS[index];

    parts.push(`${label} ${nameOf(holder)}`);
  });

  if (!parts.length) throw new Error('Prénom obligatoire.');

  return checkBody(fill(PLANNING_TEMPLATE, { days: parts.join(', ') }));
}

// Message d'un votant. kind : shutters_replace, shutters_swap ou revert.
// third : le votant n'est pas une des personnes concernées, texte neutre.
export function requestText(kind, proposer, limit, {
  day = null, takeDay = null, giveDay = null, other = null, third = false
} = {}) {
  const who = nameOf(proposer);

  if (third) return checkBody(fill(REQUEST_THIRD_TEMPLATE, { proposer: who, other: nameOf(other), limit }));

  if (kind === 'shutters_replace') {
    return checkBody(fill(REQUEST_REPLACE_TEMPLATE, { proposer: who, day: longDay(day), limit }));
  }

  if (kind === 'shutters_swap') {
    return checkBody(fill(REQUEST_SWAP_TEMPLATE, {
      proposer: who, take_day: longDay(takeDay), give_day: longDay(giveDay), limit
    }));
  }

  if (kind === 'revert') return checkBody(fill(REQUEST_REVERT_TEMPLATE, { proposer: who, limit }));

  throw new Error(`Type d'échange inconnu : ${JSON.stringify(kind)}`);
}

export const resultTakerText = (day, replaced) =>
  checkBody(fill(RESULT_TAKER_TEMPLATE, { day: longDay(day), of: ofName(replaced) }));

export const resultRelievedText = (name, day) =>
  checkBody(fill(RESULT_RELIEVED_TEMPLATE, { name: nameOf(name), day: longDay(day) }));

export const resultSwapText = (takeDay, other, giveDay) =>
  checkBody(fill(RESULT_SWAP_TEMPLATE, {
    take_day: longDay(takeDay), of: ofName(other), other: nameOf(other), give_day: longDay(giveDay)
  }));

export const resultRefusedText = (name) =>
  checkBody(fill(RESULT_REFUSED_TEMPLATE, { name: nameOf(name) }));

export const resultFailedText = () => checkBody(RESULT_FAILED_TEXT);

export const resultRevertedText = () => checkBody(RESULT_REVERTED_TEXT);

// ============================================================
// GRAND MÉNAGE ENTRE COLOCATAIRES (F7b et C3, plan phase 6e) : échange d'une tâche,
// remplacement et contestation d'un témoignage. Jumelles de
// engine/obligation_texts.py (même fixture).
// ============================================================

// « la cuisine » et « de la cuisine » ; la salle de bain d'un cycle d'échéance
// à partir du 13/12/2026 comprend les textiles (engine/cleaning_rules.py).
const TASK_THE = Object.freeze({
  bathroom: 'la salle de bain',
  kitchen: 'la cuisine',
  common: 'le salon et les espaces communs',
  toilets: 'les toilettes',
  vacuum_deep: "l'aspirateur dans toute la maison",
  mop: "la serpillière dans tout l'appartement, salle de bain et toilettes comprises"
});
const TASK_OF = Object.freeze({
  bathroom: 'de la salle de bain',
  kitchen: 'de la cuisine',
  common: 'du salon et des espaces communs',
  toilets: 'des toilettes',
  vacuum_deep: "de l'aspirateur dans toute la maison",
  mop: "de la serpillière dans tout l'appartement, salle de bain et toilettes comprises"
});
const TEXTILES_DUE = '2026-12-13';

const withTextiles = (code, due) => code === 'bathroom' && typeof due === 'string' && due >= TEXTILES_DUE;

export function taskThe(code, due = null) {
  if (withTextiles(code, due)) return 'la salle de bain et les textiles';

  if (!TASK_THE[code]) throw new Error(`Tâche inconnue : ${JSON.stringify(code)}`);

  return TASK_THE[code];
}

export function taskOf(code, due = null) {
  if (withTextiles(code, due)) return 'de la salle de bain et des textiles';

  if (!TASK_OF[code]) throw new Error(`Tâche inconnue : ${JSON.stringify(code)}`);

  return TASK_OF[code];
}

export const REQUEST_CLEANING_SWAP_TEMPLATE =
  `{proposer} te propose d'échanger ta tâche {voter_task} contre sa tâche {proposer_task} pour ce grand ménage. ${REQUEST_END}`;
export const REQUEST_CLEANING_THIRD_TEMPLATE =
  `{proposer} propose un échange du grand ménage avec {other}. ${REQUEST_END}`;
export const REQUEST_CLEANING_REVERT_TEMPLATE =
  `{proposer} te propose d'annuler l'échange du grand ménage. ${REQUEST_END}`;
export const REQUEST_REPLACEMENT_TEMPLATE =
  "{proposer} dit avoir fait {task} à ta place. Tu confirmes ? Réponds-moi d'ici {limit}.";
export const REQUEST_CONTEST_TEMPLATE =
  "{proposer} conteste ton témoignage pour {task}. Si tu es d'accord, la tâche redevient à faire. Réponds-moi d'ici {limit}.";
export const RESULT_CLEANING_SWAP_TEMPLATE =
  "C'est fait, pour ce grand ménage ta tâche devient celle {task_of}.";
export const RESULT_CLEANING_REVERTED_TEXT =
  "C'est fait, l'échange est annulé et les tâches reviennent comme avant.";
export const RESULT_REPLACEMENT_DONE_TEMPLATE =
  "C'est confirmé, la tâche {task_of} est notée comme faite.";
export const RESULT_REPLACEMENT_REFUSED_TEMPLATE = "{name} n'a pas confirmé, rien ne change.";
export const RESULT_CONTEST_DONE_TEMPLATE = "C'est accepté, la tâche {task_of} redevient à faire.";
export const RESULT_CONTEST_REFUSED_TEMPLATE = "{name} maintient son témoignage, rien ne change.";
export const RESULT_CLAIM_FAILED_TEXT =
  "La demande n'a pas pu aboutir, la situation a changé entre-temps.";

export const cleaningSwapRequestText = (proposer, limit, voterCode, proposerCode, due) =>
  checkBody(fill(REQUEST_CLEANING_SWAP_TEMPLATE, {
    proposer: nameOf(proposer),
    voter_task: taskOf(voterCode, due),
    proposer_task: taskOf(proposerCode, due),
    limit
  }));

export const cleaningThirdRequestText = (proposer, limit, other) =>
  checkBody(fill(REQUEST_CLEANING_THIRD_TEMPLATE, {
    proposer: nameOf(proposer), other: nameOf(other), limit
  }));

export const cleaningRevertRequestText = (proposer, limit) =>
  checkBody(fill(REQUEST_CLEANING_REVERT_TEMPLATE, { proposer: nameOf(proposer), limit }));

export const replacementRequestText = (proposer, limit, code, due) =>
  checkBody(fill(REQUEST_REPLACEMENT_TEMPLATE, {
    proposer: nameOf(proposer), task: taskThe(code, due), limit
  }));

export const contestRequestText = (proposer, limit, code, due) =>
  checkBody(fill(REQUEST_CONTEST_TEMPLATE, {
    proposer: nameOf(proposer), task: taskThe(code, due), limit
  }));

export const cleaningSwapResultText = (code, due) =>
  checkBody(fill(RESULT_CLEANING_SWAP_TEMPLATE, { task_of: taskOf(code, due) }));

export const cleaningRevertedText = () => checkBody(RESULT_CLEANING_REVERTED_TEXT);

export const replacementDoneText = (code, due) =>
  checkBody(fill(RESULT_REPLACEMENT_DONE_TEMPLATE, { task_of: taskOf(code, due) }));

export const replacementRefusedText = (name) =>
  checkBody(fill(RESULT_REPLACEMENT_REFUSED_TEMPLATE, { name: nameOf(name) }));

export const contestDoneText = (code, due) =>
  checkBody(fill(RESULT_CONTEST_DONE_TEMPLATE, { task_of: taskOf(code, due) }));

export const contestRefusedText = (name) =>
  checkBody(fill(RESULT_CONTEST_REFUSED_TEMPLATE, { name: nameOf(name) }));

export const claimFailedText = () => checkBody(RESULT_CLAIM_FAILED_TEXT);
