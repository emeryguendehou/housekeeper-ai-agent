// E02 story 2.5, côté agent Node : les rappels du grand ménage suivent l'avancement.
//
// Fonction rappels_avancement (ancien nom messages.rappels_avancement), éteinte par défaut. Allumée :
// mercredi, vendredi et jour d'échéance seulement ; un rappel déjà préparé est écarté à l'envoi
// (recent_declaration) si le membre a déclaré lui-même une tâche du cycle la veille ou le jour même ;
// le message « serpillière bloquée » est toujours préparé la veille de l'échéance et, à l'envoi, il est
// gardé quand le rappel du titulaire de l'aspirateur n'existe pas ou est écarté (jamais deux messages).
// Éteinte, rien ne change. Ce fichier prouve :
//  C1 les jours de rappel et la déclaration récente, sur les cas partagés avec le moteur Python
//     (tests/fixtures/reminder_days_cases.json) ;
//  C2 la cadence lue dans sw_fonctions (éteinte, allumée, sans ligne, liste illisible) ;
//  C3 le transport : rappel écarté après une déclaration, envoyé sinon, fonction éteinte comme avant ;
//  C4 la serpillière bloquée et le plafond de 4.
// Horloge simulée, aucun réseau, numéros fictifs, aucune vraie base.

import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import {
  CADENCE_ANCIENNE, CADENCE_AVANCEMENT, declaredRecently, reminderCadence, reminderDays, reminderSkipReason
} from '../src/completionFlow.js';
import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import {
  createProductionOutboxSender, notBefore, RECIPIENT_GAP_ENV, taskFingerprint
} from '../src/productionOutboxSender.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { initiativeProblem, readInitiativeConfig } from '../src/initiative.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';

const CASES = JSON.parse(readFileSync(join(FIXTURES, 'reminder_days_cases.json'), 'utf8'));
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const FONCTION = 'rappels_avancement';

const RACINE = mkdtempSync(join(tmpdir(), 'hk-e02-avancement-'));
const ANNONCE_FILE = join(RACINE, 'announce.json');

writeFileSync(ANNONCE_FILE, JSON.stringify({
  quiet_minutes: 30, max_wait_minutes: 60, max_age_hours: 24, correction_max_age_days: 14
}));
after(() => rmSync(RACINE, { recursive: true, force: true }));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const CIBLE = { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' };
const DIMANCHE = '2027-01-10';
const ECHEANCE = '2027-01-16T12:00:00+01:00';
const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;
const heure = (jour, hhmm = '18:30') => new Date(`${jour}T${hhmm}:00+01:00`);

let dir;
let dbFile;
let compteur = 0;

function sql(requete, ...params) {
  const db = new DatabaseSync(dbFile);

  try {
    return /^\s*select/i.test(requete)
      ? db.prepare(requete).all(...params).map((ligne) => ({ ...ligne }))
      : db.prepare(requete).run(...params);
  } finally {
    db.close();
  }
}

// Base de production d'essai : cycle du 10/01 (échéance le samedi 16/01), toutes les fonctions
// allumées sauf rappels_avancement (position donnée, ou sans ligne quand elle vaut null).
function creerBase({ avancement = true } = {}) {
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
    if (nom === FONCTION && avancement === null) continue;

    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')`)
      .run(nom, nom === FONCTION ? (avancement ? 1 : 0) : ['regroupement', 'aspirateur_jour_meme'].includes(nom) ? 0 : 1);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  for (const [code, nom] of Object.entries(CIBLE)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')`).run(`cleaning:${DIMANCHE}:${code}`, code, nom, ECHEANCE);
  }

  db.close();
}

// Déclaration comme l'agent l'écrit : tâche completed et événement completed (declare, attest, replace).
function declarer(code, membre, at, cle = 'declare') {
  const id = `cleaning:${DIMANCHE}:${code}`;

  sql(`UPDATE tm_tasks SET status = 'completed', completed_at = ?, completed_by = assigned_to, updated_at = ?
       WHERE id = ?`, at, at, id);
  sql(`INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) VALUES (?, ?, 'completed', ?, ?)`,
    `${cle}:${id}`, id, membre, at);
}

const avecBase = (fonction) => {
  const db = new DatabaseSync(dbFile);

  try {
    return fonction(db);
  } finally {
    db.close();
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-e02-av-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ============================================================
// C1. Cas partagés avec engine/cycle_deadlines.py
// ============================================================

describe('C1 : jours de rappel et déclaration récente, cas partagés avec le moteur Python', () => {
  for (const cas of CASES.jours) {
    test(cas.name, () => {
      assert.deepEqual(reminderDays(cas.sunday, cas.deadline, cas.silence, cas.cadence), cas.expected);
    });
  }

  test('sans cadence donnée, la liste est celle d\'avant', () => {
    assert.deepEqual(reminderDays('2027-01-10', '2027-01-16'), ['2027-01-11', '2027-01-13', '2027-01-15', '2027-01-16']);
    assert.deepEqual(reminderDays('2027-01-10', '2027-01-16', []), ['2027-01-11', '2027-01-13', '2027-01-15', '2027-01-16']);
  });

  for (const cas of CASES.declarations) {
    test(`déclaration récente, ${cas.name}`, () => {
      const db = new DatabaseSync(':memory:');

      db.exec(`
        CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT, assigned_to TEXT, due_at TEXT, status TEXT,
          cleaning INTEGER, completed_at TEXT, completed_by TEXT);
        CREATE TABLE tm_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, task_id TEXT,
          action TEXT, actor TEXT, happened_at TEXT);
      `);

      for (const tache of cas.tasks) {
        db.prepare('INSERT INTO tm_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          tache.id, tache.task_code, tache.assigned_to, tache.due_at, tache.status, tache.cleaning ?? 1,
          tache.completed_at, tache.completed_at ? tache.assigned_to : null
        );
      }

      for (const evenement of cas.events) {
        db.prepare("INSERT INTO tm_events (event_key, task_id, action, actor, happened_at) VALUES (?, ?, 'completed', ?, 'x')")
          .run(evenement.event_key, evenement.task_id, evenement.actor);
      }

      for (const requete of cas.queries) {
        assert.equal(declaredRecently(db, requete.member, requete.day), requete.expected, JSON.stringify(requete));
      }

      db.close();
    });
  }

  test('tables absentes : jamais d\'erreur', () => {
    const db = new DatabaseSync(':memory:');

    assert.equal(declaredRecently(db, 'Bruno', '2027-01-15'), false);
    assert.equal(reminderCadence(db), CADENCE_ANCIENNE);
    db.close();
  });
});

// ============================================================
// C2. Cadence selon la fonction
// ============================================================

describe('C2 : cadence lue dans sw_fonctions', () => {
  test('fonction éteinte : cadence d\'avant', () => {
    creerBase({ avancement: false });
    assert.equal(avecBase(reminderCadence), CADENCE_ANCIENNE);
  });

  test('fonction allumée : selon l\'avancement', () => {
    creerBase({ avancement: true });
    assert.equal(avecBase(reminderCadence), CADENCE_AVANCEMENT);
  });

  test('fonction sans ligne : éteinte', () => {
    creerBase({ avancement: null });
    assert.equal(avecBase(reminderCadence), CADENCE_ANCIENNE);
  });

  test('liste des fonctions illisible : cadence d\'avant, jamais d\'erreur', () => {
    creerBase({ avancement: true });

    const avant = process.env.HOUSEKEEPER_FONCTIONS_FILE;
    const illisible = join(RACINE, 'illisible.json');

    writeFileSync(illisible, '{');
    process.env.HOUSEKEEPER_FONCTIONS_FILE = illisible;

    try {
      assert.equal(avecBase(reminderCadence), CADENCE_ANCIENNE);
    } finally {
      if (avant === undefined) delete process.env.HOUSEKEEPER_FONCTIONS_FILE;
      else process.env.HOUSEKEEPER_FONCTIONS_FILE = avant;
    }
  });

  test('la fonction est dans config/fonctions.json, avec son ancien nom', () => {
    const entree = chargerFonctions().find(({ nom }) => nom === FONCTION);

    assert.ok(entree);
    assert.deepEqual(entree.anciens, ['messages.rappels_avancement']);
  });
});

// ============================================================
// C3. Transport : rappel écarté après une déclaration
// ============================================================

// Le rappel prépare seulement les tâches encore ouvertes de la personne, comme la préparation de 9 h 45.
function planifier(cle, kind, jour, membre) {
  const ids = Object.entries(CIBLE).filter(([, nom]) => nom === membre).map(([code]) => `cleaning:${DIMANCHE}:${code}`)
    .filter((id) => sql('SELECT status FROM tm_tasks WHERE id = ?', id)[0].status !== 'completed').sort();
  const taches = ids.map((id) => sql('SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint,
         body, preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, 'member', ?, ?, ?, ?, ?, 'Texte du grand ménage.', ?, ?, 'planned', 'x', 'x')`,
  cle, kind, MEMBRE[membre], DIMANCHE, jour, JSON.stringify(ids), taskFingerprint(taches),
  kind === 'cleaning_reminder' ? 1 : 0, { cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
}

const statuts = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM nm_delivery ORDER BY delivery_key')
    .map((ligne) => [ligne.delivery_key, ligne.status_reason ? `${ligne.status}:${ligne.status_reason}` : ligne.status])
);

function creerEmetteur({ jour, hhmm = '18:30', ecart = '0' } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu) => { envoyes.push({ jid, contenu }); },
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
    announceFile: ANNONCE_FILE,
    digestConfigFile: join(CONFIG_DIR, 'digest.json'),
    groupParticipants: async () => Object.values(JID).map((id) => ({ id })),
    logger: { log: (...args) => lignes.push(args.join(' ')) }
  });

  return { emetteur, envoyes, lignes, horloge };
}

const JOUR = '2027-01-15';
const CLE = (membre) => `prod:remind:${JOUR}:m${MEMBRE[membre]}`;

function planifierLesRappels(jour = JOUR) {
  for (const membre of ['Alex', 'Bruno', 'Chris']) {
    planifier(`prod:remind:${jour}:m${MEMBRE[membre]}`, 'cleaning_reminder', jour, membre);
  }
}

describe('C3 : le transport écarte le rappel d\'un membre qui vient de déclarer', () => {
  test('déclaration la veille (jeudi) : rappel du vendredi écarté, les autres envoyés', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');

    const { emetteur, envoyes, lignes } = creerEmetteur({ jour: JOUR });

    await emetteur.tick();

    assert.deepEqual(statuts(), {
      [CLE('Alex')]: 'skipped:recent_declaration',
      [CLE('Bruno')]: 'sent',
      [CLE('Chris')]: 'sent'
    });
    assert.equal(envoyes.length, 2);
    assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'skipped' AND reason = 'recent_declaration'").length === 1);
    assert.ok(lignes.every((ligne) => !/\d{9,}|@s\.whatsapp|@g\.us/.test(ligne)), 'journal sans numéro');

    // Idempotence : un deuxième passage n'envoie rien et ne change rien.
    const avant = JSON.stringify(statuts());
    const second = creerEmetteur({ jour: JOUR });

    await second.emetteur.tick();
    assert.deepEqual(second.envoyes, []);
    assert.equal(JSON.stringify(statuts()), avant);
  });

  test('déclaration le jour même, entre la préparation et l\'envoi : rappel écarté', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    declarer('toilets', 'Alex', '2027-01-15T11:30:00+01:00');

    await creerEmetteur({ jour: JOUR }).emetteur.tick();
    assert.equal(statuts()[CLE('Alex')], 'skipped:recent_declaration');
  });

  test('déclaration avant-hier : le rappel part avec ce qui reste', async () => {
    creerBase({ avancement: true });
    declarer('toilets', 'Alex', '2027-01-13T19:00:00+01:00');
    planifierLesRappels();

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR });

    await emetteur.tick();
    assert.equal(statuts()[CLE('Alex')], 'sent');
    assert.equal(envoyes.length, 3);
  });

  test('fonction éteinte : la déclaration récente ne saute rien, comme avant', async () => {
    creerBase({ avancement: false });
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');
    planifierLesRappels();

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR });

    await emetteur.tick();
    assert.ok(Object.values(statuts()).every((statut) => statut === 'sent'), JSON.stringify(statuts()));
    assert.equal(envoyes.length, 3);
  });

  test('fonction sans ligne : comme éteinte', async () => {
    creerBase({ avancement: null });
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');
    planifierLesRappels();

    await creerEmetteur({ jour: JOUR }).emetteur.tick();
    assert.ok(Object.values(statuts()).every((statut) => statut === 'sent'), JSON.stringify(statuts()));
  });

  test('témoignage ou remplacement : le rappel part, avec ce qui reste', async () => {
    creerBase({ avancement: true });
    declarer('toilets', 'Bruno', '2027-01-14T19:00:00+01:00', 'attest');
    declarer('kitchen', 'Chris', '2027-01-14T20:00:00+01:00', 'replace');
    planifierLesRappels();

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR });

    await emetteur.tick();
    assert.ok(Object.values(statuts()).every((statut) => statut === 'sent'), JSON.stringify(statuts()));
    assert.equal(envoyes.length, 3);
  });

  test('déclaration annulée : tâche rouverte, le rappel part', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');
    sql(`UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE id = ?`,
      `cleaning:${DIMANCHE}:toilets`);

    await creerEmetteur({ jour: JOUR }).emetteur.tick();
    assert.equal(statuts()[CLE('Alex')], 'sent');
  });

  test('la répartition privée et l\'annonce ne sont jamais écartées par une déclaration', async () => {
    creerBase({ avancement: true });
    planifier(`prod:assign:${JOUR}:m1`, 'cleaning_assignment', JOUR, 'Alex');
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');

    await creerEmetteur({ jour: JOUR, hhmm: '10:30' }).emetteur.tick();
    assert.equal(statuts()[`prod:assign:${JOUR}:m1`], 'sent');
  });

  test('mode simulate : le rappel écarté est seulement journalisé', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    declarer('toilets', 'Alex', '2027-01-14T19:00:00+01:00');

    const sim = createProductionOutboxSender({
      sendMessage: async () => { throw new Error('aucun envoi'); },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile,
      env: {
        HOUSEKEEPER_DELIVERY_MODE: 'simulate', HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
        HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true', [RECIPIENT_GAP_ENV]: '0'
      },
      clock: () => heure(JOUR),
      sleep: async () => {},
      obligationsFile: OBLIGATIONS_FILE,
      announceFile: ANNONCE_FILE,
      digestConfigFile: join(CONFIG_DIR, 'digest.json'),
      groupParticipants: async () => [],
      logger: { log: () => {} }
    });

    await sim.tick();
    assert.ok(Object.values(statuts()).every((statut) => statut === 'planned'));
    assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'simulated' AND reason = 'would_skip:recent_declaration'").length >= 1);
  });
});

// ============================================================
// C4. Serpillière bloquée : toujours préparée la veille, jugée à l'envoi d'après le rappel réel
// ============================================================

describe('C4 : serpillière bloquée, gardée ou écartée selon le rappel réellement présent', () => {
  const CONFIG = readInitiativeConfig(join(CONFIG_DIR, 'initiative.json'));
  const verifier = (jour = '2027-01-15') => avecBase((db) => initiativeProblem(db, {
    delivery_key: `ob:initiative:mop_blocked:${DIMANCHE}:m2`,
    state_ref: `mop_blocked|${DIMANCHE}|Bruno|2027-01-16`,
    member_id: 2
  }, jour, CONFIG));

  // Le rappel du jour de Bruno tel que la préparation de 9 h 45 l'écrit, puis son sort à l'envoi.
  function rappelDeBruno(statut, jour = '2027-01-15') {
    const cle = `prod:remind:${jour}:m2`;

    planifier(cle, 'cleaning_reminder', jour, 'Bruno');
    if (statut !== 'planned') sql('UPDATE nm_delivery SET status = ? WHERE delivery_key = ?', statut, cle);
  }

  test('fonction éteinte ou sans ligne : le calendrier des rappels décide, comme avant', () => {
    for (const avancement of [false, null]) {
      creerBase({ avancement });
      // Aucun rappel dans nm_delivery, mais le vendredi est un jour de rappel dans l'ancienne cadence.
      assert.equal(verifier(), 'cleaning_reminder_planned');
    }
  });

  test('fonction éteinte, le titulaire vient de déclarer : écarté comme avant, rappel dans la base ou non', () => {
    creerBase({ avancement: false });
    declarer('kitchen', 'Bruno', '2027-01-14T19:00:00+01:00');
    assert.equal(verifier(), 'cleaning_reminder_planned');
    rappelDeBruno('skipped');
    assert.equal(verifier(), 'cleaning_reminder_planned');
  });

  test('fonction allumée, aucun rappel préparé (sauté à 9 h 45 ou plafond de 4) : message gardé', () => {
    creerBase({ avancement: true });
    assert.equal(verifier(), null);
  });

  test('fonction allumée, rappel prévu et sans déclaration récente : message écarté, un seul message', () => {
    creerBase({ avancement: true });
    rappelDeBruno('planned');
    assert.equal(verifier(), 'cleaning_reminder_planned');
  });

  test('fonction allumée, déclaration entre 9 h 45 et l\'envoi : le rappel va être écarté, message gardé', () => {
    creerBase({ avancement: true });
    rappelDeBruno('planned');
    declarer('kitchen', 'Bruno', '2027-01-15T11:30:00+01:00');
    assert.equal(verifier(), null);
  });

  test('fonction allumée, rappel déjà écarté à l\'envoi (recent_declaration) : message gardé', () => {
    creerBase({ avancement: true });
    rappelDeBruno('planned');
    sql("UPDATE nm_delivery SET status = 'skipped', status_reason = 'recent_declaration' WHERE delivery_key = ?",
      'prod:remind:2027-01-15:m2');
    assert.equal(verifier(), null);
  });

  test('fonction allumée, rappel expiré : message gardé', () => {
    creerBase({ avancement: true });
    rappelDeBruno('expired');
    assert.equal(verifier(), null);
  });

  test('fonction allumée, rappel envoyé, ambigu ou réservé : message écarté', () => {
    for (const statut of ['sent', 'ambiguous', 'reserved']) {
      creerBase({ avancement: true });
      rappelDeBruno(statut);
      assert.equal(verifier(), 'cleaning_reminder_planned', statut);
    }
  });

  test('fonction allumée, rappel envoyé puis déclaration : le rappel est déjà parti, message écarté', () => {
    creerBase({ avancement: true });
    rappelDeBruno('sent');
    declarer('kitchen', 'Bruno', '2027-01-15T19:00:00+01:00');
    assert.equal(verifier(), 'cleaning_reminder_planned');
  });

  test('annulation après 9 h 45 : déclaration de la veille annulée, rappel jamais préparé, message gardé', () => {
    creerBase({ avancement: true });
    // Hier soir, Bruno déclare : la préparation de 9 h 45 saute son rappel (aucune ligne). Puis il annule.
    declarer('kitchen', 'Bruno', '2027-01-14T19:00:00+01:00');
    sql(`UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE id = ?`,
      `cleaning:${DIMANCHE}:kitchen`);
    assert.equal(verifier(), null);
  });

  test('fonction allumée, le rappel d\'un autre membre, d\'un autre jour ou d\'un autre cycle ne compte pas', () => {
    creerBase({ avancement: true });
    planifier('prod:remind:2027-01-15:m3', 'cleaning_reminder', '2027-01-15', 'Chris');
    rappelDeBruno('sent', '2027-01-13');
    sql("UPDATE nm_delivery SET cycle_sunday = '2026-12-27' WHERE delivery_key = 'prod:remind:2027-01-13:m2'");
    assert.equal(verifier(), null);

    rappelDeBruno('sent', '2027-01-15');
    sql("UPDATE nm_delivery SET cycle_sunday = '2026-12-27' WHERE delivery_key = 'prod:remind:2027-01-15:m2'");
    assert.equal(verifier(), null);
  });

  test('fonction allumée, un autre a déclaré : le rappel de Bruno reste prévu, message écarté', () => {
    creerBase({ avancement: true });
    rappelDeBruno('planned');
    declarer('common', 'Chris', '2027-01-14T19:00:00+01:00');
    assert.equal(verifier(), 'cleaning_reminder_planned');
  });

  test('plafond : 4 rappels déjà envoyés ce cycle, aucun rappel du jour, message gardé', () => {
    creerBase({ avancement: true });

    for (const jour of ['2027-01-10', '2027-01-11', '2027-01-12', '2027-01-14']) {
      sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
             fingerprint, body, preference_applies, priority, status, created_at, updated_at, sent_at)
           VALUES (?, 'cleaning_reminder', 'member', 2, ?, ?, '[]', 'f', 'b', 1, 2, 'sent', 'x', 'x', 'x')`,
      `prod:remind:${jour}:m2`, DIMANCHE, jour);
    }

    avecBase((db) => {
      assert.equal(reminderSkipReason(db, 'Bruno', 2, DIMANCHE, '2027-01-15'), 'cap');
      assert.equal(reminderSkipReason(db, 'Alex', 1, DIMANCHE, '2027-01-15'), null);
    });
    assert.equal(verifier(), null);
  });

  test('trois rappels déjà envoyés : le quatrième part, jamais de plafond atteint avec la cadence', () => {
    creerBase({ avancement: true });

    for (const jour of ['2027-01-13', '2027-01-14', '2027-01-16']) {
      sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
             fingerprint, body, preference_applies, priority, status, created_at, updated_at, sent_at)
           VALUES (?, 'cleaning_reminder', 'member', 2, ?, ?, '[]', 'f', 'b', 1, 2, 'sent', 'x', 'x', 'x')`,
      `prod:remind:${jour}:m2`, DIMANCHE, jour);
    }

    avecBase((db) => assert.equal(reminderSkipReason(db, 'Bruno', 2, DIMANCHE, '2027-01-15'), null));
    rappelDeBruno('planned');
    assert.equal(verifier(), 'cleaning_reminder_planned');
  });
});

// ============================================================
// C5. La veille de l'échéance, de bout en bout : un seul message par personne, jamais zéro
// ============================================================

describe('C5 : rappel et serpillière bloquée dans le même créneau de 18 h', () => {
  const CLE_MOP = `ob:initiative:mop_blocked:${DIMANCHE}:m2`;
  const REF_MOP = `mop_blocked|${DIMANCHE}|Bruno|2027-01-16`;
  const sauvegarde = {};

  beforeEach(() => {
    for (const nom of ['HOUSEKEEPER_INITIATIVE_FILE', 'HOUSEKEEPER_AGREEMENTS_FILE']) sauvegarde[nom] = process.env[nom];
    process.env.HOUSEKEEPER_INITIATIVE_FILE = join(CONFIG_DIR, 'initiative.json');
    process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
  });

  afterEach(() => {
    for (const [nom, valeur] of Object.entries(sauvegarde)) {
      if (valeur === undefined) delete process.env[nom];
      else process.env[nom] = valeur;
    }
  });

  // La serpillière bloquée telle que la préparation l'écrit la veille de l'échéance (heure de départ 18:00).
  function planifierSerpilliere(jour = JOUR) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before,
           state_ref, body, preference_scope, priority, created_by, status, created_at, updated_at)
         VALUES (?, 'initiative', 'initiative', 'member', 2, ?, '18:00', ?, 'La serpillière attend.',
           NULL, 0, 'scheduler', 'planned', 'x', 'x')`, CLE_MOP, jour, REF_MOP);
  }

  const statutsOb = () => Object.fromEntries(
    sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
      .map((ligne) => [ligne.delivery_key, ligne.status_reason ? `${ligne.status}:${ligne.status_reason}` : ligne.status])
  );

  const messagesDeBruno = (envoyes) => envoyes.filter((e) => e.jid === JID[2]).length;

  test('déclaration entre 9 h 45 et 18 h : le rappel est écarté, la serpillière part, un message', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    planifierSerpilliere();
    declarer('kitchen', 'Bruno', '2027-01-15T11:30:00+01:00');

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();

    assert.equal(statuts()[CLE('Bruno')], 'skipped:recent_declaration');
    assert.equal(statutsOb()[CLE_MOP], 'sent');
    assert.equal(messagesDeBruno(envoyes), 1);
    assert.equal(statuts()[CLE('Alex')], 'sent');
    assert.equal(statuts()[CLE('Chris')], 'sent');
    assert.equal(envoyes.length, 3);

    // Idempotence : un deuxième passage n'envoie rien et ne change rien.
    const avant = JSON.stringify([statuts(), statutsOb()]);
    const second = creerEmetteur({ jour: JOUR, hhmm: '18:05' });

    await second.emetteur.tick();
    assert.deepEqual(second.envoyes, []);
    assert.equal(JSON.stringify([statuts(), statutsOb()]), avant);
  });

  test('sans déclaration : le rappel part, la serpillière est écartée, un message', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    planifierSerpilliere();

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();

    assert.equal(statuts()[CLE('Bruno')], 'sent');
    assert.equal(statutsOb()[CLE_MOP], 'skipped:cleaning_reminder_planned');
    assert.equal(messagesDeBruno(envoyes), 1);
  });

  test('déclaration de la veille annulée après 9 h 45 : rappel jamais préparé, la serpillière part', async () => {
    creerBase({ avancement: true });
    // La préparation de 9 h 45 a sauté le rappel de Bruno (déclaration de la veille) : seuls les deux autres.
    planifier(CLE('Alex'), 'cleaning_reminder', JOUR, 'Alex');
    planifier(CLE('Chris'), 'cleaning_reminder', JOUR, 'Chris');
    planifierSerpilliere();
    declarer('kitchen', 'Bruno', '2027-01-14T19:00:00+01:00');
    sql(`UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL WHERE id = ?`,
      `cleaning:${DIMANCHE}:kitchen`);

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();

    assert.equal(statutsOb()[CLE_MOP], 'sent');
    assert.equal(messagesDeBruno(envoyes), 1);
    assert.equal(envoyes.length, 3);
  });

  test('un message envoyé juste avant : rappel et serpillière attendent ensemble, un seul message ensuite', async () => {
    creerBase({ avancement: true });
    planifierLesRappels();
    planifierSerpilliere();
    sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids,
           fingerprint, body, preference_applies, priority, status, created_at, updated_at, sent_at)
         VALUES (?, 'cleaning_assignment', 'member', 2, ?, ?, '[]', 'f', 'b', 0, 1, 'sent', 'x', 'x',
           '2027-01-15T17:55:00+01:00')`, `prod:assign:${JOUR}:m2`, DIMANCHE, JOUR);

    const totalDeBruno = [];

    // Passages espacés de plus de 3 minutes (bail de l'expéditeur), un nouvel expéditeur à chaque fois.
    for (const hhmm of ['18:00', '18:04', '18:08', '18:19']) {
      const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm, ecart: '10' });

      await emetteur.tick();
      totalDeBruno.push(messagesDeBruno(envoyes));

      // Tant que le rappel n'est pas parti, la serpillière attend aussi (même écart), elle n'est pas jugée.
      if (hhmm !== '18:19') assert.equal(statutsOb()[CLE_MOP], 'planned', hhmm);
    }

    // 18:00 et 18:04 : écart de 10 minutes avec le message de 17:55 pour les deux. 18:08 : le rappel part, la
    // serpillière attend l'écart qui suit. 18:19 : elle est jugée, le rappel est parti, elle est écartée.
    assert.deepEqual(totalDeBruno, [0, 0, 1, 0]);
    assert.equal(statuts()[CLE('Bruno')], 'sent');
    assert.equal(statutsOb()[CLE_MOP], 'skipped:cleaning_reminder_planned');
  });

  test('fonction éteinte : comme avant, la veille est un jour de rappel, la serpillière est écartée', async () => {
    creerBase({ avancement: false });
    declarer('kitchen', 'Bruno', '2027-01-14T19:00:00+01:00');
    planifierLesRappels();
    planifierSerpilliere();

    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();

    assert.equal(statuts()[CLE('Bruno')], 'sent');
    assert.equal(statutsOb()[CLE_MOP], 'skipped:cleaning_reminder_planned');
    assert.equal(messagesDeBruno(envoyes), 1);
  });

  test('même créneau : le rappel et la serpillière partent à 18 h en semaine, 10 h le week-end', () => {
    for (const [jour, attendu] of [['2027-01-15', '18:00'], ['2027-01-11', '18:00'], ['2027-01-16', '10:00'], ['2027-01-17', '10:00']]) {
      assert.equal(notBefore('cleaning_reminder', jour), attendu, jour);
    }
  });
});
