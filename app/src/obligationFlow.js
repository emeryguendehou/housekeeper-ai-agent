// Déclarations des obligations du foyer (en privé, étape E3 ; dans le groupe,
// étape E5, source « group »), signalement d'un besoin et annulation d'un
// « c'est fait » (phase 6).
//
// Écritures dans les tables du grand livre des obligations (événements et
// annulations d'événements), créées par la migration de l'administration des
// obligations (Python). Rien n'est supprimé : une annulation ajoute une ligne
// d'annulation, l'événement reste.
//
// Garde-fous (décidés par le code, jamais par Gemini) :
// - l'auteur est toujours le membre identifié par le code ;
// - « performed_by_name » doit être un membre actif du foyer ; s'il diffère
//   de l'auteur, c'est un témoignage (la personne n'est pas prévenue) ;
// - volets : un seul « fait » non annulé par jour ;
// - tours par tour : deux déclarations de la même personne pour la même
//   obligation à moins de 2 h comptent pour une seule (proposition à valider) ;
//   un tour déclaré par un témoin puis par l'intéressé à moins de 12 h compte
//   une seule fois ;
// - idempotence : clé d'événement « done:<obligation>:<source_ref> » ;
//   un même message rejoué ne compte jamais deux fois ;
// - rafale (fonction rafales) : une déclaration de plus prend la clé d'un autre
//   message du lot, pour ne rien perdre ;
// - fonction comptes_justes (éteinte par défaut) : un même message peut nommer
//   plusieurs auteurs, un passage chacun. Le premier garde la clé ci-dessus, les
//   suivants « done:<obligation>:<source_ref>:m<identifiant du membre> ». Un
//   prénom approchant donne une question, jamais une écriture ;
// - annulation : le déclarant, le témoin ou la personne concernée, jusqu'au
//   lendemain 23:59 (proposition à valider).
//
// Toutes les fonctions sont à appeler dans une transaction (executeWrite).
// Aucun envoi, aucun JID dans les tables d'obligations : les messages sont
// référencés par source_ref.

import {
  CANCELLED_TEXT,
  texteAnnulationTropTard,
  comptesJustes,
  parisTimestamp,
  questionPrenom,
  resoudrePrenom,
  sourceRef,
  withinCancelWindow
} from './completionFlow.js';
import {
  KIND_CALENDAR,
  KIND_TURNS,
  loadEvents,
  loadObligationConfig,
  loadSwitches,
  loadVoidIds,
  obligationNames,
  obligationTablesPresent,
  parseDay,
  statesNow,
  toolSwitch
} from './obligations.js';
import { parisDay } from './productionOutboxSender.js';
import { basculeActive } from './tours/lecture.js';
import { annulerFaitQuotidien, marquerFaitQuotidien } from './tours/service.js';

export { sourceRef };

// Valeurs proposées, à valider par Alex.
export const DUPLICATE_WINDOW_MS = 2 * 60 * 60 * 1000;
// Témoin puis intéressé :.
export const WITNESS_DUPLICATE_WINDOW_MS = 12 * 60 * 60 * 1000;
export const NEED_DUPLICATE_MS = 6 * 60 * 60 * 1000;
export const MAX_BACKDATE_DAYS = 7;

// Le signalement d'un besoin ne vaut que pour ces obligations (plan E3).
export const SIGNAL_OBLIGATIONS = Object.freeze(['bins', 'dishwasher']);

export const REACTIONS_SWITCH = 'reactions';
export const CLEANING_CANCEL_SWITCH = 'cleaning.cancel';

export const WRITE_TOOL_NAMES = Object.freeze([
  'declare_turn_done',
  'signal_turn_needed',
  'cancel_done_declaration'
]);

// Identifiant d'une déclaration d'obligation couverte par un ✅.
export function obligationCover(eventKey) {
  return `ob:${eventKey}`;
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// ============================================================
// FONCTIONNALITÉS ACTIVES (interrupteurs)
// ============================================================

// Fermé par défaut : interrupteur de la fonction en base.
// declare/signal/cancel (obligations) : <obligation>.tools ; annulation du
// grand ménage : cleaning.cancel ; ✅ : reactions.
export function writeFeatures(db) {
  const features = {
    declare: [],
    signal: [],
    cancel: { obligations: [], cleaning: false },
    reactions: false
  };

  try {
    const switches = loadSwitches(db);

    if (obligationTablesPresent(db)) {
      const config = loadObligationConfig();

      for (const name of obligationNames(config)) {
        if (switches[toolSwitch(name)] !== true) continue;

        const entry = { name, label: config.obligations[name].label };

        features.declare.push(entry);
        features.cancel.obligations.push(entry);

        if (
          SIGNAL_OBLIGATIONS.includes(name) &&
          config.obligations[name].kind === KIND_TURNS
        ) {
          features.signal.push(entry);
        }
      }

      features.cancel.cleaning =
        switches[CLEANING_CANCEL_SWITCH] === true &&
        tablePresent(db, 'hk_completion_reversals');

      features.reactions =
        switches[REACTIONS_SWITCH] === true && tablePresent(db, 'hk_reactions');
    }
  } catch {
    return {
      declare: [], signal: [], cancel: { obligations: [], cleaning: false }, reactions: false
    };
  }

  return features;
}

export function anyWriteFeature(features) {
  return Boolean(
    features?.declare?.length ||
    features?.signal?.length ||
    features?.cancel?.obligations?.length ||
    features?.cancel?.cleaning
  );
}

function switchOn(db, name) {
  try {
    return loadSwitches(db)[name] === true;
  } catch {
    return false;
  }
}

export function obligationToolOn(db, obligation) {
  return switchOn(db, toolSwitch(obligation));
}

export function cleaningCancelOn(db) {
  return switchOn(db, CLEANING_CANCEL_SWITCH) && tablePresent(db, 'hk_completion_reversals');
}

// ============================================================
// OUTILS INTERNES
// ============================================================

function refusal(code, extra = {}) {
  return { done: false, refusal: code, ...extra };
}

function activeMemberName(db, name) {
  if (typeof name !== 'string' || !name.trim()) return null;

  const row = db.prepare(
    'SELECT name FROM members WHERE name = ? COLLATE NOCASE AND active = 1'
  ).get(name.trim());

  return row ? row.name : null;
}

function dayDiff(later, earlier) {
  return Math.round(
    (Date.parse(`${later}T12:00:00Z`) - Date.parse(`${earlier}T12:00:00Z`)) / 86400000
  );
}

// Vrai si le jour est une date calendaire valide AAAA-MM-JJ.
function validDay(value) {
  try {
    parseDay(value);
    return true;
  } catch {
    return false;
  }
}

function insertEvent(db, event) {
  // Après la bascule, un « fait » est un tour du nouveau moteur ; le besoin (« poubelle
  // pleine ») n'est pas un tour et reste dans la vraie table (le nom nu désigne la vue).
  if (basculeActive(db) && event.action === 'done') {
    return marquerFaitQuotidien(db, {
      obligation: event.obligation,
      jour: event.day,
      performer: event.performed_by,
      declarant: event.declared_by,
      holderBefore: event.holder_before,
      source: event.source,
      cle: event.event_key,
      stamp: event.created_at,
      partiel: event.partiel === true,
      coAuteurDe: event.co_auteur_de ?? null
    }).evenementId;
  }

  db.prepare(`
    INSERT INTO main.ob_events
      (event_key, obligation, action, day, performed_by, declared_by,
       holder_before, source, source_ref, operation_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    event.event_key, event.obligation, event.action, event.day,
    event.performed_by, event.declared_by, event.holder_before,
    event.source === 'group' ? 'group' : 'private',
    event.source_ref, event.created_at
  );

  return Number(db.prepare('SELECT id FROM ob_events WHERE event_key = ?')
    .get(event.event_key).id);
}

// Le prochain titulaire (au tour par tour) ou le titulaire du jour (volets).
function holderOf(state) {
  return state.kind === KIND_CALENDAR ? state.holder : state.prochain;
}

function turnView(state) {
  return state.kind === KIND_CALENDAR
    ? { titulaire_du_jour: state.holder }
    : { prochain: state.prochain };
}

function noMember(config, db, memberName) {
  return !memberName ||
    !config.order.includes(memberName) ||
    !activeMemberName(db, memberName);
}

// ============================================================
// DÉCLARER UN TOUR FAIT
// ============================================================

export function declareTurnDone(db, {
  memberName, obligation, performedByName, day, messageKey,
  now = new Date(), config = loadObligationConfig(), source = 'private', partiel = false,
  // Texte de la personne : sert seulement à repérer un prénom approchant (comptes_justes).
  message = null,
  // Rafale : les clés des autres messages lus avec celui-ci. Vide pour un message seul.
  autresCles = []
}) {
  if (!obligationTablesPresent(db)) return refusal('tables_unavailable');

  basculeActive(db);

  const spec = config.obligations[obligation];

  if (!spec) return refusal('unknown_obligation');

  // L'auteur vient de l'identité authentifiée, jamais de Gemini.
  if (noMember(config, db, memberName)) return refusal('not_member');

  const justes = comptesJustes(db);
  let performer = memberName;

  if (performedByName !== undefined && performedByName !== null && String(performedByName).trim()) {
    let resolved;

    if (justes) {
      const resolu = resoudrePrenom(db, performedByName, {
        message, auteur: memberName, autorises: config.order
      });

      if (resolu.aConfirmer) {
        return refusal('name_to_confirm', {
          obligation, proposition: resolu.aConfirmer, message: questionPrenom(resolu.aConfirmer)
        });
      }

      if (resolu.inconnu) return refusal('unknown_member', { membres_du_foyer: resolu.membres });

      resolved = resolu.nom;
    } else {
      resolved = activeMemberName(db, performedByName);
    }

    if (!resolved || !config.order.includes(resolved)) return refusal('unknown_member');

    performer = resolved;
  }

  const today = parisDay(now);
  let eventDay = today;

  if (day !== undefined && day !== null) {
    if (typeof day !== 'string' || !validDay(day)) return refusal('invalid_day');
    if (day > today) return refusal('future_day');
    if (dayDiff(today, day) > MAX_BACKDATE_DAYS) {
      return refusal('day_too_old', { jours_maximum: MAX_BACKDATE_DAYS });
    }

    eventDay = day;
  }

  let ref = sourceRef(messageKey);
  let eventKey = `done:${obligation}:${ref}`;
  let coAuteurDe = null;
  const base = {
    obligation,
    nom: spec.label,
    temoignage: performer !== memberName
  };
  const byKey = db.prepare('SELECT * FROM ob_events WHERE event_key = ?');
  const cleDe = (cle) => `done:${obligation}:${sourceRef(cle)}`;
  // Comptes justes : la clé d'un auteur de plus nommé par le même message.
  const suffixe = justes
    ? `:m${db.prepare('SELECT id FROM members WHERE name = ?').get(performer).id}`
    : null;
  const autres = Array.isArray(autresCles) ? autresCles : [];

  // Même message rejoué : jamais compté deux fois.
  for (const cle of [messageKey, ...autres]) {
    for (const candidate of justes ? [cleDe(cle), `${cleDe(cle)}${suffixe}`] : [cleDe(cle)]) {
      const deja = byKey.get(candidate);

      if (deja && deja.performed_by === performer && deja.day === eventDay) {
        return recorded(db, config, today, base, deja, memberName, true);
      }
    }
  }

  const existing = byKey.get(eventKey);

  if (existing) {
    const autreAuteur = justes && existing.performed_by !== performer &&
      !byKey.get(`${eventKey}${suffixe}`);
    // Rafale : une clé par message réel, pour que rien ne se perde d'avoir été regroupé.
    const libre = autres.find((cle) => !byKey.get(cleDe(cle)));

    if (autreAuteur && (!libre || existing.day === eventDay)) {
      coAuteurDe = eventKey;
      eventKey = `${eventKey}${suffixe}`;
    } else if (libre) {
      ref = sourceRef(libre);
      eventKey = cleDe(libre);
    } else {
      return refusal('one_per_message', { obligation });
    }
  }

  const events = loadEvents(db);
  const voided = new Set(loadVoidIds(db));
  const live = events.filter(
    (e) => e.obligation === obligation && e.action === 'done' && !voided.has(e.id)
  );

  if (spec.kind === KIND_CALENDAR) {
    const sameDay = live.find((e) => e.day === eventDay);

    if (sameDay) {
      if (sameDay.performed_by === performer) {
        return recorded(db, config, today, base, sameDay, memberName, true);
      }

      return refusal('already_done_today', {
        obligation, jour: eventDay, fait_par: sameDay.performed_by
      });
    }
  } else {
    const nowMs = now.getTime();
    // Seules les déclarations (messages privés ou du groupe) comptent pour
    // le doublon, jamais l'amorçage ni les opérations d'administration.
    const duplicate = live.find((e) => {
      if (
        e.performed_by !== performer ||
        !(e.source === 'private' || e.source === 'group')
      ) {
        return false;
      }

      const age = Math.abs(nowMs - Date.parse(e.created_at));

      if (age < DUPLICATE_WINDOW_MS) return true;

      // Tour déclaré d'abord par un témoin, puis par l'intéressé lui-même à
      // moins de 12 h : c'est le même tour, il compte une seule fois
      //.
      return e.declared_by !== performer && memberName === performer &&
        age < WITNESS_DUPLICATE_WINDOW_MS;
    });

    if (duplicate) {
      return recorded(db, config, today, base, duplicate, memberName, true);
    }
  }

  const before = statesNow(db, config, today)[obligation];
  const stamp = parisTimestamp(now);

  const id = insertEvent(db, {
    event_key: eventKey,
    obligation,
    action: 'done',
    day: eventDay,
    performed_by: performer,
    declared_by: memberName,
    holder_before: holderOf(before),
    source,
    source_ref: ref,
    created_at: stamp,
    partiel,
    co_auteur_de: coAuteurDe
  });

  const after = statesNow(db, config, today)[obligation];

  return {
    done: true,
    ...base,
    ...(partiel ? { partiel: true } : {}),
    jour: eventDay,
    fait_par: performer,
    declare_par: memberName,
    deja_enregistre: false,
    ...turnView(after),
    _covers: [obligationCover(eventKey)],
    _event_id: id
  };
}

function recorded(db, config, today, base, event, declarant, duplicate) {
  const state = statesNow(db, config, today)[event.obligation];

  return {
    done: true,
    ...base,
    jour: event.day,
    fait_par: event.performed_by,
    declare_par: declarant,
    temoignage: event.performed_by !== declarant,
    deja_enregistre: duplicate,
    ...turnView(state),
    _covers: [obligationCover(event.event_key)],
    _event_id: Number(event.id)
  };
}

// ============================================================
// SIGNALER UN BESOIN (poubelle pleine, lave-vaisselle à vider)
// ============================================================

export function signalTurnNeeded(db, {
  memberName, obligation, messageKey, now = new Date(), config = loadObligationConfig(),
  source = 'private'
}) {
  if (!obligationTablesPresent(db)) return { signaled: false, refusal: 'tables_unavailable' };

  basculeActive(db);

  const spec = config.obligations[obligation];

  if (!spec) return { signaled: false, refusal: 'unknown_obligation' };

  if (spec.kind !== KIND_TURNS || !SIGNAL_OBLIGATIONS.includes(obligation)) {
    return { signaled: false, refusal: 'not_signalable', obligation };
  }

  if (noMember(config, db, memberName)) return { signaled: false, refusal: 'not_member' };

  const today = parisDay(now);
  const ref = sourceRef(messageKey);
  const eventKey = `need:${obligation}:${ref}`;
  const state = statesNow(db, config, today)[obligation];
  const view = { obligation, nom: spec.label, titulaire: state.prochain };

  if (db.prepare('SELECT 1 FROM ob_events WHERE event_key = ?').get(eventKey)) {
    return { signaled: true, ...view, deja_signale: true };
  }

  const events = loadEvents(db);
  const voided = new Set(loadVoidIds(db));
  const bascule = basculeActive(db);
  const lastNeed = events
    .filter((e) => e.obligation === obligation && e.action === 'need')
    .at(-1);

  // Pas de doublon sous 6 h, sauf si le tour a été fait depuis le signal.
  if (
    lastNeed &&
    Math.abs(now.getTime() - Date.parse(lastNeed.created_at)) < NEED_DUPLICATE_MS &&
    !events.some((e) =>
      e.obligation === obligation && e.action === 'done' && !voided.has(e.id) &&
      (bascule
        ? Date.parse(e.created_at) > Date.parse(lastNeed.created_at)
        : e.id > lastNeed.id))
  ) {
    return { signaled: true, ...view, deja_signale: true };
  }

  insertEvent(db, {
    event_key: eventKey,
    obligation,
    action: 'need',
    day: today,
    performed_by: null,
    declared_by: memberName,
    holder_before: state.prochain,
    source,
    source_ref: ref,
    created_at: parisTimestamp(now)
  });

  return { signaled: true, ...view, deja_signale: false };
}

// ============================================================
// ANNULER UN « C'EST FAIT » D'UNE OBLIGATION
// ============================================================

export function cancelObligationDeclaration(db, {
  memberName, obligation, messageKey, now = new Date(), config = loadObligationConfig(),
  // C6 : annuler précisément cette déclaration (réaction retirée).
  eventKey = null
}) {
  const cancelled = (code, extra = {}) => ({ cancelled: false, refusal: code, ...extra });

  if (!obligationTablesPresent(db)) return cancelled('tables_unavailable');

  basculeActive(db);

  const spec = config.obligations[obligation];

  if (!spec) return cancelled('unknown_obligation');

  if (noMember(config, db, memberName)) return cancelled('not_member');

  const events = loadEvents(db);
  const voided = new Set(loadVoidIds(db));
  const declared = events.filter((e) =>
    e.obligation === obligation && e.action === 'done' && !voided.has(e.id) &&
    (e.source === 'private' || e.source === 'group'));

  if (!declared.length) return cancelled('nothing_to_cancel');

  // Dernière déclaration non annulée dont l'auteur est le déclarant, le
  // témoin (déclarant d'un témoignage) ou la personne concernée.
  const mine = declared.filter(
    (e) => e.declared_by === memberName || e.performed_by === memberName
  );

  if (!mine.length) return cancelled('not_allowed');

  const target = eventKey ? mine.find((e) => e.event_key === eventKey) : mine.at(-1);

  if (!target) return cancelled('nothing_to_cancel');

  if (!withinCancelWindow(target.created_at, now)) {
    return cancelled('cancel_window_passed', { message: texteAnnulationTropTard(db) });
  }

  const today = parisDay(now);
  const role = target.declared_by === memberName ? 'declarant' : 'performer';
  let targets = [target];

  // Comptes justes : le déclarant qui annule retire tous les passages de son message, du dernier
  // au premier. Un auteur qui n'est pas le déclarant ne retire que le sien.
  if (!eventKey && role === 'declarant' && comptesJustes(db)) {
    const message = messageKeyOf(target.event_key);

    targets = mine
      .filter((e) => e.declared_by === memberName && messageKeyOf(e.event_key) === message)
      .reverse();
  }

  for (const event of targets) {
    if (basculeActive(db)) {
      annulerFaitQuotidien(db, {
        evenementVue: event.id, memberName, role, stamp: parisTimestamp(now), source: event.source
      });
    } else {
      db.prepare(`
        INSERT INTO ob_event_voids
          (event_id, voided_by, role, source_ref, operation_key, voided_at)
        VALUES (?, ?, ?, ?, NULL, ?)
      `).run(event.id, memberName, role, sourceRef(messageKey), parisTimestamp(now));
    }
  }

  const after = statesNow(db, config, today)[obligation];

  return {
    cancelled: true,
    obligation,
    nom: spec.label,
    jour: target.day,
    fait_par: target.performed_by,
    message: CANCELLED_TEXT,
    ...(targets.length > 1 ? { auteurs: targets.map((e) => e.performed_by).reverse() } : {}),
    ...turnView(after),
    _removes: targets.map((e) => obligationCover(e.event_key))
  };
}

// Clé commune aux passages d'un même message : sans le « :m<identifiant> » d'un auteur de plus.
export function messageKeyOf(eventKey) {
  return String(eventKey).replace(/:m\d+$/, '');
}
