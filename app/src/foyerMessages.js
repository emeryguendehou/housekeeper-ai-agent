// E06 6.4 et 6.5 : messages privés de l'accueil et des arrivées et départs (table fo_messages, schema/e06.sql).
//
// Ils sont écrits dans la base (par l'agent en marche ou par tools/foyerAdmin.js) puis envoyés par l'agent. La file
// wa_sortie porte la clé « foyer:<clé>:<tentative> » : un redémarrage ne renvoie rien ; seul un envoi expiré (jamais
// parti) est retenté. Un message spontané part entre 10 h et 21 h, hors jour de silence ; une réponse à
// l'administratrice part tout de suite. Une fonction éteinte ne laisse rien partir.

import { jourParlant, lectureRefusee, noterDemande } from './accord.js';
import { estAllumee, tableFonctions } from './fonctions.js';
import { createWaSortie } from './waSortie.js';

export const DEBUT_ENVOI = 10;
export const FIN_ENVOI = 21;

const NUMERO = /^\d+@s\.whatsapp\.net$/;

const heureParis = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });

export function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

// Interrupteur d'une fonction neuve : sans la table des interrupteurs, elle est éteinte.
export function fonctionOuverte(db, nom) {
  try {
    return tableFonctions(db) && estAllumee(db, nom);
  } catch {
    return false;
  }
}

export function momentDEnvoi(db, now) {
  const heure = Number(heureParis.format(now));

  return heure >= DEBUT_ENVOI && heure < FIN_ENVOI && jourParlant(db, now);
}

// Écrit un message à envoyer. cle unique : rejouer n'écrit rien. Retourne vrai si le message est nouveau.
export function mettreMessage(db, {
  cle, memberId, fonction, texte, boutons = null, effet = null, reponse = false, now = new Date()
}) {
  return db.prepare(`
    INSERT OR IGNORE INTO fo_messages (cle, member_id, fonction, effet, reponse, texte, boutons_json, cree_le)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cle, memberId, fonction, effet, reponse ? 1 : 0, texte, boutons ? JSON.stringify(boutons) : null,
    now.toISOString()
  ).changes === 1;
}

export function messageConnu(db, cle) {
  return tableExiste(db, 'fo_messages') && db.prepare('SELECT 1 FROM fo_messages WHERE cle = ?').get(cle) !== undefined;
}

// Un message qui n'a plus lieu d'être (question devenue sans objet) ne part pas.
export function abandonnerMessage(db, cle) {
  db.prepare("UPDATE fo_messages SET etat = 'abandonné' WHERE cle = ? AND etat = 'à envoyer'").run(cle);
}

function destinataire(db, memberId) {
  return db.prepare(`
    SELECT m.name, m.whatsapp_id, m.active, h.status, h.private_delivery_enabled AS prive
    FROM members m LEFT JOIN hk_member_identity h ON h.member_id = m.id
    WHERE m.id = ?
  `).get(memberId);
}

// Ce que le message a fait une fois parti : la demande d'accord est notée (ses boutons sont alors reconnus), la
// présentation est marquée faite.
function appliquerEffet(db, message, messageId, now) {
  if (message.effet === 'accord') {
    noterDemande(db, { memberId: message.member_id, cle: `foyer:${message.cle}`, messageId, now });
  }

  if (message.effet === 'presentation') {
    db.prepare('UPDATE hk_member_identity SET intro_sent_at = ?, updated_at = ? WHERE member_id = ? AND intro_sent_at IS NULL')
      .run(now.toISOString(), now.toISOString(), message.member_id);
  }
}

// Envoie ce qui attend. sortie : createWaSortie. Retourne le nombre de messages partis. Ne lève jamais pour un envoi.
export async function envoyerMessages(db, { sortie, now = new Date() }) {
  if (!tableExiste(db, 'fo_messages')) return 0;

  const attente = db.prepare("SELECT * FROM fo_messages WHERE etat = 'à envoyer' ORDER BY id").all();
  let partis = 0;

  for (const message of attente) {
    if (!fonctionOuverte(db, message.fonction)) continue;

    const vers = destinataire(db, message.member_id);
    const refus = message.effet !== 'accord' && !message.reponse && lectureRefusee(db, message.member_id);

    if (!vers || !vers.active || vers.status === 'revoked' || refus) {
      abandonnerMessage(db, message.cle);
      continue;
    }

    // Envoi privé fermé ou numéro inconnu : le message attend.
    if (vers.prive !== 1 || !NUMERO.test(vers.whatsapp_id || '')) continue;
    if (!message.reponse && !momentDEnvoi(db, now)) continue;

    let etat;
    let envoye = null;

    try {
      const resultat = await sortie.envoyer({
        cle: `foyer:${message.cle}:${message.tentative}`,
        chat: vers.whatsapp_id,
        content: {
          text: message.texte,
          ...(message.boutons_json ? { doneButtons: JSON.parse(message.boutons_json) } : {})
        }
      });

      etat = resultat.etat;
      envoye = resultat.sent?.key?.id ?? null;
    } catch (erreur) {
      // wa_sortie a gardé « expiré » (plafond de rythme, rien n'est parti) ou « ambigu » : lu au passage suivant.
      console.warn(`⚠️ Message du foyer non envoyé (${erreur.name}).`);
      continue;
    }

    // « ambigu » : peut-être parti, jamais renvoyé.
    if (etat === 'envoyé' || etat === 'ambigu') {
      db.prepare("UPDATE fo_messages SET etat = 'envoyé', envoye_le = ? WHERE id = ?").run(now.toISOString(), message.id);
      appliquerEffet(db, message, envoye, now);
      partis += 1;
    } else if (etat === 'expiré') {
      db.prepare('UPDATE fo_messages SET tentative = tentative + 1 WHERE id = ?').run(message.id);
    }
  }

  return partis;
}

export function sortieDuFoyer(db, { sendMessage, isConnected, clock = () => new Date() }) {
  return createWaSortie({ db, sendMessage, isConnected, clock });
}
