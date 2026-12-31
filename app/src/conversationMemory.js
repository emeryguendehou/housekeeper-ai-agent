// Mémoire conversationnelle (phase 6b, étapes E17 et E18).
//
// Table additive hk_conversation_log (créée par obligations_admin.py migrate,
// jamais par ce module). Le texte des échanges est gardé EN LOCAL, sans numéro,
// 12 mois (purge : conversation_memory_admin.py purge-conversations).
//
// - Clé interne par membre (members.id), jamais de numéro ni de JID : les
//   mentions @numéro deviennent « @membre » et toute suite de 6 chiffres ou
//   plus devient « [numéro] » AVANT l'écriture (scrubForMemory).
// - Privé : chaque message d'un colocataire reconnu (avant l'appel à Gemini) et
//   chaque réponse envoyée. Groupe : chaque texte d'un auteur reconnu qui passe
//   G0 à G3 (même s'il n'est pas retenu par G4) et chaque réponse du bot.
// - Contexte envoyé à Gemini (E17, interrupteur memory.week) : les échanges des
//   7 derniers jours de la personne (privé) ou du groupe (groupe), plafonnés à
//   CONTEXT_MAX_CHARS caractères (les plus récents d'abord, troncature
//   déterministe, nombre d'échanges omis indiqué).
// - Outil search_history (E18, interrupteur memory.search) : recherche en
//   lecture seule avec élargissement progressif (30 jours, 90 jours, un an,
//   tout). La portée est fixée par le code à partir de l'identité du message
//   (privé : ses propres échanges et le groupe ; groupe : le groupe), jamais
//   par Gemini ni par les arguments de l'outil.
// - Interrupteurs éteints (défaut) : aucune écriture, aucun contexte, aucun
//   outil, comportement identique à celui d'avant. Table absente ou erreur :
//   repli silencieux sur le mécanisme historique (16 derniers tours).
//
// Aucun journal console ne contient de texte, de numéro ni d'identifiant.

import { createHash } from 'node:crypto';

import { membresRefuses } from './accord.js';
import { foldText } from './groupGate.js';
import { loadSwitches } from './obligations.js';
import { composerCorps, prenomDe, trierLignes } from './regroupement.js';
import { scrubMentions } from './observation/journal.js';

export const MEMORY_TABLE = 'hk_conversation_log';
export const WEEK_SWITCH = 'memory.week';
export const SEARCH_SWITCH = 'memory.search';
// Fonction tri_sortie (E07 story 7.1), éteinte par défaut.
export const TRI_SORTIE_SWITCH = 'privacy.group_filter';

export const CONTEXT_DAYS = 7;
// Plafond du contexte : environ 10 000 jetons.
export const CONTEXT_MAX_CHARS = 40000;
// Un échange très long est tronqué dans le contexte (pas dans la base).
export const CONTEXT_LINE_MAX_CHARS = 1500;
export const MAX_STORED_CHARS = 4000;
export const RETENTION_DAYS = 365;

export const SEARCH_MAX_RESULTS = 15;
export const SEARCH_EXCERPT_CHARS = 300;
const SEARCH_CANDIDATES = 500;
export const SEARCH_PERIODS = Object.freeze(['30_jours', '90_jours', '1_an', 'tout']);

const DAY_MS = 24 * 60 * 60 * 1000;
const PRIVATE_PLACE = 'cette conversation';
const TIMEZONE = 'Europe/Paris';

// ============================================================
// TEXTE : AUCUN NUMÉRO
// ============================================================

// Suite d'au moins 6 chiffres (séparateurs simples : espace, point, tiret).
// Une date (JJ/MM/AAAA, JJ.MM.AAAA, AAAA-MM-JJ) n'est pas un numéro.
const NUMBER_RUN = /\+?\d(?:[ .\-]?\d){5,}/g;
const DATE_LIKE = /^(?:\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2})$/;

export function scrubForMemory(text) {
  return scrubMentions(String(text ?? ''))
    .replace(NUMBER_RUN, (match) => (DATE_LIKE.test(match) ? match : '[numéro]'))
    .trim();
}

// Minuscules sans accents, pour la recherche.
export function normalizeForSearch(text) {
  return foldText(text);
}

const empreinte = (valeur) => createHash('sha256').update(valeur).digest('hex').slice(0, 32);

// Référence d'idempotence : jamais le JID ni l'identifiant en clair.
export function messageRef(kind, chatJid, messageId) {
  return empreinte(`${kind}:${chatJid}:${messageId}`);
}

// ============================================================
// BASE
// ============================================================

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

export function memoryTablePresent(db) {
  try {
    return tablePresent(db, MEMORY_TABLE);
  } catch {
    return false;
  }
}

// { week, search } : fermé en cas de doute (table des interrupteurs absente
// ou illisible).
export function memorySwitches(db) {
  try {
    const switches = loadSwitches(db);

    return {
      week: switches[WEEK_SWITCH] === true,
      search: switches[SEARCH_SWITCH] === true
    };
  } catch {
    return { week: false, search: false };
  }
}

// Fonctionnalités actives pour ce message : null si tout est éteint ou si la
// table n'existe pas, sinon { week, search } (clés booléennes).
export function memoryFeatures(db) {
  const switches = memorySwitches(db);

  if (!switches.week && !switches.search) return null;
  if (!memoryTablePresent(db)) return null;

  return switches;
}

function recordingOn(db) {
  const features = memoryFeatures(db);

  return features !== null;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Écrit un échange. Retourne true seulement si une ligne a été ajoutée
// (idempotent par msgRef). Ne lève jamais.
export function recordMessage(db, {
  scope, conversationMemberId = null, authorMemberId = null, msgRef = null, text, now
}) {
  try {
    const clean = clip(scrubForMemory(text), MAX_STORED_CHARS);

    if (!clean) return false;

    if (scope === 'private') {
      if (!Number.isSafeInteger(conversationMemberId)) return false;
    } else if (scope === 'group') {
      conversationMemberId = null;
    } else {
      return false;
    }

    const result = db.prepare(`
      INSERT OR IGNORE INTO ${MEMORY_TABLE}
        (scope, conversation_member_id, author_member_id, msg_ref, text, norm_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      scope,
      conversationMemberId,
      Number.isSafeInteger(authorMemberId) ? authorMemberId : null,
      msgRef,
      clean,
      normalizeForSearch(clean),
      now.toISOString()
    );

    return result.changes === 1;
  } catch {
    return false;
  }
}

// ============================================================
// CE QUI PEUT RESSORTIR DU GROUPE (E07 story 7.1, INV-1)
// ============================================================

// Gestes adressés à l'agent : ✅, boutons et réactions.
const GESTE_REF = /^(?:ok|btn|rea):/;

// Le journal garde tout message du groupe qui passe G0 à G3, retenu par le filtre ou non. Fonction tri_sortie
// allumée, une ligne écrite par un membre au groupe ne ressort que si le filtre l'a retenue : son message a alors une
// entrée durable (wa_entree, ou agent_processed avant E01) de clé « groupe:identifiant », dont l'empreinte est son
// msg_ref. Sans correspondance, la ligne reste sur ce PC. Les messages de l'agent, les ✅, les boutons, les réactions
// et les conversations privées restent.
//
// Retourne null (fonction éteinte, rien n'est trié) ou le prédicat (ligne) => booléen. Fermé en cas de doute :
// interrupteur illisible, on trie ; table illisible, elle n'autorise rien.
export function triDuGroupe(db) {
  try {
    if (loadSwitches(db)[TRI_SORTIE_SWITCH] !== true) return null;
  } catch {
    // On trie.
  }

  const retenus = new Set();

  for (const sql of [
    'SELECT message_id AS cle FROM wa_entree',
    'SELECT message_key AS cle FROM agent_processed'
  ]) {
    try {
      // Même empreinte que messageRef('in', chat, id), la clé valant « chat:id ».
      for (const { cle } of db.prepare(sql).all()) retenus.add(empreinte(`in:${cle}`));
    } catch {
      // Table absente ou illisible.
    }
  }

  return ({ scope, author_member_id: auteur, msg_ref: ref }) =>
    scope !== 'group' || auteur === null || GESTE_REF.test(ref ?? '') || retenus.has(ref);
}

// ============================================================
// DATES
// ============================================================

function parisParts(ms) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('fr-FR', {
      timeZone: TIMEZONE,
      weekday: 'long',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(ms)).map(({ type, value }) => [type, value])
  );

  return parts;
}

export function frenchStamp(ms) {
  const p = parisParts(ms);

  return `${p.weekday} ${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

function frenchDay(ms) {
  const p = parisParts(ms);

  return `${p.day}/${p.month}/${p.year}`;
}

// ============================================================
// LECTURE DES ÉCHANGES (portée fixée par l'appelant, jamais par Gemini)
// ============================================================

// Livraisons programmées déjà envoyées (lecture seule) : annonce, répartition,
// rappels, messages d'obligation. include : « group » (livraisons du groupe),
// « member » (adressées à ce membre seulement) ou « both ».
function deliveryEntries(db, { include, memberId, fromMs, beforeMs }) {
  const entries = [];
  const wantGroup = include === 'group' || include === 'both';
  const wantMember = (include === 'member' || include === 'both') && Number.isSafeInteger(memberId);

  if (!wantGroup && !wantMember) return entries;

  // Un message regroupé (E02 story 2.6) a plusieurs lignes qui partagent un message_id : une seule entrée, au texte
  // composé comme à l'envoi. Une ligne sans message_id, ou seule, reste une entrée à elle seule.
  const regroupes = new Map();

  for (const table of ['nm_delivery', 'ob_delivery']) {
    try {
      if (!tablePresent(db, table)) continue;

      // Borne SQL large (un jour de marge sur les formats d'heure), borne
      // exacte en JS.
      const rows = db.prepare(`
        SELECT delivery_key, kind, member_id, message_id, audience, sent_at, body FROM ${table}
        WHERE status = 'sent' AND sent_at >= ?
          AND ((? = 1 AND audience = 'group')
            OR (? = 1 AND audience = 'member' AND member_id = ?))
      `).all(
        new Date(fromMs - DAY_MS).toISOString(),
        wantGroup ? 1 : 0,
        wantMember ? 1 : 0,
        wantMember ? memberId : -1
      );

      for (const row of rows) {
        const ts = Date.parse(row.sent_at);

        if (!Number.isFinite(ts) || ts < fromMs || ts >= beforeMs) continue;

        if (row.message_id) {
          if (!regroupes.has(row.message_id)) regroupes.set(row.message_id, []);

          regroupes.get(row.message_id).push({ table, row, ts });
          continue;
        }

        entries.push({
          ts,
          order: 0,
          tie: String(row.delivery_key),
          who: 'le bot',
          place: row.audience === 'group' ? 'groupe' : PRIVATE_PLACE,
          text: scrubForMemory(row.body)
        });
      }
    } catch {
      // Une table de livraison illisible n'empêche pas la mémoire.
    }
  }

  for (const lignes of regroupes.values()) {
    try {
      const ordonnees = trierLignes(lignes);
      const [{ row, ts }] = ordonnees;
      const prenom = row.audience === 'member' ? prenomDe(db, row.member_id) : null;

      entries.push({
        ts,
        order: 0,
        tie: String(row.delivery_key),
        who: 'le bot',
        place: row.audience === 'group' ? 'groupe' : PRIVATE_PLACE,
        text: scrubForMemory(ordonnees.length === 1 ? row.body : composerCorps(ordonnees, prenom))
      });
    } catch {
      // Un message illisible n'empêche pas la mémoire.
    }
  }

  return entries;
}

// Entrées du journal entre fromMs (inclus) et beforeMs (exclu).
// include : « group », « private » (la conversation de memberId seulement) ou
// « both ». Le code choisit, jamais Gemini.
function logEntries(db, { include, memberId, fromMs, beforeMs, excludeRef = null, limit = null }) {
  const clauses = [];
  const params = [];

  if (include === 'group' || include === 'both') clauses.push("l.scope = 'group'");

  if (include === 'private' || include === 'both') {
    clauses.push("(l.scope = 'private' AND l.conversation_member_id = ?)");
    params.push(memberId);
  }

  if (!clauses.length) return [];

  const tri = include === 'private' ? null : triDuGroupe(db);
  // E07 : les anciens messages d'une personne qui refuse ne sortent plus.
  const refuses = membresRefuses(db);
  const rows = db.prepare(`
    SELECT l.id, l.scope, l.msg_ref, l.author_member_id, l.created_at, l.text, l.norm_text, m.name AS author
    FROM ${MEMORY_TABLE} AS l
    LEFT JOIN members AS m ON m.id = l.author_member_id
    WHERE (${clauses.join(' OR ')})
      AND l.created_at >= ? AND l.created_at < ?
      AND (l.msg_ref IS NULL OR l.msg_ref != ?)
    ORDER BY l.created_at DESC, l.id DESC
    ${limit && !tri && !refuses.size ? `LIMIT ${Number(limit)}` : ''}
  `).all(
    ...params,
    new Date(fromMs).toISOString(),
    new Date(beforeMs).toISOString(),
    excludeRef ?? ''
  );

  // Trié : la limite vaut pour les lignes qui restent.
  const visibles = (tri ? rows.filter(tri) : rows)
    .filter((row) => !refuses.has(row.author_member_id))
    .slice(0, limit ?? undefined);

  return visibles.map((row) => ({
    ts: Date.parse(row.created_at),
    order: 1,
    tie: String(row.id).padStart(12, '0'),
    who: row.author ?? 'le bot',
    place: row.scope === 'group' ? 'groupe' : PRIVATE_PLACE,
    text: row.text,
    norm: row.norm_text
  }));
}

function byTime(a, b) {
  return a.ts - b.ts || a.order - b.order || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0);
}

// ============================================================
// CONTEXTE DES 7 DERNIERS JOURS (E17)
// ============================================================

// Retourne null (aucun échange, interrupteur éteint, portée inconnue) : le
// runtime garde alors le mécanisme historique. Sinon
// { text, count, omitted, floorMs } :
//   floorMs : tout ce qui est plus ancien que cette date n'est PAS dans le
//   contexte (borne de départ de search_history).
export function buildWeekContext(db, {
  isGroup, memberId = null, nowMs, excludeRef = null,
  days = CONTEXT_DAYS, maxChars = CONTEXT_MAX_CHARS, search = false
}) {
  if (!isGroup && !Number.isSafeInteger(memberId)) return null;

  const fromMs = nowMs - days * DAY_MS;

  // Groupe : le journal et les livraisons du groupe. Privé : la conversation de
  // ce membre et ce qui lui a été envoyé, jamais le groupe ni un autre membre.
  const entries = [
    ...logEntries(db, {
      include: isGroup ? 'group' : 'private', memberId, fromMs, beforeMs: nowMs + 1, excludeRef
    }),
    ...deliveryEntries(db, {
      include: isGroup ? 'group' : 'member', memberId, fromMs, beforeMs: nowMs + 1
    })
  ];

  const kept = entries.filter((entry) => entry.text !== '');

  if (!kept.length) return null;

  // Les plus récents d'abord : on s'arrête au plafond.
  kept.sort((a, b) => byTime(b, a));

  const lines = [];
  let used = 0;
  let omitted = 0;

  for (const entry of kept) {
    const flat = entry.text.replace(/\s+/g, ' ');
    const line = `${frenchStamp(entry.ts)} | ${entry.who} | ${clip(flat, CONTEXT_LINE_MAX_CHARS)}`;

    if (used + line.length + 1 > maxChars) {
      omitted = kept.length - lines.length;
      break;
    }

    used += line.length + 1;
    lines.push({ line, ts: entry.ts });
  }

  lines.reverse();

  const header = isGroup
    ? `Messages du groupe des ${days} derniers jours, du plus ancien au plus récent (heure de Paris).`
    : `Échanges de cette conversation privée sur les ${days} derniers jours, du plus ancien au plus récent (heure de Paris).`;
  const omission = omitted > 0
    ? `\nLes ${omitted} échanges les plus anciens ne sont pas inclus.` +
      (search ? ' Utilise search_history pour les retrouver.' : '')
    : '';

  return {
    text: `${header}${omission}\n${lines.map((entry) => entry.line).join('\n')}`,
    count: lines.length,
    omitted,
    floorMs: omitted > 0 && lines.length ? lines[0].ts : fromMs
  };
}

// ============================================================
// RECHERCHE (E18)
// ============================================================

const STOP_WORDS = new Set([
  'les', 'des', 'une', 'que', 'qui', 'quoi', 'dans', 'pour', 'avec', 'sur', 'pas', 'est', 'sont',
  'nous', 'vous', 'ils', 'elles', 'elle', 'mais', 'donc', 'quand', 'comme', 'aux', 'ces', 'cet',
  'cette', 'ses', 'mes', 'tes', 'son', 'ton', 'mon', 'par', 'plus', 'fait', 'dit'
]);

export function searchTokens(query) {
  const words = foldText(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const unique = [...new Set(words)];
  const strong = unique.filter((word) => word.length >= 3 && !STOP_WORDS.has(word));

  return (strong.length ? strong : unique.filter((word) => word.length >= 2)).slice(0, 8);
}

function excerpt(text, tokens) {
  const flat = text.replace(/\s+/g, ' ').trim();

  if (flat.length <= SEARCH_EXCERPT_CHARS) return flat;

  const norm = foldText(flat);
  const hit = tokens.map((token) => norm.indexOf(token)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  // foldText peut raccourcir le texte (apostrophes, accents composés) : le
  // décalage reste approximatif, la fenêtre reste dans le texte.
  const start = Math.max(0, Math.min(hit - 100, flat.length - SEARCH_EXCERPT_CHARS));
  const piece = flat.slice(start, start + SEARCH_EXCERPT_CHARS - 2);

  return `${start > 0 ? '…' : ''}${piece}${start + piece.length < flat.length ? '…' : ''}`;
}

// Fenêtres successives, jamais qui se chevauchent. floorMs : ce qui est plus
// récent est déjà dans le contexte de 7 jours (null : rien n'est fourni).
function searchBands(nowMs, floorMs) {
  const top = Math.min(nowMs, Number.isFinite(floorMs) ? floorMs : nowMs);

  return [
    { name: '30_jours', fromMs: nowMs - 30 * DAY_MS, beforeMs: top },
    { name: '90_jours', fromMs: nowMs - 90 * DAY_MS, beforeMs: nowMs - 30 * DAY_MS },
    { name: '1_an', fromMs: nowMs - RETENTION_DAYS * DAY_MS, beforeMs: nowMs - 90 * DAY_MS },
    { name: 'tout', fromMs: 0, beforeMs: nowMs - RETENTION_DAYS * DAY_MS }
  ];
}

function searchBand(db, { isGroup, memberId, band, tokens }) {
  if (band.beforeMs <= band.fromMs) return { rows: [], mode: null };

  const entries = [
    ...logEntries(db, {
      include: isGroup ? 'group' : 'both',
      memberId,
      fromMs: band.fromMs,
      beforeMs: band.beforeMs,
      limit: SEARCH_CANDIDATES
    }),
    ...deliveryEntries(db, {
      include: isGroup ? 'group' : 'both',
      memberId,
      fromMs: Math.max(band.fromMs, 1),
      beforeMs: band.beforeMs
    })
  ];

  const scored = entries.map((entry) => {
    const norm = entry.norm ?? foldText(entry.text);

    return { entry, hits: tokens.filter((token) => norm.includes(token)).length };
  });

  const all = scored.filter((row) => row.hits === tokens.length);
  const any = scored.filter((row) => row.hits > 0);
  const chosen = all.length ? all : any;
  const mode = all.length ? 'tous_les_mots' : (any.length ? 'au_moins_un_mot' : null);

  chosen.sort((a, b) => b.hits - a.hits || b.entry.ts - a.entry.ts);

  return { rows: chosen.slice(0, SEARCH_MAX_RESULTS).map((row) => row.entry), mode };
}

function bandLabel(band) {
  const from = band.fromMs > 0 ? frenchDay(band.fromMs) : null;
  const to = frenchDay(Math.max(band.fromMs, band.beforeMs - 1));

  return from ? `du ${from} au ${to}` : `jusqu'au ${to}`;
}

// Recherche en lecture seule. La portée vient de isGroup et memberId, que le
// code tire de l'identité du message : args ne contient que query et period.
export function searchHistory(db, {
  isGroup, memberId = null, query, period = undefined, nowMs, floorMs = null
}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 200) {
    return { error: 'Paramètres invalides.' };
  }

  if (period !== undefined && !SEARCH_PERIODS.includes(period)) {
    return { error: 'Paramètres invalides.' };
  }

  if (!isGroup && !Number.isSafeInteger(memberId)) {
    return { error: 'Recherche indisponible dans cette conversation.' };
  }

  const tokens = searchTokens(query);

  if (!tokens.length) return { error: 'Paramètres invalides.' };

  const bands = searchBands(nowMs, floorMs);
  const names = SEARCH_PERIODS;
  const start = period === undefined ? 0 : names.indexOf(period);
  const last = period === undefined ? names.length - 1 : start;
  const searched = [];

  for (let i = start; i <= last; i += 1) {
    const band = bands[i];
    const { rows, mode } = searchBand(db, { isGroup, memberId, band, tokens });

    searched.push(band.name);

    if (rows.length) {
      // Du plus récent au plus ancien.
      const ordered = [...rows].sort((a, b) => b.ts - a.ts);

      return {
        trouve: true,
        periode: band.name,
        fenetre: bandLabel(band),
        periode_suivante: names[i + 1] ?? null,
        correspondance: mode,
        resultats: ordered.map((entry) => ({
          date: frenchStamp(entry.ts),
          auteur: entry.who,
          lieu: entry.place,
          extrait: excerpt(entry.text, tokens)
        }))
      };
    }
  }

  const lastBand = bands[last];

  return {
    trouve: false,
    periodes_fouillees: searched,
    fenetre: bandLabel(lastBand),
    periode_suivante: names[last + 1] ?? null,
    message: names[last + 1] === undefined
      ? 'Rien trouvé dans tout l\'historique conservé.'
      : 'Rien trouvé dans cette fenêtre.'
  };
}

// ============================================================
// OBJET UTILISÉ PAR LE RUNTIME ET LE FILTRE DU GROUPE
// ============================================================

let warned = false;

function warnOnce() {
  if (warned) return;

  warned = true;
  // Ni texte, ni numéro, ni identifiant dans le journal.
  console.warn('⚠️ Mémoire conversationnelle indisponible (repli sur l\'historique de 16 messages).');
}

export function createConversationMemory({ db, clock = () => new Date() }) {
  return Object.freeze({
    // Écrit un message privé d'un colocataire (role « user ») ou une réponse du bot
    // (role « bot »). Retourne true si une ligne a été ajoutée.
    recordPrivate({ memberId, role, chatJid, messageId, text, suffix = '' }) {
      try {
        if (!recordingOn(db)) return false;

        return recordMessage(db, {
          scope: 'private',
          conversationMemberId: memberId,
          authorMemberId: role === 'user' ? memberId : null,
          msgRef: messageRef(role === 'user' ? 'in' : 'bot', chatJid, `${messageId}${suffix}`),
          text,
          now: clock()
        });
      } catch {
        warnOnce();
        return false;
      }
    },

    // Groupe : authorMemberId null = le bot.
    recordGroup({ authorMemberId, chatJid, messageId, text, suffix = '' }) {
      try {
        if (!recordingOn(db)) return false;

        return recordMessage(db, {
          scope: 'group',
          authorMemberId,
          msgRef: messageRef(authorMemberId === null ? 'bot' : 'in', chatJid, `${messageId}${suffix}`),
          text,
          now: clock()
        });
      } catch {
        warnOnce();
        return false;
      }
    },

    // Trace d'un geste sans texte (fonction contexte_complet) : ✅ posé ou retiré par l'agent (authorMemberId null),
    // appui sur un bouton (la personne). prefixe « ok: » ou « btn: » : référence propre, qui dit le genre de la ligne
    // à la lecture (noyau/fil.js) et garde l'idempotence.
    recordMarque({ scope, memberId = null, authorMemberId = null, prefixe, chatJid, messageId, text }) {
      try {
        if (!recordingOn(db)) return false;

        return recordMessage(db, {
          scope,
          conversationMemberId: scope === 'private' ? memberId : null,
          authorMemberId,
          msgRef: `${prefixe}${messageRef(prefixe, chatJid, messageId).slice(0, 32 - prefixe.length)}`,
          text,
          now: clock()
        });
      } catch {
        warnOnce();
        return false;
      }
    },

    // Contexte des 7 derniers jours ; null = repli sur l'historique actuel.
    weekContext({ isGroup, memberId, chatJid, messageId }) {
      try {
        const features = memoryFeatures(db);

        if (!features?.week) return null;

        return buildWeekContext(db, {
          isGroup,
          memberId,
          nowMs: clock().getTime(),
          excludeRef: messageRef('in', chatJid, messageId),
          search: features.search
        });
      } catch {
        warnOnce();
        return null;
      }
    }
  });
}
