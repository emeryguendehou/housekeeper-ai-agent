
import { tachesParTaille } from './reglesFoyer.js';
import { basculeActive } from './tours/lecture.js';
import { signalerPasMonTour } from './tours/signalement.js';
import { createHash } from 'node:crypto';

import { localDueDay, parisDay } from './productionOutboxSender.js';
import {
  OPEN_STATUSES,
  OUTCOME_CLOSED,
  OUTCOME_OVERDUE,
  annotateDeclarable,
  cleaningOutcome,
  declarableCycles
} from './cleaningOutcomes.js';
import {
  CLEANING_CODES,
  CYCLE_CHOICES,
  attestDone,
  comptesJustes,
  declareDone,
  effectiveDeadline,
  firstCycleOfMonth,
  holidayLabel,
  holidayNote,
  listCycles,
  monthlyAnnounce,
  monthlySections,
  monthlySentence,
  parisTimestamp,
  reopenTask
} from './completionFlow.js';
import { noteDoneAnnounce } from './doneAnnounce.js';
import {
  SUBJECT_LABELS, latestDeclaration, mentionsSubject, namedCancellation
} from './declarationState.js';
import {
  anyWriteFeature,
  cancelObligationDeclaration,
  cleaningCancelOn,
  declareTurnDone,
  obligationToolOn,
  signalTurnNeeded,
  writeFeatures
} from './obligationFlow.js';

import {
  calendarHolder,
  enabledTurnObligations,
  handbookSwitchOn,
  isGrandMenageWeek,
  loadObligationConfig,
  loadOverrides,
  loadSwitches,
  retardCounts,
  statesNow
} from './obligations.js';
import { fonctionEteinte } from './fonctions.js';
import { gardeDesambiguation } from './desambiguation.js';
import { UPCOMING_TOOL, prochainsRappelsAllumes, prochainsRappelsTool, upcomingToolDeclaration } from './prochainsRappels.js';
import { absencesActives } from './absencesFonction.js';
import { ABSENCE_TOOL_NAMES, absenceTool, absenceToolDeclarations, dureeMaxDesRegles } from './absencesOutils.js';
import { DEMANDE_TOOL_NAMES, demandeTool, demandeToolDeclarations, demandesAllumees } from './noyau/demandes.js';
import {
  REMPLACEMENT_TOOL_NAMES, remplacantsFeatures, remplacementTool, remplacementToolDeclarations,
  remplacementsPourLaPersonne
} from './remplacementsOutils.js';
import {
  PLANNING_TOOL_NAMES, planningFeatures, planningPourLaPersonne, planningTool, planningToolDeclarations
} from './planningOutils.js';
import {
  loadHandbook,
  topicList,
  topicResult
} from './handbook.js';
import {
  GROUP_TOOL_NAMES,
  GROUP_WRITE_TOOL_NAMES
} from './groupGate.js';
import {
  SEARCH_PERIODS,
  memoryFeatures,
  searchHistory
} from './conversationMemory.js';
import {
  AGREEMENT_TOOL_NAMES,
  CLAIM_TOOL_NAMES,
  agreementFeatures,
  agreementToolDeclarations,
  answerExchange,
  cancelExchange,
  contestAttestation,
  declareDoneForOther,
  listMyExchanges,
  proposeExchange,
  readAgreementsConfig,
  validateClaimArgs,
  validateProposeArgs
} from './agreements.js';
import {
  DECISION_TOOL_NAMES,
  answerProposal,
  decisionFeatures,
  decisionToolDeclarations,
  listDecisions,
  readDecisionsConfig,
  recordDecision,
  revokeDecision,
  turnDecisions,
  validateRecordArgs
} from './decisions.js';
import { REPORT_TOOL, systemReportTool } from './systemReport.js';
import { DECLARATION_REGLES, OUTIL_REGLES, outilRegles, reglesDisponibles } from './reglesOutils.js';
import { REFUS_ANNULATION, demandeAnnulation, questionOuverte } from './verification.js';

// ============================================================
// OUTILS MÉTIER HOUSEKEEPER — V1
// ============================================================

const WEEKDAYS = [
  'dimanche', 'lundi', 'mardi', 'mercredi',
  'jeudi', 'vendredi', 'samedi'
];

const MONTHS = [
  'janvier', 'février', 'mars', 'avril',
  'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre',
  'décembre'
];

// Libellés du grand ménage : identiques à engine/notification_texts.py
// (vérifiés par tests/fixtures/cleaning_labels.json).
export const CLEANING_LABELS = Object.freeze({
  bathroom: 'Salle de bain',
  kitchen: 'Cuisine',
  common: 'Salon et espaces communs',
  toilets: 'Toilettes',
  vacuum_deep: 'Aspirateur dans toute la maison',
  mop: "Serpillière dans tout l'appartement, salle de bain et toilettes comprises"
});

// Décision du 13/12 : pendant le grand ménage, les textiles font partie de la
// tâche salle de bain. Copie de engine/cleaning_rules.py (TEXTILES_SINCE) et
// de engine/notification_texts.py (TEXTILES_LABELS).
export const TEXTILES_TASK = 'bathroom';
export const TEXTILES_SINCE = '2026-12-13';
export const TEXTILES_TASK_LABEL = 'Salle de bain et textiles';

// Libellé d'une tâche pour le cycle d'échéance due (AAAA-MM-JJ).
export function cleaningLabel(code, due = null) {
  if (code === TEXTILES_TASK && due !== null && due >= TEXTILES_SINCE) {
    return TEXTILES_TASK_LABEL;
  }

  return CLEANING_LABELS[code] || null;
}

export const HEAVY_TASKS = Object.freeze(['bathroom', 'kitchen', 'common']);
export const LIGHT_TASKS = Object.freeze(['toilets', 'vacuum_deep', 'mop']);

// Grosses et petites tâches : celles des règles du foyer (fonction regles_source_unique), sinon les deux listes
// ci-dessus.
function listesParTaille(db, jour) {
  return tachesParTaille(jour, db) ?? { grosses: HEAVY_TASKS, petites: LIGHT_TASKS };
}

const TASKS = {
  shutters: 'Ouvrir les volets.',
  laundry: 'Laver les textiles communs de la maison.',
  vacuum_regular: "Passer l'aspirateur dans la maison.",
  bins: 'Sortir les poubelles lorsqu’elles sont pleines.',
  dishwasher: 'Vider le lave-vaisselle.'
};

const STATUS = {
  pending: 'À faire',
  in_progress: 'En cours',
  completed: 'Terminée',
  verified: 'Terminée et vérifiée',
  cancelled: 'Annulée'
};

export const TOOL_DECLARATIONS = [
  {
    name: 'get_current_datetime',
    description:
      'Donne la date, le jour de semaine et l’heure actuelle à Paris. Les échéances ménagères restent uniquement à la journée.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'get_cleaning_tasks',
    description:
      'Consulte les tâches du grand ménage, les responsables et les dates limites, sans heures techniques.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'get_task_counts',
    description:
      'Compte les tâches du foyer par statut.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'get_my_reminder_preferences',
    description:
      'Consulte les préférences de rappel enregistrées pour l’auteur authentifié du message.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'set_my_reminder_preference',
    description:
      'Enregistre une préférence de rappel explicitement demandée par l’auteur. Interprète la portée à partir de la conversation. Une préférence enregistrée s’applique aux rappels individuels du grand ménage, jamais à la répartition du dimanche ni au groupe. Le résultat indique si les envois réels l’appliquent déjà.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['mute', 'unmute'],
          description:
            'mute pour suspendre les rappels, unmute pour les réactiver.'
        },
        scope: {
          type: 'STRING',
          enum: [
            'single_date',
            'date_range',
            'weekly',
            'permanent'
          ]
        },
        start_date: {
          type: 'STRING',
          description:
            'Date YYYY-MM-DD pour single_date ou date_range.'
        },
        end_date: {
          type: 'STRING',
          description:
            'Date YYYY-MM-DD de fin pour date_range.'
        },
        weekday: {
          type: 'INTEGER',
          description:
            'Jour récurrent, 0=lundi jusqu’à 6=dimanche.'
        },
        reason: {
          type: 'STRING',
          description:
            'Motif court, si utile, sans donnée sensible inutile.'
        }
      },
      required: ['mode', 'scope']
    }
  },
  {
    name: 'declare_my_cleaning_task_done',
    description:
      'À appeler quand l’auteur authentifié dit qu’il a terminé une de SES tâches du grand ménage. La tâche est close tout de suite, sans aucune question de vérification. Le membre est fixé par l’application, jamais par toi. Une tâche du cycle précédent est acceptée. Appelle l’outil une fois par tâche terminée.',
    parameters: {
      type: 'OBJECT',
      properties: {
        task_code: {
          type: 'STRING',
          enum: [...CLEANING_CODES],
          description:
            'bathroom salle de bain, kitchen cuisine, common salon et espaces communs, toilets toilettes, vacuum_deep aspirateur, mop serpillière.'
        },
        cycle: {
          type: 'STRING',
          enum: [...CYCLE_CHOICES],
          description:
            'Seulement si l’outil a demandé de choisir entre le grand ménage en cours et le précédent.'
        }
      },
      required: ['task_code']
    }
  },
  {
    name: 'attest_cleaning_task_done',
    description:
      'À appeler quand l’auteur authentifié dit avoir vu qu’UN AUTRE membre a terminé sa tâche du grand ménage. L’auteur devient témoin, la tâche du responsable est close sans question. Pour sa propre tâche, utilise declare_my_cleaning_task_done.',
    parameters: {
      type: 'OBJECT',
      properties: {
        task_code: {
          type: 'STRING',
          enum: [...CLEANING_CODES]
        },
        responsible_name: {
          type: 'STRING',
          description: 'Prénom du membre qui a fait la tâche.'
        },
        cycle: {
          type: 'STRING',
          enum: [...CYCLE_CHOICES]
        }
      },
      required: ['task_code', 'responsible_name']
    }
  },
  {
    name: 'cancel_my_reminder_preference',
    description:
      'Annule une préférence existante de l’auteur, identifiée par son ID. Uniquement sur demande explicite.',
    parameters: {
      type: 'OBJECT',
      properties: {
        preference_id: {
          type: 'INTEGER'
        }
      },
      required: ['preference_id']
    }
  }
];

// ============================================================
// OUTILS DES OBLIGATIONS (phase 6, étape E2) — lecture seule
// ============================================================
//
// get_household_turns et get_handbook_text ne sont déclarés à Gemini que si
// l'interrupteur de la fonction est allumé en base (<obligation>.tools,
// handbook.read ; absence de ligne = éteint). Ils sont
// aussi revérifiés à chaque exécution : éteindre l'interrupteur coupe l'outil
// tout de suite, sans reconstruire l'agent.

export const OBLIGATION_TOOL_NAMES = Object.freeze([
  'get_household_turns',
  'get_handbook_text'
]);

// Fonction « contexte_complet », éteinte par défaut : même
// interrupteur que app/src/noyau/fil.js (ancien nom context.full).
function contexteComplet(db) {
  try {
    return loadSwitches(db)['context.full'] === true;
  } catch {
    return false;
  }
}

// Fonctionnalités actives pour ce message : { turns: [{name, label}],
// handbook: [{id, resume}] | null }. Tout est fermé en cas de doute
// (tables absentes, fichier illisible).
export function obligationFeatures(db) {
  const features = { turns: [], handbook: null };

  try {
    const names = enabledTurnObligations(db);

    if (names.length) {
      const config = loadObligationConfig();
      features.turns = names.map((name) => ({ name, label: config.obligations[name].label }));
    }
  } catch {
    features.turns = [];
  }

  try {
    if (handbookSwitchOn(db)) {
      features.handbook = topicList(loadHandbook());
    }
  } catch {
    features.handbook = null;
  }

  // Étape E3 : déclarations, signalements, annulations et ✅. Les clés ne
  // sont présentes que si un interrupteur est allumé, de sorte que l'objet
  // reste {turns: [], handbook: null} quand tout est éteint.
  const write = writeFeatures(db);

  if (fonctionEteinte(db, 'declarations')) write.declare = [];

  // E01 story 1.3 : l'outil « ce n'était pas à moi » n'existe qu'après la bascule, avec les
  // déclarations (même interrupteur). Avant, l'objet des fonctions reste inchangé.
  if (write.declare.length && basculeActive(db)) write.bascule = true;

  // Comptes justes : la clé n'existe que fonction allumée, l'objet reste inchangé sinon.
  if (write.declare.length && comptesJustes(db)) write.comptesJustes = true;

  if (anyWriteFeature(write)) features.write = write;

  // Fonction contexte_complet : planning des volets sur 7 jours.
  if (features.turns.length && contexteComplet(db)) features.contexteComplet = true;

  if (write.reactions) features.reactions = true;

  // E05 story 5.1 : règles visibles. La clé n'existe que si la fonction « regles_visibles » est allumée et qu'un
  // instantané des règles est lisible : sinon l'objet reste inchangé.
  if (reglesDisponibles(db)) features.regles = true;

  // E04 T1 : absences. La clé n'existe que si la bascule est active et la fonction « absences » allumée, de sorte
  // que l'objet reste inchangé sinon.
  if (absencesActives(db)) {
    features.absences = true;
    features.absencesDureeMax = dureeMaxDesRegles(db, parisDay(new Date()));
  }

  // Pause, rappel demandé, message au groupe (fonction demandes). La clé n'existe que fonction allumée.
  if (demandesAllumees(db)) features.demandes = true;

  // E03 B : « mes prochains rappels ». La clé n'existe que si la fonction prochains_rappels est allumée : sinon
  // l'objet reste inchangé.
  if (prochainsRappelsAllumes(db)) features.prochainsRappels = true;

  // E04 T3 : recherche d'un remplaçant. La clé n'existe que si la bascule est active, la fonction « remplacants »
  // allumée et les règles du remplacement lisibles : sinon l'objet reste inchangé.
  const remplacants = remplacantsFeatures(db, parisDay(new Date()));

  if (remplacants) features.remplacants = remplacants;

  // E11 : jours habituels. La clé n'existe que si le planning appris s'applique.
  const planning = planningFeatures(db);

  if (planning) features.planning = planning;

  // F6 : mémoire des décisions. La clé n'existe que si decisions.notes est
  // allumé (et les tables présentes) : tout éteint, l'objet est inchangé.
  const decisions = decisionFeatures(db);

  if (decisions) features.decisions = decisions;

  // F7a, F7b, C3 : échanges entre colocataires. La clé n'existe que si agreements et
  // au moins un sous-interrupteur sont allumés (et les tables présentes) : tout
  // éteint, l'objet est inchangé.
  const agreements = echanges(db);

  if (agreements) features.agreements = agreements;

  return features;
}

export { WRITE_TOOL_NAMES as OBLIGATION_WRITE_TOOL_NAMES } from './obligationFlow.js';

// Outils d'écriture des obligations (étape E3). Descriptions sans deux-points.
function writeToolDeclarations(write) {
  const declarations = [];

  if (write?.declare?.length) {
    declarations.push({
      name: 'declare_turn_done',
      description:
        'À appeler quand l’auteur authentifié dit avoir fait une obligation du foyer, ' +
        'ou avoir vu un autre membre la faire (témoignage, sans prévenir cette personne). ' +
        'Obligations déclarables ' +
        write.declare.map((t) => `${t.name} (${t.label})`).join(', ') + '. ' +
        'L’auteur est fixé par l’application, jamais par toi. ' +
        'Renseigne performed_by_name seulement si c’est une autre personne qui l’a faite. ' +
        'Renseigne day (AAAA-MM-JJ) seulement si ce n’était pas aujourd’hui. ' +
        'Pour les volets, un seul fait compte par jour. ' +
        'Deux déclarations de la même personne à moins de deux heures comptent pour une seule. ' +
        'Appelle l’outil une fois par obligation terminée.' +
        (write.comptesJustes === true
          ? ' Si plusieurs membres l’ont faite, appelle l’outil une fois par membre, auteur du message compris. ' +
            'Écris performed_by_name comme dans le message, sans corriger son orthographe.'
          : ''),
      parameters: {
        type: 'OBJECT',
        properties: {
          obligation: {
            type: 'STRING',
            enum: write.declare.map((t) => t.name)
          },
          performed_by_name: {
            type: 'STRING',
            description: 'Prénom du membre qui l’a faite, si ce n’est pas l’auteur.'
          },
          day: {
            type: 'STRING',
            description: 'Jour AAAA-MM-JJ si ce n’était pas aujourd’hui.'
          },
          // Après la bascule seulement : avant, la déclaration reste octet pour octet celle d'avant.
          ...(write.bascule === true ? {
            partiel: {
              type: 'BOOLEAN',
              description: 'Vrai seulement si la tâche n’a été faite qu’en partie. Une tâche à moitié faite compte comme faite.'
            }
          } : {})
        },
        required: ['obligation']
      }
    });
  }

  if (write?.signal?.length) {
    declarations.push({
      name: 'signal_turn_needed',
      description:
        'À appeler quand une personne signale qu’une tâche est à faire maintenant ' +
        '(poubelle pleine, lave-vaisselle propre à vider). Enregistre le besoin et ' +
        'renvoie la personne dont c’est le tour. Obligations ' +
        write.signal.map((t) => `${t.name} (${t.label})`).join(', ') + '. ' +
        'Ne prévient personne et ne déclare rien comme fait.',
      parameters: {
        type: 'OBJECT',
        properties: {
          obligation: {
            type: 'STRING',
            enum: write.signal.map((t) => t.name)
          }
        },
        required: ['obligation']
      }
    });
  }

  if (write?.bascule === true) {
    declarations.push({
      name: 'report_not_my_turn',
      description:
        'À appeler quand l’auteur authentifié dit qu’un tour qu’on lui a compté ou donné n’était pas ' +
        'le sien (par exemple « ce n’était pas à moi »). L’auteur est fixé par l’application, jamais par toi. ' +
        'Renseigne task_code pour une tâche du grand ménage, ou obligation pour une tâche du quotidien, ' +
        'seulement si la personne en nomme une. Sans les deux, le signalement est noté sans tour. ' +
        'Cet outil ne corrige rien et ne prévient personne. Reprends son message tel quel.',
      parameters: {
        type: 'OBJECT',
        properties: {
          task_code: { type: 'STRING', enum: [...CLEANING_CODES] },
          obligation: { type: 'STRING', enum: write.declare.map((t) => t.name) },
          note: { type: 'STRING', description: 'Précision courte de la personne, si elle en donne une.' }
        }
      }
    });
  }

  const subjects = [
    ...(write?.cancel?.obligations || []).map((t) => t.name),
    ...(write?.cancel?.cleaning ? CLEANING_CODES : [])
  ];

  if (subjects.length) {
    declarations.push({
      name: 'cancel_done_declaration',
      description:
        'À appeler quand l’auteur authentifié veut annuler un « c’est fait » enregistré par erreur. ' +
        'Seuls le déclarant, le témoin et la personne concernée peuvent annuler, dans le délai ' +
        'fixé par l’application. Le sujet est l’obligation ou la tâche du grand ménage concernée. ' +
        'Si l’outil renvoie un message, reprends-le tel quel. ' +
        'Ne dis jamais qu’une annulation est faite si l’outil ne l’a pas confirmée.',
      parameters: {
        type: 'OBJECT',
        properties: {
          subject: {
            type: 'STRING',
            enum: subjects
          }
        },
        required: ['subject']
      }
    });
  }

  return declarations;
}

export function obligationToolDeclarations(features) {
  const declarations = [];

  if (features?.turns?.length) {
    declarations.push({
      name: 'get_household_turns',
      description:
        'Consulte en lecture seule à qui est le tour pour les obligations du foyer. ' +
        'Pour les volets, donne le titulaire du jour. Pour les tâches au tour par tour, ' +
        'donne le prochain titulaire et le dernier passage. Le retard n\'est donné que ' +
        'pour la personne qui écrit, en privé. Obligations consultables ' +
        features.turns.map((t) => `${t.name} (${t.label})`).join(', ') + '. ' +
        'Sans paramètre, toutes sont renvoyées. Cet outil ne modifie rien.' +
        (features.contexteComplet === true
          ? ' Pour les volets, donne aussi le planning des 7 prochains jours.'
          : ''),
      parameters: {
        type: 'OBJECT',
        properties: {
          obligation: {
            type: 'STRING',
            enum: features.turns.map((t) => t.name),
            description: 'Une seule obligation, seulement si la question en vise une.'
          }
        }
      }
    });
  }

  if (features?.handbook?.length) {
    declarations.push({
      name: 'get_handbook_text',
      description:
        'Donne, mot pour mot, les consignes du cahier de ménage (gestes du quotidien ou ' +
        'consignes d\'une tâche du grand ménage). Le code construit la citation ; tu la ' +
        'recopies telle quelle, sans la reformuler. À appeler seulement quand la personne ' +
        'demande ces consignes, jamais de ta propre initiative. Sujets disponibles ' +
        features.handbook.map((t) => `${t.id} (${t.resume})`).join(' ; ') + '.',
      parameters: {
        type: 'OBJECT',
        properties: {
          topic: {
            type: 'STRING',
            enum: features.handbook.map((t) => t.id),
            description: 'Le sujet le plus proche de la demande.'
          }
        },
        required: ['topic']
      }
    });
  }

  // E18 : seulement si memory.search est allumé (et la table présente).
  if (features?.memory?.search) {
    declarations.push({
      name: 'search_history',
      description:
        'Cherche dans l’historique des échanges plus anciens que les 7 derniers jours ' +
        '(messages de cette conversation, du groupe et envois programmés). ' +
        'Donne quelques mots clés. Sans period, l’outil élargit lui-même la recherche ' +
        '(30 jours, 90 jours, un an, tout) et s’arrête à la première fenêtre qui contient ' +
        'un résultat. Si ce n’est pas ce que tu cherches, rappelle l’outil avec ' +
        'periode_suivante. La portée est fixée par l’application, jamais par toi. ' +
        'Cet outil ne modifie rien.',
      parameters: {
        type: 'OBJECT',
        properties: {
          query: {
            type: 'STRING',
            description: 'Quelques mots clés de ce qu’il faut retrouver.'
          },
          period: {
            type: 'STRING',
            enum: SEARCH_PERIODS,
            description: 'Fenêtre précise à fouiller. Absent, l’outil élargit lui-même.'
          }
        },
        required: ['query']
      }
    });
  }

  declarations.push(...writeToolDeclarations(features?.write));

  // F6 : décisions du foyer (seulement si decisions.notes est allumé).
  declarations.push(...decisionToolDeclarations(features?.decisions));

  // E04 T1 : absences (seulement si features.absences). Une absence se déclare avec declare_absence, pas comme
  // une exception de décision.
  if (features?.absences === true) {
    declarations.push(...absenceToolDeclarations(features.absencesDureeMax ?? null));

    for (const [rang, declaration] of declarations.entries()) {
      if (declaration.name === 'record_decision') {
        declarations[rang] = {
          ...declaration,
          description: `${declaration.description} Une absence de plusieurs jours se déclare avec declare_absence, pas avec cet outil.`
        };
      }
    }
  }

  // Demandes d'un membre (privé seulement : aucun de ces noms n'est dans la liste blanche du groupe).
  if (features?.demandes === true) declarations.push(...demandeToolDeclarations());

  // F7a, F7b, C3 : échanges entre colocataires (seulement si agreements et au moins
  // un sous-interrupteur sont allumés).
  declarations.push(...agreementToolDeclarations(features?.agreements));

  // E03 B : prochains rappels (privé, lecture seule), seulement si la fonction prochains_rappels est allumée.
  if (features?.prochainsRappels === true) declarations.push(upcomingToolDeclaration());

  // E04 T3 : recherche d'un remplaçant (seulement si features.remplacants).
  if (features?.remplacants) declarations.push(...remplacementToolDeclarations(features.remplacants.taches, features.remplacants.grandMenage ?? null, features.remplacants.autreDate === true));

  // E11 : jours habituels (seulement si features.planning).
  if (features?.planning) declarations.push(...planningToolDeclarations(features.planning.questions));

  if (features?.regles === true) declarations.push(DECLARATION_REGLES);

  return declarations;
}

// ============================================================
// DATES
// ============================================================

function validDate(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = new Date(`${value}T12:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function frenchDate(value) {
  if (!value) return null;

  const day = String(value).slice(0, 10);

  if (!validDate(day)) return null;

  const parsed = new Date(`${day}T12:00:00Z`);

  return [
    WEEKDAYS[parsed.getUTCDay()],
    parsed.getUTCDate(),
    MONTHS[parsed.getUTCMonth()],
    parsed.getUTCFullYear()
  ].join(' ');
}

function currentParisTime(instant) {
  const format = new Intl.DateTimeFormat(
    'fr-FR',
    {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }
  );

  const parts = Object.fromEntries(
    format.formatToParts(instant)
      .map(({ type, value }) => [type, value])
  );

  const iso = [
    parts.year,
    parts.month,
    parts.day
  ].join('-');

  return {
    date_iso: iso,
    date_francaise: frenchDate(iso),
    heure_actuelle: `${parts.hour}h${parts.minute}`,
    fuseau: 'Europe/Paris',
    regle:
      'Les tâches ménagères n’ont pas d’heure limite.'
  };
}

function emptyArgs(args) {
  return (
    args &&
    typeof args === 'object' &&
    !Array.isArray(args) &&
    Object.keys(args).length === 0
  );
}

// ============================================================
// PERSISTANCE
// ============================================================

// E01 story 1.3 : le paramètre « partiel » des deux outils du grand ménage n'existe qu'après la
// bascule (avant, ces déclarations restent octet pour octet celles d'avant). L'agent lit la ligne
// de bascule à son démarrage : la bascule se fait agent arrêté, puis il redémarre.
const PARTIEL_GRAND_MENAGE = {
  declare_my_cleaning_task_done: {
    type: 'BOOLEAN',
    description:
      'Vrai seulement si la personne dit n’avoir fait qu’une partie de la tâche. Une tâche à moitié faite compte comme faite.'
  },
  attest_cleaning_task_done: {
    type: 'BOOLEAN',
    description: 'Vrai seulement si la tâche n’a été faite qu’en partie.'
  }
};

export function declarerPartielApresBascule(db) {
  const active = basculeActive(db);

  for (const declaration of TOOL_DECLARATIONS) {
    const partiel = PARTIEL_GRAND_MENAGE[declaration.name];

    if (!partiel) continue;

    if (active) declaration.parameters.properties.partiel = partiel;
    else delete declaration.parameters.properties.partiel;
  }

  return active;
}

export function initializeHouseholdTools(db) {
  declarerPartielApresBascule(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS hk_reminder_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_jid TEXT NOT NULL,
      mode TEXT NOT NULL,
      scope TEXT NOT NULL,
      start_date TEXT,
      end_date TEXT,
      weekday INTEGER,
      reason TEXT,
      source_message_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_hk_preferences_owner
      ON hk_reminder_preferences(owner_jid, id);

    CREATE TABLE IF NOT EXISTS hk_tool_actions (
      action_key TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      owner_jid TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

// Préférences réellement appliquées seulement par le transport
// de production en mode live.
function enforcementActive() {
  return process.env.HOUSEKEEPER_DELIVERY_MODE === 'live';
}

function enforcementExplanation() {
  return enforcementActive()
    ? 'Ces préférences s’appliquent aux rappels individuels du grand ménage, jamais à la répartition du dimanche ni au groupe.'
    : 'Ces préférences sont mémorisées, mais les envois réels ne les appliquent pas encore.';
}

// Cycle courant (dimanche <= aujourd'hui <= samedi), sinon prochain,
// sinon dernier. Tâches annulées exclues.
function dimancheDe(due) {
  const date = new Date(`${due}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 6);
  return date.toISOString().slice(0, 10);
}

function cleaningCycle(db, today) {
  // Après la bascule, les cycles figés à l'avance (27/12, 10/01) sont déjà dans les tables neuves :
  // ils n'apparaissent qu'au dimanche où l'ancien générateur les aurait créés.
  const apresBascule = basculeActive(db);
  const rows = db.prepare(`
    SELECT task_code, assigned_to, status, due_at
    FROM tm_tasks
    WHERE cleaning = 1
      AND status != 'cancelled'
  `).all();

  const cycles = new Map();

  for (const row of rows) {
    let due;

    try {
      due = localDueDay(row.due_at);
    } catch {
      continue;
    }

    if (apresBascule && dimancheDe(due) > today) continue;

    if (!cycles.has(due)) cycles.set(due, []);
    cycles.get(due).push(row);
  }

  const sundayOf = dimancheDe;

  const dues = [...cycles.keys()].sort();

  const current = dues.find((due) => sundayOf(due) <= today && today <= due);
  const next = dues.find((due) => sundayOf(due) > today);
  const last = [...dues].reverse().find((due) => due < today);

  const due = current || next || last;

  if (!due) return null;

  const sunday = sundayOf(due);
  const { deadline, holiday } = effectiveDeadline(db, sunday, due);

  return {
    period: current ? 'en_cours' : next ? 'prochain' : 'dernier',
    sunday,
    due: deadline,
    holiday,
    holidayLabel: holiday ? holidayLabel(db, sunday) : null,
    tasks: cycles.get(due)
  };
}

// Sections mensuelles du cahier pour une tâche, au premier grand ménage
// du mois. Cahier illisible : rien (aucune supposition).
function monthlyFor(db, sunday, taskCode) {
  try {
    if (!firstCycleOfMonth(listCycles(db), sunday)) return null;
    const sections = monthlySections(taskCode);
    return sections.length ? sections : null;
  } catch {
    return null;
  }
}

// ============================================================
// C2 : TÂCHE NON FINIE À L'ÉCHÉANCE (interrupteur cleaning.overdue)
// ============================================================

// Tout est calculé à la lecture (app/src/cleaningOutcomes.js), rien n'est
// écrit. Éteint, les résultats des outils sont identiques à ceux d'avant C2.
// Un retard n'est montré qu'à son responsable, en privé : jamais dans le
// groupe, jamais à un autre membre. Fermé en cas de doute (variable fausse,
// tables absentes, échéance illisible) : le résultat d'avant C2 est renvoyé.

export const OVERDUE_SWITCH = 'cleaning.overdue';

export function overdueOn(db) {
  try {
    return loadSwitches(db)[OVERDUE_SWITCH] === true;
  } catch {
    return false;
  }
}

// Cycles du grand ménage avec leur échéance effective et `declarable`, ou
// null (interrupteur éteint, erreur).
function overdueCycles(db, today) {
  if (!overdueOn(db)) return null;

  try {
    return annotateDeclarable(listCycles(db), today);
  } catch {
    return null;
  }
}

// Le demandeur seulement s'il écrit en privé.
function privateRequester(context) {
  return context?.isGroup !== true && context?.memberName ? context.memberName : null;
}

// États d'échéance des tâches du seul demandeur (en privé) : { stateOf(row),
// late } ou null.
function requesterOverdue(db, context, today, shownSunday) {
  const requester = privateRequester(context);

  if (requester === null) return null;

  const cycles = overdueCycles(db, today);

  if (!cycles) return null;

  const shown = cycles.find((c) => c.sunday === shownSunday) || null;
  const { previous } = declarableCycles(cycles, today);

  const late = [];

  if (previous && previous.sunday !== shownSunday) {
    const tailles = listesParTaille(db, previous.sunday);
    const order = [...tailles.grosses, ...tailles.petites];
    const own = previous.tasks
      .filter((t) => t.assigned_to === requester)
      .sort((a, b) => order.indexOf(a.task_code) - order.indexOf(b.task_code));

    for (const task of own) {
      if (cleaningOutcome(task, previous, today) !== OUTCOME_OVERDUE) continue;

      late.push({
        tache: cleaningLabel(task.task_code, previous.deadline) ||
          TASKS[task.task_code] || 'Tâche non décrite.',
        date_limite: frenchDate(previous.deadline),
        etat_echeance: OUTCOME_OVERDUE
      });
    }
  }

  return {
    late,
    stateOf(row) {
      if (!shown || row.assigned_to !== requester) return null;

      const task = shown.tasks.find((t) => t.task_code === row.task_code);

      return task ? cleaningOutcome(task, shown, today) : null;
    }
  };
}

const OVERDUE_LABEL = 'En retard';
const CLOSED_LABEL = 'Non faite, cycle clos';

// Compte des tâches avec C2. Une tâche ouverte dont le cycle n'est plus
// déclarable n'est plus comptée « à faire » : le seul responsable la voit,
// à part, en privé. Seul son responsable voit aussi « en retard », en privé ;
// pour tous les autres et dans le groupe, une tâche en retard reste comptée
// avec son statut d'avant (aucune information de retard).
function countsWithOverdue(db, context, cycles, today) {
  basculeActive(db);
  const requester = privateRequester(context);
  const known = new Map();

  for (const cycle of cycles) {
    for (const task of cycle.tasks) known.set(task.id, { cycle, task });
  }

  // Après la bascule, un cycle figé à l'avance ne compte qu'à partir de son dimanche.
  const apresBascule = basculeActive(db);
  const rows = db.prepare(`
    SELECT id, status FROM tm_tasks WHERE status != 'cancelled'
      AND (? = 0 OR substr(id, 10, 10) <= ?)
  `).all(apresBascule ? 1 : 0, today);

  const counts = new Map();

  for (const row of rows) {
    let label = STATUS[row.status] || row.status;
    let rank = 0;
    const entry = OPEN_STATUSES.includes(row.status) ? known.get(row.id) : undefined;

    if (entry) {
      const outcome = cleaningOutcome(entry.task, entry.cycle, today);
      const own = requester !== null && entry.task.assigned_to === requester;

      if (outcome === OUTCOME_CLOSED) {
        if (!own) continue;
        label = CLOSED_LABEL;
        rank = 2;
      } else if (outcome === OUTCOME_OVERDUE && own) {
        label = OVERDUE_LABEL;
        rank = 1;
      }
    }

    const key = `${row.status}|${rank}`;
    const current = counts.get(key);

    if (current) current.nombre += 1;
    else counts.set(key, { status: row.status, rank, statut: label, nombre: 1 });
  }

  // Même ordre que le compte d'avant C2 (par statut, ordre alphabétique), le
  // retard et la tâche close venant après le statut dont ils sont issus.
  return {
    counts: [...counts.values()]
      .sort((a, b) => (a.status < b.status ? -1 : a.status > b.status ? 1 : a.rank - b.rank))
      .map(({ statut, nombre }) => ({ statut, nombre }))
  };
}

function cleaningTasks(db, context, now = new Date()) {
  const cycle = cleaningCycle(db, parisDay(now));
  const requester = context?.memberName ?? null;

  if (!cycle) {
    return {
      cycle: null,
      demandeur: requester,
      taches: [],
      regle: 'Les échéances sont définies à la journée, sans heure.'
    };
  }

  const tailles = listesParTaille(db, cycle.sunday);
  const order = [...tailles.grosses, ...tailles.petites];

  const tasks = [...cycle.tasks].sort(
    (a, b) => order.indexOf(a.task_code) - order.indexOf(b.task_code)
  );

  // Sections mensuelles du cahier (premier grand ménage du mois) : par
  // tâche, puis les sujets de toutes les tâches et ceux du demandeur.
  const monthlyByCode = new Map(tasks.map((row) => [
    row.task_code, monthlyFor(db, cycle.sunday, row.task_code)
  ]));
  const monthlyAll = {};
  const monthlyOwn = {};

  for (const row of tasks) {
    const sections = monthlyByCode.get(row.task_code);
    if (!sections) continue;

    monthlyAll[row.task_code] = sections.map((section) => section.sujet);

    if (requester !== null && row.assigned_to === requester) {
      monthlyOwn[row.task_code] = monthlyAll[row.task_code];
    }
  }

  // Même phrase que la répartition privée (celle du demandeur, s'il a des
  // tâches mensuelles) ou que l'annonce du groupe (phrase générale) ;
  // gabarits Python, copie vérifiée par test de parité.
  const monthlyPhrase = monthlySentence(monthlyOwn) || monthlyAnnounce(monthlyAll);

  // C2 : null tant que cleaning.overdue est éteint, dans le groupe ou en cas
  // de doute ; alors rien n'est ajouté au résultat.
  const overdue = requesterOverdue(db, context, parisDay(now), cycle.sunday);

  return {
    cycle: {
      periode: cycle.period,
      debut: frenchDate(cycle.sunday),
      date_limite: frenchDate(cycle.due),
      // Même phrase que l'annonce et la répartition (gabarit Python,
      // copie vérifiée par test de parité) ; fêtes nommées si un libellé
      // est enregistré.
      ...(cycle.holiday ? { fetes: holidayNote(cycle.holidayLabel) } : {}),
      ...(monthlyPhrase ? { taches_mensuelles: monthlyPhrase } : {})
    },
    // Fourni par le code (identité authentifiée), jamais par Gemini.
    demandeur: requester,
    taches: tasks.map((row) => ({
      tache:
        cleaningLabel(row.task_code, cycle.due) ||
        TASKS[row.task_code] ||
        'Tâche non décrite.',
      categorie: tailles.grosses.includes(row.task_code)
        ? 'grosse tâche'
        : tailles.petites.includes(row.task_code)
          ? 'petite tâche'
          : 'autre',
      responsable: row.assigned_to ?? 'Non attribuée',
      etat: STATUS[row.status] || row.status,
      ...((state) => (state ? { etat_echeance: state } : {}))(overdue?.stateOf(row)),
      pour_le_demandeur:
        requester !== null && row.assigned_to === requester,
      ...((monthly) => (monthly ? {
        en_plus_ce_mois: monthly
      } : {}))(monthlyByCode.get(row.task_code))
    })),
    ...(overdue?.late.length ? { en_retard_du_cycle_precedent: overdue.late } : {}),
    regle: 'Les échéances sont définies à la journée, sans heure.'
  };
}

function getPreferences(db, owner) {
  return {
    preferences: db.prepare(`
      SELECT
        id, mode, scope,
        start_date, end_date,
        weekday, reason, created_at
      FROM hk_reminder_preferences
      WHERE owner_jid = ?
        AND revoked_at IS NULL
      ORDER BY id DESC
      LIMIT 30
    `).all(owner),
    enforcement_active: enforcementActive(),
    explanation: enforcementExplanation()
  };
}

// ============================================================
// VALIDATION DES PREFERENCES
// ============================================================

function normalizePreference(args) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args)
  ) {
    throw new Error('Paramètres invalides.');
  }

  const allowedFields = new Set([
    'mode', 'scope', 'start_date',
    'end_date', 'weekday', 'reason'
  ]);

  for (const field of Object.keys(args)) {
    if (!allowedFields.has(field)) {
      throw new Error('Champ non autorisé.');
    }
  }

  if (!['mute', 'unmute'].includes(args.mode)) {
    throw new Error('Mode de rappel invalide.');
  }

  if (![
    'single_date',
    'date_range',
    'weekly',
    'permanent'
  ].includes(args.scope)) {
    throw new Error('Portée invalide.');
  }

  let startDate = null;
  let endDate = null;
  let weekday = null;

  if (args.scope === 'single_date') {
    if (!validDate(args.start_date)) {
      throw new Error('Date ponctuelle invalide.');
    }

    startDate = args.start_date;
    endDate = args.start_date;
  }

  if (args.scope === 'date_range') {
    if (
      !validDate(args.start_date) ||
      !validDate(args.end_date)
    ) {
      throw new Error('Période invalide.');
    }

    const days = (
      Date.parse(`${args.end_date}T12:00:00Z`) -
      Date.parse(`${args.start_date}T12:00:00Z`)
    ) / 86400000;

    if (days < 0 || days > 365) {
      throw new Error('Période hors limites.');
    }

    startDate = args.start_date;
    endDate = args.end_date;
  }

  if (args.scope === 'weekly') {
    if (
      !Number.isInteger(args.weekday) ||
      args.weekday < 0 ||
      args.weekday > 6
    ) {
      throw new Error('Jour récurrent invalide.');
    }

    weekday = args.weekday;
  }

  const reason = typeof args.reason === 'string'
    ? args.reason.slice(0, 300)
    : '';

  return {
    mode: args.mode,
    scope: args.scope,
    start_date: startDate,
    end_date: endDate,
    weekday,
    reason
  };
}

// ============================================================
// ACTIONS AVEC DÉDOUBLONNAGE
// ============================================================

// E03 : le résultat d'une opération correspond à une vraie écriture, sauf s'il
// porte la marque d'un refus ou d'une erreur (refusal, error, ou done,
// cancelled, saved à false).
export function isRealWrite(result) {
  if (result === null || typeof result !== 'object') return false;
  if (result.refusal || result.error) return false;

  return result.done !== false && result.cancelled !== false && result.saved !== false;
}

function executeWrite(
  db,
  name,
  args,
  context,
  operation
) {
  if (!context.writeEnabled) {
    return {
      error: 'Écritures de mémoire désactivées.',
      saved: false
    };
  }

  // Groupe (étape E5) : seulement la liste blanche d'écriture ET seulement si
  // le runtime a ouvert le live (context.groupWriteAllowed, posé par le code
  // après les trois conditions, jamais par Gemini). Sinon, comme avant, toute
  // écriture dans le groupe est refusée.
  const groupAllowed =
    context.isGroup === true &&
    context.groupWriteAllowed === true &&
    GROUP_WRITE_TOOL_NAMES.has(name);

  if (
    !context.ownerJid ||
    !context.messageKey ||
    (context.isGroup && !groupAllowed)
  ) {
    return {
      error:
        'Modification autorisée uniquement dans une conversation privée authentifiée.',
      saved: false
    };
  }

  const actionKey = createHash('sha256')
    .update(JSON.stringify([
      context.messageKey,
      name,
      args
    ]))
    .digest('hex');

  const previous = db.prepare(`
    SELECT result_json
    FROM hk_tool_actions
    WHERE action_key = ?
  `).get(actionKey);

  if (previous) {
    return JSON.parse(previous.result_json);
  }

  db.exec('BEGIN IMMEDIATE');

  try {
    const existing = db.prepare(`
      SELECT result_json
      FROM hk_tool_actions
      WHERE action_key = ?
    `).get(actionKey);

    if (existing) {
      db.exec('COMMIT');
      return JSON.parse(existing.result_json);
    }

    const result = operation();

    // P16 : déclaration faite en privé, à annoncer dans le groupe (dans la
    // même transaction ; sans effet tant que announce.done est éteint).
    if (
      context.isGroup !== true && DONE_TOOLS.has(name) &&
      result?.done === true && !result.deja_enregistre
    ) {
      noteDoneAnnounce(db, result._covers, {
        now: context.processedAt ?? toolNow(context)
      });
    }

    db.prepare(`
      INSERT INTO hk_tool_actions
      (action_key, tool_name, owner_jid, result_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      actionKey,
      name,
      context.ownerJid,
      JSON.stringify(result),
      new Date().toISOString()
    );

    db.exec('COMMIT');

    // E03 : un refus ({ done: false, refusal }) est journalisé mais n'écrit
    // rien ; il ne bloque pas la relance et ne fait pas dire « enregistré ».
    if (isRealWrite(result)) {
      context.writeApplied = true;
      // E03 lot 2 (B1) : nombre d'écritures du tour, lu par le suivi seulement si mesures_tri est allumée.
      if (Number.isInteger(context.writesApplied)) context.writesApplied += 1;
    }

    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ============================================================
// OUTILS DES OBLIGATIONS : EXÉCUTION (lecture seule)
// ============================================================

function plainObject(args) {
  return args !== null && typeof args === 'object' && !Array.isArray(args);
}

// Textiles (rotation du samedi) : date du prochain tour séparé et, pendant
// une semaine de grand ménage, la tâche salle de bain qui les comprend.
function textilesView(db, config, today, saturday) {
  const view = { prochain_tour_separe: frenchDate(saturday) };

  if (!isGrandMenageWeek(config, today)) return view;

  let cycle = null;

  try {
    cycle = cleaningCycle(db, today);
  } catch {
    cycle = null;
  }

  const task = cycle?.period === 'en_cours'
    ? cycle.tasks.find((t) => t.task_code === TEXTILES_TASK)
    : null;

  if (!task?.assigned_to || cycle.due < TEXTILES_SINCE) return view;

  return {
    ...view,
    pendant_le_grand_menage:
      'Cette semaine les textiles font partie de la tâche salle de bain du grand ménage, ' +
      `attribuée à ${task.assigned_to}, à faire d'ici le ${frenchDate(cycle.due)}.`
  };
}

function shuttersPlanning(db, config, name, today, requester) {
  const overrides = loadOverrides(db);

  return Array.from({ length: 7 }, (_, rang) => {
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + rang);
    const jour = date.toISOString().slice(0, 10);
    const tour = calendarHolder(config, name, jour, overrides);

    return {
      jour: frenchDate(jour),
      titulaire: tour.holder,
      pour_le_demandeur: requester !== null && tour.holder === requester,
      ...(tour.replaced ? { prevu_par_la_rotation: tour.scheduled } : {})
    };
  });
}

function householdTurns(db, args, context, now = new Date()) {
  if (
    !plainObject(args) ||
    Object.keys(args).some((key) => key !== 'obligation') ||
    (args.obligation !== undefined && typeof args.obligation !== 'string')
  ) {
    return { error: 'Paramètres invalides.' };
  }

  const enabled = enabledTurnObligations(db);

  if (!enabled.length) {
    return { error: 'La consultation des tours est indisponible pour le moment.' };
  }

  let wanted = enabled;

  if (args.obligation !== undefined) {
    if (!enabled.includes(args.obligation)) {
      return {
        error: 'Cette obligation n’est pas consultable pour le moment.',
        obligations_consultables: enabled
      };
    }

    wanted = [args.obligation];
  }

  const config = loadObligationConfig();
  const today = parisDay(now);
  const states = statesNow(db, config, today);
  const switches = loadSwitches(db);
  const requester = context?.memberName ?? null;

  // Le retard n'est jamais montré qu'à son auteur, en privé.
  const showRetard = requester !== null && !context?.isGroup;

  const last = (passage) => (passage
    ? { membre: passage.membre, jour: frenchDate(passage.jour) }
    : null);

  // Qui ouvre les volets aujourd'hui et les six jours suivants, remplacements et
  // échanges compris (même calcul que le rappel de la veille). Fonction éteinte, rien n'est ajouté.
  const planning = contexteComplet(db);

  const obligations = wanted.map((name) => {
    const state = states[name];
    const base = { obligation: name, nom: state.label };

    if (state.kind === 'calendar') {
      return {
        ...base,
        type: 'calendaire',
        titulaire_du_jour: state.holder,
        pour_le_demandeur: requester !== null && state.holder === requester,
        remplace: state.replaced,
        ...(state.replaced ? { prevu_par_la_rotation: state.scheduled } : {}),
        dernier_passage: last(state.dernier_passage),
        ...(planning ? { planning_des_7_jours: shuttersPlanning(db, config, name, today, requester) } : {})
      };
    }

    const lastPassage = state.dernier
      ? { membre: state.dernier, jour: state.dernier_jour }
      : null;

    return {
      ...base,
      type: 'tour_par_tour',
      prochain: state.prochain,
      ...(state.prochain_samedi
        ? textilesView(db, config, today, state.prochain_samedi)
        : {}),
      pour_le_demandeur: requester !== null && state.prochain === requester,
      dernier_passage: last(lastPassage),
      ...(showRetard && retardCounts(config, switches, name) && requester in state.retard
        ? { retard_du_demandeur: state.retard[requester] }
        : {})
    };
  });

  // F6 : information seulement (applique_au_calcul est toujours faux), jamais
  // un effet sur le tour calculé. Rien n'est ajouté si decisions.notes est
  // éteint ou s'il n'y a aucune décision sur le sujet.
  const decisions = decisionFeatures(db);

  if (decisions) {
    const { config } = readDecisionsConfig();
    const ctx = {
      memberId: Number.isSafeInteger(context?.memberId) ? context.memberId : null,
      isGroup: context?.isGroup === true,
      now,
      config,
      rulesOn: decisions.rules
    };

    for (const entry of obligations) Object.assign(entry, turnDecisions(db, ctx, entry.obligation));
  }

  // E04 T3 : recherches de remplaçant qui concernent la personne. La clé n'existe que si la fonction est allumée
  // et s'il y en a une ; sinon la réponse reste celle d'avant.
  const remplacements = remplacementsPourLaPersonne(db, context);
  const planningNote = planningPourLaPersonne(db, context);

  return {
    jour: frenchDate(today),
    demandeur: requester,
    obligations,
    ...(remplacements ? { recherches_de_remplacant: remplacements } : {}),
    ...(planningNote ? { jours_habituels: planningNote } : {}),
    regle:
      'Lecture seule. Ne donne jamais le retard d’une autre personne et n’invente aucun tour.'
  };
}

function handbookText(db, args, context) {
  if (
    !plainObject(args) ||
    Object.keys(args).some((key) => key !== 'topic') ||
    typeof args.topic !== 'string' ||
    !args.topic.trim()
  ) {
    return { error: 'Paramètres invalides.' };
  }

  if (!handbookSwitchOn(db)) {
    return { error: 'La consultation du cahier est indisponible pour le moment.' };
  }

  let data;

  try {
    data = loadHandbook();
  } catch {
    return { error: 'Cahier de ménage illisible.' };
  }

  const result = topicResult(data, args.topic);

  // Citation construite par le code : retenue pour la garde de sortie du
  // runtime (la réponse de Gemini doit la reprendre, sinon le texte
  // construit est envoyé à sa place).
  if (result.citation && context) {
    if (!Array.isArray(context.handbookQuotes)) context.handbookQuotes = [];

    if (!context.handbookQuotes.some((q) => q.sujet === result.sujet)) {
      context.handbookQuotes.push({
        sujet: result.sujet,
        texte: result.citation,
        consignes: result.consignes_a_recopier
      });
    }
  }

  // Liste longue : le modèle ne la reçoit pas, la garde de sortie l'envoie en entier à la place de sa réponse.
  if (result.envoi_par_application && context) {
    return {
      sujet: result.sujet,
      envoi_par_application: true,
      instruction: 'La liste complète est envoyée telle quelle par l’application, en plusieurs messages. ' +
        'Ne la recopie pas et ne propose pas de rubriques. Réponds en une courte phrase.'
    };
  }

  return result;
}

// ============================================================
// OUTILS DES OBLIGATIONS : ÉCRITURE (étape E3)
// ============================================================

const DONE_TOOLS = new Set([
  'declare_my_cleaning_task_done',
  'attest_cleaning_task_done',
  'declare_turn_done'
]);

const TOOL_UNAVAILABLE = 'Cet outil n’est pas disponible pour le moment.';

function toolNow(context) {
  return context?.now instanceof Date ? context.now : new Date();
}

function onlyKeys(args, allowed) {
  return plainObject(args) && Object.keys(args).every((key) => allowed.includes(key));
}

function optionalString(value) {
  return value === undefined || (typeof value === 'string' && value.length <= 80);
}

// Comptes justes : les autres actions d'un message dont l'échec empêche aussi le ✅.
const PARTIES_DU_MESSAGE = new Set([
  'declare_cleaning_done_for_other', 'signal_turn_needed', 'cancel_done_declaration'
]);

// Mémorise, pour le runtime, ce que ce tour d'outils a réellement produit :
// déclarations réussies (→ ✅), refus ou erreurs (→ pas de ✅) et
// annulations réussies (→ retrait du ✅). Rien n'est envoyé d'ici.
function noteOutcome(db, context, name, result) {
  if (!context || !plainObject(result)) return;

  if (PARTIES_DU_MESSAGE.has(name) && !isRealWrite(result) && comptesJustes(db)) {
    context.doneFailures = (context.doneFailures || 0) + 1;
    context.recuNecessaire = true;

    // La question sur un prénom approchant entre dans le reçu (les accords la portent dans « error »).
    if (result.refusal === 'name_to_confirm') noterRecu(context, `prenom:${name}`, result.message ?? result.error);
  }

  if (DONE_TOOLS.has(name)) {
    if (result.done === true) {
      context.doneSuccesses = (context.doneSuccesses || 0) + 1;

      if (!Array.isArray(context.doneCovers)) context.doneCovers = [];

      for (const cover of Array.isArray(result._covers) ? result._covers : []) {
        if (!context.doneCovers.includes(cover)) context.doneCovers.push(cover);
      }
    } else {
      context.doneFailures = (context.doneFailures || 0) + 1;
    }
  }

  if (name === 'cancel_done_declaration' && result.cancelled === true) {
    if (!Array.isArray(context.cancelCovers)) context.cancelCovers = [];

    for (const cover of Array.isArray(result._removes) ? result._removes : []) {
      if (!context.cancelCovers.includes(cover)) context.cancelCovers.push(cover);
    }
  }
}

// Comptes justes : le reçu nomme chaque auteur. Le code l'écrit dans le résultat de l'outil (champ
// message) et dans context.recu, pour que le runtime puisse l'envoyer tel quel ;
// context.recuNecessaire dit qu'un ✅ seul ne suffit pas (autre auteur, plusieurs, ou un échec).
function noterRecu(context, cle, texte) {
  context.recus = { ...context.recus, [cle]: texte };
  context.recu = Object.values(context.recus).join(' ');
}

function avecRecu(db, result, context, sujet) {
  if (!plainObject(result) || !comptesJustes(db)) return result;

  if (result.done !== true) {
    context.recuNecessaire = true;
    if (result.refusal === 'name_to_confirm') noterRecu(context, `prenom:${sujet}`, result.message);

    return result;
  }

  const auteur = result.fait_par ?? result.responsable ?? context.memberName;
  const connus = context.auteursNotes?.[sujet] ?? { noms: [], nouveau: false };
  const noms = connus.noms.includes(auteur) ? connus.noms : [...connus.noms, auteur];
  const nouveau = connus.nouveau || result.deja_enregistre !== true;

  context.auteursNotes = { ...context.auteursNotes, [sujet]: { noms, nouveau } };

  const debut = `${nouveau ? "C'est noté" : "C'est déjà noté"} pour ${SUBJECT_LABELS[sujet]}`;
  const liste = noms.length > 1 ? `${noms.slice(0, -1).join(', ')} et ${noms.at(-1)}` : noms[0];
  const texte = noms.length > 1
    ? `${debut}, un passage chacun pour ${liste}.`
    : `${debut}, fait par ${liste}.`;

  noterRecu(context, sujet, texte);

  // Sa seule déclaration pour soi : le ✅ suffit, comme avant.
  if (noms.length === 1 && auteur === context.memberName) return result;

  context.recuNecessaire = true;

  return { ...result, message: texte };
}

// Ce que voit Gemini : sans les champs internes (préfixe « _ »).
function publicResult(result) {
  if (!plainObject(result)) return result;

  return Object.fromEntries(Object.entries(result).filter(([key]) => !key.startsWith('_')));
}

// E18 : recherche dans l'historique (lecture seule). Interrupteur memory.search
// revérifié à chaque appel. La portée vient du contexte construit par le
// runtime (isGroup, memberId), jamais des arguments : une portée, un membre ou
// un auteur fournis par Gemini sont ignorés.
function searchHistoryTool(db, args, context) {
  if (!memoryFeatures(db)?.search) return { error: TOOL_UNAVAILABLE };

  if (!plainObject(args)) return { error: 'Paramètres invalides.' };

  return searchHistory(db, {
    isGroup: context?.isGroup === true,
    memberId: Number.isSafeInteger(context?.memberId) ? context.memberId : null,
    query: args.query,
    period: args.period === undefined || args.period === null || args.period === ''
      ? undefined
      : args.period,
    nowMs: toolNow(context).getTime(),
    floorMs: Number.isFinite(context?.memoryFloorMs) ? context.memoryFloorMs : null
  });
}

function declareTurnTool(db, name, args, context) {
  if (
    !onlyKeys(args, ['obligation', 'performed_by_name', 'day', 'partiel']) ||
    typeof args.obligation !== 'string' ||
    (args.partiel !== undefined && typeof args.partiel !== 'boolean') ||
    !optionalString(args.performed_by_name) ||
    !optionalString(args.day)
  ) {
    return { error: 'Paramètres invalides.' };
  }

  if (!context.memberName) {
    return {
      done: false,
      refusal: 'not_member',
      error: 'Déclaration réservée aux membres du foyer identifiés.'
    };
  }

  if (!obligationToolOn(db, args.obligation)) return { error: TOOL_UNAVAILABLE };

  const ambigu = gardeDesambiguation(db, name, args, context, parisDay(toolNow(context)));

  if (ambigu) return ambigu;

  return avecRecu(db, executeWrite(db, name, args, context, () => declareTurnDone(db, {
    memberName: context.memberName,
    obligation: args.obligation,
    performedByName: args.performed_by_name,
    day: args.day,
    messageKey: context.messageKey,
    now: toolNow(context),
    source: context.isGroup ? 'group' : 'private',
    partiel: args.partiel === true,
    message: context.userText ?? null,
    autresCles: context.clesRafale?.slice(1)
  })), context, args.obligation);
}

function signalTurnTool(db, name, args, context) {
  if (!onlyKeys(args, ['obligation']) || typeof args.obligation !== 'string') {
    return { error: 'Paramètres invalides.' };
  }

  if (!context.memberName) {
    return {
      signaled: false,
      refusal: 'not_member',
      error: 'Signalement réservé aux membres du foyer identifiés.'
    };
  }

  if (!obligationToolOn(db, args.obligation)) return { error: TOOL_UNAVAILABLE };

  return executeWrite(db, name, args, context, () => signalTurnNeeded(db, {
    memberName: context.memberName,
    obligation: args.obligation,
    messageKey: context.messageKey,
    now: toolNow(context),
    source: context.isGroup ? 'group' : 'private'
  }));
}

function reportNotMyTurnTool(db, name, args, context) {
  if (
    !onlyKeys(args, ['task_code', 'obligation', 'note', 'author_name']) ||
    (args.task_code !== undefined && !CLEANING_CODES.includes(args.task_code)) ||
    (args.obligation !== undefined && typeof args.obligation !== 'string') ||
    !optionalString(args.note) ||
    !optionalString(args.author_name)
  ) {
    return { error: 'Paramètres invalides.' };
  }

  if (!context.memberName) {
    return {
      signaled: false,
      refusal: 'not_member',
      error: 'Signalement réservé aux membres du foyer identifiés.'
    };
  }

  if (fonctionEteinte(db, 'declarations') || !basculeActive(db)) return { error: TOOL_UNAVAILABLE };

  if (args.obligation !== undefined && !obligationToolOn(db, args.obligation)) {
    return { error: TOOL_UNAVAILABLE };
  }

  return executeWrite(db, name, args, context, () => signalerPasMonTour(db, {
    memberName: context.memberName,
    auteurRevendique: args.author_name ?? null,
    taskCode: args.task_code ?? null,
    obligation: args.obligation ?? null,
    note: args.note ?? null,
    messageKey: context.messageKey,
    stamp: parisTimestamp(toolNow(context))
  }));
}

function cancelDeclarationTool(db, name, args, context) {
  if (!onlyKeys(args, ['subject']) || typeof args.subject !== 'string') {
    return { error: 'Paramètres invalides.' };
  }

  if (!context.memberName) {
    return {
      cancelled: false,
      refusal: 'not_member',
      error: 'Annulation réservée aux membres du foyer identifiés.'
    };
  }

  // E10 story 10.1 : tant qu'une question de vérification attend sa réponse, « non » ou « oublié » n'annule pas la
  // tâche de la question.
  if (
    typeof context.userText === 'string' && !demandeAnnulation(context.userText) &&
    questionOuverte(db, context.memberId, toolNow(context), args.subject)
  ) {
    return { cancelled: false, refusal: 'verification_open', message: REFUS_ANNULATION };
  }

  // Sans le nom de la tâche dans le message, seule la dernière déclaration
  // peut être annulée.
  if (typeof context.userText === 'string' && !mentionsSubject(context.userText, args.subject)) {
    const last = latestDeclaration(db, context.memberName, toolNow(context));

    if (last && last.subject !== args.subject) {
      return {
        cancelled: false,
        refusal: 'not_latest',
        message:
          `Ta dernière déclaration concerne ${SUBJECT_LABELS[last.subject]}. ` +
          'C\'est bien celle-là que tu veux annuler ?'
      };
    }
  }

  // La confirmation nomme toujours la tâche annulée.
  const named = (result) => (result?.cancelled === true && result.message
    ? { ...result, message: namedCancellation(result.message, args.subject) }
    : result);

  if (CLEANING_CODES.includes(args.subject)) {
    if (!cleaningCancelOn(db)) return { error: TOOL_UNAVAILABLE };

    return named(executeWrite(db, name, args, context, () => reopenTask(db, {
      memberName: context.memberName,
      taskCode: args.subject,
      messageKey: context.messageKey,
      now: toolNow(context)
    })));
  }

  if (!obligationToolOn(db, args.subject)) return { error: TOOL_UNAVAILABLE };

  return named(executeWrite(db, name, args, context, () => cancelObligationDeclaration(db, {
    memberName: context.memberName,
    obligation: args.subject,
    messageKey: context.messageKey,
    now: toolNow(context)
  })));
}

// F6 : décisions du foyer. Interrupteurs (decisions.notes, decisions.rules),
// variable d'environnement et tables revérifiés à chaque appel. L'auteur, sa
// portée (privé ou groupe) et le message viennent du contexte construit par le
// runtime, jamais des arguments. Toute écriture passe par executeWrite
// (idempotence, transaction, liste blanche du groupe).
function decisionTool(db, name, args, context) {
  const features = decisionFeatures(db);

  if (!features || (name === 'answer_rule_proposal' && !features.rules)) {
    return { error: TOOL_UNAVAILABLE };
  }

  if (!Number.isSafeInteger(context?.memberId) || !context.memberName) {
    return {
      error: 'Cet outil est réservé aux membres du foyer identifiés.',
      refusal: 'not_member'
    };
  }

  const { config } = readDecisionsConfig();
  const ctx = {
    memberId: context.memberId,
    memberName: context.memberName,
    isGroup: context.isGroup === true,
    messageKey: context.messageKey,
    now: toolNow(context),
    config,
    rulesOn: features.rules
  };

  if (name === 'list_decisions') return listDecisions(db, ctx, args);

  if (name === 'record_decision') {
    const checked = validateRecordArgs(args, { subjects: features.subjects, rulesOn: features.rules });

    if (checked.error) {
      return { error: checked.error, ...(checked.refusal ? { refusal: checked.refusal } : {}) };
    }

    return executeWrite(db, name, args, context, () => recordDecision(db, ctx, checked.value));
  }

  if (name === 'revoke_decision') {
    if (
      !onlyKeys(args, ['decision_id']) ||
      !Number.isSafeInteger(args.decision_id) ||
      args.decision_id <= 0
    ) {
      return { error: 'Paramètres invalides.' };
    }

    return executeWrite(db, name, args, context, () => revokeDecision(db, ctx, args));
  }

  if (
    !onlyKeys(args, ['answer', 'decision_id']) ||
    !['accept', 'refuse'].includes(args.answer) ||
    (args.decision_id !== undefined &&
      !(Number.isSafeInteger(args.decision_id) && args.decision_id > 0))
  ) {
    return { error: 'Paramètres invalides.' };
  }

  return executeWrite(db, name, args, context, () => answerProposal(db, ctx, args));
}

// Échanges ouverts. Fonction « declarations » éteinte : le « fait à la place
// d'un autre » n'est ni proposé, ni noté, ni confirmé.
function echanges(db) {
  const features = agreementFeatures(db);

  if (features && fonctionEteinte(db, 'declarations')) delete features.replacement;

  return features;
}

// F7a, F7b, C3 : échanges entre colocataires. Interrupteurs (agreements, ses
// sous-interrupteurs, agreements.group dans le groupe), variable
// d'environnement, tables et configuration revérifiés à chaque appel. Le
// proposant ou le votant et sa portée (privé ou groupe) viennent du contexte
// construit par le runtime, jamais des arguments. Toute écriture passe par
// executeWrite (idempotence, transaction, liste blanche du groupe).
function agreementTool(db, name, args, context) {
  const features = echanges(db);

  if (!features || (context?.isGroup === true && !features.group)) {
    return { error: TOOL_UNAVAILABLE };
  }

  if (!Number.isSafeInteger(context?.memberId) || !context.memberName) {
    return {
      error: 'Cet outil est réservé aux membres du foyer identifiés.',
      refusal: 'not_member'
    };
  }

  const { config } = readAgreementsConfig();
  const ctx = {
    memberId: context.memberId,
    memberName: context.memberName,
    isGroup: context.isGroup === true,
    messageKey: context.messageKey,
    now: toolNow(context),
    config,
    features,
    // Texte de la personne : sert au prénom approchant et au cycle par défaut (comptes_justes).
    message: context.userText ?? null
  };

  if (CLAIM_TOOL_NAMES.includes(name)) {
    const feature = name === 'declare_cleaning_done_for_other' ? 'replacement' : 'contest';

    if (!features[feature]) return { error: TOOL_UNAVAILABLE };

    const checked = validateClaimArgs(name, args);

    if (checked.error) return { error: checked.error };

    const run = name === 'declare_cleaning_done_for_other' ? declareDoneForOther : contestAttestation;

    return executeWrite(db, name, args, context, () => run(db, ctx, checked.value));
  }

  if (name === 'list_my_exchanges') return listMyExchanges(db, ctx, args);

  if (name === 'propose_exchange') {
    const checked = validateProposeArgs(args);

    if (checked.error) return { error: checked.error };

    return executeWrite(db, name, args, context, () => proposeExchange(db, ctx, checked.value));
  }

  if (name === 'cancel_exchange') {
    if (!onlyKeys(args, ['exchange_id']) || !Number.isSafeInteger(args.exchange_id) || args.exchange_id <= 0) {
      return { error: 'Paramètres invalides.' };
    }

    return executeWrite(db, name, args, context, () => cancelExchange(db, ctx, args));
  }

  if (
    !onlyKeys(args, ['answer', 'exchange_id']) ||
    !['accept', 'refuse'].includes(args.answer) ||
    (args.exchange_id !== undefined &&
      !(Number.isSafeInteger(args.exchange_id) && args.exchange_id > 0))
  ) {
    return { error: 'Paramètres invalides.' };
  }

  return executeWrite(db, name, args, context, () => answerExchange(db, ctx, args));
}

// ============================================================
// EXÉCUTION DES OUTILS
// ============================================================

// Rafale (context.clesRafale, les clés des messages lus ensemble, le porteur d'abord) : les outils notent une chose
// par message. Les appels différents d'un même outil prennent chacun la clé d'un message réel du lot, pour ne rien
// perdre. declare_turn_done choisit sa clé lui-même (declareTurnDone). Sans rafale : null, rien ne change.
function cleDeRafale(context, name, args) {
  const cles = context?.clesRafale;

  if (!Array.isArray(cles) || cles.length < 2 || name === 'declare_turn_done') return null;

  context.appelsRafale ??= {};

  const vus = (context.appelsRafale[name] ??= []);
  const appel = JSON.stringify(args ?? {});

  if (!vus.includes(appel)) vus.push(appel);

  return cles[Math.min(vus.indexOf(appel), cles.length - 1)];
}

export function executeHouseholdTool(db, name, args, context) {
  const cle = cleDeRafale(context, name, args);
  const porteur = context?.messageKey;
  let result;

  if (cle) context.messageKey = cle;

  try {
    result = runHouseholdTool(db, name, args, context);
  } finally {
    if (cle) context.messageKey = porteur;
  }

  noteOutcome(db, context, name, result);

  return publicResult(result);
}

function runHouseholdTool(
  db,
  name,
  args,
  context
) {
  // Groupe (étape E5) : liste blanche stricte, vérifiée à chaque exécution en
  // plus du filtrage des déclarations envoyées à Gemini. Aucune préférence de
  // rappel, aucune mémoire.
  if (context?.isGroup === true && !GROUP_TOOL_NAMES.has(name)) {
    return { error: 'Outil non autorisé.' };
  }

  try {
    if (name === 'get_current_datetime') {
      if (!emptyArgs(args)) {
        return { error: 'Paramètres invalides.' };
      }

      return currentParisTime(toolNow(context));
    }

    if (name === 'get_cleaning_tasks') {
      if (!emptyArgs(args)) {
        return { error: 'Paramètres invalides.' };
      }

      const tasks = cleaningTasks(db, context);
      // Contexte : « qui doit faire quoi cette semaine » porte aussi sur les tours du quotidien.
      const turns = contexteComplet(db) ? householdTurns(db, {}, context).obligations : null;

      // Ce qui reste est donné à part et en tête, pour qu'un bilan n'en oublie rien.
      const reste = contexteComplet(db) && tasks.cycle
        ? {
          reste_a_faire: tasks.taches
            .filter((t) => [STATUS.pending, STATUS.in_progress].includes(t.etat))
            .map((t) => ({ tache: t.tache, responsable: t.responsable }))
        }
        : {};

      return { ...reste, ...tasks, ...(turns ? { tours_du_quotidien: turns } : {}) };
    }

    // E05 story 5.1 : règles du foyer, en privé seulement, fonction revérifiée à l'exécution.
    if (name === OUTIL_REGLES) return outilRegles(db, args, context);

    if (name === 'get_task_counts') {
      if (!emptyArgs(args)) {
        return { error: 'Paramètres invalides.' };
      }

      // C2 : « à faire » et « en retard » distingués, seulement si
      // cleaning.overdue est allumé ; sinon, ou au moindre doute, le compte
      // d'avant C2.
      const today = parisDay(new Date());
      const cycles = overdueCycles(db, today);

      if (cycles) {
        try {
          return countsWithOverdue(db, context, cycles, today);
        } catch {
          // retombe sur le compte d'avant C2
        }
      }

      // Les tâches annulées (cycle fictif du 06/12) ne comptent pas.
      const apresBascule = basculeActive(db);
      const rows = db.prepare(`
        SELECT status, COUNT(*) AS count
        FROM tm_tasks
        WHERE status != 'cancelled'
          AND (? = 0 OR substr(id, 10, 10) <= ?)
        GROUP BY status
      `).all(apresBascule ? 1 : 0, today);

      return {
        counts: rows.map((row) => ({
          statut: STATUS[row.status] || row.status,
          nombre: Number(row.count)
        }))
      };
    }

    if (name === 'get_my_reminder_preferences') {
      if (!emptyArgs(args)) {
        return { error: 'Paramètres invalides.' };
      }

      if (!context.ownerJid || context.isGroup) {
        return {
          error:
            'Consulte tes préférences dans notre conversation privée.'
        };
      }

      return getPreferences(db, context.ownerJid);
    }

    if (name === 'set_my_reminder_preference') {
      const preference = normalizePreference(args);

      return executeWrite(
        db,
        name,
        preference,
        context,
        () => {
          const result = db.prepare(`
            INSERT INTO hk_reminder_preferences (
              owner_jid, mode, scope,
              start_date, end_date, weekday,
              reason, source_message_key,
              created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            context.ownerJid,
            preference.mode,
            preference.scope,
            preference.start_date,
            preference.end_date,
            preference.weekday,
            preference.reason,
            context.messageKey,
            new Date().toISOString()
          );

          return {
            saved: true,
            preference_id: Number(result.lastInsertRowid),
            ...preference,
            enforcement_active: enforcementActive(),
            explanation: enforcementActive()
              ? 'Préférence mémorisée et appliquée aux prochains rappels individuels du grand ménage.'
              : 'Préférence mémorisée. Les envois réels ne l’appliquent pas encore.'
          };
        }
      );
    }

    if (name === 'declare_my_cleaning_task_done') {
      const keys = Object.keys(args || {});

      if (
        !args ||
        !CLEANING_CODES.includes(args.task_code) ||
        keys.some((key) => !['task_code', 'cycle', 'partiel'].includes(key)) ||
        (args.cycle !== undefined && !CYCLE_CHOICES.includes(args.cycle)) ||
        (args.partiel !== undefined && typeof args.partiel !== 'boolean')
      ) {
        return { error: 'Paramètres invalides.' };
      }

      if (!context.memberName) {
        return {
          done: false,
          refusal: 'not_member',
          error: 'Déclaration réservée aux membres du foyer identifiés.'
        };
      }

      if (fonctionEteinte(db, 'declarations')) return { error: TOOL_UNAVAILABLE };

      // E03 A : « laquelle ? » si le message est ambigu (fonction desambiguation, éteinte par défaut).
      const ambigu = gardeDesambiguation(db, name, args, context, parisDay(toolNow(context)));

      if (ambigu) return ambigu;

      const declare = executeWrite(db, name, args, context, () => declareDone(db, {
        memberName: context.memberName,
        taskCode: args.task_code,
        cycle: args.cycle,
        now: toolNow(context),
        partiel: args.partiel === true,
        message: context.userText ?? null
      }));

      // E10 story 10.1 : une déclaration pour soi, entière et neuve, peut donner une question de vérification.
      if (declare?.done === true && !declare.deja_enregistre && args.partiel !== true &&
          Array.isArray(context.aVerifier)) {
        context.aVerifier.push(...(declare._covers ?? []));
      }

      return avecRecu(db, declare, context, args.task_code);
    }

    if (name === 'attest_cleaning_task_done') {
      const keys = Object.keys(args || {});

      if (
        !args ||
        !CLEANING_CODES.includes(args.task_code) ||
        typeof args.responsible_name !== 'string' ||
        !args.responsible_name.trim() ||
        keys.some((key) => !['task_code', 'responsible_name', 'cycle', 'partiel'].includes(key)) ||
        (args.cycle !== undefined && !CYCLE_CHOICES.includes(args.cycle)) ||
        (args.partiel !== undefined && typeof args.partiel !== 'boolean')
      ) {
        return { error: 'Paramètres invalides.' };
      }

      if (!context.memberName) {
        return {
          done: false,
          refusal: 'not_member',
          error: 'Attestation réservée aux membres du foyer identifiés.'
        };
      }

      if (fonctionEteinte(db, 'declarations')) return { error: TOOL_UNAVAILABLE };

      const ambigu = gardeDesambiguation(db, name, args, context, parisDay(toolNow(context)));

      if (ambigu) return ambigu;

      return avecRecu(db, executeWrite(db, name, args, context, () => attestDone(db, {
        witnessName: context.memberName,
        responsibleName: args.responsible_name.trim(),
        taskCode: args.task_code,
        cycle: args.cycle,
        messageKey: context.messageKey,
        now: toolNow(context),
        partiel: args.partiel === true,
        message: context.userText ?? null
      })), context, args.task_code);
    }

    if (name === 'cancel_my_reminder_preference') {
      if (
        !args ||
        !Number.isSafeInteger(args.preference_id) ||
        args.preference_id <= 0 ||
        Object.keys(args).length !== 1
      ) {
        return {
          error: 'Identifiant de préférence invalide.'
        };
      }

      return executeWrite(
        db,
        name,
        args,
        context,
        () => {
          const result = db.prepare(`
            UPDATE hk_reminder_preferences
            SET revoked_at = ?
            WHERE id = ?
              AND owner_jid = ?
              AND revoked_at IS NULL
          `).run(
            new Date().toISOString(),
            args.preference_id,
            context.ownerJid
          );

          return {
            cancelled: result.changes === 1,
            preference_id: args.preference_id,
            enforcement_active: enforcementActive()
          };
        }
      );
    }

    if (name === 'get_household_turns') {
      return householdTurns(db, args, context);
    }

    if (name === 'get_handbook_text') {
      return handbookText(db, args, context);
    }

    if (name === 'declare_turn_done') {
      if (fonctionEteinte(db, 'declarations')) return { error: TOOL_UNAVAILABLE };

      return declareTurnTool(db, name, args, context);
    }

    if (name === 'signal_turn_needed') {
      return signalTurnTool(db, name, args, context);
    }

    if (name === 'cancel_done_declaration') {
      return cancelDeclarationTool(db, name, args, context);
    }

    if (name === 'report_not_my_turn') {
      return reportNotMyTurnTool(db, name, args, context);
    }

    if (ABSENCE_TOOL_NAMES.includes(name)) {
      return absenceTool(db, name, args, context, { executeWrite, toolNow, parisTimestamp, parisDay });
    }

    if (DEMANDE_TOOL_NAMES.includes(name)) {
      return demandeTool(db, name, args, context, { executeWrite, toolNow });
    }

    if (name === UPCOMING_TOOL) {
      return prochainsRappelsTool(db, args, context);
    }

    if (PLANNING_TOOL_NAMES.includes(name)) {
      return planningTool(db, name, args, context, { executeWrite, toolNow, parisTimestamp, parisDay });
    }

    if (REMPLACEMENT_TOOL_NAMES.includes(name)) {
      return remplacementTool(db, name, args, context, { executeWrite, toolNow, parisTimestamp, parisDay });
    }

    if (name === 'search_history') {
      return searchHistoryTool(db, args, context);
    }

    // P14 et P15 : identité, conversation privée et interrupteur vérifiés par
    // l'outil ; le rapport reste dans le contexte, envoyé par le runtime.
    if (name === REPORT_TOOL) {
      return systemReportTool(db, args, context);
    }

    if (DECISION_TOOL_NAMES.includes(name)) {
      return decisionTool(db, name, args, context);
    }

    if (AGREEMENT_TOOL_NAMES.includes(name) || CLAIM_TOOL_NAMES.includes(name)) {
      return agreementTool(db, name, args, context);
    }

    return { error: 'Outil non autorisé.' };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'Opération indisponible.'
    };
  }
}
