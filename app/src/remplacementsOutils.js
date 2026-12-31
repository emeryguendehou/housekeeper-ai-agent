// Outils de la recherche d'un remplaçant (E04 tranches T3 et T4) : ask_replacement, answer_replacement_request,
// cancel_replacement_request.
//
// Déclarés seulement si la bascule des tours est active ET la fonction « remplacants » allumée ET les règles du
// remplacement lisibles (features.remplacants, posé par obligationFeatures) ; revérifiés à chaque exécution.
// ask_replacement et cancel_replacement_request sont privés. answer_replacement_request se répond aussi dans le groupe
// (liste blanche de groupGate.js), et il faut être destinataire de la demande. L'identité vient du code
// (context.memberName), jamais du modèle. Les écritures passent par executeWrite (transaction, une ligne
// hk_tool_actions par message et par appel, donc un message rejoué n'écrit qu'une fois).
//
// Les textes rendus sont fixes (remplacementsTextes.js) : dates en toutes lettres, aucun deux-points.

import { createHash } from 'node:crypto';

import { absencesActives } from './absencesFonction.js';
import {
  RefusRemplacement, annulerDemande, contexteDe, demandesDuMembre, ouvrirDemande, parametresDesRegles,
  remplacantsActifs, repondre
} from './remplacements.js';
import { TEXTES_OUTIL, texteAutreDateLancee, texteDemandeLancee } from './remplacementsTextes.js';
import { GRAND_MENAGE, estTacheGrandMenage } from './remplacementsTextes.js';
import { remplacantsAutreDate, remplacantsGrandMenageActifs } from './remplacementsActifs.js';
import { dernierInstantane } from './tours/instantane.js';
import { estJour } from './tours/jours.js';
import { tachesDuCycle } from './tours/grandMenage.js';

export const REMPLACEMENT_TOOL_NAMES = Object.freeze([
  'ask_replacement', 'answer_replacement_request', 'cancel_replacement_request'
]);

// Déclarations envoyées au modèle (descriptions sans nom de personne ni deux-points). taches : codes permis par les règles ;
// grandMenage : codes du grand ménage, seulement si la fonction « remplacants_grand_menage » est allumée (sinon null et les
// déclarations restent celles d'avant).
export function remplacementToolDeclarations(taches = [], grandMenage = null, autreDate = false) {
  const avecGrandMenage = Array.isArray(grandMenage) && grandMenage.length > 0;

  return [
    {
      name: 'ask_replacement',
      description:
        'À appeler quand l’auteur authentifié dit qu’il ne peut pas faire son propre tour du quotidien ' +
        '(par exemple je ne peux pas passer l’aspirateur, je ne peux pas faire les volets, je ne peux pas faire les textiles). ' +
        'L’application demande en privé aux autres membres présents s’ils peuvent le faire à sa place, puis au groupe si ' +
        'personne ne dit oui, et prévient chacun du résultat. L’auteur est fixé par l’application, jamais par toi. ' +
        'Renseigne task avec la tâche concernée. Renseigne day (AAAA-MM-JJ) seulement si la personne parle d’un autre jour que ' +
        'le prochain tour qui lui revient. Renseigne until (AAAA-MM-JJ) seulement si elle dit jusqu’à quand elle est indisponible. ' +
        (avecGrandMenage
          ? 'Pour une tâche du grand ménage (la salle de bain, la cuisine, le salon et les espaces communs, les toilettes, ' +
            'l’aspirateur ou la serpillière du grand ménage), renseigne task avec son code et day avec le samedi du grand ménage si ' +
            'la personne en précise un. Les codes du grand ménage sont bathroom (salle de bain), kitchen (cuisine), ' +
            'common (salon et espaces communs), toilets (toilettes), vacuum_deep (aspirateur du grand ménage) et ' +
            'mop (serpillière). Le code aspirateur désigne seulement le passage d’entretien, jamais l’aspirateur du grand ménage. '
          : 'Ne l’appelle pas pour une tâche du grand ménage. ') +
        'Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          task: { type: 'STRING', enum: avecGrandMenage ? [...taches, ...grandMenage] : taches },
          day: { type: 'STRING', description: 'Jour AAAA-MM-JJ du tour, si ce n’est pas le prochain.' },
          until: { type: 'STRING', description: 'Dernier jour d’indisponibilité AAAA-MM-JJ, si la personne le dit.' }
        },
        required: ['task']
      }
    },
    {
      name: 'answer_replacement_request',
      description:
        'À appeler quand l’auteur authentifié répond oui ou non à la demande d’un autre membre qui cherche quelqu’un pour ' +
        'faire son tour à sa place (par exemple oui je peux le faire, non je ne peux pas). La demande arrive en privé ou ' +
        'dans le groupe. L’auteur est fixé par l’application, jamais par toi. Renseigne request_id seulement si l’outil ' +
        'précédent a dit qu’il y a plusieurs demandes. Appelle l’outil une fois par réponse. ' +
        (autreDate
          ? 'Quand la demande est de le faire à une autre date et que la personne dit oui, renseigne day avec la date ' +
            'qu’elle donne (AAAA-MM-JJ) ; si elle n’en donne pas, appelle l’outil sans day. '
          : '') +
        'Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          answer: { type: 'STRING', enum: ['oui', 'non'] },
          request_id: { type: 'INTEGER', description: 'Numéro de la demande, seulement si plusieurs sont ouvertes.' },
          ...(autreDate
            ? { day: { type: 'STRING', description: 'Date AAAA-MM-JJ donnée avec le oui à une autre date.' } }
            : {})
        },
        required: ['answer']
      }
    },
    {
      name: 'cancel_replacement_request',
      description:
        'À appeler quand l’auteur authentifié dit qu’il n’a plus besoin de remplaçant (par exemple finalement je peux le ' +
        'faire, laisse tomber). Arrête la recherche qu’il a lancée et prévient ceux qui avaient été sollicités. ' +
        'L’auteur est fixé par l’application, jamais par toi. Reprends le message de l’outil tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          request_id: { type: 'INTEGER', description: 'Numéro de la recherche, seulement si l’outil le demande.' }
        }
      }
    }
  ];
}

function cles(args, permises) {
  return args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).every((cle) => permises.includes(cle));
}

const empreinte = (args) => createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16);

function membreDe(db, context) {
  if (!context?.memberName) return null;

  const ligne = db.prepare('SELECT id FROM members WHERE name = ? COLLATE NOCASE AND active = 1').get(context.memberName);

  return ligne ? Number(ligne.id) : null;
}

function refus(erreur) {
  return {
    saved: false,
    refusal: erreur.code,
    message: erreur.message,
    ...(erreur.demandes ? { demandes: erreur.demandes } : {})
  };
}

// aides : { executeWrite, toolNow, parisTimestamp, parisDay } (fonctions de householdTools, passées pour éviter un
// import circulaire).
export function remplacementTool(db, name, args, context, aides) {
  if (!remplacantsActifs(db)) return { error: TEXTES_OUTIL.indisponible };

  if (!context?.memberName) {
    return { saved: false, refusal: 'not_member', error: 'Outil réservé aux membres du foyer identifiés.' };
  }

  if (name !== 'answer_replacement_request' && context.isGroup === true) {
    return { saved: false, refusal: 'not_member', error: 'Outil réservé aux membres du foyer identifiés, en privé.' };
  }

  const membreId = membreDe(db, context);

  if (membreId === null) return { saved: false, refusal: 'not_member', error: 'Membre du foyer introuvable.' };

  const maintenant = aides.toolNow(context);
  const stamp = aides.parisTimestamp(maintenant);
  const regles = dernierInstantane(db)?.regles;
  const ctx = regles ? contexteDe(db, { regles, stamp, obligationsFile: context.obligationsFile }) : null;

  if (!ctx) return { error: TEXTES_OUTIL.indisponible };

  if (name === 'ask_replacement') {
    if (
      !cles(args, ['task', 'day', 'until'])
      || typeof args.task !== 'string'
      || (args.day !== undefined && (typeof args.day !== 'string' || !estJour(args.day)))
      || (args.until !== undefined && (typeof args.until !== 'string' || !estJour(args.until)))
    ) {
      return { error: 'Paramètres invalides.' };
    }

    // Une tâche du grand ménage n'est permise que si sa fonction est allumée (revérifié ici, à chaque appel).
    if (!ctx.parametres.taches.includes(args.task) && !(estTacheGrandMenage(args.task) && ctx.grandMenage)) {
      return { error: 'Paramètres invalides.' };
    }

    return aides.executeWrite(db, name, args, context, () => {
      try {
        // « Jusqu'à quand » (args.until) sert seulement à suggérer une absence : la date n'est pas gardée en base. La clé de la
        // demande n'est qu'une empreinte du message et de ses arguments, jamais l'identifiant de la conversation.
        const ouvrir = (tache) => ouvrirDemande(db, ctx, {
          demandeurId: membreId, tache, jour: args.day ?? null,
          cle: `rp:${empreinte(`${context.messageKey}:${JSON.stringify(args)}`)}`
        });
        let tache = args.task;
        let demande;

        try {
          demande = ouvrir(tache);
        } catch (erreur) {
          // Le modèle dit « aspirateur » aussi pour celui du grand ménage. Sans passage d'entretien à elle (le refus
          // n'a rien écrit), la personne qui tient cet aspirateur parle de lui.
          if (!(erreur instanceof RefusRemplacement && erreur.code === 'pas_ton_tour' && tache === 'aspirateur' &&
            ctx.grandMenage)) throw erreur;

          tache = 'vacuum_deep';
          demande = ouvrir(tache);
        }

        if (demande.tropTard) return { saved: false, refusal: 'trop_tard', request_id: demande.id, message: TEXTES_OUTIL.tropTard };

        const suite = args.until !== undefined && absencesActives(db) ? ` ${TEXTES_OUTIL.suggererAbsence}` : '';

        return {
          saved: true,
          ...(demande.doublon ? { deja_enregistre: true } : {}),
          request_id: demande.id,
          message: `${demande.autreDate
            ? texteAutreDateLancee({ noms: demande.noms })
            : texteDemandeLancee({ noms: demande.noms, tache })}${suite}`
        };
      } catch (erreur) {
        if (erreur instanceof RefusRemplacement) return refus(erreur);

        throw erreur;
      }
    });
  }

  if (name === 'answer_replacement_request') {
    if (
      !cles(args, ctx.autreDate ? ['answer', 'request_id', 'day'] : ['answer', 'request_id'])
      || !['oui', 'non'].includes(args.answer)
      || (args.day !== undefined && (typeof args.day !== 'string' || !estJour(args.day)))
      || (args.request_id !== undefined && !Number.isInteger(args.request_id))
    ) {
      return { error: 'Paramètres invalides.' };
    }

    return aides.executeWrite(db, name, args, context, () => {
      try {
        const reponse = repondre(db, ctx, {
          membreId, reponse: args.answer, demandeId: args.request_id ?? null, jour: args.day ?? null,
          canal: context.isGroup === true ? 'group' : 'private',
          cle: `rr:${empreinte(`${context.messageKey}:${JSON.stringify(args)}`)}`
        });

        return {
          saved: true,
          ...(reponse.doublon ? { deja_enregistre: true } : {}),
          request_id: reponse.demandeId,
          message: args.answer === 'oui' ? TEXTES_OUTIL.reponseOui : TEXTES_OUTIL.reponseNon
        };
      } catch (erreur) {
        if (erreur instanceof RefusRemplacement) return refus(erreur);

        throw erreur;
      }
    });
  }

  if (name === 'cancel_replacement_request') {
    if (!cles(args, ['request_id']) || (args.request_id !== undefined && !Number.isInteger(args.request_id))) {
      return { error: 'Paramètres invalides.' };
    }

    return aides.executeWrite(db, name, args, context, () => {
      try {
        const fait = annulerDemande(db, ctx, { demandeurId: membreId, demandeId: args.request_id ?? null });

        return { cancelled: true, request_id: fait.demandeId, message: TEXTES_OUTIL.annulee };
      } catch (erreur) {
        if (erreur instanceof RefusRemplacement) {
          return {
            cancelled: false, refusal: erreur.code, message: erreur.message, ...(erreur.demandes ? { demandes: erreur.demandes } : {})
          };
        }

        throw erreur;
      }
    });
  }

  return { error: 'Outil non autorisé.' };
}

// Pour obligationFeatures : { taches } si la recherche s'applique, sinon null (la clé n'existe pas et l'objet des
// fonctions reste celui d'avant). { taches, grandMenage } avec les codes du grand ménage quand sa fonction est allumée :
// la clé grandMenage n'existe pas sinon.
export function remplacantsFeatures(db, jour) {
  try {
    if (!remplacantsActifs(db, jour)) return null;

    const regles = dernierInstantane(db)?.regles;
    const parametres = parametresDesRegles(regles, jour);

    if (!parametres) return null;

    // La clé autreDate n'existe que si la fonction « remplacants_autre_date » est allumée.
    const autre = remplacantsAutreDate(db) ? { autreDate: true } : {};

    if (!remplacantsGrandMenageActifs(db, jour)) return { taches: [...parametres.taches], ...autre };

    const codes = tachesDuCycle(regles, jour);

    return {
      taches: [...parametres.taches],
      grandMenage: [...codes.grosses, ...codes.petites].filter((code) => code in GRAND_MENAGE),
      ...autre
    };
  } catch {
    return null;
  }
}

// Pour get_household_turns : les recherches ouvertes qui concernent la personne. Fonction éteinte : null.
export function remplacementsPourLaPersonne(db, context) {
  try {
    if (!remplacantsActifs(db) || !context?.memberName) return null;

    const membreId = membreDe(db, context);
    const demandes = membreId === null ? [] : demandesDuMembre(db, membreId);

    return demandes.length ? demandes : null;
  } catch {
    return null;
  }
}
