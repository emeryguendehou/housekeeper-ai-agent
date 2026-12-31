// Interrupteurs par fonction (E01, AD-9) : lecture seule.
//
// La liste des fonctions et les anciens noms d'interrupteurs qu'elles
// remplacent sont dans config/fonctions.json, lue aussi par
// engine/fonctions.py (parité vérifiée par tests/fixtures/fonctions_cases.json).
// La position de chaque fonction est dans la table sw_fonctions, relue à chaque
// appel : l'arrêt est immédiat. Aucune variable d'environnement ne double un
// interrupteur.
//
// Le code existant continue de demander les anciens noms (interrupteurs). Un
// ancien nom cité par plusieurs fonctions vaut le « ou » de ces fonctions.
// Sans la table sw_fonctions, ob_switches est lue comme avant ; ce repli est
// retiré avec la story 1.3.
//
// Fermé en cas de doute : table présente et fonction sans ligne, ou liste
// illisible, tout est éteint.

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function fonctionsFile() {
  return process.env.HOUSEKEEPER_FONCTIONS_FILE || '/app/config/fonctions.json';
}

export function schemaFile() {
  return process.env.HOUSEKEEPER_SCHEMA_FILE ||
    fileURLToPath(new URL('../schema/e01.sql', import.meta.url));
}

// Fichiers de tables neuves appliqués après schema/e01.sql, dans cet ordre. Même liste que
// engine/fonctions_admin.py (SCHEMAS_SUITE).
export const SCHEMAS_SUITE = Object.freeze([
  'e04.sql', 'agent.sql', 'confidentialite.sql', 'briques.sql', 'verification.sql', 'e06.sql', 'e11.sql'
]);

// Tables neuves de E01 (sw_fonctions, wa_entree, wa_sortie), sans effet si
// elles existent déjà. Puis, s'ils sont à côté, les fichiers de SCHEMAS_SUITE : un fichier absent
// n'est pas une erreur (image ou dossier plus ancien).
export function appliquerSchema(db, file = schemaFile()) {
  db.exec(readFileSync(file, 'utf8'));

  if (basename(file) !== 'e01.sql') return;

  for (const nom of SCHEMAS_SUITE) {
    const suite = join(dirname(file), nom);

    if (existsSync(suite)) db.exec(readFileSync(suite, 'utf8'));
  }
}

// Liste validée : [{ nom, libelle, anciens, variables }].
export function chargerFonctions(file = fonctionsFile()) {
  const list = JSON.parse(readFileSync(file, 'utf8'))?.fonctions;
  const noms = new Set();

  if (!Array.isArray(list) || !list.length) {
    throw new Error('Liste des fonctions invalide.');
  }

  for (const entry of list) {
    if (
      typeof entry?.nom !== 'string' || typeof entry.libelle !== 'string' ||
      !Array.isArray(entry.anciens) ||
      !entry.anciens.every((name) => typeof name === 'string') ||
      noms.has(entry.nom)
    ) {
      throw new Error('Liste des fonctions invalide.');
    }

    noms.add(entry.nom);
  }

  return list;
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function tableFonctions(db) {
  return tablePresent(db, 'sw_fonctions');
}

// Positions écrites : { nom de fonction: allumée }.
export function positions(db) {
  return Object.fromEntries(
    db.prepare('SELECT nom, allumee FROM sw_fonctions').all()
      .map((row) => [row.nom, row.allumee === 1])
  );
}

function anciensInterrupteurs(db) {
  if (!tablePresent(db, 'ob_switches')) return {};

  return Object.fromEntries(
    db.prepare('SELECT name, enabled FROM ob_switches').all()
      .map((row) => [row.name, row.enabled === 1])
  );
}

// Anciens noms déduits des positions.
export function deduire(fonctions, on) {
  const switches = {};

  for (const entry of fonctions) {
    for (const name of entry.anciens) {
      switches[name] = switches[name] === true || on[entry.nom] === true;
    }
  }

  return switches;
}

// { ancien nom: allumé }.
export function interrupteurs(db) {
  if (!tableFonctions(db)) return anciensInterrupteurs(db);

  let fonctions;

  try {
    fonctions = chargerFonctions();
  } catch {
    return {};
  }

  return deduire(fonctions, positions(db));
}

// Position d'une fonction. Sans la table (repli), rien ne l'éteint ici : seuls
// ses anciens noms comptent.
export function estAllumee(db, nom) {
  try {
    if (!tableFonctions(db)) return true;

    return db.prepare('SELECT allumee FROM sw_fonctions WHERE nom = ?')
      .get(nom)?.allumee === 1;
  } catch {
    return false;
  }
}

// Fonction éteinte par son interrupteur. Sans la table (repli), false : les
// anciens noms décident.
export function fonctionEteinte(db, nom) {
  return !estAllumee(db, nom);
}

// Toutes les fonctions et leur position, pour l'état : [{ nom, libelle,
// allumee }]. Liste illisible : tableau vide.
export function etatFonctions(db) {
  let fonctions;

  try {
    fonctions = chargerFonctions();
  } catch {
    return [];
  }

  const present = tableFonctions(db);
  const on = present ? positions(db) : anciensInterrupteurs(db);

  return fonctions.map(({ nom, libelle, anciens }) => ({
    nom,
    libelle,
    allumee: present ? on[nom] === true : anciens.every((name) => on[name] === true)
  }));
}
