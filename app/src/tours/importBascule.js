// Import complet de l'ancien système vers tr_* et retour arrière (E01 story 1.3, lot 4,
// E01-REQ-03 et E01-REQ-21). Utilisé par app/tools/bascule.js ; aucune livraison, aucun envoi.
//
//  - construirePlan : lit les ANCIENNES tables (jamais d'écriture) et le JSON de
//    scripts/ancien_plan.py, retourne ce qui serait importé et les anomalies ;
//  - appliquer : une transaction BEGIN IMMEDIATE (schéma, membres, cycles, tours, événements,
//    ligne tr_bascule), puis vérification que les vues rendent les anciennes lignes ; si la
//    vérification échoue, ROLLBACK : rien n'est écrit. Relancer ne crée aucun doublon (clés) ;
//  - retour : désactive la ligne et rejoue dans les anciennes tables ce qui s'est écrit depuis,
//    avec clé et heure d'origine, sans doublon.
//
// Les connexions de ces fonctions ne portent JAMAIS les vues de lecture avant l'import (elles
// masqueraient les anciennes tables) : le lecteur les crée lui-même, pour vérifier, dans la
// transaction.

import { readFileSync } from 'node:fs';

import { appliquerSchema } from '../fonctions.js';
import { ETAT, GENRE, ORIGINE } from './etats.js';
import { ANCIEN_NOM, CODE_QUOTIDIEN, DECALAGE_OB, FOYER, etatBascule, rebrancher } from './lecture.js';
import { identifiantMembre } from './service.js';

export const OBLIGATIONS_IMPORTEES = Object.freeze(Object.keys(CODE_QUOTIDIEN));
const SOURCES_VUE = Object.freeze(['seed', 'private', 'group', 'admin']);
const ROLES_ANNULATION_GM = Object.freeze(['declarant', 'witness', 'responsible', 'admin']);
const ROLES_ANNULATION_QUOTIDIEN = Object.freeze(['declarant', 'performer', 'admin']);

const formatHeure = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

// Horodatage Europe/Paris avec décalage, au format des anciennes tables.
export function horodatageParis(date = new Date()) {
  const p = Object.fromEntries(formatHeure.formatToParts(date).map(({ type, value }) => [type, value]));
  const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const decalage = Math.round((local - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const signe = decalage >= 0 ? '+' : '-';
  const abs = Math.abs(decalage);

  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${signe}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function tableExiste(db, nom) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom) !== undefined;
}

function lignes(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
}

function optionnel(db, table, sql, ...params) {
  return tableExiste(db, table) ? lignes(db, sql, ...params) : [];
}

export function lireAncien(fichier) {
  const ancien = JSON.parse(readFileSync(fichier, 'utf8'));

  if (!Array.isArray(ancien?.cycles) || !Array.isArray(ancien?.membres)) {
    throw new Error("Le fichier de l'ancien plan est illisible (scripts/ancien_plan.py).");
  }

  return ancien;
}

function nombreDeFaits(evenements) {
  const comptes = {};

  for (const evenement of evenements) {
    comptes[evenement.obligation] ??= {};
    comptes[evenement.obligation][evenement.performed_by] =
      (comptes[evenement.obligation][evenement.performed_by] ?? 0) + 1;
  }

  return comptes;
}

// Une anomalie bloquante empêche l'application ; les autres sont des informations.
function anomalie(bloquante, texte) {
  return { bloquante, texte };
}

function typeAnnulationGm(role) {
  return ROLES_ANNULATION_GM.includes(role) ? role : 'declarant';
}

// ============================================================
// PLAN D'IMPORT (lecture seule)
// ============================================================

export function construirePlan(db, { ancien, gelDe, ordreVolets = null }) {
  const anomalies = [];
  const nomsMembres = new Set(lignes(db, 'SELECT name FROM members').map((m) => m.name));

  for (const nom of ancien.membres) {
    if (!nomsMembres.has(nom)) anomalies.push(anomalie(true, `Membre de l'ancien plan absent de la base : ${nom}.`));
  }

  // Grand ménage : cycles posés ou figés de l'ancien plan.
  const cycles = [];

  for (const cycle of ancien.cycles) {
    const taches = [];

    for (const [tache, info] of Object.entries(cycle.taches)) {
      const id = `cleaning:${cycle.dimanche}:${tache}`;
      const ligne = tableExiste(db, 'tm_tasks')
        ? db.prepare('SELECT * FROM tm_tasks WHERE id = ?').get(id) : undefined;

      if (info.etat === 'annulé' || ligne?.status === 'cancelled') continue;

      let titulaire = info.titulaire;

      if (ligne && ligne.assigned_to !== info.titulaire) {
        anomalies.push(anomalie(false,
          `Cycle ${cycle.dimanche} ${tache} : titulaire ${info.titulaire} dans le plan, ${ligne.assigned_to} dans la base ; la base fait foi.`));
        titulaire = ligne.assigned_to;
      }

      taches.push({
        tache, id, titulaire,
        etat: ligne ? (ligne.status === 'completed' ? ETAT.FAIT : ETAT.PREVU) : (info.etat === 'fait' ? ETAT.FAIT : ETAT.PREVU),
        completeLe: ligne?.completed_at ?? null,
        completePar: ligne?.completed_by ?? null
      });
    }

    if (taches.length) {
      cycles.push({
        dimanche: cycle.dimanche, echeance: cycle.echeance, gel: gelDe(cycle.dimanche), taches
      });
    }
  }

  const idsGm = new Set(cycles.flatMap((c) => c.taches.map((t) => t.id)));
  const completes = optionnel(db, 'tm_events', `
    SELECT id, event_key, task_id, actor, happened_at FROM tm_events WHERE action = 'completed'
    ORDER BY happened_at, id`).filter((e) => idsGm.has(e.task_id));
  const annulationsGm = optionnel(db, 'hk_completion_reversals', `
    SELECT task_id, generation, original_event_key, reversed_by, role, reversed_at FROM hk_completion_reversals
    ORDER BY reversed_at, id`).filter((r) => idsGm.has(r.task_id));
  const annulees = new Set(annulationsGm.map((r) => r.original_event_key));
  const evenementsGm = [];

  for (const e of completes) {
    const genre = e.event_key.split(':')[0];

    if (!['declare', 'attest', 'replace'].includes(genre)) {
      anomalies.push(anomalie(true, `Événement du grand ménage de forme inconnue : ${e.event_key}.`));
      continue;
    }

    evenementsGm.push({ ...e, genre, annule: annulees.has(e.event_key) });
  }

  // Auteur du tour fait : celui qui l'a fait (le responsable pour une déclaration ou un témoignage,
  // le remplaçant pour un remplacement), d'après la dernière déclaration non annulée.
  for (const cycle of cycles) {
    for (const tour of cycle.taches) {
      if (tour.etat !== ETAT.FAIT) continue;

      const vivants = evenementsGm.filter((e) => e.task_id === tour.id && !e.annule);
      const dernier = vivants.at(-1);

      if (!dernier) {
        anomalies.push(anomalie(true, `${tour.id} est faite sans événement de déclaration actif.`));
        continue;
      }

      tour.auteur = dernier.genre === 'replace' ? dernier.actor : tour.titulaire;
    }
  }

  // Quotidien : tous les « fait » (voulus par les vues), les annulations, les remplacements de volets.
  const faits = lignes(db, `
    SELECT id, event_key, obligation, day, performed_by, declared_by, holder_before, source, source_ref, created_at
    FROM ob_events WHERE action = 'done' ORDER BY created_at, id`);
  const voids = lignes(db, 'SELECT event_id, voided_by, role, voided_at FROM ob_event_voids ORDER BY voided_at');
  const voidsParEvenement = new Map(voids.map((v) => [v.event_id, v]));
  const besoins = lignes(db, "SELECT COUNT(*) AS n FROM ob_events WHERE action = 'need'")[0].n;

  for (const fait of faits) {
    if (!OBLIGATIONS_IMPORTEES.includes(fait.obligation)) {
      anomalies.push(anomalie(true, `Obligation inconnue du nouveau moteur : ${fait.obligation} (événement ${fait.id}).`));
    }

    if (!nomsMembres.has(fait.performed_by)) {
      anomalies.push(anomalie(true, `Événement ${fait.id} fait par ${fait.performed_by}, qui n'est pas un membre.`));
    }

    if (!SOURCES_VUE.includes(fait.source)) {
      anomalies.push(anomalie(true, `Événement ${fait.id} de source inconnue : ${fait.source}.`));
    }

    if (fait.declared_by !== 'seed' && !nomsMembres.has(fait.declared_by)) {
      anomalies.push(anomalie(false, `Événement ${fait.id} déclaré par ${fait.declared_by} (pas un membre) : déclarant lu comme l'auteur.`));
    }
  }

  const surcharges = optionnel(db, 'ob_calendar_overrides', `
    SELECT id, obligation, day, member, origin, agreement_id, created_at, revoked_at
    FROM ob_calendar_overrides ORDER BY id`);

  for (const s of surcharges) {
    if (s.obligation !== 'shutters') anomalies.push(anomalie(true, `Remplacement de calendrier non géré : ${s.obligation}.`));
    if (!nomsMembres.has(s.member)) anomalies.push(anomalie(true, `Remplacement de volets vers ${s.member}, qui n'est pas un membre.`));
  }

  const echeances = optionnel(db, 'tg_cycle_overrides', 'SELECT cycle_sunday, deadline_day FROM tg_cycle_overrides');

  for (const exception of echeances) {
    const cycle = cycles.find((c) => c.dimanche === exception.cycle_sunday);

    if (cycle && cycle.echeance !== exception.deadline_day) {
      anomalies.push(anomalie(true,
        `Cycle ${cycle.dimanche} : échéance ${cycle.echeance} dans le plan, ${exception.deadline_day} dans la base.`));
    }
  }

  const actifs = faits.filter((f) => !voidsParEvenement.has(f.id));

  return {
    membres: ancien.membres,
    cycles,
    evenementsGm,
    annulationsGm,
    faits,
    voids,
    surcharges,
    echeances,
    besoins,
    anomalies,
    ordreVolets,
    compteurs: nombreDeFaits(actifs),
    resume: {
      membres: ancien.membres.length,
      cycles: cycles.map((c) => `${c.dimanche} échéance ${c.echeance} ${c.taches.length} tours (${c.taches.filter((t) => t.etat === ETAT.FAIT).length} faits)`),
      evenementsGrandMenage: evenementsGm.length,
      annulationsGrandMenage: annulationsGm.length,
      faitsQuotidien: faits.length,
      annulationsQuotidien: voids.length,
      remplacementsDeVolets: surcharges.length,
      besoinsRestantsDansObEvents: besoins,
      compteursBruts: nombreDeFaits(actifs)
    }
  };
}

// ============================================================
// LIVRAISONS ET MESSAGES EN COURS
// ============================================================

// Les raisons de refuser d'appliquer maintenant (jour J : tout est arrêté).
export function obstacles(db) {
  const obstacles = [];
  const compte = (table, colonne, valeurs) => (tableExiste(db, table)
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${colonne} IN (${valeurs.map(() => '?').join(',')})`)
      .get(...valeurs).n
    : 0);

  for (const table of ['nm_delivery', 'ob_delivery']) {
    const n = compte(table, 'status', ['reserved']);

    if (n) obstacles.push(`${n} livraison(s) réservée(s) dans ${table} : attends l'envoi ou l'expiration.`);
  }

  const entrees = compte('wa_entree', 'etat', ['reçu', 'en cours']);

  if (entrees) obstacles.push(`${entrees} message(s) reçu(s) pas encore traité(s) dans wa_entree.`);

  const sorties = compte('wa_sortie', 'etat', ['en cours']);

  if (sorties) obstacles.push(`${sorties} réponse(s) en cours d'envoi dans wa_sortie.`);

  return obstacles;
}

// ============================================================
// APPLIQUER
// ============================================================

function ajoutes(db, table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

const TABLES_IMPORT = ['fo_membres', 'tr_cycles', 'tr_tours', 'tr_evenements', 'tr_bascule'];

export function compterLignes(db) {
  return Object.fromEntries(TABLES_IMPORT.map((table) => [table, tableExiste(db, table) ? ajoutes(db, table) : 0]));
}

function insererEvenement(db, e) {
  db.prepare(`
    INSERT OR IGNORE INTO tr_evenements (foyer_id, tour_id, cycle_id, action, acteur_id, temoin_id, le, source, motif, cle)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(FOYER, e.tourId ?? null, e.cycleId ?? null, e.action, e.acteurId ?? null, e.temoinId ?? null,
    e.le, e.source, e.motif ?? null, e.cle);
}

function tourIdParCle(db, cle) {
  return db.prepare('SELECT id, cycle_id FROM tr_tours WHERE cle = ?').get(cle);
}

function membreOuNul(db, nom, membres) {
  return nom && membres.has(nom) ? identifiantMembre(db, nom) : null;
}

// Ordre de rotation des volets, pour retrouver le « prévu » d'un remplacement de calendrier.
function titulaireDeVolets(ordre, ancre, jour) {
  if (!ordre?.length || !ancre) return null;

  const jours = Math.round((Date.parse(`${jour}T12:00:00Z`) - Date.parse(`${ancre.day}T12:00:00Z`)) / 86_400_000);
  const depart = ordre.indexOf(ancre.member);
  const rang = (((depart + jours) % ordre.length) + ordre.length) % ordre.length;

  return ordre[rang];
}

export function appliquer(db, plan, {
  jour, faiteLe, relancer = false, snapshotId = null, apresImport = null, verifier = true, schema = true
}) {
  const refus = obstacles(db);

  if (refus.length) throw new Error(`Application refusée. ${refus.join(' ')}`);

  const bloquantes = plan.anomalies.filter((a) => a.bloquante);

  if (bloquantes.length) throw new Error(`Application refusée. ${bloquantes.map((a) => a.texte).join(' ')}`);

  const membres = new Set(lignes(db, 'SELECT name FROM members').map((m) => m.name));

  db.exec('BEGIN IMMEDIATE');

  try {
    if (schema) appliquerSchema(db);

    const etat = etatBascule(db);

    if (etat.actif && !relancer) throw new Error('La bascule est déjà active. Relance avec --relancer pour vérifier sans doublon.');

    const avant = compterLignes(db);
    const snapshot = snapshotId ?? db.prepare('SELECT MAX(id) AS id FROM rg_snapshots').get()?.id ?? null;

    plan.membres.forEach((nom, rang) => {
      db.prepare("INSERT OR IGNORE INTO fo_membres (foyer_id, member_id, etat, ordre) VALUES (?, ?, 'accepté', ?)")
        .run(FOYER, identifiantMembre(db, nom), rang + 1);
    });

    for (const cycle of plan.cycles) {
      const etatCycle = jour > cycle.echeance ? 'échu' : (jour >= cycle.dimanche ? 'en cours' : 'annoncé');

      db.prepare(`
        INSERT OR IGNORE INTO tr_cycles (foyer_id, dimanche, echeance, etat, fige_le, snapshot_id) VALUES (?, ?, ?, ?, ?, ?)
      `).run(FOYER, cycle.dimanche, cycle.echeance, etatCycle, cycle.gel, snapshot);

      const cycleId = db.prepare('SELECT id FROM tr_cycles WHERE foyer_id = ? AND dimanche = ?').get(FOYER, cycle.dimanche).id;

      for (const tour of cycle.taches) {
        db.prepare(`
          INSERT OR IGNORE INTO tr_tours
            (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, snapshot_id, origine)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(`gm:${cycle.dimanche}:${tour.tache}`, FOYER, tour.tache, GENRE.GRAND_MENAGE, cycleId, cycle.echeance,
          identifiantMembre(db, tour.titulaire), tour.auteur ? identifiantMembre(db, tour.auteur) : null,
          tour.etat, snapshot, ORIGINE.IMPORT);
      }
    }

    // Journal du grand ménage, dans l'ordre du temps : un « fait » avant son annulation à la seconde près.
    const chronologie = [
      ...plan.evenementsGm.map((e) => ({ type: 'fait', le: e.happened_at, rang: 0, e })),
      ...plan.annulationsGm.map((r) => ({ type: 'annule', le: r.reversed_at, rang: 1, e: r }))
    ].sort((a, b) => (a.le < b.le ? -1 : a.le > b.le ? 1 : a.rang - b.rang));

    for (const { type, e } of chronologie) {
      const [, dimanche, tache] = (type === 'fait' ? e.task_id : e.task_id).split(':');
      const tour = tourIdParCle(db, `gm:${dimanche}:${tache}`);

      if (!tour) continue;

      if (type === 'fait') {
        const acteurId = membreOuNul(db, e.actor, membres);

        insererEvenement(db, {
          tourId: tour.id, cycleId: tour.cycle_id,
          action: e.genre === 'replace' ? 'remplacé' : 'fait',
          acteurId, temoinId: e.genre === 'attest' ? acteurId : null,
          le: e.happened_at, source: 'import', cle: e.event_key
        });
      } else {
        insererEvenement(db, {
          tourId: tour.id, cycleId: tour.cycle_id, action: 'annulé', acteurId: membreOuNul(db, e.reversed_by, membres),
          le: e.reversed_at, source: 'import', motif: typeAnnulationGm(e.role), cle: `annule:${e.original_event_key}`
        });
      }
    }

    // Quotidien : un tour importé par déclaration, avec son événement.
    const eventKeyParId = new Map();

    for (const fait of plan.faits) {
      const tache = CODE_QUOTIDIEN[fait.obligation];
      const performerId = identifiantMembre(db, fait.performed_by);
      const titulaireId = membreOuNul(db, fait.holder_before, membres) ?? performerId;
      const void_ = plan.voids.find((v) => v.event_id === fait.id);
      const declarantId = fait.declared_by !== 'seed' && membres.has(fait.declared_by)
        ? identifiantMembre(db, fait.declared_by) : performerId;

      eventKeyParId.set(fait.id, fait.event_key);

      db.prepare(`
        INSERT OR IGNORE INTO tr_tours
          (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, auteur_id, etat, snapshot_id, origine)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
      `).run(`q:${fait.event_key}`, FOYER, tache, GENRE.QUOTIDIEN, fait.day, titulaireId, performerId,
        void_ ? ETAT.ANNULE : ETAT.FAIT, snapshot, ORIGINE.IMPORT);

      const tour = tourIdParCle(db, `q:${fait.event_key}`);

      insererEvenement(db, {
        tourId: tour.id, action: 'fait', acteurId: performerId,
        temoinId: declarantId !== performerId ? declarantId : null,
        le: fait.created_at, source: fait.source, cle: fait.event_key
      });
    }

    for (const v of plan.voids) {
      const cle = eventKeyParId.get(v.event_id);

      if (!cle) continue;

      const tour = tourIdParCle(db, `q:${cle}`);

      insererEvenement(db, {
        tourId: tour.id, action: 'annulé', acteurId: membreOuNul(db, v.voided_by, membres), le: v.voided_at,
        source: 'import', motif: ROLES_ANNULATION_QUOTIDIEN.includes(v.role) ? v.role : 'declarant', cle: `annule:${cle}`
      });
    }

    // Remplacements du calendrier des volets (accord ou administration).
    for (const s of plan.surcharges) {
      const versId = identifiantMembre(db, s.member);
      const prevu = titulaireDeVolets(plan.ordreVolets?.order, plan.ordreVolets?.anchor, s.day);
      const deId = prevu && membres.has(prevu) ? identifiantMembre(db, prevu) : versId;
      const accord = s.agreement_id ?? `ov${s.id}`;
      const cleEchange = `echange:${accord}:${s.day}`;

      db.prepare(`
        INSERT OR IGNORE INTO tr_tours (cle, foyer_id, tache, genre, cycle_id, jour, titulaire_id, etat, snapshot_id, origine)
        VALUES (?, ?, 'volets', ?, NULL, ?, ?, ?, ?, ?)
      `).run(`v:${s.day}`, FOYER, GENRE.QUOTIDIEN, s.day, s.revoked_at ? deId : versId, ETAT.PREVU, snapshot, ORIGINE.IMPORT);

      const tour = tourIdParCle(db, `v:${s.day}`);

      insererEvenement(db, {
        tourId: tour.id, action: 'échangé', acteurId: versId, le: s.created_at, source: 'import',
        motif: JSON.stringify({ accord: s.agreement_id ?? null, de: deId, vers: versId, prevu: deId }), cle: cleEchange
      });

      if (s.revoked_at) {
        insererEvenement(db, {
          tourId: tour.id, action: 'annulé', acteurId: versId, le: s.revoked_at, source: 'import', motif: 'revert',
          cle: `annule:${cleEchange}`
        });
      }
    }

    if (!etat.actif) {
      // Après un retour arrière la ligne existe, désactivée : on la réactive avec le nouveau jour.
      db.prepare(`
        INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (?, ?, ?, 1)
        ON CONFLICT (foyer_id) DO UPDATE SET jour = excluded.jour, faite_le = excluded.faite_le, active = 1
      `).run(FOYER, jour, faiteLe);
    }

    apresImport?.(db);

    const apres = compterLignes(db);
    let ecarts = [];

    if (verifier) {
      rebrancher(db);
      ecarts = verifierLecture(db, plan);

      if (ecarts.length) {
        throw new Error(`Les vues ne rendent pas les anciennes lignes, rien n'est écrit. ${JSON.stringify(ecarts)}`);
      }
    }

    db.exec('COMMIT');

    return {
      ajoutes: Object.fromEntries(TABLES_IMPORT.map((t) => [t, apres[t] - avant[t]])),
      avant, apres, ecarts, relance: etat.actif
    };
  } catch (erreur) {
    try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
    throw erreur;
  }
}

// ============================================================
// LES VUES RENDENT LES ANCIENNES LIGNES (E01-REQ-21 lecteurs)
// ============================================================

// À appeler sur une connexion dont les vues sont créées : « main.X » est l'ancienne table,
// « temp.X » la vue. Retourne les différences (vide si tout est identique).
export function verifierLecture(db, plan = null) {
  const ids = plan ? plan.cycles.flatMap((c) => c.taches.map((t) => `'${t.id}'`)) : null;
  const filtreTaches = ids?.length ? ` AND id IN (${ids.join(',')})` : '';
  const filtreEvenements = ids?.length ? ` AND task_id IN (${ids.join(',')})` : '';
  const comparaisons = {
    tm_tasks: {
      colonnes: 'id, task_code, assigned_to, due_at, status, completed_at, completed_by',
      ancien: `SELECT id, task_code, assigned_to, due_at, status, completed_at, completed_by FROM main.tm_tasks WHERE cleaning = 1 AND status != 'cancelled'${filtreTaches}`,
      // Les cycles pas encore générés par l'ancien système (27/12, 10/01) n'ont pas de ligne à comparer.
      vue: 'SELECT id, task_code, assigned_to, due_at, status, completed_at, completed_by FROM temp.tm_tasks WHERE id IN (SELECT id FROM main.tm_tasks)'
    },
    tm_events: {
      ancien: `SELECT event_key, task_id, action, actor, happened_at FROM main.tm_events WHERE action = 'completed'${filtreEvenements}`,
      vue: 'SELECT event_key, task_id, action, actor, happened_at FROM temp.tm_events'
    },
    ob_events: {
      ancien: 'SELECT event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at FROM main.ob_events',
      vue: 'SELECT event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at FROM temp.ob_events'
    },
    ob_event_voids: {
      ancien: `SELECT e.event_key, v.voided_by, v.role, v.voided_at FROM main.ob_event_voids v JOIN main.ob_events e ON e.id = v.event_id`,
      vue: `SELECT e.event_key, v.voided_by, v.role, v.voided_at FROM temp.ob_event_voids v JOIN temp.ob_events e ON e.id = v.event_id`
    },
    ob_calendar_overrides: {
      ancien: 'SELECT obligation, day, member, origin, agreement_id, created_at, revoked_at FROM main.ob_calendar_overrides',
      vue: 'SELECT obligation, day, member, origin, agreement_id, created_at, revoked_at FROM temp.ob_calendar_overrides'
    },
    hk_completion_reversals: {
      ancien: `SELECT task_id, generation, original_event_key, reversed_by, role, reversed_at FROM main.hk_completion_reversals WHERE 1 = 1${filtreEvenements}`,
      vue: 'SELECT task_id, generation, original_event_key, reversed_by, role, reversed_at FROM temp.hk_completion_reversals'
    },
    tg_cycle_overrides: {
      ancien: 'SELECT cycle_sunday, deadline_day FROM main.tg_cycle_overrides',
      vue: 'SELECT cycle_sunday, deadline_day FROM temp.tg_cycle_overrides'
    }
  };
  const ecarts = [];

  for (const [nom, { ancien, vue }] of Object.entries(comparaisons)) {
    if (!tableExiste(db, nom)) continue;

    const manquantes = lignes(db, `${ancien} EXCEPT ${vue}`);
    const enPlus = lignes(db, `${vue} EXCEPT ${ancien}`);

    if (manquantes.length || enPlus.length) {
      ecarts.push({ vue: nom, manquantes: manquantes.slice(0, 5), enPlus: enPlus.slice(0, 5), nombre: manquantes.length + enPlus.length });
    }
  }

  return ecarts;
}

// ============================================================
// RETOUR ARRIÈRE : REJEU DANS LES ANCIENNES TABLES
// ============================================================

function nomDe(db, id) {
  return id === null || id === undefined ? null : db.prepare('SELECT name FROM members WHERE id = ?').get(id)?.name ?? null;
}

// Jour déclaré porté par le motif d'un fait du quotidien ({"jour": "AAAA-MM-JJ"}), ou null : même
// lecture que la vue ob_events (json_valid puis json_extract).
function jourDuMotif(motif) {
  if (typeof motif !== 'string') return null;

  try {
    const valeur = JSON.parse(motif);

    return valeur !== null && typeof valeur === 'object' && typeof valeur.jour === 'string' ? valeur.jour : null;
  } catch {
    return null;
  }
}

export function retour(db, { jour, maintenant = horodatageParis() }) {
  const etat = etatBascule(db);

  if (!tableExiste(db, 'tr_bascule') || !etat.jour) throw new Error("Aucune bascule n'a été faite sur cette base.");

  const rapport = {
    desactivee: etat.actif, rejoues: { tm_events: 0, tm_tasks: 0, ob_events: 0, ob_event_voids: 0, hk_completion_reversals: 0, hk_task_attestations: 0, hk_task_replacements: 0, ob_calendar_overrides: 0, hk_task_reassignments: 0 },
    perdus: { dettes: [], partiels: [], echangesDuCycleSuivant: 0, contestationsEtSignalements: 0, toursLies: 0, nonRejoues: [] },
    consignes: []
  };

  db.exec('BEGIN IMMEDIATE');

  try {
    db.prepare('UPDATE tr_bascule SET active = 0 WHERE foyer_id = ?').run(FOYER);

    const evenements = lignes(db, `
      SELECT e.id, e.tour_id, e.action, e.acteur_id, e.temoin_id, e.le, e.source, e.motif, e.cle,
             t.tache, t.genre, t.titulaire_id, t.jour, t.lie_a_tour_id, t.cycle_id, c.dimanche, e.cycle_id AS evenement_cycle
      FROM tr_evenements e LEFT JOIN tr_tours t ON t.id = e.tour_id LEFT JOIN tr_cycles c ON c.id = t.cycle_id
      ORDER BY e.id`);
    const tm = (id) => db.prepare('SELECT 1 FROM tm_tasks WHERE id = ?').get(id);
    const insertions = (resultat, table) => { if (resultat.changes) rapport.rejoues[table] += 1; };
    const dejaTraites = [];

    for (const e of evenements) {
      const acteur = nomDe(db, e.acteur_id);
      const temoin = nomDe(db, e.temoin_id);

      if (e.action === 'contesté' || e.action === 'signalé') {
        rapport.perdus.contestationsEtSignalements += 1;
        continue;
      }

      if (e.action === 'raté') continue;

      if (e.genre === GENRE.GRAND_MENAGE) {
        const id = `cleaning:${e.dimanche}:${e.tache}`;

        if (!tm(id)) {
          rapport.perdus.nonRejoues.push(`${e.action} ${e.cle} : la tâche ${id} n'existe pas dans l'ancien système (crée le cycle avec l'ancien générateur d'abord).`);
          continue;
        }

        if (e.action === 'fait' || e.action === 'remplacé' || e.action === 'partiel') {
          if (e.action === 'partiel') rapport.perdus.partiels.push(e.cle);

          insertions(db.prepare(`INSERT OR IGNORE INTO tm_events (event_key, task_id, action, actor, happened_at) VALUES (?, ?, 'completed', ?, ?)`)
            .run(e.cle, id, temoin ?? acteur, e.le), 'tm_events');

          if (e.action === 'remplacé') {
            const accord = e.motif ? JSON.parse(e.motif).accord : null;
            const existe = accord !== null && db.prepare('SELECT 1 FROM hk_agreements WHERE id = ?').get(accord);

            if (existe) {
              const generation = db.prepare(`
                SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé' AND id < ?`).get(e.tour_id, e.id).n;

              insertions(db.prepare(`
                INSERT OR IGNORE INTO hk_task_replacements (task_id, generation, performer, responsible, agreement_id, event_key, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, generation, acteur, nomDe(db, e.titulaire_id), accord, e.cle, e.le), 'hk_task_replacements');
            } else {
              rapport.perdus.nonRejoues.push(`remplacé ${e.cle} : accord ${accord} introuvable dans hk_agreements.`);
            }
          }
        } else if (e.action === 'annulé' && e.cle.startsWith('annule:') && !e.cle.startsWith('annule:echange:')) {
          const originale = e.cle.slice(7);

          if (originale.endsWith(':aspirateur')) continue;

          const generation = db.prepare(`
            SELECT COUNT(*) AS n FROM tr_evenements WHERE tour_id = ? AND action = 'annulé' AND id < ? AND cle NOT LIKE 'annule:echange:%'`)
            .get(e.tour_id, e.id).n;
          const role = typeAnnulationGm(e.motif);
          let operation = null;

          if (role === 'admin') {
            operation = `retour-bascule:${e.cle}`;
            db.prepare(`
              INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
              VALUES (?, 'retour_bascule', '{}', 'Annulation faite après la bascule des tours, rejouée au retour arrière', 'retour', ?)
            `).run(operation, e.le);
          }

          insertions(db.prepare(`
            INSERT OR IGNORE INTO hk_completion_reversals
              (task_id, generation, original_event_key, before_json, attestation_json, reversed_by, role, source_ref, operation_key, reversed_at)
            VALUES (?, ?, ?, '{}', NULL, ?, ?, NULL, ?, ?)`).run(id, generation, originale, acteur ?? 'inconnu', role, operation, e.le), 'hk_completion_reversals');
        } else if (e.action === 'échangé' || (e.action === 'annulé' && e.cle.startsWith('annule:echange:'))) {
          dejaTraites.push(e);
        }

        continue;
      }

      // Quotidien.
      const obligation = ANCIEN_NOM[e.tache];

      if (e.lie_a_tour_id) {
        rapport.perdus.toursLies += 1;
        continue;
      }

      if (e.action === 'fait' || e.action === 'partiel') {
        if (e.action === 'partiel') rapport.perdus.partiels.push(e.cle);

        if (!SOURCES_VUE.includes(e.source) || e.source === 'seed' || e.source === 'admin') continue;

        const reference = e.cle.startsWith(`done:${obligation}:`) ? e.cle.slice(`done:${obligation}:`.length) : null;
        // Le jour déclaré, comme le lit la vue ob_events : celui du motif JSON, sinon le jour du tour.
        const jourDeclare = jourDuMotif(e.motif) ?? e.jour;

        insertions(db.prepare(`
          INSERT OR IGNORE INTO ob_events
            (event_key, obligation, action, day, performed_by, declared_by, holder_before, source, source_ref, operation_key, created_at)
          VALUES (?, ?, 'done', ?, ?, ?, ?, ?, ?, NULL, ?)`).run(e.cle, obligation, jourDeclare, acteur, temoin ?? acteur,
          nomDe(db, e.titulaire_id), e.source, reference, e.le), 'ob_events');
      } else if (e.action === 'annulé' && e.cle.startsWith('annule:') && !e.cle.startsWith('annule:echange:')
        && !e.cle.startsWith('annule:absence:')) {
        const ancien = db.prepare('SELECT id FROM ob_events WHERE event_key = ?').get(e.cle.slice(7));

        if (ancien) {
          insertions(db.prepare(`
            INSERT OR IGNORE INTO ob_event_voids (event_id, voided_by, role, source_ref, operation_key, voided_at)
            VALUES (?, ?, ?, NULL, NULL, ?)`).run(ancien.id, acteur ?? 'inconnu',
            ROLES_ANNULATION_QUOTIDIEN.includes(e.motif) ? e.motif : 'declarant', e.le), 'ob_event_voids');
        }
      } else if (e.action === 'échangé') {
        dejaTraites.push(e);
      } else if (e.action === 'annulé') {
        dejaTraites.push(e);
      }
    }

    // Échanges de volets : lignes ob_calendar_overrides, sans doublon, révoquées si annulées. Les remplacements
    // dus à une absence (clé absence:..., E04) passent ici comme les échanges, et leur révocation (annule:absence:...,
    // absence annulée ou raccourcie) les révoque : une absence annulée redevient active dans l'ancien système.
    for (const e of dejaTraites.filter((x) => x.tache === 'volets' && x.action === 'échangé')) {
      const motif = JSON.parse(e.motif);
      const membre = nomDe(db, motif.vers);
      const accord = motif.accord ?? null;
      const revoque = dejaTraites.find((x) => x.cle === `annule:${e.cle}`);

      if (accord !== null && !db.prepare('SELECT 1 FROM hk_agreements WHERE id = ?').get(accord)) {
        rapport.perdus.nonRejoues.push(`échange de volets ${e.cle} : accord ${accord} introuvable dans hk_agreements.`);
        continue;
      }

      const deja = db.prepare(`SELECT id FROM ob_calendar_overrides WHERE obligation = 'shutters' AND day = ? AND member = ? AND created_at = ?`)
        .get(e.jour, membre, e.le);

      if (!deja) {
        const operation = accord === null ? `retour-bascule:${e.cle}` : null;

        if (operation) {
          db.prepare(`INSERT OR IGNORE INTO ob_admin_ops (operation_key, kind, payload_json, reason, token, applied_at)
            VALUES (?, 'retour_bascule', '{}', 'Remplacement de volets rejoué au retour arrière', 'retour', ?)`).run(operation, e.le);
        }

        db.prepare(`INSERT INTO ob_calendar_overrides (obligation, day, member, origin, agreement_id, operation_key, created_at, revoked_at)
          VALUES ('shutters', ?, ?, ?, ?, ?, ?, ?)`).run(e.jour, membre, accord === null ? 'admin' : 'agreement', accord, operation, e.le, revoque?.le ?? null);
        rapport.rejoues.ob_calendar_overrides += 1;
      } else if (revoque) {
        db.prepare('UPDATE ob_calendar_overrides SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(revoque.le, deja.id);
      }
    }

    // Échanges du grand ménage : titulaires des tâches ouvertes, rejoués dans tm_tasks quand l'accord existe.
    const echangesGm = dejaTraites.filter((x) => x.genre === GENRE.GRAND_MENAGE && x.action === 'échangé');

    for (const e of echangesGm) {
      const motif = JSON.parse(e.motif);
      const revoque = dejaTraites.find((x) => x.cle === `annule:${e.cle}`);
      const id = `cleaning:${e.dimanche}:${e.tache}`;

      if (revoque || e.source === 'import') continue;

      const tache = db.prepare('SELECT assigned_to, status FROM tm_tasks WHERE id = ?').get(id);

      if (!tache) {
        rapport.perdus.echangesDuCycleSuivant += 1;
        continue;
      }

      const vers = nomDe(db, motif.vers);
      const de = nomDe(db, motif.de);

      if (tache.status === 'pending' && tache.assigned_to !== vers) {
        db.prepare('UPDATE tm_tasks SET assigned_to = ?, updated_at = ? WHERE id = ? AND status = ?').run(vers, e.le, id, 'pending');
        rapport.rejoues.tm_tasks += 1;
        rapport.consignes.push(`Échange rejoué dans tm_tasks pour ${id} (${de} vers ${vers}) ; hk_cycle_swaps n'est pas rejoué : le générateur ne verra pas l'échange sur les cycles suivants.`);
      }
    }

    // Statuts de tm_tasks cohérents avec les tours (completed / pending).
    const tours = lignes(db, `
      SELECT t.id, t.tache, t.etat, t.titulaire_id, c.dimanche FROM tr_tours t JOIN tr_cycles c ON c.id = t.cycle_id
      WHERE t.genre = 'grand ménage'`);

    for (const t of tours) {
      const id = `cleaning:${t.dimanche}:${t.tache}`;
      const ligne = db.prepare('SELECT status FROM tm_tasks WHERE id = ?').get(id);

      if (!ligne) continue;

      const termine = ['fait', 'partiel', 'remplacé'].includes(t.etat);
      const dernier = db.prepare(`SELECT le FROM tr_evenements WHERE tour_id = ? AND action IN ('fait', 'partiel', 'remplacé') ORDER BY id DESC LIMIT 1`).get(t.id);

      if (termine && ligne.status !== 'completed' && dernier) {
        db.prepare(`UPDATE tm_tasks SET status = 'completed', completed_at = ?, completed_by = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'in_progress')`)
          .run(dernier.le, nomDe(db, t.titulaire_id), dernier.le, id);
        rapport.rejoues.tm_tasks += 1;
      } else if (!termine && ligne.status === 'completed') {
        db.prepare(`UPDATE tm_tasks SET status = 'pending', completed_at = NULL, completed_by = NULL, updated_at = ? WHERE id = ? AND status = 'completed'`)
          .run(maintenant, id);
        rapport.rejoues.tm_tasks += 1;
      }
    }

    // Témoignages encore valables : une ligne d'attestation, comme l'ancien code la laisse.
    if (tableExiste(db, 'hk_task_attestations')) {
      for (const t of tours.filter((x) => x.etat === 'fait')) {
        const dernier = db.prepare(`SELECT cle, acteur_id, le FROM tr_evenements WHERE tour_id = ? AND action IN ('fait', 'partiel', 'remplacé') ORDER BY id DESC LIMIT 1`).get(t.id);

        if (dernier?.cle.startsWith('attest:') && tm(`cleaning:${t.dimanche}:${t.tache}`)) {
          insertions(db.prepare(`
            INSERT OR IGNORE INTO hk_task_attestations (task_id, cycle_sunday, witness, responsible, source_message_key, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`).run(`cleaning:${t.dimanche}:${t.tache}`, t.dimanche, nomDe(db, dernier.acteur_id), nomDe(db, t.titulaire_id), dernier.cle, dernier.le), 'hk_task_attestations');
        }
      }
    }

    rapport.perdus.dettes = lignes(db, `
      SELECT d.tache, r.name AS remplace, p.name AS remplacant, d.cree_le AS creeLe, d.soldee_par_tour_id IS NOT NULL AS soldee, d.annulee_le IS NOT NULL AS annulee
      FROM tr_dettes d JOIN members r ON r.id = d.remplace_id JOIN members p ON p.id = d.remplacant_id ORDER BY d.id`);

    // Les cycles que le nouveau moteur a déjà ouverts (dimanche passé) et que l'ancien système n'a
    // pas : l'ancien générateur doit les créer, du plus ancien au plus récent, avant que ce retour
    // puisse rejouer leurs déclarations.
    const manquants = jour
      ? lignes(db, 'SELECT dimanche FROM tr_cycles WHERE foyer_id = ? AND dimanche <= ? ORDER BY dimanche', FOYER, jour)
        .map((cycle) => cycle.dimanche)
        .filter((dimanche) => !db.prepare("SELECT 1 FROM tm_tasks WHERE id LIKE ?").get(`cleaning:${dimanche}:%`))
      : [];

    if (manquants.length) {
      rapport.consignes.push(`Cycles absents de tm_tasks : ${manquants.join(', ')}. Crée chacun, dans cet ordre, avec python3 engine/task_generator.py cleaning --sunday <dimanche> --apply, puis relance ce retour jusqu'à ce qu'il ne rejoue plus rien.`);
    }

    db.exec('COMMIT');
  } catch (erreur) {
    try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
    throw erreur;
  }

  return rapport;
}

export { DECALAGE_OB };
