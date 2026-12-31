// Noms fixes de la recherche d'un remplaçant (E04 tranche T3). Fichier sans aucun import : le transport des
// obligations (obligationOutbox.js) et remplacements.js se chargent l'un l'autre, ces noms doivent exister avant
// que l'un ou l'autre ne soit évalué.

export const FONCTION_REMPLACANTS = 'remplacants';
export const INTERRUPTEUR_REMPLACANTS = 'replacement.search';
export const OBLIGATION_REMPLACEMENT = 'replacement';

// E04 T4 : la même recherche pour un tour du grand ménage. Fonction distincte, éteinte par défaut.
export const FONCTION_REMPLACANTS_GM = 'remplacants_grand_menage';
export const INTERRUPTEUR_REMPLACANTS_GM = 'replacement.cleaning';

// Types de messages du transport des obligations.
export const KIND_DEMANDE = 'replacement_request';
export const KIND_GROUPE = 'replacement_group';
export const KIND_RESULTAT = 'replacement_result';
export const KIND_FIN = 'replacement_closed';
export const REPLACEMENT_KINDS = Object.freeze([KIND_DEMANDE, KIND_GROUPE, KIND_RESULTAT, KIND_FIN]);

// Écart que le transport impose entre deux messages au même destinataire (RECIPIENT_GAP_MINUTES dans
// productionOutboxSender.js, vérifié par un test). Un message écrit trop près de la fin de la fenêtre d'envoi ne peut
// plus partir le jour même : il est reporté au lendemain à l'ouverture de la fenêtre.
export const ECART_TRANSPORT_MINUTES = 10;

// Dernier jour où le tour peut encore être passé : à cette heure, une recherche restée sans réponse est conclue et
// celui qui avait demandé est prévenu, ce qui lui laisse la fin de la soirée pour faire son tour.
export const HEURE_PREVENIR_DERNIER_JOUR = '18:00';

// UJ-4 étape 5 : quand personne n'a pu et que la personne ne peut toujours pas, demander à tous s'ils peuvent à une autre
// date. La demande porte une clé qui commence par PREFIXE_AUTRE_DATE ; la date de chaque « oui » est dans rp_dates.
export const FONCTION_AUTRE_DATE = 'remplacants_autre_date';
export const PREFIXE_AUTRE_DATE = 'rpd:';
