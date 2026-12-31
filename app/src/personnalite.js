// Personnalité de l'agent en Markdown (E05 story 5.3). Lecture seule, ne lève jamais.
//
// Le texte par défaut est dans regles/personnalite.md. Un foyer le remplace, section par section, avec le fichier
// facultatif config/personnalite.md. Fichier du foyer absent ou vide, le texte par défaut ; fichier par défaut
// absent ou illisible, le même texte écrit ci-dessous. Retirer le fichier du foyer revient au comportement d'avant.
//
// Chemins : HOUSEKEEPER_REGLES_DIR (par défaut /app/regles) et HOUSEKEEPER_PERSONNALITE (par défaut
// /app/config/personnalite.md).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const TAILLE_MAX = 1200;
const SECTIONS = Object.freeze({ 'en privé': 'prive', 'dans le groupe': 'groupe' });
// Règle des textes de l'agent, gardée même quand un foyer réécrit sa personnalité.
export const SANS_DEUX_POINTS = 'N\'utilise jamais de deux-points.';

export const PERSONNALITE_DE_SECOURS = Object.freeze({
  prive: [
    'Tu es naturel, chaleureux, organisé et fiable.',
    'Tu tutoies les membres du foyer.',
    'Tu réponds en français conversationnel.',
    'Tu préfères les phrases complètes.',
    SANS_DEUX_POINTS,
    'Tu peux utiliser un humour léger.'
  ].join('\n'),
  groupe: ['Tu tutoies, tu écris en français, en une phrase courte.', SANS_DEUX_POINTS].join('\n')
});

// { prive, groupe } d'un fichier Markdown : les lignes sous « ## En privé » et « ## Dans le groupe ». Une section
// absente ou vide n'a pas de clé. Les commentaires HTML sont ignorés.
export function lireSections(fichier) {
  let texte;

  try {
    texte = readFileSync(fichier, 'utf8');
  } catch {
    return {};
  }

  const lignes = {};
  let section = null;

  for (const ligne of texte.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const titre = /^(#{1,6})\s+(.*)$/.exec(ligne.trim());

    if (titre) {
      section = SECTIONS[titre[2].trim().toLowerCase()] ?? null;
    } else if (section && ligne.trim()) {
      (lignes[section] ??= []).push(ligne.trim());
    }
  }

  return Object.fromEntries(Object.entries(lignes).map(([cle, liste]) => [cle, liste.join('\n').slice(0, TAILLE_MAX)]));
}

function avecLaRegle(texte) {
  return texte.includes('deux-points') ? texte : `${texte}\n${SANS_DEUX_POINTS}`;
}

// La section écrite par le foyer (« prive » ou « groupe »), ou chaîne vide.
export function personnaliteDuFoyer(section, env = process.env) {
  const texte = lireSections(env.HOUSEKEEPER_PERSONNALITE || '/app/config/personnalite.md')[section];

  return texte ? avecLaRegle(texte) : '';
}

// La personnalité à mettre dans le prompt : celle du foyer, sinon celle par défaut.
export function personnalite(section, env = process.env) {
  return personnaliteDuFoyer(section, env)
    || lireSections(join(env.HOUSEKEEPER_REGLES_DIR || '/app/regles', 'personnalite.md'))[section]
    || PERSONNALITE_DE_SECOURS[section];
}
