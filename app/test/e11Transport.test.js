// E11 story 11.3 : transport des questions de planning. Vrai émetteur de production avec faux envoi, base d'essai en
// fichier, horloge fixée. Demande le branchement de KIND_PLANNING dans obligationOutbox.js. Aucun réseau, numéros fictifs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV } from '../src/productionOutboxSender.js';
import { poserLesQuestions } from '../src/planningQuestions.js';
import { FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const { regles } = reglesDepot();
const RACINE = mkdtempSync(join(tmpdir(), 'hk-e11-transport-'));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const JOUR = '2027-01-05';
let compteur = 0;

function creerBase() {
  compteur += 1;

  const fichier = join(RACINE, `essai-${compteur}.sqlite`);
  const db = new DatabaseSync(fichier);

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(AGREEMENTS_SCHEMA);
  initializeHouseholdTools(db);
  initializeReactionDone(db);
  initializeDoneAnnounce(db);
  initializeDigest(db);
  db.exec(`CREATE TABLE IF NOT EXISTS hk_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
    before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`);
  appliquerSchema(db);

  for (const { nom } of chargerFonctions()) {
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, 1, 'essai', 'x')").run(nom);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2027-01-01T10:00:00.000Z');
  assert.equal(poserLesQuestions(db, { regles, stamp: `${JOUR}T18:30:00+01:00`, obligationsFile: OBLIGATIONS_FILE }).posees.length, 3);
  db.close();

  return fichier;
}

function requete(fichier, sql) {
  const db = new DatabaseSync(fichier);

  try {
    return /^\s*select/i.test(sql) ? db.prepare(sql).all().map((ligne) => ({ ...ligne })) : db.exec(sql);
  } finally {
    db.close();
  }
}

async function envoyer(dbFile) {
  const envoyes = [];
  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu) => { envoyes.push({ jid, contenu }); },
    isConnected: () => true,
    groupJid: '120363000000000000@g.us',
    dbFile,
    env: {
      HOUSEKEEPER_DELIVERY_MODE: 'live',
      HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
      HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
      HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
      [RECIPIENT_GAP_ENV]: '0'
    },
    clock: () => new Date(`${JOUR}T18:40:00+01:00`),
    sleep: async () => {},
    obligationsFile: OBLIGATIONS_FILE,
    groupParticipants: null,
    logger: { log: () => {} }
  });

  await emetteur.tick();
  await emetteur.tick();

  return envoyes;
}

const statuts = (fichier) => requete(fichier, "SELECT member_id AS m, status, status_reason AS r FROM ob_delivery WHERE kind = 'planning_question' ORDER BY member_id");

test('les questions partent une fois, en privé, avec la salutation', async () => {
  const fichier = creerBase();
  const envoyes = await envoyer(fichier);

  assert.deepEqual(envoyes.map((e) => e.jid).sort(), Object.values(JID), JSON.stringify(statuts(fichier)));
  console.log(envoyes[0].contenu.text);
  assert.ok(envoyes.every((e) => !e.contenu.text.includes(':')));
  assert.match(envoyes.find((e) => e.jid === JID[2]).contenu.text, /^Bonjour Bruno\.\nY a-t-il/);
});

test('fonction éteinte entre temps : rien ne part ; déjà répondu ou jour déjà noté : écartée', async () => {
  const eteinte = creerBase();

  requete(eteinte, "UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'planning_questions'");
  assert.deepEqual(await envoyer(eteinte), []);
  assert.deepEqual([...new Set(statuts(eteinte).map((s) => s.status))], ['planned']);

  const repondue = creerBase();

  requete(repondue, "UPDATE fo_planning_questions SET reponse = 'non' WHERE member_id = 2");
  assert.deepEqual((await envoyer(repondue)).map((e) => e.jid).sort(), [JID[1], JID[3]]);
  assert.deepEqual(statuts(repondue).find((s) => s.m === 2), { m: 2, status: 'skipped', r: 'already_answered' });
});
