// Pilotage de l'agent proactif : qui est en « a_blanc ».
//
//   node tools/agentPilotage.js etat --db <base>
//   node tools/agentPilotage.js mode --cible <prénom|groupe> --etat <eteint|a_blanc> --db <base> [--apply]
//
// - etat : lecture seule. La fonction agent_proactif est-elle allumée, le mode de chaque destinataire, le nombre de
//   décisions journalisées.
// - mode : aperçu par défaut (rien n'est écrit) ; --apply écrit ag_pilotage, avec une ligne au journal d'audit.
//   « actif » n'est pas accepté : la boucle n'envoie jamais rien.
//
// Sorties JSON, erreurs en français. Les prénoms remplacent tout identifiant. Rien n'est envoyé.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { interrupteurs } from '../src/fonctions.js';

class Usage extends Error {}

const AVEC_VALEUR = { '--db': 'db', '--cible': 'cible', '--etat': 'etat' };
const ETATS = ['eteint', 'a_blanc'];
const INTERRUPTEUR = 'agent.proactive';

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!['etat', 'mode'].includes(commande)) throw new Usage('Commande attendue : etat ou mode.');

  const options = { commande, appliquer: false };

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--apply') {
      options.appliquer = true;
    } else if (reste[i] in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${reste[i - 1]}.`);

      options[AVEC_VALEUR[reste[i - 1]]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  if (!options.db) throw new Usage('Donne la base avec --db <fichier>.');

  if (commande === 'etat') {
    if (options.appliquer || options.cible || options.etat) throw new Usage('etat ne prend que --db.');
  } else {
    if (!options.cible) throw new Usage('Donne le destinataire avec --cible <prénom|groupe>.');
    if (options.etat === 'actif') {
      throw new Usage('« actif » n\'est pas accepté, la boucle n\'envoie rien. Choisis eteint ou a_blanc.');
    }
    if (!ETATS.includes(options.etat)) throw new Usage('Donne --etat eteint ou --etat a_blanc.');
  }

  return options;
}

const tablePresente = (db, nom) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));

function destinataires(db) {
  return [
    ...db.prepare('SELECT id, name FROM members WHERE active = 1 ORDER BY id').all()
      .map((m) => ({ cible: `m${m.id}`, nom: m.name })),
    { cible: 'groupe', nom: 'groupe' }
  ];
}

function modeDe(db, cible) {
  if (!tablePresente(db, 'ag_pilotage')) return 'eteint';

  return db.prepare('SELECT etat FROM ag_pilotage WHERE foyer_id = 1 AND cible = ?').get(cible)?.etat ?? 'eteint';
}

function fonctionAllumee(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR] === true;
  } catch {
    return false;
  }
}

function etat(db) {
  const tables = tablePresente(db, 'ag_pilotage') && tablePresente(db, 'ag_decisions');

  return {
    lecture_seule: true,
    fonction_agent_proactif: fonctionAllumee(db) ? 'allumée' : 'éteinte',
    tables_presentes: tables,
    destinataires: destinataires(db).map((d) => ({ nom: d.nom, mode: modeDe(db, d.cible) })),
    decisions_journalisees: tables ? db.prepare('SELECT COUNT(*) AS n FROM ag_decisions').get().n : 0,
    envois_par_la_boucle: 'aucun'
  };
}

function changer(db, options) {
  const demande = options.cible.toLocaleLowerCase('fr');
  const destinataire = destinataires(db).find((d) => d.nom.toLocaleLowerCase('fr') === demande);

  if (!destinataire) {
    throw new Usage(`Destinataire inconnu. Choix : ${destinataires(db).map((d) => d.nom).join(', ')}.`);
  }

  const avant = modeDe(db, destinataire.cible);
  const resultat = { destinataire: destinataire.nom, avant, apres: options.etat, applique: false };

  if (avant === options.etat) return { ...resultat, motif: 'inchangé' };

  if (!options.appliquer) return { ...resultat, motif: 'aperçu, rien écrit (ajoute --apply)' };

  if (!tablePresente(db, 'ag_pilotage')) {
    throw new Usage(
      'Table ag_pilotage absente. Lance d\'abord python3 engine/fonctions_admin.py migrate --apply.'
    );
  }

  const maintenant = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');

  try {
    db.prepare(`
      INSERT INTO ag_pilotage (foyer_id, cible, etat, mis_a_jour) VALUES (1, ?, ?, ?)
      ON CONFLICT(foyer_id, cible) DO UPDATE SET etat = excluded.etat, mis_a_jour = excluded.mis_a_jour
    `).run(destinataire.cible, options.etat, maintenant);

    if (tablePresente(db, 'hk_audit_log')) {
      db.prepare(`
        INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason)
        VALUES (?, 'admin', ?, ?, ?, 'agentPilotage', NULL, NULL)
      `).run(maintenant, `agent_pilotage:${destinataire.cible}`, avant, options.etat);
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { ...resultat, applique: true };
}

export function executer(argv) {
  const options = lireArguments(argv);
  const fichier = resolve(options.db);

  if (!existsSync(fichier)) throw new Usage('Base introuvable.');

  // Seul « mode --apply » ouvre en écriture.
  const db = new DatabaseSync(fichier, { readOnly: !(options.commande === 'mode' && options.appliquer) });

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    return options.commande === 'etat' ? etat(db) : changer(db, options);
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(executer(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.log(JSON.stringify({ erreur: error instanceof Usage ? error.message : `Échec (${error.name}).` }));
    process.exitCode = error instanceof Usage ? 2 : 1;
  }
}
