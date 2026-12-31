// E05 story 5.1 et R4 (fonction regles_visibles, ancien nom rules.show) : chaque règle du foyer avec sa valeur, sa
// date d'effet et son pourquoi. Lecture seule du dernier instantané valide (rg_snapshots) : les valeurs affichées
// sont celles que le moteur applique. Le texte est construit ici, sans deux-points et sans aucun numéro de membre.
//
// Deux usages : l'outil get_household_rules (privé) et la vue « règles » de la page d'état (systemReport.js).

import { longDay } from './doneAnnounce.js';
import { interrupteurs } from './fonctions.js';
import { reglesEnService } from './reglesFoyer.js';
import { dernierInstantane } from './tours/instantane.js';
import { entrees, entreeAu } from './tours/valeurs.js';
import { parisDay } from './productionOutboxSender.js';

export const INTERRUPTEUR_REGLES_VISIBLES = 'rules.show';
export const OUTIL_REGLES = 'get_household_rules';

const THEMES = Object.freeze({
  cycle: 'Cycle du grand ménage',
  taches: 'Tâches du grand ménage',
  tours_quotidien: 'Tours du quotidien',
  equilibre: 'Équilibre',
  fetes: 'Fêtes',
  absences: 'Absences',
  remplacement: 'Remplacement',
  messages: 'Messages',
  planning: 'Planning appris'
});

const TACHES = Object.freeze({
  bathroom: 'la salle de bain',
  kitchen: 'la cuisine',
  common: 'le salon et les espaces communs',
  toilets: 'les toilettes',
  vacuum_deep: 'l\'aspirateur du grand ménage',
  mop: 'la serpillière',
  aspirateur: 'l\'aspirateur d\'entretien',
  volets: 'les volets',
  textiles: 'les textiles',
  poubelles: 'les poubelles',
  lave_vaisselle: 'le lave-vaisselle'
});

const LIBELLES = Object.freeze({
  'cycle.ancre': 'Dimanche de départ des cycles',
  'cycle.rythme': 'Rythme du grand ménage',
  'cycle.delai_gel': 'Répartition figée à l\'avance',
  'cycle.membres_min': 'Membres présents au minimum',
  'equilibre.horizon_variete': 'Variété des tâches',
  'equilibre.seuil_retard': 'Seuil de retard',
  fetes: 'Jours de fête',
  'absences.duree_max': 'Durée maximale d\'une absence',
  'absences.grand_menage': 'Absence et grand ménage',
  'absences.seul_present': 'Une seule personne présente',
  'absences.vacances_cycle': 'Grand ménage avec trop d\'absents',
  'remplacement.delai_reponse': 'Temps pour répondre à un remplacement',
  'remplacement.taches': 'Tours qui peuvent être redonnés',
  'remplacement.restantes': 'Tâches restées sans personne',
  'messages.silence': 'Jours sans message spontané',
  'messages.volets': 'Messages des volets',
  'messages.aspirateur_relances_semaine': 'Relances de l\'aspirateur en semaine',
  'messages.aspirateur_relances_week_end': 'Relances de l\'aspirateur le week-end',
  'messages.aspirateur_rappels_partiel': 'Rappels après un aspirateur partiel',
  fetes_annuelles: 'Fêtes qui reviennent chaque année',
  'messages.rappels_jours': 'Jours des rappels du grand ménage',
  'messages.rappels_avancement_jours': 'Jours des rappels selon l\'avancement',
  'messages.rappels_plafond': 'Nombre de rappels du grand ménage',
  'messages.envoi_debut': 'Début des envois',
  'messages.envoi_fin': 'Fin des envois',
  'messages.rappel_heure_semaine': 'Heure des rappels en semaine',
  'messages.rappel_heure_week_end': 'Heure des rappels le week-end',
  'messages.annonce_attente_minutes': 'Attente avant d\'annoncer une tâche faite',
  'messages.annonce_attente_max_minutes': 'Attente la plus longue avant une annonce',
  'planning.question_intervalle': 'Questions sur les jours habituels d\'indisponibilité',
  'planning.empechements_seuil': 'Empêchements avant de proposer un jour libre',
  'planning.empechements_fenetre': 'Période où les empêchements sont comptés'
});

const VALEURS = Object.freeze({
  grosse: 'grosse tâche',
  petite: 'petite tâche',
  rotation_jour: 'chacun son jour',
  rotation_samedi: 'chacun son samedi',
  equilibre: 'à la personne qui en a fait le moins, avec une date prévue',
  compte: 'à la personne qui en a fait le moins, sans date prévue',
  semaine_entiere: 'une personne absente toute la semaine sort de la répartition',
  jour_echeance: 'une personne absente le jour de l\'échéance sort de la répartition',
  libre: 'rien ne lui est imposé',
  rotation: 'elle garde tous les tours',
  saute: 'le cycle est sauté',
  volontaires: 'proposées aux personnes présentes',
  sautees: 'sautées sans rien demander',
  planning_et_veille: 'le planning et le rappel de la veille'
});

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HEURE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Vrai si la fonction est allumée. Ne lève jamais.
export function reglesVisibles(db) {
  try {
    return interrupteurs(db)[INTERRUPTEUR_REGLES_VISIBLES] === true;
  } catch {
    return false;
  }
}

function instantane(db) {
  try {
    return dernierInstantane(db);
  } catch {
    return null;
  }
}

function jourComplet(jour) {
  return `${longDay(jour)} ${jour.slice(0, 4)}`;
}

function liste(mots) {
  return mots.length > 1 ? `${mots.slice(0, -1).join(', ')} et ${mots.at(-1)}` : mots.join('');
}

function unite(n, un, plusieurs) {
  return `${n} ${n > 1 ? plusieurs : un}`;
}

// Sans deux-points ni code interne (les noms à tiret bas deviennent des mots).
function nettoyer(texte) {
  return String(texte ?? '')
    // Deux valeurs possibles citées par leur nom interne dans des « pourquoi ».
    .replace(/\bjour_echeance\b/g, '« jour de l’échéance »')
    .replace(/\bsautees\b/g, '« sautées »')
    .replace(/(\p{L})_(?=\p{L})/gu, '$1 ')
    .replace(/\s*:\s*/g, ', ')
    .trim();
}

function mot(valeur) {
  if (typeof valeur === 'boolean') return valeur ? 'oui' : 'non';

  const texte = String(valeur);

  if (DATE.test(texte)) return jourComplet(texte);

  const annuel = /^(\d{2})-(\d{2})$/.exec(texte);

  // Une date qui revient chaque année, sans son année.
  if (annuel) return jourComplet(`2027-${annuel[1]}-${annuel[2]}`).replace(/^\S+ | 2027$/g, '');

  const heure = HEURE.exec(texte);

  if (heure) return `${Number(heure[1])} h${heure[2] === '00' ? '' : ` ${heure[2]}`}`;

  return VALEURS[texte] ?? TACHES[texte] ?? nettoyer(texte);
}

// La valeur d'une règle en mots, d'après son identifiant.
export function valeurEnMots(id, valeur) {
  if (Array.isArray(valeur)) return valeur.length ? liste(valeur.map(mot)) : 'aucun';

  if (typeof valeur !== 'number') return mot(valeur);

  if (id === 'cycle.rythme') return `un cycle tous les ${unite(valeur, 'jour', 'jours')}`;
  if (id === 'cycle.delai_gel') return `${unite(valeur, 'jour', 'jours')} avant le dimanche du cycle`;
  if (id === 'cycle.membres_min') return unite(valeur, 'personne', 'personnes');
  if (id === 'equilibre.horizon_variete') return `toutes les tâches touchées sur ${unite(valeur, 'cycle', 'cycles')}`;
  if (id === 'absences.duree_max') return `${unite(valeur, 'jour', 'jours')} au plus`;
  if (id === 'remplacement.delai_reponse') return unite(valeur, 'minute', 'minutes');
  if (id === 'messages.aspirateur_rappels_partiel') return `${valeur} fois au plus`;
  if (id === 'messages.rappels_plafond') return `${valeur} au plus`;
  if (id.startsWith('messages.annonce_attente')) return unite(valeur, 'minute', 'minutes');
  if (id === 'planning.question_intervalle') return `1 question au plus tous les ${unite(valeur, 'jour', 'jours')}`;
  if (id === 'planning.empechements_seuil') return `${unite(valeur, 'empêchement', 'empêchements')} le même jour`;
  if (id === 'planning.empechements_fenetre') return `les ${valeur} derniers jours`;
  if (id.endsWith('.rang')) return `${valeur}`;
  if (id.endsWith('.rythme') || id.endsWith('.marge')) return unite(valeur, 'jour', 'jours');
  if (id.endsWith('.seuil') || id === 'equilibre.seuil_retard') return `${valeur} fois d'écart`;

  return `${valeur}`;
}

function libelle(id) {
  if (LIBELLES[id]) return LIBELLES[id];

  const [theme, tache, champ] = id.split('.');

  if ((theme === 'taches' || theme === 'tours_quotidien') && TACHES[tache]) {
    const nom = TACHES[tache];
    const champs = {
      taille: `Taille, ${nom}`,
      rang: `Ordre de départage, ${nom}`,
      inclut: `Comprend aussi, ${nom}`,
      compte_aussi: `Compte aussi pour un autre tour, ${nom}`,
      apres: `Se fait après, ${nom}`,
      mode: `À qui revient le tour, ${nom}`,
      ancre: `Date de départ du tour, ${nom}`,
      rythme: `Jours entre deux passages, ${nom}`,
      marge: `Marge accordée, ${nom}`,
      seuil: `Écart qui met en retard, ${nom}`,
      comptes_depuis: `Décompte depuis, ${nom}`,
      partiel_compte: `Passage partiel compté pour un tour, ${nom}`
    };

    if (champs[champ]) return champs[champ];
  }

  return nettoyer(id.replaceAll('.', ' '));
}

// Toutes les règles de l'instantané, regroupées par identifiant : { id, liste d'entrées datées }.
function reglesDatees(regles) {
  const trouvees = new Map();

  function parcourir(noeud, chemin) {
    if (Array.isArray(noeud)) {
      if (noeud.some((element) => element && typeof element === 'object' && 'valeur' in element)) {
        trouvees.set(chemin, noeud);
      }

      return;
    }

    if (!noeud || typeof noeud !== 'object') return;

    if ('valeur' in noeud) {
      trouvees.set(chemin, noeud);
      return;
    }

    for (const [cle, valeur] of Object.entries(noeud)) parcourir(valeur, chemin ? `${chemin}.${cle}` : cle);
  }

  parcourir(regles, '');

  return [...trouvees].map(([id, regle]) => ({ id, regle }));
}

// Les règles en mots au jour donné : la valeur en vigueur, et les changements déjà écrits pour plus tard.
export function listeRegles(regles, jour) {
  return reglesDatees(regles).map(({ id, regle }) => {
    const theme = id === 'fetes_annuelles' ? 'fetes' : id.split('.')[0];
    const courante = entreeAu(regle, jour);
    const aVenir = entrees(regle).filter((entree) => entree.depuis > jour);
    const decrire = (entree) => ({
      valeur: valeurEnMots(id, entree.valeur),
      depuis: jourComplet(entree.depuis),
      pourquoi: nettoyer(entree.pourquoi)
    });

    return {
      id,
      theme,
      regle: libelle(id),
      ...(courante ? decrire(courante) : {}),
      ...(aVenir.length ? { a_venir: aVenir.map(decrire) } : {})
    };
  });
}

// Les fêtes annuelles ne comptent qu'avec la fonction regles_source_unique : éteinte, elles ne sont pas dites.
function reglesAppliquees(db, regles) {
  if (reglesEnService(db)) return regles;

  const { fetes_annuelles: ignorees, ...reste } = regles;

  return reste;
}

// La vue « règles » de la page d'état, ou null sans instantané.
export function vueRegles(db, { now = new Date() } = {}) {
  const dernier = instantane(db);

  if (!dernier) return null;

  const jour = parisDay(now);
  const regles = listeRegles(reglesAppliquees(db, dernier.regles), jour);
  const lignes = [`Règles du foyer au ${jourComplet(jour)}, ${unite(regles.length, 'règle', 'règles')}.`];

  for (const theme of [...new Set(regles.map((r) => r.theme))]) {
    lignes.push('', THEMES[theme] ?? nettoyer(theme));

    for (const r of regles.filter((x) => x.theme === theme)) {
      if (r.valeur !== undefined) {
        lignes.push(`• ${r.regle}, ${r.valeur}. Depuis le ${r.depuis}. ${r.pourquoi}`);
      }

      for (const suite of r.a_venir ?? []) {
        lignes.push(`• ${r.regle}, à partir du ${suite.depuis}, ${suite.valeur}. ${suite.pourquoi}`);
      }
    }
  }

  return lignes.join('\n');
}

// Ligne de résumé de la page d'état, ou null.
export function resumeRegles(db, { now = new Date() } = {}) {
  const dernier = instantane(db);

  if (!dernier) return null;

  const total = listeRegles(reglesAppliquees(db, dernier.regles), parisDay(now)).length;

  return `Règles du foyer, ${unite(total, 'règle', 'règles')}. ` +
    'Écris « fais-moi un état des règles » pour voir leur valeur et pourquoi.';
}

export const DECLARATION_REGLES = Object.freeze({
  name: OUTIL_REGLES,
  description:
    'Règles du foyer avec, pour chacune, la valeur en vigueur, la date depuis laquelle elle vaut, pourquoi, et les ' +
    'changements déjà écrits pour plus tard. À utiliser pour toute question sur une règle, un rythme, un délai ou ' +
    'une façon de répartir. Reprends les valeurs telles quelles. Cet outil ne modifie rien.',
  parameters: {
    type: 'OBJECT',
    properties: {
      theme: { type: 'STRING', enum: Object.keys(THEMES) }
    }
  }
});

// L'outil n'est proposé que fonction allumée et avec un instantané.
export function reglesDisponibles(db) {
  return reglesVisibles(db) && instantane(db) !== null;
}

export function outilRegles(db, args, context) {
  if (context?.isGroup === true || !reglesVisibles(db)) {
    return { error: 'Cet outil n’est pas disponible pour le moment.' };
  }

  if (
    !args || typeof args !== 'object' || Array.isArray(args) ||
    Object.keys(args).some((cle) => cle !== 'theme') ||
    (args.theme !== undefined && !Object.hasOwn(THEMES, args.theme))
  ) {
    return { error: 'Paramètres invalides.' };
  }

  const dernier = instantane(db);

  if (!dernier) return { error: 'Règles indisponibles pour le moment.' };

  const instant = context?.processedAt ?? context?.now;
  const jour = parisDay(instant instanceof Date ? instant : new Date());
  const regles = listeRegles(reglesAppliquees(db, dernier.regles), jour)
    .filter((r) => args.theme === undefined || r.theme === args.theme)
    .map(({ id, theme, ...reste }) => ({ theme: THEMES[theme] ?? theme, ...reste }));

  return { jour: jourComplet(jour), total: regles.length, regles };
}
