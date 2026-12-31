// Répartition d'un cycle du grand ménage (E01 story 1.2, AD-4). Fonction pure,
// sans hasard : toutes les répartitions possibles sont énumérées puis classées.
//
// Jamais plus d'une grosse et d'une petite tâche par membre présent, jamais une tâche
// que le membre avait au cycle précédent. À 2 ou 3 présents, chacun a une grosse et une
// petite (à 2, une de chaque reste sans titulaire). Au delà (E06, 4 à 6 présents avec
// trois grosses et trois petites), les tâches se partagent au plus juste. Ordre de
// classement, le plus petit d'abord :
//  1. les dettes non soldées (la tâche faite pour un membre par un remplaçant lui revient) ;
//  (au delà de 3 présents) l'écart de charge du cycle, entre le membre le plus chargé et
//     le moins chargé (à 4, toujours 2-2-1-1, personne sans tâche), puis l'écart des totaux
//     de chacun, pour que les deux tâches tournent. Un dernier départage (somme des carrés
//     des comptes) suit le critère 2 ;
//  2. le plus petit écart maximal des comptes, tâche par tâche : l'équilibre passe
//     avant la variété, un membre en tête d'une tâche ne la reçoit pas tant que les
//     autres n'ont pas rattrapé, un raté est rattrapé ;
//  3. le nombre de tâches reprises dans le bloc de variété (blocs de plusieurs
//     cycles alignés depuis la date d'effet de l'horizon) ;
//  4. le nombre de couples (grosse, petite) déjà faits par le même membre ;
//  5. le numéro d'énumération (l'ordre des tâches des règles, puis celui des membres).
// Moins de membres ou plus de membres que de tâches possibles : aucun calcul, la
// raison est renvoyée pour que l'administratrice soit prévenue.

import { comptes } from './comptes.js';
import { ETAT, GENRE, ORIGINE, estFait } from './etats.js';
import { entreeAu, valeurAu } from './valeurs.js';

const CLASSEMENT_GARDE = 5;

function permutations(elements) {
  if (elements.length <= 1) return [elements];

  const resultat = [];

  elements.forEach((element, rang) => {
    const reste = [...elements.slice(0, rang), ...elements.slice(rang + 1)];

    for (const suite of permutations(reste)) resultat.push([element, ...suite]);
  });

  return resultat;
}

// Les tâches des règles au jour donné : { grosses, petites } (codes, par rang).
export function tachesDuCycle(regles, jour) {
  const lignes = [];

  for (const [code, tache] of Object.entries(regles.taches)) {
    const taille = valeurAu(tache.taille, jour);
    const rang = valeurAu(tache.rang, jour);

    if (taille !== undefined && rang !== undefined) lignes.push({ code, taille, rang });
  }

  lignes.sort((a, b) => a.rang - b.rang || (a.code < b.code ? -1 : 1));

  return {
    grosses: lignes.filter((ligne) => ligne.taille === 'grosse').map((ligne) => ligne.code),
    petites: lignes.filter((ligne) => ligne.taille === 'petite').map((ligne) => ligne.code)
  };
}

// Toutes les répartitions { code: membre|null }, dans l'ordre : les propriétaires
// des grosses (permutations des membres, dans l'ordre des tâches), puis ceux des
// petites. Avec 3 membres et 3 tâches de chaque taille : 36 répartitions. Avec plus
// de membres que de tâches d'une taille, seuls les premiers de chaque permutation
// servent (à 4 : 576 répartitions, à 6 : 14 400).
export function enumererRepartitions(taches, membres) {
  const complete = (nombre) => [
    ...membres,
    ...Array.from({ length: Math.max(0, nombre - membres.length) }, () => null)
  ];
  const sorties = (liste, garde) => {
    const vues = new Set();

    return permutations(liste).map((ordre) => ordre.slice(0, garde)).filter((ordre) => {
      const cle = JSON.stringify(ordre);

      if (vues.has(cle)) return false;

      vues.add(cle);

      return true;
    });
  };
  const resultat = [];

  for (const grosses of sorties(complete(taches.grosses.length), taches.grosses.length)) {
    for (const petites of sorties(complete(taches.petites.length), taches.petites.length)) {
      const repartition = {};

      taches.grosses.forEach((code, i) => { repartition[code] = grosses[i] ?? null; });
      taches.petites.forEach((code, i) => { repartition[code] = petites[i] ?? null; });
      resultat.push(repartition);
    }
  }

  return resultat;
}

// Celui qui a eu la tâche : l'auteur d'un tour fait (un remplaçant a fait la tâche), sinon le titulaire
// (E01 story 1.3 : la répartition passée regarde l'auteur, pas seulement le titulaire).
function porteur(tour) {
  return estFait(tour) && tour.auteur ? tour.auteur : tour.titulaire;
}

// Répartition { code: porteur } d'un cycle déjà connu, d'après ses tours.
function repartitionDe(tours, dimanche) {
  const resultat = {};

  for (const tour of tours) {
    if (tour.dimanche === dimanche && tour.etat !== ETAT.ANNULE) resultat[tour.tache] = porteur(tour);
  }

  return resultat;
}

function couplesDe(repartition, taches) {
  const couples = {};

  for (const membre of new Set(Object.values(repartition))) {
    const grosse = taches.grosses.find((code) => repartition[code] === membre);
    const petite = taches.petites.find((code) => repartition[code] === membre);

    if (grosse && petite) couples[membre] = `${grosse}+${petite}`;
  }

  return couples;
}

// Les tours d'une répartition, prêts à écrire (clé unique par cycle et par tâche).
export function toursDeRepartition({ cycle, repartition, origine = ORIGINE.MOTEUR }) {
  return Object.entries(repartition)
    .filter(([, membre]) => membre !== null)
    .map(([tache, titulaire]) => ({
      cle: `gm:${cycle.dimanche}:${tache}`,
      tache,
      genre: GENRE.GRAND_MENAGE,
      dimanche: cycle.dimanche,
      jour: cycle.echeance,
      titulaire,
      auteur: null,
      etat: ETAT.PREVU,
      origine
    }));
}

// Répartit le cycle. Entrées :
//  regles, cycle (description de cycle), membres (présents, dans l'ordre), tours (tous
//  les tours connus), le (jour du calcul), bascule (jour de la bascule), absences,
//  dettes ([{ membre, tache }] : tâches faites pour le membre par un remplaçant, à lui rendre),
//  exigerApres (E04 T2, éteint par défaut) : écarte toute répartition où une tâche qui a une règle « apres »
//  est attribuée alors que la tâche dont elle dépend ne l'est pas. Le contrôle est générique, il lit la règle.
export function repartirCycle({
  regles, cycle, membres, tours, le, bascule, absences = [], dettes = [], exigerApres = false
}) {
  const jourRegle = cycle.echeance;
  const taches = tachesDuCycle(regles, jourRegle);
  const presents = membres.length;
  const minimum = valeurAu(regles.cycle.membres_min, jourRegle);
  const maximum = taches.grosses.length + taches.petites.length;
  // Jusqu'au nombre de tâches d'une taille, chacun a la même charge : le critère ne sert qu'au delà.
  const partageInegal = presents > Math.min(taches.grosses.length, taches.petites.length);

  if (presents < minimum) {
    return {
      ok: false, alerte: true, dimanche: cycle.dimanche, raison: 'trop peu de membres présents',
      detail: { presents, minimum }
    };
  }

  if (presents > maximum) {
    return {
      ok: false, alerte: true, dimanche: cycle.dimanche, raison: 'trop de membres présents',
      detail: { presents, maximum }
    };
  }

  const codes = [...taches.grosses, ...taches.petites];
  const passes = tours.filter((tour) => (
    tour.genre === GENRE.GRAND_MENAGE && tour.dimanche < cycle.dimanche && tour.etat !== ETAT.ANNULE
  ));
  const dimanches = [...new Set(passes.map((tour) => tour.dimanche))].sort();
  const precedent = dimanches.length ? repartitionDe(passes, dimanches[dimanches.length - 1]) : {};
  const compte = comptes({
    tours: passes, membres, taches: codes, genre: GENRE.GRAND_MENAGE,
    mode: 'gel', le, bascule, absences
  });

  // Bloc de variété : cycles de même bloc déjà répartis, blocs alignés depuis la date
  // d'effet de l'horizon.
  const horizon = entreeAu(regles.equilibre.horizon_variete, jourRegle);
  const dansBloc = horizon === undefined ? [] : (() => {
    const depuisHorizon = dimanches.filter((dimanche) => dimanche >= horizon.depuis);
    const debut = Math.floor(depuisHorizon.length / horizon.valeur) * horizon.valeur;

    return depuisHorizon.slice(debut);
  })();
  const toursBloc = passes.filter((tour) => dansBloc.includes(tour.dimanche));
  const couplesFaits = {};

  for (const dimanche of dimanches) {
    for (const [membre, couple] of Object.entries(couplesDe(repartitionDe(passes, dimanche), taches))) {
      couplesFaits[membre] ??= {};
      couplesFaits[membre][couple] = (couplesFaits[membre][couple] ?? 0) + 1;
    }
  }

  const classement = [];
  // Règle « apres » : { tâche: tâche dont elle dépend }, seulement quand exigerApres est demandé.
  const dependances = exigerApres
    ? codes.map((code) => [code, valeurAu(regles.taches[code]?.apres, jourRegle)]).filter(([, avant]) => avant !== undefined)
    : [];

  enumererRepartitions(taches, membres).forEach((repartition, numero) => {
    if (codes.some((code) => repartition[code] !== null && precedent[code] === repartition[code])) return;

    if (dependances.some(([code, avant]) => repartition[code] !== null && repartition[avant] === null)) return;

    const nonSoldees = dettes.filter((dette) => repartition[dette.tache] !== dette.membre).length;
    let ecart = 0;

    for (const code of codes) {
      const valeurs = membres.map((membre) => compte[code][membre] + (repartition[code] === membre ? 1 : 0));

      ecart = Math.max(ecart, Math.max(...valeurs) - Math.min(...valeurs));
    }

    const reprises = codes.filter((code) => (
      repartition[code] !== null
      && toursBloc.some((tour) => tour.tache === code && porteur(tour) === repartition[code])
    )).length;
    const couples = Object.entries(couplesDe(repartition, taches))
      .reduce((somme, [membre, couple]) => somme + (couplesFaits[membre]?.[couple] ?? 0), 0);

    const criteres = { dettes: nonSoldees, ecart, reprises, couples };

    if (partageInegal) {
      const amplitude = (valeurs) => Math.max(...valeurs) - Math.min(...valeurs);
      const apres = (membre, code) => compte[code][membre] + (repartition[code] === membre ? 1 : 0);

      criteres.charge = amplitude(membres.map((membre) => codes.filter((code) => repartition[code] === membre).length));
      // Les tâches en plus tournent : écart des totaux de chacun, tous cycles confondus.
      criteres.cumul = amplitude(membres.map((membre) => codes.reduce((somme, code) => somme + apres(membre, code), 0)));
      // Départage : répartition la plus égale, tâche par tâche.
      criteres.carres = codes.reduce((somme, code) => (
        membres.reduce((total, membre) => total + apres(membre, code) ** 2, somme)
      ), 0);
    }

    classement.push({ numero, repartition, criteres });
  });

  if (!classement.length) {
    return { ok: false, alerte: true, dimanche: cycle.dimanche, raison: 'aucune répartition possible' };
  }

  const ordre = partageInegal
    ? ['dettes', 'charge', 'cumul', 'ecart', 'carres', 'reprises', 'couples']
    : ['dettes', 'ecart', 'reprises', 'couples'];

  classement.sort((a, b) => {
    for (const critere of ordre) {
      if (a.criteres[critere] !== b.criteres[critere]) return a.criteres[critere] - b.criteres[critere];
    }

    return a.numero - b.numero;
  });

  const retenue = classement[0];

  return {
    ok: true,
    dimanche: cycle.dimanche,
    repartition: Object.fromEntries(codes.map((code) => [code, retenue.repartition[code]])),
    restantes: codes.filter((code) => retenue.repartition[code] === null),
    criteres: retenue.criteres,
    numero: retenue.numero,
    comptes: compte,
    classement: classement.slice(0, CLASSEMENT_GARDE).map((ligne) => ({
      numero: ligne.numero, criteres: ligne.criteres
    }))
  };
}
