// E06 story 6.5 : arrivées et départs (fonction arrivees_departs, éteinte par défaut).
//
// L'agent compare les participants du groupe aux membres du foyer, à chaque reconnexion, à chaque changement du
// groupe et toutes les dix minutes, puis pose une question privée à l'administratrice. Rien ne change sans son oui
// (ou sans sa commande, app/tools/foyerAdmin.js). Une arrivée demande en plus un bouton « Ajouter <prénom> ? ».
//
// Arrivée : la personne prend les tours du quotidien tout de suite, le grand ménage au prochain cycle pas encore
// réparti ; son compte est porté à celui des présents par une absence « arrivée » close la veille (bonusDeRetour).
// Départ : ses tours ouverts sont redistribués avec une explication à chacun, ses dettes annulées, puis ses données
// effacées ou gardées selon le choix du foyer. La ligne members reste, l'historique s'y rattache. Aucun tour ni
// événement n'est supprimé : un tour sans personne passe à « annulé », chaque changement est noté dans
// fo_mouvements.effets_json et hk_audit_log.
//
// Les rotations du quotidien dépendent du nombre de membres : une ancre datée (table fo_ancres) garde au jour du
// changement la personne qui aurait eu le tour. tours/instantane.js doit les ajouter aux règles
// (foyer.js, lectureAvecAncres) avant que la fonction soit allumée.
//
// Les écritures demandent la source unique des règles (le planificateur lit alors l'ordre et les ancres en base), les
// tours du nouveau moteur et, pour une arrivée, les absences.

import { createHash } from 'node:crypto';

import { TEXTE_DEMANDE, accordAllume, boutonsAccord } from './accord.js';
import { absencesActives, absencesPourCalcul } from './absencesFonction.js';
import { completeErasureOn, effacerMembre, viderJournalEcriture } from './dataErasure.js';
import { longDay } from './doneAnnounce.js';
import { avecAncres, idAdministratrice, ligneFoyer, lireAncres, nomAdministratrice } from './foyer.js';
import { fonctionOuverte, mettreMessage, abandonnerMessage, tableExiste } from './foyerMessages.js';
import { introText } from './memberIntro.js';
import { remettreLesToursEnOrdre } from './tours/absences.js';
import {
  estSemaineGrandMenage, prochainSamedi, prochainTitulaire, titulaireRotationJour, titulaireRotationSamedi, comptes
} from './tours/comptes.js';
import { lireMembres, lireTours } from './tours/donnees.js';
import { ETAT, GENRE, ORIGINE } from './tours/etats.js';
import { tachesDuCycle } from './tours/grandMenage.js';
import { horodatageParis } from './tours/importBascule.js';
import { dernierInstantane } from './tours/instantane.js';
import { ajouterJours, cyclesJusqua, jourParis } from './tours/jours.js';
import { FOYER, etatBascule } from './tours/lecture.js';
import { presentsDuCycle } from './tours/presences.js';
import { annulerRemplacementDuTour, rappelPartiPourTour } from './tours/service.js';
import { valeurAu } from './tours/valeurs.js';

export const FONCTION_MOUVEMENTS = 'arrivees_departs';
export const MEMBRES_MAX = 6;

const PRENOM = /^\p{L}[\p{L}'’ -]{0,29}$/u;
const NUMERO = /^\d+@s\.whatsapp\.net$/;
const OUVERTS = [ETAT.PREVU, ETAT.RAPPELE];
const HORIZON_JOURS = 90;

const ETIQUETTES = Object.freeze({
  bathroom: 'la salle de bain', kitchen: 'la cuisine', common: 'les parties communes', toilets: 'les toilettes',
  vacuum_deep: 'l\'aspirateur', mop: 'la serpillière', volets: 'les volets', textiles: 'les textiles',
  aspirateur: 'l\'aspirateur d\'entretien'
});

export const REFUS = Object.freeze({
  source_unique: 'La fonction regles_source_unique est éteinte, le planificateur ne verrait pas le changement.',
  bascule: 'Les tours du nouveau moteur ne sont pas actifs.',
  regles: 'Les règles n\'ont pas encore été lues par l\'agent.',
  absences: 'La fonction absences est éteinte, l\'égalité d\'une arrivée ne peut pas être calculée.',
  membres: 'La liste des membres du foyer (fo_membres) est vide.',
  prenom_invalide: 'Prénom invalide.',
  prenom_pris: 'Ce prénom est déjà pris, il en faut un autre.',
  numero_invalide: 'Numéro invalide.',
  numero_pris: 'Ce numéro est déjà celui d\'une autre personne.',
  foyer_plein: `Le foyer a déjà ${MEMBRES_MAX} personnes.`,
  membre_inconnu: 'Membre inconnu ou déjà parti.',
  successeur_requis: 'L\'administratrice doit d\'abord nommer la personne qui la remplace.',
  successeur_invalide: 'La personne choisie pour remplacer l\'administratrice n\'est pas dans le foyer.',
  dernier_membre: 'Il ne resterait personne dans le foyer.'
});

const refus = (motif) => ({ fait: false, motif, texte: REFUS[motif] });

export function mouvementsOuverts(db) {
  return fonctionOuverte(db, FONCTION_MOUVEMENTS) && tableExiste(db, 'fo_mouvements');
}

// Motif qui empêche d'écrire un mouvement, ou null.
export function conditionManquante(db, genre) {
  if (!fonctionOuverte(db, 'regles_source_unique')) return 'source_unique';
  if (!etatBascule(db).actif) return 'bascule';
  if (!dernierInstantane(db)?.regles) return 'regles';
  if (genre === 'arrivée' && !absencesActives(db)) return 'absences';

  return null;
}

// Les membres qui ne sont pas partis, dans l'ordre : { id, name, etat, whatsapp_id, lid_jid }.
export function membresDuFoyer(db) {
  if (!tableExiste(db, 'fo_membres')) return [];

  return db.prepare(`
    SELECT m.id, m.name, f.etat, m.whatsapp_id, h.lid_jid
    FROM fo_membres f JOIN members m ON m.id = f.member_id
      LEFT JOIN hk_member_identity h ON h.member_id = m.id
    WHERE f.foyer_id = ? AND f.etat != 'parti' ORDER BY f.ordre
  `).all(FOYER).map((ligne) => ({ ...ligne }));
}

// « a, b et c »
export function enumerer(elements) {
  if (elements.length < 2) return elements.join('');

  return `${elements.slice(0, -1).join(', ')} et ${elements[elements.length - 1]}`;
}

function regler(db) {
  return avecAncres(dernierInstantane(db).regles, lireAncres(db));
}

function identifiants(db) {
  return new Map(db.prepare('SELECT id, name FROM members').all().map((ligne) => [ligne.name, ligne.id]));
}

// ============================================================
// ROTATIONS DU QUOTIDIEN
// ============================================================

// La personne gardée au jour du changement : celle qui aurait eu le tour, sinon la suivante de l'ancien ordre.
function suivantPresent(avant, titulaire, apres) {
  const depart = Math.max(avant.indexOf(titulaire), 0);

  for (let pas = 0; pas < avant.length; pas += 1) {
    const candidat = avant[(depart + pas) % avant.length];

    if (apres.includes(candidat)) return candidat;
  }

  return apres[0];
}

function ancreDuJour(regles, tache, depuis, avant, apres) {
  const garde = suivantPresent(avant, titulaireRotationJour(regles, tache, depuis, avant), apres);

  return ajouterJours(depuis, -apres.indexOf(garde));
}

function ancreDuSamedi(regles, tache, depuis, avant, apres, cycles) {
  const prochain = prochainSamedi(regles, tache, depuis, avant, cycles);

  if (!prochain) return null;

  const rang = apres.indexOf(suivantPresent(avant, prochain.titulaire, apres));
  let ancre = prochain.jour;

  for (let nombre = 0; nombre < rang; ancre = ajouterJours(ancre, -7)) {
    if (!estSemaineGrandMenage(ancre, cycles)) nombre += 1;
  }

  return ancre;
}

// Échanges acceptés (ou changements d'administration) encore actifs sur un tour, hors réattributions d'absence.
function echangesActifs(db, tourId) {
  return db.prepare(`
    SELECT e.cle, e.motif FROM tr_evenements e
    WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle NOT LIKE 'rp:%'
      AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
  `).all(tourId);
}

function concerne(evenement, memberId) {
  try {
    const motif = JSON.parse(evenement.motif);

    return [motif.de, motif.vers, motif.prevu].some((valeur) => Number(valeur) === memberId);
  } catch {
    return false;
  }
}

// Révoque les échanges et réattributions d'un tour (journal « annule: », rien n'est supprimé), ses remplacements et
// la dette née avec eux.
function revoquerDuTour(db, tour, stamp) {
  for (const evenement of echangesActifs(db, tour.id)) {
    db.prepare(`
      INSERT OR IGNORE INTO tr_evenements (foyer_id, tour_id, cycle_id, action, le, source, motif, cle)
      VALUES (?, ?, ?, 'annulé', ?, 'moteur', 'depart', ?)
    `).run(FOYER, tour.id, tour.cycle_id, stamp, `annule:${evenement.cle}`);
  }

  annulerRemplacementDuTour(db, { tourId: tour.id, stamp, raison: 'depart' });
}

function changerTitulaire(db, tour, versId, effets) {
  if (versId === null) {
    db.prepare("UPDATE tr_tours SET etat = 'annulé' WHERE id = ?").run(tour.id);
  } else {
    db.prepare("UPDATE tr_tours SET titulaire_id = ?, etat = 'prévu' WHERE id = ?").run(versId, tour.id);
  }

  effets.push({ tour: tour.id, tache: tour.tache, jour: tour.jour, de: tour.titulaire_id, vers: versId });
}

function toursOuverts(db, genre, aujourdhui) {
  return db.prepare(`
    SELECT t.*, c.dimanche, c.echeance FROM tr_tours t LEFT JOIN tr_cycles c ON c.id = t.cycle_id
    WHERE t.foyer_id = ? AND t.genre = ? AND t.origine != ? AND t.etat IN (?, ?) AND (t.genre = ? OR t.jour >= ?)
    ORDER BY t.jour, t.id
  `).all(FOYER, genre, ORIGINE.DECLARATION, ...OUVERTS, GENRE.GRAND_MENAGE, aujourdhui);
}

// Les ancres neuves puis les tours ouverts du quotidien recalculés. partantId : null pour une arrivée.
function reposerLeQuotidien(db, { avant, apres, partantId = null, cle, now, effets }) {
  const stamp = horodatageParis(now);
  const aujourdhui = jourParis(now);
  const ids = identifiants(db);
  const restants = new Set(apres.map((nom) => ids.get(nom)));
  let regles = regler(db);
  const cycles = () => cyclesJusqua(regles, ajouterJours(aujourdhui, HORIZON_JOURS));

  for (const tache of ['volets', 'textiles']) {
    const mode = valeurAu(regles.tours_quotidien?.[tache]?.mode, aujourdhui);

    if (mode !== 'rotation_jour' && mode !== 'rotation_samedi') continue;

    const ouverts = toursOuverts(db, GENRE.QUOTIDIEN, aujourdhui).filter((tour) => tour.tache === tache);
    const rappele = (tour) => restants.has(tour.titulaire_id) && rappelPartiPourTour(db, tour);
    let depuis = aujourdhui;

    // Un rappel déjà parti reste à la personne qui l'a reçu : le changement commence après.
    while (ouverts.some((tour) => tour.jour === depuis && rappele(tour))) depuis = ajouterJours(depuis, 1);

    const ancre = mode === 'rotation_jour'
      ? ancreDuJour(regles, tache, depuis, avant, apres)
      : ancreDuSamedi(regles, tache, depuis, avant, apres, cycles());

    if (!ancre) continue;

    db.prepare('INSERT OR IGNORE INTO fo_ancres (foyer_id, tache, ancre, depuis, cle, cree_le) VALUES (?, ?, ?, ?, ?, ?)')
      .run(FOYER, tache, ancre, depuis, `${cle}:${tache}`, stamp);
    regles = avecAncres(regles, [{ tache, ancre, depuis }]);

    for (const tour of ouverts) {
      const garde = restants.has(tour.titulaire_id);

      if (garde && (tour.jour < depuis || rappelPartiPourTour(db, tour))) continue;
      // Un échange accepté entre deux personnes qui restent n'est pas défait.
      if (garde && echangesActifs(db, tour.id).some((e) => !e.cle.startsWith('absence:') && !concerne(e, partantId))) {
        continue;
      }

      const nom = mode === 'rotation_jour'
        ? titulaireRotationJour(regles, tache, tour.jour, apres)
        : titulaireRotationSamedi(regles, tache, tour.jour, apres, cycles()).titulaire;
      const vers = nom ? ids.get(nom) : null;

      if (vers === tour.titulaire_id || (vers === null && garde)) continue;

      revoquerDuTour(db, tour, stamp);
      changerTitulaire(db, tour, vers, effets);
    }
  }

  // Les réattributions des absences en cours sont reposées sur la nouvelle rotation.
  remettreLesToursEnOrdre(db, {
    regles, membres: apres, absences: absencesPourCalcul(db), semaines: cycles(), maintenant: stamp
  });
}

// L'aspirateur d'entretien du partant revient à celui que l'équilibre désigne ; les autres tours du quotidien
// restés à son nom sont annulés.
function reprendreLeResteDuQuotidien(db, { apres, partantId, now, effets }) {
  const stamp = horodatageParis(now);
  const aujourdhui = jourParis(now);
  const ids = identifiants(db);
  const regles = regler(db);

  for (const tour of toursOuverts(db, GENRE.QUOTIDIEN, '0000-00-00').filter((t) => t.titulaire_id === partantId)) {
    let vers = null;

    if (tour.tache === 'aspirateur' && tour.jour >= aujourdhui) {
      const prevu = prochainTitulaire({
        regles, tache: tour.tache, jour: tour.jour, membres: apres,
        tours: lireTours(db).filter((t) => t.cle !== tour.cle), absences: absencesPourCalcul(db), le: aujourdhui
      });

      vers = prevu.titulaire ? ids.get(prevu.titulaire) : null;
    }

    revoquerDuTour(db, tour, stamp);
    changerTitulaire(db, tour, vers, effets);
  }
}

// ============================================================
// GRAND MÉNAGE
// ============================================================

// Les tours ouverts du partant : à une personne présente sans tâche de la même taille dans le cycle (de préférence
// sans cette tâche au cycle d'avant, puis la moins chargée, puis celle qui l'a le moins faite). Sinon sans personne.
function redistribuerLeGrandMenage(db, { apres, partantId, now, effets }) {
  const stamp = horodatageParis(now);
  const ids = identifiants(db);
  const noms = new Map([...ids].map(([nom, id]) => [id, nom]));
  const regles = regler(db);
  const absences = absencesPourCalcul(db);
  const aujourdhui = jourParis(now);

  for (const tour of toursOuverts(db, GENRE.GRAND_MENAGE, '0000-00-00').filter((t) => t.titulaire_id === partantId)) {
    // Un tour en retard ne passe à personne.
    if (tour.echeance < aujourdhui) {
      revoquerDuTour(db, tour, stamp);
      changerTitulaire(db, tour, null, effets);
      continue;
    }

    const tailles = tachesDuCycle(regles, tour.echeance);
    const liste = [tailles.grosses, tailles.petites].find((l) => l.includes(tour.tache)) ?? [tour.tache];
    const duCycle = db.prepare("SELECT tache, titulaire_id FROM tr_tours WHERE cycle_id = ? AND etat != 'annulé'")
      .all(tour.cycle_id);
    const precedent = db.prepare(`
      SELECT COALESCE(t.auteur_id, t.titulaire_id) AS qui FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
      WHERE t.foyer_id = ? AND t.tache = ? AND c.dimanche < ? AND t.etat != 'annulé' ORDER BY c.dimanche DESC LIMIT 1
    `).get(FOYER, tour.tache, tour.dimanche)?.qui;
    const faits = comptes({
      tours: lireTours(db), membres: apres, taches: [tour.tache], genre: GENRE.GRAND_MENAGE
    })[tour.tache];
    const charge = (nom) => duCycle.filter((t) => t.titulaire_id === ids.get(nom)).length;
    const presents = presentsDuCycle(apres, absences, { dimanche: tour.dimanche, echeance: tour.echeance }, 'semaine_entiere');
    const [choisi] = presents
      .filter((nom) => !duCycle.some((t) => t.titulaire_id === ids.get(nom) && liste.includes(t.tache)))
      .sort((a, b) => (
        Number(ids.get(a) === precedent) - Number(ids.get(b) === precedent)
        || charge(a) - charge(b) || faits[a] - faits[b] || apres.indexOf(a) - apres.indexOf(b)
      ));

    revoquerDuTour(db, tour, stamp);
    changerTitulaire(db, tour, choisi ? ids.get(choisi) : null, effets);
  }

  // Un remplacement d'un tour d'une personne qui reste, demandé par le partant : le tour reste à qui le fait, sans
  // retour possible vers le partant.
  for (const tour of toursOuverts(db, GENRE.GRAND_MENAGE, '0000-00-00')) {
    const rp = db.prepare(`
      SELECT 1 FROM tr_evenements e WHERE e.tour_id = ? AND e.action = 'échangé' AND e.cle LIKE 'rp:%'
        AND json_valid(e.motif) AND json_extract(e.motif, '$.de') = ?
        AND NOT EXISTS (SELECT 1 FROM tr_evenements r WHERE r.cle = 'annule:' || e.cle)
    `).get(tour.id, partantId);

    if (rp && noms.has(tour.titulaire_id)) annulerRemplacementDuTour(db, { tourId: tour.id, stamp, raison: 'depart' });
  }
}

// ============================================================
// JOURNAL ET MESSAGES
// ============================================================

function journaliser(db, { mouvementId, genre, memberId, effets, origine, now }) {
  const stamp = horodatageParis(now);
  const detail = JSON.stringify(effets);
  let id = mouvementId;

  if (id) {
    db.prepare("UPDATE fo_mouvements SET etat = 'confirmé', member_id = ?, contact = NULL, clos_le = ?, effets_json = ? WHERE id = ?")
      .run(memberId, stamp, detail, id);
  } else {
    id = Number(db.prepare(`
      INSERT INTO fo_mouvements (foyer_id, cle, genre, member_id, contact, etat, detecte_le, clos_le, effets_json)
      VALUES (?, ?, ?, ?, ?, 'confirmé', ?, ?, ?)
    `).run(FOYER, `${genre}:${memberId}:${stamp}`, genre, memberId, null, stamp, stamp, detail).lastInsertRowid);
  }

  if (tableExiste(db, 'hk_audit_log')) {
    db.prepare(`
      INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason)
      VALUES (?, 'admin', ?, NULL, ?, ?, ?, ?)
    `).run(stamp, `foyer.${genre === 'arrivée' ? 'arrivee' : 'depart'}`, `membre:${memberId}`, origine,
      `mouvement:${id}`, genre === 'arrivée' ? 'arrivée confirmée par l\'administratrice' : 'départ confirmé par l\'administratrice');
  }

  return id;
}

function phraseDesTours(tours) {
  const grand = tours.filter((t) => t.cycle).map((t) => `${ETIQUETTES[t.tache] ?? t.tache} pour le ${longDay(t.jour)}`);
  const parTache = new Map();

  for (const tour of tours.filter((t) => !t.cycle)) parTache.set(tour.tache, [...(parTache.get(tour.tache) ?? []), tour.jour]);

  const quotidien = [...parTache].map(([tache, jours]) => (
    `${ETIQUETTES[tache] ?? tache} ${enumerer(jours.sort().map((jour) => `le ${longDay(jour)}`))}`
  ));

  return enumerer([...grand, ...quotidien]);
}

// Une explication privée à chaque personne qui reçoit un tour.
function expliquerLeDepart(db, { partant, mouvementId, effets, now }) {
  const parPersonne = new Map();
  const tours = db.prepare('SELECT cycle_id FROM tr_tours WHERE id = ?');

  for (const effet of effets) {
    if (effet.vers === null || effet.vers === effet.de) continue;

    parPersonne.set(effet.vers, [
      ...(parPersonne.get(effet.vers) ?? []), { ...effet, cycle: tours.get(effet.tour).cycle_id !== null }
    ]);
  }

  for (const [memberId, recus] of parPersonne) {
    const prenom = db.prepare('SELECT name FROM members WHERE id = ?').get(memberId).name;

    mettreMessage(db, {
      cle: `mouvement:${mouvementId}:explication:${memberId}`, memberId, fonction: FONCTION_MOUVEMENTS, now,
      texte: `Bonjour ${prenom}.\n${partant} a quitté l'appartement, les tours sont répartis à nouveau.\n` +
        `Tu prends ${phraseDesTours(recus)}.`
    });
  }
}

export function tachesSansPersonne(db, effets) {
  return effets.filter((effet) => effet.vers === null)
    .map((effet) => `${ETIQUETTES[effet.tache] ?? effet.tache} le ${longDay(effet.jour)}`);
}

// ============================================================
// ARRIVÉE ET DÉPART (dans la transaction de l'appelant)
// ============================================================

// contact : « <numéro>@s.whatsapp.net » ou null ; lid : « …@lid » ou null.
export function appliquerArrivee(db, {
  prenom, contact = null, lid = null, mouvementId = null, origine = 'admin', now = new Date()
}) {
  const manque = conditionManquante(db, 'arrivée');

  if (manque) return refus(manque);

  const saisi = String(prenom ?? '').trim().replace(/\s+/g, ' ');

  if (!PRENOM.test(saisi)) return refus('prenom_invalide');
  if (contact !== null && !NUMERO.test(contact)) return refus('numero_invalide');

  let nom = saisi[0].toLocaleUpperCase('fr-FR') + saisi.slice(1);
  const membres = db.prepare('SELECT id, name, whatsapp_id FROM members').all();
  const connu = membres.find((m) => m.name.toLocaleLowerCase('fr-FR') === nom.toLocaleLowerCase('fr-FR'));
  const fiche = connu
    ? db.prepare('SELECT etat, parti_le FROM fo_membres WHERE foyer_id = ? AND member_id = ?').get(FOYER, connu.id)
    : null;

  // Le même prénom ne revient qu'à la même personne, partie puis revenue.
  if (connu && (fiche?.etat !== 'parti' || (connu.whatsapp_id && contact && connu.whatsapp_id !== contact))) {
    return refus('prenom_pris');
  }

  if (contact && membres.some((m) => m.whatsapp_id === contact && m.id !== connu?.id)) return refus('numero_pris');

  const avant = lireMembres(db).membres;

  if (lireMembres(db).source !== 'fo_membres') return refus('membres');
  if (avant.length >= MEMBRES_MAX) return refus('foyer_plein');

  const stamp = horodatageParis(now);
  const aujourdhui = jourParis(now);
  const etat = accordAllume(db) ? 'accord demandé' : 'accepté';
  let memberId = connu?.id;

  if (connu) {
    nom = connu.name;
    db.prepare('UPDATE members SET active = 1, whatsapp_id = COALESCE(?, whatsapp_id) WHERE id = ?').run(contact, memberId);
    db.prepare('UPDATE fo_membres SET etat = ?, arrive_le = ?, parti_le = NULL WHERE foyer_id = ? AND member_id = ?')
      .run(etat, aujourdhui, FOYER, memberId);
  } else {
    memberId = Math.max(0, ...membres.map((m) => m.id)) + 1;
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(memberId, nom, contact);
    db.prepare(`
      INSERT INTO fo_membres (foyer_id, member_id, etat, ordre, arrive_le)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(ordre), 0) + 1 FROM fo_membres WHERE foyer_id = ?), ?)
    `).run(FOYER, memberId, etat, FOYER, aujourdhui);
  }

  db.prepare(`
    INSERT INTO hk_member_identity (member_id, lid_jid, status, intro_sent_at, private_delivery_enabled, updated_at)
    VALUES (?, ?, 'configured', NULL, ?, ?)
    ON CONFLICT (member_id) DO UPDATE SET lid_jid = excluded.lid_jid, status = 'configured', verified_at = NULL,
      intro_sent_at = NULL, private_delivery_enabled = excluded.private_delivery_enabled, updated_at = excluded.updated_at
  `).run(memberId, lid, contact ? 1 : 0, stamp);

  // Égalité : absente jusqu'à la veille, son compte est porté à celui des présents, sans dette ni avance.
  const veille = ajouterJours(aujourdhui, -1);
  const premier = fiche?.parti_le ?? db.prepare('SELECT MIN(jour) AS jour FROM tr_tours WHERE foyer_id = ?').get(FOYER).jour;
  const debut = premier && premier < veille ? premier : veille;
  const absence = Number(db.prepare(
    "INSERT INTO fo_absences (foyer_id, member_id, debut, fin, source) VALUES (?, ?, ?, ?, 'arrivée')"
  ).run(FOYER, memberId, debut, veille).lastInsertRowid);

  db.prepare('INSERT INTO fo_absences_suivi (absence_id, foyer_id, cle, declaree_par, cree_le) VALUES (?, ?, ?, ?, ?)')
    .run(absence, FOYER, `arrivee:${absence}`, idAdministratrice(db) ?? memberId, stamp);

  const effets = [];
  const id = journaliser(db, { mouvementId, genre: 'arrivée', memberId, effets, origine, now });

  reposerLeQuotidien(db, { avant, apres: lireMembres(db).membres, cle: `mouvement:${id}`, now, effets });
  db.prepare('UPDATE fo_mouvements SET effets_json = ? WHERE id = ?').run(JSON.stringify(effets), id);

  const administratrice = nomAdministratrice(db);

  if (contact) {
    mettreMessage(db, {
      cle: `mouvement:${id}:presentation`, memberId, fonction: FONCTION_MOUVEMENTS, effet: 'presentation', now,
      texte: introText(nom, { administratrice })
    });

    if (accordAllume(db)) {
      mettreMessage(db, {
        cle: `mouvement:${id}:accord`, memberId, fonction: FONCTION_MOUVEMENTS, effet: 'accord', now,
        texte: `Bonjour ${nom}.\n${texteDeLaDemande(administratrice)}`, boutons: boutonsAccord()
      });
    }
  }

  return { fait: true, mouvement: id, memberId, prenom: nom, numero: Boolean(contact), effets };
}

export function texteDeLaDemande(administratrice) {
  return TEXTE_DEMANDE.replace('Alex, qui administre', () => `${administratrice}, qui administre`);
}

export function appliquerDepart(db, {
  memberId, successeurId = null, mouvementId = null, origine = 'admin', now = new Date(), simulation = false
}) {
  const manque = conditionManquante(db, 'départ');

  if (manque) return refus(manque);
  if (lireMembres(db).source !== 'fo_membres') return refus('membres');

  const membres = membresDuFoyer(db);
  const partant = membres.find((m) => m.id === memberId);

  if (!partant) return refus('membre_inconnu');
  if (membres.length < 2) return refus('dernier_membre');

  const admin = idAdministratrice(db);
  const successeur = successeurId === null ? null : membres.find((m) => m.id === successeurId && m.id !== memberId);

  if (successeurId !== null && !successeur) return refus('successeur_invalide');
  if (admin === memberId && !successeur) return refus('successeur_requis');

  const stamp = horodatageParis(now);
  const aujourdhui = jourParis(now);
  const avant = lireMembres(db).membres;
  const choix = ligneFoyer(db)?.donnees_au_depart ?? 'gardées';

  db.prepare("UPDATE fo_membres SET etat = 'parti', parti_le = ? WHERE foyer_id = ? AND member_id = ?")
    .run(aujourdhui, FOYER, memberId);
  db.prepare('UPDATE members SET active = 0 WHERE id = ?').run(memberId);
  db.prepare("UPDATE hk_member_identity SET status = 'revoked', private_delivery_enabled = 0, updated_at = ? WHERE member_id = ?")
    .run(stamp, memberId);

  // Droit d'administration transmis (successeur), avec ou sans départ de l'administratrice.
  if (successeur) {
    db.prepare(`
      INSERT INTO fo_foyer (foyer_id, administratrice_id, etat, cree_le, mis_a_jour) VALUES (?, ?, 'en service', ?, ?)
      ON CONFLICT (foyer_id) DO UPDATE SET administratrice_id = excluded.administratrice_id, mis_a_jour = excluded.mis_a_jour
    `).run(FOYER, successeur.id, stamp, stamp);
  }

  const effets = [];
  const id = journaliser(db, { mouvementId, genre: 'départ', memberId, effets, origine, now });
  const apres = lireMembres(db).membres;

  reposerLeQuotidien(db, { avant, apres, partantId: memberId, cle: `mouvement:${id}`, now, effets });
  reprendreLeResteDuQuotidien(db, { apres, partantId: memberId, now, effets });
  redistribuerLeGrandMenage(db, { apres, partantId: memberId, now, effets });

  if (tableExiste(db, 'tr_dettes')) {
    db.prepare(`
      UPDATE tr_dettes SET annulee_le = ? WHERE foyer_id = ? AND annulee_le IS NULL AND soldee_par_tour_id IS NULL
        AND (remplace_id = ? OR remplacant_id = ?)
    `).run(stamp, FOYER, memberId, memberId);
  }

  db.prepare('UPDATE fo_mouvements SET effets_json = ? WHERE id = ?').run(JSON.stringify(effets), id);
  expliquerLeDepart(db, { partant: partant.name, mouvementId: id, effets, now });

  let donnees = 'gardées';
  let comptesEffaces = null;

  if (choix === 'effacées') {
    const efface = effacerMembre(db, {
      memberId, origine: 'depart', demandePar: idAdministratrice(db), raison: 'départ du foyer', now,
      transaction: false, simulation
    });

    donnees = efface.fait ? 'effacées' : 'effacement_eteint';
    comptesEffaces = efface.comptes ?? null;

    if (efface.fait) {
      db.prepare('UPDATE members SET whatsapp_id = NULL WHERE id = ?').run(memberId);
      db.prepare('UPDATE hk_member_identity SET lid_jid = NULL, verified_at = NULL, updated_at = ? WHERE member_id = ?')
        .run(stamp, memberId);
    }
  }

  return {
    fait: true, mouvement: id, memberId, prenom: partant.name, effets, donnees,
    effacementAllume: completeErasureOn(db), ...(comptesEffaces ? { comptes: comptesEffaces } : {})
  };
}

export function resumeDuDepart(db, resultat) {
  const sansPersonne = tachesSansPersonne(db, resultat.effets);
  const donnees = {
    'gardées': 'Ses données sont gardées.',
    'effacées': 'Ses données sont effacées.',
    effacement_eteint: 'Ses données sont gardées, l\'effacement est éteint.'
  }[resultat.donnees];

  return [
    `C'est noté, ${resultat.prenom} ne fait plus partie du foyer. Les tours sont répartis à nouveau.`,
    ...(sansPersonne.length ? [`Personne pour ${enumerer(sansPersonne)}.`] : []),
    donnees
  ].join('\n');
}

export function resumeDeLArrivee(resultat) {
  return [
    `C'est noté, ${resultat.prenom} fait partie du foyer. Les tours du quotidien commencent dès maintenant et le ` +
      'grand ménage à la prochaine répartition.',
    ...(resultat.numero ? [] : ['Je n\'ai pas son numéro, je ne peux pas encore lui écrire.'])
  ].join('\n');
}

// ============================================================
// DÉTECTION
// ============================================================

const sansAppareil = (jid) => String(jid ?? '').replace(/:\d+@/, '@');

export function lireParticipant(participant) {
  const tous = [participant?.id, participant?.phoneNumber, participant?.jid, participant?.lid]
    .filter((jid) => typeof jid === 'string')
    .map(sansAppareil);

  return {
    numero: tous.find((jid) => NUMERO.test(jid)) ?? null,
    lid: tous.find((jid) => jid.endsWith('@lid')) ?? null
  };
}

const empreinte = (texte) => createHash('sha256').update(texte).digest('hex').slice(0, 24);

// Écarts entre le groupe et le foyer. Une identité incomplète n'est jamais prise pour une personne absente.
export function ecartsDuGroupe(membres, participants, botJids = []) {
  const bot = new Set(botJids.filter(Boolean).map(sansAppareil));
  const autres = participants.map(lireParticipant)
    .filter((p) => (p.numero || p.lid) && !bot.has(p.numero) && !bot.has(p.lid));
  const est = (m) => (p) => (p.numero !== null && p.numero === m.whatsapp_id) || (p.lid !== null && p.lid === m.lid_jid);
  const presents = membres.filter((m) => autres.some(est(m)));
  const inconnus = autres.filter((p) => !membres.some((m) => est(m)(p)));

  // Aucun membre reconnu : ce n'est pas le bon groupe, ou les identités manquent.
  if (!presents.length) return { departs: [], arrivees: [], presents: [] };

  const sansNumero = inconnus.some((p) => !p.numero);
  const membreSansLid = membres.some((m) => !m.lid_jid);

  return {
    presents: presents.map((m) => m.id),
    departs: membres.filter((m) => !presents.includes(m) && !(sansNumero && !m.lid_jid)),
    arrivees: inconnus.filter((p) => p.numero || !membreSansLid)
  };
}

function question(db, { id, genre, membre, contact, adminId, now }) {
  const admin = db.prepare('SELECT name FROM members WHERE id = ?').get(adminId).name;
  const efface = ligneFoyer(db)?.donnees_au_depart === 'effacées';
  const message = genre === 'départ'
    ? {
      texte: `Bonjour ${admin}.\n${membre.name} n'est plus dans le groupe. Est-ce que ${membre.name} a quitté ` +
        `l'appartement ?\nSi oui, ses tours sont répartis à nouveau et ses données ${efface ? 'effacées' : 'gardées'}. ` +
        'Rien ne change sans ton oui.',
      boutons: [{ id: `hk:foyer:${id}:oui`, label: 'Oui' }, { id: `hk:foyer:${id}:non`, label: 'Non' }]
    }
    : {
      texte: `Bonjour ${admin}.\nUne personne est arrivée dans le groupe` +
        (contact.numero ? `, son numéro finit par ${contact.numero.split('@')[0].slice(-4)}` : '') +
        '. Si elle habite maintenant ici, réponds « oui c\'est » suivi de son prénom, par exemple « oui c\'est ' +
        'Camille ». Sinon touche Non. Rien ne change sans ton oui.',
      boutons: [{ id: `hk:foyer:${id}:non`, label: 'Non' }]
    };

  mettreMessage(db, {
    cle: `mouvement:${id}:question`, memberId: adminId, fonction: FONCTION_MOUVEMENTS, now, ...message
  });
}

// Compare le groupe au foyer et ouvre ou ferme les questions. Retourne { nouvelles, caduques }.
export function comparerAuGroupe(db, { participants, botJids = [], now = new Date() }) {
  const rien = { nouvelles: 0, caduques: 0 };

  if (!mouvementsOuverts(db) || !Array.isArray(participants) || !participants.length) return rien;

  const membres = membresDuFoyer(db);
  const adminId = idAdministratrice(db);

  if (!membres.length || adminId === null) return rien;

  const ecarts = ecartsDuGroupe(membres, participants, botJids);

  if (!ecarts.presents.length) return rien;

  const stamp = horodatageParis(now);
  const candidats = new Map();

  for (const membre of ecarts.departs) candidats.set(`depart:${membre.id}`, { genre: 'départ', membre });

  for (const contact of ecarts.arrivees) {
    candidats.set(`arrivee:${empreinte(contact.numero ?? contact.lid)}`, { genre: 'arrivée', contact });
  }

  const resultat = { nouvelles: 0, caduques: 0 };

  db.exec('BEGIN IMMEDIATE');

  try {
    const connus = db.prepare(
      "SELECT id, cle FROM fo_mouvements WHERE foyer_id = ? AND etat IN ('à confirmer', 'refusé')"
    ).all(FOYER);

    // La personne est revenue (ou repartie) : la question n'a plus lieu d'être, un refus d'avant ne compte plus.
    for (const ligne of connus) {
      if (candidats.has(ligne.cle)) continue;

      db.prepare("UPDATE fo_mouvements SET etat = 'caduc', contact = NULL, clos_le = ? WHERE id = ?").run(stamp, ligne.id);
      abandonnerMessage(db, `mouvement:${ligne.id}:question`);
      resultat.caduques += 1;
    }

    for (const [cle, candidat] of candidats) {
      if (connus.some((ligne) => ligne.cle === cle)) continue;
      // L'administratrice absente du groupe ne peut pas répondre à sa propre question (tools/foyerAdmin.js).
      if (candidat.membre?.id === adminId) continue;

      const id = Number(db.prepare(`
        INSERT INTO fo_mouvements (foyer_id, cle, genre, member_id, contact, detecte_le) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        FOYER, cle, candidat.genre, candidat.membre?.id ?? null,
        candidat.contact ? JSON.stringify(candidat.contact) : null, stamp
      ).lastInsertRowid);

      question(db, { id, ...candidat, adminId, now });
      resultat.nouvelles += 1;
    }

    db.exec('COMMIT');
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }

  return resultat;
}

// ============================================================
// RÉPONSES DE L'ADMINISTRATRICE
// ============================================================

// « oui c'est Camille », suivi au besoin des quatre derniers chiffres.
export const REPONSE_ARRIVEE = /^\s*oui[\s,]*c['’ ]\s*est\s+(\p{L}[\p{L}'’ -]{0,29}?)(?:\s+(\d{4}))?\s*[.!]*\s*$/iu;

// « oui c'est fait » n'est pas une arrivée : un mot courant n'est jamais pris pour un prénom (sans accents ni casse).
const MOTS_COURANTS = new Set(`
  a absent accord ah aller alors annule apres arrive aspirateur assez attends au aujourd aujourdhui aussi aux avant
  avec bain bien bientot bizarre bon bonne ca cadeau car ce cela certain ces cette chaud chez chouette clair comme
  communs compris cool correct cuisine d dans de deja demain depuis des deux difficile dimanche dit dommage donc du
  elle elles en encore enfin enorme entendu envoye etais etait ete etre exact exactement facile fais fait faite
  faites faits fallait faut ferme fermee fermes fini finie finis fois fou froid gentil genial gere grave hier ici
  il ils impossible important jamais je jeudi jour juste l la le les lessive leur leurs linge lui lundi ma mais
  mal mardi matin me menage merci mercredi merde mes midi mieux moi moins mon mort mouais nickel non normal nos
  notre note notee noter nous nouveau nouvelle nuit ok okay on ont ou oui ouais ouvert ouverte ouverts par parce
  pareil parfait parfaite parti partie pas passe personne peu peut pire plus pour poubelle poubelles pourquoi
  prevu pret prete propre qu quand que quel quelle qui quoi range rangee rappel recu regle reglee rien rentre
  repas reste sa sale salle salut samedi sans se semaine serpilliere ses seul si soir son sont sorti sortie
  sortis super sur sympa ta tache taches tant tard te termine terminee tes textiles toi toilettes ton top tot
  toujours tour tous tout toute toutes tres trop tu un une urgent va vais vaisselle vendredi venu vers vide
  volets vos votre vous vrai vraie vu y yes
`.trim().split(/\s+/));

// { prenom, chiffres } d'une réponse « oui c'est <prénom> », ou null : le message suit alors son chemin.
function lireReponseArrivee(texte) {
  const trouve = REPONSE_ARRIVEE.exec(texte ?? '');

  if (!trouve) return null;

  const saisi = trouve[1].trim().replace(/\s+/g, ' ');
  const mots = saisi.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[\s'’-]+/).filter(Boolean);

  if (saisi.split(' ').length > 2 || mots.some((mot) => MOTS_COURANTS.has(mot))) return null;

  return { prenom: saisi[0].toLocaleUpperCase('fr-FR') + saisi.slice(1), chiffres: trouve[2] };
}

// Les arrivées dont la question est partie : avant cela, aucune réponse ne peut la concerner.
function arriveesEnAttente(db) {
  return db.prepare(`
    SELECT v.id, v.contact FROM fo_mouvements v
      JOIN fo_messages f ON f.cle = 'mouvement:' || v.id || ':question' AND f.etat = 'envoyé'
    WHERE v.foyer_id = ? AND v.genre = 'arrivée' AND v.etat = 'à confirmer' ORDER BY v.id
  `).all(FOYER).map((ligne) => ({ id: ligne.id, contact: JSON.parse(ligne.contact) }));
}

function repondre(db, { cle, adminId, texte, boutons = null, now }) {
  mettreMessage(db, { cle, memberId: adminId, fonction: FONCTION_MOUVEMENTS, reponse: true, texte, boutons, now });
}

// Applique dans une transaction ; un refus métier annule tout et garde la question ouverte.
function dansUneTransaction(db, action) {
  db.exec('PRAGMA secure_delete = ON');
  db.exec('BEGIN IMMEDIATE');

  try {
    const resultat = action();

    db.exec(resultat?.fait === false ? 'ROLLBACK' : 'COMMIT');

    return resultat;
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

// Bouton oui ou non d'un mouvement. cle : « reponse:<identifiant du message> ».
export function repondreMouvement(db, { id, oui, cle, adminId, now = new Date() }) {
  const ligne = db.prepare('SELECT * FROM fo_mouvements WHERE id = ? AND foyer_id = ?').get(id, FOYER);

  if (!ligne || ligne.etat !== 'à confirmer') {
    repondre(db, { cle, adminId, texte: 'C\'est déjà réglé.', now });
    return { fait: false, motif: 'deja_regle' };
  }

  if (!oui) {
    db.prepare("UPDATE fo_mouvements SET etat = 'refusé', clos_le = ? WHERE id = ?").run(horodatageParis(now), id);
    repondre(db, { cle, adminId, texte: 'D\'accord, rien ne change.', now });
    return { fait: true, refuse: true };
  }

  // Un « oui » à une arrivée demande le prénom (réponse écrite).
  if (ligne.genre !== 'départ') return { fait: false, motif: 'prenom_attendu' };

  const resultat = dansUneTransaction(db, () => {
    const depart = appliquerDepart(db, { memberId: ligne.member_id, mouvementId: id, origine: 'bouton', now });

    if (depart.fait) repondre(db, { cle, adminId, texte: resumeDuDepart(db, depart), now });

    return depart;
  });

  if (!resultat.fait) repondre(db, { cle, adminId, texte: `Rien n'a changé. ${resultat.texte}`, now });
  if (resultat.donnees === 'effacées') viderJournalEcriture(db);

  return resultat;
}

// Réponse écrite « oui c'est <prénom> » : rien n'est ajouté, la question « Ajouter <prénom> ? Oui / Non » est posée.
// Retourne null sans arrivée dont la question est partie, ou si ce qui suit n'est pas un prénom (le message suit son
// chemin).
export function repondreArrivee(db, { texte, cle, adminId, now = new Date() }) {
  const lu = lireReponseArrivee(texte);

  if (!lu) return null;

  const { prenom, chiffres } = lu;
  const attente = arriveesEnAttente(db);

  if (!attente.length) return null;

  const choisies = chiffres
    ? attente.filter((a) => a.contact.numero?.split('@')[0].endsWith(chiffres))
    : attente;

  if (choisies.length !== 1) {
    repondre(db, {
      cle, adminId, now,
      texte: 'Plusieurs personnes attendent ton oui, ajoute les quatre derniers chiffres de son numéro après le prénom.'
    });
    return { fait: false, motif: 'ambigu' };
  }

  const [{ id, contact }] = choisies;

  repondre(db, {
    cle, adminId, now,
    texte: `Ajouter ${prenom} au foyer ?` +
      (contact.numero ? ` Son numéro finit par ${contact.numero.split('@')[0].slice(-4)}.` : '') +
      ' Rien ne change sans ton oui.',
    boutons: [{ id: `hk:foyer:${id}:ajouter:${prenom}`, label: 'Oui' }, { id: `hk:foyer:${id}:corriger`, label: 'Non' }]
  });

  return { fait: false, motif: 'confirmation', mouvement: id, prenom };
}

// Bouton « Non » de « Ajouter <prénom> ? » : rien n'est ajouté, la question d'arrivée reste ouverte.
export function corrigerArrivee(db, { cle, adminId, now = new Date() }) {
  repondre(db, {
    cle, adminId, now,
    texte: 'D\'accord, rien n\'est ajouté. Réponds « oui c\'est » suivi du bon prénom, ou touche Non sur la première question.'
  });
}

// Bouton « Oui » de « Ajouter <prénom> ? » : le prénom est celui du bouton.
export function confirmerArrivee(db, { id, prenom, cle, adminId, now = new Date() }) {
  const ligne = db.prepare('SELECT * FROM fo_mouvements WHERE id = ? AND foyer_id = ?').get(id, FOYER);

  if (!ligne || ligne.etat !== 'à confirmer' || ligne.genre !== 'arrivée') {
    repondre(db, { cle, adminId, texte: 'C\'est déjà réglé.', now });
    return { fait: false, motif: 'deja_regle' };
  }

  const contact = JSON.parse(ligne.contact);
  const resultat = dansUneTransaction(db, () => {
    const arrivee = appliquerArrivee(db, {
      prenom, contact: contact.numero, lid: contact.lid, mouvementId: id, origine: 'bouton', now
    });

    if (arrivee.fait) repondre(db, { cle, adminId, texte: resumeDeLArrivee(arrivee), now });

    return arrivee;
  });

  if (!resultat.fait) repondre(db, { cle, adminId, texte: `Rien n'a changé. ${resultat.texte}`, now });

  return resultat;
}
