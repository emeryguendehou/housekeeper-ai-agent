// Règles écrites une seule fois (E02 story 2.9 et E05 story 5.2, fonction regles_source_unique, ancien nom
// d'interrupteur « rules.single_source »). Jumeau de engine/regles_foyer.py.
//
// Éteinte (par défaut) : chaque module garde ses constantes et config/obligations.json, rien ne change.
// Allumée : les valeurs viennent du dernier instantané valide des règles (rg_snapshots) et l'ordre des membres de
// fo_membres. Une règle absente ou inutilisable garde la valeur actuelle ; un fichier de règles invalide laisse
// l'instantané précédent en service.
//
// L'agent branche sa base une fois au démarrage (brancherSourceUnique, appelé par tours/demarrage.js) : les lecteurs
// qui n'ont pas de base sous la main (loadObligationConfig) en profitent. Lecture seule, ne lève jamais.

import { interrupteurs } from './fonctions.js';
import { FENETRE_DEBUT, FENETRE_FIN } from './noyau/gardeFous.js';
import { dernierInstantane } from './tours/instantane.js';
import { estJour, jourParis } from './tours/jours.js';
import { entrees, valeurAu } from './tours/valeurs.js';

export const INTERRUPTEUR_SOURCE_UNIQUE = 'rules.single_source';

const FOYER = 1;
const HEURE = /^([01]\d|2[0-3]):[0-5]\d$/;
const JOUR_MOIS = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const JOURS_SEMAINE = Object.freeze(['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche']);
// Années après le jour traité pour lesquelles les fêtes annuelles sont écrites.
const ANNEES_D_AVANCE = 1;

let source = null;

// db : la base de l'agent, ou null pour débrancher (essais).
export function brancherSourceUnique(db) {
  source = db ?? null;
}

// Règles en service si la fonction est allumée, sinon null.
export function reglesEnService(db = source) {
  try {
    if (!db || interrupteurs(db)[INTERRUPTEUR_SOURCE_UNIQUE] !== true) return null;

    return dernierInstantane(db)?.regles ?? null;
  } catch {
    return null;
  }
}

function regle(regles, chemin) {
  return chemin.split('.').reduce((noeud, cle) => noeud?.[cle], regles);
}

function valeur(regles, chemin, jour) {
  return regles ? valeurAu(regle(regles, chemin), jour) : undefined;
}

function entier(x, minimum = 1) {
  return Number.isInteger(x) && x >= minimum;
}

function premiereDate(noeud) {
  return entrees(noeud)[0]?.depuis;
}

function ordreMembres(db) {
  try {
    return db.prepare(`
      SELECT m.name AS nom FROM fo_membres f JOIN members m ON m.id = f.member_id
      WHERE f.foyer_id = ? AND f.etat IN ('accord demandé', 'accepté', 'refusé', 'mis de côté') ORDER BY f.ordre
    `).all(FOYER).map((ligne) => ligne.nom);
  } catch {
    return [];
  }
}

// ============================================================
// Messages (E02 story 2.9)
// ============================================================

// Jours de la semaine (0 = lundi) des rappels du grand ménage, ou null pour garder ceux du code.
export function joursDeRappel(avancement, jour, db = source) {
  const lus = valeur(reglesEnService(db), `messages.${avancement ? 'rappels_avancement_jours' : 'rappels_jours'}`, jour);

  if (!Array.isArray(lus) || !lus.length || lus.some((j) => !JOURS_SEMAINE.includes(j))) return null;

  return lus.map((j) => JOURS_SEMAINE.indexOf(j));
}

export function plafondRappels(jour, defaut, db = source) {
  const lu = valeur(reglesEnService(db), 'messages.rappels_plafond', jour);

  return entier(lu) ? lu : defaut;
}

// defauts : { debut, fin, semaine, week_end } du code, rendus tels quels si la fonction est éteinte ou si les
// valeurs du fichier ne tiennent pas ensemble.
export function heuresEnvoi(jour, defauts, db = source) {
  const regles = reglesEnService(db);

  if (!regles) return { ...defauts };

  const lues = {};

  for (const [nom, cle] of [['debut', 'envoi_debut'], ['fin', 'envoi_fin'],
    ['semaine', 'rappel_heure_semaine'], ['week_end', 'rappel_heure_week_end']]) {
    const lu = valeur(regles, `messages.${cle}`, jour);

    lues[nom] = typeof lu === 'string' && HEURE.test(lu) ? lu : defauts[nom];
  }

  const tiennent = ['semaine', 'week_end'].every((nom) => lues.debut <= lues[nom] && lues[nom] < lues.fin);

  return tiennent ? lues : { ...defauts };
}

// Fenêtre d'envoi { debut, fin } du jour : celle du code quand la fonction est éteinte.
export function fenetreDuJour(jour, db = source) {
  const { debut, fin } = heuresEnvoi(jour, {
    debut: FENETRE_DEBUT, fin: FENETRE_FIN, semaine: '18:00', week_end: FENETRE_DEBUT
  }, db);

  return { debut, fin };
}

// Délais de l'annonce au groupe { quietMinutes, maxWaitMinutes }, ou null pour config/announce.json.
export function delaisAnnonce(jour, db = source) {
  const regles = reglesEnService(db);
  const quietMinutes = valeur(regles, 'messages.annonce_attente_minutes', jour);
  const maxWaitMinutes = valeur(regles, 'messages.annonce_attente_max_minutes', jour);

  return entier(quietMinutes) && entier(maxWaitMinutes) && maxWaitMinutes >= quietMinutes
    ? { quietMinutes, maxWaitMinutes }
    : null;
}

// ============================================================
// Grand ménage et tours
// ============================================================

// { grosses, petites } d'après les tailles et les rangs des règles, ou null.
export function tachesParTaille(jour, db = source) {
  const regles = reglesEnService(db);

  if (!regles?.taches) return null;

  const rangees = { grosse: [], petite: [] };

  for (const code of Object.keys(regles.taches)) {
    const taille = valeur(regles, `taches.${code}.taille`, jour);

    if (!rangees[taille]) return null;

    const rang = valeur(regles, `taches.${code}.rang`, jour);

    rangees[taille].push([entier(rang) ? rang : 99, code]);
  }

  const codes = (liste) => liste.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).map(([, code]) => code);

  return { grosses: codes(rangees.grosse), petites: codes(rangees.petite) };
}

// OQ-7 : un passage partiel compte pour un tour (défaut), sauf choix contraire du foyer.
export function partielCompte(jour, db = source) {
  return valeur(reglesEnService(db), 'tours_quotidien.aspirateur.partiel_compte', jour) !== false;
}

// ============================================================
// Règles des tours lues par le moteur (E01-REQ-21)
// ============================================================

// Elles viennent du même instantané que le reste du moteur, quel que soit l'interrupteur. Les valeurs de
// secours, celles de regles/base.yaml, ne servent que sans aucun instantané (base neuve ou d'essai).
const SANS_INSTANTANE = Object.freeze({
  compte_aussi: Object.freeze({ vacuum_deep: 'aspirateur' }),
  tailles: Object.freeze({
    grosse: Object.freeze(['bathroom', 'kitchen', 'common']),
    petite: Object.freeze(['toilets', 'vacuum_deep', 'mop'])
  }),
  modes: Object.freeze({
    volets: 'rotation_jour', textiles: 'rotation_samedi', aspirateur: 'equilibre',
    poubelles: 'compte', lave_vaisselle: 'compte'
  })
});

function reglesDuMoteur(db) {
  try {
    return dernierInstantane(db)?.regles ?? null;
  } catch {
    return null;
  }
}

// Le tour du quotidien pour lequel une tâche du grand ménage compte aussi, ou undefined.
export function compteAussi(db, tache, jour) {
  const regles = reglesDuMoteur(db);

  return regles ? valeur(regles, `taches.${tache}.compte_aussi`, jour) : SANS_INSTANTANE.compte_aussi[tache];
}

// Les tâches du grand ménage d'une taille (« grosse » ou « petite »).
export function tachesDeTaille(db, taille, jour) {
  const regles = reglesDuMoteur(db);

  if (!regles?.taches) return SANS_INSTANTANE.tailles[taille];

  return Object.keys(regles.taches).filter((code) => valeur(regles, `taches.${code}.taille`, jour) === taille);
}

// Comment un tour du quotidien est attribué (« compte », « equilibre », « rotation_jour »...), ou undefined.
export function modeDuTour(db, tache, jour) {
  const regles = reglesDuMoteur(db);

  return regles ? valeur(regles, `tours_quotidien.${tache}.mode`, jour) : SANS_INSTANTANE.modes[tache];
}

// ============================================================
// Fêtes répétées chaque année
// ============================================================

// Dates des fêtes annuelles, à partir de la date d'effet de fetes_annuelles et jusqu'à l'année suivant le jour.
export function fetesAnnuelles(regles, jour, valeurAuJour = jour) {
  const lus = valeur(regles, 'fetes_annuelles', valeurAuJour);
  const depuis = premiereDate(regles?.fetes_annuelles);

  if (!Array.isArray(lus) || !depuis) return [];

  const dates = [];

  for (let annee = Number(depuis.slice(0, 4)); annee <= Number(jour.slice(0, 4)) + ANNEES_D_AVANCE; annee += 1) {
    for (const texte of lus) {
      const date = `${annee}-${texte}`;

      if (JOUR_MOIS.test(texte) && estJour(date) && date >= depuis) dates.push(date);
    }
  }

  return dates.sort();
}

// La règle datée `liste` avec les fêtes annuelles ajoutées, à partir de chaque date où l'une des deux change.
function ajouterAnnuelles(liste, regles, jour) {
  const depuis = premiereDate(regles.fetes_annuelles);
  const annuelles = entrees(regles.fetes_annuelles).map((e) => e.depuis);
  const dates = [...new Set([...entrees(liste).map((e) => e.depuis), ...annuelles])].sort();

  return dates.map((debut) => {
    const base = valeurAu(liste, debut) ?? [];
    const ajout = debut >= depuis ? fetesAnnuelles(regles, jour >= debut ? jour : debut, debut) : [];
    const entree = entrees(liste).filter((e) => e.depuis <= debut).at(-1) ?? entrees(regles.fetes_annuelles)[0];

    return { ...entree, depuis: debut, valeur: [...new Set([...base, ...ajout])].sort() };
  });
}

// Les règles avec les fêtes annuelles dans « fetes » et « messages.silence ». Fonction éteinte ou règle absente :
// les règles reçues, inchangées.
export function avecFetesAnnuelles(db, regles, jour = jourParis(new Date())) {
  try {
    if (!regles?.fetes_annuelles || interrupteurs(db)[INTERRUPTEUR_SOURCE_UNIQUE] !== true) return regles;

    return {
      ...regles,
      fetes: ajouterAnnuelles(regles.fetes, regles, jour),
      messages: { ...regles.messages, silence: ajouterAnnuelles(regles.messages?.silence, regles, jour) }
    };
  } catch {
    return regles;
  }
}

// ============================================================
// Obligations (config/obligations.json)
// ============================================================

// config/obligations.json recouvert par les règles du foyer. valider : validateConfig de obligations.js ; un
// résultat refusé rend la configuration du fichier, inchangée.
export function appliquerObligations(config, { valider, db = source, jour = jourParis(new Date()) }) {
  const regles = reglesEnService(db);

  if (!regles) return config;

  const neuve = structuredClone(config);
  const obligations = neuve.obligations ?? {};
  const ordre = ordreMembres(db);

  if (ordre.length) neuve.order = ordre;

  const premier = neuve.order[0];
  const ancre = valeur(regles, 'cycle.ancre', jour);
  const rythme = valeur(regles, 'cycle.rythme', jour);

  if (neuve.grand_menage && estJour(ancre) && entier(rythme, 7) && rythme % 7 === 0) {
    neuve.grand_menage.anchor = ancre;
    neuve.grand_menage.interval_days = rythme;
  }

  const volets = valeur(regles, 'tours_quotidien.volets.ancre', jour);

  if (estJour(volets) && obligations.shutters?.anchor) obligations.shutters.anchor = { day: volets, member: premier };

  const textiles = valeur(regles, 'tours_quotidien.textiles.ancre', jour);

  if (estJour(textiles) && obligations.laundry?.saturday_rotation) {
    obligations.laundry.saturday_rotation.anchor = { day: textiles, member: premier };
  }

  const passage = valeur(regles, 'tours_quotidien.aspirateur.rythme', jour);
  const marge = valeur(regles, 'tours_quotidien.aspirateur.marge', jour);
  const cadence = obligations.vacuum_regular?.cadence;

  if (cadence && entier(passage) && entier(marge)) {
    cadence.first_day = passage;
    cadence.final_day = passage + marge;

    const debut = premiereDate(regles.tours_quotidien.aspirateur.mode);

    if (debut) cadence.start = debut;
  }

  const seuils = {};
  const depuis = {};

  for (const [nom, tour] of [['bins', 'poubelles'], ['dishwasher', 'lave_vaisselle']]) {
    const seuil = valeur(regles, `tours_quotidien.${tour}.seuil`, jour) ?? valeur(regles, 'equilibre.seuil_retard', jour);

    if (entier(seuil)) seuils[nom] = seuil;

    const debut = valeur(regles, `tours_quotidien.${tour}.comptes_depuis`, jour);

    if (estJour(debut)) depuis[nom] = debut;
  }

  if (neuve.retard && Object.keys(seuils).length) neuve.retard.thresholds = seuils;
  if (neuve.retard && Object.keys(depuis).length) neuve.retard.since_by = depuis;

  const fenetre = neuve.send_windows;

  if (fenetre?.window && fenetre.reminder_hours) {
    const lues = heuresEnvoi(jour, {
      debut: fenetre.window.start, fin: fenetre.window.end,
      semaine: fenetre.reminder_hours.weekday, week_end: fenetre.reminder_hours.weekend
    }, db);

    fenetre.window = { ...fenetre.window, start: lues.debut, end: lues.fin };
    fenetre.reminder_hours = { ...fenetre.reminder_hours, weekday: lues.semaine, weekend: lues.week_end };
  }

  try {
    return valider(neuve);
  } catch (erreur) {
    console.warn(`⚠️ Règles du foyer inutilisables pour les obligations (${erreur.message}). config/obligations.json reste en service.`);

    return config;
  }
}
