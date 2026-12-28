// E04 T3 : transport des messages de la recherche d'un remplaçant. Vrai émetteur de production avec faux envoi,
// base d'essai en fichier, horloge fixée. Fonction éteinte : rien ne part ni ne change. Allumée : messages privés avec
// salutation, question du groupe avec mentions, plafond quotidien non entamé, message écarté si l'état a changé.
// Aucun réseau, aucun envoi réel, numéros fictifs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { avancerRemplacements } from '../src/remplacements.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV } from '../src/productionOutboxSender.js';
import { marquerFaitQuotidien } from '../src/tours/service.js';
import { basculeActive } from '../src/tours/lecture.js';
import { contexte } from './e03Helpers.js';
import { FICHIER_LECTURE } from './e03Helpers.js';
import { FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const { regles } = reglesDepot();
const RACINE = mkdtempSync(join(tmpdir(), 'hk-e04-rp-transport-'));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const JOUR = '2027-01-10';
const heure = (jour, hhmm) => new Date(`${jour}T${hhmm}:00+01:00`);
const AT = (jour, hhmm) => `${jour}T${hhmm}:00+01:00`;
const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

let dir;
let dbFile;
let compteur = 0;

function ouvrir(travail) {
  const db = new DatabaseSync(dbFile);

  try {
    return travail(db);
  } finally {
    db.close();
  }
}

const sql = (requete, ...params) => ouvrir((db) => (/^\s*select/i.test(requete)
  ? db.prepare(requete).all(...params).map((ligne) => ({ ...ligne }))
  : db.prepare(requete).run(...params)));

// Base de production d'essai : trois membres, bascule active, un tour d'aspirateur d'Alex le dimanche 10 janvier.
function creerBase({ remplacants = true } = {}) {
  compteur += 1;
  dbFile = join(dir, `essai-${compteur}.sqlite`);

  const db = new DatabaseSync(dbFile);

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(AGREEMENTS_SCHEMA);
  initializeHouseholdTools(db);
  initializeReactionDone(db);
  initializeDoneAnnounce(db);
  initializeDigest(db);
  db.exec(TABLE_AUDIT);
  appliquerSchema(db);

  for (const { nom } of chargerFonctions()) {
    if (nom === 'remplacants' && remplacants === null) continue;
    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')")
      .run(nom, nom === 'remplacants' ? (remplacants ? 1 : 0) : 1);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
  assert.equal(basculeActive(db, FICHIER_LECTURE), true);
  db.prepare("INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json) VALUES (1, 'essai', ?, ?, '{}')")
    .run(JSON.stringify(regles), '2027-01-01T10:00:00.000Z');
  db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
    VALUES ('q:aspirateur:2027-01-10:1', 'aspirateur', 'quotidien', ?, 1, 'prévu', 'moteur')`).run(JOUR);
  db.close();
}

// La demande d'Alex, posée par l'outil comme dans une conversation privée.
function demander() {
  return ouvrir((db) => executeHouseholdTool(db, 'ask_replacement', { task: 'aspirateur' }, {
    ...contexte('Alex', JOUR, { now: heure(JOUR, '10:30'), obligationsFile: OBLIGATIONS_FILE })
  }));
}

function creerEmetteur({ jour = JOUR, hhmm = '10:40', ecart = '0', participants = true } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu, options) => { envoyes.push({ jid, contenu, options }); },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: {
      HOUSEKEEPER_DELIVERY_MODE: 'live',
      HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
      HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
      HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
      [RECIPIENT_GAP_ENV]: ecart
    },
    clock: () => horloge.valeur,
    sleep: async () => {},
    obligationsFile: OBLIGATIONS_FILE,
    groupParticipants: participants ? async () => Object.values(JID).map((id) => ({ id })) : null,
    logger: { log: (...args) => lignes.push(args.join(' ')) }
  });

  return { emetteur, envoyes, lignes, horloge };
}

const statuts = () => Object.fromEntries(
  sql("SELECT delivery_key, status, status_reason FROM ob_delivery WHERE obligation = 'replacement' ORDER BY delivery_key")
    .map((ligne) => [ligne.delivery_key, ligne.status_reason ? `${ligne.status}:${ligne.status_reason}` : ligne.status])
);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-e04-rp-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('transport de la recherche d un remplaçant', () => {
  test('fonction éteinte ou sans ligne : rien ne part, aucune ligne ne change, aucun journal', async () => {
    for (const remplacants of [false, null]) {
      creerBase({ remplacants });
      // Une demande écrite à la main (la fonction éteinte n'en crée pas) : le transport doit la laisser telle quelle.
      sql(`INSERT INTO rp_demandes (foyer_id, cle, tour_id, tache, demandeur_id, origine, destinataires_json, etat, cree_le)
        VALUES (1, 'essai', 1, 'aspirateur', 1, 'membre', '[2,3]', 'ouvert', ?)`, AT(JOUR, '10:30'));
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref,
        body, created_by, status, created_at, updated_at)
        VALUES ('ob:replacement:request:1:m2', 'replacement', 'replacement_request', 'member', 2, ?, '10:30',
          'replacement|1|ouvert', 'Alex ne peut pas passer l''aspirateur aujourd''hui. Peux-tu le faire à sa place ?', 'agent', 'planned', 'x', 'x')`, JOUR);

      const avant = JSON.stringify(sql('SELECT * FROM ob_delivery'));
      const { emetteur, envoyes } = creerEmetteur();

      for (let i = 0; i < 3; i += 1) await emetteur.tick();

      assert.deepEqual(envoyes, []);
      assert.equal(JSON.stringify(sql('SELECT * FROM ob_delivery')), avant);
      assert.deepEqual(sql('SELECT * FROM ob_delivery_log'), []);
    }
  });

  test('allumée : chaque destinataire reçoit un seul message privé avec sa salutation, un second passage ne change rien', async () => {
    creerBase();
    assert.equal(demander().saved, true);

    const { emetteur, envoyes, lignes } = creerEmetteur();

    await emetteur.tick();

    assert.deepEqual(envoyes.map((e) => e.jid).sort(), [JID[2], JID[3]]);
    assert.ok(envoyes.every((e) => e.contenu.text.endsWith('Peux-tu le faire à sa place ? Réponds-moi oui ou non.')));
    assert.ok(envoyes.every((e) => !e.contenu.text.includes(':')));
    assert.match(envoyes.find((e) => e.jid === JID[2]).contenu.text, /^Bonjour Bruno\./);
    assert.deepEqual(statuts(), { 'ob:replacement:request:1:m2': 'sent', 'ob:replacement:request:1:m3': 'sent' });
    assert.ok(lignes.every((ligne) => !/\d{9,}|@s\.whatsapp|@g\.us/.test(ligne)), 'journal sans numéro');

    const avant = JSON.stringify(statuts());

    await creerEmetteur().emetteur.tick();
    assert.equal(JSON.stringify(statuts()), avant);
    assert.equal(envoyes.length, 2);
  });

  test('le plafond de trois messages par jour n est pas entamé par les messages de la recherche, ni ne les bloque', async () => {
    creerBase();

    for (let i = 0; i < 3; i += 1) {
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref,
        body, created_by, status, created_at, updated_at, sent_at)
        VALUES (?, 'shutters', 'calendar_reminder', 'member', 2, ?, '10:00', 'x', 'Texte.', 'scheduler', 'sent', 'x', 'x', ?)`,
      `ob:shutters:essai${i}`, JOUR, AT(JOUR, '10:10'));
    }

    demander();

    const { emetteur, envoyes } = creerEmetteur({ hhmm: '11:00' });

    await emetteur.tick();
    assert.deepEqual(envoyes.map((e) => e.jid).sort(), [JID[2], JID[3]]);
  });

  test('tour fait entre l écriture et l envoi : le message est écarté, jamais envoyé', async () => {
    creerBase();
    demander();
    ouvrir((db) => marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: JOUR, performer: 'Alex', declarant: 'Alex', cle: 'declare:essai', stamp: AT(JOUR, '10:35')
    }));

    const { emetteur, envoyes } = creerEmetteur();

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.deepEqual(statuts(), { 'ob:replacement:request:1:m2': 'skipped:state_changed', 'ob:replacement:request:1:m3': 'skipped:state_changed' });
  });

  test('question du groupe : un seul message, mentions des prénoms, salutation à tous, rien en privé', async () => {
    creerBase();
    demander();
    sql("UPDATE ob_delivery SET status = 'sent', sent_at = ?", AT(JOUR, '10:31'));
    ouvrir((db) => avancerRemplacements(db, { regles, maintenant: AT(JOUR, '11:32'), obligationsFile: OBLIGATIONS_FILE }));
    assert.equal(sql("SELECT etat FROM rp_demandes").at(0).etat, 'demandé au groupe');

    const { emetteur, envoyes } = creerEmetteur({ hhmm: '11:40' });

    await emetteur.tick();

    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].jid, GROUP);
    assert.match(envoyes[0].contenu.text, /^Bonjour à tous\./);
    assert.match(envoyes[0].contenu.text, /@/);
    assert.ok(!envoyes[0].contenu.text.includes(':'));
    assert.deepEqual(statuts()['ob:replacement:group:1:question'], 'sent');
  });

  test('la question du groupe est écartée si un oui est arrivé entre-temps', async () => {
    creerBase();
    demander();
    sql("UPDATE ob_delivery SET status = 'sent', sent_at = ?", AT(JOUR, '10:31'));
    ouvrir((db) => avancerRemplacements(db, { regles, maintenant: AT(JOUR, '11:32'), obligationsFile: OBLIGATIONS_FILE }));
    ouvrir((db) => executeHouseholdTool(db, 'answer_replacement_request', { answer: 'oui' }, {
      ...contexte('Chris', JOUR, { now: heure(JOUR, '11:35'), obligationsFile: OBLIGATIONS_FILE, isGroup: true, groupWriteAllowed: true })
    }));

    const { emetteur, envoyes } = creerEmetteur({ hhmm: '11:40' });

    await emetteur.tick();
    assert.ok(!envoyes.some((e) => e.jid === GROUP && /peut-il le faire/.test(e.contenu.text)));
    assert.equal(statuts()['ob:replacement:group:1:question'].startsWith('skipped'), true);
  });
});
