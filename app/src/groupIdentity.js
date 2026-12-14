// Auteur d'un message du groupe (phase 6, étape E4) : OBSERVATION SEULE.
//
// Ce module ne parle ni à Gemini ni à WhatsApp et n'écrit rien d'autre que
// des compteurs agrégés (hk_group_gate_stats : jour, mode, résultat, raison,
// nombre). Aucun texte de message, aucun numéro, aucun identifiant WhatsApp
// n'est lu pour être conservé : la base elle-même refuse une raison qui
// ressemblerait à un numéro ou à un identifiant (motif GLOB de la table).
//
// - resolveGroupAuthor : fonction pure du plan §4.1. L'auteur est décidé par
//   le code à partir de key.participant et key.participantAlt (numéro, ou
//   @lid vérifié). Aucune écriture d'identité depuis le groupe : la
//   vérification et l'enregistrement d'un @lid restent réservés au premier
//   échange privé (resolveIdentity et verifyMemberIdentity ne changent pas).
// - groupGateMode : HOUSEKEEPER_GROUP_GATE_MODE, « off » par défaut ; « shadow »
//   et « live » (étape E5) sont les seules autres valeurs. Tout le reste vaut
//   « off ». « live » ne suffit jamais à ouvrir Gemini : voir groupGate.js
//   (groupLiveState, trois conditions).
// - createGroupGateObserver : compte l'auteur résolu et, depuis l'étape E5, les
//   décisions du filtre (même table, même écrivain), sans réponse ni appel
//   Gemini.
//
// Le fichier importe isPhoneJid, isLidJid et normalizeLid depuis
// agentRuntime.js, qui importe lui-même ce fichier : cycle sans danger, car
// ces fonctions ne sont appelées qu'à l'exécution, jamais à l'évaluation du
// module.

import { isLidJid, isPhoneJid, normalizeLid } from './agentRuntime.js';
import { parisDay } from './productionOutboxSender.js';

export const GROUP_GATE_MODES = Object.freeze(['off', 'shadow', 'live']);

// 123456:7@s.whatsapp.net -> 123456@s.whatsapp.net (appareil ignoré) ;
// 123456:7@lid -> 123456@lid.
function normalizeJid(jid) {
  return typeof jid === 'string' ? jid.replace(/:\d+@/, '@') : '';
}

// members = loadMemberIdentities(db) : membres actifs, configured ou
// verified, jamais revoked. Retourne { ok: true, member, via } avec via
// « phone » ou « verified_lid », ou { ok: false, reason } avec reason dans
// from_me, ambiguous, conflict, lid_unmapped, unknown.
export function resolveGroupAuthor(key, members) {
  if (key?.fromMe) return { ok: false, reason: 'from_me' };

  const list = Array.isArray(members) ? members : [];
  const ids = [key?.participant, key?.participantAlt]
    .map(normalizeJid)
    .filter(Boolean);
  const phones = ids.filter(isPhoneJid);
  const lids = ids.filter(isLidJid).map(normalizeLid);

  const byPhone = list.filter((m) => phones.includes(m.whatsapp_id));
  const byLid = list.filter(
    (m) => m.status === 'verified' && m.lid_jid && lids.includes(m.lid_jid)
  );

  if (byPhone.length > 1 || byLid.length > 1) {
    return { ok: false, reason: 'ambiguous' };
  }

  if (byPhone[0] && byLid[0] && byPhone[0].member_id !== byLid[0].member_id) {
    return { ok: false, reason: 'conflict' };
  }

  const member = byPhone[0] || byLid[0];

  if (member) {
    return { ok: true, member, via: byPhone[0] ? 'phone' : 'verified_lid' };
  }

  return {
    ok: false,
    reason: lids.length && !phones.length ? 'lid_unmapped' : 'unknown'
  };
}

// Mode du filtre du groupe. Fermé par défaut : « off », « shadow » ou « live »
// (étape E5). Une valeur inconnue vaut « off » et produit un avertissement
// (sans écho de la valeur).
export function groupGateMode(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';

  if (text === '' || text === 'off') return { mode: 'off' };
  if (text === 'shadow') return { mode: 'shadow' };
  if (text === 'live') return { mode: 'live' };

  return {
    mode: 'off',
    warning:
      'HOUSEKEEPER_GROUP_GATE_MODE : valeur inconnue ' +
      '(off, shadow ou live attendus), traitée comme off.'
  };
}

// Résultat compté, sans identifiant : le prénom se retrouve par l'identifiant
// interne du membre (m<id>), jamais par un numéro. Motif accepté par la table :
// [a-z] puis [a-z0-9_] seulement, 40 caractères au plus.
export function gateOutcome(result) {
  if (result.ok) {
    const via = result.via === 'phone' ? 'phone' : 'lid';
    return { outcome: 'recognized', reason: `m${result.member.member_id}_${via}` };
  }

  return { outcome: 'unrecognized', reason: result.reason };
}

function tablePresent(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

const MAX_SEEN = 2000;

export function createGroupGateObserver({
  db,
  mode = 'off',
  loadMembers,
  clock = () => new Date()
}) {
  // WhatsApp relivre parfois le même message : identifiants des derniers
  // messages comptés, en mémoire seulement, jamais écrits ni journalisés.
  const seenIds = new Set();
  let tableWarned = false;
  let writeWarned = false;

  function alreadyCounted(key) {
    const id = key?.id;

    if (typeof id !== 'string' || id === '') return false;
    if (seenIds.has(id)) return true;

    seenIds.add(id);

    if (seenIds.size > MAX_SEEN) {
      seenIds.delete(seenIds.values().next().value);
    }

    return false;
  }

  function increment(day, statsMode, outcome, reason) {
    db.prepare(`
      INSERT INTO hk_group_gate_stats (day, mode, outcome, reason, count)
      VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(day, mode, outcome, reason)
      DO UPDATE SET count = count + 1
    `).run(day, statsMode, outcome, reason);
  }

  // Écrivain unique des compteurs. Ne lève jamais : l'observation ne doit pas
  // gêner le traitement. Retourne vrai si le compteur a été écrit.
  function write(statsMode, outcome, reason) {
    try {
      if (!tablePresent(db, 'hk_group_gate_stats')) {
        if (!tableWarned) {
          tableWarned = true;
          console.warn(
            `⚠️ Mode ${mode} du groupe : table hk_group_gate_stats absente ` +
            '(obligations_admin.py migrate pas encore appliquée), rien n\'est compté.'
          );
        }

        return false;
      }

      increment(parisDay(clock()), statsMode, outcome, reason);

      return true;
    } catch {
      if (!writeWarned) {
        writeWarned = true;
        console.error('❌ Compteur du groupe non écrit (observation seule, sans effet).');
      }

      return false;
    }
  }

  // Auteur résolu, compté. statsMode vaut « shadow » (défaut) ou « live ».
  // Retourne le résultat compté, ou null (mode off, doublon, table absente
  // ou erreur).
  function observe(message, statsMode = 'shadow') {
    if (mode === 'off' || !db) return null;

    try {
      const key = message?.key;

      if (alreadyCounted(key)) return null;

      const result = resolveGroupAuthor(key, loadMembers(db));
      const { outcome, reason } = gateOutcome(result);

      return write(statsMode, outcome, reason) ? { outcome, reason } : null;
    } catch {
      if (!writeWarned) {
        writeWarned = true;
        console.error('❌ Compteur du groupe non écrit (observation seule, sans effet).');
      }

      return null;
    }
  }

  // Décisions du filtre (étape E5) : retained, ignored, closed, reply, avec
  // leur motif. Jamais de texte ni d'identifiant (la table le refuse).
  function count(statsMode, outcome, reason) {
    if (mode === 'off' || !db) return false;

    return write(statsMode, outcome, reason);
  }

  return Object.freeze({ observe, count });
}
