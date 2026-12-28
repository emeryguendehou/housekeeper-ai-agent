// Corrections de E02 2.6 (regroupement) et 2.7 (aspirateur le jour même).
//
// Un groupe d'essais par point corrigé. Chacun vérifie le comportement corrigé :
//   1  « ignore ce rappel » dans un message regroupé ;
//   2  Alex (aucune présentation envoyée, jamais) est regroupé comme les autres ;
//   3  un rappel de partiel part au moins une heure après la déclaration ;
//   4  après une coupure, un message du même tour dont le créneau suivant est atteint est écarté ;
//   6  le message final du lendemain n'est écarté que si le tour a eu des relances ;
//   7  dimanche : les répartitions privées attendent l'annonce au groupe ;
//   8  le plafond de trois messages ne compte pas un message regroupé contre ses propres lignes ;
//   9  le dernier rappel de partiel porte le texte « dernier rappel » même quand un jour de fête a retiré des créneaux ;
//  10  la page de santé compte des messages, pas des lignes ;
//  11  l'avertissement « rien ne change » ne vaut que si toutes les règles manquent ;
//  12  « à 18 h, 19 h 15 et 20 h 30 » dans « mes prochains rappels ».
// Aucun réseau, numéros fictifs, aucune vraie base.

import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV, taskFingerprint } from '../src/productionOutboxSender.js';
import { expectedState } from '../src/obligationOutbox.js';
import { preparerPartiels } from '../src/aspirateurJourMeme.js';
import {
  loadBaselines, loadEvents, loadObligationConfig, loadOverrides, loadSentNudges, loadVoidIds
} from '../src/obligations.js';
import { absencesPourCalcul } from '../src/absencesFonction.js';
import { toursDuMoteur } from '../src/tours/lecture.js';
import { marquerFaitQuotidien } from '../src/tours/service.js';
import { lireProchainsRappels } from '../src/prochainsRappels.js';
import { healthReport, statusReport } from '../src/systemReport.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { FICHIER_LECTURE, tourAspirateur } from './e03Helpers.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';

process.env.HOUSEKEEPER_TOURS_LECTURE = process.env.HOUSEKEEPER_TOURS_LECTURE || FICHIER_LECTURE;

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const OBLIGATION_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8'));
const REMINDER_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_reminder_cases.json'), 'utf8'));
const RACINE = mkdtempSync(join(tmpdir(), 'hk-e02c-'));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const heure = (jour, hhmm = '18:00') => new Date(`${jour}T${hhmm}:00+01:00`);
const AT = (jour, hhmm) => `${jour}T${hhmm}:00+01:00`;

const CYCLES = {
  '2026-12-13': { echeance: '2026-12-19T12:00:00+01:00', cible: { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' } },
  '2026-12-27': { echeance: '2027-01-02T12:00:00+01:00', cible: { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' } }
};

const MERCREDI_GM = '2026-12-16';
const JEUDI_GM = '2026-12-17';
const DIMANCHE = '2026-12-27';
// Mardi 29/12 (premier rappel de l'aspirateur à 18 h) et mercredi 30/12.
const MARDI = '2026-12-29';
const MERCREDI = '2026-12-30';
const REGLES = {
  aspirateur_relances_semaine: ['19:15', '20:30'],
  aspirateur_relances_week_end: ['14:00', '18:00'],
  aspirateur_rappels_partiel: 3
};
const RAPPEL_TEXTE = '🔔 Chris, petit rappel pour le grand ménage, tu t\'occupes des espaces communs, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce message.';

const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

let dir;
let dbFile;
let compteur = 0;
let cycleCourant = '2026-12-13';
const enregistre = {};

function ouvrir(travail) {
  const db = new DatabaseSync(dbFile);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    return travail(db);
  } finally {
    db.close();
  }
}

const sql = (requete, ...params) => ouvrir((db) => (/^\s*select/i.test(requete)
  ? db.prepare(requete).all(...params).map((ligne) => ({ ...ligne }))
  : db.prepare(requete).run(...params)));

function entree(cle, valeur) {
  return { id: `messages.${cle}`, valeur, depuis: '2026-12-01', pourquoi: 'Règle d\'essai' };
}

// Base de production d'essai. regroupement, jourMeme : fonctions allumées (éteintes sinon, comme en service).
// regles : règles de messages de l'instantané (cle -> valeur).
function creerBase({
  regroupement = false, jourMeme = false, regles = null, volets = null, bascule = false, silence = null,
  sansPresentation = [], cycle = '2026-12-13'
} = {}) {
  compteur += 1;
  cycleCourant = cycle;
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
    const allumee = nom === 'regroupement' ? regroupement
      : nom === 'aspirateur_jour_meme' ? jourMeme : nom !== 'silence_fetes' || silence !== null;

    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
      ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`).run(nom, allumee ? 1 : 0);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, ?, 'x')`).run(id, sansPresentation.includes(nom) ? null : '2026-12-08T21:00:00+01:00');
  }

  for (const [code, nom] of Object.entries(CYCLES[cycle].cible)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')`).run(`cleaning:${cycle}:${code}`, code, nom, CYCLES[cycle].echeance);
  }

  const messages = {};

  for (const [cle, valeur] of Object.entries(regles ?? {})) {
    if (valeur !== undefined) messages[cle] = entree(cle, valeur);
  }

  if (volets) messages.volets = entree('volets', volets);
  if (silence) messages.silence = entree('silence', silence);

  if (Object.keys(messages).length) {
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
      VALUES (1, 'e0', ?, '2026-12-26T10:00:00.000Z', '{}')`).run(JSON.stringify({ messages }));
  }

  if (bascule) {
    db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
  }

  db.close();
}

const idsDe = (nom) => Object.entries(CYCLES[cycleCourant].cible).filter(([, n]) => n === nom)
  .map(([code]) => `cleaning:${cycleCourant}:${code}`).sort();

function planifierNm(cle, kind, jour, { membre = null, body = 'Texte du grand ménage.' } = {}) {
  const ids = membre ? idsDe(membre) : Object.keys(CYCLES[cycleCourant].cible).map((code) => `cleaning:${cycleCourant}:${code}`).sort();
  const taches = ids.map((id) => sql('SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint,
         body, preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', 'x', 'x')`,
  cle, kind, membre ? 'member' : 'group', membre ? MEMBRE[membre] : null, cycleCourant, jour, JSON.stringify(ids),
  taskFingerprint(taches), body, kind === 'cleaning_reminder' ? 1 : 0,
  { introduction: 0, cleaning_announcement: 0, cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
}

function planifierOb({ cle, obligation, kind, membre, jour, notBefore = '10:00', stateRef, body = 'Le texte du message.', audience = 'member', priority = 0, statut = 'planned', messageId = null, envoye = null }) {
  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
         preference_scope, priority, created_by, status, message_id, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduler', ?, ?, ?, 'x', 'x')`,
  cle, obligation, kind, audience, audience === 'group' ? null : MEMBRE[membre], jour, notBefore, stateRef, body,
  obligation, priority, statut, messageId, envoye);
}

function planterVolets(jour, { kinds = ['calendar_reminder', 'weekly_planning'] } = {}) {
  const cas = OBLIGATION_CASES.cases.find((c) => c.delivery_day === jour && c.overrides.length === 0);

  assert.ok(cas, `jour absent de la fixture ${jour}`);

  for (const e of cas.deliveries.filter((entry) => kinds.includes(entry.kind))) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, created_at, updated_at)
         VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
    e.delivery_key, e.kind, e.audience, e.member ? MEMBRE[e.member] : null, jour, e.not_before, e.state_ref, e.body);
  }
}

function planterRetardEtTextiles(jour) {
  const trois = REMINDER_CASES.retard.find((s) => s.name.startsWith('trois tours d\'Alex'));

  for (const e of trois.events) {
    sql(`INSERT OR IGNORE INTO ob_events (id, event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
         VALUES (?, ?, ?, 'done', ?, ?, ?, 'private', ?, ?)`,
    e.id, `done:${e.obligation}:fx${e.id}`, e.obligation, e.day, e.performed_by, e.declared_by ?? e.performed_by, `fx${e.id}`, `${e.day}T09:00:00+01:00`);
  }

  const bruno = trois.candidates.find((c) => c.member === 'Bruno');

  planifierOb({
    cle: `ob:laundry:nudge:${jour}:m2`, obligation: 'laundry', kind: 'turn_nudge', membre: 'Bruno', jour, notBefore: '10:00',
    stateRef: `Bruno|${jour}`, body: 'Rappel des textiles.'
  });
  planifierOb({
    cle: `ob:dishwasher:retard:${jour}:m2`, obligation: 'dishwasher', kind: 'retard_alert', membre: 'Bruno', jour, notBefore: '10:00',
    stateRef: bruno.state_ref, body: 'Écart de Bruno au lave-vaisselle.', priority: 2
  });
}

function passage(jour, performer = 'Alex') {
  sql(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
       VALUES (?, 'vacuum_regular', 'done', ?, ?, ?, 'private', ?, ?)`,
  `done:vacuum_regular:fx${jour}${performer}`, jour, performer, performer, `fx${jour}${performer}`, AT(jour, '09:00'));
}

function etatAttendu(jour) {
  return ouvrir((db) => expectedState(
    loadObligationConfig(OBLIGATIONS_FILE),
    { kind: 'turn_nudge', obligation: 'vacuum_regular', delivery_day: jour },
    {
      overrides: loadOverrides(db), events: loadEvents(db), voided: loadVoidIds(db), baselines: loadBaselines(db),
      reminders: loadSentNudges(db), moteur: toursDuMoteur(db), absences: absencesPourCalcul(db)
    }
  ));
}

const estWeekEnd = (jour) => [0, 6].includes(new Date(`${jour}T12:00:00Z`).getUTCDay());

function planterPremier(jour, { statut = 'planned', envoye = null, etape = 'first', membre = 'Bruno' } = {}) {
  const attendu = etatAttendu(jour);

  assert.ok(attendu, `un rappel est dû le ${jour}`);
  assert.equal(attendu.holder, membre);

  const reference = attendu.stateRef.replace('|first|', `|${etape}|`).replace('|final|', `|${etape}|`);

  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
         preference_scope, priority, created_by, status, message_id, sent_at, created_at, updated_at)
       VALUES (?, 'vacuum_regular', 'turn_nudge', 'member', ?, ?, ?, ?, ?, 'vacuum_regular', 0, 'scheduler', ?, ?, ?, 'x', 'x')`,
  `ob:vacuum_regular:nudge:${jour}:m${MEMBRE[membre]}`, MEMBRE[membre], jour, estWeekEnd(jour) ? '10:00' : '18:00', reference,
  `${membre}, c'est ton tour d'aspirateur d'entretien.`, statut, statut === 'sent' ? `mid-${jour}` : null, envoye);
}

function creerEmetteur({ jour, hhmm = '18:00', env = {}, ecart = '0', echec = null } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu, options) => {
      if (echec && echec(jid, contenu)) {
        const erreur = new Error('échec simulé');

        erreur.name = 'TimeoutError';
        throw erreur;
      }

      envoyes.push({ jid, contenu, texte: contenu.text, messageId: options?.messageId, temps: horloge.valeur.toISOString() });
    },
    isConnected: () => true,
    groupJid: GROUP,
    dbFile,
    env: {
      HOUSEKEEPER_DELIVERY_MODE: 'live',
      HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
      HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
      HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
      [RECIPIENT_GAP_ENV]: ecart,
      ...env
    },
    clock: () => horloge.valeur,
    sleep: async () => {},
    obligationsFile: OBLIGATIONS_FILE,
    announceFile: join(RACINE, 'announce.json'),
    digestConfigFile: join(CONFIG_DIR, 'digest.json'),
    groupParticipants: async () => Object.values(JID).map((id) => ({ id })),
    logger: { log: (...args) => lignes.push(args.join(' ')) }
  });

  return {
    emetteur, envoyes, lignes, horloge,
    // Un passage du transport à l'heure donnée du jour donné.
    async tick(hhmm2, jour2 = jour) {
      horloge.valeur = heure(jour2, hhmm2);

      return emetteur.tick();
    }
  };
}

const statutsNm = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM nm_delivery ORDER BY delivery_key')
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);
const statutsOb = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);
const relances = () => sql(
  "SELECT delivery_key, delivery_day, not_before, status, status_reason, body FROM ob_delivery WHERE kind = 'turn_relance' ORDER BY delivery_key"
);
const partiels = () => sql(
  "SELECT delivery_key, delivery_day, not_before, status, status_reason, body FROM ob_delivery WHERE kind = 'turn_partial' ORDER BY delivery_key"
);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-e02c-base-'));
  enregistre.agreements = process.env.HOUSEKEEPER_AGREEMENTS_FILE;
  enregistre.initiative = process.env.HOUSEKEEPER_INITIATIVE_FILE;
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
  process.env.HOUSEKEEPER_INITIATIVE_FILE = join(CONFIG_DIR, 'initiative.json');
});

afterEach(() => {
  for (const [nom, valeur] of [['HOUSEKEEPER_AGREEMENTS_FILE', enregistre.agreements], ['HOUSEKEEPER_INITIATIVE_FILE', enregistre.initiative]]) {
    if (valeur === undefined) delete process.env[nom];
    else process.env[nom] = valeur;
  }

  rmSync(dir, { recursive: true, force: true });
});

// Mercredi 16/12 : rappel du grand ménage et veille des volets de Chris, tous deux à 18 h.
function monterMercredi(options = {}) {
  creerBase({ regroupement: true, ...options });
  planifierNm(`prod:rappel:${MERCREDI_GM}:m3`, 'cleaning_reminder', MERCREDI_GM, { membre: 'Chris', body: RAPPEL_TEXTE });
  planterVolets(MERCREDI_GM, { kinds: ['calendar_reminder'] });
}

// ============================================================
// 1. « ignore ce rappel » dans un message regroupé
// ============================================================

describe('1 : le rappel du grand ménage dit « ce rappel » dans un message regroupé', () => {
  test('regroupé : « ignore ce rappel. » au milieu du message, le texte stocké ne change pas', async () => {
    monterMercredi();

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI_GM });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.match(envoyes[0].texte, /Si c'est déjà fait, ignore ce rappel\.\n\n🪟/);
    assert.ok(!envoyes[0].texte.includes('ignore ce message'));
    assert.ok(!envoyes[0].texte.includes(':'));
    assert.match(sql('SELECT body FROM nm_delivery')[0].body, /ignore ce message\.$/, 'le texte stocké est inchangé');
  });

  test('envoyé seul (fonction éteinte) : le texte d\'avant, « ignore ce message. »', async () => {
    monterMercredi({ regroupement: false });

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI_GM });

    await emetteur.tick();
    assert.equal(envoyes.length, 2);
    assert.match(envoyes[0].texte, /Si c'est déjà fait, ignore ce message\.$/);
  });
});

// ============================================================
// 2. Alex est regroupé comme les autres
// ============================================================

describe('2 : un membre qui ne reçoit jamais de présentation est regroupé', () => {
  test('Alex (intro_sent_at vide) : rappel et veille partent en un seul message', async () => {
    creerBase({ regroupement: true, sansPresentation: ['Alex'] });
    planifierNm(`prod:rappel:${JEUDI_GM}:m1`, 'cleaning_reminder', JEUDI_GM, {
      membre: 'Alex', body: '🔔 Alex, petit rappel pour le grand ménage, tu t\'occupes de la salle de bain et des toilettes, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce message.'
    });
    planterVolets(JEUDI_GM, { kinds: ['calendar_reminder'] });

    const { emetteur, envoyes } = creerEmetteur({ jour: JEUDI_GM });

    await emetteur.tick();
    assert.equal(envoyes.length, 1, JSON.stringify([statutsNm(), statutsOb()]));
    assert.equal(envoyes[0].jid, JID[1]);
    assert.match(envoyes[0].texte, /^Bonjour Alex\.\n🔔 Petit rappel/);
    assert.match(envoyes[0].texte, /\n\n🪟 Demain vendredi 18 décembre/);

    const messageNm = sql('SELECT message_id FROM nm_delivery')[0].message_id;

    assert.equal(sql('SELECT message_id FROM ob_delivery')[0].message_id, messageNm);

    // Rejeu : rien de plus.
    await emetteur.tick();
    await emetteur.tick();
    assert.equal(envoyes.length, 1);
  });

  test('un autre membre sans présentation (Chris) n\'est toujours pas regroupé', async () => {
    monterMercredi({ sansPresentation: ['Chris'] });

    const { emetteur } = creerEmetteur({ jour: MERCREDI_GM });

    await emetteur.tick();

    const nm = sql('SELECT message_id FROM nm_delivery');
    const ob = sql('SELECT message_id FROM ob_delivery');

    assert.ok(nm.every((l) => !ob.some((o) => o.message_id !== null && o.message_id === l.message_id)), 'aucun identifiant partagé');
  });
});

// ============================================================
// 3 et 9. Rappels d'un passage partiel : une heure après la déclaration, « dernier rappel »
// ============================================================

describe('3 et 9 : rappels de partiel', () => {
  const declarer = (stamp, jour = MARDI) => ouvrir((db) => marquerFaitQuotidien(db, {
    obligation: 'vacuum_regular', jour, performer: 'Bruno', declarant: 'Bruno', cle: 'done:vacuum_regular:c1', stamp, partiel: true
  }));
  const creer = (hhmm, jour = MARDI) => ouvrir((db) => preparerPartiels(db, heure(jour, hhmm), { configFile: OBLIGATIONS_FILE }));
  const monter = (options = {}) => {
    creerBase({ jourMeme: true, regles: REGLES, bascule: true, ...options });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
  };

  test('3 : déclaré à 19 h, premier rappel à 20 h 30 (pas 19 h 15), puis demain 18 h et 19 h 15', async () => {
    monter();
    declarer(AT(MARDI, '19:00'));
    await creer('19:05');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MARDI, '20:30'], [MERCREDI, '18:00'], [MERCREDI, '19:15']]);
  });

  test('3 : déclaré à 17 h 30, premier rappel à 19 h 15 (18 h est à moins d\'une heure)', async () => {
    monter();
    declarer(AT(MARDI, '17:30'));
    await creer('17:35');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MARDI, '19:15'], [MARDI, '20:30'], [MERCREDI, '18:00']]);
  });

  test('3 : déclaré à 17 h pile, 18 h est exactement une heure après et reste', async () => {
    monter();
    declarer(AT(MARDI, '17:00'));
    await creer('17:05');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MARDI, '18:00'], [MARDI, '19:15'], [MARDI, '20:30']]);
  });

  test('3 : déclaré tard le soir, tout est le lendemain', async () => {
    monter();
    declarer(AT(MARDI, '23:30'));
    await creer('23:40');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MERCREDI, '18:00'], [MERCREDI, '19:15'], [MERCREDI, '20:30']]);
  });

  test('3 : rejouer la préparation ne crée rien de plus', async () => {
    monter();
    declarer(AT(MARDI, '19:00'));
    await creer('19:05');

    const avant = JSON.stringify(sql('SELECT * FROM ob_delivery ORDER BY delivery_key'));
    const second = await creer('19:06');

    assert.deepEqual(second.creees, []);
    assert.equal(JSON.stringify(sql('SELECT * FROM ob_delivery ORDER BY delivery_key')), avant);
  });

  test('9 : un jour de fête retire des créneaux, le dernier rappel porte « dernier rappel »', async () => {
    monter({ silence: [MERCREDI] });
    declarer(AT(MARDI, '19:00'));
    await creer('19:05');

    const lignes = partiels();

    assert.deepEqual(lignes.map((l) => [l.delivery_day, l.not_before]), [[MARDI, '20:30']]);
    assert.match(lignes[0].body, /dernier rappel pour la partie d'aspirateur qui reste/);
  });

  test('9 : trois créneaux, seul le troisième est « dernier rappel »', async () => {
    monter();
    declarer(AT(MARDI, '19:00'));
    await creer('19:05');

    const lignes = partiels();

    assert.equal(lignes.length, 3);
    assert.ok(lignes.slice(0, 2).every((l) => /il reste une partie/.test(l.body)));
    assert.match(lignes[2].body, /dernier rappel pour la partie/);
  });
});

// ============================================================
// 4. Après une coupure, pas deux messages du même tour à dix minutes d'écart
// ============================================================

describe('4 : après une coupure, le message dont le créneau suivant est atteint est écarté', () => {
  test('relances : coupure de 18 h 05 à 20 h 35, seule la relance de 20 h 30 part', async () => {
    creerBase({ jourMeme: true, regles: REGLES });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI, ecart: '10' });

    await t.tick('18:00');
    await t.tick('18:05');
    assert.equal(relances().length, 2);
    assert.equal(t.envoyes.length, 1);

    await t.tick('20:35');
    await t.tick('20:46');
    await t.tick('20:59');
    assert.equal(t.envoyes.length, 2, 'le premier message et une seule relance');
    assert.equal(t.envoyes[1].texte, 'Bonjour Bruno.\nDernier rappel pour l\'aspirateur d\'entretien.');
    assert.deepEqual(relances().map((l) => `${l.status}:${l.status_reason}`), ['skipped:creneau_suivant', 'sent:null']);
  });

  test('relances : sans coupure, les deux partent à leur heure, comme avant', async () => {
    creerBase({ jourMeme: true, regles: REGLES });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI, ecart: '10' });

    for (const hhmm of ['18:00', '18:05', '19:15', '20:30']) await t.tick(hhmm);
    assert.equal(t.envoyes.length, 3);
  });

  test('rappels de partiel : coupure jusqu\'à 20 h 35, seul le dernier part', async () => {
    creerBase({ jourMeme: true, regles: REGLES, bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    ouvrir((db) => marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: MARDI, performer: 'Bruno', declarant: 'Bruno', cle: 'done:vacuum_regular:c4', stamp: AT(MARDI, '17:00'), partiel: true
    }));

    const t = creerEmetteur({ jour: MARDI, ecart: '10' });

    await t.tick('17:55');
    assert.deepEqual(partiels().map((l) => l.not_before), ['18:00', '19:15', '20:30']);

    await t.tick('20:35');
    await t.tick('20:46');
    await t.tick('20:59');
    assert.equal(t.envoyes.length, 1);
    assert.equal(t.envoyes[0].texte, 'Bonjour Bruno.\nDernier rappel pour la partie d\'aspirateur qui reste. Ton passage est déjà compté.');
    assert.deepEqual(partiels().map((l) => l.status_reason), ['creneau_suivant', 'creneau_suivant', null]);
  });
});

// ============================================================
// 6. Le message final du lendemain n'est écarté que si le tour a eu des relances
// ============================================================

describe('6 : message final du lendemain', () => {
  test('fonction allumée en cours de tour (aucune relance) : le message final part', async () => {
    creerBase({ jourMeme: true, regles: REGLES });
    passage('2026-12-26');
    // Premier message parti trop tard pour qu'une relance soit due.
    planterPremier(MARDI, { statut: 'sent', envoye: AT(MARDI, '20:40') });

    const t = creerEmetteur({ jour: MARDI, hhmm: '20:45' });

    await t.tick('20:45');
    assert.equal(relances().length, 0);

    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 1, 'le message final part comme avant');
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'sent');
  });

  test('tour qui a eu des relances : le message final est écarté, même si la fonction est éteinte depuis', async () => {
    creerBase({ jourMeme: true, regles: REGLES });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    assert.equal(relances().length, 2);
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 3);

    sql("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'aspirateur_jour_meme'");
    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 3, 'jamais quatre messages');
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'skipped:relances_du_jour');
  });

  test('tour qui a eu des relances, fonction toujours allumée : le message final est écarté (comme avant)', async () => {
    creerBase({ jourMeme: true, regles: REGLES });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    for (const hhmm of ['18:00', '18:05', '19:15', '20:30']) await t.tick(hhmm);
    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 3);
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'skipped:relances_du_jour');
  });
});

// ============================================================
// 7. Dimanche : la répartition privée attend l'annonce au groupe
// ============================================================

describe('7 : dimanche, les répartitions privées partent après l\'annonce du groupe', () => {
  function monterDimanche(options = {}) {
    creerBase({ regroupement: true, cycle: '2026-12-27', ...options });
    planifierNm(`prod:annonce:${DIMANCHE}:g`, 'cleaning_announcement', DIMANCHE, { body: 'Grand ménage de la semaine, Bruno a la cuisine.' });
    planterVolets(DIMANCHE, { kinds: ['weekly_planning'] });

    for (const nom of ['Bruno', 'Chris']) {
      planifierNm(`prod:repartition:${DIMANCHE}:m${MEMBRE[nom]}`, 'cleaning_assignment', DIMANCHE, {
        membre: nom, body: `${nom}, voici ta part du grand ménage.`
      });
    }
  }

  test('10 h : rien ne part ; 10 h 05 : le groupe d\'abord, puis les deux répartitions', async () => {
    monterDimanche();

    const t = creerEmetteur({ jour: DIMANCHE });

    await t.tick('10:00');
    assert.deepEqual(t.envoyes, [], 'ni annonce ni répartition avant 10 h 05');
    assert.ok(Object.values(statutsNm()).every((s) => s === 'planned'), JSON.stringify(statutsNm()));

    await t.tick('10:05');
    assert.equal(t.envoyes.length, 3, JSON.stringify([statutsNm(), statutsOb(), t.lignes]));
    assert.equal(t.envoyes[0].jid, GROUP, 'le groupe lit l\'annonce avant les parts privées');
    assert.deepEqual(t.envoyes.slice(1).map((e) => e.jid).sort(), [JID[2], JID[3]]);
    assert.ok(Object.values(statutsNm()).every((s) => s === 'sent'));

    // Rejeu : rien de plus.
    await t.tick('10:05');
    await t.tick('10:10');
    assert.equal(t.envoyes.length, 3);
  });

  test('planning écarté par le choix du foyer : l\'annonce part seule à 10 h 05 et libère les répartitions', async () => {
    monterDimanche({ volets: 'veille' });

    const t = creerEmetteur({ jour: DIMANCHE });

    await t.tick('10:00');
    assert.deepEqual(t.envoyes, []);
    await t.tick('10:05');
    assert.equal(t.envoyes[0].jid, GROUP);
    assert.equal(t.envoyes.length, 3);
  });

  test('annonce écartée ou ambiguë : les répartitions ne sont plus retenues', async () => {
    for (const statut of ['skipped', 'ambiguous']) {
      monterDimanche();
      sql("UPDATE nm_delivery SET status = ? WHERE kind = 'cleaning_announcement'", statut);

      const t = creerEmetteur({ jour: DIMANCHE });

      await t.tick('10:05');
      assert.deepEqual(t.envoyes.map((e) => e.jid).filter((jid) => jid !== GROUP).sort(), [JID[2], JID[3]], statut);
    }
  });

  test('envoi au groupe non autorisé : les répartitions ne sont pas retenues', async () => {
    monterDimanche();

    const t = creerEmetteur({ jour: DIMANCHE, env: { HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'false' } });

    await t.tick('10:00');
    assert.deepEqual(t.envoyes.map((e) => e.jid).sort(), [JID[2], JID[3]]);
  });

  test('fonction éteinte : les répartitions partent à 10 h comme avant', async () => {
    monterDimanche({ regroupement: false });

    const t = creerEmetteur({ jour: DIMANCHE });

    await t.tick('10:00');
    assert.ok(t.envoyes.some((e) => e.jid === JID[2]) && t.envoyes.some((e) => e.jid === JID[3]));
  });

  test('simulation : l\'annonce simulée libère les répartitions, rien n\'est écrit dans les livraisons', async () => {
    monterDimanche();

    const t = creerEmetteur({ jour: DIMANCHE, env: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' } });

    await t.tick('10:05');
    await t.tick('10:05');
    assert.deepEqual(t.envoyes, []);
    assert.ok(Object.values(statutsNm()).every((s) => s === 'planned'));
    assert.equal(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'simulated' AND delivery_key LIKE 'prod:repartition:%'").length, 2);
  });
});

// ============================================================
// 8. Le plafond de trois messages ne compte pas un message regroupé contre ses propres lignes
// ============================================================

describe('8 : plafond quotidien et message regroupé', () => {
  function monter(avant) {
    creerBase({ regroupement: true });
    planterRetardEtTextiles('2026-12-26');

    const modeles = [
      ['ob:shutters:eve:2026-12-25:m2', 'shutters', 'calendar_reminder'],
      ['ob:vacuum_regular:nudge:2026-12-26:m2', 'vacuum_regular', 'turn_nudge'],
      ['ob:bins:retard:2026-12-26:m2', 'bins', 'turn_nudge']
    ].slice(0, avant);

    modeles.forEach(([cle, obligation, kind], i) => planifierOb({
      cle, obligation, kind, membre: 'Bruno', jour: '2026-12-26', notBefore: '10:00', stateRef: 'x', body: 'Un autre message.',
      statut: 'sent', messageId: `m-avant-${i}`, envoye: AT('2026-12-26', '09:30')
    }));
  }

  test('deux messages déjà partis : le message regroupé de deux lignes passe (il compte pour un)', async () => {
    monter(2);

    const t = creerEmetteur({ jour: '2026-12-26', hhmm: '10:00' });

    await t.tick('10:00');
    assert.equal(t.envoyes.length, 1, JSON.stringify(statutsOb()));
    assert.equal(t.envoyes[0].texte, 'Bonjour Bruno.\nRappel des textiles.\n\nÉcart de Bruno au lave-vaisselle.');
    assert.equal(statutsOb()['ob:laundry:nudge:2026-12-26:m2'], 'sent');
    assert.equal(statutsOb()['ob:dishwasher:retard:2026-12-26:m2'], 'sent');
  });

  test('trois messages déjà partis : le plafond tient, rien ne part', async () => {
    monter(3);

    const t = creerEmetteur({ jour: '2026-12-26', hhmm: '10:00' });

    await t.tick('10:00');
    await t.tick('10:05');
    assert.deepEqual(t.envoyes, []);
    assert.equal(statutsOb()['ob:laundry:nudge:2026-12-26:m2'], 'skipped:daily_cap');
  });
});

// ============================================================
// 10 et 11. Page de santé et page d'état
// ============================================================

describe('10 : la page de santé compte des messages, pas des lignes', () => {
  test('un message regroupé de deux lignes compte pour un envoi', async () => {
    monterMercredi();

    const t = creerEmetteur({ jour: MERCREDI_GM });

    await t.tick('18:00');
    assert.equal(t.envoyes.length, 1);

    const texte = ouvrir((db) => healthReport(db, { now: heure(MERCREDI_GM, '19:00'), days: 1 }));

    assert.match(texte, /Messages écrits par le bot de lui-même, 1 envoyé\./);
  });

  test('un message regroupé ambigu compte pour un envoi ambigu, en santé et en état', async () => {
    monterMercredi();

    const t = creerEmetteur({ jour: MERCREDI_GM, echec: () => true });

    await t.tick('18:00');
    assert.equal(statutsNm()[`prod:rappel:${MERCREDI_GM}:m3`], 'ambiguous:send_error:TimeoutError');

    const sante = ouvrir((db) => healthReport(db, { now: heure(MERCREDI_GM, '19:00'), days: 1 }));
    const etat = ouvrir((db) => statusReport(db, { now: heure(MERCREDI_GM, '19:00'), env: {} }));

    assert.match(sante, /Envois ambigus, jamais renvoyés, 1 \(0 au groupe, 1 en privé\)/);
    assert.match(etat, /Envois ambigus à régler, 1 \(0 au groupe, 1 en privé\)/);
  });

  test('sans regroupement, deux messages font deux envois', async () => {
    monterMercredi({ regroupement: false });

    const t = creerEmetteur({ jour: MERCREDI_GM });

    await t.tick('18:00');
    assert.equal(t.envoyes.length, 2);

    const texte = ouvrir((db) => healthReport(db, { now: heure(MERCREDI_GM, '19:00'), days: 1 }));

    assert.match(texte, /Messages écrits par le bot de lui-même, 2 envoyés\./);
  });
});

describe('11 : avertissement de la page d\'état quand une règle manque', () => {
  const ligne = (regles) => {
    creerBase({ jourMeme: true, regles });

    const texte = ouvrir((db) => statusReport(db, { now: heure(MARDI, '12:00'), env: {} }));

    assert.ok(!texte.includes(':'));

    return texte.split('\n').find((l) => l.startsWith('Aspirateur le jour même'));
  };

  test('une seule règle des relances manque : on dit ce qui ne change pas, pas « rien ne change »', () => {
    const semaine = ligne({ ...REGLES, aspirateur_relances_semaine: undefined });

    assert.match(semaine, /une règle manque \(aspirateur_relances_semaine\)/);
    assert.match(semaine, /pas de relances en semaine, le message du lendemain reste envoyé/);
    assert.ok(!semaine.includes('rien ne change'));

    const weekEnd = ligne({ ...REGLES, aspirateur_relances_week_end: undefined });

    assert.match(weekEnd, /pas de relances le week-end, le message du lendemain reste envoyé/);
    assert.ok(!weekEnd.includes('rien ne change'));
  });

  test('seule la règle du partiel manque : les relances marchent', () => {
    const partiel = ligne({ ...REGLES, aspirateur_rappels_partiel: undefined });

    assert.match(partiel, /une règle manque \(aspirateur_rappels_partiel\), pas de rappel après un passage partiel\./);
    assert.ok(!partiel.includes('rien ne change'));
    assert.ok(!partiel.includes('pas de relances'));
  });

  test('deux règles sur trois manquent : les deux effets sont dits', () => {
    const deux = ligne({ aspirateur_relances_week_end: REGLES.aspirateur_relances_week_end });

    assert.match(deux, /des règles manquent/);
    assert.match(deux, /pas de relances en semaine/);
    assert.match(deux, /pas de rappel après un passage partiel/);
    assert.ok(!deux.includes('rien ne change'));
  });

  test('aucune règle : rien ne change', () => {
    assert.match(ligne(null), /des règles manquent \(.*\), rien ne change\.$/);
  });

  test('toutes les règles présentes : aucune ligne', () => {
    creerBase({ jourMeme: true, regles: REGLES });
    assert.ok(!ouvrir((db) => statusReport(db, { now: heure(MARDI, '12:00'), env: {} })).includes('Aspirateur le jour même'));
  });
});

// ============================================================
// 12. Mes prochains rappels : « à 18 h, 19 h 15 et 20 h 30 »
// ============================================================

describe('12 : mes prochains rappels', () => {
  test('les heures de l\'aspirateur sont dites « à 18 h, 19 h 15 et 20 h 30 », pas « à partir de »', () => {
    creerBase({ jourMeme: true, regles: REGLES, bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);
    sql("UPDATE ob_delivery SET status = 'planned'");

    const lu = ouvrir((db) => lireProchainsRappels(db, { memberName: 'Bruno', now: heure(MARDI, '09:00'), configFile: OBLIGATIONS_FILE }));

    assert.match(lu.message, /mardi 29 décembre à 18 h, 19 h 15 et 20 h 30 pour ton tour d'aspirateur d'entretien/);
    assert.ok(!/à partir de 18 h, 19 h 15/.test(lu.message));
    // Les autres rappels gardent « à partir de » (une heure de départ, pas une liste).
    assert.match(lu.message, /à partir de 18 h pour les volets du lendemain/);
  });
});
