// Ce qu'une personne a réellement déclaré « fait », lu dans la base.
//
// Un appui sur un bouton ne laisse aucune trace dans la conversation. Ce module
// donne au modèle l'état réellement enregistré, et aux outils de quoi limiter une
// annulation sans nom de tâche à la dernière déclaration.

import { withinCancelWindow } from './completionFlow.js';
import { basculeActive } from './tours/lecture.js';

export const SUBJECT_LABELS = Object.freeze({
  bathroom: 'la salle de bain',
  kitchen: 'la cuisine',
  common: 'le salon et les espaces communs',
  toilets: 'les toilettes',
  vacuum_deep: "l'aspirateur du grand ménage",
  mop: 'la serpillière',
  dishwasher: 'le lave-vaisselle',
  bins: 'les poubelles',
  shutters: 'les volets',
  vacuum_regular: "l'aspirateur d'entretien",
  laundry: 'les textiles'
});

const SUBJECT_WORDS = Object.freeze({
  bathroom: /salle de bain|\bsdb\b|textile/,
  kitchen: /cuisine/,
  common: /salon|espaces? communs?/,
  toilets: /toilette|\bwc\b/,
  vacuum_deep: /aspirateur/,
  mop: /serpill/,
  dishwasher: /vaisselle|vessel/,
  bins: /poubelle/,
  shutters: /volet/,
  vacuum_regular: /aspirateur/,
  laundry: /textile|linge|lessive|machine/
});

const STATE_TRIGGER = /\b(fait|faite|faits|faites|erreur|annul\w*|tromp\w*|reste|restent|note|notee)\b/;

function normalize(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

export function mentionsSubject(text, subject) {
  return SUBJECT_WORDS[subject]?.test(normalize(text)) === true;
}

export function talksAboutDeclarations(text) {
  const plain = normalize(text);

  return STATE_TRIGGER.test(plain) || Object.values(SUBJECT_WORDS).some((re) => re.test(plain));
}

function hasTable(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// Dernière déclaration encore annulable dont la personne est l'auteur ou le
// sujet : { subject, at } ou null.
export function latestDeclaration(db, memberName, now = new Date()) {
  basculeActive(db);
  const found = [];

  if (hasTable(db, 'tm_events')) {
    const row = db.prepare(`
      SELECT t.task_code AS subject, e.happened_at AS at
      FROM tm_events e JOIN tm_tasks t ON t.id = e.task_id
      WHERE e.action = 'completed' AND t.cleaning = 1 AND t.status = 'completed'
        AND (e.actor = ? OR t.assigned_to = ?)
      ORDER BY e.id DESC LIMIT 1
    `).get(memberName, memberName);

    if (row) found.push(row);
  }

  if (hasTable(db, 'ob_events')) {
    const row = db.prepare(`
      SELECT obligation AS subject, created_at AS at FROM ob_events
      WHERE action = 'done' AND source IN ('private', 'group')
        AND (declared_by = ? OR performed_by = ?)
        AND id NOT IN (SELECT event_id FROM ob_event_voids)
      ORDER BY id DESC LIMIT 1
    `).get(memberName, memberName);

    if (row) found.push(row);
  }

  return found
    .filter((row) => SUBJECT_LABELS[row.subject] && withinCancelWindow(row.at, now))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null;
}

// Bloc de données joint au message quand la personne parle d'une tâche, d'une
// erreur ou de ce qui reste. Chaîne vide s'il n'y a rien à dire.
export function declarationContext(db, memberName, now = new Date()) {
  basculeActive(db);
  if (!memberName || !hasTable(db, 'tm_tasks')) return '';

  const rows = db.prepare(`
    SELECT id, task_code, status FROM tm_tasks
    WHERE cleaning = 1 AND assigned_to = ? AND status IN ('pending', 'completed')
    ORDER BY id
  `).all(memberName);
  const cycle = rows.map((r) => r.id.split(':')[1]).sort().at(-1);
  const tasks = rows
    .filter((r) => r.id.split(':')[1] === cycle && SUBJECT_LABELS[r.task_code])
    .map((r) => `${SUBJECT_LABELS[r.task_code]} ${r.status === 'completed' ? 'faite ou fait' : 'pas encore faite ou fait'}`);
  const last = latestDeclaration(db, memberName, now);

  if (!tasks.length && !last) return '';

  return [
    'État réel enregistré (données de l’application, à croire avant l’historique)',
    tasks.length ? `Grand ménage de cette personne — ${tasks.join(' ; ')}.` : '',
    last
      ? `Sa dernière déclaration « fait » concerne ${SUBJECT_LABELS[last.subject]} (${last.at}).`
      : 'Aucune déclaration récente de cette personne.'
  ].filter(Boolean).join('\n');
}

// Sujet d'une couverture de ✅ (« cleaning:cleaning:<jour>:<code>:gN » ou
// « ob:done:<obligation>:<empreinte> »), sinon null.
export function coverSubject(cover) {
  const parts = String(cover ?? '').split(':');
  const subject = parts[0] === 'cleaning' ? parts[3] : parts[0] === 'ob' ? parts[2] : null;

  return SUBJECT_LABELS[subject] ? subject : null;
}

export function namedCancellation(text, subject) {
  return SUBJECT_LABELS[subject]
    ? String(text).replace(/\.$/, ` pour ${SUBJECT_LABELS[subject]}.`)
    : text;
}
