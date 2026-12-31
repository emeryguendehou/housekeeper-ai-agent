// Le foyer depuis le PC (E06 stories 6.4 et 6.5) : l'administratrice, les arrivées, les départs, la date de début.
//
//   node tools/foyerAdmin.js etat --db <base>
//   node tools/foyerAdmin.js arrivee --db <base> --prenom <prénom> [--numero <+33...>]
//   node tools/foyerAdmin.js depart --db <base> --prenom <prénom> [--successeur <prénom>]
//   node tools/foyerAdmin.js administratrice --db <base> --prenom <prénom>
//   node tools/foyerAdmin.js debut --db <base> --jour <AAAA-MM-JJ>
//
// - Aperçu par défaut : tout est fait dans une transaction annulée. --apply écrit.
// - arrivee, depart et administratrice demandent la fonction arrivees_departs pour écrire, debut la fonction
//   accueil_foyer. Lancer la commande avec --apply est le oui de l'administratrice.
// - La vraie base est refusée sans --vraie-base.
// - Les tables de schema/e06.sql encore absentes (l'agent les crée à son démarrage) sont créées dans la même
//   transaction, donc annulées avec l'aperçu.
// - Aucun numéro affiché. Rien n'est envoyé ici : l'agent en marche envoie les messages écrits.

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { fixerDebut } from '../src/accueilFoyer.js';
import { viderJournalEcriture } from '../src/dataErasure.js';
import { schemaFile } from '../src/fonctions.js';
import { idAdministratrice, ligneFoyer, nomAdministratrice } from '../src/foyer.js';
import { fonctionOuverte, tableExiste } from '../src/foyerMessages.js';
import {
  FONCTION_MOUVEMENTS, appliquerArrivee, appliquerDepart, membresDuFoyer, resumeDeLArrivee, resumeDuDepart
} from '../src/mouvementsMembres.js';
import { horodatageParis } from '../src/tours/importBascule.js';
import { refuserVraieBase } from './toursABlanc.js';

const COMMANDES = Object.freeze(['etat', 'arrivee', 'depart', 'administratrice', 'debut']);
const AVEC_VALEUR = {
  '--db': 'db', '--prenom': 'prenom', '--numero': 'numero', '--successeur': 'successeur', '--jour': 'jour'
};
const REQUIS = Object.freeze({
  etat: [], arrivee: ['prenom'], depart: ['prenom'], administratrice: ['prenom'], debut: ['jour']
});

class Usage extends Error {}

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!COMMANDES.includes(commande)) throw new Usage(`Commande attendue : ${COMMANDES.join(', ')}.`);

  const options = { commande, apply: false, vraieBase: false };

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--apply') {
      options.apply = true;
    } else if (reste[i] === '--vraie-base') {
      options.vraieBase = true;
    } else if (reste[i] in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${reste[i - 1]}.`);

      options[AVEC_VALEUR[reste[i - 1]]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  for (const requis of ['db', ...REQUIS[commande]]) {
    if (!options[requis]?.trim()) throw new Usage(`--${requis} est obligatoire.`);
  }

  return options;
}

// Format international, chiffres seuls après nettoyage.
function contactDe(numero) {
  if (numero === undefined) return null;

  const chiffres = numero.replace(/[\s.()-]/g, '').replace(/^\+/, '').replace(/^00/, '');

  if (!/^[1-9]\d{7,14}$/.test(chiffres)) throw new Usage('Numéro au format international attendu, par exemple +33...');

  return `${chiffres}@s.whatsapp.net`;
}

function membreNomme(db, prenom) {
  return membresDuFoyer(db).find((m) => m.name.toLocaleLowerCase('fr-FR') === prenom.trim().toLocaleLowerCase('fr-FR'));
}

function etat(db) {
  const foyer = ligneFoyer(db);
  const attente = tableExiste(db, 'fo_mouvements')
    ? db.prepare("SELECT id, genre, member_id, contact, detecte_le FROM fo_mouvements WHERE etat = 'à confirmer' ORDER BY id").all()
    : [];

  return {
    administratrice: nomAdministratrice(db),
    foyer: foyer ? { etat: foyer.etat, debut: foyer.debut_le, donnees_au_depart: foyer.donnees_au_depart } : null,
    membres: membresDuFoyer(db).map((m) => ({ prenom: m.name, etat: m.etat })),
    en_attente: attente.map((a) => ({
      id: a.id,
      genre: a.genre,
      detecte_le: a.detecte_le,
      ...(a.member_id ? { prenom: db.prepare('SELECT name FROM members WHERE id = ?').get(a.member_id)?.name } : {}),
      ...(a.contact ? { numero_fini_par: JSON.parse(a.contact).numero?.split('@')[0].slice(-4) ?? null } : {})
    })),
    fonctions: Object.fromEntries(['accueil_foyer', FONCTION_MOUVEMENTS, 'accord', 'effacement_complet', 'regles_source_unique', 'absences']
      .map((nom) => [nom, fonctionOuverte(db, nom)]))
  };
}

function mouvementOuvert(db, genre, critere) {
  return db.prepare("SELECT id, member_id, contact FROM fo_mouvements WHERE genre = ? AND etat = 'à confirmer'")
    .all(genre).find(critere)?.id ?? null;
}

// Tours changés, sans identifiant : { tache, jour, de, vers }.
function tours(db, effets) {
  const nom = (id) => (id === null ? null : db.prepare('SELECT name FROM members WHERE id = ?').get(id)?.name);

  return effets.map((e) => ({ tache: e.tache, jour: e.jour, de: nom(e.de), vers: nom(e.vers) }));
}

function messages(db, depuis) {
  return db.prepare(`
    SELECT m.name AS pour, f.texte FROM fo_messages f JOIN members m ON m.id = f.member_id WHERE f.id > ? ORDER BY f.id
  `).all(depuis).map((ligne) => ({ pour: ligne.pour, texte: ligne.texte.replace(/finit par \d+/, 'finit par ****') }));
}

function commandes(db, options, maintenant) {
  if (options.commande === 'arrivee') {
    const contact = contactDe(options.numero);
    const mouvementId = contact
      ? mouvementOuvert(db, 'arrivée', (ligne) => JSON.parse(ligne.contact).numero === contact)
      : null;
    const resultat = appliquerArrivee(db, {
      prenom: options.prenom, contact, mouvementId, origine: 'pc', now: maintenant
    });

    return resultat.fait
      ? { fait: true, prenom: resultat.prenom, resume: resumeDeLArrivee(resultat), tours: tours(db, resultat.effets) }
      : resultat;
  }

  if (options.commande === 'depart') {
    const membre = membreNomme(db, options.prenom);
    const successeur = options.successeur ? membreNomme(db, options.successeur) : null;

    if (options.successeur && !successeur) return { fait: false, motif: 'successeur_invalide', texte: 'Successeur inconnu.' };

    const resultat = appliquerDepart(db, {
      memberId: membre?.id ?? 0, successeurId: successeur?.id ?? null,
      mouvementId: membre ? mouvementOuvert(db, 'départ', (ligne) => ligne.member_id === membre.id) : null,
      origine: 'pc', now: maintenant, simulation: !options.apply
    });

    return resultat.fait
      ? {
        fait: true, prenom: resultat.prenom, resume: resumeDuDepart(db, resultat), donnees: resultat.donnees,
        effacement_allume: resultat.effacementAllume, tours: tours(db, resultat.effets),
        ...(resultat.comptes ? { comptes_effaces: resultat.comptes } : {})
      }
      : resultat;
  }

  if (options.commande === 'administratrice') {
    const membre = membreNomme(db, options.prenom);

    if (!membre) return { fait: false, motif: 'membre_inconnu', texte: 'Membre inconnu.' };

    const stamp = horodatageParis(maintenant);
    const avant = idAdministratrice(db);

    db.prepare(`
      INSERT INTO fo_foyer (foyer_id, administratrice_id, etat, cree_le, mis_a_jour) VALUES (1, ?, 'en service', ?, ?)
      ON CONFLICT (foyer_id) DO UPDATE SET administratrice_id = excluded.administratrice_id, mis_a_jour = excluded.mis_a_jour
    `).run(membre.id, stamp, stamp);

    if (tableExiste(db, 'hk_audit_log')) {
      db.prepare(`
        INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, reason)
        VALUES (?, 'admin', 'foyer.administratrice', ?, ?, 'pc', 'commande foyerAdmin')
      `).run(stamp, avant === null ? null : `membre:${avant}`, `membre:${membre.id}`);
    }

    return { fait: true, administratrice: membre.name };
  }

  return fixerDebut(db, { jour: options.jour, now: maintenant });
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? options.db : refuserVraieBase(options.db);

  try {
    statSync(chemin);
  } catch {
    throw new Error('Base introuvable.');
  }

  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (options.commande === 'etat') return { commande: 'etat', ...etat(db) };

    const fonction = options.commande === 'debut' ? 'accueil_foyer' : FONCTION_MOUVEMENTS;

    if (options.apply && !fonctionOuverte(db, fonction)) {
      throw new Error(`La fonction ${fonction} est éteinte, rien n'est écrit.`);
    }

    db.exec('PRAGMA secure_delete = ON');
    db.exec('BEGIN IMMEDIATE');

    let resultat;

    try {
      db.exec(readFileSync(join(dirname(schemaFile()), 'e06.sql'), 'utf8'));

      const dernier = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM fo_messages').get().id;
      const fait = commandes(db, options, maintenant);
      const ecrit = options.apply && fait.fait !== false;
      const aEnvoyer = messages(db, dernier);

      db.exec(ecrit ? 'COMMIT' : 'ROLLBACK');
      resultat = {
        commande: options.commande, simulation: !options.apply, ecrit, ...fait,
        ...(aEnvoyer.length ? { messages: aEnvoyer } : {})
      };
    } catch (erreur) {
      try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
      throw erreur;
    }

    if (resultat.ecrit && resultat.donnees === 'effacées') viderJournalEcriture(db);

    return resultat;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const resultat = executer(process.argv.slice(2));

    process.stdout.write(`${JSON.stringify(resultat, null, 2)}\n`);
    if (resultat.fait === false) process.exitCode = 1;
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
