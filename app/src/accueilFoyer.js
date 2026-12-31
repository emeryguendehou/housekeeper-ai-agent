// E06 story 6.4 : accueil d'un foyer neuf (fonction accueil_foyer, éteinte par défaut).
//
// Seulement pour un foyer créé par scripts/installer_foyer.py (ligne fo_foyer pas encore « en service ») : le foyer
// en service n'est jamais concerné.
//
//  1. « installation » : la demande d'accord part à chaque membre (sauf l'administratrice, qui l'a installé) ;
//     l'envoi privé est ouvert à cette occasion. Fonction accord éteinte : aucune demande.
//  2. « accords demandés » : quand plus personne n'est à répondre, la présentation part à ceux qui ont accepté et
//     l'administratrice confirme la date du premier grand ménage.
//  3. « en service » : la date est confirmée, la répartition suit son cours.
//
// Une personne qui refuse n'est plus lue (accord.js) et ne reçoit plus rien. Chaque message a une clé unique : un
// redémarrage ne renvoie rien. Tant que l'accueil n'est pas fini, aucun cycle ne doit être figé : tours/entretien.js
// doit le demander à accueilEnCours.

import { TEXTE_DEMANDE, accordAllume, boutonsAccord } from './accord.js';
import { longDay } from './doneAnnounce.js';
import { idAdministratrice, ligneFoyer, nomAdministratrice } from './foyer.js';
import { fonctionOuverte, mettreMessage, momentDEnvoi, tableExiste } from './foyerMessages.js';
import { introText } from './memberIntro.js';
import { horodatageParis } from './tours/importBascule.js';
import { dernierInstantane } from './tours/instantane.js';
import { ajouterJours, estDimanche, estJour, jourParis } from './tours/jours.js';
import { valeurAu } from './tours/valeurs.js';

export const FONCTION_ACCUEIL = 'accueil_foyer';

export function accueilOuvert(db) {
  if (!fonctionOuverte(db, FONCTION_ACCUEIL) || !tableExiste(db, 'fo_messages')) return false;

  const foyer = ligneFoyer(db);

  return foyer !== null && foyer.etat !== 'en service';
}

// Branchement de tours/entretien.js : vrai tant que le foyer neuf n'est pas en service.
export const accueilEnCours = accueilOuvert;

function membres(db) {
  return db.prepare(`
    SELECT m.id, m.name, f.etat, h.intro_sent_at
    FROM fo_membres f JOIN members m ON m.id = f.member_id LEFT JOIN hk_member_identity h ON h.member_id = m.id
    WHERE f.foyer_id = 1 AND f.etat != 'parti' ORDER BY f.ordre
  `).all();
}

function changerEtat(db, etat, stamp) {
  db.prepare('UPDATE fo_foyer SET etat = ?, mis_a_jour = ? WHERE foyer_id = 1').run(etat, stamp);

  if (tableExiste(db, 'hk_audit_log')) {
    db.prepare(`
      INSERT INTO hk_audit_log (happened_at, domain, name, after_value, origin, reason)
      VALUES (?, 'admin', 'foyer.accueil', ?, 'accueil', 'accueil du foyer')
    `).run(stamp, etat);
  }
}

// L'envoi privé d'un membre du foyer neuf : allumer accueil_foyer, c'est demander qu'on lui écrive.
function ouvrirLEnvoiPrive(db, memberId, stamp) {
  db.prepare(`
    UPDATE hk_member_identity SET private_delivery_enabled = 1, updated_at = ?
    WHERE member_id = ? AND status != 'revoked' AND private_delivery_enabled = 0
  `).run(stamp, memberId);
}

function questionDeDate(db, { adminId, admin, debut, now }) {
  mettreMessage(db, {
    cle: `accueil:debut:${debut}`, memberId: adminId, fonction: FONCTION_ACCUEIL, now,
    texte: `Bonjour ${admin}.\nLe premier grand ménage est prévu la semaine du ${longDay(debut)}. ` +
      'Tu confirmes cette date ?',
    boutons: [{ id: 'hk:foyer:debut:oui', label: 'Oui' }, { id: 'hk:foyer:debut:non', label: 'Non' }]
  });
}

// Fait avancer l'accueil. Rejouer ne change rien et n'envoie rien de plus.
export function avancerAccueil(db, { now = new Date() } = {}) {
  if (!accueilOuvert(db) || !momentDEnvoi(db, now)) return { etat: ligneFoyer(db)?.etat ?? null };

  const stamp = horodatageParis(now);

  db.exec('BEGIN IMMEDIATE');

  try {
    let { etat, debut_le: debut } = ligneFoyer(db);
    const adminId = idAdministratrice(db);
    const admin = nomAdministratrice(db);
    const autres = membres(db).filter((m) => m.id !== adminId);

    // La base neuve n'a pas encore ses membres (bascule pas faite) : rien à faire.
    if (adminId === null || !membres(db).length) {
      db.exec('ROLLBACK');
      return { etat };
    }

    ouvrirLEnvoiPrive(db, adminId, stamp);

    if (etat === 'installation') {
      for (const membre of autres) {
        const aRepondu = tableExiste(db, 'cf_accord_journal') &&
          db.prepare('SELECT 1 FROM cf_accord_journal WHERE member_id = ? LIMIT 1').get(membre.id);

        ouvrirLEnvoiPrive(db, membre.id, stamp);

        if (!accordAllume(db) || aRepondu) continue;

        db.prepare("UPDATE fo_membres SET etat = 'accord demandé' WHERE foyer_id = 1 AND member_id = ? AND etat = 'accepté'")
          .run(membre.id);
        mettreMessage(db, {
          cle: `accueil:accord:${membre.id}`, memberId: membre.id, fonction: FONCTION_ACCUEIL, effet: 'accord', now,
          texte: `Bonjour ${membre.name}.\n` +
            TEXTE_DEMANDE.replace('Alex, qui administre', () => `${admin}, qui administre`),
          boutons: boutonsAccord()
        });
      }

      changerEtat(db, 'accords demandés', stamp);
      etat = 'accords demandés';
    }

    const attendus = membres(db).filter((m) => m.id !== adminId && m.etat === 'accord demandé');

    if (etat === 'accords demandés' && !attendus.length) {
      for (const membre of membres(db).filter((m) => m.id !== adminId && m.etat === 'accepté' && !m.intro_sent_at)) {
        mettreMessage(db, {
          cle: `accueil:presentation:${membre.id}`, memberId: membre.id, fonction: FONCTION_ACCUEIL,
          effet: 'presentation', now, texte: introText(membre.name, { administratrice: admin })
        });
      }

      if (debut) questionDeDate(db, { adminId, admin, debut, now });
    }

    db.exec('COMMIT');

    return { etat };
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }
}

// Bouton de la question de date. cle : « reponse:<identifiant du message> ».
export function repondreDebut(db, { oui, cle, adminId, now = new Date() }) {
  const foyer = ligneFoyer(db);
  const repondre = (texte) => mettreMessage(db, {
    cle, memberId: adminId, fonction: FONCTION_ACCUEIL, reponse: true, texte, now
  });

  if (!foyer || foyer.etat !== 'accords demandés') {
    repondre('C\'est déjà réglé.');
    return { fait: false };
  }

  if (!oui) {
    repondre('D\'accord, rien ne commence. La date se change depuis le PC, avec la commande debut.');
    return { fait: true, confirme: false };
  }

  db.exec('BEGIN IMMEDIATE');

  try {
    changerEtat(db, 'en service', horodatageParis(now));
    repondre(`C'est noté, le premier grand ménage est la semaine du ${longDay(foyer.debut_le)}.`);
    db.exec('COMMIT');
  } catch (erreur) {
    db.exec('ROLLBACK');
    throw erreur;
  }

  return { fait: true, confirme: true };
}

// Nouvelle date du premier grand ménage (tools/foyerAdmin.js), dans la transaction de l'appelant. L'ancre du cycle
// est reculée d'un rythme : le cycle suivant tombe sur la date choisie.
export function fixerDebut(db, { jour, now = new Date() }) {
  const refus = (motif, texte) => ({ fait: false, motif, texte });
  const foyer = ligneFoyer(db);
  const aujourdhui = jourParis(now);

  if (!foyer || foyer.etat === 'en service') return refus('en_service', 'Le foyer est déjà en service.');

  if (!estJour(jour) || !estDimanche(jour) || jour < aujourdhui) {
    return refus('date', 'La date doit être un dimanche à venir, au format AAAA-MM-JJ.');
  }

  if (db.prepare('SELECT 1 FROM tr_cycles WHERE dimanche >= ? AND fige_le IS NOT NULL').get(aujourdhui)) {
    return refus('cycle_fige', 'Un grand ménage à venir est déjà réparti.');
  }

  const regles = dernierInstantane(db)?.regles;
  const rythme = valeurAu(regles?.cycle?.rythme, jour);

  if (!rythme) return refus('regles', 'Les règles n\'ont pas encore été lues par l\'agent.');

  const stamp = horodatageParis(now);

  db.prepare('UPDATE fo_foyer SET debut_le = ?, mis_a_jour = ? WHERE foyer_id = 1').run(jour, stamp);
  db.prepare("INSERT OR REPLACE INTO fo_ancres (foyer_id, tache, ancre, depuis, cle, cree_le) VALUES (1, 'cycle', ?, ?, ?, ?)")
    .run(ajouterJours(jour, -rythme), aujourdhui, `debut:${jour}`, stamp);

  return { fait: true, debut: jour };
}
