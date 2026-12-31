// E06 (story 6.2) : l'administratrice et les membres du foyer, lus en base.
//
// Lecture seule, sans dépendance vers un autre module de l'agent : tout module peut l'importer. Sans la table
// fo_foyer, sans ligne ou avec un membre introuvable, la valeur actuelle est rendue : le foyer en service ne change
// pas. Les lectures de l'administratrice ne lèvent jamais : en cas de doute, la valeur de repli.
//
// Il porte aussi les ancres datées des rotations (table fo_ancres), ajoutées aux règles lues des fichiers après une
// arrivée ou un départ : sans ligne, les règles et leur empreinte sont rendues telles quelles.

import { createHash } from 'node:crypto';

export const ADMINISTRATRICE_PAR_DEFAUT = 'Alex';

function tablePresente(db, nom) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom));
}

// Ligne fo_foyer du foyer, ou null.
export function ligneFoyer(db, foyerId = 1) {
  try {
    if (!db || !tablePresente(db, 'fo_foyer')) return null;

    return db.prepare('SELECT * FROM fo_foyer WHERE foyer_id = ?').get(foyerId) ?? null;
  } catch {
    return null;
  }
}

// { id, name } de l'administratrice écrite en base, ou null.
export function administratriceEnBase(db) {
  const ligne = ligneFoyer(db);

  if (ligne?.administratrice_id === null || ligne?.administratrice_id === undefined) return null;

  try {
    const membre = db.prepare('SELECT id, name FROM members WHERE id = ?').get(ligne.administratrice_id);

    return typeof membre?.name === 'string' && membre.name.trim() ? { id: membre.id, name: membre.name } : null;
  } catch {
    return null;
  }
}

// Prénom de l'administratrice. repli : la valeur actuelle de l'appelant (admin_member d'un fichier de
// configuration, par exemple) ; sans elle, ADMINISTRATRICE_PAR_DEFAUT.
export function nomAdministratrice(db, repli = ADMINISTRATRICE_PAR_DEFAUT) {
  return administratriceEnBase(db)?.name ?? repli;
}

// id (members.id) de l'administratrice, ou null si aucun membre ne porte ce prénom.
export function idAdministratrice(db, repli = ADMINISTRATRICE_PAR_DEFAUT) {
  const enBase = administratriceEnBase(db);

  if (enBase) return enBase.id;

  try {
    return db.prepare('SELECT id FROM members WHERE name = ?').get(repli)?.id ?? null;
  } catch {
    return null;
  }
}

export function estAdministratrice(db, nom, repli = ADMINISTRATRICE_PAR_DEFAUT) {
  return typeof nom === 'string' && nom === nomAdministratrice(db, repli);
}

// ============================================================
// ANCRES DATÉES DES ROTATIONS (E06 6.4 et 6.5)
// ============================================================

const RAISON_ANCRE = 'Ancre écrite après un changement de membres ou de date de début du foyer.';

// [{ tache, ancre, depuis }] dans l'ordre d'écriture. Sans table : [].
export function lireAncres(db, foyerId = 1) {
  if (!tablePresente(db, 'fo_ancres')) return [];

  return db.prepare('SELECT tache, ancre, depuis FROM fo_ancres WHERE foyer_id = ? ORDER BY id').all(foyerId)
    .map((ligne) => ({ ...ligne }));
}

// La règle qui porte « ancre » : celle d'une tâche du quotidien, ou le cycle du grand ménage.
function porteurDAncre(regles, tache) {
  return tache === 'cycle' ? regles.cycle : regles.tours_quotidien?.[tache];
}

// Les règles avec les ancres en plus, chacune à partir de sa date d'effet (à date égale, la dernière écrite gagne).
// Sans ancre : l'objet donné lui-même.
export function avecAncres(regles, ancres) {
  if (!regles || !ancres.length) return regles;

  const copie = JSON.parse(JSON.stringify(regles));

  for (const { tache, ancre, depuis } of ancres) {
    const porteur = porteurDAncre(copie, tache);

    if (!porteur?.ancre) continue;

    const liste = Array.isArray(porteur.ancre) ? porteur.ancre : [porteur.ancre];

    porteur.ancre = [...liste, { valeur: ancre, depuis, pourquoi: RAISON_ANCRE, id: liste[0].id }];
  }

  return copie;
}

// Branchement de tours/instantane.js : la lecture des fichiers de règles, complétée des ancres du foyer. Sans ancre,
// la lecture donnée elle-même (même empreinte, aucun nouvel instantané).
export function lectureAvecAncres(db, lecture) {
  const ancres = lecture?.ok ? lireAncres(db) : [];

  if (!ancres.length) return lecture;

  return {
    ...lecture,
    regles: avecAncres(lecture.regles, ancres),
    empreinte: createHash('sha256').update(`${lecture.empreinte}|${JSON.stringify(ancres)}`).digest('hex')
  };
}
