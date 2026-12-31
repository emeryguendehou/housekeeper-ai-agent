// Cœur d'agent, contexte : le fil unifié par personne et le message cité.
//
// Fonction « contexte_complet » (ancien nom d'interrupteur context.full), éteinte par défaut. Éteinte, rien de ce module
// n'est utilisé et la requête envoyée à Gemini est celle d'avant.
//
// Le fil est une union en lecture seule de ce qui a été reçu et envoyé :
//  - la mémoire (hk_conversation_log) : messages reçus, réponses, ✅, boutons, réactions ;
//  - les livraisons (nm_delivery, ob_delivery) : rappels automatiques et annonces, les lignes qui partagent un
//    message_id formant un seul message ;
//  - les annonces des tâches faites (hk_done_announce_batch) et les bilans (hk_digest), publiés au groupe.
//
// Portée, fixée par le code à partir de l'identité du message et jamais par Gemini :
//  - privé : la conversation de cette personne, ses livraisons, les publications de l'agent au groupe et ce que cette
//    personne a écrit dans le groupe. Jamais le privé d'un autre, jamais les messages des autres au groupe ;
//  - groupe : le groupe seulement, sans aucun état des tâches.
//
// Une tâche ouverte dont l'échéance est passée n'est nommée qu'en privé, à la personne qui en est chargée.
//
// Fonction tri_sortie : un message d'un membre au groupe que le filtre n'a pas retenu n'entre pas dans le fil, ni au
// groupe ni dans le fil privé de son auteur (triDuGroupe, conversationMemory.js).
//
// Aucune écriture, aucun envoi, aucun journal console.

import { membresRefuses } from '../accord.js';
import { normalizeJid } from '../groupGate.js';
import { botMessage } from '../reactionContext.js';
import {
  CONTEXT_DAYS,
  CONTEXT_LINE_MAX_CHARS,
  MEMORY_TABLE,
  frenchStamp,
  messageRef,
  scrubForMemory,
  triDuGroupe
} from '../conversationMemory.js';
import { listCycles } from '../completionFlow.js';
import { SUBJECT_LABELS } from '../declarationState.js';
import { longDay } from '../doneAnnounce.js';
import { interrupteurs } from '../fonctions.js';
import { loadEvents, loadVoidIds, shiftDay } from '../obligations.js';
import { taskThe } from '../obligationTexts.js';
import { parisDay } from '../productionOutboxSender.js';
import { composerCorps, lignesDuMessage, prenomDe, trierLignes } from '../regroupement.js';

export const FONCTION_CONTEXTE = 'contexte_complet';
export const INTERRUPTEUR_CONTEXTE = 'context.full';

// Plafonds en caractères. Le fil est coupé avant l'état (CONTEXTE_MAX_CHARS couvre état, message cité et fil).
export const FIL_MAX_CHARS = 24000;
export const CONTEXTE_MAX_CHARS = 34000;
export const CITATION_MAX_CHARS = 1500;

const CITATION_TEXTE_CHARS = 800;
const DAY_MS = 24 * 60 * 60 * 1000;
const OUVERTS = new Set(['pending', 'in_progress']);
const RAPPEL_DE_TOUR = new Set(['turn_nudge', 'turn_relance', 'calendar_reminder', 'retard_alert']);
const RAPPEL = /reminder|nudge|relance|retard|initiative/;
const CODES_MENAGE = new Set(['bathroom', 'kitchen', 'common', 'toilets', 'vacuum_deep', 'mop']);

// Vrai seulement si la fonction est allumée en base et connue du catalogue. Fermé en cas de doute. Ne lève jamais.
export function contexteCompletAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_CONTEXTE] === true;
  } catch {
    return false;
  }
}

export function couper(texte, max) {
  return texte.length > max ? `${texte.slice(0, max - 1)}…` : texte;
}

function aPlat(texte) {
  return String(texte ?? '').replace(/\s+/g, ' ').trim();
}

function tablePresente(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

// ============================================================
// TÂCHES (grand ménage et tours du quotidien)
// ============================================================

// Tâches du grand ménage par identifiant, avec l'échéance du cycle (fêtes comprises).
export function tachesDuMenage(db) {
  const taches = new Map();

  try {
    for (const cycle of listCycles(db)) {
      for (const tache of cycle.tasks) {
        taches.set(tache.id, {
          code: tache.task_code,
          qui: tache.assigned_to,
          statut: tache.status,
          echeance: cycle.deadline,
          samedi: cycle.saturday,
          dimanche: cycle.sunday,
          faitLe: tache.completed_at
        });
      }
    }
  } catch {
    return new Map();
  }

  return taches;
}

export function nomDeTache(code, samedi = null) {
  try {
    return taskThe(code, samedi);
  } catch {
    return SUBJECT_LABELS[code] ?? code;
  }
}

// Une tâche ouverte après son échéance est un retard : visible seulement par la personne chargée, en privé.
export function tacheVisible(tache, { isGroup, prenom, jour }) {
  if (!OUVERTS.has(tache.statut) || jour <= tache.echeance) return true;

  return !isGroup && tache.qui === prenom;
}

export function etatDeTache(statut) {
  if (statut === 'completed') return 'fait';

  return statut === 'in_progress' ? 'en cours' : 'à faire';
}

// Passage d'un tour du quotidien depuis le jour visé par un rappel.
function passageDepuis(db, obligation, jour, exact) {
  try {
    const annules = new Set(loadVoidIds(db));
    const fait = loadEvents(db).find((e) =>
      e.obligation === obligation && e.action === 'done' && !annules.has(e.id) &&
      (exact ? e.day === jour : e.day >= jour));

    return fait ? `noté fait par ${fait.performed_by}` : 'pas encore noté fait';
  } catch {
    return null;
  }
}

// Tâches visées par les lignes d'un message envoyé, avec leur état actuel.
function tachesDesLignes(db, lignes, portee, menage) {
  const vues = new Set();
  const sorties = [];

  const tacheDuMenage = (id) => {
    const tache = menage.get(id);

    if (!tache || vues.has(id) || !tacheVisible(tache, portee)) return;

    vues.add(id);
    sorties.push(
      `${nomDeTache(tache.code, tache.samedi)} de ${tache.qui} (${etatDeTache(tache.statut)})`
    );
  };

  for (const { table, row } of lignes) {
    if (table === 'nm_delivery') {
      try {
        for (const id of JSON.parse(row.task_ids)) tacheDuMenage(id);
      } catch {
        // Liste illisible : aucune tâche nommée.
      }
    } else if (row.kind === 'initiative') {
      const parts = String(row.state_ref).split('|');
      const dimanche = parts.find((p) => /^\d{4}-\d{2}-\d{2}$/.test(p));
      const code = parts.find((p) => CODES_MENAGE.has(p));

      if (dimanche && code) tacheDuMenage(`cleaning:${dimanche}:${code}`);
    } else if (RAPPEL_DE_TOUR.has(row.kind) && SUBJECT_LABELS[row.obligation]) {
      // La veille des volets vise le lendemain.
      const veille = row.kind === 'calendar_reminder';
      const jour = veille ? shiftDay(row.delivery_day, 1) : row.delivery_day;
      const passage = passageDepuis(db, row.obligation, jour, veille);
      const cle = `${row.obligation}|${jour}`;

      if (passage && !vues.has(cle)) {
        vues.add(cle);
        sorties.push(`${SUBJECT_LABELS[row.obligation]} du ${longDay(jour)} (${passage})`);
      }
    }
  }

  return sorties;
}

// ============================================================
// LECTURE DU FIL
// ============================================================

function entreesMemoire(db, { isGroup, memberId, fromMs, nowMs, excludeRef }) {
  if (!tablePresente(db, MEMORY_TABLE)) return [];

  const portee = isGroup
    ? "l.scope = 'group'"
    : "((l.scope = 'private' AND l.conversation_member_id = ?) OR " +
      "(l.scope = 'group' AND (l.author_member_id IS NULL OR l.author_member_id = ?)))";
  const rows = db.prepare(`
    SELECT l.id, l.scope, l.msg_ref, l.author_member_id, l.created_at, l.text, m.name AS auteur
    FROM ${MEMORY_TABLE} AS l
    LEFT JOIN members AS m ON m.id = l.author_member_id
    WHERE ${portee}
      AND l.created_at >= ? AND l.created_at <= ?
      AND (l.msg_ref IS NULL OR l.msg_ref != ?)
  `).all(
    ...(isGroup ? [] : [memberId, memberId]),
    new Date(fromMs).toISOString(),
    new Date(nowMs).toISOString(),
    excludeRef ?? ''
  );
  const tri = triDuGroupe(db);

  const refuses = membresRefuses(db);

  return (tri ? rows.filter(tri) : rows).filter((row) => !refuses.has(row.author_member_id)).map((row) => {
    const ref = String(row.msg_ref ?? '');
    let genre = row.author_member_id === null ? 'réponse' : 'reçu';

    if (ref.startsWith('ok:')) genre = '✅';
    else if (ref.startsWith('btn:')) genre = 'bouton';
    else if (ref.startsWith('rea:')) genre = 'réaction';

    return {
      ts: Date.parse(row.created_at),
      tie: `1${String(row.id).padStart(12, '0')}`,
      who: row.auteur ?? 'l\'agent',
      genre: `${genre} ${row.scope === 'group' ? 'au groupe' : 'en privé'}`,
      text: row.text
    };
  });
}

function entreesLivraisons(db, { isGroup, memberId, fromMs, nowMs, portee, menage }) {
  const messages = new Map();
  const prenom = isGroup ? null : prenomDe(db, memberId);

  for (const table of ['nm_delivery', 'ob_delivery']) {
    try {
      if (!tablePresente(db, table)) continue;

      const rows = db.prepare(`
        SELECT * FROM ${table}
        WHERE status IN ('sent', 'ambiguous')
          AND (audience = 'group' OR (? = 1 AND audience = 'member' AND member_id = ?))
          AND COALESCE(sent_at, reserved_at, updated_at) >= ?
      `).all(isGroup ? 0 : 1, isGroup ? -1 : memberId, new Date(fromMs - DAY_MS).toISOString());

      for (const row of rows) {
        const ts = Date.parse(row.sent_at ?? row.reserved_at ?? row.updated_at);

        if (!Number.isFinite(ts) || ts < fromMs || ts > nowMs) continue;

        const cle = row.message_id ? `m:${row.message_id}` : `k:${row.delivery_key}`;

        if (!messages.has(cle)) messages.set(cle, []);

        messages.get(cle).push({ table, row, ts });
      }
    } catch {
      // Une table de livraison illisible n'empêche pas le fil.
    }
  }

  const entrees = [];

  for (const lignes of messages.values()) {
    try {
      const ordonnees = trierLignes(lignes);
      const [{ row, ts }] = ordonnees;
      const groupe = row.audience === 'group';
      let genre = groupe ? 'annonce au groupe'
        : (ordonnees.some(({ row: r }) => RAPPEL.test(r.kind)) ? 'rappel automatique' : 'message automatique');

      if (ordonnees.some(({ row: r }) => r.status === 'ambiguous')) genre += ', peut-être reçu';

      const corps = ordonnees.length === 1 ? row.body : composerCorps(ordonnees, groupe ? null : prenom);
      // L'état actuel n'est donné qu'à la personne, sur ses propres messages privés.
      const taches = groupe ? [] : tachesDesLignes(db, ordonnees, portee, menage);

      entrees.push({
        ts,
        tie: `0${row.delivery_key}`,
        who: 'l\'agent',
        genre,
        text: scrubForMemory(corps),
        suite: taches.length ? ` [état actuel, ${taches.join(', ')}]` : ''
      });
    } catch {
      // Un message illisible n'empêche pas le fil.
    }
  }

  return entrees;
}

// Publications au groupe qui ne passent pas par les files de livraison.
function entreesPublications(db, { fromMs, nowMs }) {
  const entrees = [];

  for (const [table, genre] of [['hk_done_announce_batch', 'annonce au groupe'], ['hk_digest', 'bilan au groupe']]) {
    try {
      if (!tablePresente(db, table)) continue;

      const rows = db.prepare(`
        SELECT status, body, message_id, sent_at, reserved_at FROM ${table}
        WHERE status IN ('sent', 'ambiguous') AND COALESCE(sent_at, reserved_at) >= ?
      `).all(new Date(fromMs - DAY_MS).toISOString());

      for (const row of rows) {
        const ts = Date.parse(row.sent_at ?? row.reserved_at);

        if (!Number.isFinite(ts) || ts < fromMs || ts > nowMs) continue;

        entrees.push({
          ts,
          tie: `0${row.message_id}`,
          who: 'l\'agent',
          genre: row.status === 'ambiguous' ? `${genre}, peut-être reçu` : genre,
          text: scrubForMemory(row.body)
        });
      }
    } catch {
      // Table illisible : le fil reste sans elle.
    }
  }

  return entrees;
}

// { text, count, omitted, floorMs } ou null (rien à montrer). Portée fixée par isGroup et memberId, que le code tire de
// l'identité du message.
export function lireFil(db, {
  isGroup, memberId = null, chatJid = '', messageId = '', now, maxChars = FIL_MAX_CHARS, days = CONTEXT_DAYS,
  search = false
}) {
  if (!Number.isSafeInteger(memberId) && !isGroup) return null;

  const nowMs = now.getTime();
  const fromMs = nowMs - days * DAY_MS;
  const menage = isGroup ? new Map() : tachesDuMenage(db);
  const portee = { isGroup, prenom: isGroup ? null : prenomDe(db, memberId), jour: parisDay(now) };
  const commun = { isGroup, memberId, fromMs, nowMs, portee, menage };
  const entrees = [
    ...entreesMemoire(db, { ...commun, excludeRef: messageRef('in', chatJid, messageId) }),
    ...entreesLivraisons(db, commun),
    ...entreesPublications(db, commun)
  ].filter((entree) => entree.text !== '');

  if (!entrees.length) return null;

  // Les plus récents d'abord : on s'arrête au plafond.
  entrees.sort((a, b) => b.ts - a.ts || (a.tie < b.tie ? 1 : a.tie > b.tie ? -1 : 0));

  const lignes = [];
  let utilises = 0;
  let omitted = 0;

  for (const entree of entrees) {
    const line = `${frenchStamp(entree.ts)} | ${entree.who} | ${entree.genre} | ` +
      `${couper(aPlat(entree.text), CONTEXT_LINE_MAX_CHARS)}${entree.suite ?? ''}`;

    if (utilises + line.length + 1 > maxChars) {
      omitted = entrees.length - lignes.length;
      break;
    }

    utilises += line.length + 1;
    lignes.push({ line, ts: entree.ts });
  }

  if (!lignes.length) return null;

  lignes.reverse();

  const entete = isGroup
    ? `Fil du groupe sur les ${days} derniers jours, du plus ancien au plus récent (heure de Paris). ` +
      'Chaque ligne donne la date, qui, le genre de message et le texte.'
    : `Fil de cette personne sur les ${days} derniers jours, du plus ancien au plus récent (heure de Paris). ` +
      'Sa conversation privée, les messages de l\'agent au groupe et les siens. ' +
      'Chaque ligne donne la date, qui, le genre de message et le texte.';
  const omission = omitted > 0
    ? `\nLes ${omitted} échanges les plus anciens ne sont pas inclus.` +
      (search ? ' Utilise search_history pour les retrouver.' : '')
    : '';

  return {
    text: `${entete}${omission}\n${lignes.map((l) => l.line).join('\n')}`,
    count: lignes.length,
    omitted,
    floorMs: omitted > 0 ? lignes[0].ts : fromMs
  };
}

// ============================================================
// MESSAGE CITÉ
// ============================================================

function deballer(contenu) {
  let c = contenu;

  for (let i = 0; i < 4; i += 1) {
    const interieur = c?.ephemeralMessage?.message || c?.viewOnceMessage?.message ||
      c?.viewOnceMessageV2?.message || c?.documentWithCaptionMessage?.message;

    if (!interieur) break;

    c = interieur;
  }

  return c;
}

function texteCite(contenu) {
  const c = deballer(contenu);
  const texte = c?.conversation || c?.extendedTextMessage?.text || c?.imageMessage?.caption ||
    c?.videoMessage?.caption || c?.buttonsMessage?.contentText || c?.interactiveMessage?.body?.text;

  return typeof texte === 'string' && texte.trim() ? texte : null;
}

// Réponse à un message : { id, texte, chat } ou null. chat : conversation d'origine du message cité quand WhatsApp la
// donne (réponse en privé à un message d'un groupe).
export function extraireCitation(contenu) {
  const c = deballer(contenu);
  const info = c?.extendedTextMessage?.contextInfo ?? c?.audioMessage?.contextInfo ??
    c?.imageMessage?.contextInfo ?? c?.videoMessage?.contextInfo;

  if (typeof info?.stanzaId !== 'string' || !info.stanzaId) return null;

  return {
    id: info.stanzaId,
    auteur: typeof info.participant === 'string' && info.participant ? info.participant : null,
    texte: texteCite(info.quotedMessage),
    chat: typeof info.remoteJid === 'string' && info.remoteJid ? info.remoteJid : null
  };
}

function publication(db, id) {
  for (const table of ['hk_done_announce_batch', 'hk_digest']) {
    try {
      if (!tablePresente(db, table)) continue;

      const row = db.prepare(`SELECT body, sent_at FROM ${table} WHERE message_id = ?`).get(id);

      if (row) return { text: scrubForMemory(row.body), ms: Date.parse(row.sent_at) };
    } catch {
      // Table illisible : le texte cité du message reste.
    }
  }

  return null;
}

function blocCitation(message, taches = []) {
  const quand = Number.isFinite(message.ms) ? ` (${frenchStamp(message.ms)})` : '';
  const origine = message.agent ? ' déjà envoyé par l\'agent' : '';
  const lignes = [
    `Le message reçu répond à ce message${origine}${quand} « ${couper(aPlat(message.text), CITATION_TEXTE_CHARS)} ».`
  ];

  if (taches.length) lignes.push(`Tâches visées par ce message, état actuel, ${taches.join(', ')}.`);

  // Sans cette ligne, « c'est quoi ça » en réponse à un rappel faisait appeler le cahier de ménage, envoyé en entier.
  if (message.agent) {
    lignes.push('Une question sur ce message se répond avec ce texte et l\'état du foyer, sans le cahier de ménage, ' +
      'sauf si la personne demande des consignes ou des gestes.');
  }

  return { text: couper(lignes.join('\n'), CITATION_MAX_CHARS), taches };
}

// Message du groupe que le filtre a retenu (donc adressé à l'agent) : une entrée durable existe pour lui.
function retenuParLeGroupe(db, cle) {
  return ['wa_entree WHERE message_id', 'agent_processed WHERE message_key'].some((ou) => {
    try {
      return Boolean(db.prepare(`SELECT 1 FROM ${ou} = ?`).get(cle));
    } catch {
      return false;
    }
  });
}

// Bloc « message cité » à joindre, ou null. Un message qui appartient au privé d'un autre membre ne donne rien.
export function contexteCitation(db, { content, isGroup, memberId = null, groupJid = null, botJids = [], now }) {
  const citation = extraireCitation(content);

  if (!citation) return null;

  const lignes = lignesDuMessage(db, citation.id, ['sent', 'ambiguous', 'reserved']);

  if (lignes.length) {
    const [{ row }] = lignes;
    const visible = row.audience === 'group' || (!isGroup && Number(row.member_id) === memberId);

    if (!visible) return null;

    const prenom = isGroup ? null : prenomDe(db, memberId);
    const destinataire = row.audience === 'member' ? prenom : null;
    const corps = lignes.length === 1 ? row.body : composerCorps(lignes, destinataire);

    return blocCitation(
      { text: scrubForMemory(corps), ms: Date.parse(row.sent_at), agent: true },
      tachesDesLignes(db, lignes, { isGroup, prenom, jour: parisDay(now) }, tachesDuMenage(db))
    );
  }

  const publie = publication(db, citation.id);

  if (publie) return blocCitation({ ...publie, agent: true });

  // Réponse de conversation de l'agent, dans cette conversation seulement.
  try {
    const reponse = botMessage(db, { targetId: citation.id, memberId, isGroup });

    if (reponse) return blocCitation({ ...reponse, agent: true });
  } catch {
    // Références absentes : le texte cité du message reste.
  }

  // Sinon le texte que WhatsApp joint à la réponse, que son auteur a sous les yeux. En privé, jamais celui d'un groupe
  // étranger au foyer. D'un groupe, seulement un message de l'agent ou retenu par le filtre : ce que les membres se
  // disent entre eux ne part pas à Gemini.
  if (!citation.texte) return null;
  if (!isGroup && citation.chat?.endsWith('@g.us') && citation.chat !== groupJid) return null;

  if (isGroup || citation.chat?.endsWith('@g.us')) {
    const deLAgent = citation.auteur !== null && botJids.map(normalizeJid).includes(normalizeJid(citation.auteur));

    if (!deLAgent && !retenuParLeGroupe(db, `${groupJid}:${citation.id}`)) return null;
  }

  return blocCitation({ text: scrubForMemory(citation.texte) });
}
