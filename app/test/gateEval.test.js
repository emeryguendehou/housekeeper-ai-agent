// Outil d'évaluation du filtre sur le journal (étape E5) : totaux seulement.
// Journal et étiquettes synthétiques, dossier temporaire, aucun réseau.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateJournal, decideRow } from '../tools/gateEval.js';
import { loadGateConfig } from '../src/groupGate.js';

const here = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = process.env.HK_CONFIG_DIR || '/app/config';
const CONFIG_FILE = join(CONFIG_DIR, 'group_gate.json');
const CONFIG = loadGateConfig(CONFIG_FILE);

const SECRET = 'TEXTE-SECRET-JAMAIS-AFFICHE';

// 10 messages : 6 retenus (4 T, 1 U, 1 N), 4 ignorés (dont 1 T manqué).
const MESSAGES = [
  { id: 'a1', text: 'j\'ai sorti la poubelle' },                     // T retenu
  { id: 'a2', text: 'le lave-vaisselle est propre' },                // T retenu
  { id: 'a3', text: 'qui passe l\'aspirateur ?' },                   // T retenu
  { id: 'a4', text: 'les volets sont ouverts' },                     // T retenu
  { id: 'a5', text: 'on verra pour le ménage dimanche' },            // U retenu
  { id: 'a6', text: 'le salon de coiffure ferme' },                  // N retenu
  { id: 'a7', text: 'c\'est fait pour la cuisine' },                 // T ignoré (pas de lexique)
  { id: 'a8', text: 'tu viens manger ?' },                           // N ignoré
  { id: 'a9', text: `regarde https://exemple.test/${SECRET} le ménage` }, // N ignoré (URL)
  { id: 'b1', text: null },                                          // sans texte
  { id: 'dup', text: 'la poubelle', duplicate_of: 'a1' }              // doublon ignoré
];
const LABELS = [
  ['a1', 'T'], ['a2', 'T'], ['a3', 'T'], ['a4', 'T'], ['a5', 'U'], ['a6', 'N'], ['a7', 'T'],
  ['a8', 'N'], ['a9', 'N'], ['a1', 'T'], ['zz', 'X']
].map(([id, label]) => ({ id, label }));

describe('gateEval', () => {
  test('décision d\'une ligne : G2, G3, G4 c1 seulement', () => {
    assert.equal(decideRow('la poubelle', CONFIG).reason, 'c1_lexicon');
    assert.equal(decideRow(null, CONFIG).reason, 'g2_not_text');
    assert.equal(decideRow('x'.repeat(501), CONFIG).reason, 'g3_too_long');
    assert.equal(decideRow('c\'est fait', CONFIG).reason, 'g4_no_match');
  });

  test('totaux : retenus, T, N, U, précision, borne de Wilson, rappel, seuils', () => {
    const result = evaluateJournal(MESSAGES, LABELS, CONFIG);

    assert.equal(result.messages, 10);
    assert.equal(result.doublons_ignorés, 1);
    assert.equal(result.retenus, 6);
    assert.deepEqual(result.retenus_par_étiquette, { T: 4, N: 1, U: 1, sans_étiquette: 0 });
    assert.deepEqual(result.étiquetés_au_total, { T: 5, N: 3, U: 1 });
    assert.equal(result.non_étiquetés, 1);
    assert.equal(result.précision, 5 / 6);
    assert.ok(result.précision_wilson_bas < result.précision);
    assert.ok(result.précision_wilson_bas > 0.4);
    assert.equal(result.rappel, 4 / 5);
    assert.deepEqual(result.ignorés_par_motif, { g2_not_text: 1, g3_url: 1, g4_no_match: 2 });
    assert.deepEqual(result.seuils, {
      précision_minimale: 0.9, rappel_minimal: 0.8, précision_atteinte: false, rappel_atteint: true
    });
  });

  test('journal vide : rien d\'évaluable, aucune division par zéro', () => {
    const result = evaluateJournal([], [], CONFIG);

    assert.equal(result.retenus, 0);
    assert.equal(result.précision, null);
    assert.equal(result.rappel, null);
    assert.equal(result.précision_wilson_bas, null);
    assert.equal(result.seuils.précision_atteinte, null);
  });

  test('sortie : totaux seulement, jamais un texte ni une référence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hk-gateeval-'));

    try {
      await writeFile(join(dir, 'messages.jsonl'),
        `${MESSAGES.map((m) => JSON.stringify({ ...m, author: 'AUTEURSECRET', msg_ref: 'REFSECRETE' })).join('\n')}\nligne cassée\n`);
      await writeFile(join(dir, 'labels.jsonl'), LABELS.map((l) => JSON.stringify(l)).join('\n'));

      const script = join(here, '..', 'tools', 'gateEval.js');
      const run = (...extra) => execFileSync(process.execPath,
        [script, dir, '--config', CONFIG_FILE, ...extra], { encoding: 'utf8' });

      const text = run();
      const json = JSON.parse(run('--json'));

      assert.match(text, /Retenus : 6 \(T 4, N 1, U 1/);
      assert.match(text, /Précision .* 83\.3 %/);
      assert.match(text, /Rappel .* 80\.0 %/);
      assert.equal(json.lignes_invalides, 1);
      assert.equal(json.retenus, 6);

      for (const output of [text, JSON.stringify(json)]) {
        assert.ok(!output.includes(SECRET));
        assert.ok(!output.includes('AUTEURSECRET'));
        assert.ok(!output.includes('REFSECRETE'));
        assert.ok(!output.includes('exemple.test'));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
