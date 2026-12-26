// P12 : partie du journal d'audit que la base ne voit pas. L'agent relève les
// réglages d'environnement (interrupteurs de .env et de compose) et
// l'empreinte des fichiers de règles de config/, et note chaque changement
// dans hk_audit_log. La table et ses déclencheurs sont créés par
// engine/audit_log.py migrate ; absente, rien n'est fait.
//
// Jamais de clé, de numéro ni d'identifiant : liste blanche de noms, et pour
// les valeurs seulement des mots connus (true, false, off, live...) ou une
// heure ; tout le reste est noté « défini ».

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Les interrupteurs de fonction sont en base (sw_fonctions, journalisés par
// leurs déclencheurs) : les anciennes variables ne sont plus relevées, leur
// dernière valeur reste dans hk_audit_state.
export const AUDITED_ENV = Object.freeze([
  'HOUSEKEEPER_DELIVERY_MODE',
  'HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED',
  'HOUSEKEEPER_DELIVERY_GROUP_ENABLED',
  'HOUSEKEEPER_DELIVERY_RECIPIENT_GAP_MINUTES',
  'OBSERVATION_ENABLED',
  'OBSERVATION_STORE_MESSAGES',
  'FORWARDING_ENABLED',
  'WHATSAPP_TEST_SEND_ENABLED',
  'WHATSAPP_TEST_PRIVATE_ENABLED',
  'WHATSAPP_TEST_GROUP_ENABLED',
  'SCHEDULER_APPLY',
  'NOTIFY_PREPARE_AT'
]);

// Fichiers de règles. identities.local.json (numéros) n'est jamais lu.
export const AUDITED_FILES = Object.freeze([
  'agreements.json',
  'announce.json',
  'cleaning_handbook.json',
  'decisions.json',
  'digest.json',
  'fonctions.json',
  'gemini_key.json',
  'group_gate.json',
  'initiative.json',
  'members.json',
  'obligations.json',
  'obligations_seed.json',
  'reactions.json',
  'regles-foyer.yaml',
  'voice.json'
]);

export const CONFIG_DIRECTORY = '/app/config';

const SAFE_VALUE = /^(?:true|false|off|shadow|live|simulate|\d{1,3}|\d{2}:\d{2})$/;
const ABSENT = 'absent';

export function readRuntimeState(env = process.env, configDir = CONFIG_DIRECTORY) {
  const state = new Map();

  for (const name of AUDITED_ENV) {
    const raw = env[name];
    const value = raw === undefined || raw === ''
      ? ABSENT
      : SAFE_VALUE.test(String(raw).trim()) ? String(raw).trim() : 'défini';

    state.set(`env:${name}`, value);
  }

  for (const file of AUDITED_FILES) {
    let value = ABSENT;

    try {
      value = createHash('sha256')
        .update(readFileSync(join(configDir, file)))
        .digest('hex')
        .slice(0, 12);
    } catch {
      // Fichier absent ou illisible.
    }

    state.set(`config:${file}`, value);
  }

  return state;
}

function auditReady(db) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM sqlite_master
    WHERE type = 'table' AND name IN ('hk_audit_log', 'hk_audit_state')
  `).get().n === 2;
}

// Retourne le nombre de changements notés. Premier relevé : état de départ
// mémorisé sans ligne au journal.
export function recordRuntimeState(db, {
  env = process.env,
  configDir = CONFIG_DIRECTORY,
  now = new Date()
} = {}) {
  if (!auditReady(db)) return 0;

  const current = readRuntimeState(env, configDir);
  const nowIso = now.toISOString();

  db.exec('BEGIN IMMEDIATE');

  try {
    const known = new Map(
      db.prepare('SELECT name, value FROM hk_audit_state').all()
        .map((row) => [row.name, row.value])
    );
    const baseline = known.size === 0;
    const save = db.prepare(`
      INSERT INTO hk_audit_state (name, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        value = excluded.value, updated_at = excluded.updated_at
    `);
    const log = db.prepare(`
      INSERT INTO hk_audit_log
        (happened_at, domain, name, before_value, after_value, origin, ref, reason)
      VALUES (?, ?, ?, ?, ?, 'agent', NULL, NULL)
    `);
    let changes = 0;

    for (const [key, value] of current) {
      const before = known.get(key);

      if (before === value) continue;

      save.run(key, value, nowIso);

      if (baseline || (before === undefined && value === ABSENT)) continue;

      const [domain, name] = key.split(':');

      log.run(nowIso, domain, name, before ?? ABSENT, value);
      changes += 1;
    }

    db.exec('COMMIT');

    return changes;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
