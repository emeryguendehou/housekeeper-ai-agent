-- E01 : tables neuves seulement (AD-12), aucune table existante modifiée.
-- Appliqué par l'agent au démarrage et par engine/fonctions_admin.py migrate,
-- sans effet s'il a déjà été appliqué. foyer_id : un foyer par installation
-- pour l'instant (AD-6).

-- Un interrupteur par fonction (AD-9). La liste des fonctions est dans
-- config/fonctions.json ; une fonction sans ligne est éteinte.
CREATE TABLE IF NOT EXISTS sw_fonctions (
  nom TEXT PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  allumee INTEGER NOT NULL CHECK (allumee IN (0, 1)),
  cle_operation TEXT NOT NULL,
  mis_a_jour TEXT NOT NULL
);

-- Messages reçus (AD-11). Aucun contenu.
CREATE TABLE IF NOT EXISTS wa_entree (
  message_id TEXT PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  chat TEXT NOT NULL,
  recu_le TEXT NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('reçu', 'en cours', 'traité', 'écarté')),
  essais INTEGER NOT NULL DEFAULT 0
);

-- Réponses à envoyer (AD-11). Le contenu est effacé à l'état final.
CREATE TABLE IF NOT EXISTS wa_sortie (
  cle TEXT PRIMARY KEY,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  chat TEXT NOT NULL,
  contenu_json TEXT,
  cree_le TEXT NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('prévu', 'en cours', 'envoyé', 'ambigu', 'expiré')),
  message_id TEXT
);

-- Toute écriture d'interrupteur est tracée. Sans la table hk_audit_log, ces
-- déclencheurs font échouer l'écriture : rien n'est changé sans trace.
CREATE TRIGGER IF NOT EXISTS hk_audit_fonction_insert AFTER INSERT ON sw_fonctions
BEGIN
  INSERT INTO hk_audit_log
    (happened_at, domain, name, before_value, after_value, origin, ref, reason)
  VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', 'fonction ' || NEW.nom,
    NULL, CASE WHEN NEW.allumee = 1 THEN 'allumée' ELSE 'éteinte' END,
    'sw_fonctions', NEW.cle_operation, NULL);
END;

CREATE TRIGGER IF NOT EXISTS hk_audit_fonction_update AFTER UPDATE ON sw_fonctions
WHEN OLD.allumee IS NOT NEW.allumee
BEGIN
  INSERT INTO hk_audit_log
    (happened_at, domain, name, before_value, after_value, origin, ref, reason)
  VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', 'fonction ' || NEW.nom,
    CASE WHEN OLD.allumee = 1 THEN 'allumée' ELSE 'éteinte' END,
    CASE WHEN NEW.allumee = 1 THEN 'allumée' ELSE 'éteinte' END,
    'sw_fonctions', NEW.cle_operation, NULL);
END;

CREATE TRIGGER IF NOT EXISTS hk_audit_fonction_delete AFTER DELETE ON sw_fonctions
BEGIN
  INSERT INTO hk_audit_log
    (happened_at, domain, name, before_value, after_value, origin, ref, reason)
  VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', 'fonction ' || OLD.nom,
    CASE WHEN OLD.allumee = 1 THEN 'allumée' ELSE 'éteinte' END, 'retirée',
    'sw_fonctions', NULL, NULL);
END;

-- ===========================================================================
-- E01 story 1.2 : règles, membres du foyer et tours (AD-3, AD-5, AD-8).
-- Tables neuves seulement. Les comptes ne sont jamais stockés : ils se
-- recalculent depuis tr_tours et fo_absences à chaque lecture.
-- ===========================================================================

-- Dernières règles valides (AD-3) : une ligne par version, empreinte unique par foyer.
CREATE TABLE IF NOT EXISTS rg_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  empreinte TEXT NOT NULL,
  regles_json TEXT NOT NULL,
  valide_le TEXT NOT NULL,
  fichiers_json TEXT NOT NULL,
  UNIQUE (foyer_id, empreinte)
);

-- Seule source des membres du foyer, de leur état et de leur ordre (AD-5).
CREATE TABLE IF NOT EXISTS fo_membres (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  member_id INTEGER NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('accord demandé', 'accepté', 'refusé', 'mis de côté', 'parti')),
  ordre INTEGER NOT NULL CHECK (ordre >= 1),
  arrive_le TEXT,
  parti_le TEXT,
  UNIQUE (foyer_id, member_id),
  UNIQUE (foyer_id, ordre)
);

-- Absences annoncées (écrites par E04, lues par E01 pour les comptes).
CREATE TABLE IF NOT EXISTS fo_absences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  member_id INTEGER NOT NULL,
  debut TEXT NOT NULL,
  fin TEXT,
  source TEXT NOT NULL
);

-- Un cycle de grand ménage.
CREATE TABLE IF NOT EXISTS tr_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  dimanche TEXT NOT NULL,
  echeance TEXT NOT NULL,
  etat TEXT NOT NULL CHECK (etat IN ('annoncé', 'en cours', 'échu', 'clos')),
  fige_le TEXT,
  snapshot_id INTEGER,
  UNIQUE (foyer_id, dimanche)
);

-- Un tour. La clé empêche un doublon après un redémarrage.
CREATE TABLE IF NOT EXISTS tr_tours (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cle TEXT NOT NULL UNIQUE,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  tache TEXT NOT NULL,
  genre TEXT NOT NULL CHECK (genre IN ('grand ménage', 'quotidien')),
  cycle_id INTEGER,
  jour TEXT NOT NULL,
  titulaire_id INTEGER NOT NULL,
  auteur_id INTEGER,
  etat TEXT NOT NULL CHECK (etat IN
    ('prévu', 'rappelé', 'fait', 'partiel', 'raté', 'remplacé', 'échangé', 'annulé')),
  lie_a_tour_id INTEGER,
  snapshot_id INTEGER,
  origine TEXT NOT NULL CHECK (origine IN ('moteur', 'import', 'déclaration'))
);

CREATE INDEX IF NOT EXISTS tr_tours_cycle ON tr_tours (cycle_id);
CREATE INDEX IF NOT EXISTS tr_tours_tache_jour ON tr_tours (tache, jour);

-- Journal en ajout seul des événements sur les tours.
CREATE TABLE IF NOT EXISTS tr_evenements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  tour_id INTEGER,
  cycle_id INTEGER,
  action TEXT NOT NULL CHECK (action IN
    ('fait', 'partiel', 'annulé', 'remplacé', 'échangé', 'raté', 'contesté', 'signalé')),
  acteur_id INTEGER,
  temoin_id INTEGER,
  le TEXT NOT NULL,
  source TEXT NOT NULL,
  motif TEXT,
  cle TEXT NOT NULL UNIQUE
);

CREATE TRIGGER IF NOT EXISTS tr_evenements_pas_de_modification BEFORE UPDATE ON tr_evenements
BEGIN
  SELECT RAISE(ABORT, 'tr_evenements est un journal en ajout seul');
END;

CREATE TRIGGER IF NOT EXISTS tr_evenements_pas_de_suppression BEFORE DELETE ON tr_evenements
BEGIN
  SELECT RAISE(ABORT, 'tr_evenements est un journal en ajout seul');
END;

-- ===========================================================================
-- E01 story 1.3 : bascule, dettes et écarts mensuels (AD-7, AD-13, E01-REQ-30).
-- Tables neuves seulement (AD-12). Sans la ligne de tr_bascule, ou avec
-- active = 0, tout le système se comporte comme avant la bascule.
-- ===========================================================================

-- Un seul interrupteur de bascule, commun à l'agent Node et au planificateur
-- Python. jour : jour de la bascule (Paris) ; faite_le : instant de l'application ;
-- active : 1 après la bascule, 0 après un retour arrière (la ligne reste, pour la trace).
CREATE TABLE IF NOT EXISTS tr_bascule (
  foyer_id INTEGER PRIMARY KEY DEFAULT 1,
  jour TEXT NOT NULL,
  faite_le TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);

-- Dette du remplacé (E01-REQ-20) : il reçoit le prochain tour de son remplaçant
-- pour la même tâche. Jamais supprimée : soldée ou annulée.
CREATE TABLE IF NOT EXISTS tr_dettes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  tache TEXT NOT NULL,
  remplace_id INTEGER NOT NULL,
  remplacant_id INTEGER NOT NULL,
  tour_origine_id INTEGER NOT NULL,
  soldee_par_tour_id INTEGER,
  cree_le TEXT NOT NULL,
  annulee_le TEXT,
  CHECK (remplace_id != remplacant_id)
);

CREATE INDEX IF NOT EXISTS tr_dettes_ouvertes ON tr_dettes (tache, soldee_par_tour_id, annulee_le);

-- Relevé du 1er du mois (E01-REQ-30, OKR-2) : une ligne par tâche.
CREATE TABLE IF NOT EXISTS tr_ecarts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  mois TEXT NOT NULL,
  tache TEXT NOT NULL,
  ecart INTEGER NOT NULL,
  detail_json TEXT NOT NULL,
  UNIQUE (foyer_id, mois, tache)
);
