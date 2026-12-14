// Pilote e2e du transport de production : un processus = une « journée ».
// Utilisé par tests/e2e_production_week.py, dans un conteneur jetable
// (--network none). Faux sendMessage : aucun envoi réel. N'imprime que
// des noms de membres, des clés et des compteurs (jamais de numéro).
//
// node test/e2e/productionDay.e2e.js --db <fichier> --at <ISO> [--at <ISO>…]
//      [--fail <nom de membre>] [--mode live|simulate]

import { DatabaseSync } from 'node:sqlite';

import { createProductionOutboxSender } from '../../src/productionOutboxSender.js';

const GROUP = '120363000000000000@g.us';

function parseArgs(argv) {
  const args = { at: [], fail: null, mode: 'live', db: null };

  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === '--db') args.db = value;
    else if (name === '--at') args.at.push(value);
    else if (name === '--fail') args.fail = value;
    else if (name === '--mode') args.mode = value;
    else throw new Error(`Argument inconnu : ${name}`);
  }

  if (!args.db || !args.at.length) throw new Error('--db et --at obligatoires.');

  return args;
}

const args = parseArgs(process.argv.slice(2));

const names = (() => {
  const db = new DatabaseSync(args.db);
  try {
    return new Map(db.prepare('SELECT whatsapp_id, name FROM members').all()
      .map((row) => [row.whatsapp_id, row.name]));
  } finally {
    db.close();
  }
})();

function keyOf(messageId) {
  const db = new DatabaseSync(args.db);
  try {
    return db.prepare('SELECT delivery_key FROM nm_delivery WHERE message_id = ?')
      .get(messageId)?.delivery_key ?? null;
  } finally {
    db.close();
  }
}

const clock = { value: null };
let sends = [];

const sender = createProductionOutboxSender({
  sendMessage: async (jid, content, options) => {
    const to = jid === GROUP ? 'groupe' : (names.get(jid) || 'inconnu');
    const key = keyOf(options.messageId);

    if (args.fail && to === args.fail) {
      sends.push({ to, key, result: 'exception' });
      const error = new Error('échec simulé');
      error.name = 'SimulatedSendError';
      throw error;
    }

    sends.push({
      to,
      key,
      result: 'accepted',
      colon: content.text.includes(':'),
      long_digits: /\d{5,}/.test(content.text)
    });
  },
  isConnected: () => true,
  groupJid: GROUP,
  dbFile: args.db,
  env: {
    HOUSEKEEPER_DELIVERY_MODE: args.mode,
    HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
    HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true'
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
