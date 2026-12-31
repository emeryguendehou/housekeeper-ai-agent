// E05 story 5.3 : la personnalité en Markdown. Avec le texte par défaut, les prompts ne changent pas.

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { systemPrompt } from '../src/agentRuntime.js';
import {
  PERSONNALITE_DE_SECOURS, SANS_DEUX_POINTS, lireSections, personnalite, personnaliteDuFoyer
} from '../src/personnalite.js';

const PRIVE = `PERSONNALITÉ
Tu es naturel, chaleureux, organisé et fiable.
Tu tutoies les membres du foyer.
Tu réponds en français conversationnel.
Tu préfères les phrases complètes.
N'utilise jamais de deux-points.
Tu peux utiliser un humour léger.

COMPRÉHENSION`;
const GROUPE = `PERSONNALITÉ
Tu tutoies, tu écris en français, en une phrase courte.
N'utilise jamais de deux-points.

RÈGLE DU GROUPE`;

let dossier;
let avant;

const fichier = () => join(dossier, 'personnalite.md');

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'hk-perso-'));
  avant = process.env.HOUSEKEEPER_PERSONNALITE;
  process.env.HOUSEKEEPER_PERSONNALITE = fichier();
});

afterEach(() => {
  if (avant === undefined) delete process.env.HOUSEKEEPER_PERSONNALITE;
  else process.env.HOUSEKEEPER_PERSONNALITE = avant;
  rmSync(dossier, { recursive: true, force: true });
});

function prompts() {
  return { prive: systemPrompt(true), groupe: systemPrompt(true, null, { group: true }) };
}

describe('personnalité en Markdown', () => {
  test('sans fichier du foyer, les prompts sont ceux d avant', () => {
    const { prive, groupe } = prompts();

    assert.ok(prive.includes(PRIVE));
    assert.ok(groupe.includes(GROUPE));
    assert.equal(personnaliteDuFoyer('prive'), '');
  });

  test('le texte par défaut du dépôt est celui de secours', () => {
    for (const section of ['prive', 'groupe']) {
      assert.equal(personnalite(section), PERSONNALITE_DE_SECOURS[section]);
      assert.equal(personnalite(section, { HOUSEKEEPER_REGLES_DIR: '/nexiste-pas' }), PERSONNALITE_DE_SECOURS[section]);
    }
  });

  test('fichier vide ou sans section connue, le texte par défaut', () => {
    const reference = prompts();

    for (const contenu of ['', '## En privé\n\n## Autre\nPhrase ignorée.\n', '<!-- ## En privé\nrien -->']) {
      writeFileSync(fichier(), contenu);
      assert.deepEqual(prompts(), reference, JSON.stringify(contenu));
    }
  });

  test('la section écrite par le foyer remplace le défaut, une seule section à la fois', () => {
    const reference = prompts();

    writeFileSync(fichier(), '# Chez nous\n\n## En privé\n\nTu vas droit au but.\n');

    assert.equal(personnalite('prive'), `Tu vas droit au but.\n${SANS_DEUX_POINTS}`);
    assert.ok(systemPrompt(true).includes(`PERSONNALITÉ\nTu vas droit au but.\n${SANS_DEUX_POINTS}\n\nCOMPRÉHENSION`));
    assert.equal(prompts().groupe, reference.groupe);

    rmSync(fichier());
    assert.deepEqual(prompts(), reference);
  });

  test('un texte avec un signe spécial de remplacement reste tel quel, la longueur est bornée', () => {
    writeFileSync(fichier(), `## Dans le groupe\nPrix $& et $1.\n${'x'.repeat(5000)}\n`);

    assert.ok(systemPrompt(true, null, { group: true }).includes('Prix $& et $1.'));
    assert.ok(lireSections(fichier()).groupe.length <= 1200);
  });
});
