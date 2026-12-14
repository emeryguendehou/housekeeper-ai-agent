// Capture locale de vocaux privés pour rejouer de vraies voix hors ligne.
//
// ÉTEINTE PAR DÉFAUT (config/voice.json, clé capture.enabled). Quand elle est
// allumée, seuls les vocaux PRIVÉS d'un membre nommé dans capture.member_names
// sont conservés : jamais un vocal du groupe, jamais un autre membre, jamais un
// membre non rattaché à un nom connu.
//
// Pour chaque vocal capturé, deux fichiers dans data/voice_capture/ (dossier en
// 0700, fichiers en 0600) :
// - <date>-<heure>-<hasard>.ogg : l'audio brut tel que reçu de WhatsApp ;
// - <date>-<heure>-<hasard>.json : la transcription rendue par le conteneur et
//   ses indicateurs (confiance, motif de rejet, durées).
// Le nom ne contient aucun identifiant ni numéro.
//
// Ces fichiers ne sont jamais écrits dans les journaux, jamais publiés, jamais
// copiés ailleurs. Une purge supprime ceux qui ont plus de retention_hours
// (48 h au plus), même quand la capture est éteinte, pour que l'extinction de
// l'interrupteur vide le dossier.
//
// Ce module ne lève jamais : un échec de capture ne doit jamais gêner un vocal.

import { randomBytes } from 'node:crypto';
import {
  chmodSync, chownSync, closeSync, fchmodSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, statSync, unlinkSync, writeSync
} from 'node:fs';
import { join } from 'node:path';

export const VOICE_CAPTURE_DIR =
  process.env.HOUSEKEEPER_VOICE_CAPTURE_DIR || '/app/data/voice_capture';

export const CAPTURE_MAX_RETENTION_HOURS = 48;

// Garde-fou de volume : au-delà, les nouveaux vocaux ne sont plus conservés.
export const CAPTURE_MAX_FILES = 400;

const NAME_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{6}\.(ogg|json)$/;

const pad = (n, width = 2) => String(n).padStart(width, '0');

function stamp(date) {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

// Valide la section capture de voice.json. Absente : éteinte. Retourne une
// configuration normalisée, ou lève une erreur (voice.json invalide : fermé).
export function normalizeCaptureConfig(raw, fail) {
  if (raw === undefined || raw === null) {
    return { enabled: false, memberNames: [], retentionHours: CAPTURE_MAX_RETENTION_HOURS, ownerUid: null, ownerGid: null };
  }

  const ensure = (condition, message) => { if (!condition) fail(message); };

  ensure(typeof raw === 'object' && !Array.isArray(raw), 'capture doit être un objet.');
  ensure(typeof raw.enabled === 'boolean', 'capture.enabled doit être vrai ou faux.');

  const names = raw.member_names ?? [];

  ensure(
    Array.isArray(names) && names.every((n) => typeof n === 'string' && n.trim() !== ''),
    'capture.member_names invalide.'
  );

  const hours = raw.retention_hours ?? CAPTURE_MAX_RETENTION_HOURS;

  ensure(
    typeof hours === 'number' && Number.isFinite(hours) && hours > 0 &&
    hours <= CAPTURE_MAX_RETENTION_HOURS,
    `capture.retention_hours invalide (de 1 à ${CAPTURE_MAX_RETENTION_HOURS}).`
  );

  const id = (value) => value === undefined || value === null ||
    (Number.isInteger(value) && value >= 0 && value <= 4294967294);

  ensure(id(raw.owner_uid) && id(raw.owner_gid), 'capture.owner_uid ou owner_gid invalide.');
  ensure(
    !raw.enabled || names.length > 0,
    'capture.member_names ne doit pas être vide quand la capture est allumée.'
  );

  return {
    enabled: raw.enabled,
    memberNames: names.map((n) => n.trim().toLowerCase()),
    retentionHours: hours,
    ownerUid: raw.owner_uid ?? null,
    ownerGid: raw.owner_gid ?? null
  };
}

export function createVoiceCapture({
  dir = VOICE_CAPTURE_DIR,
  clock = () => Date.now()
} = {}) {
  // Vrai seulement si la capture est allumée ET le vocal est privé ET le membre
  // est nommé. isGroup vrai ou membre inconnu : faux, sans exception.
  function eligible(capture, { isGroup, memberName }) {
    return capture?.enabled === true && isGroup === false &&
      typeof memberName === 'string' &&
      capture.memberNames.includes(memberName.trim().toLowerCase());
  }

  function ensureDir(capture) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);

    if (capture.ownerUid !== null || capture.ownerGid !== null) {
      chownSync(dir, capture.ownerUid ?? -1, capture.ownerGid ?? -1);
    }
  }

  function writeSecret(file, data, capture) {
    const temp = `${file}.tmp`;
    const fd = openSync(temp, 'wx', 0o600);

    try {
      writeSync(fd, data);
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }

    if (capture.ownerUid !== null || capture.ownerGid !== null) {
      chownSync(temp, capture.ownerUid ?? -1, capture.ownerGid ?? -1);
    }

    renameSync(temp, file);
  }

  // Supprime les fichiers capturés de plus de retentionHours (et les restes
  // d'écritures interrompues). Ne touche que les noms produits par ce module.
  function purge(retentionHours = CAPTURE_MAX_RETENTION_HOURS) {
    let removed = 0;

    try {
      const limit = Math.min(retentionHours, CAPTURE_MAX_RETENTION_HOURS) * 3600 * 1000;
      const now = clock();

      for (const name of readdirSync(dir)) {
        if (!NAME_PATTERN.test(name) && !/\.tmp$/.test(name)) continue;
        if (/\.tmp$/.test(name) && !NAME_PATTERN.test(name.slice(0, -4))) continue;

        const file = join(dir, name);

        try {
          if (now - statSync(file).mtimeMs >= limit) {
            unlinkSync(file);
            removed += 1;
          }
        } catch {
          // fichier disparu entre-temps : rien à faire
        }
      }
    } catch {
      // dossier absent : rien à purger
    }

    return removed;
  }

  // P10 « efface mes données » : supprime les vocaux gardés d'UN membre (clé
  // interne members.id, écrite dans le .json). includeUnlabelled : les
  // captures sans membre (avant le 13/12) ne sont supprimées que s'il est le
  // seul membre capturé ; jamais celles d'un autre. Retourne le nombre de
  // fichiers supprimés.
  function eraseMember(memberId, { includeUnlabelled = false } = {}) {
    let removed = 0;
    let names = [];

    try {
      names = readdirSync(dir).filter((name) => NAME_PATTERN.test(name.replace(/\.tmp$/, '')));
    } catch {
      return 0;
    }

    const owner = (base) => {
      try {
        const meta = JSON.parse(readFileSync(join(dir, `${base}.json`), 'utf8'));

        return Number.isSafeInteger(meta.member_id) ? meta.member_id : null;
      } catch {
        return null;
      }
    };
    const owners = new Map();

    for (const name of names) {
      const base = name.slice(0, name.indexOf('.'));

      if (!owners.has(base)) owners.set(base, owner(base));
    }

    for (const name of names) {
      const id = owners.get(name.slice(0, name.indexOf('.')));

      if (id === null ? !includeUnlabelled : id !== memberId) continue;

      try {
        unlinkSync(join(dir, name));
        removed += 1;
      } catch {
        // fichier disparu entre-temps : rien à faire
      }
    }

    return removed;
  }

  // Conserve l'audio et la transcription. Retourne true si les deux fichiers
  // sont écrits, false sinon (jamais d'exception).
  function record(capture, { audio, result, memberId = null }) {
    try {
      if (!capture?.enabled || !audio || !audio.length) return false;

      ensureDir(capture);

      if (readdirSync(dir).filter((n) => NAME_PATTERN.test(n)).length >= CAPTURE_MAX_FILES * 2) {
        return false;
      }

      const base = `${stamp(new Date(clock()))}-${randomBytes(3).toString('hex')}`;
      const meta = {
        member_id: Number.isSafeInteger(memberId) ? memberId : null,
        captured_at: new Date(clock()).toISOString(),
        audio_bytes: audio.length,
        ok: result?.ok === true,
        reason: result?.ok === true ? null : (result?.reason ?? null),
        detail: result?.detail ?? null,
        text: result?.ok === true ? result.text : null,
        confidence: result?.confidence ?? null,
        audio_ms: result?.audioMs ?? null,
        took_ms: result?.tookMs ?? null
      };

      writeSecret(join(dir, `${base}.ogg`), audio, capture);
      writeSecret(join(dir, `${base}.json`), `${JSON.stringify(meta, null, 2)}\n`, capture);

      return true;
    } catch {
      return false;
    }
  }

  return Object.freeze({ eligible, record, purge, eraseMember, dir });
}
