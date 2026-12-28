// E03 lot 2 : outils de contrôle (aperçu Langfuse, essai Langfuse, aperçu du cahier).
//
// Aucun réseau extérieur : l'essai parle à un récepteur node:http sur 127.0.0.1, l'aperçu intercepte la requête.
// Numéros fictifs, bases temporaires.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { apercu as apercuCahier } from '../tools/cahierApercu.js';
import { executer as apercuLangfuse } from '../tools/langfuseApercu.js';
import { executer as essaiLangfuse, ficheEssai } from '../tools/langfuseEssai.js';
import { OB_SCHEMA, addOperation, semerFonctions } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const CLE = 'sk-lf-essai-0000-secret-valeur';

let dir;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'hk-lf-outils-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('aperçu du cahier (C1)', () => {
  test('60 sujets, les deux trop longs signalés, aucun deux-points', () => {
    const resultat = apercuCahier(['--resume']);

    assert.equal(resultat.sujets, 60);
    assert.deepEqual(resultat.trop_longs, ['tache.kitchen', 'tache.common']);
    assert.deepEqual(resultat.avec_deux_points, []);
    assert.equal(resultat.citations, undefined);
    assert.ok(resultat.plus_longue <= resultat.limite_citation);
  });

  test('toutes les citations, ou un seul sujet ; sujet inconnu refusé', () => {
    const tout = apercuCahier([]);

    assert.equal(tout.citations.length, 60);
    assert.equal(tout.citations.filter((c) => c.trop_long).length, 2);
    assert.ok(tout.citations.filter((c) => !c.trop_long).every((c) => c.citation.length === c.longueur && !c.citation.includes(':')));

    const un = apercuCahier(['--sujet', 'gestes.salle_de_bain_et_toilettes']);

    assert.equal(un.citations.length, 1);
    assert.ok(un.citations[0].citation.length > 20);
    assert.equal(apercuCahier(['--sujet', 'tache.kitchen']).citations[0].trop_long, true);
    assert.throws(() => apercuCahier(['--sujet', 'nexiste.pas']), /Sujet inconnu/);
    assert.throws(() => apercuCahier(['--autre']), /Option inconnue/);
    assert.throws(() => apercuCahier([], join(dir, 'absent.json')), /illisible/);
  });

  test('la citation est celle que l\'agent envoie (même texte que l\'outil du cahier)', async () => {
    const { loadHandbook, topicResult } = await import('../src/handbook.js');
    const data = loadHandbook();

    for (const ligne of apercuCahier([]).citations.filter((c) => !c.trop_long)) {
      assert.equal(ligne.citation, topicResult(data, ligne.sujet).citation, ligne.sujet);
    }
  });
});

describe('essai Langfuse', () => {
  function configEn(contenu) {
    const lire = (chemin) => {
      if (chemin === '/secret/cle') return CLE;
      if (chemin === '/config/langfuse.json') return JSON.stringify(contenu);

      throw new Error('absent');
    };

    return { lire, env: { LANGFUSE_SECRET_KEY_FILE: '/secret/cle', HOUSEKEEPER_LANGFUSE_FILE: '/config/langfuse.json' } };
  }

  async function recepteur(statut) {
    const recus = [];
    const serveur = createServer((requete, reponse) => {
      const morceaux = [];

      requete.on('data', (morceau) => morceaux.push(morceau));
      requete.on('end', () => {
        recus.push({ chemin: requete.url, entetes: requete.headers, corps: Buffer.concat(morceaux) });
        reponse.writeHead(statut);
        reponse.end('{}');
      });
    });

    await new Promise((resolve) => { serveur.listen(0, '127.0.0.1', resolve); });

    return { recus, port: serveur.address().port, fermer: () => new Promise((resolve) => { serveur.close(resolve); }) };
  }

  test('200 : la trace d\'essai arrive, sans donnée du foyer, la clé n\'est jamais imprimée', async () => {
    const r = await recepteur(200);

    try {
      const { lire, env } = configEn({ base_url: `http://127.0.0.1:${r.port}`, project_id: 'projet-essai' });
      const sortie = await essaiLangfuse([], { env, lire });

      assert.equal(sortie.ok, true);
      assert.equal(sortie.statut, 200);
      assert.equal(sortie.mode_authentification, 'bearer');
      assert.equal(sortie.hote, `127.0.0.1:${r.port}`);
      assert.ok(!JSON.stringify(sortie).includes(CLE));
      assert.ok(!JSON.stringify(sortie).includes('sk-lf-'));
      assert.equal(r.recus.length, 1);
      assert.equal(r.recus[0].chemin, '/api/public/otel/v1/traces');
      assert.equal(r.recus[0].entetes.authorization, `Bearer ${CLE}`);

      const corps = gunzipSync(r.recus[0].corps).toString('utf8');

      assert.ok(corps.includes('Essai de la liaison avec Langfuse.'));
      assert.ok(!/33600|@s\.whatsapp|@lid|@g\.us/.test(corps));
    } finally {
      await r.fermer();
    }
  });

  test('401 : pas ok, avec la marche à suivre ; --auth basic essaie l\'autre mode ; --sans-gzip', async () => {
    const r = await recepteur(401);

    try {
      const { lire, env } = configEn({
        base_url: `http://127.0.0.1:${r.port}`, project_id: 'projet-essai', public_key: 'pk-lf-essai'
      });
      const un = await essaiLangfuse([], { env, lire });

      assert.equal(un.ok, false);
      assert.equal(un.statut, 401);
      assert.match(un.conseil, /--auth basic/);

      const deux = await essaiLangfuse(['--auth', 'basic', '--sans-gzip'], { env, lire });

      assert.equal(deux.mode_authentification, 'basic');
      assert.equal(deux.gzip, false);
      assert.equal(r.recus[1].entetes.authorization, `Basic ${Buffer.from(`pk-lf-essai:${CLE}`).toString('base64')}`);
      assert.equal(r.recus[1].entetes['content-encoding'], undefined);
      assert.ok(JSON.parse(r.recus[1].corps.toString('utf8')).resourceSpans);
      assert.ok(!JSON.stringify([un, deux]).includes(CLE));
    } finally {
      await r.fermer();
    }
  });

  test('configuration incomplète ou mauvais usage : refus en français, sans requête', async () => {
    let appels = 0;
    const fetchImpl = async () => { appels += 1; return { status: 200 }; };

    for (const [config, motif] of [
      [{ base_url: 'https://cloud.langfuse.com' }, /project_id/],
      [{ base_url: 'http://exemple.org', project_id: 'p' }, /https/]
    ]) {
      const { lire, env } = configEn(config);

      await assert.rejects(() => essaiLangfuse([], { env, lire, fetchImpl }), motif);
    }

    const { lire, env } = configEn({ base_url: 'https://cloud.langfuse.com', project_id: 'p' });

    await assert.rejects(() => essaiLangfuse(['--auth', 'basic'], { env, lire, fetchImpl }), /public_key/);
    await assert.rejects(() => essaiLangfuse(['--auth', 'autre'], { env, lire, fetchImpl }), /bearer ou basic/);
    await assert.rejects(() => essaiLangfuse(['--x'], { env, lire, fetchImpl }), /Option inconnue/);
    await assert.rejects(() => essaiLangfuse([], { env: {}, lire, fetchImpl }), /clé secrète/);
    assert.equal(appels, 0);
  });

  test('panne réseau : pas ok, sans la clé dans la sortie', async () => {
    const { lire, env } = configEn({ base_url: 'https://cloud.langfuse.com', project_id: 'p', timeout_ms: 100 });
    const sortie = await essaiLangfuse([], { env, lire, fetchImpl: async () => { throw new Error(`ECONNREFUSED ${CLE}`); } });

    assert.equal(sortie.ok, false);
    assert.equal(sortie.statut, null);
    assert.ok(!JSON.stringify(sortie).includes(CLE));
  });

  test('la fiche d\'essai ne contient que le texte écrit dans l\'outil', () => {
    const json = JSON.stringify(ficheEssai(new Date('2026-12-28T10:00:00Z')));

    assert.ok(json.includes('Essai de la liaison'));
    assert.ok(!/@|33600/.test(json));
  });
});

describe('aperçu Langfuse', () => {
  const sauve = {};

  let numero = 0;

  function copie() {
    numero += 1;

    const fichier = join(dir, `copie${numero}.sqlite`);
    const db = new DatabaseSync(fichier);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES (1, 'Alex', '${ALEX}', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x')`);
    addOperation(db);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    db.close();
    semerFonctions(fichier, { eteintes: ['suivi'] });

    return fichier;
  }

  beforeEach(() => {
    for (const nom of Object.keys(process.env)) {
      if (/^(GEMINI_|HOUSEKEEPER_(DELIVERY|GROUP|FONCTIONS))/.test(nom)) { sauve[nom] = process.env[nom]; delete process.env[nom]; }
    }
  });
  afterEach(() => {
    for (const [nom, valeur] of Object.entries(sauve)) process.env[nom] = valeur;
  });

  test('un message privé : la requête est imprimée, clé masquée, rien ne sort', async () => {
    const fichier = copie();
    const avant = { ...process.env };
    const sortie = await apercuLangfuse(['--db', fichier, '--par', 'Alex', '--texte', 'Quelle heure est-il ?']);

    assert.equal(sortie.exporte, true);
    assert.equal(sortie.requete.url, 'https://cloud.langfuse.com/api/public/otel/v1/traces');
    assert.equal(sortie.requete.entetes['langfuse-project-id'], 'projet-apercu');
    assert.equal(sortie.requete.entetes.Authorization, 'Bearer (clé masquée)');

    const json = JSON.stringify(sortie);
    const spans = sortie.requete.corps.resourceSpans[0].scopeSpans[0].spans;

    assert.equal(spans.length, 3);
    assert.ok(json.includes('Quelle heure est-il ?'));
    assert.ok(json.includes('Voici ma réponse d\'essai.'));
    assert.ok(!json.includes('sk-lf-') && !json.includes('cle-fictive') && !/33600|@s\.whatsapp|@lid/.test(json));
    assert.ok(!json.includes("N'utilise jamais de deux-points"), 'le prompt système n\'est pas exporté');

    // L'environnement du processus est remis comme il était.
    for (const nom of ['GEMINI_API_KEY', 'GEMINI_AGENT_ENABLED', 'HOUSEKEEPER_FONCTIONS_FILE']) assert.equal(process.env[nom], avant[nom]);

    // Les fonctions ont été allumées dans la copie seulement.
    const db = new DatabaseSync(fichier);

    try {
      assert.equal(db.prepare("SELECT allumee FROM sw_fonctions WHERE nom = 'mesures_langfuse'").get().allumee, 1);
      assert.equal(db.prepare("SELECT allumee FROM sw_fonctions WHERE nom = 'suivi'").get().allumee, 1);
    } finally {
      db.close();
    }
  });

  test('refus de la vraie base, d\'un prénom inconnu, d\'un mauvais usage', async () => {
    await assert.rejects(() => apercuLangfuse(['--par', 'Alex']), /--db est obligatoire/);
    await assert.rejects(() => apercuLangfuse(['--db', join(dir, 'absente.sqlite'), '--par', 'Alex']), /Base introuvable/);
    await assert.rejects(() => apercuLangfuse(['--db', copie(), '--par', 'Inconnu']), /Prénom inconnu/);
    await assert.rejects(() => apercuLangfuse(['--db', copie()]), /--par est obligatoire/);
    await assert.rejects(() => apercuLangfuse(['--db', copie(), '--par', 'Alex', '--x']), /Option inconnue/);
  });

  test('le groupe : message non retenu, aucune requête ; retenu, la mémoire de la semaine ne part pas', async () => {
    const fichier = copie();
    const db = new DatabaseSync(fichier);

    db.exec("UPDATE hk_member_identity SET private_delivery_enabled = 0");
    db.close();

    const sans = await apercuLangfuse(['--db', fichier, '--par', 'Alex', '--groupe', '--texte', 'on mange quoi ce soir']);

    assert.equal(sans.exporte, false);
    assert.match(sans.raison, /retenu par le filtre/);

    const avec = await apercuLangfuse(['--db', fichier, '--par', 'Alex', '--groupe']);

    assert.equal(avec.exporte, true, avec.raison);

    const json = JSON.stringify(avec.requete.corps);

    assert.ok(!json.includes('on mange quoi ce soir'));
    assert.ok(!json.includes('Messages du groupe des'));
    assert.ok(!json.includes('Alex'));
    assert.ok(json.includes('la poubelle est pleine'));
  });
});
