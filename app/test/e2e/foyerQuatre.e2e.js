// E06 story 6.6 : répétition d'un foyer de quatre inventé, lancée par tests/e2e_foyer_quatre.py dans un conteneur sans
// réseau, sur la base neuve créée par l'installation dans un dossier temporaire. WhatsApp est simulé. Chaque jour :
// lecture des règles et entretien des tours (comme l'agent), passage de l'accueil et des mouvements, réponses des
// personnes ; puis le tout une seconde fois, qui ne doit rien changer. Ne rend que des nombres, des prénoms inventés
// et des dates.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { appliquerChoix, etatAccord } from '../../src/accord.js';
import { initializeDataErasure } from '../../src/dataErasure.js';
import { createFoyer } from '../../src/foyerAgent.js';
import { entretenirTours, lireEtMettreAJour } from '../../src/tours/demarrage.js';

const DB = '/app/data/housekeeper.sqlite';
const ADMIN = 'Alex';
const REFUSE = 'Dana';
const ARRIVE = { nom: 'Eva', numero: '33600000005@s.whatsapp.net', le: '2027-02-09' };
const PART = { nom: 'Bruno', le: '2027-03-09' };
const PREMIER = '2027-01-17';
const DEBUT = '2027-01-05';
const CYCLES = 8;
const BOT = '33699999999@s.whatsapp.net';

const numeros = new Map([['Alex', 1], ['Bruno', 2], ['Chloé', 3], ['Dana', 4]]
  .map(([nom, rang]) => [nom, `3360000000${rang}@s.whatsapp.net`]));
const groupe = new Set(numeros.values());
const avertissements = [];

console.warn = (...args) => avertissements.push(args.join(' '));

let maintenant = new Date(`${DEBUT}T09:30:00Z`);
const horloge = () => maintenant;
const jour = () => maintenant.toISOString().slice(0, 10);
const envois = [];
const envoyer = async (chat, content) => {
  envois.push({ jour: jour(), chat, texte: content.text, boutons: content.doneButtons ?? [] });

  return { key: { id: `SIM${envois.length}` } };
};
const db = new DatabaseSync(DB);

db.exec('PRAGMA busy_timeout = 5000');
// Comme l'agent à son démarrage.
initializeDataErasure(db);

const foyer = createFoyer({
  dbFile: DB, sendMessage: envoyer, isConnected: () => true, groupId: 'foyer@g.us', clock: horloge,
  botJids: () => [BOT],
  readParticipants: async () => [{ id: BOT }, ...[...groupe].map((numero) => ({ id: numero }))]
});

const lignes = (sql, ...params) => db.prepare(sql).all(...params).map((ligne) => ({ ...ligne }));
const nomDe = (chat) => [...numeros].find(([, numero]) => numero === chat)?.[0] ?? '?';

async function agent() {
  const lecture = await lireEtMettreAJour({ db, sortie: null, clock: horloge, env: process.env, adminNom: ADMIN });

  assert.ok(lecture.regles, `règles illisibles ${JSON.stringify(lecture.erreurs)}`);

  const resume = entretenirTours({ db, regles: lecture.regles, clock: horloge });

  assert.deepEqual(resume?.erreurs ?? [], [], `erreur de tour le ${jour()}`);

  return resume;
}

// Les réponses aux messages pas encore traités. Chaque message reçu de la personne est rejoué à l'identique.
let traites = 0;

async function repondre() {
  while (traites < envois.length) {
    const envoi = envois[traites];

    traites += 1;

    const prenom = nomDe(envoi.chat);
    const ids = envoi.boutons.map((bouton) => bouton.id);
    const membre = db.prepare('SELECT id FROM members WHERE name = ?').get(prenom)?.id;

    if (ids.some((id) => id.startsWith('hk:accord:'))) {
      const choix = prenom === REFUSE ? 'refuse' : 'accepte';

      appliquerChoix(db, { memberId: membre, choix, cle: `essai:${prenom}`, now: maintenant });
      appliquerChoix(db, { memberId: membre, choix, cle: `essai:${prenom}`, now: maintenant });
    }

    const bouton = ids.find((id) => id.startsWith('hk:foyer:') && id.endsWith(':oui'));
    const arrivee = envoi.texte.includes('Une personne est arrivée');

    if (!bouton && !arrivee) continue;

    const key = { remoteJid: envoi.chat, id: `REP${traites}` };
    const reponse = () => (arrivee
      ? foyer.intercepter({ key, message: { conversation: `oui c'est ${ARRIVE.nom}` } }, `oui c'est ${ARRIVE.nom}`)
      : foyer.intercepter({ key, message: { buttonsResponseMessage: { selectedButtonId: bouton } } }, null));

    assert.equal(reponse(), true, `réponse non prise le ${jour()} ${avertissements.join()}`);
    await foyer.passage();
    assert.equal(reponse(), true, 'rejeu de la réponse');
    await foyer.passage();
  }
}

async function etape() {
  await agent();
  await foyer.passage({ groupe: true });
  await repondre();
  await agent();
  await foyer.passage({ groupe: true });
  await repondre();
  // Une réponse du jour (date confirmée, mouvement) est vue par l'entretien suivant.
  await agent();
}

function photo() {
  return JSON.stringify([
    lignes('SELECT * FROM members ORDER BY id'), lignes('SELECT * FROM fo_membres ORDER BY id'),
    lignes('SELECT * FROM fo_foyer'), lignes('SELECT * FROM tr_cycles ORDER BY id'),
    lignes('SELECT * FROM tr_tours ORDER BY id'), lignes('SELECT * FROM tr_evenements ORDER BY id'),
    lignes('SELECT * FROM fo_absences ORDER BY id'), lignes('SELECT * FROM fo_ancres ORDER BY id'),
    lignes('SELECT id, etat FROM fo_mouvements ORDER BY id'), lignes('SELECT cle, etat FROM fo_messages ORDER BY id'),
    envois.length
  ]);
}

const ouverts = (nom) => lignes(`
  SELECT t.tache, t.genre, t.jour FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE m.name = ? AND t.etat IN ('prévu', 'rappelé') ORDER BY t.jour
`, nom);
const figes = () => lignes('SELECT dimanche FROM tr_cycles WHERE fige_le IS NOT NULL AND dimanche >= ? ORDER BY dimanche', PREMIER)
  .map((c) => c.dimanche);

const constats = { jours: 0, rejeux_sans_effet: 0 };
let cyclesAuDepart = null;
let arriveeConstatee = null;

while (figes().length < CYCLES && constats.jours < 200) {
  if (jour() === ARRIVE.le) {
    numeros.set(ARRIVE.nom, ARRIVE.numero);
    groupe.add(ARRIVE.numero);
  }

  if (jour() === PART.le) {
    cyclesAuDepart = figes().length;
    groupe.delete(numeros.get(PART.nom));
  }

  await etape();

  const avant = photo();

  await etape();
  assert.equal(photo(), avant, `le rejeu du ${jour()} a changé quelque chose`);
  constats.rejeux_sans_effet += 1;

  if (jour() === ARRIVE.le) {
    arriveeConstatee = {
      tours_du_quotidien: ouverts(ARRIVE.nom).filter((t) => t.genre === 'quotidien').length,
      etat_accord: etatAccord(db, db.prepare('SELECT id FROM members WHERE name = ?').get(ARRIVE.nom).id)
    };
  }

  if (jour() === PART.le) {
    assert.deepEqual(ouverts(PART.nom), [], 'le partant garde un tour ouvert');
  }

  constats.jours += 1;
  maintenant = new Date(maintenant.getTime() + 24 * 60 * 60 * 1000);
}

// Contrôles de fin.
const cycles = figes();

assert.ok(cycles.length >= CYCLES, `${cycles.length} cycles répartis`);
assert.equal(cycles[0], PREMIER, 'la première répartition n\'est pas à la date choisie');
assert.equal(lignes("SELECT 1 FROM tr_tours WHERE genre = 'grand ménage' AND jour < ?", PREMIER).length, 0);
assert.equal(lignes("SELECT tache, cycle_id FROM tr_tours WHERE genre = 'grand ménage' GROUP BY tache, cycle_id HAVING COUNT(*) > 1").length, 0);
assert.equal(lignes("SELECT jour FROM tr_tours WHERE tache = 'volets' AND etat != 'annulé' GROUP BY jour HAVING COUNT(*) > 1").length, 0);

const taille = { bathroom: 'grosse', kitchen: 'grosse', common: 'grosse', toilets: 'petite', vacuum_deep: 'petite', mop: 'petite' };
const vus = new Set();

for (const tour of lignes("SELECT tache, cycle_id, titulaire_id AS t FROM tr_tours WHERE genre = 'grand ménage' AND etat != 'annulé'")) {
  const cle = `${tour.cycle_id}:${tour.t}:${taille[tour.tache]}`;

  assert.ok(!vus.has(cle), 'deux tâches de même taille pour une personne');
  vus.add(cle);
}

assert.ok(ouverts(PART.nom).length === 0);
assert.deepEqual(lignes('SELECT active, whatsapp_id FROM members WHERE name = ?', PART.nom), [{ active: 0, whatsapp_id: null }]);
assert.ok(arriveeConstatee?.tours_du_quotidien > 0, 'la personne arrivée n\'a aucun tour du quotidien');
assert.ok(lignes("SELECT 1 FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE m.name = ? AND t.genre = 'grand ménage'", ARRIVE.nom).length > 0);

const textes = envois.map((e) => `${e.texte} ${e.boutons.map((b) => b.label).join(' ')}`);

assert.ok(textes.every((texte) => !texte.includes(':')), 'un texte contient un deux-points');
assert.ok(textes.every((texte) => !/Alex|Bruno|Chris/.test(texte)), 'un prénom réel dans un texte');
assert.equal(new Set(envois.map((e) => `${e.chat}|${e.texte}`)).size, envois.length, 'un message envoyé deux fois');
assert.equal(envois.filter((e) => nomDe(e.chat) === REFUSE).length, 1, 'la personne qui a refusé a reçu autre chose');
assert.ok(!envois.some((e) => nomDe(e.chat) === PART.nom && e.jour >= PART.le), 'un message au partant après son départ');
assert.deepEqual(avertissements, []);
assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');

const parPersonne = lignes(`
  SELECT m.name AS prenom, COUNT(*) AS grand_menage FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
  WHERE t.genre = 'grand ménage' AND t.etat != 'annulé' GROUP BY m.name ORDER BY m.name
`);

foyer.fermer();
process.stdout.write(`${JSON.stringify({
  ok: true, ...constats, premiere_repartition: cycles[0], cycles_repartis: cycles.length,
  cycles_au_depart: cyclesAuDepart, arrivee: arriveeConstatee,
  messages: envois.length,
  messages_par_personne: Object.fromEntries([...numeros.keys()].map((nom) => [nom, envois.filter((e) => nomDe(e.chat) === nom).length])),
  taches_du_grand_menage: parPersonne,
  exemples: envois.filter((e) => /a quitté|Une personne est arrivée|Salut Eva|Tu confirmes/.test(e.texte))
    .map((e) => ({ le: e.jour, pour: nomDe(e.chat), texte: e.texte.replace(/finit par \d+/, 'finit par ****') }))
}, null, 2)}\n`);
