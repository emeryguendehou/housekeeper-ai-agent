// Envoi par l'agent proactif : vérifier, sous
// verrou et juste avant l'envoi, qu'une décision « envoyer » de la boucle peut devenir un message. Module LOURD, chargé
// à la demande par productionOutboxSender.js quand une cible est « actif » (jamais autrement).
//
// Ce module LIT seulement : il ne réserve rien, n'écrit rien, n'envoie rien. L'appelant (le transport) l'appelle dans sa
// transaction BEGIN IMMEDIATE, puis réserve les lignes couvertes et le message, envoie, et journalise.
//
// Les garde-fous de noyau/gardeFous.js sont REJOUÉS ici sur des faits relus à l'instant (aucune confiance dans ce que la
// boucle a vu quand elle a décidé) : fenêtre, jour de fête, pause, absence, vacances, budget sur sept jours, sujets
// encore ouverts, texte (longueur, deux-points, « ignore ce message »), prénoms, dates et nombres absents des faits cités,
// fait cité devenu faux, retard ou privé dans un texte de groupe. L'écart de dix minutes entre deux messages est celui du
// transport (recipientHold), passé en paramètre.
//
// S'y ajoutent, propres à l'envoi : une ligne couverte réécrite après la décision refuse le message
// (le texte fixe à jour part) ; au plus un message de l'agent au groupe par jour ; une répartition privée attend
// l'annonce du groupe ; une heure d'envoi après 20 h 00, ou une ligne obligatoire qui a dépassé ses 30 minutes, refuse.
//
// Résultat de verifierEnvoi, un seul des quatre :
//   { rien }     la décision n'est plus à traiter (consommée, fermée, cible plus active) ; rien n'est écrit ;
//   { attente }  pas encore (heure de départ, écart avec le message précédent) ; rien n'est écrit, l'appelant réessaiera ;
//   { refus }    motifs ; l'appelant note le repli sur ag_decisions, les lignes partent avec leur texte fixe ;
//   { ok, ... }  lignes à réserver (dans l'ordre de la décision), texte, contenu à envoyer.

import { membreAbsent, parisDe } from '../aspirateurJourMeme.js';
import { greetDelivery } from '../greeting.js';
import { jourDeSilence } from '../joursSilence.js';
import { introRequired } from '../memberIntro.js';
import { nomAdministratrice } from '../foyer.js';
import { compositionRefusee, repartitionRetenue } from '../regroupement.js';
import { jourSansTour, problemeVacances, vacancesPourEnvoi } from '../vacancesEnvoi.js';
import { budgetPour, estPremierAvis } from './budget.js';
import { pauseDe } from './demandes.js';
import { fenetreDuJour } from '../reglesFoyer.js';
import { problemeCouverture, verifierDecision } from './gardeFous.js';
import { construireContexte, messagesPrevus } from './reflexion.js';
import {
  LIMITE_CHOIX, cleEnvoi, decisionsDuJour, dejaEcritCeJour, departDe, echeanceDe, estDecalable, ligneParCle,
  limiteDeLigne, pilotageActif
} from './retenue.js';

const STATUTS_JOIGNABLES = Object.freeze(['configured', 'verified']);
const PHONE_JID = /^\d{8,15}@s\.whatsapp\.net$/;
// Au plus un message de l'agent au groupe par jour (valeur par défaut) ; les lignes couvertes partent alors avec leur
// texte fixe. Le groupe n'a pas de budget par personne : ce plafond est le seul frein.
export const PLAFOND_GROUPE_PAR_JOUR = 1;

// Une ligne réécrite après la décision (le planificateur a changé son texte ou son heure) : le message de l'agent a été
// écrit pour l'ancienne version. Une date illisible ne prouve rien : le contrôle des faits cités reste seul juge.
function reecriteApres(row, instantDecision) {
  const modifiee = Date.parse(row.updated_at);

  return Number.isFinite(modifiee) && modifiee > instantDecision;
}

// Messages de décision de l'agent déjà partis (ou en route) au groupe ce jour-là.
function messagesAgentAuGroupe(db, jour) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM ob_delivery
    WHERE kind = 'agent_message' AND audience = 'group' AND delivery_day = ? AND delivery_key LIKE 'ob:agent:decision:%'
      AND status IN ('reserved', 'sent', 'ambiguous')
  `).get(jour).n;
}

// Le destinataire d'un message privé peut-il le recevoir ? Motif ou null. avecPresentation : le message couvre la
// présentation elle-même, qui n'est donc pas encore faite.
function problemeDestinataire(db, memberId, { avecPresentation }) {
  const membre = db.prepare(`
    SELECT m.name, m.whatsapp_id, m.active, i.status, i.private_delivery_enabled, i.intro_sent_at
    FROM members AS m JOIN hk_member_identity AS i ON i.member_id = m.id WHERE m.id = ?
  `).get(memberId);

  if (!membre || membre.active !== 1) return { motif: 'member_inactive' };
  if (!STATUTS_JOIGNABLES.includes(membre.status)) return { motif: 'identity_not_usable' };
  if (membre.private_delivery_enabled !== 1) return { motif: 'private_delivery_disabled' };
  if (!PHONE_JID.test(membre.whatsapp_id || '')) return { motif: 'invalid_number' };
  if (!avecPresentation && introRequired(membre, { administratrice: nomAdministratrice(db) })) return { motif: 'not_introduced' };

  return { jid: membre.whatsapp_id, nom: membre.name };
}

// Voir l'en-tête. cible : { cible, memberId, nom, ownerJid } de ciblesActives. pasAvant(table, row) : heure de départ
// d'une ligne. ecart({ audience, member_id, delivery_day, delivery_key }) : null ou { reason } (recipientHold du
// transport). groupJid : identifiant du groupe, ou null. participants : ceux du groupe (mentions), ou null.
// groupeActif : le transport écrit au groupe (sinon l'annonce ne partirait jamais et une répartition n'attend pas).
// plafondGroupe : messages de l'agent au groupe par jour.
export function verifierEnvoi(db, {
  cible, decisionId, jour, now, pasAvant, ecart, groupJid = null, participants = null, groupeActif = true,
  plafondGroupe = PLAFOND_GROUPE_PAR_JOUR
}) {
  const groupe = cible.memberId === null;
  const pilotage = pilotageActif(db, cible.cible);

  if (!pilotage) return { rien: 'cible_non_active' };

  if (db.prepare('SELECT 1 FROM ob_delivery WHERE delivery_key = ?').get(cleEnvoi(decisionId))) {
    return { rien: 'deja_envoye' };
  }

  const d = decisionsDuJour(db, cible, jour, pilotage.miseAJour).find((x) => x.id === decisionId);

  if (!d || d.decision !== 'envoyer' || !d.utilisable || typeof d.texte !== 'string' || d.enCours) {
    return { rien: 'decision_close' };
  }

  // Les lignes couvertes : chacune doit être à ce destinataire, du jour, et pas encore partie.
  const lignes = [];
  const motifs = [];

  for (const cle of d.sujets) {
    const trouve = ligneParCle(db, cle);

    if (!trouve) {
      motifs.push('sujet_inconnu');
      continue;
    }

    const { row } = trouve;

    if (row.audience !== (groupe ? 'group' : 'member') || (!groupe && row.member_id !== cible.memberId)) {
      motifs.push('sujet_autre_destinataire');
    } else if (row.status !== 'planned' || row.delivery_day !== jour) {
      motifs.push('sujet_deja_traite');
    } else if (reecriteApres(row, d.instant)) {
      motifs.push('ligne_reecrite');
    } else {
      lignes.push(trouve);
    }
  }

  if (motifs.length) return { refus: [...new Set(motifs)] };

  if (groupe && messagesAgentAuGroupe(db, jour) >= plafondGroupe) return { refus: ['plafond_groupe'] };

  // Un message que l'agent écrit de lui-même (aucune ligne couverte) ne s'ajoute pas à un message déjà parti ce jour,
  // même décidé avant lui. Les réveils et les demandes échues gardent leur règle.
  if (
    !groupe && !d.sujets.length && /^(initiative|creneau|evenement)_/.test(d.declencheur ?? '') &&
    dejaEcritCeJour(db, cible.memberId, jour)
  ) {
    return { refus: ['deja_ecrit_ce_jour'] };
  }

  // Moment : pas avant l'heure voulue ni le départ des lignes, et au plus 30 minutes après (sinon le texte fixe part).
  // Jamais après 20 h 00, et une ligne obligatoire n'attend jamais plus de 30 minutes après son propre départ.
  const { heure } = parisDe(now);
  const depart = departDe(db, d, pasAvant);

  if (depart > LIMITE_CHOIX) return { refus: ['heure_hors_limite'] };
  if (heure >= echeanceDe(depart)) return { refus: ['delai_depasse'] };
  if (lignes.some(({ table, row }) => !estDecalable(row) && heure >= limiteDeLigne(table, row, pasAvant))) {
    return { refus: ['delai_depasse'] };
  }

  if (heure < depart) return { attente: 'agent_heure' };

  // Une répartition privée ne part jamais avant l'annonce du groupe du même jour (planifiée ou réservée).
  if (lignes.some(({ table, row }) => repartitionRetenue(db, table, row, { groupe: groupeActif }))) {
    return { attente: 'annonce_du_groupe' };
  }

  const audience = groupe ? 'group' : 'member';
  const retenu = ecart({ audience, member_id: cible.memberId, delivery_day: jour, delivery_key: cleEnvoi(decisionId) });

  if (retenu) return { attente: retenu.reason };

  let jid = groupJid;
  let nom = null;

  if (groupe) {
    if (!jid) return { refus: ['groupe_injoignable'] };
  } else {
    const dest = problemeDestinataire(db, cible.memberId, {
      avecPresentation: lignes.some(({ row }) => row.kind === 'introduction')
    });

    if (dest.motif) return { refus: [dest.motif] };

    ({ jid, nom } = dest);
  }

  // Garde-fous rejoués sur des faits relus. Le contexte est reconstruit comme à la décision (mêmes faits, mêmes textes).
  const prevusActuels = messagesPrevus(db, cible, jour);
  const actuels = construireContexte(db, cible, { now, prevus: prevusActuels, reveils: [] }).faits;
  // Un réveil que le modèle s'était programmé est « fait » une fois la réflexion finie : le fait qui le cite ne devient
  // pas faux pour autant.
  const reveilsCites = d.faits.filter((f) => typeof f?.texte === 'string' && f.texte.startsWith('Réveil prévu'));
  const vacances = vacancesPourEnvoi(db, jour);
  const refus = verifierDecision(
    { decision: 'envoyer', texte: d.texte, sujets: d.sujets, faits: d.faits.map((f) => f.id) },
    {
      audience: groupe ? 'groupe' : 'prive',
      faitsDecision: d.faits,
      faitsActuels: [...actuels, ...reveilsCites],
      prenoms: db.prepare('SELECT name FROM members').all().map((m) => m.name),
      destinataire: groupe ? null : nom,
      aujourdhui: jour,
      heure,
      fenetre: fenetreDuJour(jour, db),
      silencieux: jourDeSilence(db, jour),
      enPause: !groupe && pauseDe(db, cible.memberId, jour) !== null,
      absent: !groupe && (
        membreAbsent(db, nom, jour) ||
        problemeVacances(db, { kind: 'agent_message', delivery_day: jour }, nom, jour) === 'absent'
      ),
      sansTour: jourSansTour(vacances, jour),
      // L'écart avec le message précédent est jugé plus haut par le transport.
      dernierEnvoiMs: null,
      maintenantMs: now.getTime(),
      sujetsOuverts: prevusActuels.map((p) => p.cle),
      compte: groupe ? 0 : budgetPour(db, cible.memberId, jour).compte,
      premierAvis: lignes.some(({ table, row }) => estPremierAvis(table, row))
    }
  );

  const couverture = problemeCouverture(lignes.map(({ row }) => row), d.texte);

  if (couverture) refus.push(couverture);
  if (refus.length) return { refus };

  // Salutation et mentions ajoutées à l'envoi, comme pour tout message spontané : le texte stocké ne les contient pas.
  const contenu = greetDelivery(db, { audience, member_id: cible.memberId, body: d.texte }, participants);
  const trop = compositionRefusee(contenu.text);

  if (trop) return { refus: [`texte_final_${trop}`] };

  return { ok: true, decision: d, lignes, jid, depart, contenu, audience };
}
