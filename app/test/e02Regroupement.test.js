// E02 story 2.6 : un seul message par personne et par moment (fonction « regroupement », éteinte par défaut).
//
// Ce fichier prouve :
//  A  les règles pures (moment, types regroupables, ordre, texte composé, refus) et la lecture du choix des volets ;
//  B  le transport : un seul message pour ce qui est dû au même destinataire au même moment, avec le texte exact,
//     le même message_id sur toutes les lignes, l'attente de la dernière heure du moment, la voie normale quand
//     le texte est refusé, l'envoi échoué (toutes les lignes ambiguës, aucun renvoi), le redémarrage pendant une
//     réservation, le mode simulation, le jour de fête ;
//  C  la fonction éteinte ne change rien (mêmes envois qu'avant) ;
//  D  le choix des volets (messages.volets) : planning, veille, les deux, règle absente ;
//  E  le plafond de trois messages par jour compte un message regroupé pour un.
// Les lecteurs (réactions, mémoire de conversation, boutons) sont dans la suite du fichier.
// Aucun réseau, numéros fictifs, aucune vraie base.

import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV, taskFingerprint } from '../src/productionOutboxSender.js';
import { loadObligationConfig } from '../src/obligations.js';
import { applyReaction } from '../src/reactionDone.js';
import { noteReaction } from '../src/reactionContext.js';
import { buildWeekContext } from '../src/conversationMemory.js';
import { withBundleDoneButtons } from '../src/doneButtons.js';
import { lireProchainsRappels } from '../src/prochainsRappels.js';
import { healthReport } from '../src/systemReport.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import {
  composerCorps, compositionRefusee, groupesDuJour, lignesDuMessage, momentDe, rangDe, regroupable, regroupementAllume, texteDuMessage
} from '../src/regroupement.js';
import { choixDesVolets, regleMessage, voletsEcartes } from '../src/reglesMessages.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const OBLIGATION_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8'));
const REMINDER_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_reminder_cases.json'), 'utf8'));

const RACINE = mkdtempSync(join(tmpdir(), 'hk-e02r-'));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const heure = (jour, hhmm = '18:00') => new Date(`${jour}T${hhmm}:00+01:00`);

// Deux cycles d'essai : celui du 13/12 (échéance samedi 19/12, jours de rappel en semaine) et celui du 27/12
// (échéance samedi 02/01, annonce du dimanche 27/12).
const CYCLES = {
  '2026-12-13': { echeance: '2026-12-19T12:00:00+01:00', cible: { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' } },
  '2026-12-27': { echeance: '2027-01-02T12:00:00+01:00', cible: { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' } }
};

let dir;
let dbFile;
let compteur = 0;
let cycleCourant = '2026-12-13';
const enregistre = {};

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

const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

// Base de production d'essai. regroupement : la fonction est allumée (sinon éteinte, comme en service).
// volets : choix du foyer lu dans l'instantané des règles (null : aucune règle). silence : jours de silence.
function creerBase({ regroupement = true, volets = null, cycle = '2026-12-13', silence = null, sansPresentation = [] } = {}) {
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
      : nom === 'aspirateur_jour_meme' ? false : nom !== 'silence_fetes' || silence !== null;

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

  const regles = {};

  if (volets) {
    regles.messages = { volets: { id: 'messages.volets', valeur: volets, depuis: '2026-12-01', pourquoi: 'Choix du foyer pour les volets' } };
  }

  if (silence) {
    regles.messages = {
      ...(regles.messages ?? {}),
      silence: { id: 'messages.silence', valeur: silence, depuis: '2026-12-01', pourquoi: 'Jours de fête sans message spontané' }
    };
  }

  if (Object.keys(regles).length) {
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
      VALUES (1, 'e0', ?, '2026-12-26T10:00:00.000Z', '{}')`).run(JSON.stringify(regles));
  }

  db.close();
}

const idsDe = (nom) => Object.entries(CYCLES[cycleCourant].cible).filter(([, n]) => n === nom)
  .map(([code]) => `cleaning:${cycleCourant}:${code}`).sort();

// Livraison du grand ménage. body : texte stocké (avec le prénom en tête, comme le préparateur).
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

// Lignes de volets de la fixture (veille et planning), telles que le préparateur les écrit.
function planterVolets(jour, { kinds = ['calendar_reminder', 'weekly_planning'] } = {}) {
  const cas = OBLIGATION_CASES.cases.find((c) => c.delivery_day === jour && c.overrides.length === 0);

  assert.ok(cas, `jour absent de la fixture ${jour}`);

  const cles = [];

  for (const entree of cas.deliveries.filter((e) => kinds.includes(e.kind))) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, created_at, updated_at)
         VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
    entree.delivery_key, entree.kind, entree.audience, entree.member ? MEMBRE[entree.member] : null, jour,
    entree.not_before, entree.state_ref, entree.body);
    cles.push(entree.delivery_key);
  }

  return { cles, deliveries: cas.deliveries };
}

// Écart de Bruno au lave-vaisselle (trois tours d'Alex) : une ligne retard_alert envoyable.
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

const statutsNm = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM nm_delivery ORDER BY delivery_key')
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);
const statutsOb = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);

function creerEmetteur({ jour, hhmm = '18:00', env = {}, echec = null } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu, options) => {
      if (echec && echec(jid, contenu)) {
        const erreur = new Error('échec simulé 33600000009');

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
      [RECIPIENT_GAP_ENV]: '0',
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

  return { emetteur, envoyes, lignes, horloge };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-e02r-base-'));
  enregistre.agreements = process.env.HOUSEKEEPER_AGREEMENTS_FILE;
  enregistre.initiative = process.env.HOUSEKEEPER_INITIATIVE_FILE;
  process.env.HOUSEKEEPER_AGREEMENTS_FILE = join(CONFIG_DIR, 'agreements.json');
  process.env.HOUSEKEEPER_INITIATIVE_FILE = join(CONFIG_DIR, 'initiative.json');
});

afterEach(async () => {
  for (const [nom, valeur] of [['HOUSEKEEPER_AGREEMENTS_FILE', enregistre.agreements], ['HOUSEKEEPER_INITIATIVE_FILE', enregistre.initiative]]) {
    if (valeur === undefined) delete process.env[nom];
    else process.env[nom] = valeur;
  }

  await rm(dir, { recursive: true, force: true });
});

// Jour d'essai du rappel en semaine : mercredi 16/12, cycle du 13/12. Chris ouvre les volets jeudi 17/12.
const MERCREDI = '2026-12-16';
const REPONSE_RAPPEL = 'Rappel du grand ménage.';
const RAPPEL_TEXTE = '🔔 Chris, petit rappel pour le grand ménage, tu t\'occupes des espaces communs, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce message.';

function monterMercredi(options = {}) {
  creerBase(options);
  planifierNm(`prod:rappel:${MERCREDI}:m3`, 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: RAPPEL_TEXTE });

  return planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
}

// ============================================================
// A. RÈGLES PURES
// ============================================================

describe('A : règles pures', () => {
  test('moment : matin avant 12 h, soir de 18 h à 18 h 59, sinon l\'heure seule', () => {
    assert.equal(momentDe('10:00'), 'matin');
    assert.equal(momentDe('10:05'), 'matin');
    assert.equal(momentDe('11:59'), 'matin');
    assert.equal(momentDe('12:00'), 'heure:12:00');
    assert.equal(momentDe('17:59'), 'heure:17:59');
    assert.equal(momentDe('18:00'), 'soir');
    assert.equal(momentDe('18:59'), 'soir');
    assert.equal(momentDe('19:00'), 'heure:19:00');
    assert.match(momentDe(undefined), /^heure:/);
  });

  test('types regroupables, et jamais présentation, échanges, remplacements ni aspirateur', () => {
    const membre = (kind, extra = {}) => ({ kind, audience: 'member', member_id: 2, ...extra });
    const groupe = (kind) => ({ kind, audience: 'group', member_id: null });

    for (const kind of ['cleaning_assignment', 'cleaning_reminder']) assert.equal(regroupable('nm_delivery', membre(kind)), true, kind);
    for (const kind of ['introduction', 'attestation_notice', 'verification_followup']) assert.equal(regroupable('nm_delivery', membre(kind)), false, kind);
    assert.equal(regroupable('nm_delivery', groupe('cleaning_announcement')), true);

    for (const kind of ['initiative', 'calendar_reminder', 'retard_alert']) assert.equal(regroupable('ob_delivery', membre(kind, { obligation: 'shutters' })), true, kind);
    assert.equal(regroupable('ob_delivery', membre('turn_nudge', { obligation: 'laundry' })), true);
    assert.equal(regroupable('ob_delivery', membre('turn_nudge', { obligation: 'vacuum_regular' })), false, 'aspirateur d\'entretien');
    assert.equal(regroupable('ob_delivery', groupe('weekly_planning')), true);

    for (const kind of ['agreement_request', 'agreement_result', 'replacement_request', 'replacement_group', 'replacement_result', 'replacement_closed']) {
      assert.equal(regroupable('ob_delivery', membre(kind)), false, kind);
    }

    assert.equal(regroupable('ob_delivery', groupe('replacement_group')), false);
    assert.equal(regroupable('nm_delivery', { kind: 'cleaning_assignment', audience: 'member', member_id: null }), false);
    assert.equal(regroupable('nm_delivery', null), false);
  });

  test('ordre des sujets : répartition, rappel, initiative, textiles, veille, retard ; au groupe, annonce puis planning', () => {
    const ligne = (table, kind, cle, extra = {}) => ({ table, row: { kind, audience: 'member', member_id: 2, delivery_key: cle, body: `Bruno, ${kind}.`, ...extra } });
    const lignes = [
      ligne('ob_delivery', 'retard_alert', 'e'), ligne('ob_delivery', 'calendar_reminder', 'd'), ligne('ob_delivery', 'turn_nudge', 'c'),
      ligne('ob_delivery', 'initiative', 'b'), ligne('nm_delivery', 'cleaning_reminder', 'a1'), ligne('nm_delivery', 'cleaning_assignment', 'a0')
    ];

    assert.equal(composerCorps(lignes, 'Bruno'),
      ['cleaning_assignment', 'cleaning_reminder', 'initiative', 'turn_nudge', 'calendar_reminder', 'retard_alert']
        .map((k) => `${k.charAt(0).toLocaleUpperCase('fr-FR')}${k.slice(1)}.`).join('\n\n'));
    assert.ok(rangDe('nm_delivery', { audience: 'group', kind: 'cleaning_announcement' }) < rangDe('ob_delivery', { audience: 'group', kind: 'weekly_planning' }));
  });

  test('refus du texte composé : plus de 1500 caractères, deux-points, vide', () => {
    assert.equal(compositionRefusee('Bonjour Bruno.\nUn texte.'), null);
    assert.equal(compositionRefusee('a'.repeat(1500)), null);
    assert.equal(compositionRefusee('a'.repeat(1501)), 'too_long');
    assert.equal(compositionRefusee('Voici : une liste'), 'colon');
    assert.equal(compositionRefusee('   '), 'invalid_body');
    assert.equal(compositionRefusee(null), 'invalid_body');
  });

  test('texte d\'un message regroupé : une seule salutation, jamais de texte qui salue déjà', () => {
    creerBase();

    const db = new DatabaseSync(dbFile);

    try {
      const privee = (body, kind = 'cleaning_reminder', table = 'nm_delivery') => ({ table, row: { kind, audience: 'member', member_id: 2, delivery_key: `k:${kind}`, body } });
      const accepte = texteDuMessage(db, [privee('🔔 Bruno, rappel A.'), privee('🪟 Bruno, demain volets.', 'calendar_reminder', 'ob_delivery')]);

      assert.deepEqual(accepte, { texte: 'Bonjour Bruno.\n🔔 Rappel A.\n\n🪟 Demain volets.' });
      assert.equal(texteDuMessage(db, [privee('Bonjour Bruno, déjà salué.'), privee('Autre.', 'initiative', 'ob_delivery')]).refus, 'salutation');
      assert.equal(texteDuMessage(db, [privee('Un texte : avec deux-points.'), privee('Autre.', 'initiative', 'ob_delivery')]).refus, 'colon');
      assert.equal(texteDuMessage(db, [privee('a'.repeat(1000)), privee('b'.repeat(1000), 'initiative', 'ob_delivery')]).refus, 'too_long');
    } finally {
      db.close();
    }
  });

  test('choix des volets : règle absente ou inconnue, les deux ; planning et veille écartent chacun leur message', () => {
    creerBase({ volets: null });
    let db = new DatabaseSync(dbFile);

    try {
      assert.equal(regleMessage(db, 'volets', MERCREDI), undefined);
      assert.equal(choixDesVolets(db, MERCREDI), 'planning_et_veille');
    } finally {
      db.close();
    }

    for (const [valeur, attendu] of [['planning', 'planning'], ['veille', 'veille'], ['planning_et_veille', 'planning_et_veille'], ['autre', 'planning_et_veille']]) {
      creerBase({ volets: valeur });
      db = new DatabaseSync(dbFile);

      try {
        assert.equal(choixDesVolets(db, MERCREDI), attendu, valeur);
      } finally {
        db.close();
      }
    }

    assert.equal(voletsEcartes('veille', 'weekly_planning'), true);
    assert.equal(voletsEcartes('veille', 'calendar_reminder'), false);
    assert.equal(voletsEcartes('planning', 'calendar_reminder'), true);
    assert.equal(voletsEcartes('planning', 'weekly_planning'), false);
    assert.equal(voletsEcartes('planning_et_veille', 'weekly_planning'), false);
    assert.equal(voletsEcartes('planning_et_veille', 'calendar_reminder'), false);
  });

  test('la fonction : sans ligne ou éteinte, jamais allumée ; sans table, fermée', () => {
    creerBase({ regroupement: false });
    let db = new DatabaseSync(dbFile);

    try {
      assert.equal(regroupementAllume(db), false);
      db.prepare("DELETE FROM sw_fonctions WHERE nom = 'regroupement'").run();
      assert.equal(regroupementAllume(db), false, 'sans ligne');
      db.exec('DROP TABLE sw_fonctions');
      assert.equal(regroupementAllume(db), false, 'sans table');
    } finally {
      db.close();
    }

    creerBase({ regroupement: true });
    db = new DatabaseSync(dbFile);

    try {
      assert.equal(regroupementAllume(db), true);
    } finally {
      db.close();
    }
  });

  test('groupes du jour : membre sans présentation jamais regroupé, un seul sujet jamais un groupe', () => {
    creerBase({ sansPresentation: ['Chris'] });
    planifierNm(`prod:rappel:${MERCREDI}:m3`, 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: RAPPEL_TEXTE });
    planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });

    const depart = (table, row) => (table === 'nm_delivery' ? '18:00' : row.not_before);
    let db = new DatabaseSync(dbFile);

    try {
      assert.deepEqual(groupesDuJour(db, MERCREDI, { depart, heure: '18:00' }), [], 'présentation pas encore faite');
    } finally {
      db.close();
    }

    sql("UPDATE hk_member_identity SET intro_sent_at = '2026-12-08T21:00:00+01:00' WHERE member_id = 3");
    db = new DatabaseSync(dbFile);

    try {
      const groupes = groupesDuJour(db, MERCREDI, { depart, heure: '18:00' });

      assert.equal(groupes.length, 1);
      assert.equal(groupes[0].lignes.length, 2);
      assert.equal(groupes[0].moment, 'soir');
      assert.equal(groupes[0].prete, true);
      assert.equal(groupesDuJour(db, MERCREDI, { depart, heure: '17:59' })[0].prete, false);
      assert.deepEqual(groupesDuJour(db, MERCREDI, { depart, heure: '18:00', membres: false }), [], 'messages privés non autorisés');
    } finally {
      db.close();
    }
  });
});

// ============================================================
// B. TRANSPORT
// ============================================================

describe('B : un seul message par personne et par moment', () => {
  test('rappel du grand ménage et veille des volets à 18 h : un seul message, texte exact, même message_id', async () => {
    const volets = monterMercredi();
    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });
    const resume = await emetteur.tick();

    assert.equal(envoyes.length, 1, JSON.stringify(statutsNm()) + JSON.stringify(statutsOb()));
    assert.equal(envoyes[0].jid, JID[3]);
    assert.equal(envoyes[0].texte, [
      'Bonjour Chris.',
      '🔔 Petit rappel pour le grand ménage, tu t\'occupes des espaces communs, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce rappel.',
      '',
      '🪟 Demain jeudi 17 décembre, c\'est à toi d\'ouvrir les volets.'
    ].join('\n'));
    assert.ok(!envoyes[0].texte.includes(':'), 'aucun deux-points');
    assert.equal(resume.regroupement.sent, 1);

    const nm = sql('SELECT status, message_id, sent_at FROM nm_delivery');
    const ob = sql('SELECT status, message_id, sent_at FROM ob_delivery');

    assert.equal(nm.length, 1);
    assert.equal(ob.length, volets.cles.length);
    assert.equal(nm[0].status, 'sent');
    assert.equal(ob[0].status, 'sent');
    assert.equal(nm[0].message_id, envoyes[0].messageId);
    assert.equal(ob[0].message_id, envoyes[0].messageId);
    assert.equal(nm[0].sent_at, ob[0].sent_at, 'même heure d\'envoi sur toutes les lignes');
    assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'reserved' AND reason = 'regroupe'").length === 1);
    assert.ok(sql("SELECT 1 FROM ob_delivery_log WHERE event = 'reserved' AND reason = 'regroupe'").length === 1);
    assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'sent'").length === 1);
    assert.ok(sql("SELECT 1 FROM ob_delivery_log WHERE event = 'sent'").length === 1);
  });

  test('idempotence : un deuxième passage n\'envoie rien et ne change rien', async () => {
    monterMercredi();
    await creerEmetteur({ jour: MERCREDI }).emetteur.tick();

    const avant = JSON.stringify([sql('SELECT * FROM nm_delivery'), sql('SELECT * FROM ob_delivery'), sql('SELECT * FROM nm_delivery_log'), sql('SELECT * FROM ob_delivery_log')]);
    const second = creerEmetteur({ jour: MERCREDI, hhmm: '18:05' });

    await second.emetteur.tick();
    await second.emetteur.tick();
    assert.deepEqual(second.envoyes, []);
    assert.equal(JSON.stringify([sql('SELECT * FROM nm_delivery'), sql('SELECT * FROM ob_delivery'), sql('SELECT * FROM nm_delivery_log'), sql('SELECT * FROM ob_delivery_log')]), avant);
  });

  test('fonction éteinte : deux messages comme avant, aucun message_id partagé', async () => {
    monterMercredi({ regroupement: false });

    const { emetteur, envoyes, lignes } = creerEmetteur({ jour: MERCREDI });
    const resume = await emetteur.tick();

    assert.equal(resume.regroupement, undefined, 'la passe n\'a pas tourné');
    assert.deepEqual(envoyes.map((e) => e.texte), [
      'Bonjour Chris.\n🔔 Petit rappel pour le grand ménage, tu t\'occupes des espaces communs, à faire d\'ici le samedi 19 décembre. Si c\'est déjà fait, ignore ce message.',
      'Bonjour Chris.\n🪟 Demain jeudi 17 décembre, c\'est à toi d\'ouvrir les volets.'
    ]);
    assert.notEqual(envoyes[0].messageId, envoyes[1].messageId);
    assert.ok(lignes.every((ligne) => !/regroup/.test(ligne)), 'rien du regroupement dans le journal');
  });

  test('retard et textiles à 10 h : un seul message ; l\'aspirateur d\'entretien part à part', async () => {
    creerBase({ cycle: '2026-12-13' });
    planterRetardEtTextiles('2026-12-26');
    planifierOb({
      cle: 'ob:vacuum_regular:nudge:2026-12-26:m2', obligation: 'vacuum_regular', kind: 'turn_nudge', membre: 'Bruno', jour: '2026-12-26',
      notBefore: '10:00', stateRef: 'Bruno|2026-12-23|first|passage', body: 'Rappel de l\'aspirateur.'
    });
    sql(`INSERT OR IGNORE INTO ob_events (id, event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
         VALUES (9001, 'done:vacuum_regular:fx9001', 'vacuum_regular', 'done', '2026-12-23', 'Alex', 'Alex', 'private', 'fx9001', '2026-12-23T09:00:00+01:00')`);

    const { emetteur, envoyes } = creerEmetteur({ jour: '2026-12-26', hhmm: '10:00' });

    await emetteur.tick();

    const textes = envoyes.map((e) => e.texte);

    assert.ok(textes.includes('Bonjour Bruno.\nRappel des textiles.\n\nÉcart de Bruno au lave-vaisselle.'), JSON.stringify([textes, statutsOb()]));
    assert.ok(textes.some((t) => /aspirateur/.test(t) && !/textiles|Écart/.test(t)), `l'aspirateur part seul ${JSON.stringify([textes, statutsOb()])}`);

    const etat = statutsOb();

    assert.equal(etat['ob:laundry:nudge:2026-12-26:m2'], 'sent');
    assert.equal(etat['ob:dishwasher:retard:2026-12-26:m2'], 'sent');

    const ids = sql('SELECT delivery_key, message_id FROM ob_delivery');
    const idsParCle = Object.fromEntries(ids.map((l) => [l.delivery_key, l.message_id]));

    assert.equal(idsParCle['ob:laundry:nudge:2026-12-26:m2'], idsParCle['ob:dishwasher:retard:2026-12-26:m2']);
    assert.notEqual(idsParCle['ob:vacuum_regular:nudge:2026-12-26:m2'], idsParCle['ob:laundry:nudge:2026-12-26:m2']);
  });

  test('dimanche : l\'annonce et le planning partent ensemble à 10 h 05, une seule salutation, des mentions', async () => {
    creerBase({ cycle: '2026-12-27' });
    planifierNm('prod:annonce:2026-12-27:g', 'cleaning_announcement', '2026-12-27', { body: 'Grand ménage de la semaine, Bruno a la cuisine.' });
    planterVolets('2026-12-27', { kinds: ['weekly_planning'] });

    const premier = creerEmetteur({ jour: '2026-12-27', hhmm: '10:00' });

    await premier.emetteur.tick();
    assert.deepEqual(premier.envoyes, [], 'l\'annonce attend le planning (10 h 05)');
    assert.equal(statutsNm()['prod:annonce:2026-12-27:g'], 'planned');
    assert.deepEqual(sql("SELECT 1 FROM nm_delivery_log WHERE event != 'planned'"), [], 'attendre n\'écrit rien');

    const second = creerEmetteur({ jour: '2026-12-27', hhmm: '10:05' });

    await second.emetteur.tick();
    assert.equal(second.envoyes.length, 1);
    assert.equal(second.envoyes[0].jid, GROUP);

    const { text, mentions } = second.envoyes[0].contenu;

    assert.equal(text.split('Bonjour').length - 1, 1, 'une seule salutation');
    assert.ok(text.startsWith('Bonjour à tous.\n'));
    assert.ok(text.includes('Grand ménage de la semaine'));
    assert.ok(text.includes('Volets cette semaine'));
    assert.ok(!text.includes(':'), 'aucun deux-points');
    assert.ok(Array.isArray(mentions) && mentions.length >= 2, 'les prénoms sont des mentions');
    assert.equal(statutsNm()['prod:annonce:2026-12-27:g'], 'sent');
    assert.ok(Object.values(statutsOb()).every((s) => s === 'sent'));
    assert.equal(sql('SELECT message_id FROM nm_delivery')[0].message_id, sql("SELECT message_id FROM ob_delivery WHERE kind = 'weekly_planning'")[0].message_id);
  });

  test('dimanche, planning écarté par le choix du foyer : l\'annonce part seule, un message', async () => {
    creerBase({ cycle: '2026-12-27', volets: 'veille' });
    planifierNm('prod:annonce:2026-12-27:g', 'cleaning_announcement', '2026-12-27', { body: 'Grand ménage de la semaine.' });
    planterVolets('2026-12-27', { kinds: ['weekly_planning'] });

    const { emetteur, envoyes } = creerEmetteur({ jour: '2026-12-27', hhmm: '10:05' });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].texte, 'Bonjour à tous.\nGrand ménage de la semaine.');
    assert.ok(Object.values(statutsOb()).every((s) => s === 'skipped:choix_du_foyer'), JSON.stringify(statutsOb()));

    // L'état du bot nomme la raison en français, sans deux-points.
    const db = new DatabaseSync(dbFile);

    try {
      const etat = healthReport(db, { now: heure('2026-12-27', '11:00') });

      assert.match(etat, /choix du foyer 1/);
      assert.ok(!etat.includes(':'));
    } finally {
      db.close();
    }
  });

  test('présentation pas encore faite : le membre n\'est jamais regroupé, la voie normale s\'applique', async () => {
    monterMercredi({ sansPresentation: ['Chris'] });

    const { emetteur } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();

    const nm = sql('SELECT message_id FROM nm_delivery');
    const ob = sql('SELECT message_id FROM ob_delivery');

    assert.ok(nm.every((l) => !ob.some((o) => o.message_id !== null && o.message_id === l.message_id)), 'aucun identifiant partagé');
  });

  test('texte trop long : messages séparés, comme sans regroupement', async () => {
    creerBase();
    planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
    planifierNm(`prod:rappel:${MERCREDI}:m3`, 'cleaning_reminder', MERCREDI, { membre: 'Chris', body: `${RAPPEL_TEXTE.slice(0, 40)} ${'x'.repeat(1400)}` });

    const { emetteur, envoyes, lignes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.equal(envoyes.length, 2);
    assert.notEqual(envoyes[0].messageId, envoyes[1].messageId);
    assert.ok(lignes.some((l) => /regroupement écarté/.test(l) && /too_long/.test(l)));
    // La même cause n'est dite qu'une fois par passage et par groupe.
    assert.equal(lignes.filter((l) => /regroupement écarté/.test(l)).length, 1);
  });

  test('une ligne qui ne passe pas ses contrôles reste planned : le message regroupé a besoin de deux lignes valides', async () => {
    monterMercredi();
    // La veille ne vaut plus : le titulaire a changé, elle sera écartée par sa voie normale.
    sql("UPDATE ob_delivery SET state_ref = 'autre|valeur'");

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].texte, `Bonjour Chris.\n${RAPPEL_TEXTE.replace('🔔 Chris, petit', '🔔 Petit')}`);
    assert.ok(Object.values(statutsOb()).every((s) => s.startsWith('skipped')), JSON.stringify(statutsOb()));
  });

  test('envoi échoué : toutes les lignes ambiguës, aucun renvoi', async () => {
    monterMercredi();

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI, echec: () => true });
    const resume = await emetteur.tick();

    assert.deepEqual(envoyes, []);
    assert.equal(resume.regroupement.ambiguous, 1);
    assert.ok(Object.values(statutsNm()).every((s) => s === 'ambiguous:send_error:TimeoutError'), JSON.stringify(statutsNm()));
    assert.ok(Object.values(statutsOb()).every((s) => s === 'ambiguous:send_error:TimeoutError'), JSON.stringify(statutsOb()));

    const suivant = creerEmetteur({ jour: MERCREDI, hhmm: '18:20' });

    await suivant.emetteur.tick();
    await suivant.emetteur.tick();
    assert.deepEqual(suivant.envoyes, [], 'jamais renvoyé');
  });

  test('redémarrage pendant une réservation : toutes les lignes ambiguës, rien n\'est renvoyé', async () => {
    monterMercredi();
    sql("UPDATE nm_delivery SET status = 'reserved', message_id = 'regroupe-1', reserved_at = '2026-12-16T17:00:00.000Z'");
    sql("UPDATE ob_delivery SET status = 'reserved', message_id = 'regroupe-1', reserved_at = '2026-12-16T17:00:00.000Z'");

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.ok(Object.values(statutsNm()).every((s) => s.startsWith('ambiguous')), JSON.stringify(statutsNm()));
    assert.ok(Object.values(statutsOb()).every((s) => s.startsWith('ambiguous')), JSON.stringify(statutsOb()));
  });

  test('mode simulation : rien ne part, une seule trace par ligne, rien de plus au passage suivant', async () => {
    monterMercredi();

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI, env: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' } });

    await emetteur.tick();
    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.ok(Object.values(statutsNm()).every((s) => s === 'planned'));
    assert.ok(Object.values(statutsOb()).every((s) => s === 'planned'));
    assert.equal(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'simulated' AND reason = 'would_send_bundle'").length, 1);
    assert.equal(sql("SELECT 1 FROM ob_delivery_log WHERE event = 'simulated' AND reason = 'would_send_bundle'").length, 1);
    assert.equal(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'simulated' AND reason = 'would_send'").length, 0, 'pas simulée une deuxième fois en ligne seule');
  });

  test('jour de fête : aucun regroupement, les messages se taisent comme avant', async () => {
    monterMercredi({ silence: [MERCREDI] });

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.ok(Object.values(statutsNm()).every((s) => s.startsWith('skipped')), JSON.stringify(statutsNm()));
  });

  test('écart entre deux messages : un message regroupé compte pour un seul, le suivant attend', async () => {
    monterMercredi();
    planifierOb({
      cle: 'ob:initiative:overdue_task:x:m3', obligation: 'initiative', kind: 'initiative', membre: 'Chris', jour: MERCREDI,
      notBefore: '19:00', stateRef: 'overdue_task|2026-12-13|common|Chris|2026-12-19', body: 'Une initiative.'
    });

    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI, env: { [RECIPIENT_GAP_ENV]: '10' } });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.equal(statutsOb()['ob:initiative:overdue_task:x:m3'], 'planned');
  });
});

// ============================================================
// D. CHOIX DES VOLETS
// ============================================================

describe('D : choix des volets (messages.volets)', () => {
  const CAS = [
    ['planning_et_veille', 'sent', 'les deux, comme avant'],
    ['veille', 'sent', 'la veille seule : le message de la veille part'],
    ['planning', 'skipped:choix_du_foyer', 'le planning seul : la veille est écartée'],
    [null, 'sent', 'règle absente : comme avant']
  ];

  for (const [valeur, attendu, nom] of CAS) {
    test(`veille des volets, choix ${valeur ?? 'absent'} : ${nom}`, async () => {
      creerBase({ volets: valeur });
      const { cles } = planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
      const { emetteur } = creerEmetteur({ jour: MERCREDI });

      await emetteur.tick();
      assert.equal(statutsOb()[cles[0]], attendu);
    });
  }

  test('fonction éteinte : le choix n\'a aucun effet, la veille part même avec « planning »', async () => {
    creerBase({ regroupement: false, volets: 'planning' });
    const { cles } = planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
    const { emetteur } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.equal(statutsOb()[cles[0]], 'sent');
  });

  test('planning du dimanche, choix planning ou les deux : il part ; choix veille : écarté', async () => {
    for (const [valeur, attendu] of [['planning', 'sent'], ['planning_et_veille', 'sent'], [null, 'sent'], ['veille', 'skipped:choix_du_foyer']]) {
      creerBase({ cycle: '2026-12-27', volets: valeur });

      const { cles } = planterVolets('2026-12-27', { kinds: ['weekly_planning'] });
      const { emetteur } = creerEmetteur({ jour: '2026-12-27', hhmm: '10:05' });

      await emetteur.tick();
      assert.equal(statutsOb()[cles[0]], attendu, String(valeur));
    }
  });
});

// ============================================================
// E. PLAFOND QUOTIDIEN
// ============================================================

describe('E : plafond de trois messages par jour', () => {
  // Messages déjà envoyés aujourd'hui à Chris : liste de [clé, identifiant du message].
  function dejaEnvoyes(lignes) {
    for (const [cle, messageId, kind, obligation] of lignes) {
      planifierOb({ cle, obligation, kind, membre: 'Chris', jour: MERCREDI, stateRef: 'x', statut: 'sent', messageId, envoye: `${MERCREDI}T09:00:00.000Z` });
    }
  }

  test('un message regroupé déjà envoyé (trois lignes) compte pour un : la veille des volets part', async () => {
    creerBase();
    // Quatre lignes, deux messages.
    dejaEnvoyes([
      ['ob:a:1', 'm-regroupe', 'turn_nudge', 'laundry'], ['ob:a:2', 'm-regroupe', 'initiative', 'initiative'],
      ['ob:a:3', 'm-regroupe', 'retard_alert', 'dishwasher'], ['ob:a:4', 'm-seul', 'retard_alert', 'bins']
    ]);

    const { cles } = planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.equal(statutsOb()[cles[0]], 'sent');
  });

  test('trois messages distincts déjà envoyés : le plafond écarte la veille', async () => {
    creerBase();
    dejaEnvoyes([
      ['ob:a:1', 'm1', 'turn_nudge', 'laundry'], ['ob:a:2', 'm2', 'initiative', 'initiative'], ['ob:a:3', 'm3', 'retard_alert', 'dishwasher']
    ]);

    const { cles } = planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });
    const { emetteur, envoyes } = creerEmetteur({ jour: MERCREDI });

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.equal(statutsOb()[cles[0]], 'skipped:daily_cap');
  });
});

// ============================================================
// F. LECTEURS D'UN MESSAGE REGROUPÉ (réactions, boutons, mémoire, prochains rappels)
// ============================================================

describe('F : lecteurs d\'un message regroupé', () => {
  const MESSAGE = 'BUNDLE-1';
  const CHRIS_MEMBRE = { member_id: 3, name: 'Chris' };
  const CONFIG = loadObligationConfig(OBLIGATIONS_FILE);

  // Message regroupé déjà envoyé à Chris : le rappel du grand ménage (tâches données) et la veille des volets.
  function monterEnvoye(tachesDuRappel) {
    monterMercredi();
    sql('UPDATE nm_delivery SET task_ids = ?', JSON.stringify(tachesDuRappel.map((code) => `cleaning:2026-12-13:${code}`)));
    sql("UPDATE nm_delivery SET status = 'sent', message_id = ?, sent_at = '2026-12-16T17:00:00.000Z'", MESSAGE);
    sql("UPDATE ob_delivery SET status = 'sent', message_id = ?, sent_at = '2026-12-16T17:00:00.000Z'", MESSAGE);
  }

  function reagir(jourHeure, extra = {}) {
    const db = new DatabaseSync(dbFile);

    try {
      db.exec('BEGIN IMMEDIATE');

      const resultat = applyReaction(db, {
        targetId: MESSAGE, emoji: '✅', member: CHRIS_MEMBRE, isGroup: false, messageKey: `react:${jourHeure}`,
        now: new Date(jourHeure), emojis: new Set(['✅']), config: CONFIG, ...extra
      });

      db.exec('COMMIT');

      return resultat;
    } finally {
      db.close();
    }
  }

  test('lignesDuMessage : les deux lignes du message, dans l\'ordre des sujets, fonction éteinte aussi', () => {
    for (const regroupement of [true, false]) {
      monterMercredi({ regroupement });
      sql("UPDATE nm_delivery SET status = 'sent', message_id = ?", MESSAGE);
      sql("UPDATE ob_delivery SET status = 'sent', message_id = ?", MESSAGE);

      const db = new DatabaseSync(dbFile);

      try {
        const lignes = lignesDuMessage(db, MESSAGE, ['sent']);

        assert.deepEqual(lignes.map((l) => l.table), ['nm_delivery', 'ob_delivery']);
        assert.deepEqual(lignesDuMessage(db, 'inconnu'), []);
        assert.deepEqual(lignesDuMessage(db, MESSAGE, ['planned']), []);
      } finally {
        db.close();
      }
    }
  });

  test('✅ sur un message regroupé, un seul candidat : la tâche est notée', () => {
    // La veille des volets est le 16/12 : une réaction ce jour-là ne vaut pas « fait » pour les volets (trop tôt).
    monterEnvoye(['common']);

    const resultat = reagir('2026-12-16T19:00:00+01:00');

    assert.equal(resultat.action, 'declared', JSON.stringify(resultat));
    assert.equal(sql("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-13:common'")[0].status, 'completed');
    assert.equal(sql("SELECT delivery_table FROM hk_reaction_declarations")[0].delivery_table, 'nm_delivery');
  });

  test('✅ sur un message regroupé, deux candidats : la question « laquelle » est posée, rien n\'est noté', () => {
    monterEnvoye(['common']);

    const resultat = reagir('2026-12-17T08:00:00+01:00');

    assert.equal(resultat.action, 'asked', JSON.stringify(resultat));
    assert.match(resultat.text, /Tu as encore .* à faire, laquelle de ces tâches as-tu terminée \?/);
    assert.equal(sql("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-13:common'")[0].status, 'pending');
  });

  test('✅ sur un message regroupé : le bouton d\'une des tâches du message note celle-là', () => {
    monterEnvoye(['common']);

    const resultat = reagir('2026-12-17T08:00:00+01:00', { choice: 'common' });

    assert.equal(resultat.action, 'declared', JSON.stringify(resultat));
    assert.equal(sql("SELECT status FROM tm_tasks WHERE id = 'cleaning:2026-12-13:common'")[0].status, 'completed');
  });

  test('un message regroupé inconnu ou adressé à un autre : ignoré', () => {
    monterEnvoye(['common']);

    assert.equal(reagir('2026-12-16T19:00:00+01:00', { targetId: 'AUTRE' }).reason, 'unknown_message');
    assert.equal(reagir('2026-12-16T19:00:00+01:00', { member: { member_id: 2, name: 'Bruno' } }).reason, 'not_recipient');
    assert.equal(reagir('2026-12-16T19:00:00+01:00', { isGroup: true }).reason, 'wrong_chat');
  });

  test('boutons : ceux de toutes les lignes du message, sans doublon', () => {
    monterEnvoye(['common', 'mop']);

    const db = new DatabaseSync(dbFile);

    try {
      const lignes = lignesDuMessage(db, MESSAGE, ['sent']);
      const contenu = withBundleDoneButtons(db, lignes, { text: 'Bonjour Chris.\nTexte.' }, { now: new Date('2026-12-16T19:00:00+01:00') });

      assert.deepEqual(contenu.doneButtons.map((b) => b.id), ['hk:done:common', 'hk:done:mop']);
      assert.equal(withBundleDoneButtons(db, [], { text: 'x' }).doneButtons, undefined);
    } finally {
      db.close();
    }

    sql("UPDATE sw_fonctions SET allumee = 0 WHERE nom = 'boutons'");

    const eteint = new DatabaseSync(dbFile);

    try {
      assert.equal(withBundleDoneButtons(eteint, lignesDuMessage(eteint, MESSAGE, ['sent']), { text: 'x' }).doneButtons, undefined);
    } finally {
      eteint.close();
    }
  });

  test('mémoire de la réaction : le texte du message entier, composé comme à l\'envoi', () => {
    monterEnvoye(['common']);

    const db = new DatabaseSync(dbFile);

    try {
      assert.equal(noteReaction(db, { targetId: MESSAGE, emoji: '✅', member: CHRIS_MEMBRE, isGroup: false, now: new Date('2026-12-16T19:00:00+01:00') }), 'added');

      const texte = db.prepare("SELECT text FROM hk_conversation_log WHERE msg_ref LIKE 'rea:%'").get().text;

      assert.match(texte, /Petit rappel pour le grand ménage/);
    } finally {
      db.close();
    }
  });

  test('mémoire de la semaine : une seule entrée pour le message regroupé, avec les deux sujets', () => {
    monterEnvoye(['common']);

    const db = new DatabaseSync(dbFile);

    try {
      const contexte = buildWeekContext(db, { isGroup: false, memberId: 3, nowMs: Date.parse('2026-12-16T20:00:00+01:00') });
      const lignes = contexte.text.split('\n').filter((ligne) => /rappel pour le grand ménage|ouvrir les volets/.test(ligne));

      assert.equal(lignes.length, 1, contexte.text);
      assert.match(lignes[0], /Petit rappel pour le grand ménage.*Demain jeudi 17 décembre, c'est à toi d'ouvrir les volets/);
    } finally {
      db.close();
    }
  });

  test('prochains rappels : avec le choix « planning » la veille des volets n\'est plus annoncée, fonction éteinte rien ne change', () => {
    const compte = (regroupement, volets) => {
      creerBase({ regroupement, volets });
      planterVolets(MERCREDI, { kinds: ['calendar_reminder'] });

      const db = new DatabaseSync(dbFile);

      try {
        return lireProchainsRappels(db, { memberName: 'Chris', now: new Date('2026-12-16T08:00:00+01:00'), configFile: OBLIGATIONS_FILE })
          .rappels.filter((r) => r.sujet === 'volets').length;
      } finally {
        db.close();
      }
    };

    const avant = compte(false, null);

    assert.ok(avant > 0, 'la veille des volets est annoncée sans le regroupement');
    assert.equal(compte(true, 'planning'), 0);
    assert.equal(compte(true, 'veille'), avant);
    assert.equal(compte(true, 'planning_et_veille'), avant);
    assert.equal(compte(true, null), avant);
    assert.equal(compte(false, 'planning'), avant, 'fonction éteinte : comme avant');
  });
});
