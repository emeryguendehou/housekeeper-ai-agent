// Salutation et mentions des messages que le bot envoie de sa propre
// initiative (décision d'Alex du 13/12). Prénoms réels, identifiants
// entièrement fictifs.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  greetDelivery, groupContent, mentionJid, privateText, readParticipants
} from '../src/greeting.js';

const PHONE = { Alex: '111@s.whatsapp.net', Bruno: '222@s.whatsapp.net', Chris: '333@s.whatsapp.net' };
const LID = { Alex: '901@lid', Bruno: '902@lid', Chris: '903@lid' };
const NAMES = ['Alex', 'Bruno', 'Chris'];
const MEMBERS = NAMES.map((name) => ({ name, whatsapp_id: PHONE[name], lid_jid: null }));
// Groupe adressé par numéro, puis groupe adressé par @lid (numéro à côté).
const PN_GROUP = NAMES.map((name) => ({ id: PHONE[name] }));
const LID_GROUP = NAMES.map((name) => ({ id: LID[name], phoneNumber: PHONE[name] }));

const ANNOUNCE = '🧹 C\'est parti pour le grand ménage, à faire d\'ici le samedi 19 décembre.\n' +
  'Alex s\'occupe de la salle de bain et des toilettes.\n' +
  'Bruno s\'occupe de la cuisine et de l\'aspirateur dans toute la maison.\n' +
  'Chris s\'occupe du salon et des espaces communs.';

describe('message privé', () => {
  test('« Bonjour Prénom. » en première ligne, sans répéter le prénom', () => {
    const cases = [
      ['Alex', '🪟 Alex, demain samedi 19 décembre, c\'est à toi d\'ouvrir les volets.',
        'Bonjour Alex.\n🪟 Demain samedi 19 décembre, c\'est à toi d\'ouvrir les volets.'],
      ['Bruno', '🧹 Bruno, pour ce grand ménage tu t\'occupes de la cuisine.',
        'Bonjour Bruno.\n🧹 Pour ce grand ménage tu t\'occupes de la cuisine.'],
      ['Alex', 'Alex, c\'est ton tour de passer l\'aspirateur d\'entretien, aucun passage n\'est encore noté.',
        'Bonjour Alex.\nC\'est ton tour de passer l\'aspirateur d\'entretien, aucun passage n\'est encore noté.'],
      ['Chris', 'Chris, tu as sorti les poubelles 3 fois de moins qu\'Alex depuis le 30 novembre, la prochaine est peut-être pour toi.',
        'Bonjour Chris.\nTu as sorti les poubelles 3 fois de moins qu\'Alex depuis le 30 novembre, la prochaine est peut-être pour toi.'],
      ['Alex', '🔔 Petit rappel pour le grand ménage, tu t\'occupes de la cuisine.',
        'Bonjour Alex.\n🔔 Petit rappel pour le grand ménage, tu t\'occupes de la cuisine.']
    ];

    for (const [name, body, expected] of cases) assert.equal(privateText(body, name), expected);
  });

  test('le prénom d\'un autre colocataire n\'est jamais retiré', () => {
    assert.equal(
      privateText('Alex te propose de prendre les volets mardi 22 décembre à sa place.', 'Chris'),
      'Bonjour Chris.\nAlex te propose de prendre les volets mardi 22 décembre à sa place.'
    );
    assert.equal(
      privateText('Alex, c\'est pour un autre.', 'Bruno'),
      'Bonjour Bruno.\nAlex, c\'est pour un autre.'
    );
  });

  test('un texte qui salue déjà n\'est pas salué deux fois', () => {
    assert.equal(
      privateText('Salut Bruno 👋 Moi c\'est Housekeeper.', 'Bruno'),
      'Bonjour Bruno 👋 Moi c\'est Housekeeper.'
    );
    assert.equal(privateText('Bonjour Bruno. Voilà.', 'Bruno'), 'Bonjour Bruno. Voilà.');
  });
});

describe('message du groupe', () => {
  test('« Bonjour à tous. » et les trois colocataires mentionnés', () => {
    const content = groupContent(ANNOUNCE, { members: MEMBERS, participants: PN_GROUP });

    assert.ok(content.text.startsWith('Bonjour à tous.\n🧹 C\'est parti'));
    assert.deepEqual(content.mentions, NAMES.map((name) => PHONE[name]));
    for (const tag of ['@111 s\'occupe', '@222 s\'occupe', '@333 s\'occupe']) {
      assert.ok(content.text.includes(tag), tag);
    }
    for (const name of NAMES) assert.equal(content.text.includes(name), false, name);
    assert.equal(content.text.includes(':'), false);
  });

  test('groupe adressé par @lid : la mention utilise le @lid du groupe', () => {
    const content = groupContent(ANNOUNCE, { members: MEMBERS, participants: LID_GROUP });

    assert.deepEqual(content.mentions, NAMES.map((name) => LID[name]));
    assert.ok(content.text.includes('@901 s\'occupe'));
    // Sans numéro côté groupe : le @lid vérifié suffit.
    const verified = { name: 'Alex', whatsapp_id: PHONE.Alex, lid_jid: LID.Alex };
    assert.equal(mentionJid(verified, [{ id: '901:4@lid' }]), LID.Alex);
  });

  test('un seul concerné : « Bonjour Alex. » mentionné, élision conservée', () => {
    const content = groupContent('C\'est fait, les volets de mardi passent à la place d\'Alex.', {
      members: MEMBERS, participants: PN_GROUP
    });

    assert.equal(content.text, 'Bonjour @111.\nC\'est fait, les volets de mardi passent à la place d\'@111.');
    assert.deepEqual(content.mentions, [PHONE.Alex]);
  });

  test('identifiant introuvable, ambigu ou groupe illisible : prénom en clair', () => {
    const partial = groupContent(ANNOUNCE, { members: MEMBERS, participants: PN_GROUP.slice(0, 2) });

    assert.deepEqual(partial.mentions, [PHONE.Alex, PHONE.Bruno]);
    assert.ok(partial.text.includes('Chris s\'occupe'));

    for (const participants of [null, [], [{ id: 'abc@g.us' }]]) {
      const content = groupContent(ANNOUNCE, { members: MEMBERS, participants });

      assert.equal(content.text, `Bonjour à tous.\n${ANNOUNCE}`);
      assert.equal('mentions' in content, false);
    }

    assert.equal(mentionJid(MEMBERS[0], [{ id: PHONE.Alex }, { id: '999@lid', phoneNumber: PHONE.Alex }]), null);
  });

  test('un prénom contenu dans un autre mot n\'est pas une mention', () => {
    const content = groupContent('Rien pour Alexk.', { members: MEMBERS, participants: PN_GROUP });

    assert.equal(content.text, 'Bonjour à tous.\nRien pour Alexk.');
  });
});

describe('jamais bloquant', () => {
  test('lecture du groupe en échec, trop longue ou illisible : null', async () => {
    assert.equal(await readParticipants(null), null);
    assert.equal(await readParticipants(async () => { throw new Error('x'); }), null);
    assert.equal(await readParticipants(() => new Promise(() => {}), 20), null);
    assert.equal(await readParticipants(async () => ({})), null);
    assert.deepEqual(await readParticipants(async () => PN_GROUP), PN_GROUP);
  });

  test('base illisible : le texte préparé part tel quel', () => {
    const broken = { prepare() { throw new Error('x'); } };

    assert.deepEqual(greetDelivery(broken, { audience: 'group', body: 'Texte.' }), { text: 'Texte.' });
  });
});
