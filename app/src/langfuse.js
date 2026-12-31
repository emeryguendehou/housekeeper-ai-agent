// Export des mesures vers Langfuse (E03 lot 2, lot A). ÉTEINT par défaut.
//
// Rien n'est créé (ni file, ni minuterie, ni requête) tant qu'une de ces cinq conditions manque :
//   1. la fonction mesures_langfuse (ancien nom d'interrupteur langfuse.export) est allumée, relue à chaque message ;
//   2. le suivi (fonction suivi, interrupteur trace.log) est actif : sans lui il n'y a pas de trace ;
//   3. une clé non vide qui commence par sk-lf-, lue dans le fichier désigné par LANGFUSE_SECRET_KEY_FILE
//      (même mécanisme que secrets.js) ;
//   4. un project_id non vide dans config/langfuse.json ;
//   5. une adresse https:// (ou http:// vers localhost seulement) dans config/langfuse.json.
// Une fonction absente du catalogue (config/fonctions.json) compte comme éteinte, sans erreur.
//
// Ce qui part : seulement ce que Gemini a reçu et répondu, par construction. Le texte du prompt système
// n'est pas exporté (empreinte de 12 caractères et longueur), la liste des outils non plus (leur nombre), et dans le
// groupe ni la mémoire des 7 derniers jours ni les résultats de search_history. Toute suite de 9 chiffres ou plus et
// tout identifiant WhatsApp sont remplacés. Aucun identifiant de personne ni de session.
//
// Envoi : OTLP/HTTP en JSON, une requête à la fois, interruption au bout de timeout_ms, aucune nouvelle tentative.
// Aucune dépendance : fetch, zlib et crypto de Node. Rien ne s'exécute dans le chemin de la réponse : le suivi
// pousse seulement une fiche dans la file, la construction et l'envoi se font après. Un échec n'a aucun effet sur
// la réponse (compteur et un avertissement par heure au plus, avec le seul code HTTP).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

export const INTERRUPTEUR_LANGFUSE = 'langfuse.export';
export const CHEMIN_OTLP = '/api/public/otel/v1/traces';
export const VERSION_INGESTION = '4';

export function fichierLangfuse(env = process.env) {
  return env.HOUSEKEEPER_LANGFUSE_FILE || '/app/config/langfuse.json';
}

export const DEFAUTS = Object.freeze({
  timeout_ms: 5000,
  max_chars: 20000,
  max_traces_en_attente: 50,
  auth: 'bearer',
  gzip: true
});

const HOTES_LOCAUX = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const HEURE_MS = 60 * 60 * 1000;

function entierDans(valeur, min, max, defaut) {
  return Number.isInteger(valeur) && valeur >= min && valeur <= max ? valeur : defaut;
}

// https:// partout, http:// seulement vers la machine locale. Retourne l'adresse sans barre finale, ou null.
export function adresseAcceptee(texte) {
  let url;

  try {
    url = new URL(String(texte ?? '').trim());
  } catch {
    return null;
  }

  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'https:' && url.hostname) return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  if (url.protocol === 'http:' && HOTES_LOCAUX.has(url.hostname)) return `${url.origin}${url.pathname}`.replace(/\/+$/, '');

  return null;
}

// Lit la clé et la configuration. Ne lève jamais. { pret: true, config } ou { pret: false, manque }.
// La clé ne figure que dans config.cle (jamais journalisée ni copiée ailleurs).
export function lireConfigLangfuse({ env = process.env, lire = readFileSync } = {}) {
  const fichierCle = String(env.LANGFUSE_SECRET_KEY_FILE || '').trim();
  let cle = '';

  if (fichierCle) {
    try {
      cle = String(lire(fichierCle, 'utf8')).trim();
    } catch {
      cle = '';
    }
  }

  if (!cle.startsWith('sk-lf-')) return { pret: false, manque: 'cle' };

  let json;

  try {
    json = JSON.parse(String(lire(fichierLangfuse(env), 'utf8')));
  } catch {
    return { pret: false, manque: 'configuration' };
  }

  if (!json || typeof json !== 'object' || Array.isArray(json)) return { pret: false, manque: 'configuration' };

  const projet = typeof json.project_id === 'string' ? json.project_id.trim() : '';

  if (!projet) return { pret: false, manque: 'projet' };

  const adresse = adresseAcceptee(json.base_url);

  if (!adresse) return { pret: false, manque: 'adresse' };

  const auth = json.auth === 'basic' ? 'basic' : 'bearer';
  const clePublique = typeof json.public_key === 'string' ? json.public_key.trim() : '';

  if (auth === 'basic' && !clePublique) return { pret: false, manque: 'cle_publique' };

  return {
    pret: true,
    config: {
      url: `${adresse}${CHEMIN_OTLP}`,
      projet,
      auth,
      clePublique,
      cle,
      timeoutMs: entierDans(json.timeout_ms, 1, 60000, DEFAUTS.timeout_ms),
      maxChars: entierDans(json.max_chars, 50, 200000, DEFAUTS.max_chars),
      maxFile: entierDans(json.max_traces_en_attente, 1, 1000, DEFAUTS.max_traces_en_attente),
      gzip: json.gzip !== false
    }
  };
}

// ============================================================
// CONSTRUCTION DU MESSAGE OTLP (pure, sans réseau)
// ============================================================

const sha = (texte) => createHash('sha256').update(texte).digest('hex');

// Identifiant de trace sur 32 caractères hexadécimaux, dérivé de l'identifiant du suivi local : un renvoi écrase la
// même trace (idempotent). Les identifiants de span (16 caractères) dérivent de celui-ci et de leur rang.
export const identifiantTrace = (idLocal) => sha(`hk-trace:${idLocal}`).slice(0, 32);
export const identifiantSpan = (idTrace, rang) => sha(`${idTrace}:${rang}`).slice(0, 16);

const nanos = (ms) => String(BigInt(Math.round(Number(ms) || 0)) * 1000000n);

const chaine = (valeur) => ({ stringValue: String(valeur) });
const attribut = (cle, valeur) => ({ key: cle, value: chaine(valeur) });

// Remplacements : suites de 9 chiffres ou plus, identifiants WhatsApp (numéro, @lid, groupe).
export function masquer(texte) {
  return String(texte)
    .replace(/[A-Za-z0-9_.:+-]*@(?:s\.whatsapp\.net|lid|g\.us)(?![A-Za-z0-9])/g, '[identifiant]')
    .replace(/\+?\d{9,}/g, '[numéro]');
}

// En-têtes du bloc d'historique d'un groupe : mémoire des 7 jours (conversationMemory.js) et fil unifié
// (noyau/fil.js).
const HISTORIQUES_GROUPE = ['Messages du groupe des ', 'Fil du groupe sur les '];

// Texte d'un tour : en groupe, le bloc d'historique et la ligne qui nomme l'auteur sont retirés (INV-1, Q2 et Q6).
// Retourne le texte nettoyé et tronqué à max caractères.
export function nettoyerTexte(texte, { groupe = false, max = DEFAUTS.max_chars } = {}) {
  let valeur = String(texte);

  if (groupe) {
    valeur = valeur
      .split('\n\n')
      .filter((bloc) => !HISTORIQUES_GROUPE.some((entete) => bloc.startsWith(entete)))
      .join('\n\n')
      .split('\n')
      .filter((ligne) => !ligne.startsWith('L\'auteur identifié par l\'application est '))
      .join('\n');
  }

  valeur = masquer(valeur);

  return [...valeur].length > max ? [...valeur].slice(0, max).join('') : valeur;
}

function nettoyerValeur(valeur, options, profondeur = 0) {
  if (typeof valeur === 'string') return nettoyerTexte(valeur, options);
  if (profondeur > 8) return null;
  if (Array.isArray(valeur)) return valeur.map((element) => nettoyerValeur(element, options, profondeur + 1));

  if (valeur && typeof valeur === 'object') {
    return Object.fromEntries(Object.entries(valeur)
      .map(([cle, contenu]) => [cle, nettoyerValeur(contenu, options, profondeur + 1)]));
  }

  // Un nombre de 9 chiffres ou plus (un numéro) est remplacé comme dans un texte.
  if (typeof valeur === 'number') return /\d{9,}/.test(String(Math.trunc(Math.abs(valeur)))) ? '[numéro]' : valeur;

  return typeof valeur === 'boolean' ? valeur : null;
}

// Liste blanche des parties : texte, appel d'outil, résultat d'outil. Tout le reste (pensée, signature) est ignoré.
function nettoyerParties(parties, options) {
  const resultat = [];

  for (const partie of Array.isArray(parties) ? parties : []) {
    if (!partie || typeof partie !== 'object' || partie.thought) continue;

    if (typeof partie.text === 'string') {
      resultat.push({ text: nettoyerTexte(partie.text, options) });
    } else if (partie.functionCall && typeof partie.functionCall.name === 'string') {
      resultat.push({
        functionCall: {
          name: partie.functionCall.name,
          args: nettoyerValeur(partie.functionCall.args ?? {}, options)
        }
      });
    } else if (partie.functionResponse && typeof partie.functionResponse.name === 'string') {
      // Groupe : le résultat de search_history contient l'historique du groupe, il ne part pas.
      if (options.groupe && partie.functionResponse.name === 'search_history') continue;

      resultat.push({
        functionResponse: {
          name: partie.functionResponse.name,
          response: nettoyerValeur(partie.functionResponse.response ?? {}, options)
        }
      });
    }
  }

  return resultat;
}

export function nettoyerContenus(contenus, options) {
  const resultat = [];

  for (const tour of Array.isArray(contenus) ? contenus : []) {
    const parties = nettoyerParties(tour?.parts, options);

    if (parties.length) resultat.push({ role: tour?.role === 'model' ? 'model' : 'user', parts: parties });
  }

  return resultat;
}

function lireCorps(corps) {
  try {
    const objet = JSON.parse(corps);

    return objet && typeof objet === 'object' ? objet : null;
  } catch {
    return null;
  }
}

function partiesReponse(reponse) {
  const parties = reponse?.candidates?.[0]?.content?.parts;

  return Array.isArray(parties) ? parties : [];
}

const textesDe = (parties) => parties.filter((partie) => typeof partie.text === 'string').map((partie) => partie.text);

// Dernier tour de l'utilisateur qui porte du texte : c'est ce que la personne a écrit, avec le contexte du code.
function entreeRacine(contenus) {
  for (let i = contenus.length - 1; i >= 0; i -= 1) {
    if (contenus[i].role !== 'user') continue;

    const textes = textesDe(contenus[i].parts);

    if (textes.length) return textes.join('\n');
  }

  return '';
}

// fiche : { id, recuMs, finMs, canal, genre, issue, replyMs, totalMs, appels, erreurs, gens: [{ modele, debutMs, ms,
// statut, usage, corps, reponse }] }. Retourne le message OTLP/JSON, ou null s'il n'y a eu aucun appel Gemini.
export function construireOtlp(fiche, { max = DEFAUTS.max_chars } = {}) {
  const gens = Array.isArray(fiche?.gens) ? fiche.gens : [];

  if (!gens.length) return null;

  const groupe = fiche.canal === 'group';
  const options = { groupe, max };
  const idTrace = identifiantTrace(fiche.id);
  const idRacine = identifiantSpan(idTrace, 0);
  const etiquettes = [groupe ? 'groupe' : 'prive', fiche.genre];
  const commun = [
    attribut('langfuse.trace.name', 'message'),
    {
      key: 'langfuse.trace.tags',
      value: { arrayValue: { values: etiquettes.map(chaine) } }
    }
  ];

  const spans = [];
  const sorties = [];
  let entree = '';

  gens.forEach((gen, indice) => {
    const corps = lireCorps(gen.corps);
    const contenus = nettoyerContenus(corps?.contents, options);
    const parties = nettoyerParties(partiesReponse(gen.reponse), options);
    const systeme = String(corps?.systemInstruction?.parts?.[0]?.text ?? '');
    const outils = Array.isArray(corps?.tools?.[0]?.functionDeclarations)
      ? corps.tools[0].functionDeclarations.length : 0;
    const erreur = gen.statut !== 200;
    const debut = Number(gen.debutMs) || fiche.recuMs;
    const attributs = [
      ...commun,
      attribut('langfuse.observation.type', 'generation'),
      attribut('langfuse.observation.model.name', gen.modele),
      attribut('langfuse.observation.input', JSON.stringify(contenus)),
      attribut('langfuse.observation.metadata.http_status', gen.statut),
      attribut('langfuse.observation.metadata.prompt_empreinte', systeme ? sha(systeme).slice(0, 12) : ''),
      attribut('langfuse.observation.metadata.prompt_longueur', [...systeme].length),
      attribut('langfuse.observation.metadata.outils_nombre', outils)
    ];

    if (!erreur) {
      attributs.push(attribut('langfuse.observation.output', JSON.stringify(parties)));
      sorties.push(parties);
    } else {
      attributs.push(
        attribut('langfuse.observation.level', 'ERROR'),
        attribut('langfuse.observation.status_message', gen.statut ? `HTTP ${gen.statut}` : 'délai ou réseau')
      );
    }

    if (gen.usage && typeof gen.usage === 'object') {
      const entrant = Number(gen.usage.promptTokenCount) || 0;
      const sortant = (Number(gen.usage.candidatesTokenCount) || 0) + (Number(gen.usage.thoughtsTokenCount) || 0);

      attributs.push(attribut('langfuse.observation.usage_details',
        JSON.stringify({ input: entrant, output: sortant, total: entrant + sortant })));
    }

    if (!entree) entree = entreeRacine(contenus);

    spans.push({
      traceId: idTrace,
      spanId: identifiantSpan(idTrace, indice + 1),
      parentSpanId: idRacine,
      name: 'gemini',
      kind: 1,
      startTimeUnixNano: nanos(debut),
      endTimeUnixNano: nanos(debut + (Number(gen.ms) || 0)),
      attributes: attributs,
      status: { code: erreur ? 2 : 1 }
    });
  });

  // Sortie de la racine : le texte de la dernière réponse qui en contient, sinon vide.
  let sortie = '';

  for (let i = sorties.length - 1; i >= 0; i -= 1) {
    const textes = textesDe(sorties[i]);

    if (textes.length) {
      sortie = textes.join('\n');
      break;
    }
  }

  const fin = fiche.recuMs + (Number.isFinite(fiche.replyMs) && fiche.replyMs !== null ? fiche.replyMs : fiche.totalMs);
  const racine = {
    traceId: idTrace,
    spanId: idRacine,
    name: 'message',
    kind: 1,
    startTimeUnixNano: nanos(fiche.recuMs),
    endTimeUnixNano: nanos(fin),
    attributes: [
      ...commun,
      attribut('langfuse.observation.type', 'span'),
      attribut('langfuse.observation.input', JSON.stringify(entree)),
      attribut('langfuse.observation.output', JSON.stringify(sortie)),
      attribut('langfuse.trace.metadata.issue', fiche.issue),
      attribut('langfuse.trace.metadata.reply_ms', fiche.replyMs ?? ''),
      attribut('langfuse.trace.metadata.total_ms', fiche.totalMs),
      attribut('langfuse.trace.metadata.appels', fiche.appels),
      attribut('langfuse.trace.metadata.erreurs', fiche.erreurs)
    ],
    status: { code: 1 }
  };

  return {
    resourceSpans: [{
      resource: { attributes: [attribut('service.name', 'housekeeper-agent')] },
      scopeSpans: [{ scope: { name: 'housekeeper-agent' }, spans: [racine, ...spans] }]
    }]
  };
}

export function enTetes(config, { gzip = false } = {}) {
  const entetes = {
    'Content-Type': 'application/json',
    'langfuse-project-id': config.projet,
    'x-langfuse-ingestion-version': VERSION_INGESTION
  };

  entetes.Authorization = config.auth === 'basic'
    ? `Basic ${Buffer.from(`${config.clePublique}:${config.cle}`).toString('base64')}`
    : `Bearer ${config.cle}`;

  if (gzip) entetes['Content-Encoding'] = 'gzip';

  return entetes;
}

// Corps de la requête : JSON, compressé en gzip sauf demande contraire.
export function corpsRequete(message, { gzip = true } = {}) {
  const json = Buffer.from(JSON.stringify(message), 'utf8');

  return gzip ? gzipSync(json) : json;
}

// ============================================================
// EXPORTEUR (file bornée, une requête à la fois)
// ============================================================

class ErreurEnvoi extends Error {
  constructor(code) {
    super(`Langfuse ${code}`);
    this.code = code;
  }
}

export function createLangfuseExporter({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  clock = () => new Date(),
  logger = console,
  lire = readFileSync
} = {}) {
  let file = null;       // créée au premier ajout seulement
  let enCours = false;
  let dernierAvertissement = -Infinity;
  const compteurs = { envoyees: 0, echecs: 0, abandonnees: 0 };

  const configuration = () => {
    try {
      return lireConfigLangfuse({ env, lire });
    } catch {
      return { pret: false, manque: 'configuration' };
    }
  };

  function avertir(code) {
    try {
      const maintenant = clock().getTime();

      if (maintenant - dernierAvertissement < HEURE_MS) return;

      dernierAvertissement = maintenant;
      logger.warn(`⚠️ Mesures Langfuse non envoyées (${code}).`);
    } catch {
      // Le journal ne gêne jamais.
    }
  }

  async function poster(message, config) {
    const controleur = new AbortController();
    let minuterie;
    const delai = new Promise((_, rejeter) => {
      minuterie = setTimeout(() => {
        controleur.abort();
        rejeter(new ErreurEnvoi('délai'));
      }, config.timeoutMs);
      minuterie.unref?.();
    });

    try {
      const reponse = await Promise.race([
        fetchImpl(config.url, {
          method: 'POST',
          headers: enTetes(config, { gzip: config.gzip }),
          body: corpsRequete(message, { gzip: config.gzip }),
          signal: controleur.signal,
          redirect: 'error'
        }),
        delai
      ]);

      try {
        await reponse?.body?.cancel?.();
      } catch {
        // Rien à faire.
      }

      if (!reponse || reponse.ok !== true) throw new ErreurEnvoi(Number(reponse?.status) || 'réseau');
    } catch (erreur) {
      throw erreur instanceof ErreurEnvoi ? erreur : new ErreurEnvoi('réseau');
    } finally {
      clearTimeout(minuterie);
    }
  }

  async function vider() {
    if (enCours) return;

    enCours = true;

    try {
      while (file?.length) {
        const { fiche, relire } = file.shift();

        try {
          // Un doute éteint : interrupteur illisible ou éteint depuis la mise en file, la trace est jetée sans envoi.
          if (typeof relire === 'function') {
            let allumee = false;

            try {
              allumee = relire()?.[INTERRUPTEUR_LANGFUSE] === true;
            } catch {
              allumee = false;
            }

            if (!allumee) {
              compteurs.abandonnees += 1;
              continue;
            }
          }

          const lecture = configuration();

          if (!lecture.pret) {
            compteurs.abandonnees += 1;
            continue;
          }

          const message = construireOtlp(fiche, { max: lecture.config.maxChars });

          if (!message) continue;

          await poster(message, lecture.config);
          compteurs.envoyees += 1;
        } catch (erreur) {
          compteurs.echecs += 1;
          avertir(erreur instanceof ErreurEnvoi ? erreur.code : 'interne');
        }
      }
    } finally {
      enCours = false;
    }
  }

  return Object.freeze({
    // switches : { ancien nom: allumé }, déjà lus par le suivi. Aucune requête, aucun effet.
    actif(switches) {
      try {
        return switches?.[INTERRUPTEUR_LANGFUSE] === true && configuration().pret === true;
      } catch {
        return false;
      }
    },

    // Pousse une fiche. Ne lève jamais, ne bloque jamais : l'envoi se fait plus tard. relire (facultatif) rend les
    // interrupteurs du moment : relus avant chaque envoi, une trace dont la fonction est éteinte entre-temps est jetée.
    empiler(fiche, relire = null) {
      try {
        const lecture = configuration();

        if (!lecture.pret) return false;

        file ??= [];

        while (file.length >= lecture.config.maxFile) {
          file.shift();
          compteurs.abandonnees += 1;
        }

        file.push({ fiche, relire });
        setImmediate(() => { vider().catch(() => {}); });

        return true;
      } catch {
        return false;
      }
    },

    etat(switches) {
      const allumee = switches?.[INTERRUPTEUR_LANGFUSE] === true;
      const lecture = allumee ? configuration() : { pret: false, manque: null };

      return {
        allumee,
        pret: allumee && lecture.pret === true,
        manque: allumee && !lecture.pret ? lecture.manque : null,
        enAttente: file?.length ?? 0,
        ...compteurs
      };
    },

    // Attente de la file vide (essais seulement).
    async attendre() {
      while (enCours || file?.length) {
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    }
  });
}
