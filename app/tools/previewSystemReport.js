// Aperçu du tableau de santé et de la page d'état (P14, P15), sur une COPIE de
// la base. Aucun envoi, aucune écriture, aucun numéro affiché.
//
//   node tools/previewSystemReport.js <copie.sqlite> [sante|etat] [jours]

import { DatabaseSync } from 'node:sqlite';

import '../src/completionFlow.js';
import { loadSwitches } from '../src/obligations.js';
import { REPORT_SWITCH, healthReport, statusReport } from '../src/systemReport.js';

const [file, view, days] = process.argv.slice(2);

if (!file) {
  console.error('Indique le fichier de la copie de la base.');
  process.exit(1);
}

const db = new DatabaseSync(file, { readOnly: true });

console.log(
  `Interrupteur health.report  ${loadSwitches(db)[REPORT_SWITCH] ? 'allumé' : 'éteint'}`
);

if (view !== 'etat') {
  console.log('\n=== Santé');
  console.log(healthReport(db, { days: days ? Number(days) : 7 }));
}

if (view !== 'sante') {
  console.log('\n=== État (les réglages affichés sont ceux de ce conteneur d\'aperçu)');
  console.log(statusReport(db));
}

db.close();
