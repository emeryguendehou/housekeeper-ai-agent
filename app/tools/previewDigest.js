// Aperçu du bilan du dimanche (P13), sur une COPIE de la base. Aucun envoi,
// aucune écriture, aucun numéro affiché.
//
//   node tools/previewDigest.js <copie.sqlite> [AAAA-MM-JJ d'un dimanche]

import { DatabaseSync } from 'node:sqlite';

import '../src/completionFlow.js';
import { loadSwitches } from '../src/obligations.js';
import {
  DIGEST_SWITCH,
  MONTHLY_SWITCH,
  digestBody,
  isSunday,
  loadDigestConfig
} from '../src/weeklyDigest.js';

const file = process.argv[2];
const config = loadDigestConfig();
const day = process.argv[3] || config?.firstSunday;

if (!file) {
  console.error('Indique le fichier de la copie de la base.');
  process.exit(1);
}

if (!day || !isSunday(day)) {
  console.error('Indique un dimanche (AAAA-MM-JJ).');
  process.exit(1);
}

const db = new DatabaseSync(file, { readOnly: true });
const switches = loadSwitches(db);
const etat = (name) => (switches[name] ? 'allumé' : 'éteint');

console.log(`Interrupteur digest.weekly   ${etat(DIGEST_SWITCH)}`);
console.log(`Interrupteur digest.monthly  ${etat(MONTHLY_SWITCH)}`);
console.log(`Configuration                ${config ? 'valide' : 'absente ou invalide'}`);
console.log(`Premier bilan                ${config?.firstSunday ?? '-'}`);
console.log(`\nMessage prévu pour le ${day} (salutation et mentions ajoutées à l'envoi)\n`);
console.log(digestBody(db, { day, monthly: true }) ?? '(rien à dire)');

db.close();
