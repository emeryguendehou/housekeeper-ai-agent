// Essai de la liaison avec Langfuse (E03 lot 2). À lancer par l'administrateur, UNE FOIS la clé et la configuration posées
// (secrets/langfuse_secret_key, config/langfuse.json). C'est le seul outil qui parle au réseau, et seulement vers
// l'adresse de config/langfuse.json.
//
//   node tools/langfuseEssai.js [--auth bearer|basic] [--sans-gzip]
//
// - Envoie UNE trace d'essai dont le texte est écrit dans cet outil (aucune donnée du foyer, aucune base lue),
//   avec la même requête que l'agent : même chemin, mêmes en-têtes, même forme.
// - Imprime le code HTTP, le mode d'authentification essayé et la marche à suivre selon le code. La clé n'est
//   jamais imprimée (ni dans la sortie, ni dans les erreurs).
// - --auth remplace le mode du fichier le temps de l'essai : bearer (clé secrète seule) ou basic (clé publique et
//   clé secrète, il faut alors public_key dans config/langfuse.json). Le fichier n'est pas modifié ; le mode qui
//   répond 200 se reporte à la main dans config/langfuse.json (clé « auth »).
// - Une trace d'essai apparaît dans le projet Langfuse sous le nom « message », avec l'étiquette « essai ».
//
// Sorties JSON, erreurs en français. Code de sortie 0 si le serveur répond 200, 1 sinon, 2 pour un mauvais usage
// ou une configuration incomplète.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  construireOtlp,
  corpsRequete,
  enTetes,
  fichierLangfuse,
  lireConfigLangfuse
} from '../src/langfuse.js';

class Usage extends Error {}

const CONSEILS = {
  200: 'La liaison fonctionne. Le mode d\'authentification utilisé est le bon.',
  400: 'Langfuse a refusé la forme de la requête. Garde ce résultat tel quel pour le corriger dans le code.',
  401: 'Clé refusée. Vérifie secrets/langfuse_secret_key (clé secrète du bon projet), puis essaie l\'autre mode avec --auth basic ou --auth bearer.',
  403: 'Accès refusé. La clé n\'a pas le droit d\'écrire dans ce projet.',
  404: 'Adresse inconnue. Vérifie base_url dans config/langfuse.json (région du compte).',
  429: 'Trop de requêtes. Réessaie plus tard.'
};

export function lireArguments(argv) {
  const options = { auth: null, gzip: true };

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--sans-gzip') {
      options.gzip = false;
    } else if (argv[i] === '--auth') {
      i += 1;

      if (!['bearer', 'basic'].includes(argv[i])) throw new Usage('--auth attendu : bearer ou basic.');

      options.auth = argv[i];
    } else {
      throw new Usage(`Option inconnue : ${argv[i]}`);
    }
  }

  return options;
}

const MANQUE = {
  cle: 'La clé secrète manque ou n\'a pas la forme sk-lf- (secrets/langfuse_secret_key, variable LANGFUSE_SECRET_KEY_FILE).',
  configuration: 'Le fichier config/langfuse.json manque ou est illisible.',
  projet: 'project_id manque dans config/langfuse.json.',
  adresse: 'base_url de config/langfuse.json doit être en https (http seulement vers la machine locale).',
  cle_publique: 'Le mode basic demande public_key dans config/langfuse.json.'
};

// La fiche est celle d'un message d'essai : mêmes champs que le suivi, texte fixe.
export function ficheEssai(maintenant = new Date()) {
  const debut = maintenant.getTime();

  return {
    id: `essai${debut.toString(16)}`,
    recuMs: debut,
    canal: 'private',
    genre: 'essai',
    issue: 'replied',
    replyMs: 400,
    totalMs: 450,
    appels: 1,
    erreurs: 0,
    gens: [{
      modele: 'essai',
      debutMs: debut + 20,
      ms: 380,
      statut: 200,
      usage: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 0 },
      corps: JSON.stringify({
        systemInstruction: { parts: [{ text: 'Essai de la liaison.' }] },
        contents: [{ role: 'user', parts: [{ text: 'Essai de la liaison avec Langfuse.' }] }],
        tools: [],
        generationConfig: {}
      }),
      reponse: { candidates: [{ content: { parts: [{ text: 'La liaison répond.' }] } }] }
    }]
  };
}

export async function executer(argv, {
  env = process.env, lire = readFileSync, fetchImpl = (...args) => globalThis.fetch(...args), maintenant = new Date()
} = {}) {
  const options = lireArguments(argv);

  // --auth remplace le mode lu dans le fichier, en mémoire seulement (le fichier n'est jamais écrit).
  const lireAvecMode = (chemin, encodage) => {
    const texte = lire(chemin, encodage);

    if (!options.auth || chemin !== fichierLangfuse(env)) return texte;

    return JSON.stringify({ ...JSON.parse(String(texte)), auth: options.auth });
  };
  const lecture = lireConfigLangfuse({ env, lire: lireAvecMode });

  if (!lecture.pret) throw new Usage(MANQUE[lecture.manque] ?? 'Configuration Langfuse incomplète.');

  const config = lecture.config;

  const message = construireOtlp(ficheEssai(maintenant), { max: config.maxChars });
  const controleur = new AbortController();
  const minuterie = setTimeout(() => controleur.abort(), config.timeoutMs);
  let statut = null;
  let raison = null;

  try {
    const reponse = await fetchImpl(config.url, {
      method: 'POST',
      headers: enTetes(config, { gzip: options.gzip }),
      body: corpsRequete(message, { gzip: options.gzip }),
      signal: controleur.signal,
      redirect: 'error'
    });

    statut = Number(reponse?.status) || null;
    await reponse?.body?.cancel?.();
  } catch {
    raison = controleur.signal.aborted ? 'délai dépassé' : 'erreur réseau (adresse, pare-feu ou certificat)';
  } finally {
    clearTimeout(minuterie);
  }

  return {
    ok: statut === 200,
    statut,
    raison,
    mode_authentification: config.auth,
    gzip: options.gzip,
    hote: new URL(config.url).host,
    trace: message.resourceSpans[0].scopeSpans[0].spans[0].traceId,
    conseil: statut !== null ? (CONSEILS[statut] ?? 'Réponse inattendue de Langfuse, garde ce code pour la suite.')
      : 'Aucune réponse de Langfuse, vérifie base_url et la connexion.'
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const resultat = await executer(process.argv.slice(2));

    process.stdout.write(`${JSON.stringify(resultat, null, 2)}\n`);
    process.exitCode = resultat.ok ? 0 : 1;
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
