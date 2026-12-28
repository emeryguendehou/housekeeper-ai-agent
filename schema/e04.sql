-- E04 tranche T1 (absences) : table neuve seulement (AD-12), aucune table existante modifiée.
-- Appliqué par l'agent au démarrage (après schema/e01.sql) et par engine/fonctions_admin.py
-- migrate, sans effet s'il a déjà été appliqué. Une image de l'agent plus ancienne ne lit que
-- schema/e01.sql et ignore ce fichier.

-- Suivi d'une absence de fo_absences (écrite par E04, lue par E01 pour les comptes) : qui l'a
-- déclarée, quand, si elle a été annulée ou remplacée par une modification. Rien n'est supprimé :
-- une absence annulée reste dans fo_absences et porte annulee_le ici ; les lecteurs l'écartent.
-- cle : unique, une par déclaration (un même message rejoué n'écrit qu'une absence).
CREATE TABLE IF NOT EXISTS fo_absences_suivi (
  absence_id INTEGER PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  declaree_par INTEGER NOT NULL,
  cree_le TEXT NOT NULL,
  annulee_le TEXT,
  annulee_par INTEGER,
  remplacee_par INTEGER
);

CREATE TRIGGER IF NOT EXISTS fo_absences_suivi_pas_de_suppression BEFORE DELETE ON fo_absences_suivi
BEGIN
  SELECT RAISE(ABORT, 'fo_absences_suivi ne se supprime pas, une absence se marque annulée');
END;

-- E04 tranche T3 (recherche d'un remplaçant) : deux tables neuves, vides à la création, aucune table existante
-- modifiée. Une demande part d'un tour du quotidien dont le titulaire ne peut pas le faire (origine membre) ; la
-- tranche T4 s'en servira pour le grand ménage (origines absence et repartition, cycle_id plutôt que tour_id).
-- Rien n'est supprimé : une demande finit accepté, reporté, clos ou annulé et reste en base.
-- destinataires_json : identifiants des membres à qui la question est posée (jamais un numéro).
-- Aucune raison donnée par la personne n'est gardée (INV-17), seulement un motif de fin en mots-clés.
CREATE TABLE IF NOT EXISTS rp_demandes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  tour_id INTEGER,
  cycle_id INTEGER,
  tache TEXT NOT NULL,
  demandeur_id INTEGER,
  origine TEXT NOT NULL CHECK (origine IN ('membre', 'absence', 'repartition')),
  jusqua TEXT,
  destinataires_json TEXT NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('ouvert', 'demandé au groupe', 'accepté', 'reporté', 'clos', 'annulé')),
  cree_le TEXT NOT NULL,
  demande_partie_le TEXT,
  groupe_le TEXT,
  choisi_id INTEGER,
  dette_id INTEGER,
  clos_le TEXT,
  motif_fin TEXT CHECK (motif_fin IS NULL OR motif_fin NOT GLOB '*[^a-z_]*')
);

-- Une seule demande en cours par tour (ou par cycle quand la tranche T4 l'utilisera).
CREATE UNIQUE INDEX IF NOT EXISTS rp_une_ouverte ON rp_demandes (tache, COALESCE(tour_id, -cycle_id))
  WHERE etat IN ('ouvert', 'demandé au groupe');

-- Une réponse par personne et par demande, définitive (cle : un même message rejoué n'écrit qu'une réponse).
CREATE TABLE IF NOT EXISTS rp_reponses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  demande_id INTEGER NOT NULL,
  membre_id INTEGER NOT NULL,
  reponse TEXT NOT NULL CHECK (reponse IN ('oui', 'non')),
  canal TEXT NOT NULL CHECK (canal IN ('private', 'group')),
  le TEXT NOT NULL,
  cle TEXT NOT NULL UNIQUE,
  UNIQUE (demande_id, membre_id)
);

CREATE TRIGGER IF NOT EXISTS rp_demandes_pas_de_suppression BEFORE DELETE ON rp_demandes
BEGIN
  SELECT RAISE(ABORT, 'rp_demandes ne se supprime pas, une demande se termine');
END;

CREATE TRIGGER IF NOT EXISTS rp_reponses_pas_de_suppression BEFORE DELETE ON rp_reponses
BEGIN
  SELECT RAISE(ABORT, 'rp_reponses ne se supprime pas');
END;

CREATE TRIGGER IF NOT EXISTS rp_reponses_pas_de_modification BEFORE UPDATE ON rp_reponses
BEGIN
  SELECT RAISE(ABORT, 'une réponse est définitive');
END;

-- E04 tranche T5 (vacances et une seule personne restante) : une table neuve, vide à la création, aucune table
-- existante modifiée. Un cycle du grand ménage déjà figé dont les tours ouverts sont annulés parce que trop peu de
-- membres sont présents toute la semaine (raison vacances : personne ; seul_present : une seule personne et la règle
-- absences.seul_present vaut libre). Un cycle pas encore figé qui est sauté n'a pas de ligne : il n'a pas de tours.
-- annule_le : le jour où l'absence a été annulée et où les tours ont été rouverts (vide tant que le cycle est sauté).
-- Rien ne se supprime ; l'historique complet reste dans tr_evenements (clés vacances: et vacances-retour:).
CREATE TABLE IF NOT EXISTS tr_cycles_sautes (
  cycle_id INTEGER PRIMARY KEY,
  raison TEXT NOT NULL CHECK (raison IN ('vacances', 'seul_present')),
  cle TEXT NOT NULL UNIQUE,
  cree_le TEXT NOT NULL,
  annule_le TEXT
);

CREATE TRIGGER IF NOT EXISTS tr_cycles_sautes_pas_de_suppression BEFORE DELETE ON tr_cycles_sautes
BEGIN
  SELECT RAISE(ABORT, 'tr_cycles_sautes ne se supprime pas, un cycle sauté se marque rouvert');
END;

CREATE TRIGGER IF NOT EXISTS tr_cycles_sautes_identite_fixe BEFORE UPDATE ON tr_cycles_sautes
WHEN OLD.cycle_id IS NOT NEW.cycle_id OR OLD.cle IS NOT NEW.cle OR OLD.cree_le IS NOT NEW.cree_le
BEGIN
  SELECT RAISE(ABORT, 'tr_cycles_sautes : seuls la raison et le jour de réouverture changent');
END;
