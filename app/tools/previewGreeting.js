// Aperçu des messages tels qu'ils partiraient, salutation et mentions
// comprises, sur une COPIE de la base. Aucun envoi, aucune écriture, aucun
// numéro affiché (les mentions sont montrées par « @Prénom »).
//
//   node tools/previewGreeting.js <copie.sqlite> [--all]
//
// Par défaut, les messages encore en attente (planned) ; --all : tous.

import { DatabaseSync } from 'node:sqlite';

import { greetDelivery, loadGreetingMembers } from '../src/greeting.js';

const file = process.argv[2];

if (!file) {
  console.error('Indique le fichier de la copie de la base.');
  process.exit(1);
}

const all = process.argv.includes('--all');
const db = new DatabaseSync(file, { readOnly: true });
const members = loadGreetingMembers(db);
// Participants simulés : chaque membre sous son numéro.
const participants = members.map((member) => ({ id: member.whatsapp_id }));

for (const table of ['nm_delivery', 'ob_delivery']) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;

  const rows = db.prepare(`
    SELECT delivery_key, audience, member_id, delivery_day, status, body FROM ${table}
    ${all ? '' : "WHERE status = 'planned'"}
    ORDER BY delivery_day, delivery_key
  `).all();

  for (const row of rows) {
    const content = greetDelivery(db, row, participants);
    let text = content.text;

    for (const member of members) {
      text = text.replaceAll(`@${String(member.whatsapp_id).split('@')[0]}`, `@${member.name}`);
    }

    const audience = row.audience === 'group'
      ? `groupe, ${content.mentions?.length ?? 0} mention(s)`
      : `privé, ${members.find((m) => m.id === row.member_id)?.name ?? 'inconnu'}`;

    console.log(`=== ${row.delivery_day} (${row.status}) ${audience}`);
    console.log(text);
    console.log();
  }
}

db.close();
