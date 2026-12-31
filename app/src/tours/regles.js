// Lecture des règles des tours (E01 story 1.2, AD-2 et AD-3, INV-7).
//
// Deux fichiers YAML : la base (regles/base.yaml) et le foyer
// (config/regles-foyer.yaml, seulement ce qui diffère). Chacun est analysé,
// refusé s'il contient un prénom, un numéro, un identifiant WhatsApp ou une clé
// interdite, validé par le schéma JSON, puis fusionné clé par clé (la liste du
// foyer remplace la liste de la base, `retiree: oui` retire une règle de base).
// Le résultat fusionné est validé à son tour.
//
// L'agent lit ces fichiers, il ne les écrit jamais. Aucune écriture ici.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { parseDocument } from 'yaml';

import { estDimanche, estJour, estSamedi } from './jours.js';
import { derniereEntree, entreeAu, entrees, valeurAu } from './valeurs.js';

export { derniereEntree, entreeAu, valeurAu };

const AjvClasse = Ajv.default ?? Ajv;

const CLES_INTERDITES = new Set([
  'ordre', 'membres', 'members', 'prenom', 'prenoms', 'numero', 'numeros',
  'telephone', 'jid', 'jids', 'whatsapp', 'interrupteur', 'interrupteurs',
  'switch', 'switches', 'invariant', 'invariants'
]);
const MOTIF_JID = /@(?:s\.whatsapp\.net|c\.us|g\.us|lid|broadcast)\b/i;
const MOTIF_DATE = /\d{4}-\d{2}-\d{2}/g;
const MOTIF_NUMERO = /(?:\+|\b00)?\d(?:[ .-]?\d){7,}/;
const ENTIER_NUMERO = 10_000_000;
const CLES_DATES = new Set(['ancre', 'comptes_depuis']);
// Règles dont la valeur est une liste de jours (dates réelles contrôlées) : les fêtes, et les jours de
// silence des messages (E02 story 2.2).
const LISTES_DE_JOURS = new Set(['fetes', 'messages.silence']);
const PAR_SEMAINE = 7;
const MAX_ERREURS = 12;

// ============================================================
// Fonctions de base
// ============================================================

function estRegle(noeud) {
  return Array.isArray(noeud)
    || (noeud !== null && typeof noeud === 'object' && 'pourquoi' in noeud && 'depuis' in noeud);
}

function estRetrait(noeud) {
  return noeud !== null && typeof noeud === 'object' && !Array.isArray(noeud) && 'retiree' in noeud;
}

function copie(valeur) {
  return structuredClone(valeur);
}

function trier(valeur) {
  if (Array.isArray(valeur)) return valeur.map(trier);

  if (valeur !== null && typeof valeur === 'object') {
    return Object.fromEntries(Object.keys(valeur).sort().map((cle) => [cle, trier(valeur[cle])]));
  }

  return valeur;
}

// Empreinte sha256 du JSON aux clés triées : indépendante de l'ordre d'écriture.
export function empreinte(regles) {
  return createHash('sha256').update(JSON.stringify(trier(regles))).digest('hex');
}

function sha(octets) {
  return createHash('sha256').update(octets).digest('hex');
}

// ============================================================
// Analyse du YAML
// ============================================================

function analyserYaml(texte) {
  const document = parseDocument(texte, { uniqueKeys: true, merge: false });

  if (document.errors.length) {
    return {
      erreurs: document.errors.map((erreur) => ({
        chemin: '',
        message: `YAML invalide, ${String(erreur.message).split('\n')[0]}`
      }))
    };
  }

  const contenu = document.toJS({ maxAliasCount: 20 });

  if (contenu === null || typeof contenu !== 'object' || Array.isArray(contenu)) {
    return { erreurs: [{ chemin: '', message: 'le fichier doit contenir un objet de règles' }] };
  }

  return { contenu };
}

// ============================================================
// Contrôles de forme : clés interdites, prénoms, numéros, identifiants
// ============================================================

function echapper(texte) {
  return texte.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function motifPrenoms(prenoms) {
  const noms = prenoms
    .filter((nom) => typeof nom === 'string' && nom.trim().length >= 2)
    .map((nom) => echapper(nom.trim()));

  if (!noms.length) return null;

  return new RegExp(`(?:^|[^\\p{L}])(?:${noms.join('|')})(?:$|[^\\p{L}])`, 'iu');
}

function controlerContenu(noeud, chemin, regex, erreurs) {
  const texte = (valeur, lieu) => {
    if (regex && regex.test(valeur)) {
      erreurs.push({ chemin: lieu, message: 'un prénom de membre est écrit dans les règles, les membres sont en base' });
    }

    if (MOTIF_JID.test(valeur)) {
      erreurs.push({ chemin: lieu, message: 'un identifiant WhatsApp est écrit dans les règles' });
    }

    if (MOTIF_NUMERO.test(valeur.replace(MOTIF_DATE, ' '))) {
      erreurs.push({ chemin: lieu, message: 'un numéro de téléphone est écrit dans les règles' });
    }
  };

  if (typeof noeud === 'string') {
    texte(noeud, chemin);
  } else if (typeof noeud === 'number') {
    if (Number.isInteger(noeud) && Math.abs(noeud) >= ENTIER_NUMERO) {
      erreurs.push({ chemin, message: 'ce nombre ressemble à un numéro de téléphone' });
    }
  } else if (Array.isArray(noeud)) {
    noeud.forEach((element, rang) => controlerContenu(element, `${chemin}[${rang}]`, regex, erreurs));
  } else if (noeud !== null && typeof noeud === 'object') {
    for (const [cle, valeur] of Object.entries(noeud)) {
      const lieu = chemin ? `${chemin}.${cle}` : cle;

      if (CLES_INTERDITES.has(cle.toLowerCase())) {
        erreurs.push({ chemin: lieu, message: `la clé « ${cle} » est interdite dans les règles` });
      }

      texte(cle, lieu);
      controlerContenu(valeur, lieu, regex, erreurs);
    }
  }
}

// ============================================================
// Schéma
// ============================================================

function messageAjv(erreur) {
  const p = erreur.params ?? {};

  switch (erreur.keyword) {
    case 'required': return `il manque « ${p.missingProperty} »`;
    case 'additionalProperties': return `la clé « ${p.additionalProperty} » n'est pas permise`;
    case 'type': return `une valeur de type ${p.type} est attendue`;
    case 'enum': return `la valeur doit être l'une de ${p.allowedValues.join(', ')}`;
    case 'const': return `la valeur doit être « ${p.allowedValue} »`;
    case 'pattern': return 'le format de la valeur est invalide';
    case 'minimum':
    case 'exclusiveMinimum': return `la valeur doit être au moins ${p.limit}`;
    case 'minLength': return 'le texte est trop court';
    case 'maxLength': return 'le texte est trop long';
    case 'minItems':
    case 'minProperties': return 'il en faut au moins un';
    case 'uniqueItems': return 'la liste contient un doublon';
    default: return String(erreur.message).replace(/:/g, ' ');
  }
}

function chemin(instancePath) {
  return instancePath.replace(/^\//, '').replace(/\//g, '.').replace(/\.(\d+)(?=\.|$)/g, '[$1]');
}

function erreursAjv(liste) {
  const bruit = new Set(['anyOf', 'oneOf', 'if']);
  const utiles = liste.filter((erreur) => !bruit.has(erreur.keyword));
  const gardees = utiles.filter((erreur) => !(
    erreur.keyword === 'type'
    && erreur.params.type === 'array'
    && utiles.some((autre) => autre !== erreur && autre.instancePath.startsWith(erreur.instancePath))
  ));
  const vues = new Set();
  const resultat = [];

  for (const erreur of gardees.length ? gardees : liste) {
    const element = { chemin: chemin(erreur.instancePath), message: messageAjv(erreur) };
    const cle = `${element.chemin}|${element.message}`;

    if (vues.has(cle)) continue;

    vues.add(cle);
    resultat.push(element);
  }

  return resultat;
}

export function chargerValidateurs(fichierSchema) {
  const schema = JSON.parse(readFileSync(fichierSchema, 'utf8'));
  const ajv = new AjvClasse({ allErrors: true, strict: true, strictTypes: false });

  ajv.addSchema(schema);

  const prendre = (nom) => {
    const validateur = ajv.getSchema(`${schema.$id}#/definitions/${nom}`);

    if (!validateur) throw new Error(`Schéma des règles sans ${nom}.`);

    return validateur;
  };

  return {
    base: prendre('fichierBase'),
    foyer: prendre('fichierFoyer'),
    fusionne: prendre('fichierFusionne')
  };
}

// ============================================================
// Contrôles de sens (dates réelles, identifiants, cohérence)
// ============================================================

function parcourirRegles(noeud, cheminCourant, appel) {
  if (noeud === null || typeof noeud !== 'object') return;

  if (estRegle(noeud) || estRetrait(noeud)) {
    appel(noeud, cheminCourant);

    return;
  }

  for (const [cle, valeur] of Object.entries(noeud)) {
    parcourirRegles(valeur, cheminCourant ? `${cheminCourant}.${cle}` : cle, appel);
  }
}

function controlerSens(regles, { fusionne }) {
  const erreurs = [];

  parcourirRegles(regles, '', (regle, lieu) => {
    const liste = Array.isArray(regle) ? regle : [regle];
    const depuis = new Set();
    const cle = lieu.split('.').pop();

    liste.forEach((entree, rang) => {
      const ici = Array.isArray(regle) ? `${lieu}[${rang}]` : lieu;

      if (!estJour(entree.depuis)) {
        erreurs.push({ chemin: ici, message: `la date d'effet « ${entree.depuis} » n'existe pas` });
      } else if (depuis.has(entree.depuis)) {
        erreurs.push({ chemin: ici, message: `deux valeurs ont la même date d'effet ${entree.depuis}` });
      }

      depuis.add(entree.depuis);

      if (entree.id !== undefined && entree.id !== lieu) {
        erreurs.push({ chemin: ici, message: `l'identifiant « ${entree.id} » ne correspond pas à la règle ${lieu}` });
      }

      if (estRetrait(entree)) return;

      const valeurs = LISTES_DE_JOURS.has(lieu) ? entree.valeur : CLES_DATES.has(cle) ? [entree.valeur] : [];

      for (const jour of valeurs) {
        if (!estJour(jour)) erreurs.push({ chemin: ici, message: `la date « ${jour} » n'existe pas` });
      }
    });
  });

  if (!fusionne || erreurs.length) return erreurs;

  const vers = (lieu, message) => erreurs.push({ chemin: lieu, message });

  for (const entree of entrees(regles.cycle.ancre)) {
    if (!estDimanche(entree.valeur)) vers('cycle.ancre', `l'ancre ${entree.valeur} doit être un dimanche`);
  }

  for (const entree of entrees(regles.cycle.rythme)) {
    if (entree.valeur % PAR_SEMAINE !== 0) vers('cycle.rythme', `le rythme ${entree.valeur} doit être un nombre entier de semaines`);
  }

  const taches = Object.keys(regles.taches);
  const quotidien = Object.keys(regles.tours_quotidien);

  for (const [code, tache] of Object.entries(regles.taches)) {
    for (const nom of ['compte_aussi', 'apres']) {
      for (const entree of entrees(tache[nom])) {
        const existe = nom === 'apres' ? taches.includes(entree.valeur) : quotidien.includes(entree.valeur);

        if (!existe) vers(`taches.${code}.${nom}`, `la tâche « ${entree.valeur} » n'existe pas`);
      }
    }

    for (const entree of entrees(tache.inclut)) {
      if (!Array.isArray(entree.valeur)) vers(`taches.${code}.inclut`, 'une liste est attendue');
    }
  }

  for (const [id, tour] of Object.entries(regles.tours_quotidien)) {
    for (const mode of entrees(tour.mode)) {
      const lieu = `tours_quotidien.${id}`;

      if (['rotation_jour', 'rotation_samedi'].includes(mode.valeur) && !tour.ancre) {
        vers(lieu, 'une ancre est nécessaire pour une rotation');
      }

      if (mode.valeur === 'rotation_samedi') {
        for (const ancre of entrees(tour.ancre)) {
          if (!estSamedi(ancre.valeur)) vers(`${lieu}.ancre`, `l'ancre ${ancre.valeur} doit être un samedi`);
        }
      }

      if (mode.valeur === 'equilibre' && (!tour.rythme || !tour.marge)) {
        vers(lieu, 'un rythme et une marge sont nécessaires pour un tour par équilibre');
      }
    }
  }

  return erreurs;
}

// ============================================================
// Fusion
// ============================================================

// La base et le foyer ont la même forme. Une règle du foyer remplace celle de
// la base (liste comprise), `retiree: oui` la retire, le reste vient de la base.
export function fusionner(base, foyer) {
  if (foyer === undefined) return copie(base);

  if (estRetrait(foyer)) return undefined;

  if (estRegle(foyer) || base === undefined || estRegle(base)
    || typeof foyer !== 'object' || foyer === null) {
    return copie(foyer);
  }

  const resultat = {};

  for (const cle of new Set([...Object.keys(base), ...Object.keys(foyer)])) {
    const valeur = fusionner(base[cle], foyer[cle]);

    if (valeur !== undefined) resultat[cle] = valeur;
  }

  return resultat;
}

// Donne leur identifiant stable (le chemin de la règle) aux règles qui n'en ont pas.
function annoter(regles) {
  parcourirRegles(regles, '', (regle, lieu) => {
    for (const entree of Array.isArray(regle) ? regle : [regle]) {
      if (entree.id === undefined) entree.id = lieu;
    }
  });

  return regles;
}

// ============================================================
// Lecture complète
// ============================================================

function lireFichier(fichier) {
  try {
    return { octets: readFileSync(fichier) };
  } catch {
    return { absent: true };
  }
}

function limiter(erreurs) {
  return erreurs.slice(0, MAX_ERREURS);
}

// Retourne { ok, regles, empreinte, fichiers, empreinteBrute, erreurs, absent }.
// absent : le fichier de base n'existe pas (règles pas encore montées) ; aucun
// jugement n'est porté. ok : fichiers valides et résultat fusionné valide.
export function lireRegles({ baseFile, foyerFile, schemaFile, prenoms = [] }) {
  const lecture = { base: lireFichier(baseFile), foyer: lireFichier(foyerFile) };
  const erreurs = [];

  if (lecture.base.absent) {
    return { ok: false, absent: true, erreurs: [{ fichier: 'base', chemin: '', message: 'le fichier des règles de base est introuvable' }] };
  }

  const brute = sha(Buffer.concat([
    lecture.base.octets, Buffer.from('\u0000'), lecture.foyer.octets ?? Buffer.alloc(0)
  ]));
  const ajoute = (fichier, liste) => liste.forEach((erreur) => erreurs.push({ fichier, ...erreur }));
  const resultat = (extra = {}) => ({
    ok: false, empreinteBrute: brute, erreurs: limiter(erreurs), ...extra
  });

  if (lecture.foyer.absent) {
    ajoute('foyer', [{ chemin: '', message: 'le fichier des règles du foyer est introuvable' }]);
  }

  let validateurs;

  try {
    validateurs = chargerValidateurs(schemaFile);
  } catch (erreur) {
    ajoute('schéma', [{ chemin: '', message: `le schéma des règles est illisible, ${erreur.message}` }]);

    return resultat();
  }

  const regex = motifPrenoms(prenoms);
  const contenus = {};

  for (const [nom, validateur] of [['base', validateurs.base], ['foyer', validateurs.foyer]]) {
    if (lecture[nom].absent) continue;

    const analyse = analyserYaml(lecture[nom].octets.toString('utf8'));

    if (analyse.erreurs) {
      ajoute(nom, analyse.erreurs);
      continue;
    }

    const avant = erreurs.length;
    const interdits = [];

    controlerContenu(analyse.contenu, '', regex, interdits);
    ajoute(nom, interdits);

    if (!validateur(analyse.contenu)) ajoute(nom, erreursAjv(validateur.errors));

    if (erreurs.length === avant) {
      const sens = controlerSens(analyse.contenu, { fusionne: false });

      ajoute(nom, sens);
    }

    if (erreurs.length === avant) contenus[nom] = analyse.contenu;
  }

  if (erreurs.length || !contenus.base || !contenus.foyer) return resultat();

  const fusion = annoter(fusionner(contenus.base, contenus.foyer));
  const interdits = [];

  controlerContenu(fusion, '', regex, interdits);
  ajoute('fusionné', interdits);

  if (!validateurs.fusionne(fusion)) ajoute('fusionné', erreursAjv(validateurs.fusionne.errors));

  if (!erreurs.length) ajoute('fusionné', controlerSens(fusion, { fusionne: true }));

  if (erreurs.length) return resultat();

  return {
    ok: true,
    regles: fusion,
    empreinte: empreinte(fusion),
    empreinteBrute: brute,
    fichiers: {
      base: sha(lecture.base.octets).slice(0, 12),
      foyer: sha(lecture.foyer.octets).slice(0, 12)
    },
    erreurs: []
  };
}

// Erreurs d'un ensemble de règles déjà fusionnées (schéma puis contrôles de sens), sans lire les fichiers de règles.
export function erreursDeFusion(regles, schemaFile) {
  const validateurs = chargerValidateurs(schemaFile);

  if (!validateurs.fusionne(regles)) return erreursAjv(validateurs.fusionne.errors);

  return controlerSens(regles, { fusionne: true });
}

export function fichierPresent(fichier) {
  return existsSync(fichier);
}
