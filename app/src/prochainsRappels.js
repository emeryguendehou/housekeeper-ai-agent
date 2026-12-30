// E03 étape B : « mes prochains rappels » (outil privé, lecture seule).
//
// Fonction « prochains_rappels » (ancien nom d'interrupteur reminders.upcoming), éteinte par défaut. Allumée, l'outil
// get_my_upcoming_reminders dit à une personne, et à elle seule (INV-4), quels rappels privés elle recevra d'ici
// sept jours. Rien n'est écrit, rien n'est envoyé.
//
// Aucune règle n'est réécrite ici : le calcul s'appuie sur les fonctions que le planificateur et le transport
// utilisent déjà, dont des cas partagés vérifient l'accord avec Python.
//  - grand ménage : completionFlow.reminderDays (cadence de la story 2.5, silence de la story 2.2), pour un cycle où
//    la personne a encore une tâche ouverte, sans les jours où une préférence « arrêt de mes rappels » s'applique ;
//  - volets : la veille, au titulaire du lendemain (obligations.calendarHolder, avec les remplacements) ;
//  - textiles : le samedi, au titulaire de la rotation (obligations.saturdayTurn) ;
//  - aspirateur d'entretien : comme le moteur (cadence_replay), seulement après la bascule et sans heure. Le tour
//    ouvert écrit dans tr_tours donne le titulaire, le jour du tour et l'échéance (jour du tour plus la marge, les jours
//    de silence sautés). Premier rappel le jour du tour (ou le premier jour parlant qui suit si rien n'est parti), rappel
//    final le jour de l'échéance, seulement si le premier est parti. Le tour de la veille, encore ouvert, annonce donc
//    son rappel final d'aujourd'hui, même avant la préparation de 9 h 45 ;
//    Fonction aspirateur_jour_meme allumée (E02 story 2.7) : trois heures le jour du tour (le premier message puis les
//    deux relances des règles), plus de rappel final le lendemain, et les rappels préparés d'un passage partiel ;
//  - le jour même : les livraisons déjà préparées (nm_delivery, ob_delivery), seule vérité de ce que le transport va
//    faire (une livraison envoyée ou écartée n'est plus « à venir »).
// Un jour de silence des fêtes, aucun rappel d'obligation (comme à la préparation de 9 h 45).
//
// Pause demandée par la personne (fonction « demandes », éteinte par défaut) : un rappel des jours en pause n'est pas
// annoncé, le transport l'écartera.
//
// Ne compte pas ce qu'on ne peut pas savoir à l'avance : une tâche déclarée d'ici là (le texte dit « s'il te reste
// une tâche »), le plafond de quatre rappels, une absence déclarée plus tard. Fermé en cas de doute : une erreur de
// lecture d'une source retire cette source, jamais la réponse.
//
// Texte rendu : dates en toutes lettres, heures de départ en « à partir de 18 h » (l'heure exacte dépend de l'écart de
// dix minutes entre deux messages à la même personne), aucun deux-points, aucun prénom.

import { reminderCadence, listCycles, reminderDays } from './completionFlow.js';
import { longDay } from './doneAnnounce.js';
import { interrupteurs } from './fonctions.js';
import { estSilencieux, finDeMarge, lireSilence } from './joursSilence.js';
import { pauseDe } from './noyau/demandes.js';
import { aspirateurJourMemeAllume, declarationDepuis, heuresDeRelance, relancesActives } from './aspirateurJourMeme.js';
import { regroupementAllume } from './regroupement.js';
import { choixDesVolets } from './reglesMessages.js';
import {
  calendarHolder, loadEvents, loadObligationConfig, loadOverrides, loadVoidIds, reminderNotBefore,
  saturdayTurn, shiftDay
} from './obligations.js';
import { notBefore, parisDay } from './productionOutboxSender.js';
import { evaluateForMember } from './reminderPolicy.js';
import { basculeActive, toursDuMoteur } from './tours/lecture.js';

export const FONCTION_PROCHAINS_RAPPELS = 'prochains_rappels';
export const INTERRUPTEUR_PROCHAINS_RAPPELS = 'reminders.upcoming';
export const UPCOMING_TOOL = 'get_my_upcoming_reminders';

// Nombre de jours regardés après aujourd'hui (aujourd'hui compris, donc huit dates au plus).
export const JOURS_REGARDES = 7;

// Départ de la veille des volets quand la configuration ne le dit pas (jumeau de DEFAULT_EVE_NOT_BEFORE, Python).
const HEURE_DE_LA_VEILLE = '18:00';

export const SUJETS = Object.freeze(['grand_menage', 'volets', 'textiles', 'aspirateur']);

// Vrai si la fonction est allumée en base. Ne lève jamais.
export function prochainsRappelsAllumes(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_PROCHAINS_RAPPELS] === true;
  } catch {
    return false;
  }
}

export function upcomingToolDeclaration() {
  return {
    name: UPCOMING_TOOL,
    description:
      'Donne, en lecture seule, les prochains rappels que l’agent enverra en privé à l’auteur authentifié ' +
      'd’ici sept jours (grand ménage, volets, textiles, aspirateur d’entretien). ' +
      'À appeler quand la personne demande quand elle sera rappelée ou quels rappels elle va recevoir. ' +
      'Ne donne jamais les rappels d’une autre personne. Reprends le message de l’outil tel quel. ' +
      'Cet outil ne modifie rien.',
    parameters: { type: 'OBJECT', properties: {} }
  };
}

// ============================================================
// OUTILS PURS
// ============================================================

// « 18:00 » devient « 18 h », « 10:05 » devient « 10 h 05 ».
export function heureEnLettres(hhmm) {
  const [heures, minutes] = String(hhmm).split(':');

  return minutes === '00' ? `${Number(heures)} h` : `${Number(heures)} h ${minutes}`;
}

function ordre(a, b) {
  return a.jour.localeCompare(b.jour)
    || String(a.heure ?? '99:99').localeCompare(String(b.heure ?? '99:99'))
    || SUJETS.indexOf(a.sujet) - SUJETS.indexOf(b.sujet);
}

// « 18 h », « 18 h et 19 h 15 », « 18 h, 19 h 15 et 20 h 30 ».
function heuresEnLettres(heures) {
  const liste = heures.map(heureEnLettres);

  return liste.length === 1 ? liste[0] : `${liste.slice(0, -1).join(', ')} et ${liste.at(-1)}`;
}

function phrase(rappel) {
  const jour = longDay(rappel.jour);

  // E02 story 2.7 : plusieurs heures le même jour pour l'aspirateur d'entretien (tour du jour ou passage partiel).
  if (rappel.sujet === 'aspirateur' && Array.isArray(rappel.heures) && rappel.heures.length) {
    const objet = rappel.etape === 'partiel' ? "ce qui reste de ton passage d'aspirateur d'entretien" : "ton tour d'aspirateur d'entretien";

    return `${jour} à ${heuresEnLettres(rappel.heures)} pour ${objet}`;
  }

  if (rappel.sujet === 'aspirateur' && rappel.etape === 'final') {
    return `${jour} pour le dernier rappel de ton tour d'aspirateur d'entretien, sans heure fixe`;
  }

  if (rappel.sujet === 'aspirateur') return `${jour} pour ton tour d'aspirateur d'entretien, sans heure fixe`;

  const heure = heureEnLettres(rappel.heure);

  if (rappel.sujet === 'grand_menage') return `${jour} à partir de ${heure} pour le grand ménage s'il te reste une tâche`;
  if (rappel.sujet === 'volets') return `${jour} à partir de ${heure} pour les volets du lendemain`;

  return `${jour} à partir de ${heure} pour les textiles`;
}

// Texte fixe dit à la personne. fin : dernier jour regardé (AAAA-MM-JJ).
export function texteDesRappels(rappels, fin) {
  const jusqua = longDay(fin);

  if (!rappels.length) return `Tu n'as aucun rappel prévu d'ici ${jusqua}.`;

  const liste = rappels.map(phrase);
  const dit = liste.length === 1 ? liste[0] : `${liste.slice(0, -1).join(', ')} et ${liste.at(-1)}`;

  return `Tes prochains rappels, ${dit}. Rien d'autre d'ici ${jusqua}.`;
}

// Heure de Paris au format HH:MM.
function heureDeParis(maintenant) {
  const parties = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(maintenant).map(({ type, value }) => [type, value])
  );

  return `${parties.hour}:${parties.minute}`;
}

function jours(debut, fin) {
  const liste = [];

  for (let jour = debut; jour <= fin; jour = shiftDay(jour, 1)) liste.push(jour);

  return liste;
}

// ============================================================
// SOURCES (lecture seule, chacune protégée)
// ============================================================

// Une source illisible est retirée, jamais la réponse.
function protege(travail) {
  try {
    return travail() ?? [];
  } catch {
    return [];
  }
}

function membreActif(db, nom) {
  if (typeof nom !== 'string' || !nom) return null;

  const ligne = db.prepare('SELECT id, name FROM members WHERE name = ? COLLATE NOCASE AND active = 1').get(nom);

  return ligne ? { id: Number(ligne.id), name: String(ligne.name) } : null;
}

function rappelsDuMenage(db, membre, aujourdhui, fin, silence) {
  const cadence = reminderCadence(db);
  const rappels = [];

  for (const cycle of listCycles(db)) {
    if (cycle.deadline < aujourdhui || cycle.sunday > fin) continue;

    const ouverte = cycle.tasks.some((tache) =>
      tache.assigned_to === membre.name && ['pending', 'in_progress'].includes(tache.status));

    if (!ouverte) continue;

    for (const jour of reminderDays(cycle.sunday, cycle.deadline, silence, cadence)) {
      if (jour < aujourdhui || jour > fin) continue;

      let coupe = false;

      try {
        coupe = evaluateForMember(db, membre.name, jour, 'cleaning_reminder').send_reminder === false;
      } catch {
        coupe = false;
      }

      if (!coupe) {
        rappels.push({
          jour, heure: notBefore('cleaning_reminder', jour), sujet: 'grand_menage',
          cle: `prod:remind:${jour}:m${membre.id}`, table: 'nm_delivery'
        });
      }
    }
  }

  return rappels;
}

function rappelsDesVolets(db, config, membre, aujourdhui, fin, silence) {
  const surveille = loadOverrides(db);
  const faits = loadEvents(db);
  const annules = new Set(loadVoidIds(db));
  const rappels = [];

  for (const jour of jours(aujourdhui, fin)) {
    if (estSilencieux(silence, jour)) continue;

    const cible = shiftDay(jour, 1);

    if (calendarHolder(config, 'shutters', cible, surveille).holder !== membre.name) continue;

    // Volets déjà ouverts pour le jour visé : aucune veille n'est préparée.
    if (faits.some((fait) => fait.obligation === 'shutters' && fait.action === 'done'
      && fait.day === cible && !annules.has(fait.id))) continue;

    rappels.push({
      jour, heure: config.send_windows?.calendar_reminder?.not_before ?? HEURE_DE_LA_VEILLE, sujet: 'volets',
      cle: `ob:shutters:eve:${cible}:m${membre.id}`, table: 'ob_delivery'
    });
  }

  return rappels;
}

function rappelsDesTextiles(db, config, membre, aujourdhui, fin, silence) {
  const moteur = toursDuMoteur(db);
  const rappels = [];

  for (const jour of jours(aujourdhui, fin)) {
    if (estSilencieux(silence, jour)) continue;

    const tour = saturdayTurn(config, 'laundry', jour, moteur);

    if (!tour.eligible || tour.holder !== membre.name) continue;

    rappels.push({
      jour, heure: reminderNotBefore(config, jour), sujet: 'textiles',
      cle: `ob:laundry:nudge:${jour}:m${membre.id}`, table: 'ob_delivery'
    });
  }

  return rappels;
}

// Après la bascule seulement : le tour ouvert est écrit dans tr_tours. Sans heure (le moteur décide du rappel).
// Même calcul que le moteur (la fonction cadence_replay du moteur) : le premier tour ouvert fait foi, quel que
// soit son titulaire, et seul son titulaire est rappelé.
//  - premier rappel : le jour du tour, ou plus tard (premier jour parlant) tant que aucun rappel n'est parti ;
//  - rappel final : le jour de l'échéance, seulement si un rappel est parti depuis le jour du tour.
// Un rappel d'un jour à venir est compté comme parti (le moteur le prépare chaque jour) ; aujourd'hui, une livraison
// écartée ou expirée n'est pas comptée comme partie, comme dans l'historique du moteur (statut sent seulement).
function rappelsDeLAspirateur(db, config, membre, aujourdhui, fin, silence, enPause) {
  if (!basculeActive(db)) return [];

  const cadence = config?.obligations?.vacuum_regular?.cadence;
  const ouvert = toursDuMoteur(db)?.vacuum_regular
    ?.find((tour) => tour.etat === 'prévu' || tour.etat === 'rappelé');

  if (!cadence || !ouvert || ouvert.titulaire !== membre.name) return [];

  const marge = cadence.final_day - cadence.first_day;
  const echeance = silence.length ? finDeMarge(silence, ouvert.jour, marge) : shiftDay(ouvert.jour, marge);
  const envoyes = db.prepare(`
    SELECT delivery_day FROM ob_delivery
    WHERE member_id = ? AND kind = 'turn_nudge' AND obligation = 'vacuum_regular' AND status = 'sent'
  `).all(membre.id).map((ligne) => ligne.delivery_day);
  const duJour = db.prepare('SELECT status FROM ob_delivery WHERE delivery_key = ?')
    .get(`ob:vacuum_regular:nudge:${aujourdhui}:m${membre.id}`);
  const rappels = [];
  let parti = envoyes.some((jour) => jour >= ouvert.jour && jour < aujourdhui);

  for (let jour = ouvert.jour > aujourdhui ? ouvert.jour : aujourdhui; jour <= echeance && jour <= fin; jour = shiftDay(jour, 1)) {
    // Un jour en pause, rien ne part : le premier rappel reste à venir pour le jour suivant.
    if (estSilencieux(silence, jour) || enPause(jour)) continue;

    const cle = `ob:vacuum_regular:nudge:${jour}:m${membre.id}`;
    // E02 story 2.7 : trois messages le jour du tour, rien le lendemain (fonction allumée et règle des heures présente).
    const jourMeme = relancesActives(db, jour);

    if (!parti) {
      if (jourMeme) {
        const premier = reminderNotBefore(config, jour);

        rappels.push({
          jour, heure: premier, heures: [premier, ...heuresDeRelance(db, jour)], sujet: 'aspirateur', etape: 'jour_meme',
          cle, table: 'ob_delivery'
        });
      } else {
        rappels.push({ jour, heure: null, sujet: 'aspirateur', etape: 'first', cle, table: 'ob_delivery' });
      }

      parti = jour !== aujourdhui || !duJour || ['planned', 'sent'].includes(duJour.status);
    } else if (jour === echeance && !jourMeme) {
      rappels.push({ jour, heure: null, sujet: 'aspirateur', etape: 'final', cle, table: 'ob_delivery' });
    }
  }

  return rappels;
}

// E02 story 2.7 : rappels déjà préparés d'un passage partiel de l'aspirateur (aujourd'hui et les jours à venir).
function rappelsDesPartiels(db, membre, aujourdhui, fin) {
  return db.prepare(`
    SELECT delivery_key, delivery_day, not_before FROM ob_delivery
    WHERE member_id = ? AND kind = 'turn_partial' AND obligation = 'vacuum_regular' AND status = 'planned'
      AND delivery_day >= ? AND delivery_day <= ?
  `).all(membre.id, aujourdhui, fin).map((ligne) => ({
    jour: ligne.delivery_day, heure: ligne.not_before, heures: [ligne.not_before], sujet: 'aspirateur', etape: 'partiel',
    cle: ligne.delivery_key, table: 'ob_delivery'
  }));
}

// Le jour même, ce que le transport va réellement faire : une livraison encore planned reste à venir (à son
// heure), une livraison envoyée, écartée ou réservée n'est plus à venir. Sans livraison, le calcul compte tant que
// l'heure n'est pas passée. Une livraison planned que le calcul ne prévoyait pas est ajoutée.
function aujourdhuiSelonLesLivraisons(db, membre, aujourdhui, heureMaintenant, calcules, avecJourMeme = false) {
  const lignes = new Map();

  for (const [table, filtre] of [
    ['nm_delivery', "kind = 'cleaning_reminder'"],
    ['ob_delivery', avecJourMeme
      ? "kind IN ('calendar_reminder', 'turn_nudge', 'turn_relance', 'turn_partial')"
      : "kind IN ('calendar_reminder', 'turn_nudge')"]
  ]) {
    const colonne = table === 'ob_delivery' ? ', obligation, not_before' : '';

    try {
      for (const ligne of db.prepare(`
        SELECT delivery_key, kind, status, delivery_day${colonne} FROM ${table}
        WHERE member_id = ? AND ${filtre} AND delivery_day = ?
      `).all(membre.id, aujourdhui)) {
        lignes.set(ligne.delivery_key, { ...ligne, table });
      }
    } catch {
      // Table absente : ses livraisons ne sont pas connues, le calcul seul vaut.
    }
  }

  const resultat = [];
  const vus = new Set();

  for (const rappel of calcules) {
    if (rappel.jour !== aujourdhui) {
      resultat.push(rappel);
      continue;
    }

    const ligne = lignes.get(rappel.cle);

    vus.add(rappel.cle);

    // E02 story 2.7 : les trois heures du jour du tour. Le premier message encore à venir annonce les relances qui
    // suivent ; une fois parti, seules les relances déjà préparées restent (ajoutées plus bas).
    if (rappel.etape === 'jour_meme') {
      const encore = rappel.heures.filter((heure, rang) => (ligne ? rang === 0 || heure > heureMaintenant : heure > heureMaintenant));

      if ((!ligne && encore.length) || (ligne && ligne.status === 'planned')) {
        resultat.push({ ...rappel, heure: encore[0], heures: encore });
      }

      continue;
    }

    if (ligne) {
      if (ligne.status === 'planned') {
        resultat.push({ ...rappel, heure: rappel.heure === null ? null : (ligne.not_before ?? rappel.heure) });
      }
    } else if (rappel.heure === null || rappel.heure > heureMaintenant) {
      resultat.push(rappel);
    }
  }

  for (const ligne of lignes.values()) {
    if (vus.has(ligne.delivery_key) || ligne.status !== 'planned' || ligne.delivery_day !== aujourdhui) continue;

    const sujet = ligne.table === 'nm_delivery' ? 'grand_menage'
      : ligne.kind === 'calendar_reminder' ? 'volets'
        : ligne.obligation === 'laundry' ? 'textiles'
          : ligne.obligation === 'vacuum_regular' ? 'aspirateur' : null;

    if (sujet === null) continue;

    // Relance ou rappel de partiel préparé (E02 story 2.7) : son heure est connue. Une relance n'est plus annoncée une
    // fois le passage déclaré (elle serait écartée à l'envoi).
    if (ligne.kind === 'turn_relance' || ligne.kind === 'turn_partial') {
      if (ligne.kind === 'turn_relance' && declarationDepuis(db, membre.id, aujourdhui)) continue;

      resultat.push({
        jour: aujourdhui, heure: ligne.not_before, heures: [ligne.not_before], sujet,
        etape: ligne.kind === 'turn_partial' ? 'partiel' : 'jour_meme', cle: ligne.delivery_key, table: ligne.table
      });
      continue;
    }

    resultat.push({
      jour: aujourdhui,
      heure: sujet === 'aspirateur' ? null : (ligne.not_before ?? notBefore('cleaning_reminder', aujourdhui)),
      sujet,
      cle: ligne.delivery_key,
      table: ligne.table
    });
  }

  return resultat;
}

// E02 story 2.7 : les rappels d'aspirateur d'un même jour qui ont tous des heures (tour du jour, relances, rappels d'un
// passage partiel) ne font qu'une ligne, avec leurs heures réunies. Une ligne sans heure garde le comportement d'avant.
// Les rappels sont déjà triés.
function fusionnerLesHeures(rappels) {
  const resultat = [];

  for (const rappel of rappels) {
    const precedent = rappel.sujet === 'aspirateur' && Array.isArray(rappel.heures)
      ? resultat.find((autre) => autre.sujet === 'aspirateur' && autre.jour === rappel.jour && Array.isArray(autre.heures))
      : undefined;

    if (precedent) {
      precedent.heures = [...new Set([...precedent.heures, ...rappel.heures])].sort();
      precedent.heure = precedent.heures[0];

      if (rappel.etape === 'jour_meme') precedent.etape = 'jour_meme';

      continue;
    }

    resultat.push({ ...rappel });
  }

  return resultat;
}

// ============================================================
// LECTURE
// ============================================================

// { du, jusqua, rappels: [{ jour, heure, sujet }], message }. Ne modifie rien ; ne lève jamais.
export function lireProchainsRappels(db, { memberName, now = new Date(), configFile = undefined }) {
  const aujourdhui = parisDay(now);
  const fin = shiftDay(aujourdhui, JOURS_REGARDES);
  const membre = membreActif(db, memberName);

  if (!membre) return { du: aujourdhui, jusqua: fin, rappels: [], message: texteDesRappels([], fin) };

  const silence = protege(() => lireSilence(db, aujourdhui));
  const interrupteursDuMoment = protege(() => [interrupteurs(db)])[0] ?? {};
  const maitre = interrupteursDuMoment['obligations.prepare'] === true;

  let config = null;

  if (maitre) {
    try {
      config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();
    } catch {
      config = null;
    }
  }

  // E02 story 2.7 : fonction aspirateur_jour_meme allumée (lue une fois).
  const jourMeme = protege(() => [aspirateurJourMemeAllume(db)])[0] === true;
  const enPause = (jour) => protege(() => [pauseDe(db, membre.id, jour) !== null])[0] === true;

  const calcules = [
    ...protege(() => rappelsDuMenage(db, membre, aujourdhui, fin, silence)),
    ...(config && interrupteursDuMoment['shutters.reminders'] === true
      ? protege(() => rappelsDesVolets(db, config, membre, aujourdhui, fin, silence)) : []),
    ...(config && interrupteursDuMoment['laundry.reminders'] === true && config.obligations.laundry
      ? protege(() => rappelsDesTextiles(db, config, membre, aujourdhui, fin, silence)) : []),
    ...(maitre && interrupteursDuMoment['vacuum_regular.reminders'] === true
      ? protege(() => rappelsDeLAspirateur(db, config, membre, aujourdhui, fin, silence, enPause)) : []),
    ...(jourMeme && maitre && interrupteursDuMoment['vacuum_regular.reminders'] === true && basculeActive(db)
      ? protege(() => rappelsDesPartiels(db, membre, aujourdhui, fin)) : [])
  ];

  let retenus;

  try {
    retenus = aujourdhuiSelonLesLivraisons(db, membre, aujourdhui, heureDeParis(now), calcules, jourMeme);
  } catch {
    // Livraisons illisibles : le calcul seul, sans ce qui est déjà passé aujourd'hui.
    const maintenant = heureDeParis(now);

    retenus = calcules.filter((rappel) => rappel.jour !== aujourdhui || rappel.heure === null || rappel.heure > maintenant);
  }

  // E02 story 2.6 : quand le foyer garde le planning seul (messages.volets = planning), la veille des volets n'est plus
  // envoyée : elle n'est plus annoncée. Fonction éteinte ou règle absente : rien ne change.
  if (protege(() => [regroupementAllume(db)])[0] === true) {
    retenus = retenus.filter((rappel) => rappel.sujet !== 'volets' || choixDesVolets(db, rappel.jour) !== 'planning');
  }

  retenus = retenus.filter((rappel) => !enPause(rappel.jour));

  const rappels = fusionnerLesHeures(retenus
    .map(({ jour, heure, heures, sujet, etape }) => ({
      jour, heure, sujet, ...(etape ? { etape } : {}), ...(heures ? { heures } : {})
    }))
    .sort(ordre))
    .filter((rappel, rang, liste) => rang === 0
      || rappel.jour !== liste[rang - 1].jour || rappel.sujet !== liste[rang - 1].sujet);

  return { du: aujourdhui, jusqua: fin, rappels, message: texteDesRappels(rappels, fin) };
}

// Outil. Réservé à la conversation privée d'un membre identifié ; l'identité vient du code.
export function prochainsRappelsTool(db, args, context) {
  if (!prochainsRappelsAllumes(db)) return { error: 'Cet outil n’est pas disponible pour le moment.' };

  if (args === null || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
    return { error: 'Paramètres invalides.' };
  }

  if (!context?.memberName || context.isGroup === true) {
    return { error: 'Outil réservé aux membres du foyer identifiés, en privé.' };
  }

  const maintenant = context?.now instanceof Date ? context.now : new Date();
  const lu = lireProchainsRappels(db, { memberName: context.memberName, now: maintenant, configFile: context.obligationsFile });

  return {
    jusqua: lu.jusqua,
    rappels: lu.rappels.map((rappel) => ({
      jour: longDay(rappel.jour), heure: rappel.heure ? heureEnLettres(rappel.heure) : null, sujet: rappel.sujet
    })),
    message: lu.message
  };
}
