// E12 story 12.2 : preuve que l'image de l'agent lit une base et une session restaurées.
//
// Lancé par « hk_sauvegarde.py restaurer --avec-image » dans un conteneur jetable SANS réseau, sur le
// dossier data restauré. Aucune connexion WhatsApp n'est ouverte, rien n'est écrit, et la sortie ne
// contient que des comptes, des oui ou non et une empreinte : aucun nom, numéro, identifiant ni texte.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { useMultiFileAuthState } from '@whiskeysockets/baileys';

const data = process.argv[2];
const db = new DatabaseSync(`${data}/housekeeper.sqlite`, { readOnly: true });

const integrite = db.prepare('PRAGMA integrity_check').get().integrity_check;
const membres = db.prepare('SELECT COUNT(*) AS n FROM members').get().n;
const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;

const tours = {};
let empreinteTours = null;
if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tr_tours'").get()) {
  for (const { etat, n } of db.prepare('SELECT etat, COUNT(*) AS n FROM tr_tours GROUP BY etat ORDER BY etat').all()) {
    tours[etat] = n;
  }
  const lignes = db.prepare('SELECT cle, titulaire_id, auteur_id, etat, jour FROM tr_tours ORDER BY cle').all();
  empreinteTours = createHash('sha256').update(JSON.stringify(lignes)).digest('hex').slice(0, 16);
}
db.close();

const { state } = await useMultiFileAuthState(`${data}/whatsapp-session`);

console.log(JSON.stringify({
  integrite,
  tables,
  membres,
  tours,
  empreinte_tours: empreinteTours,
  session_appairee: Boolean(state.creds?.me?.id)
}));
process.exit(integrite === 'ok' ? 0 : 1);
