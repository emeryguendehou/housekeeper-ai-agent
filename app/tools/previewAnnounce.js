// Aperçu de l'annonce des tâches déclarées faites en privé (P16), sur une COPIE
// de la base. Aucun envoi, aucune écriture, aucun numéro affiché (les mentions
// sont montrées par « @Prénom »).
//
//   node tools/previewAnnounce.js <copie.sqlite>

import { DatabaseSync } from 'node:sqlite';

import '../src/completionFlow.js';
import { announceBody, announceContent, loadAnnounceConfig } from '../src/doneAnnounce.js';
import { loadGreetingMembers } from '../src/greeting.js';
import { loadSwitches } from '../src/obligations.js';
import { parisDay } from '../src/productionOutboxSender.js';
import { coverActive } from '../src/reactionSender.js';

const file = process.argv[2];

if (!file) {
  console.error('Indique le fichier de la copie de la base.');
  process.exit(1);
}

const db = new DatabaseSync(file, { readOnly: true });
const present = db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_done_announce'"
).get();
const hour = (iso) => (iso
  ? new Date(iso).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })
  : '-');

console.log(`Interrupteur announce.done  ${loadSwitches(db)['announce.done'] ? 'allumé' : 'éteint'}`);
console.log(`Configuration               ${loadAnnounceConfig() ? 'valide' : 'absente ou invalide'}`);

if (!present) {
  console.log('Tables absentes (agent pas encore reconstruit).');
  process.exit(0);
}

const pending = db.prepare(
  "SELECT * FROM hk_done_announce WHERE status = 'pending' ORDER BY id"
).all();

console.log(`Lignes en attente           ${pending.length}`);

for (const item of pending) {
  console.log(`  ${item.kind}  ${item.member}  ${item.task}  depuis ${hour(item.queued_at)}`);
}

const ready = pending.filter(
  (item) => item.kind === 'correction' || coverActive(db, item.cover)
);

if (ready.length) {
  const members = loadGreetingMembers(db);
  const participants = members.map((member) => ({ id: member.whatsapp_id }));
  let text = announceContent(
    db, announceBody(db, ready, parisDay(new Date())), participants
  ).text;

  for (const member of members) {
    text = text.replaceAll(`@${String(member.whatsapp_id).split('@')[0]}`, `@${member.name}`);
  }

  console.log('\nMessage qui partirait maintenant\n');
  console.log(text);
}

console.log('\nDerniers messages');

for (const batch of db.prepare(
  'SELECT status, reserved_at, sent_at, body FROM hk_done_announce_batch ORDER BY id DESC LIMIT 5'
).all()) {
  console.log(`=== ${batch.status}  ${hour(batch.sent_at ?? batch.reserved_at)}`);
  console.log(batch.body);
}

db.close();
