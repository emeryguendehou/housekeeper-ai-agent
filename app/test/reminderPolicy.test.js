// Parité de la politique des rappels : mêmes cas que
// tests/test_reminder_policy.py (tests/fixtures/reminder_policy_cases.json).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  decide,
  evaluateForMember,
  ownerJidForMember
} from '../src/reminderPolicy.js';

const here = dirname(fileURLToPath(import.meta.url));

const CASES_FILE =
  process.env.HK_POLICY_CASES ||
  join(here, '..', '..', 'tests', 'fixtures', 'reminder_policy_cases.json');

const document = JSON.parse(readFileSync(CASES_FILE, 'utf8'));

describe('politique des rappels : cas partagés Python/JS', () => {
  test('au moins 20 cas', () => {
    assert.ok(document.cases.length >= 20);
  });

  for (const item of document.cases) {
    test(item.name, () => {
      const kind = item.kind || 'reminder';

      if (item.expected.error) {
        assert.throws(() => decide(item.preferences, item.day, kind));
        return;
      }

      assert.deepEqual(
        decide(item.preferences, item.day, kind),
        { day: item.day, ...item.expected }
      );
    });
  }
});

describe('politique des rappels : membres', () => {
  const ALEX = '33600000001@s.whatsapp.net';
  const BRUNO = '33600000002@s.whatsapp.net';

  function database() {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE members (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        whatsapp_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO members VALUES
        (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1),
        (3, 'Chris', NULL, 1), (4, 'Ancien', NULL, 0);
      CREATE TABLE hk_reminder_preferences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_jid TEXT NOT NULL, mode TEXT NOT NULL,
        scope TEXT NOT NULL, start_date TEXT, end_date TEXT,
        weekday INTEGER, reason TEXT,
        source_message_key TEXT NOT NULL,
        created_at TEXT NOT NULL, revoked_at TEXT
      );
      INSERT INTO hk_reminder_preferences
        (owner_jid, mode, scope, start_date, end_date, weekday,
         reason, source_message_key, created_at)
      VALUES
        ('${ALEX}', 'mute', 'single_date', '2026-12-09', '2026-12-09', NULL, '', 'k1', 'x'),
        ('${BRUNO}', 'mute', 'weekly', NULL, NULL, 0, '', 'k2', 'x');
    `);
    return db;
  }

  test('numéro du membre et erreurs', () => {
    const db = database();
    assert.equal(ownerJidForMember(db, 'Bruno'), BRUNO);
    assert.throws(() => ownerJidForMember(db, 'Chris'), /non configuré/);
    assert.throws(() => ownerJidForMember(db, 'Ancien'), /inconnu/);
    assert.throws(() => ownerJidForMember(db, 'Zoé'), /inconnu/);
    assert.throws(() => ownerJidForMember(db, ''), /obligatoire/);
  });

  test('un mute ne touche que le membre concerné, jamais la répartition', () => {
    const db = database();
    const alex = evaluateForMember(db, 'Alex', '2026-12-09');
    assert.equal(alex.send_reminder, false);
    assert.equal(alex.member, 'Alex');
    assert.equal(evaluateForMember(db, 'Bruno', '2026-12-09').send_reminder, true);
    assert.equal(evaluateForMember(db, 'Bruno', '2026-12-14').send_reminder, false);
    assert.equal(
      evaluateForMember(db, 'Bruno', '2026-12-14', 'assignment').send_reminder,
      true
    );
  });
});
