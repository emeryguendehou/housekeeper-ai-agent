// E08 story 8.3 : le bloc « Surveillance » de « fais-moi un état ». Fichiers d'état écrits dans un dossier
// temporaire, horloge simulée, aucune base réelle, aucun réseau, aucun secret.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Premier import : voir cleaningAgreements.test.js (cycle d'imports).
import '../src/completionFlow.js';
import {
  SURVEILLANCE_FILE_DEFAULT, blocSurveillance, lignesSurveillance, lireSurveillance,
  momentEnToutesLettres, surveillanceFile
} from '../src/surveillanceEtat.js';
import { statusReport, systemReportTool } from '../src/systemReport.js';
import { makeObligationsDb, setSwitch } from './obligationsHelpers.js';

// Dimanche 27/12/2026 à 12h30 à Paris, soit 11h30 UTC.
const NOW = new Date('2026-12-27T11:30:00.000Z');

const iso = (minutesAgo) => new Date(NOW.getTime() - minutesAgo * 60_000)
  .toISOString().replace(/\.(\d{3})Z$/, '.$1417Z');

// État tel que l'écrit la surveillance (scripts/surveillance/moteur.py), avec six chiffres de fraction.
function etat({ age = 5, canaux = { autre_numero: false, email: false, poste: true, relais: false }, controles = {}, ...autres } = {}) {
  const controle = (statut = 'ok', extra = {}) => ({
    debut_suspect: null, depuis: iso(5000), detail: 'DETAIL LIBRE À NE PAS RECOPIER', incident: null,
    motif: null, statut, suspects: 0, vu_le: iso(age), ...extra
  });

  return {
    version: 1,
    cree_le: iso(5000),
    dernier_passage: iso(age),
    passages: 1100,
    maintenance: null,
    memoire: {},
    incidents_clos: [],
    evenements: {},
    controles: {
      agent_conteneur: controle(), ia: controle(), regles: controle(),
      scheduler: controle(), whatsapp: controle(), ...controles
    },
    ...(canaux === null ? {} : { canaux }),
    ...autres
  };
}

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-surveillance-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ecrire = (contenu, nom = 'etat.json') => {
  const file = join(dir, nom);

  writeFileSync(file, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));

  return file;
};

describe('E08 8.3 : lignes du bloc', () => {
  test('état frais : le dernier passage, les cinq contrôles dans l\'ordre et les canaux', () => {
    const lignes = lignesSurveillance(etat({ age: 5 }), NOW);

    assert.deepEqual(lignes, [
      'Surveillance.',
      'Dernier passage le dimanche 27 décembre à 12h25.',
      'Agent, en ordre, vu le dimanche 27 décembre à 12h25.',
      'WhatsApp, en ordre, vu le dimanche 27 décembre à 12h25.',
      'Planificateur, en ordre, vu le dimanche 27 décembre à 12h25.',
      'IA, en ordre, vu le dimanche 27 décembre à 12h25.',
      'Fichier de règles, en ordre, vu le dimanche 27 décembre à 12h25.',
      'Canaux d\'alerte, poste oui, courriel non, autre numéro non, relais non.'
    ]);
  });

  test('dernier passage de plus de 15 minutes : la surveillance ne tourne plus ; 15 minutes, elle tourne', () => {
    const arretee = lignesSurveillance(etat({ age: 20 }), NOW);

    assert.equal(arretee[1],
      'La surveillance ne tourne plus, son dernier passage date du dimanche 27 décembre à 12h10.');
    assert.ok(arretee[2].startsWith('Les constats suivants sont ceux de ce dernier passage'));
    assert.equal(arretee.length, 9);

    assert.ok(!lignesSurveillance(etat({ age: 15 }), NOW).join('\n').includes('ne tourne plus'));
    assert.ok(lignesSurveillance(etat({ age: 16 }), NOW).join('\n').includes('ne tourne plus'));
  });

  test('contrôle suspect, alerte en cours, alerte déjà close, contrôle inconnu', () => {
    const lignes = lignesSurveillance(etat({
      controles: {
        whatsapp: {
          statut: 'suspect', vu_le: iso(5), incident: { cle: 'whatsapp', ferme_le: null, envois: {} }
        },
        ia: { statut: 'ok', vu_le: iso(5), incident: { cle: 'ia', ferme_le: iso(30), envois: {} } },
        regles: { statut: 'inconnu', vu_le: null },
        sauvegarde_nocturne: { statut: 'ok', vu_le: iso(5) },
        'Contrôle <bizarre>': { statut: 'ok', vu_le: iso(5) }
      }
    }), NOW);
    const texte = lignes.join('\n');

    assert.ok(texte.includes('WhatsApp, suspect, alerte en cours, vu le dimanche 27 décembre à 12h25.'));
    assert.ok(texte.includes('IA, en ordre, vu le dimanche 27 décembre à 12h25.'));
    assert.ok(!texte.includes('IA, en ordre, alerte en cours'));
    assert.ok(texte.includes('Fichier de règles, inconnu, jamais vu.'));
    assert.ok(texte.includes('Contrôle sauvegarde nocturne, en ordre, vu le'));
    assert.ok(texte.includes('Contrôle inconnu, en ordre, vu le'));
    assert.ok(!texte.includes('bizarre'));
    // Les contrôles connus d'abord, dans l'ordre fixe.
    assert.ok(texte.indexOf('Agent,') < texte.indexOf('WhatsApp,'));
    assert.ok(texte.indexOf('WhatsApp,') < texte.indexOf('Planificateur,'));
    assert.ok(texte.indexOf('Planificateur,') < texte.indexOf('IA,'));
    assert.ok(texte.indexOf('IA,') < texte.indexOf('Fichier de règles,'));
    assert.ok(texte.indexOf('Fichier de règles,') < texte.indexOf('Contrôle sauvegarde nocturne'));
  });

  test('maintenance en cours : dite ; maintenance échue : ignorée', () => {
    const en = lignesSurveillance(etat({
      maintenance: { debut: iso(5), jusqu_a: new Date(NOW.getTime() + 30 * 60_000).toISOString() }
    }), NOW).join('\n');

    assert.ok(en.includes('Maintenance en cours jusqu\'au dimanche 27 décembre à 13h00, aucune alerte pendant ce temps.'));

    const echue = lignesSurveillance(etat({
      maintenance: { debut: iso(90), jusqu_a: iso(30) }
    }), NOW).join('\n');

    assert.ok(!echue.includes('Maintenance'));
  });

  test('canaux : tous oui, absents (état d\'avant la story), valeurs non booléennes', () => {
    const tous = lignesSurveillance(etat({
      canaux: { poste: true, email: true, autre_numero: true, relais: true }
    }), NOW).at(-1);

    assert.equal(tous, 'Canaux d\'alerte, poste oui, courriel oui, autre numéro oui, relais oui.');

    assert.equal(lignesSurveillance(etat({ canaux: null }), NOW).at(-1), 'Canaux d\'alerte inconnus.');
    assert.equal(lignesSurveillance(etat({ canaux: [] }), NOW).at(-1), 'Canaux d\'alerte inconnus.');
    assert.equal(
      lignesSurveillance(etat({ canaux: { poste: 'oui', email: 1, relais: true } }), NOW).at(-1),
      'Canaux d\'alerte, poste inconnu, courriel inconnu, autre numéro inconnu, relais oui.'
    );
  });

  test('aucun deux-points, aucune suite de 8 chiffres, le texte libre des contrôles n\'est jamais recopié', () => {
    const sortie = lignesSurveillance(etat({
      controles: {
        whatsapp: {
          statut: 'suspect', vu_le: iso(5), detail: 'Le numéro 33699912345 est déconnecté : arrêt',
          incident: { cle: 'whatsapp', ferme_le: null, envois: {} }
        }
      },
      maintenance: { debut: iso(5), jusqu_a: new Date(NOW.getTime() + 600_000).toISOString() }
    }), NOW).join('\n');

    assert.ok(!sortie.includes(':'));
    assert.ok(!/\d{8,}/.test(sortie));
    assert.ok(!/DETAIL LIBRE|33699912345|déconnecté/.test(sortie));
  });

  test('état absent ou d\'une autre forme : une ligne claire, jamais d\'erreur', () => {
    for (const valeur of [null, undefined, 'x', 3]) {
      assert.deepEqual(lignesSurveillance(valeur, NOW), [
        'Surveillance.', 'L\'état de la surveillance est introuvable ou illisible.'
      ]);
    }

    const sansPassage = lignesSurveillance({ controles: {}, dernier_passage: null }, NOW);

    assert.equal(sansPassage[1], 'Aucun passage de la surveillance n\'est connu.');
    assert.ok(sansPassage.includes('Agent, inconnu, jamais vu.'));
  });

  test('dates en toutes lettres, heure de Paris, premier du mois en « 1er »', () => {
    assert.equal(momentEnToutesLettres(new Date('2027-01-01T23:30:00Z')), 'samedi 2 janvier à 00h30');
    assert.equal(momentEnToutesLettres(new Date('2026-12-31T22:59:00Z')), 'jeudi 31 décembre à 23h59');
    assert.equal(momentEnToutesLettres(new Date('2027-02-01T07:05:00Z')), 'lundi 1er février à 08h05');
    // Heure d'été : 12h00 UTC, 14h00 à Paris.
    assert.equal(momentEnToutesLettres(new Date('2027-07-14T12:00:00Z')), 'mercredi 14 juillet à 14h00');
  });
});

describe('E08 8.3 : lecture du fichier', () => {
  test('fichier lisible : l\'état est rendu tel quel', () => {
    const lu = lireSurveillance(ecrire(etat()));

    assert.equal(lu.version, 1);
    assert.deepEqual(Object.keys(lu.controles).sort(),
      ['agent_conteneur', 'ia', 'regles', 'scheduler', 'whatsapp']);
  });

  test('absent, JSON abîmé, dossier, forme inattendue : null, jamais d\'erreur', () => {
    mkdirSync(join(dir, 'un-dossier'));

    for (const file of [
      join(dir, 'absent.json'),
      ecrire('{"controles": ', 'abime.json'),
      ecrire('[]', 'tableau.json'),
      ecrire('null', 'nul.json'),
      ecrire('{"version":1}', 'sans-controles.json'),
      ecrire('{"controles":[]}', 'controles-tableau.json'),
      join(dir, 'un-dossier'),
      ''
    ]) {
      assert.equal(lireSurveillance(file), null, file);
    }
  });

  test('fichier sans droit de lecture : null', { skip: process.getuid?.() === 0 }, () => {
    const file = ecrire(etat());

    chmodSync(file, 0o000);
    assert.equal(lireSurveillance(file), null);
  });

  test('blocSurveillance : fichier absent, ligne claire ; fichier lisible, bloc complet', () => {
    assert.deepEqual(blocSurveillance({ file: join(dir, 'absent.json'), now: NOW }), [
      'Surveillance.', 'L\'état de la surveillance est introuvable ou illisible.'
    ]);
    assert.equal(blocSurveillance({ file: ecrire(etat()), now: NOW }).length, 8);
  });

  test('chemin par défaut et variable d\'environnement', () => {
    assert.equal(surveillanceFile({}), SURVEILLANCE_FILE_DEFAULT);
    assert.equal(surveillanceFile({ HOUSEKEEPER_SURVEILLANCE_ETAT: '/tmp/x.json' }), '/tmp/x.json');
    assert.equal(SURVEILLANCE_FILE_DEFAULT, '/app/data/surveillance/etat.json');
  });
});

describe('E08 8.3 : dans « fais-moi un état »', () => {
  let db;
  const saved = {};

  beforeEach(() => {
    db = makeObligationsDb({ seed: false });
    saved.file = process.env.HOUSEKEEPER_SURVEILLANCE_ETAT;
  });

  afterEach(() => {
    db.close();

    if (saved.file === undefined) delete process.env.HOUSEKEEPER_SURVEILLANCE_ETAT;
    else process.env.HOUSEKEEPER_SURVEILLANCE_ETAT = saved.file;
  });

  test('l\'état général contient le bloc, avant les derniers changements, sans deux-points', () => {
    const texte = statusReport(db, { now: NOW, env: {}, surveillanceFile: ecrire(etat()) });

    assert.match(texte, /^État du bot, dimanche 27 décembre à 12h30\./);
    assert.ok(texte.includes('Surveillance.\nDernier passage le dimanche 27 décembre à 12h25.'));
    assert.ok(texte.includes('Canaux d\'alerte, poste oui, courriel non, autre numéro non, relais non.'));
    assert.ok(!texte.includes(':'));
    assert.ok(!/DETAIL LIBRE/.test(texte));
    // Les autres blocs sont toujours là.
    assert.match(texte, /Envois coupés, privé non, groupe non, pause générale/);
    assert.match(texte, /Fonctions, \d+ allumées?, \d+ éteintes?\./);
  });

  test('surveillance arrêtée ou fichier absent : dit dans l\'état général, le reste est inchangé', () => {
    const arretee = statusReport(db, { now: NOW, env: {}, surveillanceFile: ecrire(etat({ age: 20 })) });

    assert.ok(arretee.includes('La surveillance ne tourne plus'));

    const absente = statusReport(db, { now: NOW, env: {}, surveillanceFile: join(dir, 'absent.json') });

    assert.ok(absente.includes('L\'état de la surveillance est introuvable ou illisible.'));
    assert.match(absente, /Fonctions, \d+ allumées?, \d+ éteintes?\./);
  });

  test('le chemin vient de l\'environnement quand aucun fichier n\'est donné', () => {
    const file = ecrire(etat({ age: 2 }));

    assert.ok(statusReport(db, { now: NOW, env: { HOUSEKEEPER_SURVEILLANCE_ETAT: file } })
      .includes('Dernier passage le dimanche 27 décembre à 12h28.'));
  });

  test('l\'outil : Alex en privé voit le bloc ; un autre membre, le groupe ou l\'interrupteur éteint, rien', () => {
    process.env.HOUSEKEEPER_SURVEILLANCE_ETAT = ecrire(etat());
    setSwitch(db, 'health.report', true);

    const contexte = (extra) => ({ isGroup: false, memberName: 'Alex', now: NOW, ...extra });
    const admin = contexte();

    assert.equal(systemReportTool(db, { view: 'etat' }, admin).success, true);
    assert.ok(admin.systemReport.includes('Surveillance.\nDernier passage le dimanche 27 décembre à 12h25.'));
    assert.ok(!admin.systemReport.includes(':'));

    for (const refus of [
      contexte({ memberName: 'Bruno' }),
      contexte({ isGroup: true }),
      contexte({ memberName: undefined })
    ]) {
      const reponse = systemReportTool(db, { view: 'etat' }, refus);

      assert.ok(reponse.error, JSON.stringify(refus));
      assert.equal(refus.systemReport, undefined);
    }

    setSwitch(db, 'health.report', false);

    const eteint = contexte();

    assert.ok(systemReportTool(db, { view: 'etat' }, eteint).error);
    assert.equal(eteint.systemReport, undefined);
  });
});
