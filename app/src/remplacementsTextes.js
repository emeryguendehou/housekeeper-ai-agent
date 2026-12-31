// Textes fixes de la recherche d'un remplaçant (E04 tranches T3 et T4). Aucun deux-points, dates en toutes lettres,
// aucun prénom écrit en dur : les prénoms viennent des membres. La salutation (« Bonjour Bruno. », « Bonjour à
// tous. ») et les mentions du groupe sont ajoutées à l'envoi par greeting.js, ces textes n'y touchent pas.
//
// Une tâche se dit de quatre façons : l'infinitif (« passer l'aspirateur »), le présent à la troisième personne
// (« passe l'aspirateur »), à la deuxième (« passes l'aspirateur ») et le nom du tour (« tour d'aspirateur »).

import { jourEnLettres } from './absencesOutils.js';

export const TACHES = Object.freeze({
  aspirateur: Object.freeze({
    inf: 'passer l\'aspirateur', p3: 'passe l\'aspirateur', p2: 'passes l\'aspirateur',
    tour: 'tour d\'aspirateur', objet: 'l\'aspirateur', le: 'le passer'
  }),
  volets: Object.freeze({
    inf: 'faire les volets', p3: 'fait les volets', p2: 'fais les volets',
    tour: 'tour de volets', objet: 'les volets', le: 'le faire'
  }),
  textiles: Object.freeze({
    inf: 's\'occuper des textiles', p3: 's\'occupe des textiles', p2: 't\'occupes des textiles',
    tour: 'tour de textiles', objet: 'les textiles', le: 'le faire'
  })
});

// Les tâches du grand ménage (tranche T4). Même quatre façons de dire la tâche, plus ce qu'il faut pour accorder les
// phrases : pronom (la, le, les), verbe (faire, passer), « ta salle de bain » (tienne), « Elle reste » (reste) et
// « la salle de bain n'a personne » (sansPersonne). Les noms viennent de SUBJECT_LABELS (declarationState.js).
export const GRAND_MENAGE = Object.freeze({
  bathroom: Object.freeze({
    inf: 'faire la salle de bain', p3: 'fait la salle de bain', p2: 'fais la salle de bain', tour: 'la salle de bain',
    objet: 'la salle de bain', le: 'la faire', pronom: 'la', verbe: 'faire', tienne: 'ta salle de bain',
    reste: 'Elle reste', sansPersonne: 'la salle de bain n\'a personne'
  }),
  kitchen: Object.freeze({
    inf: 'faire la cuisine', p3: 'fait la cuisine', p2: 'fais la cuisine', tour: 'la cuisine',
    objet: 'la cuisine', le: 'la faire', pronom: 'la', verbe: 'faire', tienne: 'ta cuisine',
    reste: 'Elle reste', sansPersonne: 'la cuisine n\'a personne'
  }),
  common: Object.freeze({
    inf: 'faire le salon et les espaces communs', p3: 'fait le salon et les espaces communs',
    p2: 'fais le salon et les espaces communs', tour: 'le salon et les espaces communs',
    objet: 'le salon et les espaces communs', le: 'le faire', pronom: 'le', verbe: 'faire',
    tienne: 'ta part du salon et des espaces communs', reste: 'Elle reste',
    sansPersonne: 'le salon et les espaces communs n\'ont personne'
  }),
  toilets: Object.freeze({
    inf: 'faire les toilettes', p3: 'fait les toilettes', p2: 'fais les toilettes', tour: 'les toilettes',
    objet: 'les toilettes', le: 'les faire', pronom: 'les', verbe: 'faire', tienne: 'tes toilettes',
    reste: 'Elles restent', sansPersonne: 'les toilettes n\'ont personne'
  }),
  vacuum_deep: Object.freeze({
    inf: 'passer l\'aspirateur', p3: 'passe l\'aspirateur', p2: 'passes l\'aspirateur', tour: 'l\'aspirateur',
    objet: 'l\'aspirateur', le: 'le passer', pronom: 'le', verbe: 'passer', tienne: 'ton aspirateur',
    reste: 'Il reste', sansPersonne: 'l\'aspirateur n\'a personne'
  }),
  mop: Object.freeze({
    inf: 'passer la serpillière', p3: 'passe la serpillière', p2: 'passes la serpillière', tour: 'la serpillière',
    objet: 'la serpillière', le: 'la passer', pronom: 'la', verbe: 'passer', tienne: 'ta serpillière',
    reste: 'Elle reste', sansPersonne: 'la serpillière n\'a personne'
  })
});

export const estTacheGrandMenage = (tache) => Object.hasOwn(GRAND_MENAGE, tache);

// Une tâche inconnue garde des mots neutres (jamais de plantage dans un message).
const tacheDe = (tache) => GRAND_MENAGE[tache] ?? TACHES[tache] ?? {
  inf: 'faire ce tour', p3: 'fait ce tour', p2: 'fais ce tour', tour: 'tour', objet: 'ce tour', le: 'le faire'
};

// Un tour dont le jour est passé (l'aspirateur, dans sa marge) ne montre jamais ce jour : un retard ne se dit à personne
// d'autre que celui qui en est responsable, et jamais dans le groupe. limite : le dernier jour où le tour est encore
// accepté (fourni par l'appelant, sans lui le jour du tour est dit tel quel). Retourne le jour à dire et si c'est un
// jour de remplacement du jour du tour.
function jourDit(jourDuTour, jourDuMessage, limite) {
  const enRetard = typeof limite === 'string' && jourDuTour < jourDuMessage;

  return enRetard ? { jour: limite > jourDuMessage ? limite : jourDuMessage, enRetard } : { jour: jourDuTour, enRetard };
}

// « aujourd'hui, dimanche 10 janvier » ou, un autre jour, « dimanche 10 janvier ». Tour en retard : « aujourd'hui, ... »
// ou « d'ici le <dernier jour accepté> ».
export function quand(jourDuTour, jourDuMessage, limite = null) {
  const { jour, enRetard } = jourDit(jourDuTour, jourDuMessage, limite);
  const long = jourEnLettres(jour, jourDuMessage);

  if (enRetard && jour !== jourDuMessage) return `d'ici le ${long}`;

  return jour === jourDuMessage ? `aujourd'hui, ${long}` : long;
}

// « aujourd'hui » ou « dimanche 10 janvier » (tour en retard : « aujourd'hui » ou « d'ici le <dernier jour accepté> »).
export function quandCourt(jourDuTour, jourDuMessage, limite = null) {
  const { jour, enRetard } = jourDit(jourDuTour, jourDuMessage, limite);

  if (jour === jourDuMessage) return 'aujourd\'hui';

  return enRetard ? `d'ici le ${jourEnLettres(jour, jourDuMessage)}` : jourEnLettres(jour, jourDuMessage);
}

// « d'aujourd'hui » ou « du dimanche 10 janvier » (tour en retard : « d'aujourd'hui » ou « d'ici le <dernier jour accepté> »).
export function quandDe(jourDuTour, jourDuMessage, limite = null) {
  const { jour, enRetard } = jourDit(jourDuTour, jourDuMessage, limite);

  if (jour === jourDuMessage) return 'd\'aujourd\'hui';

  return enRetard ? `d'ici le ${jourEnLettres(jour, jourDuMessage)}` : `du ${jourEnLettres(jour, jourDuMessage)}`;
}

// Grand ménage : « d'ici le samedi 16 janvier » ou, le jour même, « aujourd'hui, samedi 16 janvier ».
export function quandGrandMenage(jourDuTour, jourDuMessage) {
  const long = jourEnLettres(jourDuTour, jourDuMessage);

  return jourDuTour === jourDuMessage ? `aujourd'hui, ${long}` : `d'ici le ${long}`;
}

// Grand ménage : « le samedi 16 janvier » ou, le jour même, « aujourd'hui ».
export function pourLeGrandMenage(jourDuTour, jourDuMessage) {
  return jourDuTour === jourDuMessage ? 'aujourd\'hui' : `le ${jourEnLettres(jourDuTour, jourDuMessage)}`;
}

const NOMBRES = Object.freeze(['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf']);

export const nombreEnLettres = (n) => NOMBRES[n] ?? String(n);

// « de Bruno » ou, devant une voyelle ou un h, « d'Alex ».
export function deNom(nom) {
  return /^[aeiouyàâäéèêëîïôöùûüh]/i.test(nom) ? `d'${nom}` : `de ${nom}`;
}

// « Bruno », « Bruno et Chris », « Alex, Bruno et Chris ».
export function listeDeNoms(noms) {
  if (noms.length <= 1) return noms.join('');

  return `${noms.slice(0, -1).join(', ')} et ${noms.at(-1)}`;
}

// Aux autres présents, en privé.
export function texteDemande({ demandeur, tache, jourDuTour, jourDuMessage, limite = null }) {
  if (estTacheGrandMenage(tache)) {
    return `${demandeur} ne peut pas ${tacheDe(tache).inf} du grand ménage ${quandGrandMenage(jourDuTour, jourDuMessage)}. ` +
      `Peux-tu ${tacheDe(tache).le} à sa place ? Réponds-moi oui ou non.`;
  }

  return `${demandeur} ne peut pas ${tacheDe(tache).inf} ${quand(jourDuTour, jourDuMessage, limite)}. ` +
    'Peux-tu le faire à sa place ? Réponds-moi oui ou non.';
}

// UJ-4 étape 5 : aux autres présents, quand personne n'a pu et que la personne ne peut toujours pas.
export function texteDemandeAutreDate({ demandeur, tache }) {
  return `${demandeur} ne peut toujours pas ${tacheDe(tache).inf}. Peux-tu le faire à une autre date ? ` +
    'Réponds-moi oui avec la date, ou non.';
}

export function texteAutreDateLancee({ noms }) {
  const verbe = noms.length === 1 ? 's\'il peut' : 's\'ils peuvent';

  return `C'est noté, je demande à ${listeDeNoms(noms)} ${verbe} le faire à une autre date.`;
}

// À celui qui avait demandé, quand quelqu'un a donné une autre date.
export function texteDemandeurAutreDate({ choisi, tache, jourChoisi, jourDuMessage }) {
  const futur = { aspirateur: 'passera l\'aspirateur' }[tache] ?? 'fera ce tour';

  return `${choisi} ${futur} à ta place ${quandCourt(jourChoisi, jourDuMessage)}. Tu prendras son prochain ${tacheDe(tache).tour}.`;
}

export function texteDateHorsBornes({ jusqua, aujourdhui }) {
  return `Il me faut une date entre aujourd'hui et le ${jourEnLettres(jusqua, aujourdhui)}.`;
}

// Au groupe, quand personne n'a dit oui en privé. candidats : les prénoms qui n'ont pas dit non.
export function texteGroupe({ demandeur, tache, jourDuTour, jourDuMessage, candidats, limite = null }) {
  const seul = candidats.length === 1;

  if (estTacheGrandMenage(tache)) {
    return `${listeDeNoms(candidats)}, ${demandeur} ne peut pas ${tacheDe(tache).inf} du grand ménage ` +
      `${quandGrandMenage(jourDuTour, jourDuMessage)}. ` +
      (seul
        ? `Peux-tu ${tacheDe(tache).le} à sa place ? Réponds à ce message.`
        : `L'un de vous peut-il ${tacheDe(tache).le} à sa place ? Répondez à ce message.`);
  }

  return `${listeDeNoms(candidats)}, ${demandeur} ne peut pas ${tacheDe(tache).inf} ${quand(jourDuTour, jourDuMessage, limite)}. ` +
    (seul
      ? 'Peux-tu le faire à sa place ? Réponds à ce message.'
      : 'L\'un de vous peut-il le faire à sa place ? Répondez à ce message.');
}

// À celui qui prend le tour.
export function texteChoisi({ demandeur = null, tache, jourDuTour, jourDuMessage, limite = null }) {
  if (estTacheGrandMenage(tache) && demandeur === null) {
    return `C'est noté, tu prends ${tacheDe(tache).objet} en plus de tes tâches du grand ménage ` +
      `${quandGrandMenage(jourDuTour, jourDuMessage)}. Merci !`;
  }

  if (estTacheGrandMenage(tache)) {
    return `C'est noté, tu ${tacheDe(tache).p2} du grand ménage à la place ${deNom(demandeur)} ` +
      `${quandGrandMenage(jourDuTour, jourDuMessage)}. Merci !`;
  }

  return `C'est noté, tu ${tacheDe(tache).p2} à la place ${deNom(demandeur)} ${quand(jourDuTour, jourDuMessage, limite)}. Merci !`;
}

// À ceux qui avaient dit oui et n'ont pas été retenus.
export function texteMerci({ choisi, tache }) {
  return `Merci d'avoir proposé ton aide. Finalement c'est ${choisi} qui ${tacheDe(tache).p3}, désolé pour le dérangement.`;
}

// À ceux qui n'ont pas répondu, ou quand la demande est annulée. qui : celui qui tient le tour maintenant.
export function texteIgnorer({ tache, jourDuTour, jourDuMessage, qui, limite = null }) {
  if (estTacheGrandMenage(tache)) {
    return `Tu peux ignorer ma demande pour ${tacheDe(tache).objet} du grand ménage, ${qui} s'en occupe.`;
  }

  return `Tu peux ignorer ma demande pour ${tacheDe(tache).objet} ${quandDe(jourDuTour, jourDuMessage, limite)}, ${qui} s'en occupe.`;
}

// À celui qui avait demandé, quand quelqu'un a accepté.
// origine : « membre » (une dette, reprise au prochain grand ménage) ou « absence » (aucune dette) pour le grand ménage.
export function texteDemandeurAccepte({ choisi, tache, jourDuTour, jourDuMessage, origine = 'membre', limite = null }) {
  if (estTacheGrandMenage(tache)) {
    const base = `${choisi} ${tacheDe(tache).p3} à ta place.`;

    // Le cycle suivant est déjà figé : la dette ne compte qu'à un grand ménage plus tard, comme préférence de la
    // répartition. Le texte ne promet donc pas « le prochain ».
    return origine === 'membre'
      ? `${base} Tu ${tacheDe(tache).pronom} reprendras à un prochain grand ménage.`
      : base;
  }

  return `${choisi} ${tacheDe(tache).p3} à ta place ${quandCourt(jourDuTour, jourDuMessage, limite)}. ` +
    `Tu prendras son prochain ${tacheDe(tache).tour}.`;
}

// À celui qui avait demandé, quand personne n'a pu. demain : le lendemain en toutes lettres s'il est encore accepté.
export function texteDemandeurPersonne({ tache, demain = null, jourDuMessage, jourDuTour = null, autreDate = false }) {
  if (autreDate) return `Personne n'a pu prendre ton ${tacheDe(tache).tour} à une autre date. Il reste à toi.`;

  if (estTacheGrandMenage(tache)) {
    const jour = jourDuTour ?? jourDuMessage;

    // Le jour du tour est passé : pas de date à redonner.
    return jour < jourDuMessage
      ? `Personne n'a pu prendre ${tacheDe(tache).tienne}. ${tacheDe(tache).reste} à toi.`
      : `Personne n'a pu prendre ${tacheDe(tache).tienne}. ${tacheDe(tache).reste} à toi pour ${pourLeGrandMenage(jour, jourDuMessage)}.`;
  }

  const base = `Personne n'a pu prendre ton ${tacheDe(tache).tour}. Il reste à toi`;

  return demain === null
    ? `${base}.`
    : `${base}, tu peux encore ${tacheDe(tache).le} demain, ${jourEnLettres(demain, jourDuMessage)}.`;
}

// Au groupe, seulement s'il a été sollicité.
export function texteFinGroupe({ choisi, demandeur, tache, jourDuTour, jourDuMessage, limite = null }) {
  if (estTacheGrandMenage(tache)) {
    return `${choisi} ${tacheDe(tache).p3} du grand ménage à la place ${deNom(demandeur)}, merci.`;
  }

  return `${choisi} ${tacheDe(tache).p3} à la place ${deNom(demandeur)} ${quandCourt(jourDuTour, jourDuMessage, limite)}, merci.`;
}

// Grand ménage, répartition (tranche T4) : à ceux qui sont dans la répartition, pour une tâche que personne n'a.
// dimanche : le dimanche du cycle ; nombre : combien de personnes ont un tour dans ce cycle. sansTour : la personne n'a
// aucune tâche dans ce cycle (revenue après la répartition) : le texte ne dit pas « en plus de tes tâches ».
export function texteRestante({ tache, dimanche, nombre, jourDuMessage, sansTour = false }) {
  const jour = jourEnLettres(dimanche, jourDuMessage);

  if (sansTour) {
    const reparti = nombre > 1 ? `réparti entre ${nombreEnLettres(nombre)} personnes` : 'confié à une seule personne';

    return `Le grand ménage du ${jour} a été ${reparti} et ${tacheDe(tache).sansPersonne}. ` +
      `Peux-tu ${tacheDe(tache).pronom} prendre ? Réponds-moi oui ou non.`;
  }

  return `Cette fois vous êtes ${nombreEnLettres(nombre)} pour le grand ménage du ${jour} ` +
    `et ${tacheDe(tache).sansPersonne}. Peux-tu ${tacheDe(tache).pronom} prendre en plus de tes tâches ? ` +
    'Réponds-moi oui ou non.';
}

// À celui qui avait demandé, quand son remplaçant n'est plus disponible : le tour lui revient, il peut demander de chercher
// à nouveau. Aucune date d'absence ni aucun motif.
export function texteRemplacantIndisponible({ remplacant, tache, jourDuTour, jourDuMessage }) {
  const mots = tacheDe(tache);

  if (estTacheGrandMenage(tache)) {
    return `${remplacant} n'est plus disponible pour ${mots.inf} du grand ménage à ta place. ${mots.reste} à toi. ` +
      'Si tu veux que je cherche quelqu\'un d\'autre, dis-le-moi.';
  }

  const date = quand(jourDuTour, jourDuMessage);
  // « aujourd'hui, mardi 12 janvier » est une apposition : une seconde virgule la referme.
  return `${remplacant} n'est plus disponible pour ${mots.inf} ${date}${date.includes(',') ? ',' : ''} à ta place. ` +
    'Le tour reste à toi. Si tu veux que je cherche quelqu\'un d\'autre, dis-le-moi.';
}

// Au remplaçant, quand le tour qu'il avait accepté ne lui revient plus (couvert, périmé, échangé). demandeur : null pour une
// tâche qu'il avait prise de lui-même (répartition du grand ménage).
export function texteRemplacementTombe({ demandeur = null, tache }) {
  const mots = tacheDe(tache);
  const objet = estTacheGrandMenage(tache) ? `${mots.objet} du grand ménage` : mots.objet;
  const place = demandeur === null ? '' : ` à la place ${deNom(demandeur)}`;

  return `Tu n'as plus rien à faire pour ${objet}${place}, ce tour ne te revient plus. Merci d'avoir proposé ton aide.`;
}

// Réponses des outils (privé ou groupe).
export const TEXTES_OUTIL = Object.freeze({
  pasTonTour: 'Ce tour n\'est pas à toi.',
  personnePresent: 'Personne d\'autre n\'est présent ce jour-là.',
  dejaEnCours: 'Une recherche est déjà en cours pour ce tour.',
  dejaConfie: 'Ce tour t\'a déjà été confié, il reste à toi.',
  tropTard: 'Il est trop tard pour chercher quelqu\'un, ton tour reste à toi.',
  aucuneDemande: 'Aucune recherche de remplaçant ne te concerne pour le moment.',
  plusieursDemandes: 'Plusieurs recherches sont ouvertes, dis-moi pour qui tu réponds.',
  plusieursRestantes: 'Plusieurs recherches sont ouvertes, dis-moi pour quelle tâche tu réponds.',
  plusieursAnnulables: 'Tu as plusieurs recherches en cours, dis-moi laquelle arrêter.',
  pasDestinataire: 'Cette demande ne te concerne pas.',
  dejaRepondu: 'Tu as déjà répondu à cette demande.',
  pasLaBonneEtape: 'Cette demande n\'attend pas de réponse dans le groupe pour le moment.',
  pasLeDemandeur: 'Seul celui qui a fait la demande peut l\'arrêter.',
  aucuneAnnulable: 'Tu n\'as aucune recherche en cours.',
  indisponible: 'Cet outil n\'est pas disponible pour le moment.',
  reponseNon: 'C\'est noté, merci de ta réponse.',
  reponseOui: 'Merci, je te confirme dès que c\'est décidé.',
  annulee: 'C\'est noté, j\'arrête de chercher. Ton tour reste à toi.',
  dateRequise: 'Dis-moi à quelle date tu peux le faire.',
  absentCeJour: 'Tu es noté absent ce jour-là, donne-moi une autre date.',
  suggererAbsence: 'Si tu es absent plusieurs jours, dis-le moi, je te sors des tours pour ces jours-là.'
});

export function texteDemandeLancee({ noms, tache = null }) {
  const verbe = noms.length === 1 ? 's\'il peut' : 's\'ils peuvent';
  const le = tache !== null && estTacheGrandMenage(tache) ? tacheDe(tache).le : 'le faire';

  return `C'est noté, je demande à ${listeDeNoms(noms)} ${verbe} ${le} à ta place. Je te dis dès que quelqu'un accepte.`;
}
