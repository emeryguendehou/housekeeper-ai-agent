// Aides des essais de l'envoi par l'agent proactif. Pas un fichier de test : le motif « test/**/*.test.js »
// ne le lance pas. Base de production d'essai (comme e02Regroupement.test.js), vrais transports, vraie boucle
// (noyau/reflexion.js) avec un faux Gemini, faux envoi WhatsApp. Aucun réseau, numéros fictifs, aucune vraie base.
//
// HK_TRANSPORT_SRC : dossier « src » d'un autre arbre (ancien code, archive de HEAD), pour comparer les envois avant et
// après (agentActivationInertie.test.js). Seul le transport (productionOutboxSender.js et ses voisins) vient de
// cet arbre ; tout le reste (schéma, outils) vient de l'arbre courant.

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { appliquerSchema, chargerFonctions } from '../src/fonctions.js';
import { initializeHouseholdTools } from '../src/householdTools.js';
import { initializeReactionDone } from '../src/reactionDone.js';
import { initializeDoneAnnounce } from '../src/doneAnnounce.js';
import { initializeDigest } from '../src/weeklyDigest.js';
import { CONFIG_DIR, FIXTURES, OBLIGATIONS_FILE, OB_SCHEMA, addOperation } from './obligationsHelpers.js';

const SRC = process.env.HK_TRANSPORT_SRC
  ? pathToFileURL(`${process.env.HK_TRANSPORT_SRC}/`).href
  : new URL('../src/', import.meta.url).href;

if (process.env.HK_TRANSPORT_SRC) await import(new URL('completionFlow.js', SRC).href);

const transport = await import(new URL('productionOutboxSender.js', SRC).href);

export const { createProductionOutboxSender, RECIPIENT_GAP_ENV, taskFingerprint } = transport;
// La boucle vient du même arbre que le transport (comparaison avant et après).
const { createReflexion } = await import(new URL('noyau/reflexion.js', SRC).href);
export const ARBRE_COURANT = !process.env.HK_TRANSPORT_SRC;

const PRODUCTION_SCHEMA = readFileSync(join(FIXTURES, 'production_schema.sql'), 'utf8');
const AGREEMENTS_SCHEMA = readFileSync(join(FIXTURES, 'agreements_schema.sql'), 'utf8');
const REMINDER_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_reminder_cases.json'), 'utf8'));
const OBLIGATION_CASES = JSON.parse(readFileSync(join(FIXTURES, 'obligation_delivery_cases.json'), 'utf8'));

export const RACINE = mkdtempSync(join(tmpdir(), 'hk-lot7-'));

export const GROUP = '120363000000000000@g.us';
export const JID = { 1: '33600000001@s.whatsapp.net', 2: '33600000002@s.whatsapp.net', 3: '33600000003@s.whatsapp.net' };
export const NOMS = { 1: 'Alex', 2: 'Bruno', 3: 'Chris' };
export const MEMBRE = { Alex: 1, Bruno: 2, Chris: 3 };
export const heure = (jour, hhmm = '10:00') => new Date(`${jour}T${hhmm}:00+01:00`);

// Jour des essais : samedi 26 décembre 2026, cycle du 13/12 (comme le test des textiles et du retard de e02).
export const JOUR = '2026-12-26';
export const MISE_A_JOUR = '2026-12-25T08:00:00.000Z';
export const CLE_TEXTILES = `ob:laundry:nudge:${JOUR}:m2`;
export const CLE_RETARD = `ob:dishwasher:retard:${JOUR}:m2`;

const CYCLE = {
  echeance: '2026-12-19T12:00:00+01:00',
  cible: { bathroom: 'Alex', toilets: 'Alex', kitchen: 'Bruno', vacuum_deep: 'Bruno', common: 'Chris', mop: 'Chris' }
};

const TABLE_AUDIT = `CREATE TABLE IF NOT EXISTS hk_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, happened_at TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
  before_value TEXT, after_value TEXT, origin TEXT NOT NULL, ref TEXT, reason TEXT)`;

let compteur = 0;

// Un monde d'essai : base neuve, outils pour la remplir, la lire, faire tourner la boucle et le transport.
// agent : la fonction agent_proactif est allumée. pilotage : { m1: 'actif', groupe: 'a_blanc' }. regroupement : la fonction
// de regroupement des messages. silence : jours de fête sans message. sansPresentation : membres jamais présentés.
export function monde({
  agent = true, pilotage = {}, regroupement = false, silence = null, sansPresentation = [], demandes = true
} = {}) {
  compteur += 1;

  const dir = mkdtempSync(join(RACINE, `monde-${compteur}-`));
  const dbFile = join(dir, 'essai.sqlite');
  const db = new DatabaseSync(dbFile);

  db.exec(PRODUCTION_SCHEMA);
  db.exec(OB_SCHEMA);
  addOperation(db);
  db.exec(AGREEMENTS_SCHEMA);
  initializeHouseholdTools(db);
  initializeReactionDone(db);
  initializeDoneAnnounce(db);
  initializeDigest(db);
  db.exec(TABLE_AUDIT);
  appliquerSchema(db);

  for (const { nom } of chargerFonctions()) {
    const allumee = nom === 'regroupement' ? regroupement
      : nom === 'aspirateur_jour_meme' ? false
        : nom === 'agent_proactif' ? agent
          : nom === 'demandes' ? demandes
            : nom !== 'silence_fetes' || silence !== null;

    db.prepare(`INSERT INTO sw_fonctions (nom, allumee, cle_operation, mis_a_jour) VALUES (?, ?, 'essai', 'x')
      ON CONFLICT(nom) DO UPDATE SET allumee = excluded.allumee`).run(nom, allumee ? 1 : 0);
  }

  for (const [id, nom] of Object.entries(NOMS)) {
    db.prepare('INSERT INTO members (id, name, whatsapp_id, active) VALUES (?, ?, ?, 1)').run(id, nom, JID[id]);
    db.prepare(`INSERT INTO hk_member_identity (member_id, status, private_delivery_enabled, intro_sent_at, updated_at)
      VALUES (?, 'verified', 1, ?, 'x')`).run(id, sansPresentation.includes(nom) ? null : '2026-12-08T21:00:00+01:00');
  }

  for (const [code, nom] of Object.entries(CYCLE.cible)) {
    db.prepare(`INSERT INTO tm_tasks (id, task_code, assigned_to, due_at, status, cleaning, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 1, 'x', 'x')`).run(`cleaning:2026-12-13:${code}`, code, nom, CYCLE.echeance);
  }

  if (silence) {
    db.prepare(`INSERT INTO rg_snapshots (foyer_id, empreinte, regles_json, valide_le, fichiers_json)
      VALUES (1, 'e0', ?, '2026-12-01T10:00:00.000Z', '{}')`).run(JSON.stringify({
      messages: { silence: { id: 'messages.silence', valeur: silence, depuis: '2026-12-01', pourquoi: 'Jours de fête' } }
    }));
  }

  for (const [cible, etat] of Object.entries(pilotage)) {
    db.prepare('INSERT INTO ag_pilotage (cible, etat, mis_a_jour) VALUES (?, ?, ?)').run(cible, etat, MISE_A_JOUR);
  }

  db.close();

  function sql(requete, ...params) {
    const base = new DatabaseSync(dbFile);

    try {
      return /^\s*select/i.test(requete)
        ? base.prepare(requete).all(...params).map((ligne) => ({ ...ligne }))
        : base.prepare(requete).run(...params);
    } finally {
      base.close();
    }
  }

  function avecBase(travail) {
    const base = new DatabaseSync(dbFile);
    let asynchrone = false;

    try {
      const resultat = travail(base);

      if (resultat && typeof resultat.then === 'function') {
        asynchrone = true;

        return resultat.finally(() => base.close());
      }

      return resultat;
    } finally {
      if (!asynchrone) base.close();
    }
  }

  const statuts = (table) => Object.fromEntries(
    sql(`SELECT delivery_key, status, status_reason FROM ${table} ORDER BY delivery_key`)
      .map((l) => [l.delivery_key, l.status_reason ? `${l.status}:${l.status_reason}` : l.status])
  );

  // Ligne du grand ménage (nm_delivery) du cycle d'essai.
  function planifierNm(cle, kind, jour, { membre = null, body = 'Texte du grand ménage.' } = {}) {
    const ids = Object.entries(CYCLE.cible).filter(([, nom]) => !membre || nom === membre)
      .map(([code]) => `cleaning:2026-12-13:${code}`).sort();
    const taches = ids.map((id) => sql('SELECT id, task_code, assigned_to, due_at FROM tm_tasks WHERE id = ?', id)[0]);

    sql(`INSERT INTO nm_delivery (delivery_key, kind, audience, member_id, cycle_sunday, delivery_day, task_ids, fingerprint,
           body, preference_applies, priority, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '2026-12-13', ?, ?, ?, ?, ?, ?, 'planned', 'x', 'x')`,
    cle, kind, membre ? 'member' : 'group', membre ? MEMBRE[membre] : null, jour, JSON.stringify(ids),
    taskFingerprint(taches), body, kind === 'cleaning_reminder' ? 1 : 0,
    { introduction: 0, cleaning_announcement: 0, cleaning_assignment: 1, cleaning_reminder: 2 }[kind]);
  }

  function planifierOb({
    cle, obligation, kind, membre, jour, notBefore = '10:00', stateRef, body = 'Le texte du message.', audience = 'member',
    priority = 0, statut = 'planned', messageId = null, envoye = null, creePar = 'scheduler'
  }) {
    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           preference_scope, priority, created_by, status, message_id, sent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'x', 'x')`,
    cle, obligation, kind, audience, audience === 'group' ? null : MEMBRE[membre], jour, notBefore, stateRef, body,
    obligation, priority, creePar, statut, messageId, envoye);
  }

  // Les textiles de Bruno (premier avis) et l'écart de Bruno au lave-vaisselle (retard, peut être tu), tels que e02 les pose.
  function planterTextilesEtRetard(jour = JOUR) {
    const trois = REMINDER_CASES.retard.find((s) => s.name.startsWith('trois tours d\'Alex'));

    for (const e of trois.events) {
      sql(`INSERT OR IGNORE INTO ob_events (id, event_key, obligation, action, day, performed_by, declared_by, source, source_ref, created_at)
           VALUES (?, ?, ?, 'done', ?, ?, ?, 'private', ?, ?)`,
      e.id, `done:${e.obligation}:fx${e.id}`, e.obligation, e.day, e.performed_by, e.declared_by ?? e.performed_by, `fx${e.id}`,
      `${e.day}T09:00:00+01:00`);
    }

    const bruno = trois.candidates.find((c) => c.member === 'Bruno');

    planifierOb({
      cle: `ob:laundry:nudge:${jour}:m2`, obligation: 'laundry', kind: 'turn_nudge', membre: 'Bruno', jour,
      stateRef: `Bruno|${jour}`, body: 'Rappel des textiles.'
    });
    planifierOb({
      cle: `ob:dishwasher:retard:${jour}:m2`, obligation: 'dishwasher', kind: 'retard_alert', membre: 'Bruno', jour,
      stateRef: bruno.state_ref, body: 'Écart de Bruno au lave-vaisselle.', priority: 2
    });
  }

  // Lignes de volets de la fixture (veille, planning), comme le préparateur les écrit.
  function planterVolets(jour, { kinds = ['calendar_reminder', 'weekly_planning'] } = {}) {
    const cas = OBLIGATION_CASES.cases.find((c) => c.delivery_day === jour && c.overrides.length === 0);
    const cles = [];

    for (const entree of cas.deliveries.filter((e) => kinds.includes(e.kind))) {
      sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
             created_by, status, created_at, updated_at)
           VALUES (?, 'shutters', ?, ?, ?, ?, ?, ?, ?, 'scheduler', 'planned', 'x', 'x')`,
      entree.delivery_key, entree.kind, entree.audience, entree.member ? MEMBRE[entree.member] : null, jour,
      entree.not_before, entree.state_ref, entree.body);
      cles.push(entree.delivery_key);
    }

    return cles;
  }

  // Rappel demandé par Bruno (ag_demandes plus ligne ob_delivery, comme noyau/demandes.js les écrit).
  function planterRappelDemande(jour, texte = 'Sors les poubelles ce soir.', { membre = 2, heureDite = '10:00' } = {}) {
    const stamp = '2026-12-25T09:00:00.000Z';
    const numero = sql(`INSERT INTO ag_demandes (cle, type, member_id, etat, le, heure, texte, cree_le)
      VALUES (?, 'rappel', ?, 'ouverte', ?, ?, ?, ?)`, `essai:rappel:${compteur}:${membre}:${heureDite}`, membre, jour, heureDite, texte, stamp)
      .lastInsertRowid;
    const cle = `ob:agent:rappel:${numero}:m${membre}`;

    sql(`INSERT INTO ob_delivery (delivery_key, obligation, kind, audience, member_id, delivery_day, not_before, state_ref, body,
           preference_scope, priority, created_by, status, created_at, updated_at)
         VALUES (?, 'agent', 'agent_message', 'member', ?, ?, ?, ?, ?, 'agent', 0, 'agent', 'planned', ?, ?)`,
    cle, membre, jour, heureDite, `demande|${numero}`, texte, stamp, stamp);

    return { cle, numero: Number(numero) };
  }

  // Un message déjà parti à un membre, pour le budget des sept jours (un message par message_id).
  function semerEnvois(membre, jours) {
    jours.forEach((jour, rang) => {
      planifierOb({
        cle: `ob:essai:budget:${membre}:${rang}`, obligation: 'laundry', kind: 'turn_nudge', membre: NOMS[membre], jour,
        stateRef: `x|${rang}`, statut: 'sent', messageId: `BUDGET-${membre}-${rang}`, envoye: `${jour}T09:00:00.000Z`
      });
    });
  }

  // Décision de la boucle écrite à la main (cas limites que la vraie boucle ne produirait pas). cree : instant.
  function ecrireDecision({
    cle, membre, decision = 'envoyer', sujets = [], texte = null, raison = 'Utile.', heureDite = null, faits = [],
    refus = null, repli = 0, cree = heure(JOUR, '09:50').toISOString(), enCours = false
  }) {
    sql(`INSERT INTO ag_decisions (cle, member_id, declencheur, decision, raison, texte, sujets_json, faits_json, refus,
           modele, repli, cree_le) VALUES (?, ?, 'essai', ?, ?, ?, ?, ?, ?, 'm', ?, ?)`,
    cle, membre, enCours ? null : decision, enCours ? 'en_cours' : (heureDite ? `${raison} [heure ${heureDite}]` : raison),
    texte, JSON.stringify(sujets), JSON.stringify(faits), refus, repli, cree);

    return Number(sql('SELECT id FROM ag_decisions WHERE cle = ?', cle)[0].id);
  }

  // Émetteur de production (live) : envois enregistrés, horloge réglable.
  function emetteur({ jour = JOUR, hhmm = '10:00', env = {}, echec = null, bloquer = false, participants = null } = {}) {
    const envoyes = [];
    const journal = [];
    const horloge = { valeur: heure(jour, hhmm) };
    const sender = createProductionOutboxSender({
      sendMessage: async (jid, contenu, options) => {
        if (bloquer) await new Promise(() => {});

        if (echec && echec(jid, contenu)) {
          const erreur = new Error('échec simulé');

          erreur.name = 'TimeoutError';
          throw erreur;
        }

        envoyes.push({ jid, contenu, texte: contenu.text, messageId: options?.messageId });
      },
      isConnected: () => true,
      groupJid: GROUP,
      dbFile,
      env: {
        HOUSEKEEPER_DELIVERY_MODE: 'live',
        HOUSEKEEPER_DELIVERY_PRIVATE_ENABLED: 'true',
        HOUSEKEEPER_DELIVERY_GROUP_ENABLED: 'true',
        HOUSEKEEPER_OBLIGATIONS_ENABLED: 'true',
        [RECIPIENT_GAP_ENV]: '0',
        ...env
      },
      clock: () => horloge.valeur,
      sleep: async () => {},
      obligationsFile: OBLIGATIONS_FILE,
      announceFile: join(RACINE, 'announce.json'),
      digestConfigFile: join(CONFIG_DIR, 'digest.json'),
      groupParticipants: participants ?? (async () => Object.values(JID).map((id) => ({ id }))),
      logger: { log: (...args) => journal.push(args.join(' ')) }
    });

    // Un même émetteur peut avancer l'heure : un nouvel émetteur attendrait le bail de l'ancien (trois minutes).
    const aller = (nouvelle, jourDit = jour) => { horloge.valeur = heure(jourDit, nouvelle); };

    return { emetteur: sender, envoyes, journal, horloge, aller };
  }

  // Une passe de la vraie boucle (noyau/reflexion.js) avec un faux Gemini. script : réponses dans l'ordre (objet
  // { decision }, { text }, { status }, ou fonction de la requête, éventuellement asynchrone). Retourne les requêtes.
  async function reflechir({ jour = JOUR, hhmm = '09:50', script = [], evenements = [] } = {}) {
    const requetes = [];
    const file = [...script];

    async function fetchImpl(url, init = {}) {
      if (url.includes('/models?')) {
        return { ok: true, json: async () => ({
          models: ['gemini-4-hydrogen', 'gemini-3.8-flash'].map((m) => ({
            name: `models/${m}`, supportedGenerationMethods: ['generateContent']
          }))
        }) };
      }

      requetes.push(JSON.parse(init.body));

      let tour = file.shift() ?? { text: 'Réponse inventée.' };

      if (typeof tour === 'function') tour = await tour(requetes.at(-1), init);
      if (tour.status) return { ok: false, status: tour.status, json: async () => ({}) };

      return { ok: true, json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: tour.decision ? JSON.stringify(tour.decision) : tour.text }] } }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 }
      }) };
    }

    return avecBase(async (base) => {
      const boucle = createReflexion({ db: base, fetchImpl, key: 'cle-de-test', clock: () => heure(jour, hhmm) });
      const bilan = await boucle.passer({ evenements });

      return { bilan, requetes };
    });
  }

  return {
    dir, dbFile, sql, avecBase, statuts, planifierNm, planifierOb, planterTextilesEtRetard, planterVolets, planterRappelDemande,
    semerEnvois, ecrireDecision, emetteur, reflechir,
    statutsNm: () => statuts('nm_delivery'),
    statutsOb: () => statuts('ob_delivery'),
    decisions: () => sql('SELECT * FROM ag_decisions ORDER BY id'),
    agentLignes: () => sql("SELECT * FROM ob_delivery WHERE delivery_key LIKE 'ob:agent:decision:%' ORDER BY delivery_key"),
    // Forme stable (sans identifiants ni heures) de tout ce que les transports ont écrit : pour comparer deux exécutions.
    instantane() {
      const tables = ['nm_delivery', 'ob_delivery'].map((table) => sql(
        `SELECT delivery_key, status, status_reason, member_id, delivery_day, body, (message_id IS NOT NULL) AS a_un_message
         FROM ${table} ORDER BY delivery_key`
      ));
      const journaux = ['nm_delivery_log', 'ob_delivery_log'].map((table) => sql(
        `SELECT delivery_key, event, reason FROM ${table} ORDER BY delivery_key, event, reason`
      ));
      // Lignes d'ob_delivery partageant un message : le regroupement par message_id (sans les valeurs).
      const messages = ['nm_delivery', 'ob_delivery'].flatMap((table) => sql(
        `SELECT delivery_key, message_id FROM ${table} WHERE message_id IS NOT NULL`
      ));
      const rang = new Map();
      const partages = messages.map((l) => [l.delivery_key, rang.get(l.message_id) ?? rang.set(l.message_id, rang.size).get(l.message_id)])
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));

      return JSON.stringify({ tables, journaux, partages });
    },
    nettoyer() {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

// Journal d'essai : fichier de conversation avec un délai court pour les appels au modèle (essai de délai dépassé).
export function delaiGemini(ms) {
  const fichier = join(RACINE, `conversation-${ms}.json`);

  writeFileSync(fichier, JSON.stringify({ gemini_timeout_ms: ms }));

  return fichier;
}

// Décision « envoyer » de la vraie boucle : cite le fait des messages prévus nommés (par défaut tous) et couvre leurs sujets.
// texte : ce que dit l'agent. extra : champs de la décision à forcer.
export function envoyer(texte, { cles = null, extra = {} } = {}) {
  return (requete) => {
    const lignes = requete.contents.at(-1).parts[0].text.split('\n')
      .filter((l) => /^F\d+ Prévu aujourd'hui/.test(l))
      .map((l) => ({ fait: /^(F\d+) /.exec(l)[1], sujet: /\[sujet ([^,\]]+),/.exec(l)[1] }))
      .filter((l) => !cles || cles.includes(l.sujet));

    return { decision: {
      decision: 'envoyer', raison: 'Utile.', sujets: lignes.map((l) => l.sujet), faits: lignes.map((l) => l.fait), texte, ...extra
    } };
  };
}

