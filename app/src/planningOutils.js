// Outils du planning appris (E11 story 11.2) : declare_usual_unavailability, list_my_usual_unavailability,
// cancel_usual_unavailability et, fonction « planning_questions » allumée, answer_planning_question.
//
// Déclarés seulement si le planning appris s'applique (features.planning, posé par obligationFeatures) ; revérifiés à
// chaque exécution. Tous privés ; chacun ne lit et n'écrit que ses propres jours. L'identité vient du code
// (context.memberName), jamais du modèle. Les écritures passent par executeWrite (un message rejoué n'écrit qu'une
// fois). Une habitude retirée reste en base (annulee_le). Après une écriture, les tours à venir sont remis en ordre
// comme pour une absence : en groupe, seul le nouveau titulaire apparaît.
//
// Les textes rendus sont fixes : dates en toutes lettres, aucun deux-points.

import { createHash } from 'node:crypto';

import { absencesPourCalcul, planningApprisActif, planningQuestionsActives } from './absencesFonction.js';
import { rafraichirMessagesDesTours } from './absencesMessages.js';
import { jourEnLettres } from './absencesOutils.js';
import {
  JOURS_DE_LA_SEMAINE, jourDit, noterReponse, questionEnAttente, rangDuJour
} from './planningQuestions.js';
import { remettreLesToursEnOrdre } from './tours/absences.js';
import { lireHabitudes, lireMembres } from './tours/donnees.js';
import { dernierInstantane } from './tours/instantane.js';
import { ajouterJours, cyclesJusqua, estJour } from './tours/jours.js';
import { FOYER } from './tours/lecture.js';

export const PLANNING_TOOL_NAMES = Object.freeze([
  'declare_usual_unavailability', 'list_my_usual_unavailability', 'cancel_usual_unavailability', 'answer_planning_question'
]);

export const TEXTES_PLANNING = Object.freeze({
  indisponible: 'Je ne peux pas encore noter les jours habituels.',
  prive: 'On en parle en privé, écris-moi directement.',
  semaineEntiere: 'Je ne peux pas te retirer des tours tous les jours de la semaine. Pour une période, déclare une absence ' +
    'avec ses dates.',
  dettes: 'Quand quelqu\'un fait les volets à ta place ces jours-là, tu reprends un de ses tours plus tard. Le grand ' +
    'ménage ne change pas.',
  aucun: 'Je n\'ai aucun jour habituel noté pour toi.',
  aucuneQuestion: 'Je n\'ai aucune question en attente pour toi.',
  non: 'D\'accord, je ne change rien et je ne te le redemanderai pas.',
  quelsJours: 'D\'accord, dis-moi quels jours.',
  generaleNon: 'D\'accord, c\'est noté.'
});

const enJours = { type: 'ARRAY', items: { type: 'STRING', enum: [...JOURS_DE_LA_SEMAINE] } };

// Déclarations envoyées au modèle (aucun nom de personne ni deux-points dans les descriptions).
export function planningToolDeclarations(questions = false) {
  const declarations = [
    {
      name: 'declare_usual_unavailability',
      description:
        'À appeler quand l’auteur authentifié dit qu’il n’est jamais là, ou ne peut pas, un ou plusieurs jours de la semaine ' +
        'de façon habituelle (par exemple je ne suis jamais là le mardi). Pour des dates précises, utilise declare_absence. ' +
        'Renseigne days avec les jours. Renseigne until (AAAA-MM-JJ) seulement si la personne dit jusqu’à quand. ' +
        'Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          days: enJours,
          until: { type: 'STRING', description: 'Dernier jour où cela vaut, AAAA-MM-JJ, si la personne le dit.' }
        },
        required: ['days']
      }
    },
    {
      name: 'list_my_usual_unavailability',
      description:
        'À appeler quand l’auteur authentifié demande ce que tu as noté de ses jours habituels. Ne montre que les siens. ' +
        'Reprends le message de l’outil tel quel.',
      parameters: { type: 'OBJECT', properties: {} }
    },
    {
      name: 'cancel_usual_unavailability',
      description:
        'À appeler quand l’auteur authentifié dit qu’un jour habituel noté ne vaut plus (par exemple je suis de nouveau là ' +
        'le mardi). Renseigne days avec ces jours. Reprends le message de l’outil tel quel.',
      parameters: { type: 'OBJECT', properties: { days: enJours }, required: ['days'] }
    }
  ];

  if (questions) {
    declarations.push({
      name: 'answer_planning_question',
      description:
        'À appeler quand l’auteur authentifié répond oui ou non à ta question sur ses jours habituels. Si la réponse nomme ' +
        'des jours, utilise plutôt declare_usual_unavailability. Reprends le message de l’outil tel quel.',
      parameters: { type: 'OBJECT', properties: { answer: { type: 'STRING', enum: ['oui', 'non'] } }, required: ['answer'] }
    });
  }

  return declarations;
}

// Pour obligationFeatures : { questions } si le planning appris s'applique, sinon null (la clé n'existe pas).
export function planningFeatures(db) {
  return planningApprisActif(db) ? { questions: planningQuestionsActives(db) } : null;
}

function membreDe(db, nom) {
  if (!nom) return null;

  const ligne = db.prepare('SELECT id, name FROM members WHERE name = ? COLLATE NOCASE AND active = 1').get(nom);

  return ligne ? { id: Number(ligne.id), nom: ligne.name } : null;
}

// Les jours habituels en vigueur d'un membre : [{ id, jourSemaine, jusqua }].
function enVigueur(db, membre, jour) {
  return lireHabitudes(db).filter((habitude) => habitude.membre === membre && (!habitude.jusqua || habitude.jusqua >= jour));
}

function enumerer(textes) {
  return textes.length < 2 ? textes.join('') : `${textes.slice(0, -1).join(', ')} et ${textes.at(-1)}`;
}

const lesJours = (rangs) => enumerer(rangs.map((rang) => `le ${jourDit(rang)}`));

const jusquAu = (jusqua, aujourdhui) => (jusqua ? ` jusqu'au ${jourEnLettres(jusqua, aujourdhui)} inclus` : '');

function phrasesNotees(habitudes, aujourdhui) {
  const groupes = new Map();

  for (const habitude of [...habitudes].sort((a, b) => a.jourSemaine - b.jourSemaine)) {
    groupes.set(habitude.jusqua ?? '', [...(groupes.get(habitude.jusqua ?? '') ?? []), habitude.jourSemaine]);
  }

  return enumerer([...groupes].map(([jusqua, rangs]) => `${lesJours(rangs)}${jusquAu(jusqua, aujourdhui)}`));
}

// Remise en ordre immédiate des tours à venir de la rotation, puis messages du jour refaits si un tour a changé de main.
// L'aspirateur est recalculé par l'entretien, dans les cinq minutes.
function remettre(db, { context, maintenant, stamp, aujourdhui }) {
  const regles = dernierInstantane(db)?.regles;

  if (!regles?.tours_quotidien) return null;

  const { membres } = lireMembres(db);
  const semaines = [...new Set([
    ...db.prepare('SELECT dimanche FROM tr_cycles WHERE foyer_id = ?').all(FOYER).map((ligne) => ligne.dimanche),
    ...cyclesJusqua(regles, ajouterJours(aujourdhui, 120)).map((cycle) => cycle.dimanche)
  ])].sort().map((dimanche) => ({ dimanche }));
  const rangement = remettreLesToursEnOrdre(db, {
    regles, membres, absences: absencesPourCalcul(db), semaines, maintenant: stamp
  });

  if (rangement.reattribues || rangement.rendus) {
    rafraichirMessagesDesTours(db, { now: maintenant, today: aujourdhui, obligationsFile: context.obligationsFile });
  }

  return rangement;
}

// Les tours d'un de ces jours dont le rappel est déjà parti restent à la personne.
function phrasesDesRestes(rangement, membre, rangs, aujourdhui) {
  return (rangement?.restes ?? [])
    .filter((reste) => reste.membre === membre && rangs.includes(rangDuJour(reste.jour)))
    .map((reste) => `Ton tour du ${jourEnLettres(reste.jour, aujourdhui)} reste à toi, le rappel est déjà parti.`);
}

// Note les jours habituels d'un membre (dans la transaction de l'appelant). Retourne { message } ou { refus }.
function noter(db, { membre, rangs, jusqua, source, cle, aides, context }) {
  const maintenant = aides.toolNow(context);
  const stamp = aides.parisTimestamp(maintenant);
  const aujourdhui = aides.parisDay(maintenant);
  const avant = enVigueur(db, membre.nom, aujourdhui);
  const jours = new Set([...avant.map((habitude) => habitude.jourSemaine), ...rangs]);

  if (jours.size >= JOURS_DE_LA_SEMAINE.length) return { refus: 'semaine_entiere' };

  let nouveaux = 0;

  for (const rang of rangs) {
    const memes = avant.filter((habitude) => habitude.jourSemaine === rang);

    if (memes.length === 1 && (memes[0].jusqua ?? null) === jusqua) continue;

    for (const ancienne of memes) {
      db.prepare('UPDATE fo_habitudes SET annulee_le = ? WHERE id = ? AND annulee_le IS NULL').run(stamp, ancienne.id);
    }

    nouveaux += Number(db.prepare(`
      INSERT OR IGNORE INTO fo_habitudes (foyer_id, cle, member_id, jour_semaine, depuis, jusqua, source, cree_le)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(FOYER, `${cle}:${rang}`, membre.id, rang, aujourdhui, jusqua, source, stamp).changes);
  }

  // Une question sur l'un de ces jours, ou la question générale, a sa réponse.
  const question = questionEnAttente(db, { membreId: membre.id, jour: aujourdhui });

  if (question && (question.rang === null || rangs.includes(question.rang))) {
    noterReponse(db, { id: question.id, reponse: 'oui', jour: aujourdhui });
  }

  const rangement = nouveaux ? remettre(db, { context, maintenant, stamp, aujourdhui }) : null;
  const debut = nouveaux ? 'C\'est noté' : 'C\'était déjà noté';

  return {
    message: [
      `${debut}, je ne te donne plus de tour du quotidien ${lesJours(rangs)}${jusquAu(jusqua, aujourdhui)}.`,
      TEXTES_PLANNING.dettes,
      ...phrasesDesRestes(rangement, membre.nom, rangs, aujourdhui)
    ].join(' ')
  };
}

function rangsDe(days) {
  if (!Array.isArray(days) || !days.length || !days.every((jour) => JOURS_DE_LA_SEMAINE.includes(jour))) return null;

  return [...new Set(days.map((jour) => JOURS_DE_LA_SEMAINE.indexOf(jour) + 1))].sort((a, b) => a - b);
}

function cles(args, permises) {
  return args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).every((cle) => permises.includes(cle));
}

const empreinte = (texte) => createHash('sha256').update(texte).digest('hex').slice(0, 16);

// aides : { executeWrite, toolNow, parisTimestamp, parisDay } (fonctions de householdTools, passées pour éviter un
// import circulaire).
export function planningTool(db, name, args, context, aides) {
  if (!planningApprisActif(db) || (name === 'answer_planning_question' && !planningQuestionsActives(db))) {
    return { error: TEXTES_PLANNING.indisponible };
  }

  const membre = context?.isGroup === true ? null : membreDe(db, context?.memberName);

  if (!membre) return { saved: false, refusal: 'not_member', error: 'Outil réservé aux membres du foyer identifiés, en privé.' };

  const aujourdhui = aides.parisDay(aides.toolNow(context));
  const cle = `planning:${empreinte(`${context.messageKey}:${JSON.stringify(args)}`)}`;

  if (name === 'list_my_usual_unavailability') {
    if (!cles(args ?? {}, [])) return { error: 'Paramètres invalides.' };

    const habitudes = enVigueur(db, membre.nom, aujourdhui);
    const question = questionEnAttente(db, { membreId: membre.id, jour: aujourdhui });
    const phrases = [habitudes.length
      ? `Tu m'as dit ne pas être là ${phrasesNotees(habitudes, aujourdhui)}.`
      : TEXTES_PLANNING.aucun];

    if (question) {
      phrases.push(question.rang === null
        ? 'J\'attends ta réponse sur les jours où tu n\'es jamais là.'
        : `J'attends ta réponse sur les tours du ${jourDit(question.rang)}.`);
    }

    return { message: phrases.join(' ') };
  }

  if (name === 'declare_usual_unavailability') {
    const rangs = rangsDe(args?.days);

    if (!cles(args, ['days', 'until']) || !rangs || (args.until !== undefined && (typeof args.until !== 'string' || !estJour(args.until)))) {
      return { error: 'Paramètres invalides.' };
    }

    if (args.until !== undefined && args.until < aujourdhui) return { error: 'La date de fin est déjà passée.' };

    return aides.executeWrite(db, name, args, context, () => {
      const fait = noter(db, { membre, rangs, jusqua: args.until ?? null, source: 'membre', cle, aides, context });

      return fait.refus
        ? { saved: false, refusal: fait.refus, message: TEXTES_PLANNING.semaineEntiere }
        : { saved: true, message: fait.message };
    });
  }

  if (name === 'cancel_usual_unavailability') {
    const rangs = rangsDe(args?.days);

    if (!cles(args, ['days']) || !rangs) return { error: 'Paramètres invalides.' };

    return aides.executeWrite(db, name, args, context, () => {
      const maintenant = aides.toolNow(context);
      const stamp = aides.parisTimestamp(maintenant);
      const visees = enVigueur(db, membre.nom, aujourdhui).filter((habitude) => rangs.includes(habitude.jourSemaine));

      if (!visees.length) return { cancelled: false, message: `Je n'avais rien de noté pour ${lesJours(rangs)}.` };

      for (const habitude of visees) {
        db.prepare('UPDATE fo_habitudes SET annulee_le = ? WHERE id = ? AND annulee_le IS NULL').run(stamp, habitude.id);
      }

      remettre(db, { context, maintenant, stamp, aujourdhui });

      return {
        cancelled: true,
        message: `C'est annulé, tu peux de nouveau avoir des tours ${lesJours(visees.map((h) => h.jourSemaine).sort((a, b) => a - b))}. ` +
          'Les tours qui avaient changé de main te reviennent tant qu\'ils ne sont pas faits, sauf ceux dont le rappel ' +
          'est déjà parti à la personne qui les a repris.'
      };
    });
  }

  if (name === 'answer_planning_question') {
    if (!cles(args, ['answer']) || !['oui', 'non'].includes(args.answer)) return { error: 'Paramètres invalides.' };

    return aides.executeWrite(db, name, args, context, () => {
      const question = questionEnAttente(db, { membreId: membre.id, jour: aujourdhui });

      if (!question) return { saved: false, refusal: 'aucune_question', message: TEXTES_PLANNING.aucuneQuestion };

      if (args.answer === 'non' || question.rang === null) {
        noterReponse(db, { id: question.id, reponse: args.answer, jour: aujourdhui });

        const message = question.rang === null
          ? (args.answer === 'oui' ? TEXTES_PLANNING.quelsJours : TEXTES_PLANNING.generaleNon)
          : TEXTES_PLANNING.non;

        return { saved: true, message };
      }

      const fait = noter(db, {
        membre, rangs: [question.rang], jusqua: null, source: 'propose', cle, aides, context
      });

      return fait.refus
        ? { saved: false, refusal: fait.refus, message: TEXTES_PLANNING.semaineEntiere }
        : { saved: true, message: fait.message };
    });
  }

  return { error: 'Outil non autorisé.' };
}

// Pour get_household_turns et l'état du foyer, en privé : { jours_sans_tour, question_en_attente? } de la personne, ou null.
export function planningPourLaPersonne(db, context) {
  try {
    if (!planningApprisActif(db) || context?.isGroup === true) return null;

    const membre = membreDe(db, context?.memberName);

    if (!membre) return null;

    const aujourdhui = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(context.now ?? new Date());
    const habitudes = enVigueur(db, membre.nom, aujourdhui);
    const question = planningQuestionsActives(db) ? questionEnAttente(db, { membreId: membre.id, jour: aujourdhui }) : null;

    if (!habitudes.length && !question) return null;

    return {
      jours_sans_tour: phrasesNotees(habitudes, aujourdhui) || null,
      ...(question ? { question_en_attente: question.rang === null ? 'jours habituels' : `plus de tour le ${jourDit(question.rang)}` } : {})
    };
  } catch {
    return null;
  }
}

// Page d'état de l'administratrice : combien de personnes ont un planning noté, jamais lequel.
export function planningLignes(db, jour) {
  if (!planningApprisActif(db)) return [];

  const connus = new Set(lireHabitudes(db).filter((h) => !h.jusqua || h.jusqua >= jour).map((h) => h.membre)).size;

  return [connus ? `Plannings connus, ${connus}.` : 'Plannings connus, aucun.'];
}
