// Cahier de ménage cité mot pour mot (étape E2) : sujets générés depuis le
// cahier, citation construite par le code, règles de citation (note
// éditoriale, deux-points, coquilles conservées), garde de sortie.
// Le cahier est lu seulement, jamais modifié.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  DASH,
  MAX_QUOTE_CHARS,
  MESSAGE_LIMIT,
  TASK_NAMES,
  buildTopics,
  chunkMessage,
  cleanConsigne,
  fallbackText,
  loadHandbook,
  noColon,
  normalizeForGuard,
  quoteReproduced,
  quoteText,
  slug,
  topicList,
  topicResult
} from '../src/handbook.js';
import { HANDBOOK_PATH } from './obligationsHelpers.js';

const raw = readFileSync(HANDBOOK_PATH);
const data = loadHandbook(HANDBOOK_PATH);
const topics = buildTopics(data);

const NOTE = 'Ajout demandé oralement par Alex le 08/12/2026, à reporter dans le document.';

describe('sujets générés depuis le cahier', () => {
  test('liste fermée : gestes du quotidien et sections de chaque tâche', () => {
    const ids = [...topics.keys()];

    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes('gestes'));
    assert.deepEqual(ids.filter((id) => id.startsWith('gestes.')), [
      'gestes.cuisine_et_vaisselle',
      'gestes.tissus_communs_et_machine_a_laver',
      'gestes.espaces_communs',
      'gestes.salle_de_bain_et_toilettes'
    ]);

    for (const code of Object.keys(TASK_NAMES)) {
      assert.ok(ids.includes(`tache.${code}`), code);
      assert.equal(
        ids.filter((id) => id.startsWith(`tache.${code}.`)).length,
        data.tasks[code].sections.length, code
      );
    }

    // 1 tous les gestes + 4 groupes + 6 tâches + 49 sections (dont
    // « Textiles » de la salle de bain, 13/12).
    assert.equal(ids.length, 1 + 4 + 6 + 49);
    assert.ok(ids.includes('tache.bathroom.textiles'));
    assert.ok(topics.get('tache.bathroom').titre.includes('textiles'));
    assert.ok(ids.every((id) => /^[a-z0-9_.]+$/.test(id)), 'identifiants simples');
  });

  test('sections mensuelles : sujet tiré des produits, sans doublon', () => {
    const ids = [...topics.keys()];

    for (const subject of ['fenetre_et_volet']) {
      assert.ok(ids.includes(`tache.kitchen.${subject}`), subject);
    }
    for (const subject of [
      'portes_et_cadres', 'porte_donnant_sur_le_balcon_et_volet', 'balcon', 'plafonds'
    ]) {
      assert.ok(ids.includes(`tache.common.${subject}`), subject);
    }

    const monthly = topics.get('tache.common.balcon');
    assert.match(monthly.blocs[0].titre, /^Balcon \(une fois par mois\)$/);
  });

  test('topicList : un résumé par sujet, aucun deux-points', () => {
    const list = topicList(data);

    assert.equal(list.length, topics.size);
    assert.ok(list.every((t) => t.id && t.resume && !t.resume.includes(':')));
  });

  test('slug', () => {
    assert.equal(slug('Salle de bain et toilettes'), 'salle_de_bain_et_toilettes');
    assert.equal(slug('Fenêtre et volet'), 'fenetre_et_volet');
    assert.equal(slug('  Éponges !! '), 'eponges');
  });

  test('cahier mal formé ou illisible : refusé', () => {
    assert.throws(() => loadHandbook('/inexistant.json'), /illisible/);
    assert.throws(() => loadHandbook(new URL('./handbook.test.js', import.meta.url).pathname), /illisible/);
  });
});

describe('citation construite par le code', () => {
  test('aucun deux-points dans aucune citation', () => {
    for (const topic of topics.values()) {
      assert.ok(!quoteText(topic).includes(':'), topic.id);
    }
  });

  test('note éditoriale « brossé les dents » : jamais citée', () => {
    const result = topicResult(data, 'gestes.salle_de_bain_et_toilettes');
    const all = [...topics.values()].map(quoteText).join('\n');

    assert.ok(!all.includes('Ajout demandé'));
    assert.ok(!all.includes(NOTE));
    assert.ok(!all.includes('à reporter dans le document'));
    assert.ok(!all.includes('Alex le 08/12/2026'));

    const last = result.consignes_a_recopier.at(-1);
    assert.ok(last.startsWith('Après s’être brossé les dents'));
    assert.ok(last.endsWith('trop mouillé.'), last);
    // La consigne elle-même reste citée, sans la note.
    assert.ok(result.citation.includes('mettre le chiffon au linge sale s’il est trop sale ou trop mouillé.'));
  });

  test('coquille de la source conservée, apostrophes typographiques conservées', () => {
    const { citation } = topicResult(data, 'gestes.cuisine_et_vaisselle');

    assert.ok(citation.includes('Vider les poubelles lorsqu’elles sont Presque pleines et remettre un sac propre.'));
    assert.ok(!citation.includes('presque pleines'));
  });

  test('deux-points rendus par « — » (seule transformation)', () => {
    assert.equal(DASH, ' — ');
    assert.equal(noColon('a : b'), 'a — b');
    assert.equal(noColon('a: b'), 'a — b');
    assert.equal(cleanConsigne('Essuyer : dessus, dessous.'), 'Essuyer — dessus, dessous.');

    // Source : « Essuyer le boîtier principal : dessus, dessous accessible… ».
    const all = quoteText(topics.get('tache.vacuum_deep'));
    assert.ok(all.includes('Essuyer le boîtier principal — dessus, dessous accessible, façade, côtés et rebords.'));
    assert.ok(!all.includes('principal :'));

    // Titres de la source cités tels quels, même quand ils sont maladroits.
    assert.ok(topics.has('tache.vacuum_deep.pieces_a_faire_aspirateur'));
  });

  test('mot pour mot : chaque consigne du cahier est citée à l\'identique (sauf note et deux-points)', () => {
    for (const [group, items] of Object.entries(data.daily_gestures)) {
      const text = quoteText(topics.get(`gestes.${slug(group)}`));

      for (const item of items) {
        const expected = item.replace(/\s*\(Ajout demandé[^()]*\)\s*$/u, '').replace(/\s*:\s*/g, ' — ').trim();
        assert.ok(text.includes(expected), item);
        if (!item.includes(':') && !item.includes('Ajout demandé')) {
          assert.ok(text.includes(item), `à l'identique : ${item}`);
        }
      }
    }

    for (const [code, task] of Object.entries(data.tasks)) {
      const text = quoteText(topics.get(`tache.${code}`));

      for (const section of task.sections) {
        for (const item of section.items) {
          assert.ok(text.includes(item.replace(/\s*:\s*/g, ' — ')), item);
          if (!item.includes(':')) assert.ok(text.includes(item), item);
        }
      }
    }
  });

  test('une consigne par ligne, titre en tête', () => {
    const { citation } = topicResult(data, 'gestes.espaces_communs');
    const lines = citation.split('\n');

    assert.equal(lines[0], 'Gestes du quotidien — Espaces communs');
    assert.equal(lines.length, 1 + data.daily_gestures['Espaces communs'].length);
    assert.ok(lines.slice(1).every((line) => line.startsWith('- ')));
  });

  test('sujet entier (tous les gestes) : un bloc par groupe', () => {
    const { citation, consignes_a_recopier: items } = topicResult(data, 'gestes');
    const expectedCount = Object.values(data.daily_gestures).flat().length;

    assert.equal(items.length, expectedCount);
    assert.ok(citation.includes('Cuisine et vaisselle\n- '));
    assert.ok(citation.startsWith('Gestes du quotidien\n\n'));
  });

  test('sujet trop long (cuisine, salon) : sections proposées, pas de citation', () => {
    for (const code of ['kitchen', 'common']) {
      const result = topicResult(data, `tache.${code}`);

      assert.equal(result.trop_long, true, code);
      assert.equal(result.citation, undefined);
      assert.equal(result.sections.length, data.tasks[code].sections.length);
      assert.ok(result.sections.every((s) => s.sujet.startsWith(`tache.${code}.`) && s.titre));
      assert.ok(quoteText(topics.get(`tache.${code}`)).length > MAX_QUOTE_CHARS);
    }

    const short = topicResult(data, 'tache.bathroom');
    assert.equal(short.trop_long, undefined);
    assert.ok(short.citation.length <= MAX_QUOTE_CHARS);
  });

  test('chaque section tient dans un message', () => {
    for (const topic of topics.values()) {
      if (topic.id.split('.').length === 3) {
        assert.ok(quoteText(topic).length <= MAX_QUOTE_CHARS, topic.id);
      }
    }
  });

  test('produits fournis à part, hors citation', () => {
    const result = topicResult(data, 'tache.bathroom.baignoire_murs_et_robinetterie');

    assert.ok(result.produits_hors_citation[0].produits.includes('Superfinn Anticalcaire'));
    assert.ok(!result.citation.includes('Superfinn'));
    assert.match(result.instruction, /mot pour mot/);
    assert.match(result.instruction, /aucun deux-points/);
  });

  test('sujet inconnu : refusé', () => {
    assert.deepEqual(topicResult(data, 'tache.cuisine'), { error: 'Sujet inconnu.' });
    assert.deepEqual(topicResult(data, '../etc/passwd'), { error: 'Sujet inconnu.' });
  });

  test('lire le cahier ne le modifie pas', () => {
    for (const id of topics.keys()) topicResult(data, id);

    assert.equal(
      createHash('sha256').update(readFileSync(HANDBOOK_PATH)).digest('hex'),
      createHash('sha256').update(raw).digest('hex')
    );
  });
});

describe('garde de sortie', () => {
  const result = topicResult(data, 'gestes.salle_de_bain_et_toilettes');
  const items = result.consignes_a_recopier;

  test('citation reprise : acceptée (espaces, puces et phrases autour tolérés)', () => {
    assert.equal(quoteReproduced(result.citation, items), true);
    assert.equal(quoteReproduced(`Voilà !\n\n${result.citation}\n\nBon ménage.`, items), true);
    assert.equal(quoteReproduced(items.map((i) => `• ${i}`).join('\n\n'), items), true);
    assert.equal(quoteReproduced(result.citation.replace(/\n/g, '  \n '), items), true);
  });

  test('refusée si reformulée, résumée, incomplète ou corrigée', () => {
    assert.equal(quoteReproduced('Pense à laisser le lavabo propre et à remettre du papier.', items), false);
    assert.equal(quoteReproduced(items.slice(0, -1).join('\n'), items), false);
    const kitchen = topicResult(data, 'gestes.cuisine_et_vaisselle');
    assert.equal(quoteReproduced(kitchen.citation, kitchen.consignes_a_recopier), true);
    assert.equal(quoteReproduced(kitchen.citation.replace('Presque', 'presque'),
      kitchen.consignes_a_recopier), false, 'coquille corrigée');
    assert.equal(quoteReproduced(result.citation.replace(/’/g, '\''), items), false, 'apostrophes changées');
  });

  test('refusée si les deux-points sont restés dans une consigne', () => {
    const task = topicResult(data, 'tache.vacuum_deep');
    const withColon = task.citation.replace(
      'Essuyer le boîtier principal — dessus', 'Essuyer le boîtier principal : dessus');

    assert.notEqual(withColon, task.citation);
    assert.equal(quoteReproduced(task.citation, task.consignes_a_recopier), true);
    assert.equal(quoteReproduced(withColon, task.consignes_a_recopier), false);
  });

  test('texte de repli : citations construites, jointes, sans deux-points', () => {
    const quotes = [
      { sujet: 'a', texte: 'Titre A\n- un', consignes: ['un'] },
      { sujet: 'b', texte: 'Titre B\n- deux', consignes: ['deux'] }
    ];

    assert.equal(fallbackText(quotes), 'Titre A\n- un\n\nTitre B\n- deux');
  });

  test('découpe en messages de 3500 caractères au plus, sans rien perdre', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `- consigne numéro ${i} ${'x'.repeat(40)}`);
    const text = lines.join('\n');
    const pieces = chunkMessage(text);

    assert.ok(pieces.length > 1);
    assert.ok(pieces.every((p) => p.length <= MESSAGE_LIMIT));
    assert.equal(pieces.join('\n'), text);
    assert.deepEqual(chunkMessage('court'), ['court']);
    assert.deepEqual(chunkMessage('x'.repeat(8000)).map((p) => p.length), [3500, 3500, 1000]);
    assert.equal(normalizeForGuard('  a \n\n b\t'), 'a b');
  });
});
