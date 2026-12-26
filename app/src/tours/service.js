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
  const lie = tour.tache === 'vacuum_deep'
    ? marquerAspirateurLie(db, { tour, auteurId, cle, stamp, source, partiel })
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
function marquerAspirateurLie(db, { tour, auteurId, cle, stamp, source, partiel }) {
  const jour = String(stamp).slice(0, 10);
  const cleLien = `${cle}:aspirateur`;

  if (evenementParCle(db, cleLien)) return null;

  const etat = partiel ? ETAT.PARTIEL : ETAT.FAIT;
  const ouvert = tourOuvertPourDeclaration(db, 'aspirateur', jour, auteurId);
  let tourLieId;

  if (ouvert && Number(ouvert.titulaire_id) === auteurId) {
    soldeTourOuvert(db, { tour: ouvert, performerId: auteurId, etat, tache: 'aspirateur', stamp, lieA: tour.id });
    tourLieId = Number(ouvert.id);
  } else {
    tourLieId = Number(db.prepare(`
      INSERT INTO tr_tours
        (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, lie_a_tour_id, origine)
      VALUES (?, ?, 'aspirateur', ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(`q:${cleLien}`, FOYER, GENRE.QUOTIDIEN, jour, auteurId, auteurId, etat, tour.id, ORIGINE.DECLARATION)
      .lastInsertRowid);

    if (ouvert && (ouvert.etat === ETAT.PREVU || ouvert.etat === ETAT.RAPPELE)) {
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

  if (origine?.action === 'remplacé') annulerDetteDuTour(db, tour.id, stamp);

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
      annulerDetteDuTour(db, lie.id, stamp);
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

  if (Number(tour.titulaire_id) === performerId) return null;

  return creerDette(db, {
    tache, remplaceId: Number(tour.titulaire_id), remplacantId: performerId, tourOrigineId: tour.id, le: stamp
  });
}

// obligation : ancien nom (bins, dishwasher, vacuum_regular, shutters, laundry).
// Retourne { evenementId (identifiant tel que le lisent les vues), tourId, doublon, detteId }.
export function marquerFaitQuotidien(db, {
  obligation, jour, performer, declarant, holderBefore = null, source = 'private', cle, stamp,
  partiel = false, revendique = null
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

  if (tour) {
    // Remplacement au quotidien : quelqu'un d'autre fait un tour prévu pour un autre.
    detteId = soldeTourOuvert(db, { tour, performerId, etat, tache, stamp });
  } else {
    const titulaireId = holderBefore ? identifiantMembre(db, holderBefore) : performerId;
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

  return { evenementId: evenement.id + DECALAGE_OB, tourId: Number(tour.id), doublon: false, detteId };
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

  db.prepare('UPDATE tr_tours SET etat = ?, auteur_id = NULL WHERE id = ?')
    .run(tour.origine === ORIGINE.MOTEUR ? etatDeReouverture(db, tour) : ETAT.ANNULE, tour.id);

  annulerDetteDuTour(db, tour.id, stamp);
  annulerLesAvancesApresReouverture(db, tourParId(db, tour.id), stamp);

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
    const grosses = ['bathroom', 'kitchen', 'common'];
    const codes = taille === 'heavy' ? grosses : ['toilets', 'vacuum_deep', 'mop'];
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

  db.prepare('UPDATE tr_tours SET titulaire_id = ? WHERE id = ?').run(versId, tour.id);

  const evenement = ajouterEvenement(db, {
    tourId: tour.id, action: 'échangé', acteurId, le: stamp, source: sourceDe(source),
    motif: motifEchange(accordId, deId, versId, { prevu: prevuId }), cle: `echange:${accordId}:${jour}`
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
  }

  return { tourId: Number(tour.id), doublon: revoque.doublon };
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

