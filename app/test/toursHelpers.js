// Aides des tests des tours (E01 story 1.2). Chemins : dans le conteneur de test, les
// règles sont montées en /app/regles et le fichier du foyer en /app/config ; sur
// l'hôte, ils sont à la racine du dépôt.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { appliquerSchema, schemaFile } from '../src/fonctions.js';
import { toursImportes } from '../src/tours/donnees.js';
import { lireRegles } from '../src/tours/regles.js';

const here = dirname(fileURLToPath(import.meta.url));

export const REGLES_DIR = process.env.HOUSEKEEPER_REGLES_DIR || join(here, '..', '..', 'regles');
export const BASE = join(REGLES_DIR, 'base.yaml');
export const SCHEMA = join(REGLES_DIR, 'schema', 'regles-v1.schema.json');
export const FOYER = process.env.HOUSEKEEPER_REGLES_FOYER || (
  existsSync(join(here, '..', 'config', 'regles-foyer.yaml'))
    ? join(here, '..', 'config', 'regles-foyer.yaml')
    : join(here, '..', '..', 'config', 'regles-foyer.yaml')
);
export const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
export const SRC_TOURS = join(here, '..', 'src', 'tours');
export const PRENOMS = ['Alex', 'Bruno', 'Chris'];
export const MEMBRES = ['M1', 'M2', 'M3'];

export function dossierTemporaire() {
  return mkdtempSync(join(tmpdir(), 'hk-tours-'));
}

export function ecrireTemporaire(texte, nom = 'regles-foyer.yaml') {
  const fichier = join(dossierTemporaire(), nom);

  writeFileSync(fichier, texte);

  return fichier;
}

export function lire(foyerTexte, options = {}) {
  return lireRegles({
    baseFile: options.baseFile ?? BASE,
    foyerFile: foyerTexte === null ? '/introuvable/regles-foyer.yaml' : ecrireTemporaire(foyerTexte),
    schemaFile: SCHEMA,
    prenoms: options.prenoms ?? PRENOMS
  });
}

export function reglesDepot() {
  const lecture = lireRegles({ baseFile: BASE, foyerFile: FOYER, schemaFile: SCHEMA, prenoms: PRENOMS });

  if (!lecture.ok) throw new Error(`Règles du dépôt invalides ${JSON.stringify(lecture.erreurs)}`);

  return lecture;
}

export function lireJson(nom) {
  return JSON.parse(readFileSync(join(FIXTURES, nom), 'utf8'));
}

// Cycles posés de la fixture de parité, au format de l'import (scripts/ancien_plan.py).
export function ancienDeParite(etats = {}) {
  const parite = lireJson('regles_parite.json');

  return {
    parite,
    ancien: {
      membres: parite.membres,
      cycles: parite.cycles_poses.map((cycle) => ({
        dimanche: cycle.dimanche,
        echeance: cycle.echeance,
        taches: Object.fromEntries(Object.entries(cycle.repartition).map(([tache, titulaire]) => [
          tache, { titulaire, etat: etats[`${cycle.dimanche}:${tache}`]?.etat ?? 'prévu', auteur: etats[`${cycle.dimanche}:${tache}`]?.auteur ?? null }
        ]))
      })),
      evenements: []
    }
  };
}

export function toursDeParite(etats) {
  return toursImportes(ancienDeParite(etats).ancien);
}

// Base de test : membres, journal d'audit, tables neuves.
export function baseDeTest(chemin = ':memory:', membres = MEMBRES) {
  const db = new DatabaseSync(chemin);

  db.exec(`
    CREATE TABLE IF NOT EXISTS members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, whatsapp_id TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE IF NOT EXISTS hk_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('switch','setting','rule','env','config','admin')),
      name TEXT NOT NULL, before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT
    );
  `);

  if (db.prepare('SELECT COUNT(*) AS n FROM members').get().n === 0) {
    membres.forEach((nom, rang) => {
      db.prepare('INSERT INTO members (id, name, whatsapp_id) VALUES (?, ?, ?)').run(rang + 1, nom, `3360000000${rang}@s.whatsapp.net`);
    });
  }

  appliquerSchema(db, schemaFile());

  return db;
}
