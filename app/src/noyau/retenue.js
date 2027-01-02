// Envoi par l'agent proactif : ce que les deux
// transports savent de la boucle. Module LÉGER, chargé par productionOutboxSender.js et obligationOutbox.js : lecture
// seule, aucun appel au modèle, aucun envoi. La partie lourde (garde-fous rejoués, contexte) est dans envoiAgent.js,
// chargé à la demande seulement quand une cible est « actif ».
//
// Une cible (groupe ou membre) est « actif » quand la fonction agent_proactif est allumée ET que ag_pilotage la met en
// « actif ». Sinon rien de ce fichier n'a d'effet : retenueAgent rend null, ciblesActives rend une liste vide.
//
// Une décision de la boucle ne vaut pour l'envoi que si elle a été prise PENDANT que la cible était « actif » (créée
// après la dernière mise à jour de la ligne de ag_pilotage) : une décision prise à blanc ne part jamais.
//
// Retenue (holdFor) des lignes d'une cible active, 30 minutes au plus :
//   agent_reflechit  une réflexion est en cours (ligne « en_cours » de ag_decisions de moins de 30 minutes) ;
//   agent_creneau    le créneau de 9 h 50 ou 17 h 50 n'a pas encore été vu (redémarrage tardif), dans les 30 minutes
//                    qui suivent l'heure de départ de la ligne ;
//   agent_envoi      une décision « envoyer » qui couvre la ligne attend son heure d'envoi, 30 minutes au plus après ;
//   agent_reporte    une décision « reporter à HH:MM » couvre la ligne, jusqu'à cette heure ;
//   agent_tait       une décision « se_taire » couvre une ligne qui peut être tue, jusqu'à ce que le transport l'écarte.
// Passé ces délais, la ligne part avec son texte fixe, comme sans l'agent.
//
// Bornes, valables pour TOUTES les retenues, que des événements relancent la réflexion ou non :
//   - une ligne obligatoire (accord, remplacement, rappel demandé à une heure, présentation, annonce et répartition,
//     échange) n'est jamais retenue plus de 30 minutes après SON propre départ prévu ;
//   - seuls le premier avis d'un tour, les rappels répétés et les initiatives (estDecalable) peuvent être décalés dans la
//     journée par une heure choisie, jamais au-delà de 20 h 00 (LIMITE_CHOIX) ; leur retenue finit au plus tard à
//     20 h 30 (LIMITE_RETENUE), pour que le texte fixe parte avant 21 h même avec l'écart de dix minutes ;
//   - une réflexion en cours ou un créneau non vu ne retient pas une ligne au-delà de 30 minutes après son départ.

import { parisDe } from '../aspirateurJourMeme.js';
import { interrupteurs } from '../fonctions.js';
import { estPremierAvis } from './budget.js';
import { KIND_MESSAGE_AGENT, OBLIGATION_AGENT } from './demandes.js';
import { fenetreDuJour } from '../reglesFoyer.js';

export const INTERRUPTEUR_AGENT = 'agent.proactive';
export const CIBLE_GROUPE = 'groupe';
export const MODE_ACTIF = 'actif';
export const RETENUE_MINUTES = 30;
// Heure choisie (par le modèle ou par la décision) au plus tard, et fin de toute retenue : voir l'en-tête.
export const LIMITE_CHOIX = '20:00';
export const LIMITE_RETENUE = '20:30';
// Motif d'une ligne tue par l'agent (statut skipped). decide() de engine/obligations_prepare.py ne la replanifie pas :
// seuls replaced, no_longer_needed, absent et vacances le font.
export const MOTIF_TU = 'tu_par_agent';
export const MOTIF_AGENT = 'agent';
export { KIND_MESSAGE_AGENT, OBLIGATION_AGENT };

// Réveils fixes. fin : rattrapage après un redémarrage, au-delà le créneau est passé.
export const CRENEAUX = Object.freeze([
  Object.freeze({ nom: 'matin', heure: '09:50', fin: '11:00' }),
  Object.freeze({ nom: 'soir', heure: '17:50', fin: '19:00' })
]);

// Seuls les rappels répétés et les initiatives peuvent être tus . turn_nudge : voir estObligatoire.
export const RAPPELS_REPETES = new Set(['cleaning_reminder', 'turn_relance', 'turn_partial', 'retard_alert', 'initiative']);

const DECISION_AVANT = /^ob:agent:decision:/;
const HEURE_NOTEE = /\[heure (\d{2}:\d{2})\]$/;

export const cleEnvoi = (id) => `ob:agent:decision:${id}`;

// Vrai seulement si la fonction est allumée en base et connue du catalogue. Fermé en cas de doute. Ne lève jamais.
export function agentAllume(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_AGENT] === true;
  } catch {
    return false;
  }
}

function tablePresente(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

export function estObligatoire(table, ligne) {
  if (RAPPELS_REPETES.has(ligne.kind)) return false;
  if (ligne.kind === 'turn_nudge') return estPremierAvis(table, ligne);

  return true;
}

// Une ligne que l'agent peut décaler dans la journée par une heure choisie : le premier avis d'un tour (comme les
// suivants), les rappels répétés et les initiatives. Toute autre ligne garde son heure.
export function estDecalable(ligne) {
  return RAPPELS_REPETES.has(ligne.kind) || ligne.kind === 'turn_nudge';
}

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const hhmm = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
export const plusTard = (a, b) => (a > b ? a : b);
export const plusTot = (a, b) => (a < b ? a : b);
export const plusMinutes = (heure, n) => hhmm(Math.min(minutes(heure) + n, 23 * 60 + 59));

// Heure de départ de la ligne elle-même, jamais avant 10 h. Heure illisible : 10 h (le transport revérifie la ligne).
function departPropre(table, row, pasAvant) {
  const { debut } = fenetreDuJour(row.delivery_day);

  try {
    const heure = pasAvant(table, row);

    return typeof heure === 'string' ? plusTard(heure, debut) : debut;
  } catch {
    return debut;
  }
}

// LIMITE_RETENUE, ramenée à 30 minutes avant la fin de la fenêtre si les règles du foyer la ferment plus tôt.
function limiteRetenue(jour) {
  return plusTot(LIMITE_RETENUE, plusMinutes(fenetreDuJour(jour).fin, -RETENUE_MINUTES));
}

// Fin de toute retenue pour une ligne : 30 minutes après SON départ (20 h 30 au plus).
export function finPropre(table, row, pasAvant) {
  return plusTot(plusMinutes(departPropre(table, row, pasAvant), RETENUE_MINUTES), limiteRetenue(row.delivery_day));
}

// Fin de la retenue d'une ligne due à une décision qui lui donne une heure : une ligne obligatoire ne dépasse jamais
// finPropre ; seule une ligne décalable peut aller jusqu'à 20 h 30.
export function limiteDeLigne(table, row, pasAvant) {
  return estDecalable(row) ? limiteRetenue(row.delivery_day) : finPropre(table, row, pasAvant);
}

export function cibleDeLigne(ligne) {
  return ligne.audience === 'group' ? CIBLE_GROUPE : `m${ligne.member_id}`;
}

// { cible, memberId } d'un nom de cible, ou null.
export function lireCible(cible) {
  if (cible === CIBLE_GROUPE) return { cible, memberId: null };

  const trouve = /^m([0-9]+)$/.exec(String(cible));

  return trouve ? { cible, memberId: Number(trouve[1]) } : null;
}

// Mise à jour de la ligne de pilotage si la cible est « actif » et la fonction allumée, sinon null.
export function pilotageActif(db, cible) {
  try {
    if (!agentAllume(db) || !tablePresente(db, 'ag_pilotage') || !tablePresente(db, 'ag_decisions')) return null;

    const ligne = db.prepare('SELECT etat, mis_a_jour FROM ag_pilotage WHERE foyer_id = 1 AND cible = ?').get(cible);

    return ligne?.etat === MODE_ACTIF ? { miseAJour: String(ligne.mis_a_jour) } : null;
  } catch {
    return null;
  }
}

// Cibles actives : [{ cible, memberId, nom, ownerJid, miseAJour }]. Vide si la fonction est éteinte ou sans table.
export function ciblesActives(db) {
  try {
    if (!agentAllume(db) || !tablePresente(db, 'ag_pilotage') || !tablePresente(db, 'ag_decisions')) return [];

    const actives = db.prepare("SELECT cible, mis_a_jour FROM ag_pilotage WHERE foyer_id = 1 AND etat = 'actif'").all();

    if (!actives.length) return [];

    const membres = new Map(db.prepare('SELECT id, name, whatsapp_id FROM members WHERE active = 1').all()
      .map((m) => [`m${m.id}`, m]));
    const cibles = [];

    for (const { cible, mis_a_jour: miseAJour } of actives) {
      if (cible === CIBLE_GROUPE) {
        cibles.push({ cible, memberId: null, nom: 'le groupe', ownerJid: null, miseAJour: String(miseAJour) });
      } else if (membres.has(cible)) {
        const m = membres.get(cible);

        cibles.push({ cible, memberId: m.id, nom: m.name, ownerJid: m.whatsapp_id, miseAJour: String(miseAJour) });
      }
    }

    return cibles;
  } catch {
    return [];
  }
}

// Ligne planifiée par sa clé, dans la table qui la porte : { table, row } ou null.
export function ligneParCle(db, cle) {
  const table = String(cle).startsWith('ob:') ? 'ob_delivery' : 'nm_delivery';

  if (!tablePresente(db, table)) return null;

  const row = db.prepare(`SELECT * FROM ${table} WHERE delivery_key = ?`).get(cle);

  return row ? { table, row } : null;
}

function lireJson(texte) {
  try {
    const valeur = JSON.parse(texte ?? '[]');

    return Array.isArray(valeur) ? valeur : [];
  } catch {
    return [];
  }
}

// Un message privé de l'application est-il déjà parti (ou en route) à cette personne ce jour-là ? Les réponses dans la
// conversation n'en font pas partie.
export function dejaEcritCeJour(db, memberId, jour) {
  return ['nm_delivery', 'ob_delivery'].some((table) => tablePresente(db, table) && Boolean(db.prepare(`
    SELECT 1 FROM ${table} WHERE audience = 'member' AND member_id = ? AND delivery_day = ?
      AND status IN ('reserved', 'sent', 'ambiguous')
  `).get(memberId, jour)));
}

// Décisions de la cible ce jour-là, prises depuis sa mise en « actif ». utilisable : une décision valide (pas de refus,
// pas de repli). Une décision « envoyer » dont la ligne ob:agent:decision:<id> existe est consommée.
export function decisionsDuJour(db, cible, jour, miseAJour) {
  const lignes = db.prepare('SELECT * FROM ag_decisions WHERE member_id IS ? AND cree_le >= ? ORDER BY id')
    .all(cible.memberId, miseAJour);
  const ob = tablePresente(db, 'ob_delivery');
  const decisions = [];

  for (const ligne of lignes) {
    const cree = new Date(ligne.cree_le);

    if (Number.isNaN(cree.getTime())) continue;

    const { jour: jourDecision, heure: heureCreation } = parisDe(cree);

    if (jourDecision !== jour) continue;

    decisions.push({
      id: ligne.id,
      cle: ligne.cle,
      declencheur: ligne.declencheur,
      instant: cree.getTime(),
      heureCreation,
      jour: jourDecision,
      decision: ligne.decision,
      enCours: ligne.decision === null && ligne.raison === 'en_cours',
      utilisable: ligne.decision !== null && ligne.refus === null && ligne.repli === 0,
      texte: ligne.texte,
      sujets: lireJson(ligne.sujets_json).filter((s) => typeof s === 'string'),
      faits: lireJson(ligne.faits_json),
      heure: HEURE_NOTEE.exec(ligne.raison ?? '')?.[1] ?? null,
      consommee: ob && Boolean(db.prepare('SELECT 1 FROM ob_delivery WHERE delivery_key = ?').get(cleEnvoi(ligne.id)))
    });
  }

  return decisions;
}

// Première heure à laquelle le message d'une décision « envoyer » peut partir : l'heure demandée par le modèle, sinon
// celle de la décision ; jamais avant 10 h ni avant l'heure de départ de l'une des lignes couvertes.
export function departDe(db, decision, pasAvant) {
  let depart = plusTard(decision.heure ?? decision.heureCreation,
    fenetreDuJour(decision.jour ?? parisDe(new Date()).jour, db).debut);

  for (const cle of decision.sujets) {
    const trouve = ligneParCle(db, cle);

    if (!trouve) continue;

    try {
      const heure = pasAvant(trouve.table, trouve.row);

      if (typeof heure === 'string') depart = plusTard(depart, heure);
    } catch {
      // Heure illisible : l'heure de la décision seule compte, le transport revérifie la ligne.
    }
  }

  return depart;
}

export const echeanceDe = (depart) => plusMinutes(depart, RETENUE_MINUTES);

// Une décision plus récente qui envoie ou reporte la même ligne revient sur un « se_taire ».
export function silenceRevu(decisions, silence, cle) {
  return decisions.some((d) => d.id > silence.id && d.utilisable && d.decision !== 'se_taire' && d.sujets.includes(cle));
}

// La ligne attend-elle l'agent ? null (elle peut partir) ou { reason }. Lecture seule, ne lève jamais, fermé sur null :
// en cas d'erreur la ligne part comme avant. table : 'nm_delivery' ou 'ob_delivery'. pasAvant(table, row) : HH:MM.
export function retenueAgent(db, table, row, { now, pasAvant }) {
  try {
    if (row.status !== undefined && row.status !== 'planned') return null;

    const cible = lireCible(cibleDeLigne(row));
    const pilotage = cible ? pilotageActif(db, cible.cible) : null;

    if (!pilotage) return null;

    const { jour, heure } = parisDe(now);

    if (row.delivery_day !== jour) return null;

    const decisions = decisionsDuJour(db, cible, jour, pilotage.miseAJour);
    const decalable = estDecalable(row);
    // Jamais plus de 30 minutes après le départ de la ligne elle-même (ligne obligatoire) ; 20 h 30 au plus (les autres).
    const limite = limiteDeLigne(table, row, pasAvant);
    const propre = finPropre(table, row, pasAvant);

    for (const d of decisions) {
      if (!d.sujets.includes(row.delivery_key) || !d.utilisable) continue;
      if (d.decision === 'se_taire' && silenceRevu(decisions, d, row.delivery_key)) continue;

      if (d.decision === 'envoyer' && !d.consommee) {
        const depart = departDe(db, d, pasAvant);

        // Une heure d'envoi après 20 h 00 ne retient rien : le texte fixe part à son heure (le message de l'agent est
        // refusé à l'envoi, voir envoiAgent.js).
        if (depart <= LIMITE_CHOIX && heure < plusTot(echeanceDe(depart), limite)) return { reason: 'agent_envoi' };
      } else if (d.decision === 'reporter' && d.heure && heure < plusTot(plusTot(d.heure, LIMITE_CHOIX), limite)) {
        return { reason: 'agent_reporte' };
      } else if (d.decision === 'se_taire' && !estObligatoire(table, row)) {
        return { reason: 'agent_tait' };
      }
    }

    // Une réflexion (même relancée par un événement) ne retient jamais au-delà de 30 minutes après le départ de la ligne.
    if (heure < propre && decisions.some((d) => d.enCours && now.getTime() - d.instant < RETENUE_MINUTES * 60_000)) {
      return { reason: 'agent_reflechit' };
    }

    const creneau = CRENEAUX.find((c) => heure >= c.heure && heure < c.fin);

    if (creneau && !db.prepare('SELECT 1 FROM ag_decisions WHERE cle = ?').get(`creneau:${jour}:${creneau.nom}:${cible.cible}`)) {
      // Une ligne obligatoire part 30 minutes après son départ au plus tard, quelle que soit l'heure du créneau.
      const fin = decalable
        ? plusTot(echeanceDe(plusTard(departPropre(table, row, pasAvant), creneau.heure)), limiteRetenue(jour))
        : propre;

      if (heure < fin && heure < fenetreDuJour(jour, db).fin) return { reason: 'agent_creneau' };
    }

    return null;
  } catch {
    return null;
  }
}

// Une ligne ob_delivery est-elle un message de l'agent (décision) et non une demande de la personne ?
export const estEnvoiDeDecision = (ligne) => ligne?.kind === KIND_MESSAGE_AGENT && DECISION_AVANT.test(String(ligne.delivery_key));
