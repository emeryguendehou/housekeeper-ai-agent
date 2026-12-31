// E03 étape A : « laquelle ? » quand une déclaration « fait » est ambiguë.
//
// Fonction « desambiguation » (ancien nom d'interrupteur declarations.ask), éteinte par défaut. Allumée, avant
// d'écrire une déclaration « fait » (declare_my_cleaning_task_done, attest_cleaning_task_done, declare_turn_done),
// le code compare le message de la personne à ce qu'elle a encore ouvert. Trois cas posent une question au lieu
// d'écrire, sans rien déclarer :
//  - textiles : le mot « textiles » seul alors que la salle de bain, qui les comprend, est ouverte ;
//  - aspirateur : le mot « aspirateur » seul alors que l'aspirateur du grand ménage et le passage d'entretien sont
//    tous deux ouverts ;
//  - laquelle : plusieurs tâches ouvertes et aucune nommée dans le message.
// Une seule tâche ouverte : déclaration directe, comme avant. Les boutons et les réactions ne passent pas ici (le
// message touché désigne la tâche). Rien n'est écrit, aucune table n'est créée.
//
// « laquelle » (plusieurs tâches ouvertes) n'est posée que si le message est une déclaration nue, sans rien qui
// désigne une tâche (« j'ai fini », « c'est fait », « terminé », « c'est bon j'ai fait ma tâche », avec politesses et
// emojis). Dès qu'il contient autre chose, y compris « oui » en réponse à la question, le modèle choisit comme avant
// la fonction : la garde ne tient aucune liste de mots de tâches. Les deux questions sur un mot ambigu (aspirateur,
// textiles) ne sont pas posées quand le message précise déjà, ni en réponse par « oui ».
//
// Tâches ouvertes : grand ménage (tm_tasks, statut à faire ou en cours, cycle commencé) ; après la bascule, passage
// d'aspirateur d'entretien ouvert (tr_tours, prévu ou rappelé, jour échu). Avant la bascule, l'aspirateur d'entretien
// n'est pas lu ici (aucune autre source fiable) : seules les tâches du grand ménage comptent.
//
// Textes : « laquelle » reprend le texte des réactions (reactionDone.questionText) ; les deux autres sont fixes.
// Aucun deux-points.

import { longDay } from './doneAnnounce.js';
import { questionText, OBLIGATION_PHRASES, TASK_PHRASES } from './reactionDone.js';
import { taskThe } from './obligationTexts.js';
import { interrupteurs } from './fonctions.js';
import { basculeActive } from './tours/lecture.js';

export const FONCTION_DESAMBIGUATION = 'desambiguation';
export const INTERRUPTEUR_DESAMBIGUATION = 'declarations.ask';
export const REFUS_AMBIGU = 'ambiguous_task';

export const QUESTION_ASPIRATEUR =
  'Tu as passé l’aspirateur du grand ménage dans toute la maison, ou seulement ton passage d’entretien ?';
export const QUESTION_TEXTILES =
  'Cette semaine les textiles font partie de la salle de bain. As-tu terminé toute la salle de bain ?';

// Salle de bain ouverte d'un cycle antérieur à la semaine en cours : pas de « cette semaine ». L'échéance du cycle
// est dite en toutes lettres.
export function questionTextiles(echeance = null) {
  const jour = typeof echeance === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(echeance) ? ` du ${longDay(echeance)}` : '';

  return `Les textiles font partie de la salle de bain${jour}. As-tu terminé toute la salle de bain ?`;
}

export const CONSIGNE_QUESTION =
  'Pose cette question à la personne telle quelle, sans rien déclarer, puis attends sa réponse.';

const TOOLS = new Set(['declare_my_cleaning_task_done', 'attest_cleaning_task_done', 'declare_turn_done']);

// Vrai si la fonction est allumée en base. Ne lève jamais : un doute éteint.
export function desambiguationAllumee(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_DESAMBIGUATION] === true;
  } catch {
    return false;
  }
}

function normalise(texte) {
  return String(texte ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’']/g, ' ');
}

const MOTS = Object.freeze({
  bathroom: /salle de bain|\bsdb\b/,
  kitchen: /cuisine/,
  common: /salon|espaces? communs?/,
  toilets: /toilette|\bwc\b/,
  mop: /serpill/
});
const ASPIRATEUR = /aspirateur|aspire\b|passe l aspi|\baspi\b/;
const TEXTILES = /textile|linge|lessive/;
const AUTRES_SUJETS = /vaisselle|poubelle|volet|\bmachine\b/;
const ENTRETIEN = /entretien|mon passage|ton passage|passage/;
const GRAND_MENAGE = /grand menage|toute la maison|tout l appartement|tout l appart|partout|toutes les pieces/;
const PARTIEL = /seulement|juste|uniquement|que les textiles|rien que/;
const TOUT = /\btout\b|\btoutes?\b|les deux|\bchacune?\b|\bles trois\b/;
// Réponse à une question de l'agent : le message commence par « oui » (ou équivalent).
const REPONSE_OUI = /^\W*(?:oui|ouais|ouep|yep|yes)(?![a-z0-9])/;

// Déclaration nue : rien qui désigne une tâche. Le texte est aplati (minuscules, sans accents ni emojis ni
// ponctuation, apostrophes en espaces), les politesses sont retirées, il doit rester des déclarations seulement.
const POLITESSES = /\b(?:bonjour|bonsoir|salut|hello|coucou|hey|merci beaucoup|merci|svp|stp|s il (?:te|vous) plait|ok|okay|enfin|bon|ben|bah|alors|euh|heu|ouf|super|top|nickel|parfait)\b/g;
const VERBE_FAIT = '(?:fini|finis|finir|termine|terminer|fait|faire|boucle|boucler|nettoye|nettoyer)';
const OBJET_GENERIQUE = '(?: (?:ma|sa|la|mon|son|le|ce|cette|leur) (?:tache|part|truc|boulot|travail|corvee|mission))?';
const DECLARATIONS = [
  `(?:j ai|je viens de|je viens d|on a|je l ai|il a|elle a|il vient de|elle vient de|ils ont|elles ont|a|ont) (?:(?:bien|deja|vite|maintenant) )*${VERBE_FAIT}${OBJET_GENERIQUE}(?: aussi)?`,
  'c est (?:fait|fini|termine|regle|boucle|plie)(?: (?:ma|sa) tache)?(?: pour (?:moi|il|elle|lui))?(?: de mon cote)?',
  '(?:il |elle )c est (?:fait|fini|termine|regle|boucle|plie)',
  '(?:fait|fini|finie|termine|terminee|boucle|done)(?: pour (?:moi|il|elle|lui))?',
  '(?:ma|sa|la) (?:tache|part|corvee|mission) (?:est |c est )?(?:faite|finie|terminee|bouclee)',
  'tache (?:faite|finie|terminee)',
  'ca y est',
  'voila'
].join('|');
const DECLARATION_NUE = new RegExp(`^(?:${DECLARATIONS})(?: (?:${DECLARATIONS}))*$`);

// Vrai si le message ne dit rien d'autre que « j'ai fini ». responsable : prénom de la personne dont un témoin atteste
// la tâche (« Bruno a fini » compte comme « il a fini »).
export function estDeclarationNue(texte, responsable = null) {
  // Les mentions (@…) d'un message du groupe ne désignent aucune tâche.
  let plat = normalise(String(texte ?? '').replace(/@\S+/g, ' '))
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (responsable) {
    const nom = normalise(responsable).replace(/[^a-z0-9]+/g, ' ').trim();

    if (nom) plat = plat.replace(new RegExp(`\\b${nom}\\b`, 'g'), 'il');
  }

  plat = plat
    .replace(/\bc est (?:bon|ok)\b/g, 'c est fait')
    .replace(POLITESSES, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return plat.length > 0 && plat.length <= 100 && DECLARATION_NUE.test(plat);
}

function plusJours(jour, n) {
  const date = new Date(`${jour}T12:00:00Z`);

  date.setUTCDate(date.getUTCDate() + n);

  return date.toISOString().slice(0, 10);
}

// Vrai si la semaine du cycle de la tâche (dimanche lu dans l'identifiant, jusqu'au samedi) est celle du jour.
function semaineEnCours(idTache, jour) {
  const dimanche = String(idTache).slice(9, 19);

  return /^\d{4}-\d{2}-\d{2}$/.test(dimanche) && dimanche <= jour && jour <= plusJours(dimanche, 6);
}

// Tâches encore ouvertes de la personne : [{ cle, phrase }], sans doublon. La salle de bain porte aussi
// { cetteSemaine, echeance } (cycle en cours ou antérieur).
export function tachesOuvertes(db, memberName, jour) {
  const ouvertes = [];

  try {
    basculeActive(db);

    const lignes = db.prepare(`
      SELECT id, task_code, due_at FROM tm_tasks
      WHERE cleaning = 1 AND assigned_to = ? AND status IN ('pending', 'in_progress')
        AND substr(id, 10, 10) <= ?
      ORDER BY id
    `).all(memberName, jour);

    for (const ligne of lignes) {
      const deja = ouvertes.find((o) => o.cle === ligne.task_code);

      if (deja) {
        // Deux salles de bain ouvertes (cycle d'avant et cycle en cours) : « cette semaine » reste vrai.
        if (ligne.task_code === 'bathroom' && deja.cetteSemaine === false && semaineEnCours(ligne.id, jour)) {
          deja.cetteSemaine = true;
        }

        continue;
      }

      const phrase = ligne.task_code === 'bathroom'
        ? taskThe('bathroom', typeof ligne.due_at === 'string' ? ligne.due_at.slice(0, 10) : null)
        : TASK_PHRASES[ligne.task_code];

      if (!phrase) continue;

      const entree = { cle: ligne.task_code, phrase };

      // Salle de bain : cycle (dimanche de départ lu dans l'identifiant) et échéance, pour dire « cette semaine »
      // seulement si la semaine en cours est bien celle du cycle.
      if (ligne.task_code === 'bathroom') {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(ligne.id).slice(9, 19))) {
          entree.cetteSemaine = semaineEnCours(ligne.id, jour);
          entree.echeance = typeof ligne.due_at === 'string' ? ligne.due_at.slice(0, 10) : null;
        }
      }

      ouvertes.push(entree);
    }
  } catch {
    // Doute : aucune tâche connue, donc aucune question.
  }

  try {
    if (basculeActive(db)) {
      const tour = db.prepare(`
        SELECT 1 AS present FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
        WHERE m.name = ? AND t.genre = 'quotidien' AND t.tache = 'aspirateur'
          AND t.etat IN ('prévu', 'rappelé') AND t.jour <= ?
        LIMIT 1
      `).get(memberName, jour);

      if (tour) ouvertes.push({ cle: 'vacuum_regular', phrase: OBLIGATION_PHRASES.vacuum_regular });
    }
  } catch {
    // Doute : le passage d'entretien n'est pas compté.
  }

  return ouvertes;
}

// Ce que le message nomme. { nomme: Set de clés ouvertes, mot: un sujet reconnu, tout, aspirateur: null | 'entretien' |
// 'grand_menage' | 'les_deux' | 'sans_precision', textiles: bool, salleDeBain: bool, partiel: bool }.
export function sujetsNommes(texte) {
  const plain = normalise(texte);
  const nomme = new Set();

  for (const [cle, re] of Object.entries(MOTS)) if (re.test(plain)) nomme.add(cle);

  let aspirateur = null;

  if (ASPIRATEUR.test(plain)) {
    const entretien = ENTRETIEN.test(plain);
    const grand = GRAND_MENAGE.test(plain);

    aspirateur = grand && !entretien ? 'grand_menage' : entretien && !grand ? 'entretien'
      : grand && entretien ? 'les_deux' : 'sans_precision';
  }

  const textiles = TEXTILES.test(plain);

  return {
    nomme,
    aspirateur,
    textiles,
    salleDeBain: nomme.has('bathroom'),
    partiel: PARTIEL.test(plain),
    tout: TOUT.test(plain),
    mot: nomme.size > 0 || aspirateur !== null || textiles || AUTRES_SUJETS.test(plain)
  };
}

function liste(phrases) {
  return questionText(phrases);
}

// Question à poser, ou null. candidats : tachesOuvertes ; argument : { outil, code (task_code ou obligation),
// partiel, responsable (attestation) }.
export function ambiguite(texte, candidats, argument) {
  if (typeof texte !== 'string' || !texte.trim()) return null;

  const cles = new Set(candidats.map((c) => c.cle));
  const dit = sujetsNommes(texte);
  const code = argument?.code;
  const concerneSalleDeBain = code === 'bathroom' || code === 'laundry';
  const enReponse = REPONSE_OUI.test(normalise(texte));

  // 1. Textiles seuls alors que la salle de bain, qui les comprend, est ouverte (pas en réponse par « oui »).
  if (!enReponse && dit.textiles && !dit.salleDeBain && !dit.partiel && argument?.partiel !== true
    && cles.has('bathroom') && concerneSalleDeBain) {
    const bain = candidats.find((c) => c.cle === 'bathroom');

    return {
      genre: 'textiles',
      message: bain?.cetteSemaine === false ? questionTextiles(bain.echeance) : QUESTION_TEXTILES
    };
  }

  // 2. Aspirateur sans précision alors que les deux passages sont ouverts, ou que la personne n'a que celui du grand
  // ménage et qu'un passage d'entretien allait être noté à la place (pas en réponse par « oui », pas si le message dit
  // « les deux » ou « tout »).
  if (!enReponse && dit.aspirateur === 'sans_precision' && !dit.tout && cles.has('vacuum_deep')
    && (code === 'vacuum_regular' || (code === 'vacuum_deep' && cles.has('vacuum_regular')))) {
    return { genre: 'aspirateur', message: QUESTION_ASPIRATEUR };
  }

  // 3. Plusieurs tâches ouvertes et un message qui ne désigne rien : une déclaration nue. Tout autre message laisse
  // le modèle choisir.
  const surLaTacheDuJour = argument?.outil !== 'declare_turn_done' || code === 'vacuum_regular' || code === 'laundry';

  if (surLaTacheDuJour && candidats.length >= 2 && estDeclarationNue(texte, argument?.responsable ?? null)) {
    const phrases = candidats.map((c) => c.phrase);
    const base = liste(phrases);

    return {
      genre: 'laquelle',
      message: argument?.responsable
        ? base.replace(/^Tu as encore/, `${argument.responsable} a encore`).replace('as-tu terminée', 'as-tu vue terminée')
        : base
    };
  }

  return null;
}

// Garde appelée avant l'écriture. Renvoie null (on continue comme avant) ou le refus à rendre au modèle.
export function gardeDesambiguation(db, outil, args, context, jour) {
  if (!TOOLS.has(outil) || typeof context?.userText !== 'string' || !context.memberName) return null;
  if (!desambiguationAllumee(db)) return null;

  const responsable = outil === 'attest_cleaning_task_done' && typeof args?.responsible_name === 'string'
    ? args.responsible_name.trim()
    : null;
  const proprietaire = responsable || context.memberName;
  const candidats = tachesOuvertes(db, proprietaire, jour);
  const trouve = ambiguite(context.userText, candidats, {
    outil,
    code: outil === 'declare_turn_done' ? args?.obligation : args?.task_code,
    partiel: args?.partiel === true,
    responsable
  });

  if (!trouve) return null;

  // E03 lot 2 : la question va être posée ; le runtime du groupe s'en sert pour la variante du tri (suite attendue).
  if (context && typeof context === 'object') context.questionPosee = true;

  return {
    done: false,
    refusal: REFUS_AMBIGU,
    message: trouve.message,
    instruction: CONSIGNE_QUESTION
  };
}
