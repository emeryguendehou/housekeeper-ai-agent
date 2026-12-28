// Outils privés des absences (E04 tranche T1) : declare_absence, cancel_absence, list_my_absences.
//
// Déclarés seulement si la bascule des tours est active ET la fonction « absences » allumée (features.absences,
// posé par obligationFeatures) ; revérifiés à chaque exécution. Jamais dans le groupe (ils ne sont pas dans
// GROUP_TOOL_NAMES). L'identité vient du code (context.memberName), jamais du modèle : une personne ne déclare
// que sa propre absence. Les écritures passent par executeWrite (transaction, une ligne hk_tool_actions par
// message et par appel, donc un message rejoué n'écrit qu'une absence).
//
// Les textes rendus sont fixes : dates en toutes lettres, aucun deux-points, aucun prénom.

import { createHash } from 'node:crypto';

import { absencesActives, absencesGrandMenageActives } from './absencesFonction.js';
import { rafraichirMessagesDesTours } from './absencesMessages.js';
import { remplacantsGrandMenageActifs } from './remplacementsActifs.js';
import { longDay } from './doneAnnounce.js';
import { annulerAbsence, absencesDuMembre, declarerAbsence, remettreLesToursEnOrdre, RefusAbsence } from './tours/absences.js';
import { lireAbsences, lireMembres } from './tours/donnees.js';
import { dernierInstantane } from './tours/instantane.js';
import { ajouterJours, cyclesJusqua } from './tours/jours.js';
import { presentsDuCycle } from './tours/presences.js';
import { valeurAu } from './tours/valeurs.js';

export const ABSENCE_TOOL_NAMES = Object.freeze(['declare_absence', 'cancel_absence', 'list_my_absences']);

export const TOOL_INDISPONIBLE = 'Cet outil n’est pas disponible pour le moment.';

// « samedi 2 janvier » (avec l'année si ce n'est pas celle d'aujourd'hui), « 1er » pour le premier du mois,
// comme les autres messages (longDay). Aucun deux-points.
export function jourEnLettres(jour, aujourdhui) {
  const memeAnnee = jour.slice(0, 4) === aujourdhui.slice(0, 4);

  return memeAnnee ? longDay(jour) : `${longDay(jour)} ${jour.slice(0, 4)}`;
}

// Durée maximale d'une absence, en jours, depuis les règles (dernier instantané valide) ; null si absente.
export function dureeMaxDesRegles(db, jour) {
  try {
    const valeur = valeurAu(dernierInstantane(db)?.regles?.absences?.duree_max, jour);

    return Number.isInteger(valeur) && valeur > 0 ? valeur : null;
  } catch {
    return null;
  }
}

// Déclarations envoyées au modèle (descriptions sans nom de personne).
export function absenceToolDeclarations(dureeMax = null) {
  return [
    {
      name: 'declare_absence',
      description:
        'À appeler quand l’auteur authentifié annonce qu’il sera absent plusieurs jours, ou qu’il modifie une ' +
        'absence déjà déclarée. Les dates sont au format AAAA-MM-JJ, calculées avec get_current_datetime. ' +
        'Le premier et le dernier jour sont inclus, la personne reprend le lendemain du dernier jour. ' +
        'Si la personne donne le jour de son retour, le dernier jour d’absence est la veille de ce retour. ' +
        'La date de fin est obligatoire, redemande-la si la personne ne la donne pas. ' +
        'Une absence ne commence jamais avant aujourd’hui' +
        (dureeMax ? ` et dure au plus ${dureeMax} jours` : '') + '. ' +
        'Pour modifier une absence, renseigne replaces_id avec son numéro (list_my_absences le donne). ' +
        'L’auteur est fixé par l’application, jamais par toi. Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          debut: { type: 'STRING', description: 'Premier jour d’absence, AAAA-MM-JJ.' },
          fin: { type: 'STRING', description: 'Dernier jour d’absence, AAAA-MM-JJ.' },
          replaces_id: { type: 'INTEGER', description: 'Numéro de l’absence à remplacer, pour une modification.' }
        },
        required: ['debut', 'fin']
      }
    },
    {
      name: 'cancel_absence',
      description:
        'À appeler quand l’auteur authentifié annule une absence qu’il avait déclarée. Sans absence_id, ' +
        'l’absence en cours ou à venir est annulée si elle est la seule. ' +
        'Une absence qui commence aujourd’hui ou plus tard est annulée entièrement. Une absence déjà commencée ' +
        'n’est pas annulée entièrement, elle est raccourcie jusqu’à la veille d’aujourd’hui, les jours déjà ' +
        'passés restent des jours d’absence et la personne reprend aujourd’hui. ' +
        'Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          absence_id: { type: 'INTEGER', description: 'Numéro de l’absence, si la personne en a plusieurs.' }
        }
      }
    },
    {
      name: 'list_my_absences',
      description:
        'Liste, en lecture seule, les absences en cours ou à venir de l’auteur authentifié. ' +
        'Cet outil ne modifie rien.',
      parameters: { type: 'OBJECT', properties: {} }
    }
  ];
}

// ============================================================
// EXÉCUTION
// ============================================================

const MESSAGES_REFUS = {
  date_invalide: 'Je n\'ai pas compris les dates, redis-moi le premier et le dernier jour de ton absence.',
  fin_requise: 'Il me faut le dernier jour de ton absence, le dernier jour où tu es encore absent. Quel est-il ?',
  absence_terminee: 'Cette absence est déjà terminée, je ne peux plus la modifier.',
  fin_avant_debut: 'Le dernier jour ne peut pas être avant le premier, redis-moi les dates.',
  debut_passe: 'Je ne note pas une absence qui commence avant aujourd\'hui.',
  chevauchement: 'Une autre de tes absences couvre déjà une partie de ces jours, dis-moi si tu veux la modifier.',
  absence_inconnue: 'Je ne trouve pas cette absence.',
  indisponible: 'Les absences ne sont pas encore prêtes.',
  plusieurs_absences: 'Tu as plusieurs absences en cours, dis-moi laquelle annuler.',
  trop_longue: null
};

function refus(erreur, dureeMax) {
  const message = erreur.code === 'trop_longue'
    ? `Une absence ne peut pas dépasser ${dureeMax} jours, tu peux en déclarer une autre à la suite.`
    : (MESSAGES_REFUS[erreur.code] ?? 'Je ne peux pas noter cette absence.');

  return { saved: false, refusal: erreur.code, message };
}

function membreDe(db, context) {
  if (!context.memberName) return null;

  const ligne = db.prepare('SELECT id FROM members WHERE name = ? COLLATE NOCASE AND active = 1').get(context.memberName);

  return ligne ? Number(ligne.id) : null;
}

function cles(args, permises) {
  return args !== null && typeof args === 'object' && !Array.isArray(args)
    && Object.keys(args).every((cle) => permises.includes(cle));
}

// Contexte des règles pour remettre les tours en ordre tout de suite (sinon l'entretien le fait dans
// les cinq minutes). Retourne null si les règles ou les membres manquent.
function contexteDesTours(db, aujourdhui) {
  const regles = dernierInstantane(db)?.regles;

  if (!regles?.tours_quotidien) return null;

  const { membres } = lireMembres(db);
  const dimanches = [...new Set([
    ...db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = 1').all().map((ligne) => ligne.dimanche),
    ...cyclesJusqua(regles, ajouterJours(aujourdhui, 120)).map((cycle) => cycle.dimanche)
  ])].sort().map((dimanche) => ({ dimanche }));

  return { regles, membres, semaines: dimanches };
}

// Objet et verbe d'un tour dit à la personne : « Les volets ... restent », « Les textiles ... restent »,
// sinon « Le tour ... reste » (accord du verbe avec l'objet).
const OBJETS_DES_TOURS = { volets: ['Les volets', 'restent'], textiles: ['Les textiles', 'restent'] };

// Les accords entre colocataires ne couvrent que les volets et le grand ménage : seul le tour des volets se propose à
// l'échange. Un tour de textiles ou d'aspirateur d'entretien reste à la personne, sans proposition d'échange.
const PROPOSE_UN_ECHANGE = (tache) => tache === 'volets';

// Grand ménage réparti entre les présents (E04 T2, fonction absences_grand_menage) : { absences, figes } ou null si la
// fonction n'est pas allumée. `figes` : les dimanches des cycles déjà écrits (importés ou figés), qui ne bougent plus ;
// un cycle dont le gel est atteint mais pas encore écrit (l'entretien passe toutes les cinq minutes) compte l'absence.
function contexteGrandMenage(db) {
  if (!absencesGrandMenageActives(db)) return null;

  return {
    absences: lireAbsences(db),
    figes: new Set(db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = 1').all().map((ligne) => ligne.dimanche))
  };
}

// E04 T4 : un tour du grand ménage de ce cycle, déjà écrit, est encore à faire chez ce membre. Sans la fonction
// « remplacants_grand_menage » allumée : toujours faux (le texte d'avant reste).
function tourOuvertDuCycle(db, membreId, dimanche) {
  if (!remplacantsGrandMenageActifs(db)) return false;

  return db.prepare(`
    SELECT 1 FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.genre = 'grand ménage' AND c.dimanche = ? AND t.titulaire_id = ? AND t.etat IN ('prévu', 'rappelé')
  `).get(dimanche, membreId) !== undefined;
}

function phrasesDesTours(rangement, regles, aujourdhui, membre, absence, grandMenage = null, proposerRemplacant = null) {
  const phrases = [];

  for (const reste of rangement?.restes ?? []) {
    if (reste.membre !== membre) continue;

    const [objet, verbe] = OBJETS_DES_TOURS[reste.tache] ?? ['Le tour', 'reste'];

    phrases.push(
      `${objet} du ${jourEnLettres(reste.jour, aujourdhui)} ${verbe} à toi, le rappel est déjà parti.` +
      (PROPOSE_UN_ECHANGE(reste.tache) ? ' Si tu ne peux pas, propose un échange.' : '')
    );
  }

  // Un tour de volets pris par un échange et couvert par l'absence n'est pas touché : il reste à la personne.
  for (const ignore of rangement?.ignores ?? []) {
    if (ignore.membre !== membre) continue;

    const [objet, verbe] = OBJETS_DES_TOURS[ignore.tache] ?? ['Le tour', 'reste'];

    // E04 T3 : un tour pris à la place de quelqu'un (recherche d'un remplaçant) n'est pas repris par l'absence.
    if (ignore.remplacement === true) {
      phrases.push(
        `${objet} du ${jourEnLettres(ignore.jour, aujourdhui)} ${verbe} à toi, tu ${verbe === 'reste' ? 'l\'as' : 'les as'} ` +
        'pris à la place de quelqu\'un.'
      );
      continue;
    }

    phrases.push(
      `${objet} du ${jourEnLettres(ignore.jour, aujourdhui)} ${verbe} à toi, tu ${verbe === 'reste' ? 'l\'as' : 'les as'} pris par un échange.` +
      (PROPOSE_UN_ECHANGE(ignore.tache) ? ' Si tu ne peux pas, propose un autre échange.' : '')
    );
  }

  // E04 : un tour pris à la place de quelqu'un (recherche d'un remplaçant) retourne à cette personne quand le remplaçant
  // est absent ce jour-là. Elle en est prévenue, sans date d'absence ni motif.
  for (const annule of rangement?.remplacementsAnnules ?? []) {
    if (annule.membre !== membre) continue;

    phrases.push(
      `Le tour du ${jourEnLettres(annule.jour, aujourdhui)} que tu avais pris à la place de quelqu'un retourne à cette ` +
      'personne, je la préviens.'
    );
  }

  // Le grand ménage n'est pas réattribué : seulement dit, sans le changer.
  if (regles && absence) {
    const touches = cyclesJusqua(regles, absence.fin).filter((c) => c.dimanche <= absence.fin && c.echeance >= absence.debut);
    const mode = grandMenage ? valeurAu(regles.absences?.grand_menage, absence.fin) : undefined;

    touches.forEach((cycle, rang) => {
      // Fonction allumée, cycle pas encore figé et personne absente toute la semaine : la personne n'est pas dans la
      // répartition. Sinon, comme avant, seul le premier cycle touché est cité et le grand ménage ne change pas.
      const exclu = mode !== undefined && !grandMenage.figes.has(cycle.dimanche)
        && presentsDuCycle([membre], grandMenage.absences, cycle, mode).length === 0;

      if (exclu) {
        phrases.push(`Tu ne seras pas dans la répartition du grand ménage du ${jourEnLettres(cycle.dimanche, aujourdhui)}.`);
      } else if (proposerRemplacant?.(cycle.dimanche)) {
        // Le cycle est écrit et la personne y a un tour : l'agent propose de chercher quelqu'un, rien ne part sans un
        // oui de sa part (E04 T4).
        phrases.push(
          `Ton grand ménage de la semaine du ${jourEnLettres(cycle.dimanche, aujourdhui)} tombe pendant ton absence. ` +
          'Si tu veux, je cherche quelqu\'un pour le faire à ta place, dis-le-moi.'
        );
      } else if (rang === 0) {
        phrases.push(
          `Ton grand ménage de la semaine du ${jourEnLettres(cycle.dimanche, aujourdhui)} ne change pas pour l'instant.`
        );
      }
    });
  }

  return phrases;
}

// aides : { executeWrite, toolNow, parisTimestamp, parisDay } (fonctions de householdTools, passées pour éviter
// un import circulaire).
export function absenceTool(db, name, args, context, aides) {
  if (!absencesActives(db)) return { error: TOOL_INDISPONIBLE };

  if (!context.memberName || context.isGroup === true) {
    return { saved: false, refusal: 'not_member', error: 'Outil réservé aux membres du foyer identifiés, en privé.' };
  }

  const maintenant = aides.toolNow(context);
  const aujourdhui = aides.parisDay(maintenant);
  const membreId = membreDe(db, context);

  if (membreId === null) return { saved: false, refusal: 'not_member', error: 'Membre du foyer introuvable.' };

  if (name === 'list_my_absences') {
    if (!cles(args, [])) return { error: 'Paramètres invalides.' };

    const absences = absencesDuMembre(db, membreId).filter((absence) => absence.fin === null || absence.fin >= aujourdhui);

    return {
      absences: absences.map((absence) => ({
        numero: absence.id,
        du: jourEnLettres(absence.debut, aujourdhui),
        au: absence.fin ? jourEnLettres(absence.fin, aujourdhui) : null
      })),
      message: absences.length ? null : 'Tu n\'as aucune absence en cours ou à venir.'
    };
  }

  const stamp = aides.parisTimestamp(maintenant);

  if (name === 'declare_absence') {
    if (
      !cles(args, ['debut', 'fin', 'replaces_id'])
      || typeof args.debut !== 'string'
      || (args.fin !== undefined && typeof args.fin !== 'string')
      || (args.replaces_id !== undefined && !Number.isInteger(args.replaces_id))
    ) {
      return { error: 'Paramètres invalides.' };
    }

    const dureeMax = dureeMaxDesRegles(db, aujourdhui);

    return aides.executeWrite(db, name, args, context, () => {
      try {
        const faite = declarerAbsence(db, {
          membreId, debut: args.debut, fin: args.fin ?? null, stamp, aujourdhui, dureeMax,
          cle: `absence:${context.messageKey}:${createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16)}`, remplaceId: args.replaces_id ?? null
        });
        const absence = lireAbsences(db).find((ligne) => ligne.id === faite.absenceId);
        const base = contexteDesTours(db, aujourdhui);
        const rangement = base
          ? remettreLesToursEnOrdre(db, {
            regles: base.regles, membres: base.membres, absences: lireAbsences(db), semaines: base.semaines, maintenant: stamp
          })
          : null;

        // Absence déclarée ou modifiée après la préparation de 9 h 45 : les messages du jour sont refaits pour
        // que le remplaçant soit prévenu (comme après un échange).
        if (rangement && (rangement.reattribues || rangement.rendus)) {
          rafraichirMessagesDesTours(db, { now: maintenant, today: aujourdhui, obligationsFile: context.obligationsFile });
        }

        const reprise = jourEnLettres(ajouterJours(absence.fin, 1), aujourdhui);
        const phrases = [
          `C'est noté, tu es absent du ${jourEnLettres(absence.debut, aujourdhui)} au ${jourEnLettres(absence.fin, aujourdhui)} inclus. ` +
          `Je refais les tours sans toi pour ces jours-là, tu reprends le ${reprise}.`,
          ...phrasesDesTours(
            rangement, base?.regles, aujourdhui, context.memberName, absence, contexteGrandMenage(db),
            (dimanche) => tourOuvertDuCycle(db, membreId, dimanche)
          )
        ];

        return {
          saved: true, ...(faite.doublon ? { deja_enregistre: true } : {}), absence_id: faite.absenceId, message: phrases.join(' ')
        };
      } catch (erreur) {
        if (erreur instanceof RefusAbsence) return refus(erreur, dureeMax);

        throw erreur;
      }
    });
  }

  if (name === 'cancel_absence') {
    if (!cles(args, ['absence_id']) || (args.absence_id !== undefined && !Number.isInteger(args.absence_id))) {
      return { error: 'Paramètres invalides.' };
    }

    return aides.executeWrite(db, name, args, context, () => {
      try {
        const { absence, raccourcie, nouvelleFin } = annulerAbsence(db, {
          membreId, absenceId: args.absence_id ?? null, stamp, aujourdhui
        });
        const base = contexteDesTours(db, aujourdhui);
        const rangement = base
          ? remettreLesToursEnOrdre(db, {
            regles: base.regles, membres: base.membres, absences: lireAbsences(db), semaines: base.semaines, maintenant: stamp
          })
          : null;

        // Absence annulée ou raccourcie après la préparation de 9 h 45 : les messages du jour sont refaits.
        if (rangement && (rangement.reattribues || rangement.rendus)) {
          rafraichirMessagesDesTours(db, { now: maintenant, today: aujourdhui, obligationsFile: context.obligationsFile });
        }

        const du = jourEnLettres(absence.debut, aujourdhui);
        const au = jourEnLettres(absence.fin, aujourdhui);
        const retours =
          'Les tours qui avaient changé de main te reviennent tant qu\'ils ne sont pas faits, ' +
          'sauf ceux dont le rappel est déjà parti à la personne qui les a repris.';

        return {
          cancelled: true,
          absence_id: absence.id,
          ...(raccourcie ? { shortened: true } : {}),
          message: raccourcie
            ? `C'est noté, ton absence du ${du} au ${au} est raccourcie, elle s'arrête le ` +
              `${jourEnLettres(nouvelleFin, aujourdhui)} inclus et tu es de retour aujourd'hui. ` +
              `Les jours déjà passés restent comptés comme des jours d'absence. ${retours}`
            : `C'est annulé, je ne compte plus ton absence du ${du} au ${au}. ${retours}`
        };
      } catch (erreur) {
        if (erreur instanceof RefusAbsence) return { cancelled: false, refusal: erreur.code, message: refus(erreur, null).message };

        throw erreur;
      }
    });
  }

  return { error: 'Outil non autorisé.' };
}
