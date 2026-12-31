// Garde-fous de l'agent proactif : le dernier mot est au code.
//
// Fonctions PURES : aucune base, aucune horloge, aucun réseau. L'appelant lit les faits sous verrou et les passe ici
// juste avant l'envoi. Chaque fonction rend null (rien à redire) ou un motif en mots-clés.
//
// Portée du contrôle : il attrape un prénom, une date ou un nombre faux, pas une phrase au sens faux faite de
// mots justes. Seuls les prénoms du foyer sont reconnus comme prénoms.

export const FENETRE_DEBUT = '10:00';
export const FENETRE_FIN = '21:00';
export const ECART_MINUTES = 10;
export const LONGUEUR_MAX = 1500;
// Budget des messages privés spontanés sur 7 jours glissants.
export const CIBLE_SEMAINE = 4;
export const PLAFOND_SEMAINE = 6;

export const MOTIFS = Object.freeze({
  HORS_FENETRE: 'hors_fenetre',
  JOUR_DE_FETE: 'jour_de_fete',
  PAUSE: 'pause',
  ABSENT: 'absent',
  VACANCES: 'vacances',
  ECART: 'ecart_destinataire',
  BUDGET: 'budget_atteint',
  SUJET_TRAITE: 'sujet_deja_traite',
  TEXTE_VIDE: 'texte_vide',
  TEXTE_LONG: 'texte_trop_long',
  DEUX_POINTS: 'deux_points',
  IGNORE: 'ignore_ce_message',
  PRENOM: 'prenom_hors_faits',
  DATE: 'date_hors_faits',
  NOMBRE: 'nombre_hors_faits',
  FAIT_INCONNU: 'fait_inconnu',
  FAIT_PERIME: 'fait_perime',
  RETARD_GROUPE: 'retard_dans_le_groupe',
  PRIVE_GROUPE: 'prive_dans_le_groupe',
  TEXTE_FIXE: 'texte_fixe_obligatoire',
  SUJET_OUBLIE: 'sujet_pas_dit'
});

// ============================================================
// MOMENT
// ============================================================

// fenetre : { debut, fin } du jour (règles du foyer), sinon celle du code.
export function problemeFenetre(heure, fenetre = null) {
  const { debut, fin } = fenetre ?? { debut: FENETRE_DEBUT, fin: FENETRE_FIN };

  return typeof heure === 'string' && heure >= debut && heure < fin ? null : MOTIFS.HORS_FENETRE;
}

export function problemeEcart(dernierEnvoiMs, maintenantMs, minutes = ECART_MINUTES) {
  if (dernierEnvoiMs === null || dernierEnvoiMs === undefined) return null;

  // Heure illisible : fermé.
  if (!Number.isFinite(dernierEnvoiMs) || !Number.isFinite(maintenantMs)) return MOTIFS.ECART;

  return maintenantMs < dernierEnvoiMs + minutes * 60_000 ? MOTIFS.ECART : null;
}

// compte : messages privés spontanés déjà partis sur 7 jours (noyau/budget.js). premierAvis : le message annonce un
// tour pour la première fois, il part même au plafond. La cible (4) ne refuse rien, elle informe le modèle.
export function problemeBudget({ compte, premierAvis = false, plafond = PLAFOND_SEMAINE }) {
  if (premierAvis === true) return null;

  if (!Number.isSafeInteger(compte) || compte < 0) return MOTIFS.BUDGET;

  return compte >= plafond ? MOTIFS.BUDGET : null;
}

// sujets : delivery_key que le message veut couvrir ; ouverts : ceux qui sont encore à envoyer.
export function problemeSujets(sujets, ouverts) {
  const encore = new Set(ouverts);

  return (sujets ?? []).every((sujet) => encore.has(sujet)) ? null : MOTIFS.SUJET_TRAITE;
}

// ============================================================
// TEXTE
// ============================================================

const IGNORE_CE_MESSAGE = /\bignore[zr]?\s+(?:ce|cet|cette|le|la|mon)\s+(?:message|rappel)\b/iu;

export function problemeTexte(texte, { longueurMax = LONGUEUR_MAX } = {}) {
  if (typeof texte !== 'string' || !texte.trim()) return MOTIFS.TEXTE_VIDE;
  if (texte.length > longueurMax) return MOTIFS.TEXTE_LONG;
  if (texte.includes(':')) return MOTIFS.DEUX_POINTS;
  if (IGNORE_CE_MESSAGE.test(texte)) return MOTIFS.IGNORE;

  return null;
}

// Minuscules sans accents, apostrophes droites.
export function simplifier(texte) {
  return String(texte ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase();
}

const MOIS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
const JOURS_SEMAINE = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
// « un » et « une » sont des articles : ils ne comptent pas comme des nombres.
const NOMBRES_EN_LETTRES = Object.freeze({
  deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12, treize: 13,
  quatorze: 14, quinze: 15, seize: 16, vingt: 20, trente: 30
});

const DATE_EN_LETTRES = new RegExp(`\\b(1er|\\d{1,2})\\s+(${MOIS.join('|')})\\b(?:\\s+(\\d{4}))?`, 'g');
const DATE_ISO = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const DATE_CHIFFRES = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g;
// L'ordre compte : « après-demain » avant « demain ».
const RELATIFS = [
  [/\bapres[- ]demain\b/g, 2],
  [/\bavant[- ]hier\b/g, -2],
  [/\b(?:aujourd'hui|ce matin|ce midi|ce soir|cet apres[- ]midi)\b/g, 0],
  [/\bdemain\b/g, 1],
  [/\bhier\b/g, -1]
];

// Ce qu'un texte affirme : { dates: [{ jour, mois, annee }], semaine: [0 à 6], relatifs: [écarts en jours], nombres }.
export function extraire(texte) {
  let reste = simplifier(texte);
  const dates = [];
  const relatifs = [];
  const semaine = [];
  const nombres = [];

  reste = reste.replace(DATE_EN_LETTRES, (tout, jour, mois, annee) => {
    dates.push({ jour: jour === '1er' ? 1 : Number(jour), mois: MOIS.indexOf(mois) + 1, annee: annee ? Number(annee) : null });

    return ' ';
  });
  reste = reste.replace(DATE_ISO, (tout, annee, mois, jour) => {
    dates.push({ jour: Number(jour), mois: Number(mois), annee: Number(annee) });

    return ' ';
  });
  reste = reste.replace(DATE_CHIFFRES, (tout, jour, mois, annee) => {
    dates.push({ jour: Number(jour), mois: Number(mois), annee: annee ? Number(annee) : null });

    return ' ';
  });

  for (const [motif, ecart] of RELATIFS) {
    reste = reste.replace(motif, () => {
      relatifs.push(ecart);

      return ' ';
    });
  }

  for (const [rang, nom] of JOURS_SEMAINE.entries()) {
    if (new RegExp(`\\b${nom}s?\\b`).test(reste)) semaine.push(rang);
  }

  for (const trouve of reste.matchAll(/\d+/g)) nombres.push(Number(trouve[0]));

  for (const [mot, valeur] of Object.entries(NOMBRES_EN_LETTRES)) {
    if (new RegExp(`\\b${mot}\\b`).test(reste)) nombres.push(valeur);
  }

  return { dates, semaine, relatifs, nombres };
}

export function prenomsCites(texte, prenoms) {
  const simple = simplifier(texte);

  return (prenoms ?? []).filter((prenom) => {
    const motif = simplifier(prenom).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return new RegExp(`(?<![\\p{L}\\p{N}_])${motif}(?![\\p{L}\\p{N}_])`, 'u').test(simple);
  });
}

const jourUtc = (iso) => new Date(`${iso}T12:00:00Z`);
const plusJours = (iso, n) => new Date(jourUtc(iso).getTime() + n * 86_400_000).toISOString().slice(0, 10);

// Année la plus proche d'aujourd'hui pour une date sans année.
function isoProche({ jour, mois, annee }, aujourdhui) {
  const base = annee ?? (aujourdhui ? Number(aujourdhui.slice(0, 4)) : null);

  if (base === null) return null;

  const candidates = (annee ? [annee] : [base - 1, base, base + 1])
    .map((a) => `${a}-${String(mois).padStart(2, '0')}-${String(jour).padStart(2, '0')}`)
    .filter((iso) => !Number.isNaN(jourUtc(iso).getTime()) && jourUtc(iso).toISOString().slice(0, 10) === iso);

  if (!candidates.length) return null;
  if (!aujourdhui) return candidates[0];

  return candidates.sort((a, b) => (
    Math.abs(jourUtc(a) - jourUtc(aujourdhui)) - Math.abs(jourUtc(b) - jourUtc(aujourdhui))
  ))[0];
}

// Contrôle des faits d'un texte contre les faits cités. faitsCites : [{ id, texte, prenoms?, dates?, nombres? }].
// prenoms : ceux du foyer ; destinataire : toujours permis. aujourdhui : jour de Paris de l'envoi (AAAA-MM-JJ).
export function problemeFaits(texte, faitsCites, { prenoms = [], destinataire = null, aujourdhui = null } = {}) {
  const faits = faitsCites ?? [];
  const source = faits.map((fait) => [fait.texte, ...(fait.dates ?? [])].join(' ; ')).join(' ; ');
  const connus = extraire(source);
  const nomsConnus = new Set([
    ...prenomsCites(source, prenoms),
    ...faits.flatMap((fait) => fait.prenoms ?? []),
    ...(destinataire ? [destinataire] : [])
  ].map(simplifier));

  if (prenomsCites(texte, prenoms).some((prenom) => !nomsConnus.has(simplifier(prenom)))) return MOTIFS.PRENOM;

  const dit = extraire(texte);
  const datesConnues = connus.dates.map((date) => isoProche(date, aujourdhui)).filter(Boolean);
  const memeJour = (a, b) => a.jour === b.jour && a.mois === b.mois && (!a.annee || !b.annee || a.annee === b.annee);

  if (dit.dates.some((date) => !connus.dates.some((connue) => memeJour(date, connue)))) return MOTIFS.DATE;

  // « jeudi 2 janvier » quand le 2 janvier est un samedi : faux, même avec un jeudi cité ailleurs.
  const semaineDe = (date) => {
    const iso = isoProche(date, aujourdhui);

    return iso === null ? null : jourUtc(iso).getUTCDay();
  };

  if (dit.dates.length === 1 && dit.semaine.length === 1) {
    const attendu = semaineDe(dit.dates[0]);

    if (attendu !== null && attendu !== dit.semaine[0]) return MOTIFS.DATE;
  }

  const semainesConnues = new Set([...connus.semaine, ...datesConnues.map((iso) => jourUtc(iso).getUTCDay())]);

  if (dit.semaine.some((jour) => !semainesConnues.has(jour))) return MOTIFS.DATE;

  for (const ecart of dit.relatifs) {
    if (connus.relatifs.includes(ecart) && !aujourdhui) continue;
    if (!aujourdhui || !datesConnues.includes(plusJours(aujourdhui, ecart))) return MOTIFS.DATE;
  }

  const nombresConnus = new Set([
    ...connus.nombres, ...connus.dates.map((date) => date.jour), ...faits.flatMap((fait) => fait.nombres ?? [])
  ]);

  return dit.nombres.some((nombre) => !nombresConnus.has(nombre)) ? MOTIFS.NOMBRE : null;
}

// Devenu faux entre-temps : chaque fait cité à la décision doit exister à l'identique parmi les faits relus. Les
// numéros (F1, F2...) peuvent changer d'une lecture à l'autre : on compare la clé quand le fait en porte une, sinon
// le texte.
export function faitsPerimes(faitsCites, faitsActuels) {
  const actuels = faitsActuels ?? [];
  const tient = (cite) => actuels.some((fait) => (
    cite.cle ? fait.cle === cite.cle && fait.texte === cite.texte : fait.texte === cite.texte
  ));

  return (faitsCites ?? []).every(tient) ? null : MOTIFS.FAIT_PERIME;
}

// Les retards ne vont jamais dans le groupe.
const RETARD = /\bretard|\bmanque[es]?\b|\brate[es]?\b|\boubli|\bpas\s+(?:encore\s+)?(?:ete\s+)?faite?s?\b|\bn'a\s+(?:pas|toujours\s+pas)\b/;

export function parleDeRetard(texte) {
  return RETARD.test(simplifier(texte));
}

// Texte destiné au groupe : aucun retard, aucun fait privé ou de retard cité (fait.prive, fait.retard).
export function problemeGroupe(texte, faitsCites = []) {
  if (parleDeRetard(texte) || faitsCites.some((fait) => fait.retard === true)) return MOTIFS.RETARD_GROUPE;

  return faitsCites.some((fait) => fait.prive === true) ? MOTIFS.PRIVE_GROUPE : null;
}

// ============================================================
// COUVERTURE DES MESSAGES REMPLACÉS
// ============================================================

// Lignes dont le texte fixe est le seul acceptable (annonces, répartitions, accords, remplacements, présentation) : le
// message de l'agent ne les remplace jamais, le texte fixe part à sa place.
const TEXTE_FIXE_SEUL = /^(?:introduction|cleaning_announcement|cleaning_assignment|weekly_planning|agreement_|replacement_)/;

// Les tâches du foyer telles qu'un message les nomme. Chaque tâche nommée par le texte fixe doit l'être aussi par le
// texte de l'agent ; un texte fixe qui n'en nomme aucune connue n'est pas remplaçable (fermé en cas de doute).
const TACHES_NOMMEES = [
  /volet/, /poubelle/, /vaisselle/, /aspirateur/, /salle de bain/, /toilette/, /cuisine/, /salon|commun/, /serpill/,
  /linge|lessive|torchon|serviette|drap|tapis|textile/, /frigo/
];

// lignes : [{ kind, body }] couvertes par la décision. Motif de refus, ou null.
export function problemeCouverture(lignes, texte) {
  const dit = simplifier(texte ?? '');

  for (const ligne of lignes) {
    if (TEXTE_FIXE_SEUL.test(ligne.kind ?? '')) return MOTIFS.TEXTE_FIXE;

    const prevu = simplifier(ligne.body ?? '');
    const taches = TACHES_NOMMEES.filter((tache) => tache.test(prevu));

    if (!taches.length) return MOTIFS.TEXTE_FIXE;
    if (taches.some((tache) => !tache.test(dit))) return MOTIFS.SUJET_OUBLIE;
  }

  return null;
}

// ============================================================
// UNE DÉCISION ENTIÈRE
// ============================================================

// decision : { decision, texte, sujets, faits: ['F3'] }. contexte : { audience: 'prive' | 'groupe', faitsDecision,
// faitsActuels?, prenoms, destinataire, aujourdhui, heure, silencieux, enPause, absent, sansTour, dernierEnvoiMs,
// maintenantMs, sujetsOuverts, compte, premierAvis }. Retourne la liste des motifs de refus (vide : peut partir).
// Une décision qui n'envoie rien n'a rien à contrôler. La boucle ne passe pas par la pause pour les réponses, les
// échanges, les accords et les remplacements : ils ne sont pas des envois spontanés.
export function verifierDecision(decision, contexte) {
  if (decision?.decision !== 'envoyer') return [];

  const refus = [];
  const noter = (motif) => { if (motif && !refus.includes(motif)) refus.push(motif); };
  const groupe = contexte.audience === 'groupe';
  const parId = new Map((contexte.faitsDecision ?? []).map((fait) => [fait.id, fait]));
  const cites = [];

  for (const id of decision.faits ?? []) {
    if (parId.has(id)) cites.push(parId.get(id));
    else noter(MOTIFS.FAIT_INCONNU);
  }

  noter(problemeFenetre(contexte.heure, contexte.fenetre));
  noter(contexte.silencieux ? MOTIFS.JOUR_DE_FETE : null);
  noter(!groupe && contexte.enPause ? MOTIFS.PAUSE : null);
  noter(!groupe && contexte.absent ? MOTIFS.ABSENT : null);
  noter(contexte.sansTour ? MOTIFS.VACANCES : null);
  noter(problemeEcart(contexte.dernierEnvoiMs, contexte.maintenantMs));

  if (!groupe) noter(problemeBudget({ compte: contexte.compte, premierAvis: contexte.premierAvis }));

  noter(problemeSujets(decision.sujets, contexte.sujetsOuverts ?? []));
  noter(problemeTexte(decision.texte));

  if (typeof decision.texte === 'string') {
    noter(problemeFaits(decision.texte, cites, {
      prenoms: contexte.prenoms,
      destinataire: groupe ? null : contexte.destinataire,
      aujourdhui: contexte.aujourdhui
    }));

    if (groupe) noter(problemeGroupe(decision.texte, cites));
  }

  if (contexte.faitsActuels) noter(faitsPerimes(cites, contexte.faitsActuels));

  return refus;
}
