// E03 lot 2, lot A : export des mesures vers Langfuse, éteint par défaut.
//
// 1. Fonctions pures de app/src/langfuse.js : adresse, configuration, nettoyage du texte, message OTLP.
// 2. L'exporteur : cinq conditions, forme de la requête (récepteur node:http sur 127.0.0.1), échecs, file bornée.
// 3. Le runtime avec un faux Gemini : rien ne part tant qu'une condition manque, ce qui part est un extrait de ce
//    que Gemini a reçu, aucun effet sur la réponse quand l'envoi échoue, le groupe.
//
// Aucun réseau extérieur (un faux fetch, ou un récepteur local), numéros fictifs, base temporaire.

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

import { createAgentRuntime } from '../src/agentRuntime.js';
import {
  CHEMIN_OTLP,
  DEFAUTS,
  adresseAcceptee,
  construireOtlp,
  createLangfuseExporter,
  identifiantSpan,
  identifiantTrace,
  lireConfigLangfuse,
  masquer,
  nettoyerTexte
} from '../src/langfuse.js';
import { OB_SCHEMA, addOperation, setSwitch, repliAnciensNoms } from './obligationsHelpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = process.env.HK_FIXTURES_DIR || join(here, '..', '..', 'tests', 'fixtures');
const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');

const ALEX = '33600000001@s.whatsapp.net';
const BRUNO = '33600000002@s.whatsapp.net';
const ALEX_LID = '100000000000001@lid';
const GROUP = '120363000000000000@g.us';
const SOCK_USER = { id: '33600000099:12@s.whatsapp.net', lid: '100000000000099:12@lid', name: 'Bot' };
const NOW = '2026-12-10T18:00:00+01:00';
const CLE = 'sk-lf-essai-0000-secret';
const CONFIG = { base_url: 'https://cloud.langfuse.com', project_id: 'projet-essai', timeout_ms: 200 };

// ============================================================
// OUTILS D'ESSAI
// ============================================================

// Lecture de fichiers simulée : { cle, config } ; null = fichier absent.
function lecteur({ cle = CLE, config = CONFIG } = {}) {
  return (chemin) => {
    if (chemin === '/secret/cle' && cle !== null) return cle;
    if (chemin === '/config/langfuse.json' && config !== null) {
      return typeof config === 'string' ? config : JSON.stringify(config);
    }

    throw new Error('absent');
  };
}

const ENV = { LANGFUSE_SECRET_KEY_FILE: '/secret/cle', HOUSEKEEPER_LANGFUSE_FILE: '/config/langfuse.json' };

// Faux fetch : enregistre les appels ; réponse par défaut 200.
function fauxFetch({ statut = 200, reponse = null } = {}) {
  const appels = [];
  const fetchImpl = async (url, init) => {
    appels.push({ url, init });

    return reponse ? reponse(url, init) : { ok: statut >= 200 && statut < 300, status: statut };
  };

  return { fetchImpl, appels };
}

function decoder(init) {
  const octets = init.headers['Content-Encoding'] === 'gzip' ? gunzipSync(init.body) : Buffer.from(init.body);

  return JSON.parse(octets.toString('utf8'));
}

const attributs = (span) => Object.fromEntries(span.attributes.map((a) => [a.key, a.value]));
const texteAttribut = (span, cle) => attributs(span)[cle]?.stringValue;

function creerExporteur({ env = ENV, lire = lecteur(), fetchImpl = fauxFetch().fetchImpl, clock, logger } = {}) {
  const avertissements = [];

  return {
    avertissements,
    exporteur: createLangfuseExporter({
      env,
      lire,
      fetchImpl,
      clock: clock ?? (() => new Date('2026-12-10T10:00:00Z')),
      logger: logger ?? { warn: (message) => avertissements.push(message), log() {} }
    })
  };
}

const ALLUME = { 'langfuse.export': true, 'trace.log': true };

// Un message de Gemini : corps envoyé et réponse.
function corpsGemini({ texte = 'Message reçu :\nbonjour', extra = [], systeme = 'PROMPT-SYSTEME-SECRET', outils = 3 } = {}) {
  return JSON.stringify({
    systemInstruction: { parts: [{ text: systeme }] },
    contents: [{ role: 'user', parts: [{ text: texte }] }, ...extra],
    tools: [{ functionDeclarations: Array.from({ length: outils }, (_, i) => ({ name: `outil_${i}` })) }],
    generationConfig: { maxOutputTokens: 4096 }
  });
}

const reponseGemini = (parties, usage = { promptTokenCount: 120, candidatesTokenCount: 8, thoughtsTokenCount: 2 }) => ({
  candidates: [{ finishReason: 'STOP', content: { parts: parties } }],
  usageMetadata: usage
});

function ficheEssai(surcharge = {}) {
  return {
    id: 'abcdef012345',
    recuMs: Date.parse('2026-12-10T17:00:00Z'),
    canal: 'private',
    genre: 'text',
    issue: 'replied',
    replyMs: 1800,
    totalMs: 2600,
    appels: 1,
    erreurs: 0,
    gens: [{
      modele: 'gemini-essai',
      debutMs: Date.parse('2026-12-10T17:00:00Z') + 100,
      ms: 1500,
      statut: 200,
      usage: { promptTokenCount: 120, candidatesTokenCount: 8, thoughtsTokenCount: 2 },
      corps: corpsGemini(),
      reponse: reponseGemini([{ text: 'Bonjour à toi.' }])
    }],
    ...surcharge
  };
}

// Toutes les chaînes d'une valeur JSON (feuilles).
function feuilles(valeur, sortie = []) {
  if (typeof valeur === 'string') sortie.push(valeur);
  else if (Array.isArray(valeur)) valeur.forEach((element) => feuilles(element, sortie));
  else if (valeur && typeof valeur === 'object') Object.values(valeur).forEach((element) => feuilles(element, sortie));

  return sortie;
}

// ============================================================
// 1. FONCTIONS PURES
// ============================================================

describe('adresse acceptée', () => {
  test('https partout, http seulement vers la machine locale', () => {
    assert.equal(adresseAcceptee('https://cloud.langfuse.com'), 'https://cloud.langfuse.com');
    assert.equal(adresseAcceptee('https://cloud.langfuse.com/'), 'https://cloud.langfuse.com');
    assert.equal(adresseAcceptee('https://eu.exemple.org/langfuse/'), 'https://eu.exemple.org/langfuse');
    assert.equal(adresseAcceptee('http://localhost:3000'), 'http://localhost:3000');
    assert.equal(adresseAcceptee('http://127.0.0.1:4318'), 'http://127.0.0.1:4318');

    for (const mauvaise of [
      'http://cloud.langfuse.com', 'http://exemple.org', 'http://127.0.0.1.exemple.org', 'ftp://localhost',
      'https://', '', null, undefined, 'cloud.langfuse.com', 'https://utilisateur:mot@cloud.langfuse.com',
      'https://cloud.langfuse.com?a=1'
    ]) {
      assert.equal(adresseAcceptee(mauvaise), null, String(mauvaise));
    }
  });
});

describe('lecture de la configuration', () => {
  const lire = (options) => lireConfigLangfuse({ env: ENV, lire: lecteur(options) });

  test('configuration complète : adresse du point d\'entrée OTLP, valeurs par défaut', () => {
    const lecture = lire();

    assert.equal(lecture.pret, true);
    assert.equal(lecture.config.url, `https://cloud.langfuse.com${CHEMIN_OTLP}`);
    assert.equal(CHEMIN_OTLP, '/api/public/otel/v1/traces');
    assert.equal(lecture.config.projet, 'projet-essai');
    assert.equal(lecture.config.auth, 'bearer');
    assert.equal(lecture.config.maxChars, DEFAUTS.max_chars);
    assert.equal(lecture.config.maxFile, 50);
    assert.equal(lire({ config: { base_url: CONFIG.base_url, project_id: 'p' } }).config.timeoutMs, 5000);
  });

  test('une condition manque : jamais prêt, avec la raison', () => {
    const cas = [
      [{ cle: null }, 'cle'],
      [{ cle: '' }, 'cle'],
      [{ cle: '   \n' }, 'cle'],
      [{ cle: 'pk-lf-pas-la-secrete' }, 'cle'],
      [{ cle: 'sk-autre-chose' }, 'cle'],
      [{ config: null }, 'configuration'],
      [{ config: '{pas du json' }, 'configuration'],
      [{ config: '[1]' }, 'configuration'],
      [{ config: { ...CONFIG, project_id: '' } }, 'projet'],
      [{ config: { ...CONFIG, project_id: '  ' } }, 'projet'],
      [{ config: { ...CONFIG, project_id: 12 } }, 'projet'],
      [{ config: { ...CONFIG, base_url: 'http://exemple.org' } }, 'adresse'],
      [{ config: { ...CONFIG, base_url: '' } }, 'adresse'],
      [{ config: { ...CONFIG, auth: 'basic' } }, 'cle_publique']
    ];

    for (const [options, manque] of cas) {
      const lecture = lire(options);

      assert.equal(lecture.pret, false, JSON.stringify(options));
      assert.equal(lecture.manque, manque, JSON.stringify(options));
      assert.equal(lecture.config, undefined);
    }

    assert.equal(lireConfigLangfuse({ env: {}, lire: lecteur() }).manque, 'cle');
    assert.equal(lireConfigLangfuse({ env: { LANGFUSE_SECRET_KEY_FILE: '/secret/cle' }, lire: lecteur() }).manque,
      'configuration');
  });

  test('valeurs hors bornes : retour aux valeurs par défaut', () => {
    const lecture = lire({
      config: { ...CONFIG, timeout_ms: -4, max_chars: 'beaucoup', max_traces_en_attente: 0, gzip: false }
    });

    assert.equal(lecture.config.timeoutMs, DEFAUTS.timeout_ms);
    assert.equal(lecture.config.maxChars, DEFAUTS.max_chars);
    assert.equal(lecture.config.maxFile, DEFAUTS.max_traces_en_attente);
    assert.equal(lecture.config.gzip, false);
  });
});

describe('texte nettoyé', () => {
  test('suites de neuf chiffres ou plus et identifiants WhatsApp remplacés', () => {
    assert.equal(masquer('appelle le 33600000001 ou +33600000002'), 'appelle le [numéro] ou [numéro]');
    assert.equal(masquer('12345678 reste'), '12345678 reste');
    assert.equal(masquer(`écris à ${ALEX} et ${ALEX_LID}`), 'écris à [identifiant] et [identifiant]');
    assert.equal(masquer('groupe 120363000000000000@g.us'), 'groupe [identifiant]');
    assert.equal(masquer('x@lid'), '[identifiant]');
    assert.ok(!masquer('x 33600000001@s.whatsapp.net y').includes('whatsapp'));
  });

  test('tronqué à max caractères, sans marque ajoutée', () => {
    assert.equal(nettoyerTexte('abcdefghij', { max: 4 }), 'abcd');
    assert.equal(nettoyerTexte('éééé', { max: 2 }), 'éé');
    assert.equal(nettoyerTexte('court', { max: 100 }), 'court');
  });

  test('groupe : le bloc des 7 derniers jours et la ligne de l\'auteur sont retirés, pas en privé', () => {
    const texte = 'Conversation de groupe autorisée.\nL\'auteur identifié par l\'application est Bruno.\n\n' +
      'Messages du groupe des 7 derniers jours, du plus ancien au plus récent (heure de Paris).\n' +
      'lundi 7 décembre à 10 h 00 | Chris | on mange quoi\n\n' +
      'Message reçu :\nla poubelle est pleine';
    const groupe = nettoyerTexte(texte, { groupe: true });
    const prive = nettoyerTexte(texte, { groupe: false });

    assert.ok(!groupe.includes('on mange quoi') && !groupe.includes('Bruno') && !groupe.includes('7 derniers jours'));
    assert.ok(groupe.includes('Conversation de groupe autorisée.') && groupe.endsWith('la poubelle est pleine'));
    assert.equal(prive, texte);
  });
});

describe('message OTLP', () => {
  test('forme : identifiants, horodatages en chaînes, racine puis un span par appel', () => {
    const message = construireOtlp(ficheEssai());
    const spans = message.resourceSpans[0].scopeSpans[0].spans;
    const [racine, appel] = spans;

    assert.equal(spans.length, 2);
    assert.match(racine.traceId, /^[0-9a-f]{32}$/);
    assert.match(racine.spanId, /^[0-9a-f]{16}$/);
    assert.equal(racine.parentSpanId, undefined);
    assert.equal(appel.parentSpanId, racine.spanId);
    assert.equal(appel.traceId, racine.traceId);
    assert.notEqual(appel.spanId, racine.spanId);

    for (const span of spans) {
      assert.equal(typeof span.startTimeUnixNano, 'string');
      assert.match(span.startTimeUnixNano, /^\d{19}$/);
      assert.match(span.endTimeUnixNano, /^\d{19}$/);
    }

    // La racine finit à reply_ms (latence native de Langfuse = temps de réponse), sinon à total_ms.
    assert.equal(BigInt(racine.endTimeUnixNano) - BigInt(racine.startTimeUnixNano), 1800n * 1000000n);
    assert.equal(
      BigInt(construireOtlp(ficheEssai({ replyMs: null })).resourceSpans[0].scopeSpans[0].spans[0].endTimeUnixNano) -
      BigInt(racine.startTimeUnixNano), 2600n * 1000000n
    );
    assert.equal(BigInt(appel.endTimeUnixNano) - BigInt(appel.startTimeUnixNano), 1500n * 1000000n);

    assert.equal(texteAttribut(appel, 'langfuse.observation.type'), 'generation');
    assert.equal(texteAttribut(appel, 'langfuse.observation.model.name'), 'gemini-essai');
    assert.deepEqual(JSON.parse(texteAttribut(appel, 'langfuse.observation.usage_details')),
      { input: 120, output: 10, total: 130 });
    assert.equal(texteAttribut(racine, 'langfuse.observation.type'), 'span');
    assert.deepEqual(attributs(racine)['langfuse.trace.tags'].arrayValue.values.map((v) => v.stringValue),
      ['prive', 'text']);
    assert.equal(texteAttribut(racine, 'langfuse.trace.metadata.issue'), 'replied');
    assert.equal(texteAttribut(racine, 'langfuse.trace.metadata.reply_ms'), '1800');
    assert.equal(JSON.parse(texteAttribut(racine, 'langfuse.observation.output')), 'Bonjour à toi.');
    assert.equal(JSON.parse(texteAttribut(racine, 'langfuse.observation.input')), 'Message reçu :\nbonjour');
  });

  test('identifiants dérivés de l\'identifiant local : le même suivi réexporté donne les mêmes', () => {
    assert.equal(identifiantTrace('abc'), identifiantTrace('abc'));
    assert.notEqual(identifiantTrace('abc'), identifiantTrace('abd'));
    assert.equal(identifiantSpan(identifiantTrace('abc'), 1), identifiantSpan(identifiantTrace('abc'), 1));
    assert.notEqual(identifiantSpan(identifiantTrace('abc'), 1), identifiantSpan(identifiantTrace('abc'), 2));
    assert.deepEqual(construireOtlp(ficheEssai()), construireOtlp(ficheEssai()));
    assert.ok(!identifiantTrace('abc').includes('abc'));
  });

  test('sans appel Gemini : aucune trace', () => {
    assert.equal(construireOtlp(ficheEssai({ gens: [] })), null);
    assert.equal(construireOtlp({}), null);
    assert.equal(construireOtlp(null), null);
  });

  test('ni le prompt système (empreinte et longueur seulement), ni les outils (leur nombre), ni la pensée', () => {
    const corps = corpsGemini({
      texte: 'Message reçu :\nsalut',
      extra: [
        { role: 'model', parts: [
          { thought: true, text: 'PENSEE-INTERNE' },
          { functionCall: { name: 'get_current_datetime', args: {} }, thoughtSignature: 'SIGNATURE-OPAQUE' }
        ] },
        { role: 'user', parts: [{ functionResponse: { name: 'get_current_datetime', response: { heure: '10 h 00' } } }] }
      ]
    });
    const message = construireOtlp(ficheEssai({
      gens: [{
        modele: 'm', debutMs: 1, ms: 5, statut: 200, usage: null, corps,
        reponse: reponseGemini([{ thought: true, text: 'PENSEE-SORTIE' }, { text: 'Il est dix heures.' }])
      }]
    }));
    const json = JSON.stringify(message);
    const appel = message.resourceSpans[0].scopeSpans[0].spans[1];

    for (const interdit of ['PROMPT-SYSTEME-SECRET', 'PENSEE-INTERNE', 'PENSEE-SORTIE', 'SIGNATURE-OPAQUE', 'outil_0', 'maxOutputTokens']) {
      assert.ok(!json.includes(interdit), interdit);
    }

    assert.equal(texteAttribut(appel, 'langfuse.observation.metadata.outils_nombre'), '3');
    assert.equal(texteAttribut(appel, 'langfuse.observation.metadata.prompt_longueur'), String('PROMPT-SYSTEME-SECRET'.length));
    assert.match(texteAttribut(appel, 'langfuse.observation.metadata.prompt_empreinte'), /^[0-9a-f]{12}$/);
    assert.ok(json.includes('get_current_datetime') && json.includes('10 h 00') && json.includes('Il est dix heures.'));
  });

  test('inclusion : chaque texte exporté est un extrait de ce que Gemini a reçu ou répondu', () => {
    const corps = corpsGemini({
      texte: 'Conversation privée avec un membre authentifié.\n\nMessage reçu :\nqui sort les poubelles ?',
      extra: [
        { role: 'model', parts: [{ functionCall: { name: 'get_household_turns', args: { jour: 'lundi' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'get_household_turns', response: { prochain: 'Bruno' } } }] }
      ]
    });
    const reponse = reponseGemini([{ text: 'Bruno sort les poubelles.' }]);
    const message = construireOtlp(ficheEssai({ gens: [{ modele: 'm', debutMs: 1, ms: 5, statut: 200, corps, reponse }] }));
    const appel = message.resourceSpans[0].scopeSpans[0].spans[1];
    const sources = feuilles([JSON.parse(corps).contents, reponse.candidates[0].content.parts]);
    const exportees = feuilles([
      JSON.parse(texteAttribut(appel, 'langfuse.observation.input')),
      JSON.parse(texteAttribut(appel, 'langfuse.observation.output'))
    ]);
    // Seuls les mots techniques fixes de la structure sont permis en plus.
    const techniques = new Set(['user', 'model']);

    assert.ok(exportees.length >= 6);

    for (const texte of exportees) {
      assert.ok(techniques.has(texte) || sources.some((source) => source.includes(texte)), texte);
    }
  });

  test('aucun numéro ni identifiant WhatsApp, même dans un résultat d\'outil', () => {
    const corps = corpsGemini({
      texte: `Message reçu :\nécris à ${ALEX} ou au 33600000002, groupe ${GROUP}`,
      extra: [{ role: 'user', parts: [{ functionResponse: { name: 'x', response: { jid: ALEX_LID, n: 33600000003 } } }] }]
    });
    const json = JSON.stringify(construireOtlp(ficheEssai({
      gens: [{ modele: 'm', debutMs: 1, ms: 5, statut: 200, corps, reponse: reponseGemini([{ text: `ok ${BRUNO}` }]) }]
    })));

    assert.ok(!/33600000|1000000000|1203630|@s\.whatsapp|@lid|@g\.us/.test(json));
    assert.ok(json.includes('[identifiant]') && json.includes('[numéro]'));
  });

  test('chaque texte est tronqué à max_chars', () => {
    const long = 'x'.repeat(500);
    const message = construireOtlp(ficheEssai({
      gens: [{ modele: 'm', debutMs: 1, ms: 5, statut: 200, corps: corpsGemini({ texte: long }), reponse: reponseGemini([{ text: long }]) }]
    }), { max: 60 });
    const racine = message.resourceSpans[0].scopeSpans[0].spans[0];

    assert.equal(JSON.parse(texteAttribut(racine, 'langfuse.observation.input')).length, 60);
    assert.equal(JSON.parse(texteAttribut(racine, 'langfuse.observation.output')).length, 60);
  });

  test('groupe : ni la mémoire de la semaine, ni le nom de l\'auteur, ni les résultats de search_history', () => {
    const corps = corpsGemini({
      texte: 'Conversation de groupe autorisée.\nL\'auteur identifié par l\'application est Bruno.\n\n' +
        'Messages du groupe des 7 derniers jours, du plus ancien au plus récent (heure de Paris).\n' +
        'lundi 7 décembre à 10 h 00 | Chris | PHRASE-ANCIENNE-DU-GROUPE\n\nMessage reçu :\nla poubelle est pleine',
      extra: [
        { role: 'model', parts: [{ functionCall: { name: 'search_history', args: { query: 'poubelle' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'search_history', response: { resultats: ['HISTORIQUE-RETROUVE'] } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'get_task_counts', response: { poubelles: 3 } } }] }
      ]
    });
    const json = JSON.stringify(construireOtlp(ficheEssai({
      canal: 'group',
      gens: [{ modele: 'm', debutMs: 1, ms: 5, statut: 200, corps, reponse: reponseGemini([{ text: 'Je note.' }]) }]
    })));

    for (const interdit of ['PHRASE-ANCIENNE-DU-GROUPE', 'HISTORIQUE-RETROUVE', 'Bruno', 'Chris']) {
      assert.ok(!json.includes(interdit), interdit);
    }

    assert.ok(json.includes('la poubelle est pleine') && json.includes('get_task_counts') && json.includes('groupe'));
  });

  test('appel en échec : niveau erreur, code seul, sans sortie', () => {
    const message = construireOtlp(ficheEssai({
      appels: 1, erreurs: 1,
      gens: [{ modele: 'm', debutMs: 1, ms: 25000, statut: 0, usage: null, corps: corpsGemini() }]
    }));
    const appel = message.resourceSpans[0].scopeSpans[0].spans[1];

    assert.equal(appel.status.code, 2);
    assert.equal(texteAttribut(appel, 'langfuse.observation.level'), 'ERROR');
    assert.equal(attributs(appel)['langfuse.observation.output'], undefined);
    assert.equal(attributs(appel)['langfuse.observation.usage_details'], undefined);
  });
});

// ============================================================
// 2. L'EXPORTEUR
// ============================================================

describe('exporteur : rien ne part tant qu\'une condition manque', () => {
  const cas = {
    'fonction éteinte': { switches: { 'trace.log': true } },
    'fonction explicitement éteinte': { switches: { 'langfuse.export': false, 'trace.log': true } },
    'clé absente': { lire: lecteur({ cle: null }) },
    'clé vide': { lire: lecteur({ cle: '' }) },
    'clé qui ne commence pas par sk-lf-': { lire: lecteur({ cle: 'abcdef' }) },
    'variable du fichier de clé absente': { env: { HOUSEKEEPER_LANGFUSE_FILE: '/config/langfuse.json' } },
    'projet vide': { lire: lecteur({ config: { ...CONFIG, project_id: '' } }) },
    'adresse http hors localhost': { lire: lecteur({ config: { ...CONFIG, base_url: 'http://cloud.langfuse.com' } }) },
    'fichier de configuration absent': { lire: lecteur({ config: null }) }
  };

  for (const [nom, options] of Object.entries(cas)) {
    test(nom, async () => {
      const { fetchImpl, appels } = fauxFetch();
      const { exporteur } = creerExporteur({ ...options, fetchImpl });

      assert.equal(exporteur.actif(options.switches ?? ALLUME), false);

      // Interrupteur éteint : le suivi n'appelle jamais empiler. Configuration incomplète : rien n'est créé.
      if (!options.switches) assert.equal(exporteur.empiler(ficheEssai()), false);

      await exporteur.attendre();
      assert.equal(appels.length, 0);
      assert.equal(exporteur.etat(options.switches ?? ALLUME).enAttente, 0);
    });
  }

  test('tout en place : actif, puis un envoi', async () => {
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });

    assert.equal(exporteur.actif(ALLUME), true);
    assert.equal(appels.length, 0, 'actif() ne fait aucune requête');
    assert.equal(exporteur.empiler(ficheEssai()), true);
    await exporteur.attendre();
    assert.equal(appels.length, 1);
    assert.deepEqual({ ...exporteur.etat(ALLUME), manque: undefined }, {
      allumee: true, pret: true, manque: undefined, enAttente: 0, envoyees: 1, echecs: 0, abandonnees: 0
    });
  });

  test('un doute éteint : interrupteurs illisibles ou absents', () => {
    const { exporteur } = creerExporteur();

    assert.equal(exporteur.actif(undefined), false);
    assert.equal(exporteur.actif(null), false);
    assert.equal(exporteur.actif({}), false);
    assert.equal(exporteur.actif({ 'langfuse.export': 'true' }), false);
  });
});

describe('exporteur : forme de la requête', () => {
  test('en-têtes, gzip, corps identique au message construit, aucune redirection suivie', async () => {
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });
    const fiche = ficheEssai();

    exporteur.empiler(fiche);
    await exporteur.attendre();

    const { url, init } = appels[0];

    assert.equal(url, `https://cloud.langfuse.com${CHEMIN_OTLP}`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Bearer ${CLE}`);
    assert.equal(init.headers['langfuse-project-id'], 'projet-essai');
    assert.equal(init.headers['x-langfuse-ingestion-version'], '4');
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers['Content-Encoding'], 'gzip');
    assert.deepEqual(decoder(init), construireOtlp(fiche));
  });

  test('authentification basic et envoi sans gzip', async () => {
    const { fetchImpl, appels } = fauxFetch();
    const lire = lecteur({ config: { ...CONFIG, auth: 'basic', public_key: 'pk-lf-essai', gzip: false } });
    const { exporteur } = creerExporteur({ fetchImpl, lire });

    exporteur.empiler(ficheEssai());
    await exporteur.attendre();

    const { init } = appels[0];

    assert.equal(init.headers.Authorization, `Basic ${Buffer.from(`pk-lf-essai:${CLE}`).toString('base64')}`);
    assert.equal(init.headers['Content-Encoding'], undefined);
    assert.deepEqual(decoder(init), construireOtlp(ficheEssai()));
  });

  test('récepteur node:http sur 127.0.0.1 : chemin, en-têtes et corps compressé lus du côté serveur', async () => {
    const reçus = [];
    const serveur = createServer((requete, reponse) => {
      const morceaux = [];

      requete.on('data', (morceau) => morceaux.push(morceau));
      requete.on('end', () => {
        reçus.push({ methode: requete.method, chemin: requete.url, entetes: requete.headers, corps: Buffer.concat(morceaux) });
        reponse.writeHead(200, { 'Content-Type': 'application/json' });
        reponse.end('{}');
      });
    });

    await new Promise((resolve) => { serveur.listen(0, '127.0.0.1', resolve); });

    try {
      const port = serveur.address().port;
      const lire = lecteur({ config: { base_url: `http://127.0.0.1:${port}`, project_id: 'projet-local', timeout_ms: 2000 } });
      const exporteur = createLangfuseExporter({ env: ENV, lire });

      exporteur.empiler(ficheEssai());
      await exporteur.attendre();

      assert.equal(reçus.length, 1);
      assert.equal(reçus[0].methode, 'POST');
      assert.equal(reçus[0].chemin, CHEMIN_OTLP);
      assert.equal(reçus[0].entetes.authorization, `Bearer ${CLE}`);
      assert.equal(reçus[0].entetes['langfuse-project-id'], 'projet-local');
      assert.equal(reçus[0].entetes['x-langfuse-ingestion-version'], '4');
      assert.equal(reçus[0].entetes['content-encoding'], 'gzip');
      assert.deepEqual(JSON.parse(gunzipSync(reçus[0].corps).toString('utf8')), construireOtlp(ficheEssai()));
      assert.equal(exporteur.etat(ALLUME).envoyees, 1);
    } finally {
      await new Promise((resolve) => { serveur.close(resolve); });
    }
  });
});

describe('exporteur : échecs, file bornée, idempotence', () => {
  const echecs = {
    'réponse 401': { reponse: async () => ({ ok: false, status: 401 }), code: '401' },
    'réponse 500': { reponse: async () => ({ ok: false, status: 500 }), code: '500' },
    'erreur réseau': { reponse: async () => { throw new Error('ECONNREFUSED 10.0.0.9'); }, code: 'réseau' },
    'aucune réponse (délai)': { reponse: () => new Promise(() => {}), code: 'délai' }
  };

  for (const [nom, { reponse, code }] of Object.entries(echecs)) {
    test(`${nom} : un échec compté, un avertissement avec le seul code, aucune promesse rejetée`, async () => {
      const rejets = [];
      const ecouteur = (raison) => rejets.push(raison);

      process.on('unhandledRejection', ecouteur);

      try {
        const { fetchImpl, appels } = fauxFetch({ reponse });
        const { exporteur, avertissements } = creerExporteur({
          fetchImpl, lire: lecteur({ config: { ...CONFIG, timeout_ms: 30 } })
        });

        exporteur.empiler(ficheEssai());
        exporteur.empiler(ficheEssai({ id: '111111111111' }));
        await exporteur.attendre();
        await new Promise((resolve) => { setTimeout(resolve, 20); });

        assert.equal(appels.length, 2, 'aucune nouvelle tentative');
        assert.equal(exporteur.etat(ALLUME).echecs, 2);
        assert.equal(exporteur.etat(ALLUME).envoyees, 0);
        assert.equal(avertissements.length, 1, 'un avertissement par heure au plus');
        assert.ok(avertissements[0].includes(`(${code})`), avertissements[0]);
        assert.ok(!avertissements[0].includes(CLE) && !avertissements[0].includes('10.0.0.9'));
        assert.deepEqual(rejets, []);
      } finally {
        process.off('unhandledRejection', ecouteur);
      }
    });
  }

  test('un nouvel avertissement une heure plus tard', async () => {
    let maintenant = Date.parse('2026-12-10T10:00:00Z');
    const { fetchImpl } = fauxFetch({ statut: 500 });
    const { exporteur, avertissements } = creerExporteur({ fetchImpl, clock: () => new Date(maintenant) });

    exporteur.empiler(ficheEssai());
    await exporteur.attendre();
    maintenant += 59 * 60 * 1000;
    exporteur.empiler(ficheEssai());
    await exporteur.attendre();
    assert.equal(avertissements.length, 1);
    maintenant += 2 * 60 * 1000;
    exporteur.empiler(ficheEssai());
    await exporteur.attendre();
    assert.equal(avertissements.length, 2);
  });

  test('file pleine : le plus ancien est abandonné et compté, un seul envoi à la fois', async () => {
    let libere;
    const barriere = new Promise((resolve) => { libere = resolve; });
    let enCours = 0;
    let maxEnCours = 0;
    const { fetchImpl, appels } = fauxFetch({
      reponse: async () => {
        enCours += 1;
        maxEnCours = Math.max(maxEnCours, enCours);
        await barriere;
        enCours -= 1;

        return { ok: true, status: 200 };
      }
    });
    const lire = lecteur({ config: { ...CONFIG, timeout_ms: 5000, max_traces_en_attente: 3 } });
    const { exporteur } = creerExporteur({ fetchImpl, lire });

    for (let i = 1; i <= 6; i += 1) exporteur.empiler(ficheEssai({ id: `00000000000${i}` }));

    assert.equal(exporteur.etat(ALLUME).enAttente, 3);
    assert.equal(exporteur.etat(ALLUME).abandonnees, 3);
    libere();
    await exporteur.attendre();

    assert.equal(maxEnCours, 1);
    assert.equal(appels.length, 3);
    assert.deepEqual(
      appels.map(({ init }) => decoder(init).resourceSpans[0].scopeSpans[0].spans[0].traceId),
      ['000000000004', '000000000005', '000000000006'].map(identifiantTrace)
    );
    assert.equal(exporteur.etat(ALLUME).envoyees, 3);
  });

  test('idempotence : le même suivi renvoyé donne la même trace', async () => {
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });

    exporteur.empiler(ficheEssai());
    exporteur.empiler(ficheEssai());
    await exporteur.attendre();

    assert.deepEqual(decoder(appels[0].init), decoder(appels[1].init));
  });

  test('configuration retirée entre l\'ajout et l\'envoi : abandonné, sans requête', async () => {
    let cle = CLE;
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({
      fetchImpl,
      lire: (chemin, encodage) => lecteur({ cle, config: CONFIG })(chemin, encodage)
    });

    exporteur.empiler(ficheEssai());
    cle = '';
    await exporteur.attendre();

    assert.equal(appels.length, 0);
    assert.equal(exporteur.etat(ALLUME).abandonnees, 1);
  });

  test('interrupteur éteint entre l\'ajout et l\'envoi : la trace est jetée et comptée, sans requête', async () => {
    let switches = ALLUME;
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });

    assert.equal(exporteur.empiler(ficheEssai(), () => switches), true);
    switches = { 'langfuse.export': false, 'trace.log': true };
    await exporteur.attendre();

    assert.equal(appels.length, 0);
    assert.deepEqual(
      { enAttente: exporteur.etat(ALLUME).enAttente, abandonnees: exporteur.etat(ALLUME).abandonnees, envoyees: exporteur.etat(ALLUME).envoyees },
      { enAttente: 0, abandonnees: 1, envoyees: 0 }
    );
  });

  test('interrupteur relu avant chaque envoi : allumé il part, éteint au milieu de la file le reste est jeté', async () => {
    let switches = ALLUME;
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({
      fetchImpl: async (url, init) => {
        const reponse = await fetchImpl(url, init);

        switches = { 'langfuse.export': false }; // éteint pendant le premier envoi

        return reponse;
      }
    });

    exporteur.empiler(ficheEssai(), () => switches);
    exporteur.empiler(ficheEssai({ id: '111111111111' }), () => switches);
    exporteur.empiler(ficheEssai({ id: '222222222222' }), () => switches);
    await exporteur.attendre();

    assert.equal(appels.length, 1, 'seul le premier est parti');
    assert.equal(exporteur.etat(ALLUME).envoyees, 1);
    assert.equal(exporteur.etat(ALLUME).abandonnees, 2);
  });

  test('interrupteur illisible au moment de l\'envoi : un doute éteint, trace jetée', async () => {
    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });

    exporteur.empiler(ficheEssai(), () => { throw new Error('base fermée'); });
    await exporteur.attendre();

    assert.equal(appels.length, 0);
    assert.equal(exporteur.etat(ALLUME).abandonnees, 1);
  });
});

// ============================================================
// 3. LE RUNTIME
// ============================================================

const BASE_ENV = {
  GEMINI_AGENT_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_ENABLED: 'true',
  GEMINI_AGENT_GROUP_ENABLED: 'true',
  GEMINI_AGENT_PRIVATE_JIDS: `${ALEX},${BRUNO}`,
  GEMINI_API_KEY: 'cle-gemini-de-test',
  HOUSEKEEPER_MEMORY_WRITES: 'true',
  HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
  HOUSEKEEPER_GROUP_GATE_MODE: 'live',
  HOUSEKEEPER_DELIVERY_MODE: 'off',
  WA_RECEIVE_DIAGNOSTICS: 'false'
};

describe('runtime avec un faux Gemini', () => {
  let dir;
  let dbFile;
  let counter = 0;
  const saved = {};
  const realConsole = {};

  const withDb = (fn) => {
    const handle = new DatabaseSync(dbFile);

    try { return fn(handle); } finally { handle.close(); }
  };
  const switchTo = (name, enabled) => withDb((handle) => setSwitch(handle, name, enabled));
  const traceRows = () => withDb((handle) => handle.prepare(
    'SELECT channel, kind, outcome, reply_ms, total_ms, gemini_calls, gemini_errors, prompt_tokens, output_tokens ' +
    'FROM hk_trace ORDER BY rowid'
  ).all().map((ligne) => ({ ...ligne })));

  // script : un tour par appel, { text } ou { calls: [...] }.
  function monter(script = [], { exporter = null } = {}) {
    const calls = { generate: [], sent: [] };
    const queue = [...script];
    let envois = 0;

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        return {
          ok: true,
          json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] })
        };
      }

      calls.generate.push(JSON.parse(init.body));

      const tour = queue.shift() || { text: 'Réponse par défaut.' };
      const parties = tour.calls
        ? tour.calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))
        : [{ thought: true, text: 'réflexion interne' }, { text: tour.text }];

      return {
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: parties } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 40, thoughtsTokenCount: 10 }
        })
      };
    }

    const runtime = createAgentRuntime({
      fetchImpl,
      sendMessage: async (jid, content) => {
        envois += 1;
        calls.sent.push({ jid, text: content.text });

        return { key: { remoteJid: jid, fromMe: true, id: `BOTSENT${envois}` } };
      },
      isConnected: () => true,
      groupJid: GROUP,
      botJids: () => [SOCK_USER.id, SOCK_USER.lid],
      dbFile,
      ...(exporter ? { exporter } : {})
    });
    repliAnciensNoms(dbFile);

    return { runtime, calls };
  }

  async function ecrire(runtime, text = 'Salut, ça va ?') {
    counter += 1;
    await runtime.handleMessage({
      key: { remoteJid: ALEX, fromMe: false, id: `LF${counter}` },
      message: { conversation: text }
    }, text);
  }

  async function ecrireGroupe(runtime, text) {
    counter += 1;

    const message = {
      key: { remoteJid: GROUP, fromMe: false, id: `LFG${counter}`, participant: ALEX_LID, participantAlt: ALEX },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: text }
    };

    await runtime.handleMessage(message, text);
  }

  beforeEach(async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
    dir = await mkdtemp(join(tmpdir(), 'hk-lf-'));
    dbFile = join(dir, 'test.sqlite');

    const db = new DatabaseSync(dbFile);

    db.exec(PRODUCTION_SCHEMA);
    db.exec(OB_SCHEMA);
    db.exec(`INSERT INTO members (id, name, whatsapp_id, active) VALUES
      (1, 'Alex', '${ALEX}', 1), (2, 'Bruno', '${BRUNO}', 1),
      (3, 'Chris', '33600000003@s.whatsapp.net', 1)`);
    db.exec(`INSERT INTO hk_member_identity (member_id, lid_jid, status, private_delivery_enabled, updated_at)
      VALUES (1, '${ALEX_LID}', 'verified', 0, 'x'), (2, '100000000000002@lid', 'verified', 0, 'x')`);
    addOperation(db);
    setSwitch(db, 'trace.log', true);
    setSwitch(db, 'group.gate', true);
    db.prepare(`INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false')
      ON CONFLICT(name) DO UPDATE SET value = 'false'`).run();
    db.close();

    for (const [nom, valeur] of Object.entries(BASE_ENV)) {
      saved[nom] = process.env[nom];
      process.env[nom] = valeur;
    }

    saved.HOUSEKEEPER_BOT_JIDS = process.env.HOUSEKEEPER_BOT_JIDS;
    delete process.env.HOUSEKEEPER_BOT_JIDS;

    for (const niveau of ['log', 'warn', 'error']) {
      realConsole[niveau] = console[niveau];
      console[niveau] = () => {};
    }
  });

  afterEach(async () => {
    for (const [niveau, reel] of Object.entries(realConsole)) console[niveau] = reel;

    for (const [nom, valeur] of Object.entries(saved)) {
      if (valeur === undefined) delete process.env[nom];
      else process.env[nom] = valeur;
    }

    await rm(dir, { recursive: true, force: true });
  });

  test('interrupteur éteint juste après la mise en file : aucune requête, la trace du suivi reste écrite', async () => {
    switchTo('langfuse.export', true);
    switchTo('trace.log', true);

    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });
    const enveloppe = {
      actif: (switches) => exporteur.actif(switches),
      etat: (switches) => exporteur.etat(switches),
      attendre: () => exporteur.attendre(),
      empiler: (fiche, relire) => {
        switchTo('langfuse.export', false);

        return exporteur.empiler(fiche, relire);
      }
    };
    const { runtime } = monter([{ text: 'Ça va bien.' }], { exporter: enveloppe });

    await ecrire(runtime);
    await exporteur.attendre();

    assert.equal(appels.length, 0);
    assert.equal(exporteur.etat({ 'langfuse.export': true }).abandonnees, 1);
    assert.equal(traceRows().length, 1, 'le suivi interne n\'est pas touché');
  });

  test('tout est en place : une trace par message, extrait exact de ce que Gemini a reçu', async () => {
    switchTo('langfuse.export', true);

    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });
    const { runtime, calls } = monter([
      { calls: [{ name: 'get_current_datetime', args: {} }] },
      { text: 'Il est dix-huit heures.' }
    ], { exporter: exporteur });

    await ecrire(runtime, `Quelle heure est-il ? Mon numéro ${ALEX}`);
    await exporteur.attendre();

    assert.equal(appels.length, 1);

    const message = decoder(appels[0].init);
    const spans = message.resourceSpans[0].scopeSpans[0].spans;
    const json = JSON.stringify(message);

    assert.equal(spans.length, 3, 'une racine et deux appels à Gemini');
    assert.equal(calls.generate.length, 2);

    for (const interdit of ['cle-gemini-de-test', 'réflexion interne', "N'utilise jamais de deux-points", '33600000001', '@s.whatsapp.net']) {
      assert.ok(!json.includes(interdit), interdit);
    }

    for (const [indice, requete] of calls.generate.entries()) {
      const sources = feuilles(requete.contents);
      const entree = JSON.parse(texteAttribut(spans[indice + 1], 'langfuse.observation.input'));
      const exportees = feuilles(entree).filter((texte) => !['user', 'model'].includes(texte));

      assert.ok(exportees.length > 0);

      for (const texte of exportees) {
        // Seul le numéro est remplacé ; le reste est un extrait.
        const original = texte.replaceAll('[numéro]', '').replaceAll('[identifiant]', '');
        const fragments = original.split(/\[numéro\]|\[identifiant\]/).filter(Boolean);

        assert.ok(fragments.every((fragment) => sources.some((source) => source.includes(fragment))), texte);
      }
    }

    assert.equal(JSON.parse(texteAttribut(spans[0], 'langfuse.observation.output')), 'Il est dix-huit heures.');
    assert.ok(JSON.parse(texteAttribut(spans[0], 'langfuse.observation.input')).includes('Quelle heure est-il'));
    assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Il est dix-huit heures.' }]);
    assert.equal(traceRows().length, 1);
  });

  const conditions = {
    'fonction mesures_langfuse éteinte': () => {},
    'suivi éteint': () => { switchTo('langfuse.export', true); switchTo('trace.log', false); },
    'clé absente': () => { switchTo('langfuse.export', true); },
    'projet vide': () => { switchTo('langfuse.export', true); },
    'adresse en http hors localhost': () => { switchTo('langfuse.export', true); }
  };
  const optionsExporteur = {
    'clé absente': { lire: lecteur({ cle: null }) },
    'projet vide': { lire: lecteur({ config: { ...CONFIG, project_id: '' } }) },
    'adresse en http hors localhost': { lire: lecteur({ config: { ...CONFIG, base_url: 'http://exemple.org' } }) }
  };

  for (const [nom, preparer] of Object.entries(conditions)) {
    test(`${nom} : aucune requête vers Langfuse, même réponse`, async () => {
      preparer();

      const { fetchImpl, appels } = fauxFetch();
      const { exporteur } = creerExporteur({ fetchImpl, ...(optionsExporteur[nom] ?? {}) });
      const { runtime, calls } = monter([{ text: 'Ça va bien.' }], { exporter: exporteur });

      await ecrire(runtime);
      await exporteur.attendre();

      assert.equal(appels.length, 0);
      assert.deepEqual(calls.sent, [{ jid: ALEX, text: 'Ça va bien.' }]);
    });
  }

  test('les lignes du journal structuré sont les mêmes avec et sans export', async () => {
    const evenements = async (actif) => {
      const lignesJournal = [];
      const reel = console.log;

      console.log = (...args) => lignesJournal.push(args.join(' '));

      try {
        if (actif) switchTo('langfuse.export', true);

        const { exporteur } = creerExporteur();
        const { runtime } = monter([{ calls: [{ name: 'get_current_datetime', args: {} }] }, { text: 'Voilà.' }],
          actif ? { exporter: exporteur } : {});

        await ecrire(runtime);
        await exporteur.attendre();

        return lignesJournal.filter((ligne) => ligne.startsWith('{"log":"housekeeper"'))
          .map((ligne) => JSON.parse(ligne).event);
      } finally {
        console.log = reel;
      }
    };

    const sans = await evenements(false);

    assert.deepEqual(sans, ['received', 'gemini', 'tool', 'gemini', 'reply', 'done']);
    assert.deepEqual(await evenements(true), sans);
  });

  const pannes = {
    'aucune réponse de Langfuse': async () => new Promise(() => {}),
    'erreur réseau': async () => { throw new Error('ECONNRESET'); },
    'réponse 401': async () => ({ ok: false, status: 401 }),
    'réponse 500': async () => ({ ok: false, status: 500 })
  };

  for (const [nom, reponse] of Object.entries(pannes)) {
    test(`non-interférence, ${nom} : même réponse, même suivi que sans exporteur`, async () => {
      switchTo('langfuse.export', true);

      const rejets = [];
      const ecouteur = (raison) => rejets.push(raison);

      process.on('unhandledRejection', ecouteur);

      try {
        const sans = monter([{ calls: [{ name: 'get_current_datetime', args: {} }] }, { text: 'Voilà l\'heure.' }]);

        await ecrire(sans.runtime);

        const reference = { sent: sans.calls.sent, trace: traceRows() };

        withDb((handle) => handle.exec('DELETE FROM hk_trace; DELETE FROM agent_turns; DELETE FROM wa_entree;'));

        const { fetchImpl, appels } = fauxFetch({ reponse });
        const { exporteur } = creerExporteur({
          fetchImpl, lire: lecteur({ config: { ...CONFIG, timeout_ms: 30 } })
        });
        const avec = monter([{ calls: [{ name: 'get_current_datetime', args: {} }] }, { text: 'Voilà l\'heure.' }],
          { exporter: exporteur });

        await ecrire(avec.runtime);

        // La réponse et le suivi sont écrits avant la fin de l'envoi (horloge simulée : mêmes temps).
        assert.deepEqual(avec.calls.sent, reference.sent);
        assert.deepEqual(traceRows(), reference.trace);

        await exporteur.attendre();
        await new Promise((resolve) => { setTimeout(resolve, 20); });

        assert.equal(appels.length, 1);
        assert.equal(exporteur.etat(ALLUME).echecs, 1);
        assert.deepEqual(rejets, []);
      } finally {
        process.off('unhandledRejection', ecouteur);
      }
    });
  }

  test('groupe : message retenu exporté sans la mémoire de la semaine ni le nom ; non retenu, aucune trace', async () => {
    switchTo('langfuse.export', true);
    switchTo('memory.week', true);
    switchTo('memory.search', true);

    const { fetchImpl, appels } = fauxFetch();
    const { exporteur } = creerExporteur({ fetchImpl });
    const { runtime, calls } = monter([{ text: 'C\'est noté.' }], { exporter: exporteur });

    // Non retenu : ni appel à Gemini ni trace.
    await ecrireGroupe(runtime, 'on mange quoi ce soir');
    await exporteur.attendre();
    assert.equal(calls.generate.length, 0);
    assert.equal(appels.length, 0);

    // Retenu (lexique) : la mémoire de la semaine part chez Gemini, pas chez Langfuse.
    await ecrireGroupe(runtime, 'la poubelle est pleine');
    await exporteur.attendre();

    assert.equal(calls.generate.length, 1);
    assert.ok(JSON.stringify(calls.generate[0].contents).includes('on mange quoi ce soir'),
      'le contexte de la semaine est bien envoyé à Gemini');
    assert.equal(appels.length, 1);

    const json = JSON.stringify(decoder(appels[0].init));
    const racine = decoder(appels[0].init).resourceSpans[0].scopeSpans[0].spans[0];

    assert.ok(!json.includes('on mange quoi ce soir'));
    assert.ok(!json.includes('Alex'), 'le nom de l\'auteur ne part pas');
    assert.ok(json.includes('la poubelle est pleine'));
    assert.deepEqual(attributs(racine)['langfuse.trace.tags'].arrayValue.values.map((v) => v.stringValue), ['groupe', 'text']);
  });
});
