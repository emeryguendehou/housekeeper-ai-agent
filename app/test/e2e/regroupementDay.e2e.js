// Pilote e2e du transport avec le regroupement (E02 story 2.6) : un processus = une « journée », avec le grand ménage
// ET les obligations. Utilisé par tests/e2e_regroupement.py et scripts/essai_regroupement.sh, dans un conteneur jetable
// (--network none). Faux sendMessage : aucun envoi réel. N'imprime jamais de numéro ; le texte des messages seulement
// avec --texte (essai sur une copie).
//
// node test/e2e/regroupementDay.e2e.js --db <fichier> --at <ISO> [--at <ISO>…] [--mode live|simulate] [--texte]
//
// Sortie : une ligne JSON, [{ at, summary, sends: [{ to, message, lignes, colon, long_digits, texte? }] }]
// « message » est un numéro d'ordre du message dans la journée (jamais l'identifiant), « lignes » le nombre de
// livraisons que ce message porte (plus d'une : message regroupé).

import { DatabaseSync } from 'node:sqlite';

import { createProductionOutboxSender } from '../../src/productionOutboxSender.js';

const GROUP = '120363000000000000@g.us';

function parseArgs(argv) {
  const args = { at: [], mode: 'live', db: null, texte: false };

  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];

    if (name === '--texte') args.texte = true;
    else if (name === '--db') args.db = argv[++i];
    else if (name === '--at') args.at.push(argv[++i]);
    else if (name === '--mode') args.mode = argv[++i];
    else throw new Error(`Argument inconnu : ${name}`);
  }

  if (!args.db || !args.at.length) throw new Error('--db et --at obligatoires.');

  return args;
}

const args = parseArgs(process.argv.slice(2));

const names = (() => {
  const db = new DatabaseSync(args.db);

  try {
    return new Map(db.prepare('SELECT whatsapp_id, name FROM members').all().map((row) => [row.whatsapp_id, row.name]));
  } finally {
    db.close();
  }
})();

function lignesDuMessage(messageId) {
  const db = new DatabaseSync(args.db);

  try {
    let n = 0;

    for (const table of ['nm_delivery', 'ob_delivery']) {
      n += db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE message_id = ?`).get(messageId).n;
    }

    return n;
  } finally {
    db.close();
  }
}

const clock = { value: null };
const ordre = new Map();
let sends = [];

const sender = createProductionOutboxSender({
  sendMessage: async (jid, content, options) => {
    if (!ordre.has(options.messageId)) ordre.set(options.messageId, ordre.size + 1);

    sends.push({
      to: jid === GROUP ? 'groupe' : (names.get(jid) || 'inconnu'),
      message: ordre.get(options.messageId),
      lignes: lignesDuMessage(options.messageId),
      colon: content.text.includes(':'),
      long_digits: /\d{5,}/.test(content.text),
      ...(args.texte ? { texte: content.text } : {})
    });
  },
  isConnected: () => true,
  groupJid: GROUP,
  dbFile: args.db,
  env: {
    HOUSEKEEPER_DELIVERY_MODE: args.mode,
    HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
    HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
    HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true'
  },
  clock: () => clock.value,
  sleep: async () => {},
  instanceId: 'e2e',
  logger: { log: () => {} }
});

const report = [];

for (const at of args.at) {
  clock.value = new Date(at);
  sends = [];

  const summary = await sender.tick();

  report.push({ at, summary, sends });
}

console.log(JSON.stringify(report));
