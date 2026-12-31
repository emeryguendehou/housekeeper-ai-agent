// Recherche d'un remplaçant pour un tour du quotidien (E04 tranche T3) ou du grand ménage (tranche T4) : demandes,
// réponses, avancement et messages.
//
// Fonction « remplacants » (ancien nom d'interrupteur replacement.search), éteinte par défaut : elle ne compte que
// si la bascule des tours est active, la fonction allumée, les tables rp_* présentes et les règles du remplacement
// lisibles. Éteinte ou sans ligne en base, rien ne change : aucun outil déclaré, aucun message préparé, aucune écriture.
// Fonction « remplacants_grand_menage » (replacement.cleaning), aussi éteinte par défaut et dépendante de la première :
// la même recherche pour un tour du grand ménage (origine membre, avec dette, ou absence, sans dette), et, à deux
// présents, une recherche de volontaire pour chaque tâche que personne n'a (origine repartition, règle
// remplacement.restantes). Un « oui » crée le tour au nom du volontaire, jamais d'office ; personne : la tâche est
// sautée pour ce cycle. Le cycle figé reste figé : seul le titulaire d'un tour change, après un « oui ».
// Ce fichier est hors de tours/ : le code des tours ne nomme jamais un interrupteur (toursSource.test.js) ; les
// fonctions pures sont dans tours/remplacements.js et le changement de titulaire dans tours/service.js.
//
// Une demande part d'un tour du quotidien (aspirateur d'entretien, volets, textiles) dont le titulaire ne peut pas
// le faire. Les autres membres présents ce jour-là reçoivent la question en privé en même temps ; la décision tombe
// quand tous ont répondu ou après le délai des règles (compté depuis le premier message réellement envoyé). Plusieurs
// « oui » : celui qui a le moins de tours de cette tâche, puis l'ordre des membres. Aucun « oui » : la question est
// posée au groupe, et le premier passage qui suit décide entre les « oui » reçus. Personne avant la fin du dernier
// jour accepté : le tour reste à celui qui avait demandé, prévenu. Une demande « membre » crée une dette ; une
// demande liée à une absence ou à une répartition (tranche T4) n'en crée pas.
//
// Les messages sont écrits dans ob_delivery (obligation replacement, created_by agent), envoyés par le transport
// des obligations (obligationOutbox.js) qui revérifie la demande à l'envoi (replacementMessageProblem). Les textes
// sont dans remplacementsTextes.js (aucun deux-points, dates en toutes lettres, salutation ajoutée à l'envoi).
// Rien n'est supprimé : une demande finit accepté, clos, reporté ou annulé et reste en base, avec ses réponses.
// Aucune raison donnée par la personne n'est gardée (INV-17).

import { absencesPourCalcul } from './absencesFonction.js';
import {
  ECART_TRANSPORT_MINUTES, FONCTION_REMPLACANTS, FONCTION_REMPLACANTS_GM, HEURE_PREVENIR_DERNIER_JOUR, PREFIXE_AUTRE_DATE,
  INTERRUPTEUR_REMPLACANTS, INTERRUPTEUR_REMPLACANTS_GM, KIND_DEMANDE, KIND_FIN, KIND_GROUPE, KIND_RESULTAT,
  OBLIGATION_REMPLACEMENT, REPLACEMENT_KINDS
} from './remplacementsConstantes.js';
import {
  parametresDesRegles, remplacantsActifs, remplacantsAllumes, remplacantsAutreDate, remplacantsGrandMenageActifs,
  remplacantsGrandMenageAllumes,
  restantesDesRegles, tableExiste
} from './remplacementsActifs.js';
import { rafraichirMessagesDesTours } from './absencesMessages.js';
import { prochainJourParlant, reglesSelonSilence, silenceDesRegles } from './joursSilence.js';
import { loadObligationConfig } from './obligations.js';
import {
  GRAND_MENAGE, TACHES, deNom, estTacheGrandMenage, listeDeNoms, texteChoisi, texteDemande, texteDemandeurAccepte,
  texteDemandeurPersonne, texteFinGroupe, texteGroupe, texteIgnorer, texteMerci, texteRemplacantIndisponible,
  texteRemplacementTombe, texteRestante, texteDateHorsBornes, texteDemandeAutreDate, texteDemandeurAutreDate, TEXTES_OUTIL
} from './remplacementsTextes.js';
import { comptes } from './tours/comptes.js';
import { lireMembres, lireTours } from './tours/donnees.js';
import { ETAT, GENRE, ORIGINE } from './tours/etats.js';
import { tachesDuCycle } from './tours/grandMenage.js';
import { ajouterJours } from './tours/jours.js';
import { FOYER, etatBascule } from './tours/lecture.js';
import { absentLe, presentsDuCycle } from './tours/presences.js';
import {
  ETAT_DEMANDE, EN_COURS, ORIGINE_DEMANDE, REPONSE, choisir, dernierJourAccepte, destinataires, prochaineEtape
} from './tours/remplacements.js';
import {
  creerTourDeVolontaire, identifiantMembre, nomMembre, reattribuerPourRemplacement, remplacementActifDuTour,
  rendreApresRemplacement, tourDejaConfie
} from './tours/service.js';
import { creerDette } from './tours/dettes.js';
import { valeurAu } from './tours/valeurs.js';

export {
  FONCTION_REMPLACANTS, FONCTION_REMPLACANTS_GM, INTERRUPTEUR_REMPLACANTS, INTERRUPTEUR_REMPLACANTS_GM, KIND_DEMANDE,
  KIND_FIN, KIND_GROUPE, KIND_RESULTAT, OBLIGATION_REMPLACEMENT, REPLACEMENT_KINDS, parametresDesRegles, remplacantsActifs,
  remplacantsAllumes, remplacantsGrandMenageActifs, remplacantsGrandMenageAllumes, restantesDesRegles
};

const PARTIS = Object.freeze(['sent', 'ambiguous', 'reserved']);
const TERMINES_SANS_ENVOI = Object.freeze(['skipped', 'expired']);
// Fins d'une recherche « personne n'a pu » : la suivante, sur le même tour, demande une autre date.
const MOTIFS_PERSONNE = Object.freeze(['delai', 'tous_refus', 'tour_en_retard', 'sans_autre_date']);

const estAutreDate = (demande) => String(demande.cle).startsWith(PREFIXE_AUTRE_DATE);

// Dernière date proposable pour un tour « à une autre date » : un rythme de la tâche après aujourd'hui.
function dateLimite(ctx, tache) {
  const rythme = valeurAu(ctx.regles?.tours_quotidien?.[tache]?.rythme, ctx.jour);

  return ajouterJours(ctx.jour, Number.isInteger(rythme) && rythme > 0 ? rythme : 1);
}

// Vrai si la recherche de ce tour se fait « à une autre date » (UJ-4 étape 5) : fonction allumée, tâche qui laisse une
// marge (l'aspirateur), et une recherche précédente de la même personne sur ce tour où personne n'a pu.
function aUneAutreDate(db, ctx, { demandeurId, tache, tour }) {
  if (!ctx.autreDate || !Number.isInteger(valeurAu(ctx.regles?.tours_quotidien?.[tache]?.marge, tour.jour))) return false;

  return db.prepare(`
    SELECT 1 FROM rp_demandes WHERE tour_id = ? AND demandeur_id = ? AND origine = ? AND etat = ?
      AND motif_fin IN (${MOTIFS_PERSONNE.map(() => '?').join(', ')})
  `).get(tour.id, demandeurId, ORIGINE_DEMANDE.MEMBRE, ETAT_DEMANDE.CLOS, ...MOTIFS_PERSONNE) !== undefined;
}
const DEBUT_FENETRE = '10:00';
const FIN_FENETRE = '21:00';

export class RefusRemplacement extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RefusRemplacement';
    this.code = code;
  }
}

// ============================================================
// INTERRUPTEUR ET RÈGLES
// ============================================================

// L'interrupteur, les règles et « la recherche s'applique-t-elle » sont dans remplacementsActifs.js (ré-exportés
// ici sous les mêmes noms).

// ============================================================
// CONTEXTE
// ============================================================

function fenetre(configFile) {
  try {
    const config = configFile ? loadObligationConfig(configFile) : loadObligationConfig();
    const { start, end } = config?.send_windows?.window ?? {};

    return { debut: start ?? DEBUT_FENETRE, fin: end ?? FIN_FENETRE };
  } catch {
    return { debut: DEBUT_FENETRE, fin: FIN_FENETRE };
  }
}

// Tout ce que les étapes lisent, une fois. stamp : instant de Paris (AAAA-MM-JJTHH:MM:SS+HH:MM).
// Retourne null si les règles du remplacement manquent.
export function contexteDe(db, { regles, stamp, obligationsFile = undefined }) {
  const jour = stamp.slice(0, 10);
  const parametres = parametresDesRegles(regles, jour);

  if (!parametres) return null;

  return {
    db,
    regles,
    reglesVues: reglesSelonSilence(db, regles),
    parametres,
    stamp,
    jour,
    heure: stamp.slice(11, 16),
    instant: new Date(stamp),
    fenetre: fenetre(obligationsFile),
    obligationsFile,
    membres: lireMembres(db).membres,
    presences: absencesPourCalcul(db),
    // E04 T4 : la recherche s'applique aussi au grand ménage, et ce qu'on fait d'une tâche sans titulaire.
    grandMenage: remplacantsGrandMenageAllumes(db),
    restantes: restantesDesRegles(regles, jour),
    autreDate: remplacantsAutreDate(db),
    modeAbsence: valeurAu(regles?.absences?.grand_menage, jour)
  };
}

function silenceDe(ctx, jour) {
  return silenceDesRegles(ctx.reglesVues, jour);
}

const enMinutes = (heure) => Number(heure.slice(0, 2)) * 60 + Number(heure.slice(3, 5));

// Premier jour et heure où un message peut partir : tout de suite dans la fenêtre d'envoi, sinon à son ouverture, le
// lendemain après sa fermeture ; jamais un jour de silence des fêtes. L'écart que le transport impose entre deux messages
// au même destinataire compte : un message écrit trop près de la fermeture serait retenu puis expiré sans être envoyé, il
// est donc reporté au lendemain à l'ouverture.
export function creneau(ctx) {
  let jour = ctx.jour;
  let notBefore;

  if (enMinutes(ctx.heure) + ECART_TRANSPORT_MINUTES > enMinutes(ctx.fenetre.fin)) {
    jour = ajouterJours(jour, 1);
    notBefore = ctx.fenetre.debut;
  } else {
    notBefore = ctx.heure < ctx.fenetre.debut ? ctx.fenetre.debut : ctx.heure;
  }

  const parlant = prochainJourParlant(silenceDe(ctx, jour), jour);

  if (parlant !== jour) {
    jour = parlant;
    notBefore = ctx.fenetre.debut;
  }

  return { jour, notBefore };
}

// ============================================================
// LECTURES
// ============================================================

const ouvertDe = (etat) => EN_COURS.includes(etat);

export function demandeParId(db, id) {
  return db.prepare('SELECT * FROM rp_demandes WHERE id = ?').get(id) ?? null;
}

function tourParId(db, id) {
  return db.prepare('SELECT * FROM tr_tours WHERE id = ?').get(id) ?? null;
}

function idsDe(demande) {
  try {
    return JSON.parse(demande.destinataires_json).map(Number);
  } catch {
    return [];
  }
}

function reponsesDe(db, demandeId) {
  return Object.fromEntries(
    db.prepare('SELECT membre_id, reponse, canal FROM rp_reponses WHERE demande_id = ?').all(demandeId)
      .map((ligne) => [Number(ligne.membre_id), { reponse: ligne.reponse, canal: ligne.canal }])
  );
}

const motifCle = (id) => `ob:${OBLIGATION_REMPLACEMENT}:%:${id}:%`;

function livraisonsDe(db, demandeId) {
  return db.prepare(`
    SELECT delivery_key, kind, member_id, status, sent_at, reserved_at, updated_at FROM ob_delivery
    WHERE obligation = ? AND delivery_key LIKE ? ORDER BY delivery_key
  `).all(OBLIGATION_REMPLACEMENT, motifCle(demandeId));
}

function instantDeLivraison(ligne) {
  const texte = ligne.status === 'sent' ? ligne.sent_at : (ligne.reserved_at ?? ligne.updated_at);
  const instant = Date.parse(texte ?? '');

  return Number.isFinite(instant) ? instant : null;
}

// Demandes en cours (ouvertes ou posées au groupe), dans l'ordre de leur création.
export function demandesEnCours(db) {
  if (!tableExiste(db, 'rp_demandes')) return [];

  return db.prepare(`
    SELECT * FROM rp_demandes WHERE foyer_id = ? AND etat IN (?, ?) ORDER BY id
  `).all(FOYER, ...EN_COURS);
}

// ============================================================
// ÉCRITURE DES MESSAGES
// ============================================================

function enfiler(db, ctx, { cle, kind, memberId, jour, notBefore, stateRef, body }) {
  const instant = new Date().toISOString();
  const audience = memberId === null ? 'group' : 'member';
  const resultat = db.prepare(`
    INSERT OR IGNORE INTO ob_delivery (
      delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
      preference_scope, priority, created_by, status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 'agent', 'planned', ?, ?)
  `).run(cle, OBLIGATION_REMPLACEMENT, kind, audience, memberId, jour, notBefore, stateRef, body, instant, instant);

  if (resultat.changes === 1) {
    db.prepare(`
      INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, 'planned', 'replacement', ?)
    `).run(cle, instant);
  }

  return resultat.changes === 1;
}

const CODES_ETAT = Object.freeze({
  [ETAT_DEMANDE.OUVERT]: 'ouvert',
  [ETAT_DEMANDE.GROUPE]: 'groupe',
  [ETAT_DEMANDE.ACCEPTE]: 'accepte',
  [ETAT_DEMANDE.REPORTE]: 'reporte',
  [ETAT_DEMANDE.CLOS]: 'clos',
  [ETAT_DEMANDE.ANNULE]: 'annule'
});

export const codeEtat = (etat) => CODES_ETAT[etat] ?? 'inconnu';
const refEtat = (demandeId, code) => `replacement|${demandeId}|${code}`;
const cleMessage = (type, demandeId, suffixe) => `ob:${OBLIGATION_REMPLACEMENT}:${type}:${demandeId}:${suffixe}`;

// Les messages d'une demande encore à envoyer sont écartés (jamais supprimés) quand elle se termine.
function ecarterLesPrevus(db, demandeId, kinds) {
  const instant = new Date().toISOString();
  const lignes = db.prepare(`
    SELECT delivery_key FROM ob_delivery
    WHERE obligation = ? AND delivery_key LIKE ? AND status = 'planned' AND kind IN (${kinds.map(() => '?').join(', ')})
  `).all(OBLIGATION_REMPLACEMENT, motifCle(demandeId), ...kinds);

  for (const ligne of lignes) {
    db.prepare(`
      UPDATE ob_delivery SET status = 'skipped', status_reason = 'replacement_closed', updated_at = ?
      WHERE delivery_key = ? AND status = 'planned'
    `).run(instant, ligne.delivery_key);
    db.prepare(`
      INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, 'skipped', 'replacement_closed', ?)
    `).run(ligne.delivery_key, instant);
  }

  return lignes.length;
}

// ============================================================
// FIN D'UNE DEMANDE
// ============================================================

function terminer(db, ctx, demande, { etat, motif, choisiId = null, detteId = null }) {
  db.prepare(`
    UPDATE rp_demandes SET etat = ?, motif_fin = ?, choisi_id = COALESCE(?, choisi_id), dette_id = COALESCE(?, dette_id), clos_le = ?
    WHERE id = ? AND etat IN (?, ?)
  `).run(etat, motif, choisiId, detteId, ctx.stamp, demande.id, ...EN_COURS);
}

// Qui a reçu la question en privé (message parti) et n'a pas répondu non : ceux-là sont prévenus de la suite.
function aPrevenir(db, demande) {
  const reponses = reponsesDe(db, demande.id);
  const envoyes = new Set(livraisonsDe(db, demande.id)
    .filter((ligne) => ligne.kind === KIND_DEMANDE && PARTIS.includes(ligne.status))
    .map((ligne) => Number(ligne.member_id)));

  return idsDe(demande).filter((id) => envoyes.has(id) && reponses[id]?.reponse !== REPONSE.NON);
}

// limite : le dernier jour où le tour est encore accepté, que les textes disent à la place d'un jour du tour déjà passé
// (un retard ne se dit jamais, surtout pas dans le groupe).
function tacheEtJours(demande, tour, ctx, envoi) {
  const limite = dernierJourAccepte({
    regles: ctx.regles, tache: demande.tache, jour: tour.jour, silence: silenceDe(ctx, ctx.jour)
  });

  return { tache: demande.tache, jourDuTour: tour.jour, jourDuMessage: envoi.jour, limite };
}

function annuler(db, ctx, demande, motif) {
  const tour = tourParId(db, demande.tour_id);
  const envoi = creneau(ctx);
  const qui = tour ? nomMembre(db, tour.titulaire_id) : nomMembre(db, demande.demandeur_id);
  const prevenus = aPrevenir(db, demande);

  ecarterLesPrevus(db, demande.id, [KIND_DEMANDE, KIND_GROUPE]);
  terminer(db, ctx, demande, { etat: ETAT_DEMANDE.ANNULE, motif });

  if (tour) {
    for (const id of prevenus) {
      enfiler(db, ctx, {
        cle: cleMessage('closed', demande.id, `m${id}`), kind: KIND_FIN, memberId: id, ...envoi,
        stateRef: refEtat(demande.id, 'annule'),
        body: texteIgnorer({ ...tacheEtJours(demande, tour, ctx, envoi), qui })
      });
    }
  }

  return { action: 'annule', motif };
}

function conclure(db, ctx, demande, motif) {
  const tour = tourParId(db, demande.tour_id);
  const envoi = creneau(ctx);
  const tropTard = motif === 'trop_tard';
  const prevenus = tropTard ? [] : aPrevenir(db, demande);
  const qui = nomMembre(db, demande.demandeur_id);

  ecarterLesPrevus(db, demande.id, [KIND_DEMANDE, KIND_GROUPE]);
  terminer(db, ctx, demande, { etat: tropTard ? ETAT_DEMANDE.REPORTE : ETAT_DEMANDE.CLOS, motif });

  if (!tour) return { action: 'clos', motif };

  const etatApres = codeEtat(tropTard ? ETAT_DEMANDE.REPORTE : ETAT_DEMANDE.CLOS);
  const dernier = dernierJourAccepte({
    regles: ctx.regles, tache: demande.tache, jour: tour.jour, silence: silenceDe(ctx, ctx.jour)
  });
  const demain = ajouterJours(envoi.jour, 1);

  // Le demandeur est toujours prévenu, même quand la recherche n'a pas pu commencer (tool : réponse immédiate).
  if (!tropTard && demande.demandeur_id !== null) {
    enfiler(db, ctx, {
      cle: cleMessage('result', demande.id, `m${demande.demandeur_id}`), kind: KIND_RESULTAT,
      memberId: Number(demande.demandeur_id), ...envoi, stateRef: refEtat(demande.id, etatApres),
      body: texteDemandeurPersonne({
        tache: demande.tache, jourDuMessage: envoi.jour, jourDuTour: tour.jour, demain: demain <= dernier ? demain : null,
        autreDate: estAutreDate(demande)
      })
    });
  }

  for (const id of prevenus) {
    enfiler(db, ctx, {
      cle: cleMessage('closed', demande.id, `m${id}`), kind: KIND_FIN, memberId: id, ...envoi,
      stateRef: refEtat(demande.id, etatApres),
      body: texteIgnorer({ ...tacheEtJours(demande, tour, ctx, envoi), qui })
    });
  }

  return { action: 'clos', motif };
}

function comptesDuTour(db, ctx, demande, tour) {
  // Grand ménage (Q-R2) : le nombre de tours de cette tâche au grand ménage, comptés comme au gel.
  if (estTacheGrandMenage(demande.tache)) {
    return comptes({
      tours: lireTours(db), membres: ctx.membres, taches: [demande.tache], genre: GENRE.GRAND_MENAGE, mode: 'gel',
      le: ctx.jour, bascule: etatBascule(db).jour, absences: ctx.presences
    })[demande.tache] ?? {};
  }

  const depuis = valeurAu(ctx.regles?.tours_quotidien?.[demande.tache]?.comptes_depuis, ctx.jour) ?? null;

  return comptes({
    tours: lireTours(db), membres: ctx.membres, taches: [demande.tache], genre: GENRE.QUOTIDIEN, depuis,
    jusqua: ctx.jour, absences: ctx.presences
  })[demande.tache] ?? {};
}

function accepter(db, ctx, demande, tour, ouiIds) {
  const ouiNoms = ouiIds.map((id) => nomMembre(db, id));
  const choisiNom = choisir({
    oui: ouiNoms, comptes: comptesDuTour(db, ctx, demande, tour), ordre: ctx.membres
  });
  const choisiId = identifiantMembre(db, choisiNom);
  // « À une autre date » : le tour passe au jour donné par la personne choisie.
  const jourChoisi = estAutreDate(demande)
    ? db.prepare('SELECT jour FROM rp_dates WHERE demande_id = ? AND membre_id = ?').get(demande.id, choisiId)?.jour ?? null
    : null;
  const fait = reattribuerPourRemplacement(db, {
    demandeId: demande.id, tourId: tour.id, versId: choisiId, stamp: ctx.stamp, jour: jourChoisi
  });

  if (!fait.fait && fait.raison !== 'deja_fait') return annuler(db, ctx, demande, 'tour_change');

  let detteId = null;

  if (demande.origine === ORIGINE_DEMANDE.MEMBRE) {
    detteId = creerDette(db, {
      tache: demande.tache, remplaceId: Number(demande.demandeur_id), remplacantId: choisiId,
      tourOrigineId: Number(tour.id), le: ctx.stamp
    });
  }

  const reponses = reponsesDe(db, demande.id);
  const prevenus = aPrevenir(db, demande);
  const groupeParti = livraisonsDe(db, demande.id)
    .some((ligne) => ligne.kind === KIND_GROUPE && ligne.delivery_key.endsWith(':question') && PARTIS.includes(ligne.status));
  const envoi = creneau(ctx);
  const demandeur = nomMembre(db, demande.demandeur_id);
  const base = tacheEtJours(demande, tour, ctx, envoi);
  const stateRef = refEtat(demande.id, 'accepte');

  ecarterLesPrevus(db, demande.id, [KIND_DEMANDE, KIND_GROUPE]);
  terminer(db, ctx, demande, { etat: ETAT_DEMANDE.ACCEPTE, motif: 'remplacant_trouve', choisiId, detteId });

  const message = (id, type, kind, body) => enfiler(db, ctx, {
    cle: cleMessage(type, demande.id, `m${id}`), kind, memberId: id, ...envoi, stateRef, body
  });

  message(choisiId, 'result', KIND_RESULTAT, texteChoisi({
    ...base, ...(jourChoisi ? { jourDuTour: jourChoisi, limite: null } : {}), demandeur
  }));

  if (demande.demandeur_id !== null) {
    message(Number(demande.demandeur_id), 'result', KIND_RESULTAT, jourChoisi
      ? texteDemandeurAutreDate({ choisi: choisiNom, tache: demande.tache, jourChoisi, jourDuMessage: envoi.jour })
      : texteDemandeurAccepte({ ...base, choisi: choisiNom, origine: demande.origine }));
  }

  for (const id of idsDe(demande)) {
    if (id === choisiId) continue;

    if (reponses[id]?.reponse === REPONSE.OUI) {
      message(id, 'result', KIND_RESULTAT, texteMerci({ choisi: choisiNom, tache: demande.tache }));
    } else if (prevenus.includes(id)) {
      message(id, 'closed', KIND_FIN, texteIgnorer({ ...base, qui: choisiNom }));
    }
  }

  if (groupeParti) {
    enfiler(db, ctx, {
      cle: cleMessage('group', demande.id, 'fin'), kind: KIND_GROUPE, memberId: null, ...envoi, stateRef,
      body: texteFinGroupe({ ...base, choisi: choisiNom, demandeur })
    });
  }

  // Le remplaçant d'un tour de volets ou de textiles doit être prévenu par le rappel habituel : les messages du jour
  // sont refaits (sans effet si ces messages sont éteints ou si rien n'avait été préparé).
  try {
    rafraichirMessagesDesTours(db, { now: ctx.instant, today: ctx.jour, obligationsFile: ctx.obligationsFile });
  } catch {
    // Le changement de titulaire est déjà écrit, le message d'acceptation part de toute façon.
  }

  return { action: 'accepte', choisi: choisiNom, detteId };
}

function passerAuGroupe(db, ctx, demande, tour, candidats, dernier) {
  const envoi = creneau(ctx);

  if (envoi.jour > dernier) return conclure(db, ctx, demande, 'delai');

  // Le jour du tour est déjà passé (l'aspirateur, dans sa marge) : le groupe n'est jamais sollicité pour un retard. La
  // recherche se termine, celui qui avait demandé est prévenu et peut encore faire son tour.
  if (tour.jour < envoi.jour) return conclure(db, ctx, demande, 'tour_en_retard');

  db.prepare('UPDATE rp_demandes SET etat = ?, groupe_le = ? WHERE id = ? AND etat = ?')
    .run(ETAT_DEMANDE.GROUPE, ctx.stamp, demande.id, ETAT_DEMANDE.OUVERT);
  enfiler(db, ctx, {
    cle: cleMessage('group', demande.id, 'question'), kind: KIND_GROUPE, memberId: null, ...envoi,
    stateRef: refEtat(demande.id, 'groupe'),
    body: texteGroupe({
      ...tacheEtJours(demande, tour, ctx, envoi), demandeur: nomMembre(db, demande.demandeur_id),
      candidats: candidats.map((id) => nomMembre(db, id))
    })
  });

  return { action: 'groupe' };
}

// ============================================================
// AVANCEMENT D'UNE DEMANDE (sans transaction : l'appelant la porte)
// ============================================================

// Ce que la demande a déjà reçu : destinataires, réponses, instant du premier message parti (écrit une fois) et ceux dont
// le message n'est jamais parti.
function suiteDeLaDemande(db, demande) {
  const ids = idsDe(demande);
  const reponses = reponsesDe(db, demande.id);
  const livraisons = livraisonsDe(db, demande.id).filter((ligne) => ligne.kind === KIND_DEMANDE);
  let partieLe = demande.demande_partie_le ? Date.parse(demande.demande_partie_le) : null;

  if (partieLe === null) {
    const instants = livraisons.filter((ligne) => PARTIS.includes(ligne.status)).map(instantDeLivraison).filter((i) => i !== null);

    if (instants.length) {
      partieLe = Math.min(...instants);
      db.prepare('UPDATE rp_demandes SET demande_partie_le = ? WHERE id = ? AND demande_partie_le IS NULL')
        .run(new Date(partieLe).toISOString(), demande.id);
    }
  }

  const mortes = ids.filter((id) => (
    !reponses[id] && livraisons.some((ligne) => Number(ligne.member_id) === id && TERMINES_SANS_ENVOI.includes(ligne.status))
  ));

  return { ids, reponses, partieLe, mortes };
}

// Le tour que la répartition a créé pour cette tâche, s'il existe (jamais pour une demande qui part d'un tour).
function tourDeLaRestante(db, demande) {
  const cycle = cycleDe(db, demande.cycle_id);

  return cycle ? db.prepare('SELECT * FROM tr_tours WHERE cle = ?').get(`gm:${cycle.dimanche}:${demande.tache}`) ?? null : null;
}

function cycleDe(db, id) {
  return db.prepare('SELECT * FROM tr_cycles WHERE id = ?').get(id) ?? null;
}

export function avancerDemande(db, ctx, demandeId) {
  const demande = demandeParId(db, demandeId);

  if (!demande || !ouvertDe(demande.etat)) return { action: 'rien' };

  if (demande.origine === ORIGINE_DEMANDE.REPARTITION) return avancerRestante(db, ctx, demande);

  const tour = tourParId(db, demande.tour_id);

  // 0. Le tour est devenu raté chez celui qui avait demandé (personne ne l'a pris à temps) : la recherche se termine, il
  // en est prévenu comme d'une recherche sans résultat.
  if (tour && tour.etat === ETAT.RATE && Number(tour.titulaire_id) === Number(demande.demandeur_id)) {
    return conclure(db, ctx, demande, 'delai');
  }

  // Le tour n'est plus à celui qui avait demandé ou n'est plus ouvert : la demande tombe.
  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat) || Number(tour.titulaire_id) !== Number(demande.demandeur_id)) {
    const motif = tour && [ETAT.FAIT, ETAT.PARTIEL].includes(tour.etat)
      ? 'tour_fait'
      : (tour?.etat === ETAT.RATE ? 'tour_rate' : 'tour_change');

    return annuler(db, ctx, demande, motif);
  }

  const dernier = dernierJourAccepte({
    regles: ctx.regles, tache: demande.tache, jour: tour.jour, silence: silenceDe(ctx, ctx.jour)
  });
  const { ids, reponses, partieLe, mortes } = suiteDeLaDemande(db, demande);
  const etape = prochaineEtape({
    demande: { etat: demande.etat, partieLe },
    destinataires: ids,
    reponses: Object.fromEntries(ids.filter((id) => reponses[id]).map((id) => [id, reponses[id].reponse])),
    mortes,
    jour: ctx.jour,
    dernierJour: dernier,
    heure: ctx.heure,
    heureLimite: HEURE_PREVENIR_DERNIER_JOUR,
    maintenant: ctx.instant.getTime(),
    delaiMs: ctx.parametres.delai * 60_000
  });

  if (etape.action === 'accepter') return accepter(db, ctx, demande, tour, etape.oui);
  // « À une autre date » : la question reste en privé.
  if (etape.action === 'groupe') {
    return estAutreDate(demande)
      ? conclure(db, ctx, demande, 'sans_autre_date')
      : passerAuGroupe(db, ctx, demande, tour, etape.candidats, dernier);
  }

  if (etape.action === 'personne') return conclure(db, ctx, demande, etape.motif);

  return { action: 'attendre' };
}

// Une tâche que personne n'a (deux présents) : la recherche de volontaire. Pas de tour, pas de demandeur, pas de groupe :
// la question n'est posée qu'aux présents du cycle, en privé. Un « oui » crée le tour ; aucun « oui » : la tâche est
// sautée pour ce cycle.
function avancerRestante(db, ctx, demande) {
  const cycle = cycleDe(db, demande.cycle_id);

  if (!cycle) return annuler(db, ctx, demande, 'tour_change');

  // Un tour existe déjà pour cette tâche (autre chemin) : la demande tombe.
  if (tourDeLaRestante(db, demande)) return annuler(db, ctx, demande, 'tour_change');

  const { ids, reponses, partieLe, mortes } = suiteDeLaDemande(db, demande);
  const etape = prochaineEtape({
    demande: { etat: demande.etat, partieLe },
    destinataires: ids,
    reponses: Object.fromEntries(ids.filter((id) => reponses[id]).map((id) => [id, reponses[id].reponse])),
    mortes,
    jour: ctx.jour,
    dernierJour: cycle.echeance,
    maintenant: ctx.instant.getTime(),
    delaiMs: ctx.parametres.delai * 60_000
  });

  if (etape.action === 'accepter') return accepterRestante(db, ctx, demande, cycle, etape.oui);

  // Personne n'a dit oui à temps : pas de question au groupe pour une tâche sans titulaire, elle est sautée.
  if (etape.action === 'groupe') return conclure(db, ctx, demande, 'sans_volontaire');

  if (etape.action === 'personne') return conclure(db, ctx, demande, etape.motif);

  return { action: 'attendre' };
}

// Les membres qui ont au moins un tour (pas annulé) dans ce cycle du grand ménage.
function membresAvecUnTour(db, cycleId) {
  return new Set(db.prepare(`
    SELECT DISTINCT m.name AS nom FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
    WHERE t.cycle_id = ? AND t.etat != ?
  `).all(cycleId, ETAT.ANNULE).map((ligne) => ligne.nom));
}

function accepterRestante(db, ctx, demande, cycle, ouiIds) {
  const ouiNoms = ouiIds.map((id) => nomMembre(db, id));
  // Un membre revenu sans aucune tâche dans ce cycle (absence annulée après la répartition) passe avant ceux qui en
  // ont déjà ; parmi les autres, le moins de tours de cette tâche puis l'ordre des membres, comme avant.
  const avecTour = membresAvecUnTour(db, Number(cycle.id));
  const sansTour = ouiNoms.filter((nom) => !avecTour.has(nom));
  const choisiNom = choisir({
    oui: sansTour.length ? sansTour : ouiNoms, comptes: comptesDuTour(db, ctx, demande, null), ordre: ctx.membres
  });
  const choisiId = identifiantMembre(db, choisiNom);
  const fait = creerTourDeVolontaire(db, {
    demandeId: demande.id, cycleId: Number(cycle.id), tache: demande.tache, versId: choisiId, stamp: ctx.stamp
  });

  if (!fait.fait) return annuler(db, ctx, demande, 'tour_change');

  const reponses = reponsesDe(db, demande.id);
  const prevenus = aPrevenir(db, demande);
  const envoi = creneau(ctx);
  const base = { tache: demande.tache, jourDuTour: cycle.echeance, jourDuMessage: envoi.jour };
  const stateRef = refEtat(demande.id, 'accepte');

  ecarterLesPrevus(db, demande.id, [KIND_DEMANDE, KIND_GROUPE]);
  terminer(db, ctx, demande, { etat: ETAT_DEMANDE.ACCEPTE, motif: 'volontaire_trouve', choisiId });

  const message = (id, type, kind, body) => enfiler(db, ctx, {
    cle: cleMessage(type, demande.id, `m${id}`), kind, memberId: id, ...envoi, stateRef, body
  });

  message(choisiId, 'result', KIND_RESULTAT, texteChoisi({ ...base, demandeur: null }));

  for (const id of idsDe(demande)) {
    if (id === choisiId) continue;

    if (reponses[id]?.reponse === REPONSE.OUI) {
      message(id, 'result', KIND_RESULTAT, texteMerci({ choisi: choisiNom, tache: demande.tache }));
    } else if (prevenus.includes(id)) {
      message(id, 'closed', KIND_FIN, texteIgnorer({ ...base, qui: choisiNom }));
    }
  }

  try {
    rafraichirMessagesDesTours(db, { now: ctx.instant, today: ctx.jour, obligationsFile: ctx.obligationsFile });
  } catch {
    // Le tour est déjà écrit, le message au volontaire part de toute façon.
  }

  return { action: 'accepte', choisi: choisiNom, detteId: null };
}

// Les membres à qui poser la question d'une tâche sans titulaire : ceux de la répartition du cycle (règle
// absences.grand_menage) qui ne sont pas absents tous les jours qui restent.
function presentsDesRestantes(ctx, cycle) {
  const debut = ctx.jour > cycle.dimanche ? ctx.jour : cycle.dimanche;
  const jusqua = cycle.echeance >= debut ? cycle.echeance : debut;
  const duCycle = presentsDuCycle(ctx.membres, ctx.presences, cycle, ctx.modeAbsence);
  const restants = presentsDuCycle(ctx.membres, ctx.presences, { dimanche: debut, echeance: jusqua }, 'semaine_entiere');

  return duCycle.filter((nom) => restants.includes(nom));
}

// Ouvre, une seule fois par cycle et par tâche, la recherche de volontaire des tâches du grand ménage que personne n'a.
// Seulement avec la fonction allumée et la règle remplacement.restantes à « volontaires ». Un cycle déjà écrit, à partir
// de son dimanche à l'heure d'ouverture de la fenêtre d'envoi, jusqu'à son échéance. Une tâche qui dépend d'une autre
// (règle « apres ») n'est ouverte que quand celle-ci a un tour. Retourne les demandes ouvertes [{ id, tache }].
export function ouvrirRestantes(db, ctx) {
  const ouvertes = [];

  if (!ctx.grandMenage || ctx.restantes !== 'volontaires') return ouvertes;

  const cycles = db.prepare(`
    SELECT * FROM tr_cycles WHERE foyer_id = ? AND dimanche <= ? AND echeance >= ? ORDER BY dimanche
  `).all(FOYER, ctx.jour, ctx.jour);

  for (const cycle of cycles) {
    if (cycle.dimanche === ctx.jour && ctx.heure < ctx.fenetre.debut) continue;

    const tours = db.prepare('SELECT cle FROM tr_tours WHERE cycle_id = ?').all(cycle.id).map((ligne) => ligne.cle);

    // Un cycle sans aucun tour n'a pas été réparti (une seule personne restante, autre tranche) : rien à faire ici.
    if (!tours.length) continue;

    const taches = tachesDuCycle(ctx.regles, cycle.dimanche);
    const codes = [...taches.grosses, ...taches.petites];
    const sansTour = codes.filter((code) => !tours.includes(`gm:${cycle.dimanche}:${code}`));
    const presents = presentsDesRestantes(ctx, cycle);
    // « Vous êtes N » compte seulement les membres qui ont un tour dans ce cycle. Un membre revenu après la répartition,
    // sans aucune tâche, reçoit la question aussi, avec un texte sans « en plus de tes tâches ».
    const avecTour = membresAvecUnTour(db, cycle.id);
    const repartis = presents.filter((nom) => avecTour.has(nom));

    if (!sansTour.length || presents.length < 2) continue;

    for (const code of sansTour) {
      const dependDe = valeurAu(ctx.regles.taches?.[code]?.apres, cycle.dimanche);

      // La serpillière n'est jamais cherchée sans l'aspirateur du même cycle : elle attend qu'il ait un tour.
      if (dependDe !== undefined && sansTour.includes(dependDe)) continue;

      const deja = db.prepare('SELECT 1 FROM rp_demandes WHERE cycle_id = ? AND tache = ? AND origine = ?')
        .get(cycle.id, code, ORIGINE_DEMANDE.REPARTITION);

      if (deja) continue;

      const ids = presents.map((nom) => identifiantMembre(db, nom));
      const envoi = creneau(ctx);
      const resultat = db.prepare(`
        INSERT INTO rp_demandes (
          foyer_id, cle, tour_id, cycle_id, tache, demandeur_id, origine, jusqua, destinataires_json, etat, cree_le
        )
        VALUES (?, ?, NULL, ?, ?, NULL, ?, NULL, ?, ?, ?)
      `).run(
        FOYER, `rp:restante:${cycle.dimanche}:${code}`, cycle.id, code, ORIGINE_DEMANDE.REPARTITION,
        JSON.stringify(ids), ETAT_DEMANDE.OUVERT, ctx.stamp
      );
      const id = Number(resultat.lastInsertRowid);

      presents.forEach((nom, rang) => {
        const memberId = ids[rang];

        enfiler(db, ctx, {
          cle: cleMessage('request', id, `m${memberId}`), kind: KIND_DEMANDE, memberId, ...envoi,
          stateRef: refEtat(id, 'ouvert'),
          body: texteRestante({
            tache: code, dimanche: cycle.dimanche, nombre: repartis.length || presents.length, jourDuMessage: envoi.jour,
            sansTour: !avecTour.has(nom)
          })
        });
      });

      ouvertes.push({ id, tache: code });
    }
  }

  return ouvertes;
}

// Le tour d'une recherche acceptée : celui de la demande, ou, pour une tâche que personne n'avait, le tour du volontaire.
function tourDeLaDemande(db, demande) {
  return demande.tour_id ? tourParId(db, demande.tour_id) : tourDeLaRestante(db, demande);
}

// L'événement qui annule le remplacement d'une recherche acceptée (écrit par annulerRemplacementDuTour), ou null.
function annulationDuRemplacement(db, demande, tour) {
  return tour
    ? db.prepare('SELECT * FROM tr_evenements WHERE foyer_id = ? AND cle = ?')
      .get(FOYER, `annule:rp:${demande.id}:${tour.cle}`) ?? null
    : null;
}

const ANNULATIONS_RACONTEES = Object.freeze(['couvert', 'perime', 'rouvert', 'remplacant_absent']);
const DELAI_RACONTE_MS = 48 * 3_600_000;

// Les recherches acceptées dont le remplacement a été annulé depuis (tour couvert par le grand ménage, tour d'avance
// périmé ou rouvert, échange, remplaçant devenu absent) : la demande passe à « annulé » (elle reste en base), ses messages
// encore à envoyer sont écartés, et chacun est prévenu une seule fois (clés fixes).
//  - le remplaçant devenu absent : celui qui avait demandé apprend que son remplaçant n'est plus disponible, que le tour
//    lui revient et qu'il peut demander de chercher à nouveau. Le remplaçant absent n'est pas prévenu ;
//  - tour couvert, périmé ou rouvert : le remplaçant apprend qu'il n'a plus rien à faire ;
//  - échange ou retour arrière : aucun message de plus.
// Aucun message à une personne absente ce jour-là. Retourne [{ id, raison }].
export function traiterLesRemplacementsAnnules(db, ctx) {
  const traites = [];

  for (const demande of db.prepare('SELECT * FROM rp_demandes WHERE foyer_id = ? AND etat = ? ORDER BY id')
    .all(FOYER, ETAT_DEMANDE.ACCEPTE)) {
    if (estTacheGrandMenage(demande.tache) && !ctx.grandMenage) continue;

    const tour = tourDeLaDemande(db, demande);
    const annulation = annulationDuRemplacement(db, demande, tour);

    // Un retour arrière de niveau 1 (outil d'administration) n'envoie rien et ne change pas la demande.
    if (!annulation || annulation.motif === 'revert') continue;

    const raison = String(annulation.motif ?? '');
    const recent = ctx.instant.getTime() - Date.parse(annulation.le) <= DELAI_RACONTE_MS;
    const envoi = creneau(ctx);
    const stateRef = refEtat(demande.id, 'annule');
    const demandeurId = demande.demandeur_id === null ? null : Number(demande.demandeur_id);
    const choisiId = demande.choisi_id === null ? null : Number(demande.choisi_id);

    ecarterLesPrevus(db, demande.id, [KIND_DEMANDE, KIND_GROUPE, KIND_RESULTAT, KIND_FIN]);
    db.prepare(`UPDATE rp_demandes SET etat = ?, motif_fin = 'remplacement_annule' WHERE id = ? AND etat = ?`)
      .run(ETAT_DEMANDE.ANNULE, demande.id, ETAT_DEMANDE.ACCEPTE);

    if (recent && ANNULATIONS_RACONTEES.includes(raison)) {
      const present = (id) => id !== null && !absentLe(ctx.presences, nomMembre(db, id), envoi.jour);

      if (raison === 'remplacant_absent') {
        const revenu = [ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat) && Number(tour.titulaire_id) === demandeurId;

        if (revenu && present(demandeurId)) {
          enfiler(db, ctx, {
            cle: cleMessage('unavailable', demande.id, `m${demandeurId}`), kind: KIND_RESULTAT, memberId: demandeurId, ...envoi,
            stateRef, body: texteRemplacantIndisponible({
              remplacant: nomMembre(db, choisiId), tache: demande.tache, jourDuTour: tour.jour, jourDuMessage: envoi.jour
            })
          });
        }
      } else if (present(choisiId)) {
        enfiler(db, ctx, {
          cle: cleMessage('released', demande.id, `m${choisiId}`), kind: KIND_FIN, memberId: choisiId, ...envoi, stateRef,
          body: texteRemplacementTombe({ demandeur: nomMembre(db, demandeurId), tache: demande.tache })
        });
      }
    }

    traites.push({ id: Number(demande.id), raison });
  }

  return traites;
}

function transaction(db, travail) {
  db.exec('BEGIN IMMEDIATE');

  try {
    const resultat = travail();

    db.exec('COMMIT');

    return resultat;
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

// Passage de l'entretien (toutes les cinq minutes) : fait avancer chaque demande en cours dans sa propre transaction.
// Sans la fonction allumée, ne touche à rien. Ne lève jamais. regles : règles lues par l'agent ; maintenant : instant
// de Paris. Retourne { actif, avancees: [{ id, action }], erreurs }.
export function avancerRemplacements(db, { regles, maintenant, obligationsFile = undefined }) {
  const resume = { actif: false, avancees: [], erreurs: [] };

  try {
    if (!regles || !remplacantsAllumes(db) || !etatBascule(db).actif || !tableExiste(db, 'rp_demandes')) return resume;

    const ctx = contexteDe(db, { regles, stamp: maintenant, obligationsFile });

    if (!ctx) return resume;

    resume.actif = true;

    // Remplacements acceptés puis annulés (tour couvert, périmé, échangé, remplaçant absent) : demandes closes, personnes
    // prévenues.
    try {
      for (const traite of transaction(db, () => traiterLesRemplacementsAnnules(db, ctx))) {
        resume.avancees.push({ id: traite.id, action: 'remplacement_annule' });
      }
    } catch (erreur) {
      resume.erreurs.push({ erreur: `${erreur.name} ${erreur.message}` });
    }

    // E04 T4 : les tâches sans titulaire d'un cycle à deux présents (fonction du grand ménage et règle seulement).
    if (ctx.grandMenage) {
      try {
        const ouvertes = transaction(db, () => ouvrirRestantes(db, ctx));

        for (const ouverte of ouvertes) resume.avancees.push({ id: ouverte.id, action: 'ouverte' });
      } catch (erreur) {
        resume.erreurs.push({ erreur: `${erreur.name} ${erreur.message}` });
      }
    }

    for (const demande of demandesEnCours(db)) {
      // Fonction du grand ménage éteinte : ses recherches ouvertes ne bougent plus (retour arrière de niveau 1).
      if (estTacheGrandMenage(demande.tache) && !ctx.grandMenage) continue;

      try {
        const fait = transaction(db, () => avancerDemande(db, ctx, demande.id));

        if (fait.action !== 'attendre' && fait.action !== 'rien') resume.avancees.push({ id: Number(demande.id), action: fait.action });
      } catch (erreur) {
        resume.erreurs.push({ demande: Number(demande.id), erreur: `${erreur.name} ${erreur.message}` });
      }
    }
  } catch (erreur) {
    resume.erreurs.push({ erreur: `${erreur.name} ${erreur.message}` });
  }

  return resume;
}

// ============================================================
// ÉCRITURES DES OUTILS (sans transaction : executeWrite la porte)
// ============================================================

function tourDemande(db, ctx, demandeurId, tache, jour) {
  const ouverts = db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND titulaire_id = ? AND etat IN (?, ?) AND origine IN (?, ?)
    ORDER BY jour, id
  `).all(FOYER, GENRE.QUOTIDIEN, tache, demandeurId, ETAT.PREVU, ETAT.RAPPELE, ORIGINE.MOTEUR, ORIGINE.IMPORT);

  if (jour) return ouverts.find((tour) => tour.jour === jour) ?? null;

  return ouverts.find((tour) => dernierJourAccepte({
    regles: ctx.regles, tache, jour: tour.jour, silence: silenceDe(ctx, ctx.jour)
  }) >= ctx.jour) ?? null;
}

// Le tour du grand ménage de cette personne pour cette tâche : celui du jour donné (le jour du tour, son échéance, ou le
// dimanche du cycle) ou, sans jour, le premier dont l'échéance n'est pas passée. Seulement un tour pas encore fait.
function tourGrandMenage(db, ctx, demandeurId, tache, jour) {
  const ouverts = db.prepare(`
    SELECT t.*, c.dimanche AS dimanche FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.foyer_id = ? AND t.genre = ? AND t.tache = ? AND t.titulaire_id = ? AND t.etat IN (?, ?) AND t.origine IN (?, ?)
    ORDER BY t.jour, t.id
  `).all(FOYER, GENRE.GRAND_MENAGE, tache, demandeurId, ETAT.PREVU, ETAT.RAPPELE, ORIGINE.MOTEUR, ORIGINE.IMPORT);

  if (jour) return ouverts.find((tour) => tour.jour === jour || tour.dimanche === jour) ?? null;

  return ouverts.find((tour) => tour.jour >= ctx.jour) ?? null;
}

// Les autres membres à qui poser la question d'un tour du grand ménage : ceux qui ne sont pas absents tous les jours
// qui restent jusqu'à son échéance.
function destinatairesGrandMenage(ctx, tour, demandeur) {
  const debut = ctx.jour > tour.dimanche ? ctx.jour : tour.dimanche;
  const jusqua = tour.jour >= debut ? tour.jour : debut;

  return presentsDuCycle(ctx.membres, ctx.presences, { dimanche: debut, echeance: jusqua }, 'semaine_entiere')
    .filter((nom) => nom !== demandeur);
}

// Origine d'une demande sur un tour du grand ménage : « absence » (aucune dette) si la personne a une absence qui
// chevauche la semaine du cycle, sinon « membre » (une dette).
function origineGrandMenage(ctx, demandeur, tour) {
  const chevauche = ctx.presences.some((absence) => (
    absence.membre === demandeur && absence.debut <= tour.jour && (absence.fin === null || absence.fin === undefined || absence.fin >= tour.dimanche)
  ));

  return chevauche ? ORIGINE_DEMANDE.ABSENCE : ORIGINE_DEMANDE.MEMBRE;
}

// Ouvre la recherche d'un remplaçant. Retourne { id, doublon, etat, noms, tropTard }. Refuse (RefusRemplacement) sans
// rien écrire si le tour n'est pas à la personne, s'il est déjà confié, si une recherche est déjà en cours ou si
// personne d'autre n'est présent ce jour-là.
export function ouvrirDemande(db, ctx, {
  demandeurId, tache, jour = null, cle, origine = null
}) {
  const cleAutre = cle.replace(/^rp:/, PREFIXE_AUTRE_DATE);
  const deja = db.prepare('SELECT * FROM rp_demandes WHERE cle IN (?, ?)').get(cle, cleAutre);

  if (deja) {
    return {
      id: Number(deja.id), doublon: true, etat: deja.etat, noms: idsDe(deja).map((id) => nomMembre(db, id)),
      tropTard: deja.motif_fin === 'trop_tard', ...(estAutreDate(deja) ? { autreDate: true } : {})
    };
  }

  const grandMenage = estTacheGrandMenage(tache);

  if (grandMenage ? !ctx.grandMenage : !ctx.parametres.taches.includes(tache)) {
    throw new RefusRemplacement('tache_non_permise', TEXTES_OUTIL.pasTonTour);
  }

  const tour = grandMenage ? tourGrandMenage(db, ctx, demandeurId, tache, jour) : tourDemande(db, ctx, demandeurId, tache, jour);

  if (!tour) throw new RefusRemplacement('pas_ton_tour', TEXTES_OUTIL.pasTonTour);

  if (tourDejaConfie(db, tour)) throw new RefusRemplacement('deja_confie', TEXTES_OUTIL.dejaConfie);

  // Une seule recherche en cours par tour, pas par demandeur : une même personne peut chercher pour deux tours à la fois
  // (par exemple deux tâches du grand ménage).
  const enCours = db.prepare('SELECT 1 FROM rp_demandes WHERE tache = ? AND tour_id = ? AND etat IN (?, ?)')
    .get(tache, tour.id, ...EN_COURS);

  if (enCours) throw new RefusRemplacement('deja_en_cours', TEXTES_OUTIL.dejaEnCours);

  const demandeur = nomMembre(db, demandeurId);
  const jourDeReference = tour.jour > ctx.jour ? tour.jour : ctx.jour;
  const autreDate = !grandMenage && aUneAutreDate(db, ctx, { demandeurId, tache, tour });
  // « À une autre date » : tous ceux qui sont là au moins un jour d'ici la dernière date proposable.
  const noms = grandMenage
    ? destinatairesGrandMenage(ctx, tour, demandeur)
    : autreDate
      ? presentsDuCycle(ctx.membres, ctx.presences, { dimanche: ctx.jour, echeance: dateLimite(ctx, tache) }, 'semaine_entiere')
        .filter((nom) => nom !== demandeur)
      : destinataires({ membres: ctx.membres, absences: ctx.presences, demandeur, jour: jourDeReference });
  const origineFinale = origine ?? (grandMenage ? origineGrandMenage(ctx, demandeur, tour) : ORIGINE_DEMANDE.MEMBRE);

  if (!noms.length) throw new RefusRemplacement('personne_present', TEXTES_OUTIL.personnePresent);

  const ids = noms.map((nom) => identifiantMembre(db, nom));
  const dernier = dernierJourAccepte({
    regles: ctx.regles, tache, jour: tour.jour, silence: silenceDe(ctx, ctx.jour)
  });
  const envoi = creneau(ctx);
  const tropTard = envoi.jour > dernier;
  const resultat = db.prepare(`
    INSERT INTO rp_demandes (
      foyer_id, cle, tour_id, cycle_id, tache, demandeur_id, origine, jusqua, destinataires_json, etat, cree_le, clos_le,
      motif_fin
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    // Le jour « jusqu'à quand » dit par la personne n'est pas gardé (colonne jusqua toujours vide) : une date
    // d'indisponibilité personnelle n'a aucune raison de rester en base.
    FOYER, autreDate ? cleAutre : cle, tour.id, grandMenage ? tour.cycle_id : null, tache, demandeurId, origineFinale, null,
    JSON.stringify(ids),
    tropTard ? ETAT_DEMANDE.REPORTE : ETAT_DEMANDE.OUVERT, ctx.stamp,
    tropTard ? ctx.stamp : null, tropTard ? 'trop_tard' : null
  );
  const id = Number(resultat.lastInsertRowid);

  if (!tropTard) {
    ids.forEach((memberId) => {
      enfiler(db, ctx, {
        cle: cleMessage('request', id, `m${memberId}`), kind: KIND_DEMANDE, memberId, ...envoi,
        stateRef: refEtat(id, 'ouvert'),
        body: autreDate
          ? texteDemandeAutreDate({ demandeur, tache })
          : texteDemande({ demandeur, tache, jourDuTour: tour.jour, jourDuMessage: envoi.jour, limite: dernier })
      });
    });
  }

  return {
    id, doublon: false, etat: tropTard ? ETAT_DEMANDE.REPORTE : ETAT_DEMANDE.OUVERT, noms, tropTard,
    ...(autreDate ? { autreDate: true } : {})
  };
}

// Plusieurs recherches attendent la même personne : l'agent lui demande laquelle. Quand les recherches viennent de la même
// personne ou sont des tâches sans titulaire, on lui demande la tâche plutôt que la personne.
function plusieursDemandes(db, demandes, textes) {
  const demandeurs = demandes.map((demande) => Number(demande.demandeur_id));
  const memeDemandeur = new Set(demandeurs).size < demandeurs.length;
  const parTache = memeDemandeur || demandes.some((demande) => demande.origine === ORIGINE_DEMANDE.REPARTITION);
  const erreur = new RefusRemplacement('plusieurs_demandes', parTache ? textes.parTache : textes.parPersonne);

  erreur.demandes = demandes.map((demande) => ({
    request_id: Number(demande.id), de: nomMembre(db, demande.demandeur_id), tache: demande.tache
  }));

  return erreur;
}

// Enregistre la réponse d'un destinataire puis fait avancer la demande tout de suite (tous ont répondu, ou un « oui »
// dans le groupe). demandeId : null si la personne n'en désigne pas (il faut alors une seule demande qui l'attend).
export function repondre(db, ctx, { membreId, reponse, demandeId = null, canal, cle, jour = null }) {
  const deja = db.prepare('SELECT demande_id FROM rp_reponses WHERE cle = ?').get(cle);

  if (deja) return { demandeId: Number(deja.demande_id), doublon: true };

  const attendent = demandesEnCours(db).filter((demande) => (
    idsDe(demande).includes(membreId) && (ctx.grandMenage || !estTacheGrandMenage(demande.tache))
  ));
  let demandes = demandeId === null ? attendent : attendent.filter((demande) => Number(demande.id) === demandeId);

  // Plusieurs recherches l'attendent : sans numéro, la réponse va à celle à laquelle il n'a pas encore répondu, s'il n'y
  // en a qu'une (deux tâches sans titulaire, une réponse chacune).
  if (demandeId === null && demandes.length > 1) {
    const sansReponse = demandes.filter((demande) => !reponsesDe(db, demande.id)[membreId]);

    if (sansReponse.length === 1) demandes = sansReponse;
  }

  if (!demandes.length) {
    const existe = demandeId !== null && demandeParId(db, demandeId) !== null;

    throw new RefusRemplacement(
      existe ? 'pas_destinataire' : 'aucune_demande',
      existe ? TEXTES_OUTIL.pasDestinataire : TEXTES_OUTIL.aucuneDemande
    );
  }

  if (demandes.length > 1) {
    throw plusieursDemandes(db, demandes, { parPersonne: TEXTES_OUTIL.plusieursDemandes, parTache: TEXTES_OUTIL.plusieursRestantes });
  }

  const demande = demandes[0];

  if (canal === 'group' && demande.etat !== ETAT_DEMANDE.GROUPE) {
    throw new RefusRemplacement('pas_la_bonne_etape', TEXTES_OUTIL.pasLaBonneEtape);
  }

  if (reponsesDe(db, demande.id)[membreId]) throw new RefusRemplacement('deja_repondu', TEXTES_OUTIL.dejaRepondu);

  // « À une autre date » : un « oui » porte une date, entre aujourd'hui et un rythme plus tard, où la personne est là.
  if (estAutreDate(demande) && reponse === REPONSE.OUI) {
    const limite = dateLimite(ctx, demande.tache);

    if (!jour) throw new RefusRemplacement('date_requise', TEXTES_OUTIL.dateRequise);

    if (jour < ctx.jour || jour > limite) {
      throw new RefusRemplacement('date_hors_bornes', texteDateHorsBornes({ jusqua: limite, aujourdhui: ctx.jour }));
    }

    if (absentLe(ctx.presences, nomMembre(db, membreId), jour)) {
      throw new RefusRemplacement('absent_ce_jour', TEXTES_OUTIL.absentCeJour);
    }

    db.prepare('INSERT OR IGNORE INTO rp_dates (demande_id, membre_id, jour, cree_le) VALUES (?, ?, ?, ?)')
      .run(demande.id, membreId, jour, ctx.stamp);
  }

  db.prepare('INSERT INTO rp_reponses (demande_id, membre_id, reponse, canal, le, cle) VALUES (?, ?, ?, ?, ?, ?)')
    .run(demande.id, membreId, reponse, canal, ctx.stamp, cle);

  const suite = avancerDemande(db, ctx, demande.id);

  return { demandeId: Number(demande.id), doublon: false, suite };
}

// Arrête la recherche de celui qui l'a ouverte.
export function annulerDemande(db, ctx, { demandeurId, demandeId = null }) {
  const demandes = demandesEnCours(db).filter((demande) => Number(demande.demandeur_id) === demandeurId);

  if (demandeId !== null && !demandes.some((demande) => Number(demande.id) === demandeId)) {
    const autre = demandeParId(db, demandeId);

    throw new RefusRemplacement(
      autre && ouvertDe(autre.etat) ? 'pas_le_demandeur' : 'aucune_annulable',
      autre && ouvertDe(autre.etat) ? TEXTES_OUTIL.pasLeDemandeur : TEXTES_OUTIL.aucuneAnnulable
    );
  }

  // Plusieurs recherches de la même personne : sans numéro, l'agent demande laquelle arrêter.
  if (demandeId === null && demandes.length > 1) {
    throw plusieursDemandes(db, demandes, { parPersonne: TEXTES_OUTIL.plusieursAnnulables, parTache: TEXTES_OUTIL.plusieursAnnulables });
  }

  const demande = demandeId === null ? demandes[0] : demandes.find((candidate) => Number(candidate.id) === demandeId);

  if (!demande) throw new RefusRemplacement('aucune_annulable', TEXTES_OUTIL.aucuneAnnulable);

  annuler(db, ctx, demande, 'demandeur');

  return { demandeId: Number(demande.id) };
}

// ============================================================
// VÉRIFICATION À L'ENVOI (transport des obligations)
// ============================================================

// Un message de la recherche part seulement si la demande est toujours dans l'état où il a été écrit (état_ref) et, pour
// la question aux autres et au groupe, si le tour est toujours ouvert chez celui qui a demandé. Retourne un motif
// d'écart, ou null si le message peut partir. Lit seulement.
export function replacementMessageProblem(db, row) {
  const [debut, identifiant, code] = String(row.state_ref).split('|');
  const demande = debut === 'replacement' && /^\d+$/.test(identifiant ?? '') ? demandeParId(db, Number(identifiant)) : null;

  if (!demande || codeEtat(demande.etat) !== code) return 'state_changed';

  // Un message d'une recherche acceptée ne part plus si le remplacement a été annulé entre-temps (le passage qui défait
  // la demande n'a pas encore tourné).
  if (demande.etat === ETAT_DEMANDE.ACCEPTE) {
    const annulation = annulationDuRemplacement(db, demande, tourDeLaDemande(db, demande));

    if (annulation && annulation.motif !== 'revert') return 'state_changed';
  }

  // Grand ménage : fonction éteinte entre-temps, le message ne part pas.
  if (estTacheGrandMenage(demande.tache) && !remplacantsGrandMenageAllumes(db)) return 'state_changed';

  if (demande.origine === ORIGINE_DEMANDE.REPARTITION) {
    // Pas de tour : la question part tant que la tâche n'en a toujours pas.
    if (row.kind === KIND_DEMANDE) {
      if (tourDeLaRestante(db, demande)) return 'state_changed';

      if (!idsDe(demande).includes(Number(row.member_id))) return 'invalid_audience';

      if (reponsesDe(db, demande.id)[Number(row.member_id)]) return 'already_answered';
    }

    return null;
  }

  if (row.kind === KIND_DEMANDE || (row.kind === KIND_GROUPE && code === 'groupe')) {
    const tour = tourParId(db, demande.tour_id);

    if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat) || Number(tour.titulaire_id) !== Number(demande.demandeur_id)) {
      return 'state_changed';
    }
  }

  if (row.kind === KIND_DEMANDE) {
    if (!idsDe(demande).includes(Number(row.member_id))) return 'invalid_audience';

    if (reponsesDe(db, demande.id)[Number(row.member_id)]) return 'already_answered';
  }

  return null;
}

// ============================================================
// LECTURES POUR LES OUTILS ET LA PAGE D'ÉTAT
// ============================================================

// Demandes en cours qui concernent un membre (il a demandé, ou il doit répondre), sans prénom autre que celui du demandeur.
export function demandesDuMembre(db, membreId) {
  const grandMenage = remplacantsGrandMenageAllumes(db);

  return demandesEnCours(db)
    .filter((demande) => grandMenage || !estTacheGrandMenage(demande.tache))
    .filter((demande) => Number(demande.demandeur_id) === membreId || idsDe(demande).includes(membreId))
    .map((demande) => ({
      request_id: Number(demande.id),
      tache: demande.tache,
      demandeur: nomMembre(db, demande.demandeur_id),
      etat: demande.etat,
      a_toi: Number(demande.demandeur_id) === membreId,
      ...(estAutreDate(demande) ? { a_une_autre_date: true } : {}),
      reponse_attendue: Number(demande.demandeur_id) !== membreId && !reponsesDe(db, demande.id)[membreId]
    }));
}

// Retour arrière de niveau 1 (outil d'administration, après avoir éteint la fonction). Écarte les messages prévus,
// annule les recherches en cours et rend leur tour aux demandeurs quand le rappel n'est pas parti. Rien n'est supprimé.
export function retourRemplacements(db, { stamp }) {
  const resultat = { messages_ecartes: 0, demandes_annulees: [], tours_rendus: [], tours_gardes: [] };
  const instant = new Date().toISOString();

  for (const ligne of db.prepare("SELECT delivery_key FROM ob_delivery WHERE obligation = ? AND status = 'planned'").all(OBLIGATION_REMPLACEMENT)) {
    db.prepare("UPDATE ob_delivery SET status = 'skipped', status_reason = 'replacement_closed', updated_at = ? WHERE delivery_key = ? AND status = 'planned'")
      .run(instant, ligne.delivery_key);
    db.prepare("INSERT INTO ob_delivery_log (delivery_key, event, reason, happened_at) VALUES (?, 'skipped', 'replacement_closed', ?)")
      .run(ligne.delivery_key, instant);
    resultat.messages_ecartes += 1;
  }

  for (const demande of demandesEnCours(db)) {
    db.prepare(`UPDATE rp_demandes SET etat = ?, motif_fin = 'retour_arriere', clos_le = ? WHERE id = ? AND etat IN (?, ?)`)
      .run(ETAT_DEMANDE.ANNULE, stamp, demande.id, ...EN_COURS);
    resultat.demandes_annulees.push(Number(demande.id));
  }

  const confies = db.prepare(`
    SELECT DISTINCT e.tour_id FROM tr_evenements e
    WHERE e.action = 'échangé' AND e.cle LIKE 'rp:%' AND e.cle NOT LIKE 'rp:retour:%'
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
  `).all();

  for (const { tour_id: tourId } of confies) {
    const tour = tourParId(db, tourId);

    if (rendreApresRemplacement(db, { tourId: Number(tourId), stamp })) {
      resultat.tours_rendus.push({ tache: tour.tache, jour: tour.jour });
    } else if (tour && [ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) {
      // Un tour créé par un volontaire (répartition du grand ménage) n'a personne à qui revenir : il reste.
      const volontaire = remplacementActifDuTour(db, Number(tourId))?.de === null;

      resultat.tours_gardes.push({ tache: tour.tache, jour: tour.jour, raison: volontaire ? 'tour de volontaire' : 'déjà rappelé' });
    }
  }

  return resultat;
}

// Lignes de la page d'état (administratrice seulement, prénoms permis comme pour les absences). Fonction éteinte : aucune.
export function remplacantsLignes(db) {
  try {
    if (!remplacantsActifs(db)) return [];

    // Fonction du grand ménage éteinte : ses recherches ne se montrent plus (elles ne bougent plus non plus).
    const grandMenage = remplacantsGrandMenageAllumes(db);
    const demandes = demandesEnCours(db).filter((demande) => grandMenage || !estTacheGrandMenage(demande.tache));

    if (!demandes.length) return ['Recherches de remplaçant, aucune en cours.'];

    return [
      `Recherches de remplaçant en cours, ${demandes.length}.`,
      ...demandes.map((demande) => {
        const nom = GRAND_MENAGE[demande.tache]?.objet ?? TACHES[demande.tache]?.objet ?? demande.tache;
        const attendus = idsDe(demande).filter((id) => !reponsesDe(db, demande.id)[id]).map((id) => nomMembre(db, id));

        if (demande.origine === ORIGINE_DEMANDE.REPARTITION) {
          return `Recherche d'un volontaire pour ${nom} du grand ménage, ${demande.etat}` +
            `${attendus.length ? `, réponse attendue de ${listeDeNoms(attendus)}` : ''}.`;
        }

        return `Recherche pour ${nom} ${deNom(nomMembre(db, demande.demandeur_id))}, ${demande.etat}` +
          `${attendus.length ? `, réponse attendue de ${listeDeNoms(attendus)}` : ''}.`;
      })
    ];
  } catch {
    return [];
  }
}

export { ETAT_DEMANDE, ORIGINE_DEMANDE, REPONSE };
