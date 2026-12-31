// Effacement complet des données d'un membre, depuis le PC (E07 story 7.5, fonction effacement_complet).
//
//   node tools/effacementAdmin.js --db <base> --membre <prénom> --raison "..."
//   node tools/effacementAdmin.js --db <base> --membre <prénom> --raison "..." --apply --jeton <jeton>
//                                 --sauvegarde <copie de la base>
//
// - Aperçu par défaut : tout est fait dans une transaction annulée, les nombres et le jeton sont imprimés.
// - --apply exige la fonction effacement_complet allumée, le jeton de l'aperçu (il change si quelque chose a bougé
//   entre-temps), une raison et une sauvegarde vérifiée : une autre base, saine, qui contient chaque ligne qui va
//   être effacée ou changée.
// - La vraie base est refusée sans --vraie-base.
// - Tours, comptes et déclarations restent. Sorties JSON sans aucun texte ni numéro. Rien n'est envoyé.

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  clesDuMembre, completeErasureOn, effacerMembre, inventaireTechnique, viderJournalEcriture
} from '../src/dataErasure.js';
import { refuserVraieBase } from './toursABlanc.js';

const AVEC_VALEUR = {
  '--db': 'db', '--membre': 'membre', '--raison': 'raison', '--jeton': 'jeton', '--sauvegarde': 'sauvegarde'
};

class Usage extends Error {}

export function lireArguments(argv) {
  const options = { apply: false, vraieBase: false };

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') {
      options.apply = true;
    } else if (argv[i] === '--vraie-base') {
      options.vraieBase = true;
    } else if (argv[i] in AVEC_VALEUR) {
      i += 1;

      if (argv[i] === undefined) throw new Usage(`Valeur manquante pour ${argv[i - 1]}.`);

      options[AVEC_VALEUR[argv[i - 1]]] = argv[i];
    } else {
      throw new Usage(`Option inconnue : ${argv[i]}`);
    }
  }

  for (const requis of ['db', 'membre', 'raison']) {
    if (!options[requis]?.trim()) throw new Usage(`--${requis} est obligatoire.`);
  }

  if (options.apply && (!options.jeton || !options.sauvegarde)) {
    throw new Usage('--apply exige --jeton (celui de l\'aperçu) et --sauvegarde (une copie de la base).');
  }

  return options;
}

const present = (db, table) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
).get(table));

// Toutes les lignes que l'effacement supprime ou change de clé : identifiants seulement. Colonne d'identification
// par table.
const COLONNES = {
  hk_conversation_log: 'id', agent_turns: 'id', hk_tool_actions: 'action_key', wa_entree: 'message_id',
  agent_processed: 'message_key', wa_sortie: 'cle', hk_reminder_preferences: 'id', ob_delivery: 'delivery_key',
  nm_delivery: 'delivery_key', nm_delivery_variant: 'delivery_key'
};

function inventaire(db, memberId, now) {
  const keys = clesDuMembre(db, memberId);
  const lignes = present(db, 'hk_conversation_log')
    ? db.prepare(`SELECT id FROM hk_conversation_log
        WHERE scope = 'private' AND conversation_member_id = ? ORDER BY id`).all(memberId).map((r) => r.id)
    : [];
  const tours = present(db, 'agent_turns') && keys.length
    ? db.prepare(`SELECT id FROM agent_turns WHERE chat_key IN (${keys.map(() => '?').join(', ')}) ORDER BY id`)
      .all(...keys).map((r) => r.id)
    : [];

  return { hk_conversation_log: lignes, agent_turns: tours, ...inventaireTechnique(db, { memberId, keys, now }) };
}

function verifierSauvegarde(chemin, base, attendu) {
  let original;
  let copie;

  try {
    original = statSync(base);
    copie = statSync(chemin);
  } catch {
    throw new Error('Sauvegarde introuvable.');
  }

  if (original.ino === copie.ino && original.dev === copie.dev) {
    throw new Error('La sauvegarde est la base elle-même, il en faut une copie.');
  }

  let db;

  try {
    db = new DatabaseSync(chemin, { readOnly: true });

    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('abîmée');

    for (const [table, ids] of Object.entries(attendu)) {
      if (!ids.length) continue;

      const requete = db.prepare(`SELECT 1 FROM ${table} WHERE ${COLONNES[table]} = ?`);

      if (ids.some((id) => !requete.get(id))) throw new Error('incomplète');
    }
  } catch (erreur) {
    throw new Error(erreur.message === 'incomplète'
      ? 'La sauvegarde ne contient pas tout ce qui serait effacé : refais-la puis relance l\'aperçu.'
      : 'Sauvegarde illisible ou abîmée.');
  } finally {
    db?.close();
  }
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

    const membre = db.prepare('SELECT id, name FROM members WHERE name = ? COLLATE NOCASE').get(options.membre.trim());

    if (!membre) throw new Error('Membre inconnu.');

    const allumee = completeErasureOn(db);

    if (options.apply && !allumee) throw new Error('La fonction effacement_complet est éteinte, rien n\'est écrit.');
    if (options.apply && !present(db, 'cf_effacements')) {
      throw new Error('Le journal cf_effacements manque, lance d\'abord engine/fonctions_admin.py migrate --apply.');
    }

    db.exec('PRAGMA secure_delete = ON');
    db.exec('BEGIN IMMEDIATE');

    let resultat;

    try {
      const attendu = inventaire(db, membre.id, maintenant);
      const jeton = createHash('sha256').update(JSON.stringify([membre.id, attendu])).digest('hex').slice(0, 16);

      if (options.apply && options.jeton !== jeton) {
        throw new Error('Jeton différent : la base a changé depuis l\'aperçu, rien n\'est écrit.');
      }

      if (options.apply) verifierSauvegarde(options.sauvegarde, chemin, attendu);

      const { comptes } = effacerMembre(db, {
        memberId: membre.id, origine: 'admin', raison: options.raison, now: maintenant, transaction: false,
        simulation: !options.apply
      });

      db.exec(options.apply ? 'COMMIT' : 'ROLLBACK');
      resultat = {
        membre: membre.name, simulation: !options.apply, ecrit: options.apply, fonction_allumee: allumee, comptes,
        ...(options.apply ? {} : { jeton })
      };
    } catch (erreur) {
      try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
      throw erreur;
    }

    if (options.apply) viderJournalEcriture(db);

    return resultat;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${JSON.stringify(executer(process.argv.slice(2)), null, 2)}\n`);
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
