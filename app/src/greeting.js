// Salutation et mentions des messages que le bot envoie de sa propre
// initiative (transports de production : grand ménage et obligations ;
//). Appliquées AU MOMENT DE L'ENVOI seulement :
// les textes stockés, les clés et les empreintes ne changent pas, et les
// messages déjà en file en profitent. Les réponses conversationnelles de
// Gemini ne passent pas par ici.
//
// - privé : « Bonjour Alex. » en première ligne, sans mention, et le prénom
//   du destinataire n'est pas répété juste après ;
// - groupe : « Bonjour à tous. » (ou « Bonjour Alex. » si un seul colocataire est
//   nommé), puis chaque prénom devient une mention WhatsApp ;
// - un texte qui salue déjà (présentation) n'est pas salué deux fois, et
//   « Salut » y devient « Bonjour » ;
// - aucun numéro ni identifiant n'est journalisé ni enregistré ; un
//   identifiant introuvable laisse le prénom en clair, sans bloquer l'envoi.

export const GREETING_EVERYONE = 'Bonjour à tous.';
export const PARTICIPANTS_TIMEOUT_MS = 10_000;

const ALREADY_GREETS = /^([^\p{L}\p{N}]*)(?:Salut|Coucou|Bonsoir|Bonjour)(?![\p{L}\p{N}_])/u;
const PHONE_JID = /^\d+@s\.whatsapp\.net$/;
const MENTIONABLE_JID = /^\d+@(?:s\.whatsapp\.net|lid)$/;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 123:7@lid -> 123@lid (appareil ignoré).
function bareJid(jid) {
  return typeof jid === 'string' ? jid.replace(/:\d+@/, '@') : '';
}

// Message privé. name : prénom du destinataire.
export function privateText(body, name) {
  if (ALREADY_GREETS.test(body)) return body.replace(ALREADY_GREETS, '$1Bonjour');

  if (!name) return `Bonjour.\n${body}`;

  // « 🪟 Alex, demain… » devient « 🪟 Demain… » : seul le prénom du
  // destinataire, en tête du message, est retiré.
  const lead = body.match(
    new RegExp(`^([^\\p{L}\\p{N}]*)${escapeRegex(name)}\\s*,\\s*`, 'u')
  );
  let rest = body;

  if (lead) {
    const tail = body.slice(lead[0].length);

    rest = lead[1] + tail.charAt(0).toLocaleUpperCase('fr-FR') + tail.slice(1);
  }

  return `Bonjour ${name}.\n${rest}`;
}

// Identifiant à mentionner : celui sous lequel le groupe désigne la personne
// (numéro, ou @lid dans un groupe adressé par @lid). La personne est retrouvée
// par son numéro ou par son @lid vérifié. Rien ou plusieurs : null.
export function mentionJid(member, participants) {
  if (!member || !Array.isArray(participants)) return null;

  const phone = PHONE_JID.test(member.whatsapp_id || '') ? member.whatsapp_id : null;
  const lid = bareJid(member.lid_jid) || null;
  const found = participants.filter((participant) => {
    const ids = [participant?.id, participant?.phoneNumber, participant?.lid]
      .map(bareJid)
      .filter(Boolean);

    return Boolean((phone && ids.includes(phone)) || (lid && ids.includes(lid)));
  });

  if (found.length !== 1) return null;

  const jid = bareJid(found[0].id);

  return MENTIONABLE_JID.test(jid) ? jid : null;
}

// Message du groupe. members : [{ name, whatsapp_id, lid_jid }] ;
// participants : ceux du groupe WhatsApp, ou null. everyone : « Bonjour à
// tous. » même si un seul colocataire est nommé (annonce des tâches faites).
export function groupContent(body, { members = [], participants = null, everyone = false } = {}) {
  const names = [...new Set(members.map((member) => member.name).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const pattern = names.length
    ? new RegExp(
      `(?<![\\p{L}\\p{N}_])(?:${names.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}_])`,
      'gu'
    )
    : null;
  const concerned = new Set(pattern ? body.match(pattern) || [] : []);
  const greeting = !everyone && concerned.size === 1
    ? `Bonjour ${[...concerned][0]}.`
    : GREETING_EVERYONE;
  const greeted = ALREADY_GREETS.test(body)
    ? body.replace(ALREADY_GREETS, '$1Bonjour')
    : `${greeting}\n${body}`;
  const mentions = [];
  const text = pattern
    ? greeted.replace(pattern, (name) => {
      const same = members.filter((member) => member.name === name);
      const jid = same.length === 1 ? mentionJid(same[0], participants) : null;

      if (!jid) return name;
      if (!mentions.includes(jid)) mentions.push(jid);

      return `@${jid.split('@')[0]}`;
    })
    : greeted;

  return mentions.length ? { text, mentions } : { text };
}

export function loadGreetingMembers(db) {
  const members = db.prepare(
    'SELECT id, name, whatsapp_id FROM members WHERE active = 1'
  ).all();
  let verified = [];

  try {
    verified = db.prepare(`
      SELECT member_id, lid_jid FROM hk_member_identity
      WHERE status = 'verified' AND lid_jid IS NOT NULL
    `).all();
  } catch {
    // Table d'identités absente : les mentions se font par le numéro.
  }

  return members.map((member) => ({
    id: member.id,
    name: member.name,
    whatsapp_id: member.whatsapp_id,
    lid_jid: verified.find((row) => row.member_id === member.id)?.lid_jid ?? null
  }));
}

// Contenu à envoyer pour une livraison (nm_delivery ou ob_delivery). Ne lève
// jamais : en cas d'erreur, le texte préparé part tel quel.
export function greetDelivery(db, row, participants = null) {
  try {
    const members = loadGreetingMembers(db);

    if (row.audience === 'group') {
      return groupContent(row.body, { members, participants, everyone: row.everyone === true });
    }

    const own = members.find((member) => member.id === row.member_id);

    return { text: privateText(row.body, own?.name) };
  } catch {
    return { text: row.body };
  }
}

// Participants du groupe, pour les mentions. Lecture seule, bornée dans le
// temps ; null si elle échoue (le message part avec les prénoms en clair).
export async function readParticipants(groupParticipants, timeoutMs = PARTICIPANTS_TIMEOUT_MS) {
  if (typeof groupParticipants !== 'function') return null;

  let timer = null;

  try {
    const list = await Promise.race([
      Promise.resolve().then(groupParticipants),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, null); })
    ]);

    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
