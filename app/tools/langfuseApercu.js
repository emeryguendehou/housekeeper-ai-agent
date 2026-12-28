// Aperçu de ce qui partirait vers Langfuse (E03 lot 2), SANS RÉSEAU et SUR UNE COPIE de la base.
//
//   node tools/langfuseApercu.js --db <copie> --par <prénom> [--texte "<message>"] [--groupe]
//
// - Joue un message de la personne donnée dans le vrai code de l'agent (mêmes outils, même suivi, même exporteur),
//   avec un faux Gemini (un appel d'outil, puis une réponse écrite dans cet outil) et un faux envoi WhatsApp.
//   Aucun appel à Gemini, à Langfuse ni à WhatsApp : la requête que l'agent enverrait à Langfuse est interceptée,
//   décompressée et imprimée (la clé est masquée).
// - La base donnée doit être une COPIE : le chemin et l'identifiant de fichier de data/housekeeper.sqlite sont
//   refusés. Le message joué laisse ses traces habituelles dans la copie (tour de conversation, suivi), et les
//   fonctions « suivi » et « mesures_langfuse » y sont allumées pour l'essai. Jette la copie ensuite.
// - --groupe joue le message comme un message du groupe (texte par défaut retenu par le filtre) : le contexte de la
//   semaine, le nom de l'auteur et les résultats de recherche de l'historique ne figurent jamais dans l'envoi.
// - Le texte imprimé est celui qui partirait, donc il peut contenir des données du foyer présentes dans la copie
//   (résultats des outils). Ne le colle nulle part.
//
// Sortie JSON : { exporte, raison, requete: { url, entetes, corps } }. Erreurs en français.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { createAgentRuntime } from '../src/agentRuntime.js';
import { chargerFonctions } from '../src/fonctions.js';
import { createLangfuseExporter } from '../src/langfuse.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

const GROUPE_FICTIF = '120363000000000000@g.us';
const FONCTIONS_NEUVES = [
  { nom: 'mesures_langfuse', libelle: 'mesures Langfuse', anciens: ['langfuse.export'], variables: {} },
  { nom: 'mesures_tri', libelle: 'mesures du tri du groupe', anciens: ['gate.measure'], variables: {} },
  { nom: 'cahier_garde', libelle: 'garde du cahier', anciens: ['handbook.colon_guard'], variables: {} }
];

export function lireArguments(argv) {
  const options = { groupe: false };
  const AVEC_VALEUR = { '--db': 'db', '--par': 'par', '--texte': 'texte' };

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--groupe') {
      options.groupe = true;
    } else if (argv[i] in AVEC_VALEUR) {
      i += 1;

      if (argv[i] === undefined) throw new Usage(`Valeur manquante pour ${argv[i - 1]}.`);

      options[AVEC_VALEUR[argv[i - 1]]] = argv[i];
    } else {
      throw new Usage(`Option inconnue : ${argv[i]}`);
    }
  }

  if (!options.db) throw new Usage('--db est obligatoire (une copie de la base).');
  if (!options.par) throw new Usage('--par est obligatoire (un prénom du foyer).');

  options.texte ??= options.groupe ? 'la poubelle est pleine' : 'Quelle heure est-il ?';

  return options;
}

// Le catalogue d'essai ajoute les trois fonctions du lot 2 si le vrai catalogue ne les a pas encore.
function ecrireCatalogue(dossier) {
  const fonctions = chargerFonctions();
  const connus = new Set(fonctions.map((fonction) => fonction.nom));
  const fichier = join(dossier, 'fonctions.json');

  writeFileSync(fichier, JSON.stringify({
    fonctions: [...fonctions, ...FONCTIONS_NEUVES.filter((fonction) => !connus.has(fonction.nom))]
  }));

  return fichier;
}

function allumer(db, noms) {
  db.exec('PRAGMA busy_timeout = 5000');

  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sw_fonctions'").get()) {
    throw new Usage('Cette copie n\'a pas la table des fonctions (sw_fonctions). Prends une copie récente de la base.');
  }

  for (const nom of noms) {
    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour)
      VALUES (?, 1, 'apercu-langfuse', ?)
      ON CONFLICT(nom) DO UPDATE SET allumee = 1`).run(nom, new Date().toISOString());
  }
}

export async function executer(argv) {
  const options = lireArguments(argv);
  const chemin = refuserVraieBase(options.db);
  const dossier = mkdtempSync(join(tmpdir(), 'hk-langfuse-apercu-'));
  const sauve = {};
  const VARIABLES = {
    GEMINI_AGENT_ENABLED: 'true',
    GEMINI_AGENT_PRIVATE_ENABLED: 'true',
    GEMINI_AGENT_GROUP_ENABLED: options.groupe ? 'true' : 'false',
    GEMINI_API_KEY: 'cle-fictive-apercu',
    HOUSEKEEPER_DELIVERY_MODE: 'off',
    HOUSEKEEPER_GROUP_GATE_MODE: options.groupe ? 'live' : 'off',
    WA_RECEIVE_DIAGNOSTICS: 'false',
    HOUSEKEEPER_FONCTIONS_FILE: ecrireCatalogue(dossier)
  };

  try {
    const db = new DatabaseSync(chemin);
    let membre;

    try {
      allumer(db, ['suivi', 'mesures_langfuse', ...(options.groupe ? ['conversation_groupe'] : [])]);
      membre = db.prepare(`SELECT m.name, m.whatsapp_id, i.lid_jid FROM members AS m
        LEFT JOIN hk_member_identity AS i ON i.member_id = m.id
        WHERE m.name = ? AND m.active = 1`).get(options.par);
    } finally {
      db.close();
    }

    if (!membre?.whatsapp_id) throw new Usage('Prénom inconnu ou sans identifiant WhatsApp dans cette copie.');

    VARIABLES.GEMINI_AGENT_PRIVATE_JIDS = membre.whatsapp_id;

    for (const [nom, valeur] of Object.entries(VARIABLES)) {
      sauve[nom] = process.env[nom];
      process.env[nom] = valeur;
    }

    // Un faux Gemini : un appel d'outil, puis une réponse.
    const gemini = [
      { calls: [{ name: 'get_current_datetime', args: {} }] },
      { text: 'Voici ma réponse d\'essai.' }
    ];
    const fetchGemini = async (url) => {
      if (url.includes('/models?')) {
        return {
          ok: true,
          json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] })
        };
      }

      const tour = gemini.shift() ?? { text: 'Voici ma réponse d\'essai.' };
      const parts = tour.calls
        ? tour.calls.map((appel) => ({ functionCall: { name: appel.name, args: appel.args ?? {} } }))
        : [{ text: tour.text }];

      return {
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 40, thoughtsTokenCount: 10 }
        })
      };
    };

    // L'exporteur voit une clé et une configuration fictives ; sa requête est interceptée, rien ne sort.
    const interceptees = [];
    const lire = (fichier) => {
      if (fichier === '/apercu/cle') return 'sk-lf-apercu-cle-fictive';
      if (fichier === '/apercu/langfuse.json') {
        return JSON.stringify({ base_url: 'https://cloud.langfuse.com', project_id: 'projet-apercu', timeout_ms: 5000 });
      }

      throw new Error('absent');
    };
    const exporteur = createLangfuseExporter({
      env: { LANGFUSE_SECRET_KEY_FILE: '/apercu/cle', HOUSEKEEPER_LANGFUSE_FILE: '/apercu/langfuse.json' },
      lire,
      logger: { warn() {}, log() {} },
      fetchImpl: async (url, init) => {
        interceptees.push({ url, init });

        return { ok: true, status: 200 };
      }
    });

    const jidGroupe = GROUPE_FICTIF;
    const runtime = createAgentRuntime({
      fetchImpl: fetchGemini,
      sendMessage: async (jid) => ({ key: { remoteJid: jid, fromMe: true, id: 'APERCU-ENVOI' } }),
      isConnected: () => true,
      groupJid: jidGroupe,
      botJids: () => [],
      dbFile: chemin,
      exporter: exporteur
    });
    const bruit = { log: console.log, warn: console.warn, error: console.error };

    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};

    try {
      const cle = options.groupe
        ? {
          remoteJid: jidGroupe, fromMe: false, id: `APERCU-${Date.now()}`,
          participant: membre.lid_jid || membre.whatsapp_id, participantAlt: membre.whatsapp_id
        }
        : { remoteJid: membre.whatsapp_id, fromMe: false, id: `APERCU-${Date.now()}` };

      await runtime.handleMessage({
        key: cle,
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: options.texte }
      }, options.texte);
      await exporteur.attendre();
    } finally {
      Object.assign(console, bruit);
    }

    if (!interceptees.length) {
      return {
        exporte: false,
        raison: options.groupe
          ? 'Aucun envoi : le message du groupe n\'a pas été retenu par le filtre, ou l\'auteur n\'est pas reconnu dans cette copie.'
          : 'Aucun envoi : la personne n\'est pas autorisée en privé dans cette copie, ou l\'agent n\'a pas appelé Gemini.',
        requete: null
      };
    }

    const { url, init } = interceptees[0];
    const octets = init.headers['Content-Encoding'] === 'gzip' ? gunzipSync(init.body) : Buffer.from(init.body);

    return {
      exporte: true,
      raison: null,
      requete: {
        url,
        entetes: { ...init.headers, Authorization: `${init.headers.Authorization.split(' ')[0]} (clé masquée)` },
        corps: JSON.parse(octets.toString('utf8'))
      }
    };
  } finally {
    for (const [nom, valeur] of Object.entries(sauve)) {
      if (valeur === undefined) delete process.env[nom];
      else process.env[nom] = valeur;
    }

    rmSync(dossier, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${JSON.stringify(await executer(process.argv.slice(2)), null, 2)}\n`);
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
