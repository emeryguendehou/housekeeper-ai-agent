// E08 story 8.3 : bloc « Surveillance » de « fais-moi un état ».
//
// - la surveillance est un programme à part (scripts/surveillance/), lancé toutes les 5 minutes hors de
//   l'agent. Elle écrit data/surveillance/etat.json ; l'agent le lit en lecture seule et ne l'écrit jamais ;
// - jamais de secret : l'état ne contient que des oui et des non pour les canaux d'alerte, jamais une
//   adresse, un numéro ni une clé (INV-9). Le texte libre « detail » de chaque contrôle n'est pas recopié ;
// - lireSurveillance ne lève jamais d'erreur : fichier absent ou illisible, elle rend null ;
// - lignesSurveillance est une fonction pure : aucun deux-points, dates en toutes lettres ;
// - le bloc n'est montré qu'à l'administratrice, par systemReport.js (statusReport), qui est déjà réservé à
//   Alex, en privé, interrupteur health.report.

import { readFileSync } from 'node:fs';

export const SURVEILLANCE_FILE_DEFAULT = '/app/data/surveillance/etat.json';

// Au-delà, la surveillance est tenue pour arrêtée (elle passe toutes les 5 minutes).
export const SURVEILLANCE_MAX_AGE_MINUTES = 15;

// Ordre fixe des contrôles, avec leur libellé. Un contrôle inconnu vient après.
const CONTROLS = Object.freeze([
  ['agent_conteneur', 'Agent'],
  ['whatsapp', 'WhatsApp'],
  ['scheduler', 'Planificateur'],
  ['ia', 'IA'],
  ['regles', 'Fichier de règles']
]);

const CHANNELS = Object.freeze([
  ['poste', 'poste'],
  ['email', 'courriel'],
  ['autre_numero', 'autre numéro'],
  ['relais', 'relais']
]);

const STATUSES = Object.freeze({
  ok: 'en ordre',
  suspect: 'suspect',
  inconnu: 'inconnu'
});

const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MONTHS = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
  'septembre', 'octobre', 'novembre', 'décembre'
];

export function surveillanceFile(env = process.env) {
  return env.HOUSEKEEPER_SURVEILLANCE_ETAT || SURVEILLANCE_FILE_DEFAULT;
}

// Lecture seule. Rend l'état, ou null s'il est absent, illisible ou d'une forme inattendue.
export function lireSurveillance(file = surveillanceFile()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));

    if (
      !data || typeof data !== 'object' || Array.isArray(data) ||
      !data.controles || typeof data.controles !== 'object' || Array.isArray(data.controles)
    ) {
      return null;
    }

    return data;
  } catch {
    return null;
  }
}

// Les dates de la surveillance ont six chiffres de fraction et le suffixe Z : on garde trois chiffres.
function parseMoment(value) {
  if (typeof value !== 'string') return null;

  const date = new Date(value.replace(/(\.\d{3})\d+(Z|[+-]\d{2}:\d{2})$/, '$1$2'));

  return Number.isNaN(date.getTime()) ? null : date;
}

function parisParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value])
  );

  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    time: `${parts.hour}h${parts.minute}`
  };
}

// « dimanche 27 décembre à 12h25 », toujours en heure de Paris.
export function momentEnToutesLettres(date) {
  const { year, month, day, time } = parisParts(date);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay()];

  return `${weekday} ${day === 1 ? '1er' : day} ${MONTHS[month - 1]} à ${time}`;
}

const yesNo = (value) => (value === true ? 'oui' : value === false ? 'non' : 'inconnu');

// Libellé d'un contrôle que l'on ne connaît pas : lettres, chiffres et tirets bas seulement.
function unknownLabel(key) {
  // Contrôle présent seulement quand la sauvegarde est allumée, donc hors de CONTROLS.
  if (key === 'sauvegarde') return 'Sauvegarde';

  return /^[a-z0-9_]{1,40}$/.test(key)
    ? `Contrôle ${key.replaceAll('_', ' ')}`
    : 'Contrôle inconnu';
}

function controlLine(label, control, now) {
  const status = STATUSES[control?.statut] ?? 'inconnu';
  const open = control?.incident && typeof control.incident === 'object' && !control.incident.ferme_le;
  const seen = parseMoment(control?.vu_le);
  const parts = [`${label}, ${status}`];

  if (open) parts.push('alerte en cours');
  parts.push(seen ? `vu le ${momentEnToutesLettres(seen)}` : 'jamais vu');

  return `${parts.join(', ')}.`;
}

// etat : ce que rend lireSurveillance (ou null). now : l'heure de la demande.
// Rend les lignes du bloc, la première étant « Surveillance. ».
export function lignesSurveillance(etat, now = new Date()) {
  const lines = ['Surveillance.'];

  if (!etat || typeof etat !== 'object') {
    return [...lines, 'L\'état de la surveillance est introuvable ou illisible.'];
  }

  const last = parseMoment(etat.dernier_passage);

  if (!last) {
    lines.push('Aucun passage de la surveillance n\'est connu.');
  } else {
    const ageMinutes = (now.getTime() - last.getTime()) / 60_000;

    if (ageMinutes > SURVEILLANCE_MAX_AGE_MINUTES) {
      lines.push(
        `La surveillance ne tourne plus, son dernier passage date du ${momentEnToutesLettres(last)}.`,
        'Les constats suivants sont ceux de ce dernier passage.'
      );
    } else {
      lines.push(`Dernier passage le ${momentEnToutesLettres(last)}.`);
    }
  }

  const controls = etat.controles && typeof etat.controles === 'object' ? etat.controles : {};
  const known = new Set(CONTROLS.map(([key]) => key));

  for (const [key, label] of CONTROLS) lines.push(controlLine(label, controls[key], now));
  for (const key of Object.keys(controls).filter((name) => !known.has(name)).sort()) {
    lines.push(controlLine(unknownLabel(key), controls[key], now));
  }

  const until = parseMoment(etat.maintenance?.jusqu_a);

  if (until && until.getTime() > now.getTime()) {
    lines.push(`Maintenance en cours jusqu'au ${momentEnToutesLettres(until)}, aucune alerte pendant ce temps.`);
  }

  const channels = etat.canaux;

  if (channels && typeof channels === 'object' && !Array.isArray(channels)) {
    lines.push(`Canaux d'alerte, ${CHANNELS.map(([key, label]) => `${label} ${yesNo(channels[key])}`).join(', ')}.`);
  } else {
    lines.push('Canaux d\'alerte inconnus.');
  }

  return lines;
}

// Les lignes du bloc, lues dans le fichier. Ne lève jamais d'erreur.
export function blocSurveillance({ file = surveillanceFile(), now = new Date() } = {}) {
  try {
    return lignesSurveillance(lireSurveillance(file), now);
  } catch {
    return lignesSurveillance(null, now);
  }
}
