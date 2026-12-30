// Agent proactif : demandes et pause (noyau/demandes.js, schema/agent.sql, fonction « demandes »).
//
// Ce fichier prouve :
//  A  le schéma neuf s'applique deux fois sans effet ;
//  B  la pause écarte tous les messages privés spontanés de la personne et d'elle seule, jamais marqués envoyés ;
//     accords, remplacements et présentation passent ; la préférence de rappels reste respectée ;
//  C  fonction éteinte : mêmes envois et mêmes statuts, même avec une pause écrite en base ;
//  D  un rappel demandé part une seule fois, même après redémarrage, et n'est jamais renvoyé ;
//  E  le message au groupe (faits de tâches seulement) et les refus des cas conflictuels, sans écriture ;
//  F  le moteur des tours face à un rappel retenu : personne n'est tenu pour prévenu.
// Aucun réseau, numéros fictifs, aucune vraie base.

import { test, describe, beforeEach, afterEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { appliquerSchema, chargerFonctions, schemaFile } from '../src/fonctions.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV, taskFingerprint } from '../src/productionOutboxSender.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import {
  cadenceReminder, latestBaseline, loadBaselines, loadEvents, loadObligationConfig, loadSentNudges, loadVoidIds
} from '../src/obligations.js';
import { entretenir } from '../src/tours/entretien.js';
import { basculeActive, toursDuMoteur } from '../src/tours/lecture.js';
import { rappelPartiPour, rappelPartiPourTour } from '../src/tours/service.js';
import {
  DEMANDE_TOOL_NAMES, cloreDemande, demandeTool, demandeToolDeclarations, demandesAllumees, listerDemandes,
  mettreEnPause, pauseDe, programmerRappel, publierAuGroupe, retenuParPause
} from '../src/noyau/demandes.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';
import { reglesDepot } from './toursHelpers.js';
import { FICHIER_LECTURE } from './e03Helpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const OBLIGATION_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8'));
const REMINDER_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_reminder_cases.json'), 'utf8'));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const CYCLE = '2026-12-13';
const CIBLE = { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' };
// Mercredi 16/12 : Chris ouvre les volets le jeudi 17, rappel du grand ménage en semaine à 18 h.
const MERCREDI = '2026-12-16';
const instant = (jour, hhmm = '18:00') => new Date(`${jour}T${hhmm}:00+01:00`);

const RACINE = mkdtempSync(join(tmpdir(), 'hk-socle-'));
const enregistre = {};
let dbFile;
let compteur = 0;

// La fonction « demandes » s'ajoute à la liste du dépôt tant que config/fonctions.json ne la porte pas.
const LISTE = join(RACINE, 'fonctions.json');

before(() => {
  for (const nom of ['HOUSEKEEPER_FONCTIONS_FILE', 'HOUSEKEEPER_AGREEMENTS_FILE', 'HOUSEKEEPER_INITIATIVE_FILE']) {
    enregistre[nom] = process.env[nom];
  }

  const fonctions = chargerFonctions().filter((f) => f.nom !== 'demandes');

  fonctions.push({ nom: 'demandes', libelle: 'pause et demandes des membres', anciens: ['requests.demandes'], variables: {} });
  writeFileSync(LISTE, JSON.stringify({ fonctions }));
  process.env.HOUSEKEEPER_FONCTIONS_FILE = LISTE;
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
  process.env.HOUSEKEEPER_INITIATIVE_FILE = join(CONFIG_DIR, 'initiative.json');
});

after(() => {
  for (const [nom, valeur] of Object.entries(enregistre)) {
    if (valeur === undefined) delete process.env[nom];
    else process.env[nom] = valeur;
  }

  rmSync(RACINE, { recursive: true, force: true });
});

function avecBase(travail) {
  const db = new DatabaseSync(dbFile);

  try {
    return travail(db);
  } finally {
    db.close();
  }
}

const sql = (requete, ...params) => avecBase((db) => (/^\s*select/i.test(requete)
  ? db.prepare(requete).all(...params).map((ligne) => ({ ...ligne }))
  : db.prepare(requete).run(...params)));

// Une base modèle par réglage, recopiée ensuite : la construire prend plusieurs secondes.
const modeles = new Map();

function creerBase(options = {}) {
  const reglage = JSON.stringify(options);

  compteur += 1;
  dbFile = join(RACINE, `essai-${compteur}.sqlite`);

  if (!modeles.has(reglage)) {
    const modele = join(RACINE, `modele-${modeles.size}.sqlite`);

    construireBase(modele, options);
    modeles.set(reglage, modele);
  }

  copyFileSync(modeles.get(reglage), dbFile);
}

function construireBase(fichier, { demandes = true, silence = null, sansPresentation = [], regroupement = false }) {
  const db = new DatabaseSync(fichier);

  db.exec('PRAGMA synchronous = OFF');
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
    const allumee = nom === 'demandes' ? demandes
      : nom === 'regroupement' ? regroupement
        : nom !== 'aspirateur_jour_meme' && (nom !== 'silence_fetes' || silence !== null);

    db.prepare("INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')")
      .run(nom, allumee ? 1 : 0);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, ?, 'x')`).run(id, sansPresentation.includes(nom) ? null : '2026-12-08T21:00:00+01:00');
  }

  for (const [code, nom] of Object.entries(CIBLE)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', 'pending', 1, 'x', 'x')`).run(`cleaning:${CYCLE}:${code}`, code, nom);
  }

  if (silence) {
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
      VALUES (1, 'e0', ?, '2026-12-10T10:00:00.000Z', '{}')`).run(JSON.stringify({
      messages: { silence: { id: 'messages.silence', valeur: silence, depuis: '2026-12-01', pourquoi: 'Fête' } }
    }));
  }

  db.close();
}

function planifierNm(cle, kind, jour, { membre = null, body = 'Texte du grand ménage.' } = {}) {
  const ids = kind === 'introduction' ? [] : Object.entries(CIBLE)
    .filter(([, nom]) => membre === null || nom === membre).map(([code]) => `cleaning:${CYCLE}:${code}`).sort();
  const taches = ids.map((id) => sql('SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint,
         body, preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'planned', 'x', 'x')`,
  cle, kind, membre ? 'member' : 'group', membre ? MEMBRE[membre] : null, CYCLE, jour, JSON.stringify(ids),
  taskFingerprint(taches), body, kind === 'cleaning_reminder' ? 1 : 0);
}

function planifierOb({ cle, obligation, kind, membre = null, jour, stateRef, body = 'Le texte du message.', priority = 0 }) {
  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
         preference_scope, priority, created_by, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '10:00', ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
  cle, obligation, kind, membre ? 'member' : 'group', membre ? MEMBRE[membre] : null, jour, stateRef, body, obligation, priority);
}

// Volets (veille et planning) de la fixture, tels que le préparateur les écrit.
function planterVolets(jour) {
  const cas = OBLIGATION_CASES.cases.find((c) => c.delivery_day === jour && c.overrides.length === 0);

  assert.ok(cas, `jour absent de la fixture ${jour}`);

  for (const e of cas.deliveries) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, created_at, updated_at)
         VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
    e.delivery_key, e.kind, e.audience, e.member ? MEMBRE[e.member] : null, jour, e.not_before, e.state_ref, e.body);
  }

  return cas.deliveries;
}

// Textiles et écart au lave-vaisselle, pour un membre donné le jour donné.
function planterRetard(jour) {
  const trois = REMINDER_CASES.retard.find((s) => s.name.startsWith('trois tours d\'Alex'));

  for (const e of trois.events) {
    sql(`INSERT OR IGNORE INTO ob_events (id, event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
         VALUES (?, ?, ?, 'done', ?, ?, ?, 'private', ?, ?)`,
    e.id, `done:${e.obligation}:fx${e.id}`, e.obligation, e.day, e.performed_by, e.declared_by ?? e.performed_by, `fx${e.id}`,
    `${e.day}T09:00:00+01:00`);
  }

  const bruno = trois.candidates.find((c) => c.member === 'Bruno');

  planifierOb({
    cle: `ob:dishwasher:retard:${jour}:m2`, obligation: 'dishwasher', kind: 'retard_alert', membre: 'Bruno', jour,
    stateRef: bruno.state_ref, body: 'Écart de Bruno au lave-vaisselle.', priority: 2
  });
}

function emetteur({ jour, hhmm = '18:00', echec = null, instanceId = `i-${Math.random()}` } = {}) {
  const envoyes = [];
  const horloge = { valeur: instant(jour, hhmm) };
  const sender = createProductionOutboxSender({
    sendMessage: async (jid, contenu) => {
      if (echec && echec(jid, contenu)) throw new Error('échec simulé');
      envoyes.push({ jid, texte: contenu.text });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: {
      HOUSEKEEPER_DELIVERY_MODE: 'live',
      HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
      HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
      HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
      [RECIPIENT_GAP_ENV]: '0'
    },
    clock: () => horloge.valeur,
    sleep: async () => {},
    instanceId,
    obligationsFile: OBLIGATIONS_FILE,
    announceFile: join(RACINE, 'announce.json'),
    digestConfigFile: join(CONFIG_DIR, 'digest.json'),
    groupParticipants: async () => Object.values(JID).map((id) => ({ id })),
    logger: { log: () => {} }
  });

  return { sender, envoyes, horloge };
}

async function passer(options) {
  const e = emetteur(options);

  await e.sender.tick();

  return e.envoyes;
}

const statuts = (table) => Object.fromEntries(
  sql(`SELECT delivery_key, status, status_reason FROM ${table} ORDER BY delivery_key`)
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);

// Écritures telles que householdTools.executeWrite les enveloppe.
function ecrire(db, name, args, context, operation) {
  db.exec('BEGIN IMMEDIATE');

  try {
    const resultat = operation();

    db.exec('COMMIT');

    return resultat;
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

const outil = (nom, args, { membre = 'Chris', jour = MERCREDI, hhmm = '09:00', message = 'm1', groupe = false } = {}) => (
  avecBase((db) => demandeTool(db, nom, args,
    { memberId: MEMBRE[membre], memberName: membre, isGroup: groupe, messageKey: message, now: instant(jour, hhmm) },
    { executeWrite: ecrire, toolNow: (c) => c.now }))
);

const pauser = (membre, jusqua, { jour = MERCREDI, cle = `p-${membre}-${jusqua}` } = {}) => avecBase((db) => (
  mettreEnPause(db, { memberId: MEMBRE[membre], jusqua, cle, now: instant(jour, '09:00') })
));

const rappeler = (membre, le, texte, extra = {}) => avecBase((db) => programmerRappel(db, {
  memberId: MEMBRE[membre], le, texte, cle: `r-${membre}-${le}-${texte}`, now: instant(MERCREDI, '09:00'), ...extra
}));

beforeEach(() => creerBase());
afterEach(() => { rmSync(dbFile, { force: true }); });

describe('A : schéma et fonction', () => {
  test('appliquer le schéma deux fois ne change rien, les quatre tables existent', () => {
    avecBase((db) => {
      const tables = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'ag\\_%' ESCAPE '\\' ORDER BY name").all()
        .map((l) => ({ ...l }));
      const avant = tables();

      appliquerSchema(db, schemaFile());
      assert.deepEqual(tables(), avant);
      assert.deepEqual(avant.filter((l) => l.sql.startsWith('CREATE TABLE')).map((l) => l.name),
        ['ag_decisions', 'ag_demandes', 'ag_pilotage', 'ag_reveils']);
    });
  });

  test('éteinte, sans ligne ou sans table sw_fonctions : fermée', () => {
    avecBase((db) => {
      assert.equal(demandesAllumees(db), true);
      db.prepare("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'demandes'").run();
      assert.equal(demandesAllumees(db), false);
      db.prepare("DELETE FROM sw_fonctions WHERE nom = 'demandes'").run();
      assert.equal(demandesAllumees(db), false);
      db.exec('DROP TABLE sw_fonctions');
      assert.equal(demandesAllumees(db), false);
    });
  });
});

describe('B : la pause', () => {
  function monterMercredi() {
    planifierNm('prod:announce', 'cleaning_announcement', MERCREDI);
    planifierNm('prod:remind:m3', 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: 'Rappel de Chris.' });
    planifierNm('prod:assign:m3', 'cleaning_assignment', MERCREDI, { membre: 'Chris', body: 'Répartition de Chris.' });
    planifierNm('prod:remind:m2', 'cleaning_reminder', MERCREDI, { membre: 'Bruno', body: 'Rappel de Bruno.' });
    planterVolets(MERCREDI);
    planterRetard(MERCREDI);
  }

  test('écarte tous les messages privés spontanés de la personne et d\'elle seule', async () => {
    creerBase();
    monterMercredi();

    const temoin = await passer({ jour: MERCREDI });
    const prives = (envoyes, id) => envoyes.filter((m) => m.jid === JID[id]).length;

    assert.ok(prives(temoin, 3) >= 3, 'témoin : Chris reçoit répartition, rappel et veille des volets');

    creerBase();
    monterMercredi();
    assert.equal(pauser('Chris', '2026-12-18').saved, true);

    const envoyes = await passer({ jour: MERCREDI });

    assert.equal(prives(envoyes, 3), 0);
    assert.equal(prives(envoyes, 2), prives(temoin, 2));
    assert.equal(envoyes.filter((m) => m.jid === GROUP).length, temoin.filter((m) => m.jid === GROUP).length);

    const ecartes = sql("SELECT kind, status, status_reason, sent_at FROM nm_delivery WHERE member_id = 3 UNION ALL SELECT kind, status, status_reason, sent_at FROM ob_delivery WHERE member_id = 3");

    assert.ok(ecartes.length >= 3);
    for (const ligne of ecartes) assert.deepEqual([ligne.status, ligne.status_reason, ligne.sent_at], ['skipped', 'pause', null], ligne.kind);

    // Deuxième passage (bail du premier expiré au bout de 3 minutes) : rien de plus.
    assert.equal((await passer({ jour: MERCREDI, hhmm: '18:05' })).length, 0);
  });

  test('avec le regroupement allumé, rien ne part à la personne en pause', async () => {
    creerBase({ regroupement: true });
    monterMercredi();
    pauser('Chris', '2026-12-18');

    const envoyes = await passer({ jour: MERCREDI });

    assert.equal(envoyes.filter((m) => m.jid === JID[3]).length, 0);
    assert.ok(envoyes.some((m) => m.jid === JID[2]));
    assert.deepEqual(sql("SELECT DISTINCT status, status_reason FROM nm_delivery WHERE member_id = 3"),
      [{ status: 'skipped', status_reason: 'pause' }]);
    assert.deepEqual(sql("SELECT DISTINCT status, status_reason FROM ob_delivery WHERE member_id = 3"),
      [{ status: 'skipped', status_reason: 'pause' }]);
  });

  test('textiles, retard et initiative sont aussi retenus', async () => {
    const jour = '2026-12-20';

    planterRetard(jour);
    planifierOb({
      cle: 'ob:initiative:overdue_task:r:m2', obligation: 'initiative', kind: 'initiative', membre: 'Bruno', jour,
      stateRef: `overdue_task|${CYCLE}|kitchen|Bruno|2026-12-19`, body: 'La cuisine est encore à faire.'
    });
    pauser('Bruno', jour, { jour });
    assert.equal((await passer({ jour })).length, 0);
    assert.deepEqual(Object.values(statuts('ob_delivery')), ['skipped:pause', 'skipped:pause']);
  });

  test('la pause va jusqu\'au jour dit, compris, puis les messages reviennent', () => {
    pauser('Chris', '2026-12-18');

    avecBase((db) => {
      assert.ok(pauseDe(db, 3, MERCREDI));
      assert.ok(pauseDe(db, 3, '2026-12-18'));
      assert.equal(pauseDe(db, 3, '2026-12-19'), null);
      assert.equal(pauseDe(db, 2, MERCREDI), null);
    });
  });

  test('accords, remplacements et présentation passent ; le groupe n\'est jamais retenu', async () => {
    pauser('Chris', '2026-12-18');
    pauser('Bruno', '2026-12-18');

    avecBase((db) => {
      for (const kind of ['agreement_request', 'agreement_result', 'replacement_request', 'replacement_result',
        'replacement_closed', 'introduction']) {
        assert.equal(retenuParPause(db, { kind, audience: 'member', member_id: 3 }, MERCREDI), false, kind);
      }

      for (const kind of ['cleaning_assignment', 'cleaning_reminder', 'turn_nudge', 'turn_relance', 'turn_partial',
        'calendar_reminder', 'retard_alert', 'initiative', 'agent_message']) {
        assert.equal(retenuParPause(db, { kind, audience: 'member', member_id: 3 }, MERCREDI), true, kind);
      }

      assert.equal(retenuParPause(db, { kind: 'weekly_planning', audience: 'group', member_id: null }, MERCREDI), false);
    });

    creerBase({ sansPresentation: ['Bruno'] });
    pauser('Bruno', '2026-12-18');
    planifierNm('prod:intro:m2', 'introduction', MERCREDI, { membre: 'Bruno', body: 'Présentation.' });
    assert.equal((await passer({ jour: MERCREDI })).length, 1);
  });

  test('la préférence de rappels reste respectée après la fin de la pause', async () => {
    planifierNm('prod:remind:m3', 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: 'Rappel de Chris.' });
    sql(`INSERT INTO hk_reminder_preferences (owner_jid, mode, scope, reason, source_message_key, created_at)
         VALUES (?, 'mute', 'permanent', '', 'k', 'x')`, JID[3]);
    assert.equal((await passer({ jour: MERCREDI, hhmm: '18:05' })).length, 0);
    assert.equal(statuts('nm_delivery')['prod:remind:m3'], 'skipped:muted');
  });

  test('outil : réponse claire, rejeu sans double, nouvelle date qui remplace, arrêt de la pause', () => {
    const premier = outil('pause_messages', { until: '2026-12-18' });

    assert.equal(premier.saved, true);
    assert.equal(premier.jusqua_en_lettres, 'vendredi 18 décembre');
    assert.match(premier.avertissement, /tours/);
    assert.ok(!JSON.stringify(premier.avertissement).includes(':'));

    assert.equal(outil('pause_messages', { until: '2026-12-18' }).demande_id, premier.demande_id);
    assert.equal(outil('pause_messages', { until: '2026-12-18' }, { message: 'm2' }).doublon, true);
    assert.equal(sql('SELECT COUNT(*) AS n FROM ag_demandes')[0].n, 1);

    const second = outil('pause_messages', { until: '2026-12-24' }, { message: 'm3' });

    assert.equal(second.saved, true);
    assert.deepEqual(sql('SELECT etat, motif_fin FROM ag_demandes ORDER BY id'),
      [{ etat: 'annulée', motif_fin: 'remplacee' }, { etat: 'ouverte', motif_fin: null }]);

    const liste = outil('list_requests', {});

    assert.deepEqual(liste.demandes, [{ demande_id: second.demande_id, type: 'pause', jusqua: 'jeudi 24 décembre' }]);
    // La demande d'un autre est introuvable.
    assert.equal(outil('close_request', { request_id: second.demande_id }, { membre: 'Bruno', message: 'm4' }).refusal, 'introuvable');
    assert.equal(outil('close_request', { request_id: second.demande_id }, { message: 'm5' }).saved, true);
    avecBase((db) => assert.equal(pauseDe(db, 3, MERCREDI), null));
    assert.equal(outil('close_request', { request_id: second.demande_id }, { message: 'm6' }).doublon, true);
  });

  test('refus : date passée ou illisible, groupe, paramètres inconnus, fonction éteinte, sans écriture', () => {
    assert.equal(outil('pause_messages', { until: '2026-12-15' }).refusal, 'date_passee');
    assert.equal(outil('pause_messages', { until: '2026-02-31' }, { message: 'm2' }).refusal, 'date_invalide');
    assert.equal(outil('pause_messages', { until: '2026-12-18' }, { groupe: true }).refusal, 'not_member');
    assert.ok(outil('pause_messages', { until: '2026-12-18', membre: 'Bruno' }).error);
    sql("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'demandes'");
    assert.equal(outil('pause_messages', { until: '2026-12-18' }).refusal, 'indisponible');
    assert.equal(sql('SELECT COUNT(*) AS n FROM ag_demandes')[0].n, 0);
  });

  test('cinq outils déclarés', () => {
    assert.deepEqual(demandeToolDeclarations().map((d) => d.name), [...DEMANDE_TOOL_NAMES]);
  });
});

describe('C : fonction éteinte, rien ne change', () => {
  async function scenario({ avecPause }) {
    creerBase({ demandes: false });
    planifierNm('prod:announce', 'cleaning_announcement', MERCREDI);
    planifierNm('prod:remind:m3', 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: 'Rappel de Chris.' });
    planterVolets(MERCREDI);
    planterRetard(MERCREDI);

    if (avecPause) {
      sql(`INSERT INTO ag_demandes (cle, type, member_id, le, jusqua, cree_le) VALUES ('k', 'pause', 3, ?, '2026-12-31', 'x')`, MERCREDI);
      sql(`INSERT INTO ag_demandes (cle, type, member_id, le, heure, texte, cree_le) VALUES ('r', 'rappel', 3, ?, '10:00', 'Rappel.', 'x')`, MERCREDI);
      planifierOb({ cle: 'ob:agent:rappel:2:m3', obligation: 'agent', kind: 'agent_message', membre: 'Chris', jour: MERCREDI, stateRef: 'demande|2', body: 'Rappel.' });
    }

    const envoyes = await passer({ jour: MERCREDI });
    const ob = statuts('ob_delivery');
    const agent = ob['ob:agent:rappel:2:m3'];

    delete ob['ob:agent:rappel:2:m3'];

    return { envoyes, nm: statuts('nm_delivery'), ob, agent, journal: sql("SELECT delivery_key, event, reason FROM ob_delivery_log ORDER BY id") };
  }

  test('mêmes envois, mêmes textes, mêmes statuts, avec ou sans demandes écrites en base', async () => {
    const sans = await scenario({ avecPause: false });
    const avec = await scenario({ avecPause: true });

    assert.ok(sans.envoyes.length >= 3);
    assert.deepEqual(avec.envoyes, sans.envoyes);
    assert.deepEqual(avec.nm, sans.nm);
    assert.deepEqual(avec.ob, sans.ob);
    assert.deepEqual(avec.journal, sans.journal);
    assert.equal(avec.agent, 'planned', 'la ligne de l\'agent attend, sans écriture');
  });
});

describe('D : rappel demandé', () => {
  const JEUDI = '2026-12-17';

  test('part une seule fois, au bon jour, même après redémarrage', async () => {
    const rappel = outil('remind_me', { day: JEUDI, text: 'Pense à sortir les poubelles.' }, { membre: 'Bruno' });

    assert.equal(rappel.saved, true);
    assert.equal(rappel.heure, '10 h');
    // Rejeu du même message, puis la même demande dans un autre message : une seule ligne.
    outil('remind_me', { day: JEUDI, text: 'Pense à sortir les poubelles.' }, { membre: 'Bruno' });
    assert.equal(outil('remind_me', { day: JEUDI, text: 'Pense à sortir les poubelles.' }, { membre: 'Bruno', message: 'm2' }).doublon, true);
    assert.equal(sql('SELECT COUNT(*) AS n FROM ob_delivery')[0].n, 1);

    assert.equal((await passer({ jour: MERCREDI })).length, 0, 'pas la veille');
    assert.equal((await passer({ jour: JEUDI, hhmm: '09:56' })).length, 0, 'pas avant 10 h');

    const envoyes = await passer({ jour: JEUDI, hhmm: '10:00' });

    assert.deepEqual(envoyes, [{ jid: JID[2], texte: 'Bonjour Bruno.\nPense à sortir les poubelles.' }]);
    assert.deepEqual(await passer({ jour: JEUDI, hhmm: '10:05' }), [], 'redémarrage');
    assert.deepEqual(await passer({ jour: '2026-12-18', hhmm: '10:00' }), []);
    assert.deepEqual(sql('SELECT etat, motif_fin FROM ag_demandes'), [{ etat: 'faite', motif_fin: 'envoyee' }]);
  });

  test('envoi échoué ou interrompu après réservation : ambigu, jamais renvoyé', async () => {
    rappeler('Bruno', JEUDI, 'Premier.');
    await passer({ jour: JEUDI, hhmm: '10:00', echec: () => true });
    assert.deepEqual(await passer({ jour: JEUDI, hhmm: '10:30' }), []);
    assert.match(Object.values(statuts('ob_delivery'))[0], /^ambiguous/);

    creerBase();
    rappeler('Bruno', JEUDI, 'Second.');
    sql("UPDATE ob_delivery SET status = 'reserved', reserved_at = ?", instant(JEUDI, '10:00').toISOString());
    assert.deepEqual(await passer({ jour: JEUDI, hhmm: '10:30' }), []);
    assert.equal(Object.values(statuts('ob_delivery'))[0], 'ambiguous:interrupted');
  });

  test('part même après trois messages du jour, et ne prive pas un rappel de tour de sa place', async () => {
    for (let n = 0; n < 3; n += 1) {
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
             created_by, status, message_id, sent_at, created_at, updated_at)
           VALUES (?, 'bins', 'retard_alert', 'member', 2, ?, '10:00', 'x', 'x', 'scheduler', 'sent', ?, ?, 'x', 'x')`,
      `ob:bins:${n}`, JEUDI, `id${n}`, instant(JEUDI, '10:00').toISOString());
    }

    rappeler('Bruno', JEUDI, 'Au-delà du plafond.');
    assert.equal((await passer({ jour: JEUDI, hhmm: '11:00' })).length, 1);
  });

  test('refus des cas conflictuels, sans écriture', () => {
    creerBase({ silence: ['2026-12-25'] });
    pauser('Chris', '2026-12-20');

    const essai = (args, extra = {}) => outil('remind_me', { day: JEUDI, text: 'Un rappel.', ...args }, { membre: 'Bruno', ...extra });

    assert.equal(essai({ day: '2026-12-15' }).refusal, 'date_passee');
    assert.equal(essai({ day: MERCREDI, time: '10:00' }, { hhmm: '12:00' }).refusal, 'heure_passee');
    assert.equal(essai({ day: MERCREDI }, { hhmm: '12:00' }).refusal, 'heure_passee');
    assert.equal(essai({ time: '21:00' }).refusal, 'heure_invalide');
    assert.equal(essai({ time: '8h' }).refusal, 'heure_invalide');
    assert.equal(essai({ text: 'Rendez-vous à 18:00.' }).refusal, 'deux_points');
    assert.equal(essai({ text: '   ' }).refusal, 'texte_vide');
    assert.equal(essai({ day: '2026-12-25' }).refusal, 'jour_de_fete');
    assert.equal(outil('remind_me', { day: JEUDI, text: 'x' }, { message: 'p' }).refusal, 'pause_en_cours');
    sql('UPDATE hk_member_identity SET private_delivery_enabled = 0 WHERE member_id = 2');
    assert.equal(essai({}).refusal, 'envoi_indisponible');
    assert.equal(sql('SELECT COUNT(*) AS n FROM ob_delivery')[0].n, 0);
    assert.equal(sql("SELECT COUNT(*) AS n FROM ag_demandes WHERE type = 'rappel'")[0].n, 0);
  });

  test('annulé avant l\'envoi : rien ne part ; rappel déjà prévu puis pause : retenu et annoncé', async () => {
    const rappel = rappeler('Bruno', JEUDI, 'À annuler.');

    assert.equal(avecBase((db) => cloreDemande(db, { memberId: 2, id: rappel.demande_id, now: instant(MERCREDI, '10:00') })).saved, true);
    assert.deepEqual(await passer({ jour: JEUDI, hhmm: '10:00' }), []);
    assert.equal(Object.values(statuts('ob_delivery'))[0], 'skipped:demande_close');

    creerBase();
    rappeler('Bruno', JEUDI, 'Avant la pause.');

    const pause = pauser('Bruno', '2026-12-18');

    assert.deepEqual(pause.rappels_demandes_retenus.map((r) => r.texte), ['Avant la pause.']);
    assert.deepEqual(await passer({ jour: JEUDI, hhmm: '10:00' }), []);
    assert.equal(Object.values(statuts('ob_delivery'))[0], 'skipped:pause');
    assert.equal(avecBase((db) => listerDemandes(db, { memberId: 2, now: instant(JEUDI, '11:00') }))
      .demandes.find((d) => d.type === 'rappel').envoi, 'non envoyé');
  });
});

describe('E : message au groupe', () => {
  const FAIT = { tache: 'kitchen', statut: 'fait' };
  const EMPECHE = { tache: 'shutters', statut: 'ne_peut_pas', jour: '2026-12-18' };
  const publier = (champs = FAIT, { hhmm = '11:00', jour = MERCREDI, cle = JSON.stringify(champs) } = {}) => avecBase((db) => (
    publierAuGroupe(db, { memberId: 2, ...champs, cle, now: instant(jour, hhmm) })
  ));
  const demandes = () => sql('SELECT COUNT(*) AS n FROM ag_demandes')[0].n;
  const lignes = () => sql('SELECT delivery_day, not_before, status FROM ob_delivery ORDER BY delivery_key');

  test('le message est écrit par le code : aucune raison privée, aucun texte libre, aucun deux-points', () => {
    const declaration = demandeToolDeclarations().find((d) => d.name === 'post_to_group');

    assert.deepEqual(Object.keys(declaration.parameters.properties).sort(), ['day', 'member', 'status', 'task']);
    // Un texte libre, même sans « parce que », n'a plus aucun chemin vers le groupe.
    assert.ok(avecBase((db) => demandeTool(db, 'post_to_group', { text: 'Bruno ne fait pas les volets, il est à l\'hôpital.' },
      { memberId: 2, isGroup: false }, {})).error);
    assert.equal(publier({ texte: 'Bruno ne fait pas les volets, il est à l\'hôpital.' }).refusal, 'pas_un_fait_de_tache');
    assert.equal(publier({ tache: 'hopital', statut: 'fait' }).refusal, 'pas_un_fait_de_tache');
    assert.equal(publier({ tache: 'kitchen', statut: 'malade' }).refusal, 'pas_un_fait_de_tache');
    assert.equal(publier({ ...FAIT, membre: 'le voisin' }).refusal, 'membre_inconnu');
    assert.equal(publier({ ...FAIT, jour: '2026-12-17' }).refusal, 'date_invalide');
    assert.equal(publier({ ...EMPECHE, jour: '2026-12-15' }).refusal, 'date_invalide');
    // Dire qu'un autre ne peut pas faire une tâche n'est jamais possible.
    assert.equal(publier({ ...EMPECHE, membre: 'Chris' }).refusal, 'pas_pour_un_autre');
    assert.equal(demandes(), 0);
    assert.equal(publier(EMPECHE).texte, 'Bruno ne peut pas faire les volets jusqu\'au vendredi 18 décembre inclus.');
    assert.equal(publier({ ...FAIT, membre: 'chris', jour: '2026-12-15' }).texte,
      'Chris a fait la cuisine, mardi 15 décembre.');

    for (const ligne of sql('SELECT body FROM ob_delivery')) assert.ok(!ligne.body.includes(':'), ligne.body);
  });

  test('part une fois au groupe avec bonjour et mention', async () => {
    assert.equal(publier(EMPECHE).partira, 'aujourd’hui vers 11 h');
    assert.equal(publier(EMPECHE, { cle: 'autre' }).doublon, true);

    const envoyes = await passer({ jour: MERCREDI, hhmm: '11:00' });

    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].jid, GROUP);
    assert.match(envoyes[0].texte, /^Bonjour/);
    assert.match(envoyes[0].texte, /@33600000002/);
    assert.deepEqual(await passer({ jour: MERCREDI, hhmm: '11:05' }), []);
    assert.deepEqual(sql('SELECT etat FROM ag_demandes'), [{ etat: 'faite' }]);
  });

  test('après 21 h il part le lendemain à 10 h', () => {
    assert.equal(publier(FAIT, { hhmm: '22:00' }).partira, 'jeudi 17 décembre à 10 h');
    assert.deepEqual(lignes(), [{ delivery_day: '2026-12-17', not_before: '10:00', status: 'planned' }]);
  });

  test('l\'heure annoncée est l\'heure réelle : dix minutes entre deux messages, rien après 20 h 57', async () => {
    assert.equal(publier(FAIT).partira, 'aujourd’hui vers 11 h');
    assert.equal(publier(EMPECHE).partira, 'aujourd’hui vers 11 h 10');
    assert.equal((await passer({ jour: MERCREDI, hhmm: '11:00' })).length, 1);
    assert.equal(publier({ tache: 'bins', statut: 'fait' }, { hhmm: '11:02' }).partira, 'aujourd’hui vers 11 h 20');
    assert.equal(publier({ tache: 'mop', statut: 'fait' }, { hhmm: '20:59' }).partira, 'jeudi 17 décembre à 10 h');
  });

  test('retenu par l\'écart de dix minutes à la fermeture : annoncé au lendemain, et il y part', async () => {
    publier(FAIT, { hhmm: '20:50' });
    assert.equal((await passer({ jour: MERCREDI, hhmm: '20:50' })).length, 1);

    const second = publier(EMPECHE, { hhmm: '20:55' });

    assert.equal(second.partira, 'jeudi 17 décembre à 10 h');
    assert.deepEqual(await passer({ jour: MERCREDI, hhmm: '20:59' }), []);
    assert.equal((await passer({ jour: '2026-12-17', hhmm: '10:00' })).length, 1);
  });

  test('pas parti avant 21 h : reporté une fois au lendemain, puis expiré s\'il ne part toujours pas', async () => {
    publier(FAIT, { hhmm: '20:50' });
    assert.deepEqual(await passer({ jour: '2026-12-17', hhmm: '09:00' }), []);
    assert.deepEqual(lignes(), [{ delivery_day: '2026-12-17', not_before: '10:00', status: 'planned' }]);
    assert.equal((await passer({ jour: '2026-12-17', hhmm: '10:00' })).length, 1);

    publier(EMPECHE, { hhmm: '20:50' });
    await passer({ jour: '2026-12-17', hhmm: '09:00' });
    assert.deepEqual(await passer({ jour: '2026-12-18', hhmm: '10:00' }), []);
    assert.equal(sql("SELECT status FROM ob_delivery WHERE body LIKE '%volets%'")[0].status, 'expired');
  });

  test('jours de fête : annoncé après eux, jamais parti le 31/12 ni le 01/01', async () => {
    creerBase({ silence: ['2026-12-31', '2027-01-01'] });
    assert.equal(publier(FAIT, { hhmm: '21:30', jour: '2026-12-30' }).partira, 'samedi 2 janvier à 10 h');
    assert.equal(publier({ tache: 'mop', statut: 'fait' }, { jour: '2026-12-31' }).refusal, 'jour_de_fete');
    // Demandé à temps le 30 mais pas parti : reporté au 2, pas expiré le 31.
    publier({ tache: 'bins', statut: 'fait' }, { hhmm: '20:40', jour: '2026-12-30' });

    for (const jour of ['2026-12-31', '2027-01-01']) {
      assert.deepEqual(await passer({ jour, hhmm: '10:00' }), []);
    }

    assert.deepEqual(lignes().map((l) => `${l.delivery_day} ${l.status}`), ['2027-01-02 planned', '2027-01-02 planned']);
    // Écart à 0 dans ce faux transport, les deux partent au même passage.
    assert.equal((await passer({ jour: '2027-01-02', hhmm: '10:00' })).length, 2);
  });

  test('empêchement terminé avant le départ : refusé, rien d\'écrit', () => {
    assert.equal(publier({ ...EMPECHE, jour: MERCREDI }, { hhmm: '21:30' }).refusal, 'trop_tard');
    assert.equal(demandes(), 0);
  });
});

describe('F : le moteur des tours et un rappel retenu', () => {
  const JOUR = '2026-12-29';
  const { regles } = reglesDepot();

  function monterAspirateur() {
    avecBase((db) => {
      db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
      db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
        VALUES ('p:aspirateur:${JOUR}', 'aspirateur', 'quotidien', ?, 2, 'prévu', 'moteur')`).run(JOUR);
    });
  }

  function rappelDu(db, jour) {
    const config = loadObligationConfig(OBLIGATIONS_FILE);
    const { after: apres, since } = latestBaseline(loadBaselines(db), 'vacuum_regular');

    return cadenceReminder(config, 'vacuum_regular', loadEvents(db), loadVoidIds(db), apres, jour,
      loadSentNudges(db), since, toursDuMoteur(db));
  }

  const tour = (db) => ({ ...db.prepare("SELECT * FROM tr_tours WHERE cle = 'p:aspirateur:2026-12-29'").get() });

  test('retenu : ni sent ni compté comme prévenu, le premier rappel revient, mais le tour non fait finit raté', async () => {
    monterAspirateur();

    const du = avecBase((db) => {
      basculeActive(db, FICHIER_LECTURE);

      return rappelDu(db, JOUR);
    });

    assert.equal(du.holder, 'Bruno');
    assert.equal(du.stage, 'first');
    planifierOb({
      cle: `ob:vacuum_regular:nudge:${JOUR}:m2`, obligation: 'vacuum_regular', kind: 'turn_nudge', membre: 'Bruno', jour: JOUR,
      stateRef: du.state_ref, body: 'Rappel de l\'aspirateur.'
    });
    pauser('Bruno', JOUR, { jour: JOUR });
    assert.deepEqual(await passer({ jour: JOUR }), []);
    assert.equal(Object.values(statuts('ob_delivery'))[0], 'skipped:pause');

    avecBase((db) => {
      basculeActive(db, FICHIER_LECTURE);
      assert.deepEqual(loadSentNudges(db), []);
      assert.equal(rappelPartiPour(db, tour(db)), false);
      assert.equal(rappelPartiPourTour(db, tour(db)), false);

      // Le lendemain, la pause finie et la marge ouverte : de nouveau un premier rappel, pas un dernier.
      entretenir(db, { regles, jour: '2026-12-30', maintenant: '2026-12-30T10:00:00+01:00' });
      assert.equal(tour(db).etat, 'prévu', 'pas annulé');
      assert.equal(rappelDu(db, '2026-12-30').stage, 'first');
      assert.equal(rappelDu(db, '2026-12-30').holder, 'Bruno');

      // Comme pour un envoi non parti, le moteur marque raté un tour non fait à la fin de la marge, rappelé ou non.
      entretenir(db, { regles, jour: '2027-01-10', maintenant: '2027-01-10T10:00:00+01:00' });
      assert.equal(tour(db).etat, 'raté');
    });
  });
});

describe('G : simulation de 56 jours', () => {
  const jourPlus = (depart, n) => new Date(Date.parse(`${depart}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

  test('un rappel par jour et par personne : ni doublon, ni envoi pendant la pause ou les jours de fête', async () => {
    creerBase({ silence: ['2026-12-31', '2027-01-01'] });

    const depart = '2026-12-28';
    const jours = Array.from({ length: 56 }, (_, n) => jourPlus(depart, n));
    const attendus = [];

    for (const jour of jours) {
      for (const membre of Object.keys(MEMBRE)) {
        const resultat = avecBase((db) => programmerRappel(db, {
          memberId: MEMBRE[membre], le: jour, texte: `Rappel pour ${membre} le ${jour}.`, cle: `s-${membre}-${jour}`,
          now: instant('2026-12-27', '09:00')
        }));

        if (['2026-12-31', '2027-01-01'].includes(jour)) assert.equal(resultat.refusal, 'jour_de_fete');
        else assert.equal(resultat.saved, true);
      }
    }

    // Chris en pause du 3 au 10 janvier, posée le 3 au matin.
    const envoyes = [];

    for (const jour of jours) {
      if (jour === '2027-01-03') {
        avecBase((db) => mettreEnPause(db, { memberId: 3, jusqua: '2027-01-10', cle: 'p', now: instant(jour, '09:00') }));
      }

      for (const membre of Object.keys(MEMBRE)) {
        const enPause = membre === 'Chris' && jour >= '2027-01-03' && jour <= '2027-01-10';

        if (!enPause && !['2026-12-31', '2027-01-01'].includes(jour)) attendus.push(`${JID[MEMBRE[membre]]} ${jour}`);
      }

      for (const hhmm of ['10:00', '10:15']) {
        for (const message of await passer({ jour, hhmm })) envoyes.push(`${message.jid} ${jour}`);
      }
    }

    assert.equal(new Set(envoyes).size, envoyes.length, 'aucun doublon');
    assert.deepEqual([...envoyes].sort(), [...attendus].sort());
    assert.equal(sql("SELECT COUNT(*) AS n FROM ob_delivery WHERE status_reason = 'pause'")[0].n, 8);
  });
});
