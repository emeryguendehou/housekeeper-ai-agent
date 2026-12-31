/**
 * Transport des obligations (phase 6, étapes E6 et E8) : envoie les
 * livraisons préparées par engine/obligations_prepare.py (table additive
 * ob_delivery, clés ob: uniquement). C'est une « passe » de
 * productionOutboxSender.js, exécutée dans le même tick, APRÈS les
 * livraisons du grand ménage (nm_delivery) : elle ne les retarde jamais et
 * ne change rien à leur traitement. Mêmes garanties que le transport du
 * grand ménage :
 *
 * - fermé par défaut : interrupteur obligations.prepare ET interrupteur du message
 *   (shutters.reminders pour la veille, shutters.planning pour la
 *   répartition de la semaine) allumés en base, relus à chaque passage.
 *   Interrupteur éteint : la livraison reste planned, sans écriture ;
 *   Rappels des tours (étapes E7, E9, E10), mêmes règles, messages privés
 *   seulement : textiles et aspirateur d'entretien (turn_nudge,
 *   laundry.reminders et vacuum_regular.reminders), déséquilibre des
 *   poubelles et du lave-vaisselle (retard_alert, bins.retard et
 *   dishwasher.retard). L'état est recalculé à l'envoi sur le grand livre :
 *   tour pris depuis, retard remis à zéro, passage noté, samedi devenu
 *   inéligible = message écarté (state_changed). Au plus un message de
 *   déséquilibre par personne et par jour.
 * - mode = celui du transport (HOUSEKEEPER_DELIVERY_MODE : off, simulate,
 *   live), autorisations privé et groupe identiques ;
 * - fenêtre 10:00-21:00, heure « pas avant » stockée dans la livraison,
 *   jamais un jour passé (expiration), arrêt d'urgence delivery_paused ;
 * - écart de 10 minutes par destinataire, mesuré sur les envois réels des
 *   DEUX tables (nm_delivery et ob_delivery), le même jour ;
 * - réservation durable AVANT l'envoi, messageId généré d'avance ;
 *   exception à l'envoi = ambiguous, jamais de renvoi ; au démarrage,
 *   reserved devient ambiguous ;
 * - état revérifié à l'envoi (state_ref) : titulaire changé = écarté
 *   (state_changed) ; volets déjà faits = écarté (already_done) ;
 * - destinataire : identité configured ou verified, envoi privé autorisé,
 *   présentation faite (sauf l'administratrice, qui n'en reçoit pas) ; au plus 3 messages d'obligations par
 *   membre et par jour ; jamais plus d'un message par obligation, par
 *   personne et par jour ;
 * - une seule instance (bail ob_sender_lease) ;
 * - journal ob_delivery_log sans texte ni numéro ;
 * - pause demandée par une personne (noyau/demandes.js, fonction « demandes », éteinte par défaut) : ses messages
 *   privés sont écartés (motif pause), sauf accords et remplacements ; rappel demandé et message au groupe partent
 *   en lignes « agent_message », revérifiées sur la demande ;
 * - salutation et mentions ajoutées à l'envoi (greeting.js), le texte stocké
 *   reste inchangé.
 *
 * Toute erreur de cette passe est interceptée par l'appelant : elle ne peut
 * jamais empêcher les envois du grand ménage.
 */

import { basculeActive, toursDuMoteur } from './tours/lecture.js';
import {
  AGREEMENT_KINDS,
  AGREEMENT_OBLIGATION,
  AGREEMENTS_SWITCH,
  AGREEMENT_SUB_SWITCHES,
  agreementMessageProblem,
  agreementMessageSwitch,
  readAgreementsConfig
} from './agreements.js';
import { nomAdministratrice } from './foyer.js';
import { withDoneButtons } from './doneButtons.js';
import { greetDelivery, readParticipants } from './greeting.js';
import {
  INITIATIVE_CASES,
  INITIATIVE_KIND,
  INITIATIVE_OBLIGATION,
  INITIATIVE_SWITCH,
  caseOfKey,
  initiativeCapProblem,
  initiativeProblem,
  readInitiativeConfig,
  switchOfCase
} from './initiative.js';
import {
  KIND_RETARD_ALERT,
  KIND_TURN_NUDGE,
  cadenceReminder,
  calendarHolder,
  latestBaseline,
  loadBaselines,
  loadEvents,
  loadObligationConfig,
  loadOverrides,
  loadSentNudges,
  loadSwitches,
  loadVoidIds,
  parseDay,
  retardPosition,
  saturdayTurn
} from './obligations.js';
import { absencesPourCalcul } from './absencesFonction.js';
import { jourSansTour, problemeVacances, vacancesPourEnvoi } from './vacancesEnvoi.js';
import {
  INTERRUPTEUR_REMPLACANTS,
  KIND_GROUPE,
  OBLIGATION_REMPLACEMENT,
  REPLACEMENT_KINDS
} from './remplacementsConstantes.js';
import { replacementMessageProblem } from './remplacements.js';
import { planningQuestionsActives } from './absencesFonction.js';
import { KIND_PLANNING, OBLIGATION_PLANNING, planningMessageProblem } from './planningQuestions.js';
import { regroupementAllume } from './regroupement.js';
import {
  KIND_MESSAGE_AGENT, MOTIF_PAUSE, OBLIGATION_AGENT, demandesAllumees, noterEnvoi, problemeMessageAgent,
  reporterMessageGroupe, retenuParPause
} from './noyau/demandes.js';
import { MOTIF_CHOIX_DU_FOYER, choixDesVolets, voletsEcartes } from './reglesMessages.js';
import {
  KIND_PARTIEL,
  KIND_RELANCE,
  KINDS_JOUR_MEME,
  MOTIF_ABSENT,
  MOTIF_CRENEAU_SUIVANT,
  MOTIF_RELANCES_DU_JOUR,
  OBLIGATION_ASPIRATEUR,
  aspirateurJourMemeAllume,
  creneauSuivantAtteint,
  etapeDe,
  membreAbsent,
  partielProblem,
  relanceDuTourExiste,
  relanceProblem
} from './aspirateurJourMeme.js';

// Type de message -> suffixe de l'interrupteur de l'obligation. turn_nudge
// (rappel d'un tour : textiles, aspirateur d'entretien) : <obligation>.reminders ;
// retard_alert (déséquilibre, poubelles et lave-vaisselle) : <obligation>.retard.
export const OBLIGATION_KINDS = Object.freeze({
  calendar_reminder: 'reminders',
  weekly_planning: 'planning',
  turn_nudge: 'reminders',
  retard_alert: 'retard',
  // E02 story 2.7 : relances du jour et rappels d'un passage partiel de l'aspirateur d'entretien.
  // Soumis en plus à la fonction aspirateur_jour_meme.
  [KIND_RELANCE]: 'reminders',
  [KIND_PARTIEL]: 'reminders'
});

// Obligations gérées par type de message.
export const KIND_OBLIGATIONS = Object.freeze({
  calendar_reminder: Object.freeze(['shutters']),
  weekly_planning: Object.freeze(['shutters']),
  turn_nudge: Object.freeze(['laundry', 'vacuum_regular']),
  retard_alert: Object.freeze(['bins', 'dishwasher']),
  [KIND_RELANCE]: Object.freeze([OBLIGATION_ASPIRATEUR]),
  [KIND_PARTIEL]: Object.freeze([OBLIGATION_ASPIRATEUR])
});

export const SUPPORTED_OBLIGATIONS = Object.freeze(
  [...new Set(Object.values(KIND_OBLIGATIONS).flat())]
);

// Ces messages sont privés, jamais dans le groupe : le retard d'un colocataire
// n'est jamais montré aux autres.
export const PRIVATE_ONLY_KINDS = Object.freeze([KIND_TURN_NUDGE, KIND_RETARD_ALERT, KIND_RELANCE, KIND_PARTIEL]);

// F7a et F8a (phase 6d) : messages d'échange (demande, résultat) et initiatives
// du bot. Toujours privés, jamais dans le groupe. Leurs interrupteurs ne
// suivent pas le schéma <obligation>.<suffixe> : initiative et
// initiative.<cas> pour les initiatives, agreements et agreements.shutters
// pour les échanges de volets.
export const EXTRA_KIND_OBLIGATIONS = Object.freeze({
  [INITIATIVE_KIND]: Object.freeze([INITIATIVE_OBLIGATION]),
  agreement_request: Object.freeze([AGREEMENT_OBLIGATION]),
  agreement_result: Object.freeze([AGREEMENT_OBLIGATION])
});
export const EXTRA_KINDS = Object.freeze(Object.keys(EXTRA_KIND_OBLIGATIONS));

// E04 T3 : recherche d'un remplaçant. Les messages à une personne sont privés ; seul replacement_group va dans le
// groupe (la question quand personne n'a dit oui, puis la fin si le groupe a été sollicité). Interrupteur
// replacement.search ; revérifiés à l'envoi par replacementMessageProblem. Hors du plafond quotidien des
// obligations (une demande ne doit pas être perdue derrière un rappel), l'écart de dix minutes reste.
export const REPLACEMENT_KIND_OBLIGATIONS = Object.freeze(Object.fromEntries(
  REPLACEMENT_KINDS.map((kind) => [kind, Object.freeze([OBLIGATION_REMPLACEMENT])])
));
export { REPLACEMENT_KINDS };
// Ré-exporté pour le transport : un jour de silence des fêtes, seuls ces types partent (réponses à une
// demande d'échange de la personne), voir pass(db, today, { seulement }).
export { AGREEMENT_KINDS };
export const MASTER_SWITCH = 'obligations.prepare';
export const INTRO_EXCLUDED = Object.freeze(['Alex']);
export const DEFAULT_DAILY_CAP = 3;

// Sentinelle interne : les messages d'échange et d'initiative n'ont pas d'état
// attendu calculé par expectedState (revalidés par leur propre module).
class SkipState extends Error {}

const LEASE_MS = 3 * 60 * 1000;
const MAX_BODY = 1500;
const WEEK_LENGTH = 7;

const REQUIRED_TABLES = [
  'ob_delivery', 'ob_delivery_log', 'ob_sender_lease', 'ob_switches',
  'ob_events', 'ob_event_voids', 'ob_calendar_overrides',
  'nm_delivery', 'hk_settings', 'hk_member_identity', 'members'
];

// ============================================================
// RÈGLES PURES (jumelles de engine/obligations_prepare.py)
// ============================================================

export function switchOf(obligation, kind) {
  const suffix = OBLIGATION_KINDS[kind];

  if (!suffix) throw new Error('Type de message inconnu.');

  return `${obligation}.${suffix}`;
}

// Jour calendaire + n jours (aucun décalage d'heure d'été : midi UTC).
export function addDays(day, count) {
  const parsed = new Date(`${parseDay(day)}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + count);

  return parsed.toISOString().slice(0, 10);
}

export function eveStateRef(holder, scheduled) {
  return `${holder}|${scheduled}`;
}

export function weekStateRef(holders) {
  return holders.join(',');
}

// Jours de la semaine annoncée un dimanche : lundi à dimanche (J+1 à J+7).
export function weekDays(deliveryDay) {
  return Array.from({ length: WEEK_LENGTH }, (_, i) => addDays(deliveryDay, i + 1));
}

// État attendu d'une livraison d'après le grand livre : { stateRef, holder }
// ou null si le type n'est pas géré. holder : titulaire du jour visé (veille).
//
// Troisième argument : la liste des remplacements (volets, comme avant) ou
// un objet de contexte { overrides, events, voided, baselines, memberName,
// reminders } pour les rappels des tours. null : l'état attendu n'existe plus (samedi
// devenu inéligible, aucun rappel dû, retard sous le seuil).
export function expectedState(config, row, context = []) {
  const ctx = Array.isArray(context) ? { overrides: context } : (context || {});
  const overrides = ctx.overrides ?? [];

  if (row.kind === KIND_TURN_NUDGE) {
    const spec = config.obligations[row.obligation];

    if (spec?.saturday_rotation) {
      const turn = saturdayTurn(config, row.obligation, row.delivery_day, ctx.moteur ?? null);

      if (!turn.eligible) return null;

      return {
        stateRef: `${turn.holder}|${row.delivery_day}`, holder: turn.holder, target: null
      };
    }

    if (spec?.cadence) {
      const { after, since } = latestBaseline(ctx.baselines ?? [], row.obligation);
      const due = cadenceReminder(
        config, row.obligation, ctx.events ?? [], ctx.voided ?? [], after, row.delivery_day,
        ctx.reminders ?? [], since, ctx.moteur ?? null
      );

      if (!due) return null;

      return { stateRef: due.state_ref, holder: due.holder, target: null };
    }

    return null;
  }

  if (row.kind === KIND_RETARD_ALERT) {
    if (!config.retard.alert_obligations.includes(row.obligation) || !ctx.memberName) {
      return null;
    }

    const position = retardPosition(
      config, row.obligation, ctx.memberName, ctx.events ?? [], ctx.voided ?? [],
      ctx.baselines ?? [], row.delivery_day, ctx.absences ?? []
    );

    if (position.absent || position.level < (config.retard.thresholds?.[row.obligation] ?? config.retard.threshold)) return null;

    return { stateRef: position.stateRef, holder: ctx.memberName, target: null };
  }

  if (row.kind === 'calendar_reminder') {
    const target = addDays(row.delivery_day, 1);
    const cal = calendarHolder(config, row.obligation, target, overrides);

    return {
      stateRef: eveStateRef(cal.holder, cal.scheduled),
      holder: cal.holder,
      target
    };
  }

  if (row.kind === 'weekly_planning') {
    // Vacances (E04 T5) : un jour sans tour est omis du planning (texte vide, comme engine/obligations_prepare.py).
    const holders = weekDays(row.delivery_day)
      .map((day) => (jourSansTour(ctx.vacances, day) ? '' : calendarHolder(config, row.obligation, day, overrides).holder));

    return { stateRef: weekStateRef(holders), holder: null, target: null };
  }

  return null;
}

// ============================================================
// FABRIQUE
// ============================================================

// helpers : fonctions du transport de production (évite un import
// circulaire) : parisParts, inWindow, newMessageId, transaction, paused,
// deliveryStatuses, phoneJid.
export function createObligationOutbox({
  env,
  options,
  gapMs,
  groupJid,
  sendMessage,
  isConnected,
  clock,
  sleep,
  spacingMs,
  instanceId,
  log,
  helpers,
  groupParticipants = null,
  configFile = undefined,
  // P16 : envois du groupe d'une autre file (annonce), pour l'espacement.
  extraPrior = () => [],
  // E02 story 2.6 : une ligne qui attend le reste de son moment pour partir en un seul message (regroupement). Appelée
  // dans pass avant l'écart entre messages ; retourne null (la ligne peut partir) ou { reason } (elle reste planned, sans
  // écriture). Par défaut : jamais d'attente, comportement d'avant.
  holdFor = () => null,
  // Agent proactif (noyau/retenue.js) : une ligne d'une cible « actif » attend la décision de la boucle, 30 minutes
  // au plus. Appelée dans pass avant holdFor et sous verrou dans deliver ; null (la ligne peut partir) ou { reason }. Par
  // défaut : jamais d'attente, comportement d'avant.
  agentHold = () => null
}) {
  const enabled = options.mode !== 'off';
  const simulated = new Set();
  const deferred = new Set();
  let startupDone = false;

  const {
    parisParts, inWindow, newMessageId, transaction, paused,
    deliveryStatuses, phoneJid
  } = helpers;

  function tablePresent(db, name) {
    return Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(name));
  }

  function tablesReady(db) {
    return REQUIRED_TABLES.every((name) => tablePresent(db, name));
  }

  function addLog(db, key, event, reason, nowIso) {
    db.prepare(`
      INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at)
      VALUES (?, ?, ?, ?)
    `).run(key, event, reason ?? null, nowIso);
  }

  function noteDeferred(row, hold) {
    const tag = `${row.delivery_key}|${hold.reason}`;

    if (deferred.has(tag)) return;

    deferred.add(tag);
    log('envoi différé (obligations)', {
      key: row.delivery_key, kind: row.kind, reason: hold.reason
    });
  }

  function acquireLease(db, now) {
    return transaction(db, () => {
      const lease = db.prepare(
        'SELECT instance_id, expires_at FROM ob_sender_lease WHERE id = 1'
      ).get();

      if (
        lease &&
        lease.instance_id !== instanceId &&
        new Date(lease.expires_at).getTime() > now.getTime()
      ) {
        return false;
      }

      const expires = new Date(now.getTime() + LEASE_MS).toISOString();

      db.prepare(`
        INSERT INTO ob_sender_lease (id, instance_id, expires_at)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          instance_id = excluded.instance_id,
          expires_at = excluded.expires_at
      `).run(instanceId, expires);

      return true;
    });
  }

  // Au démarrage : une livraison réservée n'a peut-être pas été envoyée.
  function startup(db, nowIso) {
    if (!enabled || startupDone) return [];

    if (!tablesReady(db)) return [];

    const recovered = transaction(db, () => {
      const rows = db.prepare(
        `SELECT delivery_key FROM ob_delivery WHERE status = 'reserved'`
      ).all();

      for (const row of rows) {
        db.prepare(`
          UPDATE ob_delivery
          SET status = 'ambiguous', status_reason = 'interrupted',
              updated_at = ?
          WHERE delivery_key = ? AND status = 'reserved'
        `).run(nowIso, row.delivery_key);

        addLog(db, row.delivery_key, 'ambiguous', 'interrupted', nowIso);
      }

      return rows.map((row) => row.delivery_key);
    });

    startupDone = true;

    for (const key of recovered) {
      log('envoi interrompu, marqué ambiguous (obligations)', { key });
    }

    return recovered;
  }

  function expirePast(db, today, nowIso) {
    if (!enabled || !tablesReady(db)) return 0;

    return transaction(db, () => {
      const rows = db.prepare(`
        SELECT * FROM ob_delivery
        WHERE status = 'planned' AND delivery_day < ?
      `).all(today);
      let expirees = 0;

      for (const row of rows) {
        // Message au groupe demandé et pas parti (fonction demandes) : reporté, pas expiré.
        if (reporterMessageGroupe(db, row, today, nowIso)) continue;

        expirees += 1;
        db.prepare(`
          UPDATE ob_delivery
          SET status = 'expired', status_reason = 'day_passed', updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(nowIso, row.delivery_key);

        addLog(db, row.delivery_key, 'expired', 'day_passed', nowIso);
      }

      return expirees;
    });
  }

  // Envois d'obligations du même jour pour le même destinataire, vus du
  // transport du grand ménage : sert à espacer ses propres messages. Un
  // envoi ambigu ou réservé compte comme parti à son heure de réservation,
  // pour l'espacement seulement : il ne bloque jamais le grand ménage.
  function priorForNm(db, row) {
    if (!enabled) return [];

    try {
      if (!tablePresent(db, 'ob_delivery')) return [];

      const group = row.audience === 'group';
      const rows = group
        ? db.prepare(`
            SELECT status, sent_at, reserved_at, updated_at FROM ob_delivery
            WHERE delivery_day = ? AND audience = 'group'
              AND status IN ('sent', 'ambiguous', 'reserved')
          `).all(row.delivery_day)
        : db.prepare(`
            SELECT status, sent_at, reserved_at, updated_at FROM ob_delivery
            WHERE delivery_day = ? AND audience = 'member' AND member_id = ?
              AND status IN ('sent', 'ambiguous', 'reserved')
          `).all(row.delivery_day, row.member_id);

      return rows.map((entry) => ({
        status: 'sent',
        sent_at: entry.status === 'sent'
          ? entry.sent_at
          : (entry.reserved_at ?? entry.updated_at)
      }));
    } catch {
      return [];
    }
  }

  // Écart avec les messages déjà traités le même jour pour le même
  // destinataire, dans les deux tables. Même règle prudente que le
  // transport du grand ménage : un message précédent ambigu ou réservé ne
  // libère pas le suivant ; heure illisible : fermé.
  function recipientHold(db, row, now) {
    if (gapMs <= 0) return null;

    const group = row.audience === 'group';
    const prior = [...extraPrior(db, row)];

    for (const table of ['nm_delivery', 'ob_delivery']) {
      const found = group
        ? db.prepare(`
            SELECT status, sent_at FROM ${table}
            WHERE delivery_day = ? AND delivery_key != ? AND audience = 'group'
              AND status IN ('sent', 'ambiguous', 'reserved')
          `).all(row.delivery_day, row.delivery_key)
        : db.prepare(`
            SELECT status, sent_at FROM ${table}
            WHERE delivery_day = ? AND delivery_key != ?
              AND audience = 'member' AND member_id = ?
              AND status IN ('sent', 'ambiguous', 'reserved')
          `).all(row.delivery_day, row.delivery_key, row.member_id);

      prior.push(...found);
    }

    let latest = null;

    for (const entry of prior) {
      if (entry.status !== 'sent') return { reason: 'previous_unresolved' };

      const sentAt = typeof entry.sent_at === 'string' &&
        /(Z|[+-]\d{2}:\d{2})$/.test(entry.sent_at)
        ? Date.parse(entry.sent_at)
        : NaN;

      if (!Number.isFinite(sentAt)) {
        return { reason: 'previous_time_unreadable' };
      }

      latest = latest === null ? sentAt : Math.max(latest, sentAt);
    }

    if (latest !== null && now.getTime() < latest + gapMs) {
      return { reason: 'recipient_gap' };
    }

    return null;
  }

  function loadConfig() {
    return configFile ? loadObligationConfig(configFile) : loadObligationConfig();
  }

  // Interrupteurs lus sous verrou : { master, kinds: Set }.
  function activeKinds(db) {
    const switches = loadSwitches(db);

    if (switches[MASTER_SWITCH] !== true) return { master: false, kinds: new Set() };

    const kinds = new Set(
      Object.keys(OBLIGATION_KINDS)
        .filter((kind) => KIND_OBLIGATIONS[kind]
          .some((obligation) => switches[switchOf(obligation, kind)] === true))
    );

    // F8a : l'interrupteur maître et au moins un cas allumés.
    if (switches[INITIATIVE_SWITCH] === true &&
        INITIATIVE_CASES.some((name) => switches[switchOfCase(name)] === true)) {
      kinds.add(INITIATIVE_KIND);
    }

    // F7a, F7b, C3 : échanges, au moins un sous-interrupteur allumé. Chaque
    // message est ensuite soumis à celui de son type de demande.
    if (switches[AGREEMENTS_SWITCH] === true && AGREEMENT_SUB_SWITCHES.some((name) => switches[name] === true)) {
      for (const kind of AGREEMENT_KINDS) kinds.add(kind);
    }

    // E04 T3 : recherche d'un remplaçant, l'interrupteur maître et la fonction remplacants allumés.
    if (switches[INTERRUPTEUR_REMPLACANTS] === true) {
      for (const kind of REPLACEMENT_KINDS) kinds.add(kind);
    }

    // Rappels demandés et messages au groupe (noyau/demandes.js) : fonction « demandes » allumée.
    if (demandesAllumees(db)) kinds.add(KIND_MESSAGE_AGENT);

    // E11 : question de planning, fonction planning_questions (avec planning_appris) allumée.
    if (planningQuestionsActives(db)) kinds.add(KIND_PLANNING);

    return { master: true, kinds, switches };
  }

  function dailyCap(config) {
    const cap = config?.send_windows?.max_messages_per_member_per_day;

    return Number.isInteger(cap) && cap >= 1 ? cap : DEFAULT_DAILY_CAP;
  }

  // Contrôles d'une livraison (sous verrou) ; { jid } ou { skip } ou
  // { wait } (interrupteur éteint : reste planned, sans écriture).
  // messageId : identifiant du message regroupé en cours de composition (E02 story 2.6) ; les lignes déjà réservées pour
  // ce message ne comptent pas contre le plafond quotidien, le message compte pour un.
  function check(db, row, today, now = clock(), { messageId = null } = {}) {
    if (!row.delivery_key.startsWith('ob:')) return { skip: 'not_obligation_key' };

    const extra = EXTRA_KINDS.includes(row.kind);
    const replacement = REPLACEMENT_KINDS.includes(row.kind);
    // Rappel demandé et message au groupe : revérifiés sur la demande (noyau/demandes.js).
    const agent = row.kind === KIND_MESSAGE_AGENT;

    // Question de planning (E11) : privée, revérifiée par planningMessageProblem.
    const planning = row.kind === KIND_PLANNING;

    if (!agent && !extra && !replacement && !planning && !OBLIGATION_KINDS[row.kind]) return { skip: 'kind_not_supported' };

    if (planning && (row.audience !== 'member' || row.member_id === null)) return { skip: 'invalid_audience' };

    if (planning) {
      if (row.obligation !== OBLIGATION_PLANNING) return { skip: 'obligation_not_supported' };
    } else if (agent
      ? row.obligation !== OBLIGATION_AGENT
      : !(replacement ? REPLACEMENT_KIND_OBLIGATIONS : (extra ? EXTRA_KIND_OBLIGATIONS : KIND_OBLIGATIONS))[row.kind]
        .includes(row.obligation)) {
      return { skip: 'obligation_not_supported' };
    }

    if (agent && (row.audience === 'group') !== (row.member_id === null)) return { skip: 'invalid_audience' };

    // Recherche d'un remplaçant : la question du groupe va dans le groupe, tout le reste est privé.
    if (replacement) {
      const groupe = row.kind === KIND_GROUPE;

      if (groupe ? (row.audience !== 'group' || row.member_id !== null) : (row.audience !== 'member' || row.member_id === null)) {
        return { skip: 'invalid_audience' };
      }
    }

    // Initiatives et échanges : privés seulement, quoi que dise la ligne.
    if (extra && (row.audience !== 'member' || row.member_id === null)) {
      return { skip: 'invalid_audience' };
    }

    // Rappels des tours et déséquilibre : privés seulement, jamais dans le
    // groupe, quoi que dise la ligne.
    if (
      PRIVATE_ONLY_KINDS.includes(row.kind) &&
      (row.audience !== 'member' || row.member_id === null)
    ) {
      return { skip: 'invalid_audience' };
    }

    if (row.delivery_day !== today) return { skip: 'not_today' };

    if (
      typeof row.body !== 'string' || !row.body.trim() ||
      row.body.length > MAX_BODY || row.body.includes(':')
    ) {
      return { skip: 'invalid_body' };
    }

    const active = activeKinds(db);

    if (!active.master || !active.kinds.has(row.kind)) return { wait: 'switch_off' };

    if (row.kind === INITIATIVE_KIND) {
      const name = caseOfKey(row.delivery_key);

      if (!INITIATIVE_CASES.includes(name)) return { skip: 'kind_not_supported' };

      if (!active.switches[switchOfCase(name)]) return { wait: 'switch_off' };
    } else if (replacement) {
      if (active.switches[INTERRUPTEUR_REMPLACANTS] !== true) return { wait: 'switch_off' };
    } else if (!agent && !extra && !planning && !active.switches[switchOf(row.obligation, row.kind)]) {
      return { wait: 'switch_off' };
    } else if (extra) {
      // Échanges : sous-interrupteur du type de la demande éteint.
      const name = agreementMessageSwitch(db, row);

      if (name && active.switches[name] !== true) return { wait: 'switch_off' };
    }

    // E02 story 2.7 : les relances et rappels de partiel attendent la fonction aspirateur_jour_meme (éteinte : rien ne part).
    if (KINDS_JOUR_MEME.includes(row.kind) && !aspirateurJourMemeAllume(db)) return { wait: 'switch_off' };

    // E02 story 2.7 : le message « final » du lendemain n'est plus envoyé quand le tour a eu ses relances du jour (au moins
    // une relance de ce tour a été préparée, quel que soit son sort, même si la fonction est éteinte depuis : jamais quatre
    // messages). Un tour sans relance (fonction allumée en cours de tour, premier message tardif) garde son message final.
    // Le tour raté ne change pas (règle des tours).
    if (
      row.kind === KIND_TURN_NUDGE && row.obligation === OBLIGATION_ASPIRATEUR &&
      etapeDe(row.state_ref) === 'final' && relanceDuTourExiste(db, row)
    ) {
      return { skip: MOTIF_RELANCES_DU_JOUR };
    }

    // E02 story 2.6 : choix du foyer pour les volets (messages.volets). Le planning de la semaine ou le message de la
    // veille est écarté selon la règle, seulement fonction regroupement allumée ; règle absente : les deux, comme avant.
    if ((row.kind === 'weekly_planning' || row.kind === 'calendar_reminder') && regroupementAllume(db) &&
      voletsEcartes(choixDesVolets(db, today), row.kind)) {
      return { skip: MOTIF_CHOIX_DU_FOYER };
    }

    let config;

    try {
      config = loadConfig();
    } catch {
      return { skip: 'config_error' };
    }

    let expected;
    let initiativeConfig = null;

    if (planning) {
      try {
        const problem = planningMessageProblem(db, row);

        if (problem) return { skip: problem };
      } catch {
        return { skip: 'state_error' };
      }

      expected = { stateRef: row.state_ref, holder: null, target: null };
    } else if (replacement) {
      try {
        const problem = replacementMessageProblem(db, row);

        if (problem) return { skip: problem };
      } catch {
        return { skip: 'state_error' };
      }

      expected = { stateRef: row.state_ref, holder: null, target: null };
    } else if (agent) {
      try {
        const problem = problemeMessageAgent(db, row);

        if (problem) return { skip: problem };
      } catch {
        return { skip: 'state_error' };
      }

      expected = { stateRef: row.state_ref, holder: null, target: null };
    } else if (extra) {
      try {
        if (row.kind === INITIATIVE_KIND) {
          initiativeConfig = readInitiativeConfig();

          if (!initiativeConfig) return { skip: 'config_error' };

          const problem = initiativeProblem(db, row, today, initiativeConfig);

          if (problem) return { skip: problem };
        } else {
          const problem = agreementMessageProblem(db, row, now);

          if (problem) return { skip: problem };
        }
      } catch {
        return { skip: 'state_error' };
      }

      expected = { stateRef: row.state_ref, holder: null, target: null };
    }

    if (row.kind === KIND_PARTIEL) {
      try {
        const problem = partielProblem(db, row);

        if (problem) return { skip: problem };
      } catch {
        return { skip: 'state_error' };
      }

      expected = { stateRef: row.state_ref, holder: null, target: null };
    }

    try {
      if (extra || replacement || agent || planning || row.kind === KIND_PARTIEL) throw new SkipState();

      const context = { overrides: loadOverrides(db), vacances: vacancesPourEnvoi(db, today) };

      if (PRIVATE_ONLY_KINDS.includes(row.kind)) {
        // Les rappels des tours se vérifient sur le grand livre, relu ici.
        context.events = loadEvents(db);
        context.voided = loadVoidIds(db);
        context.baselines = loadBaselines(db);
        context.reminders = loadSentNudges(db);
        context.moteur = toursDuMoteur(db);
        context.absences = absencesPourCalcul(db);
        context.memberName = db.prepare('SELECT name FROM members WHERE id = ?')
          .get(row.member_id)?.name;
      }

      // Une relance se vérifie comme le rappel du tour dont elle suit le premier message (même état attendu).
      expected = expectedState(config, row.kind === KIND_RELANCE ? { ...row, kind: KIND_TURN_NUDGE } : row, context);
    } catch (error) {
      if (!(error instanceof SkipState)) return { skip: 'state_error' };
    }

    if (!expected || expected.stateRef !== row.state_ref) {
      return { skip: 'state_changed' };
    }

    if (row.kind === 'calendar_reminder') {
      basculeActive(db);

      const done = db.prepare(`
        SELECT 1 FROM ob_events
        WHERE obligation = ? AND action = 'done' AND day = ?
          AND id NOT IN (SELECT event_id FROM ob_event_voids)
        LIMIT 1
      `).get(row.obligation, expected.target);

      if (done) return { skip: 'already_done' };
    }

    if (row.audience === 'group') {
      if (row.member_id !== null) return { skip: 'invalid_audience' };

      return { jid: groupJid };
    }

    const member = db.prepare(`
      SELECT m.name, m.whatsapp_id, m.active,
             i.status, i.private_delivery_enabled, i.intro_sent_at
      FROM members AS m
      JOIN hk_member_identity AS i ON i.member_id = m.id
      WHERE m.id = ?
    `).get(row.member_id);

    if (!member || member.active !== 1) return { skip: 'member_inactive' };

    // E04 T5 (fonction « vacances ») : aucun message à une personne absente ce jour-là, quel que soit le type ; aucun
    // message spontané ni relance un jour sans tour. Fonction éteinte : null, rien ne change.
    const vacances = problemeVacances(db, row, member.name, today, {
      veille: 'calendar_reminder',
      spontanes: ['calendar_reminder', KIND_TURN_NUDGE, KIND_RETARD_ALERT, INITIATIVE_KIND, KIND_PLANNING, ...KINDS_JOUR_MEME]
    });

    if (vacances) return { skip: vacances };

    // Pause demandée par la personne (fonction « demandes ») : écarté, jamais marqué envoyé. Accords et
    // remplacements passent.
    if (retenuParPause(db, row, today)) return { skip: MOTIF_PAUSE };

    if (
      (row.kind === 'calendar_reminder' || row.kind === KIND_TURN_NUDGE || row.kind === KIND_RELANCE) &&
      member.name !== expected.holder
    ) {
      return { skip: 'state_changed' };
    }

    // E02 story 2.7 : la relance suit un premier message parti ; relance et partiel ne partent pas à une personne absente.
    if (KINDS_JOUR_MEME.includes(row.kind)) {
      try {
        // Après une coupure, deux messages du même tour ne partent pas à dix minutes d'écart : le créneau suivant est
        // atteint, le message qui précède est écarté.
        const problem = (creneauSuivantAtteint(db, row, now) ? MOTIF_CRENEAU_SUIVANT : null) ??
          (row.kind === KIND_RELANCE ? relanceProblem(db, row) : null) ??
          (membreAbsent(db, member.name, today) ? MOTIF_ABSENT : null);

        if (problem) return { skip: problem };
      } catch {
        return { skip: 'state_error' };
      }
    }

    if (!deliveryStatuses.includes(member.status)) {
      return { skip: 'identity_not_usable' };
    }

    if (member.private_delivery_enabled !== 1) {
      return { skip: 'private_delivery_disabled' };
    }

    if (!phoneJid.test(member.whatsapp_id || '')) return { skip: 'invalid_number' };

    if (member.name !== nomAdministratrice(db, INTRO_EXCLUDED[0]) && !member.intro_sent_at) {
      return { skip: 'not_introduced' };
    }

    // Jamais plus d'un message par obligation, par personne et par jour, sauf
    // les échanges (plusieurs demandes possibles) et les initiatives (plafond
    // propre ci-dessous).
    // Les relances et rappels de partiel (E02 story 2.7) sont des messages de plus du même tour : ils ne comptent pas ici.
    const twin = extra || replacement || agent || KINDS_JOUR_MEME.includes(row.kind) ? null : db.prepare(`
      SELECT 1 FROM ob_delivery
      WHERE obligation = ? AND member_id = ? AND delivery_day = ?
        AND delivery_key != ?
        AND kind NOT IN ('turn_relance', 'turn_partial')
        AND status IN ('sent', 'ambiguous', 'reserved')
      LIMIT 1
    `).get(row.obligation, row.member_id, row.delivery_day, row.delivery_key);

    if (twin) return { skip: 'duplicate_today' };

    // Au plus un message de déséquilibre par personne et par jour, toutes
    // obligations confondues : l'autre est repréparé le lendemain.
    if (row.kind === KIND_RETARD_ALERT) {
      const other = db.prepare(`
        SELECT 1 FROM ob_delivery
        WHERE kind = ? AND member_id = ? AND delivery_day = ?
          AND delivery_key != ?
          AND status IN ('sent', 'ambiguous', 'reserved')
        LIMIT 1
      `).get(KIND_RETARD_ALERT, row.member_id, row.delivery_day, row.delivery_key);

      if (other) return { skip: 'retard_once_per_day' };
    }

    // Initiatives : 1 par jour et 3 sur 7 jours glissants par personne.
    if (row.kind === INITIATIVE_KIND) {
      const reason = initiativeCapProblem(db, row, initiativeConfig);

      if (reason) return { skip: reason };
    }

    // E04 T3 : hors du plafond des obligations, l'écart de dix minutes entre deux messages reste (recipientHold).
    // E02 story 2.7 : de même pour les relances et rappels de partiel (trois messages au plus par tour, comptés à part).
    // Un rappel demandé par la personne ne se perd pas non plus derrière le plafond (l'écart de dix minutes reste).
    if (replacement || agent || KINDS_JOUR_MEME.includes(row.kind)) return { jid: member.whatsapp_id };

    // Échanges : plafond propre, hors du plafond des obligations (une demande
    // ne doit pas être perdue derrière un rappel).
    if (AGREEMENT_KINDS.includes(row.kind)) {
      const own = db.prepare(`
        SELECT COUNT(*) AS n FROM ob_delivery
        WHERE member_id = ? AND delivery_day = ? AND delivery_key != ?
          AND kind IN ('agreement_request', 'agreement_result')
          AND status IN ('sent', 'ambiguous', 'reserved')
      `).get(row.member_id, row.delivery_day, row.delivery_key).n;

      if (own >= readAgreementsConfig().config.max_messages_per_member_per_day) {
        return { skip: 'agreement_daily_cap' };
      }

      return { jid: member.whatsapp_id };
    }

    // Un message regroupé (E02 story 2.6, lignes qui partagent un message_id) compte pour 1 ; sans regroupement les
    // identifiants sont uniques et le compte est celui des lignes.
    // Les lignes du message regroupé en cours (même message_id) ne sont pas comptées : le message compte pour un.
    const count = db.prepare(`
      SELECT COUNT(DISTINCT COALESCE(message_id, delivery_key)) AS n FROM ob_delivery
      WHERE member_id = ? AND delivery_day = ? AND delivery_key != ?
        AND kind NOT IN ('agreement_request', 'agreement_result', 'replacement_request',
          'replacement_group', 'replacement_result', 'replacement_closed', 'turn_relance', 'turn_partial', 'agent_message')
        AND status IN ('sent', 'ambiguous', 'reserved')
        AND (? IS NULL OR message_id IS NULL OR message_id != ?)
    `).get(row.member_id, row.delivery_day, row.delivery_key, messageId, messageId).n;

    if (count >= dailyCap(config)) return { skip: 'daily_cap' };

    return { jid: member.whatsapp_id };
  }

  function candidates(db, today, now, kinds) {
    const time = parisParts(now).time;
    const rows = db.prepare(`
      SELECT * FROM ob_delivery
      WHERE status = 'planned' AND delivery_day = ?
      ORDER BY
        CASE audience WHEN 'group' THEN 0 ELSE 1 END,
        COALESCE(member_id, 0), priority, delivery_key
    `).all(today);

    return rows.filter((row) => (
      kinds.has(row.kind) &&
      (row.audience === 'group' ? options.groupEnabled : options.privateEnabled) &&
      typeof row.not_before === 'string' && time >= row.not_before
    ));
  }

  async function deliver(db, row, today) {
    // Lus avant la réservation, pour les mentions ; jamais bloquant.
    const participants = options.mode === 'live' && row.audience === 'group'
      ? await readParticipants(groupParticipants)
      : null;
    const now = clock();
    const nowIso = now.toISOString();
    const messageId = newMessageId();

    const decision = transaction(db, () => {
      const current = db.prepare(
        'SELECT * FROM ob_delivery WHERE delivery_key = ?'
      ).get(row.delivery_key);

      if (!current || current.status !== 'planned') return { gone: true };

      if (parisParts(now).time < current.not_before) return { early: true };

      const holdAgent = agentHold(db, current, now);

      if (holdAgent) return { held: holdAgent };

      const hold = recipientHold(db, current, now);

      if (hold) return { held: hold };

      const result = check(db, current, today, now);

      if (result.wait) return { waiting: result.wait };

      if (options.mode === 'simulate') {
        const action = result.skip || 'send';
        const tag = `${current.delivery_key}|${action}`;
        const fresh = !simulated.has(tag);

        if (fresh) {
          simulated.add(tag);
          addLog(
            db, current.delivery_key, 'simulated',
            result.skip ? `would_skip:${result.skip}` : 'would_send', nowIso
          );
        }

        return { simulated: true, fresh, skip: result.skip };
      }

      if (result.skip) {
        db.prepare(`
          UPDATE ob_delivery
          SET status = 'skipped', status_reason = ?, updated_at = ?
          WHERE delivery_key = ? AND status = 'planned'
        `).run(result.skip, nowIso, current.delivery_key);

        addLog(db, current.delivery_key, 'skipped', result.skip, nowIso);

        return { skip: result.skip };
      }

      // Réservation durable avant l'envoi.
      db.prepare(`
        UPDATE ob_delivery
        SET status = 'reserved', message_id = ?, reserved_at = ?, updated_at = ?
        WHERE delivery_key = ? AND status = 'planned'
      `).run(messageId, nowIso, nowIso, current.delivery_key);

      addLog(db, current.delivery_key, 'reserved', null, nowIso);

      // Salutation et mentions à l'envoi : le texte stocké ne change pas.
      return {
        jid: result.jid,
        row: current,
        // P19 : boutons sur les rappels privés (interrupteur buttons.done).
        content: withDoneButtons(db, current, 'ob_delivery',
          greetDelivery(db, current, participants), { now })
      };
    });

    const meta = { key: row.delivery_key, kind: row.kind };

    if (decision.gone) return 'gone';
    if (decision.early) return 'early';
    if (decision.waiting) return 'waiting';

    if (decision.held) {
      noteDeferred(row, decision.held);
      return 'held';
    }

    if (decision.simulated) {
      if (decision.fresh) {
        log(
          decision.skip
            ? 'simulation, envoi écarté (obligations)'
            : 'simulation, envoi (obligations)',
          { ...meta, reason: decision.skip || null }
        );
      }

      return decision.fresh ? 'simulated' : 'simulated_again';
    }

    if (decision.skip) {
      log('livraison écartée (obligations)', { ...meta, reason: decision.skip });
      return 'skipped';
    }

    try {
      await sendMessage(decision.jid, decision.content, { messageId });
    } catch (error) {
      const reason = `send_error:${error?.name || 'Error'}`;

      try {
        transaction(db, () => {
          db.prepare(`
            UPDATE ob_delivery
            SET status = 'ambiguous', status_reason = ?, updated_at = ?
            WHERE delivery_key = ? AND status = 'reserved'
          `).run(reason, clock().toISOString(), row.delivery_key);

          addLog(db, row.delivery_key, 'ambiguous', reason, clock().toISOString());
        });
      } catch {
        // Reste reserved : passera ambiguous au prochain démarrage.
      }

      log('envoi non confirmé, aucun renvoi (obligations)', { ...meta, reason });
      return 'ambiguous';
    }

    const sentIso = clock().toISOString();

    transaction(db, () => {
      db.prepare(`
        UPDATE ob_delivery
        SET status = 'sent', sent_at = ?, updated_at = ?
        WHERE delivery_key = ? AND status = 'reserved'
      `).run(sentIso, sentIso, row.delivery_key);

      addLog(db, row.delivery_key, 'sent', null, sentIso);

      if (row.kind === KIND_MESSAGE_AGENT) noterEnvoi(db, decision.row, sentIso);
    });

    log('envoyé (obligations)', row.audience === 'group'
      ? { ...meta, mentions: decision.content.mentions?.length ?? 0 }
      : meta);
    return 'sent';
  }

  // Passe d'envoi des obligations. Appelée par le transport de production
  // après ses propres livraisons, dans le même tick. Retourne un résumé ;
  // ran vaut false quand il n'y avait rien à examiner (tables absentes,
  // interrupteurs éteints, hors fenêtre, pause...).
  // seulement : liste de types (par exemple AGREEMENT_KINDS un jour de silence
  // des fêtes) ; les autres types ne sont pas examinés. Absent : tous.
  async function pass(db, today, { seulement = null } = {}) {
    const summary = {
      ran: false, sent: 0, skipped: 0, ambiguous: 0, simulated: 0, held: 0
    };

    if (!enabled) return summary;

    if (!tablesReady(db)) return summary;

    const active = activeKinds(db);

    if (seulement) {
      active.kinds = new Set([...active.kinds].filter((kind) => seulement.includes(kind)));
    }

    if (!active.master || active.kinds.size === 0) return summary;

    const now = clock();

    if (paused(db)) return { ...summary, reason: 'paused' };
    if (!inWindow(now)) return { ...summary, reason: 'outside_window' };

    if (options.mode === 'live' && !isConnected()) {
      return { ...summary, reason: 'disconnected' };
    }

    if (!acquireLease(db, now)) return { ...summary, reason: 'lease_held' };

    summary.ran = true;

    for (const row of candidates(db, today, now, active.kinds)) {
      if (options.mode === 'live') {
        if (!isConnected()) break;
        if (!inWindow(clock())) break;
        if (paused(db)) break;
      }

      // Agent proactif, puis regroupement : la ligne attend, sans écriture.
      const hold = agentHold(db, row, clock()) ?? holdFor(db, row, clock()) ?? recipientHold(db, row, clock());

      if (hold) {
        noteDeferred(row, hold);
        summary.held += 1;
        continue;
      }

      const result = await deliver(db, row, today);

      if (result === 'sent' || result === 'ambiguous') {
        summary[result] += 1;
        await sleep(spacingMs);
      } else if (
        result === 'skipped' || result === 'simulated' || result === 'held'
      ) {
        summary[result] += 1;
      }
    }

    return summary;
  }

  // checkRow, acquireLease et ready : pour le regroupement (productionOutboxSender.js, deliverBundle), qui envoie en un
  // message des lignes des deux tables et applique à chacune les contrôles de son transport.
  const ready = (db) => enabled && tablesReady(db);

  return Object.freeze({
    enabled, startup, expirePast, priorForNm, pass, checkRow: check, acquireLease, ready
  });
}
