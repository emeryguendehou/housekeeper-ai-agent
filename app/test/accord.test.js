// E07 story 7.3 (fonction accord, ancien nom consent.buttons). Aucun réseau, aucun envoi réel, numéros fictifs.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  CHOIX, DEMANDE_AGE_MAX_MS, FICHIER_DEMANDE, FICHIER_RESULTAT, TEXTE_DEMANDE, annonceMisDeCote, appliquerChoix,
  boutonsAccord, ecrireJson, etatAccord, lectureRefusee, membresRefuses, prendreDemande
} from '../src/accord.js';
import { createAgentRuntime } from '../src/agentRuntime.js';
import { ACCORD_PREFIX, extractButtonTap } from '../src/doneButtons.js';
import { createObserver } from '../src/observation/observer.js';
import { lireMembres } from '../src/tours/donnees.js';
import { executer } from '../tools/accordAdmin.js';
import { baseE03, lignes } from './e03Helpers.js';
import { OB_SCHEMA, addOperation, repliAnciensNoms, setSwitch } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const LE_28 = new Date('2026-12-28T10:00:00+01:00');

function preparer(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS hk_member_identity (member_id INTEGER PRIMARY KEY, lid_jid TEXT,
    status TEXT NOT NULL, private_delivery_enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);

  for (const [id, ordre] of [[1, 1], [2, 2], [3, 3]]) {
    db.prepare(`INSERT OR REPLACE INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
      VALUES (?, 'configured', 1, 'x')`).run(id);
    db.prepare("INSERT OR IGNORE INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (1, ?, 'accepté', ?)")
      .run(id, ordre);
  }

  return db;
}

const prive = (db, id) => db.prepare('SELECT private_delivery_enabled AS v FROM hk_member_identity WHERE member_id = ?')
  .get(id).v;
const absencesOuvertes = (db, id) => lignes(db, `SELECT a.fin FROM fo_absences a JOIN fo_absences_suivi s
  ON s.absence_id = a.id WHERE a.member_id = ? AND s.annulee_le IS NULL AND (a.fin IS NULL)`, id).length;

describe('7.3 : choix et états', () => {
  test('textes sans deux-points, trois boutons reconnus', () => {
    assert.ok(!TEXTE_DEMANDE.includes(':') && !annonceMisDeCote('Bruno').includes(':'));
    assert.ok(TEXTE_DEMANDE.includes('Google') && TEXTE_DEMANDE.includes('Alex'));
    assert.deepEqual(boutonsAccord().map((b) => b.label), ['J\'accepte', 'Je refuse', 'Mettez-moi de côté']);

    for (const bouton of boutonsAccord()) {
      assert.equal(extractButtonTap({
        templateButtonReplyMessage: { selectedId: bouton.id, contextInfo: { stanzaId: 'X' } }
      }).id, bouton.id);
    }
  });

  test('les neuf transitions, l\'envoi privé et l\'absence suivent l\'état', () => {
    for (const depart of Object.keys(CHOIX)) {
      for (const arrivee of Object.keys(CHOIX)) {
        const db = preparer(baseE03());
        const nom = `${depart} vers ${arrivee}`;

        if (depart !== 'accepte') appliquerChoix(db, { memberId: 2, choix: depart, cle: 'avant', now: LE_28 });

        const resultat = appliquerChoix(db, { memberId: 2, choix: arrivee, cle: 'geste', now: LE_28 });

        assert.equal(resultat.change, depart !== arrivee, nom);
        assert.equal(etatAccord(db, 2), CHOIX[arrivee].etat, nom);
        assert.equal(prive(db, 2), arrivee === 'accepte' ? 1 : 0, nom);
        assert.equal(absencesOuvertes(db, 2), arrivee === 'cote' ? 1 : 0, nom);
        assert.equal(lectureRefusee(db, 2), arrivee !== 'accepte', nom);
        assert.equal(resultat.annonce !== null, resultat.change && arrivee === 'cote', nom);

        if (resultat.change) assert.ok(!resultat.texte.includes(':'), nom);

        // Le même geste rejoué n'écrit plus rien.
        const journal = lignes(db, 'SELECT * FROM cf_accord_journal').length;

        assert.equal(appliquerChoix(db, { memberId: 2, choix: depart, cle: 'geste', now: LE_28 }).change, false, nom);
        assert.equal(lignes(db, 'SELECT * FROM cf_accord_journal').length, journal, nom);
        assert.equal(etatAccord(db, 1), 'accepté', nom);
        assert.equal(prive(db, 1), 1, nom);
      }
    }
  });

  test('plusieurs cycles : l\'envoi privé fermé avant le refus reste fermé au retour', () => {
    const db = preparer(baseE03());

    db.prepare('UPDATE hk_member_identity SET private_delivery_enabled = 0 WHERE member_id = 3').run();

    for (let tour = 0; tour < 3; tour += 1) {
      appliquerChoix(db, { memberId: 3, choix: 'refuse', cle: `r${tour}`, now: LE_28 });
      appliquerChoix(db, { memberId: 3, choix: 'cote', cle: `c${tour}`, now: LE_28 });
      appliquerChoix(db, { memberId: 3, choix: 'accepte', cle: `a${tour}`, now: LE_28 });
      assert.equal(prive(db, 3), 0);
      appliquerChoix(db, { memberId: 2, choix: 'refuse', cle: `p-r${tour}`, now: LE_28 });
      appliquerChoix(db, { memberId: 2, choix: 'accepte', cle: `p-a${tour}`, now: LE_28 });
      assert.equal(prive(db, 2), 1);
    }

    assert.equal(absencesOuvertes(db, 3), 0);
    assert.deepEqual([...membresRefuses(db)], []);
  });

  test('un retour quelques jours après garde les jours passés comme jours d\'absence', () => {
    const db = preparer(baseE03());

    appliquerChoix(db, { memberId: 2, choix: 'cote', cle: 'c', now: LE_28 });
    appliquerChoix(db, { memberId: 2, choix: 'accepte', cle: 'a', now: new Date('2026-12-31T10:00:00+01:00') });

    assert.deepEqual(
      lignes(db, `SELECT a.debut, a.fin FROM fo_absences a JOIN fo_absences_suivi s ON s.absence_id = a.id
        WHERE a.member_id = 2 AND s.annulee_le IS NULL`),
      [{ debut: '2026-12-28', fin: '2026-12-30' }]
    );
  });

  test('membre hors du foyer, choix ou bouton inconnu : rien', () => {
    const db = preparer(baseE03());

    db.prepare("UPDATE fo_membres SET etat = 'parti' WHERE member_id = 3").run();

    assert.equal(appliquerChoix(db, { memberId: 3, choix: 'accepte', cle: 'x' }).change, false);
    assert.equal(appliquerChoix(db, { memberId: 9, choix: 'refuse', cle: 'x' }).change, false);
    assert.equal(appliquerChoix(db, { memberId: 2, choix: 'constructor', cle: 'x' }).change, false);
    assert.equal(lignes(db, 'SELECT * FROM cf_accord_journal').length, 0);
  });

  test('demande déposée : prise une seule fois, refusée si trop vieille ou illisible', async () => {
    const dossier = await mkdtemp(join(tmpdir(), 'hk-accord-'));

    try {
      assert.equal(prendreDemande(dossier, LE_28), null);
      ecrireJson(dossier, FICHIER_DEMANDE, { id: 'abcdefgh-1', membres: ['Alex'], cree_le: LE_28.toISOString() });
      assert.deepEqual(prendreDemande(dossier, LE_28), { id: 'abcdefgh-1', membres: ['Alex'] });
      assert.equal(existsSync(join(dossier, FICHIER_DEMANDE)), false);

      ecrireJson(dossier, FICHIER_DEMANDE, { id: 'abcdefgh-2', membres: ['Alex'], cree_le: LE_28.toISOString() });
      assert.equal(
        prendreDemande(dossier, new Date(LE_28.getTime() + DEMANDE_AGE_MAX_MS + 1000)).refus, 'demande trop vieille'
      );
      ecrireJson(dossier, FICHIER_DEMANDE, { membres: 'tous' });
      assert.equal(prendreDemande(dossier, LE_28).refus, 'demande illisible');
      assert.equal(prendreDemande(dossier, LE_28), null);
    } finally {
      await rm(dossier, { recursive: true, force: true });
    }
  });

  test('observation : rien n\'est lu ni journalisé d\'une personne qui a refusé', async () => {
    const vus = [];
    const observer = createObserver({
      groupId: 'g@g.us',
      config: { observationEnabled: true, historyGraceSeconds: 60, maxQueue: 5, maxTextChars: 2000 },
      classifier: { classify: async (t) => { vus.push(t); return { ok: false, error: 'internal' }; } },
      metrics: { skipped() {}, abstained() {}, decision() {}, seen() {}, reaction() {} },
      journal: { record: async (ligne) => vus.push(ligne), recordReaction: async (ligne) => vus.push(ligne) },
      ignorer: (message) => message.key.participant === 'refuse@s.whatsapp.net'
    });

    assert.equal(await observer.handleMessage({
      key: { remoteJid: 'g@g.us', id: 'A', participant: 'refuse@s.whatsapp.net' },
      messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'la poubelle' }
    }, 'notify'), 'skipped:consent');
    assert.deepEqual(vus, []);
  });

  test('une personne qui a refusé reste dans la répartition des tours', () => {
    const db = preparer(baseE03());

    appliquerChoix(db, { memberId: 2, choix: 'refuse', cle: 'r', now: LE_28 });
    assert.ok(lireMembres(db).membres.includes('Bruno'));
  });
});

// ============================================================
// LE RUNTIME
// ============================================================

const JIDS = { Alex: '33600000001@s.whatsapp.net', Bruno: '33600000002@s.whatsapp.net', Chris: '33600000003@s.whatsapp.net' };
const GROUPE = '120363000000000000@g.us';
const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'false',
  GEMINI_AGENT_PRIVATE_JIDS: Object.values(JIDS).join(','),
  GEMINI_API_KEY: 'cle-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  HOUSEKEEPER_GROUP_GATE_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('7.3 : dans la conversation', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};
  const realConsole = {};

  function withDb(fn) {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  }

  // echec : nombre des premiers envois qui lèvent (issue inconnue, « ambigu »).
  function makeRuntime({ echec = 0 } = {}) {
    const calls = { sent: [], modele: [], tentatives: 0 };
    let sentCounter = 0;

    async function fetchImpl(url, options) {
      if (url.includes('/models?')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }]
          })
        };
      }

      calls.modele.push(String(options?.body ?? ''));

      return {
        ok: true,
        json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Réponse.' }] } }] })
      };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        calls.tentatives += 1;

        if (calls.tentatives <= echec) throw new Error('coupure');

        sentCounter += 1;
        calls.sent.push({ jid, content });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${sentCounter}` } };
      },
      isConnected: () => true,
      groupJid: GROUPE,
      botJids: () => [],
      dbFile
    });

    repliAnciensNoms(dbFile);
    withDb((db) => preparer(db));

    return { runtime, calls };
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-28T10:00:00+01:00') });
    dir = await mkdtemp(join(tmpdir(), 'hk-v73-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);

    for (const [index, [nom, jid]] of Object.entries(JIDS).entries()) {
      db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(index + 1, nom, jid);
      db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, updated_at)
        VALUES (?, 'configured', 1, 'x')`).run(index + 1);
    }

    addOperation(db);
    setSwitch(db, 'consent.buttons', true);
    db.close();

    for (const [name, value] of Object.entries(BASE_ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    for (const level of ['log', 'warn', 'error']) {
      realConsole[level] = console[level];
      console[level] = () => {};
    }
  });

  afterEach(async () => {
    for (const [level, real] of Object.entries(realConsole)) console[level] = real;

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await rm(dir, { recursive: true, force: true });
  });

  const messageDe = (nom, text, id) => ({
    key: { remoteJid: JIDS[nom], fromMe: false, id }, message: { conversation: text }
  });

  async function ecrire(runtime, nom, text) {
    counter += 1;

    const message = messageDe(nom, text, `V73-${counter}`);

    await runtime.handleMessage(message, text);
  }

  async function appuyer(runtime, nom, choix, id) {
    counter += 1;
    await runtime.handleButton({
      key: { remoteJid: JIDS[nom], fromMe: false, id: id ?? `V73-B${counter}` },
      message: {
        templateButtonReplyMessage: {
          selectedId: `${ACCORD_PREFIX}${choix}`, contextInfo: { stanzaId: 'BOTSENT1' }
        }
      }
    });
  }

  const resultatDemande = () => JSON.parse(readFileSync(join(dir, FICHIER_RESULTAT), 'utf8'));

  test('aperçu sans écriture, puis essai chez Alex seul, puis les trois, sans rien couper', async () => {
    const { runtime, calls } = makeRuntime();
    const apercu = executer(['envoyer', '--db', dbFile, '--membre', 'Alex']);

    assert.equal(apercu.depose, false);
    assert.equal(existsSync(join(dir, FICHIER_DEMANDE)), false);
    assert.equal(await runtime.traiterDemandesAccord(), null);

    executer(['envoyer', '--db', dbFile, '--membre', 'Alex', '--apply'], new Date());
    assert.deepEqual((await runtime.traiterDemandesAccord()).envoyes, ['Alex']);
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0].jid, JIDS.Alex);
    assert.ok(calls.sent[0].content.text.startsWith('Bonjour Alex.'));
    assert.equal(calls.sent[0].content.doneButtons.length, 3);
    assert.equal(await runtime.traiterDemandesAccord(), null, 'la demande n\'est pas rejouée');

    executer(['envoyer', '--db', dbFile, '--tous', '--apply'], new Date());
    assert.deepEqual((await runtime.traiterDemandesAccord()).envoyes, ['Bruno', 'Chris']);
    assert.equal(calls.sent.length, 3);
    assert.deepEqual(resultatDemande().ecartes,
      [{ membre: 'Alex', motif: 'demande déjà envoyée, relancer avec --relance' }]);

    const etats = executer(['etat', '--db', dbFile]).membres;

    assert.ok(etats.every((m) => m.etat === 'accepté' && m.demande_envoyee_le && !m.derniere_reponse));
    await ecrire(runtime, 'Bruno', 'bonjour');
    assert.equal(calls.sent.length, 4, 'sans réponse à la demande, rien n\'est coupé');
  });

  test('refus : confirmation avec les boutons, puis plus rien n\'est lu ; retour par le même bouton', async () => {
    const { runtime, calls } = makeRuntime();

    await appuyer(runtime, 'Bruno', 'refuse', 'APPUI1');
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0].content.doneButtons.length, 3);
    assert.ok(!calls.sent[0].content.text.includes(':'));

    await appuyer(runtime, 'Bruno', 'refuse', 'APPUI1');
    await appuyer(runtime, 'Bruno', 'refuse');
    assert.equal(calls.sent.length, 1, 'double appui sans effet');

    await ecrire(runtime, 'Bruno', 'secretpersonnel');
    await runtime.handleReaction({
      key: { remoteJid: JIDS.Bruno, fromMe: false, id: 'REA1' },
      message: { reactionMessage: { key: { id: 'BOTSENT1', fromMe: true }, text: '✅' } }
    });
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.modele.length, 0);
    withDb((db) => {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
        const contenu = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all());

        assert.ok(!contenu.includes('secretpersonnel'), name);
        assert.ok(!contenu.includes('REA1'), name);
      }

      assert.equal(prive(db, 2), 0);
    });

    executer(['envoyer', '--db', dbFile, '--tous', '--apply'], new Date());
    assert.deepEqual((await runtime.traiterDemandesAccord()).ecartes, [{ membre: 'Bruno', motif: 'envoi privé fermé' }]);

    // Un autre membre n'est pas touché.
    const avant = calls.sent.length;

    await ecrire(runtime, 'Chris', 'bonjour');
    assert.equal(calls.sent.length, avant + 1);

    await appuyer(runtime, 'Bruno', 'accepte');
    await ecrire(runtime, 'Bruno', 'bonjour');
    assert.equal(calls.sent.length, avant + 3);
    withDb((db) => {
      assert.equal(etatAccord(db, 2), 'accepté');
      assert.equal(prive(db, 2), 1);
    });
  });

  test('mis de côté puis retour le même jour : l\'absence est ouverte puis annulée', async () => {
    const { runtime, calls } = makeRuntime();

    await appuyer(runtime, 'Chris', 'cote');
    withDb((db) => assert.equal(absencesOuvertes(db, 3), 1));
    assert.ok(calls.sent.every((s) => s.jid !== GROUPE), 'groupe éteint, aucune annonce');

    await appuyer(runtime, 'Chris', 'accepte');
    withDb((db) => assert.equal(absencesOuvertes(db, 3), 0));
  });

  test('refus respecté fonction éteinte ; sans demande ni fonction, le bouton est sans effet', async () => {
    const { runtime, calls } = makeRuntime();

    withDb((db) => setSwitch(db, 'consent.buttons', false));
    await appuyer(runtime, 'Bruno', 'refuse');
    assert.equal(calls.sent.length, 0);
    withDb((db) => assert.equal(etatAccord(db, 2), 'accepté'));
    assert.throws(() => executer(['envoyer', '--db', dbFile, '--tous', '--apply'], new Date()), /éteinte/);

    withDb((db) => db.prepare("UPDATE fo_membres SET etat = 'refusé' WHERE member_id = 2").run());
    await ecrire(runtime, 'Bruno', 'bonjour');
    assert.equal(calls.sent.length, 0);
    assert.equal(calls.modele.length, 0);
  });

  test('groupe : auteur et citation d\'une personne qui a refusé', () => {
    const { runtime } = makeRuntime();
    const message = { key: { remoteJid: GROUPE, participant: JIDS.Bruno, id: 'G1' } };
    const citation = {
      key: { remoteJid: GROUPE, participant: JIDS.Alex, id: 'G2' },
      message: {
        extendedTextMessage: {
          text: 'ok', contextInfo: { stanzaId: 'G1', participant: JIDS.Bruno, quotedMessage: { conversation: 'x' } }
        }
      }
    };

    assert.equal(runtime.auteurRefuse(message), false);
    assert.equal(runtime.citationRefusee(citation), false);
    withDb((db) => db.prepare("UPDATE fo_membres SET etat = 'mis de côté' WHERE member_id = 2").run());
    assert.equal(runtime.auteurRefuse(message), true);
    assert.equal(runtime.citationRefusee(citation), true);
  });

  const annonces = (calls) => calls.sent.filter((s) => s.jid === GROUPE);

  function ouvrirLeGroupe() {
    process.env.GEMINI_AGENT_GROUP_ENABLED = 'true';
    process.env.HOUSEKEEPER_GROUP_GATE_MODE = 'live';
    const runtime = makeRuntime();

    withDb((db) => setSwitch(db, 'group.gate', true));

    return runtime;
  }

  test('défaut 7 : mis de côté un jour de silence, l\'annonce part au premier jour parlant entre 10 h et 21 h', async (t) => {
    const { runtime, calls } = ouvrirLeGroupe();

    withDb((db) => {
      setSwitch(db, 'messages.silence_fetes', true);
      db.exec(`CREATE TABLE IF NOT EXISTS rg_snapshots (id INTEGER PRIMARY KEY, foyer_id INTEGER NOT NULL,
        empreinte TEXT NOT NULL, regles_json TEXT NOT NULL, valide_le TEXT NOT NULL, fichiers_json TEXT NOT NULL)`);
      db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
        VALUES (1, 'x', ?, '2026-12-28T10:00:00.000Z', '{}')`).run(JSON.stringify({ messages: { silence: {
        id: 'messages.silence', valeur: ['2026-12-31', '2027-01-01'], depuis: '2026-12-01', pourquoi: 'essai'
      } } }));
    });
    t.mock.timers.setTime(Date.parse('2026-12-31T14:00:00+01:00'));
    await appuyer(runtime, 'Chris', 'cote');
    assert.equal(annonces(calls).length, 0);

    for (const instant of ['2027-01-01T11:00:00+01:00', '2027-01-02T09:00:00+01:00', '2027-01-02T21:30:00+01:00']) {
      t.mock.timers.setTime(Date.parse(instant));
      await runtime.traiterDemandesAccord();
      assert.equal(annonces(calls).length, 0, instant);
    }

    t.mock.timers.setTime(Date.parse('2027-01-02T10:00:00+01:00'));
    await runtime.traiterDemandesAccord();
    await runtime.traiterDemandesAccord();
    assert.equal(annonces(calls).length, 1);
    assert.ok(annonces(calls)[0].content.text.includes('Chris est mis de côté'));
    assert.ok(!annonces(calls)[0].content.text.includes(':'));
  });

  test('défaut 7 : revenu avant le jour parlant, aucune annonce', async (t) => {
    const { runtime, calls } = ouvrirLeGroupe();

    t.mock.timers.setTime(Date.parse('2026-12-28T23:00:00+01:00'));
    await appuyer(runtime, 'Chris', 'cote');
    assert.equal(annonces(calls).length, 0);
    await appuyer(runtime, 'Chris', 'accepte');
    t.mock.timers.setTime(Date.parse('2026-12-29T11:00:00+01:00'));
    await runtime.traiterDemandesAccord();
    assert.equal(annonces(calls).length, 0);
  });

  test('défaut 9 : aucune demande aux autres avant 10 h ni après 21 h', async (t) => {
    const { runtime, calls } = makeRuntime();

    t.mock.timers.setTime(Date.parse('2026-12-28T23:00:00+01:00'));
    executer(['envoyer', '--db', dbFile, '--tous', '--apply'], new Date());

    const resultat = await runtime.traiterDemandesAccord();

    assert.deepEqual(resultat.envoyes, ['Alex']);
    assert.deepEqual(resultat.ecartes.map((e) => e.membre), ['Bruno', 'Chris']);
    assert.ok(resultat.ecartes.every((e) => e.motif === 'hors des heures d\'envoi, de 10 h à 21 h'));
    assert.equal(calls.sent.length, 1);
  });

  test('défaut 9 : une demande par personne, renvoyée seulement avec --relance', async () => {
    const { runtime, calls } = makeRuntime();
    const demander = async (...options) => {
      executer(['envoyer', '--db', dbFile, '--membre', 'Bruno', '--apply', ...options], new Date());

      return runtime.traiterDemandesAccord();
    };

    assert.deepEqual((await demander()).envoyes, ['Bruno']);
    assert.deepEqual((await demander()).ecartes,
      [{ membre: 'Bruno', motif: 'demande déjà envoyée, relancer avec --relance' }]);
    assert.equal(calls.sent.length, 1);
    assert.deepEqual((await demander('--relance')).envoyes, ['Bruno']);
    assert.equal(calls.sent.length, 2);
  });

  test('défaut 9 : après un envoi ambigu, la même commande relancée n\'écrit pas deux fois', async () => {
    const { runtime, calls } = makeRuntime({ echec: 1 });
    const demander = async () => {
      executer(['envoyer', '--db', dbFile, '--membre', 'Bruno', '--apply'], new Date());

      return runtime.traiterDemandesAccord();
    };

    assert.deepEqual((await demander()).envoyes, []);
    assert.deepEqual((await demander()).ecartes,
      [{ membre: 'Bruno', motif: 'demande déjà envoyée, relancer avec --relance' }]);
    assert.equal(calls.tentatives, 1);
  });

  test('vraie base refusée sans --vraie-base', () => {
    assert.throws(() => executer(['etat', '--db', '/app/data/housekeeper.sqlite']), /vraie base|introuvable/i);
  });
});
