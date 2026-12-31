// E01 story 1.2 : garde-fous sur le code du calcul des tours. Aucune règle écrite en
// dur (elles sont dans les fichiers de règles), aucun hasard, aucun prénom.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DOSSIER = join(here, '..', 'src', 'tours');
const FICHIERS = [
  ...readdirSync(DOSSIER).filter((nom) => nom.endsWith('.js')).map((nom) => join(DOSSIER, nom)),
  join(here, '..', 'tools', 'toursABlanc.js')
];

// Story 1.3 : modules d'écriture de la bascule. Ils écrivent dans les tables neuves du journal et
// des dettes (service.js, dettes.js) ; l'import et le retour arrière (importBascule.js) écrivent
// aussi, et seulement là, les anciennes tables du retour, gardés par leurs propres épreuves
// (toursBascule.test.js).
const ECRITURES_BASCULE = {
  'service.js': ['tr_evenements', 'tr_dettes'],
  'dettes.js': ['tr_dettes'],
  'entretien.js': ['tr_ecarts'],
  // E04 T1 : les absences déclarées et leur suivi (les tours sont écrits par service.js).
  'absences.js': ['fo_absences', 'fo_absences_suivi'],
  // E04 T5 : les cycles du grand ménage sautés pour les vacances (jamais supprimés).
  'vacances.js': ['tr_cycles_sautes'],
  'importBascule.js': null
};
const nomDe = (fichier) => fichier.split('/').pop();
// R3 (E01-REQ-21) : aucun module des tours ne nomme une tâche du grand ménage. Les tours du quotidien ne sont nommés
// que là où une clé en a besoin : la table des anciens noms (lecture.js), les clés des messages (service.js), les
// requêtes sur les volets et l'aspirateur (lecture.js, service.js), l'import de la bascule et l'essai à blanc.
const NOMMENT_LE_QUOTIDIEN = ['lecture.js', 'service.js', 'importBascule.js', 'toursABlanc.js'];

// Commentaires retirés : seuls les littéraux du code comptent.
function code(fichier) {
  return readFileSync(fichier, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((ligne) => ligne.replace(/(^|\s)\/\/.*$/, ''))
    .join('\n');
}

test('le code des tours contient les modules attendus', () => {
  const noms = readdirSync(DOSSIER);

  for (const attendu of ['regles.js', 'instantane.js', 'jours.js', 'grandMenage.js', 'comptes.js', 'rates.js', 'gel.js']) {
    assert.ok(noms.includes(attendu), attendu);
  }
});

test('aucune date de règle ni aucun rythme écrit en dur dans le code des tours', () => {
  for (const fichier of FICHIERS) {
    const source = code(fichier);

    assert.doesNotMatch(source, /2026-12-13|2026-11-29|2026-11-30|2026-12-12/, fichier);
    assert.doesNotMatch(source, /\b14\b/, fichier);
    assert.doesNotMatch(source, /['"`](?:bathroom|kitchen|common|toilets|vacuum_deep|mop)['"`]/, fichier);

    if (!NOMMENT_LE_QUOTIDIEN.includes(nomDe(fichier))) {
      assert.doesNotMatch(source, /['"`](?:aspirateur|volets|textiles|poubelles|lave_vaisselle)['"`]/, fichier);
    }
  }
});

test('aucun hasard, aucune heure locale implicite dans le calcul', () => {
  for (const fichier of FICHIERS) {
    const source = code(fichier);

    assert.doesNotMatch(source, /Math\.random|crypto\.randomUUID|randomBytes/, fichier);
    assert.doesNotMatch(source, /Date\.now\(\)/, fichier);
    assert.doesNotMatch(source, /getHours|getDate\(|getDay\(|toLocale(?:Date|Time)?String/, fichier);
  }
});

test('aucun prénom, aucun numéro, aucun interrupteur dans le code des tours', () => {
  for (const fichier of FICHIERS) {
    const source = readFileSync(fichier, 'utf8');

    assert.doesNotMatch(source, /Alex|Bruno|Chris/, fichier);
    assert.doesNotMatch(source, /\d{9,}/, fichier);
    assert.doesNotMatch(source, /obligations_admin|sw_fonctions|estAllumee/, fichier);
  }
});

test('le calcul des tours n écrit nulle part ailleurs que dans les tables neuves', () => {
  const ecritures = [];
  const permises = new Set(['fo_membres', 'tr_cycles', 'tr_tours', 'rg_snapshots', 'hk_audit_log']);

  for (const fichier of FICHIERS) {
    const permisesIci = ECRITURES_BASCULE[nomDe(fichier)];

    if (permisesIci === null) continue;

    for (const [, table] of readFileSync(fichier, 'utf8').matchAll(/(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/g)) {
      if (!(permisesIci ?? []).includes(table)) ecritures.push(table);
    }
  }

  assert.deepEqual([...new Set(ecritures)].filter((table) => !permises.has(table)), []);
  assert.ok(!ecritures.includes('DELETE'));
});
