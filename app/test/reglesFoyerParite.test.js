// Fonction regles_source_unique : Node donne les mêmes heures d'envoi, le même plafond de rappels et les mêmes délais
// que Python, fonction éteinte puis allumée. Les cas et les valeurs attendues viennent de Python
// (tests/test_parite_regles_foyer.py, tests/fixtures/regles_foyer_parite.json). Base en mémoire.

import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REMINDER_CAP } from '../src/completionFlow.js';
import { heuresDuJour, inWindow, notBefore, plannedSendTimes } from '../src/productionOutboxSender.js';
import {
  brancherSourceUnique, delaisAnnonce, fenetreDuJour, joursDeRappel, plafondRappels
} from '../src/reglesFoyer.js';
import { baseE03 } from './e03Helpers.js';

const DOSSIER = process.env.HK_FIXTURES_DIR ?? join(import.meta.dirname, '../../tests/fixtures');
const PARITE = JSON.parse(readFileSync(join(DOSSIER, 'regles_foyer_parite.json'), 'utf8'));

function base({ allumee, regles }) {
  const db = baseE03({ fonctions: ['declarations', ...(allumee ? ['regles_source_unique'] : [])] });

  db.exec('DELETE FROM rg_snapshots');
  db.prepare('INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, fichiers_json, valide_le) VALUES (1, ?, ?, ?, ?)')
    .run('essai', JSON.stringify(regles), '{}', '2026-12-31T10:00:00+01:00');

  return db;
}

afterEach(() => brancherSourceUnique(null));

describe('parité Python et Node', () => {
  const { mardi, samedi } = PARITE;

  for (const cas of PARITE.cas) {
    test(cas.nom, () => {
      const { attendu } = cas;

      brancherSourceUnique(base(cas));

      assert.deepEqual(heuresDuJour(mardi), attendu.heures);
      assert.equal(plafondRappels(mardi, REMINDER_CAP), attendu.plafond);

      for (const [cle, avancement] of [['rappels', false], ['avancement', true]]) {
        const jours = joursDeRappel(avancement, mardi);

        assert.deepEqual(jours === null ? null : [...jours].sort((a, b) => a - b), attendu.jours_rappel[cle]);
      }

      const delais = delaisAnnonce(mardi);

      assert.deepEqual(
        delais === null ? null : { attente: delais.quietMinutes, attente_max: delais.maxWaitMinutes },
        attendu.delais
      );
      assert.deepEqual(
        [notBefore('cleaning_reminder', mardi), notBefore('cleaning_reminder', samedi), notBefore('introduction', mardi)],
        attendu.departs
      );
      assert.deepEqual(
        plannedSendTimes(Array(3).fill({ kind: 'cleaning_reminder', delivery_day: mardi }), 45).map((l) => l.inWindow),
        attendu.trop_tard
      );

      // La fenêtre de l'envoi et celle de l'agent proactif suivent les mêmes heures.
      const { debut, fin } = attendu.heures;

      assert.deepEqual(fenetreDuJour(mardi), { debut, fin });

      for (const heure of ['09:29', '09:30', '09:59', '10:00', '19:59', '20:00', '20:59', '21:00']) {
        assert.equal(inWindow(new Date(`${mardi}T${heure}:00+01:00`)), heure >= debut && heure < fin, heure);
      }
    });
  }
});
