// Calcul des tours à blanc (E01 story 1.2) : lit les règles, les membres et les
// cycles déjà posés, calcule les cycles à venir et les tours du quotidien, et les
// imprime. Aucun message n'est envoyé.
//
//   node tools/toursABlanc.js --db <copie.sqlite> --le AAAA-MM-JJ [--bascule AAAA-MM-JJ]
//        [--ancien ancien.json] [--avenir 3] [--json] [--ecrire-copie]
//        [--regles-base f.yaml] [--regles-foyer f.yaml] [--schema f.json]
//
// - La base donnée doit être une COPIE : le chemin et l'identifiant de fichier de
//   data/housekeeper.sqlite sont refusés. Sans --ecrire-copie la base est ouverte en
//   lecture seule (PRAGMA query_only) et rien n'y est écrit.
// - Avec --ecrire-copie, seule la copie reçoit les tables neuves, les membres du foyer,
//   l'instantané des règles et l'import des cycles déjà posés, sans doublon.
// - --ancien : le JSON de scripts/ancien_plan.py (cycles posés, passages, comparaison).
//
// Codes de sortie : 0 tout est bon, 1 un cycle figé n'a pas de tours, 2 usage ou erreur,
// 3 une comparaison avec l'ancien moteur diffère.

import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { appliquerSchema } from '../src/fonctions.js';
import { prochainTitulaire, toursPrevus } from '../src/tours/comptes.js';
import {
  ecrireImport, lireAbsences, lireMembres, lireTours, prenomsDesMembres, toursImportes
} from '../src/tours/donnees.js';
import { GENRE } from '../src/tours/etats.js';
import { calculerTours } from '../src/tours/gel.js';
import { mettreAJourInstantane } from '../src/tours/instantane.js';
import { ajouterJours, cyclesJusqua, estJour } from '../src/tours/jours.js';
import { lireRegles } from '../src/tours/regles.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const DEFAUT = {
  base: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'base.yaml') : resolve(ICI, '../regles/base.yaml'),
  foyer: process.env.HOUSEKEEPER_REGLES_FOYER ?? resolve(ICI, '../config/regles-foyer.yaml'),
  schema: process.env.HOUSEKEEPER_REGLES_DIR
    ? resolve(process.env.HOUSEKEEPER_REGLES_DIR, 'schema/regles-v1.schema.json')
    : resolve(ICI, '../regles/schema/regles-v1.schema.json')
};
const CANDIDATES_VRAIE_BASE = [
  resolve(ICI, '../data/housekeeper.sqlite'),
  resolve(ICI, '../../data/housekeeper.sqlite'),
  '/app/data/housekeeper.sqlite',
  '/data/housekeeper.sqlite'
];
const OPTIONS_AVEC_VALEUR = {
  '--db': 'db', '--le': 'le', '--bascule': 'bascule', '--ancien': 'ancien', '--avenir': 'avenir',
  '--regles-base': 'base', '--regles-foyer': 'foyer', '--schema': 'schema'
};
const OPTIONS_DRAPEAU = { '--json': 'json', '--ecrire-copie': 'ecrireCopie' };

class Usage extends Error {}

export function lireArguments(argv) {
  const options = { avenir: 3, ...DEFAUT, json: false, ecrireCopie: false };

  for (let i = 0; i < argv.length; i += 1) {
    const cle = argv[i];

    if (cle in OPTIONS_DRAPEAU) {
      options[OPTIONS_DRAPEAU[cle]] = true;
    } else if (cle in OPTIONS_AVEC_VALEUR) {
      i += 1;

      if (argv[i] === undefined) throw new Usage(`Valeur manquante pour ${cle}.`);

      options[OPTIONS_AVEC_VALEUR[cle]] = argv[i];
    } else {
      throw new Usage(`Option inconnue : ${cle}`);
    }
  }

  if (!options.db) throw new Usage('--db est obligatoire (une copie de la base).');
  if (!estJour(options.le)) throw new Usage('--le est obligatoire (AAAA-MM-JJ).');

  options.bascule ??= options.le;
  options.avenir = Number(options.avenir);

  if (!estJour(options.bascule)) throw new Usage('--bascule doit être un jour AAAA-MM-JJ.');
  if (!Number.isInteger(options.avenir) || options.avenir < 0) throw new Usage('--avenir doit être un entier.');

  return options;
}

// Refuse la vraie base : par le nom du fichier et par son identifiant (un lien ou un
// autre chemin vers le même fichier est refusé aussi).
export function refuserVraieBase(chemin) {
  const cible = resolve(chemin);
  let stat;

  try {
    stat = statSync(cible);
  } catch {
    throw new Usage('Base introuvable.');
  }

  if (/(^|[\\/])data[\\/]housekeeper\.sqlite(-wal|-shm)?$/.test(cible)) {
    throw new Usage("Refus : c'est la vraie base. Lance cet outil sur une copie.");
  }

  for (const candidate of CANDIDATES_VRAIE_BASE) {
    try {
      const autre = statSync(candidate);

      if (autre.ino === stat.ino && autre.dev === stat.dev) {
        throw new Usage("Refus : c'est la vraie base. Lance cet outil sur une copie.");
      }
    } catch (erreur) {
      if (erreur instanceof Usage) throw erreur;
    }
  }

  return cible;
}

function comparer(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function comparaisons({ regles, membres, tours, ancien, resultat, le }) {
  const sortie = { generateur: [], volets: { jours: 0, differences: [] }, textiles: { jours: 0, differences: [] } };

  for (const reference of ancien.generateur ?? []) {
    const cycle = resultat.cycles.find((ligne) => ligne.dimanche === reference.dimanche);
    const calcule = cycle?.repartition ?? null;

    // Un cycle au-delà de l'horizon demandé (--avenir) n'est pas calculé : il n'est pas comparé.
    if (!cycle) {
      sortie.generateur.push({ dimanche: reference.dimanche, identique: null, differences: [], nonCompare: true });
      continue;
    }

    const differences = Object.keys(reference.repartition)
      .filter((tache) => calcule?.[tache] !== reference.repartition[tache])
      .map((tache) => ({ tache, ancien: reference.repartition[tache], nouveau: calcule?.[tache] ?? null }));

    sortie.generateur.push({ dimanche: reference.dimanche, identique: differences.length === 0, differences });
  }

  for (const [jour, titulaire] of Object.entries(ancien.volets ?? {})) {
    const nouveau = prochainTitulaire({ regles, tache: 'volets', jour, membres, tours: [], le }).titulaire;

    sortie.volets.jours += 1;

    if (nouveau !== titulaire) sortie.volets.differences.push({ jour, ancien: titulaire, nouveau });
  }

  const jours = Object.keys(ancien.textiles ?? {}).sort();

  if (jours.length) {
    const fin = ajouterJours(jours[jours.length - 1], 1);
    const cycles = cyclesJusqua(regles, ajouterJours(fin, 30)).map((cycle) => ({ dimanche: cycle.dimanche }));
    const nouveaux = Object.fromEntries(toursPrevus({
      regles, tache: 'textiles', depuis: le, jours: Math.max(1, (new Date(fin) - new Date(le)) / 86_400_000),
      membres, tours: [], cycles
    }).map((tour) => [tour.jour, tour.titulaire]));

    sortie.textiles.jours = jours.length;

    for (const jour of new Set([...jours, ...Object.keys(nouveaux)])) {
      const attendu = ancien.textiles[jour] ?? null;
      const obtenu = nouveaux[jour] ?? null;

      if (attendu !== obtenu && jour <= jours[jours.length - 1]) {
        sortie.textiles.differences.push({ jour, ancien: attendu, nouveau: obtenu });
      }
    }
  }

  void tours;

  return sortie;
}

function ligneCycle(cycle) {
  const marque = cycle.importe ? 'importé' : cycle.fige ? 'figé' : 'proposé';
  const taches = cycle.repartition
    ? Object.entries(cycle.repartition).map(([tache, titulaire]) => `${tache}=${titulaire}`).join(' ')
    : (cycle.raison ?? 'aucune répartition');

  return `  ${cycle.dimanche} échéance ${cycle.echeance} rythme ${cycle.rythme} gel ${cycle.gel} (${marque}) ${taches}`;
}

export function texte(rapport) {
  const lignes = [
    `Tours à blanc au ${rapport.le} (bascule ${rapport.bascule})`,
    `Règles ${rapport.regles.empreinte.slice(0, 12)} (base ${rapport.regles.fichiers.base}, foyer ${rapport.regles.fichiers.foyer})`,
    `Membres (${rapport.sourceMembres}) ${rapport.membres.join(', ')}`,
    `Cycles (source ${rapport.sourceTours})`,
    ...rapport.cycles.map(ligneCycle),
    'Quotidien'
  ];

  for (const [tache, ligne] of Object.entries(rapport.quotidien)) {
    const p = ligne.prochain.titulaire || !ligne.prevus.length
      ? ligne.prochain
      : { ...ligne.prochain, ...ligne.prevus[0] };
    const quand = p.jour ? ` le ${p.jour}` : '';
    const detail = p.mode === 'compte'
      ? ` comptes ${JSON.stringify(p.comptes)}`
      : p.mode === 'equilibre' && p.fenetre ? ` fenêtre ${p.fenetre.debut} à ${p.fenetre.fin}` : '';

    lignes.push(`  ${tache} (${p.mode}) prochain ${p.titulaire ?? 'aucun'}${quand}${detail}`);
  }

  lignes.push('Retards');

  for (const [tache, liste] of Object.entries(rapport.retards)) {
    lignes.push(`  ${tache} ${liste.length ? liste.map((r) => `${r.membre} ${r.retard}`).join(', ') : 'aucun'}`);
  }

  lignes.push('Écarts entre membres pour le grand ménage');

  for (const [tache, info] of Object.entries(rapport.ecarts)) lignes.push(`  ${tache} écart ${info.ecart}`);

  if (rapport.comparaison) {
    const c = rapport.comparaison;

    lignes.push('Comparaison avec l ancien moteur');

    for (const ligne of c.generateur) {
      const etat = ligne.nonCompare ? 'non comparé (au-delà de --avenir)'
        : ligne.identique ? 'identique' : `différent ${JSON.stringify(ligne.differences)}`;

      lignes.push(`  cycle ${ligne.dimanche} ${etat}`);
    }

    lignes.push(`  volets sur ${c.volets.jours} jours ${c.volets.differences.length ? `${c.volets.differences.length} écarts` : 'identiques'}`);
    lignes.push(`  textiles sur ${c.textiles.jours} samedis ${c.textiles.differences.length ? `${c.textiles.differences.length} écarts` : 'identiques'}`);
  }

  lignes.push(`Lacunes ${rapport.lacunes.length ? JSON.stringify(rapport.lacunes) : 'aucune'}`);
  lignes.push(`Code de sortie ${rapport.code}`);

  return `${lignes.join('\n')}\n`;
}

export async function executer(argv) {
  const options = lireArguments(argv);
  const chemin = refuserVraieBase(options.db);
  const db = new DatabaseSync(chemin);

  try {
    if (!options.ecrireCopie) db.exec('PRAGMA query_only = ON');

    const ancien = options.ancien ? JSON.parse(readFileSync(options.ancien, 'utf8')) : null;
    const lecture = lireRegles({
      baseFile: options.base, foyerFile: options.foyer, schemaFile: options.schema,
      prenoms: prenomsDesMembres(db)
    });

    if (!lecture.ok) {
      const erreur = new Error(`Règles invalides ${JSON.stringify(lecture.erreurs)}`);

      erreur.code = 'regles';
      throw erreur;
    }

    const { membres, source: sourceMembres } = lireMembres(db, ancien?.membres ?? []);
    let tours = lireTours(db);
    let sourceTours = 'tr_tours';

    if (!tours.some((tour) => tour.genre === GENRE.GRAND_MENAGE)) {
      if (!ancien) throw new Usage('Aucun cycle posé en base : donne --ancien (scripts/ancien_plan.py).');

      tours = toursImportes(ancien);
      sourceTours = 'ancien plan (import en mémoire)';
    }

    const passages = (ancien?.evenements ?? []).map((passage) => ({ ...passage }));
    const resultat = calculerTours({
      regles: lecture.regles, membres, tours, le: options.le, bascule: options.bascule,
      avenir: options.avenir, absences: lireAbsences(db), passages
    });
    const rapport = {
      le: options.le,
      bascule: options.bascule,
      regles: { empreinte: lecture.empreinte, fichiers: lecture.fichiers },
      membres,
      sourceMembres,
      sourceTours,
      cycles: resultat.cycles.map((cycle) => ({
        dimanche: cycle.dimanche, echeance: cycle.echeance, rythme: cycle.rythme, gel: cycle.gel,
        importe: cycle.importe, fige: cycle.fige, provisoire: Boolean(cycle.provisoire),
        repartition: cycle.repartition ?? null, raison: cycle.raison ?? null,
        criteres: cycle.criteres ?? null
      })),
      quotidien: resultat.quotidien,
      retards: resultat.retards,
      ecarts: resultat.ecarts,
      lacunes: resultat.lacunes,
      comparaison: ancien
        ? comparaisons({ regles: lecture.regles, membres, tours, ancien, resultat, le: options.le })
        : null
    };

    if (options.ecrireCopie) {
      appliquerSchema(db);

      const instantane = await mettreAJourInstantane({
        db, baseFile: options.base, foyerFile: options.foyer, schemaFile: options.schema,
        prenoms: prenomsDesMembres(db), maintenant: new Date(`${options.le}T12:00:00Z`)
      });

      rapport.ecriture = ecrireImport(db, {
        membres, cycles: resultat.cycles, tours, le: options.le, snapshotId: instantane.snapshotId
      });
    }

    const differences = rapport.comparaison
      && (rapport.comparaison.generateur.some((ligne) => ligne.identique === false)
        || rapport.comparaison.volets.differences.length
        || rapport.comparaison.textiles.differences.length);

    rapport.code = resultat.lacunes.some((l) => l.genre === 'cycle figé sans tours') ? 1 : differences ? 3 : 0;

    return rapport;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const json = process.argv.includes('--json');

  executer(process.argv.slice(2)).then((rapport) => {
    process.stdout.write(json ? `${JSON.stringify(rapport, null, 2)}\n` : texte(rapport));
    process.exitCode = rapport.code;
  }).catch((erreur) => {
    process.stderr.write(`${erreur.message}\n`);
    process.exitCode = 2;
  });
}
