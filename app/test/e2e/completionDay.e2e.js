// Pilote e2e des déclarations « c'est fait » : rejoue des appels d'outils
// Gemini (declare_my_cleaning_task_done, attest_cleaning_task_done) sur une
// COPIE de base, à une heure donnée, avec le contexte que fixe le code
// (membre authentifié, conversation privée, clé de message).
// Utilisé par tests/e2e_production_week.py, dans un conteneur jetable
// (--network none). Aucun envoi. N'imprime que des noms, des codes de tâche
// et des résultats d'outil (jamais de numéro).
//
// node test/e2e/completionDay.e2e.js --db <fichier> --calls '<JSON>'
//   <JSON> = [{ "at": ISO, "member": nom, "tool": nom, "args": {…},
//              "key": clé de message, "group": false }, …]

import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const args = { db: null, calls: null };

  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === '--db') args.db = value;
    else if (name === '--calls') args.calls = JSON.parse(value);
    else throw new Error(`Argument inconnu : ${name}`);
  }

  if (!args.db || !Array.isArray(args.calls)) {
    throw new Error('--db et --calls obligatoires.');
  }

  return args;
}

// Horloge fixée par appel : new Date() et Date.now() renvoient l'heure
// simulée ; les dates explicites restent inchangées.
const RealDate = Date;
const clock = { value: RealDate.now() };

class SimulatedDate extends RealDate {
  constructor(...values) {
    if (values.length === 0) super(clock.value);
    else super(...values);
  }

  static now() {
    return clock.value;
  }
}

globalThis.Date = SimulatedDate;

const { executeHouseholdTool, initializeHouseholdTools } =
  await import('../../src/householdTools.js');

const args = parseArgs(process.argv.slice(2));
const db = new DatabaseSync(args.db);
db.exec('PRAGMA busy_timeout = 5000');
initializeHouseholdTools(db);

const jidOf = (name) => db.prepare(
  'SELECT whatsapp_id FROM members WHERE name = ? AND active = 1'
).get(name)?.whatsapp_id ?? null;

const report = [];

try {
  for (const call of args.calls) {
    clock.value = new RealDate(call.at).getTime();

    const context = {
      memberName: call.member,
      ownerJid: jidOf(call.member),
      messageKey: call.key,
      isGroup: Boolean(call.group),
      writeEnabled: true
    };

    const result = executeHouseholdTool(db, call.tool, call.args, context);
    report.push({ at: call.at, member: call.member, tool: call.tool, result });
  }
} finally {
  db.close();
}

console.log(JSON.stringify(report));
