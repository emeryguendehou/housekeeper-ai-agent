// Aperçu des citations du cahier de ménage, telles que l'agent les enverrait (E03 lot 2). Lecture seule, sans
// base, sans réseau.
//
//   node tools/cahierApercu.js [--sujet <identifiant>] [--resume]
//
// - Lit config/cleaning_handbook.json avec le même code que l'outil get_handbook_text de l'agent et imprime, pour
//   chaque sujet, le texte exact que l'agent recopie (titre, puis consignes une par ligne).
// - Signale les sujets trop longs pour un message (plus de 3 000 caractères : aucune citation, l'agent propose les
//   sections) et les citations qui contiendraient un deux-points (la règle des textes du bot les interdit).
// - --sujet n'imprime que ce sujet ; --resume n'imprime que les comptes et les alertes, sans les citations.
//
// Sortie JSON. Erreurs en français. Code de sortie 0, 2 pour un mauvais usage ou un fichier illisible.

import { pathToFileURL } from 'node:url';

import { HANDBOOK_FILE, MAX_QUOTE_CHARS, MESSAGE_LIMIT, loadHandbook, topicList, topicResult } from '../src/handbook.js';

class Usage extends Error {}

export function lireArguments(argv) {
  const options = { resume: false, sujet: null };

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--resume') {
      options.resume = true;
    } else if (argv[i] === '--sujet') {
      i += 1;

      if (!argv[i]) throw new Usage('Valeur manquante pour --sujet.');

      options.sujet = argv[i];
    } else {
      throw new Usage(`Option inconnue : ${argv[i]}`);
    }
  }

  return options;
}

export function apercu(argv, fichier = HANDBOOK_FILE) {
  const options = lireArguments(argv);
  let data;

  try {
    data = loadHandbook(fichier);
  } catch {
    throw new Usage('Le cahier de ménage est illisible ou invalide (config/cleaning_handbook.json).');
  }

  const sujets = topicList(data).map((sujet) => sujet.id);

  if (options.sujet && !sujets.includes(options.sujet)) throw new Usage(`Sujet inconnu : ${options.sujet}.`);

  const lignes = sujets.map((id) => {
    const resultat = topicResult(data, id);

    return {
      sujet: id,
      trop_long: resultat.trop_long === true,
      longueur: resultat.citation ? resultat.citation.length : null,
      deux_points: resultat.citation ? resultat.citation.includes(':') : false,
      ...(resultat.trop_long ? { sections: resultat.sections.map((section) => section.sujet) } : {}),
      citation: resultat.citation ?? null
    };
  });
  const choisies = options.sujet ? lignes.filter((ligne) => ligne.sujet === options.sujet) : lignes;

  return {
    sujets: lignes.length,
    limite_citation: MAX_QUOTE_CHARS,
    limite_message: MESSAGE_LIMIT,
    trop_longs: lignes.filter((ligne) => ligne.trop_long).map((ligne) => ligne.sujet),
    avec_deux_points: lignes.filter((ligne) => ligne.deux_points).map((ligne) => ligne.sujet),
    plus_longue: Math.max(0, ...lignes.map((ligne) => ligne.longueur ?? 0)),
    citations: options.resume
      ? undefined
      : choisies.map(({ sujet, trop_long: tropLong, longueur, citation, sections }) => (
        tropLong ? { sujet, trop_long: true, sections } : { sujet, longueur, citation }
      ))
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${JSON.stringify(apercu(process.argv.slice(2)), null, 2)}\n`);
  } catch (erreur) {
    process.stderr.write(`${JSON.stringify({ ok: false, erreur: erreur.message }, null, 2)}\n`);
    process.exitCode = erreur instanceof Usage ? 2 : 1;
  }
}
