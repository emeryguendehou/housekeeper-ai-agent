// E02 story 2.2 (S1), côté agent Node : les jours de fête font taire les messages spontanés.
//
// Le silence s'applique seulement si DEUX conditions sont réunies : la fonction « silence_fetes »
// (ancien nom messages.silence_fetes) est allumée ET le dernier instantané des règles contient la
// liste messages.silence. Sinon rien ne change. Ce fichier prouve :
//  B1 les fonctions pures et la lecture (fixture partagée avec le jumeau Python) ;
//  B2 le transport : livraisons écartées (jour_de_fete), obligations limitées aux échanges,
//     annonce et bilan à l'arrêt, réponses et ✅ intacts ;
//  B3 aucune annonce mise en file un jour de silence ;
//  B4 le contrôle des dates et la modification du schéma (essayée sur une copie) ;
//  B5 aucun tour d'aspirateur posé un jour de silence, marge qui saute les jours de silence ;
//  B6 les jours de rappel du grand ménage.
// Horloge simulée aux 30/12, 31/12, 01/01 et 02/01, avec et sans interrupteur, avec et sans liste,
// avec et sans bascule. Aucun réseau, numéros fictifs, aucune vraie base.

import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import { reminderDays } from '../src/completionFlow.js';
import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import {
  FONCTION_SILENCE, INTERRUPTEUR_SILENCE, MOTIF_SILENCE, dernierJourParlant, estSilencieux, finDeMarge,
  jourDeSilence, lireSilence, normaliserSilence, prochainJourParlant, reglesSelonSilence, silenceDesRegles
} from '../src/joursSilence.js';
import { createProductionOutboxSender, RECIPIENT_GAP_ENV, taskFingerprint } from '../src/productionOutboxSender.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce, noteDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { createReactionSender } from '../src/reactionSender.js';
import { initiativeProblem, readInitiativeConfig } from '../src/initiative.js';
import { entretenir } from '../src/tours/entretien.js';
import { premierJourRateAspirateur } from '../src/tours/jours.js';
import { rejouerAspirateur } from '../src/tours/rates.js';
import { lireRegles } from '../src/tours/regles.js';
import {
  CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addDone, addOperation, makeObligationsDb, setSwitch
} from './obligationsHelpers.js';
import { BASE, PRENOMS, REGLES_DIR, SCHEMA, reglesDepot } from './toursHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', 'src');
const CAS = JSON.parse(readFileSync(join(FIXTURES, 'jours_silence_cases.json'), 'utf8'));
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const OBLIGATION_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8'));
const FICHIER_LECTURE = process.env.HOUSEKEEPER_TOURS_LECTURE || join(REGLES_DIR, '..', 'config', 'tours_lecture.sql');

const S = CAS.silence;
const SANS_LISTE = [];

// ------------------------------------------------------------
// Liste des fonctions : celle du dépôt, avec (ou sans) l'entrée silence_fetes. L'entrée sera ajoutée à
// config/fonctions.json plus tard ; ces essais n'en dépendent pas.
// ------------------------------------------------------------

const RACINE = mkdtempSync(join(tmpdir(), 'hk-e02-'));
const FONCTIONS_AVEC = join(RACINE, 'fonctions-avec.json');
const FONCTIONS_SANS = join(RACINE, 'fonctions-sans.json');
const REEL = JSON.parse(readFileSync(join(CONFIG_DIR, 'fonctions.json'), 'utf8')).fonctions
  .filter((entree) => entree.nom !== FONCTION_SILENCE);

writeFileSync(FONCTIONS_SANS, JSON.stringify({ fonctions: REEL }));
writeFileSync(FONCTIONS_AVEC, JSON.stringify({
  fonctions: [...REEL, {
    nom: FONCTION_SILENCE, libelle: 'silence des jours de fête', anciens: [INTERRUPTEUR_SILENCE], variables: {}
  }]
}));
process.env.HOUSEKEEPER_FONCTIONS_FILE = FONCTIONS_AVEC;

// Délais de l'annonce des tâches faites (story 2.4) : fichier d'essai, jamais le config/announce.json
// livré, qui change au moment de l'activation.
const ANNONCE_FILE = join(RACINE, 'announce.json');

writeFileSync(ANNONCE_FILE, JSON.stringify({
  quiet_minutes: 30, max_wait_minutes: 60, max_age_hours: 24, correction_max_age_days: 14
}));

after(() => rmSync(RACINE, { recursive: true, force: true }));

const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

// Instantané des règles ne portant que la liste de silence (lecture seule des jours).
const reglesAvecSilence = (liste, depuis = '2026-12-01') => ({
  messages: { silence: { id: 'messages.silence', valeur: liste, depuis, pourquoi: 'Jours de fête sans message spontané' } }
});

function ajouterInstantane(db, regles, valideLe = '2026-12-26T10:00:00.000Z', empreinte = null) {
  const cle = empreinte ?? `e${db.prepare('SELECT COUNT(*) AS n FROM rg_snapshots').get().n}`;

  db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
    VALUES (1, ?, ?, ?, '{}')`).run(cle, JSON.stringify(regles), valideLe);
}

// Fonctions allumées par leur nom (tout sauf les « sauf »).
function allumerFonctions(db, { sauf = [], seulement = null } = {}) {
  for (const { nom } of chargerFonctions()) {
    // « regroupement » (E02 story 2.6) et « aspirateur_jour_meme » (story 2.7) restent éteintes sauf demande par « seulement ».
    const allumee = seulement ? seulement.includes(nom)
      : !sauf.includes(nom) && nom !== 'regroupement' && nom !== 'aspirateur_jour_meme';

    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
      ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`).run(nom, allumee ? 1 : 0);
  }
}

function basePourLecture() {
  const db = new DatabaseSync(':memory:');

  db.exec(TABLE_AUDIT);
  appliquerSchema(db);

  return db;
}

const avecSilence = (db, on = true) => db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour)
  VALUES (?, ?, 'essai', 'x') ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`).run(FONCTION_SILENCE, on ? 1 : 0);

// ============================================================
// B1. FONCTIONS PURES (fixture partagée avec engine/jours_silence.py)
// ============================================================

describe('B1 : fonctions pures sur la fixture partagée', () => {
  test('estSilencieux', () => {
    for (const cas of CAS.est_silencieux) assert.equal(estSilencieux(S, cas.jour), cas.attendu, cas.jour);
    for (const cas of CAS.est_silencieux_sans_liste) assert.equal(estSilencieux(cas.silence, cas.jour), cas.attendu);
    assert.equal(estSilencieux(undefined, '2026-12-31'), false);
    assert.equal(estSilencieux(null, '2026-12-31'), false);
  });

  test('prochainJourParlant', () => {
    for (const cas of CAS.prochain_jour_parlant) {
      assert.equal(prochainJourParlant(S, cas.jour), cas.attendu, cas.jour);
    }
  });

  test('dernierJourParlant : strictement après la borne, null sinon', () => {
    for (const cas of CAS.dernier_jour_parlant) {
      assert.equal(dernierJourParlant(S, cas.jour, cas.borne), cas.attendu, `${cas.jour} après ${cas.borne}`);
    }
  });

  test('finDeMarge : la marge saute les jours de silence et finit un jour parlant', () => {
    for (const cas of CAS.fin_de_marge) {
      assert.equal(finDeMarge(S, cas.jour, cas.marge), cas.attendu, `${cas.jour} marge ${cas.marge}`);
      assert.equal(estSilencieux(S, finDeMarge(S, cas.jour, cas.marge)), false);
    }
    for (const cas of CAS.fin_de_marge_sans_liste) {
      assert.equal(finDeMarge(cas.silence, cas.jour, cas.marge), cas.attendu);
    }
  });

  test('premierJourRateAspirateur : jamais un jour de silence, sans liste identique à avant', () => {
    for (const cas of CAS.premier_jour_rate_aspirateur) {
      const rate = premierJourRateAspirateur(cas.jour, cas.marge, S);

      assert.equal(rate, cas.attendu, `${cas.jour} marge ${cas.marge}`);
      assert.equal(estSilencieux(S, rate), false);
    }
    for (const cas of CAS.premier_jour_rate_aspirateur_sans_liste) {
      assert.equal(premierJourRateAspirateur(cas.jour, cas.marge, cas.silence), cas.attendu);
      assert.equal(premierJourRateAspirateur(cas.jour, cas.marge), cas.attendu);
    }
  });

  test('silenceDesRegles : valeur datée, dates réelles seulement, liste triée', () => {
    for (const cas of CAS.lecture_des_regles) {
      assert.deepEqual(silenceDesRegles(cas.regles, cas.jour), cas.attendu, cas.nom);
    }

    assert.deepEqual(normaliserSilence(['2027-01-01', '2026-12-31', '2026-12-31', '2026-02-31', 3]), ['2026-12-31', '2027-01-01']);
    assert.deepEqual(normaliserSilence('2026-12-31'), []);
    assert.deepEqual(normaliserSilence(undefined), []);
  });
});

// ============================================================
// B1. LECTURE EN BASE : deux conditions, sinon rien ne change
// ============================================================

describe('B1 : lecture en base', () => {
  test('sans aucune table : pas de silence', () => {
    const db = new DatabaseSync(':memory:');

    assert.deepEqual(lireSilence(db, '2026-12-31'), []);
    assert.equal(jourDeSilence(db, '2026-12-31'), false);
  });

  test('fonction sans ligne, ligne éteinte : pas de silence, même avec la liste', () => {
    const db = basePourLecture();

    ajouterInstantane(db, reglesAvecSilence(S));
    assert.deepEqual(lireSilence(db, '2026-12-31'), []);

    avecSilence(db, false);
    assert.deepEqual(lireSilence(db, '2026-12-31'), []);
    assert.equal(jourDeSilence(db, '2026-12-31'), false);
  });

  test('fonction allumée sans instantané, ou instantané sans la clé : pas de silence', () => {
    const db = basePourLecture();

    avecSilence(db, true);
    assert.deepEqual(lireSilence(db, '2026-12-31'), [], 'aucun instantané');

    ajouterInstantane(db, {});
    assert.deepEqual(lireSilence(db, '2026-12-31'), [], 'sans messages');

    ajouterInstantane(db, { messages: {} }, '2026-12-26T11:00:00.000Z');
    assert.deepEqual(lireSilence(db, '2026-12-31'), [], 'sans silence');
  });

  test('les deux conditions réunies : la liste, valeur en vigueur au jour', () => {
    const db = basePourLecture();

    avecSilence(db, true);
    ajouterInstantane(db, reglesAvecSilence(S, '2026-12-28'));
    assert.deepEqual(lireSilence(db, '2026-12-31'), S);
    assert.equal(jourDeSilence(db, '2026-12-31'), true);
    assert.equal(jourDeSilence(db, '2026-12-30'), false);
    assert.deepEqual(lireSilence(db, '2026-12-27'), [], 'avant la date d effet');
  });

  test('le dernier instantané fait foi : valide_le décroissant puis id décroissant', () => {
    const db = basePourLecture();

    avecSilence(db, true);
    ajouterInstantane(db, reglesAvecSilence(['2026-12-31']), '2026-12-26T10:00:00.000Z', 'a');
    ajouterInstantane(db, reglesAvecSilence(['2027-01-01']), '2026-12-26T12:00:00.000Z', 'b');
    assert.deepEqual(lireSilence(db, '2026-12-31'), ['2027-01-01']);

    // Retour à l'ancienne empreinte : elle redevient la plus récente.
    db.prepare("UPDATE rg_snapshots SET valide_le = '2026-12-26T13:00:00.000Z' WHERE empreinte = 'a'").run();
    assert.deepEqual(lireSilence(db, '2026-12-31'), ['2026-12-31']);

    // Même instant : le plus grand id.
    db.prepare("UPDATE rg_snapshots SET valide_le = '2026-12-26T13:00:00.000Z' WHERE empreinte = 'b'").run();
    assert.deepEqual(lireSilence(db, '2026-12-31'), ['2027-01-01']);
  });

  test('instantané illisible : pas de silence, aucune erreur', () => {
    const db = basePourLecture();

    avecSilence(db, true);
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
      VALUES (1, 'x', '{pas du json', '2026-12-26T10:00:00.000Z', '{}')`).run();
    assert.deepEqual(lireSilence(db, '2026-12-31'), []);
  });

  test('l entrée absente de la liste des fonctions : éteint, même avec la ligne allumée', () => {
    const db = basePourLecture();
    const avant = process.env.HOUSEKEEPER_FONCTIONS_FILE;

    avecSilence(db, true);
    ajouterInstantane(db, reglesAvecSilence(S));
    process.env.HOUSEKEEPER_FONCTIONS_FILE = FONCTIONS_SANS;

    try {
      assert.deepEqual(lireSilence(db, '2026-12-31'), []);
    } finally {
      process.env.HOUSEKEEPER_FONCTIONS_FILE = avant;
    }

    assert.deepEqual(lireSilence(db, '2026-12-31'), S);
  });

  test('repli sans la table des fonctions : l ancien interrupteur ob_switches décide', () => {
    const db = makeObligationsDb({ seed: false });

    db.exec(`CREATE TABLE rg_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, foyer_id INTEGER NOT NULL DEFAULT 1,
      empreinte TEXT NOT NULL, regles_json TEXT NOT NULL, valide_le TEXT NOT NULL, fichiers_json TEXT NOT NULL)`);
    ajouterInstantane(db, reglesAvecSilence(S));
    assert.deepEqual(lireSilence(db, '2026-12-31'), [], 'sans ligne dans ob_switches');

    setSwitch(db, INTERRUPTEUR_SILENCE, false);
    assert.deepEqual(lireSilence(db, '2026-12-31'), []);

    setSwitch(db, INTERRUPTEUR_SILENCE, true);
    assert.deepEqual(lireSilence(db, '2026-12-31'), S);
  });

  test('reglesSelonSilence : la liste est retirée tant que la fonction n est pas allumée, l instantané n est pas modifié', () => {
    const db = basePourLecture();
    const regles = { cycle: { x: 1 }, ...reglesAvecSilence(S) };

    assert.equal(reglesSelonSilence(db, regles).messages, undefined);
    assert.ok(regles.messages.silence, 'copie, pas de modification');

    avecSilence(db, true);
    assert.equal(reglesSelonSilence(db, regles), regles);
    assert.equal(reglesSelonSilence(db, { cycle: {} }).messages, undefined);
    assert.equal(reglesSelonSilence(db, null), null);
  });
});

// ============================================================
// B6. JOURS DE RAPPEL
// ============================================================

describe('B6 : reminderDays', () => {
  test('cas partagés avec le jumeau Python', () => {
    for (const cas of CAS.rappels) {
      assert.deepEqual(reminderDays(cas.dimanche, cas.echeance, cas.silence), cas.attendu, `${cas.dimanche} ${cas.echeance}`);
    }
  });

  test('sans liste ou liste vide : les jours d avant', () => {
    assert.deepEqual(reminderDays('2026-12-27', '2026-12-31'), ['2026-12-28', '2026-12-30', '2026-12-31']);
    assert.deepEqual(reminderDays('2026-12-27', '2026-12-31', []), ['2026-12-28', '2026-12-30', '2026-12-31']);
    assert.deepEqual(reminderDays('2026-12-13', '2026-12-19'), ['2026-12-14', '2026-12-16', '2026-12-18', '2026-12-19']);
  });

  test('aucun jour de rappel en silence, aucun doublon, ordre croissant', () => {
    for (const cas of CAS.rappels) {
      const jours = reminderDays(cas.dimanche, cas.echeance, cas.silence);

      assert.ok(jours.every((jour) => !cas.silence.includes(jour)));
      assert.deepEqual(jours, [...new Set(jours)].sort());
      assert.ok(jours.every((jour) => jour > cas.dimanche && jour <= cas.echeance));
    }
  });
});

// ============================================================
// B4. CONTRÔLE DES DATES ET SCHÉMA
// ============================================================

// Bloc exact à ajouter dans regles/schema/regles-v1.schema.json (après la propriété « fetes »,
// dans fichierBase puis dans fichierFoyer).
const FETES_BASE = `        "fetes": {
          "$ref": "#/definitions/regle_listeJours"
        }`;
const FETES_FOYER = `        "fetes": {
          "$ref": "#/definitions/regleFoyer_listeJours"
        }`;
const bloc = (reference) => `        "messages": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "silence": {
              "$ref": "#/definitions/${reference}"
            }
          }
        }`;
const BLOC_BASE = `${FETES_BASE},\n${bloc('regle_listeJours')}`;
const BLOC_FOYER = `${FETES_FOYER},\n${bloc('regleFoyer_listeJours')}`;

function remplacerUneFois(texte, ancien, nouveau) {
  assert.equal(texte.split(ancien).length - 1, 1, `un seul endroit pour ${ancien.split('\n')[0]}`);

  return texte.replace(ancien, nouveau);
}

describe('B4 : contrôle des dates réelles et schéma', () => {
  let dossier;
  let schemaPatche;
  const BLOC_YAML = (valeur) => `\nmessages:\n  silence:\n    valeur: [${valeur}]\n    depuis: 2026-12-27\n    pourquoi: Les jours de fête les messages spontanés se taisent.\n`;

  let ancienSchema;

  // A7 : le schéma du dépôt porte déjà la section « messages ». L'ancien schéma (d'avant) est reconstitué
  // en la retirant, pour prouver qu'il refusait la section et que les règles sans section passent des deux.
  beforeEach(() => {
    dossier = mkdtempSync(join(tmpdir(), 'hk-e02-schema-'));
    schemaPatche = SCHEMA;
    ancienSchema = join(dossier, 'ancien-schema.json');
    const complet = JSON.parse(readFileSync(SCHEMA, 'utf8'));

    delete complet.definitions.fichierBase.properties.messages;
    delete complet.definitions.fichierFoyer.properties.messages;
    writeFileSync(ancienSchema, JSON.stringify(complet));
  });

  afterEach(() => rmSync(dossier, { recursive: true, force: true }));

  function lire({ base = '', foyer = '', schema = schemaPatche } = {}) {
    const baseFile = join(dossier, 'base.yaml');
    const foyerFile = join(dossier, 'foyer.yaml');

    // Le dépôt porte sa propre section « messages » depuis E05 story 5.2 : elle est retirée ici, pour éprouver
    // celle de l'essai sans clé en double.
    writeFileSync(baseFile, readFileSync(BASE, 'utf8').replace(/\nmessages:\n(?:(?:[ \t#][^\n]*)?\n)*/, '\n') + base);
    writeFileSync(foyerFile, `format: regles-v1\n${foyer}`);

    return lireRegles({ baseFile, foyerFile, schemaFile: schema, prenoms: PRENOMS });
  }

  test('le schéma du dépôt est du JSON valide, d autres propriétés intactes', () => {
    const avant = JSON.parse(readFileSync(ancienSchema, 'utf8'));
    const apres = JSON.parse(readFileSync(schemaPatche, 'utf8'));

    assert.deepEqual(Object.keys(apres.definitions.fichierBase.properties).filter((k) => !(k in avant.definitions.fichierBase.properties)), ['messages']);
    assert.deepEqual(Object.keys(apres.definitions.fichierFoyer.properties).filter((k) => !(k in avant.definitions.fichierFoyer.properties)), ['messages']);
    assert.deepEqual(apres.definitions.fichierBase.required, avant.definitions.fichierBase.required, 'section facultative');
    assert.deepEqual(apres.definitions.fichierFoyer.required, avant.definitions.fichierFoyer.required);
  });

  test('sans la section, les règles du dépôt restent valides avec l ancien et le nouveau schéma', () => {
    for (const schema of [ancienSchema, schemaPatche]) {
      const lecture = lire({ schema });

      assert.equal(lecture.ok, true, JSON.stringify(lecture.erreurs));
      assert.equal(lecture.regles.messages, undefined);
    }
  });

  test('l ancien schéma refuse la section (il faut donc le modifier avant d écrire la règle)', () => {
    const lecture = lire({ base: BLOC_YAML('2026-12-31'), schema: ancienSchema });

    assert.equal(lecture.ok, false);
    assert.ok(lecture.erreurs.some((e) => /messages/.test(e.message)), JSON.stringify(lecture.erreurs));
  });

  test('le nouveau schéma accepte la section, fusionnée et annotée', () => {
    const lecture = lire({ base: BLOC_YAML('2026-12-24, 2026-12-25, 2026-12-31, 2027-01-01') });

    assert.equal(lecture.ok, true, JSON.stringify(lecture.erreurs));
    assert.equal(lecture.regles.messages.silence.id, 'messages.silence');
    assert.deepEqual(silenceDesRegles(lecture.regles, '2026-12-28'), S);
    assert.deepEqual(silenceDesRegles(lecture.regles, '2026-12-26'), [], 'avant la date d effet');
  });

  test('une date qui n existe pas est refusée, comme pour les fêtes', () => {
    const lecture = lire({ base: BLOC_YAML('2026-12-31, 2026-02-31') });

    assert.equal(lecture.ok, false);
    assert.ok(lecture.erreurs.some((e) => e.chemin === 'messages.silence' && /2026-02-31/.test(e.message)), JSON.stringify(lecture.erreurs));
    assert.ok(lecture.erreurs.every((e) => !e.message.includes(':')), 'aucun deux-points dans les messages');
  });

  test('une date mal écrite ou en double est refusée par le schéma', () => {
    assert.equal(lire({ base: BLOC_YAML('2026-12-31, 31/12/2026') }).ok, false);
    assert.equal(lire({ base: BLOC_YAML('2026-12-31, 2026-12-31') }).ok, false);
  });

  test('le fichier du foyer remplace la liste de la base, ou la retire', () => {
    const base = BLOC_YAML('2026-12-24, 2026-12-25');
    const foyer = '\nmessages:\n  silence:\n    valeur: [2026-12-31]\n    depuis: 2026-12-28\n    pourquoi: Liste propre à ce foyer.\n';
    const remplace = lire({ base, foyer });

    assert.equal(remplace.ok, true, JSON.stringify(remplace.erreurs));
    assert.deepEqual(silenceDesRegles(remplace.regles, '2026-12-30'), ['2026-12-31']);

    const retire = lire({ base, foyer: '\nmessages:\n  silence:\n    retiree: oui\n    depuis: 2026-12-28\n    pourquoi: Plus de silence pour ce foyer.\n' });

    assert.equal(retire.ok, true, JSON.stringify(retire.erreurs));
    assert.deepEqual(silenceDesRegles(retire.regles, '2026-12-30'), []);
  });

  test('la liste de fêtes et celle du silence sont indépendantes : l échéance ne bouge pas', () => {
    // La liste de fêtes du dépôt change avec le calendrier : elle est comparée à elle-même, lue sans
    // puis avec la liste de silence, sur une date de silence qu'aucune version des fêtes ne porte.
    const jourDuSilence = '2027-05-08';
    const sans = lire();
    const avec = lire({ base: BLOC_YAML(jourDuSilence) });

    assert.equal(sans.ok, true, JSON.stringify(sans.erreurs));
    assert.equal(avec.ok, true, JSON.stringify(avec.erreurs));
    assert.ok(sans.regles.fetes, 'le dépôt porte une liste de fêtes');
    assert.ok(!JSON.stringify(sans.regles.fetes).includes(jourDuSilence));
    assert.deepEqual(avec.regles.fetes, sans.regles.fetes);
    // Et dans l'autre sens : aucune fête n'entre dans la liste de silence.
    assert.deepEqual(silenceDesRegles(avec.regles, '2026-12-28'), [jourDuSilence]);
  });
});

// ============================================================
// B2 et B3. TRANSPORT
// ============================================================

const GROUP = '120363000000000000@g.us';
const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
const CIBLE = { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' };
const ECHEANCE = '2027-01-02T12:00:00+01:00';
const heure = (jour, hhmm = '18:30') => new Date(`${jour}T${hhmm}:00+01:00`);

let dir;
let dbFile;
let compteur = 0;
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

// Base de production d'essai. fonctions : table sw_fonctions (comme en service) avec toutes les
// fonctions allumées sauf silence_fetes, que `silence` allume ; liste : instantané des règles ;
// bascule : ligne tr_bascule active.
// avancement : false éteint rappels_avancement (E02 story 2.5) pour les essais qui portent sur le calendrier
// des rappels d'avant ; true (par défaut) la laisse allumée comme le reste des fonctions.
function creerBase({ silence = false, liste = null, bascule = false, depuis = '2026-12-01', avancement = true } = {}) {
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
  allumerFonctions(db, { sauf: avancement ? [FONCTION_SILENCE] : [FONCTION_SILENCE, 'rappels_avancement'] });
  avecSilence(db, silence);

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, '2026-12-08T21:00:00+01:00', 'x')`).run(id);
  }

  for (const [code, nom] of Object.entries(CIBLE)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')`).run(`cleaning:2026-12-27:${code}`, code, nom, ECHEANCE);
  }

  if (liste) ajouterInstantane(db, reglesAvecSilence(liste, depuis));

  if (bascule) {
    db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
  }

  db.close();
}

const idsDe = (nom) => Object.entries(CIBLE).filter(([, n]) => n === nom).map(([code]) => `cleaning:2026-12-27:${code}`).sort();

function planifier(cle, kind, jour, { membre = null } = {}) {
  const ids = kind === 'introduction' ? [] : membre ? idsDe(membre) : Object.keys(CIBLE).map((code) => `cleaning:2026-12-27:${code}`).sort();
  const taches = ids.map((id) => sql('SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

  sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint,
         body, preference_applies, priority, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-12-27', ?, ?, ?, 'Texte du grand ménage.', ?, ?, 'planned', 'x', 'x')`,
  cle, kind, membre ? 'member' : 'group', membre ? MEMBRE[membre] : null, jour, JSON.stringify(ids),
  taskFingerprint(taches), kind === 'cleaning_reminder' ? 1 : 0,
  { introduction: 0, cleaning_announcement: 0, cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
}

// Trois livraisons du grand ménage ce jour-là : annonce au groupe, répartition et rappel de Bruno.
function planifierLeJour(jour) {
  planifier(`prod:annonce:${jour}:g`, 'cleaning_announcement', jour);
  planifier(`prod:repartition:${jour}:m2`, 'cleaning_assignment', jour, { membre: 'Bruno' });
  planifier(`prod:rappel:${jour}:m2`, 'cleaning_reminder', jour, { membre: 'Bruno' });
}

const statuts = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM nm_delivery ORDER BY delivery_key')
    .map((ligne) => [ligne.delivery_key, ligne.status_reason ? `${ligne.status}:${ligne.status_reason}` : ligne.status])
);

function creerEmetteur({ jour, hhmm = '18:30', env = {}, connecte = true } = {}) {
  const envoyes = [];
  const lignes = [];
  const horloge = { valeur: heure(jour, hhmm) };

  const emetteur = createProductionOutboxSender({
    sendMessage: async (jid, contenu, options) => { envoyes.push({ jid, contenu, messageId: options?.messageId, temps: horloge.valeur.toISOString() }); },
    isConnected: () => connecte,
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
    announceFile: ANNONCE_FILE,
    digestConfigFile: join(CONFIG_DIR, 'digest.json'),
    groupParticipants: async () => Object.values(JID).map((id) => ({ id })),
    logger: { log: (...args) => lignes.push(args.join(' ')) }
  });

  return { emetteur, envoyes, lignes, horloge };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hk-e02-base-'));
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

describe('B2 : livraisons du grand ménage, jours 30/12, 31/12, 01/01 et 02/01', () => {
  const JOURS = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];

  for (const jour of JOURS) {
    for (const silence of [false, true]) {
      for (const liste of [false, true]) {
        const muet = silence && liste && S.includes(jour);
        const nom = `${jour}, fonction ${silence ? 'allumée' : 'éteinte'}, ${liste ? 'avec' : 'sans'} la liste : ${muet ? 'écarté jour_de_fete' : 'envoyé comme avant'}`;

        test(nom, async () => {
          creerBase({ silence, liste: liste ? S : null });
          planifierLeJour(jour);

          const { emetteur, envoyes, lignes } = creerEmetteur({ jour });
          const resume = await emetteur.tick();

          if (muet) {
            assert.deepEqual(envoyes, []);
            assert.deepEqual(statuts(), {
              [`prod:annonce:${jour}:g`]: `skipped:${MOTIF_SILENCE}`,
              [`prod:repartition:${jour}:m2`]: `skipped:${MOTIF_SILENCE}`,
              [`prod:rappel:${jour}:m2`]: `skipped:${MOTIF_SILENCE}`
            });
            assert.equal(resume.silence, true);
            assert.equal(resume.skipped, 3);
            assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'skipped' AND reason = ?", MOTIF_SILENCE).length >= 3);
          } else {
            assert.equal(envoyes.length, 3, JSON.stringify(statuts()));
            assert.ok(Object.values(statuts()).every((statut) => statut === 'sent'));
            assert.equal(resume.silence, undefined);
          }

          // Idempotence : un deuxième passage n'envoie rien et ne change rien.
          const avant = JSON.stringify(statuts());
          const second = creerEmetteur({ jour });

          await second.emetteur.tick();
          assert.deepEqual(second.envoyes, []);
          assert.equal(JSON.stringify(statuts()), avant);
          assert.ok(lignes.every((ligne) => !/\d{9,}|@s\.whatsapp|@g\.us/.test(ligne)), 'journal sans numéro');
        });
      }
    }
  }

  test('rien n est rattrapé le jour parlant suivant', async () => {
    creerBase({ silence: true, liste: S });
    planifierLeJour('2026-12-31');

    await creerEmetteur({ jour: '2026-12-31' }).emetteur.tick();

    const lendemain = creerEmetteur({ jour: '2027-01-02' });

    await lendemain.emetteur.tick();
    assert.deepEqual(lendemain.envoyes, []);
    assert.ok(Object.values(statuts()).every((statut) => statut === `skipped:${MOTIF_SILENCE}`));
  });

  test('avec la bascule des tours : le jour de silence écarte avant toute lecture des tours', async () => {
    creerBase({ silence: true, liste: S, bascule: true });
    planifierLeJour('2026-12-31');

    const { emetteur, envoyes } = creerEmetteur({ jour: '2026-12-31' });

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.ok(Object.values(statuts()).every((statut) => statut === `skipped:${MOTIF_SILENCE}`), JSON.stringify(statuts()));
  });

  test('avec la bascule des tours, un jour parlant : même résultat que la fonction éteinte', async () => {
    const resultats = [];

    for (const [silence, liste] of [[true, S], [false, null]]) {
      creerBase({ silence, liste, bascule: true });
      planifierLeJour('2026-12-30');
      await creerEmetteur({ jour: '2026-12-30' }).emetteur.tick();
      resultats.push(statuts());
    }

    assert.deepEqual(resultats[0], resultats[1]);
  });

  test('mode simulate : le jour de silence est journalisé sans rien changer', async () => {
    creerBase({ silence: true, liste: S });
    planifierLeJour('2026-12-31');

    const { emetteur, envoyes } = creerEmetteur({ jour: '2026-12-31', env: { HOUSEKEEPER_DELIVERY_MODE: 'simulate' } });

    await emetteur.tick();
    assert.deepEqual(envoyes, []);
    assert.ok(Object.values(statuts()).every((statut) => statut === 'planned'));
    assert.ok(sql("SELECT 1 FROM nm_delivery_log WHERE event = 'simulated' AND reason = ?", `would_skip:${MOTIF_SILENCE}`).length >= 3);
  });

  test('l écart entre deux messages ne retient pas un message écarté', async () => {
    creerBase({ silence: true, liste: S });
    planifierLeJour('2026-12-31');

    const { emetteur } = creerEmetteur({ jour: '2026-12-31', env: { [RECIPIENT_GAP_ENV]: undefined } });
    const resume = await emetteur.tick();

    assert.equal(resume.held, 0);
    assert.ok(Object.values(statuts()).every((statut) => statut === `skipped:${MOTIF_SILENCE}`));
  });
});

// ------------------------------------------------------------
// Obligations : seules les réponses d'échange partent un jour de silence
// ------------------------------------------------------------

function plantRow({ cle, obligation, kind, membre, jour, notBefore = '10:00', stateRef, body = 'Le texte du message.', audience = 'member', createdBy = 'scheduler' }) {
  sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
         preference_scope, priority, created_by, status, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, 'planned', NULL, 'x', 'x')`,
  cle, obligation, kind, audience, audience === 'group' ? null : MEMBRE[membre], jour, notBefore, stateRef, body, createdBy);
}

function planterEchange(id, { statut = 'pending', expire = '2026-12-14T09:00:00.000Z' } = {}) {
  sql(`INSERT INTO hk_agreements (id, agreement_key, kind, proposer_member_id, payload_json, targets_json, required_json,
         approval_mode, status, expires_at, source, source_ref, created_at, updated_at)
       VALUES (?, ?, 'shutters_replace', 2, ?, '["shutters:2026-12-19"]', '[3]', 'counterparty', ?, ?, 'private', ?, 'x', 'x')`,
  id, `agr:${'a'.repeat(31)}${id}:shutters_replace`,
  JSON.stringify({ moves: [{ day: '2026-12-19', from: 2, to: 3 }], counterparty: 3 }), statut, expire, `${'b'.repeat(31)}${id}`);
}

function planterVeilleDesVolets(jour) {
  const cas = OBLIGATION_CASES.cases.find((c) => c.delivery_day === jour && c.overrides.length === 0);

  assert.ok(cas, `jour absent de la fixture ${jour}`);

  for (const entree of cas.deliveries.filter((e) => e.kind === 'calendar_reminder')) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           created_by, status, created_at, updated_at)
         VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
    entree.delivery_key, entree.kind, entree.audience, entree.member ? MEMBRE[entree.member] : null, jour,
    entree.not_before, entree.state_ref, entree.body);
  }

  return cas.deliveries.filter((e) => e.kind === 'calendar_reminder').map((e) => e.delivery_key);
}

const statutsOb = () => Object.fromEntries(
  sql('SELECT delivery_key, status, status_reason FROM ob_delivery ORDER BY delivery_key')
    .map((ligne) => [ligne.delivery_key, ligne.status_reason ? `${ligne.status}:${ligne.status_reason}` : ligne.status])
);

describe('B2 : obligations limitées aux échanges un jour de silence', () => {
  const JOUR = '2026-12-13';
  const CLE_ECHANGE = 'ob:agreements:request:1:m3';

  function monter({ silence, liste }) {
    creerBase({ silence, liste });
    const veilles = planterVeilleDesVolets(JOUR);

    planterEchange(1);
    plantRow({
      cle: CLE_ECHANGE, obligation: 'agreements', kind: 'agreement_request', membre: 'Chris', jour: JOUR,
      stateRef: 'agreement|1|pending', body: 'Bruno te propose de prendre les volets samedi.', createdBy: 'agent'
    });

    return veilles;
  }

  test('jour de silence : la veille des volets attend, la demande d échange part', async () => {
    const veilles = monter({ silence: true, liste: [JOUR] });
    const { emetteur, envoyes } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();
    await emetteur.tick();

    assert.equal(statutsOb()[CLE_ECHANGE], 'sent');
    assert.ok(veilles.length > 0);
    for (const cle of veilles) assert.equal(statutsOb()[cle], 'planned', cle);
    assert.equal(envoyes.filter((e) => e.jid === JID[3]).length, 1);
  });

  test('même jour, fonction éteinte ou liste absente : la veille des volets part aussi', async () => {
    for (const [silence, liste] of [[false, [JOUR]], [true, null], [true, ['2026-12-14']]]) {
      const veilles = monter({ silence, liste });
      const { emetteur } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

      await emetteur.tick();
      await emetteur.tick();

      assert.equal(statutsOb()[CLE_ECHANGE], 'sent');
      for (const cle of veilles) assert.equal(statutsOb()[cle], 'sent', `${cle} ${silence} ${JSON.stringify(liste)}`);
    }
  });

  test('un jour de silence, ni initiative ni rappel de tour ne sont examinés', async () => {
    monter({ silence: true, liste: [JOUR] });
    plantRow({
      cle: 'ob:initiative:overdue_task:x:m1', obligation: 'initiative', kind: 'initiative', membre: 'Alex', jour: JOUR,
      stateRef: 'overdue_task|2026-12-06|bathroom|Alex|2026-12-12', createdBy: 'scheduler'
    });
    plantRow({
      cle: 'ob:laundry:nudge:x:m1', obligation: 'laundry', kind: 'turn_nudge', membre: 'Alex', jour: JOUR,
      stateRef: 'turn|x', createdBy: 'scheduler'
    });

    const { emetteur } = creerEmetteur({ jour: JOUR, hhmm: '18:00' });

    await emetteur.tick();
    assert.equal(statutsOb()['ob:initiative:overdue_task:x:m1'], 'planned');
    assert.equal(statutsOb()['ob:laundry:nudge:x:m1'], 'planned');
  });
});

describe('B6 : initiative de la serpillière bloquée et rappel du jour', () => {
  const CONFIG = readInitiativeConfig(join(CONFIG_DIR, 'initiative.json'));
  const verifier = (echeance, jour) => {
    const db = new DatabaseSync(dbFile);

    try {
      return initiativeProblem(db, {
        delivery_key: 'ob:initiative:mop_blocked:2026-12-27:m2',
        state_ref: `mop_blocked|2026-12-27|Bruno|${echeance}`,
        member_id: 2
      }, jour, CONFIG);
    } finally {
      db.close();
    }
  };

  // Ces essais portent sur le calendrier des rappels d'avant : rappels_avancement éteinte (avec elle allumée, la
  // serpillière est jugée d'après le rappel réellement présent, voir e02Avancement.test.js).
  test('sans silence, la veille de l échéance qui est un jour de rappel écarte l initiative', () => {
    creerBase({ silence: false, liste: null, avancement: false });
    assert.equal(verifier('2027-01-02', '2027-01-01'), 'cleaning_reminder_planned');
  });

  test('veille silencieuse : le rappel est déplacé au 30/12, donc aucun rappel prévu ce jour-là', () => {
    creerBase({ silence: true, liste: S });
    assert.equal(verifier('2027-01-02', '2027-01-01'), null);
  });

  test('fonction éteinte ou liste absente, même veille : comme sans silence', () => {
    creerBase({ silence: false, liste: S, avancement: false });
    assert.equal(verifier('2027-01-02', '2027-01-01'), 'cleaning_reminder_planned');
    creerBase({ silence: true, liste: null, avancement: false });
    assert.equal(verifier('2027-01-02', '2027-01-01'), 'cleaning_reminder_planned');
  });

  test('veille parlante (jeudi 31/12 en échéance, mercredi 30/12) : voir reminderDays, qui garde le 30/12 avec ou sans silence', () => {
    for (const liste of [SANS_LISTE, S]) {
      assert.ok(reminderDays('2026-12-27', '2026-12-31', liste).includes('2026-12-30'));
    }
  });
});

// ------------------------------------------------------------
// B3. Annonce des tâches faites, bilan
// ------------------------------------------------------------

describe('B3 : annonce des tâches faites', () => {
  function monterAnnonce({ silence, liste }) {
    creerBase({ silence, liste });
  }

  const noter = (jour, hhmm = '19:00') => {
    const db = new DatabaseSync(dbFile);

    try {
      const id = addDone(db, 'bins', 'Alex', jour);
      const cle = db.prepare('SELECT event_key FROM ob_events WHERE id = ?').get(id).event_key;

      return { ajoutes: noteDoneAnnounce(db, [`ob:${cle}`], { now: heure(jour, hhmm) }), cle };
    } finally {
      db.close();
    }
  };

  const file = () => sql('SELECT cover, status FROM hk_done_announce ORDER BY id');

  test('un jour parlant, la déclaration est mise en file', () => {
    monterAnnonce({ silence: true, liste: S });
    assert.equal(noter('2026-12-30').ajoutes, 1);
    assert.equal(file().length, 1);
  });

  test('un jour de silence, rien n est mis en file', () => {
    monterAnnonce({ silence: true, liste: S });
    assert.equal(noter('2026-12-31').ajoutes, 0);
    assert.equal(noter('2027-01-01', '09:00').ajoutes, 0);
    assert.deepEqual(file(), []);
  });

  test('un jour de silence, mais fonction éteinte ou sans liste : comme avant', () => {
    monterAnnonce({ silence: false, liste: S });
    assert.equal(noter('2026-12-31').ajoutes, 1);

    monterAnnonce({ silence: true, liste: null });
    assert.equal(noter('2026-12-31').ajoutes, 1);
  });

  test('le jour est celui de Paris de la déclaration, pas celui du lendemain UTC', () => {
    monterAnnonce({ silence: true, liste: S });
    // 31/12 à 23:30 à Paris, soit 22:30 UTC : toujours le 31.
    assert.equal(noter('2026-12-31', '23:30').ajoutes, 0);
    // 30/12 à 23:30 à Paris : le 30, jour parlant.
    assert.equal(noter('2026-12-30', '23:30').ajoutes, 1);
  });

  test('une annonce déjà en file la veille n est pas envoyée un jour de silence, ni rattrapée ensuite', async () => {
    monterAnnonce({ silence: true, liste: S });
    assert.equal(noter('2026-12-30', '19:55').ajoutes, 1);

    const silencieux = creerEmetteur({ jour: '2026-12-31', hhmm: '10:00' });

    await silencieux.emetteur.tick();
    await silencieux.emetteur.tick();
    assert.deepEqual(silencieux.envoyes, []);
    assert.deepEqual(file().map((l) => l.status), ['pending'], 'la file n a pas été relue');

    // Le 02/01 elle a plus de 24 heures : abandonnée, jamais envoyée.
    const parlant = creerEmetteur({ jour: '2027-01-02', hhmm: '10:00' });

    await parlant.emetteur.tick();
    assert.deepEqual(parlant.envoyes, []);
    assert.deepEqual(file().map((l) => l.status), ['dropped']);
  });

  test('déclaration du 30/12 à 20:45, veille d\'un jour de silence : jamais envoyée, jamais rattrapée', async () => {
    monterAnnonce({ silence: true, liste: S });
    assert.equal(noter('2026-12-30', '20:45').ajoutes, 1);

    // Le 30/12 au soir, hors fenêtre : rien. Le 31/12 et le 01/01, jours de silence : rien.
    for (const [jour, hhmm] of [['2026-12-30', '21:30'], ['2026-12-31', '10:00'], ['2026-12-31', '10:30'],
      ['2027-01-01', '10:00']]) {
      const { emetteur, envoyes } = creerEmetteur({ jour, hhmm });

      await emetteur.tick();
      assert.deepEqual(envoyes, [], `${jour} ${hhmm}`);
    }

    // Le 02/01 à 10:00 : plus de 24 heures, abandonnée.
    const parlant = creerEmetteur({ jour: '2027-01-02', hhmm: '10:00' });

    await parlant.emetteur.tick();
    assert.deepEqual(parlant.envoyes, []);
    assert.deepEqual(file().map((l) => l.status), ['dropped']);
  });

  test('témoin sans silence : la même annonce part bien', async () => {
    monterAnnonce({ silence: false, liste: null });
    assert.equal(noter('2026-12-30', '19:55').ajoutes, 1);

    const { emetteur, envoyes } = creerEmetteur({ jour: '2026-12-31', hhmm: '10:00' });

    await emetteur.tick();
    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].jid, GROUP);
  });
});

describe('B2 : bilan du dimanche', () => {
  function semaineOrdinaire() {
    const db = new DatabaseSync(dbFile);

    try {
      const tache = (code, nom, termine) => db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning,
        created_at, updated_at, completed_at, completed_by) VALUES (?, ?, ?, '2026-12-19T12:00:00+01:00', ?, 1, 'x', 'x', ?, ?)`)
        .run(`cleaning:2026-12-13:${code}`, code, nom, termine ? 'completed' : 'pending', termine, termine ? nom : null);

      tache('toilets', 'Alex', '2026-12-14T18:00:00+01:00');
      tache('kitchen', 'Bruno', null);
      addDone(db, 'bins', 'Alex', '2026-12-14');
    } finally {
      db.close();
    }
  }

  const monter = ({ silence, liste }) => {
    creerBase({ silence, liste });
    sql("DELETE FROM tm_tasks");
    semaineOrdinaire();
  };

  test('un dimanche de silence, aucun bilan ; fonction éteinte ou liste absente, le bilan part', async () => {
    const dimanche = '2026-12-20';

    monter({ silence: true, liste: [dimanche] });
    const muet = creerEmetteur({ jour: dimanche, hhmm: '10:30' });

    await muet.emetteur.tick();
    await muet.emetteur.tick();
    assert.deepEqual(muet.envoyes, []);
    assert.deepEqual(sql('SELECT * FROM hk_digest'), []);

    for (const [silence, liste] of [[false, [dimanche]], [true, null]]) {
      monter({ silence, liste });
      const parlant = creerEmetteur({ jour: dimanche, hhmm: '10:30' });

      await parlant.emetteur.tick();
      assert.equal(parlant.envoyes.length, 1, `${silence} ${JSON.stringify(liste)}`);
      assert.equal(parlant.envoyes[0].jid, GROUP);
    }
  });
});

// ------------------------------------------------------------
// Réponses, ✅ et boutons ne sont pas touchés
// ------------------------------------------------------------

describe('B2 : réponses, ✅ et boutons ne sont pas touchés', () => {
  const CHEMINS_DE_REPONSE = [
    'reactionSender.js', 'reactionDone.js', 'doneButtons.js', 'waEntree.js', 'waSortie.js', 'groupFlow.js',
    'groupGate.js', 'greeting.js', 'obligationFlow.js', 'declarationState.js', 'agentRuntime.js', 'householdTools.js'
  ];

  test('aucun chemin de réponse, de ✅ ou de bouton ne lit les jours de silence', () => {
    for (const fichier of CHEMINS_DE_REPONSE) {
      const source = readFileSync(join(SRC, fichier), 'utf8');

      assert.doesNotMatch(source, /joursSilence|jour_de_fete|silence_fetes/, fichier);
    }
  });

  test('un jour de silence, le ✅ part comme avant', async () => {
    const db = makeObligationsDb({ seed: false });
    const jour = '2026-12-31';

    db.exec(PRODUCTION_SCHEMA.match(/CREATE TABLE hk_settings[\s\S]*?\);/)[0]);
    db.prepare("INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')").run();
    db.exec(`CREATE TABLE rg_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, foyer_id INTEGER NOT NULL DEFAULT 1,
      empreinte TEXT NOT NULL, regles_json TEXT NOT NULL, valide_le TEXT NOT NULL, fichiers_json TEXT NOT NULL)`);
    ajouterInstantane(db, reglesAvecSilence(S));
    setSwitch(db, INTERRUPTEUR_SILENCE, true);
    setSwitch(db, 'reactions', true);
    assert.equal(jourDeSilence(db, jour), true);

    const envoyes = [];
    const reaction = createReactionSender({
      db, sendMessage: async (jid, contenu) => { envoyes.push({ jid, contenu }); }, clock: () => heure(jour, '12:00')
    });
    const resultat = await reaction.react({
      chatKind: 'private', chatJid: JID[1], messageKey: { remoteJid: JID[1], fromMe: false, id: 'ABC1' },
      sourceRef: 'ref-e02', covers: ['ob:done:dishwasher:abc']
    });

    assert.deepEqual(resultat, { status: 'sent' });
    assert.equal(envoyes.length, 1);
    assert.equal(envoyes[0].contenu.react.text, '✅');
    db.close();
  });

  test('les modules qui lisent les jours de silence sont ceux attendus, pas d autres', () => {
    const attendus = ['completionFlow.js', 'doneAnnounce.js', 'initiative.js', 'productionOutboxSender.js', 'tours/entretien.js', 'tours/jours.js', 'tours/rates.js'];
    const trouves = [];

    for (const fichier of [
      'completionFlow.js', 'doneAnnounce.js', 'productionOutboxSender.js', 'obligationOutbox.js', 'initiative.js',
      'weeklyDigest.js', 'tours/entretien.js', 'tours/jours.js', 'tours/rates.js', 'tours/comptes.js', 'tours/regles.js'
    ]) {
      if (/joursSilence/.test(readFileSync(join(SRC, fichier), 'utf8'))) trouves.push(fichier);
    }

    assert.deepEqual(trouves.sort(), attendus);
  });
});

// ============================================================
// B5. TOURS D'ASPIRATEUR
// ============================================================

const ANCIENNES = `
  CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT UNIQUE, active INTEGER DEFAULT 1);
  CREATE TABLE tm_tasks (id TEXT PRIMARY KEY, task_code TEXT, assigned_to TEXT, due_at TEXT, status TEXT,
    cleaning INTEGER, created_at TEXT, updated_at TEXT, completed_at TEXT, completed_by TEXT);
  CREATE TABLE tm_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, task_id TEXT, action TEXT, actor TEXT, happened_at TEXT);
  CREATE TABLE ob_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, obligation TEXT, action TEXT,
    day TEXT, performed_by TEXT, declared_by TEXT, holder_before TEXT, source TEXT, source_ref TEXT, operation_key TEXT, created_at TEXT);
  CREATE TABLE ob_event_voids (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER, voided_by TEXT, role TEXT,
    source_ref TEXT, operation_key TEXT, voided_at TEXT);
  CREATE TABLE ob_calendar_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, obligation TEXT, day TEXT, member TEXT,
    origin TEXT, agreement_id INTEGER, operation_key TEXT, created_at TEXT, revoked_at TEXT);
  CREATE TABLE hk_completion_reversals (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, generation INTEGER,
    original_event_key TEXT, before_json TEXT, attestation_json TEXT, reversed_by TEXT, role TEXT, source_ref TEXT,
    operation_key TEXT, reversed_at TEXT);
  CREATE TABLE tg_cycle_overrides (cycle_sunday TEXT, deadline_day TEXT, kind TEXT, operation_key TEXT, created_at TEXT);
`;

// A7 : config/regles-foyer.yaml contient maintenant messages.silence. La référence « règles sans liste »
// retire cette section, le reste est le dépôt tel quel.
const { messages: _listeDuDepot, ...REGLES } = reglesDepot().regles;
const REGLES_SILENCE = { ...REGLES, ...reglesAvecSilence(S) };

// Trois membres, deux cycles du grand ménage (13/12 et 27/12), bascule du 24/12 active (ou non),
// fonction silence_fetes allumée (ou non).
function baseTours({ bascule = true, silence = true } = {}) {
  const db = new DatabaseSync(':memory:');

  db.exec(ANCIENNES);
  db.exec(TABLE_AUDIT);
  appliquerSchema(db);
  avecSilence(db, silence);
  db.exec("INSERT INTO members (id, name) VALUES (1, 'M1'), (2, 'M2'), (3, 'M3')");

  const repartition = { bathroom: 1, toilets: 1, kitchen: 2, vacuum_deep: 2, common: 3, mop: 3 };

  for (const [dimanche, echeance] of [['2026-12-13', '2026-12-19'], ['2026-12-27', '2026-12-31']]) {
    db.prepare("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'en cours', ?)").run(dimanche, echeance, `${dimanche}T00:00:00+01:00`);
    const cycle = db.prepare('SELECT id FROM tr_cycles WHERE dimanche = ?').get(dimanche).id;

    for (const [tache, titulaire] of Object.entries(repartition)) {
      db.prepare(`INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
        VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'import')`).run(`gm:${dimanche}:${tache}`, tache, cycle, echeance, titulaire);
    }
  }

  if (bascule) {
    db.prepare("INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', '2026-12-24T10:45:00+01:00', 1)").run();
    process.env.HOUSEKEEPER_TOURS_LECTURE = FICHIER_LECTURE;
  }

  return db;
}

function passage(db, jour, membre) {
  db.prepare(`INSERT INTO tr_tours (cle, tache, genre, jour, titulaire_id, auteur_id, etat, origine)
    VALUES (?, 'aspirateur', 'quotidien', ?, ?, ?, 'fait', 'déclaration')`).run(`d:aspirateur:${jour}:${membre}`, jour, membre, membre);
}

const passer = (db, regles, jour, hhmm = '10:00:00') => entretenir(db, { regles, jour, maintenant: `${jour}T${hhmm}+01:00` });
const toursAspirateur = (db) => db.prepare(`SELECT jour, etat, titulaire_id, cle FROM tr_tours
  WHERE tache = 'aspirateur' AND origine = 'moteur' ORDER BY id`).all().map((ligne) => ({ ...ligne }));
const etatDe = (db, cle) => db.prepare('SELECT etat FROM tr_tours WHERE cle = ?').get(cle)?.etat;

describe('B5 : tours d avance de l aspirateur', () => {
  test('référence : sans silence, le tour tombe trois jours après le passage', () => {
    const db = baseTours({ silence: false });

    passage(db, '2026-12-28', 1);
    passer(db, REGLES, '2026-12-29');
    assert.deepEqual(toursAspirateur(db).map((t) => t.jour), ['2026-12-31']);
  });

  test('avec silence : le tour qui tomberait le 31/12 est posé le jour parlant suivant, le 02/01', () => {
    const db = baseTours();

    passage(db, '2026-12-28', 1);
    const resume = passer(db, REGLES_SILENCE, '2026-12-29');

    assert.deepEqual(resume.erreurs, []);
    assert.deepEqual(toursAspirateur(db).map((t) => t.jour), ['2027-01-02']);

    // Idempotence : un deuxième passage ne change rien.
    const avant = db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n;

    assert.equal(passer(db, REGLES_SILENCE, '2026-12-29', '10:05:00').tours_crees, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tr_tours').get().n, avant);
  });

  test('aucun tour posé un jour de silence, quel que soit le jour de passage', () => {
    for (let n = 20; n <= 30; n += 1) {
      const db = baseTours();
      const jour = `2026-12-${n}`;

      passage(db, jour, 1);
      passer(db, REGLES_SILENCE, jour);
      passer(db, REGLES_SILENCE, '2026-12-31');
      passer(db, REGLES_SILENCE, '2027-01-01');
      passer(db, REGLES_SILENCE, '2027-01-02');

      for (const tour of toursAspirateur(db).filter((t) => t.etat !== 'annulé')) {
        assert.equal(estSilencieux(S, tour.jour), false, `passage ${jour}, tour ${tour.jour}`);
      }
    }
  });

  test('fonction éteinte, liste dans les règles : comportement d avant', () => {
    const db = baseTours({ silence: false });

    passage(db, '2026-12-28', 1);
    passer(db, REGLES_SILENCE, '2026-12-29');
    assert.deepEqual(toursAspirateur(db).map((t) => t.jour), ['2026-12-31']);
  });

  test('fonction allumée, règles sans liste : comportement d avant', () => {
    const db = baseTours();

    passage(db, '2026-12-28', 1);
    passer(db, REGLES, '2026-12-29');
    assert.deepEqual(toursAspirateur(db).map((t) => t.jour), ['2026-12-31']);
  });

  test('sans bascule : rien n est posé, même avec le silence', () => {
    const db = baseTours({ bascule: false });

    passage(db, '2026-12-28', 1);
    assert.equal(passer(db, REGLES_SILENCE, '2026-12-29').actif, false);
    assert.deepEqual(toursAspirateur(db), []);
  });

  test('le jour de calcul est lui-même un jour de silence : le tour dû est posé le jour parlant suivant', () => {
    const avec = baseTours();
    const sans = baseTours({ silence: false });

    for (const [db, regles] of [[avec, REGLES_SILENCE], [sans, REGLES]]) {
      passage(db, '2026-12-27', 1);
      passer(db, regles, '2026-12-31');
    }

    assert.deepEqual(toursAspirateur(sans).map((t) => t.jour), ['2026-12-31'], 'référence');
    assert.deepEqual(toursAspirateur(avec).map((t) => t.jour), ['2027-01-02']);
  });

  test('un tour déjà posé sur le 31/12 puis la fonction allumée : il est annulé (jamais supprimé) et replacé', () => {
    const db = baseTours();

    passage(db, '2026-12-28', 1);
    passer(db, REGLES, '2026-12-29');
    assert.deepEqual(toursAspirateur(db).map((t) => [t.jour, t.etat]), [['2026-12-31', 'prévu']]);

    passer(db, REGLES_SILENCE, '2026-12-30');
    assert.deepEqual(toursAspirateur(db).map((t) => [t.jour, t.etat]), [['2026-12-31', 'annulé'], ['2027-01-02', 'prévu']]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE action = 'annulé'").get().n, 1);

    // Idempotence.
    passer(db, REGLES_SILENCE, '2026-12-30', '10:05:00');
    assert.equal(toursAspirateur(db).length, 2);
  });
});

// État voulu et connu (question du coordinateur) : les volets (rotation au jour) et les textiles (rotation au
// samedi) ne sont PAS modifiés par le silence. Un tour de volets du 31/12 non déclaré est marqué raté le 01/01,
// avec ou sans silence, alors qu'aucun rappel de 18 heures n'est parti le 31/12. Ce marquage ne change aucun
// compte (seuls les tours faits comptent) et n'écrit aucun message.
describe('B5 : volets et textiles, comportement inchangé par le silence', () => {
  const photo = (db, tache) => db.prepare(`SELECT jour, etat, titulaire_id FROM tr_tours
    WHERE tache = ? AND genre = 'quotidien' ORDER BY jour, id`).all(tache).map((ligne) => ({ ...ligne }));

  function derouler(regles, silence) {
    const db = baseTours({ silence });

    for (const jour of ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']) {
      passer(db, regles, jour);
    }

    return db;
  }

  test('volets : mêmes tours et mêmes états avec et sans silence, tour du 31/12 raté le 01/01', () => {
    const avec = derouler(REGLES_SILENCE, true);
    const sans = derouler(REGLES, false);
    const voletsAvec = photo(avec, 'volets');

    assert.deepEqual(voletsAvec, photo(sans, 'volets'));
    assert.equal(voletsAvec.find((t) => t.jour === '2026-12-31').etat, 'raté');
    assert.equal(voletsAvec.find((t) => t.jour === '2027-01-01').etat, 'raté');
    assert.ok(voletsAvec.some((t) => t.jour === '2026-12-31'), 'un tour de volets est posé le jour de silence');
  });

  test('volets : le raté ne change aucun compte, les tours faits sont seuls comptés', () => {
    const avec = derouler(REGLES_SILENCE, true);
    const sans = derouler(REGLES, false);
    const ecarts = (db) => db.prepare("SELECT tache, ecart FROM tr_ecarts WHERE tache IN ('volets', 'textiles') ORDER BY tache").all().map((l) => ({ ...l }));

    assert.deepEqual(ecarts(avec), ecarts(sans));
    assert.ok(ecarts(avec).length > 0, 'les écarts du mois ont bien été écrits');
  });

  test('textiles : aucun samedi dans la liste, donc aucun tour déplacé ni compté autrement', () => {
    const avec = derouler(REGLES_SILENCE, true);
    const sans = derouler(REGLES, false);

    assert.deepEqual(photo(avec, 'textiles'), photo(sans, 'textiles'));
    assert.ok(S.every((jour) => new Date(`${jour}T12:00:00Z`).getUTCDay() !== 6), 'aucun samedi dans la liste prévue');
  });
});

describe('B5 : tours manqués, la marge saute les jours de silence', () => {
  // Passage le 26/12, tour posé le 29/12, marge d'un jour : fin de marge le 30/12, premier jour manqué
  // le 31/12 sans silence, le 02/01 avec (le 31/12 et le 01/01 sont en silence).
  function jusquAu(db, regles, dernier) {
    const jours = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];
    const etats = {};

    for (const jour of jours.slice(0, jours.indexOf(dernier) + 1)) {
      passer(db, regles, jour);
      etats[jour] = etatDe(db, 'p:aspirateur:2026-12-29');
    }

    return etats;
  }

  test('référence sans silence : le tour du 29/12 est manqué le 31/12', () => {
    const db = baseTours({ silence: false });

    passage(db, '2026-12-26', 1);
    assert.deepEqual(jusquAu(db, REGLES, '2027-01-02'), {
      '2026-12-29': 'prévu', '2026-12-30': 'prévu', '2026-12-31': 'raté', '2027-01-01': 'raté', '2027-01-02': 'raté'
    });
  });

  test('avec silence : aucun tour compté manqué un jour de silence, manqué le 02/01', () => {
    const db = baseTours();

    passage(db, '2026-12-26', 1);
    assert.deepEqual(jusquAu(db, REGLES_SILENCE, '2027-01-02'), {
      '2026-12-29': 'prévu', '2026-12-30': 'prévu', '2026-12-31': 'prévu', '2027-01-01': 'prévu', '2027-01-02': 'raté'
    });
  });

  test('fonction éteinte : la liste n a aucun effet sur les tours manqués', () => {
    const db = baseTours({ silence: false });

    passage(db, '2026-12-26', 1);
    assert.equal(jusquAu(db, REGLES_SILENCE, '2026-12-31')['2026-12-31'], 'raté');
  });

  test('rejeu : un passage déclaré pendant le silence qui suit la marge couvre encore le tour', () => {
    const faits = [
      { cle: 'a', tache: 'aspirateur', genre: 'quotidien', jour: '2026-12-26', titulaire: 'M1', auteur: 'M1', etat: 'fait', origine: 'déclaration' },
      { cle: 'b', tache: 'aspirateur', genre: 'quotidien', jour: '2026-12-31', titulaire: 'M2', auteur: 'M2', etat: 'fait', origine: 'déclaration' }
    ];
    const membres = ['M1', 'M2', 'M3'];
    const avec = rejouerAspirateur({ regles: REGLES_SILENCE, tache: 'aspirateur', membres, tours: faits, jour: '2027-01-02' });
    const sans = rejouerAspirateur({ regles: REGLES, tache: 'aspirateur', membres, tours: faits, jour: '2027-01-02' });

    assert.deepEqual(avec.rates, [], 'couvert');
    assert.equal(avec.comptes.M1, 1);
    assert.equal(avec.comptes.M2, 1);
    assert.equal(sans.rates.length, 1, 'sans silence le 31/12 est trop tard');
    assert.equal(sans.rates[0].rateLe, '2026-12-31');
  });

  test('rejeu : le prochain tour et sa fenêtre sautent les jours de silence', () => {
    const faits = [{ cle: 'a', tache: 'aspirateur', genre: 'quotidien', jour: '2026-12-28', titulaire: 'M1', auteur: 'M1', etat: 'fait', origine: 'déclaration' }];
    const membres = ['M1', 'M2', 'M3'];
    const avec = rejouerAspirateur({ regles: REGLES_SILENCE, tache: 'aspirateur', membres, tours: faits, jour: '2026-12-29' });
    const sans = rejouerAspirateur({ regles: REGLES, tache: 'aspirateur', membres, tours: faits, jour: '2026-12-29' });

    assert.equal(sans.prochain.jour, '2026-12-31');
    assert.deepEqual(sans.prochain.fenetre, { debut: '2026-12-31', fin: '2027-01-01' });
    assert.equal(avec.prochain.jour, '2027-01-02');
    assert.deepEqual(avec.prochain.fenetre, { debut: '2027-01-02', fin: '2027-01-03' });
    assert.equal(avec.prochain.titulaire, sans.prochain.titulaire, 'le titulaire ne change pas');
  });

  test('sans la clé messages, le rejeu est identique à avant sur une longue série de passages', () => {
    const membres = ['M1', 'M2', 'M3'];
    const faits = [];

    for (let n = 0; n < 12; n += 1) {
      const jour = new Date(Date.UTC(2026, 11, 1 + n * 2)).toISOString().slice(0, 10);

      faits.push({ cle: `f${n}`, tache: 'aspirateur', genre: 'quotidien', jour, titulaire: membres[n % 3], auteur: membres[n % 3], etat: 'fait', origine: 'déclaration' });
    }

    for (const jour of ['2026-12-20', '2026-12-31', '2027-01-05']) {
      const sans = rejouerAspirateur({ regles: REGLES, tache: 'aspirateur', membres, tours: faits, jour });
      const vide = rejouerAspirateur({ regles: { ...REGLES, messages: { silence: { valeur: [], depuis: '2026-12-01', pourquoi: 'Aucun jour' } } }, tache: 'aspirateur', membres, tours: faits, jour });

      assert.deepEqual(vide, sans, jour);
    }
  });
});
