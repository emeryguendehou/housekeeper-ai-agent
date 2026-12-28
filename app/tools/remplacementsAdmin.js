// Administration de la recherche d'un remplaçant (E04 tranches T3 et T4).
//
//   node tools/remplacementsAdmin.js apercu --db <base>
//   node tools/remplacementsAdmin.js retour --db <base> [--appliquer]
//   node tools/remplacementsAdmin.js demander --db <copie> --par <prénom> --tache <aspirateur|volets|textiles|bathroom|kitchen|common|toilets|vacuum_deep|mop> --le AAAA-MM-JJ [--heure HH:MM] [--jour AAAA-MM-JJ]
//   node tools/remplacementsAdmin.js repondre --db <copie> --par <prénom> --reponse <oui|non> --le AAAA-MM-JJ [--heure HH:MM] [--groupe] [--demande <numéro>]
//   node tools/remplacementsAdmin.js annuler --db <copie> --par <prénom> --le AAAA-MM-JJ [--heure HH:MM] [--demande <numéro>]
//   node tools/remplacementsAdmin.js avancer --db <copie> --le AAAA-MM-JJ [--heure HH:MM]
//   node tools/remplacementsAdmin.js partir --db <copie> --le AAAA-MM-JJ [--heure HH:MM]
//   node tools/remplacementsAdmin.js entretien --db <copie> --le AAAA-MM-JJ [--heure HH:MM]
//
// - apercu : lecture seule. Les fonctions remplacants et remplacants_grand_menage sont-elles allumées, les recherches
//   (prénoms, tâche, jour, origine, étape, réponses ; une recherche de volontaire pour une tâche restante du grand
//   ménage n'a ni demandeur ni tour), les tours confiés à un remplaçant, les messages prévus ou envoyés. N'écrit rien.
// - retour : retour arrière de niveau 1. Écarte les messages prévus de la recherche (statut « skipped », jamais
//   supprimés), annule les recherches en cours (statut « annulé », jamais supprimées) et rend à leur titulaire les
//   tours confiés dont le rappel n'est pas parti (journal « annule: »). À lancer APRÈS avoir éteint la fonction
//   remplacants. Simulation par défaut : la transaction est annulée et le résultat imprimé ; --appliquer écrit.
// - demander, repondre, annuler, avancer, partir, entretien : essais SUR UNE COPIE seulement (la fonction
//   remplacants doit être allumée sur la copie). Les trois premiers passent par les mêmes outils privés que l'agent
//   (mêmes refus, mêmes textes) avec l'identité donnée par --par et l'horloge donnée par --le et --heure (10:00 par
//   défaut) ; --groupe fait répondre dans le groupe. avancer lance une passe de la recherche à cet instant (délai
//   dépassé, passage au groupe, fin). partir marque « envoyés » les messages prévus dont l'heure est venue, comme
//   le ferait le transport (sans rien envoyer). entretien lance l'entretien des tours à cet instant. Les tâches du
//   grand ménage se demandent avec leur code (fonction remplacants_grand_menage allumée sur la copie) ; une passe
//   avancer ouvre, le dimanche du cycle à partir de 10 h, la recherche des tâches restantes à deux présents.
// - La base donnée est refusée si c'est la vraie (chemin ou identifiant de fichier), sauf apercu et retour avec
//   --vraie-base (le retour arrière de niveau 1, après avoir éteint la fonction remplacants ; sauvegarde faite).
//
// Sorties JSON, erreurs en français. Les prénoms remplacent tout identifiant. Rien n'est envoyé.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

import { parisTimestamp } from '../src/completionFlow.js';
import { executeHouseholdTool, initializeHouseholdTools } from '../src/householdTools.js';
import {
  avancerRemplacements, demandesEnCours, remplacantsAllumes, remplacantsGrandMenageAllumes, retourRemplacements
} from '../src/remplacements.js';
import { entretenir } from '../src/tours/entretien.js';
import { horodatageParis } from '../src/tours/importBascule.js';
import { dernierInstantane } from '../src/tours/instantane.js';
import { estJour } from '../src/tours/jours.js';
import { etatBascule } from '../src/tours/lecture.js';
import { refuserVraieBase } from './toursABlanc.js';

class Usage extends Error {}

const AVEC_VALEUR = {
  '--db': 'db', '--par': 'par', '--tache': 'tache', '--le': 'le', '--heure': 'heure', '--jour': 'jour',
  '--reponse': 'reponse', '--demande': 'demande'
};
const COMMANDES = ['apercu', 'retour', 'demander', 'repondre', 'annuler', 'avancer', 'partir', 'entretien'];
const ESSAIS = ['demander', 'repondre', 'annuler', 'avancer', 'partir', 'entretien'];

export function lireArguments(argv) {
  const [commande, ...reste] = argv;

  if (!COMMANDES.includes(commande)) throw new Usage(`Commande attendue : ${COMMANDES.join(', ')}.`);

  const options = { commande, appliquer: false, groupe: false };

  for (let i = 0; i < reste.length; i += 1) {
    if (reste[i] === '--appliquer') {
      options.appliquer = true;
    } else if (reste[i] === '--vraie-base') {
      options.vraieBase = true;
    } else if (reste[i] === '--groupe') {
      options.groupe = true;
    } else if (reste[i] in AVEC_VALEUR) {
      i += 1;

      if (reste[i] === undefined) throw new Usage(`Valeur manquante pour ${reste[i - 1]}.`);

      options[AVEC_VALEUR[reste[i - 1]]] = reste[i];
    } else {
      throw new Usage(`Option inconnue : ${reste[i]}`);
    }
  }

  if (!options.db) throw new Usage('--db est obligatoire.');
  if (options.vraieBase && !['apercu', 'retour'].includes(commande)) {
    throw new Usage('--vraie-base est réservé à apercu et retour (le retour arrière de niveau 1).');
  }
  if (commande === 'apercu' && options.appliquer) throw new Usage("apercu n'écrit rien : --appliquer est refusé.");
  if (options.groupe && commande !== 'repondre') throw new Usage('--groupe ne sert qu à repondre.');

  if (ESSAIS.includes(commande)) {
    if (options.appliquer) throw new Usage(`${commande} écrit toujours dans la copie : --appliquer n'existe pas pour cette commande.`);
    if (!estJour(options.le ?? '')) throw new Usage('--le est obligatoire (AAAA-MM-JJ).');
    if (options.heure !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(options.heure)) throw new Usage('--heure doit être HH:MM.');
  }

  if (['demander', 'repondre', 'annuler'].includes(commande) && !options.par) throw new Usage('--par est obligatoire (un prénom du foyer).');
  if (commande === 'demander' && !options.tache) throw new Usage('--tache est obligatoire.');
  if (commande === 'demander' && options.jour !== undefined && !estJour(options.jour)) throw new Usage('--jour doit être AAAA-MM-JJ.');
  if (commande === 'repondre' && !['oui', 'non'].includes(options.reponse)) throw new Usage('--reponse est obligatoire (oui ou non).');
  if (options.demande !== undefined && !/^[1-9]\d*$/.test(options.demande)) throw new Usage('--demande doit être un numéro.');

  return options;
}

// L'instant de Paris à ce jour et cette heure (heure d'hiver ou d'été selon la date).
export function instantParis(jour, heure = '10:00') {
  for (const decalage of ['+01:00', '+02:00']) {
    const instant = new Date(`${jour}T${heure}:00${decalage}`);

    if (parisTimestamp(instant).startsWith(`${jour}T${heure}:`)) return instant;
  }

  return new Date(`${jour}T${heure}:00+01:00`);
}

function essaiOutil(db, options) {
  initializeHouseholdTools(db);

  const empreinte = createHash('sha256').update(JSON.stringify(options)).digest('hex').slice(0, 12);
  const contexte = {
    memberName: options.par,
    ownerJid: '33600000000@s.whatsapp.net',
    messageKey: `admin:${options.commande}:${empreinte}`,
    isGroup: options.groupe,
    groupWriteAllowed: options.groupe,
    writeEnabled: true,
    now: instantParis(options.le, options.heure)
  };

  if (options.commande === 'demander') {
    const args = { task: options.tache };

    if (options.jour !== undefined) args.day = options.jour;

    return executeHouseholdTool(db, 'ask_replacement', args, contexte);
  }

  const args = options.demande === undefined ? {} : { request_id: Number(options.demande) };

  if (options.commande === 'repondre') return executeHouseholdTool(db, 'answer_replacement_request', { answer: options.reponse, ...args }, contexte);

  return executeHouseholdTool(db, 'cancel_replacement_request', args, contexte);
}

const nom = (db, id) => (id === null || id === undefined ? null : db.prepare('SELECT name FROM members WHERE id = ?').get(id)?.name ?? null);

function apercu(db) {
  const demandes = db.prepare('SELECT * FROM rp_demandes ORDER BY id').all().map((demande) => {
    const reponses = db.prepare('SELECT membre_id, reponse, canal FROM rp_reponses WHERE demande_id = ? ORDER BY id').all(demande.id)
      .map((reponse) => ({ membre: nom(db, reponse.membre_id), reponse: reponse.reponse, canal: reponse.canal }));
    const tour = db.prepare('SELECT cle, jour, etat, titulaire_id FROM tr_tours WHERE id = ?').get(demande.tour_id);
    const cycle = demande.cycle_id === null || demande.cycle_id === undefined
      ? null
      : db.prepare('SELECT dimanche, echeance FROM tr_cycles WHERE id = ?').get(demande.cycle_id);

    return {
      numero: Number(demande.id),
      tache: demande.tache,
      jour: tour?.jour ?? cycle?.echeance ?? null,
      origine: demande.origine,
      demandeur: nom(db, demande.demandeur_id),
      destinataires: JSON.parse(demande.destinataires_json).map((id) => nom(db, id)),
      etat: demande.etat,
      motif_fin: demande.motif_fin,
      choisi: nom(db, demande.choisi_id),
      titulaire_du_tour: tour ? nom(db, tour.titulaire_id) : null,
      etat_du_tour: tour?.etat ?? null,
      reponses
    };
  });
  const messages = db.prepare(`
    SELECT kind, member_id, delivery_day, not_before, status, status_reason FROM ob_delivery
    WHERE obligation = 'replacement' ORDER BY delivery_key
  `).all().map((ligne) => ({
    type: ligne.kind, pour: ligne.member_id === null ? 'groupe' : nom(db, ligne.member_id), jour: ligne.delivery_day,
    depuis: ligne.not_before, statut: ligne.status_reason ? `${ligne.status}, ${ligne.status_reason}` : ligne.status
  }));

  return {
    fonction_allumee: remplacantsAllumes(db),
    fonction_grand_menage_allumee: remplacantsGrandMenageAllumes(db),
    en_cours: demandesEnCours(db).length,
    demandes,
    messages
  };
}

export function executer(argv, maintenant = new Date()) {
  const options = lireArguments(argv);
  const chemin = options.vraieBase ? resolve(options.db) : refuserVraieBase(options.db);

  if (options.vraieBase && !existsSync(chemin)) throw new Usage('Base introuvable.');

  const db = new DatabaseSync(chemin);

  try {
    db.exec('PRAGMA busy_timeout = 5000');

    if (!etatBascule(db).actif) {
      throw new Error("La bascule n'est pas active : la recherche d'un remplaçant n'a de sens qu'après la bascule des tours.");
    }

    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('rp_demandes', 'rp_reponses')").get().n;

    if (tables !== 2) throw new Error("Les tables de la recherche d'un remplaçant manquent : lance d'abord la migration des fonctions.");

    if (options.commande === 'apercu') return { commande: 'apercu', ecrit: false, ...apercu(db) };

    if (['demander', 'repondre', 'annuler'].includes(options.commande)) {
      return { commande: options.commande, ecrit: true, resultat: essaiOutil(db, options) };
    }

    const instant = instantParis(options.le ?? '2000-01-01', options.heure);
    const stamp = parisTimestamp(instant);

    if (options.commande === 'avancer' || options.commande === 'entretien') {
      const regles = dernierInstantane(db)?.regles;

      if (!regles) throw new Error('Aucun instantané des règles dans cette copie.');

      if (options.commande === 'entretien') {
        return { commande: 'entretien', ecrit: true, resultat: entretenir(db, { regles, jour: options.le, maintenant: stamp }) };
      }

      return { commande: 'avancer', ecrit: true, resultat: avancerRemplacements(db, { regles, maintenant: stamp }) };
    }

    if (options.commande === 'partir') {
      // Comme le transport : tout message prévu pour ce jour ou avant, dont l'heure est passée, est marqué envoyé.
      const heure = options.heure ?? '10:00';
      const lignes = db.prepare(`
        SELECT delivery_key FROM ob_delivery
        WHERE obligation = 'replacement' AND status = 'planned' AND (delivery_day < ? OR (delivery_day = ? AND not_before <= ?))
      `).all(options.le, options.le, heure);

      for (const ligne of lignes) {
        db.prepare("UPDATE ob_delivery SET status = 'sent', sent_at = ?, updated_at = ? WHERE delivery_key = ? AND status = 'planned'")
          .run(instant.toISOString(), instant.toISOString(), ligne.delivery_key);
      }

      return { commande: 'partir', ecrit: true, messages_marques_envoyes: lignes.length };
    }

    db.exec('BEGIN IMMEDIATE');

    try {
      const resultat = retourRemplacements(db, { stamp: horodatageParis(maintenant) });

      db.exec(options.appliquer ? 'COMMIT' : 'ROLLBACK');

      return {
        commande: 'retour', simulation: !options.appliquer, ecrit: options.appliquer,
        fonction_encore_allumee: remplacantsAllumes(db), ...resultat
      };
    } catch (erreur) {
      try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
      throw erreur;
    }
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
