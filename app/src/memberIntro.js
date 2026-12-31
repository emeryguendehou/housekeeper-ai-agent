// ============================================================
// MESSAGE DE PRÉSENTATION
// ============================================================
//
// Envoyé une seule fois à chaque membre (Bruno, Chris ;
// jamais Alex), avant ou avec son premier message privé
// (la répartition du dimanche s'il n'a encore rien reçu).
// La date d'envoi est stockée dans
// hk_member_identity.intro_sent_at : renseignée, plus jamais
// d'envoi.
//
// Le corps réellement envoyé est préparé par
// engine/notification_texts.py (INTRO_TEXT, même texte, vérifié par
// tests/fixtures/notification_texts_expected.json) et envoyé par
// productionOutboxSender.js. Aucun envoi ici.

// E06 6.2 : dans un autre foyer, l'administratrice lue en base (foyer.js) tient cette place. Sans elle, Alex.
import { ADMINISTRATRICE_PAR_DEFAUT } from './foyer.js';

export const INTRO_EXCLUDED_MEMBERS = Object.freeze([ADMINISTRATRICE_PAR_DEFAUT]);

// Texte fixe ; {prénom} est remplacé par le nom du membre.
export const INTRO_TEXT_TEMPLATE =
  'Salut {prénom} 👋 Moi c\'est Housekeeper, l\'assistant ménage de l\'appart, créé par Alex. ' +
  'Je t\'écrirai ici pour le grand ménage, pour t\'envoyer ta répartition et quelques rappels. ' +
  'Tu peux aussi me parler directement si tu as une question. ' +
  'Pense à enregistrer ce numéro sous « Housekeeper Bot » pour me reconnaître 🧹';

export function introText(firstName, { administratrice = ADMINISTRATRICE_PAR_DEFAUT } = {}) {
  if (typeof firstName !== 'string' || !firstName.trim()) {
    throw new Error('Prénom obligatoire.');
  }

  // « créé par Alex » n'est vrai que pour ce foyer : ailleurs, la personne qui administre est nommée.
  const modele = administratrice === ADMINISTRATRICE_PAR_DEFAUT
    ? INTRO_TEXT_TEMPLATE
    : INTRO_TEXT_TEMPLATE.replace('créé par Alex.', () => `administré par ${administratrice}.`);

  return modele.replace('{prénom}', firstName.trim());
}

// member : { name, intro_sent_at } (ligne members + hk_member_identity).
export function introRequired(member, { administratrice = ADMINISTRATRICE_PAR_DEFAUT } = {}) {
  return Boolean(
    member &&
    typeof member.name === 'string' &&
    member.name !== administratrice &&
    !member.intro_sent_at
  );
}
