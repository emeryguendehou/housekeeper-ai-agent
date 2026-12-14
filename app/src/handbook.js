// Cahier de ménage cité mot pour mot (phase 6, étape E2).
//
// LECTURE SEULE de config/cleaning_handbook.json, qui reste la source de
// l'utilisateur : ce module ne l'écrit jamais et ne le corrige jamais
// (la coquille « Presque pleines » est citée telle quelle).
//
// - Liste fermée de sujets générée depuis le cahier : les gestes du
//   quotidien et les sections de chaque tâche du grand ménage.
// - La citation est construite par le code. Gemini la recopie ; si sa
//   réponse ne la reprend pas, le runtime envoie le texte construit
//   (garde de sortie : quoteReproduced / fallbackText).
//
// Règles de citation (PROPOSITION À VALIDER par le coordinateur) :
//   1. la note éditoriale entre parenthèses de la consigne « brossé les
//      dents » (« Ajout demandé oralement, à
//      reporter dans le document. ») n'est jamais citée ;
//   2. aucun deux-points ne doit partir dans un message du bot : les
//      deux-points d'une consigne sont rendus par « — » ; la garde
//      compare après cette transformation ;
//   3. aucune coquille de la source n'est corrigée.
//
// Accès : HOUSEKEEPER_OBLIGATIONS_ENABLED=true ET interrupteur handbook.read
// (gérés par obligations.js et householdTools.js).

import { readFileSync } from 'node:fs';

export const HANDBOOK_FILE =
  process.env.HOUSEKEEPER_HANDBOOK_FILE || '/app/config/cleaning_handbook.json';

// Un message WhatsApp du runtime est tronqué à 3500 caractères : au-delà
// de cette taille, un sujet n'est pas cité en entier mais détaillé par
// sections.
export const MAX_QUOTE_CHARS = 3000;
export const MESSAGE_LIMIT = 3500;

export const DASH = ' — ';
const MONTHLY_TITLE_GENERIC = 'Une fois par mois';

// Note éditoriale finale (jamais citée).
const EDITORIAL_NOTE_RE = /\s*\(Ajout demandé[^()]*\)\s*$/u;

export const TASK_NAMES = Object.freeze({
  bathroom: 'Salle de bain et textiles',
  kitchen: 'Cuisine',
  common: 'Salon et espaces communs',
  toilets: 'Toilettes',
  vacuum_deep: 'Aspirateur',
  mop: 'Serpillière'
});

const TASK_ORDER = Object.keys(TASK_NAMES);

// ============================================================
// LECTURE ET TRANSFORMATION
// ============================================================

export class HandbookError extends Error {}

export function loadHandbook(file = HANDBOOK_FILE) {
  let data;

  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new HandbookError('Cahier de ménage illisible.');
  }

  const ok =
    data && typeof data === 'object' &&
    data.tasks && typeof data.tasks === 'object' &&
    data.daily_gestures && typeof data.daily_gestures === 'object' &&
    Object.values(data.daily_gestures)
      .every((items) => Array.isArray(items) && items.every((i) => typeof i === 'string')) &&
    TASK_ORDER.every((code) => Array.isArray(data.tasks[code]?.sections) &&
      data.tasks[code].sections.every((s) => s && typeof s.title === 'string' &&
        Array.isArray(s.items) && s.items.every((i) => typeof i === 'string')));

  if (!ok) throw new HandbookError('Cahier de ménage mal formé.');

  return data;
}

export function slug(text) {
  return String(text)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// Consigne telle qu'elle est citée : note éditoriale retirée, deux-points
// rendus par « — ». Rien d'autre n'est modifié.
export function noColon(text) {
  return String(text).replace(/\s*:\s*/g, DASH);
}

export function cleanConsigne(text) {
  return noColon(String(text).replace(EDITORIAL_NOTE_RE, '')).trim();
}

function upperFirst(text) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

// Sujet d'une section : son titre, ou, pour « Une fois par mois »,
// le premier élément de « produits » (même règle que les messages de
// répartition, completionFlow.monthlySections).
function sectionSubject(section) {
  const title = String(section.title || '').trim();

  if (title && title !== MONTHLY_TITLE_GENERIC) return title;

  const subject = String(section.products || '').split('—')[0].trim();

  return subject || title;
}

// ============================================================
// SUJETS (liste fermée générée depuis le cahier)
// ============================================================

// Chaque sujet : { id, titre, blocs: [{ titre, consignes, produits? }] }.
export function buildTopics(data) {
  const topics = new Map();

  function add(topic) {
    if (topics.has(topic.id)) throw new HandbookError(`Sujet en double : ${topic.id}`);
    topics.set(topic.id, topic);
  }

  const groups = Object.entries(data.daily_gestures);

  add({
    id: 'gestes',
    titre: 'Gestes du quotidien',
    resume: 'tous les gestes du quotidien',
    blocs: groups.map(([name, items]) => ({
      titre: noColon(name),
      consignes: items.map(cleanConsigne)
    }))
  });

  for (const [name, items] of groups) {
    add({
      id: `gestes.${slug(name)}`,
      titre: `Gestes du quotidien${DASH}${noColon(name)}`,
      resume: `gestes du quotidien, ${name.toLowerCase()}`,
      blocs: [{ titre: null, consignes: items.map(cleanConsigne) }]
    });
  }

  for (const code of TASK_ORDER) {
    const name = TASK_NAMES[code];
    const sections = data.tasks[code].sections;

    add({
      id: `tache.${code}`,
      titre: `Grand ménage${DASH}${name}`,
      resume: `toutes les consignes de la tâche ${name.toLowerCase()}`,
      blocs: sections.map((section) => sectionBlock(section))
    });

    const used = new Set();

    for (const section of sections) {
      let key = slug(sectionSubject(section)) || 'section';
      let id = `tache.${code}.${key}`;

      for (let n = 2; used.has(id); n += 1) id = `tache.${code}.${key}_${n}`;

      used.add(id);

      add({
        id,
        titre: `Grand ménage${DASH}${name}`,
        resume: `${name.toLowerCase()}, section ${sectionBlock(section).titre}`,
        blocs: [sectionBlock(section)]
      });
    }
  }

  return topics;
}

function sectionBlock(section) {
  const monthly = section.frequency === 'monthly';
  const subject = sectionSubject(section);

  const block = {
    titre: noColon(monthly ? `${upperFirst(subject)} (une fois par mois)` : subject),
    consignes: section.items.map(cleanConsigne)
  };

  if (typeof section.products === 'string' && section.products.trim()) {
    block.produits = section.products.trim();
  }

  return block;
}

function blockText(block) {
  return [
    ...(block.titre ? [block.titre] : []),
    ...block.consignes.map((c) => `- ${c}`)
  ].join('\n');
}

// Texte construit par le code pour un sujet : titre, puis les consignes
// une par ligne (un bloc par section si le sujet en a plusieurs).
export function quoteText(topic) {
  if (topic.blocs.length === 1) {
    return `${topic.titre}\n${blockText(topic.blocs[0])}`;
  }

  return [topic.titre, ...topic.blocs.map(blockText)].join('\n\n');
}

export function topicList(data) {
  return [...buildTopics(data).values()].map((t) => ({ id: t.id, resume: t.resume }));
}

// Résultat de l'outil pour un sujet. Un sujet trop long pour un message
// n'est pas cité : l'outil renvoie la liste de ses sections.
export function topicResult(data, topicId) {
  const topics = buildTopics(data);
  const topic = topics.get(topicId);

  if (!topic) return { error: 'Sujet inconnu.' };

  const texte = quoteText(topic);

  if (texte.length > MAX_QUOTE_CHARS) {
    const prefix = `${topicId}.`;

    return {
      sujet: topic.id,
      trop_long: true,
      explication:
        'Ce sujet est trop long pour un seul message. Propose les sections ou ' +
        'appelle l\'outil pour la section demandée.',
      sections: [...topics.values()]
        .filter((t) => t.id.startsWith(prefix))
        .map((t) => ({ sujet: t.id, titre: t.blocs[0].titre || t.titre }))
    };
  }

  const produits = topic.blocs
    .filter((b) => b.produits)
    .map((b) => ({ section: b.titre, produits: b.produits }));

  return {
    sujet: topic.id,
    citation: texte,
    consignes_a_recopier: topic.blocs.flatMap((b) => b.consignes),
    instruction:
      'Recopie la citation telle quelle, mot pour mot, sans la résumer, sans la ' +
      'reformuler et sans corriger les coquilles. Tu peux ajouter une courte phrase ' +
      'avant ou après. N\'écris aucun deux-points.',
    ...(produits.length ? { produits_hors_citation: produits } : {})
  };
}

// ============================================================
// GARDE DE SORTIE
// ============================================================

export function normalizeForGuard(text) {
  return String(text).normalize('NFC').replace(/\s+/g, ' ').trim();
}

// La réponse reprend-elle chaque consigne de la citation, mot pour mot
// (espaces normalisés, rien d'autre) ?
export function quoteReproduced(answer, consignes) {
  const haystack = normalizeForGuard(answer);

  return consignes.every((c) => haystack.includes(normalizeForGuard(c)));
}

// Citations d'un tour : { sujet, texte, consignes }. Texte envoyé quand
// la réponse de Gemini ne les reprend pas.
export function fallbackText(quotes) {
  return quotes.map((q) => q.texte).join('\n\n');
}

// Découpe aux sauts de ligne en morceaux de 3500 caractères au plus.
export function chunkMessage(text, limit = MESSAGE_LIMIT) {
  const pieces = [];
  let current = '';

  for (const line of String(text).split('\n')) {
    const next = current ? `${current}\n${line}` : line;

    if (next.length <= limit) {
      current = next;
      continue;
    }

    if (current) pieces.push(current);

    if (line.length <= limit) {
      current = line;
    } else {
      for (let i = 0; i < line.length; i += limit) pieces.push(line.slice(i, i + limit));
      current = '';
    }
  }

  if (current) pieces.push(current);

  return pieces;
}
