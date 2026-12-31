// Règles adoptées par le foyer en parlant à l'agent (E05 story 5.4, fonction regles_adoptees).
//
// Une proposition structurée (règle, valeur, date d'effet) est gardée dans hk_rule_changes, à côté de sa décision.
// Adoptée, elle s'ajoute aux règles lues des fichiers, à partir de sa date d'effet ; les fichiers du dépôt et du
// foyer ne sont jamais écrits. Une copie lisible est écrite dans data/regles-adoptees.yaml, pour voir ce que le
// foyer a changé : c'est la base qui fait foi, modifier ce fichier à la main ne change rien. Retirer la décision ou
// éteindre la fonction rend les valeurs des fichiers.
//
// La fonction demande aussi regles_source_unique : sans elle, une partie du moteur ne lirait pas la nouvelle valeur.
// Seules les règles du ménage de REGLES_MODIFIABLES se changent ainsi, jamais un droit ni un interrupteur.
//
// Chemin de la copie : HOUSEKEEPER_REGLES_ADOPTEES (par défaut /app/data/regles-adoptees.yaml).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stringify } from 'yaml';

import { loadSwitches } from './obligations.js';
import { jourParis } from './tours/jours.js';
import { empreinte, erreursDeFusion } from './tours/regles.js';
import { entreeAu, entrees, valeurAu } from './tours/valeurs.js';

export const INTERRUPTEUR_ADOPTEES = 'rules.adopted';
export const INTERRUPTEUR_SOURCE = 'rules.single_source';
export const FACONS = Object.freeze(['others', 'admin', 'advice', 'majority']);
const TEXTE_MAX = 200;
const MAX_JOURS_SILENCE = 31;
const DATE = /\d{4}-\d{2}-\d{2}/g;

const MOIS = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre', 'décembre'
];

function jourDit(jour) {
  const [annee, mois, numero] = jour.split('-').map(Number);

  return `${numero === 1 ? '1er' : numero} ${MOIS[mois - 1]} ${annee}`;
}

function entier(min, max) {
  return (texte) => {
    const lu = /^\s*(\d{1,3})\b/.exec(texte);
    const valeur = lu ? Number(lu[1]) : Number.NaN;

    return valeur >= min && valeur <= max ? valeur : undefined;
  };
}

// La seule règle dont les changements s'ajoutent : chacun ne garde que les dates qu'il apporte.
const SILENCE = 'messages.silence';
// Une liste (proposition gardée avant) ou { ajoutes }.
const datesAjoutees = (valeur) => (Array.isArray(valeur) ? valeur : valeur?.ajoutes ?? []);

const jours = (valeur) => `${valeur} jour${valeur > 1 ? 's' : ''}`;
const ecart = (valeur) => `${valeur} fois d'écart`;

// La liste blanche. analyser(texte, valeur actuelle) rend la nouvelle valeur, ou undefined si le texte ne la donne
// pas. Le schéma et les contrôles de sens des règles sont appliqués en plus.
export const REGLES_MODIFIABLES = Object.freeze({
  'cycle.rythme': {
    libelle: 'rythme du grand ménage', format: 'un nombre de jours, multiple de 7', analyser: entier(7, 56), dire: jours
  },
  'tours_quotidien.aspirateur.rythme': {
    libelle: "rythme de l'aspirateur", format: 'un nombre de jours', analyser: entier(1, 14), dire: jours
  },
  'tours_quotidien.aspirateur.marge': {
    libelle: "marge de l'aspirateur", format: 'un nombre de jours', analyser: entier(1, 7), dire: jours
  },
  'tours_quotidien.poubelles.seuil': {
    libelle: 'seuil des poubelles', format: "un nombre de fois d'écart", analyser: entier(1, 10), dire: ecart
  },
  'tours_quotidien.lave_vaisselle.seuil': {
    libelle: 'seuil du lave-vaisselle', format: "un nombre de fois d'écart", analyser: entier(1, 10), dire: ecart
  },
  'messages.silence': {
    libelle: 'jours sans message spontané',
    format: 'les dates à ajouter, au format AAAA-MM-JJ, séparées par des virgules',
    analyser: (texte, actuelle) => {
      const ajoutes = texte.match(DATE) ?? [];

      if (!ajoutes.length || ajoutes.length > MAX_JOURS_SILENCE) return undefined;

      const nouveaux = [...new Set(ajoutes)].filter((date) => !(actuelle ?? []).includes(date)).sort();

      // Rien de neuf : la valeur actuelle elle-même, la proposition est alors refusée comme sans changement.
      return nouveaux.length ? { ajoutes: nouveaux } : actuelle;
    },
    dire: (valeur) => {
      if (valeur?.ajoutes) {
        return `les jours déjà prévus, plus ${valeur.ajoutes.map((date) => `le ${jourDit(date)}`).join(', ')}`;
      }

      return valeur?.length ? valeur.map(jourDit).join(', ') : 'aucun';
    }
  }
});

export function adopteesDisponibles(db) {
  try {
    const interrupteurs = loadSwitches(db);

    return interrupteurs[INTERRUPTEUR_ADOPTEES] === true && interrupteurs[INTERRUPTEUR_SOURCE] === true;
  } catch {
    return false;
  }
}

function regleDe(regles, ruleId) {
  return ruleId.split('.').reduce((noeud, cle) => noeud?.[cle], regles);
}

export function valeurDeRegle(regles, ruleId, jour) {
  return valeurAu(regleDe(regles, ruleId), jour);
}

// La valeur demandée, ou undefined (règle hors liste, texte trop long ou illisible).
export function lireValeur(regles, ruleId, texte, jour) {
  if (!Object.hasOwn(REGLES_MODIFIABLES, ruleId) || typeof texte !== 'string' || texte.length > TEXTE_MAX) {
    return undefined;
  }

  return REGLES_MODIFIABLES[ruleId].analyser(texte, valeurDeRegle(regles, ruleId, jour));
}

// Les valeurs datées d'une règle, recalculées à chaque date qui compte : la valeur des fichiers, puis les seuls
// changements encore actifs ce jour-là (retirer l'un ne défait jamais un autre). changements : ordre d'adoption.
function valeursDatees(noeud, ruleId, changements) {
  const fichier = entrees(noeud);
  const dates = [...new Set([
    ...fichier.map((e) => e.depuis),
    ...changements.flatMap((c) => (c.fin ? [c.depuis, c.fin] : [c.depuis]))
  ])].sort();
  const suite = [];

  for (const jour of dates) {
    const base = entreeAu(fichier, jour);
    const actifs = changements.filter((c) => c.depuis <= jour && (!c.fin || jour < c.fin));
    const retrait = changements.some((c) => c.fin === jour);
    // La date d'effet la plus récente l'emporte ; à date égale, l'adoption la plus récente (tri stable).
    const dernier = [...actifs].sort((a, b) => a.depuis.localeCompare(b.depuis)).at(-1);
    const applique = dernier && (ruleId === SILENCE || !base || dernier.depuis >= base.depuis) ? dernier : null;
    let valeur = applique ? applique.valeur : base?.valeur;

    if (ruleId === SILENCE) {
      valeur = [...new Set([...(base?.valeur ?? []), ...actifs.flatMap((c) => datesAjoutees(c.valeur))])].sort();
    }

    if (!applique && !retrait) {
      if (base?.depuis === jour) suite.push(base);
    } else if (valeur !== undefined) {
      const pourquoi = retrait && applique?.depuis !== jour
        ? `Règle adoptée retirée le ${jourDit(jour)}.`
        : `Adoptée par le foyer le ${jourDit(applique.depuis)}.`;

      suite.push({ valeur, depuis: jour, pourquoi, id: ruleId });
    }
  }

  return suite;
}

// Les règles avec les changements donnés, chacun à partir de depuis et, retiré, jusqu'à la veille de fin : ce qui
// s'est appliqué avant ne change pas.
export function avecChangements(regles, changements) {
  const copie = JSON.parse(JSON.stringify(regles));

  for (const ruleId of new Set(changements.map((c) => c.ruleId))) {
    const cles = ruleId.split('.');
    const derniere = cles.pop();
    const porteur = cles.reduce((noeud, cle) => (noeud[cle] ??= {}), copie);

    porteur[derniere] = valeursDatees(porteur[derniere], ruleId, changements.filter((c) => c.ruleId === ruleId));
  }

  return copie;
}

export function avecChangement(regles, changement) {
  return avecChangements(regles, [changement]);
}

export function reglesValides(regles, schemaFile) {
  try {
    return erreursDeFusion(regles, schemaFile).length === 0;
  } catch {
    return false;
  }
}

// ============================================================
// BASE
// ============================================================

function tablePresente(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_rule_changes'").get());
}

// Créée à la première proposition structurée seulement, donc jamais tant que la fonction est éteinte.
export function creerTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_rule_changes (
      decision_id INTEGER PRIMARY KEY REFERENCES hk_decisions(id),
      rule_id TEXT NOT NULL,
      value_json TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      way TEXT NOT NULL CHECK(way IN ('others','admin','advice','majority')),
      adopted_at TEXT)
  `);
}

export function changementDe(db, decisionId) {
  if (!tablePresente(db)) return null;

  const ligne = db.prepare('SELECT * FROM hk_rule_changes WHERE decision_id = ?').get(decisionId);

  return ligne ? { ...ligne, valeur: JSON.parse(ligne.value_json) } : null;
}

export function idsStructures(db) {
  if (!tablePresente(db)) return new Set();

  return new Set(db.prepare('SELECT decision_id FROM hk_rule_changes').all().map((l) => Number(l.decision_id)));
}

// Les décisions proposées qui portent sur cette règle.
export function propositionsSur(db, ruleId) {
  if (!tablePresente(db)) return [];

  return db.prepare(`
    SELECT d.* FROM hk_rule_changes c JOIN hk_decisions d ON d.id = c.decision_id
    WHERE c.rule_id = ? AND d.status = 'proposed'
  `).all(ruleId).map((l) => ({ ...l }));
}

export function marquerAdopte(db, decisionId, instant) {
  db.prepare('UPDATE hk_rule_changes SET adopted_at = ? WHERE decision_id = ? AND adopted_at IS NULL')
    .run(instant, decisionId);
}

// Les changements adoptés, dans l'ordre d'adoption. Une règle retirée garde sa période d'application.
export function changementsAdoptes(db) {
  if (!tablePresente(db)) return [];

  const lignes = db.prepare(`
    SELECT c.*, d.status, d.ended_at FROM hk_rule_changes c JOIN hk_decisions d ON d.id = c.decision_id
    WHERE c.adopted_at IS NOT NULL AND d.revokes_id IS NULL AND d.status IN ('active', 'revoked')
    ORDER BY c.adopted_at, c.decision_id
  `).all();
  const changements = [];

  for (const ligne of lignes) {
    const adopte = jourParis(new Date(ligne.adopted_at));
    // Adoptée après la date demandée : elle vaut à partir de son adoption, le passé ne change pas.
    const depuis = ligne.effective_date > adopte ? ligne.effective_date : adopte;
    const fin = ligne.status === 'revoked' && ligne.ended_at ? jourParis(new Date(ligne.ended_at)) : null;

    if (fin !== null && fin <= depuis) continue;

    changements.push({
      decisionId: Number(ligne.decision_id), ruleId: ligne.rule_id, valeur: JSON.parse(ligne.value_json), depuis, fin
    });
  }

  return changements;
}

// ============================================================
// LECTURE DES RÈGLES
// ============================================================

export function cheminAdoptees(env = process.env) {
  return env.HOUSEKEEPER_REGLES_ADOPTEES || '/app/data/regles-adoptees.yaml';
}

function ecrireCopie(fichier, changements) {
  const entete = [
    '# Règles adoptées par le foyer. Fichier écrit par l\'agent, la base fait foi.',
    '# Le modifier à la main ne change rien. Pour revenir en arrière, retire la décision en parlant à l\'agent.',
    ''
  ].join('\n');
  const contenu = entete + stringify({
    regles: changements.map((c) => ({
      regle: c.ruleId, valeur: c.valeur, depuis: c.depuis, ...(c.fin ? { retiree_le: c.fin } : {}),
      decision: c.decisionId
    }))
  });

  try {
    if (existsSync(fichier) && readFileSync(fichier, 'utf8') === contenu) return;

    writeFileSync(`${fichier}.nouveau`, contenu);
    renameSync(`${fichier}.nouveau`, fichier);
  } catch (erreur) {
    console.warn(`⚠️ Copie des règles adoptées non écrite (${erreur.name}).`);
  }
}

// La lecture des fichiers de règles, complétée des règles adoptées. Fonction éteinte ou rien d'adopté : la lecture
// donnée elle-même. Un changement devenu invalide avec les fichiers actuels est laissé de côté.
export function lectureAvecAdoptees(db, lecture, { schemaFile, env = process.env } = {}) {
  try {
    if (!lecture?.ok || !adopteesDisponibles(db)) return lecture;

    const changements = changementsAdoptes(db);
    let regles = lecture.regles;
    const appliques = [];

    for (const changement of changements) {
      if (!Object.hasOwn(REGLES_MODIFIABLES, changement.ruleId)) continue;

      const essai = avecChangements(lecture.regles, [...appliques, changement]);

      if (!reglesValides(essai, schemaFile)) {
        console.warn(`⚠️ Règle adoptée ${changement.ruleId} non valable avec les fichiers actuels, laissée de côté.`);
        continue;
      }

      regles = essai;
      appliques.push(changement);
    }

    const fichier = cheminAdoptees(env);

    if (appliques.length || existsSync(fichier)) ecrireCopie(fichier, appliques);

    return appliques.length ? { ...lecture, regles, empreinte: empreinte(regles) } : lecture;
  } catch (erreur) {
    console.warn(`⚠️ Règles adoptées non lues (${erreur.name}).`);

    return lecture;
  }
}
