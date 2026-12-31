// Entrée unique des écritures de tours après la bascule (E01 story 1.3, E01-REQ-21, AD-13).
//
// Tout ce qui déclare, annule, remplace, échange, conteste ou signale un tour passe ici et
// n'écrit que tr_tours, tr_evenements et tr_dettes. Les anciennes tables ne sont plus
// touchées. Aucune fonction n'ouvre de transaction : l'appelant (executeWrite) la porte, avec
// ses contrôles, ses textes et ses clés d'événement d'avant (declare:..., attest:..., replace:...,
// done:<obligation>:<réf>), conservées telles quelles dans tr_evenements.cle.
//
// INV-14 : l'auteur est toujours le membre identifié par le code ; une fonction qui reçoit un
// auteur revendiqué différent (revendique) refuse sans rien écrire.
//
// Convention du journal (voir config/tours_lecture.sql, qui relit ces lignes) :
//  - fait, partiel, remplacé : acteur_id = celui qui a fait ou déclaré, temoin_id = le témoin ;
//  - annulé : cle = « annule: » + la clé annulée, motif = le rôle de celui qui annule ;
//  - échangé : motif = JSON { accord, de, vers } avec des identifiants de membres ;
//  - contesté, signalé : cycle_id = le cycle en cours, tour_id seulement s'il y a un tour.

import { ETAT, GENRE, ORIGINE } from './etats.js';
import { annulerDetteDuTour, creerDette } from './dettes.js';
import { CODE_QUOTIDIEN, DECALAGE_OB, FOYER } from './lecture.js';
import { compteAussi, tachesDeTaille } from '../reglesFoyer.js';
import { lireSilence, prochainJourParlant } from '../joursSilence.js';

export { DECALAGE_OB };

const OUVERTS = Object.freeze([ETAT.PREVU, ETAT.RAPPELE, ETAT.RATE]);

export class RefusService extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RefusService';
    this.code = code;
  }
}

// ============================================================
// OUTILS
// ============================================================

export function identifiantMembre(db, nom) {
  if (nom === null || nom === undefined) return null;

  const ligne = db.prepare('SELECT id FROM members WHERE name = ? COLLATE NOCASE').get(String(nom));

  if (!ligne) throw new RefusService('membre_inconnu', `Membre inconnu : ${nom}`);

  return Number(ligne.id);
}

export function nomMembre(db, id) {
  if (id === null || id === undefined) return null;

  return db.prepare('SELECT name FROM members WHERE id = ?').get(id)?.name ?? null;
}

// INV-14 : si un auteur est revendiqué (par le modèle), il doit être celui du code.
export function verifierAuteur(auteurCode, revendique = null) {
  if (revendique !== null && revendique !== undefined && String(revendique).trim() &&
      String(revendique).trim().toLowerCase() !== String(auteurCode).toLowerCase()) {
    throw new RefusService('auteur_different', "L'auteur d'un tour vient de l'identité, pas du message.");
  }
}

function evenementParCle(db, cle) {
  return db.prepare('SELECT * FROM tr_evenements WHERE foyer_id = ? AND cle = ?').get(FOYER, cle) ?? null;
}

function ajouterEvenement(db, {
  tourId = null, cycleId = null, action, acteurId = null, temoinId = null, le, source, motif = null, cle
}) {
  const deja = evenementParCle(db, cle);

  if (deja) return { id: Number(deja.id), doublon: true };

  const resultat = db.prepare(`
    INSERT INTO tr_evenements (foyer_id, tour_id, cycle_id, action, acteur_id, temoin_id, le, source, motif, cle)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(FOYER, tourId, cycleId, action, acteurId, temoinId, le, source, motif, cle);

  return { id: Number(resultat.lastInsertRowid), doublon: false };
}

// Écriture du moteur lui-même (entretien) : acteur absent, source « moteur ».
export function ajouterEvenementMoteur(db, { tourId, action, le, motif = null, cle }) {
  return ajouterEvenement(db, { tourId, action, le, source: 'moteur', motif, cle });
}

function tourParId(db, id) {
  return db.prepare('SELECT * FROM tr_tours WHERE id = ?').get(id) ?? null;
}

// Tour du grand ménage d'un identifiant d'ancien format cleaning:<dimanche>:<tâche>.
export function tourDeGrandMenage(db, taskId) {
  const [, dimanche, tache] = String(taskId).split(':');

  return db.prepare(`
    SELECT t.*, c.dimanche AS dimanche FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.foyer_id = ? AND t.genre = ? AND c.dimanche = ? AND t.tache = ?
  `).get(FOYER, GENRE.GRAND_MENAGE, dimanche, tache) ?? null;
}

export function cycleDuJour(db, jour) {
  return db.prepare(`
    SELECT * FROM tr_cycles WHERE foyer_id = ? AND dimanche <= ? AND date(dimanche, '+6 days') >= ?
    ORDER BY dimanche DESC LIMIT 1
  `).get(FOYER, jour, jour) ?? null;
}

function sourceDe(valeur) {
  return valeur === 'group' ? 'group' : (valeur === 'seed' || valeur === 'import' ? valeur : 'private');
}

// ============================================================
// GRAND MÉNAGE : DÉCLARER, TÉMOIGNER, REMPLACER
// ============================================================

// genre : 'declare' (le responsable), 'attest' (un témoin), 'replace' (un autre, avec accord).
// responsable : titulaire du tour ; acteur : celui qui déclare ou fait (le témoin, le remplaçant).
export function marquerFaitGrandMenage(db, {
  taskId, responsable, acteur, genre, cle, stamp, source = 'private', accordId = null, partiel = false,
  revendique = null
}) {
  verifierAuteur(acteur, revendique);

  const tour = tourDeGrandMenage(db, taskId);

  if (!tour) throw new RefusService('tour_inconnu', 'Tour du grand ménage introuvable.');

  const deja = evenementParCle(db, cle);

  if (deja) return { tourId: Number(tour.id), evenementId: Number(deja.id), doublon: true };

  if (!OUVERTS.includes(tour.etat)) throw new Error('Modification concurrente de la tâche.');

  const responsableId = identifiantMembre(db, responsable);
  const acteurId = identifiantMembre(db, acteur);

  if (Number(tour.titulaire_id) !== responsableId) throw new Error('Modification concurrente de la tâche.');

  const auteurId = genre === 'attest' ? responsableId : acteurId;
  const etat = partiel ? ETAT.PARTIEL : ETAT.FAIT;

  db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = ? WHERE id = ?').run(etat, auteurId, tour.id);

  const evenement = ajouterEvenement(db, {
    tourId: tour.id,
    cycleId: tour.cycle_id,
    action: genre === 'replace' ? 'remplacé' : (partiel ? 'partiel' : 'fait'),
    acteurId,
    temoinId: genre === 'attest' ? acteurId : null,
    le: stamp,
    source: sourceDe(source),
    motif: accordId === null ? null : JSON.stringify({ accord: accordId }),
    cle
  });

  let dette = null;

  if (genre === 'replace') {
    dette = creerDette(db, {
      tache: tour.tache, remplaceId: responsableId, remplacantId: acteurId, tourOrigineId: tour.id, le: stamp
    });
  }

  // Double compte (règle compte_aussi) : l'aspirateur du grand ménage compte aussi pour le
  // tour d'aspirateur d'entretien, par un second tour fait, lié au premier.
  const cible = compteAussi(db, tour.tache, String(stamp).slice(0, 10));
  const lie = cible
    ? marquerTourLie(db, { tour, cible, auteurId, cle, stamp, source, partiel })
    : null;

  return { tourId: Number(tour.id), evenementId: evenement.id, doublon: false, detteId: dette, lieTourId: lie };
}

// Le passage d'aspirateur du grand ménage compte aussi pour l'entretien.
// Faire sa propre tâche de grand ménage n'est pas remplacer quelqu'un : aucune dette, aucun « fait
// par un autre ». Trois cas, avec le tour d'entretien ouvert choisi comme pour une déclaration :
//  - c'est le tour du déclarant : il est soldé « fait » et lié au tour du grand ménage ;
//  - c'est le tour prévu ou rappelé d'un autre : il est seulement fermé comme couvert (annulé, motif
//    JSON, événement `couvert:<clé>`), il n'est ni raté ni relancé, et le passage compte pour celui qui
//    l'a fait par un second tour fait, lié au tour du grand ménage ;
//  - aucun tour ouvert (ou un raté d'un autre, déjà compté) : le second tour fait lié, seul.
// Le jour déclaré est gardé dans le motif du fait, comme au quotidien.
function marquerTourLie(db, { tour, cible, auteurId, cle, stamp, source, partiel }) {
  const jour = String(stamp).slice(0, 10);
  const cleLien = `${cle}:${cible}`;

  if (evenementParCle(db, cleLien)) return null;

  const etat = partiel ? ETAT.PARTIEL : ETAT.FAIT;
  const ouvert = tourOuvertPourDeclaration(db, cible, jour, auteurId);
  let tourLieId;

  if (ouvert && Number(ouvert.titulaire_id) === auteurId) {
    soldeTourOuvert(db, { tour: ouvert, performerId: auteurId, etat, tache: cible, stamp, lieA: tour.id });
    tourLieId = Number(ouvert.id);
  } else {
    tourLieId = Number(db.prepare(`
      INSERT INTO tr_tours
        (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, lie_a_tour_id, origine)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(`q:${cleLien}`, FOYER, cible, GENRE.QUOTIDIEN, jour, auteurId, auteurId, etat, tour.id, ORIGINE.DECLARATION)
      .lastInsertRowid);

    if (ouvert && (ouvert.etat === ETAT.PREVU || ouvert.etat === ETAT.RAPPELE)) {
      // E04 : ce tour portait peut-être un remplaçant trouvé par la recherche. Son remplacement et sa dette tombent et le
      // tour redevient celui de la personne qui l'avait demandé, comme s'il n'avait jamais été confié (s'il est rouvert
      // plus tard, il reprend sa place chez elle).
      annulerRemplacementDuTour(db, { tourId: Number(ouvert.id), stamp, raison: 'couvert', rendre: true });
      db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.ANNULE, ouvert.id);
      ajouterEvenement(db, {
        tourId: ouvert.id, action: 'annulé', acteurId: auteurId, le: stamp, source: sourceDe(source),
        motif: JSON.stringify({ couvert_par: tourLieId, grand_menage: Number(tour.id) }), cle: `couvert:${cleLien}`
      });
    }
  }

  ajouterEvenement(db, {
    tourId: tourLieId,
    action: partiel ? 'partiel' : 'fait',
    acteurId: auteurId,
    le: stamp,
    source: sourceDe(source),
    motif: JSON.stringify({ jour }),
    cle: cleLien
  });

  return tourLieId;
}

// Réouverture (annulation ou contestation) d'un tour du grand ménage. Les deux tours liés de
// l'aspirateur sont retirés ensemble ; annuler un remplacement annule sa dette.
export function rouvrirGrandMenage(db, { taskId, eventKey, memberName, role, stamp, source = 'private' }) {
  const tour = tourDeGrandMenage(db, taskId);

  if (!tour) throw new RefusService('tour_inconnu', 'Tour du grand ménage introuvable.');

  if (tour.etat !== ETAT.FAIT && tour.etat !== ETAT.PARTIEL && tour.etat !== ETAT.REMPLACE) {
    throw new Error('Modification concurrente de la tâche.');
  }

  const acteurId = identifiantMembre(db, memberName);
  const origine = evenementParCle(db, eventKey);

  ajouterEvenement(db, {
    tourId: tour.id, cycleId: tour.cycle_id, action: 'annulé', acteurId, le: stamp,
    source: sourceDe(source), motif: role, cle: `annule:${eventKey}`
  });

  db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = NULL WHERE id = ?').run(ETAT.PREVU, tour.id);

  // E04 : la dette d'un remplaçant trouvé par la recherche reste due tant que son remplacement est actif.
  if (origine?.action === 'remplacé' && !remplacementActifDuTour(db, tour.id)) annulerDetteDuTour(db, tour.id, stamp);

  for (const lie of db.prepare(
    'SELECT * FROM tr_tours WHERE lie_a_tour_id = ? AND etat IN (?, ?)'
  ).all(tour.id, ETAT.FAIT, ETAT.PARTIEL)) {
    ajouterEvenement(db, {
      tourId: lie.id, action: 'annulé', acteurId, le: stamp, source: sourceDe(source), motif: role,
      cle: `annule:${eventKey}:aspirateur`
    });

    // Le tour d'entretien du déclarant soldé par ce passage redevient prévu ; le tour second que ce
    // passage avait créé est annulé (et le tour d'un autre qu'il couvrait est rouvert plus bas).
    if (lie.origine === ORIGINE.MOTEUR) {
      db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = NULL, lie_a_tour_id = NULL WHERE id = ?').run(etatDeReouverture(db, lie), lie.id);

      if (!remplacementActifDuTour(db, lie.id)) annulerDetteDuTour(db, lie.id, stamp);

      annulerLesAvancesApresReouverture(db, tourParId(db, lie.id), stamp);
    } else {
      db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = NULL WHERE id = ?').run(ETAT.ANNULE, lie.id);
    }
  }

  // Le tour d'entretien d'un autre, couvert par ce passage, est rouvert.
  const couvert = evenementParCle(db, `couvert:${eventKey}:aspirateur`);

  if (couvert) {
    const ferme = tourParId(db, couvert.tour_id);

    if (ferme && ferme.etat === ETAT.ANNULE) {
      db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.PREVU, ferme.id);
      ajouterEvenement(db, {
        tourId: ferme.id, action: 'échangé', acteurId, le: stamp, source: sourceDe(source),
        motif: JSON.stringify({ rouvert: true, couvert: true }), cle: `rouvert:couvert:${eventKey}:aspirateur`
      });
      annulerLesAvancesApresReouverture(db, tourParId(db, ferme.id), stamp);
    }
  }

  return { tourId: Number(tour.id) };
}

// ============================================================
// QUOTIDIEN : FAIT, PARTIEL, ANNULÉ
// ============================================================

// Un tour moteur que cette déclaration solde : le jour même (volets, poubelles) ou, pour
// l'aspirateur et les textiles, un tour ouvert à 3 jours près. Ordre de préférence : le tour du
// déclarant lui-même (prévu, rappelé ou raté dans cette fenêtre : le raté devient fait, E01-REQ-03)
// avant celui d'un autre ; puis le jour exact ; un tour prévu ou rappelé avant un tour raté ; parmi
// les prévus, le plus ancien (le passage dû) ; parmi les ratés, le plus récent (le dernier
// manqué). Un vieux raté d'un autre ne prend donc jamais la place du tour en cours.
function tourOuvertPourDeclaration(db, tache, jour, performerId = null) {
  const proche = db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND origine = ? AND etat IN (?, ?, ?)
      AND (jour = ? OR (? IN ('aspirateur', 'textiles') AND jour <= date(?, '+3 days')))
    ORDER BY titulaire_id = ? DESC, jour = ? DESC, etat = ? ASC,
      CASE WHEN etat = ? THEN 0 ELSE julianday(jour) END ASC,
      CASE WHEN etat = ? THEN jour END DESC, id
    LIMIT 1
  `).get(FOYER, GENRE.QUOTIDIEN, tache, ORIGINE.MOTEUR, ETAT.PREVU, ETAT.RAPPELE, ETAT.RATE,
    jour, tache, jour, performerId ?? -1, jour, ETAT.RATE, ETAT.RATE, ETAT.RATE);

  return proche ?? null;
}

// Un rappel privé de l'aspirateur est-il vraiment parti (statut sent) pour ce tour, à son titulaire,
// depuis le jour du tour ? Sans table de livraison : non.
export function rappelPartiPour(db, tour) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ob_delivery'").get();

  if (!table) return false;

  return Boolean(db.prepare(`
    SELECT 1 FROM ob_delivery
    WHERE obligation = 'vacuum_regular' AND kind = 'turn_nudge' AND status = 'sent'
      AND member_id = ? AND delivery_day >= ?
    LIMIT 1
  `).get(tour.titulaire_id, tour.jour));
}

// Un tour d'entretien rouvert (passage annulé) reprend sa place : un tour d'avance posé depuis, plus
// tardif, prévu et jamais rappelé, est annulé pour qu'il n'y ait qu'un tour ouvert à la fois. Un tour
// déjà rappelé garde sa place. Journalisé, jamais supprimé.
function annulerLesAvancesApresReouverture(db, tourRouvert, stamp) {
  if (tourRouvert.origine !== ORIGINE.MOTEUR || tourRouvert.genre !== GENRE.QUOTIDIEN || tourRouvert.etat !== ETAT.PREVU) return;

  for (const autre of db.prepare(`
    SELECT * FROM tr_tours
    WHERE foyer_id = ? AND genre = ? AND tache = ? AND origine = ? AND etat = ? AND jour > ? AND id != ?
    ORDER BY id
  `).all(FOYER, GENRE.QUOTIDIEN, tourRouvert.tache, ORIGINE.MOTEUR, ETAT.PREVU, tourRouvert.jour, tourRouvert.id)) {
    if (rappelPartiPour(db, autre)) continue;

    const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé'").get(autre.id).n;

    db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.ANNULE, autre.id);
    ajouterEvenementMoteur(db, {
      tourId: autre.id, action: 'annulé', le: stamp, cle: `perime:${autre.cle}:${rang}`,
      motif: JSON.stringify({ perime: true, rouvert: tourRouvert.cle })
    });
  }
}

// État d'un tour du moteur qu'on rouvre (passage annulé) : raté s'il l'était avant d'être soldé (un raté
// devenu fait redevient raté, jamais prévu : sa période est passée), sinon prévu.
function etatDeReouverture(db, tour) {
  return evenementParCle(db, `rate:${tour.cle}`) ? ETAT.RATE : ETAT.PREVU;
}

// Solde un tour ouvert : fait ou partiel, auteur = celui qui l'a fait ; si ce n'est pas son titulaire,
// c'est un remplacement et une dette est créée (volets, aspirateur, textiles ; jamais poubelles ni
// lave-vaisselle, voir dettes.js).
function soldeTourOuvert(db, { tour, performerId, etat, tache, stamp, lieA = null }) {
  db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = ?, lie_a_tour_id = COALESCE(?, lie_a_tour_id) WHERE id = ?')
    .run(etat, performerId, lieA, tour.id);

  if (Number(tour.titulaire_id) === performerId) {
    retablirLaDetteDHabitude(db, { tour, stamp });

    return null;
  }

  // E11 : le titulaire d'origine d'un jour habituel fait finalement son tour, ou quelqu'un d'autre le fait : la dette
  // d'habitude tombe.
  const origine = detteDHabitudeDuTour(db, tour.id);

  if (origine) {
    annulerDetteDuTour(db, Number(tour.id), stamp);

    if (performerId === origine.de) return null;
  }

  // E04 T3 : un tour confié à un remplaçant (recherche acceptée) a déjà sa dette. Fait par un autre que lui, la dette
  // d'acceptation tombe (elle est annulée, jamais supprimée) ; si c'est celui qui avait demandé, il a fait son propre
  // tour et rien n'est dû. Sans remplacement de ce genre sur le tour, rien ne change.
  const confie = remplacementActifDuTour(db, tour.id);

  if (confie) {
    annulerDetteDuTour(db, Number(tour.id), stamp);

    if (performerId === confie.de) return null;
  }

  return creerDette(db, {
    tache, remplaceId: Number(tour.titulaire_id), remplacantId: performerId, tourOrigineId: tour.id, le: stamp
  });
}

// E11 : sur un tour réattribué, la dette du titulaire d'origine envers le titulaire du moment vient d'un jour habituel
// d'indisponibilité (les absences n'en créent jamais). Retourne { de, vers } (identifiants) ou null. Une dette
// annulée compte aussi : elle peut être à rétablir.
function detteDHabitudeDuTour(db, tourId) {
  const reattribution = reattributionsActivesDuTour(db, tourId).at(-1);

  if (!reattribution) return null;

  const motif = JSON.parse(reattribution.motif);
  const de = Number(motif.de);
  const vers = Number(motif.vers);
  const existe = db.prepare(`
    SELECT 1 FROM tr_dettes WHERE foyer_id = ? AND tour_origine_id = ? AND remplace_id = ? AND remplacant_id = ?
  `).get(FOYER, tourId, de, vers);

  return existe ? { de, vers } : null;
}

// Le tour d'un jour habituel avait été compté raté (dette annulée), son titulaire le déclare fait ensuite : la dette
// est rétablie (creerDette n'en crée pas une deuxième).
function retablirLaDetteDHabitude(db, { tour, stamp }) {
  const origine = detteDHabitudeDuTour(db, tour.id);

  if (!origine || origine.vers !== Number(tour.titulaire_id)) return;

  creerDette(db, {
    tache: tour.tache, remplaceId: origine.de, remplacantId: origine.vers, tourOrigineId: Number(tour.id), le: stamp
  });
}

// obligation : ancien nom (bins, dishwasher, vacuum_regular, shutters, laundry).
// Retourne { evenementId (identifiant tel que le lisent les vues), tourId, doublon, detteId }.
export function marquerFaitQuotidien(db, {
  obligation, jour, performer, declarant, holderBefore = null, source = 'private', cle, stamp,
  partiel = false, revendique = null,
  // Comptes justes : clé du premier passage déclaré par le même message (auteur de plus).
  coAuteurDe = null
}) {
  verifierAuteur(declarant ?? performer, revendique);

  const tache = CODE_QUOTIDIEN[obligation];

  if (!tache) throw new RefusService('obligation_inconnue', `Obligation inconnue : ${obligation}`);

  const deja = evenementParCle(db, cle);

  if (deja) {
    return { evenementId: Number(deja.id) + DECALAGE_OB, tourId: Number(deja.tour_id), doublon: true, detteId: null };
  }

  const performerId = identifiantMembre(db, performer);
  const declarantId = identifiantMembre(db, declarant ?? performer);
  const etat = partiel ? ETAT.PARTIEL : ETAT.FAIT;
  let tour = tourOuvertPourDeclaration(db, tache, jour, performerId);
  let detteId = null;

  // Un auteur de plus a participé au même passage : il ne solde que son propre tour, jamais celui
  // d'un autre (aucune dette née d'une déclaration à plusieurs).
  if (coAuteurDe && tour && Number(tour.titulaire_id) !== performerId) tour = null;

  if (tour) {
    // Remplacement au quotidien : quelqu'un d'autre fait un tour prévu pour un autre.
    detteId = soldeTourOuvert(db, { tour, performerId, etat, tache, stamp });
  } else {
    const titulaireId = holderBefore && !coAuteurDe ? identifiantMembre(db, holderBefore) : performerId;
    const resultat = db.prepare(`
      INSERT INTO tr_tours
        (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, origine)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
    `).run(`q:${cle}`, FOYER, tache, GENRE.QUOTIDIEN, jour, titulaireId, performerId, etat, ORIGINE.DECLARATION);

    tour = { id: Number(resultat.lastInsertRowid), titulaire_id: titulaireId };
  }

  const evenement = ajouterEvenement(db, {
    tourId: tour.id,
    action: partiel ? 'partiel' : 'fait',
    acteurId: performerId,
    temoinId: declarantId !== performerId ? declarantId : null,
    le: stamp,
    source: sourceDe(source),
    // Le jour déclaré est gardé : les vues le lisent (le passage compte à ce jour, pas au jour du
    // tour prévu qu'il solde), et le rythme de l'aspirateur repart de lui.
    motif: JSON.stringify({ jour }),
    cle
  });

  if (coAuteurDe) effacerLaDetteDuParticipant(db, { cleBase: coAuteurDe, participantId: performerId, stamp });

  return { evenementId: evenement.id + DECALAGE_OB, tourId: Number(tour.id), doublon: false, detteId };
}

// Le tour soldé par le premier auteur du message, s'il était à cet autre auteur : { tour, fait }.
function tourDuParticipant(db, cleBase, participantId) {
  const fait = evenementParCle(db, cleBase);

  if (!fait || Number(fait.acteur_id) === participantId || evenementParCle(db, `annule:${cleBase}`)) return null;

  const tour = tourParId(db, fait.tour_id);

  return tour && Number(tour.titulaire_id) === participantId ? { tour, fait } : null;
}

// Le titulaire du tour a lui aussi participé : personne ne l'a remplacé, la dette tombe. La dette
// d'un remplaçant trouvé par la recherche qui avait fait son tour est rétablie.
function effacerLaDetteDuParticipant(db, { cleBase, participantId, stamp }) {
  const trouve = tourDuParticipant(db, cleBase, participantId);

  if (!trouve) return;

  annulerDetteDuTour(db, Number(trouve.tour.id), stamp);

  const confie = remplacementActifDuTour(db, trouve.tour.id);

  if (confie && confie.vers === participantId && confie.de !== null) {
    retablirLaDetteDuRemplacement(db, { tour: trouve.tour, confie, stamp });
  }
}

// Le passage du titulaire, ajouté à celui d'un autre, est annulé : l'autre a de nouveau fait le
// tour seul, la dette annulée à ce moment-là est recréée.
function rendreLaDetteDuParticipant(db, { cle, participantId, stamp }) {
  const coAuteur = /^(done:.+):m\d+$/.exec(cle);

  if (!coAuteur) return;

  const trouve = tourDuParticipant(db, coAuteur[1], participantId);

  if (!trouve || Number(trouve.tour.auteur_id) !== Number(trouve.fait.acteur_id)) return;

  const annulee = db.prepare(`
    SELECT 1 FROM tr_dettes WHERE foyer_id = ? AND tour_origine_id = ? AND remplace_id = ? AND remplacant_id = ?
  `).get(FOYER, trouve.tour.id, participantId, trouve.fait.acteur_id);

  if (!annulee) return;

  creerDette(db, {
    tache: trouve.tour.tache, remplaceId: participantId, remplacantId: Number(trouve.fait.acteur_id),
    tourOrigineId: Number(trouve.tour.id), le: stamp
  });
}

// La dette d'un remplacement encore actif avait été annulée parce que le remplacé avait fait son tour lui-même : ce
// passage est annulé, le remplaçant doit de nouveau le tour, la dette est recréée (une seule fois, même remplacé et même
// remplaçant, seulement si une dette de ce remplacement a bien existé).
function retablirLaDetteDuRemplacement(db, { tour, confie, stamp }) {
  const ancienne = db.prepare(`
    SELECT 1 FROM tr_dettes WHERE foyer_id = ? AND tour_origine_id = ? AND remplace_id = ? AND remplacant_id = ?
  `).get(FOYER, tour.id, confie.de, confie.vers);

  if (!ancienne) return null;

  return creerDette(db, {
    tache: tour.tache, remplaceId: confie.de, remplacantId: confie.vers, tourOrigineId: Number(tour.id), le: stamp
  });
}

// Annule un fait du quotidien, désigné par l'identifiant que lisent les vues (id + DECALAGE_OB).
export function annulerFaitQuotidien(db, { evenementVue, memberName, role, stamp, source = 'private' }) {
  const fait = db.prepare('SELECT * FROM tr_evenements WHERE id = ?').get(Number(evenementVue) - DECALAGE_OB);

  if (!fait || !['fait', 'partiel'].includes(fait.action)) {
    throw new RefusService('evenement_inconnu', 'Déclaration introuvable.');
  }

  const tour = tourParId(db, fait.tour_id);
  const acteurId = identifiantMembre(db, memberName);

  ajouterEvenement(db, {
    tourId: tour.id, action: 'annulé', acteurId, le: stamp, source: sourceDe(source), motif: role,
    cle: `annule:${fait.cle}`
  });

  const etatApres = tour.origine === ORIGINE.MOTEUR ? etatDeReouverture(db, tour) : ETAT.ANNULE;

  db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = NULL WHERE id = ?').run(etatApres, tour.id);

  // E04 : le tour portait un remplaçant trouvé par la recherche. Son passage annulé ne touche pas à sa dette (le
  // remplacement reste actif) ; si c'est le remplacé qui avait fait le tour lui-même, la dette annulée à ce moment-là
  // est rétablie, le tour étant de nouveau à faire par le remplaçant.
  const confie = remplacementActifDuTour(db, tour.id);

  if (!confie || Number(fait.acteur_id) !== confie.vers) annulerDetteDuTour(db, tour.id, stamp);

  if (confie && confie.de !== null && etatApres === ETAT.PREVU) retablirLaDetteDuRemplacement(db, { tour, confie, stamp });

  annulerLesAvancesApresReouverture(db, tourParId(db, tour.id), stamp);
  rendreLaDetteDuParticipant(db, { cle: fait.cle, participantId: Number(fait.acteur_id), stamp });

  return { tourId: Number(tour.id), cle: fait.cle };
}

// ============================================================
// ÉCHANGES
// ============================================================

function motifEchange(accordId, deId, versId, extra = {}) {
  return JSON.stringify({ accord: accordId, de: deId, vers: versId, ...extra });
}

// Échange accepté de tâches du grand ménage (items : [{ taskId, from, to }]). Le cycle en cours
// et le cycle figé suivant sont permutés (seule exception au gel). Retourne les tours touchés.
export function echangerGrandMenage(db, { accordId, items, taille = null, stamp, acteur, source = 'private' }) {
  const acteurId = identifiantMembre(db, acteur);
  const touches = [];

  const permuter = (tour, deId, versId) => {
    if (!OUVERTS.includes(tour.etat) || Number(tour.titulaire_id) !== deId) {
      throw new Error('Modification concurrente de la tâche.');
    }

    // E04 : un remplacement actif de ce tour tombe avec sa dette, le titulaire change par l'échange.
    annulerRemplacementDuTour(db, { tourId: Number(tour.id), stamp, raison: 'echange' });
    db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(versId, tour.id);
    ajouterEvenement(db, {
      tourId: tour.id, cycleId: tour.cycle_id, action: 'échangé', acteurId, le: stamp,
      source: sourceDe(source), motif: motifEchange(accordId, deId, versId),
      cle: `echange:${accordId}:${tour.id}`
    });
    touches.push(Number(tour.id));
  };

  let courant = null;

  for (const item of items) {
    const tour = tourDeGrandMenage(db, item.taskId);

    if (!tour) throw new RefusService('tour_inconnu', 'Tour du grand ménage introuvable.');

    courant ??= tour;
    permuter(tour, identifiantMembre(db, item.from), identifiantMembre(db, item.to));
  }

  // Cycle figé suivant : chacun des deux a une tâche de la même taille, permutées.
  const suivant = db.prepare(`
    SELECT c.* FROM tr_cycles c
    WHERE c.foyer_id = ? AND c.dimanche > (SELECT dimanche FROM tr_cycles WHERE id = ?)
      AND EXISTS (SELECT 1 FROM tr_tours t WHERE t.cycle_id = c.id)
    ORDER BY c.dimanche LIMIT 1
  `).get(FOYER, courant.cycle_id);

  const permutes = [];

  if (suivant && taille) {
    const [premier] = items;
    const a = identifiantMembre(db, premier.from);
    const b = identifiantMembre(db, premier.to);
    const codes = tachesDeTaille(db, taille === 'heavy' ? 'grosse' : 'petite', String(stamp).slice(0, 10));
    const tours = db.prepare(`
      SELECT * FROM tr_tours WHERE cycle_id = ? AND genre = ? AND tache IN (${codes.map(() => '?').join(',')})
    `).all(suivant.id, GENRE.GRAND_MENAGE, ...codes);
    const deA = tours.filter((t) => Number(t.titulaire_id) === a && OUVERTS.includes(t.etat));
    const deB = tours.filter((t) => Number(t.titulaire_id) === b && OUVERTS.includes(t.etat));

    if (deA.length === 1 && deB.length === 1) {
      permuter(deA[0], a, b);
      permuter(deB[0], b, a);
      permutes.push(suivant.dimanche);
    }
  }

  return { tours: touches, cyclesSuivantsPermutes: permutes };
}

// Annule un échange : les deux (ou quatre) tours reviennent à leur titulaire d'avant.
export function revertirEchange(db, { accordId, stamp, acteur, source = 'private' }) {
  const acteurId = identifiantMembre(db, acteur);
  const echanges = db.prepare(`
    SELECT e.* FROM tr_evenements e
    WHERE e.foyer_id = ? AND e.action = 'échangé' AND e.cle LIKE ?
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
    ORDER BY e.id DESC
  `).all(FOYER, `echange:${accordId}:%`);
  let rendus = 0;

  for (const echange of echanges) {
    const tour = tourParId(db, echange.tour_id);
    const motif = JSON.parse(echange.motif);

    if (!OUVERTS.includes(tour.etat) || Number(tour.titulaire_id) !== Number(motif.vers)) {
      throw new Error('Modification concurrente de la tâche.');
    }

    db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(Number(motif.de), tour.id);
    ajouterEvenement(db, {
      tourId: tour.id, cycleId: tour.cycle_id, action: 'annulé', acteurId, le: stamp,
      source: sourceDe(source), motif: 'revert', cle: `annule:${echange.cle}`
    });
    rendus += 1;
  }

  return { rendus };
}

// Échange de jour de volets (accord) : le tour du jour passe à `vers`. Crée le tour du jour s'il
// n'existe pas encore (les tours de volets se posent huit jours à l'avance).
export function echangerVolets(db, { accordId, jour, prevuId = null, versNom, stamp, acteur, source = 'private' }) {
  const versId = identifiantMembre(db, versNom);
  const acteurId = identifiantMembre(db, acteur);
  let tour = db.prepare(`
    SELECT * FROM tr_tours WHERE foyer_id = ? AND tache = 'volets' AND jour = ? AND origine != ? AND etat IN (?, ?)
    ORDER BY id LIMIT 1
  `).get(FOYER, jour, ORIGINE.DECLARATION, ETAT.PREVU, ETAT.RAPPELE);

  if (!tour) {
    const resultat = db.prepare(`
      INSERT INTO tr_tours (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
      VALUES (?, ?, 'volets', ?, NULL, ?, ?, ?, ?)
    `).run(`v:${jour}`, FOYER, GENRE.QUOTIDIEN, jour, prevuId ?? versId, ETAT.PREVU, ORIGINE.MOTEUR);

    tour = tourParId(db, Number(resultat.lastInsertRowid));
  }

  const deId = Number(tour.titulaire_id);
  const cleEchange = `echange:${accordId}:${jour}`;

  // E04 : un tour réattribué pour une absence perd cette réattribution (un seul remplacement actif par jour) ;
  // si l'échange est révoqué plus tard, la réattribution revient (revoquerEchangeVolets).
  const sousAbsence = evenementParCle(db, cleEchange)
    ? null
    : retirerReattributionsAbsence(db, { tourId: Number(tour.id), stamp });

  // E04 : un tour confié à un remplaçant par la recherche et échangé ensuite n'est plus confié : le remplacement et sa
  // dette tombent (le titulaire change par l'échange lui-même).
  annulerRemplacementDuTour(db, { tourId: Number(tour.id), stamp, raison: 'echange' });

  db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(versId, tour.id);

  const evenement = ajouterEvenement(db, {
    tourId: tour.id, action: 'échangé', acteurId, le: stamp, source: sourceDe(source),
    motif: motifEchange(accordId, deId, versId, {
      prevu: prevuId, ...(sousAbsence ? { sous_absence: sousAbsence } : {})
    }),
    cle: cleEchange
  });

  return { tourId: Number(tour.id), evenementId: evenement.id, doublon: evenement.doublon };
}

export function revoquerEchangeVolets(db, { accordId, jour, stamp, acteur, source = 'private' }) {
  const echange = evenementParCle(db, `echange:${accordId}:${jour}`);

  if (!echange) throw new RefusService('echange_inconnu', 'Échange introuvable.');

  const acteurId = identifiantMembre(db, acteur);
  const tour = tourParId(db, echange.tour_id);
  const motif = JSON.parse(echange.motif);

  const revoque = ajouterEvenement(db, {
    tourId: tour.id, action: 'annulé', acteurId, le: stamp, source: sourceDe(source), motif: 'revert',
    cle: `annule:${echange.cle}`
  });

  if (!revoque.doublon && OUVERTS.includes(tour.etat)) {
    db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(Number(motif.de), tour.id);

    if (motif.sous_absence) {
      reattribuerPourAbsence(db, {
        tourId: Number(tour.id), versId: Number(motif.de), absenceId: Number(motif.sous_absence.absence),
        stamp, force: true
      });
    }
  }

  return { tourId: Number(tour.id), doublon: revoque.doublon };
}

// ============================================================
// ABSENCES (E04 T1)
// ============================================================

const RAPPEL_PARTI = Object.freeze(['sent', 'ambiguous', 'reserved']);

// Le rappel de ce tour est-il déjà parti à son titulaire ? Volets : la veille du jour (clé de la veille).
// Textiles : le jour du tour. Aspirateur d'entretien : voir rappelPartiPour. Les autres tâches n'ont pas de
// rappel de tour. Sans table de livraison : non. Un envoi ambigu ou réservé compte comme parti (jamais renvoyé).
export function rappelPartiPourTour(db, tour) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ob_delivery'").get();

  if (!table) return false;

  if (tour.genre === GENRE.GRAND_MENAGE) return rappelGrandMenageParti(db, tour);

  if (tour.tache === 'aspirateur') return rappelPartiPour(db, tour);

  const cle = tour.tache === 'volets'
    ? `ob:shutters:eve:${tour.jour}:m${tour.titulaire_id}`
    : (tour.tache === 'textiles' ? `ob:laundry:nudge:${tour.jour}:m${tour.titulaire_id}` : null);

  if (cle === null) return false;

  return Boolean(db.prepare(`
    SELECT 1 FROM ob_delivery WHERE delivery_key = ? AND status IN (${RAPPEL_PARTI.map(() => '?').join(', ')})
  `).get(cle, ...RAPPEL_PARTI));
}

// Grand ménage (E04 T4) : le message de répartition ou un rappel qui nomme ce tour est-il déjà parti à son titulaire
// actuel ? Lu dans nm_delivery (task_ids : « cleaning:<dimanche>:<tâche> »). Un envoi ambigu ou réservé compte
// comme parti. Sans table, ou sans cycle : non.
function rappelGrandMenageParti(db, tour) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nm_delivery'").get();

  if (!table) return false;

  const cycle = db.prepare('SELECT dimanche FROM tr_cycles WHERE id = ?').get(tour.cycle_id);

  if (!cycle) return false;

  return Boolean(db.prepare(`
    SELECT 1 FROM nm_delivery
    WHERE member_id = ? AND kind IN ('cleaning_assignment', 'cleaning_reminder')
      AND status IN (${RAPPEL_PARTI.map(() => '?').join(', ')}) AND task_ids LIKE ?
  `).get(tour.titulaire_id, ...RAPPEL_PARTI, `%"cleaning:${cycle.dimanche}:${tour.tache}"%`));
}

// Réattributions d'absence encore actives sur un tour : événements « échangé » de clé absence:... non révoqués.
export function reattributionsActivesDuTour(db, tourId) {
  return db.prepare(`
    SELECT e.* FROM tr_evenements e
    WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle LIKE 'absence:%'
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
    ORDER BY e.id
  `).all(tourId);
}

// Remplacements actifs d'un autre genre (échange accepté, rattrapage de dette) sur un tour de volets.
function remplacementsActifsAutres(db, tourId) {
  return db.prepare(`
    SELECT e.id FROM tr_evenements e
    WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle NOT LIKE 'absence:%'
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
  `).all(tourId).length;
}

// Révoque les réattributions d'absence actives (journal « annule: », jamais supprimé). Ne touche pas au
// titulaire (l'appelant le fixe). Retourne la première révoquée { absence, de, cle }, ou null.
function retirerReattributionsAbsence(db, { tourId, stamp }) {
  let premiere = null;

  for (const evenement of reattributionsActivesDuTour(db, tourId)) {
    const motif = JSON.parse(evenement.motif);

    ajouterEvenement(db, {
      tourId, action: 'annulé', le: stamp, source: 'moteur', motif: 'revert', cle: `annule:${evenement.cle}`
    });

    premiere ??= { absence: Number(motif.absence), de: Number(motif.de), cle: evenement.cle };
  }

  // E11 : la dette d'un jour habituel tombe avec la réattribution (recréée par la remise en ordre si elle tient encore).
  if (premiere) annulerDetteDuTour(db, Number(tourId), stamp);

  return premiere;
}

// Le tour ouvert passe à `versId` parce que son titulaire est absent ce jour-là. Événement « échangé » de clé
// absence:<absence>:<tour>:<rang> (le rang rend chaque réattribution unique). Un tour de volets qui porte déjà
// un autre remplacement actif (échange accepté, rattrapage) n'est pas touché (retourne la raison). Rejouer ne
// fait rien : le titulaire est déjà le bon. Retourne { fait, raison }.
export function reattribuerPourAbsence(db, { tourId, versId, absenceId, stamp, force = false }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return { fait: false, raison: 'tour_ferme' };

  if (Number(tour.titulaire_id) === versId && !force) return { fait: false, raison: 'deja_au_bon_titulaire' };

  if (tour.tache === 'volets' && remplacementsActifsAutres(db, tour.id) > 0) {
    return { fait: false, raison: 'remplacement_en_cours' };
  }

  const deId = Number(tour.titulaire_id);
  const retire = retirerReattributionsAbsence(db, { tourId: Number(tour.id), stamp });
  const rang = db.prepare("SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND cle LIKE 'absence:%'")
    .get(tour.id).n;

  db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(versId, tour.id);
  ajouterEvenement(db, {
    tourId: tour.id, cycleId: tour.cycle_id, action: 'échangé', acteurId: null, le: stamp, source: 'moteur',
    motif: JSON.stringify({ absence: absenceId, de: retire ? retire.de : deId, vers: versId }),
    cle: `absence:${absenceId}:${tour.cle}:${rang}`
  });

  return { fait: true, raison: null };
}

// L'absence qui avait réattribué ce tour ne tient plus (annulée, raccourcie) : le tour revient à son titulaire
// d'avant. Journal « annule: ». Retourne true si le tour a changé de titulaire. Un tour dont
// le rappel est déjà parti à la personne qui l'a repris lui reste, même si l'absence est annulée ou raccourcie ;
// rien n'est écrit dans ce cas (la réattribution reste active, le tour garde son titulaire).
export function rendreApresAbsence(db, { tourId, stamp }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return false;

  if (rappelPartiPourTour(db, tour)) return false;

  let rendu = false;

  for (const evenement of reattributionsActivesDuTour(db, tourId)) {
    const motif = JSON.parse(evenement.motif);
    const revoque = ajouterEvenement(db, {
      tourId, action: 'annulé', le: stamp, source: 'moteur', motif: 'revert', cle: `annule:${evenement.cle}`
    });

    if (!revoque.doublon) annulerDetteDuTour(db, Number(tourId), stamp);

    if (!revoque.doublon && Number(tour.titulaire_id) === Number(motif.vers)) {
      db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(Number(motif.de), tourId);
      rendu = true;
    }
  }

  return rendu;
}

// ============================================================
// REMPLAÇANT CHERCHÉ (E04 T3)
// ============================================================

// Le remplacement actif d'un tour : événement « échangé » de clé rp:... non révoqué. Retourne { demande, de, vers }
// (identifiants) ou null. Un tour passé à une autre date porte aussi jourAvant, son jour d'origine.
export function remplacementActifDuTour(db, tourId) {
  const evenement = db.prepare(`
    SELECT e.* FROM tr_evenements e
    WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle LIKE 'rp:%' AND e.cle NOT LIKE 'rp:retour:%'
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
    ORDER BY e.id DESC LIMIT 1
  `).get(tourId);

  if (!evenement) return null;

  try {
    const motif = JSON.parse(evenement.motif);

    // de : null pour un tour créé par un volontaire (répartition du grand ménage), rien à rendre.
    return {
      demande: Number(motif.remplacement), de: motif.de === null ? null : Number(motif.de), vers: Number(motif.vers),
      // jourAvant : où le tour retourne ; repere : le jour d'où part sa période (différent pour un tour déjà rendu).
      ...(motif.jour_avant ? { jourAvant: motif.jour_rendu ?? motif.jour_avant, repere: motif.jour_avant } : {})
    };
  } catch {
    return null;
  }
}

// Le jour d'origine d'un tour rendu à la personne après ce jour (événement « rp:retour: »), ou null.
function repereDuTourRendu(db, tourId) {
  const evenement = db.prepare(`
    SELECT motif FROM tr_evenements WHERE tour_id = ? AND action = 'échangé' AND cle LIKE 'rp:retour:%'
    ORDER BY id DESC LIMIT 1
  `).get(tourId);

  return evenement ? JSON.parse(evenement.motif).jour_avant : null;
}

// Ce tour ne peut pas recevoir un remplaçant : il a déjà été confié (remplaçant déjà trouvé) ou, en volets, il porte
// déjà un échange ou un rattrapage de dette (les anciens lecteurs des volets ne savent lire qu'un seul changement
// de titulaire par jour). Une réattribution d'absence ne bloque pas : elle est révoquée à l'acceptation.
export function tourDejaConfie(db, tour) {
  // Grand ménage (E04 T4) : un échange accepté, un rattrapage ou un remplaçant déjà trouvé comptent tous.
  if (tour.tache === 'volets' || tour.genre === GENRE.GRAND_MENAGE) return remplacementsActifsAutres(db, Number(tour.id)) > 0;

  return remplacementActifDuTour(db, Number(tour.id)) !== null;
}

// Le tour ouvert passe à `versId` parce qu'un remplaçant a accepté. Événement « échangé » de clé rp:<demande>:<tour>
// (rejouer ne fait rien). Les réattributions d'absence actives du tour sont révoquées d'abord (journal « annule: »,
// jamais supprimé) : un seul changement de titulaire reste actif. Retourne { fait, raison, de }.
export function reattribuerPourRemplacement(db, { demandeId, tourId, versId, stamp, jour = null }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return { fait: false, raison: 'tour_ferme', de: null };

  const cle = `rp:${demandeId}:${tour.cle}`;
  const deId = Number(tour.titulaire_id);

  if (evenementParCle(db, cle)) return { fait: false, raison: 'deja_fait', de: deId };

  if (deId === versId) return { fait: false, raison: 'deja_au_bon_titulaire', de: deId };

  if (tourDejaConfie(db, tour)) return { fait: false, raison: 'deja_confie', de: deId };

  retirerReattributionsAbsence(db, { tourId: Number(tour.id), stamp });
  // « À une autre date » (UJ-4 étape 5) : le tour change aussi de jour, le jour d'origine est gardé dans l'événement.
  const deplace = jour !== null && jour !== tour.jour;
  // Un tour déjà rendu garde son jour d'origine dans le nouvel événement, sinon sa période serait perdue.
  const repere = repereDuTourRendu(db, tour.id);
  const trace = repere === null
    ? (deplace ? { jour_avant: tour.jour, jour } : {})
    : { jour_avant: repere, jour_rendu: tour.jour, ...(deplace ? { jour } : {}) };

  db.prepare('UPDATE tr_tours SET titulaire_id = ?, jour = ? WHERE id = ?').run(versId, deplace ? jour : tour.jour, tour.id);
  ajouterEvenement(db, {
    tourId: tour.id, cycleId: tour.cycle_id, action: 'échangé', acteurId: null, le: stamp, source: 'moteur',
    motif: JSON.stringify({ remplacement: demandeId, de: deId, vers: versId, ...trace }),
    cle
  });

  return { fait: true, raison: null, de: deId };
}

// Répartition du grand ménage (E04 T4) : une tâche qui n'avait personne reçoit un tour au nom du volontaire, jamais
// d'office. Tour gm:<dimanche>:<tâche> (clé unique : rejouer ne fait rien), jour = l'échéance du cycle, origine moteur,
// et un événement « échangé » de clé rp:<demande>:<tour> (de : null) qui garde la trace. Aucune dette. Retourne
// { fait, raison, tourId }.
export function creerTourDeVolontaire(db, { demandeId, cycleId, tache, versId, stamp }) {
  const cycle = db.prepare('SELECT * FROM tr_cycles WHERE id = ?').get(cycleId);

  if (!cycle) return { fait: false, raison: 'cycle_inconnu', tourId: null };

  const cle = `gm:${cycle.dimanche}:${tache}`;
  const existant = db.prepare('SELECT id FROM tr_tours WHERE cle = ?').get(cle);

  if (existant) return { fait: false, raison: 'deja_un_tour', tourId: Number(existant.id) };

  const resultat = db.prepare(`
    INSERT INTO tr_tours (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, etat, origine)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(cle, FOYER, tache, GENRE.GRAND_MENAGE, cycle.id, cycle.echeance, versId, ETAT.PREVU, ORIGINE.MOTEUR);
  const tourId = Number(resultat.lastInsertRowid);

  ajouterEvenement(db, {
    tourId, cycleId: cycle.id, action: 'échangé', acteurId: null, le: stamp, source: 'moteur',
    motif: JSON.stringify({ remplacement: demandeId, de: null, vers: versId }), cle: `rp:${demandeId}:${cle}`
  });

  return { fait: true, raison: null, tourId };
}

// Annule le remplacement actif d'un tour et la dette qui lui était liée : l'unique chemin que prend tout ce qui annule un
// tour confié à un remplaçant ou en change le titulaire (tour couvert par le grand ménage, tour d'avance périmé ou rouvert,
// échange accepté, remplaçant devenu absent, retour arrière). Journal « annule: » sur l'événement du remplacement (rien
// n'est supprimé), dette annulée si elle n'est pas déjà soldée. rendre : le tour ouvert revient aussi à celui qui avait
// demandé, s'il est encore chez le remplaçant. raison : un mot-clé gardé dans le journal (couvert, perime, rouvert,
// echange, remplacant_absent, revert). Rejouer ne change rien. Retourne { annule, rendu, demande, de, vers }.
export function annulerRemplacementDuTour(db, { tourId, stamp, raison, rendre = false }) {
  const tour = tourParId(db, tourId);
  const actif = tour ? remplacementActifDuTour(db, tourId) : null;

  if (!actif) return { annule: false, rendu: false, demande: null, de: null, vers: null };

  ajouterEvenement(db, {
    tourId, action: 'annulé', le: stamp, source: 'moteur', motif: raison, cle: `annule:rp:${actif.demande}:${tour.cle}`
  });
  annulerDetteDuTour(db, Number(tourId), stamp);

  let rendu = false;

  // Un tour créé par un volontaire (de : null) n'a personne à qui revenir : il reste à son titulaire.
  if (rendre && actif.de !== null && [ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat) && Number(tour.titulaire_id) === actif.vers) {
    // Le remplaçant n'est plus là et le jour d'avant est passé : le tour revient aujourd'hui (premier jour parlant), et
    // sa période part toujours du jour d'origine (événement « rp:retour: », relu comme jourAvant par donnees.js).
    const aujourdhui = String(stamp).slice(0, 10);
    const passe = raison === 'remplacant_absent' && actif.jourAvant !== undefined && actif.jourAvant < aujourdhui;
    const jour = passe
      ? prochainJourParlant(lireSilence(db, aujourdhui), aujourdhui)
      : (actif.jourAvant ?? tour.jour);

    db.prepare('UPDATE tr_tours SET titulaire_id = ?, jour = ? WHERE id = ?').run(actif.de, jour, tourId);

    if (passe) {
      ajouterEvenement(db, {
        tourId, cycleId: tour.cycle_id, action: 'échangé', le: stamp, source: 'moteur',
        motif: JSON.stringify({ retour: actif.demande, jour_avant: actif.repere, jour }),
        cle: `rp:retour:${actif.demande}:${tour.cle}`
      });
    }

    rendu = true;
  }

  return { annule: true, rendu, demande: actif.demande, de: actif.de, vers: actif.vers };
}

// Retour arrière d'un remplaçant trouvé : le tour non rappelé revient à celui qui avait demandé (journal « annule: »
// sur l'événement du remplacement, rien n'est supprimé) et la dette créée avec lui est annulée. Un tour fermé, rappelé
// ou sans remplacement actif n'est pas touché. Retourne vrai si le tour a changé de titulaire.
export function rendreApresRemplacement(db, { tourId, stamp }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return false;

  const actif = remplacementActifDuTour(db, tourId);

  // Un tour créé par un volontaire (de : null) n'a personne à qui revenir : il reste, rien n'est écrit.
  if (!actif || actif.de === null || rappelPartiPourTour(db, tour)) return false;

  return annulerRemplacementDuTour(db, { tourId, stamp, raison: 'revert', rendre: true }).rendu;
}

// ============================================================
// CONTESTATION ET SIGNALEMENT (E01-REQ-29)
// ============================================================

// action : 'contesté' ou 'signalé'. Avec ou sans tour : l'événement porte toujours le cycle en cours.
export function consigner(db, {
  action, acteur, jour, taskId = null, tourId = null, motif = null, cle, stamp, source = 'private',
  revendique = null
}) {
  if (!['contesté', 'signalé'].includes(action)) {
    throw new RefusService('action_inconnue', `Action inconnue : ${action}`);
  }

  verifierAuteur(acteur, revendique);

  const acteurId = identifiantMembre(db, acteur);
  const tour = tourId ? tourParId(db, tourId) : (taskId ? tourDeGrandMenage(db, taskId) : null);
  const cycle = cycleDuJour(db, jour);
  const evenement = ajouterEvenement(db, {
    tourId: tour ? Number(tour.id) : null,
    cycleId: cycle ? Number(cycle.id) : (tour?.cycle_id ?? null),
    action, acteurId, le: stamp, source: sourceDe(source), motif, cle
  });

  return { evenementId: evenement.id, doublon: evenement.doublon, cycleId: cycle ? Number(cycle.id) : null };
}

// ============================================================
// RATÉS
// ============================================================

// « Après le délai, le raté devient fait » : une déclaration sur un tour raté le passe à fait par
// marquerFait... (OUVERTS contient raté). Ce marquage-ci pose le raté, une seule fois.
export function marquerRate(db, { tourId, stamp }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return false;

  db.prepare('UPDATE tr_tours SET etat = ? WHERE id = ?').run(ETAT.RATE, tourId);
  ajouterEvenement(db, {
    tourId, cycleId: tour.cycle_id, action: 'raté', le: stamp, source: 'moteur', cle: `rate:${tour.cle}`
  });

  // E04 T3 : le remplaçant n'a pas fait le tour qu'il avait accepté, la dette qui lui avait été créée tombe
  // (annulée, jamais supprimée). Sans remplacement de ce genre sur le tour, rien ne change. De même pour la dette d'un
  // jour habituel (E11) ; un tour seulement réattribué pour une absence n'a aucune dette.
  if (remplacementActifDuTour(db, tourId) || reattributionsActivesDuTour(db, tourId).length) {
    annulerDetteDuTour(db, Number(tourId), stamp);
  }

  return true;
}

// ============================================================
// RATTRAPAGE D'UNE DETTE SUR UN TOUR OUVERT
// ============================================================

// Le tour ouvert passe au membre à qui on le doit (dette du remplacé). Événement échangé, motif
// avec la dette ; le tour reste ouvert. Retourne false si le tour n'est plus ouvert ou déjà donné.
export function rattraperDette(db, { detteId, tourId, versId, stamp }) {
  const tour = tourParId(db, tourId);

  if (!tour || ![ETAT.PREVU, ETAT.RAPPELE].includes(tour.etat)) return false;

  const cle = `dette:${detteId}`;

  if (evenementParCle(db, cle)) return false;

  const deId = Number(tour.titulaire_id);

  db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(versId, tour.id);
  ajouterEvenement(db, {
    tourId: tour.id, cycleId: tour.cycle_id, action: 'échangé', acteurId: null, le: stamp, source: 'moteur',
    motif: JSON.stringify({ dette: detteId, de: deId, vers: versId }), cle
  });

  return true;
}

