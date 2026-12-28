// E02 story 2.7 : les tours du quotidien ne harcèlent personne (fonction « aspirateur_jour_meme », éteinte par défaut).
//
// Ce fichier prouve :
//  A  les règles lues (heures des relances, nombre de rappels du partiel) et les textes ;
//  B  avant la bascule, le transport : trois messages le jour du tour (18 h, 19 h 15, 20 h 30 en semaine ; 10 h, 14 h,
//     18 h le week-end), rien le lendemain, rien de plus après une déclaration, un premier message tardif, un premier
//     message ambigu, aucun doublon, la fonction éteinte ou sans règle (comportement d'avant), un jour de fête ;
//  C  après la bascule : le tour ouvert écrit par le moteur, les rappels d'un passage partiel (trois au plus, le tour
//     reste compté), le partiel d'un témoin ou annulé, la personne absente ;
//  D  les lecteurs : bouton et réaction, « mes prochains rappels », page d'état.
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
import { createProductionOutboxSender, RECIPIENT_GAP_ENV } from '../src/productionOutboxSender.js';
import { KIND_OBLIGATIONS, OBLIGATION_KINDS, PRIVATE_ONLY_KINDS, expectedState } from '../src/obligationOutbox.js';
import {
  loadBaselines, loadEvents, loadObligationConfig, loadOverrides, loadSentNudges, loadVoidIds
} from '../src/obligations.js';
import { absencesPourCalcul } from '../src/absencesFonction.js';
import { toursDuMoteur } from '../src/tours/lecture.js';
import { marquerFaitQuotidien, annulerFaitQuotidien } from '../src/tours/service.js';
import { declarerAbsence } from '../src/tours/absences.js';
import { buttonChoices, initializeReactionDone } from '../src/reactionDone.js';
import { lireProchainsRappels } from '../src/prochainsRappels.js';
import { statusReport } from '../src/systemReport.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import {
  KIND_PARTIEL, KIND_RELANCE, PARTIEL_DERNIER_TEMPLATE, PARTIEL_TEMPLATE, RELANCE_DEUX_TEMPLATE, RELANCE_TROIS_TEMPLATE,
  aspirateurJourMemeAllume, heuresDeRelance, rappelsDePartiel, reglesManquantes, relancesActives, textePartiel, texteRelance
} from '../src/aspirateurJourMeme.js';
import { regroupable } from '../src/regroupement.js';
import { FICHIER_LECTURE, tourAspirateur } from './e03Helpers.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';

process.env.HOUSEKEEPER_TOURS_LECTURE = process.env.HOUSEKEEPER_TOURS_LECTURE || FICHIER_LECTURE;

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const RACINE = mkdtempSync(join(tmpdir(), 'hk-e02j-'));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const heure = (jour, hhmm) => new Date(`${jour}T${hhmm}:00+01:00`);
const AT = (jour, hhmm) => `${jour}T${hhmm}:00+01:00`;

// Mardi 29/12 (premier rappel à 18 h, échéance le mercredi) et samedi 02/01 (premier rappel à 10 h).
const MARDI = '2026-12-29';
const MERCREDI = '2026-12-30';
const SAMEDI = '2027-01-02';

const REGLES = {
  aspirateur_relances_semaine: ['19:15', '20:30'],
  aspirateur_relances_week_end: ['14:00', '18:00'],
  aspirateur_rappels_partiel: 3
};

const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

let dir;
let dbFile;
let compteur = 0;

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

// Base de production d'essai : trois membres présentés, toutes les fonctions allumées sauf « regroupement » et, sauf
// demande, « aspirateur_jour_meme » (éteinte, comme en service). regles : les règles de messages de l'instantané
// (un objet cle -> valeur, ou null pour aucune). bascule : le moteur des tours a écrit ses tours.
function creerBase({ jourMeme = true, regles = REGLES, bascule = false, silence = null } = {}) {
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
    const allumee = nom === 'regroupement' ? false
      : nom === 'aspirateur_jour_meme' ? jourMeme : nom !== 'silence_fetes' || silence !== null;

    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
      ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`).run(nom, allumee ? 1 : 0);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  const messages = {};

  for (const [cle, valeur] of Object.entries(regles ?? {})) messages[cle] = entree(cle, valeur);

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

// Passage noté de l'aspirateur (grand livre d'avant la bascule).
function passage(jour, performer = 'Alex') {
  sql(`INSERT INTO ob_events (event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
       VALUES (?, 'vacuum_regular', 'done', ?, ?, ?, 'private', ?, ?)`,
  `done:vacuum_regular:fx${jour}${performer}`, jour, performer, performer, `fx${jour}${performer}`, AT(jour, '09:00'));
}

// État que le planificateur attend pour le premier rappel du jour (le même calcul que l'envoi).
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

// Premier message du jour tel que le planificateur le prépare. statut : planned, ou sent (envoye : instant ISO).
function planterPremier(jour, { statut = 'planned', envoye = null, etape = 'first', membre = 'Bruno', stateRef = null } = {}) {
  const attendu = etatAttendu(jour);

  assert.ok(attendu, `un rappel est dû le ${jour}`);
  assert.equal(attendu.holder, membre);

  const reference = stateRef ?? attendu.stateRef.replace('|first|', `|${etape}|`).replace('|final|', `|${etape}|`);

  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
         preference_scope, priority, created_by, status, message_id, sent_at, created_at, updated_at)
       VALUES (?, 'vacuum_regular', 'turn_nudge', 'member', ?, ?, ?, ?, ?, 'vacuum_regular', 0, 'scheduler', ?, ?, ?, 'x', 'x')`,
  `ob:vacuum_regular:nudge:${jour}:m${MEMBRE[membre]}`, MEMBRE[membre], jour, estWeekEnd(jour) ? '10:00' : '18:00', reference,
  `${membre}, c'est ton tour d'aspirateur d'entretien.`, statut, statut === 'sent' ? `mid-${jour}` : null, envoye);
}

function creerEmetteur({ jour, hhmm = '17:55', ecart = '0', echec = null } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu, options) => {
      if (echec && echec(jid, contenu, horloge.valeur)) {
        const erreur = new Error('échec simulé');

        erreur.name = 'TimeoutError';
        throw erreur;
      }

      envoyes.push({ jid, texte: contenu.text, contenu, messageId: options?.messageId, temps: horloge.valeur.toISOString() });
    },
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
    announceFile: join(RACINE, 'announce.json'),
    digestConfigFile: join(CONFIG_DIR, 'digest.json'),
    groupParticipants: async () => Object.values(JID).map((id) => ({ id })),
    logger: { log: (...args) => lignes.push(args.join(' ')) }
  });

  return {
    emetteur, envoyes, lignes, horloge,
    // Un passage du transport à l'heure donnée du jour donné.
    async tick(hhmm, jour = null) {
      horloge.valeur = heure(jour ?? this.jour, hhmm);

      return emetteur.tick();
    },
    jour
  };
}

const statutsOb = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
    .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
);
const relances = () => sql(
  "SELECT delivery_key, delivery_day, not_before, status, status_reason, state_ref, created_by, member_id FROM ob_delivery WHERE kind = 'turn_relance' ORDER BY delivery_key"
);
const partiels = () => sql(
  "SELECT delivery_key, delivery_day, not_before, status, status_reason, state_ref, created_by, member_id FROM ob_delivery WHERE kind = 'turn_partial' ORDER BY delivery_key"
);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-e02j-base-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ============================================================
// A. RÈGLES ET TEXTES
// ============================================================

describe('A : règles lues et textes', () => {
  test('heures des relances, nombre de rappels : valeurs valides, jour de semaine et de week-end', () => {
    creerBase();
    ouvrir((db) => {
      assert.equal(aspirateurJourMemeAllume(db), true);
      assert.deepEqual(heuresDeRelance(db, MARDI), ['19:15', '20:30']);
      assert.deepEqual(heuresDeRelance(db, SAMEDI), ['14:00', '18:00']);
      assert.equal(rappelsDePartiel(db, MARDI), 3);
      assert.equal(relancesActives(db, MARDI), true);
      assert.deepEqual(reglesManquantes(db, MARDI), []);
    });
  });

  test('règles absentes ou invalides : aucune heure, fonction sans effet, avertissement', () => {
    const cas = [
      { nom: 'aucune règle', regles: null },
      { nom: 'heures hors de la fenêtre', regles: { ...REGLES, aspirateur_relances_semaine: ['09:00', '20:30'] } },
      { nom: 'heures dans le désordre', regles: { ...REGLES, aspirateur_relances_semaine: ['20:30', '19:15'] } },
      { nom: 'trois heures', regles: { ...REGLES, aspirateur_relances_semaine: ['19:00', '19:15', '20:30'] } },
      { nom: 'heure mal écrite', regles: { ...REGLES, aspirateur_relances_semaine: ['19h15', '20:30'] } },
      { nom: 'texte au lieu d\'une liste', regles: { ...REGLES, aspirateur_relances_semaine: '19:15' } }
    ];

    for (const { nom, regles } of cas) {
      creerBase({ regles });
      ouvrir((db) => {
        assert.equal(heuresDeRelance(db, MARDI), null, nom);
        assert.equal(relancesActives(db, MARDI), false, nom);
        assert.ok(reglesManquantes(db, MARDI).includes('aspirateur_relances_semaine'), nom);
      });
    }
  });

  test('nombre de rappels du partiel : plafonné à 3, refusé sous 1 ou non entier', () => {
    for (const [valeur, attendu] of [[1, 1], [2, 2], [3, 3], [5, 3], [0, null], [1.5, null], ['3', null]]) {
      creerBase({ regles: { ...REGLES, aspirateur_rappels_partiel: valeur } });
      ouvrir((db) => assert.equal(rappelsDePartiel(db, MARDI), attendu, String(valeur)));
    }
  });

  test('fonction sans ligne en base, ou éteinte : jamais active', () => {
    creerBase({ jourMeme: false });
    ouvrir((db) => {
      assert.equal(aspirateurJourMemeAllume(db), false);
      assert.equal(relancesActives(db, MARDI), false);
    });

    creerBase();
    sql("DELETE FROM sw_fonctions WHERE nom = 'aspirateur_jour_meme'");
    ouvrir((db) => assert.equal(aspirateurJourMemeAllume(db), false));
  });

  test('textes : sans deux-points ni date, prénom en tête, salutation ajoutée à l\'envoi', () => {
    const textes = [texteRelance(2, 'Bruno'), texteRelance(3, 'Bruno'), textePartiel(false, 'Bruno'), textePartiel(true, 'Bruno')];

    assert.equal(texteRelance(2, 'Bruno'), 'Bruno, l\'aspirateur d\'entretien est toujours à passer.');
    assert.equal(texteRelance(3, 'Bruno'), 'Bruno, dernier rappel pour l\'aspirateur d\'entretien.');
    assert.equal(textePartiel(false, 'Bruno'),
      'Bruno, il reste une partie de l\'aspirateur d\'entretien à finir. Ton passage est déjà compté, pas besoin de me prévenir.');
    assert.equal(textePartiel(true, 'Bruno'), 'Bruno, dernier rappel pour la partie d\'aspirateur qui reste. Ton passage est déjà compté.');

    for (const texte of [...textes, RELANCE_DEUX_TEMPLATE, RELANCE_TROIS_TEMPLATE, PARTIEL_TEMPLATE, PARTIEL_DERNIER_TEMPLATE]) {
      assert.ok(!texte.includes(':'), texte);
      assert.ok(!/\d/.test(texte), texte);
    }
  });

  test('les deux nouveaux types sont privés, suivent le rappel de l\'aspirateur, ne sont jamais regroupés', () => {
    for (const kind of [KIND_RELANCE, KIND_PARTIEL]) {
      assert.equal(OBLIGATION_KINDS[kind], 'reminders');
      assert.deepEqual(KIND_OBLIGATIONS[kind], ['vacuum_regular']);
      assert.ok(PRIVATE_ONLY_KINDS.includes(kind));
      assert.equal(regroupable('ob_delivery', { kind, audience: 'member', member_id: 2, obligation: 'vacuum_regular' }), false);
    }
  });
});

// ============================================================
// B. AVANT LA BASCULE : TROIS MESSAGES LE JOUR DU TOUR
// ============================================================

describe('B : trois messages le jour du tour, rien le lendemain', () => {
  test('en semaine : 18 h, 19 h 15 et 20 h 30, puis le message final du lendemain est écarté', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('17:55');
    assert.equal(t.envoyes.length, 0, 'avant l\'heure');

    await t.tick('18:00');
    assert.equal(t.envoyes.length, 1);
    assert.match(t.envoyes[0].texte, /^Bonjour Bruno\./);
    assert.equal(t.envoyes[0].jid, JID[2]);

    // Les relances sont préparées au passage suivant, aux heures des règles, après le premier message.
    await t.tick('18:05');
    assert.deepEqual(relances().map((l) => [l.delivery_key, l.delivery_day, l.not_before, l.status, l.created_by]), [
      [`ob:vacuum_regular:relance:${MARDI}:2:m2`, MARDI, '19:15', 'planned', 'agent'],
      [`ob:vacuum_regular:relance:${MARDI}:3:m2`, MARDI, '20:30', 'planned', 'agent']
    ]);
    assert.ok(relances().every((l) => l.state_ref === etatAttendu(MARDI).stateRef));
    assert.equal(t.envoyes.length, 1);

    await t.tick('19:14');
    assert.equal(t.envoyes.length, 1);

    await t.tick('19:15');
    assert.equal(t.envoyes.length, 2);
    assert.equal(t.envoyes[1].texte, 'Bonjour Bruno.\nL\'aspirateur d\'entretien est toujours à passer.');

    await t.tick('20:30');
    assert.equal(t.envoyes.length, 3);
    assert.equal(t.envoyes[2].texte, 'Bonjour Bruno.\nDernier rappel pour l\'aspirateur d\'entretien.');
    assert.ok(t.envoyes.every((e) => !e.texte.includes(':') && e.jid === JID[2]));

    // Trois messages, pas un de plus, même en repassant tout le soir.
    for (const hhmm of ['20:35', '20:50', '20:59']) await t.tick(hhmm);
    assert.equal(t.envoyes.length, 3);
    assert.equal(relances().length, 2);

    // Le lendemain, l'étape « final » préparée par le planificateur n'est plus envoyée.
    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    await t.tick('18:05', MERCREDI);
    await t.tick('19:15', MERCREDI);
    assert.equal(t.envoyes.length, 3, 'rien le lendemain');
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'skipped:relances_du_jour');
    assert.equal(relances().length, 2, 'aucune relance le lendemain');
  });

  test('le week-end : 10 h, 14 h et 18 h', async () => {
    creerBase();
    passage('2026-12-30');
    planterPremier(SAMEDI);

    const t = creerEmetteur({ jour: SAMEDI, hhmm: '09:55' });

    await t.tick('10:00');
    await t.tick('10:05');
    assert.deepEqual(relances().map((l) => [l.not_before, l.status]), [['14:00', 'planned'], ['18:00', 'planned']]);
    await t.tick('13:59');
    assert.equal(t.envoyes.length, 1);
    await t.tick('14:00');
    assert.equal(t.envoyes.length, 2);
    await t.tick('18:00');
    assert.equal(t.envoyes.length, 3);
    await t.tick('20:00');
    assert.equal(t.envoyes.length, 3);
  });

  test('un premier message parti à 19 h 20 : seule la relance de 20 h 30 est préparée', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:20' });

    await t.tick('19:20');
    assert.equal(t.envoyes.length, 1);
    await t.tick('19:25');
    assert.deepEqual(relances().map((l) => [l.delivery_key, l.not_before]), [[`ob:vacuum_regular:relance:${MARDI}:3:m2`, '20:30']]);
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 2);
    assert.match(t.envoyes[1].texte, /Dernier rappel/);
  });

  test('un seul passage du transport par jour sans doublon : rejouer ne crée ni n\'envoie rien de plus', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    for (const hhmm of ['18:00', '18:05', '18:05', '18:06']) await t.tick(hhmm);

    const avant = JSON.stringify(sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key'));
    const journal = sql('SELECT COUNT(*) AS n FROM ob_delivery_log')[0].n;

    await t.tick('18:07');
    await t.tick('18:07');
    assert.equal(JSON.stringify(sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')), avant);
    assert.equal(sql('SELECT COUNT(*) AS n FROM ob_delivery_log')[0].n, journal);
    assert.equal(relances().length, 2);

    // Un second émetteur (redémarrage) ne crée rien non plus.
    const t2 = creerEmetteur({ jour: MARDI, hhmm: '18:10' });

    await t2.tick('18:10');
    assert.equal(relances().length, 2);
    assert.equal(t2.envoyes.length, 0);
  });

  test('une déclaration après le premier message : aucune relance ne part, rien ne se perd', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    assert.equal(relances().length, 2);

    passage(MARDI, 'Bruno');
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 1);
    assert.deepEqual(relances().map((l) => `${l.status}:${l.status_reason}`), ['skipped:state_changed', 'skipped:state_changed']);
  });

  test('une relance dont le premier message n\'est pas parti est écartée (premier_message_absent)', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, created_at, updated_at)
         VALUES (?, 'vacuum_regular', 'turn_relance', 'member', 2, ?, '19:15', ?, 'Bruno, l''aspirateur d''entretien est toujours à passer.',
           'agent', 'planned', 'x', 'x')`, `ob:vacuum_regular:relance:${MARDI}:2:m2`, MARDI, etatAttendu(MARDI).stateRef);

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:15' });

    sql("UPDATE ob_delivery SET status = 'skipped', status_reason = 'x' WHERE kind = 'turn_nudge'");
    await t.tick('19:15');
    assert.equal(t.envoyes.length, 0);
    assert.equal(relances()[0].status_reason, 'premier_message_absent');
  });

  test('un premier message ambigu : les relances sont préparées mais attendent (écart de dix minutes, jamais de renvoi)', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI, ecart: '10', echec: (jid, contenu, temps) => temps.toISOString() === heure(MARDI, '18:00').toISOString() });

    await t.tick('18:00');
    assert.equal(t.envoyes.length, 0);
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MARDI}:m2`], 'ambiguous:send_error:TimeoutError');

    await t.tick('18:05');
    assert.equal(relances().length, 2);
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 0, 'un envoi ambigu bloque les suivants jusqu\'à décision');
    assert.ok(relances().every((l) => l.status === 'planned'));
  });

  test('les relances sont hors du plafond de trois messages par jour, et le plafond ne les compte pas', async () => {
    creerBase();
    passage('2026-12-26');
    planterPremier(MARDI);

    // Trois autres messages déjà partis aujourd'hui pour Bruno : le plafond de trois est atteint.
    for (const [i, obligation, kind] of [[1, 'bins', 'retard_alert'], [2, 'laundry', 'turn_nudge'], [3, 'shutters', 'calendar_reminder']]) {
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
             created_by, status, message_id, sent_at, created_at, updated_at)
           VALUES (?, ?, ?, 'member', 2, ?, '10:00', 'x', 'Un autre message.', 'scheduler', 'sent', ?, ?, 'x', 'x')`,
      `ob:autre:${i}`, obligation, kind, MARDI, `m-autre-${i}`, AT(MARDI, '12:00'));
    }

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MARDI}:m2`], 'skipped:daily_cap', 'le premier message subit le plafond comme avant');

    // Un premier message parti hors plafond (réponse à un ✅ par exemple) : les relances ne sont pas arrêtées par lui.
    sql("UPDATE ob_delivery SET status = 'sent', status_reason = NULL, message_id = 'mid-premier', sent_at = ? WHERE kind = 'turn_nudge' AND delivery_key LIKE 'ob:vacuum_regular:%'", AT(MARDI, '18:00'));
    await t.tick('18:05');
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 2, 'les deux relances partent malgré les trois messages du jour');
  });

  test('fonction éteinte : rien ne change, le message final du lendemain part comme avant, aucune ligne nouvelle', async () => {
    creerBase({ jourMeme: false });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 1);
    assert.equal(relances().length + partiels().length, 0);

    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 2, 'le message final part comme avant');
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'sent');
  });

  test('fonction allumée sans règle : même comportement qu\'éteinte, et la page d\'état avertit', async () => {
    creerBase({ regles: null });
    passage('2026-12-26');
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 1);
    assert.equal(relances().length, 0);

    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 2, 'le message final part, rien n\'a changé');

    const texte = ouvrir((db) => statusReport(db, { now: heure(MARDI, '12:00'), env: {} }));

    assert.match(texte, /Aspirateur le jour même, la fonction est allumée mais des règles manquent/);
    assert.ok(!texte.includes(':'));
  });

  test('page d\'état : aucun avertissement quand les règles sont là ou la fonction éteinte', () => {
    for (const options of [{}, { jourMeme: false, regles: null }]) {
      creerBase(options);

      const texte = ouvrir((db) => statusReport(db, { now: heure(MARDI, '12:00'), env: {} }));

      assert.ok(!texte.includes('Aspirateur le jour même'), JSON.stringify(options));
    }
  });

  test('jour de fête : aucune relance préparée', async () => {
    creerBase({ silence: [MARDI] });
    passage('2026-12-26');
    planterPremier(MARDI, { statut: 'sent', envoye: AT(MARDI, '18:00') });

    const t = creerEmetteur({ jour: MARDI, hhmm: '18:05' });

    await t.tick('18:05');
    await t.tick('19:15');
    assert.equal(relances().length, 0);
    assert.equal(t.envoyes.length, 0);
  });

  test('un rappel des textiles ou un autre tour n\'est jamais relancé', async () => {
    creerBase();
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, message_id, sent_at, created_at, updated_at)
         VALUES (?, 'laundry', 'turn_nudge', 'member', 2, ?, '10:00', 'Bruno|2027-01-02', 'Bruno, les textiles.', 'scheduler', 'sent', 'mt', ?, 'x', 'x')`,
    `ob:laundry:nudge:${SAMEDI}:m2`, SAMEDI, AT(SAMEDI, '10:00'));

    const t = creerEmetteur({ jour: SAMEDI, hhmm: '10:05' });

    await t.tick('10:05');
    await t.tick('14:00');
    assert.equal(relances().length, 0);
    assert.equal(t.envoyes.length, 0);
  });
});

// ============================================================
// C. APRÈS LA BASCULE : TOUR OUVERT ET PASSAGE PARTIEL
// ============================================================

describe('C : après la bascule', () => {
  function monter(options = {}) {
    creerBase({ bascule: true, ...options });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);
  }

  const declarer = ({ partiel = true, performer = 'Bruno', declarant = performer, cle = 'done:vacuum_regular:t1', stamp = AT(MARDI, '19:00') } = {}) =>
    ouvrir((db) => marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: MARDI, performer, declarant, cle, stamp, partiel
    }));

  test('le tour ouvert du moteur : trois messages le jour du tour, rien le lendemain', async () => {
    monter();

    const t = creerEmetteur({ jour: MARDI });

    for (const hhmm of ['18:00', '18:05', '19:15', '20:30']) await t.tick(hhmm);
    assert.equal(t.envoyes.length, 3);
    assert.equal(t.envoyes[0].jid, JID[2]);

    planterPremier(MERCREDI, { etape: 'final' });
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 3);
    assert.equal(statutsOb()[`ob:vacuum_regular:nudge:${MERCREDI}:m2`], 'skipped:relances_du_jour');
  });

  test('passage partiel déclaré à 19 h 00 : trois rappels au plus (ce soir 20 h 30, demain 18 h et 19 h 15), le tour reste compté', async () => {
    monter();

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    assert.equal(relances().length, 2);

    const resultat = declarer();

    assert.equal(resultat.doublon, false);
    assert.equal(sql("SELECT etat FROM tr_tours WHERE tache = 'aspirateur'")[0].etat, 'partiel');

    await t.tick('19:05');
    // Au moins une heure après la déclaration : 19 h 15 est trop près, le premier rappel est à 20 h 30.
    assert.deepEqual(partiels().map((l) => [l.delivery_key, l.delivery_day, l.not_before, l.status, l.created_by, l.member_id]), [
      [`ob:vacuum_regular:partiel:${MARDI}:1:m2`, MARDI, '20:30', 'planned', 'agent', 2],
      [`ob:vacuum_regular:partiel:${MARDI}:2:m2`, MERCREDI, '18:00', 'planned', 'agent', 2],
      [`ob:vacuum_regular:partiel:${MARDI}:3:m2`, MERCREDI, '19:15', 'planned', 'agent', 2]
    ]);
    assert.ok(partiels().every((l) => l.state_ref === 'partiel|1|done:vacuum_regular:t1'));

    await t.tick('19:15');
    assert.equal(t.envoyes.length, 1, 'rien à 19 h 15, quinze minutes après la déclaration');

    await t.tick('20:30');
    assert.equal(t.envoyes.length, 2);
    assert.equal(t.envoyes[1].texte,
      'Bonjour Bruno.\nIl reste une partie de l\'aspirateur d\'entretien à finir. Ton passage est déjà compté, pas besoin de me prévenir.');

    // Les relances du soir sont écartées : la déclaration les remplace.
    assert.deepEqual(relances().map((l) => `${l.status}:${l.status_reason}`), ['skipped:state_changed', 'skipped:state_changed']);

    // Le lendemain, le deuxième rappel à 18 h puis le troisième et dernier à 19 h 15, puis plus rien.
    await t.tick('18:00', MERCREDI);
    assert.equal(t.envoyes.length, 3);
    assert.equal(t.envoyes[2].texte, t.envoyes[1].texte);

    await t.tick('19:15', MERCREDI);
    assert.equal(t.envoyes.length, 4);
    assert.equal(t.envoyes[3].texte,
      'Bonjour Bruno.\nDernier rappel pour la partie d\'aspirateur qui reste. Ton passage est déjà compté.');

    for (const hhmm of ['20:30', '20:59']) await t.tick(hhmm, MERCREDI);
    assert.equal(t.envoyes.length, 4, 'jamais un quatrième');
    assert.equal(partiels().length, 3);
    assert.ok(t.envoyes.every((e) => !e.texte.includes(':')));

    // Le tour reste compté, aucune écriture dans les tours.
    assert.equal(sql("SELECT etat FROM tr_tours WHERE tache = 'aspirateur'")[0].etat, 'partiel');
    assert.equal(sql("SELECT COUNT(*) AS n FROM tr_tours WHERE tache = 'aspirateur'")[0].n, 1);
  });

  test('un partiel déclaré après 20 h 30 : le soir est passé, rappels le lendemain seulement', async () => {
    monter();
    declarer({ stamp: AT(MARDI, '20:45') });

    const t = creerEmetteur({ jour: MARDI, hhmm: '20:50' });

    await t.tick('20:50');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MERCREDI, '18:00'], [MERCREDI, '19:15'], [MERCREDI, '20:30']]);
    assert.equal(t.envoyes.length, 0);
  });

  test('un partiel déclaré par un témoin, ou par un autre que le titulaire sans témoin : aucun rappel au titulaire', async () => {
    monter();
    declarer({ performer: 'Bruno', declarant: 'Chris' });

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:05' });

    await t.tick('19:05');
    assert.equal(partiels().length, 0);
  });

  test('un partiel annulé : aucun rappel, et ceux déjà préparés sont écartés', async () => {
    monter();

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:05' });
    const resultat = declarer();

    await t.tick('19:05');
    assert.equal(partiels().length, 3);

    ouvrir((db) => annulerFaitQuotidien(db, { evenementVue: resultat.evenementId, memberName: 'Bruno', role: 'auteur', stamp: AT(MARDI, '19:10') }));
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 0);
    assert.ok(partiels().every((l) => l.status === 'skipped' || l.status === 'planned'));
    assert.equal(partiels().filter((l) => l.status === 'skipped').every((l) => l.status_reason === 'state_changed'), true);
    assert.equal(partiels().filter((l) => l.delivery_day === MARDI).every((l) => l.status === 'skipped'), true);

    // Une autre déclaration annulée dès le départ n'en prépare aucun.
    const t2 = creerEmetteur({ jour: MARDI, hhmm: '19:20' });

    await t2.tick('19:20');
    assert.equal(partiels().length, 3, 'rien de nouveau');
  });

  test('l\'aspirateur du grand ménage compté pour l\'entretien n\'est pas un passage partiel du quotidien', async () => {
    monter();
    sql(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, etat, origine)
         VALUES ('gm:2026-12-27:vacuum_deep', 'vacuum_deep', 'grand ménage', ?, 2, 'partiel', 'import')`, MARDI);

    const gm = sql("SELECT id FROM tr_tours WHERE tache = 'vacuum_deep'")[0].id;

    sql("UPDATE tr_tours SET etat = 'partiel', lie_a_tour_id = ? WHERE tache = 'aspirateur'", gm);
    sql(`INSERT INTO tr_evenements (foyer_id, tour_id, action, acteur_id, le, source, motif, cle)
         SELECT 1, id, 'partiel', 2, ?, 'private', '{}', 'gm:2026-12-27:vacuum_deep:aspirateur' FROM tr_tours WHERE tache = 'aspirateur'`, AT(MARDI, '19:00'));

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:05' });

    await t.tick('19:05');
    assert.equal(partiels().length, 0);
  });

  test('fonction éteinte, ou règle du partiel absente : aucun rappel de partiel', async () => {
    for (const options of [{ jourMeme: false }, { regles: { aspirateur_relances_semaine: ['19:15', '20:30'], aspirateur_relances_week_end: ['14:00', '18:00'] } }]) {
      monter(options);
      declarer();

      const t = creerEmetteur({ jour: MARDI, hhmm: '19:05' });

      await t.tick('19:05');
      assert.equal(partiels().length, 0, JSON.stringify(options));
    }
  });

  test('un jour de fête : aucun rappel de partiel ce jour-là, ni le lendemain s\'il est de fête', async () => {
    monter({ silence: [MERCREDI] });
    declarer();

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:05' });

    await t.tick('19:05');
    assert.deepEqual(partiels().map((l) => [l.delivery_day, l.not_before]), [[MARDI, '20:30']]);
  });

  test('une personne absente ce jour-là ne reçoit ni relance ni rappel de partiel', async () => {
    monter();

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');
    assert.equal(relances().length, 2);

    ouvrir((db) => declarerAbsence(db, {
      membreId: 2, debut: MARDI, fin: MARDI, cle: 'abs-essai', stamp: AT(MARDI, '18:30'), aujourdhui: MARDI
    }));
    await t.tick('19:15');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 1);
    assert.deepEqual(relances().map((l) => `${l.status}:${l.status_reason}`), ['skipped:absent', 'skipped:absent']);
  });

  test('un rappel de partiel passe l\'écart de dix minutes et les contrôles d\'identité comme les autres messages', async () => {
    monter();
    declarer();
    sql('UPDATE hk_member_identity SET private_delivery_enabled = 0 WHERE member_id = 2');

    const t = creerEmetteur({ jour: MARDI, hhmm: '19:05', ecart: '10' });

    await t.tick('19:05');
    await t.tick('20:30');
    assert.equal(t.envoyes.length, 0);
    assert.equal(partiels()[0].status_reason, 'private_delivery_disabled');
  });
});

// ============================================================
// D. LECTEURS
// ============================================================

describe('D : lecteurs', () => {
  test('✅ ou bouton sur une relance comme sur le rappel du tour, rien sur un rappel de partiel', async () => {
    creerBase({ bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    for (const hhmm of ['18:00', '18:05', '19:15']) await t.tick(hhmm);

    const premier = sql("SELECT * FROM ob_delivery WHERE kind = 'turn_nudge'")[0];
    const relance = sql("SELECT * FROM ob_delivery WHERE kind = 'turn_relance' AND status = 'sent'")[0];

    assert.ok(relance, 'une relance est partie');

    const maintenant = heure(MARDI, '19:20');
    const dePremier = ouvrir((db) => buttonChoices(db, { table: 'ob_delivery', row: premier, now: maintenant }));
    const deRelance = ouvrir((db) => buttonChoices(db, { table: 'ob_delivery', row: relance, now: maintenant }));

    assert.ok(dePremier.length > 0, 'le rappel du tour propose un bouton');
    assert.deepEqual(deRelance, dePremier);

    ouvrir((db) => marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: MARDI, performer: 'Bruno', declarant: 'Bruno', cle: 'done:vacuum_regular:p1', stamp: AT(MARDI, '19:30'), partiel: true
    }));
    await t.tick('19:35');

    const partiel = sql("SELECT * FROM ob_delivery WHERE kind = 'turn_partial'")[0];

    assert.deepEqual(ouvrir((db) => buttonChoices(db, { table: 'ob_delivery', row: partiel, now: heure(MARDI, '20:00') })), []);
  });

  test('mes prochains rappels : fonction allumée, trois heures le jour du tour et rien le lendemain', () => {
    creerBase({ bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);
    sql("UPDATE ob_delivery SET status = 'planned'");

    const lu = ouvrir((db) => lireProchainsRappels(db, { memberName: 'Bruno', now: heure(MARDI, '09:00'), configFile: OBLIGATIONS_FILE }));
    const aspirateur = lu.rappels.filter((r) => r.sujet === 'aspirateur');

    assert.deepEqual(aspirateur.map((r) => [r.jour, r.heures]), [[MARDI, ['18:00', '19:15', '20:30']]]);
    assert.match(lu.message, /mardi 29 décembre à 18 h, 19 h 15 et 20 h 30 pour ton tour d'aspirateur d'entretien/);
    assert.ok(!lu.message.includes('dernier rappel'));
    assert.ok(!lu.message.includes('sans heure fixe'));
  });

  test('mes prochains rappels : fonction éteinte, comme avant (sans heure fixe, rappel final le lendemain)', () => {
    creerBase({ bascule: true, jourMeme: false });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);
    sql("UPDATE ob_delivery SET status = 'planned'");

    const lu = ouvrir((db) => lireProchainsRappels(db, { memberName: 'Bruno', now: heure(MARDI, '09:00'), configFile: OBLIGATIONS_FILE }));

    assert.deepEqual(lu.rappels.filter((r) => r.sujet === 'aspirateur').map((r) => [r.jour, r.heure, r.etape]), [
      [MARDI, null, 'first'], [MERCREDI, null, 'final']
    ]);
    assert.match(lu.message, /sans heure fixe/);
  });

  test('mes prochains rappels : après le premier message, les relances préparées restent annoncées', async () => {
    creerBase({ bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    await t.tick('18:05');

    const lu = ouvrir((db) => lireProchainsRappels(db, { memberName: 'Bruno', now: heure(MARDI, '18:10'), configFile: OBLIGATIONS_FILE }));

    assert.deepEqual(lu.rappels.filter((r) => r.sujet === 'aspirateur').map((r) => [r.jour, r.heures]), [[MARDI, ['19:15', '20:30']]]);
    assert.match(lu.message, /mardi 29 décembre à 19 h 15 et 20 h 30 pour ton tour d'aspirateur d'entretien/);
  });

  test('mes prochains rappels : un passage partiel annonce ce qui reste, sans prénom ni deux-points', async () => {
    creerBase({ bascule: true });
    ouvrir((db) => tourAspirateur(db, 'Bruno', MARDI));
    planterPremier(MARDI);

    const t = creerEmetteur({ jour: MARDI });

    await t.tick('18:00');
    ouvrir((db) => marquerFaitQuotidien(db, {
      obligation: 'vacuum_regular', jour: MARDI, performer: 'Bruno', declarant: 'Bruno', cle: 'done:vacuum_regular:p2', stamp: AT(MARDI, '19:00'), partiel: true
    }));
    await t.tick('19:05');

    const lu = ouvrir((db) => lireProchainsRappels(db, { memberName: 'Bruno', now: heure(MARDI, '19:10'), configFile: OBLIGATIONS_FILE }));

    assert.deepEqual(lu.rappels.filter((r) => r.sujet === 'aspirateur').map((r) => [r.jour, r.heures, r.etape]), [
      [MARDI, ['20:30'], 'partiel'], [MERCREDI, ['18:00', '19:15'], 'partiel']
    ]);
    assert.match(lu.message, /mardi 29 décembre à 20 h 30 pour ce qui reste de ton passage d'aspirateur d'entretien/);
    assert.match(lu.message, /mercredi 30 décembre à 18 h et 19 h 15 pour ce qui reste de ton passage d'aspirateur d'entretien/);
    assert.ok(!lu.message.includes(':') && !lu.message.includes('Bruno'));
  });
});
