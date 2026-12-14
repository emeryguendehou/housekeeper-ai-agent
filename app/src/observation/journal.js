// Journal local des messages du groupe (autorisé par l'administrateur du groupe le 2026-11-29).
//
// But : constituer des exemples réels étiquetés (tâche ménagère ou non) pour mesurer la précision et
// réentraîner le classificateur. Activé uniquement par OBSERVATION_STORE_MESSAGES=true.
//
// - Un enregistrement par message texte du groupe autorisé (jamais les autres discussions, jamais les
//   messages du bot, jamais l'historique, jamais de média).
// - Fichier JSON Lines en ajout seul, répertoire 0700, fichier 0600, sur le disque local uniquement.
// - Aucun numéro, JID, identifiant WhatsApp ni nom affiché : l'auteur est un code HMAC-SHA256 tronqué,
//   avec une clé aléatoire locale (journal.key, 0600) ; il permet de regrouper les messages d'une même
//   personne sans l'identifier dans le fichier.
// - Les mentions @numéro du texte et de la citation sont remplacées par « @membre ».
// - Rien n'est journalisé dans la console ; une erreur d'écriture n'affiche que son code.
//
// Références de messages (2026-12-08) : l'identifiant WhatsApp d'un message n'est jamais écrit ; il est
// remplacé par un code HMAC-SHA256 tronqué (16 hex, `msg_ref`), avec la même clé. Une réponse citée porte
// `quoted_ref`, une réaction porte `target_ref` : les trois se comparent sans révéler l'identifiant.
//
// Réactions : fichier séparé `reactions.jsonl` (mêmes protections, même file d'écriture), une ligne par
// événement de réaction : émoji (jamais de texte libre), retrait ou non, auteur et cible pseudonymisés.
// `messages.jsonl` n'est pas modifié par les réactions.

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFile, chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile
} from 'node:fs/promises';
import { join } from 'node:path';

export const JOURNAL_SCHEMA = 'housekeeper-observation-journal/1';
export const REACTIONS_SCHEMA = 'housekeeper-observation-reactions/1';
export const MAX_STORED_CHARS = 4000;
// Conservation 12 mois.
export const RETENTION_DAYS = 365;

// Une mention WhatsApp (« @ » + numéro de téléphone ou identifiant LID) devient « @membre » : le journal
// sert à entraîner le classificateur et ne doit garder aucun numéro (accord de l'utilisateur, 2026-12-06).
export const MENTION_PLACEHOLDER = '@membre';
const MENTION_RE = /@\+?\d{6,}/g;

export function scrubMentions(text) {
  return typeof text === 'string' ? text.replace(MENTION_RE, MENTION_PLACEHOLDER) : text;
}

function clip(text) {
  if (typeof text !== 'string') return null;
  const clean = scrubMentions(text);
  return clean.length > MAX_STORED_CHARS ? clean.slice(0, MAX_STORED_CHARS) : clean;
}

async function loadOrCreateKey(file) {
  try {
    const hex = (await readFile(file, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32);
  const fh = await open(file, 'wx', 0o600);
  try {
    await fh.writeFile(key.toString('hex') + '\n', 'utf8');
  } finally {
    await fh.close();
  }
  return key;
}

// Code auteur : HMAC-SHA256 tronqué (12 hex).
export function authorCode(key, author) {
  if (typeof author !== 'string' || author === '') return null;
  return createHmac('sha256', key).update(author).digest('hex').slice(0, 12);
}

// Référence d'un message WhatsApp : HMAC-SHA256 tronqué (16 hex), domaine distinct de celui des auteurs.
export function refCode(key, waId) {
  if (typeof waId !== 'string' || waId === '') return null;
  return createHmac('sha256', key).update(`wa-msg:${waId}`).digest('hex').slice(0, 16);
}

function isoFromMs(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Réécrit un fichier JSON Lines sans les lignes désignées par `drop`. Une ligne
// illisible est gardée. Retourne le nombre de lignes retirées.
async function rewriteWithout(path, drop) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = lines.filter((line) => {
    let row;
    try { row = JSON.parse(line); } catch { return true; }
    return !drop(row);
  });
  if (kept.length === lines.length) return 0;
  const temp = `${path}.tmp`;
  await writeFile(temp, kept.map((line) => `${line}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, path);
  return lines.length - kept.length;
}

export function createJournal({ dir, log = console.error, now = () => new Date() }) {
  if (typeof dir !== 'string' || dir === '') throw new Error('dir requis');
  const file = join(dir, 'messages.jsonl');
  const reactionsFile = join(dir, 'reactions.jsonl');
  const keyFile = join(dir, 'journal.key');
  let ready = null;
  let writes = Promise.resolve();

  function init() {
    ready ??= (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      return loadOrCreateKey(keyFile);
    })();
    return ready;
  }

  // Ajout d'une ligne JSON, dans la file d'écriture commune. `build(key)` fabrique la ligne.
  function append(target, label, build) {
    const run = writes.then(async () => {
      try {
        const key = await init();
        const row = build(key);
        const fh = await open(target, 'a', 0o600);
        try {
          await fh.appendFile(JSON.stringify(row) + '\n', 'utf8');
        } finally {
          await fh.close();
        }
        return true;
      } catch (error) {
        log(`⚠️ ${label} : écriture impossible (${error.code ?? error.name}).`);
        return false;
      }
    });
    writes = run;
    return run;
  }

  // entry : { author, timestampSeconds, text, isReply, quotedText, quotedId, messageId, keyword, outcome }
  // outcome : { decision, confidence, route } | { error } | { skipped }
  // messageId / quotedId : identifiants WhatsApp, jamais écrits tels quels (msg_ref / quoted_ref).
  function record(entry) {
    return append(file, 'Journal des messages', (key) => {
      const ts = entry.timestampSeconds;
      return {
        schema: JOURNAL_SCHEMA,
        id: randomUUID(),
        message_time: Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : null,
        recorded_at: now().toISOString(),
        author: authorCode(key, entry.author),
        msg_ref: refCode(key, entry.messageId),
        text: clip(entry.text),
        is_reply: Boolean(entry.isReply),
        quoted_text: clip(entry.quotedText),
        quoted_ref: refCode(key, entry.quotedId),
        keyword: Boolean(entry.keyword),
        model: entry.outcome ?? null
      };
    });
  }

  // entry : { author, reactionId, timestampSeconds, senderMs, emoji, removed, invalid,
  //           targetId, targetFromBot, targetParticipant }
  // Un événement par ligne ; la dernière réaction d'un auteur sur une cible l'emporte (voir stats.js).
  function recordReaction(entry) {
    return append(reactionsFile, 'Journal des réactions', (key) => {
      const ts = entry.timestampSeconds;
      const fromBot = Boolean(entry.targetFromBot);
      return {
        schema: REACTIONS_SCHEMA,
        id: randomUUID(),
        ref: refCode(key, entry.reactionId),
        reaction_time: isoFromMs(entry.senderMs) ?? (Number.isFinite(ts) ? isoFromMs(ts * 1000) : null),
        recorded_at: now().toISOString(),
        author: authorCode(key, entry.author),
        emoji: typeof entry.emoji === 'string' ? entry.emoji : null,
        removed: Boolean(entry.removed),
        invalid: Boolean(entry.invalid),
        target_ref: refCode(key, entry.targetId),
        target_from_bot: fromBot,
        target_author: fromBot ? null : authorCode(key, entry.targetParticipant)
      };
    });
  }

  // Retire les messages et réactions de plus de 12 mois, les étiquettes des
  // messages retirés et les anciennes copies « messages.jsonl.* ».
  function purge() {
    const run = writes.then(async () => {
      try {
        const cutoff = now().getTime() - RETENTION_DAYS * 86_400_000;
        const expired = (row) => Date.parse(row?.recorded_at) < cutoff;
        const removedIds = new Set();
        let removed = await rewriteWithout(file, (row) => {
          if (!expired(row)) return false;
          removedIds.add(row.id);
          return true;
        });
        removed += await rewriteWithout(reactionsFile, expired);
        await rewriteWithout(join(dir, 'labels.jsonl'), (row) => removedIds.has(row.id));
        for (const name of await readdir(dir)) {
          if (!name.startsWith('messages.jsonl.')) continue;
          if ((await stat(join(dir, name))).mtimeMs < cutoff) await rm(join(dir, name));
        }
        return removed;
      } catch (error) {
        if (error.code !== 'ENOENT') log(`⚠️ Journal des messages : purge impossible (${error.code ?? error.name}).`);
        return 0;
      }
    });
    writes = run;
    return run;
  }

  return Object.freeze({ record, recordReaction, purge, file, reactionsFile, idle: () => writes });
}

// Lecture (outils d'étiquetage et de statistiques). Lignes invalides ignorées et comptées.
export async function readJsonl(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { rows: [], invalid: 0 };
    throw error;
  }
  const rows = [];
  let invalid = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { invalid += 1; }
  }
  return { rows, invalid };
}

export async function appendJsonl(path, row) {
  await appendFile(path, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
}
