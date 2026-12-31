// E02 story 2.6 : un seul message par personne et par moment (fonction « regroupement », ancien nom d'interrupteur
// messages.regroupement, éteinte par défaut).
//
// Ce que ce fichier fait : décider quelles livraisons préparées partent en UN message, et composer le texte de ce message à
// partir des textes qui existent déjà. Aucun texte nouveau. Aucun accès réseau, aucune écriture : l'envoi est dans
// productionOutboxSender.js (deliverBundle), les contrôles de chaque ligne restent ceux du transport qui la possède.
//
// Un message regroupé = plusieurs lignes de nm_delivery et d'ob_delivery qui partagent un message_id. Chaque ligne garde sa
// clé, son statut et ses contrôles ; aucune colonne ni table nouvelle. Le relevé d'OKR-4 compte déjà « même message_id =
// 1 message » (scripts/hk_messages_semaine.py).
//
// Moment : « matin » si l'heure de départ est avant 12 h 00, « soir » entre 18 h 00 et 18 h 59 ; toute autre heure est un
// moment à elle seule. Le message part quand TOUTES les lignes du moment ont atteint leur heure (10 h 05 au groupe, à cause
// du planning des volets).
//
// Regroupables
//  - membre : nm_delivery cleaning_assignment et cleaning_reminder ; ob_delivery initiative, turn_nudge des textiles,
//    calendar_reminder, retard_alert ;
//  - groupe : nm_delivery cleaning_announcement et ob_delivery weekly_planning.
// Jamais regroupés : présentation, échanges (agreement_*), remplacements (replacement_*), tous les messages d'aspirateur
// (règle du foyer : les relances d'aspirateur partent à part), annonce des tâches faites, bilans.
//
// Les lecteurs (réactions, mémoire, boutons) lisent un message regroupé même quand la fonction est éteinte : des lignes
// déjà envoyées ensemble le restent.

import { GREETING_EVERYONE, privateText } from './greeting.js';
import { interrupteurs } from './fonctions.js';
import { introRequired } from './memberIntro.js';
import { nomAdministratrice } from './foyer.js';

export const FONCTION_REGROUPEMENT = 'regroupement';
export const INTERRUPTEUR_REGROUPEMENT = 'messages.regroupement';
// Raison inscrite au journal quand une ligne est réservée pour un message regroupé.
export const MOTIF_REGROUPE = 'regroupe';
// Raison d'attente (console seulement, jamais d'écriture) d'une ligne dont une voisine du même moment n'est pas prête.
export const MOTIF_ATTENTE = 'regroupement';
// Raison d'attente (console seulement) d'une répartition privée du dimanche tant que l'annonce au groupe n'est pas partie.
export const MOTIF_ATTENTE_ANNONCE = 'annonce_du_groupe';

// Marge pour les mentions du groupe (un prénom devient @numéro) : le texte final ne dépasse jamais la limite.
const MARGE_GROUPE = 60;
// Un texte qui salue déjà (présentation) n'entre pas dans un message regroupé : une seule salutation par message.
const SALUE_DEJA = /^([^\p{L}\p{N}]*)(?:Salut|Coucou|Bonsoir|Bonjour)(?![\p{L}\p{N}_])/u;

export const TABLE_NM = 'nm_delivery';
export const TABLE_OB = 'ob_delivery';
export const MAX_BODY = 1500;

// Ordre des sujets dans un message privé : répartition, rappel, initiative, textiles, veille des volets, retard.
const RANG_MEMBRE = Object.freeze({
  cleaning_assignment: 0,
  cleaning_reminder: 1,
  initiative: 2,
  turn_nudge: 3,
  calendar_reminder: 4,
  retard_alert: 5
});

// Au groupe : l'annonce, puis le planning des volets.
const RANG_GROUPE = Object.freeze({ cleaning_announcement: 0, weekly_planning: 1 });

// ============================================================
// Fonction allumée
// ============================================================

// Vrai si la fonction est allumée en base. Fermé en cas de doute (table absente, liste illisible). Ne lève jamais.
export function regroupementAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_REGROUPEMENT] === true;
  } catch {
    return false;
  }
}

// ============================================================
// Règles pures
// ============================================================

// Moment d'une heure de départ HH:MM.
export function momentDe(heure) {
  if (typeof heure !== 'string' || !/^\d{2}:\d{2}$/.test(heure)) return `heure:${heure}`;
  if (heure < '12:00') return 'matin';
  if (heure >= '18:00' && heure < '19:00') return 'soir';

  return `heure:${heure}`;
}

// La ligne peut-elle faire partie d'un message regroupé ? table : 'nm_delivery' ou 'ob_delivery'.
export function regroupable(table, row) {
  if (!row || typeof row.kind !== 'string') return false;

  if (row.audience === 'group') {
    if (row.member_id !== null && row.member_id !== undefined) return false;

    return (table === TABLE_NM && row.kind === 'cleaning_announcement') ||
      (table === TABLE_OB && row.kind === 'weekly_planning');
  }

  if (row.audience !== 'member' || row.member_id === null || row.member_id === undefined) return false;

  if (table === TABLE_NM) return row.kind === 'cleaning_assignment' || row.kind === 'cleaning_reminder';

  if (table === TABLE_OB) {
    // Textiles seulement : l'aspirateur d'entretien ne se regroupe jamais.
    if (row.kind === 'turn_nudge') return row.obligation === 'laundry';

    return row.kind === 'initiative' || row.kind === 'calendar_reminder' || row.kind === 'retard_alert';
  }

  return false;
}

// Rang du sujet dans le message (petit d'abord).
export function rangDe(table, row) {
  const rangs = row?.audience === 'group' ? RANG_GROUPE : RANG_MEMBRE;

  return rangs[row?.kind] ?? 99;
}

function comparer(a, b) {
  const rang = rangDe(a.table, a.row) - rangDe(b.table, b.row);

  if (rang) return rang;

  const cleA = String(a.row.delivery_key);
  const cleB = String(b.row.delivery_key);

  return cleA < cleB ? -1 : cleA > cleB ? 1 : 0;
}

export function trierLignes(lignes) {
  return [...lignes].sort(comparer);
}

// Partie d'un message privé : le texte stocké sans « Prénom, » de tête (première lettre en majuscule), comme
// greeting.privateText le fait pour le premier sujet d'un message seul.
function partiePrivee(body, prenom) {
  const sortie = privateText(body, prenom);
  const prefixe = `Bonjour ${prenom}.\n`;

  return sortie.startsWith(prefixe) ? sortie.slice(prefixe.length) : sortie;
}

// Le rappel du grand ménage finit par « Si c'est déjà fait, ignore ce message. » : au milieu d'un message regroupé, « ce
// message » désignerait tout le message. À l'assemblage, il devient « ce rappel ».
const IGNORE_CE_MESSAGE = /ignore ce message\.\s*$/;

function parlerDuRappel(row, texte) {
  return row.kind === 'cleaning_reminder' ? texte.replace(IGNORE_CE_MESSAGE, 'ignore ce rappel.') : texte;
}

// Texte composé des lignes, sans salutation : les textes stockés dans l'ordre des sujets, séparés par une ligne vide.
// prenom : prénom du destinataire d'un message privé (retiré en tête de chaque partie) ; null au groupe.
export function composerCorps(lignes, prenom = null) {
  // Agent proactif : un message de l'agent partage son message_id avec les lignes qu'il couvre. Ce qui a été dit est
  // le texte de l'agent, pas les textes fixes des lignes couvertes (qui ne sont pas partis tels quels).
  const decision = lignes.find(({ row }) => row?.kind === 'agent_message' && /^ob:agent:decision:/.test(String(row.delivery_key)));

  if (decision) {
    return decision.row.audience === 'member' && prenom ? partiePrivee(decision.row.body, prenom) : decision.row.body;
  }

  return trierLignes(lignes)
    .map(({ row }) => parlerDuRappel(row, row.audience === 'member' && prenom ? partiePrivee(row.body, prenom) : row.body))
    .join('\n\n');
}

// Message privé complet : « Bonjour Bruno. » puis les parties séparées par une ligne vide. parties : textes déjà
// débarrassés du prénom de tête (composerCorps).
export function composerPrive(corps, prenom) {
  return privateText(corps, prenom);
}

// Le texte composé peut-il partir en un message ? Même limite que les livraisons seules : 1500 caractères, aucun
// deux-points. Sinon la voie normale reprend (un message par ligne), jamais un message coupé.
export function compositionRefusee(texteFinal) {
  if (typeof texteFinal !== 'string' || !texteFinal.trim()) return 'invalid_body';
  if (texteFinal.length > MAX_BODY) return 'too_long';
  if (texteFinal.includes(':')) return 'colon';

  return null;
}

// ============================================================
// Lecture des lignes
// ============================================================

function tablePresente(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

export function prenomDe(db, memberId) {
  try {
    return db.prepare('SELECT name FROM members WHERE id = ?').get(memberId)?.name ?? null;
  } catch {
    return null;
  }
}

// Lignes qui partagent un message_id (un message regroupé, ou un message seul : une ligne). statuts : liste de statuts
// retenus, ou null pour tous. Triées dans l'ordre des sujets. Ne lève jamais.
export function lignesDuMessage(db, messageId, statuts = null) {
  const lignes = [];

  if (!messageId) return lignes;

  try {
    for (const table of [TABLE_NM, TABLE_OB]) {
      if (!tablePresente(db, table)) continue;

      for (const row of db.prepare(`SELECT * FROM ${table} WHERE message_id = ?`).all(messageId)) {
        if (!statuts || statuts.includes(row.status)) lignes.push({ table, row });
      }
    }
  } catch {
    return [];
  }

  return trierLignes(lignes);
}

// Lignes regroupables encore planned ce jour-là, avec leur heure de départ. depart(table, row) : heure HH:MM.
function lignesPlanifiees(db, jour, depart) {
  const lignes = [];

  for (const table of [TABLE_NM, TABLE_OB]) {
    if (!tablePresente(db, table)) continue;

    for (const row of db.prepare(
      `SELECT * FROM ${table} WHERE status = 'planned' AND delivery_day = ?`
    ).all(jour)) {
      if (!regroupable(table, row)) continue;

      let heure;

      try {
        heure = depart(table, row);
      } catch {
        continue;
      }

      // Heure de départ illisible : la ligne n'est jamais regroupée, la voie normale la traite.
      if (typeof heure !== 'string') continue;

      lignes.push({ table, row, heure });
    }
  }

  return lignes;
}

// Membres dont la présentation est encore à faire (intro_sent_at vide) ou qui ont une présentation encore à envoyer ce jour :
// jamais regroupés, la présentation part d'abord et seule. Un membre qui n'en reçoit jamais (INTRO_EXCLUDED_MEMBERS, Alex)
// n'est pas écarté : son intro_sent_at reste vide.
function membresSansPresentation(db, jour) {
  const sans = new Set();

  try {
    for (const { member_id: id, name, intro_sent_at: envoyee } of db.prepare(`
      SELECT i.member_id, m.name, i.intro_sent_at FROM hk_member_identity AS i
      LEFT JOIN members AS m ON m.id = i.member_id
    `).all()) {
      if (typeof name === 'string' ? introRequired({ name, intro_sent_at: envoyee }, { administratrice: nomAdministratrice(db) }) : !envoyee) sans.add(id);
    }

    if (tablePresente(db, TABLE_NM)) {
      for (const { member_id: id } of db.prepare(`
        SELECT member_id FROM nm_delivery
        WHERE kind = 'introduction' AND delivery_day = ? AND status = 'planned'
      `).all(jour)) {
        sans.add(id);
      }
    }
  } catch {
    // Identités illisibles : fermé en cas de doute, personne n'est regroupé.
    return null;
  }

  return sans;
}

// Répartition privée du dimanche (nm_delivery cleaning_assignment) : le groupe doit lire l'annonce avant que chacun reçoive
// sa part. Avec le regroupement, l'annonce attend le planning des volets (10 h 05) ; la répartition attend donc que
// l'annonce du même jour soit partie (statut ni planned ni reserved). Sans envoi au groupe (groupe faux), l'annonce ne
// partirait jamais : rien n'attend. annonceFaite(clé) : vrai si l'annonce vient d'être simulée (mode simulation).
// Lecture seule, fermé en cas de doute (rien n'attend). Fonction éteinte : l'appelant n'appelle pas cette fonction.
export function repartitionRetenue(db, table, row, { groupe = true, annonceFaite = () => false } = {}) {
  if (!groupe || table !== TABLE_NM || row?.kind !== 'cleaning_assignment' || row.audience !== 'member') return false;

  try {
    return db.prepare(`
      SELECT delivery_key FROM nm_delivery
      WHERE kind = 'cleaning_announcement' AND audience = 'group' AND delivery_day = ?
        AND status IN ('planned', 'reserved')
    `).all(row.delivery_day).some((annonce) => !annonceFaite(annonce.delivery_key));
  } catch {
    return false;
  }
}

// Groupes de deux lignes ou plus, par destinataire et par moment. Chaque groupe :
// { destinataire: 'groupe' | identifiant du membre, moment, lignes (dans l'ordre des sujets), prete (toutes les lignes ont
// atteint leur heure à `heure`, et aucune répartition n'attend l'annonce du groupe), derniere (heure la plus tardive du
// moment) }.
// options : depart(table, row) -> HH:MM ; heure : HH:MM de Paris maintenant (absent : prete vaut false) ;
// membres, groupe : destinataires autorisés par le transport ; annonceFaite : voir repartitionRetenue.
export function groupesDuJour(db, jour, { depart, heure = null, membres = true, groupe = true, annonceFaite = () => false }) {
  const sans = membresSansPresentation(db, jour);

  if (sans === null) return [];

  const parDestinataire = new Map();

  for (const ligne of lignesPlanifiees(db, jour, depart)) {
    const audience = ligne.row.audience;

    if (audience === 'group' ? !groupe : !membres) continue;
    if (audience === 'member' && sans.has(ligne.row.member_id)) continue;

    const destinataire = audience === 'group' ? 'groupe' : ligne.row.member_id;
    const moment = momentDe(ligne.heure);
    const cle = `${destinataire}|${moment}`;

    if (!parDestinataire.has(cle)) parDestinataire.set(cle, { destinataire, moment, lignes: [] });

    parDestinataire.get(cle).lignes.push(ligne);
  }

  return [...parDestinataire.values()]
    .filter((entree) => entree.lignes.length >= 2)
    .map((entree) => {
      const derniere = entree.lignes.reduce((max, ligne) => (ligne.heure > max ? ligne.heure : max), '00:00');

      return {
        ...entree,
        lignes: trierLignes(entree.lignes),
        derniere,
        prete: typeof heure === 'string' && heure >= derniere &&
          !entree.lignes.some(({ table, row }) => repartitionRetenue(db, table, row, { groupe, annonceFaite }))
      };
    })
    .sort((a, b) => {
      if (a.destinataire === b.destinataire) return a.moment < b.moment ? -1 : a.moment > b.moment ? 1 : 0;
      if (a.destinataire === 'groupe') return -1;
      if (b.destinataire === 'groupe') return 1;

      return a.destinataire - b.destinataire;
    });
}

// Une ligne doit-elle attendre le reste de son moment ? Seulement fonction allumée, ligne regroupable, au moins une
// voisine du même moment encore planned, dont l'une n'a pas atteint son heure. Lecture seule : { reason } ou null.
export function attenteRegroupement(
  db, table, row, { jour, heure, depart, membres = true, groupe = true, annonceFaite = () => false }
) {
  try {
    if (!regroupable(table, row) || !regroupementAllume(db)) return null;

    // Une répartition seule attend aussi l'annonce du groupe (une répartition regroupée : voir `prete`).
    if (repartitionRetenue(db, table, row, { groupe, annonceFaite })) return { reason: MOTIF_ATTENTE_ANNONCE };

    for (const entree of groupesDuJour(db, jour ?? row.delivery_day, { depart, heure, membres, groupe, annonceFaite })) {
      if (!entree.lignes.some((ligne) => ligne.table === table && ligne.row.delivery_key === row.delivery_key)) continue;

      return entree.prete ? null : { reason: MOTIF_ATTENTE };
    }
  } catch {
    // Doute : la ligne n'attend pas, c'est le comportement d'avant.
    return null;
  }

  return null;
}

// Texte envoyé d'un message regroupé, sans mentions : { texte } ou { refus }. Le groupe ajoute ses mentions à l'envoi
// (greeting.groupContent), qui ne rallonge ni ne change de caractères ; la salutation du groupe est comptée ici.
export function texteDuMessage(db, lignes) {
  const premiere = lignes[0].row;

  if (lignes.some(({ row }) => SALUE_DEJA.test(String(row.body)))) return { refus: 'salutation' };

  if (premiere.audience === 'group') {
    const texte = `${GREETING_EVERYONE}\n${composerCorps(lignes)}`;
    const refus = compositionRefusee(texte) || (texte.length + MARGE_GROUPE > MAX_BODY ? 'too_long' : null);

    return refus ? { refus } : { texte };
  }

  const prenom = prenomDe(db, premiere.member_id);

  if (!prenom) return { refus: 'member_unknown' };

  const texte = composerPrive(composerCorps(lignes, prenom), prenom);
  const refus = compositionRefusee(texte);

  return refus ? { refus } : { texte };
}
