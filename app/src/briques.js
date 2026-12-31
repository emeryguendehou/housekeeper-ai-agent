// Porte des briques (E09 story 9.1) : une boîte aux lettres par fichiers, sans port réseau ni mot de passe.
//
// - une brique dépose ses demandes dans data/briques/<nom>/entree et lit les réponses et les ordres dans
//   data/briques/<nom>/sortie ;
// - une brique existe seulement si config/briques.json la nomme (écrit depuis le PC ; l'agent le lit sans
//   pouvoir l'écrire et aucun outil du modèle n'y touche). Le fichier est relu à chaque passe : retirer une
//   brique agit à la passe suivante ;
// - trois listes fermées par brique : lire (parmi LECTURES, sans aucun prénom), mesures (ce qu'elle peut
//   annoncer) et ordres (ce que le foyer peut lui demander). Aucun droit d'écrire à quelqu'un, de déclarer
//   une tâche ou de voir un prénom : rien ici n'appelle WhatsApp ni n'écrit dans les tours ;
// - tout refus est journalisé dans br_journal (droit absent, brique inconnue, lien symbolique, chemin
//   extérieur, fichier trop gros). Rien du contenu d'un fichier refusé n'est recopié ;
// - fonction « briques » éteinte : aucune lecture, aucun dossier créé, aucune ligne écrite.
//
// La porte limite ce qu'une brique obtient par la boîte aux lettres. Elle ne peut pas retenir un programme
// qui aurait lui-même accès au disque du PC : voir docs/BRIQUES.md, « Isoler une brique ».
//
// Tout est synchrone : une passe ne s'entremêle jamais avec une autre écriture de l'agent.

import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';

import { interrupteurs } from './fonctions.js';
import { jourDeSilence } from './joursSilence.js';
import { estJour, jourParis } from './tours/jours.js';

export const INTERRUPTEUR_BRIQUES = 'bricks.gate';
export const INTERVALLE_BRIQUES_MS = 60 * 1000;
export const TAILLE_MAX = 8 * 1024;
export const FICHIERS_PAR_PASSE = 20;
export const SORTIE_MAX = 100;

const MOTIF_BRIQUE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MOTIF_NOM = /^[a-z][a-z0-9_]{0,31}$/;
const MOTIF_FICHIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/;
const MOTIF_TEXTE = /^[A-Za-z0-9_.+-]{0,64}$/;
const FOYER = 1;

export function fichierBriques(env = process.env) {
  return env.HOUSEKEEPER_BRIQUES_FILE || '/app/config/briques.json';
}

export function dossierBriques(env = process.env) {
  return env.HOUSEKEEPER_BRIQUES_DIR || '/app/data/briques';
}

export function briquesAllumees(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_BRIQUES] === true;
  } catch {
    return false;
  }
}

// ============================================================
// CE QU'UNE BRIQUE PEUT LIRE (liste fermée, aucun prénom, aucun numéro)
// ============================================================

// Chaque lecture ne sélectionne que des codes de tâche, des états, des dates et des nombres.
export const LECTURES = Object.freeze({
  // Les tours du quotidien du jour : [{ tache, etat }].
  taches_du_jour: (db, jour) => ({
    jour,
    taches: db.prepare(`
      SELECT tache, etat FROM tr_tours
      WHERE foyer_id = ? AND genre = 'quotidien' AND jour = ? AND etat != 'annulé' ORDER BY tache, id
    `).all(FOYER, jour).map((ligne) => ({ tache: ligne.tache, etat: ligne.etat }))
  }),
  // Le grand ménage en cours ou à venir : dates et nombres de tâches.
  grand_menage: (db, jour) => {
    const cycle = db.prepare(`
      SELECT id, dimanche, echeance FROM tr_cycles WHERE foyer_id = ? AND echeance >= ? ORDER BY dimanche LIMIT 1
    `).get(FOYER, jour);

    if (!cycle) return { jour, cycle: null };

    const compte = db.prepare(`
      SELECT COUNT(*) AS total, COALESCE(SUM(etat IN ('fait', 'partiel')), 0) AS faites
      FROM tr_tours WHERE cycle_id = ? AND etat != 'annulé'
    `).get(cycle.id);

    return {
      jour,
      cycle: { dimanche: cycle.dimanche, echeance: cycle.echeance, taches: compte.total, faites: compte.faites }
    };
  },
  // Jour où les messages spontanés se taisent.
  jour_de_silence: (db, jour) => ({ jour, silence: Boolean(jourDeSilence(db, jour)) })
});

// ============================================================
// LISTE DES BRIQUES
// ============================================================

function listeFermee(valeur, motif) {
  return Array.isArray(valeur) && valeur.every((nom) => typeof nom === 'string' && motif.test(nom))
    && new Set(valeur).size === valeur.length;
}

// { ok, briques: Map(nom -> { lire, mesures, ordres }), erreur }. Fermé en cas de doute : un fichier absent,
// illisible ou avec une seule entrée invalide n'autorise aucune brique.
export function chargerBriques(fichier = fichierBriques()) {
  const ferme = (erreur) => ({ ok: false, briques: new Map(), erreur });
  let document;

  try {
    document = JSON.parse(readFileSync(fichier, 'utf8'));
  } catch {
    return ferme('liste des briques absente ou illisible');
  }

  if (document?._format !== 'briques_v1' || !Array.isArray(document.briques)) {
    return ferme('liste des briques au mauvais format');
  }

  const briques = new Map();

  for (const entree of document.briques) {
    const cles = entree && typeof entree === 'object' ? Object.keys(entree) : [];
    const valide = cles.every((cle) => ['nom', 'lire', 'mesures', 'ordres'].includes(cle))
      && typeof entree?.nom === 'string' && MOTIF_BRIQUE.test(entree.nom) && !briques.has(entree.nom)
      && listeFermee(entree.lire, MOTIF_NOM) && entree.lire.every((nom) => Object.hasOwn(LECTURES, nom))
      && listeFermee(entree.mesures, MOTIF_NOM) && listeFermee(entree.ordres, MOTIF_NOM);

    if (!valide) return ferme('une brique de la liste est invalide');

    briques.set(entree.nom, {
      lire: new Set(entree.lire), mesures: new Set(entree.mesures), ordres: new Set(entree.ordres)
    });
  }

  return { ok: true, briques, erreur: null };
}

// ============================================================
// JOURNAL ET FICHIERS
// ============================================================

function empreinte(...morceaux) {
  return createHash('sha256').update(morceaux.join('\u0000')).digest('hex').slice(0, 32);
}

function dejaJournalise(db, cle) {
  return Boolean(db.prepare('SELECT 1 FROM br_journal WHERE cle = ?').get(cle));
}

function journaliser(db, { cle, brique, genre, nom = null, motif = null, le }) {
  db.prepare(`
    INSERT OR IGNORE INTO br_journal (cle, brique, genre, nom, resultat, motif, le) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(cle, brique, genre, nom, motif ? 'refusé' : 'fait', motif, le);
}

function statut(chemin) {
  try {
    return lstatSync(chemin);
  } catch {
    return null;
  }
}

// Un vrai dossier (jamais un lien), créé au besoin. false sinon.
function vraiDossier(chemin, creer = true) {
  let info = statut(chemin);

  if (!info && creer) {
    mkdirSync(chemin, { recursive: true, mode: 0o700 });
    info = statut(chemin);
  }

  return Boolean(info?.isDirectory());
}

// Écriture complète ou rien : fichier temporaire créé neuf, puis renommé (un lien posé à la place du fichier
// final est remplacé, jamais suivi).
function deposer(dossier, nom, contenu) {
  const temporaire = join(dossier, `.${nom}.${process.pid}.tmp`);

  try {
    unlinkSync(temporaire);
  } catch { /* rien à retirer */ }

  writeFileSync(temporaire, `${JSON.stringify(contenu)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temporaire, join(dossier, nom));
}

// Contenu d'un fichier ordinaire, sans suivre de lien, au plus TAILLE_MAX octets. { texte } ou { motif }.
function lireDemande(chemin) {
  let descripteur;

  try {
    descripteur = openSync(chemin, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (erreur) {
    return { motif: erreur.code === 'ELOOP' ? 'lien_symbolique' : 'illisible' };
  }

  try {
    const info = fstatSync(descripteur);

    if (!info.isFile()) return { motif: 'illisible' };
    if (info.size > TAILLE_MAX) return { motif: 'trop_gros' };

    const tampon = Buffer.alloc(TAILLE_MAX + 1);
    const lus = readSync(descripteur, tampon, 0, tampon.length, 0);

    return lus > TAILLE_MAX ? { motif: 'trop_gros' } : { texte: tampon.toString('utf8', 0, lus) };
  } finally {
    closeSync(descripteur);
  }
}

function sortiePleine(sortie, nom) {
  const noms = readdirSync(sortie);

  return noms.length >= SORTIE_MAX && !noms.includes(nom);
}

function valeurAcceptee(valeur) {
  if (typeof valeur === 'boolean') return true;
  if (typeof valeur === 'number') return Number.isFinite(valeur);

  return typeof valeur === 'string' && MOTIF_TEXTE.test(valeur);
}

function cheminExterieur(nom) {
  return typeof nom === 'string' && (nom.includes('/') || nom.includes('\\') || nom.includes('..') || nom.includes('\u0000'));
}

// ============================================================
// UNE DEMANDE
// ============================================================

// Traite une demande déjà lue d'une brique autorisée. Rend { genre, nom, motif, reponse, fichier } ; écrit la mesure.
function traiter(db, { brique, droits, fichier, texte, cle, jour, le }) {
  let demande;

  try {
    demande = JSON.parse(texte);
  } catch {
    return { genre: 'entree', motif: 'illisible', fichier };
  }

  if (!demande || typeof demande !== 'object' || Array.isArray(demande)) {
    return { genre: 'entree', motif: 'illisible', fichier };
  }

  const { genre, nom, reponse } = demande;

  if (cheminExterieur(nom) || cheminExterieur(reponse)) return { genre: 'entree', motif: 'chemin_exterieur', fichier };

  if (reponse !== undefined && !(typeof reponse === 'string' && MOTIF_FICHIER.test(reponse))) {
    return { genre: 'entree', motif: 'illisible', fichier };
  }

  const cible = reponse ?? fichier;

  if (!['lire', 'mesure'].includes(genre) || typeof nom !== 'string' || !MOTIF_NOM.test(nom)) {
    return { genre: 'entree', motif: 'droit_absent', fichier: cible };
  }

  if (genre === 'lire') {
    if (!droits.lire.has(nom)) return { genre, nom, motif: 'droit_absent', fichier: cible };

    return { genre, nom, fichier: cible, reponse: LECTURES[nom](db, jour) };
  }

  if (!droits.mesures.has(nom)) return { genre, nom, motif: 'droit_absent', fichier: cible };

  const mesureeLe = typeof demande.le === 'string' && estJour(demande.le.slice(0, 10)) && demande.le.length <= 35
    && /^[0-9T:.+Z-]+$/.test(demande.le) ? demande.le : null;

  if (!valeurAcceptee(demande.valeur)) return { genre, nom, motif: 'illisible', fichier: cible };

  db.prepare(`
    INSERT OR IGNORE INTO br_mesures (cle, brique, nom, valeur, mesuree_le, recue_le) VALUES (?, ?, ?, ?, ?, ?)
  `).run(cle, brique, nom, JSON.stringify(demande.valeur), mesureeLe, le);

  return { genre, nom, fichier: cible, reponse: { recu: true } };
}

// ============================================================
// UNE PASSE
// ============================================================

// Rend { etat, traitees, refusees } ; etat vaut « éteinte », « liste invalide » ou « faite ». Ne lève jamais.
export function passeBriques(db, {
  maintenant = new Date(), fichier = fichierBriques(), dossier = dossierBriques()
} = {}) {
  const resume = { etat: 'faite', traitees: 0, refusees: 0 };

  try {
    if (!briquesAllumees(db)) return { ...resume, etat: 'éteinte' };

    const liste = chargerBriques(fichier);

    if (!liste.ok) resume.etat = 'liste invalide';

    if (!vraiDossier(dossier)) return { ...resume, etat: 'dossier invalide' };

    const le = maintenant.toISOString();
    const jour = jourParis(maintenant);

    // Les briques autorisées ont leur boîte, même vide.
    for (const nom of liste.briques.keys()) {
      if (vraiDossier(join(dossier, nom))) {
        vraiDossier(join(dossier, nom, 'entree'));
        vraiDossier(join(dossier, nom, 'sortie'));
      }
    }

    for (const brique of readdirSync(dossier).filter((nom) => !nom.startsWith('.')).sort()) {
      try {
        passeDUneBrique(db, { brique, droits: liste.briques.get(brique) ?? null, dossier, jour, le, resume });
      } catch (erreur) {
        console.warn(`⚠️ Passe d'une brique interrompue (${erreur.code ?? erreur.name}).`);
      }
    }
  } catch (erreur) {
    console.warn(`⚠️ Passe des briques impossible (${erreur.code ?? erreur.name}).`);

    return { ...resume, etat: 'erreur' };
  }

  return resume;
}

function passeDUneBrique(db, { brique, droits, dossier, jour, le, resume }) {
  const racine = join(dossier, brique);
  // Un nom de dossier hors format n'est jamais recopié tel quel dans le journal.
  const connue = MOTIF_BRIQUE.test(brique) ? brique : `hors_format_${empreinte(brique).slice(0, 8)}`;
  const refuser = (cle, motif, genre = 'entree', nom = null) => {
    if (dejaJournalise(db, cle)) return;

    journaliser(db, { cle, brique: connue, genre, nom, motif, le });
    resume.refusees += 1;
  };
  const info = statut(racine);

  if (info?.isSymbolicLink()) {
    refuser(`lien:${empreinte(brique, info.ino, info.mtimeMs)}`, 'lien_symbolique');

    return;
  }

  if (!info?.isDirectory()) return;

  const entree = join(racine, 'entree');
  const sortie = join(racine, 'sortie');

  for (const chemin of [entree, sortie]) {
    const lien = statut(chemin);

    if (lien && !lien.isDirectory()) {
      refuser(`lien:${empreinte(chemin, lien.ino, lien.mtimeMs)}`, lien.isSymbolicLink() ? 'lien_symbolique' : 'illisible');

      return;
    }
  }

  if (!statut(entree)) return;

  // Les fichiers « .tmp » et cachés sont en cours d'écriture : ils attendent.
  const fichiers = readdirSync(entree)
    .filter((nom) => !nom.startsWith('.') && !nom.endsWith('.tmp'))
    .sort()
    .slice(0, FICHIERS_PAR_PASSE);

  for (const nom of fichiers) {
    const chemin = join(entree, nom);
    const details = statut(chemin);

    if (!details) continue;

    const cle = `b:${empreinte(brique, nom, details.ino, details.mtimeMs, details.size)}`;

    // Brique inconnue (ou retirée) : rien n'est lu ni touché, un refus par fichier, une seule fois. La clé est à
    // part : la brique autorisée ensuite, le fichier resté dans la boîte est traité.
    if (!droits) {
      refuser(`inconnue:${cle}`, 'brique_inconnue');
      continue;
    }

    if (!dejaJournalise(db, cle)) {
      let resultat;

      if (details.isSymbolicLink()) {
        resultat = { genre: 'entree', motif: 'lien_symbolique', fichier: nom };
      } else if (!details.isFile() || !MOTIF_FICHIER.test(nom)) {
        resultat = { genre: 'entree', motif: 'illisible', fichier: nom };
      } else {
        const lecture = lireDemande(chemin);

        resultat = lecture.motif
          ? { genre: 'entree', motif: lecture.motif, fichier: nom }
          : traiter(db, { brique, droits, fichier: nom, texte: lecture.texte, cle, jour, le });
      }

      // La réponse, seulement sous un nom simple et dans une sortie qui n'est pas pleine.
      if (MOTIF_FICHIER.test(resultat.fichier) && vraiDossier(sortie)) {
        if (sortiePleine(sortie, resultat.fichier)) {
          resultat = { ...resultat, motif: resultat.motif ?? 'sortie_pleine' };
        } else {
          deposer(sortie, resultat.fichier, resultat.motif
            ? { ok: false, motif: resultat.motif }
            : { ok: true, ...resultat.reponse });
        }
      }

      journaliser(db, { cle, brique, genre: resultat.genre, nom: resultat.nom ?? null, motif: resultat.motif ?? null, le });

      if (resultat.motif) resume.refusees += 1;
      else resume.traitees += 1;
    }

    // La demande traitée (ou déjà traitée) quitte la boîte. Un lien est retiré lui-même, jamais sa cible ;
    // un dossier posé là reste (déjà refusé une fois).
    if (!details.isDirectory()) {
      try {
        unlinkSync(chemin);
      } catch { /* la clé au journal empêche de la rejouer */ }
    }
  }
}

// ============================================================
// UN ORDRE
// ============================================================

// Demande à une brique d'exécuter un ordre de sa liste. Seul le code de l'application peut l'appeler : aucun
// outil du modèle. `cle` identifie l'ordre : le rejouer n'en dépose pas un second.
// Rend { ok, deja?, motif? }.
export function donnerOrdre(db, {
  brique, ordre, cle, maintenant = new Date(), fichier = fichierBriques(), dossier = dossierBriques()
}) {
  if (!briquesAllumees(db)) return { ok: false, motif: 'fonction_eteinte' };

  if (!MOTIF_NOM.test(cle ?? '') || !MOTIF_NOM.test(ordre ?? '') || !MOTIF_BRIQUE.test(brique ?? '')) {
    return { ok: false, motif: 'illisible' };
  }

  const le = maintenant.toISOString();
  const cleJournal = `o:${brique}:${cle}`;
  const ancien = db.prepare('SELECT resultat, motif FROM br_journal WHERE cle = ?').get(cleJournal);

  if (ancien) return ancien.resultat === 'fait' ? { ok: true, deja: true } : { ok: false, deja: true, motif: ancien.motif };

  const conclure = (motif = null) => {
    journaliser(db, { cle: cleJournal, brique, genre: 'ordre', nom: ordre, motif, le });

    return motif ? { ok: false, motif } : { ok: true };
  };
  const droits = chargerBriques(fichier).briques.get(brique);

  if (!droits) return conclure('brique_inconnue');
  if (!droits.ordres.has(ordre)) return conclure('droit_absent');

  const sortie = join(dossier, brique, 'sortie');

  if (!vraiDossier(dossier) || !vraiDossier(join(dossier, brique)) || !vraiDossier(sortie)) {
    return conclure('lien_symbolique');
  }

  const nomFichier = `ordre-${cle}.json`;

  if (sortiePleine(sortie, nomFichier)) return conclure('sortie_pleine');

  deposer(sortie, nomFichier, { ordre, le });

  return conclure();
}

// ============================================================
// ÉTAT ET DÉMARRAGE
// ============================================================

// Lignes de « fais-moi un état » : des totaux seulement, aucune ligne fonction éteinte. Aucun deux-points.
export function lignesBriques(db, { maintenant = new Date(), fichier = fichierBriques() } = {}) {
  try {
    if (!briquesAllumees(db)) return [];

    const liste = chargerBriques(fichier);

    if (!liste.ok) return ['Briques connectées, la liste est illisible, aucune brique n\'est autorisée.'];

    const depuis = new Date(new Date(maintenant).getTime() - 7 * 86_400_000).toISOString();
    const refus = db.prepare("SELECT COUNT(*) AS n FROM br_journal WHERE resultat = 'refusé' AND le >= ?").get(depuis).n;
    const nombre = liste.briques.size;

    return [
      `Briques connectées, ${nombre === 0 ? 'aucune autorisée' : `${nombre} autorisée${nombre > 1 ? 's' : ''}`}, ` +
      `${refus === 0 ? 'aucun refus' : `${refus} refus`} depuis sept jours.`
    ];
  } catch {
    return [];
  }
}

// Une passe par minute. La fonction éteinte, chaque passe ne fait que lire l'interrupteur. Retourne { arreter }.
export function demarrerBriques({ db, clock = () => new Date(), intervalle = INTERVALLE_BRIQUES_MS }) {
  const minuterie = setInterval(() => { passeBriques(db, { maintenant: clock() }); }, intervalle);

  minuterie.unref?.();

  return { arreter: () => clearInterval(minuterie) };
}
